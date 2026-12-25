import { afterEach, describe, expect, test } from "bun:test";
import {
  HUB_AUTH_EVENT,
  HubApiClientError,
  authenticateDashboard,
  emitAuthState,
  fetchHealth,
  logoutDashboard,
  setDashboardBearerToken,
  unwrapApiResponse,
} from "@/lib/auth-api";
import {
  apiCollaborateWithBot,
  apiCreateBot,
  apiDeleteBot,
  apiFetchBlackboard,
  apiFetchBotLogs,
  apiFetchBotMessages,
  apiInterruptBot,
  apiPollWechatQr,
  apiSetBotSelectedProjects,
  apiStreamBotMessage,
  fetchServerBots,
  type ServerBotView,
  type ServerLogRecord,
} from "./api";

const originalFetch = globalThis.fetch;

function makeServerBotView(id = "bot-1"): ServerBotView {
  return {
    bot: {
      id,
      name: `Bot ${id}`,
      description: "Envelope contract test bot",
      framework: "antigravity",
      frameworkConfig: { workingDir: "~/代码", skipPermissions: false },
      enabled: true,
      avatarSeed: 42,
      avatarShape: "orbit",
      createdAt: "2026-12-24T00:00:00.000Z",
      updatedAt: "2026-12-24T00:00:00.000Z",
    },
    runtime: {
      status: "running",
      activeTurns: 0,
      currentModelId: "gemini-4-neon-high",
    },
    projects: [],
    activeProjectId: undefined,
    channels: [],
  };
}

function envelopeOk<T>(data: T, status = 200, requestId = "req_ok_001"): Response {
  return Response.json(
    { ok: true, data, requestId },
    { status, headers: { "X-Request-Id": requestId } },
  );
}

function envelopeError(
  status: number,
  code: string,
  message: string,
  requestId = "req_err_001",
  details?: unknown,
): Response {
  return Response.json(
    {
      ok: false,
      error: {
        code,
        message,
        ...(details !== undefined ? { details } : {}),
      },
      requestId,
    },
    { status, headers: { "X-Request-Id": requestId } },
  );
}

function mockFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    return await handler(url, init);
  }) as typeof fetch;
}

function captureAuthEvents(): {
  events: Array<{ required?: boolean; message?: string }>;
  dispose: () => void;
} {
  const target: EventTarget =
    typeof window !== "undefined" && typeof window.addEventListener === "function"
      ? window
      : globalThis;
  const events: Array<{ required?: boolean; message?: string }> = [];
  const listener = (ev: Event) => {
    const detail = (ev as CustomEvent<{ required?: boolean; message?: string }>).detail ?? {};
    events.push(detail);
  };
  target.addEventListener(HUB_AUTH_EVENT, listener);
  return {
    events,
    dispose: () => target.removeEventListener(HUB_AUTH_EVENT, listener),
  };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  setDashboardBearerToken("");
});

