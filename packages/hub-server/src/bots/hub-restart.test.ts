import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { handleBotMcpRequest } from "../mcp/mcp-endpoint.js";
import { handleHealth, markHubShuttingDown, resetHubShuttingDownForTest } from "../routes/health.js";
import { BotRuntimeManager } from "./manager.js";
import { BotStore } from "./store.js";
import {
  consumePendingPostRestartHook,
  pollHealth,
  requestHubRestart,
  runWatchdog,
  syncSourceIntoRuntime,
  waitForPortFree,
  type LastRestartRecord,
} from "./hub-restart.js";
import type { BotAgentAdapter, BotStreamEvent } from "./types.js";

const tempDirs: string[] = [];
const spawnedPids = new Set<number>();

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function writeMockHubScript(filePath: string, version: string, crashOnBoot = false): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const body = crashOnBoot
    ? `console.error("simulated boot crash for ${version}"); process.exit(1);\n`
    : `
const port = Number(process.env.FORGE_HUB_PORT || 0);
const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/health") {
      return Response.json({ ok: true, version: ${JSON.stringify(version)}, pid: process.pid });
    }
    return new Response("not found", { status: 404 });
  },
});
process.on("SIGTERM", () => { server.stop(true); process.exit(0); });
`;
  fs.writeFileSync(filePath, body, "utf-8");
}

async function waitForHealthJson(port: number, timeoutMs = 5_000): Promise<{ ok: boolean; version: string; pid: number }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1_000) });
      if (res.ok) {
        return (await res.json()) as { ok: boolean; version: string; pid: number };
      }
    } catch {
      // retry
    }
    await Bun.sleep(100);
  }
  throw new Error(`Mock hub on port ${port} did not become healthy within ${timeoutMs}ms`);
}

async function waitForLastRestart(hubDir: string, jobId: string, timeoutMs = 10_000): Promise<LastRestartRecord> {
  const filePath = path.join(hubDir, "last-restart.json");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      try {
        const rec = JSON.parse(fs.readFileSync(filePath, "utf-8")) as LastRestartRecord;
        if (rec.jobId === jobId) return rec;
      } catch {
        // partial write
      }
    }
    await Bun.sleep(100);
  }
  throw new Error(`Timed out waiting for last-restart.json (${jobId})`);
}

