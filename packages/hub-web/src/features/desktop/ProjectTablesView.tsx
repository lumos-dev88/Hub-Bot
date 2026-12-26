/**
 * Hub-Bot Web — Screen 05c: AI Multi-Dimensional Project Tables & Kanban Board (HUB-19)
 *
 * Modularized Apple `suzhe-ui` shell (≤550 lines):
 *   - `TableToolbar`: decluttered 48px bar + 3 frosted Radix Popovers + context batch bar
 *   - `TableGridView`: `@tanstack/react-table` v8 grouped table (Radix Checkbox + CellEditors)
 *   - `TableBoardView`: lightweight status Kanban board
 *   - `ProjectRowModal` & `TableSchemaModal`: Radix Dialog modals
 */

import { useCallback, useMemo, useState, type Dispatch, type SetStateAction } from "react";
import { LayoutList, Plus, X } from "lucide-react";
import { DEFAULT_WORKSPACE_ID } from "@/features/bots/catalog";
import { useBotsStore } from "@/features/bots/useBotsStore";
import type {
  ProjectTableCellValue,
  ProjectTableColumn,
  ProjectTableRowView,
} from "./api";
import { ProjectRowModal } from "./ProjectRowModal";
import { TableSchemaModal } from "./TableSchemaModal";
import {
  DEFAULT_TABLE_GROUP_BY,
  DEFAULT_TABLE_SORT_SPEC,
  filterTableRows,
  findPrimaryChipColumn,
  getVisibleCustomColumns,
  groupTableRows,
  normalizeCellInput,
  resolveEffectiveGroupBy,
  sortTableRows,
  type TableChipFilter,
  type TableSortSpec,
} from "./table-helpers";
import { TableBoardView } from "./tables/TableBoardView";
import { TableGridView } from "./tables/TableGridView";
import { TableToolbar, type ProjectTablesViewMode } from "./tables/TableToolbar";
import { useDesktopStore } from "./useDesktopStore";

export interface ProjectTablesViewProps {
  workspaceId: string;
  workspaceName: string;
  onNavigateToBot?: (botId: string) => void;
  onOpenBlackboard?: () => void;
}

interface ProjectTablesScopedViewProps extends ProjectTablesViewProps {
  activeTableId: string | null;
  viewMode: ProjectTablesViewMode;
  onViewModeChange: (mode: ProjectTablesViewMode) => void;
  onlyActive: boolean;
  onOnlyActiveChange: (next: boolean) => void;
  hiddenColsByTable: Record<string, string[]>;
  onHiddenColsByTableChange: Dispatch<SetStateAction<Record<string, string[]>>>;
  groupCollapseOverrides: Record<string, boolean>;
  onGroupCollapseOverridesChange: Dispatch<SetStateAction<Record<string, boolean>>>;
}

export function ProjectTablesView(props: ProjectTablesViewProps) {
  const tables = useDesktopStore((s) => s.tables);
  const selectedTableId = useDesktopStore((s) => s.selectedTableId);

  // Cross-table user preferences (persist across table switches)
  const [viewMode, setViewMode] = useState<ProjectTablesViewMode>("table");
  const [onlyActive, setOnlyActive] = useState(false);
  const [hiddenColsByTable, setHiddenColsByTable] = useState<Record<string, string[]>>({});
  const [groupCollapseOverrides, setGroupCollapseOverrides] = useState<Record<string, boolean>>({});

  const activeTableId = selectedTableId ?? tables[0]?.table.id ?? null;

  // HUB-49 BUG-23: Key table-scoped UI state by activeTableId so ALL table switches
  // (tab click, deleteTable fallback, navigateToTableRow, ⌘K, workspace switch)
  // atomically reset searchQuery / statusFilter / chipFilter / groupByMode / sortSpec /
  // selectedRowIds / newRowDraft / batchConfirmDelete / viewError with zero cross-table leak
  // while preserving storeLastError from external navigation (e.g. deleted row 404).
  return (
    <ProjectTablesScopedView
      key={activeTableId ?? "__empty__"}
      {...props}
      activeTableId={activeTableId}
      viewMode={viewMode}
      onViewModeChange={setViewMode}
      onlyActive={onlyActive}
      onOnlyActiveChange={setOnlyActive}
      hiddenColsByTable={hiddenColsByTable}
      onHiddenColsByTableChange={setHiddenColsByTable}
      groupCollapseOverrides={groupCollapseOverrides}
      onGroupCollapseOverridesChange={setGroupCollapseOverrides}
    />
  );
}