describe("Unified HTTP ApiEnvelope client contract", () => {
  test("1) unwraps { ok: true, data, requestId } across auth, bot CRUD, logs, and channel endpoints", async () => {
    const direct = await unwrapApiResponse<{ greeting: string }>(
      envelopeOk({ greeting: "hello" }, 200, "req_direct_1"),
    );
    expect(direct).toEqual({ greeting: "hello" });

    const sampleView = makeServerBotView("bot-alpha");
    const sampleLog: ServerLogRecord = {
      ts: "2026-12-24T04:00:00.000Z",
      level: "warn",
      module: "channel.wechat",
      msg: "QR session refreshed",
      botId: "bot-alpha",
      requestId: "req_log_1",
    };
    const seenUrls: string[] = [];

    mockFetch((url, init) => {
      seenUrls.push(`${init?.method ?? "GET"} ${url}`);
      if (url === "/api/health") {
        return envelopeOk({
          name: "hub-bot",
          version: "0.3.0",
          uptime: 128,
          locked: false,
        });
      }
      if (url === "/api/dashboard-auth") {
        return envelopeOk({ authenticated: true, authRequired: true });
      }
      if (url === "/api/dashboard-logout") {
        return envelopeOk({ authenticated: false });
      }
      if (url === "/api/bots" && (!init?.method || init.method === "GET")) {
        return envelopeOk({ bots: [sampleView] });
      }
      if (url === "/api/bots" && init?.method === "POST") {
        return envelopeOk({ bot: sampleView }, 201, "req_created_1");
      }
      if (url === "/api/bots/bot-alpha" && init?.method === "DELETE") {
        return envelopeOk({ deleted: true, botId: "bot-alpha" });
      }
      if (url === "/api/bots/bot-alpha/interrupt") {
        return envelopeOk({ interrupted: true });
      }
      if (url.startsWith("/api/bots/bot-alpha/messages")) {
        return envelopeOk({
          messages: [
            {
              id: "m1",
              ts: "2026-12-24T04:00:00.000Z",
              role: "user",
              channel: "dashboard",
              sender: "owner",
              text: "status",
            },
          ],
        });
      }
      if (url.startsWith("/api/bots/bot-alpha/logs")) {
        return envelopeOk({ logs: [sampleLog] });
      }
      if (url === "/api/bots/bot-alpha/channels/wechat/qr/sid-1") {
        return envelopeOk({ status: "pending", bot: null });
      }
      if (url === "/api/bots/bot-alpha/projects/selection" && init?.method === "PUT") {
        return envelopeOk({
          bot: {
            ...sampleView,
            selectedProjectIds: ["proj-1", "proj-2"],
            selectedDirs: ["~/代码/hub-bot", "~/代码/devtailor"],
          },
        });
      }
      if (url === "/api/bots/blackboard" && (!init?.method || init.method === "GET")) {
        return envelopeOk({
          entries: [
            {
              key: "contract/scope",
              title: "Scope Contract",
              content: "selectedProjectIds[]",
              authorBotId: "bot-alpha",
              authorBotName: "Bot bot-alpha",
              updatedAt: "2026-12-24T04:10:00.000Z",
            },
          ],
          writeLeases: [],
        });
      }
      if (url === "/api/bots/bot-alpha/collaborate" && init?.method === "POST") {
        return envelopeOk({
          collaboration: {
            fromBotId: "bot-alpha",
            toBotId: "bot-beta",
            toBotName: "Bot Beta",
            mode: "consult",
            scopedDirs: ["~/代码/hub-bot"],
            reply: "契约一致",
            durationMs: 45,
          },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const health = await fetchHealth();
    expect(health).toEqual({
      name: "hub-bot",
      version: "0.3.0",
      uptime: 128,
      locked: false,
    });

    const authRes = await authenticateDashboard("secret-token");
    expect(authRes).toEqual({ success: true, authRequired: true });

    const passAuthRes = await authenticateDashboard({ username: "admin", password: "admin" });
    expect(passAuthRes).toEqual({ success: true, authRequired: true });

    setDashboardBearerToken("secret-token");
    const loggedOut = await logoutDashboard();
    expect(loggedOut).toBe(true);

    const listRes = await fetchServerBots();
    expect(listRes.supported).toBe(true);
    expect(listRes.bots).toHaveLength(1);
    expect(listRes.bots[0].bot.id).toBe("bot-alpha");

    const created = await apiCreateBot({
      name: "Bot bot-alpha",
      framework: "antigravity",
      frameworkConfig: { workingDir: "~/代码" },
      avatarSeed: 42,
      avatarShape: "orbit",
    });
    expect(created.bot.id).toBe("bot-alpha");

    const deleted = await apiDeleteBot("bot-alpha");
    expect(deleted).toEqual({ deleted: true, botId: "bot-alpha" });

    const interrupted = await apiInterruptBot("bot-alpha");
    expect(interrupted).toEqual({ interrupted: true });

    const messages = await apiFetchBotMessages("bot-alpha", 50, "proj-1");
    expect(messages).toHaveLength(1);
    expect(messages[0].id).toBe("m1");

    const logs = await apiFetchBotLogs("bot-alpha", { level: "warn", limit: 25 });
    expect(logs).toEqual([sampleLog]);
    expect(seenUrls).toContain("GET /api/bots/bot-alpha/logs?level=warn&limit=25");

    const qrPoll = await apiPollWechatQr("bot-alpha", "sid-1");
    expect(qrPoll).toEqual({ status: "pending", bot: null });

    const scopeUpdated = await apiSetBotSelectedProjects("bot-alpha", ["proj-1", "proj-2"]);
    expect(scopeUpdated.selectedProjectIds).toEqual(["proj-1", "proj-2"]);

    const bb = await apiFetchBlackboard();
    expect(bb.entries[0]?.key).toBe("contract/scope");

    const collab = await apiCollaborateWithBot("bot-alpha", {
      toBotId: "bot-beta",
      mode: "consult",
      goal: "核对字段",
    });
    expect(collab.reply).toBe("契约一致");
  });

  test("2) dispatches HUB_AUTH_EVENT and throws HubApiClientError on 401 UNAUTHORIZED", async () => {
    const capture = captureAuthEvents();
    try {
      mockFetch(() =>
        envelopeError(401, "UNAUTHORIZED", "未授权访问，请提供有效的 API Token", "req_401_abc"),
      );

      let caught: unknown;
      try {
        await apiFetchBotLogs("bot-1");
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(HubApiClientError);
      const apiErr = caught as HubApiClientError;
      expect(apiErr.status).toBe(401);
      expect(apiErr.code).toBe("UNAUTHORIZED");
      expect(apiErr.message).toBe("未授权访问，请提供有效的 API Token");
      expect(apiErr.requestId).toBe("req_401_abc");

      expect(capture.events).toEqual([
        { required: true, message: "未授权访问，请提供有效的 API Token" },
      ]);

      // Consecutive 401s while already in auth-required state are deduplicated (no event storm)
      let dedupErr: unknown;
      try {
        await apiStreamBotMessage("bot-1", "hi", () => {});
      } catch (err) {
        dedupErr = err;
      }
      expect(dedupErr).toBeInstanceOf(HubApiClientError);
      expect((dedupErr as HubApiClientError).status).toBe(401);
      expect(capture.events).toHaveLength(1);

      // Once re-authenticated (required: false), a subsequent pre-stream 401 emits HUB_AUTH_EVENT again
      emitAuthState(false);
      let streamErr: unknown;
      try {
        await apiStreamBotMessage("bot-1", "hi", () => {});
      } catch (err) {
        streamErr = err;
      }
      expect(streamErr).toBeInstanceOf(HubApiClientError);
      expect((streamErr as HubApiClientError).status).toBe(401);
      expect(capture.events).toHaveLength(3);
      expect(capture.events.at(-1)).toEqual({
        required: true,
        message: "未授权访问，请提供有效的 API Token",
      });
    } finally {
      capture.dispose();
    }
  });

  test("3) preserves code, status, details, and requestId on 400 VALIDATION_ERROR and 404 BOT_NOT_FOUND", async () => {
    const capture = captureAuthEvents();
    try {
      let validationCaught: unknown;
      try {
        await unwrapApiResponse(
          envelopeError(400, "VALIDATION_ERROR", "name 不能为空", "req_400_val", {
            field: "name",
          }),
        );
      } catch (err) {
        validationCaught = err;
      }

      expect(validationCaught).toBeInstanceOf(HubApiClientError);
      const valErr = validationCaught as HubApiClientError;
      expect(valErr.status).toBe(400);
      expect(valErr.code).toBe("VALIDATION_ERROR");
      expect(valErr.message).toBe("name 不能为空");
      expect(valErr.requestId).toBe("req_400_val");
      expect(valErr.details).toEqual({ field: "name" });

      mockFetch(() =>
        envelopeError(404, "BOT_NOT_FOUND", "Bot bot-missing 不存在", "req_404_bot"),
      );

      let notFoundCaught: unknown;
      try {
        await apiDeleteBot("bot-missing");
      } catch (err) {
        notFoundCaught = err;
      }

      expect(notFoundCaught).toBeInstanceOf(HubApiClientError);
      const nfErr = notFoundCaught as HubApiClientError;
      expect(nfErr.status).toBe(404);
      expect(nfErr.code).toBe("BOT_NOT_FOUND");
      expect(nfErr.message).toBe("Bot bot-missing 不存在");
      expect(nfErr.requestId).toBe("req_404_bot");

      // Non-401 errors must not dispatch HUB_AUTH_EVENT
      expect(capture.events).toHaveLength(0);
    } finally {
      capture.dispose();
    }
  });

  test("4) falls back cleanly to HubApiClientError on non-JSON or malformed responses", async () => {
    const capture = captureAuthEvents();
    try {
      // Case A: HTML 502 gateway page with X-Request-Id header
      const htmlRes = new Response("<html><body>502 Bad Gateway</body></html>", {
        status: 502,
        statusText: "Bad Gateway",
        headers: { "Content-Type": "text/html", "X-Request-Id": "req_gw_502" },
      });

      let htmlCaught: unknown;
      try {
        await unwrapApiResponse(htmlRes);
      } catch (err) {
        htmlCaught = err;
      }
      expect(htmlCaught).toBeInstanceOf(HubApiClientError);
      const gwErr = htmlCaught as HubApiClientError;
      expect(gwErr.status).toBe(502);
      expect(gwErr.code).toBe("INVALID_RESPONSE");
      expect(gwErr.requestId).toBe("req_gw_502");
      expect(gwErr.message).toContain("HTTP 502");
      expect(gwErr.message).toContain("502 Bad Gateway");

      // Case B: Empty body 500 error
      const emptyRes = new Response("", { status: 500, statusText: "Internal Server Error" });
      let emptyCaught: unknown;
      try {
        await unwrapApiResponse(emptyRes);
      } catch (err) {
        emptyCaught = err;
      }
      expect(emptyCaught).toBeInstanceOf(HubApiClientError);
      expect((emptyCaught as HubApiClientError).status).toBe(500);
      expect((emptyCaught as HubApiClientError).code).toBe("INVALID_RESPONSE");

      // Case C: Legacy non-envelope JSON `{ success: true, bots: [] }` is rejected rather than silently returning undefined
      const legacyRes = Response.json({ success: true, bots: [] }, { status: 200 });
      let legacyCaught: unknown;
      try {
        await unwrapApiResponse(legacyRes);
      } catch (err) {
        legacyCaught = err;
      }
      expect(legacyCaught).toBeInstanceOf(HubApiClientError);

      // Case D: Non-JSON 401 plain text still triggers HUB_AUTH_EVENT
      const plain401 = new Response("Unauthorized", { status: 401 });
      let plain401Caught: unknown;
      try {
        await unwrapApiResponse(plain401);
      } catch (err) {
        plain401Caught = err;
      }
      expect(plain401Caught).toBeInstanceOf(HubApiClientError);
      expect((plain401Caught as HubApiClientError).code).toBe("UNAUTHORIZED");
      expect(capture.events).toHaveLength(1);
      expect(capture.events[0].required).toBe(true);
    } finally {
      capture.dispose();
    }
  });
});
