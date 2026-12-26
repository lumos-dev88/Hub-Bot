/**
 * Hub-Bot Web — Lightweight Apple Status Kanban Board View (HUB-19)
 *
 * Strictly follows `suzhe-ui`:
 *   - `#F5F5F7` column tracks on `#FFFFFF` stage (no outer shadow)
 *   - `#FFFFFF` rounded-[12px] cards with `--sh-card` light shadow
 *   - Top-right quick status Radix Select (`TableStatusCell`) + bottom inline `+ 新建`
 */

import { useState } from "react";
import { CheckCircle2, MessageSquare, Plus } from "lucide-react";
import type { ProjectTableColumn, ProjectTableRowView, ProjectTableSchema } from "../api";
import {
  formatRowDisplayTitle,
  getSelectOption,
  optionTonePillClass,
  statusTonePillClass,
} from "../table-helpers";
import { TableStatusCell } from "./TableCellEditors";

export interface TableBoardViewProps {
  schema: ProjectTableSchema;
  rows: ProjectTableRowView[];
  onlyActive?: boolean;
  onOpenRow: (rowId: string) => void;
  onChangeStatus: (row: ProjectTableRowView, nextStatusId: string) => Promise<void>;
  onCreateRowInStatus: (statusId: string, title: string) => Promise<void>;
}

function pickCardBadgeColumns(schema: ProjectTableSchema): {
  priorityCol: ProjectTableColumn | null;
  secondaryCol: ProjectTableColumn | null;
} {
  const singleCols = schema.columns.filter((c) => c.type === "single_select");
  const priorityCol =
    singleCols.find((c) => /priority|prio|severity|risk/i.test(c.key) || /优先|级别/.test(c.label)) ??
    null;
  const secondaryCol =
    singleCols.find((c) => c.key !== priorityCol?.key) ?? null;
  return { priorityCol, secondaryCol };
}

