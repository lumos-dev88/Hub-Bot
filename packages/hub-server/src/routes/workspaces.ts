/**
 * Hub-Bot — Top-Level Workspace Project Isolation HTTP Routes (`/api/workspaces`)
 */

import {
  AppError,
  apiError,
  apiErrorFromUnknown,
  apiOk,
  resolveRequestId,
} from "../core/http.js";
import {
  GroupMessageKindSchema,
  WorkspaceGitSyncConfigSchema,
  nullishToUndefined,
  parseBodyWithSchema,
  requiredTrimmedString,
  z,
} from "../core/schema.js";
import { getBotManager, type BotRuntimeManager } from "../bots/manager.js";

const CreateWorkspaceBodySchema = z.object({
  name: requiredTrimmedString("项目名称"),
  description: nullishToUndefined(z.string({ error: "字段 description 必须是字符串" })),
  rootDir: nullishToUndefined(z.string({ error: "字段 rootDir 必须是字符串" })),
  gitSync: nullishToUndefined(WorkspaceGitSyncConfigSchema),
});

const UpdateWorkspaceBodySchema = z.object({
  name: requiredTrimmedString("项目名称").optional(),
  description: z
    .string({ error: "字段 description 必须是字符串" })
    .nullable()
    .optional()
    .transform((v) => (v === null ? "" : v)),
  rootDir: z
    .string({ error: "字段 rootDir 必须是字符串" })
    .nullable()
    .optional()
    .transform((v) => (v === null ? "" : v)),
  gitSync: WorkspaceGitSyncConfigSchema.nullable().optional(),
});

const UpsertAnnouncementBodySchema = z.object({
  title: requiredTrimmedString("公告标题"),
  body: requiredTrimmedString("公告正文"),
  pinnedForNewBots: z.boolean({ error: "字段 pinnedForNewBots 必须是布尔值" }).optional(),
  blackboardRefs: z
    .array(z.string({ error: "字段 blackboardRefs 必须是字符串数组" }))
    .optional(),
  expiresAt: z.string({ error: "字段 expiresAt 必须是字符串" }).nullable().optional(),
  scope: z.enum(["global", "dept"], { error: "字段 scope 仅支持 global 或 dept" }).optional(),
  ownerLeaderBotId: nullishToUndefined(z.string({ error: "字段 ownerLeaderBotId 必须是字符串" })),
  autoWake: z.boolean({ error: "字段 autoWake 必须是布尔值" }).optional(),
});

const PostGroupMessageBodySchema = z.object({
  channelId: nullishToUndefined(z.string({ error: "字段 channelId 必须是字符串" })),
  text: requiredTrimmedString("群消息内容"),
  kind: GroupMessageKindSchema.optional(),
  mentions: z.array(z.string({ error: "字段 mentions 必须是字符串数组" })).optional(),
  blackboardRefs: z
    .array(z.string({ error: "字段 blackboardRefs 必须是字符串数组" }))
    .optional(),
  taskId: nullishToUndefined(z.string({ error: "字段 taskId 必须是字符串" })),
  senderName: nullishToUndefined(z.string({ error: "字段 senderName 必须是字符串" })),
  topicId: nullishToUndefined(z.string({ error: "字段 topicId 必须是字符串" })),
  followUp: nullishToUndefined(z.boolean({ error: "字段 followUp 必须是布尔值" })),
  maxRounds: nullishToUndefined(
    z
      .number({ error: "字段 maxRounds 必须是 1 或 2 的整数" })
      .int("字段 maxRounds 必须是整数")
      .min(1, "maxRounds 不能小于 1")
      .max(2, "maxRounds 不能大于 2"),
  ),
});

const TopicActionBodySchema = z.object({
  channelId: nullishToUndefined(z.string({ error: "字段 channelId 必须是字符串" })),
});

