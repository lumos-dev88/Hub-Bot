/**
 * Hub-Bot Web — Pure Helpers for AI Multi-Dimensional Project Tables (Slice 3 · Screen 05c/05b)
 */

import type {
  ProjectOptionTone,
  ProjectStatusSemantic,
  ProjectTableCellValue,
  ProjectTableColumn,
  ProjectTableRowView,
  ProjectTableSchema,
} from "./api";

export type TableSortDir = "asc" | "desc";

export interface TableSortSpec {
  key: string; // "code" | "status" | "updatedAt" | "title" | custom column key
  dir: TableSortDir;
}

export const DEFAULT_TABLE_GROUP_BY = "default" as const;
export const DEFAULT_TABLE_SORT_SPEC: TableSortSpec = { key: "code", dir: "desc" };

export interface TableChipFilter {
  key: string;
  value: string;
}

export interface ComputedTableGroup {
  key: string;
  label: string;
  tone?: ProjectOptionTone;
  rows: ProjectTableRowView[];
  total: number;
  doneCount: number;
  isAllDone: boolean;
}

export type ParsedUrlOrRef =
  | { kind: "blackboard"; key: string; label: string }
  | { kind: "external"; href: string; label: string }
  | { kind: "text"; label: string };

export function statusTonePillClass(
  semantic: ProjectStatusSemantic,
  tone?: ProjectOptionTone,
): string {
  if (semantic === "done") {
    return "bg-[#F5F5F7] text-[#86868B]";
  }
  const effective =
    tone ??
    (semantic === "review"
      ? "orange"
      : semantic === "active"
        ? "blue"
        : "neutral");
  switch (effective) {
    case "orange":
      return "bg-[#FFF4E5] text-[#B64400]";
    case "blue":
      return "bg-[#EEF5FE] text-[#0071E3]";
    case "red":
      return "bg-[#FFF0F1] text-[#D70015]";
    default:
      return "bg-[#F5F5F7] text-[#6E6E73]";
  }
}

export function optionTonePillClass(tone?: ProjectOptionTone, muted = false): string {
  if (muted) {
    return "bg-[#F5F5F7] text-[#86868B]";
  }
  switch (tone) {
    case "blue":
      return "bg-[#EEF5FE] text-[#0071E3]";
    case "orange":
      return "bg-[#FFF4E5] text-[#B64400]";
    case "red":
      return "bg-[#FFF0F1] text-[#D70015]";
    default:
      return "bg-[#F5F5F7] text-[#424245]";
  }
}

export function optionToneTextClass(tone?: ProjectOptionTone, muted = false): string {
  if (muted) return "text-[#86868B]";
  switch (tone) {
    case "red":
      return "font-semibold text-[#D70015]";
    case "orange":
      return "font-semibold text-[#B64400]";
    case "blue":
      return "font-medium text-[#0071E3]";
    default:
      return "text-[#424245]";
  }
}

export function parseUrlOrRef(raw: unknown): ParsedUrlOrRef | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("blackboard:")) {
    const key = trimmed.slice("blackboard:".length).trim();
    return key ? { kind: "blackboard", key, label: key } : { kind: "text", label: trimmed };
  }
  if (/^(contract|spec|doc|design)\//i.test(trimmed)) {
    return { kind: "blackboard", key: trimmed, label: trimmed };
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        const display =
          parsed.hostname + (parsed.pathname && parsed.pathname !== "/" ? parsed.pathname : "");
        return { kind: "external", href: parsed.toString(), label: display };
      }
    } catch {
      // fall through as plain text
    }
  }
  return { kind: "text", label: trimmed };
}

export function normalizeCellInput(
  column: ProjectTableColumn,
  raw: string | string[] | number | null | undefined,
): ProjectTableCellValue | null {
  if (raw === null || raw === undefined) return null;
  switch (column.type) {
    case "multi_select": {
      const arr = Array.isArray(raw)
        ? raw.map((item) => String(item).trim()).filter(Boolean)
        : String(raw)
            .split(/[,，\n]+/)
            .map((item) => item.trim())
            .filter(Boolean);
      const unique = Array.from(new Set(arr));
      return unique.length > 0 ? unique : null;
    }
    case "number": {
      if (typeof raw === "number") {
        return Number.isFinite(raw) ? raw : null;
      }
      const trimmed = String(raw).trim();
      if (!trimmed) return null;
      const num = Number(trimmed);
      return Number.isFinite(num) ? num : null;
    }
    case "single_select":
    case "text":
    case "date":
    case "url_or_ref": {
      const str = Array.isArray(raw) ? raw.join(", ").trim() : String(raw).trim();
      return str ? str : null;
    }
  }
}

