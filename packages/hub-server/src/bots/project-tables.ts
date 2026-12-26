/**
 * Hub-Bot — Workspace Built-In AI-Definable Multi-Dimensional Table Engine (`project-tables`)
 *
 * Physical storage per isolated workspace:
 *   `<HUB_DIR>/state/workspaces/<workspaceId>/tables.json` (0700 dir / 0600 atomic write)
 *
 * Core invariants:
 *   - 100% per-workspace physical isolation with strict path-traversal checks
 *   - Fixed core 4 fields (code, title, statusId/semantic, owner/refs) + up to 12 AI-definable custom columns
 *   - 6 strongly validated column types: single_select, multi_select, text, number, date, url_or_ref
 *   - Hard guardrails: 20 tables/workspace, 12 custom columns/table, 500 rows/table, 24 options/select,
 *     2..12 statusOptions covering at least one `todo` and one `done` semantic state
 *   - Schema evolution increments `schemaVersion`, preserves `nextSeq` and historical rows safely
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readJsonSafeWithQuarantine, writeJsonAtomicSafe } from "../core/atomic-store.js";
import { AppError } from "../core/http.js";
import { createLogger } from "../core/logger.js";
import type {
  ProjectColumnOption,
  ProjectColumnType,
  ProjectOptionTone,
  ProjectRowComment,
  ProjectRowExternalRef,
  ProjectStatusOption,
  ProjectStatusSemantic,
  ProjectTableColumn,
  ProjectTableRow,
  ProjectTableSchema,
} from "./types.js";

export const MAX_TABLES_PER_WORKSPACE = 20;
export const MAX_CUSTOM_COLUMNS_PER_TABLE = 12;
export const MAX_ROWS_PER_TABLE = 500;
export const MAX_OPTIONS_PER_COLUMN = 24;
export const MIN_STATUS_OPTIONS = 2;
export const MAX_STATUS_OPTIONS = 12;
export const MAX_TABLE_NAME_LEN = 60;
export const MAX_TABLE_DESC_LEN = 300;
export const MAX_COLUMN_LABEL_LEN = 40;
export const MAX_ROW_TITLE_LEN = 160;
export const MAX_ROW_DESC_LEN = 4000;
export const MAX_TEXT_CELL_LEN = 500;
export const MAX_URL_REF_CELL_LEN = 300;
export const MAX_COMMENT_LEN = 2000;
export const MAX_COMMENTS_PER_ROW = 100;
const MAX_BLACKBOARD_REFS = 16;

export const VALID_WORKSPACE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
export const VALID_TABLE_ID_RE = /^[a-zA-Z0-9_-]{1,48}$/;
export const VALID_COLUMN_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/;
export const VALID_CODE_PREFIX_RE = /^[A-Z][A-Z0-9]{0,7}$/;
export const VALID_OPTION_ID_RE = /^[a-zA-Z0-9._-]{1,48}$/;

const RESERVED_COLUMN_KEYS = new Set([
  "id",
  "tableId",
  "workspaceId",
  "code",
  "title",
  "description",
  "status",
  "statusId",
  "cells",
  "ownerBotId",
  "ownerName",
  "blackboardRefs",
  "externalRef",
  "comments",
  "createdAt",
  "updatedAt",
]);

const VALID_SEMANTICS = new Set<ProjectStatusSemantic>(["todo", "active", "review", "done"]);
const VALID_TONES = new Set<ProjectOptionTone>(["neutral", "blue", "orange", "red"]);
const VALID_COLUMN_TYPES = new Set<ProjectColumnType>([
  "single_select",
  "multi_select",
  "text",
  "number",
  "date",
  "url_or_ref",
]);

const DATE_YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const FORBIDDEN_URI_SCHEME_RE = /^\s*(javascript|data|vbscript):/i;

const DEFAULT_STATUS_OPTIONS: readonly ProjectStatusOption[] = [
  { id: "todo", label: "已排期", semantic: "todo", tone: "neutral" },
  { id: "active", label: "进行中", semantic: "active", tone: "blue" },
  { id: "review", label: "待我验收", semantic: "review", tone: "orange" },
  { id: "done", label: "已完成", semantic: "done", tone: "neutral" },
];

const tablesLogger = createLogger({ module: "tables" });

function cloneTableSchema(schema: ProjectTableSchema): ProjectTableSchema {
  const out: ProjectTableSchema = {
    ...schema,
    statusOptions: schema.statusOptions.map((o) => ({ ...o })),
    columns: schema.columns.map((c) => ({
      ...c,
      ...(c.options ? { options: c.options.map((o) => ({ ...o })) } : {}),
    })),
  };
  if (schema.ownerLeaderBotId) {
    out.ownerLeaderBotId = schema.ownerLeaderBotId;
  } else {
    delete out.ownerLeaderBotId;
  }
  if (schema.ownerLeaderName) {
    out.ownerLeaderName = schema.ownerLeaderName;
  } else {
    delete out.ownerLeaderName;
  }
  return out;
}

function cloneRow(row: ProjectTableRow): ProjectTableRow {
  const cellsCopy: Record<string, string | string[] | number> = {};
  for (const [k, v] of Object.entries(row.cells ?? {})) {
    cellsCopy[k] = Array.isArray(v) ? [...v] : v;
  }
  return {
    ...row,
    cells: cellsCopy,
    ...(row.blackboardRefs ? { blackboardRefs: [...row.blackboardRefs] } : {}),
    ...(row.externalRef ? { externalRef: { ...row.externalRef } } : {}),
    comments: (row.comments ?? []).map((c) => ({ ...c })),
  };
}

function isValidCalendarDateString(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const ymd = DATE_YMD_RE.exec(trimmed);
  if (ymd) {
    const year = Number(ymd[1]);
    const month = Number(ymd[2]);
    const day = Number(ymd[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return false;
    const d = new Date(Date.UTC(year, month - 1, day));
    return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
  }
  const ms = Date.parse(trimmed);
  return !Number.isNaN(ms);
}

function validateCellValueForColumn(
  col: ProjectTableColumn,
  rawVal: unknown,
): { ok: true; value: string | string[] | number | null } | { ok: false; reason: string } {
  if (rawVal === null) {
    return { ok: true, value: null };
  }

  switch (col.type) {
    case "single_select": {
      if (typeof rawVal !== "string") {
        return { ok: false, reason: `列 ${col.key}（single_select）必须是字符串选项 ID` };
      }
      const trimmed = rawVal.trim();
      if (!trimmed) return { ok: true, value: null };
      const validIds = new Set((col.options ?? []).map((o) => o.id));
      if (!validIds.has(trimmed)) {
        return {
          ok: false,
          reason: `列 ${col.key} 的值 "${trimmed}" 不在可选列表中（可选: ${[...validIds].join(", ")}）`,
        };
      }
      return { ok: true, value: trimmed };
    }

    case "multi_select": {
      if (!Array.isArray(rawVal) || !rawVal.every((v) => typeof v === "string")) {
        return { ok: false, reason: `列 ${col.key}（multi_select）必须是字符串选项 ID 数组` };
      }
      const validIds = new Set((col.options ?? []).map((o) => o.id));
      const out: string[] = [];
      const seen = new Set<string>();
      for (const item of rawVal) {
        const trimmed = item.trim();
        if (!trimmed) continue;
        if (!validIds.has(trimmed)) {
          return {
            ok: false,
            reason: `列 ${col.key} 包含非法选项 "${trimmed}"（可选: ${[...validIds].join(", ")}）`,
          };
        }
        if (!seen.has(trimmed)) {
          seen.add(trimmed);
          out.push(trimmed);
        }
      }
      if (out.length === 0) return { ok: true, value: null };
      return { ok: true, value: out };
    }

    case "text": {
      if (typeof rawVal !== "string") {
        return { ok: false, reason: `列 ${col.key}（text）必须是字符串` };
      }
      const trimmed = rawVal.trim();
      if (!trimmed) return { ok: true, value: null };
      if (trimmed.length > MAX_TEXT_CELL_LEN) {
        return {
          ok: false,
          reason: `列 ${col.key}（text）长度不能超过 ${MAX_TEXT_CELL_LEN} 字符（当前 ${trimmed.length}）`,
        };
      }
      return { ok: true, value: trimmed };
    }

    case "number": {
      if (typeof rawVal !== "number" || !Number.isFinite(rawVal)) {
        return { ok: false, reason: `列 ${col.key}（number）必须是有效有限数字` };
      }
      return { ok: true, value: rawVal };
    }

    case "date": {
      if (typeof rawVal !== "string") {
        return { ok: false, reason: `列 ${col.key}（date）必须是 YYYY-MM-DD 或 ISO 8601 日期字符串` };
      }
      const trimmed = rawVal.trim();
      if (!trimmed) return { ok: true, value: null };
      if (!isValidCalendarDateString(trimmed)) {
        return { ok: false, reason: `列 ${col.key}（date）不是合法日期格式: "${trimmed}"` };
      }
      return { ok: true, value: trimmed };
    }

    case "url_or_ref": {
      if (typeof rawVal !== "string") {
        return { ok: false, reason: `列 ${col.key}（url_or_ref）必须是字符串` };
      }
      const trimmed = rawVal.trim();
      if (!trimmed) return { ok: true, value: null };
      if (trimmed.length > MAX_URL_REF_CELL_LEN) {
        return {
          ok: false,
          reason: `列 ${col.key}（url_or_ref）长度不能超过 ${MAX_URL_REF_CELL_LEN} 字符（当前 ${trimmed.length}）`,
        };
      }
      if (FORBIDDEN_URI_SCHEME_RE.test(trimmed)) {
        return { ok: false, reason: `列 ${col.key}（url_or_ref）禁止不安全的链接协议` };
      }
      return { ok: true, value: trimmed };
    }
  }
}

function normalizeBlackboardRefs(refs: string[] | undefined): string[] | undefined {
  if (!refs) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of refs) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.length > 128) {
      throw AppError.badRequest("blackboardRefs 中单条 key 长度不能超过 128 字符", "VALIDATION_ERROR", {
        field: "blackboardRefs",
      });
    }
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length > MAX_BLACKBOARD_REFS) {
      throw AppError.badRequest(`blackboardRefs 最多支持 ${MAX_BLACKBOARD_REFS} 个指针`, "VALIDATION_ERROR", {
        field: "blackboardRefs",
      });
    }
  }
  return out.length > 0 ? out : undefined;
}

function normalizeExternalRef(ref: ProjectRowExternalRef | null | undefined): ProjectRowExternalRef | undefined {
  if (!ref) return undefined;
  const provider = typeof ref.provider === "string" ? ref.provider.trim() : "";
  const id = typeof ref.id === "string" ? ref.id.trim() : "";
  if (!provider || !id) {
    throw AppError.badRequest("externalRef 必须包含非空的 provider 与 id", "VALIDATION_ERROR", {
      field: "externalRef",
    });
  }
  let url: string | undefined;
  if (ref.url !== undefined && ref.url !== null && ref.url !== "") {
    if (typeof ref.url !== "string") {
      throw AppError.badRequest("externalRef.url 必须是字符串", "VALIDATION_ERROR", { field: "externalRef.url" });
    }
    const trimmedUrl = ref.url.trim();
    if (trimmedUrl.length > MAX_URL_REF_CELL_LEN || FORBIDDEN_URI_SCHEME_RE.test(trimmedUrl)) {
      throw AppError.badRequest("externalRef.url 长度超限或包含非法协议", "VALIDATION_ERROR", {
        field: "externalRef.url",
      });
    }
    url = trimmedUrl;
  }
  return { provider: provider.slice(0, 48), id: id.slice(0, 128), ...(url ? { url } : {}) };
}

interface WorkspaceTablesFileData {
  tables: Record<
    string,
    {
      schema: ProjectTableSchema;
      rows: ProjectTableRow[];
      ownerCleared?: boolean;
    }
  >;
}

export interface TableCaller {
  botId: string;
  name: string;
}

export interface DefineTableSchemaInput {
  id: string;
  name: string;
  description?: string | null;
  codePrefix?: string;
  statusOptions?: ProjectStatusOption[];
  columns?: ProjectTableColumn[];
  defaultGroupBy?: string | null;
  ownerLeaderBotId?: string | null;
  ownerLeaderName?: string;
}

export interface UpsertTableRowInput {
  rowId?: string;
  title?: string;
  description?: string | null;
  statusId?: string;
  cells?: Record<string, string | string[] | number | null | undefined>;
  ownerBotId?: string | null;
  ownerName?: string | null;
  blackboardRefs?: string[] | null;
  externalRef?: ProjectRowExternalRef | null;
}

export interface QueryTableRowsOptions {
  statusId?: string;
  semantic?: ProjectStatusSemantic;
  filterKey?: string;
  filterValue?: string;
  q?: string;
  groupBy?: string;
}

export interface ProjectTableGroup<TRow = ProjectTableRow> {
  key: string;
  label: string;
  tone?: ProjectOptionTone;
  count: number;
  rows: TRow[];
}

export interface ProjectTableSummary {
  table: ProjectTableSchema;
  rowCount: number;
  statusCounts: Record<ProjectStatusSemantic, number>;
}

export interface ProjectTableEvent {
  workspaceId: string;
  tableId: string;
  rowId?: string;
  reason:
    | "schema_updated"
    | "table_deleted"
    | "row_created"
    | "row_updated"
    | "row_commented"
    | "row_deleted";
}

export interface ProjectTableStoreOptions {
  hubDir: string;
  now?: () => Date;
  hasWorkspace?: (workspaceId: string) => boolean;
  onEvent?: (ev: ProjectTableEvent) => void;
}

export class ProjectTableStore {
  private readonly hubDir: string;
  private readonly nowFn: () => Date;
  private readonly hasWorkspaceFn?: (workspaceId: string) => boolean;
  private readonly onEventFn?: (ev: ProjectTableEvent) => void;

  constructor(opts: ProjectTableStoreOptions) {
    this.hubDir = opts.hubDir;
    this.nowFn = opts.now ?? (() => new Date());
    this.hasWorkspaceFn = opts.hasWorkspace;
    this.onEventFn = opts.onEvent;
  }

  private assertValidWorkspaceId(workspaceId: string): string {
    const trimmed = typeof workspaceId === "string" ? workspaceId.trim() : "";
    if (!trimmed || !VALID_WORKSPACE_ID_RE.test(trimmed)) {
      throw AppError.badRequest(`非法的项目 ID: ${workspaceId || "(空)"}`, "VALIDATION_ERROR", {
        field: "workspaceId",
      });
    }
    return trimmed;
  }

  private assertWorkspaceExists(workspaceId: string): string {
    const cleanId = this.assertValidWorkspaceId(workspaceId);
    if (this.hasWorkspaceFn && !this.hasWorkspaceFn(cleanId)) {
      throw AppError.notFound("WORKSPACE_NOT_FOUND", `顶层项目不存在: ${cleanId}`);
    }
    return cleanId;
  }

  private assertValidTableId(tableId: string): string {
    const trimmed = typeof tableId === "string" ? tableId.trim() : "";
    if (!trimmed || !VALID_TABLE_ID_RE.test(trimmed)) {
      throw AppError.badRequest(
        "表格 ID 不合法（仅允许 1-48 位字母、数字、下划线或短横线）",
        "VALIDATION_ERROR",
        { field: "tableId" },
      );
    }
    return trimmed;
  }

  tablesFilePath(workspaceId: string): string {
    const cleanWsId = this.assertValidWorkspaceId(workspaceId);
    return path.join(this.hubDir, "state", "workspaces", cleanWsId, "tables.json");
  }

  private loadWorkspaceData(workspaceId: string): WorkspaceTablesFileData {
    const filePath = this.tablesFilePath(workspaceId);
    const raw = readJsonSafeWithQuarantine<unknown>(filePath, null, {
      validate: (v) =>
        v !== null &&
        typeof v === "object" &&
        !Array.isArray(v) &&
        (v as { tables?: unknown }).tables !== null &&
        typeof (v as { tables?: unknown }).tables === "object" &&
        !Array.isArray((v as { tables?: unknown }).tables),
      logger: tablesLogger,
    });
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { tables: {} };
    }
    const obj = raw as { tables?: unknown };
    if (!obj.tables || typeof obj.tables !== "object" || Array.isArray(obj.tables)) {
      return { tables: {} };
    }
    const tables: WorkspaceTablesFileData["tables"] = {};
    for (const [key, entry] of Object.entries(obj.tables as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as {
        schema?: ProjectTableSchema;
        rows?: ProjectTableRow[];
        ownerCleared?: boolean;
      };
      if (!rec.schema || typeof rec.schema.id !== "string") continue;
      tables[key] = {
        schema: cloneTableSchema(rec.schema),
        rows: Array.isArray(rec.rows) ? rec.rows.map(cloneRow) : [],
        ...(rec.ownerCleared === true ? { ownerCleared: true } : {}),
      };
    }
    return { tables };
  }

  private saveWorkspaceData(workspaceId: string, data: WorkspaceTablesFileData): void {
    writeJsonAtomicSafe(this.tablesFilePath(workspaceId), data, { fileMode: 0o600, logger: tablesLogger });
  }

  private validateStatusOptions(rawOptions: ProjectStatusOption[]): ProjectStatusOption[] {
    if (!Array.isArray(rawOptions)) {
      throw AppError.badRequest("statusOptions 必须是数组", "VALIDATION_ERROR", { field: "statusOptions" });
    }
    if (rawOptions.length < MIN_STATUS_OPTIONS || rawOptions.length > MAX_STATUS_OPTIONS) {
      throw AppError.badRequest(
        `statusOptions 数量必须在 ${MIN_STATUS_OPTIONS}..${MAX_STATUS_OPTIONS} 之间（当前 ${rawOptions.length}）`,
        "VALIDATION_ERROR",
        { field: "statusOptions" },
      );
    }
    const seen = new Set<string>();
    const out: ProjectStatusOption[] = [];
    let hasTodo = false;
    let hasDone = false;

    for (const opt of rawOptions) {
      if (!opt || typeof opt !== "object") {
        throw AppError.badRequest("statusOptions 包含非法元素", "VALIDATION_ERROR", { field: "statusOptions" });
      }
      const id = typeof opt.id === "string" ? opt.id.trim() : "";
      const label = typeof opt.label === "string" ? opt.label.trim() : "";
      if (!id || !VALID_OPTION_ID_RE.test(id)) {
        throw AppError.badRequest(`非法的 statusOption id: "${id}"`, "VALIDATION_ERROR", { field: "statusOptions" });
      }
      if (seen.has(id)) {
        throw AppError.badRequest(`statusOptions 存在重复 id: "${id}"`, "VALIDATION_ERROR", {
          field: "statusOptions",
        });
      }
      if (!label || label.length > MAX_COLUMN_LABEL_LEN) {
        throw AppError.badRequest(`statusOption "${id}" 的 label 不能为空且不超过 ${MAX_COLUMN_LABEL_LEN} 字符`, "VALIDATION_ERROR", {
          field: "statusOptions",
        });
      }
      if (!VALID_SEMANTICS.has(opt.semantic)) {
        throw AppError.badRequest(`statusOption "${id}" 的 semantic 不合法（仅支持 todo|active|review|done）`, "VALIDATION_ERROR", {
          field: "statusOptions",
        });
      }
      if (opt.tone !== undefined && !VALID_TONES.has(opt.tone)) {
        throw AppError.badRequest(`statusOption "${id}" 的 tone 不合法（仅支持 neutral|blue|orange|red）`, "VALIDATION_ERROR", {
          field: "statusOptions",
        });
      }
      if (opt.semantic === "todo") hasTodo = true;
      if (opt.semantic === "done") hasDone = true;
      seen.add(id);
      out.push({
        id,
        label,
        semantic: opt.semantic,
        ...(opt.tone ? { tone: opt.tone } : {}),
      });
    }

    if (!hasTodo || !hasDone) {
      throw AppError.badRequest(
        "statusOptions 必须至少包含一个 semantic='todo' 与一个 semantic='done' 的状态选项",
        "VALIDATION_ERROR",
        { field: "statusOptions" },
      );
    }
    return out;
  }

  private validateColumns(rawColumns: ProjectTableColumn[]): ProjectTableColumn[] {
    if (!Array.isArray(rawColumns)) {
      throw AppError.badRequest("columns 必须是数组", "VALIDATION_ERROR", { field: "columns" });
    }
    if (rawColumns.length > MAX_CUSTOM_COLUMNS_PER_TABLE) {
      throw AppError.conflict(
        "CONFLICT",
        `单张表自定义列已达上限 ${MAX_CUSTOM_COLUMNS_PER_TABLE} 列（当前提交 ${rawColumns.length} 列）`,
      );
    }
    const seenKeys = new Set<string>();
    const out: ProjectTableColumn[] = [];

    for (const col of rawColumns) {
      if (!col || typeof col !== "object") {
        throw AppError.badRequest("columns 包含非法定义", "VALIDATION_ERROR", { field: "columns" });
      }
      const key = typeof col.key === "string" ? col.key.trim() : "";
      if (!key || !VALID_COLUMN_KEY_RE.test(key)) {
        throw AppError.badRequest(
          `非法列 key "${key}"（需匹配 ^[a-zA-Z][a-zA-Z0-9_-]{0,39}$）`,
          "VALIDATION_ERROR",
          { field: "columns" },
        );
      }
      if (RESERVED_COLUMN_KEYS.has(key)) {
        throw AppError.badRequest(`列 key "${key}" 为系统保留字段，请换用其他名称`, "VALIDATION_ERROR", {
          field: "columns",
        });
      }
      if (seenKeys.has(key)) {
        throw AppError.badRequest(`存在重复列 key: "${key}"`, "VALIDATION_ERROR", { field: "columns" });
      }
      const label = typeof col.label === "string" ? col.label.trim() : "";
      if (!label || label.length > MAX_COLUMN_LABEL_LEN) {
        throw AppError.badRequest(`列 "${key}" 的 label 不能为空且不超过 ${MAX_COLUMN_LABEL_LEN} 字符`, "VALIDATION_ERROR", {
          field: "columns",
        });
      }
      if (!VALID_COLUMN_TYPES.has(col.type)) {
        throw AppError.badRequest(`列 "${key}" 类型 "${String(col.type)}" 不受支持`, "VALIDATION_ERROR", {
          field: "columns",
        });
      }

      let normalizedOptions: ProjectColumnOption[] | undefined;
      if (col.type === "single_select" || col.type === "multi_select") {
        if (!Array.isArray(col.options) || col.options.length === 0) {
          throw AppError.badRequest(`选择列 "${key}" 必须至少提供 1 个选项`, "VALIDATION_ERROR", {
            field: `columns.${key}.options`,
          });
        }
        if (col.options.length > MAX_OPTIONS_PER_COLUMN) {
          throw AppError.badRequest(
            `选择列 "${key}" 最多支持 ${MAX_OPTIONS_PER_COLUMN} 个选项（当前 ${col.options.length}）`,
            "VALIDATION_ERROR",
            { field: `columns.${key}.options` },
          );
        }
        const optSeen = new Set<string>();
        normalizedOptions = [];
        for (const opt of col.options) {
          const optId = typeof opt?.id === "string" ? opt.id.trim() : "";
          const optLabel = typeof opt?.label === "string" ? opt.label.trim() : "";
          if (!optId || !VALID_OPTION_ID_RE.test(optId)) {
            throw AppError.badRequest(`列 "${key}" 包含非法选项 id: "${optId}"`, "VALIDATION_ERROR", {
              field: `columns.${key}.options`,
            });
          }
          if (optSeen.has(optId)) {
            throw AppError.badRequest(`列 "${key}" 存在重复选项 id: "${optId}"`, "VALIDATION_ERROR", {
              field: `columns.${key}.options`,
            });
          }
          if (!optLabel || optLabel.length > MAX_COLUMN_LABEL_LEN) {
            throw AppError.badRequest(`列 "${key}" 选项 "${optId}" 的 label 无效`, "VALIDATION_ERROR", {
              field: `columns.${key}.options`,
            });
          }
          if (opt.tone !== undefined && !VALID_TONES.has(opt.tone)) {
            throw AppError.badRequest(`列 "${key}" 选项 "${optId}" 的 tone 无效`, "VALIDATION_ERROR", {
              field: `columns.${key}.options`,
            });
          }
          optSeen.add(optId);
          normalizedOptions.push({
            id: optId,
            label: optLabel,
            ...(opt.tone ? { tone: opt.tone } : {}),
          });
        }
      }

      let width: number | undefined;
      if (col.width !== undefined) {
        if (typeof col.width !== "number" || !Number.isFinite(col.width) || col.width < 40 || col.width > 1200) {
          throw AppError.badRequest(`列 "${key}" 的 width 必须是 40..1200 的有效数字`, "VALIDATION_ERROR", {
            field: `columns.${key}.width`,
          });
        }
        width = Math.round(col.width);
      }

      seenKeys.add(key);
      out.push({
        key,
        label,
        type: col.type,
        ...(normalizedOptions ? { options: normalizedOptions } : {}),
        ...(col.required ? { required: true } : {}),
        ...(width !== undefined ? { width } : {}),
      });
    }

    return out;
  }

  defineTableSchema(
    workspaceId: string,
    input: DefineTableSchemaInput,
    caller: TableCaller,
  ): ProjectTableSchema {
    const cleanWsId = this.assertWorkspaceExists(workspaceId);
    const tableId = this.assertValidTableId(input.id);

    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name) {
      throw AppError.badRequest("表格名称 name 不能为空", "VALIDATION_ERROR", { field: "name" });
    }
    if (name.length > MAX_TABLE_NAME_LEN) {
      throw AppError.badRequest(
        `表格名称长度不能超过 ${MAX_TABLE_NAME_LEN} 字符（当前 ${name.length}）`,
        "VALIDATION_ERROR",
        { field: "name" },
      );
    }

    let description: string | undefined;
    if (input.description !== undefined && input.description !== null) {
      if (typeof input.description !== "string") {
        throw AppError.badRequest("description 必须是字符串", "VALIDATION_ERROR", { field: "description" });
      }
      const trimmed = input.description.trim();
      if (trimmed.length > MAX_TABLE_DESC_LEN) {
        throw AppError.badRequest(
          `表格简介长度不能超过 ${MAX_TABLE_DESC_LEN} 字符（当前 ${trimmed.length}）`,
          "VALIDATION_ERROR",
          { field: "description" },
        );
      }
      if (trimmed) description = trimmed;
    }

    const data = this.loadWorkspaceData(cleanWsId);
    const existing = data.tables[tableId];

    if (!existing && Object.keys(data.tables).length >= MAX_TABLES_PER_WORKSPACE) {
      throw AppError.conflict(
        "CONFLICT",
        `该项目多维表格数量已达上限 ${MAX_TABLES_PER_WORKSPACE} 张，请复用已有表格或先删除废弃表格`,
      );
    }

    let codePrefix: string;
    if (input.codePrefix !== undefined) {
      const rawPrefix = typeof input.codePrefix === "string" ? input.codePrefix.trim() : "";
      if (!VALID_CODE_PREFIX_RE.test(rawPrefix)) {
        throw AppError.badRequest(
          "codePrefix 必须匹配 ^[A-Z][A-Z0-9]{0,7}$（1-8 位大写字母/数字，字母开头）",
          "VALIDATION_ERROR",
          { field: "codePrefix" },
        );
      }
      codePrefix = rawPrefix;
    } else {
      codePrefix = existing?.schema.codePrefix ?? "ITEM";
    }

    const statusOptions =
      input.statusOptions !== undefined
        ? this.validateStatusOptions(input.statusOptions)
        : existing
          ? existing.schema.statusOptions.map((o) => ({ ...o }))
          : DEFAULT_STATUS_OPTIONS.map((o) => ({ ...o }));

    // L5: Refuse removing any existing statusOption that is still referenced by at least one row
    if (existing && input.statusOptions !== undefined) {
      const nextStatusIds = new Set(statusOptions.map((o) => o.id));
      for (const oldOpt of existing.schema.statusOptions) {
        if (nextStatusIds.has(oldOpt.id)) continue;
        const inUseCount = existing.rows.filter((r) => r.statusId === oldOpt.id).length;
        if (inUseCount > 0) {
          throw AppError.badRequest(
            `状态「${oldOpt.label}」(${oldOpt.id}) 仍有 ${inUseCount} 条记录使用，请先迁移这些记录的状态后再删除该状态选项`,
            "VALIDATION_ERROR",
            { field: "statusOptions", statusId: oldOpt.id, inUseCount },
          );
        }
      }
    }

    const columns =
      input.columns !== undefined
        ? this.validateColumns(input.columns)
        : existing
          ? existing.schema.columns.map((c) => ({
              ...c,
              ...(c.options ? { options: c.options.map((o) => ({ ...o })) } : {}),
            }))
          : [];

    const colMap = new Map(columns.map((c) => [c.key, c]));

    let defaultGroupBy: string | undefined;
    if (input.defaultGroupBy !== undefined) {
      if (input.defaultGroupBy === null || input.defaultGroupBy === "") {
        defaultGroupBy = undefined;
      } else if (typeof input.defaultGroupBy !== "string") {
        throw AppError.badRequest("defaultGroupBy 必须是字符串", "VALIDATION_ERROR", { field: "defaultGroupBy" });
      } else {
        const gb = input.defaultGroupBy.trim();
        if (gb !== "status") {
          const col = colMap.get(gb);
          if (!col || col.type !== "single_select") {
            throw AppError.badRequest(
              `defaultGroupBy 仅支持 "status" 或现有 single_select 列 key（当前值 "${gb}" 无效）`,
              "VALIDATION_ERROR",
              { field: "defaultGroupBy" },
            );
          }
        }
        defaultGroupBy = gb;
      }
    } else if (existing?.schema.defaultGroupBy) {
      const prevGb = existing.schema.defaultGroupBy;
      const prevCol = colMap.get(prevGb);
      if (prevGb === "status" || (prevCol && prevCol.type === "single_select")) {
        defaultGroupBy = prevGb;
      }
    }

    // Resolve department L1 ownership (explicit set / explicit clear / preserve existing)
    let ownerLeaderBotId: string | undefined;
    let ownerLeaderName: string | undefined;
    let ownerCleared: boolean | undefined = existing?.ownerCleared;
    if (input.ownerLeaderBotId === null || (typeof input.ownerLeaderBotId === "string" && input.ownerLeaderBotId.trim() === "")) {
      ownerLeaderBotId = undefined;
      ownerLeaderName = undefined;
      ownerCleared = true;
    } else if (typeof input.ownerLeaderBotId === "string") {
      const cleanOwnerId = input.ownerLeaderBotId.trim();
      ownerLeaderBotId = cleanOwnerId;
      ownerLeaderName =
        input.ownerLeaderName?.trim() ||
        (existing?.schema.ownerLeaderBotId === cleanOwnerId ? existing.schema.ownerLeaderName : undefined);
      ownerCleared = undefined;
    } else {
      ownerLeaderBotId = existing?.schema.ownerLeaderBotId;
      ownerLeaderName = existing?.schema.ownerLeaderName;
    }

    const nowIso = this.nowFn().toISOString();
    const schema: ProjectTableSchema = {
      id: tableId,
      workspaceId: cleanWsId,
      name,
      ...(input.description === undefined && existing?.schema.description
        ? { description: existing.schema.description }
        : description
          ? { description }
          : {}),
      codePrefix,
      nextSeq: existing ? existing.schema.nextSeq : 1,
      schemaVersion: existing ? existing.schema.schemaVersion + 1 : 1,
      statusOptions,
      columns,
      ...(defaultGroupBy ? { defaultGroupBy } : {}),
      ...(ownerLeaderBotId ? { ownerLeaderBotId } : {}),
      ...(ownerLeaderBotId && ownerLeaderName ? { ownerLeaderName } : {}),
      createdByBotId: existing?.schema.createdByBotId ?? (caller.botId || "human"),
      createdByName: existing?.schema.createdByName ?? (caller.name || caller.botId || "Human"),
      createdAt: existing?.schema.createdAt ?? nowIso,
      updatedAt: nowIso,
    };

    // Preserve historical rows safely: keep all compliant cells and never lose other columns
    const preservedRows: ProjectTableRow[] = (existing?.rows ?? []).map((row) => {
      const nextCells: Record<string, string | string[] | number> = {};
      for (const [k, v] of Object.entries(row.cells ?? {})) {
        const col = colMap.get(k);
        if (!col) continue;
        let candidateValue: unknown = v;
        // BUG-18: Removing one option from a multi_select column must keep still-valid option IDs
        // on historical rows rather than dropping the entire cell.
        if (col.type === "multi_select" && Array.isArray(v) && col.options) {
          const validOptionIds = new Set(col.options.map((opt) => opt.id));
          const remaining = v.filter(
            (item): item is string => typeof item === "string" && validOptionIds.has(item),
          );
          if (remaining.length === 0) continue;
          candidateValue = remaining;
        }
        const checked = validateCellValueForColumn(col, candidateValue);
        if (checked.ok && checked.value !== null) {
          nextCells[k] = checked.value;
        }
      }
      return {
        ...cloneRow(row),
        cells: nextCells,
      };
    });

    data.tables[tableId] = {
      schema,
      rows: preservedRows,
      ...(ownerCleared ? { ownerCleared: true } : {}),
    };
    this.saveWorkspaceData(cleanWsId, data);

    tablesLogger.info(`已${existing ? "更新" : "创建"}项目多维表格 Schema: ${tableId} (v${schema.schemaVersion})`, {
      workspaceId: cleanWsId,
      tableId,
      schemaVersion: schema.schemaVersion,
      columnCount: schema.columns.length,
    });
    this.onEventFn?.({
      workspaceId: cleanWsId,
      tableId,
      reason: "schema_updated",
    });

    return cloneTableSchema(schema);
  }

  listTables(workspaceId: string): ProjectTableSummary[] {
    const cleanWsId = this.assertWorkspaceExists(workspaceId);
    const data = this.loadWorkspaceData(cleanWsId);

    return Object.values(data.tables)
      .map(({ schema, rows }) => {
        const statusById = new Map(schema.statusOptions.map((o) => [o.id, o]));
        const statusCounts: Record<ProjectStatusSemantic, number> = {
          todo: 0,
          active: 0,
          review: 0,
          done: 0,
        };
        for (const row of rows) {
          const sem = statusById.get(row.statusId)?.semantic ?? "todo";
          statusCounts[sem]++;
        }
        return {
          table: cloneTableSchema(schema),
          rowCount: rows.length,
          statusCounts,
        };
      })
      .sort((a, b) => a.table.createdAt.localeCompare(b.table.createdAt));
  }

  getTable(workspaceId: string, tableId: string): ProjectTableSchema {
    const cleanWsId = this.assertWorkspaceExists(workspaceId);
    const cleanTableId = this.assertValidTableId(tableId);
    const data = this.loadWorkspaceData(cleanWsId);
    const entry = data.tables[cleanTableId];
    if (!entry) {
      throw AppError.notFound("TABLE_NOT_FOUND", `项目多维表格不存在: ${cleanTableId}`);
    }
    return cloneTableSchema(entry.schema);
  }

  isTableOwnerCleared(workspaceId: string, tableId: string): boolean {
    try {
      const cleanWsId = this.assertValidWorkspaceId(workspaceId);
      const cleanTableId = this.assertValidTableId(tableId);
      const data = this.loadWorkspaceData(cleanWsId);
      return data.tables[cleanTableId]?.ownerCleared === true;
    } catch {
      return false;
    }
  }

  deleteTable(workspaceId: string, tableId: string): boolean {
    const cleanWsId = this.assertWorkspaceExists(workspaceId);
    const cleanTableId = this.assertValidTableId(tableId);
    const data = this.loadWorkspaceData(cleanWsId);
    if (!data.tables[cleanTableId]) {
      throw AppError.notFound("TABLE_NOT_FOUND", `项目多维表格不存在: ${cleanTableId}`);
    }
    delete data.tables[cleanTableId];
    this.saveWorkspaceData(cleanWsId, data);

    tablesLogger.info(`已删除项目多维表格: ${cleanTableId}`, {
      workspaceId: cleanWsId,
      tableId: cleanTableId,
    });
    this.onEventFn?.({
      workspaceId: cleanWsId,
      tableId: cleanTableId,
      reason: "table_deleted",
    });
    return true;
  }

  upsertRow(
    workspaceId: string,
    tableId: string,
    input: UpsertTableRowInput,
    _caller: TableCaller,
  ): { table: ProjectTableSchema; row: ProjectTableRow; created: boolean; previousStatusId?: string } {
    const cleanWsId = this.assertWorkspaceExists(workspaceId);
    const cleanTableId = this.assertValidTableId(tableId);
    const data = this.loadWorkspaceData(cleanWsId);
    const entry = data.tables[cleanTableId];
    if (!entry) {
      throw AppError.notFound("TABLE_NOT_FOUND", `项目多维表格不存在: ${cleanTableId}`);
    }

    const { schema, rows } = entry;
    const statusMap = new Map(schema.statusOptions.map((o) => [o.id, o]));
    const colMap = new Map(schema.columns.map((c) => [c.key, c]));

    const isUpdate = Boolean(input.rowId?.trim());
    let existingIdx = -1;
    let existingRow: ProjectTableRow | undefined;
    if (isUpdate) {
      const targetRowId = input.rowId!.trim();
      existingIdx = rows.findIndex((r) => r.id === targetRowId);
      if (existingIdx < 0) {
        throw AppError.notFound("TABLE_ROW_NOT_FOUND", `表格行不存在: ${targetRowId}`);
      }
      existingRow = rows[existingIdx];
    } else if (rows.length >= MAX_ROWS_PER_TABLE) {
      throw AppError.conflict(
        "CONFLICT",
        `表格「${schema.name}」行数已达上限 ${MAX_ROWS_PER_TABLE} 行，请归档/删除历史行或新建分表`,
      );
    }

    // Validate title
    let title: string;
    if (input.title !== undefined) {
      const trimmed = typeof input.title === "string" ? input.title.trim() : "";
      if (!trimmed) {
        throw AppError.badRequest("行标题 title 不能为空", "VALIDATION_ERROR", { field: "title" });
      }
      if (trimmed.length > MAX_ROW_TITLE_LEN) {
        throw AppError.badRequest(
          `行标题长度不能超过 ${MAX_ROW_TITLE_LEN} 字符（当前 ${trimmed.length}）`,
          "VALIDATION_ERROR",
          { field: "title" },
        );
      }
      title = trimmed;
    } else if (existingRow) {
      title = existingRow.title;
    } else {
      throw AppError.badRequest("新建行必须提供 title", "VALIDATION_ERROR", { field: "title" });
    }

    // Validate description
    let description: string | undefined = existingRow?.description;
    if (input.description !== undefined) {
      if (input.description === null) {
        description = undefined;
      } else if (typeof input.description !== "string") {
        throw AppError.badRequest("description 必须是字符串", "VALIDATION_ERROR", { field: "description" });
      } else {
        const trimmed = input.description.trim();
        if (trimmed.length > MAX_ROW_DESC_LEN) {
          throw AppError.badRequest(
            `行描述长度不能超过 ${MAX_ROW_DESC_LEN} 字符（当前 ${trimmed.length}）`,
            "VALIDATION_ERROR",
            { field: "description" },
          );
        }
        description = trimmed || undefined;
      }
    }

    // Validate statusId
    let statusId: string;
    if (input.statusId !== undefined) {
      const rawStatus = typeof input.statusId === "string" ? input.statusId.trim() : "";
      if (!statusMap.has(rawStatus)) {
        throw AppError.badRequest(
          `非法状态 statusId "${rawStatus}"（可选: ${schema.statusOptions.map((o) => o.id).join(", ")}）`,
          "VALIDATION_ERROR",
          { field: "statusId" },
        );
      }
      statusId = rawStatus;
    } else if (existingRow) {
      statusId = existingRow.statusId;
    } else {
      statusId =
        schema.statusOptions.find((o) => o.semantic === "todo")?.id ?? schema.statusOptions[0]!.id;
    }

    // Validate & merge cells
    const nextCells: Record<string, string | string[] | number> = existingRow
      ? { ...cloneRow(existingRow).cells }
      : {};

    if (input.cells !== undefined) {
      if (!input.cells || typeof input.cells !== "object" || Array.isArray(input.cells)) {
        throw AppError.badRequest("cells 必须是对象", "VALIDATION_ERROR", { field: "cells" });
      }
      for (const [colKey, rawVal] of Object.entries(input.cells)) {
        if (rawVal === undefined) continue;
        const col = colMap.get(colKey);
        if (!col) {
          throw AppError.badRequest(
            `未知自定义列 "${colKey}"（该表当前已定义列: ${schema.columns.map((c) => c.key).join(", ") || "无"}）`,
            "VALIDATION_ERROR",
            { field: `cells.${colKey}` },
          );
        }
        const checked = validateCellValueForColumn(col, rawVal);
        if (!checked.ok) {
          throw AppError.badRequest(checked.reason, "VALIDATION_ERROR", { field: `cells.${colKey}` });
        }
        if (checked.value === null) {
          if (col.required) {
            throw AppError.badRequest(`必填列 "${col.key}" 不能为空`, "VALIDATION_ERROR", {
              field: `cells.${col.key}`,
            });
          }
          delete nextCells[colKey];
        } else {
          nextCells[colKey] = checked.value;
        }
      }
    }

    // Enforce required columns on creation
    if (!isUpdate) {
      for (const col of schema.columns) {
        if (col.required && nextCells[col.key] === undefined) {
          throw AppError.badRequest(`新建行缺少必填列 "${col.key}"（${col.label}）`, "VALIDATION_ERROR", {
            field: `cells.${col.key}`,
          });
        }
      }
    }

    // Owner, blackboardRefs, externalRef
    let ownerBotId = existingRow?.ownerBotId;
    let ownerName = existingRow?.ownerName;
    if (input.ownerBotId !== undefined) {
      ownerBotId = input.ownerBotId ? input.ownerBotId.trim() || undefined : undefined;
      if (!ownerBotId && input.ownerName === undefined) {
        ownerName = undefined;
      }
    }
    if (input.ownerName !== undefined) {
      ownerName = input.ownerName ? input.ownerName.trim().slice(0, 80) || undefined : undefined;
    }

    let blackboardRefs = existingRow?.blackboardRefs;
    if (input.blackboardRefs !== undefined) {
      blackboardRefs =
        input.blackboardRefs === null ? undefined : normalizeBlackboardRefs(input.blackboardRefs);
    }

    let externalRef = existingRow?.externalRef;
    if (input.externalRef !== undefined) {
      externalRef = input.externalRef === null ? undefined : normalizeExternalRef(input.externalRef);
    }

    const nowIso = this.nowFn().toISOString();
    let row: ProjectTableRow;
    if (existingRow) {
      row = {
        ...cloneRow(existingRow),
        title,
        ...(description ? { description } : {}),
        statusId,
        cells: nextCells,
        ...(ownerBotId ? { ownerBotId } : {}),
        ...(ownerName ? { ownerName } : {}),
        ...(blackboardRefs ? { blackboardRefs } : {}),
        ...(externalRef ? { externalRef } : {}),
        updatedAt: nowIso,
      };
      if (!description) delete row.description;
      if (!ownerBotId) delete row.ownerBotId;
      if (!ownerName) delete row.ownerName;
      if (!blackboardRefs) delete row.blackboardRefs;
      if (!externalRef) delete row.externalRef;
      rows[existingIdx] = row;
    } else {
      const seq = schema.nextSeq;
      schema.nextSeq = seq + 1;
      schema.updatedAt = nowIso;
      row = {
        id: `row-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
        tableId: cleanTableId,
        workspaceId: cleanWsId,
        code: `${schema.codePrefix}-${seq}`,
        title,
        ...(description ? { description } : {}),
        statusId,
        cells: nextCells,
        ...(ownerBotId ? { ownerBotId } : {}),
        ...(ownerName ? { ownerName } : {}),
        ...(blackboardRefs ? { blackboardRefs } : {}),
        ...(externalRef ? { externalRef } : {}),
        comments: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      rows.push(row);
    }

    this.saveWorkspaceData(cleanWsId, data);

    tablesLogger.info(`已${isUpdate ? "更新" : "新增"}表格行: ${row.code} (${row.id})`, {
      workspaceId: cleanWsId,
      tableId: cleanTableId,
      rowId: row.id,
      statusId: row.statusId,
    });
    this.onEventFn?.({
      workspaceId: cleanWsId,
      tableId: cleanTableId,
      rowId: row.id,
      reason: isUpdate ? "row_updated" : "row_created",
    });

    return {
      table: cloneTableSchema(schema),
      row: cloneRow(row),
      created: !isUpdate,
      ...(existingRow ? { previousStatusId: existingRow.statusId } : {}),
    };
  }

  getRow(workspaceId: string, tableId: string, rowId: string): { table: ProjectTableSchema; row: ProjectTableRow } {
    const cleanWsId = this.assertWorkspaceExists(workspaceId);
    const cleanTableId = this.assertValidTableId(tableId);
    const data = this.loadWorkspaceData(cleanWsId);
    const entry = data.tables[cleanTableId];
    if (!entry) {
      throw AppError.notFound("TABLE_NOT_FOUND", `项目多维表格不存在: ${cleanTableId}`);
    }
    const targetRow = entry.rows.find((r) => r.id === rowId.trim());
    if (!targetRow) {
      throw AppError.notFound("TABLE_ROW_NOT_FOUND", `表格行不存在: ${rowId}`);
    }
    return {
      table: cloneTableSchema(entry.schema),
      row: cloneRow(targetRow),
    };
  }

  queryRows(
    workspaceId: string,
    tableId: string,
    opts: QueryTableRowsOptions = {},
  ): {
    table: ProjectTableSchema;
    rows: ProjectTableRow[];
    groups?: ProjectTableGroup<ProjectTableRow>[];
  } {
    const cleanWsId = this.assertWorkspaceExists(workspaceId);
    const cleanTableId = this.assertValidTableId(tableId);
    const data = this.loadWorkspaceData(cleanWsId);
    const entry = data.tables[cleanTableId];
    if (!entry) {
      throw AppError.notFound("TABLE_NOT_FOUND", `项目多维表格不存在: ${cleanTableId}`);
    }

    const { schema, rows } = entry;
    const statusMap = new Map(schema.statusOptions.map((o) => [o.id, o]));
    const colMap = new Map(schema.columns.map((c) => [c.key, c]));

    // Validate filterKey if provided
    const filterKey = opts.filterKey?.trim() || undefined;
    const filterValue = opts.filterValue?.trim();
    if (filterKey && filterKey !== "status" && filterKey !== "statusId" && filterKey !== "ownerBotId") {
      if (!colMap.has(filterKey)) {
        throw AppError.badRequest(`未知筛选列 filterKey: "${filterKey}"`, "VALIDATION_ERROR", {
          field: "filterKey",
        });
      }
    }

    const qLower = opts.q?.trim().toLowerCase() || undefined;

    const matched = rows
      .filter((row) => {
        if (opts.statusId && row.statusId !== opts.statusId) return false;
        if (opts.semantic) {
          const sem = statusMap.get(row.statusId)?.semantic ?? "todo";
          if (sem !== opts.semantic) return false;
        }
        if (filterKey && filterValue !== undefined && filterValue !== "") {
          if (filterKey === "status" || filterKey === "statusId") {
            if (row.statusId !== filterValue) return false;
          } else if (filterKey === "ownerBotId") {
            if (row.ownerBotId !== filterValue) return false;
          } else {
            const val = row.cells[filterKey];
            if (Array.isArray(val)) {
              if (!val.includes(filterValue)) return false;
            } else if (val === undefined || String(val) !== filterValue) {
              return false;
            }
          }
        }
        if (qLower) {
          const haystack = [
            row.code,
            row.title,
            row.description ?? "",
            row.ownerName ?? "",
            ...Object.values(row.cells).flatMap((v) => (Array.isArray(v) ? v : [String(v)])),
          ]
            .join("\n")
            .toLowerCase();
          if (!haystack.includes(qLower)) return false;
        }
        return true;
      })
      .map(cloneRow);

    const groupBy = opts.groupBy?.trim() || undefined;
    if (!groupBy) {
      return { table: cloneTableSchema(schema), rows: matched };
    }

    if (groupBy === "status") {
      const groupBuckets = new Map<string, ProjectTableGroup<ProjectTableRow>>();
      for (const opt of schema.statusOptions) {
        groupBuckets.set(opt.id, {
          key: opt.id,
          label: opt.label,
          ...(opt.tone ? { tone: opt.tone } : {}),
          count: 0,
          rows: [],
        });
      }
      const fallbackRows: ProjectTableRow[] = [];
      for (const row of matched) {
        const bucket = groupBuckets.get(row.statusId);
        if (bucket) {
          bucket.rows.push(row);
          bucket.count++;
        } else {
          fallbackRows.push(row);
        }
      }
      const groups = [...groupBuckets.values()];
      if (fallbackRows.length > 0) {
        groups.push({
          key: "__unassigned__",
          label: "未分组",
          tone: "neutral",
          count: fallbackRows.length,
          rows: fallbackRows,
        });
      }
      return { table: cloneTableSchema(schema), rows: matched, groups };
    }

    const col = colMap.get(groupBy);
    if (!col || col.type !== "single_select") {
      throw AppError.badRequest(
        `groupBy 仅支持 "status" 或 single_select 列 key（当前值 "${groupBy}" 无效）`,
        "VALIDATION_ERROR",
        { field: "groupBy" },
      );
    }

    const groupBuckets = new Map<string, ProjectTableGroup<ProjectTableRow>>();
    for (const opt of col.options ?? []) {
      groupBuckets.set(opt.id, {
        key: opt.id,
        label: opt.label,
        ...(opt.tone ? { tone: opt.tone } : {}),
        count: 0,
        rows: [],
      });
    }
    const unassigned: ProjectTableRow[] = [];
    for (const row of matched) {
      const cellVal = row.cells[groupBy];
      const bucket = typeof cellVal === "string" ? groupBuckets.get(cellVal) : undefined;
      if (bucket) {
        bucket.rows.push(row);
        bucket.count++;
      } else {
        unassigned.push(row);
      }
    }
    const groups = [...groupBuckets.values()];
    if (unassigned.length > 0) {
      groups.push({
        key: "__unassigned__",
        label: "未分组",
        tone: "neutral",
        count: unassigned.length,
        rows: unassigned,
      });
    }
    return { table: cloneTableSchema(schema), rows: matched, groups };
  }

  addComment(
    workspaceId: string,
    tableId: string,
    rowId: string,
    text: string,
    caller: TableCaller,
  ): { table: ProjectTableSchema; row: ProjectTableRow; comment: ProjectRowComment } {
    const cleanWsId = this.assertWorkspaceExists(workspaceId);
    const cleanTableId = this.assertValidTableId(tableId);
    const trimmed = typeof text === "string" ? text.trim() : "";
    if (!trimmed) {
      throw AppError.badRequest("评论内容 text 不能为空", "VALIDATION_ERROR", { field: "text" });
    }
    if (trimmed.length > MAX_COMMENT_LEN) {
      throw AppError.badRequest(
        `单条评论长度不能超过 ${MAX_COMMENT_LEN} 字符（当前 ${trimmed.length}）`,
        "VALIDATION_ERROR",
        { field: "text" },
      );
    }

    const data = this.loadWorkspaceData(cleanWsId);
    const entry = data.tables[cleanTableId];
    if (!entry) {
      throw AppError.notFound("TABLE_NOT_FOUND", `项目多维表格不存在: ${cleanTableId}`);
    }
    const row = entry.rows.find((r) => r.id === rowId.trim());
    if (!row) {
      throw AppError.notFound("TABLE_ROW_NOT_FOUND", `表格行不存在: ${rowId}`);
    }

    const nowIso = this.nowFn().toISOString();
    const comment: ProjectRowComment = {
      id: `cmt-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
      authorBotId: caller.botId || "human",
      authorName: caller.name || caller.botId || "Human",
      text: trimmed,
      createdAt: nowIso,
    };
    row.comments.push(comment);
    if (row.comments.length > MAX_COMMENTS_PER_ROW) {
      row.comments = row.comments.slice(-MAX_COMMENTS_PER_ROW);
    }
    row.updatedAt = nowIso;

    this.saveWorkspaceData(cleanWsId, data);

    tablesLogger.info(`已追加表格行评论: ${row.code} (${comment.id})`, {
      workspaceId: cleanWsId,
      tableId: cleanTableId,
      rowId: row.id,
      authorBotId: comment.authorBotId,
    });
    this.onEventFn?.({
      workspaceId: cleanWsId,
      tableId: cleanTableId,
      rowId: row.id,
      reason: "row_commented",
    });

    return {
      table: cloneTableSchema(entry.schema),
      row: cloneRow(row),
      comment: { ...comment },
    };
  }

  deleteRow(workspaceId: string, tableId: string, rowId: string): boolean {
    const cleanWsId = this.assertWorkspaceExists(workspaceId);
    const cleanTableId = this.assertValidTableId(tableId);
    const data = this.loadWorkspaceData(cleanWsId);
    const entry = data.tables[cleanTableId];
    if (!entry) {
      throw AppError.notFound("TABLE_NOT_FOUND", `项目多维表格不存在: ${cleanTableId}`);
    }
    const before = entry.rows.length;
    const cleanRowId = rowId.trim();
    entry.rows = entry.rows.filter((r) => r.id !== cleanRowId);
    if (entry.rows.length === before) {
      throw AppError.notFound("TABLE_ROW_NOT_FOUND", `表格行不存在: ${cleanRowId}`);
    }

    this.saveWorkspaceData(cleanWsId, data);

    tablesLogger.info(`已删除表格行: ${cleanRowId}`, {
      workspaceId: cleanWsId,
      tableId: cleanTableId,
      rowId: cleanRowId,
    });
    this.onEventFn?.({
      workspaceId: cleanWsId,
      tableId: cleanTableId,
      rowId: cleanRowId,
      reason: "row_deleted",
    });
    return true;
  }

  purgeWorkspace(workspaceId: string): void {
    const cleanWsId = this.assertValidWorkspaceId(workspaceId);
    const filePath = this.tablesFilePath(cleanWsId);
    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
        tablesLogger.info(`已随项目删除级联清理项目多维表格存储`, { workspaceId: cleanWsId });
      }
    } catch (err) {
      tablesLogger.warn(`清理项目多维表格文件失败: ${String(err)}`, { workspaceId: cleanWsId });
    }
  }
}
