/**
 * Hub-Bot — Bot Management HTTP & WebSocket Routes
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
  optionalBoolean,
  optionalNumber,
  optionalString,
  optionalStringArray,
  parseJsonObject,
  requireNonEmptyString,
  resolveRequestId,
} from "../core/http.js";
import { queryRecentLogs } from "../core/logger.js";
import { parseLogLevelParam } from "./health.js";
import { getBotManager, type BotRuntimeManager } from "../bots/manager.js";
import type {
  AgentFrameworkId,
  BotChannelType,
  BotDraftInput,
  BotFrameworkConfig,
  BotRoleTier,
  MailboxMessageKind,
  SwarmTaskStatus,
  WsBotSocketData,
} from "../bots/types.js";

const VALID_CHANNEL_TYPES = new Set<BotChannelType>(["wechat", "dingtalk", "feishu", "devtailor"]);
const VALID_FRAMEWORKS = new Set<AgentFrameworkId>(["antigravity", "claude-code", "codex", "custom"]);
const VALID_TIERS = new Set<BotRoleTier>(["leader", "lead", "worker"]);
const VALID_MAIL_KINDS = new Set<MailboxMessageKind>(["assign", "report", "ask", "notice"]);
const VALID_TASK_STATUSES = new Set<SwarmTaskStatus>([
  "pending",
  "in_progress",
  "review",
  "completed",
  "blocked",
]);

function parseFrameworkConfig(raw: unknown): BotFrameworkConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw AppError.badRequest("frameworkConfig 必须是 JSON 对象", "VALIDATION_ERROR", { field: "frameworkConfig" });
  }
  const obj = raw as Record<string, unknown>;
  const cfg: BotFrameworkConfig = {};
  const workingDir = optionalString(obj, "workingDir");
  const model = optionalString(obj, "model");
  const skipPermissions = optionalBoolean(obj, "skipPermissions");
  const approvalMode = optionalString(obj, "approvalMode");
  const endpointOrCommand = optionalString(obj, "endpointOrCommand");
  if (approvalMode !== undefined && approvalMode !== "ask" && approvalMode !== "auto") {
    throw AppError.badRequest(`不支持的 approvalMode: ${approvalMode}`, "VALIDATION_ERROR", {
      field: "approvalMode",
    });
  }
  if (workingDir !== undefined) cfg.workingDir = workingDir;
  if (model !== undefined) cfg.model = model;
  if (skipPermissions !== undefined) cfg.skipPermissions = skipPermissions;
  if (approvalMode !== undefined) cfg.approvalMode = approvalMode;
  if (endpointOrCommand !== undefined) cfg.endpointOrCommand = endpointOrCommand;
  return cfg;
}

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
  if (routePath !== "/bots" && !routePath.startsWith("/bots/")) {
    return null;
  }

  try {
    // GET /bots
    if (req.method === "GET" && routePath === "/bots") {
      return apiOk(requestId, { bots: manager.listBotViews() });
    }

    // POST /bots
    if (req.method === "POST" && routePath === "/bots") {
      const body = await parseJsonObject(req);
      const name = requireNonEmptyString(body, "name", "Bot 名称");
      const frameworkRaw = requireNonEmptyString(body, "framework", "Agent 框架") as AgentFrameworkId;
      if (!VALID_FRAMEWORKS.has(frameworkRaw)) {
        throw AppError.badRequest(`不支持的 Agent 框架: ${frameworkRaw}`, "VALIDATION_ERROR", { field: "framework" });
      }
      const tierRaw = optionalString(body, "tier");
      if (tierRaw !== undefined && !VALID_TIERS.has(tierRaw as BotRoleTier)) {
        throw AppError.badRequest(`不支持的组织层级: ${tierRaw}`, "VALIDATION_ERROR", { field: "tier" });
      }
      const draft: BotDraftInput = {
        name,
        framework: frameworkRaw,
        description: optionalString(body, "description"),
        tier: tierRaw as BotRoleTier | undefined,
        roleTitle: optionalString(body, "roleTitle"),
        reportsTo: optionalString(body, "reportsTo"),
        enabled: optionalBoolean(body, "enabled"),
        avatarSeed: optionalNumber(body, "avatarSeed"),
        avatarShape: optionalString(body, "avatarShape"),
        frameworkConfig: parseFrameworkConfig(body.frameworkConfig),
      };
      const view = await manager.createBot(draft);
      return apiOk(requestId, { bot: view }, { status: 201 });
    }

    // GET /bots/org-chart
    if (req.method === "GET" && routePath === "/bots/org-chart") {
      return apiOk(requestId, manager.getOrgChart());
    }

    // POST /bots/recruit (Three-Tier Swarm staff recruitment)
    if (req.method === "POST" && routePath === "/bots/recruit") {
      const body = await parseJsonObject(req);
      const callerBotId = optionalString(body, "callerBotId") ?? "human";
      const name = requireNonEmptyString(body, "name", "Agent 名称");
      const tierRaw = requireNonEmptyString(body, "tier", "组织层级");
      if (tierRaw !== "lead" && tierRaw !== "worker") {
        throw AppError.badRequest("recruit 仅支持创建 lead 或 worker", "VALIDATION_ERROR", {
          field: "tier",
        });
      }
      const fwRaw = optionalString(body, "framework");
      if (fwRaw !== undefined && !VALID_FRAMEWORKS.has(fwRaw as AgentFrameworkId)) {
        throw AppError.badRequest(`不支持的 Agent 框架: ${fwRaw}`, "VALIDATION_ERROR", { field: "framework" });
      }
      const recruited = await manager.recruitAgentStaff(callerBotId, {
        name,
        tier: tierRaw,
        roleTitle: optionalString(body, "roleTitle"),
        description: optionalString(body, "description"),
        reportsTo: optionalString(body, "reportsTo"),
        framework: fwRaw as AgentFrameworkId | undefined,
        frameworkConfig: parseFrameworkConfig(body.frameworkConfig),
        guidedDirs: optionalStringArray(body, "guidedDirs"),
      });
      return apiOk(requestId, { bot: recruited }, { status: 201 });
    }

    // Shared Swarm Task Board routes: /bots/tasks...
    if (routePath === "/bots/tasks" || routePath.startsWith("/bots/tasks/")) {
      if (req.method === "GET" && routePath === "/bots/tasks") {
        const url = new URL(req.url);
        const assigneeBotId = url.searchParams.get("assigneeBotId")?.trim() || undefined;
        const statusRaw = url.searchParams.get("status")?.trim() || undefined;
        const status =
          statusRaw && VALID_TASK_STATUSES.has(statusRaw as SwarmTaskStatus)
            ? (statusRaw as SwarmTaskStatus)
            : undefined;
        return apiOk(requestId, {
          tasks: manager.store.listSwarmTasks({ assigneeBotId, status }),
        });
      }
      if (req.method === "POST" && routePath === "/bots/tasks") {
        const body = await parseJsonObject(req);
        const callerBotId = optionalString(body, "callerBotId") ?? "human";
        const title = requireNonEmptyString(body, "title", "任务标题");
        const assignee = requireNonEmptyString(body, "assignee", "任务执行人");
        const created = manager.createTeamTask(callerBotId, {
          title,
          description: optionalString(body, "description"),
          acceptance: optionalString(body, "acceptance"),
          assignee,
          parentTaskId: optionalString(body, "parentTaskId"),
          guidedDirs: optionalStringArray(body, "guidedDirs"),
          notifyAssignee: optionalBoolean(body, "notifyAssignee"),
        });
        return apiOk(requestId, created, { status: 201 });
      }
      if (req.method === "PATCH" && routePath.startsWith("/bots/tasks/")) {
        const taskId = decodeURIComponent(routePath.slice("/bots/tasks/".length));
        const body = await parseJsonObject(req);
        const statusRaw = optionalString(body, "status");
        if (statusRaw !== undefined && !VALID_TASK_STATUSES.has(statusRaw as SwarmTaskStatus)) {
          throw AppError.badRequest(`非法的任务状态: ${statusRaw}`, "VALIDATION_ERROR", {
            field: "status",
          });
        }
        const task = manager.store.updateSwarmTask(taskId, {
          status: statusRaw as SwarmTaskStatus | undefined,
          resultSummary: optionalString(body, "resultSummary"),
          acceptance: optionalString(body, "acceptance"),
          guidedDirs: optionalStringArray(body, "guidedDirs"),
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
        return apiOk(requestId, {
          entries: manager.store.listBlackboardEntries(),
          writeLeases: manager.getLockedWriteDirs(),
        });
      }
      if (req.method === "PUT" && routePath === "/bots/blackboard") {
        const body = await parseJsonObject(req);
        const key = requireNonEmptyString(body, "key", "黑板 key");
        const content = requireNonEmptyString(body, "content", "黑板内容");
        const title = optionalString(body, "title");
        const authorBotId = optionalString(body, "authorBotId") ?? "dashboard";
        const authorBot = manager.store.getBot(authorBotId);
        const scopedDirs = optionalStringArray(body, "scopedDirs");
        const entry = manager.store.upsertBlackboardEntry({
          key,
          title,
          content,
          authorBotId,
          authorBotName: authorBot?.name ?? "控制台",
          scopedDirs,
        });
        return apiOk(requestId, { entry });
      }
      if (req.method === "DELETE" && routePath.startsWith("/bots/blackboard/")) {
        const rawKey = decodeURIComponent(routePath.slice("/bots/blackboard/".length));
        const deleted = manager.store.deleteBlackboardEntry(rawKey);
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
      const body = await parseJsonObject(req);
      const patch: Partial<BotDraftInput> = {};
      if (body.name !== undefined) patch.name = requireNonEmptyString(body, "name", "Bot 名称");
      if (body.description !== undefined) patch.description = optionalString(body, "description");
      if (body.tier !== undefined) {
        const tierRaw = requireNonEmptyString(body, "tier", "组织层级");
        if (!VALID_TIERS.has(tierRaw as BotRoleTier)) {
          throw AppError.badRequest(`不支持的组织层级: ${tierRaw}`, "VALIDATION_ERROR", {
            field: "tier",
          });
        }
        patch.tier = tierRaw as BotRoleTier;
      }
      if (body.roleTitle !== undefined) patch.roleTitle = optionalString(body, "roleTitle") ?? "";
      if (body.reportsTo !== undefined) patch.reportsTo = optionalString(body, "reportsTo") ?? "";
      if (body.framework !== undefined) {
        const fw = requireNonEmptyString(body, "framework", "Agent 框架") as AgentFrameworkId;
        if (!VALID_FRAMEWORKS.has(fw)) {
          throw AppError.badRequest(`不支持的 Agent 框架: ${fw}`, "VALIDATION_ERROR", { field: "framework" });
        }
        patch.framework = fw;
      }
      if (body.enabled !== undefined) patch.enabled = optionalBoolean(body, "enabled");
      if (body.avatarSeed !== undefined) patch.avatarSeed = optionalNumber(body, "avatarSeed");
      if (body.avatarShape !== undefined) patch.avatarShape = optionalString(body, "avatarShape");
      if (body.frameworkConfig !== undefined) patch.frameworkConfig = parseFrameworkConfig(body.frameworkConfig);
      const view = await manager.updateBot(botId, patch);
      return apiOk(requestId, { bot: view });
    }

    // DELETE /bots/:botId
    if (req.method === "DELETE" && segments.length === 2) {
      const deleted = await manager.deleteBot(botId);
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
        const body = await parseJsonObject(req);
        const workingDir = requireNonEmptyString(body, "workingDir", "文件夹路径");
        const name = optionalString(body, "name");
        const activate = optionalBoolean(body, "activate");
        const replaceSelection = optionalBoolean(body, "replaceSelection");
        const view = await manager.addProject(botId, {
          name,
          workingDir,
          activate: activate === true,
          replaceSelection: replaceSelection === true,
        });
        return apiOk(requestId, { bot: view }, { status: 201 });
      }
      if (req.method === "PUT" && segments.length === 4 && segments[3] === "selection") {
        const body = await parseJsonObject(req);
        if (!Array.isArray(body.selectedProjectIds)) {
          throw AppError.badRequest("selectedProjectIds 必须是字符串数组", "VALIDATION_ERROR", {
            field: "selectedProjectIds",
          });
        }
        const selectedProjectIds = optionalStringArray(body, "selectedProjectIds") ?? [];
        const view = await manager.setSelectedProjects(botId, selectedProjectIds);
        return apiOk(requestId, { bot: view });
      }
      const projectId = segments[3];
      if (!projectId) {
        throw AppError.badRequest("缺少 projectId", "VALIDATION_ERROR", { field: "projectId" });
      }
      if (req.method === "PATCH" && segments.length === 4) {
        const body = await parseJsonObject(req);
        const view = await manager.updateProject(botId, projectId, {
          name: optionalString(body, "name"),
          workingDir: optionalString(body, "workingDir"),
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
        const body = await parseJsonObject(req);
        const to = requireNonEmptyString(body, "to", "收件方 Bot");
        const mailBody = requireNonEmptyString(body, "body", "邮件正文");
        const kindRaw = optionalString(body, "kind") ?? "ask";
        if (!VALID_MAIL_KINDS.has(kindRaw as MailboxMessageKind)) {
          throw AppError.badRequest(`非法的邮件类型: ${kindRaw}`, "VALIDATION_ERROR", { field: "kind" });
        }
        const fromBotId = optionalString(body, "fromBotId") ?? botId;
        const result = manager.sendMailboxMessage({
          fromBotId,
          to,
          kind: kindRaw as MailboxMessageKind,
          subject: optionalString(body, "subject"),
          body: mailBody,
          taskId: optionalString(body, "taskId"),
          guidedDirs: optionalStringArray(body, "guidedDirs"),
          autoWake: optionalBoolean(body, "autoWake"),
        });
        return apiOk(requestId, result, { status: 201 });
      }
      if (req.method === "POST" && segments.length === 4 && segments[3] === "read") {
        const body = await parseJsonObject(req);
        const messageIds = optionalStringArray(body, "messageIds");
        const consumed = manager.store.consumeUnreadMailbox(botId, messageIds);
        return apiOk(requestId, {
          markedCount: consumed.length,
          unreadCount: manager.store.countUnreadMailbox(botId),
        });
      }
    }

    // POST /bots/:botId/collaborate (Structured single-sandbox peer Bot collaboration)
    if (req.method === "POST" && segments.length === 3 && segments[2] === "collaborate") {
      const body = await parseJsonObject(req);
      const toBotId = requireNonEmptyString(body, "toBotId", "目标 Bot ID");
      const goal = requireNonEmptyString(body, "goal", "协同目标");
      const modeRaw = optionalString(body, "mode") ?? "consult";
      if (modeRaw !== "consult" && modeRaw !== "delegate_edit") {
        throw AppError.badRequest(`不支持的协同模式: ${modeRaw}`, "VALIDATION_ERROR", { field: "mode" });
      }
      const scopedDirs = optionalStringArray(body, "scopedDirs");
      const acceptance = optionalString(body, "acceptance");
      const collaboration = await manager.collaborateWithBot({
        fromBotId: botId,
        toBotId,
        mode: modeRaw,
        goal,
        scopedDirs,
        acceptance,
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

    // POST /bots/:botId/chat/stream (SSE streaming for Web console)
    if (req.method === "POST" && segments.length === 4 && segments[2] === "chat" && segments[3] === "stream") {
      const body = await parseJsonObject(req);
      const text = requireNonEmptyString(body, "text", "消息内容");
      if (!manager.getBotView(botId)) {
        throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
      }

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
          void manager
            .dispatchPrompt(botId, text, "dashboard", "dashboard-user", (ev) => {
              send(ev as unknown as Record<string, unknown>);
            })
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
      const body = await parseJsonObject(req);
      const text = requireNonEmptyString(body, "text", "消息内容");
      let res;
      try {
        res = await manager.dispatchPrompt(botId, text, "dashboard", "dashboard-user");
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
        const body = await parseJsonObject(req);
        const clientId = requireNonEmptyString(body, "clientId", "钉钉 Client ID");
        const clientSecret = requireNonEmptyString(body, "clientSecret", "钉钉 Client Secret");
        const robotCode = optionalString(body, "robotCode");
        const allowlist = optionalStringArray(body, "allowlist");
        const view = await manager.bindDingTalkChannel(botId, {
          clientId,
          clientSecret,
          robotCode,
          allowlist,
        });
        return apiOk(requestId, { bot: view });
      }

      // POST /bots/:botId/channels/feishu/bind
      if (req.method === "POST" && channelType === "feishu" && segments[4] === "bind") {
        const body = await parseJsonObject(req);
        const appId = requireNonEmptyString(body, "appId", "飞书 App ID");
        const appSecret = requireNonEmptyString(body, "appSecret", "飞书 App Secret");
        const domainRaw = optionalString(body, "domain");
        if (domainRaw !== undefined && domainRaw !== "feishu" && domainRaw !== "lark") {
          throw AppError.badRequest(`不支持的飞书域名: ${domainRaw}`, "VALIDATION_ERROR", { field: "domain" });
        }
        const allowlist = optionalStringArray(body, "allowlist");
        const view = await manager.bindFeishuChannel(botId, {
          appId,
          appSecret,
          domain: domainRaw,
          allowlist,
        });
        return apiOk(requestId, { bot: view });
      }

      // PUT /bots/:botId/channels/:type/allowlist
      if (
        req.method === "PUT" &&
        (channelType === "wechat" || channelType === "dingtalk" || channelType === "feishu") &&
        segments[4] === "allowlist"
      ) {
        const body = await parseJsonObject(req);
        const allowlist = optionalStringArray(body, "allowlist") ?? [];
        const view = manager.updateChannelAllowlist(botId, channelType, allowlist);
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

// ── Per-Bot WebSocket Handlers (`/ws?bot=<botId>`) ──────────────────────────

function sendWsJson(ws: ServerWebSocket<WsBotSocketData>, payload: unknown): void {
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // socket already closed
  }
}

export function handleBotWsOpen(
  ws: ServerWebSocket<WsBotSocketData>,
  manager: BotRuntimeManager = getBotManager(),
): void {
  const botId = ws.data.botId;
  if (!botId) {
    ws.close(1008, "missing botId");
    return;
  }
  sendWsJson(ws, {
    type: "connected",
    botId,
    activeTurn: manager.getActiveTurnSnapshot(botId),
  });
  ws.data.unsubscribeBot = manager.subscribeEvents(botId, (ev) => {
    sendWsJson(ws, ev);
  });
}

export function handleBotWsMessage(
  ws: ServerWebSocket<WsBotSocketData>,
  rawMsg: string | Buffer,
  manager: BotRuntimeManager = getBotManager(),
): void {
  const botId = ws.data.botId;
  if (!botId) return;
  let parsed: { type?: string; text?: string };
  try {
    const text = typeof rawMsg === "string" ? rawMsg : rawMsg.toString("utf-8");
    parsed = JSON.parse(text) as { type?: string; text?: string };
  } catch {
    sendWsJson(ws, { type: "error", botId, code: "INVALID_JSON", message: "无法解析 WebSocket 消息" });
    return;
  }

  if (parsed.type === "ping") {
    sendWsJson(ws, { type: "pong" });
    return;
  }
  if (parsed.type === "interrupt") {
    void manager.interruptBot(botId).catch(() => {});
    return;
  }
  if (parsed.type === "send") {
    const text = (parsed.text ?? "").trim();
    if (!text) {
      sendWsJson(ws, { type: "error", botId, code: "EMPTY_MESSAGE", message: "消息内容不能为空" });
      return;
    }
    void manager.dispatchPrompt(botId, text, "dashboard", "dashboard-user").catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("当前已暂停") || msg.includes("不存在")) {
        sendWsJson(ws, { type: "error", botId, code: "BOT_ERROR", message: msg });
      }
    });
  }
}

export function handleBotWsClose(ws: ServerWebSocket<WsBotSocketData>): void {
  ws.data.unsubscribeBot?.();
  ws.data.unsubscribeBot = undefined;
}
