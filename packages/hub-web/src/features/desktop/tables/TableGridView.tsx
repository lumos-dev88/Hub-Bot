/**
 * Hub-Bot Web — TanStack Table v8 Grouped Data Grid View (HUB-19)
 *
 * Strictly Apple `suzhe-ui` flat list layout:
 *   - Radix Checkbox for row & select-all selection (indeterminate supported)
 *   - Deduplicated display titles (`formatRowDisplayTitle`)
 *   - Radix `TableStatusCell` & `TableDynamicCell` inline editing (zero native select elements)
 *   - Auto-collapses 100%-done groups by default (`isGroupFullyDone`) unless user toggles
 */

import { Fragment, useMemo } from "react";
import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
} from "@tanstack/react-table";
import { CheckCircle2, ChevronDown, ChevronRight, Circle, Plus } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import type {
  ProjectTableCellValue,
  ProjectTableColumn,
  ProjectTableRowView,
  ProjectTableSchema,
} from "../api";
import {
  formatRowDisplayTitle,
  isGroupFullyDone,
  type ComputedTableGroup,
} from "../table-helpers";
import { TableDynamicCell, TableStatusCell } from "./TableCellEditors";

export interface TableGridViewProps {
  activeTableId: string | null;
  schema: ProjectTableSchema | null;
  groups: ComputedTableGroup[];
  orderedRows: ProjectTableRowView[];
  visibleCustomColumns: ProjectTableColumn[];
  effectiveGroupBy: string;
  hasActiveFilters: boolean;
  selectedRowIds: Record<string, boolean>;
  allVisibleSelected: boolean;
  someVisibleSelected: boolean;
  groupCollapseOverrides: Record<string, boolean>;
  onToggleAllVisible: () => void;
  onToggleRowSelection: (rowId: string) => void;
  onToggleGroupCollapse: (overrideKey: string, nextCollapsed: boolean) => void;
  onOpenRow: (rowId: string) => void;
  onChangeStatus: (row: ProjectTableRowView, nextStatusId: string) => Promise<void>;
  onCommitCell: (
    row: ProjectTableRowView,
    col: ProjectTableColumn,
    nextVal: ProjectTableCellValue | null,
  ) => Promise<void>;
  onOpenEditSchema: () => void;
  onOpenNewRowInGroup: (group: ComputedTableGroup) => void;
  onOpenBlackboard?: () => void;
}

