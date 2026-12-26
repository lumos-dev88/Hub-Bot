import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { BotRuntimeManager } from "../bots/manager.js";
import { BotStore } from "../bots/store.js";
import { startHttpServer } from "../http-server.js";
import {
  encodePktLine,
  isAllowedEdgePushRef,
  parseReceivePackRefUpdates,
} from "./smart-http.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function execGit(
  args: string[],
  opts?: { cwd?: string; env?: Record<string, string> },
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["git", ...args], {
    cwd: opts?.cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      ...(opts?.env ?? {}),
    },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("HUB-26 — Internal Lightweight Bare Git & Smart HTTP Guardrails", () => {
  it("parses receive-pack pkt-line ref updates and strictly enforces refs/heads/bot/* for edge nodes", () => {
    const zeroOid = "0".repeat(40);
    const newOid = "a".repeat(40);
    const payload = Buffer.concat([
      encodePktLine(`${zeroOid} ${newOid} refs/heads/bot/nbot-1\0report-status side-band-64k\n`),
      encodePktLine(`${zeroOid} ${newOid} refs/heads/main\n`),
      Buffer.from("0000PACKdummy", "ascii"),
    ]);

    const updates = parseReceivePackRefUpdates(payload);
    expect(updates).toEqual([
      { oldOid: zeroOid, newOid, refName: "refs/heads/bot/nbot-1" },
      { oldOid: zeroOid, newOid, refName: "refs/heads/main" },
    ]);

    expect(isAllowedEdgePushRef("refs/heads/bot/nbot-1")).toBe(true);
    expect(isAllowedEdgePushRef("refs/heads/bot/feature/fix-1")).toBe(true);
    expect(isAllowedEdgePushRef("refs/heads/main")).toBe(false);
    expect(isAllowedEdgePushRef("refs/heads/master")).toBe(false);
    expect(isAllowedEdgePushRef("refs/tags/v1.0.0")).toBe(false);
    expect(isAllowedEdgePushRef("refs/heads/bot/../main")).toBe(false);
    expect(isAllowedEdgePushRef("refs/heads/bot/bad.lock")).toBe(false);
  });

  it("runs real git clone/push over Smart HTTP: admin pushes main, edge hn_* pushes bot/*, edge push to main blocked 403, unauth 401, and 423 HUB_LOCKED allows upload-pack while blocking receive-pack", async () => {
    const hubDir = makeTempDir("hub-h26-git-hub-");
    const seedDir = makeTempDir("hub-h26-git-seed-");
    const workAdminDir = makeTempDir("hub-h26-git-admin-");
    const workEdgeDir = makeTempDir("hub-h26-git-edge-");

    // Seed a plain non-Git folder containing both safe source and a sensitive .env file
    fs.writeFileSync(path.join(seedDir, "README.md"), "# Demo Project\n", "utf-8");
    fs.writeFileSync(path.join(seedDir, ".env"), "SECRET=do-not-seed\n", "utf-8");

    let locked = false;
    const store = new BotStore(hubDir);
    const wsId = store.defaultWorkspaceId();
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => locked,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      log: () => {},
      logError: () => {},
    });

    const savedHubDir = process.env.HUB_BOT_DIR;
    const savedApiToken = process.env.HUB_API_TOKEN;
    const adminToken = "hub26-admin-git-token-abc123";
    process.env.HUB_BOT_DIR = hubDir;
    process.env.HUB_API_TOKEN = adminToken;

    const srv = startHttpServer({ port: 0, host: "127.0.0.1" }, manager);
    const httpBase = `http://127.0.0.1:${srv.port}`;
    const adminHeaders = {
      Authorization: `Bearer ${adminToken}`,
      "Content-Type": "application/json",
    };

    try {
      // 1. Pure read before any repo exists creates ZERO directories
      const emptyReposRes = await fetch(`${httpBase}/api/git/repos?workspaceId=${wsId}`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(emptyReposRes.status).toBe(200);
      expect(((await emptyReposRes.json()) as { data: { repos: unknown[] } }).data.repos).toEqual([]);
      expect(fs.existsSync(manager.gitRepos.gitRoot)).toBe(false);

      // 2. Create bare repo seeded from plain non-Git directory
      const createRes = await fetch(`${httpBase}/api/git/repos`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ workspaceId: wsId, name: "demo-app", seedFromDir: seedDir }),
      });
      expect(createRes.status).toBe(201);
      const createJson = (await createRes.json()) as {
        ok: boolean;
        data: { repo: { workspaceId: string; name: string; clonePath: string; defaultBranch: string; branches: string[] } };
      };
      expect(createJson.ok).toBe(true);
      expect(createJson.data.repo.clonePath).toBe(`/git/${wsId}/demo-app.git`);
      expect(createJson.data.repo.branches).toContain("main");

      const bareDir = manager.gitRepos.repoDir(wsId, "demo-app");
      expect(fs.statSync(bareDir).mode & 0o777).toBe(0o700);

      const repoUrl = `${httpBase}/git/${wsId}/demo-app.git`;

      // 3. Unauthenticated Smart HTTP request MUST return 401 + WWW-Authenticate
      const unauthInfo = await fetch(`${repoUrl}/info/refs?service=git-upload-pack`);
      expect(unauthInfo.status).toBe(401);
      expect(unauthInfo.headers.get("WWW-Authenticate")).toContain("Basic");

      // 4. Admin clones via Bearer token & pushes directly to main -> MUST SUCCEED
      const adminAuthEnv = {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.extraHeader",
        GIT_CONFIG_VALUE_0: `Authorization: Bearer ${adminToken}`,
      };
      const cloneAdmin = await execGit(["clone", repoUrl, workAdminDir], { env: adminAuthEnv });
      expect(cloneAdmin.code).toBe(0);
      expect(fs.existsSync(path.join(workAdminDir, "README.md"))).toBe(true);
      expect(fs.existsSync(path.join(workAdminDir, ".env"))).toBe(false);

      await execGit(["config", "user.name", "Admin"], { cwd: workAdminDir });
      await execGit(["config", "user.email", "admin@local"], { cwd: workAdminDir });
      fs.writeFileSync(path.join(workAdminDir, "main.ts"), "export const v = 1;\n", "utf-8");
      await execGit(["add", "main.ts"], { cwd: workAdminDir });
      expect((await execGit(["commit", "-m", "feat: add main.ts"], { cwd: workAdminDir })).code).toBe(0);
      const adminPush = await execGit(["push", "origin", "main"], { cwd: workAdminDir, env: adminAuthEnv });
      expect(adminPush.code).toBe(0);

      const mainCommitBeforeEdge = (
        await execGit(["rev-parse", "HEAD"], { cwd: workAdminDir })
      ).stdout.trim();

      // 5. Pair an edge node -> hn_* token clones (Basic auth) and pushes bot/nbot-1 -> MUST SUCCEED
      const { nodeToken } = manager.edgeNodes.pairNode("Edge-Win-1");
      const basicAuthHeader = `Basic ${Buffer.from(`hub-node:${nodeToken}`).toString("base64")}`;
      const edgeAuthEnv = {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.extraHeader",
        GIT_CONFIG_VALUE_0: `Authorization: ${basicAuthHeader}`,
      };

      const cloneEdge = await execGit(["clone", repoUrl, workEdgeDir], { env: edgeAuthEnv });
      expect(cloneEdge.code).toBe(0);
      expect(fs.readFileSync(path.join(workEdgeDir, "main.ts"), "utf-8")).toContain("v = 1");

      await execGit(["config", "user.name", "EdgeBot"], { cwd: workEdgeDir });
      await execGit(["config", "user.email", "edge@local"], { cwd: workEdgeDir });
      await execGit(["checkout", "-b", "bot/nbot-1"], { cwd: workEdgeDir });
      fs.writeFileSync(path.join(workEdgeDir, "main.ts"), "export const v = 2;\n", "utf-8");
      fs.writeFileSync(path.join(workEdgeDir, "edge.ts"), "export const fromEdge = true;\n", "utf-8");
      await execGit(["add", "main.ts", "edge.ts"], { cwd: workEdgeDir });
      expect((await execGit(["commit", "-m", "feat: edge change"], { cwd: workEdgeDir })).code).toBe(0);

      const edgeBotPush = await execGit(["push", "origin", "bot/nbot-1"], {
        cwd: workEdgeDir,
        env: edgeAuthEnv,
      });
      expect(edgeBotPush.code).toBe(0);

      // 6. Edge node attempting to push to main (or non-bot/* branch) MUST be blocked 403 by pkt-line guard!
      const edgePushMain = await execGit(["push", "origin", "HEAD:refs/heads/main"], {
        cwd: workEdgeDir,
        env: edgeAuthEnv,
      });
      expect(edgePushMain.code).not.toBe(0);
      expect(`${edgePushMain.stderr}\n${edgePushMain.stdout}`).toContain("403");

      // Also verify direct gzip-encoded receive-pack targeting main returns HTTP 403
      const rawRefCmd = Buffer.concat([
        encodePktLine(`${mainCommitBeforeEdge} ${"b".repeat(40)} refs/heads/main\0report-status\n`),
        Buffer.from("0000", "ascii"),
      ]);
      const gzipBlockedRes = await fetch(`${repoUrl}/git-receive-pack`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${nodeToken}`,
          "Content-Type": "application/x-git-receive-pack-request",
          "Content-Encoding": "gzip",
        },
        body: zlib.gzipSync(rawRefCmd),
      });
      expect(gzipBlockedRes.status).toBe(403);

      // Confirm main branch commit on server is completely untouched
      const branchesRes = await fetch(`${httpBase}/api/git/repos/${wsId}/demo-app/branches`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(branchesRes.status).toBe(200);
      const branchesJson = (await branchesRes.json()) as {
        data: { branches: Array<{ name: string; commit: string; isBotBranch: boolean }> };
      };
      const mainBranch = branchesJson.data.branches.find((b) => b.name === "main");
      const botBranch = branchesJson.data.branches.find((b) => b.name === "bot/nbot-1");
      expect(mainBranch?.commit).toBe(mainCommitBeforeEdge);
      expect(mainBranch?.isBotBranch).toBe(false);
      expect(botBranch?.isBotBranch).toBe(true);

      // 7. REST diff endpoint between main and bot/nbot-1 + anti-flag-injection check
      const diffRes = await fetch(
        `${httpBase}/api/git/repos/${wsId}/demo-app/diff?base=main&head=bot/nbot-1`,
        { headers: { Authorization: `Bearer ${adminToken}` } },
      );
      expect(diffRes.status).toBe(200);
      const diffJson = (await diffRes.json()) as {
        data: { files: Array<{ path: string; status: string }>; diff: string; truncated: boolean };
      };
      expect(diffJson.data.files).toEqual(
        expect.arrayContaining([
          { path: "main.ts", status: "modified" },
          { path: "edge.ts", status: "added" },
        ]),
      );
      expect(diffJson.data.diff).toContain("export const v = 2;");
      expect(diffJson.data.truncated).toBe(false);

      const badFlagDiff = await fetch(
        `${httpBase}/api/git/repos/${wsId}/demo-app/diff?base=--ext-diff&head=bot/nbot-1`,
        { headers: { Authorization: `Bearer ${adminToken}` } },
      );
      expect(badFlagDiff.status).toBe(400);

      // 8. 423 HUB_LOCKED: allows upload-pack (fetch), blocks receive-pack (push) and info/refs?service=git-receive-pack
      locked = true;
      const lockedFetch = await execGit(["fetch", "origin"], { cwd: workEdgeDir, env: edgeAuthEnv });
      expect(lockedFetch.code).toBe(0);

      const lockedRecvInfo = await fetch(`${repoUrl}/info/refs?service=git-receive-pack`, {
        headers: { Authorization: `Bearer ${nodeToken}` },
      });
      expect(lockedRecvInfo.status).toBe(423);

      fs.writeFileSync(path.join(workEdgeDir, "locked.ts"), "export const locked = 1;\n", "utf-8");
      await execGit(["add", "locked.ts"], { cwd: workEdgeDir });
      await execGit(["commit", "-m", "feat: while locked"], { cwd: workEdgeDir });
      const lockedPush = await execGit(["push", "origin", "bot/nbot-1"], {
        cwd: workEdgeDir,
        env: edgeAuthEnv,
      });
      expect(lockedPush.code).not.toBe(0);
      expect(`${lockedPush.stderr}\n${lockedPush.stdout}`).toContain("423");

      // 9. Unlock & DELETE repo
      locked = false;
      const delRes = await fetch(`${httpBase}/api/git/repos/${wsId}/demo-app`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(delRes.status).toBe(200);
      expect(fs.existsSync(bareDir)).toBe(false);
    } finally {
      srv.stop(true);
      await manager.stopAll();
      if (savedHubDir === undefined) delete process.env.HUB_BOT_DIR;
      else process.env.HUB_BOT_DIR = savedHubDir;
      if (savedApiToken === undefined) delete process.env.HUB_API_TOKEN;
      else process.env.HUB_API_TOKEN = savedApiToken;
    }
  });
});
