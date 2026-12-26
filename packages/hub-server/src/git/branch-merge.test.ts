import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "bun";
import { requestHubRestart } from "../bots/hub-restart.js";
import { BotRuntimeManager } from "../bots/manager.js";
import { BotStore } from "../bots/store.js";
import type { WsBotSocketData } from "../bots/types.js";
import { AppError } from "../core/http.js";
import { startHttpServer } from "../http-server.js";
import { READ_ONLY_MCP_TOOLS, callToolForBot, listToolsForBot } from "../mcp/tool-groups.js";
import type { NodeBotView } from "../nodes/types.js";
import { closeAllBotWebSockets } from "../routes/bots.js";
import { InternalGitStore } from "./store.js";

const tempDirs: string[] = [];
const activeServers: Array<Server<WsBotSocketData>> = [];
const activeManagers: BotRuntimeManager[] = [];
const activeSockets: WebSocket[] = [];

const savedEnv = {
  HUB_BOT_DIR: process.env.HUB_BOT_DIR,
  FORGE_HUB_DIR: process.env.FORGE_HUB_DIR,
  HUB_API_TOKEN: process.env.HUB_API_TOKEN,
};

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function restoreEnv(): void {
  if (savedEnv.HUB_BOT_DIR === undefined) delete process.env.HUB_BOT_DIR;
  else process.env.HUB_BOT_DIR = savedEnv.HUB_BOT_DIR;

  if (savedEnv.FORGE_HUB_DIR === undefined) delete process.env.FORGE_HUB_DIR;
  else process.env.FORGE_HUB_DIR = savedEnv.FORGE_HUB_DIR;

  if (savedEnv.HUB_API_TOKEN === undefined) delete process.env.HUB_API_TOKEN;
  else process.env.HUB_API_TOKEN = savedEnv.HUB_API_TOKEN;
}

