/**
 * Hub-Bot — Per-Bot MCP Tool Groups Registry (Zod v4 Single-Source Schemas)
 *
 * Dynamically mounts cohesive tool packs per Bot based on role tier & bound channels:
 *   - `hub-core` (always mounted): `send_channel_reply`, `restart_hub`, `get_chat_history`
 *   - `hub-collab` (always mounted): `blackboard_read`, `blackboard_write`
 *   - `hub-swarm` (always mounted, role-tiered): `send_message`, `check_mailbox`, `get_org_chart`,
 *       `list_team_tasks`, `update_task_status`, plus `create_team_task` (L1/L2) & `recruit_agent`/`assign_team_role` (L1)
 *   - `devtailor` (mounted when Bot has >= 1 paired DevTailor device): all 19 browser tools
 *   - `wechat` (mounted when Bot has a bound WeChat account): `wechat_send_file`, `wechat_send_voice`
 *   - `dingtalk` (mounted when Bot has bound DingTalk credentials): `dingtalk_send_file`
 *   - `feishu` (mounted when Bot has bound Feishu credentials): `feishu_send_file`
 */

import fs from "node:fs";
import path from "node:path";
import { isLocked } from "../core/config.js";
import { validateOutboundLocalFilePath } from "../core/media-guard.js";
import {
  AgentFrameworkSchema,
  BotRoleTierSchema,
  MailboxMessageKindSchema,
  RecruitTierSchema,
  SwarmTaskStatusSchema,
  defineZodMcpTool,
  requiredTrimmedString,
  z,
} from "../core/schema.js";
import { sendTtsAsMp3File, uploadAndSendMedia } from "../channels/wechat/media.js";
import { RESTART_HUB_TOOL, type HubRestartRequest, type HubRestartResponse } from "../bots/hub-restart.js";
import type { BotRuntimeManager, BrowserToolsProvider } from "../bots/manager.js";
import type { BotChannelType, BotRoleTier } from "../bots/types.js";

export interface BotMcpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface BotMcpToolCallResult {
  isError?: boolean;
  content: Array<{ type: string; text?: string; [key: string]: unknown }>;
}

export interface BotToolContext {
  botId: string;
  manager: BotRuntimeManager;
  restartHandler: (req: HubRestartRequest) => HubRestartResponse;
  browserTools?: BrowserToolsProvider | null;
  sendWechatFile?: typeof uploadAndSendMedia;
  sendWechatVoice?: typeof sendTtsAsMp3File;
  isHubLocked?: () => boolean;
}

export type BotToolGroupId = "hub-core" | "hub-collab" | "hub-swarm" | BotChannelType;

export interface BotToolGroup {
  id: BotToolGroupId;
  label: string;
  alwaysEnabled?: boolean;
  channelType?: BotChannelType;
  listTools: (ctx: BotToolContext) => BotMcpToolDefinition[];
  callTool: (
    ctx: BotToolContext,
    name: string,
    args: Record<string, unknown>,
  ) => Promise<BotMcpToolCallResult | null>;
}

// ── Single-Source Zod v4 MCP Tool Specs ─────────────────────────────────────

const SEND_CHANNEL_REPLY_ZOD = defineZodMcpTool({
  name: "send_channel_reply",
  description:
    "向当前会话来源的外部通道（如 DevTailor 浏览器侧边栏、微信、钉钉、飞书）发送一条简短的人话消息（如中途进度或最终结论，尽量简洁）。不要把原始终端输出、长日志、整段代码或长表格直接塞进外部通道；完整细节留在主输出即可。",
  schema: z.object({
    text: requiredTrimmedString("text").describe("要发给用户的简洁回复正文"),
  }),
});

const GET_CHAT_HISTORY_ZOD = defineZodMcpTool({
  name: "get_chat_history",
  description:
    "主动拉取当前 Bot 最近 N 条本地聊天历史（只读，不向外部发消息），用于新会话或上下文压缩后快速回溯用户此前说过什么。",
  schema: z.object({
    limit: z.number().finite().optional().describe("拉取条数，默认 30，最大 200"),
    channel: z
      .string()
      .optional()
      .describe("可选：按渠道过滤（如 wechat、dingtalk、feishu、devtailor、dashboard、mailbox）"),
  }),
});

const BLACKBOARD_READ_ZOD = defineZodMcpTool({
  name: "blackboard_read",
  description:
    "读取单沙箱跨 Bot 共享黑板（Blackboard）：不传 key 时列出全部黑板条目摘要与当前全局目录写租约；传入 key 时读取对应契约/产物的完整内容。",
  schema: z.object({
    key: z.string().optional().describe("可选：黑板条目 key（如 api-contract/workspace-scope）"),
  }),
});

