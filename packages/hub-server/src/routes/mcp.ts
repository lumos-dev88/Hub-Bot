/**
 * Hub-Bot — Unified External MCP Registry & Per-Bot MCP Tools REST Routes
 *
 * Routes:
 *   GET    /api/mcp/servers
 *   POST   /api/mcp/servers
 *   PATCH  /api/mcp/servers/:id
 *   DELETE /api/mcp/servers/:id
 *   POST   /api/mcp/servers/:id/test
 *   GET    /api/mcp/servers/:id/tools(?refresh=1)
 *   GET    /api/bots/:botId/mcp-tools
 */

import { getBotManager, type BotRuntimeManager } from "../bots/manager.js";
import { requestHubRestart } from "../bots/hub-restart.js";
import {
  AppError,
  apiError,
  apiErrorFromUnknown,
  apiOk,
  resolveRequestId,
  safeDecodeUriComponent,
} from "../core/http.js";
import {
  McpMountModeSchema,
  McpServerScopeSchema,
  McpTransportSchema,
  nullishToUndefined,
  parseBodyWithSchema,
  requiredTrimmedString,
  z,
} from "../core/schema.js";
import {
  MAX_MCP_TIMEOUT_MS,
  MIN_MCP_TIMEOUT_MS,
} from "../mcp/registry-store.js";
import { summarizeBotToolGroups } from "../mcp/tool-groups.js";

const optString = (field: string) =>
  nullishToUndefined(z.string({ error: `字段 ${field} 必须是字符串` }));

const optBoolean = (field: string) =>
  nullishToUndefined(z.boolean({ error: `字段 ${field} 必须是布尔值` }));

const optStringArray = (field: string) =>
  nullishToUndefined(
    z.array(z.string({ error: `字段 ${field} 必须是字符串数组` }), {
      error: `字段 ${field} 必须是字符串数组`,
    }),
  );

const optStringRecord = (field: string) =>
  nullishToUndefined(
    z.record(
      z.string(),
      z.string({ error: `字段 ${field} 的值必须是字符串` }),
      { error: `字段 ${field} 必须是字符串键值对对象` },
    ),
  );

const optTimeoutMs = nullishToUndefined(
  z
    .number({ error: "字段 timeoutMs 必须是数字" })
    .int("timeoutMs 必须是整数")
    .min(MIN_MCP_TIMEOUT_MS, `timeoutMs 不能小于 ${MIN_MCP_TIMEOUT_MS}`)
    .max(MAX_MCP_TIMEOUT_MS, `timeoutMs 不能大于 ${MAX_MCP_TIMEOUT_MS}`),
);

const CreateMcpServerBodySchema = z.object({
  name: requiredTrimmedString("MCP Server 名称").max(60, "MCP Server 名称不能超过 60 个字符"),
  description: nullishToUndefined(
    z.string({ error: "字段 description 必须是字符串" }).max(300, "简介不能超过 300 个字符"),
  ),
  transport: McpTransportSchema,
  enabled: optBoolean("enabled"),
  scope: nullishToUndefined(McpServerScopeSchema),
  workspaceId: optString("workspaceId"),
  mountMode: nullishToUndefined(McpMountModeSchema),
  timeoutMs: optTimeoutMs,
  url: optString("url"),
  headers: optStringRecord("headers"),
  command: optString("command"),
  args: optStringArray("args"),
  cwd: optString("cwd"),
  env: optStringRecord("env"),
  readOnlyTools: optStringArray("readOnlyTools"),
});

const UpdateMcpServerBodySchema = z.object({
  name: requiredTrimmedString("MCP Server 名称")
    .max(60, "MCP Server 名称不能超过 60 个字符")
    .optional(),
  description: nullishToUndefined(
    z.string({ error: "字段 description 必须是字符串" }).max(300, "简介不能超过 300 个字符"),
  ),
  transport: nullishToUndefined(McpTransportSchema),
  enabled: optBoolean("enabled"),
  scope: nullishToUndefined(McpServerScopeSchema),
  workspaceId: z.string({ error: "字段 workspaceId 必须是字符串" }).nullable().optional(),
  mountMode: nullishToUndefined(McpMountModeSchema),
  timeoutMs: optTimeoutMs,
  url: optString("url"),
  headers: optStringRecord("headers"),
  clearHeaderKeys: optStringArray("clearHeaderKeys"),
  command: optString("command"),
  args: optStringArray("args"),
  cwd: z.string({ error: "字段 cwd 必须是字符串" }).nullable().optional(),
  env: optStringRecord("env"),
  clearEnvKeys: optStringArray("clearEnvKeys"),
  readOnlyTools: optStringArray("readOnlyTools"),
});

