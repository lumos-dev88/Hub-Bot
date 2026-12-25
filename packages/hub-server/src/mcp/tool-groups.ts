/**
 * Hub-Bot — Per-Bot MCP Tool Groups Registry (Zod v4 Single-Source Schemas)
 *
 * Dynamically mounts cohesive tool packs per Bot based on role tier & bound channels:
 *   - `hub-core` (always mounted): `send_channel_reply`, `restart_hub`, `get_chat_history`
 *   - `hub-collab` (always mounted): `blackboard_read`, `blackboard_write`
 *   - `hub-swarm` (always mounted, role-tiered): `send_message`, `check_mailbox`, `get_org_chart`,
 *       `list_team_tasks`, `update_task_status`, plus `create_team_task` (L1/L2) & `recruit_agent`/`assign_team_role` (L1)
 *   - `hub-schedule` (always mounted): `schedule_reminder`, `list_reminders`, `cancel_reminder`
 *   - `hub-inbox` (always mounted): `push_action_item`, `list_action_items`
 *   - `hub-todos` (always mounted): `create_todo`, `list_todos`, `update_todo`
 *   - `hub-tables` (always mounted, role-tiered): `list_tables`, `query_rows`, `get_row` (all tiers);
 *       `define_table_schema`, `upsert_row`, `comment_row` (L1 `leader` only; physical deletes never exposed in MCP)
 *   - `hub-scout` (conditionally mounted when `scout.isConfigured()`): `scout_run`, `scout_status`, `scout_release`, `scout_result`
 *   - `devtailor` (mounted when Bot has >= 1 paired DevTailor device): all 19 browser tools
 *   - `wechat` (mounted when Bot has a bound WeChat account): `wechat_send_file`, `wechat_send_voice`
 *   - `dingtalk` (mounted when Bot has bound DingTalk credentials): `dingtalk_send_file`
 *   - `feishu` (mounted when Bot has bound Feishu credentials): `feishu_send_file`
 */

import fs from "node:fs";
import path from "node:path";
import { isLocked } from "../core/config.js";
import { AppError } from "../core/http.js";
import { validateOutboundLocalFilePath } from "../core/media-guard.js";
import {
  ActionItemCategorySchema,
  AgentFrameworkSchema,
  BotRoleTierSchema,
  MailboxMessageKindSchema,
  RecruitTierSchema,
  SwarmTaskStatusSchema,
  TimerKindSchema,
  TimerRepeatRuleSchema,
  TimerScopeSchema,
  TimerStatusSchema,
  TodoScopeSchema,
  TodoStatusSchema,
  TodoStepInputSchema,
  defineZodMcpTool,
  requiredTrimmedString,
  z,
} from "../core/schema.js";
import { sendTtsAsMp3File, uploadAndSendMedia } from "../channels/wechat/media.js";
import { RESTART_HUB_TOOL, type HubRestartRequest, type HubRestartResponse } from "../bots/hub-restart.js";
import { isInQuietHours } from "../bots/quiet-hours.js";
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

export type BotToolGroupId =
  | "hub-core"
  | "hub-collab"
  | "hub-swarm"
  | "hub-schedule"
  | "hub-inbox"
  | "hub-todos"
  | "hub-tables"
  | "hub-memory"
  | "hub-scout"
  | "channel-voice"
  | BotChannelType;