export function formatCellSearchText(
  column: ProjectTableColumn,
  value: ProjectTableCellValue | undefined,
): string {
  if (value === undefined || value === null) return "";
  if (column.type === "single_select" && typeof value === "string") {
    const opt = column.options?.find((o) => o.id === value);
    return opt ? `${value} ${opt.label}` : value;
  }
  if (column.type === "multi_select" && Array.isArray(value)) {
    return value
      .map((id) => {
        const opt = column.options?.find((o) => o.id === id);
        return opt ? `${id} ${opt.label}` : id;
      })
      .join(" ");
  }
  return Array.isArray(value) ? value.join(" ") : String(value);
}

export function getSelectOption(
  column: ProjectTableColumn,
  id: string | undefined,
): { id: string; label: string; tone?: ProjectOptionTone } | undefined {
  if (!id) return undefined;
  return column.options?.find((o) => o.id === id) ?? { id, label: id };
}

export function findPrimaryChipColumn(schema: ProjectTableSchema | null): ProjectTableColumn | null {
  if (!schema) return null;
  if (schema.defaultGroupBy) {
    const hit = schema.columns.find(
      (c) =>
        c.key === schema.defaultGroupBy &&
        c.type === "single_select" &&
        (c.options?.length ?? 0) > 0,
    );
    if (hit) return hit;
  }
  return (
    schema.columns.find((c) => c.type === "single_select" && (c.options?.length ?? 0) > 0) ?? null
  );
}

export function findStatusOption(
  schema: ProjectTableSchema | null,
  statusId: string,
) {
  return schema?.statusOptions.find((o) => o.id === statusId);
}

export function findStatusIdBySemantic(
  schema: ProjectTableSchema | null,
  semantic: ProjectStatusSemantic,
): string | null {
  if (!schema) return null;
  return schema.statusOptions.find((o) => o.semantic === semantic)?.id ?? null;
}

export function filterTableRows(
  rows: ProjectTableRowView[],
  schema: ProjectTableSchema | null,
  opts: {
    q?: string;
    statusFilter?: string; // "all" | statusId | "semantic:<semantic>"
    chipFilter?: TableChipFilter | null;
    onlyActive?: boolean;
  },
): ProjectTableRowView[] {
  const q = (opts.q ?? "").trim().toLowerCase();
  const statusFilter = opts.statusFilter ?? "all";
  const chip = opts.chipFilter ?? null;
  const onlyActive = Boolean(opts.onlyActive);

  return rows.filter((row) => {
    if (onlyActive && row.statusSemantic === "done") {
      return false;
    }

    if (statusFilter !== "all") {
      if (statusFilter.startsWith("semantic:")) {
        if (row.statusSemantic !== statusFilter.slice("semantic:".length)) return false;
      } else if (row.statusId !== statusFilter) {
        return false;
      }
    }

    if (chip && chip.value) {
      const cellVal = row.cells[chip.key];
      if (Array.isArray(cellVal)) {
        if (!cellVal.includes(chip.value)) return false;
      } else if (cellVal !== chip.value) {
        return false;
      }
    }

    if (q) {
      const haystackParts: string[] = [
        row.code,
        row.title,
        row.description ?? "",
        row.statusLabel,
        row.ownerName ?? "",
      ];
      if (schema) {
        for (const col of schema.columns) {
          const text = formatCellSearchText(col, row.cells[col.key]);
          if (text) haystackParts.push(text);
        }
      }
      const haystack = haystackParts.join(" ").toLowerCase();
      if (!haystack.includes(q)) return false;
    }

    return true;
  });
}

function parseCodeOrder(code: string): [string, number] {
  const match = /^([A-Za-z_-]+?)-?(\d+)$/.exec(code.trim());
  if (!match) return [code, 0];
  return [match[1]!, Number.parseInt(match[2]!, 10)];
}

