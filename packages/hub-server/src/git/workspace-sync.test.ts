import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "bun";
import { requestHubRestart } from "../bots/hub-restart.js";
import { BotRuntimeManager } from "../bots/manager.js";
import { buildWorkspaceOnboardingBlock } from "../bots/prompt-builders.js";
import { BotStore } from "../bots/store.js";
import type { WsBotSocketData } from "../bots/types.js";
import { AppError } from "../core/http.js";
import { startHttpServer } from "../http-server.js";
import { callToolForBot, listToolsForBot } from "../mcp/tool-groups.js";
import type { NodeBotView } from "../nodes/types.js";
import { closeAllBotWebSockets } from "../routes/bots.js";
import { InternalGitStore, normalizeEdgePushBranch } from "./store.js";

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
  fs.mkdirSync(path.join(dir, "packages", "a"), { recursive: true });
  fs.mkdirSync(path.join(dir, "packages", "b"), { recursive: true });
  fs.writeFileSync(path.join(dir, "README.md"), "# Demo Repo v1\n", "utf-8");
  fs.writeFileSync(path.join(dir, "packages", "a", "index.ts"), "export const v = 1;\n", "utf-8");
  await execGit(["add", "-A"], dir);
  await execGit(["commit", "-m", "feat: initial commit"], dir);
  const head1 = await execGit(["rev-parse", "HEAD"], dir);
  return { dir, head1 };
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