function ProjectTablesScopedView({
  workspaceId,
  workspaceName,
  activeTableId,
  viewMode,
  onViewModeChange,
  onlyActive,
  onOnlyActiveChange,
  hiddenColsByTable,
  onHiddenColsByTableChange,
  groupCollapseOverrides,
  onGroupCollapseOverridesChange,
  onNavigateToBot,
  onOpenBlackboard,
}: ProjectTablesScopedViewProps) {
  const tables = useDesktopStore((s) => s.tables);
  const serverViews = useBotsStore((s) => s.serverViews);
  const selectedTableSchema = useDesktopStore((s) => s.selectedTableSchema);
  const selectedTableRows = useDesktopStore((s) => s.selectedTableRows);
  const selectedRowId = useDesktopStore((s) => s.selectedRowId);
  const selectedRowDetail = useDesktopStore((s) => s.selectedRowDetail);
  const loadingTables = useDesktopStore((s) => s.loadingTables);
  const loadingRowDetail = useDesktopStore((s) => s.loadingRowDetail);
  const storeLastError = useDesktopStore((s) => s.lastError);

  const clearLastError = useDesktopStore((s) => s.clearLastError);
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

  // Per-table transient UI state (automatically reset whenever activeTableId changes)
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [groupByMode, setGroupByMode] = useState<string>(DEFAULT_TABLE_GROUP_BY);
  const [sortSpec, setSortSpec] = useState<TableSortSpec>(DEFAULT_TABLE_SORT_SPEC);
  const [chipFilter, setChipFilter] = useState<TableChipFilter | null>(null);
  const [selectedRowIds, setSelectedRowIds] = useState<Record<string, boolean>>({});

  // Quick row creation, batch actions & Schema modal
  const [newRowDraft, setNewRowDraft] = useState<{
    open: boolean;
    title: string;
    groupKey?: string;
    groupColKey?: string;
    statusId?: string;
  }>({ open: false, title: "" });
  const [creatingRow, setCreatingRow] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchConfirmDelete, setBatchConfirmDelete] = useState(false);
  const [schemaModal, setSchemaModal] = useState<{ open: boolean; mode: "create" | "edit" }>({
    open: false,
    mode: "create",
  });
  const [viewError, setViewError] = useState<string | null>(null);

  const schema = selectedTableSchema;

  const leaderBots = useMemo(
    () =>
      serverViews
        .filter(
          (v) =>
            (v.bot.workspaceId || DEFAULT_WORKSPACE_ID) === workspaceId &&
            v.bot.tier === "leader",
        )
        .map((v) => ({ id: v.bot.id, name: v.bot.name })),
    [serverViews, workspaceId],
  );

  const effectiveGroupBy = useMemo(
    () => resolveEffectiveGroupBy(schema, groupByMode),
    [schema, groupByMode],
  );

  const hiddenColSet = useMemo(() => {
    const list = activeTableId ? (hiddenColsByTable[activeTableId] ?? []) : [];
    return new Set(list);
  }, [activeTableId, hiddenColsByTable]);

  const visibleCustomColumns = useMemo(
    () =>
      getVisibleCustomColumns(schema, hiddenColSet, viewMode === "table" ? effectiveGroupBy : "none"),
    [schema, hiddenColSet, effectiveGroupBy, viewMode],
  );

  const primaryChipCol = useMemo(() => findPrimaryChipColumn(schema), [schema]);

  const activeRowCount = useMemo(
    () => selectedTableRows.filter((r) => r.statusSemantic !== "done").length,
    [selectedTableRows],
  );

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
      onlyActive,
    });
    return sortTableRows(filtered, schema, sortSpec);
  }, [selectedTableRows, schema, searchQuery, statusFilter, effectiveChipFilter, onlyActive, sortSpec]);

  const groups = useMemo(
    () => groupTableRows(filteredSortedRows, schema, groupByMode),
    [filteredSortedRows, schema, groupByMode],
  );

  const orderedVisualRows = useMemo(() => {
    if (viewMode === "board" && schema) {
      const matched = schema.statusOptions.flatMap((opt) =>
        filteredSortedRows.filter((r) => r.statusId === opt.id),
      );
      const matchedIds = new Set(matched.map((r) => r.id));
      const fallback = filteredSortedRows.filter((r) => !matchedIds.has(r.id));
      return [...matched, ...fallback];
    }
    return groups.flatMap((g) => g.rows);
  }, [viewMode, schema, filteredSortedRows, groups]);

  const activeSelectedIds = useMemo(
    () => filteredSortedRows.map((r) => r.id).filter((id) => Boolean(selectedRowIds[id])),
    [filteredSortedRows, selectedRowIds],
  );

  const allVisibleSelected =
    filteredSortedRows.length > 0 && activeSelectedIds.length === filteredSortedRows.length;
  const someVisibleSelected = activeSelectedIds.length > 0 && !allVisibleSelected;

  const toggleRowSelection = useCallback((rowId: string) => {
    setSelectedRowIds((prev) => {
      const next = { ...prev };
      if (next[rowId]) delete next[rowId];
      else next[rowId] = true;
      return next;
    });
    setBatchConfirmDelete(false);
  }, []);

  const toggleAllVisible = useCallback(() => {
    if (allVisibleSelected) {
      setSelectedRowIds({});
    } else {
      const next: Record<string, boolean> = {};
      for (const r of filteredSortedRows) next[r.id] = true;
      setSelectedRowIds(next);
    }
    setBatchConfirmDelete(false);
  }, [allVisibleSelected, filteredSortedRows]);

  const toggleColumnVisibility = useCallback(
    (colKey: string) => {
      if (!activeTableId) return;
      onHiddenColsByTableChange((prev) => {
        const current = prev[activeTableId] ?? [];
        const next = current.includes(colKey)
          ? current.filter((k) => k !== colKey)
          : [...current, colKey];
        return { ...prev, [activeTableId]: next };
      });
    },
    [activeTableId, onHiddenColsByTableChange],
  );

  const handleOpenRow = useCallback(
    (rowId: string) => {
      if (activeTableId) {
        void openTableRowDetail(workspaceId, activeTableId, rowId);
      }
    },
    [activeTableId, openTableRowDetail, workspaceId],
  );

  const commitInlineCell = useCallback(
    async (
      row: ProjectTableRowView,
      col: ProjectTableColumn,
      rawVal: ProjectTableCellValue | null,
    ) => {
      if (!activeTableId) return;
      setViewError(null);
      try {
        const normalized = normalizeCellInput(col, rawVal);
        await patchTableRow(workspaceId, activeTableId, row.id, {
          cells: { [col.key]: normalized },
        });
      } catch (err) {
        setViewError(err instanceof Error ? err.message : String(err));
      }
    },
    [activeTableId, patchTableRow, workspaceId],
  );

  const commitInlineStatus = useCallback(
    async (row: ProjectTableRowView, nextStatusId: string) => {
      if (!activeTableId || nextStatusId === row.statusId) return;
      setViewError(null);
      try {
        await patchTableRow(workspaceId, activeTableId, row.id, { statusId: nextStatusId });
      } catch (err) {
        setViewError(err instanceof Error ? err.message : String(err));
      }
    },
    [activeTableId, patchTableRow, workspaceId],
  );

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

  async function handleBoardCreateRow(statusId: string, title: string) {
    if (!activeTableId) return;
    setViewError(null);
    try {
      await createTableRow(workspaceId, activeTableId, { title, statusId });
    } catch (err) {
      setViewError(err instanceof Error ? err.message : String(err));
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
      const targetIds = [...activeSelectedIds];
      const settled = await Promise.allSettled(
        targetIds.map((rowId) => patchTableRow(workspaceId, activeTableId, rowId, patch)),
      );
      const failedIds: string[] = [];
      let firstErrMsg = "";
      settled.forEach((outcome, idx) => {
        if (outcome.status === "rejected") {
          failedIds.push(targetIds[idx]!);
          if (!firstErrMsg) {
            firstErrMsg =
              outcome.reason instanceof Error
                ? outcome.reason.message
                : String(outcome.reason);
          }
        }
      });
      const succeededCount = targetIds.length - failedIds.length;
      if (failedIds.length === 0) {
        setSelectedRowIds({});
      } else {
        const nextSelected: Record<string, boolean> = {};
        for (const id of failedIds) nextSelected[id] = true;
        setSelectedRowIds(nextSelected);
        setViewError(
          `批量更新部分失败：成功 ${succeededCount} 条，失败 ${failedIds.length} 条${
            firstErrMsg ? `（${firstErrMsg}）` : ""
          }`,
        );
      }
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
      const targetIds = [...activeSelectedIds];
      const failedIds: string[] = [];
      let firstErrMsg = "";
      for (const rowId of targetIds) {
        try {
          await deleteTableRow(workspaceId, activeTableId, rowId);
        } catch (err) {
          failedIds.push(rowId);
          if (!firstErrMsg) {
            firstErrMsg = err instanceof Error ? err.message : String(err);
          }
        }
      }
      const succeededCount = targetIds.length - failedIds.length;
      if (failedIds.length === 0) {
        setSelectedRowIds({});
      } else {
        const nextSelected: Record<string, boolean> = {};
        for (const id of failedIds) nextSelected[id] = true;
        setSelectedRowIds(nextSelected);
        setViewError(
          `批量删除部分失败：成功 ${succeededCount} 条，失败 ${failedIds.length} 条${
            firstErrMsg ? `（${firstErrMsg}）` : ""
          }`,
        );
      }
    } finally {
      setBatchBusy(false);
    }
  }

  const modalRowIndex = useMemo(() => {
    if (!selectedRowId) return -1;
    return orderedVisualRows.findIndex((r) => r.id === selectedRowId);
  }, [selectedRowId, orderedVisualRows]);

  const hasActiveFilters = Boolean(
    searchQuery.trim() || statusFilter !== "all" || effectiveChipFilter || onlyActive,
  );

  return (
    <div className="flex h-full flex-col bg-[#FFFFFF]">
      <TableToolbar
        tables={tables}
        activeTableId={activeTableId}
        schema={schema}
        viewMode={viewMode}
        onViewModeChange={onViewModeChange}
        onlyActive={onlyActive}
        onOnlyActiveChange={onOnlyActiveChange}
        activeRowCount={activeRowCount}
        totalRowCount={selectedTableRows.length}
        filteredRowCount={filteredSortedRows.length}
        loadingTables={loadingTables}
        searchQuery={searchQuery}
        onSearchQueryChange={setSearchQuery}
        statusFilter={statusFilter}
        onStatusFilterChange={setStatusFilter}
        primaryChipCol={primaryChipCol}
        effectiveChipFilter={effectiveChipFilter}
        chipCounts={chipCounts}
        onChipFilterChange={setChipFilter}
        groupByMode={groupByMode}
        effectiveGroupBy={effectiveGroupBy}
        onGroupByModeChange={setGroupByMode}
        sortSpec={sortSpec}
        onSortSpecChange={setSortSpec}
        hiddenColSet={hiddenColSet}
        visibleCustomColCount={visibleCustomColumns.length}
        onToggleColumnVisibility={toggleColumnVisibility}
        onSelectTable={(tableId) => {
          setSelectedRowIds({});
          setChipFilter(null);
          setStatusFilter("all");
          setGroupByMode(DEFAULT_TABLE_GROUP_BY);
          setSortSpec(DEFAULT_TABLE_SORT_SPEC);
          setSearchQuery("");
          setNewRowDraft({ open: false, title: "" });
          setBatchConfirmDelete(false);
          setViewError(null);
          clearLastError();
          void selectTable(workspaceId, tableId);
        }}
        onOpenCreateTable={() => setSchemaModal({ open: true, mode: "create" })}
        onOpenEditSchema={() => setSchemaModal({ open: true, mode: "edit" })}
        onOpenNewRow={() => setNewRowDraft({ open: true, title: "" })}
        onRefresh={() => void refreshTables(workspaceId)}
        selectedCount={activeSelectedIds.length}
        batchBusy={batchBusy}
        batchConfirmDelete={batchConfirmDelete}
        onBatchConfirmDeleteChange={setBatchConfirmDelete}
        onBatchPatch={handleBatchPatch}
        onBatchDelete={handleBatchDelete}
        onClearSelection={() => {
          setSelectedRowIds({});
          setBatchConfirmDelete(false);
        }}
        newRowOpen={newRowDraft.open}
        newRowTitle={newRowDraft.title}
        creatingRow={creatingRow}
        onNewRowTitleChange={(title) => setNewRowDraft((prev) => ({ ...prev, title }))}
        onCancelNewRow={() => setNewRowDraft({ open: false, title: "" })}
        onSubmitNewRow={(e) => void handleCreateRowSubmit(e)}
      />

      {(viewError || storeLastError) && (
        <div
          role="alert"
          className="mx-6 mt-2.5 flex items-center justify-between rounded-xl bg-[#FFF0F1] px-3.5 py-2 text-xs text-[#D70015]"
        >
          <span>{viewError || storeLastError}</span>
          <button
            type="button"
            onClick={() => {
              setViewError(null);
              clearLastError();
            }}
            aria-label="关闭错误提示"
          >
            <X className="size-3.5" />
          </button>
        </div>
      )}

      {/* ── Main Body: Empty / Board View / Table View ── */}
      <div className="min-h-0 flex-1 overflow-auto">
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
        ) : viewMode === "board" && schema ? (
          <TableBoardView
            schema={schema}
            rows={filteredSortedRows}
            onlyActive={onlyActive}
            onOpenRow={handleOpenRow}
            onChangeStatus={commitInlineStatus}
            onCreateRowInStatus={handleBoardCreateRow}
          />
        ) : (
          <TableGridView
            activeTableId={activeTableId}
            schema={schema}
            groups={groups}
            orderedRows={orderedVisualRows}
            visibleCustomColumns={visibleCustomColumns}
            effectiveGroupBy={effectiveGroupBy}
            hasActiveFilters={hasActiveFilters}
            selectedRowIds={selectedRowIds}
            allVisibleSelected={allVisibleSelected}
            someVisibleSelected={someVisibleSelected}
            groupCollapseOverrides={groupCollapseOverrides}
            onToggleAllVisible={toggleAllVisible}
            onToggleRowSelection={toggleRowSelection}
            onToggleGroupCollapse={(overrideKey, nextCollapsed) =>
              onGroupCollapseOverridesChange((prev) => ({ ...prev, [overrideKey]: nextCollapsed }))
            }
            onOpenRow={handleOpenRow}
            onChangeStatus={commitInlineStatus}
            onCommitCell={commitInlineCell}
            onOpenEditSchema={() => setSchemaModal({ open: true, mode: "edit" })}
            onOpenNewRowInGroup={(group) =>
              setNewRowDraft({
                open: true,
                title: "",
                ...(effectiveGroupBy === "status"
                  ? { statusId: group.key }
                  : { groupColKey: effectiveGroupBy, groupKey: group.key }),
              })
            }
            onOpenBlackboard={onOpenBlackboard}
          />
        )}
      </div>

      {/* ── Screen 05b: Centered Left/Right Split Row Detail Modal (Radix Dialog) ── */}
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
        leaderBots={leaderBots}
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