const BLACKBOARD_WRITE_ZOD = defineZodMcpTool({
  name: "blackboard_write",
  description:
    "向单沙箱跨 Bot 共享黑板写入或更新一条结构化契约、任务交接单或产物索引（传递文件路径、接口定义和结论，避免跨 Bot 对话刷屏）。",
  schema: z.object({
    key: requiredTrimmedString("key").describe("黑板条目唯一标识（仅限字母、数字及 . _ : / -，如 contract/auth-v2）"),
    title: z.string().optional().describe("可选：简短可读标题"),
    content: requiredTrimmedString("content").describe("黑板正文（契约字段、变更文件路径、待办或验收结论）"),
    scopedDirs: z.array(z.string()).optional().describe("可选：关联的目录路径列表"),
  }),
});

const SEND_MESSAGE_ZOD = defineZodMcpTool({
  name: "send_message",
  description:
    "向团队内其他 Agent 发送异步消息（对齐 Claude Code Agent Teams SendMessage）。你的普通文本输出对其他 Agent 不可见，跨 Agent 沟通统一调用本工具；消息非阻塞写入对方收件箱并在对方空闲时自动唤醒。",
  schema: z.object({
    to: requiredTrimmedString("to").describe("收件方 Agent Bot 的 ID（如 bot-xxx）或精确名称"),
    subject: z.string().optional().describe("可选：5-10 字简短摘要（展示在 UI 收件箱预览中）"),
    body: requiredTrimmedString("body").describe("消息正文（直接写清上下文、问题或结论）"),
    kind: MailboxMessageKindSchema.optional().describe("可选：仅用于 UI 展示的标签（默认 notice）"),
    taskId: z.string().optional().describe("可选：关联的任务单 ID（如 task-xxx）"),
    guidedDirs: z.array(z.string()).optional().describe("可选：引导对方本轮聚焦的文件夹列表"),
    autoWake: z.boolean().optional().describe("可选：是否自动唤醒空闲收件方（默认 true）"),
  }),
});

const CHECK_MAILBOX_ZOD = defineZodMcpTool({
  name: "check_mailbox",
  description: "读取当前 Agent Bot 自己的持久化收件箱信件（默认优先看未读，可选标记已读）。",
  schema: z.object({
    status: z.enum(["unread", "read", "all"]).optional().describe("筛选状态，默认 all"),
    markAsRead: z.boolean().optional().describe("是否将读取到的未读邮件标记为已读，默认 true"),
    limit: z.number().finite().optional().describe("返回条数，默认 20"),
  }),
});

const GET_ORG_CHART_ZOD = defineZodMcpTool({
  name: "get_org_chart",
  description:
    "查看三层层级蜂群完整组织架构图（L1 领导人 leader → L2 负责人 lead → L3 专职员工 worker）、汇报上下级关系、各自岗位职责、未读邮件数及任务看板统计。",
  schema: z.object({}),
});

const LIST_TEAM_TASKS_ZOD = defineZodMcpTool({
  name: "list_team_tasks",
  description: "查询蜂群共享任务看板（可按执行人 assigneeBotId 或状态过滤）。",
  schema: z.object({
    assigneeBotId: z.string().optional().describe("可选：按执行人 Bot ID 过滤（传 'me' 查看分配给自己的任务）"),
    status: SwarmTaskStatusSchema.optional().describe("可选：按任务状态过滤"),
  }),
});

const UPDATE_TASK_STATUS_ZOD = defineZodMcpTool({
  name: "update_task_status",
  description: "更新蜂群任务看板上指定任务的执行状态（in_progress / review / completed / blocked）及产出摘要。",
  schema: z.object({
    taskId: requiredTrimmedString("taskId").describe("任务单 ID（如 task-xxx）"),
    status: SwarmTaskStatusSchema.describe("最新任务状态"),
    resultSummary: z.string().optional().describe("可选：阶段进展、验收结论或变更文件清单"),
  }),
});

const CREATE_TEAM_TASK_ZOD = defineZodMcpTool({
  name: "create_team_task",
  description:
    "【L1 领导人 & L2 负责人专属】在蜂群任务看板创建并分派子任务给下属 Agent（默认自动投递 assign 邮件并唤醒执行人）。",
  schema: z.object({
    title: requiredTrimmedString("title").describe("任务标题"),
    description: z.string().optional().describe("具体任务说明与上下文文件路径"),
    acceptance: z.string().optional().describe("验收条件或测试命令"),
    assignee: requiredTrimmedString("assignee").describe("执行人 Bot ID 或精确名称（L2 负责人仅限派给本组直属员工）"),
    parentTaskId: z.string().optional().describe("可选：父任务 ID"),
    guidedDirs: z.array(z.string()).optional().describe("可选：引导聚焦的文件夹列表"),
    notifyAssignee: z.boolean().optional().describe("可选：是否同步发邮件唤醒执行人（默认 true）"),
  }),
});