export function TableBoardView({
  schema,
  rows,
  onlyActive = false,
  onOpenRow,
  onChangeStatus,
  onCreateRowInStatus,
}: TableBoardViewProps) {
  const [creatingInStatus, setCreatingInStatus] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const { priorityCol, secondaryCol } = pickCardBadgeColumns(schema);

  const rowsByStatus = new Map<string, ProjectTableRowView[]>();
  for (const opt of schema.statusOptions) {
    rowsByStatus.set(opt.id, []);
  }
  for (const row of rows) {
    const bucket = rowsByStatus.get(row.statusId);
    if (bucket) bucket.push(row);
  }

  const visibleColumns = schema.statusOptions.filter((opt) => {
    if (onlyActive && opt.semantic === "done" && (rowsByStatus.get(opt.id)?.length ?? 0) === 0) {
      return false;
    }
    return true;
  });

  async function handleQuickCreate(e: React.FormEvent, statusId: string) {
    e.preventDefault();
    const clean = draftTitle.trim();
    if (!clean || submitting) return;
    setSubmitting(true);
    try {
      await onCreateRowInStatus(statusId, clean);
      setDraftTitle("");
      setCreatingInStatus(null);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="flex h-full gap-4 overflow-x-auto bg-[#FFFFFF] px-6 py-5">
      {visibleColumns.map((statusOpt) => {
        const colRows = rowsByStatus.get(statusOpt.id) ?? [];
        const isDoneCol = statusOpt.semantic === "done";
        const isCreatingHere = creatingInStatus === statusOpt.id;

        return (
          <section
            key={statusOpt.id}
            aria-label={`${statusOpt.label} 列`}
            className="flex w-[300px] shrink-0 flex-col rounded-[16px] bg-[#F5F5F7] p-3"
          >
            {/* Column Header */}
            <div className="mb-3 flex items-center justify-between px-1">
              <div className="flex items-center gap-2">
                <span
                  className={`inline-flex rounded-full px-2.5 py-0.5 text-[11px] font-medium ${statusTonePillClass(
                    statusOpt.semantic,
                    statusOpt.tone,
                  )}`}
                >
                  {statusOpt.label}
                </span>
                <span className="num text-xs font-medium text-[#86868B]">{colRows.length}</span>
              </div>
              <button
                type="button"
                aria-label={`在「${statusOpt.label}」列新建`}
                onClick={() => {
                  setCreatingInStatus(statusOpt.id);
                  setDraftTitle("");
                }}
                className="grid size-6 place-items-center rounded-full text-[#86868B] transition-colors hover:bg-black/[.06] hover:text-[#1D1D1F]"
              >
                <Plus className="size-3.5" />
              </button>
            </div>

            {/* Cards List */}
            <div className="flex-1 space-y-2.5 overflow-y-auto pr-0.5">
              {colRows.length === 0 && !isCreatingHere ? (
                <div className="rounded-[12px] border border-dashed border-[#D2D2D7] px-3 py-6 text-center text-xs text-[#86868B]">
                  暂无记录
                </div>
              ) : (
                colRows.map((item) => {
                  const isDone = item.statusSemantic === "done" || isDoneCol;
                  const displayTitle = formatRowDisplayTitle(item.code, item.title);
                  const priorityOpt =
                    priorityCol && typeof item.cells[priorityCol.key] === "string"
                      ? getSelectOption(priorityCol, item.cells[priorityCol.key] as string)
                      : undefined;
                  const secondaryOpt =
                    secondaryCol && typeof item.cells[secondaryCol.key] === "string"
                      ? getSelectOption(secondaryCol, item.cells[secondaryCol.key] as string)
                      : undefined;

                  return (
                    <article
                      key={item.id}
                      onClick={() => onOpenRow(item.id)}
                      className="group cursor-pointer rounded-[12px] bg-white p-3.5 shadow-[var(--sh-card)] transition-shadow hover:shadow-[var(--sh-card-hover)]"
                    >
                      {/* Top Meta Row: Code + Priority Pill + Quick Status Select */}
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          {isDone && <CheckCircle2 className="size-3.5 shrink-0 text-[#AEAEB2]" />}
                          <span
                            className={`num font-mono text-[11px] ${
                              isDone ? "text-[#AEAEB2]" : "text-[#6E6E73]"
                            }`}
                          >
                            {item.code}
                          </span>
                          {priorityOpt && (
                            <span
                              className={`rounded-full px-1.5 py-0.2 text-[10px] font-medium ${optionTonePillClass(
                                priorityOpt.tone,
                                isDone,
                              )}`}
                            >
                              {priorityOpt.label}
                            </span>
                          )}
                        </div>

                        <div className="shrink-0 opacity-85 transition-opacity group-hover:opacity-100">
                          <TableStatusCell
                            row={item}
                            schema={schema}
                            onChangeStatus={onChangeStatus}
                            compact
                          />
                        </div>
                      </div>

                      {/* Display Title (deduplicated from code) */}
                      <h3
                        className={`mt-2 line-clamp-2 text-[13.5px] font-medium leading-snug tracking-normal ${
                          isDone ? "text-[#86868B]" : "text-[#1D1D1F] group-hover:text-[#0071E3]"
                        }`}
                      >
                        {displayTitle}
                      </h3>

                      {/* Secondary Attribute Chip */}
                      {secondaryOpt && (
                        <div className="mt-2">
                          <span
                            className={`inline-flex rounded-md px-1.5 py-0.5 text-[11px] ${optionTonePillClass(
                              secondaryOpt.tone,
                              isDone,
                            )}`}
                          >
                            {secondaryOpt.label}
                          </span>
                        </div>
                      )}

                      {/* Footer Meta: Linked Tasks + Comments + Owner */}
                      <div className="mt-3 flex items-center justify-between gap-2 text-[11px] text-[#86868B]">
                        <div className="flex items-center gap-2.5">
                          {item.linkedTasksSummary.total > 0 && (
                            <span className="num">
                              子单 {item.linkedTasksSummary.completed}/
                              {item.linkedTasksSummary.total}
                            </span>
                          )}
                          {item.comments.length > 0 && (
                            <span className="num inline-flex items-center gap-0.5">
                              <MessageSquare className="size-3" />
                              {item.comments.length}
                            </span>
                          )}
                        </div>
                        <span className="max-w-[96px] truncate">
                          {item.ownerName || "未指定"}
                        </span>
                      </div>
                    </article>
                  );
                })
              )}
            </div>

            {/* Column Footer: Inline Quick Create */}
            <div className="mt-2.5">
              {isCreatingHere ? (
                <form
                  onSubmit={(e) => void handleQuickCreate(e, statusOpt.id)}
                  className="space-y-2 rounded-[12px] bg-white p-2.5 shadow-[var(--sh-card)]"
                >
                  <input
                    autoFocus
                    value={draftTitle}
                    onChange={(e) => setDraftTitle(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        setCreatingInStatus(null);
                        setDraftTitle("");
                      }
                    }}
                    placeholder={`在「${statusOpt.label}」下输入标题…`}
                    aria-label={`在 ${statusOpt.label} 新建行标题`}
                    className="h-8 w-full rounded-lg border border-[#D2D2D7] bg-white px-2.5 text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:border-[#0071E3]"
                  />
                  <div className="flex items-center justify-end gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setCreatingInStatus(null);
                        setDraftTitle("");
                      }}
                      className="h-7 rounded-full px-2.5 text-[11px] text-[#6E6E73] hover:text-[#1D1D1F]"
                    >
                      取消
                    </button>
                    <button
                      type="submit"
                      disabled={submitting || !draftTitle.trim()}
                      className="h-7 rounded-full bg-[#0071E3] px-3 text-[11px] font-medium text-white hover:bg-[#0077ED] disabled:opacity-40"
                    >
                      {submitting ? "创建中…" : "创建"}
                    </button>
                  </div>
                </form>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setCreatingInStatus(statusOpt.id);
                    setDraftTitle("");
                  }}
                  className="flex h-8 w-full items-center gap-1.5 rounded-[10px] px-2 text-xs text-[#6E6E73] transition-colors hover:bg-black/[.04] hover:text-[#1D1D1F]"
                >
                  <Plus className="size-3.5" />
                  <span>新建</span>
                </button>
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
}
