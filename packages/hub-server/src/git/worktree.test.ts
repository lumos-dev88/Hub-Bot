import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BotRuntimeManager } from "../bots/manager.js";
import { BotStore } from "../bots/store.js";
import { callToolForBot, listToolsForBot } from "../mcp/tool-groups.js";
import { handleBotRoutes } from "../routes/bots.js";
import { handleGitManagementRoutes } from "../routes/git.js";
import { InternalGitStore } from "./store.js";
import {
  cleanupLocalTaskWorktree,
  createLocalTaskWorktree,
  inspectLocalWorktreeStatus,
  isSensitiveWorktreePath,
  pushLocalTaskWorktree,
} from "./worktree.js";

const tempDirs: string[] = [];
const activeManagers: BotRuntimeManager[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGitSync(args: string[], cwd?: string): string {
  const res = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  const stdout = new TextDecoder().decode(res.stdout);
  const stderr = new TextDecoder().decode(res.stderr);
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${res.exitCode}): ${stderr || stdout}`);
  }
  return stdout.trim();
}

function createSampleLocalGitRepo(dir: string): { repoRoot: string; mainCommit: string } {
  fs.mkdirSync(dir, { recursive: true });
  runGitSync(["init", "-b", "main", dir]);
  runGitSync(["-C", dir, "config", "user.name", "Tester"]);
  runGitSync(["-C", dir, "config", "user.email", "tester@example.com"]);
  fs.writeFileSync(path.join(dir, ".gitignore"), "dist/\n", "utf-8");
  fs.writeFileSync(path.join(dir, "README.md"), "# Demo Repo\n", "utf-8");
  fs.mkdirSync(path.join(dir, "packages", "app"), { recursive: true });
  fs.writeFileSync(path.join(dir, "packages", "app", "index.ts"), "export const v = 1;\n", "utf-8");
  runGitSync(["-C", dir, "add", "-A"]);
  runGitSync(["-C", dir, "commit", "-m", "chore: initial commit"]);

  // Create real node_modules dirs at depth 1 and depth 2 to verify symlink reuse
  fs.mkdirSync(path.join(dir, "node_modules", "demo-dep"), { recursive: true });
  fs.writeFileSync(path.join(dir, "node_modules", "demo-dep", "index.js"), "module.exports = 1;\n");
  fs.mkdirSync(path.join(dir, "packages", "app", "node_modules", "sub-dep"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "packages", "app", "node_modules", "sub-dep", "index.js"),
    "module.exports = 2;\n",
  );

  const mainCommit = runGitSync(["-C", dir, "rev-parse", "HEAD"]);
  return { repoRoot: fs.realpathSync(dir), mainCommit };
}

afterEach(async () => {
  while (activeManagers.length > 0) {
    const mgr = activeManagers.pop()!;
    await mgr.stopAll().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});

describe("HUB-39 local worktree lifecycle (worktree.ts)", () => {
  test("isSensitiveWorktreePath detects secrets across nested paths", () => {
    expect(isSensitiveWorktreePath(".env")).toBe(true);
    expect(isSensitiveWorktreePath("config/.env.production")).toBe(true);
    expect(isSensitiveWorktreePath("api-token")).toBe(true);
    expect(isSensitiveWorktreePath("certs/server.pem")).toBe(true);
    expect(isSensitiveWorktreePath("keys/private.key")).toBe(true);
    expect(isSensitiveWorktreePath("auth/credentials.json")).toBe(true);
    expect(isSensitiveWorktreePath("wechat/account.json")).toBe(true);
    expect(isSensitiveWorktreePath("packages/app/index.ts")).toBe(false);
  });

  test("creates isolated worktree from main even when main repo is on a dirty feature branch, symlinks node_modules, excludes via info/exclude without touching .gitignore, and deduplicates names", async () => {
    const root = makeTempDir("hub-wt-create-");
    const hubDir = path.join(root, "hub");
    fs.mkdirSync(hubDir, { recursive: true });
    const { repoRoot, mainCommit } = createSampleLocalGitRepo(path.join(root, "repo"));

    // Switch main repo to a dirty feature branch to verify baseline discipline
    runGitSync(["-C", repoRoot, "checkout", "-b", "feature/dirty-wip"]);
    fs.writeFileSync(path.join(repoRoot, "WIP.txt"), "uncommitted feature work\n", "utf-8");
    const gitignoreBefore = fs.readFileSync(path.join(repoRoot, ".gitignore"), "utf-8");

    // Concurrent creation with identical branchName serializes & auto-deduplicates (-2)
    const [wt1, wt2] = await Promise.all([
      createLocalTaskWorktree({
        hubDir,
        workspaceId: "ws-default",
        repoRoot,
        taskId: "task-a",
        assigneeBotId: "bot-1",
        branchName: "hub-39-feature",
      }),
      createLocalTaskWorktree({
        hubDir,
        workspaceId: "ws-default",
        repoRoot,
        taskId: "task-b",
        assigneeBotId: "bot-2",
        branchName: "hub-39-feature",
      }),
    ]);

    const branches = [wt1.branch, wt2.branch].sort();
    expect(branches).toEqual(["bot/hub-39-feature", "bot/hub-39-feature-2"]);
    expect(wt1.baseBranch).toBe("main");
    expect(wt1.baseCommit).toBe(mainCommit);
    expect(wt2.baseBranch).toBe("main");
    expect(wt2.baseCommit).toBe(mainCommit);

    // Worktree lives strictly inside <hubDir>/worktrees/ws-default/
    expect(wt1.worktreePath.startsWith(fs.realpathSync(path.join(hubDir, "worktrees", "ws-default")))).toBe(true);
    expect(fs.existsSync(path.join(wt1.worktreePath, "WIP.txt"))).toBe(false);

    // Depth 1 & Depth 2 node_modules symlinks created
    expect(fs.lstatSync(path.join(wt1.worktreePath, "node_modules")).isSymbolicLink()).toBe(true);
    expect(
      fs.lstatSync(path.join(wt1.worktreePath, "packages", "app", "node_modules")).isSymbolicLink(),
    ).toBe(true);

    // .gitignore untouched; .git/info/exclude contains `node_modules` exactly once
    expect(fs.readFileSync(path.join(repoRoot, ".gitignore"), "utf-8")).toBe(gitignoreBefore);
    const excludeText = fs.readFileSync(path.join(repoRoot, ".git", "info", "exclude"), "utf-8");
    const nmLines = excludeText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l === "node_modules");
    expect(nmLines.length).toBe(1);

    // Symlinked node_modules does not pollute git status
    const status = await inspectLocalWorktreeStatus(wt1);
    expect(status).toEqual({ exists: true, dirtyCount: 0, aheadCount: 0 });
  });

  test("pushLocalTaskWorktree skips sensitive files, commits safe edits, handles clean+ahead and clean+0-ahead, and cleanup enforces dual gates", async () => {
    const root = makeTempDir("hub-wt-push-");
    const hubDir = path.join(root, "hub");
    fs.mkdirSync(hubDir, { recursive: true });
    const { repoRoot } = createSampleLocalGitRepo(path.join(root, "repo"));
    const gitRepos = new InternalGitStore({ hubDir });

    const wt = await createLocalTaskWorktree({
      hubDir,
      workspaceId: "ws-default",
      repoRoot,
      taskId: "task-push-1",
      assigneeBotId: "bot-dev",
      branchName: "hub-39-push",
    });

    // 1. Clean + 0 ahead -> pushed: false, no error
    const noopPush = await pushLocalTaskWorktree({
      hubDir,
      workspaceId: "ws-default",
      taskId: "task-push-1",
      taskTitle: "测试推送",
      worktree: wt,
      gitRepos,
    });
    expect(noopPush.pushed).toBe(false);
    expect(noopPush.filesCommitted).toBe(0);
    expect(noopPush.note).toBe("工作区与基准分支无新增改动");

    // 2. Write both safe code and sensitive files -> sensitive skipped, safe committed & pushed
    fs.writeFileSync(path.join(wt.worktreePath, "packages", "app", "feature.ts"), "export const ok = true;\n");
    fs.writeFileSync(path.join(wt.worktreePath, ".env"), "SECRET=123\n");
    fs.writeFileSync(path.join(wt.worktreePath, "api-token"), "tok_secret\n");
    fs.writeFileSync(path.join(wt.worktreePath, "priv.key"), "PRIVATE KEY\n");
    fs.writeFileSync(path.join(wt.worktreePath, "credentials.json"), '{"k":"v"}\n');

    const push1 = await pushLocalTaskWorktree({
      hubDir,
      workspaceId: "ws-default",
      taskId: "task-push-1",
      taskTitle: "新增特性",
      worktree: wt,
      gitRepos,
    });
    expect(push1.pushed).toBe(true);
    expect(push1.filesCommitted).toBe(1);
    expect(push1.skippedFiles.sort()).toEqual([".env", "api-token", "credentials.json", "priv.key"]);
    expect(push1.branch).toBe("bot/hub-39-push");

    // Verify bare repo contains feature.ts and does NOT contain any sensitive file
    const diff1 = await gitRepos.diffRefs("ws-default", wt.repoName, "main", wt.branch);
    expect(diff1.files.map((f) => f.path)).toEqual(["packages/app/feature.ts"]);
    expect(diff1.baseCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(diff1.headCommit).toBe(push1.commitHash);

    // Remove the skipped untracked sensitive files before testing clean+ahead manual commit
    for (const f of [".env", "api-token", "priv.key", "credentials.json"]) {
      fs.rmSync(path.join(wt.worktreePath, f));
    }

    // 3. Clean worktree with manual local commit ahead -> pushes cleanly without "nothing to commit"
    fs.writeFileSync(path.join(wt.worktreePath, "packages", "app", "second.ts"), "export const s = 2;\n");
    runGitSync(["-C", wt.worktreePath, "add", "packages/app/second.ts"]);
    runGitSync(["-C", wt.worktreePath, "commit", "-m", "feat: manual commit"]);
    const manualHead = runGitSync(["-C", wt.worktreePath, "rev-parse", "HEAD"]);

    // Before pushing manualHead, non-force cleanup MUST reject with 409 CONFLICT (unpushed commits)
    await expect(
      cleanupLocalTaskWorktree({
        hubDir,
        workspaceId: "ws-default",
        worktree: { ...wt, pushedCommit: push1.commitHash },
        gitRepos,
        force: false,
      }),
    ).rejects.toMatchObject({ status: 409, code: "CONFLICT" });

    // Push clean+ahead manual commit
    const push2 = await pushLocalTaskWorktree({
      hubDir,
      workspaceId: "ws-default",
      taskId: "task-push-1",
      taskTitle: "手动提交推送",
      worktree: wt,
      gitRepos,
    });
    expect(push2.pushed).toBe(true);
    expect(push2.filesCommitted).toBe(0);
    expect(push2.commitHash).toBe(manualHead);

    // 4. Busy bot blocks non-force cleanup with 409
    await expect(
      cleanupLocalTaskWorktree({
        hubDir,
        workspaceId: "ws-default",
        worktree: { ...wt, pushedCommit: manualHead },
        gitRepos,
        force: false,
        isBotBusy: () => true,
      }),
    ).rejects.toMatchObject({ status: 409, code: "CONFLICT" });

    // 5. Dirty file blocks non-force cleanup with 409
    fs.writeFileSync(path.join(wt.worktreePath, "scratch.tmp"), "dirty\n");
    await expect(
      cleanupLocalTaskWorktree({
        hubDir,
        workspaceId: "ws-default",
        worktree: { ...wt, pushedCommit: manualHead },
        gitRepos,
        force: false,
      }),
    ).rejects.toMatchObject({ status: 409, code: "CONFLICT" });

    // 6. Clean + pushed + idle -> cleanup succeeds and deletes local bot/* branch
    fs.rmSync(path.join(wt.worktreePath, "scratch.tmp"));
    const cleaned = await cleanupLocalTaskWorktree({
      hubDir,
      workspaceId: "ws-default",
      worktree: { ...wt, pushedCommit: manualHead },
      gitRepos,
      force: false,
      isBotBusy: () => false,
    });
    expect(cleaned).toEqual({ cleaned: true, deletedLocalBranch: true });
    expect(fs.existsSync(wt.worktreePath)).toBe(false);
    const localBranches = runGitSync(["-C", repoRoot, "branch", "--list", wt.branch]);
    expect(localBranches).toBe("");
  });
});

describe("HUB-39 expectedHeadSha fence, createTeamTaskAsync, MCP visibility & REST routes", () => {
  test("expectedHeadSha rejects stale SHA with 409 HEAD_MISMATCH (0 mutations) and reconciles worktrees after merge", async () => {
    const root = makeTempDir("hub-wt-e2e-");
    const hubDir = path.join(root, "hub");
    fs.mkdirSync(hubDir, { recursive: true });
    const { repoRoot } = createSampleLocalGitRepo(path.join(root, "repo"));

    const store = new BotStore(hubDir);
    store.updateWorkspace("ws-default", { rootDir: repoRoot });

    const leader = store.createBot({
      workspaceId: "ws-default",
      name: "项目架构师",
      tier: "leader",
      framework: "codex",
      frameworkConfig: { workingDir: repoRoot },
    });
    const workerA = store.createBot({
      workspaceId: "ws-default",
      name: "后端A",
      tier: "worker",
      reportsTo: leader.id,
      framework: "codex",
      frameworkConfig: { workingDir: repoRoot },
    });
    const workerB = store.createBot({
      workspaceId: "ws-default",
      name: "后端B",
      tier: "worker",
      reportsTo: leader.id,
      framework: "codex",
      frameworkConfig: { workingDir: repoRoot },
    });

    let locked = false;
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => locked,
      createAdapter: () =>
        ({
          start: async () => {},
          stop: async () => {},
          sendPrompt: async () => ({ reply: "ok" }),
          cancel: async () => {},
          resetSession: async () => {},
          health: () => ({ ok: true, state: "ready" as const }),
        }) as never,
    });
    activeManagers.push(manager);

    const mkCtx = (botId: string) => ({
      botId,
      manager,
      restartHandler: () => ({ ok: true, jobId: "noop" }) as never,
      isHubLocked: () => locked,
    });
    const callMcp = async (botId: string, name: string, args: Record<string, unknown>) => {
      const res = await callToolForBot(mkCtx(botId), name, args);
      expect(res).not.toBeNull();
      return res!;
    };

    // Zero edge nodes & no worktree/bare repo yet -> workerA & leader do NOT see node_inspect_changes or push_workspace_branch
    const toolsWorkerBefore = listToolsForBot(mkCtx(workerA.id)).map((t) => t.name);
    expect(toolsWorkerBefore).not.toContain("push_workspace_branch");
    expect(toolsWorkerBefore).not.toContain("node_inspect_changes");
    expect(toolsWorkerBefore).not.toContain("git_review_branch");

    // 1. Create isolated worktree task for workerA via REST POST /api/swarm/tasks
    const createReq = new Request("http://127.0.0.1:9900/api/swarm/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        callerBotId: leader.id,
        title: "实现隔离特性 A",
        description: "在隔离 worktree 中完成特性 A",
        assignee: workerA.id,
        guidedDirs: [repoRoot, path.join(repoRoot, "packages", "app")],
        isolation: "worktree",
        branchName: "hub-39-a",
        notifyAssignee: true,
      }),
    });
    const createRes = await handleBotRoutes(createReq, "/swarm/tasks", manager, "req-create-wt");
    expect(createRes?.status).toBe(201);
    const createJson = (await createRes!.json()) as {
      ok: boolean;
      data: {
        task: {
          id: string;
          guidedDirs?: string[];
          worktree?: { branch: string; worktreePath: string; status: string; repoName: string };
        };
      };
    };
    expect(createJson.ok).toBe(true);
    const taskA = createJson.data.task;
    expect(taskA.worktree?.branch).toBe("bot/hub-39-a");
    expect(taskA.worktree?.status).toBe("active");
    // Shared repoRoot and its subdir MUST be replaced by worktreePath at index 0
    expect(taskA.guidedDirs).toEqual([taskA.worktree!.worktreePath]);

    // Assign mail mentions worktree path, branch, and push_workspace_branch
    const mailA = store.listMailboxMessages(workerA.id, { status: "all" });
    expect(mailA.length).toBe(1);
    expect(mailA[0]!.body).toContain(taskA.worktree!.worktreePath);
    expect(mailA[0]!.body).toContain("bot/hub-39-a");
    expect(mailA[0]!.body).toContain("push_workspace_branch");

    // 2. MCP tool visibility check (pure single-host, 0 edge nodes!)
    const toolsWorkerA = listToolsForBot(mkCtx(workerA.id)).map((t) => t.name);
    expect(toolsWorkerA).toContain("push_workspace_branch");
    expect(toolsWorkerA).not.toContain("git_review_branch");
    expect(toolsWorkerA).not.toContain("git_merge_branch");
    expect(toolsWorkerA).not.toContain("node_inspect_changes");

    // workerB has NO active worktree task -> MUST NOT see push_workspace_branch
    const toolsWorkerB = listToolsForBot(mkCtx(workerB.id)).map((t) => t.name);
    expect(toolsWorkerB).not.toContain("push_workspace_branch");

    // Local L1 leader sees git_review_branch & git_merge_branch even with 0 edge nodes (and NOT node_inspect_changes)
    const toolsLeader = listToolsForBot(mkCtx(leader.id)).map((t) => t.name);
    expect(toolsLeader).toContain("git_review_branch");
    expect(toolsLeader).toContain("git_merge_branch");
    expect(toolsLeader).not.toContain("node_inspect_changes");

    // workerB calling push_workspace_branch with workerA's taskId -> 403 FORBIDDEN
    const crossPush = await callMcp(workerB.id, "push_workspace_branch", {
      taskId: taskA.id,
    });
    expect(crossPush.isError).toBe(true);
    expect(crossPush.content[0]?.text).toContain("403 FORBIDDEN");

    // 3. workerA edits file in worktree and pushes via MCP push_workspace_branch
    fs.writeFileSync(
      path.join(taskA.worktree!.worktreePath, "packages", "app", "a.ts"),
      "export const a = 1;\n",
    );
    const mcpPush1 = await callMcp(workerA.id, "push_workspace_branch", {
      commitMessage: "feat: add a.ts",
    });
    expect(mcpPush1.isError).toBeFalsy();
    const push1Data = JSON.parse(mcpPush1.content[0]!.text!) as {
      pushed: boolean;
      commitHash: string;
      branch: string;
      repoName: string;
    };
    expect(push1Data.pushed).toBe(true);
    expect(push1Data.branch).toBe("bot/hub-39-a");

    // Task record persisted pushedCommit & pushedAt
    const taskAAfterPush = store.getSwarmTask(taskA.id);
    expect(taskAAfterPush?.worktree?.pushedCommit).toBe(push1Data.commitHash);
    expect(taskAAfterPush?.worktree?.pushedAt).toBeTruthy();

    // 4. GET /api/git/worktrees returns accurate read-only status
    const listWtRes = await handleGitManagementRoutes(
      new Request("http://127.0.0.1:9900/api/git/worktrees?workspaceId=ws-default"),
      "/git/worktrees",
      manager,
      "req-list-wt",
    );
    expect(listWtRes?.status).toBe(200);
    const listWtJson = (await listWtRes!.json()) as {
      ok: boolean;
      data: {
        workspaceId: string;
        worktrees: Array<{
          taskId: string;
          branch: string;
          exists: boolean;
          dirtyCount: number;
          aheadCount: number;
          pushedCommit?: string;
        }>;
      };
    };
    expect(listWtJson.data.worktrees.length).toBe(1);
    expect(listWtJson.data.worktrees[0]).toMatchObject({
      taskId: taskA.id,
      branch: "bot/hub-39-a",
      exists: true,
      dirtyCount: 0,
      aheadCount: 1,
      pushedCommit: push1Data.commitHash,
    });

    // 5. L1 reviews via MCP git_review_branch -> captures headCommit
    const reviewRes = await callMcp(leader.id, "git_review_branch", {
      sourceBranch: "bot/hub-39-a",
    });
    expect(reviewRes.isError).toBeFalsy();
    const reviewData = JSON.parse(reviewRes.content[0]!.text!) as {
      headCommit: string;
      baseCommit: string;
    };
    expect(reviewData.headCommit).toBe(push1Data.commitHash);
    expect(reviewData.baseCommit).toMatch(/^[0-9a-f]{40}$/);

    // 6. workerA pushes a SECOND commit after L1's review (simulating drift!)
    fs.writeFileSync(
      path.join(taskA.worktree!.worktreePath, "packages", "app", "a.ts"),
      "export const a = 2;\n",
    );
    const mcpPush2 = await callMcp(workerA.id, "push_workspace_branch", {
      taskId: taskA.id,
      commitMessage: "feat: bump a to 2",
    });
    expect(mcpPush2.isError).toBeFalsy();
    const push2Data = JSON.parse(mcpPush2.content[0]!.text!) as { commitHash: string };
    expect(push2Data.commitHash).not.toBe(push1Data.commitHash);

    // 7. REST merge with stale expectedHeadSha -> 409 HEAD_MISMATCH, 0 mutations to bare or main
    const mainBeforeStaleMerge = runGitSync(["-C", repoRoot, "rev-parse", "main"]);
    const staleMergeRes = await handleGitManagementRoutes(
      new Request(
        `http://127.0.0.1:9900/api/git/repos/ws-default/${encodeURIComponent(push1Data.repoName)}/merge`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            sourceBranch: "bot/hub-39-a",
            expectedHeadSha: push1Data.commitHash.slice(0, 12),
          }),
        },
      ),
      `/git/repos/ws-default/${encodeURIComponent(push1Data.repoName)}/merge`,
      manager,
      "req-stale-merge",
    );
    expect(staleMergeRes?.status).toBe(409);
    const staleJson = (await staleMergeRes!.json()) as {
      ok: false;
      error: {
        code: string;
        details: { expectedHeadSha: string; actualHeadSha: string; sourceBranch: string };
      };
    };
    expect(staleJson.error.code).toBe("HEAD_MISMATCH");
    expect(staleJson.error.details).toEqual({
      expectedHeadSha: push1Data.commitHash.slice(0, 12),
      actualHeadSha: push2Data.commitHash,
      sourceBranch: "bot/hub-39-a",
    });
    expect(runGitSync(["-C", repoRoot, "rev-parse", "main"])).toBe(mainBeforeStaleMerge);

    // Also test invalid expectedHeadSha -> 400 VALIDATION_ERROR
    await expect(
      manager.gitRepos.mergeBranchIntoMain({
        workspaceId: "ws-default",
        name: push1Data.repoName,
        sourceBranch: "bot/hub-39-a",
        expectedHeadSha: "not-a-sha!",
      }),
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR" });

    // Also test MCP git_merge_branch returns structured HEAD_MISMATCH JSON
    const mcpStaleMerge = await callMcp(leader.id, "git_merge_branch", {
      sourceBranch: "bot/hub-39-a",
      expectedHeadSha: push1Data.commitHash,
    });
    expect(mcpStaleMerge.isError).toBe(true);
    const mcpStaleObj = JSON.parse(mcpStaleMerge.content[0]!.text!) as {
      error: { code: string; details: { actualHeadSha: string } };
    };
    expect(mcpStaleObj.error.code).toBe("HEAD_MISMATCH");
    expect(mcpStaleObj.error.details.actualHeadSha).toBe(push2Data.commitHash);

    // 8. MCP git_merge_branch with latest expectedHeadSha prefix -> succeeds & auto-cleans clean idle worktree!
    const mcpGoodMerge = await callMcp(leader.id, "git_merge_branch", {
      sourceBranch: "bot/hub-39-a",
      expectedHeadSha: push2Data.commitHash.slice(0, 8),
    });
    expect(mcpGoodMerge.isError).toBeFalsy();
    const goodMergeData = JSON.parse(mcpGoodMerge.content[0]!.text!) as {
      mergedCommit: string;
      localSyncStatus: string;
      cleanedWorktreeTaskIds?: string[];
    };
    expect(goodMergeData.localSyncStatus).toBe("synced");
    expect(goodMergeData.cleanedWorktreeTaskIds).toEqual([taskA.id]);

    // Task worktree marked cleaned and directory removed
    const taskAAfterMerge = store.getSwarmTask(taskA.id);
    expect(taskAAfterMerge?.worktree?.status).toBe("cleaned");
    expect(taskAAfterMerge?.worktree?.mergedCommit).toBe(goodMergeData.mergedCommit);
    expect(fs.existsSync(taskA.worktree!.worktreePath)).toBe(false);

    // Main repo now has packages/app/a.ts with `export const a = 2;`
    expect(fs.readFileSync(path.join(repoRoot, "packages", "app", "a.ts"), "utf-8")).toBe(
      "export const a = 2;\n",
    );

    // 9. Merge with dirty worktree -> preserves directory & returns worktreeCleanupWarnings; then REST DELETE force=true cleans it
    const { task: taskB } = await manager.createTeamTaskAsync(leader.id, {
      title: "脏现场保留测试",
      assignee: workerB.id,
      isolation: "worktree",
      branchName: "hub-39-b",
      notifyAssignee: false,
    });
    fs.writeFileSync(
      path.join(taskB.worktree!.worktreePath, "packages", "app", "b.ts"),
      "export const b = 1;\n",
    );
    const pushB = await manager.pushLocalWorktreeBranchForBot(workerB.id, { taskId: taskB.id });
    expect(pushB.pushed).toBe(true);
    // Leave an uncommitted dirty file in taskB's worktree before merge
    fs.writeFileSync(path.join(taskB.worktree!.worktreePath, "UNSAVED.txt"), "keep me\n");

    const mergeBRes = await handleGitManagementRoutes(
      new Request(
        `http://127.0.0.1:9900/api/git/repos/ws-default/${encodeURIComponent(pushB.repoName)}/merge`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            sourceBranch: taskB.worktree!.branch,
            expectedHeadSha: pushB.commitHash,
          }),
        },
      ),
      `/git/repos/ws-default/${encodeURIComponent(pushB.repoName)}/merge`,
      manager,
      "req-merge-b",
    );
    expect(mergeBRes?.status).toBe(200);
    const mergeBJson = (await mergeBRes!.json()) as {
      data: {
        cleanedWorktreeTaskIds?: string[];
        worktreeCleanupWarnings?: Array<{ taskId: string; reason: string }>;
      };
    };
    expect(mergeBJson.data.cleanedWorktreeTaskIds).toBeUndefined();
    expect(mergeBJson.data.worktreeCleanupWarnings?.length).toBe(1);
    expect(mergeBJson.data.worktreeCleanupWarnings?.[0]?.taskId).toBe(taskB.id);
    // Worktree directory safely preserved with status="merged"
    expect(fs.existsSync(taskB.worktree!.worktreePath)).toBe(true);
    expect(store.getSwarmTask(taskB.id)?.worktree?.status).toBe("merged");

    // DELETE without force -> 409 CONFLICT
    const delNoForce = await handleGitManagementRoutes(
      new Request(`http://127.0.0.1:9900/api/git/worktrees/${taskB.id}`, { method: "DELETE" }),
      `/git/worktrees/${taskB.id}`,
      manager,
      "req-del-no-force",
    );
    expect(delNoForce?.status).toBe(409);

    // Hub locked -> 423 HUB_LOCKED on DELETE /api/git/worktrees/:taskId
    locked = true;
    const delLocked = await handleGitManagementRoutes(
      new Request(`http://127.0.0.1:9900/api/git/worktrees/${taskB.id}?force=true`, {
        method: "DELETE",
      }),
      `/git/worktrees/${taskB.id}`,
      manager,
      "req-del-locked",
    );
    expect(delLocked?.status).toBe(423);
    locked = false;

    // DELETE with force=true -> 200 cleaned
    const delForce = await handleGitManagementRoutes(
      new Request(`http://127.0.0.1:9900/api/git/worktrees/${taskB.id}?force=true`, {
        method: "DELETE",
      }),
      `/git/worktrees/${taskB.id}`,
      manager,
      "req-del-force",
    );
    expect(delForce?.status).toBe(200);
    const delForceJson = (await delForce!.json()) as {
      data: { cleaned: boolean; taskId: string; branch: string; deletedLocalBranch: boolean };
    };
    expect(delForceJson.data).toMatchObject({
      cleaned: true,
      taskId: taskB.id,
      branch: taskB.worktree!.branch,
      deletedLocalBranch: true,
    });
    expect(fs.existsSync(taskB.worktree!.worktreePath)).toBe(false);
    expect(store.getSwarmTask(taskB.id)?.worktree?.status).toBe("cleaned");

    // 10. Multi-task ambiguity: local bot with 2 active worktrees calling push without taskId -> 400 listing candidates
    const { task: m1 } = await manager.createTeamTaskAsync(leader.id, {
      title: "并行任务 1",
      assignee: workerA.id,
      isolation: "worktree",
      branchName: "multi-1",
      notifyAssignee: false,
    });
    const { task: m2 } = await manager.createTeamTaskAsync(leader.id, {
      title: "并行任务 2",
      assignee: workerA.id,
      isolation: "worktree",
      branchName: "multi-2",
      notifyAssignee: false,
    });
    const ambiguousPush = await callMcp(workerA.id, "push_workspace_branch", {});
    expect(ambiguousPush.isError).toBe(true);
    expect(ambiguousPush.content[0]?.text).toContain("400 VALIDATION_ERROR");
    expect(ambiguousPush.content[0]?.text).toContain(m1.id);
    expect(ambiguousPush.content[0]?.text).toContain(m2.id);

    // 11. Edge bot with isolation="worktree" -> does NOT create local worktree, suggests bot/* branch in mail
    const edgeBot = store.createBot({
      workspaceId: "ws-default",
      name: "边缘员工",
      tier: "worker",
      reportsTo: leader.id,
      framework: "codex",
      frameworkConfig: { workingDir: "/remote/win/repo" },
      executionHost: {
        kind: "edge",
        nodeId: "pair-win-1",
        remoteBotId: "win-worker",
      },
    });
    const { task: edgeTask } = await manager.createTeamTaskAsync(leader.id, {
      title: "边缘任务隔离",
      assignee: edgeBot.id,
      isolation: "worktree",
      branchName: "win-fix",
      notifyAssignee: true,
    });
    expect(edgeTask.worktree).toBeUndefined();
    const edgeMail = store.listMailboxMessages(edgeBot.id, { status: "all" });
    expect(edgeMail.length).toBe(1);
    expect(edgeMail[0]!.body).toContain("bot/win-fix");
    expect(edgeMail[0]!.body).toContain("sync_workspace_repo");
    expect(edgeMail[0]!.body).toContain("push_workspace_branch");

    // 12. Self-healing on task completion: if CLI already removed a worktree directory,
    //     updateTeamTask(completed) automatically reconciles worktree.status -> "cleaned",
    //     while a completed task whose directory STILL exists on disk remains "active".
    fs.rmSync(m1.worktree!.worktreePath, { recursive: true, force: true });
    const completedMissing = manager.updateTeamTask(m1.id, { status: "completed" }, "ws-default", leader.id);
    expect(completedMissing.worktree?.status).toBe("cleaned");
    expect(completedMissing.worktree?.cleanedAt).toBeTruthy();

    expect(fs.existsSync(m2.worktree!.worktreePath)).toBe(true);
    const completedStillExists = manager.updateTeamTask(m2.id, { status: "completed" }, "ws-default", leader.id);
    expect(completedStillExists.worktree?.status).toBe("active");
  });
});
