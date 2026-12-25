/**
 * Hub-Bot Web — Screen 05c: AI Multi-Dimensional Project Table (`@tanstack/react-table` v8)
 *
 * Strictly aligned with approved high-res PNG `/Users/liguangzhen/.hub-bot/sendable/hub-bot-tracker-screen05c.png`:
 *   - Strict 2-pane skeleton (no extra dark rails or nested left trees).
 *   - 48px PingCode-style underlined multi-table Tabs + single-row control toolbar + non-overlapping context batch bar.
 *   - `@tanstack/react-table` v8 rendering with collapsible group headers, completion progress bars,
 *     6 AI custom column types with inline PATCH editing, and done-row visual de-emphasis (`#86868B`).
 */

import { Fragment, useMemo, useState } from "react";
import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
} from "@tanstack/react-table";
import {
  ArrowDownUp,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Columns3,
  ExternalLink,
  LayoutList,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import type {
  ProjectTableCellValue,
  ProjectTableColumn,
  ProjectTableRowView,
} from "./api";
import { ProjectRowModal } from "./ProjectRowModal";
import { TableSchemaModal } from "./TableSchemaModal";
import {
  filterTableRows,
  findPrimaryChipColumn,
  findStatusOption,
  formatCompactDate,
  getSelectOption,
  groupTableRows,
  normalizeCellInput,
  optionTonePillClass,
  optionToneTextClass,
  parseUrlOrRef,
  resolveEffectiveGroupBy,
  sortTableRows,
  statusTonePillClass,
  type TableChipFilter,
  type TableSortSpec,
} from "./table-helpers";
import { useDesktopStore } from "./useDesktopStore";

interface EditingCellState {
  rowId: string;
  colKey: string; // "__status__" or custom column key
  draft: string;
}

export interface ProjectTablesViewProps {
  workspaceId: string;
  workspaceName: string;
  onNavigateToBot?: (botId: string) => void;
  onOpenBlackboard?: () => void;
}

export function ProjectTablesView({
  workspaceId,
  workspaceName,
  onNavigateToBot,
  onOpenBlackboard,
}: ProjectTablesViewProps) {
  const tables = useDesktopStore((s) => s.tables);
  const selectedTableId = useDesktopStore((s) => s.selectedTableId);
  const selectedTableSchema = useDesktopStore((s) => s.selectedTableSchema);
  const selectedTableRows = useDesktopStore((s) => s.selectedTableRows);
  const selectedRowId = useDesktopStore((s) => s.selectedRowId);
  const selectedRowDetail = useDesktopStore((s) => s.selectedRowDetail);
  const loadingTables = useDesktopStore((s) => s.loadingTables);
  const loadingRowDetail = useDesktopStore((s) => s.loadingRowDetail);

  const selectTable = useDesktopStore((s) => s.selectTable);
  const refreshTables = useDesktopStore((s) => s.refreshTables);
  const openTableRowDetail = useDesktopStore((s) => s.openTableRowDetail);
  const closeTableRowDetail = useDesktopStore((s) => s.closeTableRowDetail);
  const createTableRow = useDesktopStore((s) => s.createTableRow);
  const patchTableRow = useDesktopStore((s) => s.patchTableRow);
  const deleteTableRow = useDesktopStore((s) => s.deleteTableRow);
  const addTableRowComment = useDesktopStore((s) => s.addTableRowComment);
  const saveTableSchema = useDesktopStore((s) => s.saveTableSchema);
  const deleteTable = useDesktopStore((s) => s.deleteTable);

  // Toolbar view controls
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [groupByMode, setGroupByMode] = useState("default");
  const [sortSpec, setSortSpec] = useState<TableSortSpec>({ key: "code", dir: "desc" });
  const [chipFilter, setChipFilter] = useState<TableChipFilter | null>(null);
  const [hiddenColsByTable, setHiddenColsByTable] = useState<Record<string, string[]>>({});
  const [colConfigOpen, setColConfigOpen] = useState(false);

  // Group collapse & row selection
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [selectedRowIds, setSelectedRowIds] = useState<Record<string, boolean>>({});

  // Inline cell editing & quick row creation
  const [editingCell, setEditingCell] = useState<EditingCellState | null>(null);
  const [newRowDraft, setNewRowDraft] = useState<{
    open: boolean;
    title: string;
    groupKey?: string;
    groupColKey?: string;
    statusId?: string;
  }>({ open: false, title: "" });
  const [creatingRow, setCreatingRow] = useState(false);

  // Batch bar state & Schema modal
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchConfirmDelete, setBatchConfirmDelete] = useState(false);
  const [schemaModal, setSchemaModal] = useState<{ open: boolean; mode: "create" | "edit" }>({
    open: false,
    mode: "create",
  });
  const [viewError, setViewError] = useState<string | null>(null);

  const activeTableId = selectedTableId ?? tables[0]?.table.id ?? null;
  const schema = selectedTableSchema;

  const hiddenColSet = useMemo(() => {
    const list = activeTableId ? (hiddenColsByTable[activeTableId] ?? []) : [];
    return new Set(list);
  }, [activeTableId, hiddenColsByTable]);

  const visibleCustomColumns = useMemo(
    () => (schema?.columns ?? []).filter((c) => !hiddenColSet.has(c.key)),
    [schema, hiddenColSet],
  );

  const primaryChipCol = useMemo(() => findPrimaryChipColumn(schema), [schema]);

  const chipCounts = useMemo(() => {
    const counts = new Map<string, number>();
    if (!primaryChipCol) return counts;
    for (const row of selectedTableRows) {
      const val = row.cells[primaryChipCol.key];
      if (typeof val === "string" && val) {
        counts.set(val, (counts.get(val) ?? 0) + 1);
      }
    }
    return counts;
  }, [primaryChipCol, selectedTableRows]);

  const effectiveChipFilter = useMemo(() => {
    if (!chipFilter || !primaryChipCol || chipFilter.key !== primaryChipCol.key) return null;
    return chipFilter;
  }, [chipFilter, primaryChipCol]);

  const filteredSortedRows = useMemo(() => {
    const filtered = filterTableRows(selectedTableRows, schema, {
      q: searchQuery,
      statusFilter,
      chipFilter: effectiveChipFilter,
    });
    return sortTableRows(filtered, schema, sortSpec);
  }, [selectedTableRows, schema, searchQuery, statusFilter, effectiveChipFilter, sortSpec]);

  const effectiveGroupBy = useMemo(
    () => resolveEffectiveGroupBy(schema, groupByMode),
    [schema, groupByMode],
  );

  const groups = useMemo(
    () => groupTableRows(filteredSortedRows, schema, groupByMode),
    [filteredSortedRows, schema, groupByMode],
  );

  // Ordered flat row list matching visual groups for Screen 05b ∧/∨ stepping
  const orderedVisualRows = useMemo(
    () => groups.flatMap((g) => g.rows),
    [groups],
  );

  const activeSelectedIds = useMemo(
    () =>
      filteredSortedRows
        .map((r) => r.id)
        .filter((id) => Boolean(selectedRowIds[id])),
    [filteredSortedRows, selectedRowIds],
  );

  const allVisibleSelected =
    filteredSortedRows.length > 0 && activeSelectedIds.length === filteredSortedRows.length;

  function toggleRowSelection(rowId: string) {
    setSelectedRowIds((prev) => {
      const next = { ...prev };
      if (next[rowId]) delete next[rowId];
      else next[rowId] = true;
      return next;
    });
    setBatchConfirmDelete(false);
  }

  function toggleAllVisible() {
    if (allVisibleSelected) {
      setSelectedRowIds({});
    } else {
      const next: Record<string, boolean> = {};
      for (const r of filteredSortedRows) next[r.id] = true;
      setSelectedRowIds(next);
    }
    setBatchConfirmDelete(false);
  }

  function toggleColumnVisibility(colKey: string) {
    if (!activeTableId) return;
    setHiddenColsByTable((prev) => {
      const current = prev[activeTableId] ?? [];
      const next = current.includes(colKey)
        ? current.filter((k) => k !== colKey)
        : [...current, colKey];
      return { ...prev, [activeTableId]: next };
    });
  }

  async function commitInlineCell(
    row: ProjectTableRowView,
    col: ProjectTableColumn,
    rawVal: ProjectTableCellValue | null,
  ) {
    if (!activeTableId) return;
    setViewError(null);
    setEditingCell(null);
    try {
      const normalized = normalizeCellInput(col, rawVal);
      await patchTableRow(workspaceId, activeTableId, row.id, {
        cells: { [col.key]: normalized },
      });
    } catch (err) {
      setViewError(err instanceof Error ? err.message : String(err));
    }
  }

  async function commitInlineStatus(row: ProjectTableRowView, nextStatusId: string) {
    if (!activeTableId) return;
    setViewError(null);
    setEditingCell(null);
    if (nextStatusId === row.statusId) return;
    try {
      await patchTableRow(workspaceId, activeTableId, row.id, { statusId: nextStatusId });
    } catch (err) {
      setViewError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCreateRowSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!activeTableId) return;
    const title = newRowDraft.title.trim();
    if (!title || creatingRow) return;
    setCreatingRow(true);
    setViewError(null);
    try {
      const cells: Record<string, ProjectTableCellValue> = {};
      if (
        newRowDraft.groupColKey &&
        newRowDraft.groupKey &&
        newRowDraft.groupKey !== "__ungrouped__"
      ) {
        cells[newRowDraft.groupColKey] = newRowDraft.groupKey;
      }
      await createTableRow(workspaceId, activeTableId, {
        title,
        ...(newRowDraft.statusId ? { statusId: newRowDraft.statusId } : {}),
        ...(Object.keys(cells).length > 0 ? { cells } : {}),
      });
      setNewRowDraft({ open: false, title: "" });
    } catch (err) {
      setViewError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingRow(false);
    }
  }

  async function handleBatchPatch(patch: {
    statusId?: string;
    cells?: Record<string, ProjectTableCellValue | null>;
  }) {
    if (!activeTableId || activeSelectedIds.length === 0 || batchBusy) return;
    setBatchBusy(true);
    setViewError(null);
    try {
      await Promise.all(
        activeSelectedIds.map((rowId) =>
          patchTableRow(workspaceId, activeTableId, rowId, patch),
        ),
      );
      setSelectedRowIds({});
    } catch (err) {
      setViewError(err instanceof Error ? err.message : String(err));
    } finally {
      setBatchBusy(false);
    }
  }

  async function handleBatchDelete() {
    if (!activeTableId || activeSelectedIds.length === 0 || batchBusy) return;
    setBatchBusy(true);
    setViewError(null);
    setBatchConfirmDelete(false);
    try {
      for (const rowId of activeSelectedIds) {
        await deleteTableRow(workspaceId, activeTableId, rowId);
      }
      setSelectedRowIds({});
    } catch (err) {
      setViewError(err instanceof Error ? err.message : String(err));
    } finally {
      setBatchBusy(false);
    }
  }

  // ── TanStack Table v8 Column Definitions ─────────────────────────────────
  const columns = useMemo<ColumnDef<ProjectTableRowView>[]>(() => {
    const coreCols: ColumnDef<ProjectTableRowView>[] = [
      {
        id: "select",
        size: 36,
        header: () => (
          <input
            type="checkbox"
            aria-label="全选当前列表行"
            checked={allVisibleSelected}
            onChange={toggleAllVisible}
            className="size-3.5 cursor-pointer accent-[#0071E3]"
          />
        ),
        cell: ({ row }) => {
          const item = row.original;
          return (
            <input
              type="checkbox"
              aria-label={`选择 ${item.code}`}
              checked={Boolean(selectedRowIds[item.id])}
              onClick={(e) => e.stopPropagation()}
              onChange={() => toggleRowSelection(item.id)}
              className="size-3.5 cursor-pointer accent-[#0071E3]"
            />
          );
        },
      },
      {
        id: "title",
        header: () => (
          <div className="flex items-center gap-1.5">
            <span>编号 / 标题</span>
            <span className="rounded bg-[#E8E8ED]/80 px-1.5 py-0.2 text-[10px] font-normal text-[#86868B]">
              内核
            </span>
          </div>
        ),
        cell: ({ row }) => {
          const item = row.original;
          const isDone = item.statusSemantic === "done";
          return (
            <button
              type="button"
              onClick={() => {
                if (activeTableId) {
                  void openTableRowDetail(workspaceId, activeTableId, item.id);
                }
              }}
              className="flex w-full min-w-[200px] max-w-[340px] items-center gap-2 text-left"
            >
              {isDone ? (
                <CheckCircle2 className="size-3.5 shrink-0 text-[#AEAEB2]" />
              ) : item.statusSemantic === "review" ? (
                <Circle className="size-3.5 shrink-0 fill-[#FFF4E5] text-[#B64400]" />
              ) : item.statusSemantic === "active" ? (
                <Circle className="size-3.5 shrink-0 fill-[#EEF5FE] text-[#0071E3]" />
              ) : (
                <Circle className="size-3.5 shrink-0 text-[#AEAEB2]" />
              )}
              <span
                className={`num shrink-0 font-mono text-xs ${
                  isDone ? "text-[#AEAEB2]" : "text-[#6E6E73]"
                }`}
              >
                {item.code}
              </span>
              <span
                className={`truncate text-[13px] font-medium ${
                  isDone ? "text-[#86868B]" : "text-[#1D1D1F] hover:text-[#0071E3]"
                }`}
              >
                {item.title}
              </span>
            </button>
          );
        },
      },
      {
        id: "status",
        header: () => <span className="whitespace-nowrap">状态</span>,
        cell: ({ row }) => {
          const item = row.original;
          const isEditing = editingCell?.rowId === item.id && editingCell.colKey === "__status__";
          const statusOpt = findStatusOption(schema, item.statusId);
          if (isEditing && schema) {
            return (
              <select
                autoFocus
                aria-label={`编辑 ${item.code} 状态`}
                value={item.statusId}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => void commitInlineStatus(item, e.target.value)}
                onBlur={() => setEditingCell(null)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setEditingCell(null);
                }}
                className="h-7 rounded-lg border border-[#0071E3] bg-white px-2 text-xs text-[#1D1D1F] outline-none"
              >
                {schema.statusOptions.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
            );
          }
          return (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setEditingCell({ rowId: item.id, colKey: "__status__", draft: item.statusId });
              }}
              className={`inline-flex shrink-0 whitespace-nowrap rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-opacity hover:opacity-85 ${statusTonePillClass(
                item.statusSemantic,
                statusOpt?.tone,
              )}`}
            >
              {item.statusLabel}
            </button>
          );
        },
      },
      {
        id: "linkedTasks",
        header: () => <span className="whitespace-nowrap">关联子单</span>,
        cell: ({ row }) => {
          const item = row.original;
          const isDone = item.statusSemantic === "done";
          const s = item.linkedTasksSummary;
          if (s.total === 0) {
            return <span className="text-xs text-[#AEAEB2]">—</span>;
          }
          const suffix =
            s.completed === s.total
              ? "完成"
              : s.inProgress > 0 || s.review > 0
                ? "执行中"
                : "待派单";
          return (
            <span className={`num whitespace-nowrap text-xs ${isDone ? "text-[#AEAEB2]" : "text-[#6E6E73]"}`}>
              {s.completed}/{s.total} {suffix}
            </span>
          );
        },
      },
      {
        id: "owner",
        header: () => <span className="whitespace-nowrap">维护人</span>,
        cell: ({ row }) => {
          const item = row.original;
          const isDone = item.statusSemantic === "done";
          return (
            <span className={`block max-w-[96px] truncate whitespace-nowrap text-xs ${isDone ? "text-[#AEAEB2]" : "text-[#6E6E73]"}`}>
              {item.ownerName || "—"}
            </span>
          );
        },
      },
    ];

    const dynamicCols: ColumnDef<ProjectTableRowView>[] = visibleCustomColumns.map((col) => ({
      id: `col:${col.key}`,
      header: () => <span className="whitespace-nowrap">{col.label}</span>,
      cell: ({ row }) => {
        const item = row.original;
        const isDone = item.statusSemantic === "done";
        const val = item.cells[col.key];
        const isEditing = editingCell?.rowId === item.id && editingCell.colKey === col.key;

        if (isEditing) {
          if (col.type === "single_select") {
            return (
              <select
                autoFocus
                aria-label={`编辑 ${item.code} ${col.label}`}
                value={typeof val === "string" ? val : ""}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => void commitInlineCell(item, col, e.target.value || null)}
                onBlur={() => setEditingCell(null)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setEditingCell(null);
                }}
                className="h-7 rounded-lg border border-[#0071E3] bg-white px-2 text-xs text-[#1D1D1F] outline-none"
              >
                <option value="">清空</option>
                {(col.options ?? []).map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
            );
          }

          if (col.type === "multi_select" && (col.options?.length ?? 0) > 0) {
            const currentArr = Array.isArray(val) ? val : [];
            const set = new Set(currentArr);
            return (
              <div
                onClick={(e) => e.stopPropagation()}
                className="flex flex-wrap items-center gap-1 rounded-lg border border-[#0071E3] bg-white p-1"
              >
                {(col.options ?? []).map((opt) => {
                  const picked = set.has(opt.id);
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        const next = picked
                          ? currentArr.filter((id) => id !== opt.id)
                          : [...currentArr, opt.id];
                        void commitInlineCell(item, col, next.length > 0 ? next : null);
                      }}
                      className={`rounded px-1.5 py-0.5 text-[11px] ${
                        picked
                          ? "bg-[#EEF5FE] font-medium text-[#0071E3]"
                          : "bg-[#F5F5F7] text-[#6E6E73]"
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
                <button
                  type="button"
                  aria-label="完成多选编辑"
                  onClick={() => setEditingCell(null)}
                  className="p-0.5 text-[#86868B] hover:text-[#1D1D1F]"
                >
                  <Check className="size-3" />
                </button>
              </div>
            );
          }

          if (col.type === "date") {
            return (
              <input
                type="date"
                autoFocus
                aria-label={`编辑 ${item.code} ${col.label}`}
                value={editingCell.draft}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => void commitInlineCell(item, col, e.target.value || null)}
                onBlur={() => setEditingCell(null)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setEditingCell(null);
                }}
                className="num h-7 rounded-lg border border-[#0071E3] bg-white px-2 text-xs text-[#1D1D1F] outline-none"
              />
            );
          }

          return (
            <input
              type={col.type === "number" ? "number" : "text"}
              autoFocus
              aria-label={`编辑 ${item.code} ${col.label}`}
              value={editingCell.draft}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) =>
                setEditingCell((prev) => (prev ? { ...prev, draft: e.target.value } : null))
              }
              onBlur={() => void commitInlineCell(item, col, editingCell.draft || null)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void commitInlineCell(item, col, editingCell.draft || null);
                } else if (e.key === "Escape") {
                  setEditingCell(null);
                }
              }}
              className={`h-7 w-32 rounded-lg border border-[#0071E3] bg-white px-2 text-xs text-[#1D1D1F] outline-none ${
                col.type === "number" ? "num font-mono" : ""
              }`}
            />
          );
        }

        // Read Display by column type
        if (col.type === "single_select") {
          const opt = getSelectOption(col, typeof val === "string" ? val : undefined);
          return (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setEditingCell({
                  rowId: item.id,
                  colKey: col.key,
                  draft: typeof val === "string" ? val : "",
                });
              }}
              className="max-w-[130px] truncate whitespace-nowrap rounded-md px-1.5 py-0.5 text-left text-xs transition-colors hover:bg-[#EBEBF0]/70"
            >
              {opt ? (
                <span className={optionToneTextClass(opt.tone, isDone)}>{opt.label}</span>
              ) : (
                <span className="text-[#C7C7CC]">—</span>
              )}
            </button>
          );
        }

        if (col.type === "multi_select") {
          const arr = Array.isArray(val) ? val : [];
          return (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setEditingCell({ rowId: item.id, colKey: col.key, draft: arr.join(", ") });
              }}
              className="flex flex-nowrap items-center gap-1 whitespace-nowrap rounded-md px-1 py-0.5 text-left transition-colors hover:bg-[#EBEBF0]/70"
            >
              {arr.length === 0 ? (
                <span className="text-xs text-[#C7C7CC]">—</span>
              ) : (
                arr.slice(0, 3).map((tagId) => {
                  const opt = getSelectOption(col, tagId);
                  return (
                    <span
                      key={tagId}
                      className={`rounded px-1.5 py-0.5 font-mono text-[11px] ${optionTonePillClass(
                        opt?.tone,
                        isDone,
                      )}`}
                    >
                      {opt?.label ?? tagId}
                    </span>
                  );
                })
              )}
            </button>
          );
        }

        if (col.type === "url_or_ref") {
          const strVal = typeof val === "string" ? val : "";
          const parsed = parseUrlOrRef(strVal);
          return (
            <div
              onClick={(e) => e.stopPropagation()}
              className="group/cell flex items-center gap-1"
            >
              {parsed?.kind === "blackboard" ? (
                <button
                  type="button"
                  onClick={() => onOpenBlackboard?.()}
                  className={`max-w-[128px] truncate whitespace-nowrap font-mono text-xs hover:underline ${
                    isDone ? "text-[#86868B]" : "text-[#0066CC]"
                  }`}
                >
                  {parsed.label} ›
                </button>
              ) : parsed?.kind === "external" ? (
                <a
                  href={parsed.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={`inline-flex max-w-[128px] items-center gap-1 truncate whitespace-nowrap font-mono text-xs hover:underline ${
                    isDone ? "text-[#86868B]" : "text-[#0066CC]"
                  }`}
                >
                  <span className="truncate">{parsed.label}</span>
                  <ExternalLink className="size-3 shrink-0" />
                </a>
              ) : (
                <button
                  type="button"
                  onClick={() =>
                    setEditingCell({ rowId: item.id, colKey: col.key, draft: strVal })
                  }
                  className={`max-w-[140px] truncate text-xs ${
                    isDone ? "text-[#AEAEB2]" : "text-[#6E6E73]"
                  }`}
                >
                  {strVal || "—"}
                </button>
              )}
              <button
                type="button"
                aria-label={`编辑 ${item.code} ${col.label}`}
                onClick={() =>
                  setEditingCell({ rowId: item.id, colKey: col.key, draft: strVal })
                }
                className="p-0.5 text-[#86868B] opacity-0 transition-opacity hover:text-[#1D1D1F] group-hover/cell:opacity-100"
              >
                <Pencil className="size-3" />
              </button>
            </div>
          );
        }

        const displayStr =
          col.type === "date"
            ? formatCompactDate(typeof val === "string" ? val : "")
            : col.type === "number"
              ? typeof val === "number"
                ? String(val)
                : ""
              : typeof val === "string"
                ? val
                : "";

        return (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setEditingCell({
                rowId: item.id,
                colKey: col.key,
                draft:
                  col.type === "date" && typeof val === "string"
                    ? val.slice(0, 10)
                    : typeof val === "number"
                      ? String(val)
                      : typeof val === "string"
                        ? val
                        : "",
              });
            }}
            className={`max-w-[140px] truncate rounded-md px-1.5 py-0.5 text-left text-xs transition-colors hover:bg-[#EBEBF0]/70 ${
              col.type === "number" || col.type === "date" ? "num font-mono" : ""
            } ${isDone ? "text-[#AEAEB2]" : displayStr ? "text-[#424245]" : "text-[#C7C7CC]"}`}
          >
            {displayStr || "—"}
          </button>
        );
      },
    }));

    const trailingCol: ColumnDef<ProjectTableRowView> = {
      id: "add-col",
      size: 36,
      header: () => (
        <button
          type="button"
          title="管理或添加 AI 自定义列"
          aria-label="添加列"
          onClick={() => setSchemaModal({ open: true, mode: "edit" })}
          className="grid size-6 place-items-center rounded-md border border-[#E8E8ED] bg-white text-[#6E6E73] transition-colors hover:border-[#0071E3] hover:text-[#0071E3]"
        >
          <Plus className="size-3.5" />
        </button>
      ),
      cell: ({ row }) => (
        <button
          type="button"
          aria-label={`打开 ${row.original.code} 详情`}
          onClick={() => {
            if (activeTableId) {
              void openTableRowDetail(workspaceId, activeTableId, row.original.id);
            }
          }}
          className="grid size-6 place-items-center text-[#C7C7CC] transition-colors group-hover:text-[#6E6E73]"
        >
          <ChevronRight className="size-3.5" />
        </button>
      ),
    };

    return [...coreCols, ...dynamicCols, trailingCol];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    allVisibleSelected,
    selectedRowIds,
    activeTableId,
    workspaceId,
    schema,
    editingCell,
    visibleCustomColumns,
  ]);

  // eslint-disable-next-line react-hooks/incompatible-library
  const table = useReactTable({
    data: orderedVisualRows,
    columns,
    getCoreRowModel: getCoreRowModel(),
    getRowId: (row) => row.id,
  });

  const tableRowById = useMemo(
    () => new Map(table.getRowModel().rows.map((r) => [r.original.id, r])),
    [table],
  );

  const singleSelectCols = useMemo(
    () => (schema?.columns ?? []).filter((c) => c.type === "single_select"),
    [schema],
  );

  const modalRowIndex = useMemo(() => {
    if (!selectedRowId) return -1;
    return orderedVisualRows.findIndex((r) => r.id === selectedRowId);
  }, [selectedRowId, orderedVisualRows]);

  const totalColSpan = columns.length;

  return (
    <div className="flex h-full flex-col bg-[#FFFFFF]">
      {/* ── Top Bar (48px): Title + PingCode Underlined Multi-Table Tabs + Primary Pill CTA ── */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-4 border-b border-[#EBEBF0] bg-white/95 px-6 backdrop-blur-xl">
        <div className="flex min-w-0 items-center gap-5">
          <h1 className="sr-only">项目规划</h1>

          <div className="flex min-w-0 items-center gap-1 overflow-x-auto" role="tablist" aria-label="项目规划多表切换">
            {tables.map((summary) => {
              const active = summary.table.id === activeTableId;
              return (
                <button
                  key={summary.table.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => {
                    setSelectedRowIds({});
                    setChipFilter(null);
                    setStatusFilter("all");
                    setEditingCell(null);
                    void selectTable(workspaceId, summary.table.id);
                  }}
                  className={`relative flex h-12 shrink-0 items-center gap-1.5 px-2.5 text-[13.5px] transition-colors ${
                    active
                      ? "font-semibold text-[#1D1D1F]"
                      : "text-[#6E6E73] hover:text-[#1D1D1F]"
                  }`}
                >
                  <span>{summary.table.name}</span>
                  <span className="num text-[11px] text-[#86868B]">{summary.rowCount}</span>
                  {active && (
                    <span className="absolute right-2 bottom-0 left-2 h-[2px] rounded-full bg-[#0071E3]" />
                  )}
                </button>
              );
            })}

            <button
              type="button"
              onClick={() => setSchemaModal({ open: true, mode: "create" })}
              className="ml-1 inline-flex h-8 shrink-0 items-center gap-1 rounded-full px-2.5 text-xs text-[#6E6E73] transition-colors hover:bg-[#F5F5F7] hover:text-[#1D1D1F]"
            >
              <Plus className="size-3.5" />
              <span>新建表</span>
            </button>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {schema && (
            <button
              type="button"
              onClick={() => {
                setNewRowDraft({ open: true, title: "" });
              }}
              className="inline-flex h-8 items-center gap-1 rounded-full bg-[#0071E3] px-4 text-xs font-medium text-white transition-colors hover:bg-[#0077ED]"
            >
              <Plus className="size-3.5" />
              <span>新建行</span>
            </button>
          )}
          <button
            type="button"
            aria-label="刷新项目规划表"
            onClick={() => void refreshTables(workspaceId)}
            className="grid size-8 place-items-center rounded-full bg-[#F5F5F7] text-[#424245] transition-colors hover:bg-[#E8E8ED]"
          >
            <RefreshCw className={`size-3.5 ${loadingTables ? "animate-spin" : ""}`} />
          </button>
        </div>
      </header>

      {/* ── Single-Row Control Toolbar (Search / Filter / Sort / Group / Columns / Chips) ── */}
      {schema && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#EBEBF0] px-6 py-2">
          <div className="flex flex-wrap items-center gap-2">
            {/* Search */}
            <div className="relative w-44">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[#86868B]" />
              <input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="搜索编号、标题或属性"
                aria-label="搜索多维表格"
                className="h-7 w-full rounded-full border border-transparent bg-[#F5F5F7] pl-7 pr-6 text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:border-[#0071E3] focus:bg-white focus:shadow-[0_0_0_1px_#0071E3]"
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => setSearchQuery("")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-[#86868B] hover:text-[#1D1D1F]"
                >
                  <X className="size-3" />
                </button>
              )}
            </div>

            {/* Status Filter */}
            <select
              aria-label="按状态筛选"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="h-7 rounded-full bg-[#F5F5F7] px-2.5 text-xs text-[#424245] outline-none hover:bg-[#E8E8ED]"
            >
              <option value="all">筛选：全部状态</option>
              {schema.statusOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  状态：{opt.label}
                </option>
              ))}
            </select>

            {/* Sort */}
            <div className="inline-flex h-7 items-center rounded-full bg-[#F5F5F7] px-2">
              <select
                aria-label="排序字段"
                value={sortSpec.key}
                onChange={(e) => setSortSpec((prev) => ({ ...prev, key: e.target.value }))}
                className="bg-transparent text-xs text-[#424245] outline-none"
              >
                <option value="code">排序：编号</option>
                <option value="status">排序：状态</option>
                <option value="updatedAt">排序：更新时间</option>
                <option value="title">排序：标题</option>
                {schema.columns.map((c) => (
                  <option key={c.key} value={c.key}>
                    排序：{c.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                aria-label="切换升降序"
                title={sortSpec.dir === "asc" ? "当前升序，点击切降序" : "当前降序，点击切升序"}
                onClick={() =>
                  setSortSpec((prev) => ({ ...prev, dir: prev.dir === "asc" ? "desc" : "asc" }))
                }
                className="ml-1 text-[#6E6E73] hover:text-[#1D1D1F]"
              >
                <ArrowDownUp className="size-3" />
              </button>
            </div>

            {/* Group By */}
            <select
              aria-label="分组方式"
              value={groupByMode}
              onChange={(e) => setGroupByMode(e.target.value)}
              className="h-7 rounded-full bg-[#F5F5F7] px-2.5 text-xs text-[#424245] outline-none hover:bg-[#E8E8ED]"
            >
              <option value="default">分组：默认</option>
              <option value="status">分组：按状态</option>
              {singleSelectCols.map((c) => (
                <option key={c.key} value={c.key}>
                  分组：{c.label}
                </option>
              ))}
              <option value="none">不分组</option>
            </select>

            {/* Column Visibility Popover */}
            <div className="relative">
              <button
                type="button"
                onClick={() => setColConfigOpen((v) => !v)}
                className="num inline-flex h-7 items-center gap-1 rounded-full bg-[#F5F5F7] px-2.5 text-xs text-[#424245] transition-colors hover:bg-[#E8E8ED]"
              >
                <Columns3 className="size-3.5" />
                <span>
                  列配置 ({visibleCustomColumns.length}/{schema.columns.length})
                </span>
              </button>
              {colConfigOpen && (
                <div className="absolute left-0 top-[calc(100%+6px)] z-30 w-52 rounded-[16px] border border-[#E8E8ED] bg-white/95 p-2 shadow-[var(--sh-popover)] backdrop-blur-xl">
                  <div className="mb-1.5 flex items-center justify-between px-1.5 text-[11px] font-medium text-[#86868B]">
                    <span>显示自定义列</span>
                    <button
                      type="button"
                      onClick={() => {
                        setColConfigOpen(false);
                        setSchemaModal({ open: true, mode: "edit" });
                      }}
                      className="text-[#0066CC] hover:underline"
                    >
                      编辑 Schema
                    </button>
                  </div>
                  {schema.columns.length === 0 ? (
                    <div className="px-1.5 py-2 text-xs text-[#86868B]">暂无自定义列</div>
                  ) : (
                    <div className="space-y-0.5">
                      {schema.columns.map((c) => {
                        const visible = !hiddenColSet.has(c.key);
                        return (
                          <label
                            key={c.key}
                            className="flex cursor-pointer items-center justify-between rounded-lg px-2 py-1.5 text-xs text-[#1D1D1F] hover:bg-[#F5F5F7]"
                          >
                            <span className="truncate">{c.label}</span>
                            <input
                              type="checkbox"
                              checked={visible}
                              onChange={() => toggleColumnVisibility(c.key)}
                              className="size-3.5 accent-[#0071E3]"
                            />
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>

            <span className="num text-xs text-[#86868B]">
              {filteredSortedRows.length} 条记录
            </span>
          </div>

          {/* Right: Primary Single-Select Quick Chips + Schema Version */}
          <div className="flex flex-wrap items-center gap-1.5">
            {primaryChipCol && (
              <>
                <button
                  type="button"
                  onClick={() => setChipFilter(null)}
                  className={`num h-6 rounded-full px-2.5 text-[11px] font-medium transition-colors ${
                    !effectiveChipFilter
                      ? "bg-[#1D1D1F] text-white"
                      : "bg-[#F5F5F7] text-[#6E6E73] hover:text-[#1D1D1F]"
                  }`}
                >
                  全部 {selectedTableRows.length}
                </button>
                {(primaryChipCol.options ?? []).slice(0, 4).map((opt) => {
                  const active = effectiveChipFilter?.value === opt.id;
                  const count = chipCounts.get(opt.id) ?? 0;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() =>
                        setChipFilter((prev) =>
                          prev?.key === primaryChipCol.key && prev.value === opt.id
                            ? null
                            : { key: primaryChipCol.key, value: opt.id },
                        )
                      }
                      className={`num h-6 rounded-full px-2.5 text-[11px] font-medium transition-colors ${
                        active
                          ? "bg-[#1D1D1F] text-white"
                          : "bg-[#F5F5F7] text-[#424245] hover:bg-[#E8E8ED]"
                      }`}
                    >
                      {opt.label} {count}
                    </button>
                  );
                })}
              </>
            )}

            <span className="num ml-1 hidden font-mono text-[11px] text-[#86868B] xl:inline">
              Schema v{schema.schemaVersion}
            </span>
            <button
              type="button"
              onClick={() => setSchemaModal({ open: true, mode: "edit" })}
              className="text-xs font-medium text-[#0066CC] hover:underline"
            >
              + 添加列
            </button>
          </div>
        </div>
      )}

      {/* ── Non-Overlapping Context Batch Action Bar (appears cleanly above table header) ── */}
      {schema && activeSelectedIds.length > 0 && (
        <div
          role="region"
          aria-label="批量操作条"
          className="flex flex-wrap items-center justify-between gap-3 border-b border-[#DCEBFC] bg-[#EEF5FE] px-6 py-2 text-xs"
        >
          <div className="flex flex-wrap items-center gap-3">
            <span className="num font-semibold text-[#0071E3]">
              已选中 {activeSelectedIds.length} 项
            </span>
            <span className="h-3.5 w-px bg-[#C7DFF9]" />

            <select
              aria-label="批量变更状态"
              disabled={batchBusy}
              defaultValue=""
              onChange={(e) => {
                if (e.target.value) {
                  void handleBatchPatch({ statusId: e.target.value });
                  e.target.value = "";
                }
              }}
              className="h-7 rounded-full bg-white px-2.5 text-xs font-medium text-[#1D1D1F] outline-none"
            >
              <option value="">变更状态…</option>
              {schema.statusOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  设为「{opt.label}」
                </option>
              ))}
            </select>

            {singleSelectCols.slice(0, 2).map((col) => (
              <select
                key={col.key}
                aria-label={`批量修改${col.label}`}
                disabled={batchBusy}
                defaultValue=""
                onChange={(e) => {
                  const raw = e.target.value;
                  if (raw) {
                    void handleBatchPatch({
                      cells: { [col.key]: raw === "__clear__" ? null : raw },
                    });
                    e.target.value = "";
                  }
                }}
                className="h-7 rounded-full bg-white px-2.5 text-xs font-medium text-[#1D1D1F] outline-none"
              >
                <option value="">调整{col.label}…</option>
                {(col.options ?? []).map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
                <option value="__clear__">清空{col.label}</option>
              </select>
            ))}

            {batchConfirmDelete ? (
              <span className="inline-flex items-center gap-2 rounded-full bg-[#FFF0F1] px-3 py-1">
                <button
                  type="button"
                  disabled={batchBusy}
                  onClick={() => void handleBatchDelete()}
                  className="font-semibold text-[#D70015] hover:underline"
                >
                  确认删除 {activeSelectedIds.length} 项
                </button>
                <button
                  type="button"
                  onClick={() => setBatchConfirmDelete(false)}
                  className="text-[#6E6E73]"
                >
                  取消
                </button>
              </span>
            ) : (
              <button
                type="button"
                disabled={batchBusy}
                onClick={() => setBatchConfirmDelete(true)}
                className="inline-flex items-center gap-1 font-medium text-[#D70015] hover:underline"
              >
                <Trash2 className="size-3.5" />
                <span>批量删除</span>
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => {
              setSelectedRowIds({});
              setBatchConfirmDelete(false);
            }}
            className="font-medium text-[#0066CC] hover:underline"
          >
            取消选择
          </button>
        </div>
      )}

      {/* ── Inline New Row Creator Bar ── */}
      {schema && newRowDraft.open && (
        <form
          onSubmit={(e) => void handleCreateRowSubmit(e)}
          className="flex items-center gap-2 border-b border-[#EBEBF0] bg-[#F5F5F7]/70 px-6 py-2.5"
        >
          <Plus className="size-4 shrink-0 text-[#0071E3]" />
          <input
            autoFocus
            value={newRowDraft.title}
            onChange={(e) =>
              setNewRowDraft((prev) => ({ ...prev, title: e.target.value }))
            }
            onKeyDown={(e) => {
              if (e.key === "Escape") setNewRowDraft({ open: false, title: "" });
            }}
            placeholder="输入新记录标题，回车立即创建…"
            aria-label="新建多维表行标题"
            className="h-8 flex-1 rounded-lg border border-[#D2D2D7] bg-white px-3 text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:border-[#0071E3] focus:shadow-[0_0_0_1px_#0071E3]"
          />
          <button
            type="button"
            onClick={() => setNewRowDraft({ open: false, title: "" })}
            className="h-8 rounded-full px-3 text-xs text-[#6E6E73] hover:text-[#1D1D1F]"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={creatingRow || !newRowDraft.title.trim()}
            className="h-8 rounded-full bg-[#0071E3] px-4 text-xs font-medium text-white hover:bg-[#0077ED] disabled:opacity-40"
          >
            {creatingRow ? "创建中…" : "创建"}
          </button>
        </form>
      )}

      {viewError && (
        <div className="mx-6 mt-2.5 flex items-center justify-between rounded-xl bg-[#FFF0F1] px-3.5 py-2 text-xs text-[#D70015]">
          <span>{viewError}</span>
          <button type="button" onClick={() => setViewError(null)} aria-label="关闭错误提示">
            <X className="size-3.5" />
          </button>
        </div>
      )}

      {/* ── Main Table Area (`@tanstack/react-table` v8) ── */}
      <div className="flex-1 overflow-auto">
        {tables.length === 0 ? (
          <div className="mx-auto mt-12 flex max-w-[520px] flex-col items-center justify-center rounded-2xl bg-[#F5F5F7] py-14 text-center">
            <LayoutList className="size-7 text-[#86868B]" />
            <div className="mt-3 text-sm font-medium text-[#1D1D1F]">
              项目「{workspaceName}」尚未定义规划表
            </div>
            <div className="mt-1 max-w-sm text-xs leading-relaxed text-[#6E6E73]">
              点击下方按钮新建多维表格，或让 L1 架构师通过 `define_table_schema` 按项目需求定制列结构。
            </div>
            <button
              type="button"
              onClick={() => setSchemaModal({ open: true, mode: "create" })}
              className="mt-4 inline-flex h-8 items-center gap-1.5 rounded-full bg-[#0071E3] px-4 text-xs font-medium text-white hover:bg-[#0077ED]"
            >
              <Plus className="size-3.5" />
              新建第一张多维表
            </button>
          </div>
        ) : (
          <table className="w-full min-w-[780px] border-collapse text-left">
            <thead className="sticky top-0 z-10 bg-[#F5F5F7]/90 backdrop-blur-sm">
              {table.getHeaderGroups().map((headerGroup) => (
                <tr key={headerGroup.id} className="h-9 border-b border-[#EBEBF0]">
                  {headerGroup.headers.map((header) => (
                    <th
                      key={header.id}
                      className="px-3 text-xs font-medium text-[#6E6E73] first:pl-6 last:pr-6"
                    >
                      {header.isPlaceholder
                        ? null
                        : flexRender(header.column.columnDef.header, header.getContext())}
                    </th>
                  ))}
                </tr>
              ))}
            </thead>

            <tbody>
              {orderedVisualRows.length === 0 ? (
                <tr>
                  <td
                    colSpan={totalColSpan}
                    className="px-6 py-14 text-center text-xs text-[#86868B]"
                  >
                    {searchQuery.trim() || statusFilter !== "all" || effectiveChipFilter
                      ? "没有匹配当前筛选条件的记录。"
                      : "当前表格暂无记录行，点击右上角「+ 新建行」开始规划。"}
                  </td>
                </tr>
              ) : (
                groups.map((group) => {
                  const collapsed = Boolean(collapsedGroups[group.key]);
                  const showGroupHeader = effectiveGroupBy !== "none";
                  const pct =
                    group.total > 0 ? Math.round((group.doneCount / group.total) * 100) : 0;

                  return (
                    <Fragment key={group.key}>
                      {showGroupHeader && (
                        <tr className="h-10 border-b border-[#EBEBF0] bg-[#FAFAFC]">
                          <td colSpan={totalColSpan} className="px-6">
                            <div className="flex items-center justify-between gap-3">
                              <div className="flex items-center gap-2.5">
                                <button
                                  type="button"
                                  aria-label={collapsed ? `展开分组 ${group.label}` : `折叠分组 ${group.label}`}
                                  onClick={() =>
                                    setCollapsedGroups((prev) => ({
                                      ...prev,
                                      [group.key]: !prev[group.key],
                                    }))
                                  }
                                  className="grid size-5 place-items-center rounded text-[#6E6E73] hover:bg-black/[.05]"
                                >
                                  {collapsed ? (
                                    <ChevronRight className="size-3.5" />
                                  ) : (
                                    <ChevronDown className="size-3.5" />
                                  )}
                                </button>
                                <span
                                  className={`text-[13px] font-semibold ${
                                    group.isAllDone ? "text-[#6E6E73]" : "text-[#1D1D1F]"
                                  }`}
                                >
                                  {group.label}
                                </span>
                                <span className="num text-xs text-[#86868B]">{group.total}</span>
                                <div className="ml-1 flex items-center gap-2">
                                  <div className="h-1 w-16 overflow-hidden rounded-full bg-[#E8E8ED]">
                                    <div
                                      className={`h-full rounded-full ${
                                        group.isAllDone ? "bg-[#C7C7CC]" : "bg-[#0071E3]"
                                      }`}
                                      style={{ width: `${pct}%` }}
                                    />
                                  </div>
                                  <span
                                    className={`num text-[11px] ${
                                      group.isAllDone ? "text-[#AEAEB2]" : "text-[#0066CC]"
                                    }`}
                                  >
                                    {group.doneCount}/{group.total} 完成
                                  </span>
                                </div>
                              </div>

                              {group.isAllDone ? (
                                <span className="text-[11px] text-[#AEAEB2]">已收官 · 自动弱焦</span>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setNewRowDraft({
                                      open: true,
                                      title: "",
                                      ...(effectiveGroupBy === "status"
                                        ? { statusId: group.key }
                                        : { groupColKey: effectiveGroupBy, groupKey: group.key }),
                                    })
                                  }
                                  className="text-xs text-[#6E6E73] transition-colors hover:text-[#0071E3]"
                                >
                                  + 在此分组新建行
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}

                      {!collapsed &&
                        group.rows.map((item) => {
                          const tableRow = tableRowById.get(item.id);
                          if (!tableRow) return null;
                          const isChecked = Boolean(selectedRowIds[item.id]);
                          const isDone = item.statusSemantic === "done";
                          return (
                            <tr
                              key={tableRow.id}
                              onClick={() => {
                                if (activeTableId) {
                                  void openTableRowDetail(workspaceId, activeTableId, item.id);
                                }
                              }}
                              className={`group h-11 cursor-pointer border-b border-[#EBEBF0] transition-colors ${
                                isChecked
                                  ? "bg-[#EEF5FE]/65"
                                  : isDone
                                    ? "bg-white hover:bg-[#F5F5F7]/60"
                                    : "bg-white hover:bg-[#F5F5F7]/75"
                              }`}
                            >
                              {tableRow.getVisibleCells().map((cell) => (
                                <td
                                  key={cell.id}
                                  className="px-3 first:pl-6 last:pr-6"
                                >
                                  {flexRender(cell.column.columnDef.cell, cell.getContext())}
                                </td>
                              ))}
                            </tr>
                          );
                        })}
                    </Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        )}
      </div>

      {/* ── Subtle Footer Metadata Bar (aligned with 16px bottom edge) ── */}
      {schema && (
        <footer className="flex h-10 shrink-0 items-center justify-between border-t border-[#EBEBF0] bg-white px-6 text-[11px] text-[#86868B]">
          <span>点击任意行打开详情与验收 · 锁定内核列与 AI 自定义列同表渲染</span>
          <span className="num font-mono">
            {workspaceName} · {tables.length}/5 张表 · {schema.columns.length}/12 自定义列
          </span>
        </footer>
      )}

      {/* ── Screen 05b: Centered Left/Right Split Row Detail Modal ── */}
      <ProjectRowModal
        open={Boolean(selectedRowId && selectedRowDetail)}
        detail={selectedRowDetail}
        loading={loadingRowDetail}
        rowIndex={modalRowIndex}
        totalRows={orderedVisualRows.length}
        onClose={closeTableRowDetail}
        onPrevRow={
          modalRowIndex > 0 && activeTableId
            ? () => {
                const prev = orderedVisualRows[modalRowIndex - 1];
                if (prev) void openTableRowDetail(workspaceId, activeTableId, prev.id);
              }
            : undefined
        }
        onNextRow={
          modalRowIndex >= 0 && modalRowIndex < orderedVisualRows.length - 1 && activeTableId
            ? () => {
                const next = orderedVisualRows[modalRowIndex + 1];
                if (next) void openTableRowDetail(workspaceId, activeTableId, next.id);
              }
            : undefined
        }
        onPatchRow={async (patch) => {
          if (activeTableId && selectedRowId) {
            return patchTableRow(workspaceId, activeTableId, selectedRowId, patch);
          }
          return undefined;
        }}
        onAddComment={async (text) => {
          if (activeTableId && selectedRowId) {
            await addTableRowComment(workspaceId, activeTableId, selectedRowId, text);
          }
        }}
        onDeleteRow={async () => {
          if (activeTableId && selectedRowId) {
            await deleteTableRow(workspaceId, activeTableId, selectedRowId);
          }
        }}
        onNavigateToBot={onNavigateToBot}
        onOpenBlackboard={onOpenBlackboard}
      />

      {/* ── Table Schema Modal (Create Table / Edit Columns) ── */}
      <TableSchemaModal
        open={schemaModal.open}
        mode={schemaModal.mode}
        initialSchema={schemaModal.mode === "edit" ? schema : null}
        onClose={() => setSchemaModal((prev) => ({ ...prev, open: false }))}
        onSave={async (tableId, input) => {
          await saveTableSchema(workspaceId, tableId, input);
        }}
        onDeleteTable={
          schemaModal.mode === "edit"
            ? async (tableId) => {
                await deleteTable(workspaceId, tableId);
              }
            : undefined
        }
      />
    </div>
  );
}
