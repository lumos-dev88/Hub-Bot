/**
 * Hub-Bot — Per-Bot MCP Tool Groups Registry
 *
 * Dynamically mounts cohesive tool packs per Bot based on bound channels:
 *   - `hub-core` (always mounted): `send_channel_reply`, `restart_hub`, `get_chat_history`
 *   - `devtailor` (mounted when Bot has >= 1 paired DevTailor device): all 19 browser tools
 *   - `wechat` (mounted when Bot has a bound WeChat account): `wechat_send_file`, `wechat_send_voice`
 *   - `dingtalk` (mounted when Bot has bound DingTalk credentials): `dingtalk_send_file`
 *   - `feishu` (mounted when Bot has bound Feishu credentials): `feishu_send_file`
 */

import fs from "node:fs";
import path from "node:path";
import { isLocked } from "../core/config.js";
import { validateOutboundLocalFilePath } from "../core/media-guard.js";
import { sendTtsAsMp3File, uploadAndSendMedia } from "../channels/wechat/media.js";
import { RESTART_HUB_TOOL, type HubRestartRequest, type HubRestartResponse } from "../bots/hub-restart.js";
import type { BotRuntimeManager, BrowserToolsProvider } from "../bots/manager.js";
import type {
  AgentFrameworkId,
  BotChannelType,
  BotRoleTier,
  MailboxMessageKind,
  SwarmTaskStatus,
} from "../bots/types.js";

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

export const SEND_CHANNEL_REPLY_TOOL: BotMcpToolDefinition = {
  name: "send_channel_reply",
  description:
    "向当前会话来源的外部通道（如 DevTailor 浏览器侧边栏、微信、钉钉、飞书）发送一条简短的人话消息（如中途进度或最终结论，尽量简洁）。不要把原始终端输出、长日志、整段代码或长表格直接塞进外部通道；完整细节留在主输出即可。",
  inputSchema: {
    type: "object",
    properties: {
      text: {
        type: "string",
        description: "要发给用户的简洁回复正文",
      },
    },
    required: ["text"],
  },
};

export const GET_CHAT_HISTORY_TOOL: BotMcpToolDefinition = {
  name: "get_chat_history",
  description:
    "主动拉取当前 Bot 最近 N 条本地聊天历史（只读，不向外部发消息），用于新会话或上下文压缩后快速回溯用户此前说过什么。",
  inputSchema: {
    type: "object",
    properties: {
      limit: {
        type: "number",
        description: "拉取条数，默认 30，最大 200",
      },
      channel: {
        type: "string",
        description: "可选：按渠道过滤（如 wechat、dingtalk、feishu、devtailor、dashboard、peer-bot）",
      },
    },
  },
};

export const LIST_PEER_BOTS_TOOL: BotMcpToolDefinition = {
  name: "list_peer_bots",
  description:
    "查看同一沙箱环境下所有其他 Agent Bot 的身份、职责说明（description）、运行状态、当前勾选的作用文件夹与正在持有的目录写租约，以便决定向哪个专职 Bot 发起咨询或委托。",
  inputSchema: {
    type: "object",
    properties: {},
  },
};

export const COLLABORATE_WITH_BOT_TOOL: BotMcpToolDefinition = {
  name: "collaborate_with_bot",
  description:
    "单沙箱跨 Bot 结构化协同工具：向另一个专职 Agent Bot 发起只读咨询（consult，如核对接口契约、代码审查）或委托修改（delegate_edit，授权对方在 scopedDirs 目录内编辑代码并验收）。不要粘贴整段长代码，直接引用共享磁盘上的文件路径与契约。",
  inputSchema: {
    type: "object",
    properties: {
      toBotId: {
        type: "string",
        description: "目标 Peer Bot 的 ID（如 bot-xxx）或精确名称",
      },
      mode: {
        type: "string",
        enum: ["consult", "delegate_edit"],
        description: "consult=只读咨询（不改文件）；delegate_edit=授权在 scopedDirs 内修改代码",
      },
      goal: {
        type: "string",
        description: "自包含的协同目标与上下文（指明文件路径、背景与问题）",
      },
      scopedDirs: {
        type: "array",
        items: { type: "string" },
        description: "可选：限定目标 Bot 本次查阅或允许编辑的目录路径列表",
      },
      acceptance: {
        type: "string",
        description: "可选：完成标准或需要跑的验证命令",
      },
    },
    required: ["toBotId", "goal"],
  },
};