const RECRUIT_AGENT_ZOD = defineZodMcpTool({
  name: "recruit_agent",
  description:
    "【仅 L1 领导人 leader 专属】按项目实际需求动态建立新的 L2 负责人（lead）或 L3 专职员工（worker）Agent Bot，设置其岗位头衔、汇报上级与引导文件夹并启动上岗。",
  schema: z.object({
    name: requiredTrimmedString("name").describe("新 Agent 名称（如 '前端负责人'、'接口联调员工'）"),
    tier: RecruitTierSchema.describe("组织层级：lead=L2 领域负责人；worker=L3 专职员工"),
    roleTitle: z.string().optional().describe("岗位头衔（如 'Web 交互负责人'、'测试回归工程师'）"),
    description: z.string().optional().describe("职责边界说明"),
    reportsTo: z.string().optional().describe("可选：直属上级 Bot ID 或名称（省略则默认直接向当前领导人汇报）"),
    framework: AgentFrameworkSchema.optional().describe("可选：底层 Agent 框架（省略则继承当前领导人框架）"),
    guidedDirs: z.array(z.string()).optional().describe("可选：初始引导聚焦的目录路径列表"),
  }),
});

const ASSIGN_TEAM_ROLE_ZOD = defineZodMcpTool({
  name: "assign_team_role",
  description:
    "【L1 领导人专属】调整已有 Agent 的组织层级（lead / worker）、直属汇报上级（reportsTo）或岗位头衔（roleTitle）。",
  schema: z.object({
    targetBotId: requiredTrimmedString("targetBotId").describe("目标 Agent Bot ID 或精确名称"),
    tier: BotRoleTierSchema.optional().describe("可选：新组织层级"),
    reportsTo: z.string().optional().describe("可选：新直属上级 Bot ID 或名称"),
    roleTitle: z.string().optional().describe("可选：新岗位头衔"),
  }),
});

const WECHAT_SEND_FILE_ZOD = defineZodMcpTool({
  name: "wechat_send_file",
  description:
    "通过当前 Bot 绑定的微信账号向用户发送图片或文件（如网页截图、报告文件等）。本地路径须位于 Hub sendable 目录、DevTailor 截图目录或本 Bot 媒体目录下；也支持 http/https URL。",
  schema: z.object({
    path: requiredTrimmedString("path").describe("本地文件路径（sendable / devtailor images / bot media 下）或 http(s) URL"),
  }),
});

const WECHAT_SEND_VOICE_ZOD = defineZodMcpTool({
  name: "wechat_send_voice",
  description: "通过当前 Bot 绑定的微信账号发送语音消息（依赖 Hub TTS Hook 合成音频后作为附件发出）。",
  schema: z.object({
    text: requiredTrimmedString("text").describe("要合成为语音的中文/英文文本"),
  }),
});

const DINGTALK_SEND_FILE_ZOD = defineZodMcpTool({
  name: "dingtalk_send_file",
  description:
    "通过当前 Bot 绑定的钉钉机器人向当前或指定会话发送图片或文件。本地路径须位于 Hub sendable 目录、DevTailor 截图目录或本 Bot 媒体目录下。",
  schema: z.object({
    path: requiredTrimmedString("path").describe("本地文件路径或 http(s) 图片 URL"),
    to: z.string().optional().describe("可选：目标会话 ID 或用户 staffId，省略则发给最近一次交互会话"),
  }),
});

const FEISHU_SEND_FILE_ZOD = defineZodMcpTool({
  name: "feishu_send_file",
  description:
    "通过当前 Bot 绑定的飞书应用向当前或指定会话发送图片或文件。本地路径须位于 Hub sendable 目录、DevTailor 截图目录或本 Bot 媒体目录下。",
  schema: z.object({
    path: requiredTrimmedString("path").describe("本地文件路径"),
    to: z.string().optional().describe("可选：飞书 chat_id (oc_*) 或 open_id (ou_*)，省略则发给最近一次交互会话"),
  }),
});