function startMockHub(hubDir: string, port: number): number {
  const child = spawn(process.execPath, [path.join(hubDir, "hub.ts")], {
    cwd: hubDir,
    env: { ...process.env, FORGE_HUB_DIR: hubDir, FORGE_HUB_PORT: String(port) },
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  if (!child.pid) throw new Error("Failed to spawn mock hub");
  spawnedPids.add(child.pid);
  return child.pid;
}

afterEach(() => {
  for (const pid of spawnedPids) {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
  spawnedPids.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("restart_hub MCP tool & watchdog", () => {
  it("exposes restart_hub in tools/list and enforces confirm + reason guardrails", async () => {
    const dir = makeTempDir("forge-restart-mcp-");
    const store = new BotStore(dir);
    const manager = new BotRuntimeManager({ store, log: () => {}, logError: () => {} });
    const bot = store.createBot({ name: "运维助手", framework: "antigravity" });

    const listRes = await handleBotMcpRequest(
      new Request("http://127.0.0.1/mcp/bots/" + bot.id, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      `/mcp/bots/${bot.id}`,
      manager,
    );
    const listJson = (await listRes!.json()) as { result: { tools: Array<{ name: string }> } };
    expect(listJson.result.tools.some((t) => t.name === "restart_hub")).toBe(true);

    // Missing confirm: true -> rejected
    const noConfirmRes = await handleBotMcpRequest(
      new Request("http://127.0.0.1/mcp/bots/" + bot.id, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "restart_hub", arguments: { confirm: false, reason: "test" } },
        }),
      }),
      `/mcp/bots/${bot.id}`,
      manager,
    );
    const noConfirmJson = (await noConfirmRes!.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(noConfirmJson.result.isError).toBe(true);
    expect(noConfirmJson.result.content[0].text).toContain("confirm: true");

    // Empty reason -> rejected
    const noReasonRes = await handleBotMcpRequest(
      new Request("http://127.0.0.1/mcp/bots/" + bot.id, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "restart_hub", arguments: { confirm: true, reason: "   " } },
        }),
      }),
      `/mcp/bots/${bot.id}`,
      manager,
    );
    const noReasonJson = (await noReasonRes!.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(noReasonJson.result.isError).toBe(true);
    expect(noReasonJson.result.content[0].text).toContain("reason");
  });

  it("rejects sync restart during preflight when source has syntax errors without stopping Hub", () => {
    const hubDir = makeTempDir("forge-restart-preflight-hub-");
    const sourceDir = makeTempDir("forge-restart-preflight-src-");
    fs.mkdirSync(path.join(sourceDir, "hub-server"), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, "hub-server", "hub.ts"), "export const broken = (((;\n", "utf-8");

    const res = requestHubRestart({
      confirm: true,
      reason: "bad code test",
      sync: true,
      sourceDir,
      hubDir,
      useLaunchd: false,
      enableWechatFallbackScript: false,
    });

    expect(res.accepted).toBe(false);
    expect(res.message).toContain("源码预检失败");
  });

  it("performs detached sync restart, verifies new version via /health, and enforces cooldown", async () => {
    const hubDir = makeTempDir("forge-restart-ok-hub-");
    const sourceDir = makeTempDir("forge-restart-ok-src-");
    const port = await getFreePort();

    writeMockHubScript(path.join(hubDir, "hub.ts"), "v1");
    writeMockHubScript(path.join(sourceDir, "hub-server", "hub.ts"), "v2");

    const oldPid = startMockHub(hubDir, port);
    const before = await waitForHealthJson(port);
    expect(before.version).toBe("v1");
    expect(before.pid).toBe(oldPid);

    const accepted = requestHubRestart({
      confirm: true,
      reason: "upgrade to v2",
      sync: true,
      sourceDir,
      hubDir,
      port,
      targetPid: oldPid,
      delayMs: 50,
      healthTimeoutMs: 5_000,
      cooldownMs: 30_000,
      useLaunchd: false,
      enableWechatFallbackScript: false,
    });
    expect(accepted.accepted).toBe(true);
    expect(accepted.jobId).toBeTruthy();

    const record = await waitForLastRestart(hubDir, accepted.jobId!);
    if (record.newPid) spawnedPids.add(record.newPid);
    expect(record.status).toBe("restarted");

    const after = await waitForHealthJson(port);
    spawnedPids.add(after.pid);
    expect(after.version).toBe("v2");
    expect(after.pid).not.toBe(oldPid);

    // Immediate second restart must be blocked by cooldown
    const blocked = requestHubRestart({
      confirm: true,
      reason: "too soon",
      hubDir,
      port,
      cooldownMs: 30_000,
      useLaunchd: false,
      enableWechatFallbackScript: false,
    });
    expect(blocked.accepted).toBe(false);
    expect(blocked.message).toContain("冷却中");
  });

  it("syncs into staged 3-package runtime (<hubDir>/package/packages/hub-server) without dumping stray root src/", async () => {
    const hubDir = makeTempDir("hub-restart-staged-hub-");
    const sourceDir = makeTempDir("hub-restart-staged-src-");
    const port = await getFreePort();

    const stagedEntry = path.join(hubDir, "package", "packages", "hub-server", "src", "index.ts");
    const srcEntry = path.join(sourceDir, "packages", "hub-server", "src", "index.ts");
    writeMockHubScript(stagedEntry, "staged-v1");
    writeMockHubScript(srcEntry, "staged-v2");

    const child = spawn(process.execPath, [stagedEntry], {
      cwd: path.join(hubDir, "package"),
      env: { ...process.env, HUB_BOT_DIR: hubDir, FORGE_HUB_DIR: hubDir, FORGE_HUB_PORT: String(port) },
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    expect(child.pid).toBeTruthy();
    spawnedPids.add(child.pid!);

    const before = await waitForHealthJson(port);
    expect(before.version).toBe("staged-v1");

    const accepted = requestHubRestart({
      confirm: true,
      reason: "sync staged 3-package layout",
      sync: true,
      sourceDir,
      hubDir,
      port,
      targetPid: child.pid!,
      delayMs: 50,
      healthTimeoutMs: 5_000,
      cooldownMs: 0,
      useLaunchd: false,
      enableWechatFallbackScript: false,
    });
    expect(accepted.accepted).toBe(true);

    const record = await waitForLastRestart(hubDir, accepted.jobId!);
    if (record.newPid) spawnedPids.add(record.newPid);
    expect(record.status).toBe("restarted");

    const after = await waitForHealthJson(port);
    spawnedPids.add(after.pid);
    expect(after.version).toBe("staged-v2");
    expect(fs.existsSync(path.join(hubDir, "src"))).toBe(false);
  });

  it("automatically rolls back to backed-up v1 when new Hub crashes on startup", async () => {
    const hubDir = makeTempDir("forge-restart-rb-hub-");
    const sourceDir = makeTempDir("forge-restart-rb-src-");
    const port = await getFreePort();

    writeMockHubScript(path.join(hubDir, "hub.ts"), "v1-stable");
    // Valid syntax (passes preflight), but exits immediately at runtime
    writeMockHubScript(path.join(sourceDir, "hub-server", "hub.ts"), "v2-crash", true);

    const oldPid = startMockHub(hubDir, port);
    const before = await waitForHealthJson(port);
    expect(before.version).toBe("v1-stable");

    const accepted = requestHubRestart({
      confirm: true,
      reason: "broken v2 rollback test",
      sync: true,
      sourceDir,
      hubDir,
      port,
      targetPid: oldPid,
      delayMs: 50,
      healthTimeoutMs: 1_500,
      cooldownMs: 0,
      useLaunchd: false,
      enableWechatFallbackScript: false,
    });
    expect(accepted.accepted).toBe(true);

    const record = await waitForLastRestart(hubDir, accepted.jobId!, 10_000);
    if (record.newPid) spawnedPids.add(record.newPid);
    expect(record.status).toBe("rolled_back");
    expect(record.rolledBack).toBe(true);

    const recovered = await waitForHealthJson(port);
    spawnedPids.add(recovered.pid);
    expect(recovered.version).toBe("v1-stable");
  });

  it("runs one-shot post-restart resume hook as an internal turn without persisting or emitting a userMessage", async () => {
    const hubDir = makeTempDir("forge-restart-hook-");
    const store = new BotStore(hubDir);
    const bot = store.createBot({ name: "续跑助手", framework: "antigravity" });
    store.saveWechatAccount(bot.id, {
      token: "wx-tok",
      baseUrl: "https://ilink.test",
      accountId: "acc-hook",
      userId: "user-hook",
      savedAt: new Date().toISOString(),
    });

    const receivedPrompts: string[] = [];
    const mockAdapter: BotAgentAdapter = {
      framework: "antigravity",
      health: () => ({ ok: true, status: "running", sessionId: "sess-hook" }),
      start: async () => {},
      sendPrompt: async (input, onEvent) => {
        receivedPrompts.push(input.text);
        onEvent?.({ type: "delta", text: "已完成重启后验证" });
        onEvent?.({ type: "done", finalText: "已完成重启后验证", sessionId: "sess-hook" });
        return { finalText: "已完成重启后验证", sessionId: "sess-hook" };
      },
      interrupt: async () => {},
      stop: async () => {},
    };

    const manager = new BotRuntimeManager({
      store,
      createAdapter: () => mockAdapter,
      log: () => {},
      logError: () => {},
    });

    // Write pending post-restart hook + matching last-restart record
    fs.writeFileSync(
      path.join(hubDir, ".pending-post-restart.json"),
      JSON.stringify({
        jobId: "rst-hook-1",
        botId: bot.id,
        channel: "wechat",
        resumePrompt: "请检查工具分组是否生效并汇报",
        reason: "hook test",
        createdAt: Date.now(),
        notifyWechat: {
          baseUrl: "https://ilink.test",
          token: "wx-tok",
          toUserId: "user-hook",
          contextToken: "ctx-123",
        },
      }),
      "utf-8",
    );
    fs.writeFileSync(
      path.join(hubDir, "last-restart.json"),
      JSON.stringify({
        jobId: "rst-hook-1",
        reason: "hook test",
        sync: true,
        status: "restarted",
        detail: "Hub restarted and passed /health check",
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      }),
      "utf-8",
    );

    const wsEvents: BotStreamEvent[] = [];
    const unsubscribe = manager.subscribeEvents(bot.id, (ev) => wsEvents.push(ev));
    const sentWechat: Array<{ to: string; text: string; ctx: string }> = [];

    try {
      const ran = await manager.runPendingPostRestartHook({
        sendWechatText: async (_base, _tok, to, text, ctx) => {
          sentWechat.push({ to, text, ctx });
        },
      });
      expect(ran).toBe(true);

      // One-shot: file must already be deleted, second call does nothing
      expect(fs.existsSync(path.join(hubDir, ".pending-post-restart.json"))).toBe(false);
      expect(consumePendingPostRestartHook(hubDir)).toBeNull();

      // Prompt was wrapped as post_restart_hook and delivered to adapter
      expect(receivedPrompts.length).toBe(1);
      expect(receivedPrompts[0]).toContain('event="post_restart_hook"');
      expect(receivedPrompts[0]).toContain("请检查工具分组是否生效并汇报");

      // WS turn_start must NOT include userMessage (so UI renders no user bubble),
      // and carries explicit internal + statusLabel intermediate metadata
      const turnStart = wsEvents.find((e) => e.type === "turn_start");
      expect(turnStart).toBeDefined();
      expect(turnStart && "userMessage" in turnStart ? turnStart.userMessage : undefined).toBeUndefined();
      expect(turnStart && "internal" in turnStart ? turnStart.internal : undefined).toBe(true);
      expect(turnStart && "statusLabel" in turnStart ? turnStart.statusLabel : undefined).toContain("自动续跑");

      // Persisted messages must NOT contain any role="user" hook entry
      const saved = store.listMessages(bot.id, 50);
      expect(saved.some((m) => m.role === "user")).toBe(false);
      expect(saved.length).toBe(1);
      expect(saved[0].role).toBe("bot");
      expect(saved[0].text).toBe("已完成重启后验证");

      // WeChat reply sink delivered the result with preserved contextToken
      expect(sentWechat).toEqual([{ to: "user-hook", text: "已完成重启后验证", ctx: "ctx-123" }]);
    } finally {
      unsubscribe();
    }
  });

  it("retries post-restart resume hook once on transient adapter error", async () => {
    const hubDir = makeTempDir("forge-restart-hook-retry-");
    const store = new BotStore(hubDir);
    const bot = store.createBot({ name: "重试助手", framework: "antigravity" });

    let attempts = 0;
    const mockAdapter: BotAgentAdapter = {
      framework: "antigravity",
      health: () => ({ ok: true, status: "running", sessionId: "sess-retry" }),
      start: async () => {},
      sendPrompt: async (_input, onEvent) => {
        attempts++;
        if (attempts === 1) throw new Error("transient warmup error");
        onEvent?.({ type: "done", finalText: "第二次尝试成功", sessionId: "sess-retry" });
        return { finalText: "第二次尝试成功", sessionId: "sess-retry" };
      },
      interrupt: async () => {},
      stop: async () => {},
    };

    const manager = new BotRuntimeManager({
      store,
      createAdapter: () => mockAdapter,
      log: () => {},
      logError: () => {},
    });

    fs.writeFileSync(
      path.join(hubDir, ".pending-post-restart.json"),
      JSON.stringify({
        jobId: "rst-retry-1",
        botId: bot.id,
        channel: "dashboard",
        resumePrompt: "确认恢复",
        reason: "retry test",
        createdAt: Date.now(),
      }),
      "utf-8",
    );

    const ran = await manager.runPendingPostRestartHook({ retryDelayMs: 20, readyTimeoutMs: 500 });
    expect(ran).toBe(true);
    expect(attempts).toBe(2);
  });

  it("ignores and deletes expired post-restart hooks beyond TTL", () => {
    const hubDir = makeTempDir("forge-restart-hook-ttl-");
    fs.writeFileSync(
      path.join(hubDir, ".pending-post-restart.json"),
      JSON.stringify({
        jobId: "rst-old",
        botId: "bot-1",
        channel: "wechat",
        resumePrompt: "stale",
        reason: "old",
        createdAt: Date.now() - 300_000,
      }),
      "utf-8",
    );

    expect(consumePendingPostRestartHook(hubDir, 120_000)).toBeNull();
    expect(fs.existsSync(path.join(hubDir, ".pending-post-restart.json"))).toBe(false);
  });

  it("enforces atomic wx lock exclusivity for active live PID and reclaims confirmed dead PID locks", () => {
    const hubDir = makeTempDir("forge-restart-lock-wx-");
    const lockPath = path.join(hubDir, "restart.lock.json");

    // 1. Live process holding inProgress lock -> must reject concurrent restart
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        inProgress: true,
        jobId: "rst-live-1",
        pid: process.pid,
        reason: "active restart",
        startedAt: Date.now(),
      }),
      { mode: 0o600 },
    );

    const rejected = requestHubRestart({
      confirm: true,
      reason: "concurrent attempt",
      hubDir,
      useLaunchd: false,
      enableWechatFallbackScript: false,
      spawnImpl: (() => ({ unref() {} })) as unknown as typeof spawn,
    });
    expect(rejected.accepted).toBe(false);
    expect(rejected.message).toContain("已有重启任务正在进行中");

    // 2. Dead PID lock -> atomically reclaimed and new restart accepted
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        inProgress: true,
        jobId: "rst-dead-1",
        pid: 999999999,
        reason: "crashed watchdog",
        startedAt: Date.now() - 120_000,
      }),
      { mode: 0o600 },
    );

    let spawnCalls = 0;
    const accepted = requestHubRestart({
      confirm: true,
      reason: "reclaim dead lock",
      hubDir,
      useLaunchd: false,
      enableWechatFallbackScript: false,
      spawnImpl: (() => {
        spawnCalls += 1;
        return { unref() {} };
      }) as unknown as typeof spawn,
    });
    expect(accepted.accepted).toBe(true);
    expect(spawnCalls).toBe(1);

    // 3. Immediate second concurrent call after acceptance must be rejected by the new wx lock
    const rejectedSecond = requestHubRestart({
      confirm: true,
      reason: "second concurrent attempt",
      hubDir,
      useLaunchd: false,
      enableWechatFallbackScript: false,
      spawnImpl: (() => {
        spawnCalls += 1;
        return { unref() {} };
      }) as unknown as typeof spawn,
    });
    expect(rejectedSecond.accepted).toBe(false);
    expect(spawnCalls).toBe(1);
  });

  it("fails closed when restart.lock.json is corrupted", () => {
    const hubDir = makeTempDir("forge-restart-corrupt-lock-");
    const lockPath = path.join(hubDir, "restart.lock.json");
    fs.writeFileSync(lockPath, "{not-valid-json", { mode: 0o600 });

    let spawned = false;
    const res = requestHubRestart({
      confirm: true,
      reason: "attempt with corrupt lock",
      hubDir,
      useLaunchd: false,
      enableWechatFallbackScript: false,
      spawnImpl: (() => {
        spawned = true;
        return { unref() {} };
      }) as unknown as typeof spawn,
    });

    expect(res.accepted).toBe(false);
    expect(res.message).toContain("已损坏");
    expect(spawned).toBe(false);
    // Corrupt file must remain untouched for operator inspection
    expect(fs.readFileSync(lockPath, "utf-8")).toBe("{not-valid-json");
  });

  it("cleans up lock, job file, and pending hook when watchdog spawn throws", () => {
    const hubDir = makeTempDir("forge-restart-spawn-fail-");

    const res = requestHubRestart({
      confirm: true,
      reason: "spawn failure cleanup",
      botId: "bot-spawn-fail",
      hubDir,
      useLaunchd: false,
      enableWechatFallbackScript: false,
      spawnImpl: (() => {
        throw new Error("EACCES simulated spawn error");
      }) as unknown as typeof spawn,
    });

    expect(res.accepted).toBe(false);
    expect(res.message).toContain("EACCES simulated spawn error");
    expect(fs.existsSync(path.join(hubDir, "restart.lock.json"))).toBe(false);
    expect(fs.existsSync(path.join(hubDir, ".pending-post-restart.json"))).toBe(false);
    const leftoverJobs = fs.readdirSync(hubDir).filter((f) => f.startsWith(".restart-job-"));
    expect(leftoverJobs).toEqual([]);
  });

  it("pollHealth strictly requires HTTP 2xx AND JSON body.ok === true", async () => {
    const cases: Array<{ label: string; res: () => Response; expected: boolean }> = [
      { label: "body.ok === false", res: () => Response.json({ ok: false }, { status: 200 }), expected: false },
      { label: "missing ok field", res: () => Response.json({ status: "healthy" }, { status: 200 }), expected: false },
      { label: "non-boolean ok string", res: () => Response.json({ ok: "true" }, { status: 200 }), expected: false },
      { label: "non-JSON HTML body", res: () => new Response("<html>200 OK</html>", { status: 200 }), expected: false },
      { label: "valid ok: true", res: () => Response.json({ ok: true }, { status: 200 }), expected: true },
    ];

    for (const tc of cases) {
      const ok = await pollHealth(
        "http://127.0.0.1:9999/health",
        tc.expected ? 500 : 120,
        (async () => tc.res()) as unknown as typeof fetch,
      );
      expect(ok).toBe(tc.expected);
    }
  });

  it("runWatchdog preserves original startedAt in last-restart.json and restart.lock.json and writes last-restart.json before releasing lock", async () => {
    const hubDir = makeTempDir("forge-restart-startedat-");
    const port = await getFreePort();
    writeMockHubScript(path.join(hubDir, "hub.ts"), "v-startedat");

    const fixedStartedAtMs = Date.now() - 5_000;
    const expectedStartedAtIso = new Date(fixedStartedAtMs).toISOString();

    const record = await runWatchdog({
      jobId: "rst-startedat-1",
      reason: "verify startedAt preservation",
      hubDir,
      port,
      healthUrl: `http://127.0.0.1:${port}/health`,
      targetPid: 999999999,
      delayMs: 20,
      stopTimeoutMs: 200,
      healthTimeoutMs: 5_000,
      sync: false,
      backupDir: path.join(hubDir, ".restart-backup"),
      useLaunchd: false,
      bunPath: process.execPath,
      enableWechatFallbackScript: false,
      startedAtMs: fixedStartedAtMs,
    });

    if (record.newPid) spawnedPids.add(record.newPid);

    expect(record.status).toBe("restarted");
    expect(record.startedAt).toBe(expectedStartedAtIso);

    const savedLastRestart = JSON.parse(
      fs.readFileSync(path.join(hubDir, "last-restart.json"), "utf-8"),
    ) as LastRestartRecord;
    expect(savedLastRestart.startedAt).toBe(expectedStartedAtIso);
    expect(savedLastRestart.jobId).toBe("rst-startedat-1");

    const savedLock = JSON.parse(
      fs.readFileSync(path.join(hubDir, "restart.lock.json"), "utf-8"),
    ) as { inProgress: boolean; startedAt: number; completedAt?: number };
    expect(savedLock.inProgress).toBe(false);
    expect(savedLock.startedAt).toBe(fixedStartedAtMs);
    expect(typeof savedLock.completedAt).toBe("number");
    expect(savedLock.completedAt!).toBeGreaterThan(fixedStartedAtMs);
  });

  it("handleHealth includes process.pid when healthy and returns 503 SERVICE_UNAVAILABLE once shutting down", async () => {
    try {
      resetHubShuttingDownForTest();
      const okRes = handleHealth("req-health-1");
      expect(okRes.status).toBe(200);
      const okBody = (await okRes.json()) as { ok: boolean; data: { pid: number } };
      expect(okBody.ok).toBe(true);
      expect(okBody.data.pid).toBe(process.pid);

      markHubShuttingDown();
      const downRes = handleHealth("req-health-2");
      expect(downRes.status).toBe(503);
      const downBody = (await downRes.json()) as { ok: boolean; error: { code: string } };
      expect(downBody.ok).toBe(false);
      expect(downBody.error.code).toBe("SERVICE_UNAVAILABLE");
    } finally {
      resetHubShuttingDownForTest();
    }
  });

  it("pollHealth ignores dying old PID responses and fails fast when expectedPid already exited", async () => {
    // 1. Old PID still answering 200 -> must NOT be mistaken for healthy new Hub
    const hitOldPid = await pollHealth(
      "http://127.0.0.1:9999/health",
      150,
      (async () => Response.json({ ok: true, data: { pid: 17410 } }, { status: 200 })) as unknown as typeof fetch,
      { excludePid: 17410 },
    );
    expect(hitOldPid).toBe(false);

    // 2. Directly spawned child already crashed (dead PID) -> fail immediately even if old PID answers 200
    const started = Date.now();
    const deadChild = await pollHealth(
      "http://127.0.0.1:9999/health",
      5_000,
      (async () => Response.json({ ok: true, data: { pid: 17410 } }, { status: 200 })) as unknown as typeof fetch,
      { excludePid: 17410, expectedPid: 999999999 },
    );
    expect(deadChild).toBe(false);
    expect(Date.now() - started).toBeLessThan(500);

    // 3. New PID answers 200 -> succeeds
    const hitNewPid = await pollHealth(
      "http://127.0.0.1:9999/health",
      500,
      (async () => Response.json({ ok: true, data: { pid: process.pid } }, { status: 200 })) as unknown as typeof fetch,
      { excludePid: 17410, expectedPid: process.pid },
    );
    expect(hitNewPid).toBe(true);
  });

  it("waitForPortFree waits until an occupied port is released", async () => {
    const port = await getFreePort();
    const blocker = net.createServer();
    await new Promise<void>((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(port, "127.0.0.1", () => resolve());
    });

    // Still occupied within short timeout -> false
    expect(await waitForPortFree(port, 120)).toBe(false);

    // Release port after 120ms -> waitForPortFree succeeds
    setTimeout(() => {
      blocker.close();
    }, 120);
    expect(await waitForPortFree(port, 2_000)).toBe(true);
  });

  it("runWatchdog unloads launchd via bootout BEFORE stopping/syncing and retries transient bootstrap errors", async () => {
    const hubDir = makeTempDir("forge-restart-launchd-");
    const plistPath = path.join(hubDir, "com.hub-bot.plist");
    fs.writeFileSync(plistPath, "<plist/>", "utf-8");
    const port = await getFreePort();

    const calls: string[] = [];
    let bootstrapAttempts = 0;

    const record = await runWatchdog(
      {
        jobId: "rst-launchd-1",
        reason: "launchd bootout before bootstrap with retry",
        hubDir,
        port,
        healthUrl: `http://127.0.0.1:${port}/health`,
        targetPid: 999999998,
        delayMs: 10,
        stopTimeoutMs: 200,
        healthTimeoutMs: 1_000,
        sync: false,
        backupDir: path.join(hubDir, ".restart-backup"),
        useLaunchd: true,
        bunPath: process.execPath,
        enableWechatFallbackScript: false,
      },
      {
        launchdPlistPath: plistPath,
        launchdBootstrapRetries: 4,
        launchdBootstrapRetryDelayMs: 20,
        execFileSyncImpl: ((cmd: string, args?: readonly string[]) => {
          const op = `${cmd} ${(args ?? []).join(" ")}`;
          calls.push(op);
          if (args?.[0] === "bootstrap") {
            bootstrapAttempts++;
            if (bootstrapAttempts < 3) {
              throw new Error("Bootstrap failed: 5: Input/output error");
            }
          }
          return Buffer.from("");
        }) as unknown as typeof import("node:child_process").execFileSync,
        fetchImpl: (async () =>
          Response.json({ ok: true, data: { pid: process.pid } }, { status: 200 })) as unknown as typeof fetch,
      },
    );

    expect(record.status).toBe("restarted");
    expect(record.newPid).toBeUndefined(); // Managed by launchd, did NOT fall through to direct spawn
    expect(calls[0]).toContain("launchctl bootout gui/");
    expect(calls[0]).toContain("/com.hub-bot");
    expect(bootstrapAttempts).toBe(3);
    expect(calls.filter((c) => c.startsWith("launchctl bootstrap ")).length).toBe(3);
  });

  it("syncSourceIntoRuntime prunes deleted files strictly inside src/ while preserving runtime state, config, and node_modules", () => {
    const hubDir = makeTempDir("hub-restart-prune-hub-");
    const sourceDir = makeTempDir("hub-restart-prune-src-");

    // Seed staged runtime with active files + stale deleted files + protected top-level files
    const stagedServer = path.join(hubDir, "package", "packages", "hub-server");
    const stagedCli = path.join(hubDir, "package", "packages", "hub-cli");
    fs.mkdirSync(path.join(stagedServer, "src", "bots"), { recursive: true });
    fs.mkdirSync(path.join(stagedServer, "src", "obsolete"), { recursive: true });
    fs.mkdirSync(path.join(stagedServer, "node_modules", "dep"), { recursive: true });
    fs.mkdirSync(path.join(stagedCli, "src"), { recursive: true });
    fs.mkdirSync(path.join(hubDir, "state"), { recursive: true });

    fs.writeFileSync(path.join(stagedServer, "src", "index.ts"), "export const v = 1;\n", "utf-8");
    fs.writeFileSync(path.join(stagedServer, "src", "bots", "deleted-legacy.ts"), "export const gone = true;\n", "utf-8");
    fs.writeFileSync(path.join(stagedServer, "src", "obsolete", "old-module.ts"), "export const old = true;\n", "utf-8");
    fs.writeFileSync(path.join(stagedServer, "src", "keep.dat"), "unmanaged-binary-fixture", "utf-8");
    fs.writeFileSync(path.join(stagedServer, "node_modules", "dep", "index.js"), "module.exports = 1;\n", "utf-8");
    fs.writeFileSync(path.join(stagedCli, "src", "index.ts"), "export const cli = 1;\n", "utf-8");
    fs.writeFileSync(path.join(stagedCli, "src", "removed-cmd.ts"), "export const removed = true;\n", "utf-8");
    fs.writeFileSync(path.join(hubDir, "tts-config.json"), '{"provider":"edge"}\n', { mode: 0o600 });
    fs.writeFileSync(path.join(hubDir, "api-token"), "secret-tok\n", { mode: 0o600 });
    fs.writeFileSync(path.join(hubDir, "state", "runtime.db"), "sqlite-mock", "utf-8");

    // Seed new source tree WITHOUT deleted-legacy.ts, obsolete/, or removed-cmd.ts
    fs.mkdirSync(path.join(sourceDir, "packages", "hub-server", "src", "bots"), { recursive: true });
    fs.mkdirSync(path.join(sourceDir, "packages", "hub-cli", "src"), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, "packages", "hub-server", "src", "index.ts"), "export const v = 2;\n", "utf-8");
    fs.writeFileSync(path.join(sourceDir, "packages", "hub-server", "src", "bots", "fresh.ts"), "export const fresh = true;\n", "utf-8");
    fs.writeFileSync(path.join(sourceDir, "packages", "hub-cli", "src", "index.ts"), "export const cli = 2;\n", "utf-8");

    syncSourceIntoRuntime(sourceDir, hubDir);

    // Synced new files exist
    expect(fs.readFileSync(path.join(stagedServer, "src", "index.ts"), "utf-8")).toContain("v = 2");
    expect(fs.existsSync(path.join(stagedServer, "src", "bots", "fresh.ts"))).toBe(true);
    expect(fs.readFileSync(path.join(stagedCli, "src", "index.ts"), "utf-8")).toContain("cli = 2");

    // Stale deleted source files & empty obsolete directory inside src/ are pruned
    expect(fs.existsSync(path.join(stagedServer, "src", "bots", "deleted-legacy.ts"))).toBe(false);
    expect(fs.existsSync(path.join(stagedServer, "src", "obsolete", "old-module.ts"))).toBe(false);
    expect(fs.existsSync(path.join(stagedServer, "src", "obsolete"))).toBe(false);
    expect(fs.existsSync(path.join(stagedCli, "src", "removed-cmd.ts"))).toBe(false);

    // Unmanaged files, node_modules, config, and state are untouched
    expect(fs.existsSync(path.join(stagedServer, "src", "keep.dat"))).toBe(true);
    expect(fs.existsSync(path.join(stagedServer, "node_modules", "dep", "index.js"))).toBe(true);
    expect(fs.readFileSync(path.join(hubDir, "tts-config.json"), "utf-8")).toContain("edge");
    expect(fs.readFileSync(path.join(hubDir, "api-token"), "utf-8")).toContain("secret-tok");
    expect(fs.readFileSync(path.join(hubDir, "state", "runtime.db"), "utf-8")).toBe("sqlite-mock");
  });

  it("staged rollback restores deleted v1 src files and prunes newly added failing v2 src files", async () => {
    const hubDir = makeTempDir("hub-restart-staged-rb-hub-");
    const sourceDir = makeTempDir("hub-restart-staged-rb-src-");
    const port = await getFreePort();

    const stagedServerSrc = path.join(hubDir, "package", "packages", "hub-server", "src");
    const sourceServerSrc = path.join(sourceDir, "packages", "hub-server", "src");
    const stagedEntry = path.join(stagedServerSrc, "index.ts");
    const sourceEntry = path.join(sourceServerSrc, "index.ts");

    writeMockHubScript(stagedEntry, "staged-v1-ok");
    fs.mkdirSync(path.join(stagedServerSrc, "bots"), { recursive: true });
    fs.writeFileSync(path.join(stagedServerSrc, "bots", "v1-helper.ts"), "export const v1 = true;\n", "utf-8");

    // v2 crashes on boot, removes v1-helper.ts, and introduces v2-broken.ts
    writeMockHubScript(sourceEntry, "staged-v2-crash", true);
    fs.mkdirSync(path.join(sourceServerSrc, "bots"), { recursive: true });
    fs.writeFileSync(path.join(sourceServerSrc, "bots", "v2-broken.ts"), "export const v2 = true;\n", "utf-8");

    const child = spawn(process.execPath, [stagedEntry], {
      cwd: path.join(hubDir, "package"),
      env: { ...process.env, HUB_BOT_DIR: hubDir, FORGE_HUB_DIR: hubDir, FORGE_HUB_PORT: String(port) },
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    expect(child.pid).toBeTruthy();
    spawnedPids.add(child.pid!);

    const before = await waitForHealthJson(port);
    expect(before.version).toBe("staged-v1-ok");

    const accepted = requestHubRestart({
      confirm: true,
      reason: "staged rollback prune check",
      sync: true,
      sourceDir,
      hubDir,
      port,
      targetPid: child.pid!,
      delayMs: 50,
      healthTimeoutMs: 1_500,
      cooldownMs: 0,
      useLaunchd: false,
      enableWechatFallbackScript: false,
    });
    expect(accepted.accepted).toBe(true);

    const record = await waitForLastRestart(hubDir, accepted.jobId!, 10_000);
    if (record.newPid) spawnedPids.add(record.newPid);
    expect(record.status).toBe("rolled_back");
    expect(record.rolledBack).toBe(true);

    const recovered = await waitForHealthJson(port);
    spawnedPids.add(recovered.pid);
    expect(recovered.version).toBe("staged-v1-ok");
    expect(fs.existsSync(path.join(stagedServerSrc, "bots", "v1-helper.ts"))).toBe(true);
    expect(fs.existsSync(path.join(stagedServerSrc, "bots", "v2-broken.ts"))).toBe(false);
  });

  it("BUG-24: syncSourceIntoRuntime refuses to overwrite outside targets through colliding file or directory symlinks", () => {
    const hubDir = makeTempDir("hub-restart-bug24-hub-");
    const sourceDir = makeTempDir("hub-restart-bug24-src-");
    const outsideDir = makeTempDir("hub-restart-bug24-outside-");

    // Outside sensitive targets that must NEVER be overwritten or written into
    const outsideFile = path.join(outsideDir, "overwrite-victim.ts");
    fs.writeFileSync(outsideFile, "OUTSIDE_VICTIM_ORIGINAL\n", "utf-8");
    const outsideSubdir = path.join(outsideDir, "victim-dir");
    fs.mkdirSync(outsideSubdir, { recursive: true });
    const outsideNested = path.join(outsideSubdir, "nested.ts");
    fs.writeFileSync(outsideNested, "OUTSIDE_DIR_ORIGINAL\n", "utf-8");

    // Staged runtime has colliding file symlink AND colliding directory symlink inside src/
    const stagedServerSrc = path.join(hubDir, "package", "packages", "hub-server", "src");
    fs.mkdirSync(stagedServerSrc, { recursive: true });
    const collidingFile = path.join(stagedServerSrc, "colliding-file.ts");
    fs.symlinkSync(outsideFile, collidingFile);
    const collidingDir = path.join(stagedServerSrc, "bots");
    fs.symlinkSync(outsideSubdir, collidingDir);

    // Source tree contains active regular files at the colliding paths
    const sourceServerSrc = path.join(sourceDir, "packages", "hub-server", "src");
    fs.mkdirSync(path.join(sourceServerSrc, "bots"), { recursive: true });
    fs.writeFileSync(path.join(sourceServerSrc, "colliding-file.ts"), "export const fresh = 2;\n", "utf-8");
    fs.writeFileSync(path.join(sourceServerSrc, "bots", "nested.ts"), "export const nested = 2;\n", "utf-8");

    syncSourceIntoRuntime(sourceDir, hubDir);

    // Outside targets MUST remain completely untouched
    expect(fs.readFileSync(outsideFile, "utf-8")).toBe("OUTSIDE_VICTIM_ORIGINAL\n");
    expect(fs.readFileSync(outsideNested, "utf-8")).toBe("OUTSIDE_DIR_ORIGINAL\n");

    // Runtime paths are replaced cleanly with regular file/directory containing the synced source
    expect(fs.lstatSync(collidingFile).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(collidingFile, "utf-8")).toBe("export const fresh = 2;\n");
    expect(fs.lstatSync(collidingDir).isSymbolicLink()).toBe(false);
    expect(fs.lstatSync(collidingDir).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(collidingDir, "nested.ts"), "utf-8")).toBe("export const nested = 2;\n");
  });
});
