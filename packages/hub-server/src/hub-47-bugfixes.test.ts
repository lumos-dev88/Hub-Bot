import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BotRuntimeManager } from "./bots/manager.js";
import { BotStore } from "./bots/store.js";
import { handleElementTargets } from "./channels/devtailor/element-routes.js";
import { AppError, safeDecodeUriComponent } from "./core/http.js";
import {
  HttpIdempotencyCache,
  IDEMPOTENCY_KEY_HEADER,
  IDEMPOTENT_REPLAY_HEADER,
  buildIdempotencyCacheKey,
  computeRequestBodyFingerprint,
} from "./core/idempotency.js";
import { startHttpServer } from "./http-server.js";
import { handleBotMcpRequest } from "./mcp/mcp-endpoint.js";
import { handleDashboardAuth, handleDashboardAuthSession, hasDashboardSession } from "./routes/dashboard.js";

const tempDirs: string[] = [];
const activeServers: Array<{ stop: (closeActiveConnections?: boolean) => void }> = [];
const activeManagers: BotRuntimeManager[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createIsolatedRuntime(opts?: { apiToken?: string }) {
  const hubDir = makeTempDir("hub47-");
  const prevHubDir = process.env.HUB_BOT_DIR;
  const prevApiToken = process.env.HUB_API_TOKEN;
  process.env.HUB_BOT_DIR = hubDir;
  delete process.env.HUB_API_TOKEN;

  if (opts?.apiToken) {
    fs.writeFileSync(path.join(hubDir, "api-token"), opts.apiToken, { encoding: "utf-8", mode: 0o600 });
  }

  const store = new BotStore(hubDir);
  const manager = new BotRuntimeManager({
    store,
    isHubLocked: () => false,
    createAdapter: (bot) => ({
      framework: "custom",
      start: async () => {},
      stop: async () => {},
      interrupt: async () => {},
      health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
      sendPrompt: async () => ({ finalText: "ok", sessionId: `sid-${bot.id}` }),
    }),
    log: () => {},
    logError: () => {},
  });
  activeManagers.push(manager);

  const server = startHttpServer({ host: "127.0.0.1", port: 0 }, manager);
  activeServers.push(server);

  const restoreEnv = () => {
    if (prevHubDir === undefined) delete process.env.HUB_BOT_DIR;
    else process.env.HUB_BOT_DIR = prevHubDir;
    if (prevApiToken === undefined) delete process.env.HUB_API_TOKEN;
    else process.env.HUB_API_TOKEN = prevApiToken;
  };

  return {
    hubDir,
    store,
    manager,
    server,
    baseUrl: `http://127.0.0.1:${server.port}`,
    restoreEnv,
  };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    try {
      srv.stop(true);
    } catch {
      // ignore
    }
  }
  while (activeManagers.length > 0) {
    const mgr = activeManagers.pop()!;
    try {
      await mgr.stopAll();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("HUB-47 BUG-2 — HttpIdempotencyCache 5xx bypass, queryString scope & payload conflict 409", () => {
  it("never caches 5xx responses and lets retries & concurrent waiters succeed cleanly", async () => {
    const cache = new HttpIdempotencyCache();
    let calls = 0;
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const key = buildIdempotencyCacheKey("POST", "/nodes/n1/bots", "idem-5xx-retry-01");
    const fn = async () => {
      calls += 1;
      if (calls === 1) {
        await gate;
        return Response.json({ ok: false, error: { code: "NODE_OFFLINE" } }, { status: 503 });
      }
      return Response.json({ ok: true, attempt: calls }, { status: 200 });
    };

    const p1 = cache.execute(key, fn, { requestFingerprint: "fp-same" });
    const p2 = cache.execute(key, fn, { requestFingerprint: "fp-same" });
    releaseFirst();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(503);
    expect(r2.status).toBe(200);
    expect(calls).toBe(2);
    expect(cache.size).toBe(0); // Waiter ran outside cache fill; next call caches 200

    const r3 = await cache.execute(key, fn, { requestFingerprint: "fp-same" });
    expect(r3.status).toBe(200);
    expect(r3.headers.get(IDEMPOTENT_REPLAY_HEADER)).toBeNull();
    expect(cache.size).toBe(1);

    const r4 = await cache.execute(key, fn, { requestFingerprint: "fp-same" });
    expect(r4.status).toBe(200);
    expect(r4.headers.get(IDEMPOTENT_REPLAY_HEADER)).toBe("true");
    expect(calls).toBe(3);
  });

  it("returns HTTP 409 CONFLICT when same X-Idempotency-Key is reused with a different request body (completed & in-flight)", async () => {
    const cache = new HttpIdempotencyCache();
    let releaseInFlight!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseInFlight = resolve;
    });

    const key = buildIdempotencyCacheKey("POST", "/workspaces", "idem-payload-conflict-01");
    const firstPromise = cache.execute(
      key,
      async () => {
        await gate;
        return Response.json({ ok: true, created: "A" }, { status: 201 });
      },
      { requestFingerprint: "fp-payload-A", requestId: "req_first" },
    );

    // Concurrent request with DIFFERENT payload immediately gets 409 without waiting
    const inFlightConflict = await cache.execute(
      key,
      async () => Response.json({ ok: true, created: "B" }, { status: 201 }),
      { requestFingerprint: "fp-payload-B", requestId: "req_conflict_inflight" },
    );
    expect(inFlightConflict.status).toBe(409);
    const inFlightJson = (await inFlightConflict.json()) as {
      ok: boolean;
      error: { code: string; message: string };
    };
    expect(inFlightJson.ok).toBe(false);
    expect(inFlightJson.error.code).toBe("CONFLICT");

    releaseInFlight();
    const firstRes = await firstPromise;
    expect(firstRes.status).toBe(201);

    // Subsequent request with DIFFERENT payload also gets 409 (never replays A!)
    const completedConflict = await cache.execute(
      key,
      async () => Response.json({ ok: true, created: "C" }, { status: 201 }),
      { requestFingerprint: "fp-payload-C", requestId: "req_conflict_done" },
    );
    expect(completedConflict.status).toBe(409);
    expect(completedConflict.headers.get(IDEMPOTENT_REPLAY_HEADER)).toBeNull();

    // Same payload still replays cleanly
    const validReplay = await cache.execute(
      key,
      async () => Response.json({ ok: true, created: "SHOULD_NOT_RUN" }, { status: 201 }),
      { requestFingerprint: "fp-payload-A", requestId: "req_replay" },
    );
    expect(validReplay.status).toBe(201);
    expect(validReplay.headers.get(IDEMPOTENT_REPLAY_HEADER)).toBe("true");
    expect(await validReplay.json()).toEqual({ ok: true, created: "A" });
  });

  it("enforces queryString-scoped idempotency keys & HTTP 409 payload conflict end-to-end on startHttpServer", async () => {
    const rt = createIsolatedRuntime();
    try {
      const idemKey = "idem-e2e-payload-01";
      const res1 = await fetch(`${rt.baseUrl}/api/workspaces`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [IDEMPOTENCY_KEY_HEADER]: idemKey,
        },
        body: JSON.stringify({ name: "工作区Alpha" }),
      });
      expect(res1.status).toBe(201);
      const data1 = (await res1.json()) as { data: { workspace: { id: string; name: string } } };
      expect(data1.data.workspace.name).toBe("工作区Alpha");

      // Same key + SAME body -> replays 201
      const replayRes = await fetch(`${rt.baseUrl}/api/workspaces`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [IDEMPOTENCY_KEY_HEADER]: idemKey,
        },
        body: JSON.stringify({ name: "工作区Alpha" }),
      });
      expect(replayRes.status).toBe(201);
      expect(replayRes.headers.get(IDEMPOTENT_REPLAY_HEADER)).toBe("true");
      const replayData = (await replayRes.json()) as { data: { workspace: { id: string } } };
      expect(replayData.data.workspace.id).toBe(data1.data.workspace.id);

      // Same key + DIFFERENT body -> HTTP 409 CONFLICT
      const conflictRes = await fetch(`${rt.baseUrl}/api/workspaces`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [IDEMPOTENCY_KEY_HEADER]: idemKey,
        },
        body: JSON.stringify({ name: "工作区Beta" }),
      });
      expect(conflictRes.status).toBe(409);
      const conflictJson = (await conflictRes.json()) as { ok: boolean; error: { code: string } };
      expect(conflictJson.ok).toBe(false);
      expect(conflictJson.error.code).toBe("CONFLICT");

      // Same key + DIFFERENT queryString -> distinct cache entry, succeeds cleanly
      const distinctQueryRes = await fetch(`${rt.baseUrl}/api/workspaces?source=alt`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [IDEMPOTENCY_KEY_HEADER]: idemKey,
        },
        body: JSON.stringify({ name: "工作区Gamma" }),
      });
      expect(distinctQueryRes.status).toBe(201);
      expect(distinctQueryRes.headers.get(IDEMPOTENT_REPLAY_HEADER)).toBeNull();
      const gammaData = (await distinctQueryRes.json()) as { data: { workspace: { id: string; name: string } } };
      expect(gammaData.data.workspace.name).toBe("工作区Gamma");
      expect(gammaData.data.workspace.id).not.toBe(data1.data.workspace.id);

      // Oversized body skips fingerprint cleanly without throwing
      const hugeReq = new Request("http://localhost/api/workspaces", {
        method: "POST",
        body: "x".repeat(256),
      });
      expect(await computeRequestBodyFingerprint(hugeReq, 64)).toBeUndefined();
    } finally {
      rt.restoreEnv();
    }
  });
});

