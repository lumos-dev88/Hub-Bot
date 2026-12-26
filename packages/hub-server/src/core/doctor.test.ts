import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "bun";
import { requestHubRestart, syncSourceIntoRuntime } from "../bots/hub-restart.js";
import { BotRuntimeManager } from "../bots/manager.js";
import { BotStore } from "../bots/store.js";
import type { WsBotSocketData } from "../bots/types.js";
import { startHttpServer } from "../http-server.js";
import { callToolForBot } from "../mcp/tool-groups.js";
import type { NodeBotView } from "../nodes/types.js";
import { closeAllBotWebSockets } from "../routes/bots.js";
import {
  isEdgeVersionOutdated,
  resetExpectedEdgeVersionCacheForTests,
  resolveExpectedEdgeVersion,
  runHubDoctor,
  type HubDoctorFixResult,
  type HubDoctorReport,
} from "./doctor.js";

const tempDirs: string[] = [];
const activeManagers: BotRuntimeManager[] = [];
const activeServers: Array<Server<WsBotSocketData>> = [];
const activeSockets: WebSocket[] = [];

const savedEnv = {
  HUB_BOT_DIR: process.env.HUB_BOT_DIR,
  FORGE_HUB_DIR: process.env.FORGE_HUB_DIR,
  HUB_API_TOKEN: process.env.HUB_API_TOKEN,
  HUB_NODE_EXPECTED_VERSION: process.env.HUB_NODE_EXPECTED_VERSION,
};

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function restoreEnv(): void {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetExpectedEdgeVersionCacheForTests();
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

describe("HUB-35 — Center 8-Point Doctor, Safe Auto-Fix, Edge Version Outdated & Dirty Sync Branch Hint", () => {
  it("runs all 8 read-only doctor checks without mutating disk, enforces 423 HUB_LOCKED on /api/doctor/fix, tightens 0600, and backs up *.tmp without deletion", async () => {
    const hubDir = makeTempDir("hub35-doctor-");
    process.env.HUB_BOT_DIR = hubDir;
    process.env.HUB_API_TOKEN = "hub35-secret-token-xyz";
    process.env.HUB_NODE_EXPECTED_VERSION = "fca0d85";

    const store = new BotStore(hubDir);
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
      Authorization: "Bearer hub35-secret-token-xyz",
      "Content-Type": "application/json",
    };

    // Seed anomalies in isolated tmp hubDir:
    // 1. Loose permissions (0644) on sensitive files
    const apiTokenPath = path.join(hubDir, "api-token");
    const ttsPath = path.join(hubDir, "tts-config.json");
    fs.writeFileSync(apiTokenPath, "hub35-secret-token-xyz", { mode: 0o644 });
    fs.chmodSync(apiTokenPath, 0o644);
    fs.writeFileSync(ttsPath, JSON.stringify({ apiKey: "sk-super-secret-value-123456" }), { mode: 0o644 });
    fs.chmodSync(ttsPath, 0o644);

    // 2. Orphan *.tmp files at root and inside state/
    const rootTmp = path.join(hubDir, "orphan-root.tmp");
    const stateTmp = path.join(hubDir, "state", "bots.json.tmp");
    fs.mkdirSync(path.join(hubDir, "state"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(rootTmp, "root-tmp-important-data", "utf-8");
    fs.writeFileSync(stateTmp, "state-tmp-important-data", "utf-8");

    // 3. Stray src/ at hub root & incomplete package/ dir
    fs.mkdirSync(path.join(hubDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(hubDir, "package", "packages", "hub-server"), { recursive: true });

    // 4. Corrupted state JSON
    fs.writeFileSync(path.join(hubDir, "state", "git-repos.json"), "{broken-json", "utf-8");

    // 5. While locked: GET /api/doctor MUST still return 200 and flag hub_lock_status; POST /api/doctor/fix MUST return 423 HUB_LOCKED
    locked = true;
    const lockedDoctorRes = await fetch(`${baseUrl}/api/doctor`, { headers: authHeaders });
    expect(lockedDoctorRes.status).toBe(200);
    const lockedDocJson = (await lockedDoctorRes.json()) as {
      ok: boolean;
      data: HubDoctorReport;
    };
    expect(lockedDocJson.ok).toBe(true);
    const doc = lockedDocJson.data;
    expect(doc.expectedEdgeVersion).toBe("fca0d85");
    expect(doc.checks.map((c) => c.id)).toEqual([
      "hub_dir_layout",
      "secret_permissions",
      "temp_files",
      "state_files_json",
      "runtime_package_sync",
      "edge_nodes_health",
      "mcp_gateway_health",
      "hub_lock_status",
    ]);

    const byId = new Map(doc.checks.map((c) => [c.id, c]));
    expect(byId.get("hub_dir_layout")?.status).toBe("warn");
    expect(byId.get("secret_permissions")?.status).toBe("warn");
    expect(byId.get("secret_permissions")?.fixable).toBe(true);
    expect(byId.get("temp_files")?.status).toBe("warn");
    expect(byId.get("temp_files")?.fixable).toBe(true);
    expect(byId.get("state_files_json")?.status).toBe("error");
    expect(byId.get("runtime_package_sync")?.status).toBe("warn");
    expect(byId.get("hub_lock_status")?.status).toBe("warn");
    expect(doc.summary.fixable).toBe(2);
    expect(doc.summary.status).toBe("error");

    // Pure read-only invariant: backups/ MUST NOT have been created by GET /api/doctor, and zero secret leakage
    expect(fs.existsSync(path.join(hubDir, "backups"))).toBe(false);
    expect(JSON.stringify(doc)).not.toContain("sk-super-secret-value-123456");
    expect(JSON.stringify(doc)).not.toContain("hub35-secret-token-xyz");

    // POST /api/doctor/fix blocked by 423 HUB_LOCKED when locked
    const lockedFixRes = await fetch(`${baseUrl}/api/doctor/fix`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(lockedFixRes.status).toBe(423);
    expect(fs.existsSync(rootTmp)).toBe(true);
    expect(fs.statSync(apiTokenPath).mode & 0o777).toBe(0o644);

    // Unlock -> POST /api/doctor/fix safely tightens 0600 and moves *.tmp into backups/doctor-tmp-<ts>/
    locked = false;
    const fixRes = await fetch(`${baseUrl}/api/doctor/fix`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(fixRes.status).toBe(200);
    const fixJson = (await fixRes.json()) as {
      ok: boolean;
      data: HubDoctorFixResult;
    };
    expect(fixJson.ok).toBe(true);
    expect(fixJson.data.fixed.length).toBeGreaterThanOrEqual(4);

    // Permissions tightened to 0600
    expect(fs.statSync(apiTokenPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(ttsPath).mode & 0o777).toBe(0o600);

    // Orphan *.tmp files removed from original paths AND safely preserved under backups/doctor-tmp-<ts>/
    expect(fs.existsSync(rootTmp)).toBe(false);
    expect(fs.existsSync(stateTmp)).toBe(false);
    const backupDirs = fs
      .readdirSync(path.join(hubDir, "backups"))
      .filter((d) => d.startsWith("doctor-tmp-"));
    expect(backupDirs).toHaveLength(1);
    const backupRoot = path.join(hubDir, "backups", backupDirs[0]!);
    expect(fs.readFileSync(path.join(backupRoot, "orphan-root.tmp"), "utf-8")).toBe(
      "root-tmp-important-data",
    );
    expect(fs.readFileSync(path.join(backupRoot, "state", "bots.json.tmp"), "utf-8")).toBe(
      "state-tmp-important-data",
    );

    // Refreshed report confirms secret_permissions & temp_files are now "ok" and backed-up tmp is NOT re-flagged
    const afterById = new Map(fixJson.data.report.checks.map((c) => [c.id, c]));
    expect(afterById.get("secret_permissions")?.status).toBe("ok");
    expect(afterById.get("temp_files")?.status).toBe("ok");
    expect(afterById.get("hub_lock_status")?.status).toBe("ok");
    expect(fixJson.data.report.summary.fixable).toBe(0);
  });

  it("annotates GET /api/nodes with expectedEdgeVersion & versionOutdated and returns suggestedCheckoutBranch + suggestion on sync_workspace_repo dirtySkippedFf", async () => {
    // Pure helper unit assertions
    expect(isEdgeVersionOutdated({ online: true, version: "6d877c9" }, "fca0d85")).toBe(true);
    expect(isEdgeVersionOutdated({ online: true, version: "0.1.0-dev" }, "fca0d85")).toBe(true);
    expect(isEdgeVersionOutdated({ online: true, version: undefined }, "fca0d85")).toBe(true);
    expect(isEdgeVersionOutdated({ online: true, version: "fca0d85" }, "fca0d85")).toBe(false);
    expect(isEdgeVersionOutdated({ online: false, version: "6d877c9" }, "fca0d85")).toBe(false);
    expect(isEdgeVersionOutdated({ online: true, version: "6d877c9" }, null)).toBe(false);

    const hubDir = makeTempDir("hub35-nodes-");
    const repoDir = makeTempDir("hub35-git-repo-");
    try {
      await execGit(["init", "--initial-branch=main", repoDir]);
    } catch {
      await execGit(["init", repoDir]);
      await execGit(["checkout", "-b", "main"], repoDir);
    }
    await execGit(["config", "user.name", "Test"], repoDir);
    await execGit(["config", "user.email", "test@local"], repoDir);
    fs.writeFileSync(path.join(repoDir, "README.md"), "# demo\n", "utf-8");
    await execGit(["add", "-A"], repoDir);
    await execGit(["commit", "-m", "init"], repoDir);
    const head1 = await execGit(["rev-parse", "HEAD"], repoDir);

    process.env.HUB_BOT_DIR = hubDir;
    process.env.HUB_API_TOKEN = "hub35-nodes-token";
    process.env.HUB_NODE_EXPECTED_VERSION = "fca0d85";

    const store = new BotStore(hubDir);
    store.updateWorkspace("ws-default", { rootDir: repoDir });

    const manager = new BotRuntimeManager({
      store,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      log: () => {},
      logError: () => {},
    });
    activeManagers.push(manager);

    const server = startHttpServer({ port: 0, host: "127.0.0.1" }, manager);
    activeServers.push(server);
    const baseUrl = `http://127.0.0.1:${server.port}`;
    const authHeaders = { Authorization: "Bearer hub35-nodes-token" };

    // Pair 3 nodes: (1) online outdated, (2) online up-to-date, (3) offline
    const pOld = manager.edgeNodes.pairNode("Win-Old");
    const pCurrent = manager.edgeNodes.pairNode("Win-Current");
    const pOffline = manager.edgeNodes.pairNode("Win-Offline");

    const remoteBot: NodeBotView = {
      bot: {
        id: "nbot-dirty-35",
        name: "WinDirty",
        description: "",
        framework: "antigravity",
        workingDir: "D:\\code\\test",
        enabled: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      runtime: { status: "running", activeTurns: 0, updatedAt: new Date().toISOString() },
    };

    const connectMockNode = (token: string, nodeId: string, name: string, version: string) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${server.port}/ws/node?token=${encodeURIComponent(token)}`,
      );
      activeSockets.push(ws);
      ws.onmessage = (ev) => {
        const frame = JSON.parse(String(ev.data)) as Record<string, unknown>;
        if (frame.type === "hub_welcome") {
          ws.send(
            JSON.stringify({
              type: "node_hello",
              nodeId,
              name,
              os: "windows",
              arch: "amd64",
              version,
              bots: nodeId === "node-old-35" ? [remoteBot] : [],
              ts: new Date().toISOString(),
            }),
          );
          return;
        }
        if (frame.type === "rpc_request" && frame.method === "git_sync") {
          ws.send(
            JSON.stringify({
              type: "rpc_response",
              reqId: frame.reqId,
              ok: true,
              data: {
                engine: "system",
                remoteName: "hub-internal",
                branch: "main",
                headCommit: head1,
                synced: true,
                fastForwarded: false,
                dirtySkippedFf: true,
                behindCount: 2,
                aheadCount: 0,
              },
            }),
          );
        }
      };
    };

    connectMockNode(pOld.nodeToken, "node-old-35", "Win-Old", "6d877c9");
    connectMockNode(pCurrent.nodeToken, "node-curr-35", "Win-Current", "fca0d85");

    await waitFor(
      () =>
        manager.edgeNodes.getNodeView(pOld.node.pairingId)?.online === true &&
        manager.edgeNodes.getNodeView(pCurrent.node.pairingId)?.online === true,
    );

    const nodesRes = await fetch(`${baseUrl}/api/nodes`, { headers: authHeaders });
    expect(nodesRes.status).toBe(200);
    const nodesJson = (await nodesRes.json()) as {
      ok: boolean;
      data: {
        expectedEdgeVersion: string | null;
        nodes: Array<{ pairingId: string; online: boolean; version?: string; versionOutdated?: boolean }>;
      };
    };
    expect(nodesJson.ok).toBe(true);
    expect(nodesJson.data.expectedEdgeVersion).toBe("fca0d85");

    const byPairing = new Map(nodesJson.data.nodes.map((n) => [n.pairingId, n]));
    expect(byPairing.get(pOld.node.pairingId)?.versionOutdated).toBe(true);
    expect(byPairing.get(pCurrent.node.pairingId)?.versionOutdated).toBe(false);
    expect(byPairing.get(pOffline.node.pairingId)?.versionOutdated).toBe(false);

    // Doctor edge_nodes_health also flags version outdated + offline
    const doctorReport = runHubDoctor(manager, { expectedEdgeVersion: "fca0d85" });
    const edgeCheck = doctorReport.checks.find((c) => c.id === "edge_nodes_health");
    expect(edgeCheck?.status).toBe("warn");
    expect(edgeCheck?.summary).toContain("版本落后 1 台");

    // sync_workspace_repo dirtySkippedFf=true returns suggestedCheckoutBranch & suggestion
    const edgeBot = store.createBot({
      workspaceId: "ws-default",
      name: "Win测试员工",
      tier: "worker",
      framework: "antigravity",
      frameworkConfig: { workingDir: "D:\\code\\test" },
      executionHost: {
        kind: "edge",
        nodeId: pOld.node.pairingId,
        remoteBotId: "nbot-dirty-35",
      },
    });

    const syncRes = await callToolForBot(
      {
        botId: edgeBot.id,
        manager,
        restartHandler: requestHubRestart,
        isHubLocked: () => false,
      },
      "sync_workspace_repo",
      {},
    );
    expect(syncRes?.isError).toBeUndefined();
    const syncPayload = JSON.parse(syncRes!.content[0]?.text ?? "{}") as {
      dirtySkippedFf: boolean;
      behindCount: number;
      suggestedCheckoutBranch?: string;
      suggestion?: string;
    };
    expect(syncPayload.dirtySkippedFf).toBe(true);
    expect(syncPayload.behindCount).toBe(2);
    expect(syncPayload.suggestedCheckoutBranch).toBe("bot/nbot-dirty-35-wip");
    expect(syncPayload.suggestion).toContain("bot/nbot-dirty-35-wip");
  });

  it("scopes expectedEdgeVersion to packages/hub-node* commits, prioritizes .hub-edge-git-version over .hub-git-version, and falls back cleanly", async () => {
    // 1. Marker precedence: HUB_NODE_EXPECTED_VERSION > .hub-edge-git-version > .hub-git-version
    const markerDir = makeTempDir("hub35-edge-markers-");
    fs.writeFileSync(path.join(markerDir, ".hub-git-version"), "aaaa111\n", "utf-8");
    expect(
      resolveExpectedEdgeVersion({ repoDir: markerDir, env: {}, bypassCache: true }),
    ).toBe("aaaa111");

    fs.writeFileSync(path.join(markerDir, ".hub-edge-git-version"), "bbbb222\n", "utf-8");
    expect(
      resolveExpectedEdgeVersion({ repoDir: markerDir, env: {}, bypassCache: true }),
    ).toBe("bbbb222");

    expect(
      resolveExpectedEdgeVersion({
        repoDir: markerDir,
        env: { HUB_NODE_EXPECTED_VERSION: "cccc333" },
        bypassCache: true,
      }),
    ).toBe("cccc333");

    // 2. Temporary Git repo: commit 1 touches packages/hub-node/a.go, commit 2 touches packages/hub-server/b.ts
    //    -> expectedEdgeVersion MUST stay pinned to commit 1 (no drift on pure center changes!)
    const scopedRepo = makeTempDir("hub35-edge-scoped-git-");
    try {
      await execGit(["init", "--initial-branch=main", scopedRepo]);
    } catch {
      await execGit(["init", scopedRepo]);
      await execGit(["checkout", "-b", "main"], scopedRepo);
    }
    await execGit(["config", "user.name", "Test"], scopedRepo);
    await execGit(["config", "user.email", "test@local"], scopedRepo);

    fs.mkdirSync(path.join(scopedRepo, "packages", "hub-node"), { recursive: true });
    fs.writeFileSync(path.join(scopedRepo, "packages", "hub-node", "a.go"), "package main\n", "utf-8");
    await execGit(["add", "-A"], scopedRepo);
    await execGit(["commit", "-m", "feat(hub-node): edge change"], scopedRepo);
    const edgeCommit1 = await execGit(["rev-parse", "--short=7", "HEAD"], scopedRepo);

    fs.mkdirSync(path.join(scopedRepo, "packages", "hub-server", "src"), { recursive: true });
    fs.writeFileSync(
      path.join(scopedRepo, "packages", "hub-server", "src", "b.ts"),
      "export const centerOnly = true;\n",
      "utf-8",
    );
    await execGit(["add", "-A"], scopedRepo);
    await execGit(["commit", "-m", "chore(hub-server): center-only change"], scopedRepo);
    const centerCommit2 = await execGit(["rev-parse", "--short=7", "HEAD"], scopedRepo);
    expect(centerCommit2).not.toBe(edgeCommit1);

    expect(
      resolveExpectedEdgeVersion({ repoDir: scopedRepo, env: {}, bypassCache: true }),
    ).toBe(edgeCommit1);

    // syncSourceIntoRuntime writes BOTH .hub-git-version (HEAD) and .hub-edge-git-version (edgeCommit1)
    const stagedHubDir = makeTempDir("hub35-staged-runtime-");
    const stagedPkgRoot = path.join(stagedHubDir, "package");
    fs.mkdirSync(path.join(stagedPkgRoot, "packages", "hub-server"), { recursive: true });
    syncSourceIntoRuntime(scopedRepo, stagedHubDir);
    expect(fs.readFileSync(path.join(stagedPkgRoot, ".hub-git-version"), "utf-8").trim()).toBe(
      centerCommit2,
    );
    expect(fs.readFileSync(path.join(stagedPkgRoot, ".hub-edge-git-version"), "utf-8").trim()).toBe(
      edgeCommit1,
    );
    expect(
      resolveExpectedEdgeVersion({ repoDir: stagedPkgRoot, env: {}, bypassCache: true }),
    ).toBe(edgeCommit1);

    // Commit 3 touches packages/hub-node-web -> expectedEdgeVersion advances to commit 3
    fs.mkdirSync(path.join(scopedRepo, "packages", "hub-node-web", "src"), { recursive: true });
    fs.writeFileSync(
      path.join(scopedRepo, "packages", "hub-node-web", "src", "App.tsx"),
      "export const App = () => null;\n",
      "utf-8",
    );
    await execGit(["add", "-A"], scopedRepo);
    await execGit(["commit", "-m", "feat(hub-node-web): edge web change"], scopedRepo);
    const edgeWebCommit3 = await execGit(["rev-parse", "--short=7", "HEAD"], scopedRepo);
    expect(
      resolveExpectedEdgeVersion({ repoDir: scopedRepo, env: {}, bypassCache: true }),
    ).toBe(edgeWebCommit3);

    // 3. Fallback: git repo without packages/hub-node* falls back to HEAD short hash
    const noEdgeRepo = makeTempDir("hub35-no-edge-git-");
    try {
      await execGit(["init", "--initial-branch=main", noEdgeRepo]);
    } catch {
      await execGit(["init", noEdgeRepo]);
      await execGit(["checkout", "-b", "main"], noEdgeRepo);
    }
    await execGit(["config", "user.name", "Test"], noEdgeRepo);
    await execGit(["config", "user.email", "test@local"], noEdgeRepo);
    fs.mkdirSync(path.join(noEdgeRepo, "packages", "hub-server", "src"), { recursive: true });
    fs.writeFileSync(path.join(noEdgeRepo, "packages", "hub-server", "src", "index.ts"), "// only center\n", "utf-8");
    await execGit(["add", "-A"], noEdgeRepo);
    await execGit(["commit", "-m", "init without edge dirs"], noEdgeRepo);
    const noEdgeHead = await execGit(["rev-parse", "--short=7", "HEAD"], noEdgeRepo);

    expect(
      resolveExpectedEdgeVersion({ repoDir: noEdgeRepo, env: {}, bypassCache: true }),
    ).toBe(noEdgeHead);

    const noEdgeHubDir = makeTempDir("hub35-no-edge-staged-");
    const noEdgePkgRoot = path.join(noEdgeHubDir, "package");
    fs.mkdirSync(path.join(noEdgePkgRoot, "packages", "hub-server"), { recursive: true });
    syncSourceIntoRuntime(noEdgeRepo, noEdgeHubDir);
    expect(fs.readFileSync(path.join(noEdgePkgRoot, ".hub-git-version"), "utf-8").trim()).toBe(
      noEdgeHead,
    );
    expect(fs.readFileSync(path.join(noEdgePkgRoot, ".hub-edge-git-version"), "utf-8").trim()).toBe(
      noEdgeHead,
    );
  });
});
