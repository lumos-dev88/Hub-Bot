/**
 * Hub-Bot — Core & Collaboration MCP Tool Groups (`hub-core`, `hub-collab`)
 */

import { isLocked } from "../../core/config.js";
import { AppError } from "../../core/http.js";
import {
  GroupMessageKindSchema,
  defineZodMcpTool,
  requiredTrimmedString,
  z,
} from "../../core/schema.js";
import { RESTART_HUB_TOOL } from "../../bots/hub-restart.js";
import {
  MCP_LOCKED_ERROR_TEXT,
  cleanDirList,
  hasAnyBoundChannelForBot,
  type BotMcpToolDefinition,
  type BotToolGroup,
} from "../types.js";

const SEND_CHANNEL_REPLY_ZOD = defineZodMcpTool({
  name: "send_channel_reply",
  description:
    "向外部通道（如 DevTailor 浏览器侧边栏、微信、钉钉、飞书）发送一条简短的人话文本消息（如中途进度、圆桌收口结论或异步主动推送）。不要把原始终端输出、长日志、整段代码或长表格直接塞进外部通道；完整细节留在主输出即可。在同步群(group)/邮箱(mailbox)/定时(timer)/快筛(scout)等异步内部轮次中，支持省略参数自动路由或显式指定 channel 与 to 主动推送。",
  schema: z.object({
    text: requiredTrimmedString("text").describe("要发给用户的简洁回复正文"),
    channel: z
      .enum(["auto", "wechat", "dingtalk", "feishu"])
      .optional()
      .describe("可选：目标外部渠道（auto=优先当前渠道或最近活跃已绑定外部渠道；也可显式指定 wechat / dingtalk / feishu）"),
    to: z
      .string()
      .optional()
      .describe("可选：指定目标接收人或群会话 ID（省略则路由至该渠道最近活跃会话）"),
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
    "向当前项目的两级群聊频道发送简短进展同步、拍板结论、上线通告、公开提问或圆桌讨论意见（≤2000 字，长文档请写共享黑板并通过 blackboardRefs 贴指针）。支持 channelId=\"global\"（# 项目大群）、\"dept:<leaderBotId>\"（# 部门群）或便捷别名 \"my_dept\"（自动解析为自己所属部门群）；在群聊唤醒回合内省略 channelId 将自动回填当前回合频道防误发大群。部门群仅归属部门成员与老板可发言（跨部门 403 只读），且 @Bot/@全员 仅限本部门成员；大群存在多个 L1 时 L1 @全员 仅唤醒同级 L1 防雪崩。",
  schema: z.object({
    channelId: z
      .string()
      .optional()
      .describe("可选：目标频道 ID（\"global\"=项目大群，\"dept:<leaderBotId>\"=指定部门群，\"my_dept\"=自动解析为自身部门群；群聊唤醒回合内省略自动回填原频道）"),
    text: requiredTrimmedString("text").describe("简短发言正文（≤2000 字；可内联 @Bot名 点名开麦，L1/老板可用 @全员）"),
    kind: GroupMessageKindSchema.optional().describe(
      "可选：发言类型（update=进展默认、decision=拍板/收口、question=提问、notice=公告、discussion=圆桌讨论）",
    ),
    mentions: z
      .array(z.string())
      .optional()
      .describe("可选：额外显式点名开麦的频道内 Bot ID 或精确名称列表（普通上限 5，授权 @全员 展开上限 12）"),
    blackboardRefs: z
      .array(z.string())
      .optional()
      .describe("可选：关联的共享黑板 key 指针列表（上限 8 个）"),
    taskId: z.string().optional().describe("可选：关联的蜂群任务单 ID"),
    topicId: z
      .string()
      .optional()
      .describe("可选：所属圆桌讨论议题 ID（参与圆桌回复、主持人收口或追问时传入；回合内漏传将自动回填）"),
    followUp: z
      .boolean()
      .optional()
      .describe("可选：仅 L1/老板可用，为 true 时对已有 topicId 发起第 2 轮追问（上限 2 轮）"),
    maxRounds: z
      .number()
      .int()
      .min(1, "maxRounds 不能小于 1")
      .max(2, "maxRounds 不能大于 2")
      .optional()
      .describe("可选：发起讨论时的最大轮次（1..2，默认 1）"),
  }),
});

const READ_GROUP_MESSAGES_ZOD = defineZodMcpTool({
  name: "read_group_messages",
  description:
    "只读拉取当前项目「# 项目大群」或指定「# 部门群」的历史/未读消息及全部可用频道摘要 channels（不修改游标，锁定态可用）。支持 channelId=\"global\"、\"dept:<leaderBotId>\" 或 \"my_dept\"。",
  schema: z.object({
    channelId: z
      .string()
      .optional()
      .describe("可选：目标频道 ID（默认 \"global\"；支持 \"dept:<leaderBotId>\" 或 \"my_dept\"）"),
    sinceSeq: z.number().int().min(0).optional().describe("可选：仅拉取 seq 大于该值的增量消息"),
    limit: z.number().int().min(1).max(100).optional().describe("可选：返回条数（1..100，默认 30）"),
    unreadOnly: z.boolean().optional().describe("可选：为 true 时仅返回当前 Bot 在该频道的未读消息"),
  }),
});

const RESPOND_RESTART_REQUEST_ZOD = defineZodMcpTool({
  name: "respond_restart_request",
  description:
    "【仅本机 L1 领导人 leader 专属】审批同级在线 L1 发起的 Hub 安全重启协同申请（decision='approve' 同意放行；decision='reject' 暂缓拒绝并说明原因）。全部在线同级 L1 同意且在跑任务排空后，系统将自动唤醒发起人继续执行重启。",
  schema: z.object({
    requestId: requiredTrimmedString("requestId").describe("协同重启请求 ID（如 rreq-...）"),
    decision: z
      .enum(["approve", "reject"])
      .describe("审批结论：approve=同意重启；reject=暂缓拒绝"),
    reason: z.string().optional().describe("可选：审批附言或拒绝原因"),
  }),
});

export const SEND_CHANNEL_REPLY_TOOL: BotMcpToolDefinition = SEND_CHANNEL_REPLY_ZOD.definition;
export const RESPOND_RESTART_REQUEST_TOOL: BotMcpToolDefinition =
  RESPOND_RESTART_REQUEST_ZOD.definition;
export const GET_CHAT_HISTORY_TOOL: BotMcpToolDefinition = GET_CHAT_HISTORY_ZOD.definition;
export const BLACKBOARD_READ_TOOL: BotMcpToolDefinition = BLACKBOARD_READ_ZOD.definition;
export const BLACKBOARD_WRITE_TOOL: BotMcpToolDefinition = BLACKBOARD_WRITE_ZOD.definition;
export const POST_GROUP_MESSAGE_TOOL: BotMcpToolDefinition = POST_GROUP_MESSAGE_ZOD.definition;
export const READ_GROUP_MESSAGES_TOOL: BotMcpToolDefinition = READ_GROUP_MESSAGES_ZOD.definition;

export const HUB_CORE_GROUP: BotToolGroup = {
  id: "hub-core",
  label: "Hub 核心工具",
  alwaysEnabled: true,
  // Mount `send_channel_reply` automatically whenever any communication channel is bound
  // (regardless of Bot tier); keep callable & lock-guarded for backward compatibility.
  hiddenCompatToolNames: ["send_channel_reply"],
  listTools: (ctx) => {
    const self = ctx.manager.store.getBot(ctx.botId);
    const isEdgeBot = self?.executionHost?.kind === "edge";
    const tools: BotMcpToolDefinition[] = [];
    if (hasAnyBoundChannelForBot(ctx.manager, ctx.botId)) {
      tools.push(SEND_CHANNEL_REPLY_TOOL);
    }
    if (!isEdgeBot) {
      tools.push(RESTART_HUB_TOOL);
      if (self?.tier === "leader") {
        tools.push(RESPOND_RESTART_REQUEST_TOOL);
      }
    }
    tools.push(GET_CHAT_HISTORY_TOOL);
    return tools;
  },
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
        const outcome = await ctx.manager.deliverToolReply(ctx.botId, parsed.data.text, {
          ...(parsed.data.channel ? { channel: parsed.data.channel } : {}),
          ...(parsed.data.to?.trim() ? { to: parsed.data.to.trim() } : {}),
        });
        return { content: [{ type: "text", text: outcome.note }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `发送失败: ${String(err)}` }],
        };
      }
    }

    if (name === "restart_hub") {
      if (ctx.manager.store.getBot(ctx.botId)?.executionHost?.kind === "edge") {
        return {
          isError: true,
          content: [{ type: "text", text: "重启被拒绝: [403 FORBIDDEN] 边缘设备员工禁止重启中心 Hub" }],
        };
      }
      if (lockedCheck()) {
        return {
          isError: true,
          content: [{ type: "text", text: "重启被拒绝: [423 HUB_LOCKED] Hub 当前已锁定，请先解除锁定后再执行重启" }],
        };
      }
      const result = ctx.manager.restartCoordinator.evaluateOrRequestRestart({
        requesterBotId: ctx.botId,
        confirm: args.confirm === true,
        reason: typeof args.reason === "string" ? args.reason : "",
        sync: typeof args.sync === "boolean" ? args.sync : undefined,
        sourceDir: typeof args.sourceDir === "string" ? args.sourceDir : undefined,
        resumePrompt: typeof args.resumePrompt === "string" ? args.resumePrompt : undefined,
        autoResume: typeof args.autoResume === "boolean" ? args.autoResume : undefined,
        originChannel: ctx.manager.getActiveTurnChannel(ctx.botId),
        requestId: typeof args.requestId === "string" ? args.requestId : undefined,
        executeNow: (params) =>
          ctx.restartHandler({
            confirm: params.confirm,
            reason: params.reason,
            sync: params.sync,
            sourceDir: params.sourceDir,
            botId: ctx.botId,
            originChannel: params.originChannel,
            resumePrompt: params.resumePrompt,
            autoResume: params.autoResume,
            ...(ctx.manager.hasActiveTurn(ctx.botId) ? { delayMs: 3_000 } : {}),
            notifyWechat: ctx.manager.getWechatNotifyTarget(ctx.botId),
          }),
      });
      const isPending = result.status === "pending_coordination";
      return {
        ...(result.accepted || isPending ? {} : { isError: true }),
        content: [{ type: "text", text: result.message }],
      };
    }

    if (name === "respond_restart_request") {
      if (lockedCheck()) {
        return {
          isError: true,
          content: [{ type: "text", text: "审批重启申请失败: [423 HUB_LOCKED] Hub 当前已锁定，请先解除锁定" }],
        };
      }
      const parsed = RESPOND_RESTART_REQUEST_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const res = ctx.manager.restartCoordinator.respondToRestartRequest({
          responderBotId: ctx.botId,
          requestId: parsed.data.requestId,
          decision: parsed.data.decision,
          reason: parsed.data.reason,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        };
      } catch (err) {
        if (err instanceof AppError) {
          return {
            isError: true,
            content: [{ type: "text", text: `审批重启申请失败: [${err.status} ${err.code}] ${err.message}` }],
          };
        }
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `审批重启申请失败: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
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

export const HUB_COLLAB_GROUP: BotToolGroup = {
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
        ...(e.ownerLeaderBotId ? { ownerLeaderBotId: e.ownerLeaderBotId } : {}),
        ...(e.ownerLeaderName ? { ownerLeaderName: e.ownerLeaderName } : {}),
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
        const entry = ctx.manager.upsertBlackboardEntryForCaller({
          workspaceId: author?.workspaceId,
          key: parsed.data.key,
          title: parsed.data.title?.trim() || undefined,
          content: parsed.data.content,
          callerBotId: ctx.botId,
          callerBotName: author?.name || ctx.botId,
          scopedDirs: cleanDirList(parsed.data.scopedDirs),
        });
        return { content: [{ type: "text", text: JSON.stringify({ saved: true, entry }, null, 2) }] };
      } catch (err) {
        if (err instanceof AppError) {
          return {
            isError: true,
            content: [{ type: "text", text: `写入共享黑板失败: [${err.status} ${err.code}] ${err.message}` }],
          };
        }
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
          channelId: parsed.data.channelId,
          senderType: "bot",
          senderId: author.id,
          senderName: author.name,
          kind: parsed.data.kind,
          text: parsed.data.text,
          mentions: parsed.data.mentions,
          blackboardRefs: parsed.data.blackboardRefs,
          taskId: parsed.data.taskId,
          topicId: parsed.data.topicId,
          followUp: parsed.data.followUp,
          maxRounds: parsed.data.maxRounds,
        });
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        if (err instanceof AppError) {
          return {
            isError: true,
            content: [{ type: "text", text: `向群聊频道发言失败: [${err.status} ${err.code}] ${err.message}` }],
          };
        }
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
          channelId: parsed.data.channelId,
          sinceSeq: parsed.data.sinceSeq,
          limit: parsed.data.limit,
          unreadOnly: parsed.data.unreadOnly,
        });
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        if (err instanceof AppError) {
          return {
            isError: true,
            content: [{ type: "text", text: `读取群聊消息失败: [${err.status} ${err.code}] ${err.message}` }],
          };
        }
        return {
          isError: true,
          content: [{ type: "text", text: `读取项目同步群失败: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    }

    return null;
  },
};
