/**
 * Forge Hub — Per-Bot Streamable HTTP MCP Endpoint (`POST /mcp/bots/:botId`)
 *
 * Mounted directly into ACP sessions (`agy acp` advertises `mcpCapabilities.http: true`),
 * zero extra subprocesses required. Tools are loaded by cohesive groups from `tool-groups.ts`:
 *   - `hub-core` (always mounted): `send_channel_reply`, `restart_hub`
 *   - bound channel groups (e.g. `devtailor` browser tools when paired with DevTailor)
 */

import { requestHubRestart, type HubRestartRequest, type HubRestartResponse } from "./hub-restart.js";
import { getBotManager, type BotRuntimeManager } from "./manager.js";
import { callToolForBot, listToolsForBot } from "./tool-groups.js";

const MCP_PROTOCOL_VERSION = "2025-03-26";

function jsonRpcOk(id: unknown, result: unknown): Response {
  return Response.json({ jsonrpc: "2.0", id, result });
}

function jsonRpcErr(id: unknown, code: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", id, error: { code, message } });
}

export async function handleBotMcpRequest(
  req: Request,
  routePath: string,
  manager: BotRuntimeManager = getBotManager(),
  restartHandler: (req: HubRestartRequest) => HubRestartResponse = requestHubRestart,
): Promise<Response | null> {
  const match = /^\/mcp\/bots\/([a-zA-Z0-9_-]+)$/.exec(routePath);
  if (!match) return null;

  const botId = match[1];
  if (!manager.getBotView(botId)) {
    return Response.json({ jsonrpc: "2.0", error: { code: -32004, message: "bot_not_found" } }, { status: 404 });
  }

  // Streamable HTTP allows GET (optional SSE) and DELETE (session end); return 204/405 cleanly
  if (req.method === "DELETE") {
    return new Response(null, { status: 204 });
  }
  if (req.method === "GET") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST, DELETE" } });
  }
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  let msg: { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> };
  try {
    msg = (await req.json()) as typeof msg;
  } catch {
    return jsonRpcErr(null, -32700, "Parse error");
  }

  // JSON-RPC notifications (no id) get 202 Accepted
  if (msg.id === undefined || msg.id === null) {
    return new Response(null, { status: 202 });
  }

  const toolCtx = { botId, manager, restartHandler };

  switch (msg.method) {
    case "initialize":
      return jsonRpcOk(msg.id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "forge-hub-bot", version: "0.2.0" },
      });

    case "ping":
      return jsonRpcOk(msg.id, {});

    case "tools/list":
      return jsonRpcOk(msg.id, { tools: listToolsForBot(toolCtx) });

    case "tools/call": {
      const name = typeof msg.params?.name === "string" ? msg.params.name : "";
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      const result = await callToolForBot(toolCtx, name, args);
      if (result !== null) {
        return jsonRpcOk(msg.id, result);
      }
      return jsonRpcErr(msg.id, -32601, `Unknown tool: ${name}`);
    }

    default:
      return jsonRpcErr(msg.id, -32601, `Method not found: ${String(msg.method)}`);
  }
}
