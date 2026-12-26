/**
 * Hub-Bot — Workspace Built-In Multi-Dimensional Tables HTTP Routes
 *
 * Mounted BEFORE `handleWorkspaceRoutes` in `http-server.ts` and strictly scoped to
 * `/workspaces/:workspaceId/tables(/...)` so it never swallows other `/workspaces/*` routes.
 *
 * Endpoints:
 *   GET    /api/workspaces/:workspaceId/tables
 *   PUT    /api/workspaces/:workspaceId/tables/:tableId
 *   DELETE /api/workspaces/:workspaceId/tables/:tableId
 *   GET    /api/workspaces/:workspaceId/tables/:tableId/rows
 *   POST   /api/workspaces/:workspaceId/tables/:tableId/rows               (201)
 *   GET    /api/workspaces/:workspaceId/tables/:tableId/rows/:rowId
 *   PATCH  /api/workspaces/:workspaceId/tables/:tableId/rows/:rowId
 *   POST   /api/workspaces/:workspaceId/tables/:tableId/rows/:rowId/comments (201)
 *   DELETE /api/workspaces/:workspaceId/tables/:tableId/rows/:rowId
 */

import {
  AppError,
  apiError,
  apiErrorFromUnknown,
  apiOk,
  resolveRequestId,
} from "../core/http.js";
import { parseBodyWithSchema, requiredTrimmedString, z } from "../core/schema.js";
import { getBotManager, type BotRuntimeManager } from "../bots/manager.js";
import type { ProjectStatusSemantic } from "../bots/types.js";

const ProjectStatusSemanticSchema = z.enum(["todo", "active", "review", "done"] as const, {
  error: "status semantic 仅支持 todo | active | review | done",
});

const ProjectOptionToneSchema = z.enum(["neutral", "blue", "orange", "red"] as const, {
  error: "tone 仅支持 neutral | blue | orange | red",
});

const ProjectColumnTypeSchema = z.enum(
  ["single_select", "multi_select", "text", "number", "date", "url_or_ref"] as const,
  { error: "列类型仅支持 single_select | multi_select | text | number | date | url_or_ref" },
);

const ProjectStatusOptionSchema = z.object({
  id: requiredTrimmedString("statusOption.id"),
  label: requiredTrimmedString("statusOption.label"),
  semantic: ProjectStatusSemanticSchema,
  tone: ProjectOptionToneSchema.optional(),
});

const ProjectColumnOptionSchema = z.object({
  id: requiredTrimmedString("columnOption.id"),
  label: requiredTrimmedString("columnOption.label"),
  tone: ProjectOptionToneSchema.optional(),
});

const ProjectTableColumnSchema = z.object({
  key: requiredTrimmedString("column.key"),
  label: requiredTrimmedString("column.label"),
  type: ProjectColumnTypeSchema,
  options: z.array(ProjectColumnOptionSchema).optional(),
  required: z.boolean().optional(),
  width: z.number().finite().optional(),
});

const DefineTableSchemaBodySchema = z.object({
  name: requiredTrimmedString("表格名称"),
  description: z.string({ error: "description 必须是字符串" }).nullable().optional(),
  codePrefix: z.string({ error: "codePrefix 必须是字符串" }).optional(),
  statusOptions: z.array(ProjectStatusOptionSchema).optional(),
  columns: z.array(ProjectTableColumnSchema).optional(),
  defaultGroupBy: z.string({ error: "defaultGroupBy 必须是字符串" }).nullable().optional(),
  ownerLeaderBotId: z.string({ error: "ownerLeaderBotId 必须是字符串" }).nullable().optional(),
});

const CellValueSchema = z.union([
  z.string(),
  z.number().finite(),
  z.array(z.string()),
  z.null(),
]);

const ExternalRefSchema = z.object({
  provider: requiredTrimmedString("externalRef.provider"),
  id: requiredTrimmedString("externalRef.id"),
  url: z.string({ error: "externalRef.url 必须是字符串" }).optional(),
});

