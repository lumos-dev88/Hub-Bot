/**
 * Hub-Bot — L0 "Pending My Action" Action Queue HTTP Routes (`/api/actions`)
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
  ActionItemCategorySchema,
  ActionItemReplyChannelSchema,
  ActionItemStatusSchema,
  nullishToUndefined,
  parseBodyWithSchema,
  requiredTrimmedString,
  validateWithSchema,
  z,
} from "../core/schema.js";
import { getBotManager, type BotRuntimeManager } from "../bots/manager.js";

const ListActionsQuerySchema = z.object({
  workspaceId: z.string().trim().min(1).optional(),
  category: ActionItemCategorySchema.optional(),
  status: z
    .enum(["unread", "read", "archived", "snoozed", "all"] as const, {
      error: "非法的待处理状态筛选（仅支持 unread / read / archived / snoozed / all）",
    })
    .optional(),
  includeSnoozed: z
    .enum(["true", "false"] as const, { error: "includeSnoozed 查询参数必须是 true 或 false" })
    .transform((v) => v === "true")
    .optional(),
  starred: z
    .enum(["true", "false"] as const, { error: "starred 查询参数必须是 true 或 false" })
    .transform((v) => v === "true")
    .optional(),
  q: z.string().trim().min(1).optional(),
  limit: z
    .string()
    .regex(/^\d+$/, "limit 必须是非负整数")
    .transform((v) => Number.parseInt(v, 10))
    .optional(),
  offset: z
    .string()
    .regex(/^\d+$/, "offset 必须是非负整数")
    .transform((v) => Number.parseInt(v, 10))
    .optional(),
});

const UpdateActionBodySchema = z
  .object({
    status: nullishToUndefined(ActionItemStatusSchema),
    starred: nullishToUndefined(z.boolean({ error: "字段 starred 必须是布尔值" })),
    snoozedUntil: z.string({ error: "字段 snoozedUntil 必须是 ISO 时间字符串" }).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (
      typeof data.snoozedUntil === "string" &&
      data.snoozedUntil.trim().length > 0 &&
      !Number.isFinite(Date.parse(data.snoozedUntil.trim()))
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["snoozedUntil"],
        message: "snoozedUntil 必须是合法的 ISO 8601 时间字符串",
      });
    }
  });

const ReplyActionBodySchema = z.object({
  text: requiredTrimmedString("回复内容"),
  archive: nullishToUndefined(z.boolean({ error: "字段 archive 必须是布尔值" })),
  channel: nullishToUndefined(ActionItemReplyChannelSchema),
});

export async function handleActionRoutes(
  req: Request,
  routePath: string,
  manager: BotRuntimeManager = getBotManager(),
  requestId: string = resolveRequestId(req),
): Promise<Response | null> {
  if (routePath !== "/actions" && !routePath.startsWith("/actions/")) {
    return null;
  }

  try {
    const url = new URL(req.url);
    const workspaceIdParam = url.searchParams.get("workspaceId")?.trim() || undefined;

    // GET /actions
    if (req.method === "GET" && routePath === "/actions") {
      const query = validateWithSchema(ListActionsQuerySchema, {
        workspaceId: workspaceIdParam,
        category: url.searchParams.get("category")?.trim() || undefined,
        status: url.searchParams.get("status")?.trim() || undefined,
        includeSnoozed: url.searchParams.get("includeSnoozed")?.trim() || undefined,
        starred: url.searchParams.get("starred")?.trim() || undefined,
        q: url.searchParams.get("q")?.trim() || undefined,
        limit: url.searchParams.get("limit")?.trim() || undefined,
        offset: url.searchParams.get("offset")?.trim() || undefined,
      });
      const result = manager.actions.listActions(query);
      return apiOk(requestId, result);
    }

    const segments = routePath.split("/").filter(Boolean); // ["actions", actionId, ("reply")?]
    const actionId = segments[1] ? safeDecodeUriComponent(segments[1], "actionId") : "";
    if (!actionId) {
      throw AppError.badRequest("缺少 actionId", "VALIDATION_ERROR", { field: "actionId" });
    }

    // GET /actions/:actionId
    if (req.method === "GET" && segments.length === 2) {
      const item = manager.actions.getAction(actionId, workspaceIdParam);
      return apiOk(requestId, { item });
    }

    // PATCH /actions/:actionId
    if (req.method === "PATCH" && segments.length === 2) {
      const body = await parseBodyWithSchema(req, UpdateActionBodySchema);
      const item = manager.actions.updateAction(actionId, body, { workspaceId: workspaceIdParam });
      return apiOk(requestId, { item });
    }

    // POST /actions/:actionId/reply
    if (req.method === "POST" && segments.length === 3 && segments[2] === "reply") {
      const body = await parseBodyWithSchema(req, ReplyActionBodySchema);
      const result = manager.actions.replyToAction(actionId, body, { workspaceId: workspaceIdParam });
      return apiOk(requestId, result);
    }

    // DELETE /actions/:actionId
    if (req.method === "DELETE" && segments.length === 2) {
      manager.actions.deleteAction(actionId, { workspaceId: workspaceIdParam });
      return apiOk(requestId, { deleted: true, actionId });
    }

    return apiError(requestId, 404, "ROUTE_NOT_FOUND", `未找到路由: ${req.method} ${routePath}`);
  } catch (err) {
    return apiErrorFromUnknown(requestId, err);
  }
}