// Export generated tool definitions for external consumers / tests
export const SEND_CHANNEL_REPLY_TOOL: BotMcpToolDefinition = SEND_CHANNEL_REPLY_ZOD.definition;
export const GET_CHAT_HISTORY_TOOL: BotMcpToolDefinition = GET_CHAT_HISTORY_ZOD.definition;
export const BLACKBOARD_READ_TOOL: BotMcpToolDefinition = BLACKBOARD_READ_ZOD.definition;
export const BLACKBOARD_WRITE_TOOL: BotMcpToolDefinition = BLACKBOARD_WRITE_ZOD.definition;
export const SEND_MESSAGE_TOOL: BotMcpToolDefinition = SEND_MESSAGE_ZOD.definition;
export const CHECK_MAILBOX_TOOL: BotMcpToolDefinition = CHECK_MAILBOX_ZOD.definition;
export const GET_ORG_CHART_TOOL: BotMcpToolDefinition = GET_ORG_CHART_ZOD.definition;
export const LIST_TEAM_TASKS_TOOL: BotMcpToolDefinition = LIST_TEAM_TASKS_ZOD.definition;
export const UPDATE_TASK_STATUS_TOOL: BotMcpToolDefinition = UPDATE_TASK_STATUS_ZOD.definition;
export const CREATE_TEAM_TASK_TOOL: BotMcpToolDefinition = CREATE_TEAM_TASK_ZOD.definition;
export const RECRUIT_AGENT_TOOL: BotMcpToolDefinition = RECRUIT_AGENT_ZOD.definition;
export const ASSIGN_TEAM_ROLE_TOOL: BotMcpToolDefinition = ASSIGN_TEAM_ROLE_ZOD.definition;
export const WECHAT_SEND_FILE_TOOL: BotMcpToolDefinition = WECHAT_SEND_FILE_ZOD.definition;
export const WECHAT_SEND_VOICE_TOOL: BotMcpToolDefinition = WECHAT_SEND_VOICE_ZOD.definition;
export const DINGTALK_SEND_FILE_TOOL: BotMcpToolDefinition = DINGTALK_SEND_FILE_ZOD.definition;
export const FEISHU_SEND_FILE_TOOL: BotMcpToolDefinition = FEISHU_SEND_FILE_ZOD.definition;

function cleanDirList(dirs?: string[]): string[] | undefined {
  if (!dirs) return undefined;
  const filtered = dirs.map((d) => d.trim()).filter(Boolean);
  return filtered.length > 0 ? filtered : undefined;
}

export function isChannelBoundForBot(
  manager: BotRuntimeManager,
  botId: string,
  channelType: BotChannelType,
): boolean {
  switch (channelType) {
    case "devtailor":
      return manager.store.listDevTailorDevices(botId).length > 0;
    case "wechat":
      return Boolean(manager.store.getWechatAccount(botId));
    case "dingtalk":
      return Boolean(manager.store.getDingTalkCredentials(botId));
    case "feishu":
      return Boolean(manager.store.getFeishuCredentials(botId));
    default:
      return false;
  }
}

const HUB_CORE_GROUP: BotToolGroup = {
  id: "hub-core",
  label: "Hub 核心工具",
  alwaysEnabled: true,
  listTools: () => [SEND_CHANNEL_REPLY_TOOL, RESTART_HUB_TOOL, GET_CHAT_HISTORY_TOOL],
  async callTool(ctx, name, args) {
    if (name === "send_channel_reply") {
      const parsed = SEND_CHANNEL_REPLY_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const outcome = await ctx.manager.deliverToolReply(ctx.botId, parsed.data.text);
        return { content: [{ type: "text", text: outcome.note }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `发送失败: ${String(err)}` }],
        };
      }
    }

    if (name === "restart_hub") {
      const result = ctx.restartHandler({
        confirm: args.confirm === true,
        reason: typeof args.reason === "string" ? args.reason : "",
        sync: args.sync === true,
        sourceDir: typeof args.sourceDir === "string" ? args.sourceDir : undefined,
        botId: ctx.botId,
        originChannel: ctx.manager.getActiveTurnChannel(ctx.botId),
        resumePrompt: typeof args.resumePrompt === "string" ? args.resumePrompt : undefined,
        autoResume: typeof args.autoResume === "boolean" ? args.autoResume : undefined,
        ...(ctx.manager.hasActiveTurn(ctx.botId) ? { delayMs: 3_000 } : {}),
        notifyWechat: ctx.manager.getWechatNotifyTarget(ctx.botId),
      });
      if (result.accepted) {
        ctx.manager.markRestartRequested(ctx.botId);
      }
      return {
        ...(result.accepted ? {} : { isError: true }),
        content: [{ type: "text", text: result.message }],
      };
    }

    if (name === "get_chat_history") {
      const parsed = GET_CHAT_HISTORY_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      const rawLimit = parsed.data.limit !== undefined ? Math.floor(parsed.data.limit) : 30;
      const limit = Math.max(1, Math.min(200, rawLimit));
      const channelFilter = (parsed.data.channel ?? "").trim().toLowerCase();
      const all = ctx.manager.store.listMessages(ctx.botId, 200);
      const filtered = channelFilter
        ? all.filter((m) => (m.channel || "").toLowerCase() === channelFilter)
        : all;
      const slice = filtered.slice(-limit);
      if (slice.length === 0) {
        return {
          content: [{ type: "text", text: channelFilter ? `渠道 ${channelFilter} 暂无历史消息` : "当前 Bot 暂无历史消息" }],
        };
      }
      const lines = slice.map((m) => {
        const ts = m.ts ? m.ts.slice(0, 19).replace("T", " ") : "";
        const body = (m.text || "").replace(/\s+/g, " ").trim().slice(0, 300);
        return `[${ts}] [${m.channel}] ${m.role}(${m.sender}): ${body || "(无正文)"}`;
      });
      return { content: [{ type: "text", text: lines.join("\n") }] };
    }

    return null;
  },
};

