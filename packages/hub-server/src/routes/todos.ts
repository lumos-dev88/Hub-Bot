/**
 * Hub-Bot — "My Day" & Auto-Quadrant Local Todos HTTP Routes (`/api/todos`)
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
  TimerRepeatRuleSchema,
  TodoScopeSchema,
  TodoSourceSchema,
  TodoStatusSchema,
  TodoStepInputSchema,
  nullishToUndefined,
  parseBodyWithSchema,
  requiredTrimmedString,
  validateWithSchema,
  z,
} from "../core/schema.js";
import { getBotManager, type BotRuntimeManager } from "../bots/manager.js";

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

const ListTodosQuerySchema = z.object({
  view: z
    .enum(["all", "my-day", "quadrant"] as const, {
      error: "非法的清单视图（仅支持 all / my-day / quadrant）",
    })
    .optional(),
  scope: z
    .enum(["all", "personal", "workspace"] as const, {
      error: "非法的清单作用域筛选（仅支持 all / personal / workspace）",
    })
    .optional(),
  workspaceId: z.string().trim().min(1).optional(),
  date: z.string().regex(YMD_RE, "date 必须是 YYYY-MM-DD 格式").optional(),
  status: TodoStatusSchema.optional(),
  starred: z
    .enum(["true", "false"] as const, { error: "starred 查询参数必须是 true 或 false" })
    .transform((v) => v === "true")
    .optional(),
});

const CreateTodoBodySchema = z
  .object({
    scope: nullishToUndefined(TodoScopeSchema),
    workspaceId: nullishToUndefined(z.string({ error: "字段 workspaceId 必须是字符串" })),
    title: requiredTrimmedString("待办标题"),
    notes: nullishToUndefined(z.string({ error: "字段 notes 必须是字符串" })),
    steps: nullishToUndefined(z.array(TodoStepInputSchema, { error: "字段 steps 必须是步骤数组" })),
    myDayDate: nullishToUndefined(z.string({ error: "字段 myDayDate 必须是 YYYY-MM-DD 字符串" })),
    starred: nullishToUndefined(z.boolean({ error: "字段 starred 必须是布尔值" })),
    dueAt: nullishToUndefined(z.string({ error: "字段 dueAt 必须是 ISO 时间字符串" })),
    remindAt: nullishToUndefined(z.string({ error: "字段 remindAt 必须是 ISO 时间字符串" })),
    repeatRule: nullishToUndefined(TimerRepeatRuleSchema),
    urgent: nullishToUndefined(z.boolean({ error: "字段 urgent 必须是布尔值" })),
    important: nullishToUndefined(z.boolean({ error: "字段 important 必须是布尔值" })),
    source: nullishToUndefined(TodoSourceSchema),
    linkedBotId: nullishToUndefined(z.string({ error: "字段 linkedBotId 必须是字符串" })),
    linkedTaskId: nullishToUndefined(z.string({ error: "字段 linkedTaskId 必须是字符串" })),
    createTimer: nullishToUndefined(z.boolean({ error: "字段 createTimer 必须是布尔值" })),
  })
  .superRefine((data, ctx) => {
    if (data.myDayDate && !YMD_RE.test(data.myDayDate.trim())) {
      ctx.addIssue({
        code: "custom",
        path: ["myDayDate"],
        message: "myDayDate 必须是 YYYY-MM-DD 日期格式",
      });
    }
    if (data.dueAt && !Number.isFinite(Date.parse(data.dueAt.trim()))) {
      ctx.addIssue({
        code: "custom",
        path: ["dueAt"],
        message: "dueAt 必须是合法的 ISO 8601 时间字符串",
      });
    }
    if (data.remindAt && !Number.isFinite(Date.parse(data.remindAt.trim()))) {
      ctx.addIssue({
        code: "custom",
        path: ["remindAt"],
        message: "remindAt 必须是合法的 ISO 8601 时间字符串",
      });
    }
    if (data.createTimer && (!data.remindAt || !data.remindAt.trim())) {
      ctx.addIssue({
        code: "custom",
        path: ["remindAt"],
        message: "开启 createTimer 自动联动定时提醒时必须提供 remindAt",
      });
    }
  });

const UpdateTodoBodySchema = z
  .object({
    title: requiredTrimmedString("待办标题").optional(),
    notes: z.string({ error: "字段 notes 必须是字符串" }).nullable().optional(),
    steps: z.array(TodoStepInputSchema, { error: "字段 steps 必须是步骤数组" }).optional(),
    status: nullishToUndefined(TodoStatusSchema),
    myDayDate: z.string({ error: "字段 myDayDate 必须是 YYYY-MM-DD 字符串" }).nullable().optional(),
    starred: nullishToUndefined(z.boolean({ error: "字段 starred 必须是布尔值" })),
    dueAt: z.string({ error: "字段 dueAt 必须是 ISO 时间字符串" }).nullable().optional(),
    remindAt: z.string({ error: "字段 remindAt 必须是 ISO 时间字符串" }).nullable().optional(),
    repeatRule: nullishToUndefined(TimerRepeatRuleSchema),
    urgent: nullishToUndefined(z.boolean({ error: "字段 urgent 必须是布尔值" })),
    important: nullishToUndefined(z.boolean({ error: "字段 important 必须是布尔值" })),
    linkedBotId: z.string({ error: "字段 linkedBotId 必须是字符串" }).nullable().optional(),
    linkedTaskId: z.string({ error: "字段 linkedTaskId 必须是字符串" }).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (typeof data.myDayDate === "string" && data.myDayDate.trim() && !YMD_RE.test(data.myDayDate.trim())) {
      ctx.addIssue({
        code: "custom",
        path: ["myDayDate"],
        message: "myDayDate 必须是 YYYY-MM-DD 日期格式",
      });
    }
    if (typeof data.dueAt === "string" && data.dueAt.trim() && !Number.isFinite(Date.parse(data.dueAt.trim()))) {
      ctx.addIssue({
        code: "custom",
        path: ["dueAt"],
        message: "dueAt 必须是合法的 ISO 8601 时间字符串",
      });
    }
    if (
      typeof data.remindAt === "string" &&
      data.remindAt.trim() &&
      !Number.isFinite(Date.parse(data.remindAt.trim()))
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["remindAt"],
        message: "remindAt 必须是合法的 ISO 8601 时间字符串",
      });
    }
  });

export async function handleTodoRoutes(
  req: Request,
  routePath: string,
  manager: BotRuntimeManager = getBotManager(),
  requestId: string = resolveRequestId(req),
): Promise<Response | null> {
  if (routePath !== "/todos" && !routePath.startsWith("/todos/")) {
    return null;
  }

  try {
    // GET /todos
    if (req.method === "GET" && routePath === "/todos") {
      const url = new URL(req.url);
      const query = validateWithSchema(ListTodosQuerySchema, {
        view: url.searchParams.get("view")?.trim() || undefined,
        scope: url.searchParams.get("scope")?.trim() || undefined,
        workspaceId: url.searchParams.get("workspaceId")?.trim() || undefined,
        date: url.searchParams.get("date")?.trim() || undefined,
        status: url.searchParams.get("status")?.trim() || undefined,
        starred: url.searchParams.get("starred")?.trim() || undefined,
      });

      const view = query.view ?? "all";
      if (view === "my-day") {
        const myDay = manager.todos.getMyDayView({
          scope: query.scope ?? "all",
          workspaceId: query.workspaceId,
          date: query.date,
        });
        return apiOk(requestId, myDay);
      }

      if (view === "quadrant") {
        const quadrant = manager.todos.getQuadrantView({
          scope: query.scope ?? "all",
          workspaceId: query.workspaceId,
        });
        return apiOk(requestId, quadrant);
      }

      const todos = manager.todos.listTodos({
        scope: query.scope ?? "all",
        workspaceId: query.workspaceId,
        status: query.status,
        starred: query.starred,
      });
      return apiOk(requestId, { view: "all", todos });
    }

    // POST /todos
    if (req.method === "POST" && routePath === "/todos") {
      const body = await parseBodyWithSchema(req, CreateTodoBodySchema);
      const todo = manager.todos.createTodo(body);
      return apiOk(requestId, { todo }, { status: 201 });
    }

    const segments = routePath.split("/").filter(Boolean); // ["todos", todoId]
    const todoId = segments[1] ? safeDecodeUriComponent(segments[1], "todoId") : "";
    if (!todoId) {
      throw AppError.badRequest("缺少 todoId", "VALIDATION_ERROR", { field: "todoId" });
    }

    // PATCH /todos/:todoId
    if (req.method === "PATCH" && segments.length === 2) {
      const body = await parseBodyWithSchema(req, UpdateTodoBodySchema);
      const todo = manager.todos.updateTodo(todoId, body);
      return apiOk(requestId, { todo });
    }

    // DELETE /todos/:todoId
    if (req.method === "DELETE" && segments.length === 2) {
      manager.todos.deleteTodo(todoId);
      return apiOk(requestId, { deleted: true, todoId });
    }

    return apiError(requestId, 404, "ROUTE_NOT_FOUND", `未找到路由: ${req.method} ${routePath}`);
  } catch (err) {
    return apiErrorFromUnknown(requestId, err);
  }
}