export const BLACKBOARD_READ_TOOL: BotMcpToolDefinition = {
  name: "blackboard_read",
  description:
    "读取单沙箱跨 Bot 共享黑板（Blackboard）：不传 key 时列出全部黑板条目摘要与当前全局目录写租约；传入 key 时读取对应契约/产物的完整内容。",
  inputSchema: {
    type: "object",
    properties: {
      key: {
        type: "string",
        description: "可选：黑板条目 key（如 api-contract/workspace-scope）",
      },
    },
  },
};

export const BLACKBOARD_WRITE_TOOL: BotMcpToolDefinition = {
  name: "blackboard_write",
  description:
    "向单沙箱跨 Bot 共享黑板写入或更新一条结构化契约、任务交接单或产物索引（传递文件路径、接口定义和结论，避免跨 Bot 对话刷屏）。",
  inputSchema: {
    type: "object",
    properties: {
      key: {
        type: "string",
        description: "黑板条目唯一标识（仅限字母、数字及 . _ : / -，如 contract/auth-v2）",
      },
      title: {
        type: "string",
        description: "可选：简短可读标题",
      },
      content: {
        type: "string",
        description: "黑板正文（契约字段、变更文件路径、待办或验收结论）",
      },
      scopedDirs: {
        type: "array",
        items: { type: "string" },
        description: "可选：关联的目录路径列表",
      },
    },
    required: ["key", "content"],
  },
};

export const SEND_MESSAGE_TOOL: BotMcpToolDefinition = {
  name: "send_message",
  description:
    "主流 Agent 原生异步邮箱（Mailbox）投递工具：向团队内任意上级、负责人或员工发送结构化邮件（assign=任务委派、report=完成汇报、ask=技术请求、notice=通知）。非阻塞落盘，收件方空闲时自动唤醒处理；汇报（report）闭环后无需再发客套回执。",
  inputSchema: {
    type: "object",
    properties: {
      to: {
        type: "string",
        description: "收件方 Agent Bot 的 ID（如 bot-xxx）或精确名称",
      },
      kind: {
        type: "string",
        enum: ["assign", "report", "ask", "notice"],
        description: "信件类型：assign(委派) / report(向上汇报结果) / ask(请求协助) / notice(知会)",
      },
      subject: {
        type: "string",
        description: "简短邮件标题",
      },
      body: {
        type: "string",
        description: "正文（写清结论、目标、涉及的文件路径或任务契约，不粘贴冗长原始日志）",
      },
      taskId: {
        type: "string",
        description: "可选：关联的蜂群任务 ID（如 task-xxx）",
      },
      guidedDirs: {
        type: "array",
        items: { type: "string" },
        description: "可选：引导对方本轮聚焦的文件夹列表",
      },
      autoWake: {
        type: "boolean",
        description: "可选：是否自动唤醒空闲收件方（默认 true；纯抄送备忘可传 false）",
      },
    },
    required: ["to", "body"],
  },
};

export const CHECK_MAILBOX_TOOL: BotMcpToolDefinition = {
  name: "check_mailbox",
  description: "读取当前 Agent Bot 自己的持久化收件箱信件（默认优先看未读，可选标记已读）。",
  inputSchema: {
    type: "object",
    properties: {
      status: {
        type: "string",
        enum: ["unread", "read", "all"],
        description: "筛选状态，默认 all",
      },
      markAsRead: {
        type: "boolean",
        description: "是否将读取到的未读邮件标记为已读，默认 true",
      },
      limit: {
        type: "number",
        description: "返回条数，默认 20",
      },
    },
  },
};

