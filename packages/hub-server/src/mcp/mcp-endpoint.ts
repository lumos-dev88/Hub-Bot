/**
 * Hub-Bot — Per-Bot Streamable HTTP MCP Endpoint (`POST /mcp/bots/:botId`)
 */

import { HUB_VERSION } from "../core/env.js";
import { createLogger } from "../core/logger.js";
import { requestHubRestart, type HubRestartRequest, type HubRestartResponse } from "../bots/hub-restart.js";
import { getBotManager, type BotRuntimeManager } from "../bots/manager.js";
import { buildCollabChannelInstructions } from "../bots/prompt-builders.js";
import { callToolForBot, listToolsForBot } from "./tool-groups.js";
import { MAX_MCP_TOOL_NAME_LENGTH, normalizeMcpToolName } from "./gateway.js";

const MCP_PROTOCOL_VERSION = "2025-03-26";
const mcpLogger = createLogger({ module: "mcp" });
const VALID_EXPOSED_MCP_TOOL_RE = /^[A-Za-z0-9_-]{1,64}$/;
const botEndpointToolAliases = new Map<string, Map<string, string>>();

function jsonRpcOk(id: unknown, result: unknown): Response {
  return Response.json({ jsonrpc: "2.0", id, result });
}

function jsonRpcErr(id: unknown, code: number, message: string, status = 200): Response {
  return Response.json({ jsonrpc: "2.0", id, error: { code, message } }, { status });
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

  if (req.method === "DELETE") {
    return new Response(null, { status: 204 });
  }
  if (req.method === "GET") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST, DELETE" } });
  }
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return jsonRpcErr(null, -32700, "Parse error");
  }

  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return jsonRpcErr(null, -32600, "Invalid Request", 400);
  }

  const msg = raw as {
    jsonrpc?: unknown;
    id?: unknown;
    method?: unknown;
    params?: Record<string, unknown>;
  };

  if (typeof msg.method !== "string" || !msg.method.trim()) {
    return jsonRpcErr(msg.id ?? null, -32600, "Invalid Request", 400);
  }

  if (msg.id === undefined || msg.id === null) {
    return new Response(null, { status: 202 });
  }

  const toolCtx = {
    botId,
    manager,
    restartHandler,
    isHubLocked: () => manager.isHubLocked(),
  };

  switch (msg.method) {
    case "initialize": {
      const bot = manager.store.getBot(botId);
      const workspaceId = bot?.workspaceId ?? manager.store.defaultWorkspaceId();
      const workspaceBotCount = manager.store.listBots(workspaceId).length;
      const orgInstructions = manager.buildOrgMcpInstructions(botId);
      const collabInstructions = bot ? buildCollabChannelInstructions(bot.tier, workspaceBotCount) : undefined;
      const scoutInstructions = manager.scout.buildMcpInstructions(workspaceId, {
        isEdgeBot: bot?.executionHost?.kind === "edge",
      });
      const externalMcpInstructions = bot
        ? manager.mcpGateway.buildMcpInstructionsForBot(bot)
        : undefined;
      const memoryInstructions =
        "你拥有私域长期记忆工具 memory_remember / memory_journal / memory_search / memory_forget，可跨会话沉淀长期偏好与工作日记，并按需检索复活归档记忆（严禁存入任何明文密钥）。";
      const instructions =
        [
          orgInstructions,
          collabInstructions,
          scoutInstructions,
          externalMcpInstructions,
          memoryInstructions,
        ]
          .filter(Boolean)
          .join("\n\n") || undefined;
      return jsonRpcOk(msg.id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "hub-bot-mcp", version: HUB_VERSION },
        ...(instructions ? { instructions } : {}),
      });
    }

    case "ping":
      return jsonRpcOk(msg.id, {});

    case "tools/list": {
      const builtinTools = listToolsForBot(toolCtx);
      const bot = manager.store.getBot(botId);
      const externalTools = bot ? await manager.mcpGateway.listExternalToolsForBot(bot) : [];
      const aliasMap = new Map<string, string>();
      const seen = new Set<string>();
      const merged = [];
      for (const rawTool of [...builtinTools, ...externalTools]) {
        let exposedName = rawTool.name;
        if (!VALID_EXPOSED_MCP_TOOL_RE.test(exposedName) || exposedName.length > MAX_MCP_TOOL_NAME_LENGTH) {
          exposedName = normalizeMcpToolName(rawTool.name, `${botId}:${rawTool.name}`, MAX_MCP_TOOL_NAME_LENGTH);
          aliasMap.set(exposedName, rawTool.name);
        }
        if (seen.has(exposedName)) continue;
        seen.add(exposedName);
        merged.push(exposedName === rawTool.name ? rawTool : { ...rawTool, name: exposedName });
      }
      if (aliasMap.size > 0) {
        botEndpointToolAliases.set(botId, aliasMap);
      } else {
        botEndpointToolAliases.delete(botId);
      }
      return jsonRpcOk(msg.id, { tools: merged });
    }

    case "tools/call": {
      const rawName = typeof msg.params?.name === "string" ? msg.params.name : "";
      const name = botEndpointToolAliases.get(botId)?.get(rawName) ?? rawName;
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      if (name.startsWith("mcp__")) {
        const bot = manager.store.getBot(botId);
        if (!bot) {
          return jsonRpcErr(msg.id, -32004, "bot_not_found");
        }
        const extResult = await manager.mcpGateway.callExternalToolForBot(bot, name, args, {
          isHubLocked: toolCtx.isHubLocked,
        });
        if (extResult !== null) {
          if (extResult.isError && extResult.content[0]?.text?.includes("423 HUB_LOCKED")) {
            mcpLogger.warn("Blocked external MCP tool while Hub is locked", { botId, tool: name });
          }
          return jsonRpcOk(msg.id, extResult);
        }
      }
      const result = await callToolForBot(toolCtx, name, args);
      if (result !== null) {
        if (result.isError && result.content[0]?.text?.includes("423 HUB_LOCKED")) {
          mcpLogger.warn("Blocked MCP write tool while Hub is locked", { botId, tool: name });
        }
        return jsonRpcOk(msg.id, result);
      }
      return jsonRpcErr(msg.id, -32601, `Unknown tool: ${name}`);
    }

    default:
      return jsonRpcErr(msg.id, -32601, `Method not found: ${String(msg.method)}`);
  }
}