export function TableGridView({
  activeTableId,
  schema,
  groups,
  orderedRows,
  visibleCustomColumns,
  effectiveGroupBy,
  hasActiveFilters,
  selectedRowIds,
  allVisibleSelected,
  someVisibleSelected,
  groupCollapseOverrides,
  onToggleAllVisible,
  onToggleRowSelection,
  onToggleGroupCollapse,
  onOpenRow,
  onChangeStatus,
  onCommitCell,
  onOpenEditSchema,
  onOpenNewRowInGroup,
  onOpenBlackboard,
}: TableGridViewProps) {
  const columns = useMemo<ColumnDef<ProjectTableRowView>[]>(() => {
    const coreCols: ColumnDef<ProjectTableRowView>[] = [
      {
        id: "select",
        size: 36,
        header: () => (
          <Checkbox
            aria-label="全选当前列表行"
            checked={allVisibleSelected ? true : someVisibleSelected ? "indeterminate" : false}
            onCheckedChange={onToggleAllVisible}
          />
        ),
        cell: ({ row }) => {
          const item = row.original;
          return (
            <div onClick={(e) => e.stopPropagation()} className="flex items-center">
              <Checkbox
                aria-label={`选择 ${item.code}`}
                checked={Boolean(selectedRowIds[item.id])}
                onCheckedChange={() => onToggleRowSelection(item.id)}
              />
            </div>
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
          const displayTitle = formatRowDisplayTitle(item.code, item.title);
          return (
            <button
              type="button"
              onClick={() => onOpenRow(item.id)}
              className="flex w-full min-w-[200px] max-w-[520px] items-center gap-2 text-left"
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
                className={`truncate text-[13px] font-medium tracking-normal ${
                  isDone ? "text-[#86868B]" : "text-[#1D1D1F] hover:text-[#0071E3]"
                }`}
              >
                {displayTitle}
              </span>
            </button>
          );
        },
      },
      {
        id: "status",
        header: () => <span className="whitespace-nowrap">状态</span>,
        cell: ({ row }) =>
          schema ? (
            <TableStatusCell
              row={row.original}
              schema={schema}
              onChangeStatus={onChangeStatus}
              compact
            />
          ) : null,
      },
      {
        id: "linkedTasks",
        header: () => <span className="whitespace-nowrap">关联子单</span>,
        cell: ({ row }) => {
          const item = row.original;
          const isDone = item.statusSemantic === "done";
          const s = item.linkedTasksSummary;
          if (s.total === 0) return <span className="text-xs text-[#AEAEB2]">—</span>;
          const suffix =
            s.completed === s.total
              ? "完成"
              : s.inProgress > 0 || s.review > 0
                ? "执行中"
                : "待派单";
          return (
            <span
              className={`num whitespace-nowrap text-xs ${isDone ? "text-[#AEAEB2]" : "text-[#6E6E73]"}`}
            >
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
            <span
              className={`block max-w-[96px] truncate whitespace-nowrap text-xs ${
                isDone ? "text-[#AEAEB2]" : "text-[#6E6E73]"
              }`}
            >
              {item.ownerName || "—"}
            </span>
          );
        },
      },
    ];

    const dynamicCols: ColumnDef<ProjectTableRowView>[] = visibleCustomColumns.map((col) => ({
      id: `col:${col.key}`,
      header: () => <span className="whitespace-nowrap">{col.label}</span>,
      cell: ({ row }) => (
        <TableDynamicCell
          row={row.original}
          col={col}
          onCommitCell={onCommitCell}
          onOpenBlackboard={onOpenBlackboard}
        />
      ),
    }));

    const trailingCol: ColumnDef<ProjectTableRowView> = {
      id: "add-col",
      size: 36,
      header: () => (
        <button
          type="button"
          title="管理或添加 AI 自定义列"
          aria-label="添加列"
          onClick={onOpenEditSchema}
          className="grid size-6 place-items-center rounded-md border border-[#E8E8ED] bg-white text-[#6E6E73] transition-colors hover:border-[#0071E3] hover:text-[#0071E3]"
        >
          <Plus className="size-3.5" />
        </button>
      ),
      cell: ({ row }) => (
        <button
          type="button"
          aria-label={`打开 ${row.original.code} 详情`}
          onClick={() => onOpenRow(row.original.id)}
          className="grid size-6 place-items-center text-[#C7C7CC] transition-colors group-hover:text-[#6E6E73]"
        >
          <ChevronRight className="size-3.5" />
        </button>
      ),
    };

    return [...coreCols, ...dynamicCols, trailingCol];
  }, [
    allVisibleSelected,
    someVisibleSelected,
    selectedRowIds,
    schema,
    visibleCustomColumns,
    onToggleAllVisible,
    onToggleRowSelection,
    onOpenRow,
    onChangeStatus,
    onCommitCell,
    onOpenBlackboard,
    onOpenEditSchema,
  ]);

  // eslint-disable-next-line react-hooks/incompatible-library
  const table = useReactTable({
    data: orderedRows,
    columns,
    getCoreRowModel: getCoreRowModel(),
    getRowId: (row) => row.id,
  });

  const tableRows = table.getRowModel().rows;
  const tableRowById = useMemo(
    () => new Map(tableRows.map((r) => [r.original.id, r])),
    [tableRows],
  );

  const totalColSpan = columns.length;

  return (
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
        {orderedRows.length === 0 ? (
          <tr>
            <td colSpan={totalColSpan} className="px-6 py-14 text-center text-xs text-[#86868B]">
              {hasActiveFilters
                ? "没有匹配当前筛选条件的记录。"
                : "当前表格暂无记录行，点击右上角「+ 新建行」开始规划。"}
            </td>
          </tr>
        ) : (
          groups.map((group) => {
            const showGroupHeader = effectiveGroupBy !== "none";
            const fullyDone = isGroupFullyDone(group);
            const overrideKey = `${activeTableId ?? ""}:${group.key}`;
            const collapsed =
              groupCollapseOverrides[overrideKey] !== undefined
                ? groupCollapseOverrides[overrideKey]
                : showGroupHeader && fullyDone;
            const pct = group.total > 0 ? Math.round((group.doneCount / group.total) * 100) : 0;

            return (
              <Fragment key={group.key}>
                {showGroupHeader && (
                  <tr className="h-10 border-b border-[#EBEBF0] bg-[#FAFAFC]">
                    <td colSpan={totalColSpan} className="px-6">
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            aria-label={
                              collapsed ? `展开分组 ${group.label}` : `折叠分组 ${group.label}`
                            }
                            onClick={() => onToggleGroupCollapse(overrideKey, !collapsed)}
                            className="-ml-1 grid size-5 place-items-center rounded text-[#6E6E73] hover:bg-black/[.05]"
                          >
                            {collapsed ? (
                              <ChevronRight className="size-3.5" />
                            ) : (
                              <ChevronDown className="size-3.5" />
                            )}
                          </button>
                          <span
                            className={`text-[13px] font-semibold ${
                              fullyDone ? "text-[#6E6E73]" : "text-[#1D1D1F]"
                            }`}
                          >
                            {group.label}
                          </span>
                          <span className="num text-xs text-[#86868B]">{group.total}</span>
                          <div className="ml-1 flex items-center gap-2">
                            <div className="h-1 w-16 overflow-hidden rounded-full bg-[#E8E8ED]">
                              <div
                                className={`h-full rounded-full ${
                                  fullyDone ? "bg-[#C7C7CC]" : "bg-[#0071E3]"
                                }`}
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                            <span
                              className={`num text-[11px] ${
                                fullyDone ? "text-[#AEAEB2]" : "text-[#0066CC]"
                              }`}
                            >
                              {group.doneCount}/{group.total} 完成
                            </span>
                          </div>
                        </div>

                        {fullyDone ? (
                          <span className="text-[11px] text-[#AEAEB2]">已收官</span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => onOpenNewRowInGroup(group)}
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
                        onClick={() => onOpenRow(item.id)}
                        className={`group h-11 cursor-pointer border-b border-[#EBEBF0] transition-colors ${
                          isChecked
                            ? "bg-[#EEF5FE]/65"
                            : isDone
                              ? "bg-white hover:bg-[#F5F5F7]/60"
                              : "bg-white hover:bg-[#F5F5F7]/75"
                        }`}
                      >
                        {tableRow.getVisibleCells().map((cell) => (
                          <td key={cell.id} className="px-3 first:pl-6 last:pr-6">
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
  );
}
