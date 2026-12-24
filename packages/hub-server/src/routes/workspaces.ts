/**
 * Hub-Bot — Top-Level Workspace Project Isolation HTTP Routes (`/api/workspaces`)
 */

import {
  AppError,
  apiError,
  apiErrorFromUnknown,
  apiOk,
  resolveRequestId,
} from "../core/http.js";
import {
  nullishToUndefined,
  parseBodyWithSchema,
  requiredTrimmedString,
  z,
} from "../core/schema.js";
import { getBotManager, type BotRuntimeManager } from "../bots/manager.js";

const CreateWorkspaceBodySchema = z.object({
  name: requiredTrimmedString("项目名称"),
  description: nullishToUndefined(z.string({ error: "字段 description 必须是字符串" })),
  rootDir: nullishToUndefined(z.string({ error: "字段 rootDir 必须是字符串" })),
});

const UpdateWorkspaceBodySchema = z.object({
  name: requiredTrimmedString("项目名称").optional(),
  description: z
    .string({ error: "字段 description 必须是字符串" })
    .nullable()
    .optional()
    .transform((v) => (v === null ? "" : v)),
  rootDir: z
    .string({ error: "字段 rootDir 必须是字符串" })
    .nullable()
    .optional()
    .transform((v) => (v === null ? "" : v)),
});

export async function handleWorkspaceRoutes(
  req: Request,
  routePath: string,
  manager: BotRuntimeManager = getBotManager(),
  requestId: string = resolveRequestId(req),
): Promise<Response | null> {
  if (routePath !== "/workspaces" && !routePath.startsWith("/workspaces/")) {
    return null;
  }

  try {
    // GET /workspaces
    if (req.method === "GET" && routePath === "/workspaces") {
      return apiOk(requestId, {
        workspaces: manager.listWorkspaceSummaries(),
      });
    }

    // POST /workspaces
    if (req.method === "POST" && routePath === "/workspaces") {
      const body = await parseBodyWithSchema(req, CreateWorkspaceBodySchema);
      const workspace = manager.createWorkspace(body);
      return apiOk(requestId, { workspace }, { status: 201 });
    }

    const segments = routePath.split("/").filter(Boolean); // ["workspaces", workspaceId]
    const workspaceId = segments[1] ? decodeURIComponent(segments[1]) : "";
    if (!workspaceId) {
      throw AppError.badRequest("缺少 workspaceId", "VALIDATION_ERROR", { field: "workspaceId" });
    }

    // PATCH /workspaces/:workspaceId
    if (req.method === "PATCH" && segments.length === 2) {
      const body = await parseBodyWithSchema(req, UpdateWorkspaceBodySchema);
      const workspace = manager.updateWorkspace(workspaceId, body);
      return apiOk(requestId, { workspace });
    }

    // DELETE /workspaces/:workspaceId
    if (req.method === "DELETE" && segments.length === 2) {
      const deleted = manager.deleteWorkspace(workspaceId);
      if (!deleted) {
        throw AppError.notFound("WORKSPACE_NOT_FOUND", `顶层项目不存在: ${workspaceId}`);
      }
      return apiOk(requestId, { deleted: true, workspaceId });
    }

    return apiError(requestId, 404, "ROUTE_NOT_FOUND", `未找到路由: ${req.method} ${routePath}`);
  } catch (err) {
    return apiErrorFromUnknown(requestId, err);
  }
}