export function sortTableRows(
  rows: ProjectTableRowView[],
  schema: ProjectTableSchema | null,
  sort: TableSortSpec,
): ProjectTableRowView[] {
  const factor = sort.dir === "desc" ? -1 : 1;
  const statusRank = new Map(
    (schema?.statusOptions ?? []).map((opt, idx) => [opt.id, idx]),
  );
  const customCol = schema?.columns.find((c) => c.key === sort.key);

  return [...rows].sort((a, b) => {
    if (sort.key === "code") {
      const [pa, na] = parseCodeOrder(a.code);
      const [pb, nb] = parseCodeOrder(b.code);
      if (pa !== pb) return pa.localeCompare(pb) * factor;
      return (na - nb) * factor;
    }
    if (sort.key === "status") {
      const ra = statusRank.get(a.statusId) ?? 999;
      const rb = statusRank.get(b.statusId) ?? 999;
      return (ra - rb) * factor;
    }
    if (sort.key === "updatedAt") {
      return (Date.parse(a.updatedAt) - Date.parse(b.updatedAt)) * factor;
    }
    if (sort.key === "title") {
      return a.title.localeCompare(b.title, "zh-CN") * factor;
    }
    if (customCol) {
      const va = a.cells[customCol.key];
      const vb = b.cells[customCol.key];
      if (customCol.type === "number") {
        const na = typeof va === "number" ? va : Number.NEGATIVE_INFINITY;
        const nb = typeof vb === "number" ? vb : Number.NEGATIVE_INFINITY;
        return (na - nb) * factor;
      }
      if (customCol.type === "single_select" && customCol.options?.length) {
        const rank = new Map(customCol.options.map((o, i) => [o.id, i]));
        const ra = typeof va === "string" ? (rank.get(va) ?? 999) : 999;
        const rb = typeof vb === "string" ? (rank.get(vb) ?? 999) : 999;
        if (ra !== rb) return (ra - rb) * factor;
      }
      const sa = formatCellSearchText(customCol, va);
      const sb = formatCellSearchText(customCol, vb);
      return sa.localeCompare(sb, "zh-CN") * factor;
    }
    return 0;
  });
}

export function resolveEffectiveGroupBy(
  schema: ProjectTableSchema | null,
  groupBy: string,
): string {
  if (!schema) return "none";
  if (groupBy === "none" || groupBy === "status") return groupBy;
  if (groupBy === "default") {
    if (
      schema.defaultGroupBy &&
      schema.columns.some(
        (c) => c.key === schema.defaultGroupBy && c.type === "single_select",
      )
    ) {
      return schema.defaultGroupBy;
    }
    return "status";
  }
  if (schema.columns.some((c) => c.key === groupBy && c.type === "single_select")) {
    return groupBy;
  }
  return "none";
}

