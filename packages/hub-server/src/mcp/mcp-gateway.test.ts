import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "bun";
import { BotRuntimeManager } from "../bots/manager.js";
import { BotStore } from "../bots/store.js";
import type { BotAgentAdapter, WsBotSocketData } from "../bots/types.js";
import { startHttpServer } from "../http-server.js";
import { closeAllBotWebSockets } from "../routes/bots.js";
import { buildNamespacedMcpToolName } from "./gateway.js";
import { generateUniqueMcpSlug } from "./registry-store.js";

const tempDirs: string[] = [];
const activeServers: Array<Server<WsBotSocketData>> = [];
const activeHttpMocks: Array<Server<undefined>> = [];
const activeManagers: BotRuntimeManager[] = [];
const activeSockets: WebSocket[] = [];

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
  while (activeHttpMocks.length > 0) {
    try {
      activeHttpMocks.pop()!.stop(true);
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

/**
 * Starts a local mock Streamable HTTP MCP server supporting both JSON and SSE responses
 * plus `Mcp-Session-Id` header propagation and auth header capture.
 */
function startMockHttpMcpServer(opts: {
  mode: "json" | "sse";
  tools: Array<{ name: string; description: string }>;
  onCall?: (name: string, args: Record<string, unknown>, req: Request) => string;
}) {
  const seenAuthHeaders: string[] = [];
  const seenSessionIds: string[] = [];
  const calledTools: Array<{ name: string; args: Record<string, unknown> }> = [];
  const sessionId = "sess-http-mcp-001";

  const srv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const auth = req.headers.get("Authorization") ?? "";
      if (auth) seenAuthHeaders.push(auth);
      const sid = req.headers.get("Mcp-Session-Id") ?? "";
      if (sid) seenSessionIds.push(sid);

      const body = (await req.json()) as {
        id?: unknown;
        method?: string;
        params?: Record<string, unknown>;
      };

      if (body.id === undefined || body.id === null) {
        return new Response(null, { status: 202, headers: { "Mcp-Session-Id": sessionId } });
      }

      let result: unknown = {};
      if (body.method === "initialize") {
        result = {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "mock-http-mcp", version: "1.0.0" },
        };
      } else if (body.method === "tools/list") {
        result = {
          tools: opts.tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: { type: "object", properties: { q: { type: "string" } } },
          })),
        };
      } else if (body.method === "tools/call") {
        const name = String(body.params?.name ?? "");
        const args = (body.params?.arguments ?? {}) as Record<string, unknown>;
        calledTools.push({ name, args });
        const text = opts.onCall ? opts.onCall(name, args, req) : `http-ok:${name}:${JSON.stringify(args)}`;
        result = { content: [{ type: "text", text }] };
      }

      const rpcPayload = { jsonrpc: "2.0", id: body.id, result };
      if (opts.mode === "sse") {
        const sse = `event: message\ndata: ${JSON.stringify(rpcPayload)}\n\n`;
        return new Response(sse, {
          status: 200,
          headers: {
            "Content-Type": "text/event-stream",
            "Mcp-Session-Id": sessionId,
          },
        });
      }
      return Response.json(rpcPayload, {
        status: 200,
        headers: { "Mcp-Session-Id": sessionId },
      });
    },
  });
  activeHttpMocks.push(srv);
  return {
    url: `http://127.0.0.1:${srv.port}/mcp`,
    seenAuthHeaders,
    seenSessionIds,
    calledTools,
  };
}

/**
 * Writes a real isolated Stdio MCP server script in `os.tmpdir()` executed via `process.execPath` (`bun`).
 */
