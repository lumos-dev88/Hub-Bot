/**
 * Hub-Bot — Productivity MCP Tool Groups (`hub-schedule`, `hub-inbox`, `hub-todos`)
 */

import { isLocked } from "../../core/config.js";
import { AppError } from "../../core/http.js";
import {
  ActionItemCategorySchema,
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
} from "../../core/schema.js";
import { isInQuietHours } from "../../bots/quiet-hours.js";
import type { BotRoleTier } from "../../bots/types.js";
import {
  hasAnyBoundChannelForBot,
  type BotMcpToolCallResult,
  type BotMcpToolDefinition,
  type BotToolGroup,
} from "../types.js";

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

export const SCHEDULE_REMINDER_TOOL: BotMcpToolDefinition = SCHEDULE_REMINDER_ZOD.definition;
export const LIST_REMINDERS_TOOL: BotMcpToolDefinition = LIST_REMINDERS_ZOD.definition;
export const CANCEL_REMINDER_TOOL: BotMcpToolDefinition = CANCEL_REMINDER_ZOD.definition;
export const PUSH_ACTION_ITEM_TOOL: BotMcpToolDefinition = PUSH_ACTION_ITEM_ZOD.definition;
export const LIST_ACTION_ITEMS_TOOL: BotMcpToolDefinition = LIST_ACTION_ITEMS_ZOD.definition;
export const CREATE_TODO_TOOL: BotMcpToolDefinition = CREATE_TODO_ZOD.definition;
export const LIST_TODOS_TOOL: BotMcpToolDefinition = LIST_TODOS_ZOD.definition;
export const UPDATE_TODO_TOOL: BotMcpToolDefinition = UPDATE_TODO_ZOD.definition;

function formatToolErr(prefix: string, err: unknown): BotMcpToolCallResult {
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
}

export const HUB_SCHEDULE_GROUP: BotToolGroup = {
  id: "hub-schedule",
  label: "持久化定时提醒与唤醒调度",
  alwaysEnabled: true,
  // Mount automatically whenever any communication channel is bound (channel-driven, not tier-gated);
  // keep callable & lock/scope-guarded for backward compatibility.
  hiddenCompatToolNames: ["schedule_reminder", "list_reminders", "cancel_reminder"],
  listTools: (ctx) =>
    hasAnyBoundChannelForBot(ctx.manager, ctx.botId)
      ? [SCHEDULE_REMINDER_TOOL, LIST_REMINDERS_TOOL, CANCEL_REMINDER_TOOL]
      : [],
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

export const HUB_INBOX_GROUP: BotToolGroup = {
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

export const HUB_TODOS_GROUP: BotToolGroup = {
  id: "hub-todos",
  label: "我的一天与自动四象限轻清单",
  alwaysEnabled: true,
  // Omitted from default tools/list to trim per-turn schema bloat; callTool & REST remain backward-compatible.
  hiddenCompatToolNames: ["create_todo", "list_todos", "update_todo"],
  listTools: () => [],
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
