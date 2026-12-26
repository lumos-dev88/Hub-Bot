/**
 * Hub-Bot — Edge Node Federation REST Routes (`/api/nodes/*`)
 *
 * All responses follow standard `ApiEnvelope` + `X-Request-Id`.
 * Mutating routes enforce `423 HUB_LOCKED` (in addition to gateway-level guard).
 */

import { getBotManager, type BotRuntimeManager } from "../bots/manager.js";
import { annotateEdgeNodesWithVersion, resolveExpectedEdgeVersion } from "../core/doctor.js";
import {
  AppError,
  apiError,
  apiErrorFromUnknown,
  apiOk,
  resolveRequestId,
  safeDecodeUriComponent,
} from "../core/http.js";
import {
  BotRoleTierSchema,
  nullishToUndefined,
  parseBodyWithSchema,
  requiredTrimmedString,
  z,
} from "../core/schema.js";

const PairNodeBodySchema = z
  .object({
    label: nullishToUndefined(z.string({ error: "字段 label 必须是字符串" })),
  })
  .optional();

const RemoteBotCreateBodySchema = z
  .object({
    name: requiredTrimmedString("缺少 Bot 名称 name"),
    framework: requiredTrimmedString("缺少 Bot 框架 framework"),
    workingDir: nullishToUndefined(z.string({ error: "字段 workingDir 必须是字符串" })),
    command: nullishToUndefined(z.string({ error: "字段 command 必须是字符串" })),
    args: nullishToUndefined(z.array(z.string({ error: "args 元素必须是字符串" }))),
    model: nullishToUndefined(z.string({ error: "字段 model 必须是字符串" })),
    autoStart: nullishToUndefined(z.boolean({ error: "字段 autoStart 必须是布尔值" })),
  })
  .passthrough();

const RemoteBotUpdateBodySchema = z
  .object({
    name: nullishToUndefined(z.string({ error: "字段 name 必须是字符串" })),
    framework: nullishToUndefined(z.string({ error: "字段 framework 必须是字符串" })),
    workingDir: nullishToUndefined(z.string({ error: "字段 workingDir 必须是字符串" })),
    command: nullishToUndefined(z.string({ error: "字段 command 必须是字符串" })),
    args: nullishToUndefined(z.array(z.string({ error: "args 元素必须是字符串" }))),
    model: nullishToUndefined(z.string({ error: "字段 model 必须是字符串" })),
  })
  .passthrough();

const RemoteBotPromptBodySchema = z.object({
  text: requiredTrimmedString("消息内容 text 不能为空"),
});

const RemoteBotGitSyncBodySchema = z.object({
  repoUrl: requiredTrimmedString("缺少仓库地址 repoUrl"),
  branch: nullishToUndefined(z.string({ error: "字段 branch 必须是字符串" })),
  remoteName: nullishToUndefined(z.string({ error: "字段 remoteName 必须是字符串" })),
  ffOnly: nullishToUndefined(z.boolean({ error: "字段 ffOnly 必须是布尔值" })),
  checkoutBranch: nullishToUndefined(z.string({ error: "字段 checkoutBranch 必须是字符串" })),
});

const RemoteBotGitPushBodySchema = z.object({
  repoUrl: requiredTrimmedString("缺少仓库地址 repoUrl"),
  branch: nullishToUndefined(z.string({ error: "字段 branch 必须是字符串" })),
  commitMessage: nullishToUndefined(z.string({ error: "字段 commitMessage 必须是字符串" })),
  remoteName: nullishToUndefined(z.string({ error: "字段 remoteName 必须是字符串" })),
});

const AdoptRemoteBotBodySchema = z.object({
  workspaceId: nullishToUndefined(z.string({ error: "字段 workspaceId 必须是字符串" })),
  name: nullishToUndefined(z.string({ error: "字段 name 必须是字符串" })),
  tier: nullishToUndefined(BotRoleTierSchema),
  roleTitle: nullishToUndefined(z.string({ error: "字段 roleTitle 必须是字符串" })),
  reportsTo: nullishToUndefined(z.string({ error: "字段 reportsTo 必须是字符串" })),
  description: nullishToUndefined(z.string({ error: "字段 description 必须是字符串" })),
});