const CreateRowBodySchema = z.object({
  title: requiredTrimmedString("行标题"),
  description: z.string({ error: "description 必须是字符串" }).nullable().optional(),
  statusId: z.string({ error: "statusId 必须是字符串" }).optional(),
  cells: z.record(z.string(), CellValueSchema).optional(),
  ownerBotId: z.string({ error: "ownerBotId 必须是字符串" }).nullable().optional(),
  ownerName: z.string({ error: "ownerName 必须是字符串" }).nullable().optional(),
  blackboardRefs: z.array(z.string()).nullable().optional(),
  externalRef: ExternalRefSchema.nullable().optional(),
  notifyReview: z.boolean({ error: "notifyReview 必须是布尔值" }).optional(),
  reviewComment: z
    .string({ error: "reviewComment 必须是字符串" })
    .max(2000, "reviewComment 最多 2000 字符")
    .optional(),
});

const PatchRowBodySchema = z.object({
  title: requiredTrimmedString("行标题").optional(),
  description: z.string({ error: "description 必须是字符串" }).nullable().optional(),
  statusId: z.string({ error: "statusId 必须是字符串" }).optional(),
  cells: z.record(z.string(), CellValueSchema).optional(),
  ownerBotId: z.string({ error: "ownerBotId 必须是字符串" }).nullable().optional(),
  ownerName: z.string({ error: "ownerName 必须是字符串" }).nullable().optional(),
  blackboardRefs: z.array(z.string()).nullable().optional(),
  externalRef: ExternalRefSchema.nullable().optional(),
  notifyReview: z.boolean({ error: "notifyReview 必须是布尔值" }).optional(),
  reviewComment: z
    .string({ error: "reviewComment 必须是字符串" })
    .max(2000, "reviewComment 最多 2000 字符")
    .optional(),
});

const AddCommentBodySchema = z.object({
  text: requiredTrimmedString("评论内容"),
});

const VALID_SEMANTICS = new Set<ProjectStatusSemantic>(["todo", "active", "review", "done"]);

function safeDecodeSegment(raw: string, field: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw AppError.badRequest(`URL 路径参数 ${field} 编码非法`, "VALIDATION_ERROR", { field });
  }
}