export interface BotToolGroup {
  id: BotToolGroupId;
  label: string;
  alwaysEnabled?: boolean;
  channelType?: BotChannelType;
  isEnabled?: (ctx: BotToolContext) => boolean;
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

const POST_GROUP_MESSAGE_ZOD = defineZodMcpTool({
  name: "post_group_message",
  description:
    "向当前项目的「# 项目同步群」发送一条简短的进展同步、拍板结论或提问（≤2000 字，长文档请写共享黑板并通过 blackboardRefs 贴指针）。默认全员闭麦零消耗，仅正文中 @Bot名 或 mentions 指定的同项目 Bot 会被唤醒开麦，其余倾听者下次干活时按游标自动增量同频。",
  schema: z.object({
    text: requiredTrimmedString("text").describe("简短发言正文（≤2000 字；可内联 @Bot名 点名开麦）"),
    kind: z
      .enum(["update", "decision", "question", "notice"] as const)
      .optional()
      .describe("可选：发言类型（update=进展默认、decision=拍板、question=提问、notice=公告）"),
    mentions: z
      .array(z.string())
      .optional()
      .describe("可选：额外显式点名开麦的同项目 Bot ID 或精确名称列表（上限 5 个）"),
    blackboardRefs: z
      .array(z.string())
      .optional()
      .describe("可选：关联的共享黑板 key 指针列表（上限 8 个）"),
    taskId: z.string().optional().describe("可选：关联的蜂群任务单 ID"),
  }),
});

const READ_GROUP_MESSAGES_ZOD = defineZodMcpTool({
  name: "read_group_messages",
  description:
    "只读拉取当前项目「# 项目同步群」的历史或未读消息（不修改游标，锁定态可用）。适合需要回溯更早群讨论时按需调用。",
  schema: z.object({
    sinceSeq: z.number().int().min(0).optional().describe("可选：仅拉取 seq 大于该值的增量消息"),
    limit: z.number().int().min(1).max(100).optional().describe("可选：返回条数（1..100，默认 30）"),
    unreadOnly: z.boolean().optional().describe("可选：为 true 时仅返回当前 Bot 未读的群消息"),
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
    deliveryMode: z
      .enum(["wakeup", "passive"] as const)
      .optional()
      .describe("可选：投递模式；wakeup（默认）空闲自动唤醒，passive 静默入箱随对方下次正常回合顺风搭车送达"),
    taskId: z.string().optional().describe("可选：关联的任务单 ID（如 task-xxx）"),
    guidedDirs: z.array(z.string()).optional().describe("可选：引导对方本轮聚焦的文件夹列表"),
    autoWake: z.boolean().optional().describe("可选：是否自动唤醒空闲收件方（默认 true；未传 deliveryMode 时 false 等价 passive）"),
  }),
});

const WAIT_MAILBOX_ZOD = defineZodMcpTool({
  name: "wait_mailbox",
  description:
    "【L1 领导人 & L2 负责人专属】在当前回合内挂起等待同项目下属/队友的新来信（挂起前自动临时让渡目录写租约防死锁，收到匹配来信后直接带回本回合继续衔接，避免拆成新回合）。",
  schema: z.object({
    taskIds: z.array(z.string()).optional().describe("可选：只等待关联这些任务单 ID 的来信"),
    fromBots: z.array(z.string()).optional().describe("可选：只等待来自这些 Bot ID 或精确名称的来信（校验同项目且非自身）"),
    timeoutMs: z
      .number()
      .int()
      .min(5_000)
      .max(120_000)
      .optional()
      .describe("可选：等待超时毫秒数（默认 30000，硬约束 5000..120000 整数）"),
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
    tableRef: z
      .object({
        tableId: requiredTrimmedString("tableRef.tableId").describe("关联的项目多维表格 ID"),
        rowId: requiredTrimmedString("tableRef.rowId").describe("关联的表格行 ID"),
        code: requiredTrimmedString("tableRef.code").describe("关联的表格行编号（如 HUB-1）"),
      })
      .optional()
      .describe("可选：关联到项目多维表格的指定行（将自动实时汇总到行 linkedTasksSummary）"),
    assignee: requiredTrimmedString("assignee").describe("执行人 Bot ID 或精确名称（L2 负责人仅限派给本组直属员工）"),
    parentTaskId: z.string().optional().describe("可选：父任务 ID"),
    blockedBy: z
      .array(z.string())
      .optional()
      .describe("可选：前置依赖任务 ID 列表（同项目 DAG，存在未完成前置时新任务自动置 blocked，前置全部 completed 后自动解锁并派单唤醒）"),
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

const PUBLISH_ANNOUNCEMENT_ZOD = defineZodMcpTool({
  name: "publish_announcement",
  description:
    "【仅 L1 领导人 leader 专属】在当前项目全局公告邮箱中按 key 幂等发布/更新项目级公告，或传 delete=true 下架公告。常驻新人欢迎信可设 pinnedForNewBots=true（每项目最多 5 条，正文上限 1500 字，长文档请写共享黑板并通过 blackboardRefs 引用）；默认静默入箱（autoWake=false，零空跑）。",
  schema: z.object({
    key: requiredTrimmedString("key").describe("公告唯一 key（^[a-zA-Z0-9._:/-]{1,64}$，按 key 幂等覆盖更新）"),
    title: z.string().optional().describe("公告标题（发布/更新必填，最多 120 字符）"),
    body: z.string().optional().describe("公告正文（发布/更新必填，最多 1500 字符；长文档请写黑板并用 blackboardRefs 引用）"),
    pinnedForNewBots: z.boolean().optional().describe("可选：是否为新人常驻必读信（默认 false；每项目活跃上限 5 条）"),
    blackboardRefs: z.array(z.string()).optional().describe("可选：关联的项目共享黑板 key 列表"),
    expiresAt: z.string().nullable().optional().describe("可选：过期时间（ISO 8601 字符串，传 null 清除过期时间）"),
    autoWake: z.boolean().optional().describe("可选：是否立即异步唤醒同项目其他已启用 Bot（默认 false 静默入箱，仅紧急变更传 true）"),
    delete: z.boolean().optional().describe("可选：为 true 时按 key 下架该公告"),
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
  description: "通过当前 Bot 绑定的微信账号发送语音消息（优先使用 Hub 内置 TTS 引擎合成 MP3，未配置时回退旧 TTS Hook）。",
  schema: z.object({
    text: requiredTrimmedString("text").describe("要合成为语音的中文/英文文本"),
    voice: z.string().optional().describe("可选：覆盖默认音色（如 longanlingxin / longanlufeng）"),
    speechRate: z
      .number()
      .finite()
      .min(0.5, "speechRate 不能小于 0.5")
      .max(2.0, "speechRate 不能大于 2.0")
      .optional()
      .describe("可选：语速倍率（0.5..2.0）"),
  }),
});

const SEND_CHANNEL_VOICE_ZOD = defineZodMcpTool({
  name: "send_channel_voice",
  description:
    "通过当前 Bot 已绑定的外部渠道（微信 / 钉钉 / 飞书）合成并发送语音消息。channel 默认 auto（优先当前/最近活跃外部渠道，否则按 wechat→dingtalk→feishu 顺序选择）；钉钉（≤58 秒）与飞书在可用 ffmpeg 时发原生语音条，微信或无 ffmpeg 时自动降级 MP3 音频附件。",
  schema: z.object({
    text: requiredTrimmedString("text")
      .refine((s) => s.length <= 2000, "text 长度不能超过 2000 字符")
      .describe("要合成为语音的文本内容（1..2000 字符）"),
    channel: z
      .enum(["auto", "wechat", "dingtalk", "feishu"] as const)
      .optional()
      .describe("目标外部渠道（默认 auto 自动路由）"),
    to: z.string().optional().describe("可选：指定接收人或群会话 ID，省略则发给最近一次交互会话"),
    voice: z.string().optional().describe("可选：覆盖默认音色 ID"),
    speechRate: z
      .number()
      .finite()
      .min(0.5, "speechRate 不能小于 0.5")
      .max(2.0, "speechRate 不能大于 2.0")
      .optional()
      .describe("可选：语速倍率（0.5..2.0）"),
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

const SCHEDULE_REMINDER_ZOD = defineZodMcpTool({
  name: "schedule_reminder",
  description:
    "创建持久化定时提醒（notify_user，零 Token 到点直推微信）或定时唤醒任务（wake_bot，到点唤醒同项目内目标 Bot）。fireAt（ISO 时间）与 delayMinutes（正数分钟）二选一；L2/L3 严禁创建 personal 作用域任务。",
  schema: z.object({
    title: requiredTrimmedString("title").describe("提醒或唤醒标题"),
    message: z.string().optional().describe("可选：提醒正文或唤醒指令，省略则默认同 title"),
    fireAt: z.string().optional().describe("ISO 8601 触发时间（如 2026-12-25T10:00:00Z），与 delayMinutes 二选一"),
    delayMinutes: z
      .number()
      .finite()
      .positive("delayMinutes 必须是正数")
      .optional()
      .describe("相对当前时间的延迟分钟数（正数），与 fireAt 二选一"),
    kind: TimerKindSchema.optional().describe("任务类型：notify_user（默认，零 Token 推微信）或 wake_bot（唤醒同项目 Bot）"),
    scope: TimerScopeSchema.optional().describe("作用域：workspace（默认）或 personal（仅 L1 领导人可用）"),
    targetBot: z
      .string()
      .optional()
      .describe("可选：目标 Bot ID 或精确名称（wake_bot 时必填；notify_user 时省略则默认当前 Bot）"),
    repeatRule: TimerRepeatRuleSchema.optional().describe("重复周期：none（默认）| daily | weekdays | weekly"),
    urgent: z.boolean().optional().describe("可选：紧急破窗标记，为 true 时夜间免打扰期间仍立即发送微信提醒（默认 false）"),
  }),
});

const LIST_REMINDERS_ZOD = defineZodMcpTool({
  name: "list_reminders",
  description:
    "列出当前可见的持久化定时提醒/定时唤醒任务（L2/L3 仅可查看当前项目 workspace 作用域任务，严禁读取 personal 作用域）。",
  schema: z.object({
    status: TimerStatusSchema.optional().describe("可选：按状态过滤（scheduled / firing / completed / cancelled / expired / failed）"),
    scope: TimerScopeSchema.optional().describe("可选：按作用域过滤（workspace 或 personal；L2/L3 禁止访问 personal）"),
  }),
});

const CANCEL_REMINDER_ZOD = defineZodMcpTool({
  name: "cancel_reminder",
  description: "取消指定 ID 的持久化定时提醒或定时唤醒任务。",
  schema: z.object({
    timerId: requiredTrimmedString("timerId").describe("定时任务 ID（如 tmr-xxx）"),
  }),
});

const PUSH_ACTION_ITEM_ZOD = defineZodMcpTool({
  name: "push_action_item",
  description:
    "向当前项目的 L0「待我处理」Action Queue 推送一条需要人类拍板、审阅或知晓的结构化事项（decision / review / notice）。支持可选 notifyWechat 同步发送微信摘要（推送异常不影响已落盘事项）。",
  schema: z.object({
    category: ActionItemCategorySchema.optional().describe("分类：decision（待拍板）| review（待审阅）| notice（默认，知会）"),
    subject: requiredTrimmedString("subject").describe("事项简短标题"),
    body: requiredTrimmedString("body").describe("事项详细说明、背景或可选方案"),
    taskId: z.string().optional().describe("可选：关联的蜂群任务 ID"),
    quickReplies: z.array(z.string()).optional().describe("可选：建议给用户的快捷回复按钮文案列表（最多 8 项）"),
    notifyWechat: z.boolean().optional().describe("可选：是否同步通过同项目已绑定微信主动推送一条简洁摘要（默认 false）"),
    urgent: z.boolean().optional().describe("可选：紧急破窗标记，为 true 时即使处于夜间免打扰窗口也立即推送微信（默认 false）"),
  }),
});

const LIST_ACTION_ITEMS_ZOD = defineZodMcpTool({
  name: "list_action_items",
  description: "查询当前项目的 L0「待我处理」Action Queue 列表及分类统计（严格隔离在当前项目 workspaceId 内）。",
  schema: z.object({
    category: ActionItemCategorySchema.optional().describe("可选：按分类过滤（decision / review / notice）"),
    status: z
      .enum(["unread", "read", "archived", "snoozed", "all"] as const)
      .optional()
      .describe("可选：按状态过滤；省略时默认不含 archived 与活跃 snoozed"),
    includeSnoozed: z.boolean().optional().describe("可选：是否包含尚未到期的 snoozed 事项（默认 false）"),
    starred: z.boolean().optional().describe("可选：按星标过滤"),
    q: z.string().optional().describe("可选：关键词搜索"),
    limit: z.number().finite().optional().describe("返回条数，默认 50，最大 200"),
  }),
});

const CREATE_TODO_ZOD = defineZodMcpTool({
  name: "create_todo",
  description:
    "在本地轻清单创建待办事项（默认归属当前项目 workspace；L2/L3 严禁创建 personal 作用域）。提供 remindAt 且 createTimer=true 时自动联动创建 notify_user 定时提醒。",
  schema: z.object({
    title: requiredTrimmedString("title").describe("待办标题"),
    notes: z.string().optional().describe("可选：补充备注"),
    scope: TodoScopeSchema.optional().describe("作用域：workspace（默认）或 personal（仅 L1 领导人可用）"),
    myDayDate: z.string().optional().describe("可选：加入「我的一天」日期（YYYY-MM-DD）"),
    starred: z.boolean().optional().describe("可选：是否星标"),
    dueAt: z.string().optional().describe("可选：截止时间（ISO 8601）"),
    remindAt: z.string().optional().describe("可选：提醒时间（ISO 8601）"),
    repeatRule: TimerRepeatRuleSchema.optional().describe("可选：重复周期（none / daily / weekdays / weekly）"),
    urgent: z.boolean().optional().describe("可选：是否紧急（参与自动四象限）"),
    important: z.boolean().optional().describe("可选：是否重要（参与自动四象限）"),
    steps: z.array(TodoStepInputSchema).optional().describe("可选：子步骤列表"),
    linkedBotId: z.string().optional().describe("可选：关联的委派 Bot ID"),
    linkedTaskId: z.string().optional().describe("可选：关联的蜂群任务 ID"),
    createTimer: z.boolean().optional().describe("可选：为 true 且提供 remindAt 时自动创建 notify_user 定时提醒"),
  }),
});

const LIST_TODOS_ZOD = defineZodMcpTool({
  name: "list_todos",
  description:
    "查询本地轻清单（支持 all / my-day / quadrant 三种视图）。L2/L3 仅可读取当前项目 workspace 待办，严禁访问 personal 作用域。",
  schema: z.object({
    view: z.enum(["all", "my-day", "quadrant"] as const).optional().describe("视图模式：all（默认）| my-day | quadrant"),
    scope: z
      .enum(["all", "personal", "workspace"] as const)
      .optional()
      .describe("作用域过滤（L2/L3 禁止传 personal）"),
    status: TodoStatusSchema.optional().describe("可选：按 open / done 过滤（view=all 生效）"),
    date: z.string().optional().describe("可选：my-day 视图基准日期（YYYY-MM-DD）"),
  }),
});

const UPDATE_TODO_ZOD = defineZodMcpTool({
  name: "update_todo",
  description: "更新指定待办事项的状态、步骤、星标、我的一天日期或紧急重要标记（L2/L3 严禁修改 personal 待办）。",
  schema: z.object({
    todoId: requiredTrimmedString("todoId").describe("待办事项 ID（如 todo-xxx）"),
    title: z.string().optional().describe("可选：新标题"),
    notes: z.string().nullable().optional().describe("可选：新备注（传 null 清空）"),
    status: TodoStatusSchema.optional().describe("可选：open 或 done"),
    myDayDate: z.string().nullable().optional().describe("可选：YYYY-MM-DD（传 null 移出我的一天）"),
    starred: z.boolean().optional().describe("可选：星标状态"),
    dueAt: z.string().nullable().optional().describe("可选：ISO 截止时间（传 null 清空）"),
    remindAt: z.string().nullable().optional().describe("可选：ISO 提醒时间（传 null 清空）"),
    repeatRule: TimerRepeatRuleSchema.optional().describe("可选：重复规则"),
    urgent: z.boolean().optional().describe("可选：紧急标记"),
    important: z.boolean().optional().describe("可选：重要标记"),
    steps: z.array(TodoStepInputSchema).optional().describe("可选：替换子步骤列表"),
  }),
});

const SCOUT_TASK_ITEM_SCHEMA = z.object({
  task: requiredTrimmedString("task").describe("具体只读代码快筛指令"),
  dir: z.string().optional().describe("可选：限定该分片的子目录路径"),
  label: z.string().optional().describe("可选：分片可读标签"),
  provider: z.string().optional().describe("可选：指定 Provider 名称"),
  model: z.string().optional().describe("可选：指定模型 ID"),
  leaseId: z.string().optional().describe("可选：续用既有热会话租约 ID"),
  keepAlive: z.boolean().optional().describe("可选：完成后保留热会话租约以复用 KV-Cache（默认 false，一次性任务不占热槽）"),
});

const SCOUT_RUN_ZOD = defineZodMcpTool({
  name: "scout_run",
  description:
    "调用 Hub-Bot 内置并发只读代码快筛引擎执行单路（task）或多路并行扇出（tasks[]）代码定位。支持 waitMs 混合快等（默认 15000ms，传 0 立刻转后台并在整批完成时通过 <scout_results> 自动唤醒）。",
  schema: z.object({
    task: z.string().optional().describe("单路快筛任务说明（与 tasks 二选一）"),
    tasks: z.array(SCOUT_TASK_ITEM_SCHEMA).optional().describe("多路并行快筛分片列表（与 task 二选一）"),
    dir: z.string().optional().describe("可选：默认子目录路径（必须在当前 Bot 允许工作目录内）"),
    provider: z.string().optional().describe("可选：默认 Provider 名称"),
    model: z.string().optional().describe("可选：默认模型 ID"),
    leaseId: z.string().optional().describe("可选：单路任务续用的热会话租约 ID"),
    keepAlive: z.boolean().optional().describe("可选：是否保留热会话租约（默认 false）"),
    waitMs: z
      .number()
      .finite()
      .min(0, "waitMs 不能小于 0")
      .max(120_000, "waitMs 最大 120000")
      .optional()
      .describe("可选：同步快等毫秒数；传 0 立即返回 batchId 转后台"),
  }),
});

const SCOUT_STATUS_ZOD = defineZodMcpTool({
  name: "scout_status",
  description: "查看当前快筛引擎配置（已脱敏）、Provider 状态、双层信号量槽位、当前 Bot 热会话租约与批次进度。",
  schema: z.object({
    probe: z.boolean().optional().describe("可选：是否主动 GET /models 探活各 Provider（默认 false）"),
  }),
});

const SCOUT_RELEASE_ZOD = defineZodMcpTool({
  name: "scout_release",
  description: "主动释放指定热会话租约（leaseId）或取消运行中的快筛批次（batchId），至少填写其一。",
  schema: z.object({
    leaseId: z.string().optional().describe("可选：待释放的热会话租约 ID"),
    batchId: z.string().optional().describe("可选：待取消的快筛批次 ID"),
  }),
});

const SCOUT_RESULT_ZOD = defineZodMcpTool({
  name: "scout_result",
  description: "按 batchId 兜底拉取已完成或进行中的快筛批次结果快照。",
  schema: z.object({
    batchId: requiredTrimmedString("batchId").describe("快筛批次 ID（如 sb-xxx）"),
  }),
});

const PROJECT_STATUS_SEMANTIC_SCHEMA = z.enum(["todo", "active", "review", "done"] as const);
const PROJECT_OPTION_TONE_SCHEMA = z.enum(["neutral", "blue", "orange", "red"] as const);
const PROJECT_COLUMN_TYPE_SCHEMA = z.enum([
  "single_select",
  "multi_select",
  "text",
  "number",
  "date",
  "url_or_ref",
] as const);

const LIST_TABLES_ZOD = defineZodMcpTool({
  name: "list_tables",
  description: "只读列出当前隔离项目下的所有内置多维表格及其行数与 4 语义状态（todo / active / review / done）统计。",
  schema: z.object({}),
});

const QUERY_ROWS_ZOD = defineZodMcpTool({
  name: "query_rows",
  description:
    "只读查询当前项目指定多维表格的行记录（含实时聚合的 linkedTasksSummary），支持按状态、语义态、自定义列筛选、关键词搜索及按 status / single_select 列分组。",
  schema: z.object({
    tableId: requiredTrimmedString("tableId").describe("目标多维表格 ID"),
    statusId: z.string().optional().describe("可选：按精确状态 ID 过滤"),
    semantic: PROJECT_STATUS_SEMANTIC_SCHEMA.optional().describe("可选：按语义态过滤（todo | active | review | done）"),
    filterKey: z.string().optional().describe("可选：按自定义列 key 或 ownerBotId/status 过滤"),
    filterValue: z.string().optional().describe("可选：与 filterKey 搭配的匹配值"),
    q: z.string().optional().describe("可选：按编号、标题、描述或单元格内容模糊搜索"),
    groupBy: z.string().optional().describe("可选：按 'status' 或任意 single_select 列 key 分组返回 groups"),
  }),
});

const GET_ROW_ZOD = defineZodMcpTool({
  name: "get_row",
  description: "只读获取当前项目多维表格指定行的完整详情、评论记录及实时关联的 swarm-tasks 列表。",
  schema: z.object({
    tableId: requiredTrimmedString("tableId").describe("目标多维表格 ID"),
    rowId: requiredTrimmedString("rowId").describe("目标行 ID"),
  }),
});

const DEFINE_TABLE_SCHEMA_ZOD = defineZodMcpTool({
  name: "define_table_schema",
  description:
    "【仅 L1 领导人 leader 专属】在当前项目下创建或演进多维表格 Schema（每项目最多 5 张表、每表最多 12 自定义列；更新自动递增 schemaVersion 并安全保留历史行数据）。",
  schema: z.object({
    tableId: requiredTrimmedString("tableId").describe("表格唯一 ID（^[a-zA-Z0-9_-]{1,48}$）"),
    name: requiredTrimmedString("name").describe("表格名称（最多 60 字符）"),
    description: z.string().nullable().optional().describe("可选：表格用途简介（最多 300 字符）"),
    codePrefix: z.string().optional().describe("可选：行编号前缀（^[A-Z][A-Z0-9]{0,7}$，默认 ITEM）"),
    statusOptions: z
      .array(
        z.object({
          id: requiredTrimmedString("statusOption.id"),
          label: requiredTrimmedString("statusOption.label"),
          semantic: PROJECT_STATUS_SEMANTIC_SCHEMA,
          tone: PROJECT_OPTION_TONE_SCHEMA.optional(),
        }),
      )
      .optional()
      .describe("可选：2..12 个状态选项，必须覆盖至少 1 个 todo 与 1 个 done 语义态"),
    columns: z
      .array(
        z.object({
          key: requiredTrimmedString("column.key"),
          label: requiredTrimmedString("column.label"),
          type: PROJECT_COLUMN_TYPE_SCHEMA,
          options: z
            .array(
              z.object({
                id: requiredTrimmedString("option.id"),
                label: requiredTrimmedString("option.label"),
                tone: PROJECT_OPTION_TONE_SCHEMA.optional(),
              }),
            )
            .optional(),
          required: z.boolean().optional(),
          width: z.number().finite().optional(),
        }),
      )
      .optional()
      .describe("可选：最多 12 个自定义列（6 种类型：single_select / multi_select / text / number / date / url_or_ref）"),
    defaultGroupBy: z.string().nullable().optional().describe("可选：默认分组列（'status' 或某 single_select 列 key）"),
  }),
});

const UPSERT_ROW_ZOD = defineZodMcpTool({
  name: "upsert_row",
  description:
    "【仅 L1 领导人 leader 专属】在当前项目多维表格中新增（省略 rowId）或局部更新（提供 rowId）一行记录；当行进入 review 语义态且显式传 notifyReview=true 时自动推送至 L0「待我处理」Action Queue。",
  schema: z.object({
    tableId: requiredTrimmedString("tableId").describe("目标多维表格 ID"),
    rowId: z.string().optional().describe("可选：传入则更新已有行，省略则新建行并自动分配递增编号"),
    title: z.string().optional().describe("行标题（新建必填，最多 160 字符）"),
    description: z.string().nullable().optional().describe("可选：详细说明（最多 4000 字符，传 null 清空）"),
    statusId: z.string().optional().describe("可选：状态选项 ID（须属于当前表的 statusOptions）"),
    cells: z
      .record(z.string(), z.union([z.string(), z.number().finite(), z.array(z.string()), z.null()]))
      .optional()
      .describe("可选：按列 Schema 严格校验的自定义单元格键值（传 null 清空该单元格）"),
    ownerBotId: z.string().nullable().optional().describe("可选：负责 Bot ID"),
    ownerName: z.string().nullable().optional().describe("可选：负责人显示名"),
    blackboardRefs: z.array(z.string()).nullable().optional().describe("可选：关联的黑板文档 key 列表"),
    externalRef: z
      .object({
        provider: requiredTrimmedString("externalRef.provider"),
        id: requiredTrimmedString("externalRef.id"),
        url: z.string().optional(),
      })
      .nullable()
      .optional()
      .describe("可选：外部引用（如 GitHub Issue / PR / 飞书文档）"),
    notifyReview: z
      .boolean()
      .optional()
      .describe("可选：当行状态处于 review 语义态时自动向「待我处理」推一条待验收卡片（默认 false）"),
  }),
});

const COMMENT_ROW_ZOD = defineZodMcpTool({
  name: "comment_row",
  description: "【仅 L1 领导人 leader 专属】在当前项目多维表格指定行追加一条留痕评论（每行保留最新 100 条）。",
  schema: z.object({
    tableId: requiredTrimmedString("tableId").describe("目标多维表格 ID"),
    rowId: requiredTrimmedString("rowId").describe("目标行 ID"),
    text: requiredTrimmedString("text").describe("评论内容（最多 2000 字符）"),
  }),
});

// Export generated tool definitions for external consumers / tests
export const SEND_CHANNEL_REPLY_TOOL: BotMcpToolDefinition = SEND_CHANNEL_REPLY_ZOD.definition;
export const GET_CHAT_HISTORY_TOOL: BotMcpToolDefinition = GET_CHAT_HISTORY_ZOD.definition;
export const BLACKBOARD_READ_TOOL: BotMcpToolDefinition = BLACKBOARD_READ_ZOD.definition;
export const BLACKBOARD_WRITE_TOOL: BotMcpToolDefinition = BLACKBOARD_WRITE_ZOD.definition;
export const POST_GROUP_MESSAGE_TOOL: BotMcpToolDefinition = POST_GROUP_MESSAGE_ZOD.definition;
export const READ_GROUP_MESSAGES_TOOL: BotMcpToolDefinition = READ_GROUP_MESSAGES_ZOD.definition;
export const SEND_MESSAGE_TOOL: BotMcpToolDefinition = SEND_MESSAGE_ZOD.definition;
export const WAIT_MAILBOX_TOOL: BotMcpToolDefinition = WAIT_MAILBOX_ZOD.definition;
export const CHECK_MAILBOX_TOOL: BotMcpToolDefinition = CHECK_MAILBOX_ZOD.definition;
export const GET_ORG_CHART_TOOL: BotMcpToolDefinition = GET_ORG_CHART_ZOD.definition;
export const LIST_TEAM_TASKS_TOOL: BotMcpToolDefinition = LIST_TEAM_TASKS_ZOD.definition;
export const UPDATE_TASK_STATUS_TOOL: BotMcpToolDefinition = UPDATE_TASK_STATUS_ZOD.definition;
export const CREATE_TEAM_TASK_TOOL: BotMcpToolDefinition = CREATE_TEAM_TASK_ZOD.definition;
export const RECRUIT_AGENT_TOOL: BotMcpToolDefinition = RECRUIT_AGENT_ZOD.definition;
export const ASSIGN_TEAM_ROLE_TOOL: BotMcpToolDefinition = ASSIGN_TEAM_ROLE_ZOD.definition;
export const PUBLISH_ANNOUNCEMENT_TOOL: BotMcpToolDefinition = PUBLISH_ANNOUNCEMENT_ZOD.definition;
export const WECHAT_SEND_FILE_TOOL: BotMcpToolDefinition = WECHAT_SEND_FILE_ZOD.definition;
export const WECHAT_SEND_VOICE_TOOL: BotMcpToolDefinition = WECHAT_SEND_VOICE_ZOD.definition;
const SEND_CHANNEL_VOICE_TOOL: BotMcpToolDefinition = SEND_CHANNEL_VOICE_ZOD.definition;
export const DINGTALK_SEND_FILE_TOOL: BotMcpToolDefinition = DINGTALK_SEND_FILE_ZOD.definition;
export const FEISHU_SEND_FILE_TOOL: BotMcpToolDefinition = FEISHU_SEND_FILE_ZOD.definition;
export const SCHEDULE_REMINDER_TOOL: BotMcpToolDefinition = SCHEDULE_REMINDER_ZOD.definition;
export const LIST_REMINDERS_TOOL: BotMcpToolDefinition = LIST_REMINDERS_ZOD.definition;
export const CANCEL_REMINDER_TOOL: BotMcpToolDefinition = CANCEL_REMINDER_ZOD.definition;
export const PUSH_ACTION_ITEM_TOOL: BotMcpToolDefinition = PUSH_ACTION_ITEM_ZOD.definition;
export const LIST_ACTION_ITEMS_TOOL: BotMcpToolDefinition = LIST_ACTION_ITEMS_ZOD.definition;
export const CREATE_TODO_TOOL: BotMcpToolDefinition = CREATE_TODO_ZOD.definition;
export const LIST_TODOS_TOOL: BotMcpToolDefinition = LIST_TODOS_ZOD.definition;
export const UPDATE_TODO_TOOL: BotMcpToolDefinition = UPDATE_TODO_ZOD.definition;
export const SCOUT_RUN_TOOL: BotMcpToolDefinition = SCOUT_RUN_ZOD.definition;
export const SCOUT_STATUS_TOOL: BotMcpToolDefinition = SCOUT_STATUS_ZOD.definition;
export const SCOUT_RELEASE_TOOL: BotMcpToolDefinition = SCOUT_RELEASE_ZOD.definition;
export const SCOUT_RESULT_TOOL: BotMcpToolDefinition = SCOUT_RESULT_ZOD.definition;
export const LIST_TABLES_TOOL: BotMcpToolDefinition = LIST_TABLES_ZOD.definition;
export const QUERY_ROWS_TOOL: BotMcpToolDefinition = QUERY_ROWS_ZOD.definition;
export const GET_ROW_TOOL: BotMcpToolDefinition = GET_ROW_ZOD.definition;
export const DEFINE_TABLE_SCHEMA_TOOL: BotMcpToolDefinition = DEFINE_TABLE_SCHEMA_ZOD.definition;
export const UPSERT_ROW_TOOL: BotMcpToolDefinition = UPSERT_ROW_ZOD.definition;
export const COMMENT_ROW_TOOL: BotMcpToolDefinition = COMMENT_ROW_ZOD.definition;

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
    const lockedCheck = ctx.isHubLocked ?? isLocked;

    if (name === "send_channel_reply") {
      if (lockedCheck()) {
        return {
          isError: true,
          content: [{ type: "text", text: "发送失败: [423 HUB_LOCKED] Hub 当前已锁定，禁止向外发送渠道回复" }],
        };
      }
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
      if (lockedCheck()) {
        return {
          isError: true,
          content: [{ type: "text", text: "重启被拒绝: [423 HUB_LOCKED] Hub 当前已锁定，请先解除锁定后再执行重启" }],
        };
      }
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
      return [...base, WAIT_MAILBOX_TOOL, CREATE_TEAM_TASK_TOOL];
    }
    if (tier === "leader") {
      return [
        ...base,
        WAIT_MAILBOX_TOOL,
        CREATE_TEAM_TASK_TOOL,
        RECRUIT_AGENT_TOOL,
        ASSIGN_TEAM_ROLE_TOOL,
        PUBLISH_ANNOUNCEMENT_TOOL,
      ];
    }
    return base;
  },
  async callTool(ctx, name, args) {
    const swarmToolNames = new Set([
      "send_message",
      "wait_mailbox",
      "check_mailbox",
      "get_org_chart",
      "list_team_tasks",
      "update_task_status",
      "create_team_task",
      "recruit_agent",
      "assign_team_role",
      "publish_announcement",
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
      const { to, body, kind, deliveryMode, subject, taskId, guidedDirs, autoWake } = parsed.data;
      try {
        const result = ctx.manager.sendMailboxMessage({
          fromBotId: ctx.botId,
          to,
          kind: kind ?? "notice",
          deliveryMode,
          subject,
          body,
          taskId,
          guidedDirs: cleanDirList(guidedDirs),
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

    if (name === "wait_mailbox") {
      const parsed = WAIT_MAILBOX_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const res = await ctx.manager.waitForMailboxMessages(ctx.botId, {
          taskIds: parsed.data.taskIds,
          fromBots: parsed.data.fromBots,
          timeoutMs: parsed.data.timeoutMs,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        };
      } catch (err) {
        if (err instanceof AppError) {
          return {
            isError: true,
            content: [{ type: "text", text: `等待邮箱失败: [${err.status} ${err.code}] ${err.message}` }],
          };
        }
        return {
          isError: true,
          content: [{ type: "text", text: `等待邮箱失败: ${err instanceof Error ? err.message : String(err)}` }],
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
        const selfBot = ctx.manager.store.getBot(ctx.botId);
        const messages = ctx.manager.store.listMailboxMessages(ctx.botId, { status, limit });
        if (markAsRead && messages.some((m) => m.status === "unread")) {
          ctx.manager.store.consumeUnreadMailbox(
            ctx.botId,
            messages.filter((m) => m.status === "unread").map((m) => m.id),
          );
        }
        const unreadAnnouncements = selfBot
          ? markAsRead
            ? ctx.manager.announcements.consumeUnreadForBot(selfBot.workspaceId, ctx.botId, selfBot.createdAt)
            : ctx.manager.announcements.peekUnreadForBot(selfBot.workspaceId, ctx.botId, selfBot.createdAt)
          : [];
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  unreadRemaining: ctx.manager.store.countUnreadMailbox(ctx.botId),
                  messages,
                  unreadAnnouncements,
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
        const task = ctx.manager.updateTeamTask(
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
          tableRef: parsed.data.tableRef,
          assignee: parsed.data.assignee,
          parentTaskId: parsed.data.parentTaskId,
          blockedBy: parsed.data.blockedBy,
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

    if (name === "publish_announcement") {
      if (lockedCheck()) {
        return {
          isError: true,
          content: [{ type: "text", text: "发布项目公告失败: [423 HUB_LOCKED] Hub 已锁定，禁止发布或下架项目全局公告" }],
        };
      }
      const parsed = PUBLISH_ANNOUNCEMENT_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      const selfBot = ctx.manager.store.getBot(ctx.botId);
      if (!selfBot) {
        return {
          isError: true,
          content: [{ type: "text", text: `发布项目公告失败: Bot 不存在 (${ctx.botId})` }],
        };
      }
      if (selfBot.tier !== "leader") {
        return {
          isError: true,
          content: [{ type: "text", text: "发布项目公告失败: [403 FORBIDDEN] 仅 L1 领导人（leader）可发布或下架项目全局公告" }],
        };
      }
      try {
        if (parsed.data.delete === true) {
          const removed = ctx.manager.deleteWorkspaceAnnouncement({
            workspaceId: selfBot.workspaceId,
            key: parsed.data.key,
            callerBotId: ctx.botId,
          });
          return {
            content: [{ type: "text", text: JSON.stringify(removed, null, 2) }],
          };
        }
        const result = ctx.manager.publishWorkspaceAnnouncement({
          workspaceId: selfBot.workspaceId,
          key: parsed.data.key,
          title: parsed.data.title ?? "",
          body: parsed.data.body ?? "",
          pinnedForNewBots: parsed.data.pinnedForNewBots,
          blackboardRefs: parsed.data.blackboardRefs,
          expiresAt: parsed.data.expiresAt,
          autoWake: parsed.data.autoWake ?? false,
          callerBotId: ctx.botId,
          callerName: selfBot.name,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `发布项目公告失败: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    }

    return null;
  },
};

const HUB_COLLAB_GROUP: BotToolGroup = {
  id: "hub-collab",
  label: "跨 Bot 共享黑板与项目同步群",
  alwaysEnabled: true,
  listTools: () => [
    BLACKBOARD_READ_TOOL,
    BLACKBOARD_WRITE_TOOL,
    POST_GROUP_MESSAGE_TOOL,
    READ_GROUP_MESSAGES_TOOL,
  ],
  async callTool(ctx, name, args) {
    if (
      name !== "blackboard_read" &&
      name !== "blackboard_write" &&
      name !== "post_group_message" &&
      name !== "read_group_messages"
    ) {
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

    if (name === "post_group_message") {
      if (lockedCheck()) {
        return { isError: true, content: [{ type: "text", text: MCP_LOCKED_ERROR_TEXT }] };
      }
      const parsed = POST_GROUP_MESSAGE_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      const author = ctx.manager.store.getBot(ctx.botId);
      if (!author) {
        return { isError: true, content: [{ type: "text", text: `发言方 Bot 不存在: ${ctx.botId}` }] };
      }
      try {
        const res = ctx.manager.postWorkspaceGroupMessage({
          workspaceId: author.workspaceId,
          senderType: "bot",
          senderId: author.id,
          senderName: author.name,
          kind: parsed.data.kind,
          text: parsed.data.text,
          mentions: parsed.data.mentions,
          blackboardRefs: parsed.data.blackboardRefs,
          taskId: parsed.data.taskId,
        });
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `向项目同步群发言失败: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    }

    if (name === "read_group_messages") {
      const parsed = READ_GROUP_MESSAGES_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const res = ctx.manager.readBotGroupMessages(ctx.botId, {
          sinceSeq: parsed.data.sinceSeq,
          limit: parsed.data.limit,
          unreadOnly: parsed.data.unreadOnly,
        });
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `读取项目同步群失败: ${err instanceof Error ? err.message : String(err)}` }],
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
    if (lockedCheck() && !READ_ONLY_MCP_TOOLS.has(name)) {
      return {
        isError: true,
        content: [{ type: "text", text: MCP_LOCKED_ERROR_TEXT }],
      };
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
      if (ctx.sendWechatVoice) {
        await ctx.sendWechatVoice(
          target.baseUrl,
          target.token,
          target.toUserId,
          parsed.data.text,
          target.contextToken,
          mediaDir,
        );
        return { content: [{ type: "text", text: "已通过微信发送语音消息" }] };
      }
      const res = await ctx.manager.sendChannelVoice(ctx.botId, {
        channel: "wechat",
        text: parsed.data.text,
        voice: parsed.data.voice?.trim() || undefined,
        speechRate: parsed.data.speechRate,
      });
      return {
        content: [
          {
            type: "text",
            text: `已通过微信发送语音消息（音色: ${res.voice}，投递方式: ${res.delivery}）`,
          },
        ],
      };
    } catch (err) {
      return { isError: true, content: [{ type: "text", text: `微信发送语音失败: ${String(err)}` }] };
    }
  },
};

const CHANNEL_VOICE_GROUP: BotToolGroup = {
  id: "channel-voice",
  label: "三方渠道语音工具",
  isEnabled: (ctx) =>
    isChannelBoundForBot(ctx.manager, ctx.botId, "wechat") ||
    isChannelBoundForBot(ctx.manager, ctx.botId, "dingtalk") ||
    isChannelBoundForBot(ctx.manager, ctx.botId, "feishu"),
  listTools: () => [SEND_CHANNEL_VOICE_TOOL],
  async callTool(ctx, name, args) {
    if (name !== "send_channel_voice") return null;

    const lockedCheck = ctx.isHubLocked ?? isLocked;
    if (lockedCheck()) {
      return { isError: true, content: [{ type: "text", text: "Hub 已锁定，禁止向外发送渠道语音" }] };
    }

    const parsed = SEND_CHANNEL_VOICE_ZOD.parseArgs(args);
    if (!parsed.ok) return parsed.error;

    try {
      const res = await ctx.manager.sendChannelVoice(ctx.botId, {
        text: parsed.data.text,
        channel: parsed.data.channel ?? "auto",
        to: parsed.data.to?.trim() || undefined,
        voice: parsed.data.voice?.trim() || undefined,
        speechRate: parsed.data.speechRate,
      });
      return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { isError: true, content: [{ type: "text", text: `渠道语音发送失败: ${msg}` }] };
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

const HUB_SCHEDULE_GROUP: BotToolGroup = {
  id: "hub-schedule",
  label: "持久化定时提醒与唤醒调度",
  alwaysEnabled: true,
  listTools: () => [SCHEDULE_REMINDER_TOOL, LIST_REMINDERS_TOOL, CANCEL_REMINDER_TOOL],
  async callTool(ctx, name, args) {
    if (name !== "schedule_reminder" && name !== "list_reminders" && name !== "cancel_reminder") {
      return null;
    }

    const lockedCheck = ctx.isHubLocked ?? isLocked;
    const self = ctx.manager.store.getBot(ctx.botId);
    const caller = {
      botId: ctx.botId,
      tier: self?.tier ?? ("worker" as BotRoleTier),
      workspaceId: self?.workspaceId,
    };

    const formatToolErr = (prefix: string, err: unknown): BotMcpToolCallResult => {
      if (err instanceof AppError) {
        return {
          isError: true,
          content: [{ type: "text", text: `${prefix}: [${err.status} ${err.code}] ${err.message}` }],
        };
      }
      return {
        isError: true,
        content: [{ type: "text", text: `${prefix}: ${err instanceof Error ? err.message : String(err)}` }],
      };
    };

    if (name === "schedule_reminder") {
      if (lockedCheck()) {
        return { isError: true, content: [{ type: "text", text: "Hub 已锁定，禁止创建定时提醒" }] };
      }
      const parsed = SCHEDULE_REMINDER_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const timer = ctx.manager.timers.createTimer(
          {
            title: parsed.data.title,
            message: parsed.data.message,
            fireAt: parsed.data.fireAt,
            delayMinutes: parsed.data.delayMinutes,
            kind: parsed.data.kind ?? "notify_user",
            scope: parsed.data.scope ?? "workspace",
            targetBot: parsed.data.targetBot,
            repeatRule: parsed.data.repeatRule ?? "none",
            urgent: parsed.data.urgent,
            creatorBotId: ctx.botId,
          },
          caller,
        );
        return { content: [{ type: "text", text: JSON.stringify({ scheduled: true, timer }, null, 2) }] };
      } catch (err) {
        return formatToolErr("创建定时任务失败", err);
      }
    }

    if (name === "list_reminders") {
      const parsed = LIST_REMINDERS_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const timers = ctx.manager.timers.listTimers(
          {
            status: parsed.data.status,
            scope: parsed.data.scope,
          },
          caller,
        );
        return { content: [{ type: "text", text: JSON.stringify({ timers }, null, 2) }] };
      } catch (err) {
        return formatToolErr("查询定时任务失败", err);
      }
    }

    // cancel_reminder
    if (lockedCheck()) {
      return { isError: true, content: [{ type: "text", text: "Hub 已锁定，禁止取消定时任务" }] };
    }
    const parsed = CANCEL_REMINDER_ZOD.parseArgs(args);
    if (!parsed.ok) return parsed.error;
    try {
      const timer = ctx.manager.timers.cancelTimer(parsed.data.timerId, caller);
      return { content: [{ type: "text", text: JSON.stringify({ cancelled: true, timer }, null, 2) }] };
    } catch (err) {
      return formatToolErr("取消定时任务失败", err);
    }
  },
};

const HUB_INBOX_GROUP: BotToolGroup = {
  id: "hub-inbox",
  label: "L0 待我处理 Action Queue",
  alwaysEnabled: true,
  listTools: () => [PUSH_ACTION_ITEM_TOOL, LIST_ACTION_ITEMS_TOOL],
  async callTool(ctx, name, args) {
    if (name !== "push_action_item" && name !== "list_action_items") {
      return null;
    }

    const lockedCheck = ctx.isHubLocked ?? isLocked;
    const self = ctx.manager.store.getBot(ctx.botId);
    const workspaceId = self?.workspaceId ?? ctx.manager.store.defaultWorkspaceId();

    const formatToolErr = (prefix: string, err: unknown): BotMcpToolCallResult => {
      if (err instanceof AppError) {
        return {
          isError: true,
          content: [{ type: "text", text: `${prefix}: [${err.status} ${err.code}] ${err.message}` }],
        };
      }
      return {
        isError: true,
        content: [{ type: "text", text: `${prefix}: ${err instanceof Error ? err.message : String(err)}` }],
      };
    };

    if (name === "push_action_item") {
      if (lockedCheck()) {
        return { isError: true, content: [{ type: "text", text: "Hub 已锁定，禁止推送待我处理事项" }] };
      }
      const parsed = PUSH_ACTION_ITEM_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const item = ctx.manager.actions.pushAction({
          workspaceId,
          category: parsed.data.category ?? "notice",
          fromBotId: ctx.botId,
          fromBotName: self?.name ?? ctx.botId,
          fromTier: self?.tier ?? "worker",
          subject: parsed.data.subject,
          body: parsed.data.body,
          taskId: parsed.data.taskId,
          quickReplies: parsed.data.quickReplies,
        });

        let wechatNotified = false;
        let wechatDeferredQuietHours = false;
        let wechatError: string | undefined;

        if (parsed.data.notifyWechat) {
          const quietCfg = ctx.manager.quietHours.getConfig();
          if (!parsed.data.urgent && isInQuietHours(quietCfg, ctx.manager.now())) {
            wechatDeferredQuietHours = true;
          } else {
            const wxBot = ctx.manager.findWorkspaceWechatBot(workspaceId, ctx.botId);
            if (!wxBot) {
              wechatError = "当前项目内未找到已绑定可用微信的 Bot";
            } else {
              const catLabel =
                item.category === "decision" ? "待拍板" : item.category === "review" ? "待审阅" : "知会";
              const summary = `📬 [${catLabel}] ${item.subject}\n来自：${item.fromBotName}\n${item.body.slice(0, 200)}`;
              try {
                await ctx.manager.sendProactiveWechatText(wxBot.id, summary);
                wechatNotified = true;
              } catch (err) {
                wechatError = err instanceof Error ? err.message : String(err);
              }
            }
          }
        }

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  pushed: true,
                  item,
                  ...(parsed.data.notifyWechat
                    ? {
                        wechatNotified,
                        ...(wechatDeferredQuietHours ? { wechatDeferredQuietHours: true } : {}),
                        ...(wechatError ? { wechatError } : {}),
                      }
                    : {}),
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return formatToolErr("推送待我处理事项失败", err);
      }
    }

    // list_action_items
    const parsed = LIST_ACTION_ITEMS_ZOD.parseArgs(args);
    if (!parsed.ok) return parsed.error;
    try {
      const result = ctx.manager.actions.listActions({
        workspaceId,
        category: parsed.data.category,
        status: parsed.data.status,
        includeSnoozed: parsed.data.includeSnoozed,
        starred: parsed.data.starred,
        q: parsed.data.q,
        limit: parsed.data.limit,
      });
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    } catch (err) {
      return formatToolErr("查询待我处理列表失败", err);
    }
  },
};

const HUB_TODOS_GROUP: BotToolGroup = {
  id: "hub-todos",
  label: "我的一天与自动四象限轻清单",
  alwaysEnabled: true,
  listTools: () => [CREATE_TODO_TOOL, LIST_TODOS_TOOL, UPDATE_TODO_TOOL],
  async callTool(ctx, name, args) {
    if (name !== "create_todo" && name !== "list_todos" && name !== "update_todo") {
      return null;
    }

    const lockedCheck = ctx.isHubLocked ?? isLocked;
    const self = ctx.manager.store.getBot(ctx.botId);
    const caller = {
      botId: ctx.botId,
      tier: self?.tier ?? ("worker" as BotRoleTier),
      workspaceId: self?.workspaceId,
    };

    const formatToolErr = (prefix: string, err: unknown): BotMcpToolCallResult => {
      if (err instanceof AppError) {
        return {
          isError: true,
          content: [{ type: "text", text: `${prefix}: [${err.status} ${err.code}] ${err.message}` }],
        };
      }
      return {
        isError: true,
        content: [{ type: "text", text: `${prefix}: ${err instanceof Error ? err.message : String(err)}` }],
      };
    };

    if (name === "create_todo") {
      if (lockedCheck()) {
        return { isError: true, content: [{ type: "text", text: "Hub 已锁定，禁止创建待办事项" }] };
      }
      const parsed = CREATE_TODO_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const todo = ctx.manager.todos.createTodo(
          {
            ...parsed.data,
            scope: parsed.data.scope ?? "workspace",
            source: "bot",
          },
          caller,
        );
        return { content: [{ type: "text", text: JSON.stringify({ created: true, todo }, null, 2) }] };
      } catch (err) {
        return formatToolErr("创建待办事项失败", err);
      }
    }

    if (name === "list_todos") {
      const parsed = LIST_TODOS_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const view = parsed.data.view ?? "all";
        if (view === "my-day") {
          const result = ctx.manager.todos.getMyDayView(
            { scope: parsed.data.scope, date: parsed.data.date },
            caller,
          );
          return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
        }
        if (view === "quadrant") {
          const result = ctx.manager.todos.getQuadrantView({ scope: parsed.data.scope }, caller);
          return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
        }
        const todos = ctx.manager.todos.listTodos(
          { scope: parsed.data.scope, status: parsed.data.status },
          caller,
        );
        return { content: [{ type: "text", text: JSON.stringify({ view: "all", todos }, null, 2) }] };
      } catch (err) {
        return formatToolErr("查询待办清单失败", err);
      }
    }

    // update_todo
    if (lockedCheck()) {
      return { isError: true, content: [{ type: "text", text: "Hub 已锁定，禁止更新待办事项" }] };
    }
    const parsed = UPDATE_TODO_ZOD.parseArgs(args);
    if (!parsed.ok) return parsed.error;
    try {
      const { todoId, ...patch } = parsed.data;
      const todo = ctx.manager.todos.updateTodo(todoId, patch, caller);
      return { content: [{ type: "text", text: JSON.stringify({ updated: true, todo }, null, 2) }] };
    } catch (err) {
      return formatToolErr("更新待办事项失败", err);
    }
  },
};

const HUB_SCOUT_GROUP: BotToolGroup = {
  id: "hub-scout",
  label: "内置并发只读代码快筛引擎",
  isEnabled: (ctx) => ctx.manager.scout.isConfigured(),
  listTools: (ctx) => {
    if (!ctx.manager.scout.isConfigured()) return [];
    const self = ctx.manager.store.getBot(ctx.botId);
    const workspaceId = self?.workspaceId ?? ctx.manager.store.defaultWorkspaceId();
    const dynamicRunTool: BotMcpToolDefinition = {
      ...SCOUT_RUN_TOOL,
      description: ctx.manager.scout.buildScoutRunDescription(workspaceId),
    };
    return [dynamicRunTool, SCOUT_STATUS_TOOL, SCOUT_RELEASE_TOOL, SCOUT_RESULT_TOOL];
  },
  async callTool(ctx, name, args) {
    if (
      name !== "scout_run" &&
      name !== "scout_status" &&
      name !== "scout_release" &&
      name !== "scout_result"
    ) {
      return null;
    }

    const lockedCheck = ctx.isHubLocked ?? isLocked;
    const self = ctx.manager.store.getBot(ctx.botId);
    const workspaceId = self?.workspaceId ?? ctx.manager.store.defaultWorkspaceId();

    const formatToolErr = (prefix: string, err: unknown): BotMcpToolCallResult => {
      if (err instanceof AppError) {
        return {
          isError: true,
          content: [{ type: "text", text: `${prefix}: [${err.status} ${err.code}] ${err.message}` }],
        };
      }
      return {
        isError: true,
        content: [{ type: "text", text: `${prefix}: ${err instanceof Error ? err.message : String(err)}` }],
      };
    };

    if (name === "scout_run") {
      if (lockedCheck()) {
        return {
          isError: true,
          content: [{ type: "text", text: "发起并发快筛失败: [423 HUB_LOCKED] Hub 已锁定，禁止发起并发快筛任务" }],
        };
      }
      const parsed = SCOUT_RUN_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const allowedRoots = ctx.manager.resolveBotAllowedScoutRoots(ctx.botId);
        const originChannel = ctx.manager.getActiveTurnChannel(ctx.botId);
        const snapshot = await ctx.manager.scout.runScout({
          callerBotId: ctx.botId,
          workspaceId,
          allowedRoots,
          originChannel,
          ...parsed.data,
        });
        return { content: [{ type: "text", text: JSON.stringify(snapshot, null, 2) }] };
      } catch (err) {
        return formatToolErr("并发代码快筛失败", err);
      }
    }

    if (name === "scout_status") {
      const parsed = SCOUT_STATUS_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const status = await ctx.manager.scout.getStatus({
          callerBotId: ctx.botId,
          workspaceId,
          probe: parsed.data.probe === true,
        });
        return { content: [{ type: "text", text: JSON.stringify(status, null, 2) }] };
      } catch (err) {
        return formatToolErr("获取快筛状态失败", err);
      }
    }

    if (name === "scout_release") {
      const parsed = SCOUT_RELEASE_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const res = ctx.manager.scout.release({
          callerBotId: ctx.botId,
          workspaceId,
          leaseId: parsed.data.leaseId,
          batchId: parsed.data.batchId,
        });
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return formatToolErr("释放快筛资源失败", err);
      }
    }

    // scout_result
    const parsed = SCOUT_RESULT_ZOD.parseArgs(args);
    if (!parsed.ok) return parsed.error;
    try {
      const batch = ctx.manager.scout.getBatchResult({
        callerBotId: ctx.botId,
        workspaceId,
        batchId: parsed.data.batchId,
      });
      return { content: [{ type: "text", text: JSON.stringify(batch, null, 2) }] };
    } catch (err) {
      return formatToolErr("拉取快筛批次结果失败", err);
    }
  },
};

const HUB_TABLES_GROUP: BotToolGroup = {
  id: "hub-tables",
  label: "项目内置 AI 可定义多维表格引擎",
  alwaysEnabled: true,
  listTools: (ctx) => {
    const self = ctx.manager.store.getBot(ctx.botId);
    const tier: BotRoleTier = self?.tier ?? "worker";
    const readOnlyTools = [LIST_TABLES_TOOL, QUERY_ROWS_TOOL, GET_ROW_TOOL];
    if (tier === "leader") {
      return [...readOnlyTools, DEFINE_TABLE_SCHEMA_TOOL, UPSERT_ROW_TOOL, COMMENT_ROW_TOOL];
    }
    return readOnlyTools;
  },
  async callTool(ctx, name, args) {
    const tableToolNames = new Set([
      "list_tables",
      "query_rows",
      "get_row",
      "define_table_schema",
      "upsert_row",
      "comment_row",
    ]);
    if (!tableToolNames.has(name)) {
      return null;
    }

    const lockedCheck = ctx.isHubLocked ?? isLocked;
    const selfBot = ctx.manager.store.getBot(ctx.botId);
    if (!selfBot) {
      return {
        isError: true,
        content: [{ type: "text", text: `多维表格操作失败: Bot 不存在 (${ctx.botId})` }],
      };
    }
    const workspaceId = selfBot.workspaceId;

    const formatErr = (prefix: string, err: unknown): BotMcpToolCallResult => {
      if (err instanceof AppError) {
        return {
          isError: true,
          content: [{ type: "text", text: `${prefix}: [${err.status} ${err.code}] ${err.message}` }],
        };
      }
      return {
        isError: true,
        content: [{ type: "text", text: `${prefix}: ${err instanceof Error ? err.message : String(err)}` }],
      };
    };

    if (name === "list_tables") {
      const parsed = LIST_TABLES_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const tables = ctx.manager.tables.listTables(workspaceId);
        return { content: [{ type: "text", text: JSON.stringify({ workspaceId, tables }, null, 2) }] };
      } catch (err) {
        return formatErr("查询项目多维表格列表失败", err);
      }
    }

    if (name === "query_rows") {
      const parsed = QUERY_ROWS_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const result = ctx.manager.queryProjectTableRows(workspaceId, parsed.data.tableId, {
          statusId: parsed.data.statusId,
          semantic: parsed.data.semantic,
          filterKey: parsed.data.filterKey,
          filterValue: parsed.data.filterValue,
          q: parsed.data.q,
          groupBy: parsed.data.groupBy,
        });
        return { content: [{ type: "text", text: JSON.stringify({ workspaceId, ...result }, null, 2) }] };
      } catch (err) {
        return formatErr("查询表格行失败", err);
      }
    }

    if (name === "get_row") {
      const parsed = GET_ROW_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const detail = ctx.manager.getProjectTableRowDetail(workspaceId, parsed.data.tableId, parsed.data.rowId);
        return { content: [{ type: "text", text: JSON.stringify({ workspaceId, ...detail }, null, 2) }] };
      } catch (err) {
        return formatErr("获取表格行详情失败", err);
      }
    }

    // Write operations: strictly locked-guarded & L1 leader only
    if (lockedCheck()) {
      return {
        isError: true,
        content: [{ type: "text", text: "多维表格写入失败: [423 HUB_LOCKED] Hub 已锁定，禁止修改项目多维表格" }],
      };
    }
    if (selfBot.tier !== "leader") {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "多维表格写入失败: [403 FORBIDDEN] 仅 L1 领导人（leader）可定义表结构、增改行或发表评论",
          },
        ],
      };
    }

    if (name === "define_table_schema") {
      const parsed = DEFINE_TABLE_SCHEMA_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const table = ctx.manager.defineProjectTableSchema(
          workspaceId,
          {
            id: parsed.data.tableId,
            name: parsed.data.name,
            description: parsed.data.description,
            codePrefix: parsed.data.codePrefix,
            statusOptions: parsed.data.statusOptions,
            columns: parsed.data.columns,
            defaultGroupBy: parsed.data.defaultGroupBy,
          },
          ctx.botId,
        );
        return { content: [{ type: "text", text: JSON.stringify({ table }, null, 2) }] };
      } catch (err) {
        return formatErr("定义项目多维表格 Schema 失败", err);
      }
    }

    if (name === "upsert_row") {
      const parsed = UPSERT_ROW_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const res = ctx.manager.upsertProjectTableRow(
          workspaceId,
          parsed.data.tableId,
          {
            rowId: parsed.data.rowId,
            title: parsed.data.title,
            description: parsed.data.description,
            statusId: parsed.data.statusId,
            cells: parsed.data.cells,
            ownerBotId: parsed.data.ownerBotId,
            ownerName: parsed.data.ownerName,
            blackboardRefs: parsed.data.blackboardRefs,
            externalRef: parsed.data.externalRef,
            notifyReview: parsed.data.notifyReview,
          },
          ctx.botId,
        );
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return formatErr("写入表格行失败", err);
      }
    }

    // comment_row
    const parsed = COMMENT_ROW_ZOD.parseArgs(args);
    if (!parsed.ok) return parsed.error;
    try {
      const res = ctx.manager.commentProjectTableRow(
        workspaceId,
        parsed.data.tableId,
        parsed.data.rowId,
        parsed.data.text,
        ctx.botId,
      );
      return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
    } catch (err) {
      return formatErr("追加表格行评论失败", err);
    }
  },
};

const MEMORY_REMEMBER_ZOD = defineZodMcpTool({
  name: "memory_remember",
  description:
    "将一条长期有价值的事实、偏好或规范写入你自己的私域长期记忆（若内容已存在则自动去重并强化半衰期）。严禁保存任何明文密钥、Token 或密码。",
  schema: z.object({
    text: requiredTrimmedString("text").describe("单行记忆内容（1..500 字符，严禁包含密钥或临时流水账）"),
    pinned: z.boolean().optional().describe("可选：是否标记为固定红线（pinned=true 永不衰减）"),
  }),
});

const MEMORY_JOURNAL_ZOD = defineZodMcpTool({
  name: "memory_journal",
  description:
    "向今日情景工作日记（journal/YYYY-MM-DD.md）追加一条简短进展、上下文线索或踩坑笔记，供夜间睡眠整理自动提炼。",
  schema: z.object({
    entry: requiredTrimmedString("entry").describe("单行日记内容（自动脱敏，<= 500 字符）"),
  }),
});

const MEMORY_SEARCH_ZOD = defineZodMcpTool({
  name: "memory_search",
  description:
    "检索你自己的活跃长期记忆、冷归档（默认只读返回，仅显式传 reviveOnHit: true 时复活非主动遗忘条目）以及近 30 天工作日记。",
  schema: z.object({
    query: requiredTrimmedString("query").describe("检索关键词"),
    includeArchive: z.boolean().optional().describe("是否检索冷归档（默认 true，默认仅只读返回不自动复活）"),
    includeJournal: z.boolean().optional().describe("是否检索近 30 天工作日记（默认 true）"),
    reviveOnHit: z
      .boolean()
      .optional()
      .describe("可选：命中衰减/淘汰等冷归档条目时是否自动复活回活跃层（默认 false；用户主动遗忘的 forgotten 永不自动复活）"),
    limit: z.number().int().min(1).max(50).optional().describe("每类最多返回条数（默认 12）"),
  }),
});

const MEMORY_FORGET_ZOD = defineZodMcpTool({
  name: "memory_forget",
  description:
    "将匹配的非固定活跃记忆移入冷归档（archivedReason=forgotten）。受保护的固定记忆（pinned=true）无法由 Bot 遗忘，需由用户在侧边栏取消固定。",
  schema: z
    .object({
      factId: z.string().optional().describe("要遗忘的精确记忆 ID（如 mem-xxx）"),
      query: z.string().optional().describe("或按关键词匹配活跃记忆"),
    })
    .refine((data) => Boolean(data.factId?.trim() || data.query?.trim()), {
      message: "factId 与 query 至少提供一个",
    }),
});

const HUB_MEMORY_GROUP: BotToolGroup = {
  id: "hub-memory",
  label: "仿生分层私域长期记忆（衰减/日记/检索复活）",
  alwaysEnabled: true,
  listTools: () => [
    MEMORY_REMEMBER_ZOD.definition,
    MEMORY_JOURNAL_ZOD.definition,
    MEMORY_SEARCH_ZOD.definition,
    MEMORY_FORGET_ZOD.definition,
  ],
  callTool: async (ctx, name, args) => {
    if (
      name !== "memory_remember" &&
      name !== "memory_journal" &&
      name !== "memory_search" &&
      name !== "memory_forget"
    ) {
      return null;
    }

    const formatErr = (prefix: string, err: unknown): BotMcpToolCallResult => ({
      isError: true,
      content: [{ type: "text", text: `${prefix}: ${err instanceof Error ? err.message : String(err)}` }],
    });

    if (name === "memory_search") {
      const parsed = MEMORY_SEARCH_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const res = ctx.manager.searchBotMemory(ctx.botId, {
          query: parsed.data.query,
          includeArchive: parsed.data.includeArchive,
          includeJournal: parsed.data.includeJournal,
          reviveOnHit: parsed.data.reviveOnHit,
          limit: parsed.data.limit,
        });
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return formatErr("检索长期记忆失败", err);
      }
    }

    const lockedCheck = ctx.isHubLocked ?? isLocked;
    if (lockedCheck()) {
      return {
        isError: true,
        content: [{ type: "text", text: "Hub 已锁定（423 HUB_LOCKED），当前禁止修改 Bot 记忆" }],
      };
    }

    if (name === "memory_remember") {
      const parsed = MEMORY_REMEMBER_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const res = ctx.manager.rememberBotMemoryFact(ctx.botId, {
          text: parsed.data.text,
          pinned: parsed.data.pinned,
          actor: "bot",
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  fact: res.fact,
                  deduplicated: res.deduplicated,
                  activeCount: res.snapshot.stats.activeCount,
                  ...(res.similarFacts && res.similarFacts.length > 0 ? { similarFacts: res.similarFacts } : {}),
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return formatErr("保存长期记忆失败", err);
      }
    }

    if (name === "memory_journal") {
      const parsed = MEMORY_JOURNAL_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const res = ctx.manager.appendBotMemoryJournal(ctx.botId, parsed.data.entry, "bot");
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  date: res.date,
                  entry: res.entry,
                  todayJournalCount: res.snapshot.stats.todayJournalCount,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return formatErr("写入工作日记失败", err);
      }
    }

    // memory_forget
    const parsed = MEMORY_FORGET_ZOD.parseArgs(args);
    if (!parsed.ok) return parsed.error;
    try {
      const res = ctx.manager.forgetBotMemoryForBot(ctx.botId, {
        factId: parsed.data.factId,
        query: parsed.data.query,
      });
      return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
    } catch (err) {
      return formatErr("遗忘长期记忆失败", err);
    }
  },
};

/**
 * Explicit read-only MCP tool allowlist that stays available while Hub is locked.
 * Any tool outside this set (except conditional read-only `check_mailbox({ markAsRead: false })`
 * and safe resource cleanup `scout_release`) is uniformly blocked with `[423 HUB_LOCKED]`
 * at the `callToolForBot` entrypoint.
 */
export const READ_ONLY_MCP_TOOLS: ReadonlySet<string> = new Set([
  "get_chat_history",
  "get_org_chart",
  "list_team_tasks",
  "blackboard_read",
  "read_group_messages",
  "list_action_items",
  "list_todos",
  "list_reminders",
  "list_tables",
  "query_rows",
  "get_row",
  "scout_status",
  "scout_result",
  "memory_search",
  "wait_mailbox",
  "list_devices",
  "get_page_snapshot",
  "find_elements",
  "get_console_logs",
  "get_console_message",
  "get_element_targets",
  "take_visible_screenshot",
]);

const MCP_LOCKED_ERROR_TEXT =
  "操作失败: [423 HUB_LOCKED] Hub 已锁定（当前处于紧急锁定状态，禁止执行写入或外发操作）";

function isMcpToolAllowedWhileLocked(name: string, args: Record<string, unknown>): boolean {
  if (READ_ONLY_MCP_TOOLS.has(name)) return true;
  if (name === "check_mailbox") return args.markAsRead === false;
  // Safe resource cleanup: releasing scout leases or cancelling active batches never writes or triggers outbound work.
  if (name === "scout_release") return true;
  return false;
}

export const BOT_TOOL_GROUPS: readonly BotToolGroup[] = [
  HUB_CORE_GROUP,
  HUB_COLLAB_GROUP,
  HUB_SWARM_MAILBOX_GROUP,
  HUB_SCHEDULE_GROUP,
  HUB_INBOX_GROUP,
  HUB_TODOS_GROUP,
  HUB_TABLES_GROUP,
  HUB_MEMORY_GROUP,
  HUB_SCOUT_GROUP,
  DEVTAILOR_GROUP,
  WECHAT_GROUP,
  DINGTALK_GROUP,
  FEISHU_GROUP,
  CHANNEL_VOICE_GROUP,
];

export function isToolGroupEnabledForBot(ctx: BotToolContext, group: BotToolGroup): boolean {
  if (group.alwaysEnabled) return true;
  if (group.isEnabled) return group.isEnabled(ctx);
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
  const activeGroups = resolveActiveToolGroups(ctx);
  const isKnownActiveTool = activeGroups.some((group) =>
    group.listTools(ctx).some((tool) => tool.name === name),
  );

  if (isKnownActiveTool) {
    const lockedCheck = ctx.isHubLocked ?? isLocked;
    if (lockedCheck() && !isMcpToolAllowedWhileLocked(name, args)) {
      return {
        isError: true,
        content: [{ type: "text", text: MCP_LOCKED_ERROR_TEXT }],
      };
    }
  }

  for (const group of activeGroups) {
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