const INSPECT_RPC_TIMEOUT_MS = 15_000;

function parseOptionalPositiveInt(raw: string | null): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return undefined;
  return parsed;
}

function parseOptionalLimit(raw: string | null, defaultVal: number, maxVal: number): number {
  if (!raw || !raw.trim()) return defaultVal;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return defaultVal;
  return Math.min(maxVal, parsed);
}

function assertNotLocked(manager: BotRuntimeManager): void {
  if (manager.isHubLocked()) {
    throw AppError.locked("Hub 当前处于紧急锁定状态，已暂停边缘节点写入操作");
  }
}

export async function handleNodeRoutes(
  req: Request,
  routePath: string,
  manager: BotRuntimeManager = getBotManager(),
  requestId: string = resolveRequestId(req),
): Promise<Response | null> {
  if (routePath !== "/nodes" && !routePath.startsWith("/nodes/")) {
    return null;
  }

  const method = req.method.toUpperCase();
  const url = new URL(req.url);

  try {
    // GET /api/nodes
    if (method === "GET" && routePath === "/nodes") {
      const expectedEdgeVersion = resolveExpectedEdgeVersion();
      const nodes = annotateEdgeNodesWithVersion(manager.edgeNodes.listNodes(), expectedEdgeVersion);
      return apiOk(requestId, { nodes, expectedEdgeVersion });
    }

    // POST /api/nodes/pair
    if (method === "POST" && routePath === "/nodes/pair") {
      assertNotLocked(manager);
      let body: { label?: string } = {};
      const rawText = await req.text();
      if (rawText.trim()) {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawText);
        } catch {
          throw new AppError(400, "INVALID_JSON", "请求体不是合法的 JSON");
        }
        const checked = PairNodeBodySchema.safeParse(parsedJson);
        if (!checked.success) {
          throw AppError.badRequest(
            checked.error.issues[0]?.message || "配对参数不合法",
            "VALIDATION_ERROR",
          );
        }
        body = checked.data ?? {};
      }
      const paired = manager.edgeNodes.pairNode(body.label);
      return apiOk(requestId, paired, { status: 201 });
    }

    // DELETE /api/nodes/:nodeKey
    const deleteNodeMatch = /^\/nodes\/([^/]+)$/.exec(routePath);
    if (deleteNodeMatch && method === "DELETE") {
      assertNotLocked(manager);
      const nodeKey = safeDecodeUriComponent(deleteNodeMatch[1]!, "nodeKey");
      const result = manager.edgeNodes.revokeNode(nodeKey);
      return apiOk(requestId, result);
    }

    // GET /api/nodes/:nodeKey/logs?limit=200&botId=&level=
    const logsMatch = /^\/nodes\/([^/]+)\/logs$/.exec(routePath);
    if (logsMatch && method === "GET") {
      const nodeKey = safeDecodeUriComponent(logsMatch[1]!, "nodeKey");
      const limit = parseOptionalLimit(url.searchParams.get("limit"), 200, 1000);
      const botId = url.searchParams.get("botId")?.trim() || undefined;
      const level = url.searchParams.get("level")?.trim() || undefined;
      const data = await manager.edgeNodes.callRpc(nodeKey, "get_logs", {
        limit,
        ...(botId ? { botId } : {}),
        ...(level ? { level } : {}),
      });
      return apiOk(requestId, data);
    }

    // POST /api/nodes/:nodeKey/bots
    const createBotMatch = /^\/nodes\/([^/]+)\/bots$/.exec(routePath);
    if (createBotMatch && method === "POST") {
      assertNotLocked(manager);
      const nodeKey = safeDecodeUriComponent(createBotMatch[1]!, "nodeKey");
      const body = await parseBodyWithSchema(req, RemoteBotCreateBodySchema);
      const data = await manager.edgeNodes.callRpc(nodeKey, "create_bot", body);
      return apiOk(requestId, data, { status: 201 });
    }

    // PATCH / DELETE /api/nodes/:nodeKey/bots/:botId
    const botItemMatch = /^\/nodes\/([^/]+)\/bots\/([^/]+)$/.exec(routePath);
    if (botItemMatch) {
      const nodeKey = safeDecodeUriComponent(botItemMatch[1]!, "nodeKey");
      const botId = safeDecodeUriComponent(botItemMatch[2]!, "botId");

      if (method === "PATCH") {
        assertNotLocked(manager);
        const body = await parseBodyWithSchema(req, RemoteBotUpdateBodySchema);
        const data = await manager.edgeNodes.callRpc(nodeKey, "update_bot", {
          ...body,
          botId,
        });
        return apiOk(requestId, data);
      }

      if (method === "DELETE") {
        assertNotLocked(manager);
        const data = await manager.edgeNodes.callRpc(nodeKey, "delete_bot", { botId });
        return apiOk(requestId, data);
      }
    }

    // POST /api/nodes/:nodeKey/bots/:remoteBotId/adopt
    const adoptBotMatch = /^\/nodes\/([^/]+)\/bots\/([^/]+)\/adopt$/.exec(routePath);
    if (adoptBotMatch && method === "POST") {
      assertNotLocked(manager);
      const nodeKey = safeDecodeUriComponent(adoptBotMatch[1]!, "nodeKey");
      const remoteBotId = safeDecodeUriComponent(adoptBotMatch[2]!, "remoteBotId");
      let body: Partial<z.output<typeof AdoptRemoteBotBodySchema>> = {};
      const rawText = await req.text();
      if (rawText.trim()) {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawText);
        } catch {
          throw new AppError(400, "INVALID_JSON", "请求体不是合法的 JSON");
        }
        const checked = AdoptRemoteBotBodySchema.safeParse(parsedJson);
        if (!checked.success) {
          throw AppError.badRequest(
            checked.error.issues[0]?.message || "纳编参数不合法",
            "VALIDATION_ERROR",
          );
        }
        body = checked.data;
      }
      const bot = await manager.adoptEdgeBot(nodeKey, remoteBotId, body);
      return apiOk(requestId, { bot }, { status: 201 });
    }

    // /api/nodes/:nodeKey/bots/:botId/git/(sync|push)
    const botGitMatch = /^\/nodes\/([^/]+)\/bots\/([^/]+)\/git\/(sync|push)$/.exec(routePath);
    if (botGitMatch && method === "POST") {
      assertNotLocked(manager);
      const nodeKey = safeDecodeUriComponent(botGitMatch[1]!, "nodeKey");
      const botId = safeDecodeUriComponent(botGitMatch[2]!, "botId");
      const gitAction = botGitMatch[3]!;

      if (gitAction === "sync") {
        const body = await parseBodyWithSchema(req, RemoteBotGitSyncBodySchema);
        const data = await manager.edgeNodes.callRpc(nodeKey, "git_sync", {
          botId,
          repoUrl: body.repoUrl,
          ...(body.branch ? { branch: body.branch } : {}),
          ...(body.remoteName ? { remoteName: body.remoteName } : {}),
          ...(body.ffOnly !== undefined ? { ffOnly: body.ffOnly } : {}),
          ...(body.checkoutBranch ? { checkoutBranch: body.checkoutBranch } : {}),
        });
        return apiOk(requestId, data);
      }

      const body = await parseBodyWithSchema(req, RemoteBotGitPushBodySchema);
      const data = await manager.edgeNodes.callRpc(nodeKey, "git_push_branch", {
        botId,
        repoUrl: body.repoUrl,
        ...(body.branch ? { branch: body.branch } : {}),
        ...(body.commitMessage ? { commitMessage: body.commitMessage } : {}),
        ...(body.remoteName ? { remoteName: body.remoteName } : {}),
      });
      return apiOk(requestId, data);
    }

    // /api/nodes/:nodeKey/bots/:botId/(start|stop|restart|interrupt|messages|prompt|changes|files|file|grep)
    const botActionMatch =
      /^\/nodes\/([^/]+)\/bots\/([^/]+)\/(start|stop|restart|interrupt|messages|prompt|changes|files|file|grep)$/.exec(
        routePath,
      );
    if (botActionMatch) {
      const nodeKey = safeDecodeUriComponent(botActionMatch[1]!, "nodeKey");
      const botId = safeDecodeUriComponent(botActionMatch[2]!, "botId");
      const action = botActionMatch[3]!;

      if (action === "changes" && method === "GET") {
        const filePath = url.searchParams.get("path")?.trim() || undefined;
        const refreshRaw = url.searchParams.get("refreshBaseline")?.trim().toLowerCase();
        const refreshBaseline = refreshRaw === "true" || refreshRaw === "1";
        const data = await manager.edgeNodes.callRpc(
          nodeKey,
          "inspect_changes",
          {
            botId,
            ...(filePath ? { path: filePath } : {}),
            ...(refreshBaseline ? { refreshBaseline: true } : {}),
          },
          INSPECT_RPC_TIMEOUT_MS,
        );
        return apiOk(requestId, data);
      }

      if (action === "files" && method === "GET") {
        const dirPath = url.searchParams.get("path")?.trim() || undefined;
        const maxDepth = parseOptionalPositiveInt(url.searchParams.get("maxDepth"));
        const data = await manager.edgeNodes.callRpc(
          nodeKey,
          "list_files",
          {
            botId,
            ...(dirPath ? { path: dirPath } : {}),
            ...(maxDepth !== undefined ? { maxDepth: Math.min(5, maxDepth) } : {}),
          },
          INSPECT_RPC_TIMEOUT_MS,
        );
        return apiOk(requestId, data);
      }

      if (action === "file" && method === "GET") {
        const filePath = url.searchParams.get("path")?.trim() || "";
        if (!filePath) {
          throw AppError.badRequest("缺少文件路径参数 path", "VALIDATION_ERROR", { field: "path" });
        }
        const startLine = parseOptionalPositiveInt(url.searchParams.get("startLine"));
        const endLine = parseOptionalPositiveInt(url.searchParams.get("endLine"));
        const data = await manager.edgeNodes.callRpc(
          nodeKey,
          "read_file",
          {
            botId,
            path: filePath,
            ...(startLine !== undefined ? { startLine } : {}),
            ...(endLine !== undefined ? { endLine } : {}),
          },
          INSPECT_RPC_TIMEOUT_MS,
        );
        return apiOk(requestId, data);
      }

      if (action === "grep" && method === "GET") {
        const query = url.searchParams.get("query")?.trim() || "";
        if (!query) {
          throw AppError.badRequest("缺少搜索关键词 query", "VALIDATION_ERROR", { field: "query" });
        }
        const dirPath = url.searchParams.get("path")?.trim() || undefined;
        const maxResults = parseOptionalPositiveInt(url.searchParams.get("maxResults"));
        const data = await manager.edgeNodes.callRpc(
          nodeKey,
          "grep_files",
          {
            botId,
            query,
            ...(dirPath ? { path: dirPath } : {}),
            ...(maxResults !== undefined ? { maxResults: Math.min(200, maxResults) } : {}),
          },
          INSPECT_RPC_TIMEOUT_MS,
        );
        return apiOk(requestId, data);
      }

      if (action === "messages" && method === "GET") {
        const limit = parseOptionalLimit(url.searchParams.get("limit"), 100, 1000);
        const data = await manager.edgeNodes.callRpc(nodeKey, "get_messages", { botId, limit });
        return apiOk(requestId, data);
      }

      if (action === "prompt" && method === "POST") {
        assertNotLocked(manager);
        const body = await parseBodyWithSchema(req, RemoteBotPromptBodySchema);
        const data = await manager.edgeNodes.callRpc(nodeKey, "send_prompt", {
          botId,
          text: body.text,
        });
        return apiOk(requestId, data, { status: 202 });
      }

      if (method === "POST" && (action === "start" || action === "stop" || action === "restart" || action === "interrupt")) {
        assertNotLocked(manager);
        const rpcMethod =
          action === "start"
            ? "start_bot"
            : action === "stop"
              ? "stop_bot"
              : action === "restart"
                ? "restart_bot"
                : "interrupt_bot";
        const data = await manager.edgeNodes.callRpc(nodeKey, rpcMethod, { botId });
        return apiOk(requestId, data);
      }
    }

    return apiError(requestId, 404, "ROUTE_NOT_FOUND", `未找到边缘节点路由: ${req.method} ${routePath}`);
  } catch (err) {
    return apiErrorFromUnknown(requestId, err);
  }
}