describe("HUB-30 — Workspace Lazy Git Sync & Edge Employee sync_workspace_repo / push_workspace_branch", () => {
  it("syncs Git repos incrementally, snapshots non-Git dirs excluding .env/keys, and blocks <HUB_DIR> in ensureSyncedFromLocalDir", async () => {
    const hubDir = makeTempDir("hub-h30-store-");
    const gitStore = new InternalGitStore({ hubDir });

    // 1. Refuse syncing <HUB_DIR> or its subdirectory
    const subHubDir = path.join(hubDir, "state");
    fs.mkdirSync(subHubDir, { recursive: true });
    for (const forbidden of [hubDir, subHubDir]) {
      let caught: unknown;
      try {
        await gitStore.ensureSyncedFromLocalDir({
          workspaceId: "ws-default",
          name: "bad-hub",
          localDir: forbidden,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AppError);
      expect((caught as AppError).status).toBe(403);
      expect((caught as AppError).code).toBe("FORBIDDEN");
    }

    // 2. First sync from real Git repo -> creates bare repo with exact HEAD (uncommitted .env ignored)
    const { dir: gitDir, head1 } = await createSampleGitRepo("hub-h30-git-src-");
    fs.writeFileSync(path.join(gitDir, ".env"), "SECRET_TOKEN=must_not_sync\n", "utf-8");

    const first = await gitStore.ensureSyncedFromLocalDir({
      workspaceId: "ws-default",
      name: "sample-app",
      localDir: gitDir,
    });
    expect(first.created).toBe(true);
    expect(first.sourceMode).toBe("git");
    expect(first.branch).toBe("main");
    expect(first.headCommit).toBe(head1);

    // 3. Second commit on Mac -> incremental force push updates bare repo HEAD
    fs.writeFileSync(path.join(gitDir, "packages", "a", "index.ts"), "export const v = 2;\n", "utf-8");
    await execGit(["add", "packages/a/index.ts"], gitDir);
    await execGit(["commit", "-m", "feat: bump v2"], gitDir);
    const head2 = await execGit(["rev-parse", "HEAD"], gitDir);
    expect(head2).not.toBe(head1);

    const second = await gitStore.ensureSyncedFromLocalDir({
      workspaceId: "ws-default",
      name: "sample-app",
      localDir: gitDir,
    });
    expect(second.created).toBe(false);
    expect(second.sourceMode).toBe("git");
    expect(second.headCommit).toBe(head2);

    // 4. Plain non-Git directory -> safe snapshot excludes .env & .key, second sync appends commit
    const plainDir = makeTempDir("hub-h30-plain-");
    fs.writeFileSync(path.join(plainDir, "app.txt"), "hello v1\n", "utf-8");
    fs.writeFileSync(path.join(plainDir, ".env"), "PLAIN_SECRET=nope\n", "utf-8");
    fs.writeFileSync(path.join(plainDir, "private.key"), "PRIVATE KEY\n", "utf-8");

    const snap1 = await gitStore.ensureSyncedFromLocalDir({
      workspaceId: "ws-default",
      name: "plain-snap",
      localDir: plainDir,
    });
    expect(snap1.created).toBe(true);
    expect(snap1.sourceMode).toBe("snapshot");
    expect(snap1.headCommit).toBeTruthy();

    const bareSnapPath = gitStore.repoDir("ws-default", "plain-snap");
    const filesInSnap = await execGit(["--git-dir", bareSnapPath, "ls-tree", "-r", "--name-only", "HEAD"]);
    expect(filesInSnap).toContain("app.txt");
    expect(filesInSnap).not.toContain(".env");
    expect(filesInSnap).not.toContain("private.key");

    fs.writeFileSync(path.join(plainDir, "app.txt"), "hello v2\n", "utf-8");
    const snap2 = await gitStore.ensureSyncedFromLocalDir({
      workspaceId: "ws-default",
      name: "plain-snap",
      localDir: plainDir,
    });
    expect(snap2.created).toBe(false);
    expect(snap2.sourceMode).toBe("snapshot");
    expect(snap2.headCommit).not.toBe(snap1.headCommit);
    const parentOfSnap2 = await execGit(["--git-dir", bareSnapPath, "rev-parse", "HEAD^"]);
    expect(parentOfSnap2).toBe(snap1.headCommit!);

    // 5. Edge push branch normalization matches hub-node ValidateBotBranch
    expect(normalizeEdgePushBranch(undefined, "nbot-win-1")).toBe("bot/nbot-win-1");
    expect(normalizeEdgePushBranch("win-fix", "nbot-win-1")).toBe("bot/win-fix");
    expect(normalizeEdgePushBranch("bot/feature/a", "nbot-win-1")).toBe("bot/feature/a");
    expect(normalizeEdgePushBranch("refs/heads/bot/x", "nbot-win-1")).toBe("bot/x");
    expect(() => normalizeEdgePushBranch("bot/../main", "nbot-win-1")).toThrow(/非法/);
  });

  it("infers unique local Git root from workspace Mac bots when rootDir is unset, exposes sync_workspace_repo & push_workspace_branch ONLY to edge employees, enforces 423 HUB_LOCKED, and proxies git_sync / git_push_branch", async () => {
    const hubDir = makeTempDir("hub-h30-e2e-");
    process.env.HUB_BOT_DIR = hubDir;
    delete process.env.HUB_API_TOKEN;

    let locked = false;
    const { dir: repoDir, head1 } = await createSampleGitRepo("hub-h30-inferred-");

    const store = new BotStore(hubDir);
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => locked,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      log: () => {},
      logError: () => {},
    });
    activeManagers.push(manager);

    // Note: default workspace has NO rootDir set!
    expect(store.getWorkspace("ws-default")?.rootDir).toBeUndefined();

    // Two local Mac bots working inside subdirectories of the SAME Git repo
    const macLeader = store.createBot({
      name: "Mac架构师",
      tier: "leader",
      framework: "antigravity",
      frameworkConfig: { workingDir: path.join(repoDir, "packages", "a") },
    });
    store.createBot({
      name: "Mac后端",
      tier: "worker",
      reportsTo: macLeader.id,
      framework: "antigravity",
      frameworkConfig: { workingDir: path.join(repoDir, "packages", "b") },
    });

    // Disabled legacy Mac bot pointing at a DIFFERENT Git repo must NOT pollute active inference!
    const { dir: legacyRepoDir } = await createSampleGitRepo("hub-h30-legacy-");
    store.createBot({
      name: "停用旧项目Bot",
      tier: "worker",
      reportsTo: macLeader.id,
      enabled: false,
      framework: "antigravity",
      frameworkConfig: { workingDir: legacyRepoDir },
    });

    const paired = manager.edgeNodes.pairNode("Win-Dev-30");
    const edgeBot = store.createBot({
      name: "Win边缘员工",
      tier: "worker",
      reportsTo: macLeader.id,
      framework: "opencode",
      frameworkConfig: { workingDir: "D:\\Work\\Demo" },
      executionHost: {
        kind: "edge",
        nodeId: paired.node.pairingId,
        remoteBotId: "nbot-win-30",
        nodeLabel: "Win-Dev-30",
      },
    });

    // 1. Visibility: ONLY edge employee sees sync_workspace_repo / push_workspace_branch
    const localToolNames = listToolsForBot({
      botId: macLeader.id,
      manager,
      restartHandler: requestHubRestart,
      isHubLocked: () => locked,
    }).map((t) => t.name);
    const edgeToolNames = listToolsForBot({
      botId: edgeBot.id,
      manager,
      restartHandler: requestHubRestart,
      isHubLocked: () => locked,
    }).map((t) => t.name);

    expect(localToolNames).not.toContain("sync_workspace_repo");
    expect(localToolNames).not.toContain("push_workspace_branch");
    expect(edgeToolNames).toContain("sync_workspace_repo");
    expect(edgeToolNames).toContain("push_workspace_branch");

    // Onboarding block includes Git sync guidance ONLY for edge employees
    const ws = store.getWorkspace("ws-default");
    const edgeOnboard = buildWorkspaceOnboardingBlock({
      bot: edgeBot,
      workspace: ws,
      blackboardEntries: [],
      scoutConfigured: false,
    });
    const localOnboard = buildWorkspaceOnboardingBlock({
      bot: macLeader,
      workspace: ws,
      blackboardEntries: [],
      scoutConfigured: false,
    });
    expect(edgeOnboard).toContain("sync_workspace_repo");
    expect(edgeOnboard).toContain("push_workspace_branch");
    expect(localOnboard).not.toContain("sync_workspace_repo");

    const server = startHttpServer({ port: 0, host: "127.0.0.1" }, manager);
    activeServers.push(server);
    const httpBase = `http://127.0.0.1:${server.port}`;
    const wsBase = `ws://127.0.0.1:${server.port}`;

    // Connect mock edge node capturing git_sync & git_push_branch RPCs
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const wsClient = new WebSocket(`${wsBase}/ws/node?token=${encodeURIComponent(paired.nodeToken)}`);
    activeSockets.push(wsClient);
    let nodeOnline = false;

    const remoteView: NodeBotView = {
      bot: {
        id: "nbot-win-30",
        name: "Win边缘员工",
        description: "",
        framework: "opencode",
        workingDir: "D:\\Work\\Demo",
        enabled: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      runtime: { status: "running", activeTurns: 0, updatedAt: new Date().toISOString() },
    };

    wsClient.onmessage = (ev) => {
      const frame = JSON.parse(String(ev.data)) as Record<string, unknown>;
      if (frame.type === "hub_welcome") {
        wsClient.send(
          JSON.stringify({
            type: "node_hello",
            nodeId: "node-win-30",
            name: "Win-Dev-30",
            os: "windows",
            arch: "amd64",
            bots: [remoteView],
            ts: new Date().toISOString(),
          }),
        );
        nodeOnline = true;
        return;
      }
      if (frame.type === "rpc_request") {
        const reqId = String(frame.reqId);
        const method = String(frame.method);
        const params = (frame.params ?? {}) as Record<string, unknown>;
        rpcCalls.push({ method, params });

        if (method === "git_sync") {
          wsClient.send(
            JSON.stringify({
              type: "rpc_response",
              reqId,
              ok: true,
              data: {
                botId: "nbot-win-30",
                engine: "builtin",
                remoteName: params.remoteName ?? "origin",
                branch: params.branch ?? "main",
                headCommit: head1,
                synced: true,
              },
            }),
          );
          return;
        }
        if (method === "git_push_branch") {
          wsClient.send(
            JSON.stringify({
              type: "rpc_response",
              reqId,
              ok: true,
              data: {
                botId: "nbot-win-30",
                engine: "builtin",
                remoteName: params.remoteName ?? "origin",
                branch: params.branch,
                commitHash: "abc1234567890",
                pushed: true,
                filesCommitted: 2,
                skippedFiles: [".env"],
              },
            }),
          );
        }
      }
    };
    await waitFor(() => nodeOnline && manager.edgeNodes.getNodeView("node-win-30")?.online === true);

    // 2. REST POST /api/git/repos/sync-workspace infers unique Git root and creates internal bare repo
    const restSync = await fetch(`${httpBase}/api/git/repos/sync-workspace`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceId: "ws-default" }),
    });
    expect(restSync.status).toBe(200);
    const restSyncJson = (await restSync.json()) as {
      ok: boolean;
      data: { mode: string; repoUrl: string; branch: string; headCommit: string; created: boolean };
    };
    expect(restSyncJson.ok).toBe(true);
    expect(restSyncJson.data.mode).toBe("internal");
    expect(restSyncJson.data.repoUrl).toMatch(/^\/git\/ws-default\/.+\.git$/);
    expect(restSyncJson.data.branch).toBe("main");
    expect(restSyncJson.data.headCommit).toBe(head1);
    expect(restSyncJson.data.created).toBe(true);

    // 3. Edge employee calls MCP sync_workspace_repo
    const mcpSyncRes = await callToolForBot(
      {
        botId: edgeBot.id,
        manager,
        restartHandler: requestHubRestart,
        isHubLocked: () => locked,
      },
      "sync_workspace_repo",
      {},
    );
    expect(mcpSyncRes?.isError).toBeUndefined();
    const syncData = JSON.parse(mcpSyncRes!.content[0]?.text ?? "{}") as {
      repoUrl: string;
      branch: string;
      centerHeadCommit: string;
      edgeHeadCommit: string;
      edgeUpToDate: boolean;
      engine: string;
      synced: boolean;
      nextStepHint: string;
    };
    expect(syncData.repoUrl).toBe(restSyncJson.data.repoUrl);
    expect(syncData.branch).toBe("main");
    expect(syncData.centerHeadCommit).toBe(head1);
    expect(syncData.edgeHeadCommit).toBe(head1);
    expect(syncData.edgeUpToDate).toBe(true);
    expect(syncData.engine).toBe("builtin");
    expect(syncData.synced).toBe(true);
    expect(syncData.nextStepHint).toBeTruthy();

    const gitSyncRpc = rpcCalls.find((c) => c.method === "git_sync");
    expect(gitSyncRpc?.params).toMatchObject({
      botId: "nbot-win-30",
      repoUrl: restSyncJson.data.repoUrl,
      remoteName: "hub-internal",
      branch: "main",
    });

    // 4. Edge employee calls MCP push_workspace_branch with short name -> auto-prefixed bot/win-feature
    const mcpPushRes = await callToolForBot(
      {
        botId: edgeBot.id,
        manager,
        restartHandler: requestHubRestart,
        isHubLocked: () => locked,
      },
      "push_workspace_branch",
      { branch: "win-feature", commitMessage: "feat: edge changes" },
    );
    expect(mcpPushRes?.isError).toBeUndefined();
    const pushData = JSON.parse(mcpPushRes!.content[0]?.text ?? "{}") as {
      repoUrl: string;
      branch: string;
      commitHash: string;
      filesCommitted: number;
      skippedFiles: string[];
      pushed: boolean;
    };
    expect(pushData.repoUrl).toBe(restSyncJson.data.repoUrl);
    expect(pushData.branch).toBe("bot/win-feature");
    expect(pushData.commitHash).toBe("abc1234567890");
    expect(pushData.filesCommitted).toBe(2);
    expect(pushData.skippedFiles).toEqual([".env"]);
    expect(pushData.pushed).toBe(true);

    const gitPushRpc = rpcCalls.find((c) => c.method === "git_push_branch");
    expect(gitPushRpc?.params).toMatchObject({
      botId: "nbot-win-30",
      repoUrl: restSyncJson.data.repoUrl,
      remoteName: "hub-internal",
      branch: "bot/win-feature",
      commitMessage: "feat: edge changes",
    });

    // Default branch omitted -> bot/nbot-win-30
    const defaultPushRes = await callToolForBot(
      {
        botId: edgeBot.id,
        manager,
        restartHandler: requestHubRestart,
        isHubLocked: () => locked,
      },
      "push_workspace_branch",
      {},
    );
    expect(defaultPushRes?.isError).toBeUndefined();
    const defaultPushData = JSON.parse(defaultPushRes!.content[0]?.text ?? "{}") as { branch: string };
    expect(defaultPushData.branch).toBe("bot/nbot-win-30");

    // 5. 423 HUB_LOCKED blocks REST sync-workspace and both edge write MCP tools
    locked = true;
    const lockedRest = await fetch(`${httpBase}/api/git/repos/sync-workspace`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(lockedRest.status).toBe(423);

    const lockedSync = await callToolForBot(
      {
        botId: edgeBot.id,
        manager,
        restartHandler: requestHubRestart,
        isHubLocked: () => locked,
      },
      "sync_workspace_repo",
      {},
    );
    expect(lockedSync?.isError).toBe(true);
    expect(lockedSync?.content[0]?.text).toContain("423 HUB_LOCKED");

    const lockedPush = await callToolForBot(
      {
        botId: edgeBot.id,
        manager,
        restartHandler: requestHubRestart,
        isHubLocked: () => locked,
      },
      "push_workspace_branch",
      {},
    );
    expect(lockedPush?.isError).toBe(true);
    expect(lockedPush?.content[0]?.text).toContain("423 HUB_LOCKED");
    locked = false;

    // 6. Workspace gitSync external config persistence & priority
    const patchWs = await fetch(`${httpBase}/api/workspaces/ws-default`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        gitSync: {
          mode: "external",
          repoUrl: "https://git.example.com/team/hub-bot.git",
          defaultBranch: "develop",
        },
      }),
    });
    expect(patchWs.status).toBe(200);
    const extSource = await manager.resolveWorkspaceGitSource("ws-default");
    expect(extSource).toEqual({
      mode: "external",
      workspaceId: "ws-default",
      repoUrl: "https://git.example.com/team/hub-bot.git",
      defaultBranch: "develop",
    });
  });
});
