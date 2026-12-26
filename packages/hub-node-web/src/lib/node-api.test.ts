import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  effectiveSkipPermissions,
  formatUptime,
  hasHubTunnelMcp,
  isHubTunnelMcpUrl,
  joinCommandArgs,
  parseCommandArgs,
} from "./format";
import {
  NODE_AUTH_EVENT,
  NodeApiError,
  computeBackoffWithJitter,
  createBot,
  deleteBot,
  fetchBotChanges,
  fetchBotMessages,
  fetchBots,
  fetchNodeDiagnostics,
  fetchNodeHealth,
  fetchNodeInfo,
  fetchNodeLogs,
  getNodeAuthEventTarget,
  isNodeAuthRequired,
  reconnectHubUplink,
  resetNodeAuthStateForTests,
  restartBot,
  sendBotPromptRest,
  setNodeBearerToken,
  startBot,
  stopBot,
  unwrapNodeApiResponse,
  updateBot,
  updateNodeConfig,
} from "./node-api";

describe("node-api", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    resetNodeAuthStateForTests();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    resetNodeAuthStateForTests();
  });

  test("unwrapNodeApiResponse unwraps valid ApiEnvelope and extracts requestId on errors", async () => {
    const okRes = Response.json(
      { ok: true, data: { status: "ok" }, requestId: "req_abc123" },
      { status: 200, headers: { "X-Request-Id": "req_abc123" } },
    );
    expect(await unwrapNodeApiResponse<{ status: string }>(okRes)).toEqual({
      status: "ok",
    });

    const errRes = Response.json(
      {
        ok: false,
        error: {
          code: "VALIDATION_ERROR",
          message: "workingDir 不存在",
          details: { field: "workingDir" },
        },
        requestId: "req_err999",
      },
      { status: 400 },
    );

    let caught: unknown;
    try {
      await unwrapNodeApiResponse(errRes);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(NodeApiError);
    const apiErr = caught as NodeApiError;
    expect(apiErr.status).toBe(400);
    expect(apiErr.code).toBe("VALIDATION_ERROR");
    expect(apiErr.message).toBe("workingDir 不存在");
    expect(apiErr.requestId).toBe("req_err999");
    expect(apiErr.details).toEqual({ field: "workingDir" });
  });

  test("unwrapNodeApiResponse handles 401 by emitting deduplicated NODE_AUTH_EVENT", async () => {
    const target = getNodeAuthEventTarget();
    const events: Array<{ required?: boolean; message?: string }> = [];
    const listener = (ev: Event) => {
      events.push((ev as CustomEvent<{ required?: boolean; message?: string }>).detail);
    };
    target?.addEventListener(NODE_AUTH_EVENT, listener);

    try {
      const make401 = () =>
        Response.json(
          {
            ok: false,
            error: { code: "UNAUTHORIZED", message: "需要访问令牌" },
            requestId: "req_401",
          },
          { status: 401 },
        );

      await expect(unwrapNodeApiResponse(make401())).rejects.toThrow("需要访问令牌");
      await expect(unwrapNodeApiResponse(make401())).rejects.toThrow("需要访问令牌");

      expect(isNodeAuthRequired()).toBe(true);
      expect(events).toHaveLength(1);
      expect(events[0]?.required).toBe(true);
    } finally {
      target?.removeEventListener(NODE_AUTH_EVENT, listener);
    }
  });

  test("unwrapNodeApiResponse rejects non-JSON error bodies cleanly", async () => {
    const badRes = new Response("Bad Gateway", {
      status: 502,
      headers: { "X-Request-Id": "req_502" },
    });
    let caught: unknown;
    try {
      await unwrapNodeApiResponse(badRes);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(NodeApiError);
    expect((caught as NodeApiError).code).toBe("INVALID_RESPONSE");
    expect((caught as NodeApiError).requestId).toBe("req_502");
  });

  test("REST endpoints send expected methods, URLs, Authorization headers, and payloads", async () => {
    const calls: Array<{ url: string; method: string; auth?: string; body?: unknown }> = [];
    setNodeBearerToken("secret-node-token");

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, auth: headers.Authorization, body });

      if (url === "/health") {
        return Response.json({
          ok: true,
          requestId: "r1",
          data: {
            status: "ok",
            version: "0.1.0",
            nodeId: "node-1",
            hostname: "dev-mac",
            os: "darwin",
            arch: "arm64",
            uptimeSec: 120,
          },
        });
      }
      if (url === "/api/node/info" || url === "/api/node/config") {
        return Response.json({
          ok: true,
          requestId: "r2",
          data: {
            nodeId: "node-1",
            name: "Mac Node",
            hostname: "dev-mac",
            os: "darwin",
            arch: "arm64",
            version: "0.1.0",
            listenAddr: "127.0.0.1:9910",
            dataDir: "/tmp/hub-node",
            uptimeSec: 120,
            botStats: { total: 1, running: 1 },
            hubUplink: {
              enabled: true,
              hubUrl: "ws://127.0.0.1:9900/ws/node",
              hasNodeToken: true,
              nodeTokenPreview: "hn_***",
              status: "connected",
            },
            detectedFrameworks: [],
          },
        });
      }
      if (url === "/api/node/uplink/reconnect") {
        return Response.json({
          ok: true,
          requestId: "r3",
          data: { accepted: true, status: "connecting" },
        });
      }
      if (url === "/api/bots" && method === "GET") {
        return Response.json({ ok: true, requestId: "r4", data: { bots: [] } });
      }
      if (url.startsWith("/api/bots") && url.includes("/messages")) {
        return Response.json({
          ok: true,
          requestId: "r5",
          data: { botId: "nbot-1", messages: [] },
        });
      }
      if (url.endsWith("/prompt")) {
        return Response.json(
          { ok: true, requestId: "r6", data: { turnId: "t-1", botId: "nbot-1", accepted: true } },
          { status: 202 },
        );
      }
      if (url.startsWith("/api/logs")) {
        return Response.json({ ok: true, requestId: "r7", data: { entries: [] } });
      }
      if (method === "DELETE") {
        return Response.json({ ok: true, requestId: "r8", data: { deleted: true, id: "nbot-1" } });
      }
      return Response.json({
        ok: true,
        requestId: "r9",
        data: {
          bot: {
            id: "nbot-1",
            name: "Coder",
            description: "",
            framework: "antigravity",
            workingDir: "/tmp/work",
            enabled: true,
            createdAt: "2026-12-26T00:00:00Z",
            updatedAt: "2026-12-26T00:00:00Z",
          },
          runtime: {
            status: "running",
            activeTurns: 0,
            updatedAt: "2026-12-26T00:00:00Z",
          },
        },
      });
    }) as typeof fetch;

    const health = await fetchNodeHealth();
    expect(health.nodeId).toBe("node-1");

    await fetchNodeInfo();
    await updateNodeConfig({
      name: "Mac Node",
      hubUplink: { enabled: true, hubUrl: "ws://127.0.0.1:9900/ws/node" },
    });
    await updateNodeConfig({
      hubUplink: { nodeToken: null },
    });
    await reconnectHubUplink();
    await fetchBots();
    await createBot({
      name: "Coder",
      framework: "antigravity",
      workingDir: "/tmp/work",
      skipPermissions: true,
    });
    await updateBot("nbot-1", { model: "gemini-pro", skipPermissions: false });
    await startBot("nbot-1");
    await stopBot("nbot-1");
    await restartBot("nbot-1");
    await fetchBotMessages("nbot-1", 50);
    await sendBotPromptRest("nbot-1", "hello");
    await fetchNodeLogs({ limit: 150, botId: "nbot-1", level: "warn" });
    await deleteBot("nbot-1");

    expect(calls.every((c) => c.auth === "Bearer secret-node-token")).toBe(true);
    // Omitted nodeToken is NOT sent; explicit null IS sent
    expect(calls[2]?.body).toEqual({
      name: "Mac Node",
      hubUplink: { enabled: true, hubUrl: "ws://127.0.0.1:9900/ws/node" },
    });
    expect(calls[3]?.body).toEqual({
      hubUplink: { nodeToken: null },
    });
    expect(calls[6]?.body).toEqual({
      name: "Coder",
      framework: "antigravity",
      workingDir: "/tmp/work",
      skipPermissions: true,
    });
    expect(calls[7]?.body).toEqual({
      model: "gemini-pro",
      skipPermissions: false,
    });
    expect(calls[11]?.url).toBe("/api/bots/nbot-1/messages?limit=50");
    expect(calls[13]?.url).toBe("/api/logs?limit=150&botId=nbot-1&level=warn");
  });

  test("computeBackoffWithJitter and formatting utilities behave deterministically", () => {
    expect(computeBackoffWithJitter(1000, 15_000, 1, () => 0)).toBe(750);
    expect(computeBackoffWithJitter(1000, 15_000, 1, () => 0.5)).toBe(1000);
    expect(computeBackoffWithJitter(1000, 15_000, 1, () => 1)).toBe(1250);
    expect(computeBackoffWithJitter(1000, 15_000, 4, () => 0.5)).toBe(8000);
    expect(computeBackoffWithJitter(1000, 15_000, 8, () => 0.5)).toBe(15_000);

    expect(parseCommandArgs('acp --dir "/tmp/my app" --verbose')).toEqual([
      "acp",
      "--dir",
      "/tmp/my app",
      "--verbose",
    ]);
    expect(joinCommandArgs(["acp", "--dir", "/tmp/my app"])).toBe(
      'acp --dir "/tmp/my app"',
    );
    expect(formatUptime(42)).toBe("42s");
    expect(formatUptime(125)).toBe("2m 5s");
    expect(formatUptime(3665)).toBe("1h 1m");
    expect(formatUptime(90000)).toBe("1d 1h");

    expect(effectiveSkipPermissions(undefined)).toBe(true);
    expect(effectiveSkipPermissions(true)).toBe(true);
    expect(effectiveSkipPermissions(false)).toBe(false);

    expect(isHubTunnelMcpUrl("/mcp/bots/bot-123")).toBe(true);
    expect(isHubTunnelMcpUrl("  /mcp/bots/bot-xyz  ")).toBe(true);
    expect(isHubTunnelMcpUrl("http://127.0.0.1:8080/mcp")).toBe(false);
    expect(isHubTunnelMcpUrl("https://hub.example.com/mcp/bots/bot-123")).toBe(false);
    expect(isHubTunnelMcpUrl(undefined)).toBe(false);

    expect(hasHubTunnelMcp(undefined)).toBe(false);
    expect(hasHubTunnelMcp([{ name: "local", url: "http://127.0.0.1:8080/mcp" }])).toBe(
      false,
    );
    expect(
      hasHubTunnelMcp([
        { name: "local", url: "http://127.0.0.1:8080/mcp" },
        { name: "hub-bot", url: "/mcp/bots/bot-123" },
      ]),
    ).toBe(true);
  });

  test("fetchBotChanges queries on-demand REST endpoint with path, refreshBaseline, and propagates 403", async () => {
    const urls: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);

      if (url.includes("path=.env")) {
        return Response.json(
          {
            ok: false,
            error: { code: "FORBIDDEN", message: "禁止读取敏感文件 .env" },
            requestId: "req_403",
          },
          { status: 403 },
        );
      }

      if (url.includes("refreshBaseline=true")) {
        return Response.json({
          ok: true,
          requestId: "req_snap",
          data: {
            botId: "nbot-1",
            workingDir: "/tmp/demo",
            mode: "snapshot",
            gitEngine: { mode: "builtin", systemAvailable: false },
            baseTime: "2026-12-26T06:40:00Z",
            files: [],
            totalFiles: 0,
            skippedCount: 2,
          },
        });
      }

      if (url.includes("path=src%2Findex.ts")) {
        return Response.json({
          ok: true,
          requestId: "req_diff",
          data: {
            botId: "nbot-1",
            workingDir: "/tmp/demo",
            mode: "git",
            gitEngine: { mode: "system", systemAvailable: true, version: "2.49.0" },
            branch: "bot/nbot-1",
            files: [{ path: "src/index.ts", status: "modified", sizeBytes: 120 }],
            totalFiles: 1,
            selectedPath: "src/index.ts",
            diff: "@@ -1,1 +1,1 @@\n-old\n+new\n",
            binary: false,
            truncated: true,
          },
        });
      }

      return Response.json({
        ok: true,
        requestId: "req_list",
        data: {
          botId: "nbot-1",
          workingDir: "/tmp/demo",
          mode: "git",
          gitEngine: { mode: "system", systemAvailable: true, version: "2.49.0" },
          branch: "bot/nbot-1",
          behindCount: 3,
          aheadCount: 1,
          trackingRemote: "hub-internal/main",
          files: [{ path: "src/index.ts", status: "modified", sizeBytes: 120 }],
          totalFiles: 1,
        },
      });
    }) as typeof fetch;

    const listRes = await fetchBotChanges("nbot-1");
    expect(listRes.mode).toBe("git");
    expect(listRes.branch).toBe("bot/nbot-1");
    expect(listRes.behindCount).toBe(3);
    expect(listRes.aheadCount).toBe(1);
    expect(listRes.trackingRemote).toBe("hub-internal/main");
    expect(listRes.files).toHaveLength(1);
    expect(listRes.diff).toBeUndefined();

    const diffRes = await fetchBotChanges("nbot-1", { path: "src/index.ts" });
    expect(diffRes.selectedPath).toBe("src/index.ts");
    expect(diffRes.truncated).toBe(true);
    expect(diffRes.diff).toContain("+new");

    const snapRes = await fetchBotChanges("nbot-1", { refreshBaseline: true });
    expect(snapRes.mode).toBe("snapshot");
    expect(snapRes.gitEngine.mode).toBe("builtin");
    expect(snapRes.baseTime).toBe("2026-12-26T06:40:00Z");
    expect(snapRes.skippedCount).toBe(2);

    let forbiddenErr: unknown;
    try {
      await fetchBotChanges("nbot-1", { path: ".env" });
    } catch (err) {
      forbiddenErr = err;
    }
    expect(forbiddenErr).toBeInstanceOf(NodeApiError);
    expect((forbiddenErr as NodeApiError).status).toBe(403);
    expect((forbiddenErr as NodeApiError).code).toBe("FORBIDDEN");

    expect(urls).toEqual([
      "/api/bots/nbot-1/changes",
      "/api/bots/nbot-1/changes?path=src%2Findex.ts",
      "/api/bots/nbot-1/changes?refreshBaseline=true",
      "/api/bots/nbot-1/changes?path=.env",
    ]);
  });

  test("fetchNodeDiagnostics requests GET /api/node/diagnostics and normalizes 4 checks", async () => {
    const captured: Array<{ url: string; auth?: string }> = [];
    setNodeBearerToken("diag-tok");

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      captured.push({ url: String(input), auth: headers.Authorization });
      return Response.json({
        ok: true,
        requestId: "req_diag_1",
        data: {
          generatedAt: "2026-12-26T10:45:00Z",
          nodeId: "node-win-1",
          name: "DESKTOP-MJKHN36",
          version: "fca0d85",
          os: "windows",
          arch: "amd64",
          summary: { status: "warn", ok: 3, warn: 1, error: 0, fixable: 0 },
          checks: [
            { id: "uplink", label: "中心上行 WS", status: "ok", summary: "在线" },
            { id: "mcp_tunnel", label: "本地 MCP 隧道", status: "ok", summary: "就绪" },
            {
              id: "git_engine",
              label: "Git 引擎与安全配置",
              status: "warn",
              summary: "使用内置 go-git",
              suggestion: "可安装系统 git",
            },
            { id: "acp_frameworks", label: "ACP CLI 与工作目录", status: "ok", summary: "2 个可用" },
          ],
        },
      });
    }) as typeof fetch;

    const report = await fetchNodeDiagnostics();
    expect(captured).toEqual([
      { url: "/api/node/diagnostics", auth: "Bearer diag-tok" },
    ]);
    expect(report.nodeId).toBe("node-win-1");
    expect(report.summary).toEqual({
      status: "warn",
      ok: 3,
      warn: 1,
      error: 0,
      fixable: 0,
    });
    expect(report.checks.map((c) => c.id)).toEqual([
      "uplink",
      "mcp_tunnel",
      "git_engine",
      "acp_frameworks",
    ]);
  });
});