async function execGit(args: string[], cwd?: string): Promise<string> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${code}): ${stderr}`);
  }
  return stdout.trim();
}

async function createSampleGitRepo(prefix: string): Promise<{ dir: string; head1: string }> {
  const dir = makeTempDir(prefix);
  try {
    await execGit(["init", "--initial-branch=main", dir]);
  } catch {
    await execGit(["init", dir]);
    await execGit(["checkout", "-b", "main"], dir);
  }
  await execGit(["config", "user.name", "Test Dev"], dir);
  await execGit(["config", "user.email", "dev@test.local"], dir);
  fs.writeFileSync(path.join(dir, "README.md"), "line1\nline2\nline3\n", "utf-8");
  fs.writeFileSync(path.join(dir, "app.ts"), "export const version = 1;\n", "utf-8");
  await execGit(["add", "-A"], dir);
  await execGit(["commit", "-m", "feat: initial commit"], dir);
  const head1 = await execGit(["rev-parse", "HEAD"], dir);
  return { dir, head1 };
}

async function pushBotBranchFromBare(
  bareDir: string,
  branch: string,
  commits: Array<{ files: Record<string, string>; message: string }>,
  baseRef = "main",
): Promise<string> {
  const cloneDir = makeTempDir("hub31-bot-clone-");
  await execGit(["clone", "--branch", baseRef, bareDir, cloneDir]);
  await execGit(["config", "user.name", "Edge Bot"], cloneDir);
  await execGit(["config", "user.email", "edge@test.local"], cloneDir);
  await execGit(["checkout", "-b", branch], cloneDir);
  for (const c of commits) {
    for (const [relPath, content] of Object.entries(c.files)) {
      const full = path.join(cloneDir, relPath);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf-8");
    }
    await execGit(["add", "-A"], cloneDir);
    await execGit(["commit", "-m", c.message], cloneDir);
  }
  const head = await execGit(["rev-parse", "HEAD"], cloneDir);
  await execGit(["push", "origin", `HEAD:refs/heads/${branch}`], cloneDir);
  return head;
}

async function waitFor(check: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  if (!check()) {
    throw new Error(`waitFor timed out after ${timeoutMs}ms`);
  }
}

afterEach(async () => {
  closeAllBotWebSockets();
  while (activeSockets.length > 0) {
    try {
      activeSockets.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (activeServers.length > 0) {
    try {
      activeServers.pop()!.stop(true);
    } catch {
      // ignore
    }
  }
  while (activeManagers.length > 0) {
    try {
      await activeManagers.pop()!.stopAll();
    } catch {
      // ignore
    }
  }
  restoreEnv();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("HUB-31 — Serialized Bare Git Branch Merge, PR Diff, Delete Guard & L1 MCP Tools", () => {
  it("computes ahead/behind counts, commits list, and single-file diff in diffRefs with path traversal validation", async () => {
    const hubDir = makeTempDir("hub31-diff-hub-");
    const { dir: localRepo } = await createSampleGitRepo("hub31-diff-local-");
    const store = new InternalGitStore({ hubDir });

    await store.ensureSyncedFromLocalDir({
      workspaceId: "ws-default",
      name: "demo",
      localDir: localRepo,
    });
    const bareDir = store.repoDir("ws-default", "demo");

    // Create bot/feat-diff with 2 commits from initial main
    await pushBotBranchFromBare(bareDir, "bot/feat-diff", [
      { files: { "a.txt": "alpha\n" }, message: "feat: add a.txt" },
      { files: { "b.txt": "beta\n" }, message: "feat: add b.txt" },
    ]);

    // Advance main by 1 commit so bot/feat-diff is ahead=2, behind=1
    fs.writeFileSync(path.join(localRepo, "main-only.txt"), "from main\n", "utf-8");
    await execGit(["add", "-A"], localRepo);
    await execGit(["commit", "-m", "chore: advance main"], localRepo);
    await store.ensureSyncedFromLocalDir({
      workspaceId: "ws-default",
      name: "demo",
      localDir: localRepo,
    });

    const fullDiff = await store.diffRefs("ws-default", "demo", "main", "bot/feat-diff");
    expect(fullDiff.aheadCount).toBe(2);
    expect(fullDiff.behindCount).toBe(1);
    expect(fullDiff.commits).toHaveLength(2);
    expect(fullDiff.commits[0]?.subject).toBe("feat: add b.txt");
    expect(fullDiff.commits[1]?.subject).toBe("feat: add a.txt");
    expect(fullDiff.commits[0]?.shortHash.length).toBeGreaterThanOrEqual(7);
    expect(fullDiff.commits[0]?.author).toBe("Edge Bot");
    expect(fullDiff.commits[0]?.date).toBeTruthy();
    expect(fullDiff.files.map((f) => f.path)).toContain("a.txt");
    expect(fullDiff.files.map((f) => f.path)).toContain("b.txt");
    // 3-dot PR diff (`base...head`) MUST NOT falsely report files added to main after branching as deleted!
    expect(fullDiff.files.map((f) => f.path)).not.toContain("main-only.txt");
    expect(fullDiff.diff).toContain("a.txt");
    expect(fullDiff.diff).toContain("b.txt");
    expect(fullDiff.diff).not.toContain("main-only.txt");
    expect(fullDiff.selectedPath).toBeUndefined();

    // Single-file diff keeps full files list but scopes diff to a.txt
    const singleDiff = await store.diffRefs("ws-default", "demo", "main", "bot/feat-diff", {
      path: "a.txt",
    });
    expect(singleDiff.selectedPath).toBe("a.txt");
    expect(singleDiff.aheadCount).toBe(2);
    expect(singleDiff.behindCount).toBe(1);
    expect(singleDiff.files.map((f) => f.path)).toContain("b.txt");
    expect(singleDiff.diff).toContain("alpha");
    expect(singleDiff.diff).not.toContain("beta");

    // Path traversal / flag injection rejected
    for (const badPath of ["../secret", "/etc/passwd", "-p", "a/../b"]) {
      let err: unknown;
      try {
        await store.diffRefs("ws-default", "demo", "main", "bot/feat-diff", { path: badPath });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).status).toBe(400);
    }
  });

  it("supports merge / squash / ff-only strategies, serializes concurrent merges per repo, auto-deletes bot/*, and safely handles clean/dirty/branch-mismatch local repos", async () => {
    const hubDir = makeTempDir("hub31-merge-hub-");
    const { dir: localRepo } = await createSampleGitRepo("hub31-merge-local-");
    const store = new InternalGitStore({ hubDir });

    await store.ensureSyncedFromLocalDir({
      workspaceId: "ws-default",
      name: "demo",
      localDir: localRepo,
    });
    const bareDir = store.repoDir("ws-default", "demo");

    // 1. ff-only merge onto clean Mac repo
    const ffCommit = await pushBotBranchFromBare(bareDir, "bot/ff-1", [
      { files: { "ff.txt": "fast-forward\n" }, message: "feat: ff file" },
    ]);
    const ffRes = await store.mergeBranchIntoMain({
      workspaceId: "ws-default",
      name: "demo",
      sourceBranch: "bot/ff-1",
      strategy: "ff-only",
      syncBackToLocalDir: localRepo,
    });
    expect(ffRes.strategy).toBe("ff-only");
    expect(ffRes.mergedCommit).toBe(ffCommit);
    expect(ffRes.deletedSourceBranch).toBe(true);
    expect(ffRes.localSyncStatus).toBe("synced");
    expect(await execGit(["rev-parse", "HEAD"], localRepo)).toBe(ffCommit);
    expect(fs.readFileSync(path.join(localRepo, "ff.txt"), "utf-8")).toBe("fast-forward\n");

    const branchesAfterFf = await store.listBranches("ws-default", "demo");
    expect(branchesAfterFf.branches.map((b) => b.name)).not.toContain("bot/ff-1");

    // 2. squash merge with deleteSourceBranch: false onto clean Mac repo
    await pushBotBranchFromBare(bareDir, "bot/squash-1", [
      { files: { "sq1.txt": "one\n" }, message: "wip: 1" },
      { files: { "sq2.txt": "two\n" }, message: "wip: 2" },
    ]);
    const sqRes = await store.mergeBranchIntoMain({
      workspaceId: "ws-default",
      name: "demo",
      sourceBranch: "bot/squash-1",
      strategy: "squash",
      commitMessage: "feat: squashed work",
      deleteSourceBranch: false,
      syncBackToLocalDir: localRepo,
    });
    expect(sqRes.strategy).toBe("squash");
    expect(sqRes.deletedSourceBranch).toBe(false);
    expect(sqRes.localSyncStatus).toBe("synced");
    expect(await execGit(["log", "-1", "--format=%s"], localRepo)).toBe("feat: squashed work");
    expect(fs.existsSync(path.join(localRepo, "sq1.txt"))).toBe(true);
    expect(fs.existsSync(path.join(localRepo, "sq2.txt"))).toBe(true);
    expect((await store.listBranches("ws-default", "demo")).branches.map((b) => b.name)).toContain(
      "bot/squash-1",
    );

    // deleteBranch refuses main & non-bot/*, succeeds for bot/squash-1
    for (const protectedBranch of ["main", "master", "release/v1"]) {
      let err: unknown;
      try {
        await store.deleteBranch("ws-default", "demo", protectedBranch);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).status).toBe(403);
    }
    const delRes = await store.deleteBranch("ws-default", "demo", "bot/squash-1");
    expect(delRes).toEqual({
      deleted: true,
      workspaceId: "ws-default",
      name: "demo",
      branch: "bot/squash-1",
    });

    // 3. Concurrent serialized merges on disjoint files
    await pushBotBranchFromBare(bareDir, "bot/parallel-a", [
      { files: { "pa.txt": "parallel a\n" }, message: "feat: pa" },
    ]);
    await pushBotBranchFromBare(bareDir, "bot/parallel-b", [
      { files: { "pb.txt": "parallel b\n" }, message: "feat: pb" },
    ]);
    const [mA, mB] = await Promise.all([
      store.mergeBranchIntoMain({
        workspaceId: "ws-default",
        name: "demo",
        sourceBranch: "bot/parallel-a",
        strategy: "merge",
        syncBackToLocalDir: localRepo,
      }),
      store.mergeBranchIntoMain({
        workspaceId: "ws-default",
        name: "demo",
        sourceBranch: "bot/parallel-b",
        strategy: "merge",
        syncBackToLocalDir: localRepo,
      }),
    ]);
    expect(mA.localSyncStatus).toBe("synced");
    expect(mB.localSyncStatus).toBe("synced");
    expect(fs.existsSync(path.join(localRepo, "pa.txt"))).toBe(true);
    expect(fs.existsSync(path.join(localRepo, "pb.txt"))).toBe(true);

    // 4. Dirty local Mac repo -> merge succeeds in bare repo, local writeback safely skipped_dirty
    const dirtyContent = "UNCOMMITTED LOCAL WORK\n";
    fs.writeFileSync(path.join(localRepo, "README.md"), dirtyContent, "utf-8");
    const localHeadBeforeDirty = await execGit(["rev-parse", "HEAD"], localRepo);

    await pushBotBranchFromBare(bareDir, "bot/while-dirty", [
      { files: { "dirty-ok.txt": "merged in bare\n" }, message: "feat: merged while mac dirty" },
    ]);
    const dirtyMerge = await store.mergeBranchIntoMain({
      workspaceId: "ws-default",
      name: "demo",
      sourceBranch: "bot/while-dirty",
      syncBackToLocalDir: localRepo,
    });
    expect(dirtyMerge.localSyncStatus).toBe("skipped_dirty");
    expect(fs.readFileSync(path.join(localRepo, "README.md"), "utf-8")).toBe(dirtyContent);
    expect(await execGit(["rev-parse", "HEAD"], localRepo)).toBe(localHeadBeforeDirty);

    // preserveAheadBare must NOT rewind bare main back to stale Mac HEAD
    await store.ensureSyncedFromLocalDir({
      workspaceId: "ws-default",
      name: "demo",
      localDir: localRepo,
      preserveAheadBare: true,
    });
    const bareHeadAfterPreserve = await execGit(["--git-dir", bareDir, "rev-parse", "refs/heads/main"]);
    expect(bareHeadAfterPreserve).toBe(dirtyMerge.mergedCommit);

    // 5. Local repo on a different branch -> skipped_branch_mismatch
    await execGit(["checkout", "--", "README.md"], localRepo);
    await execGit(["checkout", "-b", "dev"], localRepo);
    await pushBotBranchFromBare(bareDir, "bot/branch-mismatch", [
      { files: { "bm.txt": "ok\n" }, message: "feat: branch mismatch test" },
    ]);
    const bmMerge = await store.mergeBranchIntoMain({
      workspaceId: "ws-default",
      name: "demo",
      sourceBranch: "bot/branch-mismatch",
      syncBackToLocalDir: localRepo,
    });
    expect(bmMerge.localSyncStatus).toBe("skipped_branch_mismatch");
    expect(await execGit(["symbolic-ref", "--short", "HEAD"], localRepo)).toBe("dev");
  }, 15_000);

  it("returns 409 MERGE_CONFLICT with conflictFiles and leaves bare repo untouched on merge conflict", async () => {
    const hubDir = makeTempDir("hub31-conflict-hub-");
    const { dir: localRepo } = await createSampleGitRepo("hub31-conflict-local-");
    const store = new InternalGitStore({ hubDir });

    await store.ensureSyncedFromLocalDir({
      workspaceId: "ws-default",
      name: "demo",
      localDir: localRepo,
    });
    const bareDir = store.repoDir("ws-default", "demo");

    // Edge bot modifies README.md line 1 on bot/conflict
    const srcCommit = await pushBotBranchFromBare(bareDir, "bot/conflict", [
      { files: { "README.md": "edge-change\nline2\nline3\n" }, message: "feat: edge edit README" },
    ]);

    // Main also modifies README.md line 1
    fs.writeFileSync(path.join(localRepo, "README.md"), "main-change\nline2\nline3\n", "utf-8");
    await execGit(["add", "-A"], localRepo);
    await execGit(["commit", "-m", "feat: main edit README"], localRepo);
    const synced = await store.ensureSyncedFromLocalDir({
      workspaceId: "ws-default",
      name: "demo",
      localDir: localRepo,
    });
    const baseCommit = synced.headCommit!;

    let conflictErr: unknown;
    try {
      await store.mergeBranchIntoMain({
        workspaceId: "ws-default",
        name: "demo",
        sourceBranch: "bot/conflict",
        strategy: "merge",
        syncBackToLocalDir: localRepo,
      });
    } catch (e) {
      conflictErr = e;
    }

    expect(conflictErr).toBeInstanceOf(AppError);
    const appErr = conflictErr as AppError;
    expect(appErr.status).toBe(409);
    expect(appErr.code).toBe("MERGE_CONFLICT");
    expect(appErr.details).toEqual({
      conflictFiles: ["README.md"],
      baseCommit,
      sourceCommit: srcCommit,
      sourceBranch: "bot/conflict",
      targetBranch: "main",
    });

    // Bare repo refs MUST remain completely untouched
    expect(await execGit(["--git-dir", bareDir, "rev-parse", "refs/heads/main"])).toBe(baseCommit);
    expect(await execGit(["--git-dir", bareDir, "rev-parse", "refs/heads/bot/conflict"])).toBe(
      srcCommit,
    );
  });

  it("enforces L1-only visibility & 423 lock rules for git_review_branch / git_merge_branch, forwards sync_workspace_repo checkoutBranch/ffOnly, and exposes REST /merge & /branch endpoints", async () => {
    const hubDir = makeTempDir("hub31-e2e-hub-");
    const { dir: localRepo, head1 } = await createSampleGitRepo("hub31-e2e-repo-");
    process.env.HUB_BOT_DIR = hubDir;
    process.env.HUB_API_TOKEN = "test-hub31-token";

    const store = new BotStore(hubDir);
    store.updateWorkspace("ws-default", { rootDir: localRepo });

    const leaderBot = store.createBot({
      workspaceId: "ws-default",
      name: "架构师L1",
      tier: "leader",
      framework: "codex",
      frameworkConfig: { workingDir: localRepo },
    });
    const managerBot = store.createBot({
      workspaceId: "ws-default",
      name: "组长L2",
      tier: "lead",
      reportsTo: leaderBot.id,
      framework: "codex",
      frameworkConfig: { workingDir: localRepo },
    });
    const workerBot = store.createBot({
      workspaceId: "ws-default",
      name: "后端L3",
      tier: "worker",
      reportsTo: managerBot.id,
      framework: "codex",
      frameworkConfig: { workingDir: localRepo },
    });

    let locked = false;
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => locked,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      log: () => {},
      logError: () => {},
    });
    activeManagers.push(manager);

    const server = startHttpServer({ port: 0, host: "127.0.0.1" }, manager);
    activeServers.push(server);
    const baseUrl = `http://127.0.0.1:${server.port}`;
    const authHeaders = {
      Authorization: "Bearer test-hub31-token",
      "Content-Type": "application/json",
    };

    // Pair mock edge node and connect WS so HUB_NODES_REVIEW_GROUP is enabled
    const paired = manager.edgeNodes.pairNode("win-node-31");
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];

    const edgeWs = new WebSocket(
      `ws://127.0.0.1:${server.port}/ws/node?token=${encodeURIComponent(paired.nodeToken)}`,
    );
    activeSockets.push(edgeWs);

    const remoteBots: NodeBotView[] = [
      {
        bot: {
          id: "nbot-win-31",
          name: "WinWorker",
          description: "",
          framework: "codex",
          workingDir: "C:\\work\\repo",
          enabled: true,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        runtime: { status: "running", activeTurns: 0, updatedAt: new Date().toISOString() },
      },
    ];

    edgeWs.onmessage = (ev) => {
      const frame = JSON.parse(String(ev.data)) as Record<string, unknown>;
      if (frame.type === "hub_welcome") {
        edgeWs.send(
          JSON.stringify({
            type: "node_hello",
            nodeId: "node-win-31",
            name: "WinNode31",
            os: "windows",
            arch: "amd64",
            gitEngine: "system",
            bots: remoteBots,
            ts: new Date().toISOString(),
          }),
        );
        return;
      }
      if (frame.type === "rpc_request") {
        const reqId = String(frame.reqId);
        const method = String(frame.method);
        const params = (frame.params ?? {}) as Record<string, unknown>;
        rpcCalls.push({ method, params });
        if (method === "git_sync") {
          edgeWs.send(
            JSON.stringify({
              type: "rpc_response",
              reqId,
              ok: true,
              data: {
                engine: "system",
                remoteName: params.remoteName ?? "hub-internal",
                branch: params.checkoutBranch ?? params.branch ?? "main",
                headCommit: head1,
                synced: true,
                fastForwarded: true,
                dirtySkippedFf: false,
                behindCount: 0,
                aheadCount: 1,
              },
            }),
          );
        }
      }
    };

    await waitFor(() => manager.edgeNodes.getNodeView(paired.node.pairingId)?.online === true);

    const edgeWorker = store.createBot({
      workspaceId: "ws-default",
      name: "Win边缘员工",
      tier: "worker",
      reportsTo: leaderBot.id,
      framework: "codex",
      frameworkConfig: { workingDir: "C:\\work\\repo" },
      executionHost: { kind: "edge", nodeId: paired.node.pairingId, remoteBotId: "nbot-win-31" },
    });
    const edgeLeader = store.createBot({
      workspaceId: "ws-default",
      name: "边缘假Leader",
      tier: "leader",
      framework: "codex",
      frameworkConfig: { workingDir: "C:\\work\\repo" },
      executionHost: { kind: "edge", nodeId: paired.node.pairingId, remoteBotId: "nbot-win-31" },
    });

    // 1. Visibility check: ONLY local L1 leader sees git_review_branch & git_merge_branch
    expect(READ_ONLY_MCP_TOOLS.has("git_review_branch")).toBe(true);
    expect(READ_ONLY_MCP_TOOLS.has("git_merge_branch")).toBe(false);

    const makeCtx = (botId: string) => ({
      botId,
      manager,
      restartHandler: requestHubRestart,
      isHubLocked: () => locked,
    });

    const leaderTools = listToolsForBot(makeCtx(leaderBot.id)).map((t) => t.name);
    const managerTools = listToolsForBot(makeCtx(managerBot.id)).map((t) => t.name);
    const workerTools = listToolsForBot(makeCtx(workerBot.id)).map((t) => t.name);
    const edgeWorkerTools = listToolsForBot(makeCtx(edgeWorker.id)).map((t) => t.name);
    const edgeLeaderTools = listToolsForBot(makeCtx(edgeLeader.id)).map((t) => t.name);

    expect(leaderTools).toContain("git_review_branch");
    expect(leaderTools).toContain("git_merge_branch");
    for (const other of [managerTools, workerTools, edgeWorkerTools, edgeLeaderTools]) {
      expect(other).not.toContain("git_review_branch");
      expect(other).not.toContain("git_merge_branch");
    }

    // Direct call by non-local-leader rejected with 403 FORBIDDEN
    for (const botId of [managerBot.id, workerBot.id, edgeWorker.id, edgeLeader.id]) {
      const reviewReject = await callToolForBot(makeCtx(botId), "git_review_branch", {
        sourceBranch: "bot/demo",
      });
      expect(reviewReject?.isError).toBe(true);
      expect(reviewReject?.content[0]?.text).toContain("403 FORBIDDEN");

      const mergeReject = await callToolForBot(makeCtx(botId), "git_merge_branch", {
        sourceBranch: "bot/demo",
      });
      expect(mergeReject?.isError).toBe(true);
      expect(mergeReject?.content[0]?.text).toContain("403 FORBIDDEN");
    }

    // 2. sync_workspace_repo forwards checkoutBranch (auto-prefixed bot/*) & ffOnly and surfaces counters
    const syncMcp = await callToolForBot(makeCtx(edgeWorker.id), "sync_workspace_repo", {
      checkoutBranch: "task-31",
    });
    expect(syncMcp?.isError).toBeUndefined();
    const syncPayload = JSON.parse(syncMcp!.content[0]?.text ?? "{}") as {
      branch: string;
      fastForwarded: boolean;
      dirtySkippedFf: boolean;
      behindCount: number;
      aheadCount: number;
    };
    expect(syncPayload.branch).toBe("bot/task-31");
    expect(syncPayload.fastForwarded).toBe(true);
    expect(syncPayload.dirtySkippedFf).toBe(false);
    expect(syncPayload.behindCount).toBe(0);
    expect(syncPayload.aheadCount).toBe(1);

    const lastGitSync = rpcCalls.find((c) => c.method === "git_sync");
    expect(lastGitSync?.params).toMatchObject({
      botId: "nbot-win-31",
      remoteName: "hub-internal",
      branch: "main",
      ffOnly: true,
      checkoutBranch: "bot/task-31",
    });

    // Seed branch bot/task-31 in bare repo
    const repoName = (await manager.gitRepos.listRepos("ws-default"))[0]!.name;
    const bareDir = manager.gitRepos.repoDir("ws-default", repoName);
    await pushBotBranchFromBare(bareDir, "bot/task-31", [
      { files: { "feature31.ts": "export const ok = true;\n" }, message: "feat: task 31" },
    ]);

    // 3. When Hub is locked: git_review_branch STILL WORKS (read-only), git_merge_branch & REST writes return 423 HUB_LOCKED
    locked = true;
    const lockedReview = await callToolForBot(makeCtx(leaderBot.id), "git_review_branch", {
      sourceBranch: "bot/task-31",
      path: "feature31.ts",
    });
    expect(lockedReview?.isError).toBeUndefined();
    const lockedReviewJson = JSON.parse(lockedReview!.content[0]?.text ?? "{}") as {
      aheadCount: number;
      behindCount: number;
      commits: Array<{ subject: string }>;
      selectedPath: string;
      diff: string;
    };
    expect(lockedReviewJson.aheadCount).toBe(1);
    expect(lockedReviewJson.behindCount).toBe(0);
    expect(lockedReviewJson.commits[0]?.subject).toBe("feat: task 31");
    expect(lockedReviewJson.selectedPath).toBe("feature31.ts");
    expect(lockedReviewJson.diff).toContain("export const ok = true;");

    const lockedMergeMcp = await callToolForBot(makeCtx(leaderBot.id), "git_merge_branch", {
      sourceBranch: "bot/task-31",
    });
    expect(lockedMergeMcp?.isError).toBe(true);
    expect(lockedMergeMcp?.content[0]?.text).toContain("HUB_LOCKED");

    const lockedRestMerge = await fetch(
      `${baseUrl}/api/git/repos/ws-default/${encodeURIComponent(repoName)}/merge`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ sourceBranch: "bot/task-31" }),
      },
    );
    expect(lockedRestMerge.status).toBe(423);

    const lockedRestDelete = await fetch(
      `${baseUrl}/api/git/repos/ws-default/${encodeURIComponent(repoName)}/branch?name=${encodeURIComponent("bot/task-31")}`,
      {
        method: "DELETE",
        headers: authHeaders,
      },
    );
    expect(lockedRestDelete.status).toBe(423);

    // 4. Unlock -> L1 calls git_merge_branch -> merges & fast-forwards clean Mac local repo
    locked = false;
    const mcpMergeRes = await callToolForBot(makeCtx(leaderBot.id), "git_merge_branch", {
      sourceBranch: "bot/task-31",
      strategy: "merge",
    });
    expect(mcpMergeRes?.isError).toBeUndefined();
    const mcpMergeData = JSON.parse(mcpMergeRes!.content[0]?.text ?? "{}") as {
      mergedCommit: string;
      deletedSourceBranch: boolean;
      localSyncStatus: string;
    };
    expect(mcpMergeData.deletedSourceBranch).toBe(true);
    expect(mcpMergeData.localSyncStatus).toBe("synced");
    expect(fs.existsSync(path.join(localRepo, "feature31.ts"))).toBe(true);
    expect(await execGit(["rev-parse", "HEAD"], localRepo)).toBe(mcpMergeData.mergedCommit);

    // 5. REST GET /diff?path=, POST /merge (success & 409 MERGE_CONFLICT), DELETE /branch (bot/* vs main)
    await pushBotBranchFromBare(bareDir, "bot/rest-ok", [
      { files: { "rest.txt": "via rest\n" }, message: "feat: via rest" },
    ]);

    const restDiffResp = await fetch(
      `${baseUrl}/api/git/repos/ws-default/${encodeURIComponent(repoName)}/diff?base=main&head=${encodeURIComponent("bot/rest-ok")}&path=rest.txt`,
      { headers: authHeaders },
    );
    expect(restDiffResp.status).toBe(200);
    const restDiffJson = (await restDiffResp.json()) as {
      ok: boolean;
      data: { aheadCount: number; selectedPath: string; commits: Array<{ subject: string }> };
    };
    expect(restDiffJson.ok).toBe(true);
    expect(restDiffJson.data.aheadCount).toBe(1);
    expect(restDiffJson.data.selectedPath).toBe("rest.txt");
    expect(restDiffJson.data.commits[0]?.subject).toBe("feat: via rest");

    const restMergeResp = await fetch(
      `${baseUrl}/api/git/repos/ws-default/${encodeURIComponent(repoName)}/merge`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          sourceBranch: "bot/rest-ok",
          strategy: "squash",
          deleteSourceBranch: false,
        }),
      },
    );
    expect(restMergeResp.status).toBe(200);
    const restMergeJson = (await restMergeResp.json()) as {
      ok: boolean;
      data: { localSyncStatus: string; deletedSourceBranch: boolean };
    };
    expect(restMergeJson.ok).toBe(true);
    expect(restMergeJson.data.localSyncStatus).toBe("synced");
    expect(restMergeJson.data.deletedSourceBranch).toBe(false);
    expect(fs.existsSync(path.join(localRepo, "rest.txt"))).toBe(true);

    // DELETE /branch refuses main (403), allows bot/rest-ok (200)
    const delMainResp = await fetch(
      `${baseUrl}/api/git/repos/ws-default/${encodeURIComponent(repoName)}/branch?name=main`,
      { method: "DELETE", headers: authHeaders },
    );
    expect(delMainResp.status).toBe(403);

    const delBotResp = await fetch(
      `${baseUrl}/api/git/repos/ws-default/${encodeURIComponent(repoName)}/branch?name=${encodeURIComponent("bot/rest-ok")}`,
      { method: "DELETE", headers: authHeaders },
    );
    expect(delBotResp.status).toBe(200);

    // Conflict via REST POST /merge -> 409 MERGE_CONFLICT with conflictFiles
    await pushBotBranchFromBare(bareDir, "bot/rest-conflict", [
      { files: { "README.md": "bot-conflict-line\nline2\nline3\n" }, message: "feat: bot conflict" },
    ]);
    fs.writeFileSync(path.join(localRepo, "README.md"), "mac-conflict-line\nline2\nline3\n", "utf-8");
    await execGit(["add", "-A"], localRepo);
    await execGit(["commit", "-m", "feat: mac conflict"], localRepo);

    const restConflictResp = await fetch(
      `${baseUrl}/api/git/repos/ws-default/${encodeURIComponent(repoName)}/merge`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ sourceBranch: "bot/rest-conflict" }),
      },
    );
    expect(restConflictResp.status).toBe(409);
    const restConflictJson = (await restConflictResp.json()) as {
      ok: boolean;
      error: { code: string; details?: { conflictFiles?: string[] } };
    };
    expect(restConflictJson.ok).toBe(false);
    expect(restConflictJson.error.code).toBe("MERGE_CONFLICT");
    expect(restConflictJson.error.details?.conflictFiles).toEqual(["README.md"]);

    // Same conflict via MCP git_merge_branch returns structured MERGE_CONFLICT JSON
    const mcpConflict = await callToolForBot(makeCtx(leaderBot.id), "git_merge_branch", {
      sourceBranch: "bot/rest-conflict",
    });
    expect(mcpConflict?.isError).toBe(true);
    const mcpConflictJson = JSON.parse(mcpConflict!.content[0]?.text ?? "{}") as {
      error: { code: string; details?: { conflictFiles?: string[] } };
    };
    expect(mcpConflictJson.error.code).toBe("MERGE_CONFLICT");
    expect(mcpConflictJson.error.details?.conflictFiles).toEqual(["README.md"]);
  }, 15_000);
});