async function extractOptionalChannelIdFromTopicReq(req: Request): Promise<string | undefined> {
  const url = new URL(req.url);
  const queryChannelId = url.searchParams.get("channelId")?.trim();
  if (queryChannelId) return queryChannelId;

  const rawText = await req.text();
  if (!rawText.trim()) return undefined;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    throw new AppError(400, "INVALID_JSON", "请求体不是合法的 JSON");
  }
  const checked = TopicActionBodySchema.safeParse(parsedJson);
  if (!checked.success) {
    throw AppError.badRequest(
      checked.error.issues[0]?.message || "请求参数不合法",
      "VALIDATION_ERROR",
    );
  }
  return checked.data.channelId?.trim() || undefined;
}

function safeDecodeSegment(raw: string, field: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw AppError.badRequest(`URL 路径参数 ${field} 编码非法`, "VALIDATION_ERROR", { field });
  }
}

export async function handleWorkspaceRoutes(
  req: Request,
  routePath: string,
  manager: BotRuntimeManager = getBotManager(),
  requestId: string = resolveRequestId(req),
): Promise<Response | null> {
  if (routePath !== "/workspaces" && !routePath.startsWith("/workspaces/")) {
    return null;
  }

  try {
    // GET /workspaces
    if (req.method === "GET" && routePath === "/workspaces") {
      return apiOk(requestId, {
        workspaces: manager.listWorkspaceSummaries(),
      });
    }

    // POST /workspaces
    if (req.method === "POST" && routePath === "/workspaces") {
      const body = await parseBodyWithSchema(req, CreateWorkspaceBodySchema);
      const workspace = manager.createWorkspace(body);
      return apiOk(requestId, { workspace }, { status: 201 });
    }

    const segments = routePath.split("/").filter(Boolean); // ["workspaces", workspaceId, ...]
    const workspaceId = segments[1] ? safeDecodeSegment(segments[1], "workspaceId") : "";
    if (!workspaceId) {
      throw AppError.badRequest("缺少 workspaceId", "VALIDATION_ERROR", { field: "workspaceId" });
    }

    // GET /workspaces/:workspaceId/group/channels
    if (req.method === "GET" && segments.length === 4 && segments[2] === "group" && segments[3] === "channels") {
      const channels = manager.listWorkspaceGroupChannels(workspaceId);
      return apiOk(requestId, { workspaceId, channels });
    }

    // GET /workspaces/:workspaceId/group/messages
    if (req.method === "GET" && segments.length === 4 && segments[2] === "group" && segments[3] === "messages") {
      const url = new URL(req.url);
      const channelId = url.searchParams.get("channelId")?.trim() || undefined;
      const sinceSeqRaw = url.searchParams.get("sinceSeq");
      const limitRaw = url.searchParams.get("limit");
      const sinceSeq =
        sinceSeqRaw !== null && sinceSeqRaw.trim() !== "" && Number.isFinite(Number(sinceSeqRaw))
          ? Math.max(0, Math.floor(Number(sinceSeqRaw)))
          : undefined;
      const limit =
        limitRaw !== null && limitRaw.trim() !== "" && Number.isFinite(Number(limitRaw))
          ? Math.min(200, Math.max(1, Math.floor(Number(limitRaw))))
          : undefined;
      const result = manager.listWorkspaceGroupMessages(workspaceId, { channelId, sinceSeq, limit });
      return apiOk(requestId, result);
    }

    // POST /workspaces/:workspaceId/group/messages
    if (req.method === "POST" && segments.length === 4 && segments[2] === "group" && segments[3] === "messages") {
      const body = await parseBodyWithSchema(req, PostGroupMessageBodySchema);
      const result = manager.postWorkspaceGroupMessage({
        workspaceId,
        channelId: body.channelId,
        senderType: "human",
        senderId: "human",
        senderName: body.senderName?.trim() || "老板",
        kind: body.kind,
        text: body.text,
        mentions: body.mentions,
        blackboardRefs: body.blackboardRefs,
        taskId: body.taskId,
        topicId: body.topicId,
        followUp: body.followUp,
        maxRounds: body.maxRounds,
      });
      return apiOk(requestId, result, { status: 201 });
    }

    // POST /workspaces/:workspaceId/group/topics/:topicId/summarize
    if (
      req.method === "POST" &&
      segments.length === 6 &&
      segments[2] === "group" &&
      segments[3] === "topics" &&
      segments[5] === "summarize"
    ) {
      const topicId = safeDecodeSegment(segments[4]!, "topicId");
      const channelId = await extractOptionalChannelIdFromTopicReq(req);
      const result = manager.summarizeWorkspaceGroupTopic(workspaceId, topicId, channelId);
      return apiOk(requestId, result);
    }

    // POST /workspaces/:workspaceId/group/topics/:topicId/close
    if (
      req.method === "POST" &&
      segments.length === 6 &&
      segments[2] === "group" &&
      segments[3] === "topics" &&
      segments[5] === "close"
    ) {
      const topicId = safeDecodeSegment(segments[4]!, "topicId");
      const channelId = await extractOptionalChannelIdFromTopicReq(req);
      const result = manager.closeWorkspaceGroupTopic(workspaceId, topicId, channelId);
      return apiOk(requestId, result);
    }

    // GET /workspaces/:workspaceId/announcements
    if (req.method === "GET" && segments.length === 3 && segments[2] === "announcements") {
      const url = new URL(req.url);
      const includeExpired = url.searchParams.get("includeExpired") === "true";
      const rawScope = url.searchParams.get("scope")?.trim();
      let scope: "global" | "dept" | undefined;
      if (rawScope) {
        if (rawScope !== "global" && rawScope !== "dept") {
          throw AppError.badRequest("查询参数 scope 仅支持 global 或 dept", "VALIDATION_ERROR", {
            field: "scope",
          });
        }
        scope = rawScope;
      }
      const ownerLeaderBotId = url.searchParams.get("ownerLeaderBotId")?.trim() || undefined;
      const announcements = manager.announcements.listAnnouncements(workspaceId, {
        includeExpired,
        ...(scope ? { scope } : {}),
        ...(ownerLeaderBotId ? { ownerLeaderBotId } : {}),
      });
      return apiOk(requestId, { workspaceId, announcements });
    }

    // PUT /workspaces/:workspaceId/announcements/:key (supports URL-encoded or slash keys)
    if (req.method === "PUT" && segments.length >= 4 && segments[2] === "announcements") {
      const key = segments
        .slice(3)
        .map((s) => safeDecodeSegment(s, "key"))
        .join("/");
      const body = await parseBodyWithSchema(req, UpsertAnnouncementBodySchema);
      const result = manager.publishWorkspaceAnnouncement({
        workspaceId,
        key,
        title: body.title,
        body: body.body,
        pinnedForNewBots: body.pinnedForNewBots,
        blackboardRefs: body.blackboardRefs,
        expiresAt: body.expiresAt,
        scope: body.scope,
        ownerLeaderBotId: body.ownerLeaderBotId,
        autoWake: body.autoWake ?? false,
        callerBotId: "human",
        callerName: "Human",
      });
      return apiOk(requestId, result);
    }

    // DELETE /workspaces/:workspaceId/announcements/:key
    if (req.method === "DELETE" && segments.length >= 4 && segments[2] === "announcements") {
      const key = segments
        .slice(3)
        .map((s) => safeDecodeSegment(s, "key"))
        .join("/");
      const result = manager.deleteWorkspaceAnnouncement({
        workspaceId,
        key,
        callerBotId: "human",
      });
      return apiOk(requestId, result);
    }

    // PATCH /workspaces/:workspaceId
    if (req.method === "PATCH" && segments.length === 2) {
      const body = await parseBodyWithSchema(req, UpdateWorkspaceBodySchema);
      const workspace = manager.updateWorkspace(workspaceId, body);
      return apiOk(requestId, { workspace });
    }

    // DELETE /workspaces/:workspaceId
    if (req.method === "DELETE" && segments.length === 2) {
      const deleted = manager.deleteWorkspace(workspaceId);
      if (!deleted) {
        throw AppError.notFound("WORKSPACE_NOT_FOUND", `顶层项目不存在: ${workspaceId}`);
      }
      return apiOk(requestId, { deleted: true, workspaceId });
    }

    return apiError(requestId, 404, "ROUTE_NOT_FOUND", `未找到路由: ${req.method} ${routePath}`);
  } catch (err) {
    return apiErrorFromUnknown(requestId, err);
  }
}