const HUB_SWARM_MAILBOX_GROUP: BotToolGroup = {
  id: "hub-swarm",
  label: "三层层级蜂群与异步邮箱总线",
  alwaysEnabled: true,
  listTools: (ctx) => {
    const self = ctx.manager.store.getBot(ctx.botId);
    const tier: BotRoleTier = self?.tier ?? "worker";
    const base = [
      SEND_MESSAGE_TOOL,
      CHECK_MAILBOX_TOOL,
      GET_ORG_CHART_TOOL,
      LIST_TEAM_TASKS_TOOL,
      UPDATE_TASK_STATUS_TOOL,
    ];
    if (tier === "lead") {
      return [...base, CREATE_TEAM_TASK_TOOL];
    }
    if (tier === "leader") {
      return [...base, CREATE_TEAM_TASK_TOOL, RECRUIT_AGENT_TOOL, ASSIGN_TEAM_ROLE_TOOL];
    }
    return base;
  },
  async callTool(ctx, name, args) {
    const swarmToolNames = new Set([
      "send_message",
      "check_mailbox",
      "get_org_chart",
      "list_team_tasks",
      "update_task_status",
      "create_team_task",
      "recruit_agent",
      "assign_team_role",
    ]);
    if (!swarmToolNames.has(name)) {
      return null;
    }

    const lockedCheck = ctx.isHubLocked ?? isLocked;
    const callerWorkspaceId = ctx.manager.store.getBot(ctx.botId)?.workspaceId;

    if (name === "get_org_chart") {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(ctx.manager.getOrgChart(callerWorkspaceId), null, 2),
          },
        ],
      };
    }

    if (name === "send_message") {
      if (lockedCheck()) {
        return { isError: true, content: [{ type: "text", text: "Hub 已锁定，禁止发送跨 Bot 邮件" }] };
      }
      const parsed = SEND_MESSAGE_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      const { to, body, kind, subject, taskId, guidedDirs, autoWake } = parsed.data;
      try {
        const result = ctx.manager.sendMailboxMessage({
          fromBotId: ctx.botId,
          to,
          kind: kind ?? "notice",
          subject,
          body,
          taskId,
          guidedDirs: cleanDirList(guidedDirs),
          autoWake: autoWake ?? true,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `邮件发送失败: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    }

    if (name === "check_mailbox") {
      const parsed = CHECK_MAILBOX_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      const status = parsed.data.status ?? "all";
      const limit = parsed.data.limit !== undefined ? Math.floor(parsed.data.limit) : 20;
      const markAsRead = parsed.data.markAsRead !== false;

      try {
        const messages = ctx.manager.store.listMailboxMessages(ctx.botId, { status, limit });
        if (markAsRead && messages.some((m) => m.status === "unread")) {
          ctx.manager.store.consumeUnreadMailbox(
            ctx.botId,
            messages.filter((m) => m.status === "unread").map((m) => m.id),
          );
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  unreadRemaining: ctx.manager.store.countUnreadMailbox(ctx.botId),
                  messages,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `读取邮箱失败: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    }

    if (name === "list_team_tasks") {
      const parsed = LIST_TEAM_TASKS_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      const rawAssignee = (parsed.data.assigneeBotId ?? "").trim();
      const assigneeBotId = rawAssignee === "me" ? ctx.botId : rawAssignee || undefined;
      const tasks = ctx.manager.store.listSwarmTasks({
        workspaceId: callerWorkspaceId,
        assigneeBotId,
        status: parsed.data.status,
      });
      return {
        content: [{ type: "text", text: JSON.stringify({ tasks }, null, 2) }],
      };
    }

    if (name === "update_task_status") {
      if (lockedCheck()) {
        return { isError: true, content: [{ type: "text", text: "Hub 已锁定，禁止更新任务状态" }] };
      }
      const parsed = UPDATE_TASK_STATUS_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const task = ctx.manager.store.updateSwarmTask(
          parsed.data.taskId,
          {
            status: parsed.data.status,
            resultSummary: parsed.data.resultSummary,
          },
          callerWorkspaceId,
        );
        return { content: [{ type: "text", text: JSON.stringify({ task }, null, 2) }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `更新任务失败: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    }

    if (name === "create_team_task") {
      if (lockedCheck()) {
        return { isError: true, content: [{ type: "text", text: "Hub 已锁定，禁止创建派单任务" }] };
      }
      const parsed = CREATE_TEAM_TASK_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const res = ctx.manager.createTeamTask(ctx.botId, {
          title: parsed.data.title,
          description: parsed.data.description,
          acceptance: parsed.data.acceptance,
          assignee: parsed.data.assignee,
          parentTaskId: parsed.data.parentTaskId,
          guidedDirs: cleanDirList(parsed.data.guidedDirs),
          notifyAssignee: parsed.data.notifyAssignee ?? true,
        });
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `创建团队任务失败: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    }

    if (name === "recruit_agent") {
      if (lockedCheck()) {
        return { isError: true, content: [{ type: "text", text: "Hub 已锁定，禁止招募创建新 Agent" }] };
      }
      const parsed = RECRUIT_AGENT_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const created = await ctx.manager.recruitAgentStaff(ctx.botId, {
          name: parsed.data.name,
          tier: parsed.data.tier,
          roleTitle: parsed.data.roleTitle,
          description: parsed.data.description,
          reportsTo: parsed.data.reportsTo,
          framework: parsed.data.framework,
          guidedDirs: cleanDirList(parsed.data.guidedDirs),
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  recruited: true,
                  botId: created.bot.id,
                  name: created.bot.name,
                  tier: created.bot.tier,
                  roleTitle: created.bot.roleTitle,
                  reportsTo: created.bot.reportsTo,
                  status: created.runtime.status,
                  guidedDirs: created.selectedDirs,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `招募 Agent 失败: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    }

    if (name === "assign_team_role") {
      if (lockedCheck()) {
        return { isError: true, content: [{ type: "text", text: "Hub 已锁定，禁止调整组织角色" }] };
      }
      const parsed = ASSIGN_TEAM_ROLE_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const updated = await ctx.manager.assignTeamRole(ctx.botId, {
          targetBotId: parsed.data.targetBotId,
          tier: parsed.data.tier,
          reportsTo: parsed.data.reportsTo,
          roleTitle: parsed.data.roleTitle,
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  updated: true,
                  botId: updated.bot.id,
                  name: updated.bot.name,
                  tier: updated.bot.tier,
                  roleTitle: updated.bot.roleTitle,
                  reportsTo: updated.bot.reportsTo ?? null,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `调整团队角色失败: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    }

    return null;
  },
};

const HUB_COLLAB_GROUP: BotToolGroup = {
  id: "hub-collab",
  label: "跨 Bot 共享黑板",
  alwaysEnabled: true,
  listTools: () => [BLACKBOARD_READ_TOOL, BLACKBOARD_WRITE_TOOL],
  async callTool(ctx, name, args) {
    if (name !== "blackboard_read" && name !== "blackboard_write") {
      return null;
    }

    const lockedCheck = ctx.isHubLocked ?? isLocked;
    const callerWorkspaceId = ctx.manager.store.getBot(ctx.botId)?.workspaceId;

    if (name === "blackboard_read") {
      const parsed = BLACKBOARD_READ_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      const key = (parsed.data.key ?? "").trim();
      if (key) {
        const entry = ctx.manager.store.getBlackboardEntry(key, callerWorkspaceId);
        if (!entry) {
          return { isError: true, content: [{ type: "text", text: `当前项目共享黑板中不存在条目: ${key}` }] };
        }
        return { content: [{ type: "text", text: JSON.stringify(entry, null, 2) }] };
      }
      const entries = ctx.manager.store.listBlackboardEntries(callerWorkspaceId).map((e) => ({
        workspaceId: e.workspaceId,
        key: e.key,
        title: e.title,
        authorBotId: e.authorBotId,
        authorBotName: e.authorBotName,
        scopedDirs: e.scopedDirs ?? [],
        updatedAt: e.updatedAt,
        preview: e.content.slice(0, 160),
      }));
      const writeLeases = ctx.manager.getLockedWriteDirs();
      return {
        content: [{ type: "text", text: JSON.stringify({ entries, writeLeases }, null, 2) }],
      };
    }

    if (name === "blackboard_write") {
      if (lockedCheck()) {
        return { isError: true, content: [{ type: "text", text: "Hub 已锁定，禁止写入共享黑板" }] };
      }
      const parsed = BLACKBOARD_WRITE_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      const author = ctx.manager.store.getBot(ctx.botId);
      try {
        const entry = ctx.manager.store.upsertBlackboardEntry({
          workspaceId: author?.workspaceId,
          key: parsed.data.key,
          title: parsed.data.title?.trim() || undefined,
          content: parsed.data.content,
          authorBotId: ctx.botId,
          authorBotName: author?.name || ctx.botId,
          scopedDirs: cleanDirList(parsed.data.scopedDirs),
        });
        return { content: [{ type: "text", text: JSON.stringify({ saved: true, entry }, null, 2) }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `写入共享黑板失败: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    }

    return null;
  },
};

function resolveBrowserTools(ctx: BotToolContext): BrowserToolsProvider | null {
  if (ctx.browserTools !== undefined) return ctx.browserTools;
  return ctx.manager.getDevTailorBrowserTools();
}

const DEVTAILOR_GROUP: BotToolGroup = {
  id: "devtailor",
  label: "DevTailor 浏览器工具",
  channelType: "devtailor",
  listTools: (ctx) => {
    const browserTools = resolveBrowserTools(ctx)?.list() ?? [];
    return browserTools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema as Record<string, unknown>,
    }));
  },
  async callTool(ctx, name, args) {
    const browserTools = resolveBrowserTools(ctx);
    if (!browserTools || !browserTools.list().some((d) => d.name === name)) {
      return null;
    }
    const lockedCheck = ctx.isHubLocked ?? isLocked;
    if (lockedCheck()) {
      return { isError: true, content: [{ type: "text", text: "Hub 已锁定，浏览器工具不可用" }] };
    }
    try {
      return (await browserTools.call(name, args)) as BotMcpToolCallResult;
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: `浏览器工具调用失败: ${String(err)}` }],
      };
    }
  },
};

const WECHAT_GROUP: BotToolGroup = {
  id: "wechat",
  label: "微信渠道工具",
  channelType: "wechat",
  listTools: () => [WECHAT_SEND_FILE_TOOL, WECHAT_SEND_VOICE_TOOL],
  async callTool(ctx, name, args) {
    if (name !== "wechat_send_file" && name !== "wechat_send_voice") {
      return null;
    }

    const lockedCheck = ctx.isHubLocked ?? isLocked;
    if (lockedCheck()) {
      return { isError: true, content: [{ type: "text", text: "Hub 已锁定，禁止通过微信外发内容" }] };
    }

    const target = ctx.manager.getWechatNotifyTarget(ctx.botId);
    if (!target) {
      return { isError: true, content: [{ type: "text", text: "当前 Bot 未绑定可用的微信账号或接收者" }] };
    }

    const mediaDir = ctx.manager.store.mediaDir(ctx.botId);
    fs.mkdirSync(mediaDir, { recursive: true, mode: 0o700 });

    if (name === "wechat_send_file") {
      const parsed = WECHAT_SEND_FILE_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      const rawPath = parsed.data.path;
      const isRemoteUrl = /^https?:\/\//i.test(rawPath);
      let resolvedTarget = rawPath;
      if (!isRemoteUrl) {
        const checked = validateOutboundLocalFilePath(rawPath, ctx.manager.store.hubDir, mediaDir);
        if (!checked.ok) {
          return { isError: true, content: [{ type: "text", text: checked.error }] };
        }
        resolvedTarget = checked.realPath;
      }
      try {
        const sendFile = ctx.sendWechatFile ?? uploadAndSendMedia;
        await sendFile(target.baseUrl, target.token, target.toUserId, resolvedTarget, target.contextToken, mediaDir);
        const displayName = isRemoteUrl ? rawPath : path.basename(resolvedTarget);
        return { content: [{ type: "text", text: `已通过微信发送文件: ${displayName}` }] };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: `微信发送文件失败: ${String(err)}` }] };
      }
    }

    const parsed = WECHAT_SEND_VOICE_ZOD.parseArgs(args);
    if (!parsed.ok) return parsed.error;
    try {
      const sendVoice = ctx.sendWechatVoice ?? sendTtsAsMp3File;
      await sendVoice(target.baseUrl, target.token, target.toUserId, parsed.data.text, target.contextToken, mediaDir);
      return { content: [{ type: "text", text: "已通过微信发送语音消息" }] };
    } catch (err) {
      return { isError: true, content: [{ type: "text", text: `微信发送语音失败: ${String(err)}` }] };
    }
  },
};

const DINGTALK_GROUP: BotToolGroup = {
  id: "dingtalk",
  label: "钉钉渠道工具",
  channelType: "dingtalk",
  listTools: () => [DINGTALK_SEND_FILE_TOOL],
  async callTool(ctx, name, args) {
    if (name !== "dingtalk_send_file") return null;

    const lockedCheck = ctx.isHubLocked ?? isLocked;
    if (lockedCheck()) {
      return { isError: true, content: [{ type: "text", text: "Hub 已锁定，禁止通过钉钉外发内容" }] };
    }

    const parsed = DINGTALK_SEND_FILE_ZOD.parseArgs(args);
    if (!parsed.ok) return parsed.error;
    const rawPath = parsed.data.path;
    const to = parsed.data.to?.trim() || undefined;
    const mediaDir = ctx.manager.store.mediaDir(ctx.botId);
    fs.mkdirSync(mediaDir, { recursive: true, mode: 0o700 });

    const isRemoteUrl = /^https?:\/\//i.test(rawPath);
    let resolvedTarget = rawPath;
    if (!isRemoteUrl) {
      const checked = validateOutboundLocalFilePath(rawPath, ctx.manager.store.hubDir, mediaDir);
      if (!checked.ok) {
        return { isError: true, content: [{ type: "text", text: checked.error }] };
      }
      resolvedTarget = checked.realPath;
    }

    try {
      await ctx.manager.sendChannelFile(ctx.botId, "dingtalk", resolvedTarget, to);
      const displayName = isRemoteUrl ? rawPath : path.basename(resolvedTarget);
      return { content: [{ type: "text", text: `已通过钉钉发送文件: ${displayName}` }] };
    } catch (err) {
      return { isError: true, content: [{ type: "text", text: `钉钉发送文件失败: ${String(err)}` }] };
    }
  },
};

const FEISHU_GROUP: BotToolGroup = {
  id: "feishu",
  label: "飞书渠道工具",
  channelType: "feishu",
  listTools: () => [FEISHU_SEND_FILE_TOOL],
  async callTool(ctx, name, args) {
    if (name !== "feishu_send_file") return null;

    const lockedCheck = ctx.isHubLocked ?? isLocked;
    if (lockedCheck()) {
      return { isError: true, content: [{ type: "text", text: "Hub 已锁定，禁止通过飞书外发内容" }] };
    }

    const parsed = FEISHU_SEND_FILE_ZOD.parseArgs(args);
    if (!parsed.ok) return parsed.error;
    const rawPath = parsed.data.path;
    const to = parsed.data.to?.trim() || undefined;
    const mediaDir = ctx.manager.store.mediaDir(ctx.botId);
    fs.mkdirSync(mediaDir, { recursive: true, mode: 0o700 });

    const checked = validateOutboundLocalFilePath(rawPath, ctx.manager.store.hubDir, mediaDir);
    if (!checked.ok) {
      return { isError: true, content: [{ type: "text", text: checked.error }] };
    }

    try {
      await ctx.manager.sendChannelFile(ctx.botId, "feishu", checked.realPath, to);
      return { content: [{ type: "text", text: `已通过飞书发送文件: ${path.basename(checked.realPath)}` }] };
    } catch (err) {
      return { isError: true, content: [{ type: "text", text: `飞书发送文件失败: ${String(err)}` }] };
    }
  },
};

export const BOT_TOOL_GROUPS: readonly BotToolGroup[] = [
  HUB_CORE_GROUP,
  HUB_COLLAB_GROUP,
  HUB_SWARM_MAILBOX_GROUP,
  DEVTAILOR_GROUP,
  WECHAT_GROUP,
  DINGTALK_GROUP,
  FEISHU_GROUP,
];

export function isToolGroupEnabledForBot(ctx: BotToolContext, group: BotToolGroup): boolean {
  if (group.alwaysEnabled) return true;
  if (!group.channelType) return false;
  return isChannelBoundForBot(ctx.manager, ctx.botId, group.channelType);
}

export function resolveActiveToolGroups(ctx: BotToolContext): BotToolGroup[] {
  return BOT_TOOL_GROUPS.filter((group) => isToolGroupEnabledForBot(ctx, group));
}

export function listToolsForBot(ctx: BotToolContext): BotMcpToolDefinition[] {
  const seen = new Set<string>();
  const tools: BotMcpToolDefinition[] = [];
  for (const group of resolveActiveToolGroups(ctx)) {
    for (const tool of group.listTools(ctx)) {
      if (seen.has(tool.name)) continue;
      seen.add(tool.name);
      tools.push(tool);
    }
  }
  return tools;
}

export async function callToolForBot(
  ctx: BotToolContext,
  name: string,
  args: Record<string, unknown>,
): Promise<BotMcpToolCallResult | null> {
  for (const group of resolveActiveToolGroups(ctx)) {
    const result = await group.callTool(ctx, name, args);
    if (result !== null) return result;
  }
  return null;
}

export function summarizeBotToolGroups(ctx: BotToolContext): Array<{
  id: BotToolGroupId;
  label: string;
  enabled: boolean;
  toolCount: number;
}> {
  return BOT_TOOL_GROUPS.map((group) => {
    const enabled = isToolGroupEnabledForBot(ctx, group);
    return {
      id: group.id,
      label: group.label,
      enabled,
      toolCount: enabled ? group.listTools(ctx).length : 0,
    };
  });
}
