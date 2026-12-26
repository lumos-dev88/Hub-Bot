import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "bun";
import { BotRuntimeManager } from "./bots/manager.js";
import { BotStore } from "./bots/store.js";
import type { WsBotSocketData } from "./bots/types.js";
import { isLocked, setLocked, setUnlocked } from "./core/config.js";
import { IDEMPOTENCY_KEY_HEADER, IDEMPOTENT_REPLAY_HEADER } from "./core/idempotency.js";
import { startHttpServer } from "./http-server.js";
import { resolveDashboardCacheControl } from "./routes/dashboard.js";

const tempDirs: string[] = [];
const activeServers: Array<Server<WsBotSocketData>> = [];
const activeManagers: BotRuntimeManager[] = [];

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

afterEach(async () => {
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
  // Reset process-level lockState while HUB_BOT_DIR still points to isolated temp dir
  if (isLocked()) {
    try {
      setUnlocked();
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

function setupIsolatedServer(options?: { isHubLocked?: () => boolean }) {
  const hubDir = makeTempDir("hub-http-server-");
  process.env.HUB_BOT_DIR = hubDir;
  delete process.env.FORGE_HUB_DIR;
  delete process.env.HUB_API_TOKEN;

  const store = new BotStore(hubDir);
  const manager = new BotRuntimeManager({
    store,
    ...(options?.isHubLocked ? { isHubLocked: options.isHubLocked } : {}),
    log: () => {},
    logError: () => {},
  });
  activeManagers.push(manager);

  const server = startHttpServer({ host: "127.0.0.1", port: 0, devtailorPort: 34781 }, manager);
  activeServers.push(server);

  const baseUrl = `http://127.0.0.1:${server.port}`;
  return { hubDir, store, manager, server, baseUrl };
}

describe("HTTP Server — Gateway 423 HUB_LOCKED guard & X-Idempotency-Key", () => {
  it("blocks mutating REST endpoints with 423 HUB_LOCKED while allowing GET reads, /api/unlock, and read-only MCP calls", async () => {
    const { store, baseUrl } = setupIsolatedServer();
    const bot = store.createBot({ name: "锁测助手", framework: "antigravity" });

    // Lock the isolated Hub via lock.json (also validates POST /api/unlock end-to-end)
    setLocked("test");
    expect(isLocked()).toBe(true);

    // 1. Mutating routes are uniformly intercepted at gateway with 423 HUB_LOCKED
    const patchBotRes = await fetch(`${baseUrl}/api/bots/${bot.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "不应修改成功" }),
    });
    expect(patchBotRes.status).toBe(423);
    const patchBotJson = (await patchBotRes.json()) as { ok: boolean; error: { code: string } };
    expect(patchBotJson.ok).toBe(false);
    expect(patchBotJson.error.code).toBe("HUB_LOCKED");
    expect(store.getBot(bot.id)?.name).toBe("锁测助手");

    const deleteBotRes = await fetch(`${baseUrl}/api/bots/${bot.id}`, {
      method: "DELETE",
    });
    expect(deleteBotRes.status).toBe(423);
    expect(((await deleteBotRes.json()) as { error: { code: string } }).error.code).toBe("HUB_LOCKED");
    expect(store.getBot(bot.id)).not.toBeNull();

    const journalRes = await fetch(`${baseUrl}/api/bots/${bot.id}/memory/journal`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entry: "锁定时禁止写日记" }),
    });
    expect(journalRes.status).toBe(423);
    expect(((await journalRes.json()) as { error: { code: string } }).error.code).toBe("HUB_LOCKED");

    const createWsRes = await fetch(`${baseUrl}/api/workspaces`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [IDEMPOTENCY_KEY_HEADER]: "ws-locked-key-001",
      },
      body: JSON.stringify({ name: "锁定项目" }),
    });
    expect(createWsRes.status).toBe(423);
    expect(((await createWsRes.json()) as { error: { code: string } }).error.code).toBe("HUB_LOCKED");

    // 2. Read-only GET endpoints stay accessible
    const healthRes = await fetch(`${baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { ok: boolean; data: { name: string; locked: boolean } };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.data.name).toBe("hub-bot");
    expect(healthJson.data.locked).toBe(true);

    const botsRes = await fetch(`${baseUrl}/api/bots`);
    expect(botsRes.status).toBe(200);
    const botsJson = (await botsRes.json()) as { ok: boolean; data: { bots: Array<{ bot: { id: string } }> } };
    expect(botsJson.ok).toBe(true);
    expect(botsJson.data.bots.some((item) => item.bot.id === bot.id)).toBe(true);

    // 3. /mcp/bots/:id passes gateway and enforces fine-grained read/write lock inside MCP
    const mcpReadRes = await fetch(`${baseUrl}/mcp/bots/${bot.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_org_chart", arguments: {} },
      }),
    });
    expect(mcpReadRes.status).toBe(200);
    const mcpReadJson = (await mcpReadRes.json()) as { result: { isError?: boolean } };
    expect(mcpReadJson.result.isError).toBeUndefined();

    const mcpWriteRes = await fetch(`${baseUrl}/mcp/bots/${bot.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "blackboard_write", arguments: { key: "k1", content: "v1" } },
      }),
    });
    expect(mcpWriteRes.status).toBe(200);
    const mcpWriteJson = (await mcpWriteRes.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(mcpWriteJson.result.isError).toBe(true);
    expect(mcpWriteJson.result.content[0]?.text).toContain("423 HUB_LOCKED");

    // 4. POST /api/unlock bypasses gateway lock and unlocks Hub
    const unlockRes = await fetch(`${baseUrl}/api/unlock`, { method: "POST" });
    expect(unlockRes.status).toBe(200);
    const unlockJson = (await unlockRes.json()) as { ok: boolean; data: { locked: boolean } };
    expect(unlockJson.ok).toBe(true);
    expect(unlockJson.data.locked).toBe(false);
    expect(isLocked()).toBe(false);

    // 5. Same idempotency key after unlock succeeds (423 response was not cached)
    const createWsAfterUnlock = await fetch(`${baseUrl}/api/workspaces`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [IDEMPOTENCY_KEY_HEADER]: "ws-locked-key-001",
      },
      body: JSON.stringify({ name: "解锁后项目" }),
    });
    expect(createWsAfterUnlock.status).toBe(201);
    expect(createWsAfterUnlock.headers.get(IDEMPOTENT_REPLAY_HEADER)).toBeNull();
  });

  it("respects injected manager.isHubLocked() in gateway write guard", async () => {
    let locked = true;
    const { store, baseUrl } = setupIsolatedServer({ isHubLocked: () => locked });
    const bot = store.createBot({ name: "注入锁Bot", framework: "antigravity" });

    const blocked = await fetch(`${baseUrl}/api/bots/${bot.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "改名" }),
    });
    expect(blocked.status).toBe(423);

    locked = false;
    const allowed = await fetch(`${baseUrl}/api/bots/${bot.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "已改名" }),
    });
    expect(allowed.status).toBe(200);
    expect(store.getBot(bot.id)?.name).toBe("已改名");
  });

  it("deduplicates concurrent POST /api/workspaces with same X-Idempotency-Key and replays response cleanly", async () => {
    const { store, baseUrl } = setupIsolatedServer();
    const initialCount = store.listWorkspaces().length;
    const idemKey = "ws-create-concurrent-2026-01";

    const sendCreate = (reqId: string) =>
      fetch(`${baseUrl}/api/workspaces`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Request-Id": reqId,
          [IDEMPOTENCY_KEY_HEADER]: idemKey,
        },
        body: JSON.stringify({ name: "幂等并发项目" }),
      });

    const [resA, resB] = await Promise.all([sendCreate("req_idem_first"), sendCreate("req_idem_second")]);
    const [textA, textB] = await Promise.all([resA.text(), resB.text()]);

    expect(resA.status).toBe(201);
    expect(resB.status).toBe(201);
    expect(textA).toBe(textB);

    // Exactly one of the two concurrent responses is the fresh execution and the other is the replay
    const replayFlags = [
      resA.headers.get(IDEMPOTENT_REPLAY_HEADER),
      resB.headers.get(IDEMPOTENT_REPLAY_HEADER),
    ];
    expect(replayFlags.filter((v) => v === "true")).toHaveLength(1);
    expect(replayFlags.filter((v) => v === null)).toHaveLength(1);

    // Each response carries its own X-Request-Id
    expect(resA.headers.get("X-Request-Id")).toBe("req_idem_first");
    expect(resB.headers.get("X-Request-Id")).toBe("req_idem_second");

    // Only one workspace was actually created
    expect(store.listWorkspaces().length).toBe(initialCount + 1);

    // A third sequential request with the same key also replays
    const resC = await sendCreate("req_idem_third");
    expect(resC.status).toBe(201);
    expect(resC.headers.get(IDEMPOTENT_REPLAY_HEADER)).toBe("true");
    expect(resC.headers.get("X-Request-Id")).toBe("req_idem_third");
    expect(await resC.text()).toBe(textA);
    expect(store.listWorkspaces().length).toBe(initialCount + 1);

    // Malformed X-Idempotency-Key is ignored silently without failing normal requests
    const malformedKeyRes = await fetch(`${baseUrl}/api/workspaces`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [IDEMPOTENCY_KEY_HEADER]: "bad",
      },
      body: JSON.stringify({ name: "忽略非法幂等键项目" }),
    });
    expect(malformedKeyRes.status).toBe(201);
    expect(malformedKeyRes.headers.get(IDEMPOTENT_REPLAY_HEADER)).toBeNull();
    expect(store.listWorkspaces().length).toBe(initialCount + 2);
  });

  it("sets no-cache/no-store on dashboard index.html & SPA shells and immutable on hashed /assets/* (HUB-32)", async () => {
    expect(resolveDashboardCacheControl("/", ".html")).toBe("no-cache, no-store, must-revalidate");
    expect(resolveDashboardCacheControl("/index.html", ".html")).toBe("no-cache, no-store, must-revalidate");
    expect(resolveDashboardCacheControl("/assets/ActionsView-BIjSNPFv.js", ".js")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(resolveDashboardCacheControl("/favicon.ico", ".ico")).toBe("no-cache");

    const { baseUrl } = setupIsolatedServer();
    const indexRes = await fetch(`${baseUrl}/`);
    if (indexRes.status === 200) {
      expect(indexRes.headers.get("Cache-Control")).toBe("no-cache, no-store, must-revalidate");
      expect(indexRes.headers.get("Content-Type")).toContain("text/html");
    }
    const spaRes = await fetch(`${baseUrl}/app/dashboard-view`);
    if (spaRes.status === 200) {
      expect(spaRes.headers.get("Cache-Control")).toBe("no-cache, no-store, must-revalidate");
      expect(spaRes.headers.get("Content-Type")).toContain("text/html");
    }
  });
});
