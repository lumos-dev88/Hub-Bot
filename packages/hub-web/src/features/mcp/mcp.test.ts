import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { deriveBotsFromViews, useBotsStore } from "@/features/bots/useBotsStore";
import {
  buildCommandPaletteItems,
  filterCommandPaletteItems,
} from "@/features/desktop/command-palette";
import { useDesktopStore } from "@/features/desktop/useDesktopStore";
import { HubApiClientError, resetAuthEventState } from "@/lib/auth-api";
import {
  createMcpServer,
  deleteMcpServer,
  fetchBotMcpTools,
  fetchMcpServers,
  fetchMcpServerTools,
  parseEnvLines,
  parseHeaderLines,
  parseReadOnlyToolsInput,
  testMcpServer,
  updateMcpServer,
  type McpServerView,
} from "./api";
import {
  EMPTY_MCP_SERVERS,
  EMPTY_MCP_STATS,
  useMcpStore,
} from "./useMcpStore";

function envelopeOk<T>(data: T, status = 200): Response {
  return Response.json({ ok: true, data, requestId: "req-mcp-test" }, { status });
}

function envelopeErr(code: string, message: string, status: number): Response {
  return Response.json(
    { ok: false, error: { code, message }, requestId: "req-mcp-err" },
    { status },
  );
}

function sampleMcpServer(overrides: Partial<McpServerView> = {}): McpServerView {
  return {
    id: "mcp-linear",
    slug: "linear",
    name: "Linear",
    description: "项目管理与 Issue 检索",
    transport: "http",
    enabled: true,
    scope: "global",
    mountMode: "selected",
    timeoutMs: 30_000,
    url: "https://mcp.linear.app/sse",
    headerKeys: ["Authorization"],
    envKeys: [],
    hasSecrets: true,
    readOnlyTools: ["list_issues"],
    createdAt: "2026-12-26T07:50:00.000Z",
    updatedAt: "2026-12-26T07:50:00.000Z",
    runtime: {
      status: "connected",
      toolCount: 2,
      tools: [
        {
          name: "list_issues",
          namespacedName: "mcp__linear__list_issues",
          description: "[Linear] 列出项目 Issue",
        },
        {
          name: "create_issue",
          namespacedName: "mcp__linear__create_issue",
          description: "[Linear] 创建 Issue",
        },
      ],
      lastCheckedAt: "2026-12-26T07:51:00.000Z",
      lastLatencyMs: 84,
      totalCalls: 12,
      totalErrors: 0,
    },
    ...overrides,
  };
}