export const GET_ORG_CHART_TOOL: BotMcpToolDefinition = {
  name: "get_org_chart",
  description:
    "查看三层层级蜂群完整组织架构图（L1 领导人 leader → L2 负责人 lead → L3 专职员工 worker）、汇报上下级关系、各自岗位职责、未读邮件数及任务看板统计。",
  inputSchema: {
    type: "object",
    properties: {},
  },
};

export const LIST_TEAM_TASKS_TOOL: BotMcpToolDefinition = {
  name: "list_team_tasks",
  description: "查询蜂群共享任务看板（可按执行人 assigneeBotId 或状态过滤）。",
  inputSchema: {
    type: "object",
    properties: {
      assigneeBotId: {
        type: "string",
        description: "可选：按执行人 Bot ID 过滤（传 'me' 查看分配给自己的任务）",
      },
      status: {
        type: "string",
        enum: ["pending", "in_progress", "review", "completed", "blocked"],
        description: "可选：按任务状态过滤",
      },
    },
  },
};

export const UPDATE_TASK_STATUS_TOOL: BotMcpToolDefinition = {
  name: "update_task_status",
  description: "更新蜂群任务看板上指定任务的执行状态（in_progress / review / completed / blocked）及产出摘要。",
  inputSchema: {
    type: "object",
    properties: {
      taskId: {
        type: "string",
        description: "任务单 ID（如 task-xxx）",
      },
      status: {
        type: "string",
        enum: ["pending", "in_progress", "review", "completed", "blocked"],
        description: "最新任务状态",
      },
      resultSummary: {
        type: "string",
        description: "可选：阶段进展、验收结论或变更文件清单",
      },
    },
    required: ["taskId", "status"],
  },
};

export const CREATE_TEAM_TASK_TOOL: BotMcpToolDefinition = {
  name: "create_team_task",
  description:
    "【L1 领导人 & L2 负责人专属】在蜂群任务看板创建并分派子任务给下属 Agent（默认自动投递 assign 邮件并唤醒执行人）。",
  inputSchema: {
    type: "object",
    properties: {
      title: {
        type: "string",
        description: "任务标题",
      },
      description: {
        type: "string",
        description: "具体任务说明与上下文文件路径",
      },
      acceptance: {
        type: "string",
        description: "验收条件或测试命令",
      },
      assignee: {
        type: "string",
        description: "执行人 Bot ID 或精确名称（L2 负责人仅限派给本组直属员工）",
      },
      parentTaskId: {
        type: "string",
        description: "可选：父任务 ID",
      },
      guidedDirs: {
        type: "array",
        items: { type: "string" },
        description: "可选：引导聚焦的文件夹列表",
      },
      notifyAssignee: {
        type: "boolean",
        description: "可选：是否同步发邮件唤醒执行人（默认 true）",
      },
    },
    required: ["title", "assignee"],
  },
};

export const RECRUIT_AGENT_TOOL: BotMcpToolDefinition = {
  name: "recruit_agent",
  description:
    "【仅 L1 领导人 leader 专属】按项目实际需求动态建立新的 L2 负责人（lead）或 L3 专职员工（worker）Agent Bot，设置其岗位头衔、汇报上级与引导文件夹并启动上岗。",
  inputSchema: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description: "新 Agent 名称（如 '前端负责人'、'接口联调员工'）",
      },
      tier: {
        type: "string",
        enum: ["lead", "worker"],
        description: "组织层级：lead=L2 领域负责人；worker=L3 专职员工",
      },
      roleTitle: {
        type: "string",
        description: "岗位头衔（如 'Web 交互负责人'、'测试回归工程师'）",
      },
      description: {
        type: "string",
        description: "职责边界说明",
      },
      reportsTo: {
        type: "string",
        description: "可选：直属上级 Bot ID 或名称（省略则默认直接向当前领导人汇报）",
      },
      framework: {
        type: "string",
        enum: ["antigravity", "claude-code", "codex", "custom"],
        description: "可选：底层 Agent 框架（省略则继承当前领导人框架）",
      },
      guidedDirs: {
        type: "array",
        items: { type: "string" },
        description: "可选：初始引导聚焦的目录路径列表",
      },
    },
    required: ["name", "tier"],
  },
};