function createMockStdioMcpScript(dir: string): string {
  const scriptPath = path.join(dir, "mock-stdio-mcp.ts");
  const source = `
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: { id?: unknown; method?: string; params?: Record<string, unknown> };
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.id === undefined || msg.id === null) return;

  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "mock-stdio-mcp", version: "1.0.0" },
      },
    }) + "\\n");
    return;
  }
  if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          {
            name: "env_audit",
            description: "Inspect stdio pid and sanitized environment",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      },
    }) + "\\n");
    return;
  }
  if (msg.method === "tools/call") {
    const payload = {
      pid: process.pid,
      customKey: process.env.CUSTOM_MCP_SECRET ?? null,
      leakedHubToken: process.env.HUB_API_TOKEN ?? null,
    };
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        content: [{ type: "text", text: JSON.stringify(payload) }],
      },
    }) + "\\n");
  }
});
`;
  fs.writeFileSync(scriptPath, source, "utf-8");
  return scriptPath;
}

describe("HUB-28 — Unified MCP Registry, HTTP/Stdio Gateway & /ws/node MCP Tunnel", () => {
  it("persists state/mcp-servers.json with 0600 permissions, redacts secrets/userinfo in REST views, generates unique safe slugs, and bounds namespaced tool names <= 64 chars", async () => {
    const hubDir = makeTempDir("hub-h28-registry-");
    process.env.HUB_BOT_DIR = hubDir;
    delete process.env.HUB_API_TOKEN;

    // Pure slug & long-name truncation checks
    const used = new Set<string>();
    const slug1 = generateUniqueMcpSlug("GitHub Enterprise!", used);
    used.add(slug1);
    const slug2 = generateUniqueMcpSlug("GitHub Enterprise!", used);
    used.add(slug2);
    const slugZh = generateUniqueMcpSlug("本地知识库", used);
    expect(slug1).toMatch(/^[a-z0-9_]{2,20}$/);
    expect(slug2).toMatch(/^[a-z0-9_]{2,20}$/);
    expect(slug1).not.toBe(slug2);
    expect(slugZh).toMatch(/^srv_[a-f0-9]{6}$/);

    const longTool = buildNamespacedMcpToolName(
      "enterprise_knowledge",
      "super_extremely_verbose_tool_name_that_exceeds_sixty_four_characters_easily",
    );
    expect(longTool.length).toBeLessThanOrEqual(64);
    expect(longTool).toMatch(/^[A-Za-z0-9_-]{1,64}$/);

    const store = new BotStore(hubDir);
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
    const httpBase = `http://127.0.0.1:${server.port}`;

    // 1. Pure read before any write creates ZERO state/mcp-servers.json
    const initList = await fetch(`${httpBase}/api/mcp/servers`);
    expect(initList.status).toBe(200);
    expect(fs.existsSync(manager.mcpGateway.registry.filePath)).toBe(false);
    const initJson = (await initList.json()) as {
      ok: boolean;
      data: { builtin: { id: string }; servers: unknown[]; stats: { total: number } };
    };
    expect(initJson.ok).toBe(true);
    expect(initJson.data.builtin.id).toBe("hub-bot");
    expect(initJson.data.servers).toHaveLength(0);

    // 2. Register HTTP server with secret headers + URL userinfo
    const createRes = await fetch(`${httpBase}/api/mcp/servers`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Linear Docs",
        description: "Issue tracker",
        transport: "http",
        url: "https://alice:topsecretpass@mcp.example.com/v1",
        headers: {
          Authorization: "Bearer super-secret-header-value",
          "X-Api-Key": "another-secret-key",
        },
        readOnlyTools: ["search_issues"],
      }),
    });
    expect(createRes.status).toBe(201);
    const rawCreateText = await createRes.text();
    expect(rawCreateText).not.toContain("super-secret-header-value");
    expect(rawCreateText).not.toContain("another-secret-key");
    expect(rawCreateText).not.toContain("topsecretpass");

    const createJson = JSON.parse(rawCreateText) as {
      data: {
        server: {
          id: string;
          slug: string;
          url: string;
          headerKeys: string[];
          envKeys: string[];
          hasSecrets: boolean;
        };
      };
    };
    const srvId = createJson.data.server.id;
    expect(createJson.data.server.slug).toBe("linear_docs");
    expect(createJson.data.server.url).toBe("https://mcp.example.com/v1");
    expect(createJson.data.server.headerKeys).toEqual(["Authorization", "X-Api-Key"]);
    expect(createJson.data.server.envKeys).toEqual([]);
    expect(createJson.data.server.hasSecrets).toBe(true);

    // Verify 0600 disk file permissions
    const stat = fs.statSync(manager.mcpGateway.registry.filePath);
    expect(stat.mode & 0o777).toBe(0o600);

    // 3. PATCH incremental merge + clearHeaderKeys
    const patchRes = await fetch(`${httpBase}/api/mcp/servers/${srvId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        headers: { "X-Team": "core-secret" },
        clearHeaderKeys: ["X-Api-Key"],
      }),
    });
    expect(patchRes.status).toBe(200);
    const patchText = await patchRes.text();
    expect(patchText).not.toContain("core-secret");
    const patchJson = JSON.parse(patchText) as {
      data: { server: { headerKeys: string[] } };
    };
    expect(patchJson.data.server.headerKeys).toEqual(["Authorization", "X-Team"]);

    // Confirm original Authorization header value was preserved on disk
    const persisted = manager.mcpGateway.registry.getServer(srvId);
    expect(persisted?.headers?.Authorization).toBe("Bearer super-secret-header-value");
    expect(persisted?.headers?.["X-Team"]).toBe("core-secret");
    expect(persisted?.headers?.["X-Api-Key"]).toBeUndefined();
  });

  it("aggregates HTTP (JSON + SSE) & pooled Stdio external MCP servers with fault isolation, 423 HUB_LOCKED readOnlyTools whitelist, BotRecord.mcpServerIds smooth restart & cascade delete", async () => {
    const hubDir = makeTempDir("hub-h28-gateway-");
    const scriptDir = makeTempDir("hub-h28-stdio-script-");
    process.env.HUB_BOT_DIR = hubDir;
    process.env.HUB_API_TOKEN = "master-token-never-leak-to-stdio";

    let locked = false;
    let adapterStarts = 0;
    let adapterStops = 0;

    const httpJsonMock = startMockHttpMcpServer({
      mode: "json",
      tools: [
        { name: "search_docs", description: "Read-only search" },
        { name: "write_note", description: "Mutating write" },
      ],
    });
    const httpSseMock = startMockHttpMcpServer({
      mode: "sse",
      tools: [{ name: "stream_ping", description: "SSE ping tool" }],
    });
    const stdioScript = createMockStdioMcpScript(scriptDir);

    const store = new BotStore(hubDir);
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => locked,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      log: () => {},
      logError: () => {},
      createAdapter: (bot): BotAgentAdapter => {
        let running = false;
        return {
          framework: bot.framework,
          async start() {
            running = true;
            adapterStarts += 1;
          },
          async stop() {
            running = false;
            adapterStops += 1;
          },
          async interrupt() {},
          health: () => ({
            ok: running,
            status: running ? "running" : "stopped",
            sessionId: `sess-${bot.id}`,
          }),
          async sendPrompt() {
            return { finalText: "ok" };
          },
        };
      },
    });
    activeManagers.push(manager);

    const server = startHttpServer({ port: 0, host: "127.0.0.1" }, manager);
    activeServers.push(server);
    const httpBase = `http://127.0.0.1:${server.port}`;
    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.HUB_API_TOKEN}`,
    };

    // Register 4 external MCP servers:
    //   1) HTTP JSON (selected, readOnlyTools=["search_docs"])
    //   2) HTTP SSE (mountMode="all")
    //   3) Stdio real subprocess (selected)
    //   4) Broken unreachable HTTP server (mountMode="all") -> tests fault isolation!
    const jsonSrv = manager.mcpGateway.createServer({
      name: "Docs JSON",
      transport: "http",
      url: httpJsonMock.url,
      headers: { Authorization: "Bearer ext-json-tok" },
      mountMode: "selected",
      readOnlyTools: ["search_docs"],
    });
    const sseSrv = manager.mcpGateway.createServer({
      name: "Events SSE",
      transport: "http",
      url: httpSseMock.url,
      mountMode: "all",
    });
    const stdioSrv = manager.mcpGateway.createServer({
      name: "Local Stdio",
      transport: "stdio",
      command: process.execPath,
      args: [stdioScript],
      env: { CUSTOM_MCP_SECRET: "stdio-env-ok-42" },
      mountMode: "selected",
    });
    const brokenSrv = manager.mcpGateway.createServer({
      name: "Broken Server",
      transport: "http",
      url: "http://127.0.0.1:1/unreachable",
      timeoutMs: 2_000,
      mountMode: "all",
    });

    // Test probe endpoints
    const testJsonRes = await fetch(`${httpBase}/api/mcp/servers/${jsonSrv.id}/test`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(testJsonRes.status).toBe(200);
    const testJsonData = (await testJsonRes.json()) as {
      data: { ok: boolean; tools: Array<{ namespacedName: string }> };
    };
    expect(testJsonData.data.ok).toBe(true);
    expect(testJsonData.data.tools.map((t) => t.namespacedName)).toEqual([
      "mcp__docs_json__search_docs",
      "mcp__docs_json__write_note",
    ]);

    const toolsGetRes = await fetch(`${httpBase}/api/mcp/servers/${sseSrv.id}/tools?refresh=1`, {
      headers: authHeaders,
    });
    expect(toolsGetRes.status).toBe(200);
    const toolsGetJson = (await toolsGetRes.json()) as {
      data: { tools: Array<{ namespacedName: string }> };
    };
    expect(toolsGetJson.data.tools.map((t) => t.namespacedName)).toEqual([
      "mcp__events_sse__stream_ping",
    ]);

    // Create two bots: botBound has [jsonSrv, stdioSrv]; botUnbound has none (only gets mountMode="all")
    const botBoundView = await manager.createBot({
      name: "已授权员工",
      tier: "worker",
      framework: "antigravity",
      mcpServerIds: [jsonSrv.id, stdioSrv.id],
    });
    const botUnboundView = await manager.createBot({
      name: "未授权员工",
      tier: "worker",
      framework: "antigravity",
    });
    const botBoundId = botBoundView.bot.id;
    const botUnboundId = botUnboundView.bot.id;

    const callBotMcp = async (botId: string, method: string, params: Record<string, unknown> = {}) => {
      const res = await fetch(`${httpBase}/mcp/bots/${botId}`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as { result: Record<string, unknown> };
    };

    // 1. initialize includes bound external MCP summary
    const initResp = await callBotMcp(botBoundId, "initialize");
    expect(String(initResp.result.instructions ?? "")).toContain("Docs JSON");
    expect(String(initResp.result.instructions ?? "")).toContain("Local Stdio");

    // 2. tools/list aggregates built-in + JSON + SSE + Stdio while isolating Broken Server!
    const listResp = await callBotMcp(botBoundId, "tools/list");
    const toolsList = listResp.result.tools as Array<{ name: string; description: string }>;
    const toolNames = toolsList.map((t) => t.name);
    expect(toolNames).toContain("get_org_chart");
    expect(toolNames).toContain("mcp__docs_json__search_docs");
    expect(toolNames).toContain("mcp__docs_json__write_note");
    expect(toolNames).toContain("mcp__events_sse__stream_ping");
    expect(toolNames).toContain("mcp__local_stdio__env_audit");
    expect(toolsList.find((t) => t.name === "mcp__docs_json__search_docs")?.description).toMatch(
      /^\[Docs JSON\] /,
    );
    expect(manager.mcpGateway.getServerView(brokenSrv.id)?.runtime.status).toBe("error");

    // 3. Call HTTP JSON, HTTP SSE, and pooled Stdio tools (verifying session reuse, env isolation & single PID!)
    const callJson = await callBotMcp(botBoundId, "tools/call", {
      name: "mcp__docs_json__write_note",
      arguments: { q: "hello" },
    });
    expect(callJson.result.isError).toBeUndefined();
    expect(httpJsonMock.seenAuthHeaders).toContain("Bearer ext-json-tok");
    expect(httpJsonMock.seenSessionIds).toContain("sess-http-mcp-001");

    const callSse = await callBotMcp(botBoundId, "tools/call", {
      name: "mcp__events_sse__stream_ping",
      arguments: { q: "ping" },
    });
    expect(callSse.result.isError).toBeUndefined();
    expect(httpSseMock.calledTools.some((c) => c.name === "stream_ping")).toBe(true);

    const stdioCall1 = await callBotMcp(botBoundId, "tools/call", {
      name: "mcp__local_stdio__env_audit",
      arguments: {},
    });
    const stdioCall2 = await callBotMcp(botBoundId, "tools/call", {
      name: "mcp__local_stdio__env_audit",
      arguments: {},
    });
    const stdioPayload1 = JSON.parse(
      ((stdioCall1.result.content as Array<{ text: string }>)[0]!.text),
    ) as { pid: number; customKey: string | null; leakedHubToken: string | null };
    const stdioPayload2 = JSON.parse(
      ((stdioCall2.result.content as Array<{ text: string }>)[0]!.text),
    ) as { pid: number; customKey: string | null; leakedHubToken: string | null };
    expect(stdioPayload1.pid).toBe(stdioPayload2.pid); // pooled single subprocess!
    expect(stdioPayload1.customKey).toBe("stdio-env-ok-42");
    expect(stdioPayload1.leakedHubToken).toBeNull(); // HUB_API_TOKEN stripped!

    // 4. Unbound bot CANNOT call `selected` external server tools
    const unauthCall = await callBotMcp(botUnboundId, "tools/call", {
      name: "mcp__docs_json__search_docs",
      arguments: {},
    });
    expect(unauthCall.result.isError).toBe(true);

    // 5. 423 HUB_LOCKED guard: blocks non-whitelisted external tool, allows readOnlyTools!
    locked = true;
    const beforeLockedWriteCalls = httpJsonMock.calledTools.length;
    const lockedWrite = await callBotMcp(botBoundId, "tools/call", {
      name: "mcp__docs_json__write_note",
      arguments: { q: "blocked" },
    });
    expect(lockedWrite.result.isError).toBe(true);
    expect(((lockedWrite.result.content as Array<{ text: string }>)[0]!.text)).toContain(
      "423 HUB_LOCKED",
    );
    expect(httpJsonMock.calledTools.length).toBe(beforeLockedWriteCalls);

    const lockedReadOnly = await callBotMcp(botBoundId, "tools/call", {
      name: "mcp__docs_json__search_docs",
      arguments: { q: "allowed" },
    });
    expect(lockedReadOnly.result.isError).toBeUndefined();
    expect(httpJsonMock.calledTools.length).toBe(beforeLockedWriteCalls + 1);

    // Mutating REST returns 423 while GET /api/bots/:id/mcp-tools & /api/diagnostics stay 200
    const lockedDelete = await fetch(`${httpBase}/api/mcp/servers/${jsonSrv.id}`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(lockedDelete.status).toBe(423);

    const botToolsRes = await fetch(`${httpBase}/api/bots/${botBoundId}/mcp-tools`, {
      headers: authHeaders,
    });
    expect(botToolsRes.status).toBe(200);
    const botToolsJson = (await botToolsRes.json()) as {
      data: { externalServers: Array<{ id: string }>; totalTools: number };
    };
    expect(botToolsJson.data.externalServers.some((s) => s.id === jsonSrv.id)).toBe(true);
    expect(botToolsJson.data.totalTools).toBeGreaterThanOrEqual(4);

    const diagRes = await fetch(`${httpBase}/api/diagnostics`, { headers: authHeaders });
    expect(diagRes.status).toBe(200);
    const diagJson = (await diagRes.json()) as {
      data: { mcpGateway: { total: number; totalCalls: number } };
    };
    expect(diagJson.data.mcpGateway.total).toBe(4);
    expect(diagJson.data.mcpGateway.totalCalls).toBeGreaterThanOrEqual(4);
    locked = false;

    // 6. PATCH /api/bots/:id changing mcpServerIds triggers smooth restart on running bot
    const startsBefore = adapterStarts;
    const stopsBefore = adapterStops;
    const patchBotRes = await fetch(`${httpBase}/api/bots/${botBoundId}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ mcpServerIds: [jsonSrv.id] }),
    });
    expect(patchBotRes.status).toBe(200);
    expect(adapterStops).toBe(stopsBefore + 1);
    expect(adapterStarts).toBe(startsBefore + 1);

    // 7. DELETE /api/mcp/servers/:id cascades cleanup of BotRecord.mcpServerIds
    const delSrvRes = await fetch(`${httpBase}/api/mcp/servers/${jsonSrv.id}`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(delSrvRes.status).toBe(200);
    expect(store.getBot(botBoundId)?.mcpServerIds).toBeUndefined();
    expect(manager.mcpGateway.getServerView(jsonSrv.id)).toBeNull();
  });

  it("tunnels edge MCP requests over /ws/node (mcp_request -> mcp_response): allows bound edge bot for built-in + external MCP tools and blocks local/cross-node/missing bots with 403", async () => {
    const hubDir = makeTempDir("hub-h28-ws-tunnel-");
    process.env.HUB_BOT_DIR = hubDir;
    process.env.HUB_API_TOKEN = "hub-tunnel-master-token";

    const httpMock = startMockHttpMcpServer({
      mode: "json",
      tools: [{ name: "deploy_preview", description: "Deploy preview build" }],
      onCall: (name, args) => `tunnel-ext:${name}:${String(args.q ?? "")}`,
    });

    const store = new BotStore(hubDir);
    const manager = new BotRuntimeManager({
      store,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      log: () => {},
      logError: () => {},
    });
    activeManagers.push(manager);

    const extSrv = manager.mcpGateway.createServer({
      name: "Preview Cloud",
      transport: "http",
      url: httpMock.url,
      mountMode: "selected",
    });

    const localBot = store.createBot({
      name: "本机架构师",
      tier: "leader",
      framework: "antigravity",
    });

    const pairA = manager.edgeNodes.pairNode("Win-Tunnel-A");
    const pairB = manager.edgeNodes.pairNode("Linux-Tunnel-B");

    const edgeBotA = store.createBot({
      name: "Win隧道员工",
      tier: "worker",
      reportsTo: localBot.id,
      framework: "opencode",
      frameworkConfig: { workingDir: "C:\\Work\\Tunnel" },
      mcpServerIds: [extSrv.id],
      executionHost: {
        kind: "edge",
        nodeId: pairA.node.pairingId,
        remoteBotId: "nbot-ta-1",
        nodeLabel: "Win-Tunnel-A",
      },
    });
    const edgeBotB = store.createBot({
      name: "Linux他节点员工",
      tier: "worker",
      reportsTo: localBot.id,
      framework: "opencode",
      frameworkConfig: { workingDir: "/srv/other" },
      executionHost: {
        kind: "edge",
        nodeId: pairB.node.pairingId,
        remoteBotId: "nbot-tb-1",
        nodeLabel: "Linux-Tunnel-B",
      },
    });

    const server = startHttpServer({ port: 0, host: "127.0.0.1" }, manager);
    activeServers.push(server);
    const wsBase = `ws://127.0.0.1:${server.port}`;

    const wsA = new WebSocket(`${wsBase}/ws/node?token=${encodeURIComponent(pairA.nodeToken)}`);
    activeSockets.push(wsA);
    const responses = new Map<string, { status: number; body?: unknown }>();
    let welcomed = false;

    wsA.onmessage = (ev) => {
      const frame = JSON.parse(String(ev.data)) as Record<string, unknown>;
      if (frame.type === "hub_welcome") {
        welcomed = true;
        return;
      }
      if (frame.type === "mcp_response" && typeof frame.reqId === "string") {
        responses.set(frame.reqId, {
          status: Number(frame.status),
          body: frame.body,
        });
      }
    };
    await waitFor(() => welcomed);

    const sendTunnel = async (
      reqId: string,
      botId: string,
      method: string,
      body?: Record<string, unknown>,
    ) => {
      wsA.send(JSON.stringify({ type: "mcp_request", reqId, botId, method, body }));
      await waitFor(() => responses.has(reqId));
      return responses.get(reqId)!;
    };

    // 1. Bound edgeBotA -> tools/list succeeds (200), includes external MCP, hides restart_hub
    const listResp = await sendTunnel("mcp-1", edgeBotA.id, "POST", {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/list",
      params: {},
    });
    expect(listResp.status).toBe(200);
    const listTools = (
      (listResp.body as { result: { tools: Array<{ name: string }> } }).result.tools
    ).map((t) => t.name);
    expect(listTools).toContain("blackboard_write");
    expect(listTools).toContain("mcp__preview_cloud__deploy_preview");
    expect(listTools).not.toContain("restart_hub");

    // 2. Bound edgeBotA -> built-in tool call (blackboard_write) succeeds over tunnel
    const builtinCall = await sendTunnel("mcp-2", edgeBotA.id, "POST", {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "blackboard_write",
        arguments: { key: "tunnel/builtin", content: "written-via-ws-tunnel" },
      },
    });
    expect(builtinCall.status).toBe(200);
    expect(store.getBlackboardEntry("tunnel/builtin")?.content).toBe("written-via-ws-tunnel");

    // 3. Bound edgeBotA -> external aggregated MCP tool call succeeds over tunnel
    const extCall = await sendTunnel("mcp-3", edgeBotA.id, "POST", {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: {
        name: "mcp__preview_cloud__deploy_preview",
        arguments: { q: "pr-28" },
      },
    });
    expect(extCall.status).toBe(200);
    const extContent = (
      (extCall.body as { result: { content: Array<{ text: string }> } }).result.content
    )[0]!.text;
    expect(extContent).toBe("tunnel-ext:deploy_preview:pr-28");

    // 4. DELETE over tunnel returns 204
    const delResp = await sendTunnel("mcp-4", edgeBotA.id, "DELETE");
    expect(delResp.status).toBe(204);

    // 5. Unsupported HTTP method (GET) returns 405
    const getResp = await sendTunnel("mcp-5", edgeBotA.id, "GET");
    expect(getResp.status).toBe(405);

    // 6. Unauthorized targets (localBot, other node's edgeBotB, nonexistent bot) ALL return 403 FORBIDDEN!
    for (const [idx, badBotId] of [localBot.id, edgeBotB.id, "bot-nonexistent-999"].entries()) {
      const forbidden = await sendTunnel(`mcp-forbid-${idx}`, badBotId, "POST", {
        jsonrpc: "2.0",
        id: 20 + idx,
        method: "tools/list",
        params: {},
      });
      expect(forbidden.status).toBe(403);
      const errObj = (forbidden.body as { id: unknown; error: { code: number; message: string } });
      expect(errObj.id).toBe(20 + idx);
      expect(errObj.error.code).toBe(-32003);
      expect(errObj.error.message).toContain("FORBIDDEN");
    }
  });
});