describe("HUB-47 BUG-3 — MCP endpoint strict JSON-RPC object validation", () => {
  it("returns HTTP 400 -32600 Invalid Request for null, array, primitives, and missing-method objects while keeping valid notifications 202 and ping 200", async () => {
    const rt = createIsolatedRuntime();
    try {
      const bot = rt.store.createBot({ name: "MCP验证Bot", framework: "custom" });
      const routePath = `/mcp/bots/${bot.id}`;

      const invalidPayloads = ["null", "[]", "[1,2]", '"hello"', "123", "true", "{}", '{"jsonrpc":"2.0","id":1}', '{"method":""}'];
      for (const body of invalidPayloads) {
        const res = await handleBotMcpRequest(
          new Request(`http://localhost${routePath}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body,
          }),
          routePath,
          rt.manager,
        );
        expect(res).not.toBeNull();
        expect(res!.status).toBe(400);
        const json = (await res!.json()) as { jsonrpc: string; error: { code: number; message: string } };
        expect(json.jsonrpc).toBe("2.0");
        expect(json.error.code).toBe(-32600);
        expect(json.error.message).toBe("Invalid Request");
      }

      // Valid notification (has string method, no id) -> 202
      const notifRes = await handleBotMcpRequest(
        new Request(`http://localhost${routePath}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        }),
        routePath,
        rt.manager,
      );
      expect(notifRes!.status).toBe(202);

      // Valid ping request -> 200
      const pingRes = await handleBotMcpRequest(
        new Request(`http://localhost${routePath}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 42, method: "ping" }),
        }),
        routePath,
        rt.manager,
      );
      expect(pingRes!.status).toBe(200);
      expect(await pingRes!.json()).toEqual({ jsonrpc: "2.0", id: 42, result: {} });
    } finally {
      rt.restoreEnv();
    }
  });
});

describe("HUB-47 BUG-4 — safeDecodeUriComponent eliminates 500 on malformed percent-encoding across all routes", () => {
  it("throws 400 VALIDATION_ERROR in safeDecodeUriComponent and returns 400 across all REST routes & DevTailor element-routes", async () => {
    expect(safeDecodeUriComponent("hello%20world", "q")).toBe("hello world");
    try {
      safeDecodeUriComponent("%E0%A4%A", "actionId");
      expect.unreachable("should throw AppError 400");
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).status).toBe(400);
      expect((err as AppError).code).toBe("VALIDATION_ERROR");
    }

    // Malformed Cookie value never throws 500
    const badCookieReq = new Request("http://localhost/api/auth/session", {
      headers: { Cookie: "hub_bot_dashboard=%E0%A4%A; other=%ZZ" },
    });
    expect(hasDashboardSession(badCookieReq, "secret-token")).toBe(false);

    // DevTailor element-routes DELETE /element-targets/%E0%A4%A returns 400 (NOT 500)
    const dummyStore = {
      listElementTargets: () => [],
      getElementTarget: () => null,
      saveElementTarget: () => {},
      deleteElementTarget: () => {},
    };
    const dtRes = await handleElementTargets(
      new Request("http://localhost/element-targets/%E0%A4%A", { method: "DELETE" }),
      new URL("http://localhost/element-targets/%E0%A4%A"),
      dummyStore,
    );
    expect(dtRes).not.toBeNull();
    expect(dtRes!.status).toBe(400);

    // End-to-end HTTP server checks across routes with malformed %E0%A4%A -> ALL 400 VALIDATION_ERROR, ZERO 500
    const rt = createIsolatedRuntime();
    try {
      const badRequests: Array<{ method: string; path: string }> = [
        { method: "POST", path: "/api/system/restart-requests/%E0%A4%A/cancel" },
        { method: "GET", path: "/api/actions/%E0%A4%A" },
        { method: "PATCH", path: "/api/timers/%E0%A4%A" },
        { method: "PATCH", path: "/api/todos/%E0%A4%A" },
        { method: "GET", path: "/api/git/repos/%E0%A4%A/demo/branches" },
        { method: "GET", path: "/api/nodes/%E0%A4%A/logs" },
        { method: "GET", path: "/api/mcp/servers/%E0%A4%A/tools" },
        { method: "DELETE", path: "/api/bots/blackboard/%E0%A4%A" },
        { method: "GET", path: "/api/workspaces/%E0%A4%A" },
        { method: "GET", path: "/api/workspaces/ws-default/tables/%E0%A4%A" },
      ];

      for (const { method, path: reqPath } of badRequests) {
        const res = await fetch(`${rt.baseUrl}${reqPath}`, { method });
        expect(res.status).toBe(400);
        const body = (await res.json()) as { ok: boolean; error: { code: string } };
        expect(body.ok).toBe(false);
        expect(body.error.code).toBe("VALIDATION_ERROR");
      }
    } finally {
      rt.restoreEnv();
    }
  });
});

describe("HUB-47 BUG-6 — Public read-only GET /api/auth/session probe", () => {
  it("always returns HTTP 200 without leaking credentials for unauthenticated, Bearer, Cookie, and no-auth modes", async () => {
    const token = "hub47-test-secret-token-123456";

    // Unit check when auth disabled
    const noAuthRes = handleDashboardAuthSession(
      new Request("http://localhost/api/auth/session"),
      "",
      "req_noauth",
    );
    expect(noAuthRes.status).toBe(200);
    expect(await noAuthRes.json()).toEqual({
      ok: true,
      data: { authenticated: true, authRequired: false },
      requestId: "req_noauth",
    });

    // End-to-end with apiToken enabled
    const rt = createIsolatedRuntime({ apiToken: token });
    try {
      // 1. Unauthenticated -> HTTP 200 (NEVER 401!), authenticated=false, authRequired=true
      const unauthRes = await fetch(`${rt.baseUrl}/api/auth/session`);
      expect(unauthRes.status).toBe(200);
      const unauthText = await unauthRes.text();
      expect(unauthText).not.toContain(token);
      expect(JSON.parse(unauthText).data).toEqual({ authenticated: false, authRequired: true });

      // 2. Invalid Bearer -> still HTTP 200, authenticated=false
      const badBearerRes = await fetch(`${rt.baseUrl}/api/auth/session`, {
        headers: { Authorization: "Bearer wrong-token" },
      });
      expect(badBearerRes.status).toBe(200);
      expect((await badBearerRes.json()).data).toEqual({ authenticated: false, authRequired: true });

      // 3. Valid Bearer -> HTTP 200, authenticated=true
      const goodBearerRes = await fetch(`${rt.baseUrl}/api/auth/session`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(goodBearerRes.status).toBe(200);
      expect((await goodBearerRes.json()).data).toEqual({ authenticated: true, authRequired: true });

      // 4. Valid Dashboard session Cookie -> HTTP 200, authenticated=true
      const loginRes = await handleDashboardAuth(
        new Request(`${rt.baseUrl}/api/dashboard-auth`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token }),
        }),
        token,
        "req_login",
      );
      expect(loginRes.status).toBe(200);
      const setCookie = loginRes.headers.get("Set-Cookie") ?? "";
      const cookiePair = setCookie.split(";")[0] ?? "";
      expect(cookiePair).toContain("hub_bot_dashboard=");

      const cookieSessionRes = await fetch(`${rt.baseUrl}/api/auth/session`, {
        headers: { Cookie: cookiePair },
      });
      expect(cookieSessionRes.status).toBe(200);
      expect((await cookieSessionRes.json()).data).toEqual({ authenticated: true, authRequired: true });
    } finally {
      rt.restoreEnv();
    }
  });
});