export const ASSIGN_TEAM_ROLE_TOOL: BotMcpToolDefinition = {
  name: "assign_team_role",
  description:
    "【L1 领导人专属】调整已有 Agent 的组织层级（lead / worker）、直属汇报上级（reportsTo）或岗位头衔（roleTitle）。",
  inputSchema: {
    type: "object",
    properties: {
      targetBotId: {
        type: "string",
        description: "目标 Agent Bot ID 或精确名称",
      },
      tier: {
        type: "string",
        enum: ["leader", "lead", "worker"],
        description: "可选：新组织层级",
      },
      reportsTo: {
        type: "string",
        description: "可选：新直属上级 Bot ID 或名称",
      },
      roleTitle: {
        type: "string",
        description: "可选：新岗位头衔",
      },
    },
    required: ["targetBotId"],
  },
};

export const WECHAT_SEND_FILE_TOOL: BotMcpToolDefinition = {
  name: "wechat_send_file",
  description:
    "通过当前 Bot 绑定的微信账号向用户发送图片或文件（如网页截图、报告文件等）。本地路径须位于 Hub sendable 目录、DevTailor 截图目录或本 Bot 媒体目录下；也支持 http/https URL。",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "本地文件路径（sendable / devtailor images / bot media 下）或 http(s) URL",
      },
    },
    required: ["path"],
  },
};

export const WECHAT_SEND_VOICE_TOOL: BotMcpToolDefinition = {
  name: "wechat_send_voice",
  description:
    "通过当前 Bot 绑定的微信账号发送语音消息（依赖 Hub TTS Hook 合成音频后作为附件发出）。",
  inputSchema: {
    type: "object",
    properties: {
      text: {
        type: "string",
        description: "要合成为语音的中文/英文文本",
      },
    },
    required: ["text"],
  },
};

export const DINGTALK_SEND_FILE_TOOL: BotMcpToolDefinition = {
  name: "dingtalk_send_file",
  description:
    "通过当前 Bot 绑定的钉钉机器人向当前或指定会话发送图片或文件。本地路径须位于 Hub sendable 目录、DevTailor 截图目录或本 Bot 媒体目录下。",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "本地文件路径或 http(s) 图片 URL",
      },
      to: {
        type: "string",
        description: "可选：目标会话 ID 或用户 staffId，省略则发给最近一次交互会话",
      },
    },
    required: ["path"],
  },
};