export function groupTableRows(
  rows: ProjectTableRowView[],
  schema: ProjectTableSchema | null,
  rawGroupBy: string,
): ComputedTableGroup[] {
  const effective = resolveEffectiveGroupBy(schema, rawGroupBy);

  if (effective === "none" || !schema) {
    const doneCount = rows.filter((r) => r.statusSemantic === "done").length;
    return [
      {
        key: "__all__",
        label: schema?.name ?? "全部记录",
        rows,
        total: rows.length,
        doneCount,
        isAllDone: rows.length > 0 && doneCount === rows.length,
      },
    ];
  }

  if (effective === "status") {
    const byStatus = new Map<string, ProjectTableRowView[]>();
    for (const opt of schema.statusOptions) {
      byStatus.set(opt.id, []);
    }
    const extra: ProjectTableRowView[] = [];
    for (const row of rows) {
      const bucket = byStatus.get(row.statusId);
      if (bucket) bucket.push(row);
      else extra.push(row);
    }
    const groups: ComputedTableGroup[] = [];
    for (const opt of schema.statusOptions) {
      const list = byStatus.get(opt.id) ?? [];
      if (list.length === 0) continue;
      const doneCount = list.filter((r) => r.statusSemantic === "done").length;
      groups.push({
        key: opt.id,
        label: opt.label,
        tone: opt.tone,
        rows: list,
        total: list.length,
        doneCount,
        isAllDone: opt.semantic === "done" || (list.length > 0 && doneCount === list.length),
      });
    }
    if (extra.length > 0) {
      const doneCount = extra.filter((r) => r.statusSemantic === "done").length;
      groups.push({
        key: "__other__",
        label: "其他状态",
        rows: extra,
        total: extra.length,
        doneCount,
        isAllDone: doneCount === extra.length,
      });
    }
    return groups;
  }

  const col = schema.columns.find((c) => c.key === effective && c.type === "single_select");
  if (!col) {
    return groupTableRows(rows, schema, "none");
  }

  const optionMap = new Map((col.options ?? []).map((o) => [o.id, o]));
  const buckets = new Map<string, ProjectTableRowView[]>();
  for (const opt of col.options ?? []) {
    buckets.set(opt.id, []);
  }
  const ungrouped: ProjectTableRowView[] = [];

  for (const row of rows) {
    const val = row.cells[col.key];
    if (typeof val === "string" && val.trim()) {
      const key = val.trim();
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key)!.push(row);
    } else {
      ungrouped.push(row);
    }
  }

  const groups: ComputedTableGroup[] = [];
  for (const [key, list] of buckets.entries()) {
    if (list.length === 0) continue;
    const opt = optionMap.get(key);
    const doneCount = list.filter((r) => r.statusSemantic === "done").length;
    groups.push({
      key,
      label: opt?.label ?? key,
      tone: opt?.tone,
      rows: list,
      total: list.length,
      doneCount,
      isAllDone: list.length > 0 && doneCount === list.length,
    });
  }
  if (ungrouped.length > 0) {
    const doneCount = ungrouped.filter((r) => r.statusSemantic === "done").length;
    groups.push({
      key: "__ungrouped__",
      label: `未指定${col.label}`,
      rows: ungrouped,
      total: ungrouped.length,
      doneCount,
      isAllDone: ungrouped.length > 0 && doneCount === ungrouped.length,
    });
  }
  return groups;
}

export function formatShortDateTime(iso?: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}/${dd} ${hh}:${mi}`;
}

export function formatCompactDate(raw?: string): string {
  if (!raw) return "";
  const m = /^\d{4}-(\d{2})-(\d{2})/.exec(raw.trim());
  if (m) return `${m[1]}/${m[2]}`;
  return raw;
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Strip redundant leading row code prefix (e.g. `HUB-19 · ...`, `[HUB-19] ...`, `HUB-19 - ...`)
 * when the code is already shown in a dedicated monospace slot.
 */
export function formatRowDisplayTitle(code: string, title: string): string {
  const trimmedTitle = title.trim();
  const trimmedCode = code.trim();
  if (!trimmedTitle || !trimmedCode) return trimmedTitle || title;

  const escaped = escapeRegExp(trimmedCode);
  const bracketedRe = new RegExp(`^[\\[【]${escaped}[\\]】][\\s·\\-–—:：]*`, "i");
  const plainRe = new RegExp(`^${escaped}[\\s·\\-–—:：]+`, "i");

  let stripped = trimmedTitle;
  if (bracketedRe.test(stripped)) {
    stripped = stripped.replace(bracketedRe, "").trim();
  } else if (plainRe.test(stripped)) {
    stripped = stripped.replace(plainRe, "").trim();
  }
  return stripped || trimmedTitle;
}

/**
 * Returns true when a computed table group contains at least one row and every row is done.
 */
export function isGroupFullyDone(group: ComputedTableGroup): boolean {
  return group.total > 0 && group.doneCount === group.total;
}

/**
 * Returns custom columns that should be rendered in the table:
 *   - Excludes user-hidden columns;
 *   - Automatically hides the custom column currently used for grouping to prevent visual duplication.
 */
export function getVisibleCustomColumns(
  schema: ProjectTableSchema | null,
  hiddenColKeys: ReadonlySet<string>,
  effectiveGroupBy: string,
): ProjectTableColumn[] {
  if (!schema) return [];
  const hideGroupedCol = effectiveGroupBy !== "status" && effectiveGroupBy !== "none";
  return schema.columns.filter((col) => {
    if (hiddenColKeys.has(col.key)) return false;
    if (hideGroupedCol && col.key === effectiveGroupBy) return false;
    return true;
  });
}
