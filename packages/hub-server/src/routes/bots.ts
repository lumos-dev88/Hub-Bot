/**
 * Hub-Bot — Bot Management HTTP & WebSocket Routes (Zod v4 Validated)
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ServerWebSocket } from "bun";
import { resolveDevTailorPort } from "../core/env.js";
import {
  AppError,
  apiError,
  apiErrorFromUnknown,
  apiOk,
  resolveRequestId,
} from "../core/http.js";
import {
  AgentFrameworkSchema,
  BotFrameworkConfigSchema,
  BotRoleTierSchema,
  DirectChatPolicySchema,
  MailboxMessageKindSchema,
  McpServerIdsSchema,
  RecruitTierSchema,
  SwarmTaskStatusSchema,
  nullishToUndefined,
  parseBodyWithSchema,
  requiredTrimmedString,
  z,
} from "../core/schema.js";
import { createLogger, queryRecentLogs } from "../core/logger.js";
import { parseLogLevelParam } from "./health.js";
import {
  MAX_CHAT_IMAGE_BYTES,
  MAX_IMAGES_PER_MESSAGE,
  parseImageDataUrl,
  stripImageFilePaths,
} from "../bots/bot-media.js";
import { getBotManager, type BotRuntimeManager } from "../bots/manager.js";
import type {
  BotChannelType,
  BotDraftInput,
  BotMessageImageInputRef,
  DirectChatPolicy,
  HubGlobalEvent,
  SwarmTaskStatus,
  WsBotSocketData,
} from "../bots/types.js";

const VALID_CHANNEL_TYPES = new Set<BotChannelType>(["wechat", "dingtalk", "feishu", "devtailor"]);
const VALID_TASK_STATUSES = new Set<SwarmTaskStatus>([
  "pending",
  "in_progress",
  "review",
  "completed",
  "blocked",
]);

// ── Declarative HTTP Request Body Schemas (Zod v4) ──────────────────────────

const optString = (field: string) =>
  nullishToUndefined(z.string({ error: `字段 ${field} 必须是字符串` }));

const optBoolean = (field: string) =>
  nullishToUndefined(z.boolean({ error: `字段 ${field} 必须是布尔值` }));

const optNumber = (field: string) =>
  nullishToUndefined(z.number({ error: `字段 ${field} 必须是有效数字` }).finite());

const optStringArray = (field: string) =>
  nullishToUndefined(
    z.array(z.string({ error: `字段 ${field} 必须是字符串数组` }), {
      error: `字段 ${field} 必须是字符串数组`,
    }),
  );

const CreateBotBodySchema = z.object({
  workspaceId: optString("workspaceId"),
  name: requiredTrimmedString("Bot 名称"),
  framework: AgentFrameworkSchema,
  description: optString("description"),
  tier: nullishToUndefined(BotRoleTierSchema),
  roleTitle: optString("roleTitle"),
  reportsTo: optString("reportsTo"),
  enabled: optBoolean("enabled"),
  avatarSeed: optNumber("avatarSeed"),
  avatarShape: optString("avatarShape"),
  frameworkConfig: nullishToUndefined(BotFrameworkConfigSchema),
  mcpServerIds: nullishToUndefined(McpServerIdsSchema),
  nodeKey: optString("nodeKey"),
  command: optString("command"),
  args: optStringArray("args"),
  model: optString("model"),
});

const UpdateBotBodySchema = z.object({
  workspaceId: optString("workspaceId"),
  name: requiredTrimmedString("Bot 名称").optional(),
  description: optString("description"),
  tier: BotRoleTierSchema.optional(),
  roleTitle: z
    .string({ error: "字段 roleTitle 必须是字符串" })
    .nullable()
    .optional()
    .transform((v) => (v === null ? "" : v)),
  reportsTo: z
    .string({ error: "字段 reportsTo 必须是字符串" })
    .nullable()
    .optional()
    .transform((v) => (v === null ? "" : v)),
  framework: AgentFrameworkSchema.optional(),
  enabled: optBoolean("enabled"),
  avatarSeed: optNumber("avatarSeed"),
  avatarShape: optString("avatarShape"),
  frameworkConfig: nullishToUndefined(BotFrameworkConfigSchema),
  mcpServerIds: nullishToUndefined(McpServerIdsSchema),
});

const RecruitBotBodySchema = z.object({
  workspaceId: optString("workspaceId"),
  callerBotId: optString("callerBotId"),
  name: requiredTrimmedString("Agent 名称"),
  tier: RecruitTierSchema,
  roleTitle: optString("roleTitle"),
  description: optString("description"),
  reportsTo: optString("reportsTo"),
  framework: nullishToUndefined(AgentFrameworkSchema),
  frameworkConfig: nullishToUndefined(BotFrameworkConfigSchema),
  guidedDirs: optStringArray("guidedDirs"),
  nodeKey: optString("nodeKey"),
  command: optString("command"),
  args: optStringArray("args"),
  model: optString("model"),
});

const CreateTaskBodySchema = z.object({
  workspaceId: optString("workspaceId"),
  callerBotId: optString("callerBotId"),
  title: requiredTrimmedString("任务标题"),
  description: optString("description"),
  acceptance: optString("acceptance"),
  tableRef: z
    .object({
      tableId: requiredTrimmedString("tableRef.tableId"),
      rowId: requiredTrimmedString("tableRef.rowId"),
      code: requiredTrimmedString("tableRef.code"),
    })
    .optional(),
  assignee: requiredTrimmedString("任务执行人"),
  parentTaskId: optString("parentTaskId"),
  blockedBy: optStringArray("blockedBy"),
  guidedDirs: optStringArray("guidedDirs"),
  notifyAssignee: optBoolean("notifyAssignee"),
  isolation: nullishToUndefined(
    z.enum(["shared", "worktree"] as const, {
      error: "isolation 仅支持 shared 或 worktree",
    }),
  ),
  branchName: optString("branchName"),
  baseBranch: optString("baseBranch"),
});

const UpdateTaskBodySchema = z.object({
  status: nullishToUndefined(SwarmTaskStatusSchema),
  resultSummary: optString("resultSummary"),
  acceptance: optString("acceptance"),
  blockedBy: optStringArray("blockedBy"),
  guidedDirs: optStringArray("guidedDirs"),
});

const UpsertBlackboardBodySchema = z.object({
  workspaceId: optString("workspaceId"),
  key: requiredTrimmedString("黑板 key"),
  content: requiredTrimmedString("黑板内容"),
  title: optString("title"),
  authorBotId: optString("authorBotId"),
  ownerLeaderBotId: z.string({ error: "字段 ownerLeaderBotId 必须是字符串" }).nullable().optional(),
  scopedDirs: optStringArray("scopedDirs"),
});

const AddProjectBodySchema = z.object({
  workingDir: requiredTrimmedString("文件夹路径"),
  name: optString("name"),
  activate: optBoolean("activate"),
  replaceSelection: optBoolean("replaceSelection"),
});

const UpdateProjectSelectionBodySchema = z.object({
  selectedProjectIds: z.array(z.string({ error: "selectedProjectIds 必须是字符串数组" }), {
    error: "selectedProjectIds 必须是字符串数组",
  }),
});

const UpdateProjectBodySchema = z.object({
  name: optString("name"),
  workingDir: optString("workingDir"),
});

const SendMailboxBodySchema = z.object({
  fromBotId: optString("fromBotId"),
  to: requiredTrimmedString("收件方 Bot"),
  body: requiredTrimmedString("邮件正文"),
  kind: nullishToUndefined(MailboxMessageKindSchema),
  deliveryMode: nullishToUndefined(
    z.enum(["wakeup", "passive"] as const, {
      error: "deliveryMode 仅支持 wakeup 或 passive",
    }),
  ),
  subject: optString("subject"),
  taskId: optString("taskId"),
  guidedDirs: optStringArray("guidedDirs"),
  autoWake: optBoolean("autoWake"),
});

const ReadMailboxBodySchema = z.object({
  messageIds: optStringArray("messageIds"),
});

const CollaborateBodySchema = z.object({
  toBotId: requiredTrimmedString("目标 Bot ID"),
  goal: requiredTrimmedString("协同目标"),
  mode: nullishToUndefined(
    z.enum(["consult", "delegate_edit"] as const, {
      error: "不支持的协同模式（仅支持 consult 或 delegate_edit）",
    }),
  ),
  scopedDirs: optStringArray("scopedDirs"),
  acceptance: optString("acceptance"),
});

const BotMessageImageInputRefSchema = z.object({
  fileName: requiredTrimmedString("images[].fileName"),
  name: optString("images[].name"),
});

const OptionalImagesArraySchema = nullishToUndefined(
  z
    .array(BotMessageImageInputRefSchema, { error: "字段 images 必须是图片引用数组" })
    .max(MAX_IMAGES_PER_MESSAGE, `单条消息最多附带 ${MAX_IMAGES_PER_MESSAGE} 张图片`),
);

const UploadBotMediaJsonBodySchema = z.object({
  dataUrl: requiredTrimmedString("dataUrl"),
  name: optString("name"),
});

const UpdateBotMemorySoulBodySchema = z.object({
  soul: z.string({ error: "字段 soul 必须是字符串" }),
});

const AddBotMemoryFactBodySchema = z.object({
  text: requiredTrimmedString("记忆内容"),
  pinned: optBoolean("pinned"),
});

const UpdateBotMemoryFactBodySchema = z
  .object({
    text: nullishToUndefined(z.string({ error: "字段 text 必须是字符串" })),
    pinned: optBoolean("pinned"),
  })
  .refine((data) => data.text !== undefined || data.pinned !== undefined, {
    message: "至少提供 text 或 pinned 之一",
    path: ["text"],
  });

const AppendBotMemoryJournalBodySchema = z.object({
  entry: requiredTrimmedString("日记内容"),
});

const TriggerBotMemorySleepBodySchema = z.object({
  force: optBoolean("force"),
});

const ResetBotContextBodySchema = z.object({
  mode: nullishToUndefined(
    z.enum(["handoff", "clean"] as const, {
      error: "不支持的重置模式（仅支持 handoff 或 clean）",
    }),
  ),
  note: nullishToUndefined(
    z
      .string({ error: "字段 note 必须是字符串" })
      .max(2000, "note 长度不能超过 2000 字符"),
  ),
});

const CompactBotContextBodySchema = z.object({
  instructions: nullishToUndefined(
    z
      .string({ error: "字段 instructions 必须是字符串" })
      .max(2000, "instructions 长度不能超过 2000 字符"),
  ),
});

const ChatTextBodySchema = z
  .object({
    text: z
      .string({ error: "消息内容必须是字符串" })
      .nullish()
      .transform((v) => (v ?? "").trim()),
    directPolicy: nullishToUndefined(DirectChatPolicySchema),
    images: OptionalImagesArraySchema,
  })
  .refine((data) => data.text.length > 0 || (data.images?.length ?? 0) > 0, {
    message: "消息内容不能为空",
    path: ["text"],
  });

const EnqueueMessageBodySchema = z
  .object({
    text: z
      .string({ error: "消息内容必须是字符串" })
      .nullish()
      .transform((v) => (v ?? "").trim()),
    deliveryMode: nullishToUndefined(
      z.enum(["queue", "steer"] as const, {
        error: "不支持的投递模式（仅支持 queue 或 steer）",
      }),
    ),
    directPolicy: nullishToUndefined(DirectChatPolicySchema),
    images: OptionalImagesArraySchema,
  })
  .refine((data) => data.text.length > 0 || (data.images?.length ?? 0) > 0, {
    message: "消息内容不能为空",
    path: ["text"],
  });

const EscalateBodySchema = z
  .object({
    messageId: optString("messageId"),
    subject: nullishToUndefined(
      z
        .string({ error: "字段 subject 必须是字符串" })
        .trim()
        .min(1, "subject 不能为空")
        .max(120, "subject 长度不能超过 120 字符"),
    ),
    summary: nullishToUndefined(
      z
        .string({ error: "字段 summary 必须是字符串" })
        .trim()
        .min(1, "summary 不能为空")
        .max(4000, "summary 长度不能超过 4000 字符"),
    ),
    deliveryMode: nullishToUndefined(
      z.enum(["wakeup", "passive"] as const, {
        error: "deliveryMode 仅支持 wakeup 或 passive",
      }),
    ),
  })
  .refine((data) => Boolean(data.messageId?.trim() || data.summary?.trim()), {
    message: "messageId 与 summary 至少填写一个",
    path: ["summary"],
  });

const BindDingTalkBodySchema = z.object({
  clientId: requiredTrimmedString("钉钉 Client ID"),
  clientSecret: requiredTrimmedString("钉钉 Client Secret"),
  robotCode: optString("robotCode"),
  allowlist: optStringArray("allowlist"),
});

const BindFeishuBodySchema = z.object({
  appId: requiredTrimmedString("飞书 App ID"),
  appSecret: requiredTrimmedString("飞书 App Secret"),
  domain: nullishToUndefined(
    z.enum(["feishu", "lark"] as const, { error: "不支持的飞书域名（仅支持 feishu 或 lark）" }),
  ),
  allowlist: optStringArray("allowlist"),
});

const UpdateAllowlistBodySchema = z.object({
  allowlist: optStringArray("allowlist"),
});

function browseDirectories(rawPath?: string | null): {
  currentPath: string;
  parentPath: string | null;
  dirs: Array<{ name: string; path: string; isGitRepo: boolean }>;
} {
  const home = os.homedir();
  const trimmed = (rawPath ?? "").trim();
  const expanded =
    !trimmed || trimmed === "~"
      ? home
      : trimmed.startsWith("~/")
        ? path.join(home, trimmed.slice(2))
        : path.resolve(trimmed);
  const currentPath = fs.existsSync(expanded) && fs.statSync(expanded).isDirectory() ? expanded : home;
  const parsedParent = path.dirname(currentPath);
  const parentPath = parsedParent && parsedParent !== currentPath ? parsedParent : null;

  const dirs: Array<{ name: string; path: string; isGitRepo: boolean }> = [];
  try {
    for (const entry of fs.readdirSync(currentPath, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".")) continue;
      if (entry.name === "node_modules" || entry.name === "Library" || entry.name === "Applications") continue;
      const full = path.join(currentPath, entry.name);
      let isGitRepo = false;
      try {
        isGitRepo = fs.existsSync(path.join(full, ".git"));
      } catch {
        // ignore
      }
      dirs.push({ name: entry.name, path: full, isGitRepo });
    }
  } catch {
    // permission denied -> return empty list cleanly
  }

  dirs.sort((a, b) => {
    if (a.isGitRepo !== b.isGitRepo) return a.isGitRepo ? -1 : 1;
    return a.name.localeCompare(b.name, "zh-CN");
  });

  return { currentPath, parentPath, dirs };
}

export async function handleBotRoutes(
  req: Request,
  routePath: string,
  manager: BotRuntimeManager = getBotManager(),
  requestId: string = resolveRequestId(req),
): Promise<Response | null> {
  if (
    routePath !== "/bots" &&
    !routePath.startsWith("/bots/") &&
    routePath !== "/swarm/recruit" &&
    routePath !== "/swarm/tasks"
  ) {
    return null;
  }

  try {
    // GET /bots(?workspaceId=...)
    if (req.method === "GET" && routePath === "/bots") {
      const url = new URL(req.url);
      const workspaceId = url.searchParams.get("workspaceId")?.trim() || undefined;
      return apiOk(requestId, {
        bots: manager.listBotViews(workspaceId),
        workspaces: manager.listWorkspaceSummaries(),
      });
    }

    // POST /bots
    if (req.method === "POST" && routePath === "/bots") {
      const draft: BotDraftInput = await parseBodyWithSchema(req, CreateBotBodySchema);
      const view = await manager.createBot(draft);
      return apiOk(requestId, { bot: view }, { status: 201 });
    }

    // GET /bots/org-chart(?workspaceId=...)
    if (req.method === "GET" && routePath === "/bots/org-chart") {
      const url = new URL(req.url);
      const workspaceId = url.searchParams.get("workspaceId")?.trim() || undefined;
      return apiOk(requestId, manager.getOrgChart(workspaceId));
    }

    // POST /bots/recruit & POST /swarm/recruit (Three-Tier Swarm staff recruitment, local or edge node)
    if (req.method === "POST" && (routePath === "/bots/recruit" || routePath === "/swarm/recruit")) {
      const body = await parseBodyWithSchema(req, RecruitBotBodySchema);
      const recruited = await manager.recruitAgentStaff(body.callerBotId ?? "human", {
        workspaceId: body.workspaceId,
        name: body.name,
        tier: body.tier,
        roleTitle: body.roleTitle,
        description: body.description,
        reportsTo: body.reportsTo,
        framework: body.framework,
        frameworkConfig: body.frameworkConfig,
        guidedDirs: body.guidedDirs,
        nodeKey: body.nodeKey,
        command: body.command,
        args: body.args,
        model: body.model,
      });
      return apiOk(requestId, { bot: recruited }, { status: 201 });
    }

    // Shared Swarm Task Board routes: /bots/tasks... (and /swarm/tasks alias)
    if (
      routePath === "/bots/tasks" ||
      routePath.startsWith("/bots/tasks/") ||
      routePath === "/swarm/tasks"
    ) {
      if (req.method === "GET" && (routePath === "/bots/tasks" || routePath === "/swarm/tasks")) {
        const url = new URL(req.url);
        const workspaceId = url.searchParams.get("workspaceId")?.trim() || undefined;
        const assigneeBotId = url.searchParams.get("assigneeBotId")?.trim() || undefined;
        const statusRaw = url.searchParams.get("status")?.trim() || undefined;
        const status =
          statusRaw && VALID_TASK_STATUSES.has(statusRaw as SwarmTaskStatus)
            ? (statusRaw as SwarmTaskStatus)
            : undefined;
        return apiOk(requestId, {
          tasks: manager.store.listSwarmTasks({ workspaceId, assigneeBotId, status }),
        });
      }
      if (req.method === "POST" && (routePath === "/bots/tasks" || routePath === "/swarm/tasks")) {
        const body = await parseBodyWithSchema(req, CreateTaskBodySchema);
        const created = await manager.createTeamTaskAsync(body.callerBotId ?? "human", {
          workspaceId: body.workspaceId,
          title: body.title,
          description: body.description,
          acceptance: body.acceptance,
          tableRef: body.tableRef,
          assignee: body.assignee,
          parentTaskId: body.parentTaskId,
          blockedBy: body.blockedBy,
          guidedDirs: body.guidedDirs,
          notifyAssignee: body.notifyAssignee,
          isolation: body.isolation,
          branchName: body.branchName,
          baseBranch: body.baseBranch,
        });
        return apiOk(requestId, created, { status: 201 });
      }
      if (req.method === "PATCH" && routePath.startsWith("/bots/tasks/")) {
        const taskId = decodeURIComponent(routePath.slice("/bots/tasks/".length));
        const body = await parseBodyWithSchema(req, UpdateTaskBodySchema);
        const task = manager.updateTeamTask(taskId, {
          status: body.status,
          resultSummary: body.resultSummary,
          acceptance: body.acceptance,
          blockedBy: body.blockedBy,
          guidedDirs: body.guidedDirs,
        });
        return apiOk(requestId, { task });
      }
    }

    // GET /bots/fs/browse?path=<dir>
    if (req.method === "GET" && routePath === "/bots/fs/browse") {
      const url = new URL(req.url);
      const listing = browseDirectories(url.searchParams.get("path"));
      return apiOk(requestId, listing);
    }

    // Shared single-sandbox Blackboard routes: /bots/blackboard...
    if (routePath === "/bots/blackboard" || routePath.startsWith("/bots/blackboard/")) {
      if (req.method === "GET" && routePath === "/bots/blackboard") {
        const url = new URL(req.url);
        const workspaceId = url.searchParams.get("workspaceId")?.trim() || undefined;
        return apiOk(requestId, {
          entries: manager.store.listBlackboardEntries(workspaceId),
          writeLeases: manager.getLockedWriteDirs(),
        });
      }
      if (req.method === "PUT" && routePath === "/bots/blackboard") {
        const body = await parseBodyWithSchema(req, UpsertBlackboardBodySchema);
        const authorBotId = body.authorBotId ?? "dashboard";
        const authorBot = manager.store.getBot(authorBotId);
        const entry = manager.upsertBlackboardEntryForCaller({
          workspaceId: body.workspaceId ?? authorBot?.workspaceId,
          key: body.key,
          title: body.title,
          content: body.content,
          callerBotId: authorBotId,
          callerBotName: authorBot?.name ?? "控制台",
          scopedDirs: body.scopedDirs,
          ownerLeaderBotId: body.ownerLeaderBotId,
          isAdminOverride: true,
        });
        return apiOk(requestId, { entry });
      }
      if (req.method === "DELETE" && routePath.startsWith("/bots/blackboard/")) {
        const url = new URL(req.url);
        const workspaceId = url.searchParams.get("workspaceId")?.trim() || undefined;
        const rawKey = decodeURIComponent(routePath.slice("/bots/blackboard/".length));
        const deleted = manager.store.deleteBlackboardEntry(rawKey, workspaceId);
        if (!deleted) throw AppError.notFound("BLACKBOARD_ENTRY_NOT_FOUND", `黑板条目不存在: ${rawKey}`);
        return apiOk(requestId, { deleted: true, key: rawKey });
      }
    }

    const segments = routePath.split("/").filter(Boolean); // ["bots", botId, ...]
    const botId = segments[1];
    if (!botId) {
      throw AppError.badRequest("缺少 botId", "VALIDATION_ERROR", { field: "botId" });
    }

    // GET /bots/:botId
    if (req.method === "GET" && segments.length === 2) {
      const view = manager.getBotView(botId);
      if (!view) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
      return apiOk(requestId, { bot: view });
    }

    // PATCH /bots/:botId
    if (req.method === "PATCH" && segments.length === 2) {
      const parsed = await parseBodyWithSchema(req, UpdateBotBodySchema);
      const patch: Partial<BotDraftInput> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (v !== undefined) {
          (patch as Record<string, unknown>)[k] = v;
        }
      }
      const view = await manager.updateBot(botId, patch);
      return apiOk(requestId, { bot: view });
    }

    // DELETE /bots/:botId(?deleteRemote=true|false)
    if (req.method === "DELETE" && segments.length === 2) {
      const url = new URL(req.url);
      const deleteRemoteRaw = url.searchParams.get("deleteRemote")?.trim().toLowerCase();
      const deleteRemote = deleteRemoteRaw === "true" || deleteRemoteRaw === "1";
      const deleted = await manager.deleteBot(botId, { deleteRemote });
      if (!deleted) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
      return apiOk(requestId, { deleted: true, botId });
    }

    // POST /bots/:botId/start | stop
    if (req.method === "POST" && segments.length === 3 && segments[2] === "start") {
      const view = await manager.startBot(botId);
      return apiOk(requestId, { bot: view });
    }
    if (req.method === "POST" && segments.length === 3 && segments[2] === "stop") {
      const view = await manager.stopBot(botId, true);
      if (!view) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
      return apiOk(requestId, { bot: view });
    }

    // GET /bots/:botId/messages
    if (req.method === "GET" && segments.length === 3 && segments[2] === "messages") {
      if (!manager.getBotView(botId)) {
        throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
      }
      const url = new URL(req.url);
      const limit = Number.parseInt(url.searchParams.get("limit") ?? "200", 10);
      const projectId = url.searchParams.get("projectId") || undefined;
      const messages = manager.store.listMessages(botId, Number.isFinite(limit) ? limit : 200, projectId);
      return apiOk(requestId, { messages });
    }

    // GET /bots/:botId/logs
    if (req.method === "GET" && segments.length === 3 && segments[2] === "logs") {
      if (!manager.getBotView(botId)) {
        throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
      }
      const url = new URL(req.url);
      const level = parseLogLevelParam(url.searchParams.get("level"));
      const moduleName = url.searchParams.get("module")?.trim() || undefined;
      const limitRaw = Number.parseInt(url.searchParams.get("limit") ?? "100", 10);
      const logs = queryRecentLogs({
        botId,
        level,
        module: moduleName,
        limit: Number.isFinite(limitRaw) ? limitRaw : 100,
      });
      return apiOk(requestId, { logs });
    }

    // Per-Bot Multi-Folder Workspace Scope routes: /bots/:botId/projects...
    if (segments[2] === "projects") {
      if (!manager.getBotView(botId)) {
        throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
      }
      if (req.method === "GET" && segments.length === 3) {
        const state = manager.store.getProjectsState(botId);
        return apiOk(requestId, {
          ...state,
          selectedDirs: manager.store.getSelectedDirs(botId),
        });
      }
      if (req.method === "POST" && segments.length === 3) {
        const body = await parseBodyWithSchema(req, AddProjectBodySchema);
        const view = await manager.addProject(botId, {
          name: body.name,
          workingDir: body.workingDir,
          activate: body.activate === true,
          replaceSelection: body.replaceSelection === true,
        });
        return apiOk(requestId, { bot: view }, { status: 201 });
      }
      if (req.method === "PUT" && segments.length === 4 && segments[3] === "selection") {
        const body = await parseBodyWithSchema(req, UpdateProjectSelectionBodySchema);
        const view = await manager.setSelectedProjects(botId, body.selectedProjectIds);
        return apiOk(requestId, { bot: view });
      }
      const projectId = segments[3];
      if (!projectId) {
        throw AppError.badRequest("缺少 projectId", "VALIDATION_ERROR", { field: "projectId" });
      }
      if (req.method === "PATCH" && segments.length === 4) {
        const body = await parseBodyWithSchema(req, UpdateProjectBodySchema);
        const view = await manager.updateProject(botId, projectId, {
          name: body.name,
          workingDir: body.workingDir,
        });
        return apiOk(requestId, { bot: view });
      }
      if (req.method === "DELETE" && segments.length === 4) {
        const view = await manager.deleteProject(botId, projectId);
        return apiOk(requestId, { bot: view });
      }
      if (req.method === "POST" && segments.length === 5 && segments[4] === "activate") {
        const view = await manager.switchProject(botId, projectId);
        return apiOk(requestId, { bot: view });
      }
    }

    // Per-Bot Async Mailbox routes: /bots/:botId/mailbox...
    if (segments[2] === "mailbox") {
      if (!manager.getBotView(botId)) {
        throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
      }
      if (req.method === "GET" && segments.length === 3) {
        const url = new URL(req.url);
        const statusParam = url.searchParams.get("status");
        const status: "unread" | "read" | "all" =
          statusParam === "unread" || statusParam === "read" ? statusParam : "all";
        const limitRaw = Number.parseInt(url.searchParams.get("limit") ?? "50", 10);
        const messages = manager.store.listMailboxMessages(botId, {
          status,
          limit: Number.isFinite(limitRaw) ? limitRaw : 50,
        });
        return apiOk(requestId, {
          unreadCount: manager.store.countUnreadMailbox(botId),
          messages,
        });
      }
      if (req.method === "POST" && segments.length === 4 && segments[3] === "send") {
        const body = await parseBodyWithSchema(req, SendMailboxBodySchema);
        const result = manager.sendMailboxMessage({
          fromBotId: body.fromBotId ?? botId,
          to: body.to,
          kind: body.kind ?? "notice",
          deliveryMode: body.deliveryMode,
          subject: body.subject,
          body: body.body,
          taskId: body.taskId,
          guidedDirs: body.guidedDirs,
          autoWake: body.autoWake,
        });
        return apiOk(requestId, result, { status: 201 });
      }
      if (req.method === "POST" && segments.length === 4 && segments[3] === "read") {
        const body = await parseBodyWithSchema(req, ReadMailboxBodySchema);
        const consumed = manager.store.consumeUnreadMailbox(botId, body.messageIds);
        return apiOk(requestId, {
          markedCount: consumed.length,
          unreadCount: manager.store.countUnreadMailbox(botId),
        });
      }
    }

    // POST /bots/:botId/collaborate (Structured single-sandbox peer Bot collaboration)
    if (req.method === "POST" && segments.length === 3 && segments[2] === "collaborate") {
      const body = await parseBodyWithSchema(req, CollaborateBodySchema);
      const collaboration = await manager.collaborateWithBot({
        fromBotId: botId,
        toBotId: body.toBotId,
        mode: body.mode ?? "consult",
        goal: body.goal,
        scopedDirs: body.scopedDirs,
        acceptance: body.acceptance,
      });
      return apiOk(requestId, { collaboration });
    }

    // POST /bots/:botId/interrupt
    if (req.method === "POST" && segments.length === 3 && segments[2] === "interrupt") {
      if (!manager.getBotView(botId)) {
        throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
      }
      const interrupted = await manager.interruptBot(botId);
      return apiOk(requestId, { interrupted });
    }

    // POST /bots/:botId/escalate (deterministic escalation to superior)
    if (req.method === "POST" && segments.length === 3 && segments[2] === "escalate") {
      const body = await parseBodyWithSchema(req, EscalateBodySchema);
      const result = manager.escalateToSuperior(botId, {
        messageId: body.messageId,
        subject: body.subject,
        summary: body.summary,
        deliveryMode: body.deliveryMode,
      });
      return apiOk(requestId, result, { status: 201 });
    }

    // Per-Bot Context Reset / Compact & Handoffs routes (HUB-12)
    if (segments[2] === "context") {
      if (!manager.store.getBot(botId)) {
        throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
      }
      if (req.method === "POST" && segments.length === 4 && segments[3] === "new") {
        let mode: "handoff" | "clean" | undefined;
        let note: string | undefined;
        const contentLength = req.headers.get("content-length");
        const contentType = (req.headers.get("content-type") ?? "").toLowerCase();
        if (contentType.includes("application/json") || (contentLength && Number(contentLength) > 0)) {
          const rawText = await req.text();
          if (rawText.trim()) {
            const parsed = await parseBodyWithSchema(
              new Request(req.url, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: rawText,
              }),
              ResetBotContextBodySchema,
            );
            mode = parsed.mode;
            note = parsed.note;
          }
        }
        const result = await manager.resetBotContext(botId, { mode, note });
        return apiOk(requestId, result);
      }
      if (req.method === "POST" && segments.length === 4 && segments[3] === "compact") {
        let instructions: string | undefined;
        const contentLength = req.headers.get("content-length");
        const contentType = (req.headers.get("content-type") ?? "").toLowerCase();
        if (contentType.includes("application/json") || (contentLength && Number(contentLength) > 0)) {
          const rawText = await req.text();
          if (rawText.trim()) {
            const parsed = await parseBodyWithSchema(
              new Request(req.url, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: rawText,
              }),
              CompactBotContextBodySchema,
            );
            instructions = parsed.instructions;
          }
        }
        const result = await manager.compactBotContext(botId, { instructions });
        return apiOk(requestId, result);
      }
    }

    if (segments[2] === "handoffs") {
      if (!manager.store.getBot(botId)) {
        throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
      }
      if (req.method === "GET" && segments.length === 3) {
        const url = new URL(req.url);
        const limitRaw = Number.parseInt(url.searchParams.get("limit") ?? "20", 10);
        const list = manager.listBotHandoffs(botId, Number.isFinite(limitRaw) ? limitRaw : 20);
        return apiOk(requestId, list);
      }
      if (req.method === "GET" && segments.length === 4 && segments[3]) {
        const handoffId = decodeURIComponent(segments[3]);
        const handoff = manager.getBotHandoff(botId, handoffId);
        return apiOk(requestId, { handoff });
      }
    }

    // Per-Bot Bionic Memory routes: /bots/:botId/memory...
    if (segments[2] === "memory") {
      if (!manager.store.getBot(botId)) {
        throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
      }

      // 1. GET /bots/:botId/memory
      if (req.method === "GET" && segments.length === 3) {
        return apiOk(requestId, manager.getBotMemorySnapshot(botId));
      }

      // 2. PUT /bots/:botId/memory/soul
      if (req.method === "PUT" && segments.length === 4 && segments[3] === "soul") {
        const body = await parseBodyWithSchema(req, UpdateBotMemorySoulBodySchema);
        const snapshot = manager.updateBotMemorySoul(botId, body.soul, "user");
        return apiOk(requestId, { snapshot });
      }

      // 3-6. /bots/:botId/memory/facts...
      if (segments[3] === "facts") {
        if (req.method === "POST" && segments.length === 4) {
          const body = await parseBodyWithSchema(req, AddBotMemoryFactBodySchema);
          const result = manager.rememberBotMemoryFact(botId, {
            text: body.text,
            pinned: body.pinned,
            actor: "user",
          });
          return apiOk(requestId, result, { status: 201 });
        }
        const factId = segments[4] ? decodeURIComponent(segments[4]) : "";
        if (!factId) {
          throw AppError.badRequest("缺少 factId", "VALIDATION_ERROR", { field: "factId" });
        }
        if (req.method === "PATCH" && segments.length === 5) {
          const body = await parseBodyWithSchema(req, UpdateBotMemoryFactBodySchema);
          const result = manager.updateBotMemoryFact(botId, factId, {
            text: body.text,
            pinned: body.pinned,
          });
          return apiOk(requestId, result);
        }
        if (req.method === "DELETE" && segments.length === 5) {
          const url = new URL(req.url);
          const permanent = url.searchParams.get("permanent") === "true";
          const snapshot = manager.deleteBotMemoryFact(botId, factId, {
            permanent,
            actor: "user",
          });
          return apiOk(requestId, { snapshot });
        }
        if (req.method === "POST" && segments.length === 6 && segments[5] === "revive") {
          const result = manager.reviveBotMemoryFact(botId, factId, "user");
          return apiOk(requestId, result);
        }
      }

      // 7. POST /bots/:botId/memory/journal
      if (req.method === "POST" && segments.length === 4 && segments[3] === "journal") {
        const body = await parseBodyWithSchema(req, AppendBotMemoryJournalBodySchema);
        const result = manager.appendBotMemoryJournal(botId, body.entry, "user");
        return apiOk(requestId, result, { status: 201 });
      }

      // 8. POST /bots/:botId/memory/sleep
      if (req.method === "POST" && segments.length === 4 && segments[3] === "sleep") {
        if (manager.isHubLocked()) {
          throw AppError.locked("Hub 当前处于紧急锁定状态，禁止执行记忆睡眠整理");
        }
        let force = true;
        const contentLength = req.headers.get("content-length");
        const contentType = (req.headers.get("content-type") ?? "").toLowerCase();
        if (contentType.includes("application/json") || (contentLength && Number(contentLength) > 0)) {
          const rawText = await req.text();
          if (rawText.trim()) {
            const parsed = await parseBodyWithSchema(
              new Request(req.url, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: rawText,
              }),
              TriggerBotMemorySleepBodySchema,
            );
            if (parsed.force !== undefined) force = parsed.force;
          }
        }
        const report = await manager.runBotMemorySleep(botId, { force });
        const snapshot = manager.getBotMemorySnapshot(botId);
        return apiOk(requestId, { report, snapshot });
      }

      // 9. POST /bots/:botId/memory/history/:historyId/undo
      if (
        req.method === "POST" &&
        segments.length === 6 &&
        segments[3] === "history" &&
        segments[4] &&
        segments[5] === "undo"
      ) {
        const historyId = decodeURIComponent(segments[4]);
        const result = manager.undoBotMemoryHistory(botId, historyId);
        return apiOk(requestId, result);
      }
    }

    // Per-Bot Chat Media routes: POST /bots/:botId/media & GET /bots/:botId/media/:fileName
    if (segments[2] === "media") {
      if (!manager.store.getBot(botId)) {
        throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
      }
      if (req.method === "POST" && segments.length === 3) {
        const contentType = (req.headers.get("content-type") ?? "").toLowerCase();
        let bytes: Uint8Array;
        let originalName: string | undefined;
        let declaredMime: string | undefined;

        if (contentType.includes("multipart/form-data")) {
          let formData: FormData;
          try {
            formData = await req.formData();
          } catch {
            throw AppError.badRequest("multipart/form-data 表单解析失败", "VALIDATION_ERROR", {
              field: "file",
            });
          }
          const rawFile = formData.get("file");
          if (!(rawFile instanceof Blob)) {
            throw AppError.badRequest("缺少上传图片字段 file", "VALIDATION_ERROR", { field: "file" });
          }
          if (rawFile.size <= 0) {
            throw AppError.badRequest("图片内容不能为空", "VALIDATION_ERROR", { field: "file" });
          }
          if (rawFile.size > MAX_CHAT_IMAGE_BYTES) {
            throw AppError.badRequest("图片大小超过上限 8MB", "VALIDATION_ERROR", { field: "file" });
          }
          bytes = new Uint8Array(await rawFile.arrayBuffer());
          originalName = rawFile instanceof File ? rawFile.name : undefined;
          declaredMime = rawFile.type || undefined;
        } else if (contentType.includes("application/json") || contentType === "") {
          const body = await parseBodyWithSchema(req, UploadBotMediaJsonBodySchema);
          const parsedDataUrl = parseImageDataUrl(body.dataUrl);
          bytes = parsedDataUrl.bytes;
          declaredMime = parsedDataUrl.declaredMime;
          originalName = body.name;
        } else {
          throw AppError.badRequest(
            "不支持的媒体上传 Content-Type（仅支持 multipart/form-data 或 application/json）",
            "VALIDATION_ERROR",
          );
        }

        const image = await manager.saveBotMedia(botId, {
          bytes,
          originalName,
          declaredMime,
        });
        return apiOk(requestId, { image }, { status: 201 });
      }

      if (req.method === "GET" && segments.length === 4 && segments[3]) {
        let decodedFileName: string;
        try {
          decodedFileName = decodeURIComponent(segments[3]);
        } catch {
          throw AppError.badRequest("非法的图片文件名编码", "VALIDATION_ERROR", { field: "fileName" });
        }
        const resolved = await manager.resolveBotMedia(botId, decodedFileName);
        return new Response(Bun.file(resolved.filePath), {
          status: 200,
          headers: {
            "Content-Type": resolved.mimeType,
            "Content-Length": String(resolved.sizeBytes),
            "Cache-Control": "private, max-age=86400",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'",
            "X-Request-Id": requestId,
          },
        });
      }
    }

    // Per-Bot Follow-up Message Queue routes: /bots/:botId/queue...
    if (segments[2] === "queue") {
      if (!manager.getBotView(botId)) {
        throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
      }
      if (req.method === "GET" && segments.length === 3) {
        return apiOk(requestId, manager.getBotQueueState(botId));
      }
      if (req.method === "POST" && segments.length === 3) {
        const body = await parseBodyWithSchema(req, EnqueueMessageBodySchema);
        const resolvedImages = body.images?.length
          ? await manager.resolveBotMessageImages(botId, body.images)
          : undefined;
        const publicImages = resolvedImages ? stripImageFilePaths(resolvedImages) : undefined;
        const result = manager.enqueueDashboardMessage(
          botId,
          body.text,
          body.deliveryMode ?? "queue",
          "dashboard-user",
          body.directPolicy,
          publicImages,
        );
        return apiOk(requestId, { ...result, ...manager.getBotQueueState(botId) }, { status: 201 });
      }
      if (req.method === "DELETE" && segments.length === 3) {
        return apiOk(requestId, manager.clearQueuedMessages(botId));
      }
      if (req.method === "POST" && segments.length === 4 && segments[3] === "resume") {
        return apiOk(requestId, manager.resumeQueuedMessages(botId));
      }
      if (req.method === "DELETE" && segments.length === 4 && segments[3]) {
        return apiOk(requestId, manager.cancelQueuedMessage(botId, segments[3]));
      }
      if (req.method === "POST" && segments.length === 5 && segments[3] && segments[4] === "send-now") {
        return apiOk(requestId, await manager.sendQueuedMessageNow(botId, segments[3]));
      }
    }

    // POST /bots/:botId/chat/stream (SSE streaming for Web console)
    if (req.method === "POST" && segments.length === 4 && segments[2] === "chat" && segments[3] === "stream") {
      const { text, directPolicy, images } = await parseBodyWithSchema(req, ChatTextBodySchema);
      if (!manager.getBotView(botId)) {
        throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
      }
      const resolvedImages = images?.length
        ? await manager.resolveBotMessageImages(botId, images)
        : undefined;

      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let closed = false;
          const send = (payload: Record<string, unknown>) => {
            if (closed) return;
            try {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
            } catch {
              closed = true;
            }
          };
          const close = () => {
            if (closed) return;
            closed = true;
            try {
              controller.close();
            } catch {
              // already closed
            }
          };

          send({ type: "start", botId, requestId });
          const dispatchOpts =
            directPolicy || resolvedImages
              ? {
                  ...(directPolicy ? { directPolicy } : {}),
                  ...(resolvedImages ? { images: resolvedImages } : {}),
                }
              : undefined;
          void manager
            .dispatchPrompt(
              botId,
              text,
              "dashboard",
              "dashboard-user",
              (ev) => {
                send(ev as unknown as Record<string, unknown>);
              },
              undefined,
              dispatchOpts,
            )
            .then(() => {
              close();
            })
            .catch((err) => {
              send({ type: "error", code: "BOT_ERROR", message: err instanceof Error ? err.message : String(err) });
              close();
            });
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Request-Id": requestId,
        },
      });
    }

    // POST /bots/:botId/test-message
    if (req.method === "POST" && segments.length === 3 && segments[2] === "test-message") {
      const { text, directPolicy, images } = await parseBodyWithSchema(req, ChatTextBodySchema);
      const resolvedImages = images?.length
        ? await manager.resolveBotMessageImages(botId, images)
        : undefined;
      const dispatchOpts =
        directPolicy || resolvedImages
          ? {
              ...(directPolicy ? { directPolicy } : {}),
              ...(resolvedImages ? { images: resolvedImages } : {}),
            }
          : undefined;
      let res;
      try {
        res = await manager.dispatchPrompt(
          botId,
          text,
          "dashboard",
          "dashboard-user",
          undefined,
          undefined,
          dispatchOpts,
        );
      } catch (err) {
        if (err instanceof AppError) throw err;
        throw new AppError(502, "ADAPTER_ERROR", err instanceof Error ? err.message : String(err));
      }
      return apiOk(requestId, {
        reply: res.finalText,
        sessionId: res.sessionId,
        stopReason: res.stopReason,
      });
    }

    // Channel sub-routes: /bots/:botId/channels/:type/...
    if (segments[2] === "channels" && segments[3]) {
      const channelType = segments[3] as BotChannelType;
      if (!VALID_CHANNEL_TYPES.has(channelType)) {
        throw AppError.badRequest(`不支持的渠道类型: ${segments[3]}`, "CHANNEL_NOT_SUPPORTED", {
          channel: segments[3],
        });
      }

      // POST /bots/:botId/channels/wechat/qr
      if (req.method === "POST" && channelType === "wechat" && segments[4] === "qr" && segments.length === 5) {
        const session = await manager.startWechatQr(botId);
        return apiOk(requestId, {
          qrSessionId: session.qrSessionId,
          qrUrl: session.qrUrl,
          expiresAt: session.expiresAt,
        });
      }

      // GET /bots/:botId/channels/wechat/qr/:qrSessionId
      if (req.method === "GET" && channelType === "wechat" && segments[4] === "qr" && segments[5]) {
        const result = await manager.pollWechatQr(botId, segments[5]);
        return apiOk(requestId, { ...result, bot: manager.getBotView(botId) });
      }

      // POST /bots/:botId/channels/devtailor/pair-code
      if (req.method === "POST" && channelType === "devtailor" && segments[4] === "pair-code") {
        const port = resolveDevTailorPort();
        const entry = manager.generateDevTailorPairCode(botId, port);
        return apiOk(requestId, {
          code: entry.code,
          connectCode: entry.connectCode,
          host: entry.host,
          port: entry.port,
          expiresAt: entry.expiresAt,
        });
      }

      // DELETE /bots/:botId/channels/devtailor/tokens/:tokenId
      if (req.method === "DELETE" && channelType === "devtailor" && segments[4] === "tokens" && segments[5]) {
        if (!manager.getBotView(botId)) {
          throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
        }
        const revoked = manager.store.revokeDevTailorToken(botId, segments[5]);
        if (!revoked) throw AppError.notFound("TOKEN_NOT_FOUND", `设备凭证不存在: ${segments[5]}`);
        return apiOk(requestId, { bot: manager.getBotView(botId) });
      }

      // POST /bots/:botId/channels/dingtalk/bind
      if (req.method === "POST" && channelType === "dingtalk" && segments[4] === "bind") {
        const body = await parseBodyWithSchema(req, BindDingTalkBodySchema);
        const view = await manager.bindDingTalkChannel(botId, body);
        return apiOk(requestId, { bot: view });
      }

      // POST /bots/:botId/channels/feishu/bind
      if (req.method === "POST" && channelType === "feishu" && segments[4] === "bind") {
        const body = await parseBodyWithSchema(req, BindFeishuBodySchema);
        const view = await manager.bindFeishuChannel(botId, body);
        return apiOk(requestId, { bot: view });
      }

      // PUT /bots/:botId/channels/:type/allowlist
      if (
        req.method === "PUT" &&
        (channelType === "wechat" || channelType === "dingtalk" || channelType === "feishu") &&
        segments[4] === "allowlist"
      ) {
        const body = await parseBodyWithSchema(req, UpdateAllowlistBodySchema);
        const view = manager.updateChannelAllowlist(botId, channelType, body.allowlist ?? []);
        return apiOk(requestId, { bot: view });
      }

      // DELETE /bots/:botId/channels/:type
      if (req.method === "DELETE" && segments.length === 4) {
        const view = await manager.unbindChannel(botId, channelType);
        return apiOk(requestId, { bot: view });
      }
    }

    return apiError(requestId, 404, "ROUTE_NOT_FOUND", `未找到路由: ${req.method} ${routePath}`);
  } catch (err) {
    return apiErrorFromUnknown(requestId, err);
  }
}

// ── Multiplexed & Per-Bot WebSocket Handlers (`/ws`, `/ws?bot=<botId>`) ────

export const MAX_BOT_WS_BUFFERED_BYTES = 2 * 1024 * 1024;

const botsWsLogger = createLogger({ module: "bots" });
const activeBotSockets = new Set<ServerWebSocket<WsBotSocketData>>();

export function matchesWorkspaceEventFilter(ev: HubGlobalEvent, filterWorkspaceId?: string): boolean {
  if (!filterWorkspaceId) return true;
  if (ev.type === "connected" || ev.type === "edge_node_updated" || ev.type === "mcp_servers_updated") {
    return true;
  }
  if ((ev.type === "todo_updated" || ev.type === "timer_updated") && ev.scope === "personal") {
    return true;
  }
  return ev.workspaceId === filterWorkspaceId;
}

function unsubscribeBotOnly(ws: ServerWebSocket<WsBotSocketData>): void {
  if (ws.data?.unsubscribeBot) {
    try {
      ws.data.unsubscribeBot();
    } catch {
      // ignore unsubscribe error
    }
    ws.data.unsubscribeBot = undefined;
  }
}

function unsubscribeWorkspaceOnly(ws: ServerWebSocket<WsBotSocketData>): void {
  if (ws.data?.unsubscribeWorkspace) {
    try {
      ws.data.unsubscribeWorkspace();
    } catch {
      // ignore unsubscribe error
    }
    ws.data.unsubscribeWorkspace = undefined;
  }
}

function unsubscribeNodeBotOnly(ws: ServerWebSocket<WsBotSocketData>): void {
  if (ws.data?.unsubscribeNodeBot) {
    try {
      ws.data.unsubscribeNodeBot();
    } catch {
      // ignore unsubscribe error
    }
    ws.data.unsubscribeNodeBot = undefined;
  }
  if (ws.data) {
    ws.data.nodeBotKey = undefined;
  }
}

function detachBotWs(ws: ServerWebSocket<WsBotSocketData>): void {
  activeBotSockets.delete(ws);
  unsubscribeBotOnly(ws);
  unsubscribeWorkspaceOnly(ws);
  unsubscribeNodeBotOnly(ws);
}

export function safeSendBotWs(
  ws: ServerWebSocket<WsBotSocketData>,
  payload: unknown,
  maxBufferedBytes: number = MAX_BOT_WS_BUFFERED_BYTES,
): boolean {
  const buffered = (ws as { getBufferedAmount?: () => number }).getBufferedAmount?.() ?? 0;
  if (buffered > maxBufferedBytes) {
    botsWsLogger.warn("Bot WebSocket 慢客户端触发背压断流，已踢出连接", {
      botId: ws.data?.botId,
      ...(ws.data?.workspaceId ? { workspaceId: ws.data.workspaceId } : {}),
      bufferedBytes: buffered,
      limitBytes: maxBufferedBytes,
    });
    detachBotWs(ws);
    try {
      ws.close(1008, "slow_consumer");
    } catch {
      // socket already closed
    }
    return false;
  }

  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch {
    detachBotWs(ws);
    return false;
  }
}

export function getActiveBotWebSocketCount(): number {
  return activeBotSockets.size;
}

export function closeAllBotWebSockets(): number {
  const snapshot = Array.from(activeBotSockets);
  for (const ws of snapshot) {
    detachBotWs(ws);
    try {
      ws.close(1001, "server_shutdown");
    } catch {
      // socket already closed
    }
  }
  activeBotSockets.clear();
  return snapshot.length;
}

function bindBotSubscription(
  ws: ServerWebSocket<WsBotSocketData>,
  botId: string,
  manager: BotRuntimeManager,
): boolean {
  unsubscribeBotOnly(ws);
  ws.data.botId = botId;
  const queueState = manager.getBotQueueState(botId);
  const sent = safeSendBotWs(ws, {
    type: "connected",
    botId,
    activeTurn: manager.getActiveTurnSnapshot(botId),
    queuedMessages: queueState.items,
    queuePausedReason: queueState.pausedReason,
    seq: manager.getStreamSeq(botId),
  });
  if (!sent) {
    return false;
  }
  ws.data.unsubscribeBot = manager.subscribeEvents(botId, (ev) => {
    safeSendBotWs(ws, ev);
  });
  return true;
}

function bindWorkspaceSubscription(
  ws: ServerWebSocket<WsBotSocketData>,
  workspaceId: string | undefined,
  manager: BotRuntimeManager,
): boolean {
  unsubscribeWorkspaceOnly(ws);
  ws.data.workspaceId = workspaceId;
  const connectedEvent: HubGlobalEvent = {
    type: "connected",
    ts: manager.now().toISOString(),
    ...(workspaceId ? { workspaceId } : {}),
  };
  const sent = safeSendBotWs(ws, {
    type: "workspace_event",
    event: connectedEvent,
  });
  if (!sent) {
    return false;
  }
  ws.data.unsubscribeWorkspace = manager.subscribeGlobalEvents((ev) => {
    if (!matchesWorkspaceEventFilter(ev, workspaceId)) return;
    safeSendBotWs(ws, {
      type: "workspace_event",
      event: ev,
    });
  });
  return true;
}

export function handleBotWsOpen(
  ws: ServerWebSocket<WsBotSocketData>,
  manager: BotRuntimeManager = getBotManager(),
): void {
  const botId = ws.data?.botId?.trim() || "";
  const workspaceId = ws.data?.workspaceId?.trim() || undefined;
  ws.data.botId = botId;
  ws.data.workspaceId = workspaceId;

  activeBotSockets.add(ws);

  // Legacy single-bot handshake (`/ws?bot=<id>` without workspaceId): 100% backward compatible
  if (botId && !workspaceId) {
    bindBotSubscription(ws, botId, manager);
    return;
  }

  // Multiplex handshake (`/ws`, `/ws?workspaceId=<id>`, or `/ws?workspaceId=<id>&bot=<id>`)
  const ackSent = safeSendBotWs(ws, {
    type: "ws_connected",
    ts: manager.now().toISOString(),
    ...(workspaceId ? { workspaceId } : {}),
  });
  if (!ackSent) {
    return;
  }

  if (workspaceId) {
    if (!bindWorkspaceSubscription(ws, workspaceId, manager)) {
      return;
    }
  }

  if (botId) {
    bindBotSubscription(ws, botId, manager);
  }
}

const BOT_UPLINK_COMMAND_TYPES = new Set([
  "send",
  "interrupt",
  "queue_cancel",
  "queue_clear",
  "queue_resume",
  "queue_send_now",
]);

export function handleBotWsMessage(
  ws: ServerWebSocket<WsBotSocketData>,
  rawMsg: string | Buffer,
  manager: BotRuntimeManager = getBotManager(),
): void {
  let parsed: {
    type?: string;
    botId?: string;
    nodeId?: string;
    workspaceId?: string;
    text?: string;
    deliveryMode?: "queue" | "steer";
    directPolicy?: DirectChatPolicy;
    images?: unknown;
    queueId?: string;
  };
  try {
    const text = typeof rawMsg === "string" ? rawMsg : rawMsg.toString("utf-8");
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    safeSendBotWs(ws, {
      type: "error",
      botId: ws.data?.botId ?? "",
      code: "INVALID_JSON",
      message: "无法解析 WebSocket 消息",
    });
    return;
  }

  if (parsed.type === "ping") {
    safeSendBotWs(ws, { type: "pong" });
    return;
  }

  if (parsed.type === "sub_workspace") {
    const nextWsId =
      typeof parsed.workspaceId === "string" && parsed.workspaceId.trim()
        ? parsed.workspaceId.trim()
        : undefined;
    bindWorkspaceSubscription(ws, nextWsId, manager);
    return;
  }

  if (parsed.type === "unsub_workspace") {
    unsubscribeWorkspaceOnly(ws);
    ws.data.workspaceId = undefined;
    return;
  }

  if (parsed.type === "sub_bot") {
    const nextBotId = typeof parsed.botId === "string" ? parsed.botId.trim() : "";
    if (!nextBotId || !manager.getBotView(nextBotId)) {
      safeSendBotWs(ws, {
        type: "error",
        botId: nextBotId,
        code: "BOT_NOT_FOUND",
        message: `Bot 不存在: ${nextBotId || "(空)"}`,
      });
      return;
    }
    bindBotSubscription(ws, nextBotId, manager);
    return;
  }

  if (parsed.type === "unsub_bot") {
    const reqBotId = typeof parsed.botId === "string" ? parsed.botId.trim() : "";
    if (!reqBotId || reqBotId === ws.data.botId) {
      unsubscribeBotOnly(ws);
      ws.data.botId = "";
    }
    return;
  }

  if (parsed.type === "sub_node_bot") {
    const reqNodeId = typeof parsed.nodeId === "string" ? parsed.nodeId.trim() : "";
    const reqBotId = typeof parsed.botId === "string" ? parsed.botId.trim() : "";
    if (!reqNodeId || !reqBotId) {
      safeSendBotWs(ws, {
        type: "error",
        botId: reqBotId,
        code: "VALIDATION_ERROR",
        message: "sub_node_bot 缺少 nodeId 或 botId",
      });
      return;
    }
    try {
      unsubscribeNodeBotOnly(ws);
      const sub = manager.edgeNodes.subscribeNodeBot(reqNodeId, reqBotId, (event) => {
        safeSendBotWs(ws, {
          type: "node_bot_event",
          nodeId: sub.pairingId,
          botId: reqBotId,
          event,
        });
      });
      ws.data.nodeBotKey = { nodeId: sub.pairingId, botId: reqBotId };
      ws.data.unsubscribeNodeBot = sub.unsubscribe;
      safeSendBotWs(ws, {
        type: "node_bot_event",
        nodeId: sub.pairingId,
        botId: reqBotId,
        event: sub.initialEvent,
      });
    } catch (err) {
      const code = err instanceof AppError ? err.code : "BOT_ERROR";
      const message = err instanceof Error ? err.message : String(err);
      safeSendBotWs(ws, {
        type: "error",
        botId: reqBotId,
        code,
        message,
      });
    }
    return;
  }

  if (parsed.type === "unsub_node_bot") {
    const reqNodeId = typeof parsed.nodeId === "string" ? parsed.nodeId.trim() : "";
    const reqBotId = typeof parsed.botId === "string" ? parsed.botId.trim() : "";
    const current = ws.data.nodeBotKey;
    if (!current) return;
    const resolvedReqPairing = reqNodeId ? manager.edgeNodes.resolveNode(reqNodeId)?.pairingId ?? reqNodeId : "";
    const nodeMatches = !reqNodeId || resolvedReqPairing === current.nodeId || reqNodeId === current.nodeId;
    const botMatches = !reqBotId || reqBotId === current.botId;
    if (nodeMatches && botMatches) {
      unsubscribeNodeBotOnly(ws);
    }
    return;
  }

  if (parsed.type === "node_bot_send") {
    const reqNodeId =
      (typeof parsed.nodeId === "string" ? parsed.nodeId.trim() : "") ||
      ws.data.nodeBotKey?.nodeId ||
      "";
    const reqBotId =
      (typeof parsed.botId === "string" ? parsed.botId.trim() : "") ||
      ws.data.nodeBotKey?.botId ||
      "";
    const text = typeof parsed.text === "string" ? parsed.text.trim() : "";
    if (manager.isHubLocked()) {
      safeSendBotWs(ws, {
        type: "node_bot_event",
        nodeId: reqNodeId,
        botId: reqBotId,
        event: {
          type: "error",
          code: "HUB_LOCKED",
          message: "Hub 当前处于紧急锁定状态，已暂停向边缘节点 Bot 发送消息",
          ts: manager.now().toISOString(),
        },
      });
      return;
    }
    if (!reqNodeId || !reqBotId) {
      safeSendBotWs(ws, {
        type: "error",
        botId: reqBotId,
        code: "VALIDATION_ERROR",
        message: "node_bot_send 缺少 nodeId 或 botId",
      });
      return;
    }
    if (!text) {
      safeSendBotWs(ws, {
        type: "error",
        botId: reqBotId,
        code: "EMPTY_MESSAGE",
        message: "消息内容不能为空",
      });
      return;
    }
    const resolvedPairingId = manager.edgeNodes.resolveNode(reqNodeId)?.pairingId ?? reqNodeId;
    void manager.edgeNodes.callRpc(reqNodeId, "send_prompt", { botId: reqBotId, text }).catch((err) => {
      const code = err instanceof AppError ? err.code : "ADAPTER_ERROR";
      const message = err instanceof Error ? err.message : String(err);
      safeSendBotWs(ws, {
        type: "node_bot_event",
        nodeId: resolvedPairingId,
        botId: reqBotId,
        event: {
          type: "error",
          code,
          message,
          ts: manager.now().toISOString(),
        },
      });
    });
    return;
  }

  if (parsed.type === "node_bot_interrupt") {
    const reqNodeId =
      (typeof parsed.nodeId === "string" ? parsed.nodeId.trim() : "") ||
      ws.data.nodeBotKey?.nodeId ||
      "";
    const reqBotId =
      (typeof parsed.botId === "string" ? parsed.botId.trim() : "") ||
      ws.data.nodeBotKey?.botId ||
      "";
    if (manager.isHubLocked()) {
      safeSendBotWs(ws, {
        type: "node_bot_event",
        nodeId: reqNodeId,
        botId: reqBotId,
        event: {
          type: "error",
          code: "HUB_LOCKED",
          message: "Hub 当前处于紧急锁定状态，已暂停中断边缘节点 Bot",
          ts: manager.now().toISOString(),
        },
      });
      return;
    }
    if (!reqNodeId || !reqBotId) {
      safeSendBotWs(ws, {
        type: "error",
        botId: reqBotId,
        code: "VALIDATION_ERROR",
        message: "node_bot_interrupt 缺少 nodeId 或 botId",
      });
      return;
    }
    const resolvedPairingId = manager.edgeNodes.resolveNode(reqNodeId)?.pairingId ?? reqNodeId;
    void manager.edgeNodes.callRpc(reqNodeId, "interrupt_bot", { botId: reqBotId }).catch((err) => {
      const code = err instanceof AppError ? err.code : "ADAPTER_ERROR";
      const message = err instanceof Error ? err.message : String(err);
      safeSendBotWs(ws, {
        type: "node_bot_event",
        nodeId: resolvedPairingId,
        botId: reqBotId,
        event: {
          type: "error",
          code,
          message,
          ts: manager.now().toISOString(),
        },
      });
    });
    return;
  }

  if (!parsed.type || !BOT_UPLINK_COMMAND_TYPES.has(parsed.type)) {
    return;
  }

  const targetBotId =
    (typeof parsed.botId === "string" ? parsed.botId.trim() : "") || ws.data?.botId?.trim() || "";
  if (!targetBotId) {
    safeSendBotWs(ws, {
      type: "error",
      botId: "",
      code: "VALIDATION_ERROR",
      message: "未订阅目标 Bot",
    });
    return;
  }

  if (parsed.type === "interrupt") {
    void manager.interruptBot(targetBotId).catch(() => {});
    return;
  }
  if (parsed.type === "queue_cancel" && parsed.queueId) {
    manager.cancelQueuedMessage(targetBotId, parsed.queueId);
    return;
  }
  if (parsed.type === "queue_clear") {
    manager.clearQueuedMessages(targetBotId);
    return;
  }
  if (parsed.type === "queue_resume") {
    try {
      manager.resumeQueuedMessages(targetBotId);
    } catch (err) {
      safeSendBotWs(ws, {
        type: "error",
        botId: targetBotId,
        code: "BOT_ERROR",
        message: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }
  if (parsed.type === "queue_send_now" && parsed.queueId) {
    void manager.sendQueuedMessageNow(targetBotId, parsed.queueId).catch((err) => {
      safeSendBotWs(ws, {
        type: "error",
        botId: targetBotId,
        code: "BOT_ERROR",
        message: err instanceof Error ? err.message : String(err),
      });
    });
    return;
  }
  if (parsed.type === "send") {
    const text = typeof parsed.text === "string" ? parsed.text.trim() : "";
    let imageRefs: BotMessageImageInputRef[] = [];
    if (parsed.images !== undefined && parsed.images !== null) {
      const check = OptionalImagesArraySchema.safeParse(parsed.images);
      if (!check.success) {
        safeSendBotWs(ws, {
          type: "error",
          botId: targetBotId,
          code: "VALIDATION_ERROR",
          message: check.error.issues[0]?.message || "图片参数格式不合法",
        });
        return;
      }
      imageRefs = check.data ?? [];
    }
    if (!text && imageRefs.length === 0) {
      safeSendBotWs(ws, {
        type: "error",
        botId: targetBotId,
        code: "EMPTY_MESSAGE",
        message: "消息内容不能为空",
      });
      return;
    }
    const mode = parsed.deliveryMode === "steer" ? "steer" : "queue";
    const directPolicy: DirectChatPolicy | undefined =
      parsed.directPolicy === "direct_execute" || parsed.directPolicy === "report_first"
        ? parsed.directPolicy
        : undefined;
    if (imageRefs.length === 0) {
      try {
        manager.enqueueDashboardMessage(targetBotId, text, mode, "dashboard-user", directPolicy);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        safeSendBotWs(ws, { type: "error", botId: targetBotId, code: "BOT_ERROR", message: msg });
      }
      return;
    }
    void manager
      .resolveBotMessageImages(targetBotId, imageRefs)
      .then((resolved) => {
        const publicImages = stripImageFilePaths(resolved);
        manager.enqueueDashboardMessage(
          targetBotId,
          text,
          mode,
          "dashboard-user",
          directPolicy,
          publicImages,
        );
      })
      .catch((err) => {
        const code = err instanceof AppError ? err.code : "BOT_ERROR";
        const msg = err instanceof Error ? err.message : String(err);
        safeSendBotWs(ws, { type: "error", botId: targetBotId, code, message: msg });
      });
  }
}

export function handleBotWsClose(ws: ServerWebSocket<WsBotSocketData>): void {
  detachBotWs(ws);
}
