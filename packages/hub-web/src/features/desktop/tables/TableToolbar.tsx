/**
 * Hub-Bot Web — Decluttered Multi-Table Toolbar (HUB-19)
 *
 * Apple `suzhe-ui` light-first design:
 *   - 48px frosted top bar: multi-table underlined tabs + segmented `表格/看板` + `仅看活跃` + `#0071E3` pill CTA
 *   - Single-row secondary bar: search + 3 frosted Radix Popovers (筛选 / 分组与排序 / 列与 Schema)
 *   - Non-overlapping context batch bar with Radix Select (zero native HTML select)
 */

import {
  ArrowDown,
  ArrowUp,
  Columns3,
  Filter,
  Kanban,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Table2,
  Trash2,
  X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type {
  ProjectTableCellValue,
  ProjectTableColumn,
  ProjectTableSchema,
  ProjectTableSummary,
} from "../api";
import type { TableChipFilter, TableSortSpec } from "../table-helpers";

export type ProjectTablesViewMode = "table" | "board";

export interface TableToolbarProps {
  tables: ProjectTableSummary[];
  activeTableId: string | null;
  schema: ProjectTableSchema | null;
  viewMode: ProjectTablesViewMode;
  onViewModeChange: (mode: ProjectTablesViewMode) => void;
  onlyActive: boolean;
  onOnlyActiveChange: (next: boolean) => void;
  activeRowCount: number;
  totalRowCount: number;
  filteredRowCount: number;
  loadingTables: boolean;
  searchQuery: string;
  onSearchQueryChange: (q: string) => void;
  statusFilter: string;
  onStatusFilterChange: (next: string) => void;
  primaryChipCol: ProjectTableColumn | null;
  effectiveChipFilter: TableChipFilter | null;
  chipCounts: Map<string, number>;
  onChipFilterChange: (next: TableChipFilter | null) => void;
  groupByMode: string;
  effectiveGroupBy: string;
  onGroupByModeChange: (next: string) => void;
  sortSpec: TableSortSpec;
  onSortSpecChange: (next: TableSortSpec) => void;
  hiddenColSet: ReadonlySet<string>;
  visibleCustomColCount: number;
  onToggleColumnVisibility: (colKey: string) => void;
  onSelectTable: (tableId: string) => void;
  onOpenCreateTable: () => void;
  onOpenEditSchema: () => void;
  onOpenNewRow: () => void;
  onRefresh: () => void;
  // Batch action bar
  selectedCount: number;
  batchBusy: boolean;
  batchConfirmDelete: boolean;
  onBatchConfirmDeleteChange: (v: boolean) => void;
  onBatchPatch: (patch: {
    statusId?: string;
    cells?: Record<string, ProjectTableCellValue | null>;
  }) => Promise<void>;
  onBatchDelete: () => Promise<void>;
  onClearSelection: () => void;
  // Inline new-row bar
  newRowOpen: boolean;
  newRowTitle: string;
  creatingRow: boolean;
  onNewRowTitleChange: (title: string) => void;
  onCancelNewRow: () => void;
  onSubmitNewRow: (e: React.FormEvent) => void;
}

export function TableToolbar({
  tables,
  activeTableId,
  schema,
  viewMode,
  onViewModeChange,
  onlyActive,
  onOnlyActiveChange,
  activeRowCount,
  totalRowCount,
  filteredRowCount,
  loadingTables,
  searchQuery,
  onSearchQueryChange,
  statusFilter,
  onStatusFilterChange,
  primaryChipCol,
  effectiveChipFilter,
  chipCounts,
  onChipFilterChange,
  groupByMode,
  effectiveGroupBy,
  onGroupByModeChange,
  sortSpec,
  onSortSpecChange,
  hiddenColSet,
  visibleCustomColCount,
  onToggleColumnVisibility,
  onSelectTable,
  onOpenCreateTable,
  onOpenEditSchema,
  onOpenNewRow,
  onRefresh,
  selectedCount,
  batchBusy,
  batchConfirmDelete,
  onBatchConfirmDeleteChange,
  onBatchPatch,
  onBatchDelete,
  onClearSelection,
  newRowOpen,
  newRowTitle,
  creatingRow,
  onNewRowTitleChange,
  onCancelNewRow,
  onSubmitNewRow,
}: TableToolbarProps) {
  const singleSelectCols = (schema?.columns ?? []).filter((c) => c.type === "single_select");
  const activeFilterCount =
    (statusFilter !== "all" ? 1 : 0) + (effectiveChipFilter !== null ? 1 : 0);

  return (
    <>
      {/* ── Row 1 (48px): Multi-Table Tabs + Segmented View Switch + Primary CTA ── */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-4 border-b border-[#EBEBF0] bg-white/95 px-6 backdrop-blur-xl">
        <div className="flex min-w-0 items-center gap-4">
          <h1 className="sr-only">项目规划</h1>

          <div
            className="-ml-2 flex min-w-0 items-center gap-1 overflow-x-auto"
            role="tablist"
            aria-label="项目规划多表切换"
          >
            {tables.map((summary) => {
              const active = summary.table.id === activeTableId;
              return (
                <button
                  key={summary.table.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => onSelectTable(summary.table.id)}
                  className={`relative flex h-12 shrink-0 items-center gap-1.5 px-2 text-[13.5px] transition-colors ${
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
              onClick={onOpenCreateTable}
              className="ml-1 inline-flex h-8 shrink-0 items-center gap-1 rounded-full px-2.5 text-xs text-[#6E6E73] transition-colors hover:bg-[#F5F5F7] hover:text-[#1D1D1F]"
            >
              <Plus className="size-3.5" />
              <span>新建表</span>
            </button>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {schema && (
            <>
              {/* Segmented Table / Board View Switch (.seg) */}
              <div
                role="group"
                aria-label="视图模式切换"
                className="inline-flex h-8 items-center rounded-full bg-[#E8E8ED] p-0.5 text-xs"
              >
                <button
                  type="button"
                  aria-pressed={viewMode === "table"}
                  onClick={() => onViewModeChange("table")}
                  className={`inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 transition-all ${
                    viewMode === "table"
                      ? "bg-white font-medium text-[#1D1D1F] shadow-[var(--sh-card)]"
                      : "text-[#6E6E73] hover:text-[#1D1D1F]"
                  }`}
                >
                  <Table2 className="size-3.5" />
                  <span>表格</span>
                </button>
                <button
                  type="button"
                  aria-pressed={viewMode === "board"}
                  onClick={() => onViewModeChange("board")}
                  className={`inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 transition-all ${
                    viewMode === "board"
                      ? "bg-white font-medium text-[#1D1D1F] shadow-[var(--sh-card)]"
                      : "text-[#6E6E73] hover:text-[#1D1D1F]"
                  }`}
                >
                  <Kanban className="size-3.5" />
                  <span>看板</span>
                </button>
              </div>

              {/* Active-Only Toggle Pill */}
              <button
                type="button"
                aria-pressed={onlyActive}
                onClick={() => onOnlyActiveChange(!onlyActive)}
                className={`num inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs transition-colors ${
                  onlyActive
                    ? "bg-[#EEF5FE] font-medium text-[#0066CC]"
                    : "bg-[#F5F5F7] text-[#6E6E73] hover:bg-[#EBEBF0] hover:text-[#1D1D1F]"
                }`}
              >
                <span>仅看活跃</span>
                <span className={onlyActive ? "text-[#0071E3]" : "text-[#86868B]"}>
                  {activeRowCount}
                </span>
              </button>

              {/* Primary Apple Blue Pill CTA */}
              <button
                type="button"
                onClick={onOpenNewRow}
                className="inline-flex h-8 items-center gap-1 rounded-full bg-[#0071E3] px-4 text-xs font-medium text-white transition-colors hover:bg-[#0077ED]"
              >
                <Plus className="size-3.5" />
                <span>新建行</span>
              </button>
            </>
          )}

          <button
            type="button"
            aria-label="刷新项目规划表"
            onClick={onRefresh}
            className="grid size-8 place-items-center rounded-full bg-[#F5F5F7] text-[#424245] transition-colors hover:bg-[#E8E8ED]"
          >
            <RefreshCw className={`size-3.5 ${loadingTables ? "animate-spin" : ""}`} />
          </button>
        </div>
      </header>

      {/* ── Row 2: Compact Search + 3 Frosted Popovers (筛选 / 分组与排序 / 列与 Schema) ── */}
      {schema && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#EBEBF0] px-6 py-2">
          <div className="flex items-center gap-3">
            <div className="relative w-60">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[#86868B]" />
              <input
                value={searchQuery}
                onChange={(e) => onSearchQueryChange(e.target.value)}
                placeholder="搜索编号、标题或属性"
                aria-label="搜索多维表格"
                className="h-7 w-full rounded-full border border-transparent bg-[#F5F5F7] pl-7 pr-6 text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none transition-colors focus:border-[#0071E3] focus:bg-white focus:shadow-[0_0_0_1px_#0071E3]"
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => onSearchQueryChange("")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-[#86868B] hover:text-[#1D1D1F]"
                >
                  <X className="size-3" />
                </button>
              )}
            </div>

            <span className="num text-xs text-[#86868B]">
              {filteredRowCount === totalRowCount
                ? `${totalRowCount} 条记录`
                : `显示 ${filteredRowCount} / ${totalRowCount} 条`}
            </span>

            {schema.ownerLeaderBotId ? (
              <Badge
                variant="secondary"
                title="归属该 L1 部门及下属可变更，跨部门只读"
                className="max-w-[180px] truncate text-[11px] font-medium"
              >
                归属 · {schema.ownerLeaderName || schema.ownerLeaderBotId}
              </Badge>
            ) : (
              <Badge
                variant="secondary"
                title="未绑定部门，所有 L1 可写；点「表设置」可指定归属 L1"
                className="text-[11px] font-medium"
              >
                公共表
              </Badge>
            )}
          </div>

          <div className="flex items-center gap-2">
            {/* Popover 1: 筛选 (Status + Primary Single-Select Chips) */}
            <Popover>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className={`num inline-flex h-7 items-center gap-1.5 rounded-full px-3 text-xs transition-colors ${
                    activeFilterCount > 0
                      ? "bg-[#EEF5FE] font-medium text-[#0066CC]"
                      : "bg-[#F5F5F7] text-[#424245] hover:bg-[#EBEBF0]"
                  }`}
                >
                  <Filter className="size-3" />
                  <span>筛选</span>
                  {activeFilterCount > 0 && (
                    <span className="rounded-full bg-[#0071E3] px-1.5 py-0.2 text-[10px] font-semibold text-white">
                      {activeFilterCount}
                    </span>
                  )}
                </button>
              </PopoverTrigger>
              <PopoverContent align="end" className="flex w-72 flex-col gap-3.5">
                <div>
                  <div className="mb-2 text-[11px] font-medium text-[#86868B]">按状态筛选</div>
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() => onStatusFilterChange("all")}
                      className={`h-6 rounded-full px-2.5 text-[11px] transition-colors ${
                        statusFilter === "all"
                          ? "bg-[#1D1D1F] font-medium text-white"
                          : "bg-[#F5F5F7] text-[#424245] hover:bg-[#E8E8ED]"
                      }`}
                    >
                      全部
                    </button>
                    {schema.statusOptions.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => onStatusFilterChange(opt.id)}
                        className={`h-6 rounded-full px-2.5 text-[11px] transition-colors ${
                          statusFilter === opt.id
                            ? "bg-[#1D1D1F] font-medium text-white"
                            : "bg-[#F5F5F7] text-[#424245] hover:bg-[#E8E8ED]"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {primaryChipCol && (primaryChipCol.options?.length ?? 0) > 0 && (
                  <div className="border-t border-[#EBEBF0] pt-3">
                    <div className="mb-2 text-[11px] font-medium text-[#86868B]">
                      按{primaryChipCol.label}筛选
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() => onChipFilterChange(null)}
                        className={`num h-6 rounded-full px-2.5 text-[11px] transition-colors ${
                          !effectiveChipFilter
                            ? "bg-[#1D1D1F] font-medium text-white"
                            : "bg-[#F5F5F7] text-[#424245] hover:bg-[#E8E8ED]"
                        }`}
                      >
                        全部 {totalRowCount}
                      </button>
                      {(primaryChipCol.options ?? []).map((opt) => {
                        const active = effectiveChipFilter?.value === opt.id;
                        const count = chipCounts.get(opt.id) ?? 0;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() =>
                              onChipFilterChange(
                                active ? null : { key: primaryChipCol.key, value: opt.id },
                              )
                            }
                            className={`num h-6 rounded-full px-2.5 text-[11px] transition-colors ${
                              active
                                ? "bg-[#1D1D1F] font-medium text-white"
                                : "bg-[#F5F5F7] text-[#424245] hover:bg-[#E8E8ED]"
                            }`}
                          >
                            {opt.label} {count}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {activeFilterCount > 0 && (
                  <div className="flex justify-end border-t border-[#EBEBF0] pt-2.5">
                    <button
                      type="button"
                      onClick={() => {
                        onStatusFilterChange("all");
                        onChipFilterChange(null);
                      }}
                      className="text-xs font-medium text-[#0066CC] hover:underline"
                    >
                      清除筛选
                    </button>
                  </div>
                )}
              </PopoverContent>
            </Popover>

            {/* Popover 2: 分组与排序 */}
            <Popover>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className="inline-flex h-7 items-center gap-1.5 rounded-full bg-[#F5F5F7] px-3 text-xs text-[#424245] transition-colors hover:bg-[#EBEBF0]"
                >
                  <SlidersHorizontal className="size-3" />
                  <span>{viewMode === "board" ? "排序" : "分组与排序"}</span>
                </button>
              </PopoverTrigger>
              <PopoverContent align="end" className="flex w-64 flex-col gap-3">
                {viewMode === "table" && (
                  <div>
                    <div className="mb-1.5 text-[11px] font-medium text-[#86868B]">分组依据</div>
                    <Select value={groupByMode} onValueChange={onGroupByModeChange}>
                      <SelectTrigger aria-label="分组方式" className="h-8 w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="default">默认分组</SelectItem>
                        <SelectItem value="status">按状态分组</SelectItem>
                        {singleSelectCols.map((c) => (
                          <SelectItem key={c.key} value={c.key}>
                            按 {c.label}
                          </SelectItem>
                        ))}
                        <SelectSeparator />
                        <SelectItem value="none">不分组</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                )}

                <div className={viewMode === "table" ? "border-t border-[#EBEBF0] pt-3" : ""}>
                  <div className="mb-1.5 text-[11px] font-medium text-[#86868B]">排序字段</div>
                  <div className="flex items-center gap-1.5">
                    <Select
                      value={sortSpec.key}
                      onValueChange={(nextKey) =>
                        onSortSpecChange({ ...sortSpec, key: nextKey })
                      }
                    >
                      <SelectTrigger aria-label="排序字段" className="h-8 flex-1">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="code">编号</SelectItem>
                        <SelectItem value="status">状态</SelectItem>
                        <SelectItem value="updatedAt">更新时间</SelectItem>
                        <SelectItem value="title">标题</SelectItem>
                        {schema.columns.length > 0 && <SelectSeparator />}
                        {schema.columns.map((c) => (
                          <SelectItem key={c.key} value={c.key}>
                            {c.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>

                    <button
                      type="button"
                      aria-label="切换升降序"
                      title={sortSpec.dir === "asc" ? "当前升序，点击切降序" : "当前降序，点击切升序"}
                      onClick={() =>
                        onSortSpecChange({
                          ...sortSpec,
                          dir: sortSpec.dir === "asc" ? "desc" : "asc",
                        })
                      }
                      className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-[#F5F5F7] px-2.5 text-xs text-[#424245] transition-colors hover:bg-[#EBEBF0]"
                    >
                      {sortSpec.dir === "asc" ? (
                        <>
                          <ArrowUp className="size-3" />
                          <span>升序</span>
                        </>
                      ) : (
                        <>
                          <ArrowDown className="size-3" />
                          <span>降序</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </PopoverContent>
            </Popover>

            {/* Popover 3: 列与 Schema */}
            <Popover>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className="num inline-flex h-7 items-center gap-1.5 rounded-full bg-[#F5F5F7] px-3 text-xs text-[#424245] transition-colors hover:bg-[#EBEBF0]"
                >
                  <Columns3 className="size-3" />
                  <span>
                    列 ({visibleCustomColCount}/{schema.columns.length})
                  </span>
                </button>
              </PopoverTrigger>
              <PopoverContent align="end" className="flex w-60 flex-col gap-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium text-[#86868B]">显示自定义列</span>
                  <span className="num font-mono text-[10.5px] text-[#86868B]">
                    Schema v{schema.schemaVersion}
                  </span>
                </div>

                {schema.columns.length === 0 ? (
                  <div className="py-2 text-xs text-[#86868B]">暂无自定义列</div>
                ) : (
                  <div className="flex max-h-52 flex-col gap-0.5 overflow-y-auto">
                    {schema.columns.map((c) => {
                      const autoHiddenByGroup =
                        viewMode === "table" &&
                        effectiveGroupBy !== "status" &&
                        effectiveGroupBy !== "none" &&
                        effectiveGroupBy === c.key;
                      const checked = !hiddenColSet.has(c.key) && !autoHiddenByGroup;
                      return (
                        <label
                          key={c.key}
                          className={`flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs ${
                            autoHiddenByGroup
                              ? "cursor-default text-[#86868B]"
                              : "cursor-pointer text-[#1D1D1F] hover:bg-[#F5F5F7]"
                          }`}
                        >
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate">{c.label}</span>
                            {autoHiddenByGroup && (
                              <span className="shrink-0 rounded bg-[#F5F5F7] px-1 py-0.2 text-[10px] text-[#86868B]">
                                已按此分组
                              </span>
                            )}
                          </div>
                          <Checkbox
                            checked={checked}
                            disabled={autoHiddenByGroup}
                            onCheckedChange={() => onToggleColumnVisibility(c.key)}
                          />
                        </label>
                      );
                    })}
                  </div>
                )}

                <div className="border-t border-[#EBEBF0] pt-2">
                  <button
                    type="button"
                    onClick={onOpenEditSchema}
                    className="flex w-full items-center justify-center gap-1 rounded-lg py-1.5 text-xs font-medium text-[#0066CC] transition-colors hover:bg-[#EEF5FE]"
                  >
                    <Plus className="size-3.5" />
                    <span>编辑 Schema / 添加列</span>
                  </button>
                </div>
              </PopoverContent>
            </Popover>
          </div>
        </div>
      )}

      {/* ── Non-Overlapping Context Batch Action Bar (Table Mode, Radix Select) ── */}
      {schema && viewMode === "table" && selectedCount > 0 && (
        <div
          role="region"
          aria-label="批量操作条"
          className="flex flex-wrap items-center justify-between gap-3 border-b border-[#DCEBFC] bg-[#EEF5FE] px-6 py-2 text-xs"
        >
          <div className="flex flex-wrap items-center gap-3">
            <span className="num font-semibold text-[#0071E3]">已选中 {selectedCount} 项</span>
            <span className="h-3.5 w-px bg-[#C7DFF9]" />

            <Select
              value=""
              disabled={batchBusy}
              onValueChange={(val) => {
                if (val) void onBatchPatch({ statusId: val });
              }}
            >
              <SelectTrigger
                aria-label="批量变更状态"
                className="h-7 w-auto min-w-[110px] rounded-full bg-white px-3 text-xs font-medium text-[#1D1D1F] hover:bg-white/90"
              >
                <SelectValue placeholder="变更状态…" />
              </SelectTrigger>
              <SelectContent>
                {schema.statusOptions.map((opt) => (
                  <SelectItem key={opt.id} value={opt.id}>
                    设为「{opt.label}」
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            {singleSelectCols.slice(0, 2).map((col) => (
              <Select
                key={col.key}
                value=""
                disabled={batchBusy}
                onValueChange={(raw) => {
                  if (raw) {
                    void onBatchPatch({
                      cells: { [col.key]: raw === "__clear__" ? null : raw },
                    });
                  }
                }}
              >
                <SelectTrigger
                  aria-label={`批量修改${col.label}`}
                  className="h-7 w-auto min-w-[116px] rounded-full bg-white px-3 text-xs font-medium text-[#1D1D1F] hover:bg-white/90"
                >
                  <SelectValue placeholder={`调整${col.label}…`} />
                </SelectTrigger>
                <SelectContent>
                  {(col.options ?? []).map((opt) => (
                    <SelectItem key={opt.id} value={opt.id}>
                      {opt.label}
                    </SelectItem>
                  ))}
                  <SelectSeparator />
                  <SelectItem value="__clear__" className="text-[#6E6E73]">
                    清空{col.label}
                  </SelectItem>
                </SelectContent>
              </Select>
            ))}

            {batchConfirmDelete ? (
              <span className="inline-flex items-center gap-2 rounded-full bg-[#FFF0F1] px-3 py-1">
                <button
                  type="button"
                  disabled={batchBusy}
                  onClick={() => void onBatchDelete()}
                  className="font-semibold text-[#D70015] hover:underline"
                >
                  确认删除 {selectedCount} 项
                </button>
                <button
                  type="button"
                  onClick={() => onBatchConfirmDeleteChange(false)}
                  className="text-[#6E6E73]"
                >
                  取消
                </button>
              </span>
            ) : (
              <button
                type="button"
                disabled={batchBusy}
                onClick={() => onBatchConfirmDeleteChange(true)}
                className="inline-flex items-center gap-1 font-medium text-[#D70015] hover:underline"
              >
                <Trash2 className="size-3.5" />
                <span>批量删除</span>
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={onClearSelection}
            className="font-medium text-[#0066CC] hover:underline"
          >
            取消选择
          </button>
        </div>
      )}

      {/* ── Inline New Row Creator Bar ── */}
      {schema && newRowOpen && (
        <form
          onSubmit={onSubmitNewRow}
          className="flex items-center gap-2 border-b border-[#EBEBF0] bg-[#F5F5F7]/70 px-6 py-2"
        >
          <Plus className="size-4 shrink-0 text-[#0071E3]" />
          <input
            autoFocus
            value={newRowTitle}
            onChange={(e) => onNewRowTitleChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") onCancelNewRow();
            }}
            placeholder="输入新记录标题，回车立即创建…"
            aria-label="新建多维表行标题"
            className="h-8 flex-1 rounded-lg border border-[#D2D2D7] bg-white px-3 text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:border-[#0071E3] focus:shadow-[0_0_0_1px_#0071E3]"
          />
          <button
            type="button"
            onClick={onCancelNewRow}
            className="h-8 rounded-full px-3 text-xs text-[#6E6E73] hover:text-[#1D1D1F]"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={creatingRow || !newRowTitle.trim()}
            className="h-8 rounded-full bg-[#0071E3] px-4 text-xs font-medium text-white hover:bg-[#0077ED] disabled:opacity-40"
          >
            {creatingRow ? "创建中…" : "创建"}
          </button>
        </form>
      )}
    </>
  );
}