describe("HUB-28 — Unified MCP Gateway API, Store, WS Sync, Bot Binding & Command Palette", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    resetAuthEventState();
    useMcpStore.getState().reset();
    useDesktopStore.getState().reset();
    useBotsStore.getState().reset();
  });

  afterEach(() => {
    useMcpStore.getState().reset();
    useDesktopStore.getState().reset();
    useBotsStore.getState().reset();
    resetAuthEventState();
    globalThis.fetch = originalFetch;
  });

  test("1) Pure parsers parse Key: Value headers, KEY=VALUE env & readOnlyTools with validation", () => {
    const hOk = parseHeaderLines("Authorization: Bearer tok_123\n# comment\nX-Org: hub-bot");
    expect(hOk.error).toBeUndefined();
    expect(hOk.headers).toEqual({
      Authorization: "Bearer tok_123",
      "X-Org": "hub-bot",
    });

    const hBad = parseHeaderLines("INVALID_LINE_NO_COLON");
    expect(hBad.error).toContain("第 1 行");

    const eOk = parseEnvLines("GITHUB_TOKEN=ghp_abc=123\n\nNODE_ENV=production");
    expect(eOk.error).toBeUndefined();
    expect(eOk.env).toEqual({
      GITHUB_TOKEN: "ghp_abc=123",
      NODE_ENV: "production",
    });

    const eBad = parseEnvLines("123BAD=val");
    expect(eBad.error).toContain("第 1 行");

    expect(parseReadOnlyToolsInput("list_issues, search_docs\nlist_issues；get_user")).toEqual([
      "list_issues",
      "search_docs",
      "get_user",
    ]);
  });

  test("2) REST API covers all 7 /api/mcp/* & /api/bots/:id/mcp-tools endpoints + 423 HUB_LOCKED unwrapping", async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const srv = sampleMcpServer();

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });

      if (url === "/api/mcp/servers" && method === "GET") {
        return envelopeOk({
          builtin: {
            id: "hub-bot",
            name: "Hub-Bot 协作中枢",
            transport: "builtin",
            enabled: true,
          },
          servers: [srv],
          stats: {
            total: 1,
            enabled: 1,
            connected: 1,
            totalExternalTools: 2,
            totalCalls: 12,
            totalErrors: 0,
          },
        });
      }
      if (url === "/api/mcp/servers" && method === "POST") {
        return envelopeOk({ server: srv }, 201);
      }
      if (url === "/api/mcp/servers/mcp-linear" && method === "PATCH") {
        return envelopeOk({
          server: sampleMcpServer({ headerKeys: [], hasSecrets: false }),
        });
      }
      if (url === "/api/mcp/servers/mcp-linear/test" && method === "POST") {
        return envelopeOk({
          ok: true,
          latencyMs: 65,
          tools: srv.runtime.tools,
          server: srv,
        });
      }
      if (url === "/api/mcp/servers/mcp-linear/tools?refresh=1" && method === "GET") {
        return envelopeOk({
          serverId: "mcp-linear",
          tools: srv.runtime.tools,
          lastCheckedAt: "2026-12-26T07:55:00.000Z",
        });
      }
      if (url === "/api/mcp/servers/mcp-linear" && method === "DELETE") {
        return envelopeOk({ deleted: true, id: "mcp-linear" });
      }
      if (url === "/api/mcp/servers/mcp-locked" && method === "DELETE") {
        return envelopeErr("HUB_LOCKED", "Hub 已紧急锁定", 423);
      }
      if (url === "/api/bots/bot-1/mcp-tools" && method === "GET") {
        return envelopeOk({
          botId: "bot-1",
          groups: [{ id: "core", label: "核心协作", enabled: true, toolCount: 8 }],
          externalServers: [
            {
              id: "mcp-linear",
              name: "Linear",
              slug: "linear",
              status: "connected",
              toolCount: 2,
              tools: srv.runtime.tools,
            },
          ],
          totalTools: 10,
        });
      }
      return envelopeErr("NOT_FOUND", `unexpected ${method} ${url}`, 404);
    }) as typeof fetch;

    const list = await fetchMcpServers();
    expect(list.builtin.id).toBe("hub-bot");
    expect(list.servers).toHaveLength(1);
    expect(list.stats.totalExternalTools).toBe(2);

    const created = await createMcpServer({
      name: "Linear",
      transport: "http",
      url: "https://mcp.linear.app/sse",
      headers: { Authorization: "Bearer secret" },
    });
    expect(created.server.headerKeys).toEqual(["Authorization"]);

    const updated = await updateMcpServer("mcp-linear", {
      clearHeaderKeys: ["Authorization"],
    });
    expect(updated.server.headerKeys).toEqual([]);

    const tested = await testMcpServer("mcp-linear");
    expect(tested.ok).toBe(true);
    expect(tested.latencyMs).toBe(65);

    const toolsRes = await fetchMcpServerTools("mcp-linear", { refresh: true });
    expect(toolsRes.tools.map((t) => t.namespacedName)).toEqual([
      "mcp__linear__list_issues",
      "mcp__linear__create_issue",
    ]);

    const botTools = await fetchBotMcpTools("bot-1");
    expect(botTools.totalTools).toBe(10);

    expect((await deleteMcpServer("mcp-linear")).deleted).toBe(true);

    let lockedErr: unknown = null;
    try {
      await deleteMcpServer("mcp-locked");
    } catch (err) {
      lockedErr = err;
    }
    expect(lockedErr).toBeInstanceOf(HubApiClientError);
    expect((lockedErr as HubApiClientError).code).toBe("HUB_LOCKED");
    expect((lockedErr as HubApiClientError).status).toBe(423);

    expect(calls.some((c) => c.url === "/api/mcp/servers/mcp-linear" && c.method === "PATCH")).toBe(
      true,
    );
  });

  test("3) useMcpStore + useDesktopStore mcp_servers_updated WS event auto-refresh & sidebar enabledMcpCount sync", async () => {
    const srvEnabled = sampleMcpServer({ id: "mcp-1", enabled: true });
    const srvDisabled = sampleMcpServer({
      id: "mcp-2",
      slug: "github",
      name: "GitHub",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      url: undefined,
      headerKeys: [],
      envKeys: ["GITHUB_TOKEN"],
      enabled: false,
      runtime: {
        status: "disabled",
        toolCount: 0,
        tools: [],
        totalCalls: 0,
        totalErrors: 0,
      },
    });

    let listCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/mcp/servers" && method === "GET") {
        listCalls += 1;
        return envelopeOk({
          builtin: {
            id: "hub-bot",
            name: "Hub-Bot 协作中枢",
            transport: "builtin",
            enabled: true,
          },
          servers: [srvEnabled, srvDisabled],
          stats: {
            total: 2,
            enabled: 1,
            connected: 1,
            totalExternalTools: 2,
            totalCalls: 12,
            totalErrors: 0,
          },
        });
      }
      if (url === "/api/mcp/servers/mcp-2" && method === "PATCH") {
        return envelopeOk({
          server: { ...srvDisabled, enabled: true, runtime: { ...srvDisabled.runtime, status: "idle" } },
        });
      }
      return envelopeErr("NOT_FOUND", url, 404);
    }) as typeof fetch;

    // Stable empty initial references (React 19 + Zustand v5 #185 guard)
    expect(useMcpStore.getState().servers).toBe(EMPTY_MCP_SERVERS);
    expect(useMcpStore.getState().stats).toBe(EMPTY_MCP_STATS);

    let eventReason = "";
    useDesktopStore.getState().handleGlobalEvent(
      "ws-default",
      {
        type: "mcp_servers_updated",
        ts: "2026-12-26T08:00:00.000Z",
        serverId: "mcp-1",
        reason: "created",
      },
      {
        onMcpServersUpdated: (ev) => {
          eventReason = ev.reason;
        },
      },
    );

    await new Promise((r) => setTimeout(r, 15));
    expect(eventReason).toBe("created");
    expect(listCalls).toBe(1);
    expect(useMcpStore.getState().servers).toHaveLength(2);
    expect(useDesktopStore.getState().counts.enabledMcpCount).toBe(1);

    // Enabling mcp-2 automatically updates sidebar enabledMcpCount to 2
    await useMcpStore.getState().toggleServerEnabled("mcp-2", true);
    expect(useDesktopStore.getState().counts.enabledMcpCount).toBe(2);
  });

  test("4) BotConfig mcpServerIds derivation, saveBot passthrough & CommandPalette MCP 网关 jump", async () => {
    const capturedBodies: unknown[] = [];
    const createdBotView = {
      bot: {
        id: "bot-mcp-1",
        workspaceId: "ws-default",
        name: "全栈研发",
        description: "带外部 MCP 授权",
        tier: "worker" as const,
        framework: "antigravity" as const,
        frameworkConfig: { workingDir: "~/代码" },
        mcpServerIds: ["mcp-linear"],
        enabled: true,
        avatarSeed: 162,
        avatarShape: "orbit",
        createdAt: "2026-12-26T08:00:00.000Z",
        updatedAt: "2026-12-26T08:00:00.000Z",
      },
      runtime: {
        status: "running" as const,
        activeTurns: 0,
      },
      channels: [],
    };

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (init?.body) capturedBodies.push(JSON.parse(String(init.body)));
      if (url === "/api/bots" && method === "POST") {
        return envelopeOk({ bot: createdBotView }, 201);
      }
      if (url === "/api/bots" && method === "GET") {
        return envelopeOk({ bots: [createdBotView], workspaces: [] });
      }
      return envelopeErr("NOT_FOUND", url, 404);
    }) as typeof fetch;

    await useBotsStore.getState().saveBot({
      workspaceId: "ws-default",
      name: "全栈研发",
      description: "带外部 MCP 授权",
      tier: "worker",
      framework: "antigravity",
      frameworkConfig: { workingDir: "~/代码" },
      mcpServerIds: ["mcp-linear"],
      avatarSeed: 162,
      avatarShape: "orbit",
    });

    expect((capturedBodies[0] as { mcpServerIds?: string[] })?.mcpServerIds).toEqual([
      "mcp-linear",
    ]);
    const derived = deriveBotsFromViews(useBotsStore.getState().serverViews, {});
    expect(derived[0]?.mcpServerIds).toEqual(["mcp-linear"]);

    const items = buildCommandPaletteItems({
      workspaceName: "hub-bot",
      bots: [],
      tableRows: [],
    });
    expect(filterCommandPaletteItems(items, "MCP 网关")[0]?.action).toEqual({
      type: "view",
      view: "mcp",
    });
    expect(filterCommandPaletteItems(items, "gateway")[0]?.action).toEqual({
      type: "view",
      view: "mcp",
    });
  });
});