export async function handleProjectTableRoutes(
  req: Request,
  routePath: string,
  manager: BotRuntimeManager = getBotManager(),
  requestId: string = resolveRequestId(req),
): Promise<Response | null> {
  if (!routePath.startsWith("/workspaces/")) {
    return null;
  }

  const segments = routePath.split("/").filter(Boolean);
  // Only match `/workspaces/:workspaceId/tables` and subpaths
  if (segments.length < 3 || segments[0] !== "workspaces" || segments[2] !== "tables") {
    return null;
  }

  try {
    const workspaceId = safeDecodeSegment(segments[1]!, "workspaceId");

    // GET /workspaces/:workspaceId/tables
    if (req.method === "GET" && segments.length === 3) {
      const tables = manager.listProjectTables(workspaceId);
      return apiOk(requestId, { workspaceId, tables });
    }

    if (segments.length >= 4) {
      const tableId = safeDecodeSegment(segments[3]!, "tableId");

      // PUT /workspaces/:workspaceId/tables/:tableId
      if (req.method === "PUT" && segments.length === 4) {
        const body = await parseBodyWithSchema(req, DefineTableSchemaBodySchema);
        const table = manager.defineProjectTableSchema(
          workspaceId,
          {
            id: tableId,
            name: body.name,
            description: body.description,
            codePrefix: body.codePrefix,
            statusOptions: body.statusOptions,
            columns: body.columns,
            defaultGroupBy: body.defaultGroupBy,
            ownerLeaderBotId: body.ownerLeaderBotId,
          },
          "human",
        );
        return apiOk(requestId, { table });
      }

      // DELETE /workspaces/:workspaceId/tables/:tableId
      if (req.method === "DELETE" && segments.length === 4) {
        const deleted = manager.deleteProjectTable(workspaceId, tableId, "human");
        return apiOk(requestId, deleted);
      }

      // /workspaces/:workspaceId/tables/:tableId/rows...
      if (segments[4] === "rows") {
        // GET /workspaces/:workspaceId/tables/:tableId/rows
        if (req.method === "GET" && segments.length === 5) {
          const url = new URL(req.url);
          const statusId = url.searchParams.get("statusId")?.trim() || undefined;
          const rawSemantic = url.searchParams.get("semantic")?.trim() || undefined;
          let semantic: ProjectStatusSemantic | undefined;
          if (rawSemantic) {
            if (!VALID_SEMANTICS.has(rawSemantic as ProjectStatusSemantic)) {
              throw AppError.badRequest(
                `非法的 semantic 查询参数: ${rawSemantic}（仅支持 todo | active | review | done）`,
                "VALIDATION_ERROR",
                { field: "semantic" },
              );
            }
            semantic = rawSemantic as ProjectStatusSemantic;
          }
          const filterKey = url.searchParams.get("filterKey")?.trim() || undefined;
          const filterValue = url.searchParams.get("filterValue")?.trim() || undefined;
          const q = url.searchParams.get("q")?.trim() || undefined;
          const groupBy = url.searchParams.get("groupBy")?.trim() || undefined;

          const result = manager.queryProjectTableRows(workspaceId, tableId, {
            statusId,
            semantic,
            filterKey,
            filterValue,
            q,
            groupBy,
          });
          return apiOk(requestId, { workspaceId, ...result });
        }

        // POST /workspaces/:workspaceId/tables/:tableId/rows (201)
        if (req.method === "POST" && segments.length === 5) {
          const body = await parseBodyWithSchema(req, CreateRowBodySchema);
          const result = manager.upsertProjectTableRow(
            workspaceId,
            tableId,
            {
              title: body.title,
              description: body.description,
              statusId: body.statusId,
              cells: body.cells,
              ownerBotId: body.ownerBotId,
              ownerName: body.ownerName,
              blackboardRefs: body.blackboardRefs,
              externalRef: body.externalRef,
              notifyReview: body.notifyReview,
            },
            "human",
          );
          return apiOk(requestId, result, { status: 201 });
        }

        if (segments.length >= 6) {
          const rowId = safeDecodeSegment(segments[5]!, "rowId");

          // GET /workspaces/:workspaceId/tables/:tableId/rows/:rowId
          if (req.method === "GET" && segments.length === 6) {
            const detail = manager.getProjectTableRowDetail(workspaceId, tableId, rowId);
            return apiOk(requestId, { workspaceId, ...detail });
          }

          // PATCH /workspaces/:workspaceId/tables/:tableId/rows/:rowId
          if (req.method === "PATCH" && segments.length === 6) {
            const body = await parseBodyWithSchema(req, PatchRowBodySchema);
            const result = manager.upsertProjectTableRow(
              workspaceId,
              tableId,
              {
                rowId,
                title: body.title,
                description: body.description,
                statusId: body.statusId,
                cells: body.cells,
                ownerBotId: body.ownerBotId,
                ownerName: body.ownerName,
                blackboardRefs: body.blackboardRefs,
                externalRef: body.externalRef,
                notifyReview: body.notifyReview,
                reviewComment: body.reviewComment,
              },
              "human",
            );
            return apiOk(requestId, result);
          }

          // DELETE /workspaces/:workspaceId/tables/:tableId/rows/:rowId
          if (req.method === "DELETE" && segments.length === 6) {
            const deleted = manager.deleteProjectTableRow(workspaceId, tableId, rowId, "human");
            return apiOk(requestId, deleted);
          }

          // POST /workspaces/:workspaceId/tables/:tableId/rows/:rowId/comments (201)
          if (req.method === "POST" && segments.length === 7 && segments[6] === "comments") {
            const body = await parseBodyWithSchema(req, AddCommentBodySchema);
            const result = manager.commentProjectTableRow(
              workspaceId,
              tableId,
              rowId,
              body.text,
              "human",
            );
            return apiOk(requestId, result, { status: 201 });
          }
        }
      }
    }

    return apiError(requestId, 404, "ROUTE_NOT_FOUND", `未找到路由: ${req.method} ${routePath}`);
  } catch (err) {
    return apiErrorFromUnknown(requestId, err);
  }
}