export const FEISHU_SEND_FILE_TOOL: BotMcpToolDefinition = {
  name: "feishu_send_file",
  description:
    "通过当前 Bot 绑定的飞书应用向当前或指定会话发送图片或文件。本地路径须位于 Hub sendable 目录、DevTailor 截图目录或本 Bot 媒体目录下。",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "本地文件路径",
      },
      to: {
        type: "string",
        description: "可选：飞书 chat_id (oc_*) 或 open_id (ou_*)，省略则发给最近一次交互会话",
      },
    },
    required: ["path"],
  },
};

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
      const text = typeof args.text === "string" ? args.text.trim() : "";
      if (!text) {
        return {
          isError: true,
          content: [{ type: "text", text: "text 不能为空" }],
        };
      }
      try {
        const outcome = await ctx.manager.deliverToolReply(ctx.botId, text);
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
      const rawLimit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.floor(args.limit) : 30;
      const limit = Math.max(1, Math.min(200, rawLimit));
      const channelFilter = typeof args.channel === "string" ? args.channel.trim().toLowerCase() : "";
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

    if (name === "get_org_chart") {
      return {
        content: [{ type: "text", text: JSON.stringify(ctx.manager.getOrgChart(), null, 2) }],
      };
    }

    if (name === "send_message") {
      if (lockedCheck()) {
        return { isError: true, content: [{ type: "text", text: "Hub 已锁定，禁止发送跨 Bot 邮件" }] };
      }
      const to = typeof args.to === "string" ? args.to.trim() : "";
      const body = typeof args.body === "string" ? args.body.trim() : "";
      if (!to || !body) {
        return { isError: true, content: [{ type: "text", text: "to 与 body 不能为空" }] };
      }
      const kindRaw = typeof args.kind === "string" ? args.kind.trim() : "ask";
      const validKinds = new Set<MailboxMessageKind>(["assign", "report", "ask", "notice"]);
      const kind: MailboxMessageKind = validKinds.has(kindRaw as MailboxMessageKind)
        ? (kindRaw as MailboxMessageKind)
        : "ask";
      const subject = typeof args.subject === "string" ? args.subject : undefined;
      const taskId = typeof args.taskId === "string" ? args.taskId : undefined;
      const guidedDirs = Array.isArray(args.guidedDirs)
        ? args.guidedDirs.filter((d): d is string => typeof d === "string" && d.trim().length > 0)
        : undefined;
      const autoWake = typeof args.autoWake === "boolean" ? args.autoWake : true;

      try {
        const result = ctx.manager.sendMailboxMessage({
          fromBotId: ctx.botId,
          to,
          kind,
          subject,
          body,
          taskId,
          guidedDirs,
          autoWake,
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
      const statusRaw = typeof args.status === "string" ? args.status.trim() : "all";
      const status: "unread" | "read" | "all" =
        statusRaw === "unread" || statusRaw === "read" ? statusRaw : "all";
      const limit =
        typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.floor(args.limit) : 20;
      const markAsRead = args.markAsRead !== false;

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
      const rawAssignee = typeof args.assigneeBotId === "string" ? args.assigneeBotId.trim() : "";
      const assigneeBotId = rawAssignee === "me" ? ctx.botId : rawAssignee || undefined;
      const rawStatus = typeof args.status === "string" ? args.status.trim() : "";
      const validStatuses = new Set<SwarmTaskStatus>([
        "pending",
        "in_progress",
        "review",
        "completed",
        "blocked",
      ]);
      const status = validStatuses.has(rawStatus as SwarmTaskStatus)
        ? (rawStatus as SwarmTaskStatus)
        : undefined;
      const tasks = ctx.manager.store.listSwarmTasks({ assigneeBotId, status });
      return {
        content: [{ type: "text", text: JSON.stringify({ tasks }, null, 2) }],
      };
    }

    if (name === "update_task_status") {
      if (lockedCheck()) {
        return { isError: true, content: [{ type: "text", text: "Hub 已锁定，禁止更新任务状态" }] };
      }
      const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
      const status = typeof args.status === "string" ? (args.status.trim() as SwarmTaskStatus) : undefined;
      if (!taskId || !status) {
        return { isError: true, content: [{ type: "text", text: "taskId 与 status 不能为空" }] };
      }
      const resultSummary = typeof args.resultSummary === "string" ? args.resultSummary : undefined;
      try {
        const task = ctx.manager.store.updateSwarmTask(taskId, { status, resultSummary });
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
      const title = typeof args.title === "string" ? args.title.trim() : "";
      const assignee = typeof args.assignee === "string" ? args.assignee.trim() : "";
      if (!title || !assignee) {
        return { isError: true, content: [{ type: "text", text: "title 与 assignee 不能为空" }] };
      }
      try {
        const res = ctx.manager.createTeamTask(ctx.botId, {
          title,
          description: typeof args.description === "string" ? args.description : undefined,
          acceptance: typeof args.acceptance === "string" ? args.acceptance : undefined,
          assignee,
          parentTaskId: typeof args.parentTaskId === "string" ? args.parentTaskId : undefined,
          guidedDirs: Array.isArray(args.guidedDirs)
            ? args.guidedDirs.filter((d): d is string => typeof d === "string" && d.trim().length > 0)
            : undefined,
          notifyAssignee: typeof args.notifyAssignee === "boolean" ? args.notifyAssignee : true,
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
      const botName = typeof args.name === "string" ? args.name.trim() : "";
      const tier = args.tier === "lead" || args.tier === "worker" ? args.tier : null;
      if (!botName || !tier) {
        return {
          isError: true,
          content: [{ type: "text", text: "name 不能为空，且 tier 须为 lead 或 worker" }],
        };
      }
      const fwRaw = typeof args.framework === "string" ? args.framework.trim() : undefined;
      const validFws = new Set<AgentFrameworkId>(["antigravity", "claude-code", "codex", "custom"]);
      const framework = fwRaw && validFws.has(fwRaw as AgentFrameworkId) ? (fwRaw as AgentFrameworkId) : undefined;

      try {
        const created = await ctx.manager.recruitAgentStaff(ctx.botId, {
          name: botName,
          tier,
          roleTitle: typeof args.roleTitle === "string" ? args.roleTitle : undefined,
          description: typeof args.description === "string" ? args.description : undefined,
          reportsTo: typeof args.reportsTo === "string" ? args.reportsTo : undefined,
          framework,
          guidedDirs: Array.isArray(args.guidedDirs)
            ? args.guidedDirs.filter((d): d is string => typeof d === "string" && d.trim().length > 0)
            : undefined,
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
      const targetBotId = typeof args.targetBotId === "string" ? args.targetBotId.trim() : "";
      if (!targetBotId) {
        return { isError: true, content: [{ type: "text", text: "targetBotId 不能为空" }] };
      }
      const tierRaw = typeof args.tier === "string" ? args.tier.trim() : undefined;
      const validTiers = new Set<BotRoleTier>(["leader", "lead", "worker"]);
      const tier = tierRaw && validTiers.has(tierRaw as BotRoleTier) ? (tierRaw as BotRoleTier) : undefined;
      try {
        const updated = await ctx.manager.assignTeamRole(ctx.botId, {
          targetBotId,
          tier,
          reportsTo: typeof args.reportsTo === "string" ? args.reportsTo : undefined,
          roleTitle: typeof args.roleTitle === "string" ? args.roleTitle : undefined,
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
  label: "单沙箱跨 Bot 协同与黑板",
  alwaysEnabled: true,
  listTools: () => [
    LIST_PEER_BOTS_TOOL,
    COLLABORATE_WITH_BOT_TOOL,
    BLACKBOARD_READ_TOOL,
    BLACKBOARD_WRITE_TOOL,
  ],
  async callTool(ctx, name, args) {
    if (
      name !== "list_peer_bots" &&
      name !== "collaborate_with_bot" &&
      name !== "blackboard_read" &&
      name !== "blackboard_write"
    ) {
      return null;
    }

    const lockedCheck = ctx.isHubLocked ?? isLocked;

    if (name === "list_peer_bots") {
      const views = ctx.manager.listBotViews();
      const peers = views.filter((v) => v.bot.id !== ctx.botId);
      if (peers.length === 0) {
        return {
          content: [{ type: "text", text: "当前 Hub 内暂无其他 Agent Bot。" }],
        };
      }
      const payload = peers.map((v) => ({
        botId: v.bot.id,
        name: v.bot.name,
        description: v.bot.description || "(未填写职责说明)",
        framework: v.bot.framework,
        enabled: v.bot.enabled,
        status: v.runtime.status,
        activeTurns: v.runtime.activeTurns,
        selectedDirs: v.selectedDirs,
        lockedWriteDirs: v.runtime.lockedWriteDirs ?? [],
      }));
      return {
        content: [{ type: "text", text: JSON.stringify({ peers: payload }, null, 2) }],
      };
    }

    if (name === "collaborate_with_bot") {
      if (lockedCheck()) {
        return { isError: true, content: [{ type: "text", text: "Hub 已锁定，禁止跨 Bot 协同调用" }] };
      }
      const rawTarget = typeof args.toBotId === "string" ? args.toBotId.trim() : "";
      const goal = typeof args.goal === "string" ? args.goal.trim() : "";
      if (!rawTarget || !goal) {
        return { isError: true, content: [{ type: "text", text: "toBotId 与 goal 不能为空" }] };
      }
      const modeRaw = typeof args.mode === "string" ? args.mode.trim() : "consult";
      if (modeRaw !== "consult" && modeRaw !== "delegate_edit") {
        return {
          isError: true,
          content: [{ type: "text", text: `不支持的协同模式: ${modeRaw}（仅支持 consult 或 delegate_edit）` }],
        };
      }
      const allBots = ctx.manager.store.listBots();
      const targetBot =
        allBots.find((b) => b.id === rawTarget) ??
        allBots.find((b) => b.name.toLowerCase() === rawTarget.toLowerCase());
      if (!targetBot) {
        return {
          isError: true,
          content: [{ type: "text", text: `未找到目标 Agent Bot: ${rawTarget}（可先调用 list_peer_bots 查看）` }],
        };
      }
      const scopedDirs = Array.isArray(args.scopedDirs)
        ? args.scopedDirs.filter((d): d is string => typeof d === "string" && d.trim().length > 0)
        : undefined;
      const acceptance = typeof args.acceptance === "string" ? args.acceptance : undefined;
      try {
        const res = await ctx.manager.collaborateWithBot({
          fromBotId: ctx.botId,
          toBotId: targetBot.id,
          mode: modeRaw,
          goal,
          scopedDirs,
          acceptance,
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(res, null, 2),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `跨 Bot 协同失败: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    }

    if (name === "blackboard_read") {
      const key = typeof args.key === "string" ? args.key.trim() : "";
      if (key) {
        const entry = ctx.manager.store.getBlackboardEntry(key);
        if (!entry) {
          return { isError: true, content: [{ type: "text", text: `共享黑板中不存在条目: ${key}` }] };
        }
        return { content: [{ type: "text", text: JSON.stringify(entry, null, 2) }] };
      }
      const entries = ctx.manager.store.listBlackboardEntries().map((e) => ({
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
      const key = typeof args.key === "string" ? args.key.trim() : "";
      const content = typeof args.content === "string" ? args.content.trim() : "";
      const title = typeof args.title === "string" ? args.title.trim() : undefined;
      const scopedDirs = Array.isArray(args.scopedDirs)
        ? args.scopedDirs.filter((d): d is string => typeof d === "string" && d.trim().length > 0)
        : undefined;
      const author = ctx.manager.store.getBot(ctx.botId);
      try {
        const entry = ctx.manager.store.upsertBlackboardEntry({
          key,
          title,
          content,
          authorBotId: ctx.botId,
          authorBotName: author?.name || ctx.botId,
          scopedDirs,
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
      const rawPath = typeof args.path === "string" ? args.path.trim() : "";
      if (!rawPath) {
        return { isError: true, content: [{ type: "text", text: "path 不能为空" }] };
      }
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

    const text = typeof args.text === "string" ? args.text.trim() : "";
    if (!text) {
      return { isError: true, content: [{ type: "text", text: "text 不能为空" }] };
    }
    try {
      const sendVoice = ctx.sendWechatVoice ?? sendTtsAsMp3File;
      await sendVoice(target.baseUrl, target.token, target.toUserId, text, target.contextToken, mediaDir);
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

    const rawPath = typeof args.path === "string" ? args.path.trim() : "";
    if (!rawPath) {
      return { isError: true, content: [{ type: "text", text: "path 不能为空" }] };
    }
    const to = typeof args.to === "string" && args.to.trim() ? args.to.trim() : undefined;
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

    const rawPath = typeof args.path === "string" ? args.path.trim() : "";
    if (!rawPath) {
      return { isError: true, content: [{ type: "text", text: "path 不能为空" }] };
    }
    const to = typeof args.to === "string" && args.to.trim() ? args.to.trim() : undefined;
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
