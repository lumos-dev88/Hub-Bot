import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BotRuntimeManager } from "../bots/manager.js";
import { BotStore } from "../bots/store.js";
import { startHttpServer } from "../http-server.js";
import { AppError, apiErrorFromUnknown, apiOk, parseJsonObject, resolveRequestId } from "./http.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

describe("core/http.ts — unified envelope, requestId & HTTP server error contract", () => {
  it("preserves valid incoming X-Request-Id and generates req_* when absent or invalid", () => {
    const preserved = resolveRequestId(
      new Request("http://127.0.0.1/api/health", { headers: { "X-Request-Id": "client-req-001" } }),
    );
    expect(preserved).toBe("client-req-001");

    const generated = resolveRequestId(
      new Request("http://127.0.0.1/api/health", { headers: { "X-Request-Id": "bad id with spaces!" } }),
    );
    expect(generated).toMatch(/^req_[a-z0-9]+_[a-f0-9]{6}$/);
  });

  it("serializes apiOk and AppError envelopes with X-Request-Id header", async () => {
    const okRes = apiOk("req_test_1", { hello: "world" }, { status: 201 });
    expect(okRes.status).toBe(201);
    expect(okRes.headers.get("X-Request-Id")).toBe("req_test_1");
    expect(await okRes.json()).toEqual({
      ok: true,
      data: { hello: "world" },
      requestId: "req_test_1",
    });

    const errRes = apiErrorFromUnknown("req_test_2", AppError.notFound("BOT_NOT_FOUND", "Bot 不存在: bot-999"));
    expect(errRes.status).toBe(404);
    expect(errRes.headers.get("X-Request-Id")).toBe("req_test_2");
    expect(await errRes.json()).toEqual({
      ok: false,
      error: { code: "BOT_NOT_FOUND", message: "Bot 不存在: bot-999" },
      requestId: "req_test_2",
    });
  });

  it("rejects malformed JSON and non-object JSON bodies with INVALID_JSON / VALIDATION_ERROR", async () => {
    await expect(
      parseJsonObject(new Request("http://127.0.0.1/bots", { method: "POST", body: "{broken" })),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_JSON" });

    await expect(
      parseJsonObject(new Request("http://127.0.0.1/bots", { method: "POST", body: "[1,2,3]" })),
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
  });

  it("serves full /api/* JSON envelope, auth 401, route 404, and /api/logs over real HTTP server", async () => {
    const savedDir = process.env.HUB_BOT_DIR;
    const savedSilent = process.env.HUB_BOT_SILENT_STDERR;
    const hubDir = makeTempDir("hub-http-contract-");
    process.env.HUB_BOT_DIR = hubDir;
    process.env.HUB_BOT_SILENT_STDERR = "1";
    fs.writeFileSync(path.join(hubDir, "api-token"), "tok_test_secret_123", { mode: 0o600 });

    const store = new BotStore(hubDir);
    const manager = new BotRuntimeManager({
      store,
      createAdapter: () => null,
      log: () => {},
      logError: () => {},
    });
    const server = startHttpServer({ host: "127.0.0.1", port: 0 }, manager);
    const base = `http://127.0.0.1:${server.port}`;

    try {
      // 1. Public /api/health works without token and echoes X-Request-Id
      const healthRes = await fetch(`${base}/api/health`, {
        headers: { "X-Request-Id": "e2e-health-01" },
      });
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers.get("X-Request-Id")).toBe("e2e-health-01");
      const healthBody = (await healthRes.json()) as {
        ok: boolean;
        requestId: string;
        data: { name: string; locked: boolean };
      };
      expect(healthBody.ok).toBe(true);
      expect(healthBody.requestId).toBe("e2e-health-01");
      expect(healthBody.data.name).toBe("hub-bot");

      // 2. Protected /api/status without token returns 401 UNAUTHORIZED JSON envelope
      const unauthRes = await fetch(`${base}/api/status`);
      expect(unauthRes.status).toBe(401);
      const unauthBody = (await unauthRes.json()) as { ok: boolean; error: { code: string } };
      expect(unauthBody.ok).toBe(false);
      expect(unauthBody.error.code).toBe("UNAUTHORIZED");

      // 2b. Dashboard username/password auth (default admin/admin) sets 30-day HttpOnly cookie & authorizes /api/status
      const badPassRes = await fetch(`${base}/api/dashboard-auth`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "admin", password: "wrong-password" }),
      });
      expect(badPassRes.status).toBe(401);
      expect(((await badPassRes.json()) as { error: { code: string } }).error.code).toBe("UNAUTHORIZED");

      const passAuthRes = await fetch(`${base}/api/dashboard-auth`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "admin", password: "admin" }),
      });
      expect(passAuthRes.status).toBe(200);
      const setCookie = passAuthRes.headers.get("Set-Cookie") ?? "";
      expect(setCookie).toContain("hub_bot_dashboard=");
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("Max-Age=2592000");

      const cookiePair = setCookie.split(";")[0]!;
      const cookieStatusRes = await fetch(`${base}/api/status`, {
        headers: { Cookie: cookiePair },
      });
      expect(cookieStatusRes.status).toBe(200);

      // Backward-compatible token login on /api/dashboard-auth still works
      const tokenAuthRes = await fetch(`${base}/api/dashboard-auth`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "tok_test_secret_123" }),
      });
      expect(tokenAuthRes.status).toBe(200);

      // 3. Authenticated /api/status returns camelCase hub + bots summary
      const authHeaders = {
        Authorization: "Bearer tok_test_secret_123",
        "Content-Type": "application/json",
      };
      const statusRes = await fetch(`${base}/api/status`, { headers: authHeaders });
      expect(statusRes.status).toBe(200);
      const statusBody = (await statusRes.json()) as {
        ok: boolean;
        data: { hub: { hubDir: string; memoryMb: number }; bots: { total: number } };
      };
      expect(statusBody.ok).toBe(true);
      expect(statusBody.data.hub.hubDir).toBe(hubDir);
      expect(typeof statusBody.data.hub.memoryMb).toBe("number");
      expect(statusBody.data.bots.total).toBe(0);

      // 4. POST /api/bots validation error & success
      const invalidCreate = await fetch(`${base}/api/bots`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ name: "   ", framework: "antigravity" }),
      });
      expect(invalidCreate.status).toBe(400);
      expect(((await invalidCreate.json()) as { error: { code: string } }).error.code).toBe("VALIDATION_ERROR");

      const createdRes = await fetch(`${base}/api/bots`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ name: "API 测试 Bot", framework: "antigravity", enabled: false }),
      });
      expect(createdRes.status).toBe(201);
      const createdBody = (await createdRes.json()) as {
        ok: boolean;
        data: { bot: { bot: { id: string; name: string } } };
      };
      expect(createdBody.ok).toBe(true);
      const botId = createdBody.data.bot.bot.id;

      // 5. Missing Bot returns 404 BOT_NOT_FOUND, unknown /api/* route returns 404 ROUTE_NOT_FOUND JSON (never HTML)
      const missingBot = await fetch(`${base}/api/bots/bot-does-not-exist`, { headers: authHeaders });
      expect(missingBot.status).toBe(404);
      expect(((await missingBot.json()) as { error: { code: string } }).error.code).toBe("BOT_NOT_FOUND");

      const missingRoute = await fetch(`${base}/api/unknown-endpoint`, { headers: authHeaders });
      expect(missingRoute.status).toBe(404);
      expect(((await missingRoute.json()) as { error: { code: string } }).error.code).toBe("ROUTE_NOT_FOUND");

      // 6. /api/logs & /api/bots/:botId/logs return structured log envelopes
      const logsRes = await fetch(`${base}/api/logs?limit=20`, { headers: authHeaders });
      expect(logsRes.status).toBe(200);
      const logsBody = (await logsRes.json()) as { ok: boolean; data: { logs: Array<{ module: string }> } };
      expect(logsBody.ok).toBe(true);
      expect(Array.isArray(logsBody.data.logs)).toBe(true);

      const botLogsRes = await fetch(`${base}/api/bots/${botId}/logs?limit=10`, { headers: authHeaders });
      expect(botLogsRes.status).toBe(200);
      expect(((await botLogsRes.json()) as { ok: boolean }).ok).toBe(true);
    } finally {
      server.stop(true);
      await manager.stopAll();
      if (savedDir !== undefined) process.env.HUB_BOT_DIR = savedDir;
      else delete process.env.HUB_BOT_DIR;
      if (savedSilent !== undefined) process.env.HUB_BOT_SILENT_STDERR = savedSilent;
      else delete process.env.HUB_BOT_SILENT_STDERR;
    }
  });
});
