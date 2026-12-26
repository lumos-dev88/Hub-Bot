/**
 * Hub-Bot Web — Screen 05b: Centered Left/Right Split Row Detail Modal (HUB-19)
 *
 * Upgraded with Radix Dialog & Radix Select (zero native HTML select, zero green badges):
 *   - `22px` rounded pure-white modal (`min(1060px, 94vw)`, `max-h-[88vh]`, `--sh-modal`).
 *   - Clean single vertical left reading flow (Title → 4-col summary → Description → Linked Tasks → Blackboard Refs → Comments/Activity).
 *   - Right AI properties rail (`332px` `#F5F5F7/65`) with instant PATCH + Radix Select.
 */

import { useState } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import {
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Layers,
  Send,
  Trash2,
  X,
} from "lucide-react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type {
  PatchProjectTableRowInput,
  ProjectTableCellValue,
  ProjectTableColumn,
  ProjectTableRowDetailResult,
  UpsertProjectTableRowResult,
} from "./api";
import {
  findStatusIdBySemantic,
  findStatusOption,
  formatShortDateTime,
  normalizeCellInput,
  optionTonePillClass,
  optionToneTextClass,
  parseUrlOrRef,
  statusTonePillClass,
} from "./table-helpers";

const EMPTY_SELECT_SENTINEL = "__empty__";

export interface ProjectRowModalProps {
  open: boolean;
  detail: ProjectTableRowDetailResult | null;
  loading: boolean;
  rowIndex: number;
  totalRows: number;
  onClose: () => void;
  onPrevRow?: () => void;
  onNextRow?: () => void;
  onPatchRow: (patch: PatchProjectTableRowInput) => Promise<UpsertProjectTableRowResult | void>;
  onAddComment: (text: string) => Promise<void>;
  onDeleteRow: () => Promise<void>;
  onNavigateToBot?: (botId: string) => void;
  onOpenBlackboard?: () => void;
}

export function ProjectRowModal(props: ProjectRowModalProps) {
  if (!props.open || !props.detail) return null;
  return <ProjectRowModalBody key={props.detail.row.id} {...props} detail={props.detail} />;
}