function assertNotLocked(manager: BotRuntimeManager): void {
  if (manager.isHubLocked()) {
    throw AppError.locked("Hub 当前处于紧急锁定状态，已暂停 MCP 网关写入操作");
  }
}

export async function handleMcpRoutes(
  req: Request,
  routePath: string,
  manager: BotRuntimeManager = getBotManager(),
  requestId: string = resolveRequestId(req),
): Promise<Response | null> {
  const method = req.method.toUpperCase();

  // GET /api/bots/:botId/mcp-tools
  const botMcpToolsMatch = /^\/bots\/([^/]+)\/mcp-tools$/.exec(routePath);
  if (botMcpToolsMatch && method === "GET") {
    try {
      const botId = safeDecodeUriComponent(botMcpToolsMatch[1]!, "botId");
      const bot = manager.store.getBot(botId);
      if (!bot) {
        throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
      }
      const groups = summarizeBotToolGroups({
        botId: bot.id,
        manager,
        restartHandler: requestHubRestart,
        isHubLocked: () => manager.isHubLocked(),
      });
      const externalServers = await manager.mcpGateway.getBotExternalToolsSummary(bot);
      const builtinCount = groups.reduce((acc, g) => acc + (g.enabled ? g.toolCount : 0), 0);
      const externalCount = externalServers.reduce((acc, s) => acc + s.toolCount, 0);

      return apiOk(requestId, {
        botId: bot.id,
        groups,
        externalServers,
        totalTools: builtinCount + externalCount,
      });
    } catch (err) {
      return apiErrorFromUnknown(requestId, err);
    }
  }

  if (routePath !== "/mcp/servers" && !routePath.startsWith("/mcp/servers/")) {
    return null;
  }

  const url = new URL(req.url);

  try {
    // GET /api/mcp/servers
    if (method === "GET" && routePath === "/mcp/servers") {
      return apiOk(requestId, {
        builtin: {
          id: "hub-bot",
          name: "Hub-Bot 协作中枢",
          transport: "builtin" as const,
          enabled: true,
        },
        servers: manager.mcpGateway.listServerViews(),
        stats: manager.mcpGateway.getStats(),
      });
    }

    // POST /api/mcp/servers
    if (method === "POST" && routePath === "/mcp/servers") {
      assertNotLocked(manager);
      const body = await parseBodyWithSchema(req, CreateMcpServerBodySchema);
      const server = manager.mcpGateway.createServer(body);
      return apiOk(requestId, { server }, { status: 201 });
    }

    // POST /api/mcp/servers/:id/test
    const testMatch = /^\/mcp\/servers\/([^/]+)\/test$/.exec(routePath);
    if (testMatch && method === "POST") {
      assertNotLocked(manager);
      const id = safeDecodeUriComponent(testMatch[1]!, "id");
      const result = await manager.mcpGateway.testServer(id);
      return apiOk(requestId, result);
    }

    // GET /api/mcp/servers/:id/tools(?refresh=1)
    const toolsMatch = /^\/mcp\/servers\/([^/]+)\/tools$/.exec(routePath);
    if (toolsMatch && method === "GET") {
      const id = safeDecodeUriComponent(toolsMatch[1]!, "id");
      const refreshRaw = url.searchParams.get("refresh")?.trim().toLowerCase();
      const refresh = refreshRaw === "1" || refreshRaw === "true";
      const result = await manager.mcpGateway.getServerToolsView(id, refresh);
      return apiOk(requestId, result);
    }

    // PATCH / DELETE /api/mcp/servers/:id
    const itemMatch = /^\/mcp\/servers\/([^/]+)$/.exec(routePath);
    if (itemMatch) {
      const id = safeDecodeUriComponent(itemMatch[1]!, "id");
      if (method === "PATCH") {
        assertNotLocked(manager);
        const body = await parseBodyWithSchema(req, UpdateMcpServerBodySchema);
        const server = await manager.mcpGateway.updateServer(id, body);
        return apiOk(requestId, { server });
      }
      if (method === "DELETE") {
        assertNotLocked(manager);
        const result = await manager.deleteMcpServer(id);
        return apiOk(requestId, result);
      }
    }

    return apiError(
      requestId,
      404,
      "ROUTE_NOT_FOUND",
      `未找到 MCP 网关路由: ${req.method} ${routePath}`,
    );
  } catch (err) {
    return apiErrorFromUnknown(requestId, err);
  }
}
