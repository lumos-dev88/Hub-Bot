/**
 * Hub-Bot — Persistent Scheduled Timers & Wake Scheduler HTTP Routes (`/api/timers`)
 */

import {
  AppError,
  apiError,
  apiErrorFromUnknown,
  apiOk,
  resolveRequestId,
  safeDecodeUriComponent,
} from "../core/http.js";
import {
  TimerKindSchema,
  TimerRepeatRuleSchema,
  TimerScopeSchema,
  TimerStatusSchema,
  nullishToUndefined,
  parseBodyWithSchema,
  requiredTrimmedString,
  validateWithSchema,
  z,
} from "../core/schema.js";
import { getBotManager, type BotRuntimeManager } from "../bots/manager.js";

const ListTimersQuerySchema = z.object({
  workspaceId: z.string().trim().min(1).optional(),
  scope: TimerScopeSchema.optional(),
  status: TimerStatusSchema.optional(),
});

const CreateTimerBodySchema = z
  .object({
    title: requiredTrimmedString("提醒标题"),
    message: nullishToUndefined(z.string({ error: "字段 message 必须是字符串" })),
    kind: nullishToUndefined(TimerKindSchema),
    scope: nullishToUndefined(TimerScopeSchema),
    workspaceId: nullishToUndefined(z.string({ error: "字段 workspaceId 必须是字符串" })),
    targetBotId: nullishToUndefined(z.string({ error: "字段 targetBotId 必须是字符串" })),
    targetBot: nullishToUndefined(z.string({ error: "字段 targetBot 必须是字符串" })),
    fireAt: nullishToUndefined(z.string({ error: "字段 fireAt 必须是 ISO 时间字符串" })),
    delayMinutes: nullishToUndefined(
      z
        .number({ error: "字段 delayMinutes 必须是有效数字" })
        .finite("字段 delayMinutes 必须是有效数字")
        .positive("字段 delayMinutes 必须是正数"),
    ),
    repeatRule: nullishToUndefined(TimerRepeatRuleSchema),
    urgent: nullishToUndefined(z.boolean({ error: "字段 urgent 必须是布尔值" })),
    linkedTodoId: nullishToUndefined(z.string({ error: "字段 linkedTodoId 必须是字符串" })),
  })
  .superRefine((data, ctx) => {
    const hasFireAt = typeof data.fireAt === "string" && data.fireAt.trim().length > 0;
    const hasDelay = data.delayMinutes !== undefined;
    if (!hasFireAt && !hasDelay) {
      ctx.addIssue({
        code: "custom",
        path: ["fireAt"],
        message: "必须提供 fireAt 或 delayMinutes（二选一）",
      });
    } else if (hasFireAt && hasDelay) {
      ctx.addIssue({
        code: "custom",
        path: ["fireAt"],
        message: "fireAt 与 delayMinutes 只能二选一，不能同时提供",
      });
    } else if (hasFireAt && !Number.isFinite(Date.parse(data.fireAt!.trim()))) {
      ctx.addIssue({
        code: "custom",
        path: ["fireAt"],
        message: "fireAt 必须是合法的 ISO 8601 时间字符串",
      });
    }
  });

const UpdateTimerBodySchema = z
  .object({
    title: requiredTrimmedString("提醒标题").optional(),
    message: z
      .string({ error: "字段 message 必须是字符串" })
      .nullable()
      .optional()
      .transform((v) => (v === null ? "" : v)),
    fireAt: nullishToUndefined(z.string({ error: "字段 fireAt 必须是 ISO 时间字符串" })),
    delayMinutes: nullishToUndefined(
      z
        .number({ error: "字段 delayMinutes 必须是有效数字" })
        .finite("字段 delayMinutes 必须是有效数字")
        .positive("字段 delayMinutes 必须是正数"),
    ),
    repeatRule: nullishToUndefined(TimerRepeatRuleSchema),
    status: nullishToUndefined(TimerStatusSchema),
    urgent: nullishToUndefined(z.boolean({ error: "字段 urgent 必须是布尔值" })),
    targetBotId: nullishToUndefined(z.string({ error: "字段 targetBotId 必须是字符串" })),
    targetBot: nullishToUndefined(z.string({ error: "字段 targetBot 必须是字符串" })),
    linkedTodoId: z.string({ error: "字段 linkedTodoId 必须是字符串" }).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    const hasFireAt = typeof data.fireAt === "string" && data.fireAt.trim().length > 0;
    const hasDelay = data.delayMinutes !== undefined;
    if (hasFireAt && hasDelay) {
      ctx.addIssue({
        code: "custom",
        path: ["fireAt"],
        message: "fireAt 与 delayMinutes 只能二选一，不能同时提供",
      });
    }
    if (hasFireAt && !Number.isFinite(Date.parse(data.fireAt!.trim()))) {
      ctx.addIssue({
        code: "custom",
        path: ["fireAt"],
        message: "fireAt 必须是合法的 ISO 8601 时间字符串",
      });
    }
  });

export async function handleTimerRoutes(
  req: Request,
  routePath: string,
  manager: BotRuntimeManager = getBotManager(),
  requestId: string = resolveRequestId(req),
): Promise<Response | null> {
  if (routePath !== "/timers" && !routePath.startsWith("/timers/")) {
    return null;
  }

  try {
    // GET /timers
    if (req.method === "GET" && routePath === "/timers") {
      const url = new URL(req.url);
      const rawQuery = {
        workspaceId: url.searchParams.get("workspaceId")?.trim() || undefined,
        scope: url.searchParams.get("scope")?.trim() || undefined,
        status: url.searchParams.get("status")?.trim() || undefined,
      };
      const query = validateWithSchema(ListTimersQuerySchema, rawQuery);
      const timers = manager.timers.listTimers(query);
      return apiOk(requestId, { timers });
    }

    // POST /timers
    if (req.method === "POST" && routePath === "/timers") {
      const body = await parseBodyWithSchema(req, CreateTimerBodySchema);
      const timer = manager.timers.createTimer({
        ...body,
        creatorBotId: "human",
      });
      return apiOk(requestId, { timer }, { status: 201 });
    }

    const segments = routePath.split("/").filter(Boolean); // ["timers", timerId]
    const timerId = segments[1] ? safeDecodeUriComponent(segments[1], "timerId") : "";
    if (!timerId) {
      throw AppError.badRequest("缺少 timerId", "VALIDATION_ERROR", { field: "timerId" });
    }

    // PATCH /timers/:timerId
    if (req.method === "PATCH" && segments.length === 2) {
      const body = await parseBodyWithSchema(req, UpdateTimerBodySchema);
      const timer = manager.timers.updateTimer(timerId, body);
      return apiOk(requestId, { timer });
    }

    // DELETE /timers/:timerId
    if (req.method === "DELETE" && segments.length === 2) {
      manager.timers.deleteTimer(timerId);
      return apiOk(requestId, { deleted: true, timerId });
    }

    return apiError(requestId, 404, "ROUTE_NOT_FOUND", `未找到路由: ${req.method} ${routePath}`);
  } catch (err) {
    return apiErrorFromUnknown(requestId, err);
  }
}