function ProjectRowModalBody({
  open,
  detail,
  loading,
  rowIndex,
  totalRows,
  onClose,
  onPrevRow,
  onNextRow,
  onPatchRow,
  onAddComment,
  onDeleteRow,
  onNavigateToBot,
  onOpenBlackboard,
}: Omit<ProjectRowModalProps, "detail"> & { detail: ProjectTableRowDetailResult }) {
  const { table, row, linkedTasks } = detail;

  const [titleDraft, setTitleDraft] = useState(row.title);
  const [titleDirty, setTitleDirty] = useState(false);
  const [descDraft, setDescDraft] = useState(row.description ?? "");
  const [descDirty, setDescDirty] = useState(false);
  const [commentDraft, setCommentDraft] = useState("");
  const [rejectMode, setRejectMode] = useState(false);
  const [rejectNote, setRejectNote] = useState("");

  const [activityTab, setActivityTab] = useState<"comments" | "activity">("comments");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: "info" | "error"; text: string } | null>(null);

  const displayedTitle = titleDirty ? titleDraft : row.title;
  const displayedDesc = descDirty ? descDraft : (row.description ?? "");

  const statusOpt = findStatusOption(table, row.statusId);
  const doneStatusId = findStatusIdBySemantic(table, "done");
  const activeStatusId = findStatusIdBySemantic(table, "active");
  const taskTotal = row.linkedTasksSummary.total;
  const taskDone = row.linkedTasksSummary.completed;
  const taskPct = taskTotal > 0 ? Math.round((taskDone / taskTotal) * 100) : 0;
  const blackboardRefs = row.blackboardRefs ?? [];

  async function runPatch(label: string, patch: PatchProjectTableRowInput) {
    setBusyAction(label);
    setFeedback(null);
    try {
      await onPatchRow(patch);
    } catch (err) {
      setFeedback({
        tone: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleCommitTitle() {
    const clean = titleDraft.trim();
    if (!titleDirty) return;
    if (!clean || clean === row.title) {
      setTitleDraft(row.title);
      setTitleDirty(false);
      return;
    }
    await runPatch("title", { title: clean });
    setTitleDirty(false);
  }

  async function handleCommitDesc() {
    if (!descDirty) return;
    const clean = descDraft.trim();
    if (clean === (row.description ?? "").trim()) {
      setDescDirty(false);
      return;
    }
    await runPatch("desc", { description: clean || null });
    setDescDirty(false);
  }

  async function handleCellPatch(
    col: ProjectTableColumn,
    nextVal: ProjectTableCellValue | null,
  ) {
    const normalized = normalizeCellInput(col, nextVal);
    await runPatch(`cell:${col.key}`, {
      cells: { [col.key]: normalized },
    });
  }

  async function handleAcceptReview() {
    if (!doneStatusId) return;
    setBusyAction("accept");
    setFeedback(null);
    try {
      const res = await onPatchRow({ statusId: doneStatusId });
      const archivedCount = res?.archivedActionIds?.length ?? 0;
      setFeedback({
        tone: "info",
        text:
          archivedCount > 0
            ? `已通过验收并自动归档 ${archivedCount} 条待我处理审阅卡片`
            : "已通过验收并流转至已完成状态",
      });
    } catch (err) {
      setFeedback({
        tone: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleConfirmReject(e: React.FormEvent) {
    e.preventDefault();
    if (!activeStatusId) return;
    setBusyAction("reject");
    setFeedback(null);
    try {
      const note = rejectNote.trim();
      const reviewComment = note
        ? `【退回修改】${note}`
        : "【退回修改】请按评审意见继续调整后重新提审。";
      const res = await onPatchRow({ statusId: activeStatusId, reviewComment });
      setRejectNote("");
      setRejectMode(false);
      const archivedCount = res?.archivedActionIds?.length ?? 0;
      const wakeSuffix = res?.reviewWake?.dispatched
        ? `并自动唤醒 ${res.reviewWake.targetBotName || "负责人"}`
        : res?.reviewWake?.skippedReason
          ? `（未自动唤醒：${res.reviewWake.skippedReason}）`
          : "";
      const archiveSuffix =
        archivedCount > 0 ? `，已归档 ${archivedCount} 条待审阅` : "";
      setFeedback({
        tone: "info",
        text: `已退回修改、写入评审评论${wakeSuffix}${archiveSuffix}`,
      });
    } catch (err) {
      setFeedback({
        tone: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSubmitComment() {
    const text = commentDraft.trim();
    if (!text || busyAction === "comment") return;
    setBusyAction("comment");
    setFeedback(null);
    try {
      await onAddComment(text);
      setCommentDraft("");
    } catch (err) {
      setFeedback({
        tone: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleConfirmDelete() {
    setBusyAction("delete");
    try {
      await onDeleteRow();
    } catch (err) {
      setFeedback({
        tone: "error",
        text: err instanceof Error ? err.message : String(err),
      });
      setBusyAction(null);
    }
  }

  function renderPropertyControl(col: ProjectTableColumn) {
    const val = row.cells[col.key];

    if (col.type === "single_select") {
      const strVal = typeof val === "string" ? val : "";
      return (
        <Select
          value={strVal || EMPTY_SELECT_SENTINEL}
          onValueChange={(next) => {
            const resolved = next === EMPTY_SELECT_SENTINEL ? null : next;
            if ((resolved ?? "") !== strVal) {
              void handleCellPatch(col, resolved);
            }
          }}
        >
          <SelectTrigger
            aria-label={col.label}
            className="h-8 w-full border border-transparent bg-white px-2.5 text-xs text-[#1D1D1F] hover:border-[#D2D2D7] hover:bg-white"
          >
            <SelectValue placeholder="未设置" />
          </SelectTrigger>
          <SelectContent align="start">
            <SelectItem value={EMPTY_SELECT_SENTINEL} className="text-[#86868B]">
              未设置
            </SelectItem>
            {(col.options?.length ?? 0) > 0 && <SelectSeparator />}
            {(col.options ?? []).map((opt) => (
              <SelectItem key={opt.id} value={opt.id}>
                <span className={optionToneTextClass(opt.tone)}>{opt.label}</span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      );
    }

    if (col.type === "multi_select") {
      const selected = Array.isArray(val) ? val : [];
      const selectedSet = new Set(selected);
      const opts = col.options ?? [];
      if (opts.length > 0) {
        return (
          <div className="flex flex-wrap gap-1">
            {opts.map((opt) => {
              const active = selectedSet.has(opt.id);
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => {
                    const next = active
                      ? selected.filter((id) => id !== opt.id)
                      : [...selected, opt.id];
                    void handleCellPatch(col, next.length > 0 ? next : null);
                  }}
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition-colors ${
                    active
                      ? optionTonePillClass(opt.tone) + " ring-1 ring-[#0071E3]/30 font-medium"
                      : "bg-white text-[#86868B] hover:text-[#1D1D1F]"
                  }`}
                >
                  {active && <Check className="size-2.5 text-[#0071E3]" />}
                  <span>{opt.label}</span>
                </button>
              );
            })}
          </div>
        );
      }
      return (
        <InlinePropertyInput
          ariaLabel={col.label}
          initialValue={selected.join(", ")}
          placeholder="逗号分隔标签"
          onCommit={(text) => void handleCellPatch(col, text || null)}
        />
      );
    }

    if (col.type === "number") {
      return (
        <InlinePropertyInput
          ariaLabel={col.label}
          type="number"
          initialValue={typeof val === "number" ? String(val) : ""}
          placeholder="输入数字"
          mono
          onCommit={(text) => void handleCellPatch(col, text || null)}
        />
      );
    }

    if (col.type === "date") {
      const dateStr = typeof val === "string" ? val.slice(0, 10) : "";
      return (
        <div className="flex items-center gap-1">
          <input
            type="date"
            aria-label={col.label}
            value={dateStr}
            onChange={(e) => void handleCellPatch(col, e.target.value || null)}
            className="num h-8 flex-1 rounded-lg border border-transparent bg-white px-2 text-xs text-[#1D1D1F] outline-none hover:border-[#D2D2D7] focus:border-[#0071E3]"
          />
          {dateStr && (
            <button
              type="button"
              aria-label={`清空${col.label}`}
              onClick={() => void handleCellPatch(col, null)}
              className="p-1 text-[#86868B] hover:text-[#1D1D1F]"
            >
              <X className="size-3" />
            </button>
          )}
        </div>
      );
    }

    if (col.type === "url_or_ref") {
      const strVal = typeof val === "string" ? val : "";
      const parsed = parseUrlOrRef(strVal);
      return (
        <div className="space-y-1">
          <InlinePropertyInput
            ariaLabel={col.label}
            initialValue={strVal}
            placeholder="https://... 或 blackboard:key"
            mono
            onCommit={(text) => void handleCellPatch(col, text || null)}
          />
          {parsed?.kind === "blackboard" && (
            <button
              type="button"
              onClick={() => onOpenBlackboard?.()}
              className="inline-flex items-center gap-1 font-mono text-[11px] text-[#0066CC] hover:underline"
            >
              <span>{parsed.label}</span>
              <span>›</span>
            </button>
          )}
          {parsed?.kind === "external" && (
            <a
              href={parsed.href}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-mono text-[11px] text-[#0066CC] hover:underline"
            >
              <span className="truncate">{parsed.label}</span>
              <ExternalLink className="size-3 shrink-0" />
            </a>
          )}
        </div>
      );
    }

    return (
      <InlinePropertyInput
        ariaLabel={col.label}
        initialValue={typeof val === "string" ? val : ""}
        placeholder="未填写"
        onCommit={(text) => void handleCellPatch(col, text || null)}
      />
    );
  }

  return (
    <DialogPrimitive.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/30 backdrop-blur-sm data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content
          onEscapeKeyDown={(e) => {
            if (rejectMode) {
              e.preventDefault();
              setRejectMode(false);
            }
          }}
          className="fixed left-1/2 top-1/2 z-50 flex h-[min(780px,88vh)] w-[min(1060px,94vw)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-[22px] bg-white text-[#1D1D1F] shadow-[var(--sh-modal)] outline-none"
        >
          <DialogPrimitive.Title className="sr-only">
            {row.code} {row.title} 详情
          </DialogPrimitive.Title>
          <DialogPrimitive.Description className="sr-only">
            查看和编辑项目规划表记录详情、关联执行子单、多维属性与评审流转。
          </DialogPrimitive.Description>

          {/* Top Modal Header (48px on 8px grid) */}
          <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-[#EBEBF0] px-6">
            <div className="flex min-w-0 items-center gap-2 text-xs">
              <span className="truncate text-[#6E6E73]">{table.name}</span>
              <span className="text-[#D2D2D7]">/</span>
              <span className="num font-mono font-semibold text-[#1D1D1F]">{row.code}</span>
              <span
                className={`ml-1 inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium ${statusTonePillClass(
                  row.statusSemantic,
                  statusOpt?.tone,
                )}`}
              >
                {row.statusLabel}
              </span>
              {loading && <span className="text-[11px] text-[#86868B]">同步中…</span>}
            </div>

            <div className="flex shrink-0 items-center gap-2">
              {activeStatusId && row.statusSemantic !== "active" && (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => setRejectMode((v) => !v)}
                  className="h-8 rounded-full bg-[#E8E8ED] px-4 text-xs font-medium text-[#1D1D1F] transition-colors hover:bg-[#DEDEE3] disabled:opacity-40"
                >
                  退回修改
                </button>
              )}
              {doneStatusId && row.statusSemantic !== "done" && (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handleAcceptReview()}
                  className="h-8 rounded-full bg-[#0071E3] px-4 text-xs font-medium text-white transition-colors hover:bg-[#0077ED] disabled:opacity-40"
                >
                  {busyAction === "accept" ? "提交中…" : "通过验收"}
                </button>
              )}

              <div className="mx-1 h-4 w-px bg-[#EBEBF0]" />

              {totalRows > 1 && rowIndex >= 0 && (
                <div className="flex items-center gap-0.5">
                  <button
                    type="button"
                    aria-label="上一条记录"
                    disabled={!onPrevRow || rowIndex <= 0}
                    onClick={onPrevRow}
                    className="grid size-7 place-items-center rounded-full text-[#6E6E73] transition-colors hover:bg-[#F5F5F7] hover:text-[#1D1D1F] disabled:opacity-30"
                  >
                    <ChevronUp className="size-4" />
                  </button>
                  <button
                    type="button"
                    aria-label="下一条记录"
                    disabled={!onNextRow || rowIndex >= totalRows - 1}
                    onClick={onNextRow}
                    className="grid size-7 place-items-center rounded-full text-[#6E6E73] transition-colors hover:bg-[#F5F5F7] hover:text-[#1D1D1F] disabled:opacity-30"
                  >
                    <ChevronDown className="size-4" />
                  </button>
                  <span className="num px-1 text-[11px] text-[#86868B]">
                    {rowIndex + 1}/{totalRows}
                  </span>
                </div>
              )}

              {/* Pure Borderless Linear × (suzhe-ui iron rule) */}
              <DialogPrimitive.Close
                aria-label="关闭详情弹层"
                className="p-1 text-[#86868B] transition-colors hover:text-[#1D1D1F]"
              >
                <X className="size-4" />
              </DialogPrimitive.Close>
            </div>
          </header>

          {/* Optional Reject Feedback Inline Bar */}
          {rejectMode && (
            <form
              onSubmit={(e) => void handleConfirmReject(e)}
              className="flex items-center gap-2 border-b border-[#EBEBF0] bg-[#FFF4E5]/70 px-6 py-2"
            >
              <input
                autoFocus
                value={rejectNote}
                onChange={(e) => setRejectNote(e.target.value)}
                placeholder="输入退回修改意见（将自动同步写入该行评论）…"
                className="h-8 flex-1 rounded-lg border border-[#D2D2D7] bg-white px-3 text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:border-[#0071E3]"
              />
              <button
                type="button"
                onClick={() => setRejectMode(false)}
                className="h-8 rounded-full px-3 text-xs text-[#6E6E73] hover:text-[#1D1D1F]"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={busyAction === "reject"}
                className="h-8 rounded-full bg-[#B64400] px-4 text-xs font-medium text-white hover:opacity-90 disabled:opacity-40"
              >
                {busyAction === "reject" ? "退回中…" : "确认退回"}
              </button>
            </form>
          )}

          {feedback && (
            <div
              role="status"
              className={`flex items-center justify-between border-b border-[#EBEBF0] px-6 py-2 text-xs ${
                feedback.tone === "error"
                  ? "bg-[#FFF0F1] text-[#D70015]"
                  : "bg-[#EEF5FE] text-[#0066CC]"
              }`}
            >
              <span>{feedback.text}</span>
              <button type="button" onClick={() => setFeedback(null)} aria-label="关闭提示">
                <X className="size-3.5" />
              </button>
            </div>
          )}

          {/* Left / Right Split Content Body */}
          <div className="flex min-h-0 flex-1 flex-col md:flex-row">
            {/* Left Main Content Pane — Single Vertical Reading Flow */}
            <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-white">
              <div className="flex-1 overflow-y-auto px-6 py-5">
                {/* Inline Editable Title */}
                <input
                  aria-label="编辑记录标题"
                  value={displayedTitle}
                  onChange={(e) => {
                    setTitleDraft(e.target.value);
                    setTitleDirty(true);
                  }}
                  onBlur={() => void handleCommitTitle()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") e.currentTarget.blur();
                  }}
                  className="w-full rounded-lg px-1 py-0.5 text-[20px] font-semibold leading-snug tracking-normal text-[#1D1D1F] outline-none transition-colors hover:bg-[#F5F5F7]/60 focus:bg-[#F5F5F7]"
                />

                {/* 4-Column Core Summary Strip */}
                <div className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-4">
                  <div>
                    <div className="text-[11px] text-[#86868B]">状态</div>
                    <div className="mt-1">
                      <Select
                        value={row.statusId}
                        onValueChange={(nextId) => {
                          if (nextId && nextId !== row.statusId) {
                            void runPatch("status", { statusId: nextId });
                          }
                        }}
                      >
                        <SelectTrigger
                          aria-label="切换记录状态"
                          className={`h-7 w-auto rounded-full border-0 px-2.5 text-xs font-medium shadow-none ${statusTonePillClass(
                            row.statusSemantic,
                            statusOpt?.tone,
                          )}`}
                        >
                          <SelectValue>{row.statusLabel}</SelectValue>
                        </SelectTrigger>
                        <SelectContent align="start">
                          {table.statusOptions.map((opt) => (
                            <SelectItem key={opt.id} value={opt.id}>
                              <span
                                className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium ${statusTonePillClass(
                                  opt.semantic,
                                  opt.tone,
                                )}`}
                              >
                                {opt.label}
                              </span>
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>

                  <div>
                    <div className="text-[11px] text-[#86868B]">维护人</div>
                    <div className="mt-1.5 truncate text-[13px] font-medium text-[#1D1D1F]">
                      {row.ownerName || "未指定"}
                    </div>
                  </div>

                  <div>
                    <div className="text-[11px] text-[#86868B]">子单进度</div>
                    <div className="num mt-1.5 text-[13px] font-medium text-[#1D1D1F]">
                      {taskTotal > 0 ? `${taskDone}/${taskTotal} (${taskPct}%)` : "无关联子单"}
                    </div>
                  </div>

                  <div>
                    <div className="text-[11px] text-[#86868B]">最近更新</div>
                    <div className="num mt-1.5 text-[13px] text-[#424245]">
                      {formatShortDateTime(row.updatedAt)}
                    </div>
                  </div>
                </div>

                {/* Description / Acceptance Criteria Block */}
                <div className="mt-5 rounded-xl bg-[#F5F5F7] p-4">
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="text-xs font-medium text-[#6E6E73]">需求说明与验收标准</span>
                    {descDirty && (
                      <button
                        type="button"
                        onClick={() => void handleCommitDesc()}
                        className="rounded-full bg-[#0071E3] px-2.5 py-0.5 text-[11px] font-medium text-white hover:bg-[#0077ED]"
                      >
                        保存说明
                      </button>
                    )}
                  </div>
                  <textarea
                    rows={4}
                    aria-label="编辑需求说明与验收标准"
                    value={displayedDesc}
                    onChange={(e) => {
                      setDescDraft(e.target.value);
                      setDescDirty(true);
                    }}
                    onBlur={() => void handleCommitDesc()}
                    placeholder="填写背景、关键验收点或交付范围…"
                    className="w-full resize-none bg-transparent text-[13.5px] leading-relaxed tracking-normal text-[#1D1D1F] placeholder:text-[#86868B] outline-none"
                  />
                </div>

                {/* Linked Swarm Tasks Section (neutral completed styling — zero green!) */}
                <div className="mt-5">
                  <div className="flex items-center justify-between pb-2">
                    <span className="text-[13px] font-semibold text-[#1D1D1F]">关联执行子单</span>
                    <span className="num font-mono text-[11px] text-[#86868B]">
                      {taskDone}/{taskTotal} 已完成 · swarm-tasks
                    </span>
                  </div>
                  {linkedTasks.length === 0 ? (
                    <div className="border-t border-[#EBEBF0] py-3 text-xs text-[#86868B]">
                      暂无关联的底层执行子单（派发 `create_team_task` 时关联 `tableRef` 将自动汇总）。
                    </div>
                  ) : (
                    <div className="divide-y divide-[#EBEBF0] border-t border-b border-[#EBEBF0]">
                      {linkedTasks.map((task) => (
                        <button
                          key={task.id}
                          type="button"
                          onClick={() => {
                            onClose();
                            onNavigateToBot?.(task.assigneeBotId);
                          }}
                          className="group flex w-full items-center justify-between gap-3 py-3 text-left transition-colors hover:bg-[#F5F5F7]/70"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <CheckCircle2
                              className={`size-4 shrink-0 ${
                                task.status === "completed"
                                  ? "text-[#86868B]"
                                  : task.status === "blocked"
                                    ? "text-[#D70015]"
                                    : task.status === "review"
                                      ? "text-[#B64400]"
                                      : "text-[#0071E3]"
                              }`}
                            />
                            <span className="shrink-0 text-xs font-semibold text-[#1D1D1F]">
                              {task.assigneeBotName}
                            </span>
                            <span className="truncate text-xs text-[#424245]">{task.title}</span>
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            {task.worktree?.branch && (
                              <span
                                title={`隔离分支 ${task.worktree.branch} (${task.worktree.status})`}
                                className="inline-flex max-w-[168px] shrink-0 items-center gap-1 rounded-full bg-[#F5F5F7] px-2 py-0.5 font-mono text-[10px] text-[#424245]"
                              >
                                <span
                                  className={`size-1.5 shrink-0 rounded-full ${
                                    task.worktree.status === "active"
                                      ? "bg-[#0071E3]"
                                      : task.worktree.status === "merged"
                                        ? "bg-[#6E6E73]"
                                        : "bg-[#AEAEB2]"
                                  }`}
                                />
                                <span className="truncate">{task.worktree.branch}</span>
                              </span>
                            )}
                            <span
                              className={`rounded-full px-2 py-0.5 font-mono text-[10px] ${
                                task.status === "completed"
                                  ? "bg-[#E8E8ED] text-[#6E6E73]"
                                  : task.status === "blocked"
                                    ? "bg-[#FFF0F1] text-[#D70015]"
                                    : task.status === "review"
                                      ? "bg-[#FFF4E5] text-[#B64400]"
                                      : "bg-[#EEF5FE] text-[#0071E3]"
                              }`}
                            >
                              {task.status}
                            </span>
                            <ArrowUpRight className="size-3.5 text-[#86868B] opacity-0 transition-opacity group-hover:opacity-100" />
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {/* Blackboard Refs Section */}
                {blackboardRefs.length > 0 && (
                  <div className="mt-5">
                    <div className="pb-2 text-[13px] font-semibold text-[#1D1D1F]">黑板契约引用</div>
                    <div className="flex flex-wrap gap-2">
                      {blackboardRefs.map((refKey) => (
                        <button
                          key={refKey}
                          type="button"
                          onClick={() => onOpenBlackboard?.()}
                          className="inline-flex items-center gap-1.5 rounded-full bg-[#EEF5FE] px-3 py-1 font-mono text-xs text-[#0066CC] transition-colors hover:bg-[#DCEBFC]"
                        >
                          <Layers className="size-3" />
                          <span>{refKey}</span>
                          <span>›</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Bottom Comments / Activity Switcher */}
                <div className="mt-6">
                  <div className="flex items-center justify-between pb-3">
                    <div className="inline-flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setActivityTab("comments")}
                        className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                          activityTab === "comments"
                            ? "bg-[#EEF5FE] text-[#0071E3]"
                            : "text-[#6E6E73] hover:text-[#1D1D1F]"
                        }`}
                      >
                        评论 ({row.comments.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => setActivityTab("activity")}
                        className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                          activityTab === "activity"
                            ? "bg-[#EEF5FE] text-[#0071E3]"
                            : "text-[#6E6E73] hover:text-[#1D1D1F]"
                        }`}
                      >
                        流转与活动
                      </button>
                    </div>
                  </div>

                  {activityTab === "comments" ? (
                    row.comments.length === 0 ? (
                      <div className="py-2 text-xs text-[#86868B]">暂无留痕评论。</div>
                    ) : (
                      <div className="space-y-3">
                        {row.comments.map((c) => (
                          <div key={c.id} className="border-b border-[#EBEBF0] pb-3 last:border-b-0">
                            <div className="flex items-center justify-between gap-2 text-xs">
                              <span className="font-semibold text-[#1D1D1F]">{c.authorName}</span>
                              <span className="num text-[#86868B]">
                                {formatShortDateTime(c.createdAt)}
                              </span>
                            </div>
                            <div className="mt-1 whitespace-pre-wrap text-[13px] leading-relaxed text-[#424245]">
                              {c.text}
                            </div>
                          </div>
                        ))}
                      </div>
                    )
                  ) : (
                    <div className="space-y-2 text-xs text-[#6E6E73]">
                      <div className="flex items-center justify-between border-b border-[#EBEBF0] py-2">
                        <span>创建记录 {row.code}</span>
                        <span className="num text-[#86868B]">
                          {formatShortDateTime(row.createdAt)}
                        </span>
                      </div>
                      <div className="flex items-center justify-between border-b border-[#EBEBF0] py-2">
                        <span>
                          当前状态：{row.statusLabel}（{row.statusSemantic}）
                        </span>
                        <span className="num text-[#86868B]">
                          {formatShortDateTime(row.updatedAt)}
                        </span>
                      </div>
                      {linkedTasks.map((t) => (
                        <div
                          key={t.id}
                          className="flex items-center justify-between border-b border-[#EBEBF0] py-2 last:border-b-0"
                        >
                          <span className="truncate">
                            子单「{t.title}」由 {t.assigneeBotName} 处于 {t.status}
                          </span>
                          <span className="num shrink-0 text-[#86868B]">
                            {formatShortDateTime(t.updatedAt)}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Sticky Shadowless Comment Composer */}
              <div className="shrink-0 border-t border-[#EBEBF0] bg-white px-6 py-3">
                <div className="flex items-center gap-2 rounded-[14px] border border-transparent bg-[#F5F5F7] px-3 py-2 transition-[border-color,box-shadow] focus-within:border-[#0071E3] focus-within:shadow-[0_0_0_1px_#0071E3]">
                  <input
                    value={commentDraft}
                    onChange={(e) => setCommentDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey || !e.shiftKey) && e.key === "Enter") {
                        e.preventDefault();
                        void handleSubmitComment();
                      }
                    }}
                    placeholder="补充验收意见或 @L1…（Enter / ⌘Enter 发送）"
                    aria-label="输入行评论"
                    className="flex-1 bg-transparent text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none"
                  />
                  <button
                    type="button"
                    disabled={busyAction === "comment" || !commentDraft.trim()}
                    onClick={() => void handleSubmitComment()}
                    className="inline-flex h-7 items-center gap-1 rounded-full bg-[#E8E8ED] px-3 text-xs font-medium text-[#1D1D1F] transition-colors hover:bg-[#0071E3] hover:text-white disabled:opacity-40"
                  >
                    <Send className="size-3" />
                    <span>发送</span>
                  </button>
                </div>
              </div>
            </div>

            {/* Right AI Multi-Dimensional Properties Rail (320px on 8px grid) */}
            <aside className="flex w-full shrink-0 flex-col border-t border-[#EBEBF0] bg-[#F5F5F7]/65 md:w-[320px] md:border-t-0 md:border-l">
              <div className="flex-1 space-y-6 overflow-y-auto px-6 py-5">
                {/* Group 1: AI Dynamic Columns */}
                <div>
                  <div className="mb-3 flex items-center justify-between">
                    <span className="text-xs font-semibold text-[#1D1D1F]">AI 多维属性</span>
                    <span className="num font-mono text-[11px] text-[#86868B]">
                      Schema v{table.schemaVersion}
                    </span>
                  </div>

                  {table.columns.length === 0 ? (
                    <div className="text-xs text-[#86868B]">该表暂未定义 AI 自定义列。</div>
                  ) : (
                    <div className="space-y-3">
                      {table.columns.map((col) => (
                        <div key={col.key} className="grid grid-cols-[84px_1fr] items-start gap-2">
                          <span className="pt-1.5 text-xs text-[#6E6E73]">{col.label}</span>
                          <div className="min-w-0">{renderPropertyControl(col)}</div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Group 2: Execution & Verification Rollup */}
                <div className="border-t border-[#E8E8ED] pt-4">
                  <div className="mb-3 text-xs font-semibold text-[#1D1D1F]">执行与验收</div>
                  <div className="space-y-2.5 text-xs">
                    <div className="grid grid-cols-[84px_1fr] items-center gap-2">
                      <span className="text-[#6E6E73]">子单进度</span>
                      <div className="flex items-center gap-2">
                        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#E8E8ED]">
                          <div
                            className="h-full rounded-full bg-[#0071E3] transition-all"
                            style={{ width: `${taskPct}%` }}
                          />
                        </div>
                        <span className="num shrink-0 font-mono text-[11px] text-[#0066CC]">
                          {taskDone}/{taskTotal}
                        </span>
                      </div>
                    </div>
                    <div className="grid grid-cols-[84px_1fr] items-center gap-2">
                      <span className="text-[#6E6E73]">语义状态</span>
                      <span className="font-medium text-[#1D1D1F]">{row.statusLabel}</span>
                    </div>
                  </div>
                </div>

                {/* Group 3: Time & Sync */}
                <div className="border-t border-[#E8E8ED] pt-4">
                  <div className="mb-3 text-xs font-semibold text-[#1D1D1F]">时间与同步</div>
                  <div className="space-y-2 text-xs">
                    <div className="grid grid-cols-[84px_1fr] gap-2">
                      <span className="text-[#6E6E73]">创建</span>
                      <span className="num text-[#424245]">
                        {formatShortDateTime(row.createdAt)}
                      </span>
                    </div>
                    <div className="grid grid-cols-[84px_1fr] gap-2">
                      <span className="text-[#6E6E73]">更新</span>
                      <span className="num text-[#424245]">
                        {formatShortDateTime(row.updatedAt)}
                      </span>
                    </div>
                    <div className="grid grid-cols-[84px_1fr] gap-2">
                      <span className="text-[#6E6E73]">外部绑定</span>
                      {row.externalRef ? (
                        (() => {
                          const extLink = parseUrlOrRef(row.externalRef.url);
                          if (extLink?.kind === "external") {
                            return (
                              <a
                                href={extLink.href}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1 font-mono text-[#0066CC] hover:underline"
                              >
                                <span>
                                  {row.externalRef.provider}:{row.externalRef.id}
                                </span>
                                <ExternalLink className="size-3" />
                              </a>
                            );
                          }
                          return (
                            <span className="font-mono text-[#424245]">
                              {row.externalRef.provider}:{row.externalRef.id}
                            </span>
                          );
                        })()
                      ) : (
                        <span className="text-[#86868B]">未绑定（本地模式）</span>
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {/* Footer: Delete Row (2-step confirm) & Schema note */}
              <div className="flex items-center justify-between border-t border-[#E8E8ED] px-5 py-3 text-[11px] text-[#86868B]">
                <span>Schema 由 L1 架构师维护</span>
                {confirmDelete ? (
                  <span className="inline-flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={busyAction === "delete"}
                      onClick={() => void handleConfirmDelete()}
                      className="font-semibold text-[#D70015] hover:underline"
                    >
                      确认删除
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmDelete(false)}
                      className="text-[#6E6E73]"
                    >
                      取消
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(true)}
                    className="inline-flex items-center gap-1 text-[#86868B] hover:text-[#D70015]"
                  >
                    <Trash2 className="size-3" />
                    <span>删除行</span>
                  </button>
                )}
              </div>
            </aside>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

function InlinePropertyInput(props: {
  ariaLabel: string;
  initialValue: string;
  placeholder?: string;
  type?: "text" | "number";
  mono?: boolean;
  onCommit: (next: string) => void;
}) {
  const [value, setValue] = useState(props.initialValue);
  const [dirty, setDirty] = useState(false);

  const displayed = dirty ? value : props.initialValue;

  function commit() {
    if (!dirty) return;
    setDirty(false);
    if (value.trim() !== props.initialValue.trim()) {
      props.onCommit(value.trim());
    }
  }

  return (
    <input
      type={props.type ?? "text"}
      aria-label={props.ariaLabel}
      value={displayed}
      placeholder={props.placeholder}
      onChange={(e) => {
        setValue(e.target.value);
        setDirty(true);
      }}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.currentTarget.blur();
        } else if (e.key === "Escape") {
          setValue(props.initialValue);
          setDirty(false);
          e.currentTarget.blur();
        }
      }}
      className={`h-8 w-full rounded-lg border border-transparent bg-white px-2 text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none transition-colors hover:border-[#D2D2D7] focus:border-[#0071E3] focus:shadow-[0_0_0_1px_#0071E3] ${
        props.mono ? "num font-mono" : ""
      }`}
    />
  );
}
