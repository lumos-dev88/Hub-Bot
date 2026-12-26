/**
 * Hub-Bot Web — Screen 02 & Screen 02b: Pending My Action (Gmail Flat List + Single-Column Detail)
 *
 * Strictly follows `hub-bot-desktop-ui` & `contract/desktop-ui-v1`:
 *   - Screen 02: Pure flat 48px Gmail rows on `#FFFFFF` with `1px #EBEBF0` bottom borders (zero nested cards).
 *   - Screen 02b: Full-width single-column detail view (`max-w-[740px]`, zero split pane), plain-text body,
 *     and `#F5F5F7` shadowless inline reply composer (`2px #0071E3` border on focus, `pb-4` = 16px bottom margin).
 */

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Clock,
  Inbox,
  Mail,
  MailOpen,
  RefreshCw,
  Search,
  Send,
  Star,
  Trash2,
  X,
} from "lucide-react";
import type { ActionItemCategory, ActionItemRecord } from "./api";
import { computeSnoozePresetIso, type SnoozePreset } from "./helpers";
import { useDesktopStore, type ActionFilterTab } from "./useDesktopStore";

const SNOOZE_OPTIONS: Array<{ id: SnoozePreset; label: string }> = [
  { id: "1h", label: "1 小时后" },
  { id: "tonight_18", label: "今晚 18:00" },
  { id: "tomorrow_9", label: "明早 09:00" },
];

const CATEGORY_META: Record<
  ActionItemCategory,
  { label: string; className: string }
> = {
  decision: { label: "待拍板", className: "bg-[#FFF4E5] text-[#B64400]" },
  review: { label: "待审阅", className: "bg-[#EEF5FE] text-[#0071E3]" },
  notice: { label: "知会", className: "bg-[#F5F5F7] text-[#6E6E73]" },
};

function formatActionTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const isSameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (isSameDay) {
    return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  }
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${mm}/${dd}`;
}

function formatFullDateTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}/${dd} ${hh}:${mi}`;
}

function formatTierBadge(tier: ActionItemRecord["fromTier"]): string {
  if (tier === "leader") return "L1 领导人";
  if (tier === "lead") return "L2 负责人";
  if (tier === "worker") return "L3 员工";
  return "本人";
}

function singleLineExcerpt(body: string): string {
  return body.replace(/\s+/g, " ").trim();
}

export interface ActionTableNavigationTarget {
  workspaceId?: string;
  tableId: string;
  rowId?: string;
}

export interface ActionsViewProps {
  workspaceId: string;
  workspaceName: string;
  onNavigateToTable?: (ref: ActionTableNavigationTarget) => void;
}

export function ActionsView({
  workspaceId,
  workspaceName,
  onNavigateToTable,
}: ActionsViewProps) {
  const actionsFilter = useDesktopStore((s) => s.actionsFilter);
  const actionsSearchQuery = useDesktopStore((s) => s.actionsSearchQuery);
  const actionCounts = useDesktopStore((s) => s.actionCounts);
  const actionsPreview = useDesktopStore((s) => s.actionsPreview);
  const selectedActionId = useDesktopStore((s) => s.selectedActionId);
  const selectedActionDetail = useDesktopStore((s) => s.selectedActionDetail);
  const loadingActions = useDesktopStore((s) => s.loadingActions);

  const setActionsFilter = useDesktopStore((s) => s.setActionsFilter);
  const setActionsSearchQuery = useDesktopStore((s) => s.setActionsSearchQuery);
  const refreshActions = useDesktopStore((s) => s.refreshActions);
  const openActionDetail = useDesktopStore((s) => s.openActionDetail);
  const closeActionDetail = useDesktopStore((s) => s.closeActionDetail);
  const updateActionItem = useDesktopStore((s) => s.updateActionItem);
  const replyToActionItem = useDesktopStore((s) => s.replyToActionItem);
  const deleteActionItem = useDesktopStore((s) => s.deleteActionItem);

  // Per-action unsent reply drafts survive SSE refreshes
  const [draftsByActionId, setDraftsByActionId] = useState<Record<string, string>>({});
  const [archiveOnReply, setArchiveOnReply] = useState(true);
  const [replyBusy, setReplyBusy] = useState(false);
  const [replyFeedback, setReplyFeedback] = useState<{
    tone: "info" | "warn" | "error";
    text: string;
  } | null>(null);
  const [snoozeMenuTargetId, setSnoozeMenuTargetId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [mountNowMs] = useState(() => Date.now());

  const replyTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const searchMountedRef = useRef(false);

  // Debounced search query fetch
  useEffect(() => {
    if (!searchMountedRef.current) {
      searchMountedRef.current = true;
      return;
    }
    const timer = setTimeout(() => {
      void refreshActions(workspaceId, { q: actionsSearchQuery });
    }, 240);
    return () => clearTimeout(timer);
  }, [actionsSearchQuery, workspaceId, refreshActions]);

  // Close transient menus on Escape
  useEffect(() => {
    if (!snoozeMenuTargetId && !confirmDeleteId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSnoozeMenuTargetId(null);
        setConfirmDeleteId(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [snoozeMenuTargetId, confirmDeleteId]);

  const filterTabs: Array<{ id: ActionFilterTab; label: string; count: number }> = useMemo(
    () => [
      { id: "all", label: "全部活跃", count: actionCounts?.all ?? actionsPreview.length },
      { id: "decision", label: "待拍板", count: actionCounts?.decision ?? 0 },
      { id: "review", label: "待审阅", count: actionCounts?.review ?? 0 },
      { id: "notice", label: "知会", count: actionCounts?.notice ?? 0 },
      { id: "starred", label: "星标", count: actionCounts?.starred ?? 0 },
      { id: "snoozed", label: "稍后处理", count: actionCounts?.snoozed ?? 0 },
      { id: "archived", label: "已归档", count: actionCounts?.archived ?? 0 },
    ],
    [actionCounts, actionsPreview.length],
  );

  const detailItem = useMemo(() => {
    if (!selectedActionId) return null;
    return (
      selectedActionDetail ??
      actionsPreview.find((item) => item.id === selectedActionId) ??
      null
    );
  }, [selectedActionId, selectedActionDetail, actionsPreview]);

  const detailIndex = useMemo(() => {
    if (!selectedActionId) return -1;
    return actionsPreview.findIndex((item) => item.id === selectedActionId);
  }, [selectedActionId, actionsPreview]);

  async function handleToggleStar(item: ActionItemRecord) {
    setActionError(null);
    try {
      await updateActionItem(workspaceId, item.id, { starred: !item.starred });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleToggleRead(item: ActionItemRecord) {
    setActionError(null);
    try {
      const nextStatus = item.status === "unread" ? "read" : "unread";
      await updateActionItem(workspaceId, item.id, { status: nextStatus });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleToggleArchive(item: ActionItemRecord) {
    setActionError(null);
    try {
      const nextStatus = item.status === "archived" ? "read" : "archived";
      await updateActionItem(workspaceId, item.id, { status: nextStatus });
      if (selectedActionId === item.id && nextStatus === "archived") {
        setReplyFeedback({ tone: "info", text: "已归档该事项" });
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSnooze(item: ActionItemRecord, preset: SnoozePreset | null) {
    setActionError(null);
    setSnoozeMenuTargetId(null);
    try {
      const snoozedUntil = preset ? computeSnoozePresetIso(preset) : null;
      await updateActionItem(workspaceId, item.id, { snoozedUntil });
      if (selectedActionId === item.id) {
        setReplyFeedback({
          tone: "info",
          text: snoozedUntil
            ? `已延期至 ${formatFullDateTime(snoozedUntil)} 再次提醒`
            : "已取消稍后处理，重新回到活跃队列",
        });
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleDelete(item: ActionItemRecord) {
    setActionError(null);
    setConfirmDeleteId(null);
    try {
      await deleteActionItem(workspaceId, item.id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSendReply(item: ActionItemRecord, overrideText?: string) {
    const raw = (overrideText ?? draftsByActionId[item.id] ?? "").trim();
    if (!raw || replyBusy) return;
    setReplyBusy(true);
    setReplyFeedback(null);
    setActionError(null);
    try {
      const res = await replyToActionItem(workspaceId, item.id, {
        text: raw,
        archive: archiveOnReply,
        channel: "desktop",
      });
      setDraftsByActionId((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      if (res.wakeDispatched) {
        setReplyFeedback({
          tone: "info",
          text: `已回复并自动唤醒 ${item.fromBotName}${archiveOnReply ? "（已自动归档）" : ""}`,
        });
      } else {
        setReplyFeedback({
          tone: "warn",
          text: `已记录回复${res.wakeSkippedReason ? `（未自动唤醒：${res.wakeSkippedReason}）` : ""}`,
        });
      }
    } catch (err) {
      setReplyFeedback({
        tone: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setReplyBusy(false);
    }
  }

  // ── Screen 02b: Single-Column Detail & Inline Reply ──────────────────────
  if (detailItem) {
    const categoryMeta = CATEGORY_META[detailItem.category] ?? CATEGORY_META.notice;
    const isArchived = detailItem.status === "archived";
    const isSnoozed = Boolean(
      detailItem.snoozedUntil && Date.parse(detailItem.snoozedUntil) > mountNowMs,
    );
    const currentDraft = draftsByActionId[detailItem.id] ?? "";
    const hasPrev = detailIndex > 0;
    const hasNext = detailIndex >= 0 && detailIndex < actionsPreview.length - 1;

    return (
      <div className="flex h-full flex-col bg-[#FFFFFF]">
        {/* Top Action Bar (48px) */}
        <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-[#E8E8ED] bg-white/95 px-6 backdrop-blur-xl">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => {
                setReplyFeedback(null);
                setConfirmDeleteId(null);
                setSnoozeMenuTargetId(null);
                closeActionDetail();
              }}
              className="inline-flex h-8 items-center gap-1.5 rounded-full px-2.5 text-[13px] font-medium text-[#424245] transition-colors hover:bg-[#F5F5F7] hover:text-[#1D1D1F]"
            >
              <ArrowLeft className="size-4" />
              <span>返回待我处理</span>
            </button>

            {actionsPreview.length > 1 && detailIndex >= 0 && (
              <div className="flex items-center gap-1 border-l border-[#E8E8ED] pl-3">
                <button
                  type="button"
                  aria-label="上一条"
                  disabled={!hasPrev}
                  onClick={() => {
                    const prev = actionsPreview[detailIndex - 1];
                    if (prev) {
                      setReplyFeedback(null);
                      setConfirmDeleteId(null);
                      void openActionDetail(workspaceId, prev.id);
                    }
                  }}
                  className="grid size-7 place-items-center rounded-full text-[#424245] transition-colors hover:bg-[#F5F5F7] disabled:opacity-30"
                >
                  <ChevronLeft className="size-4" />
                </button>
                <span className="num px-1 text-xs text-[#86868B]">
                  {detailIndex + 1} / {actionsPreview.length}
                </span>
                <button
                  type="button"
                  aria-label="下一条"
                  disabled={!hasNext}
                  onClick={() => {
                    const next = actionsPreview[detailIndex + 1];
                    if (next) {
                      setReplyFeedback(null);
                      setConfirmDeleteId(null);
                      void openActionDetail(workspaceId, next.id);
                    }
                  }}
                  className="grid size-7 place-items-center rounded-full text-[#424245] transition-colors hover:bg-[#F5F5F7] disabled:opacity-30"
                >
                  <ChevronRight className="size-4" />
                </button>
              </div>
            )}
          </div>

          <div className="relative flex items-center gap-1">
            <button
              type="button"
              title={detailItem.starred ? "取消星标" : "加星标"}
              aria-label={detailItem.starred ? "取消星标" : "加星标"}
              onClick={() => void handleToggleStar(detailItem)}
              className="grid size-8 place-items-center rounded-full text-[#6E6E73] transition-colors hover:bg-[#F5F5F7]"
            >
              <Star
                className={`size-4 ${
                  detailItem.starred ? "fill-[#B64400] text-[#B64400]" : "text-[#86868B]"
                }`}
              />
            </button>

            <div className="relative">
              <button
                type="button"
                title="稍后处理"
                aria-label="稍后处理"
                onClick={() =>
                  setSnoozeMenuTargetId((prev) => (prev === detailItem.id ? null : detailItem.id))
                }
                className={`inline-flex h-8 items-center gap-1 rounded-full px-2.5 text-xs font-medium transition-colors ${
                  isSnoozed
                    ? "bg-[#FFF4E5] text-[#B64400]"
                    : "text-[#424245] hover:bg-[#F5F5F7]"
                }`}
              >
                <Clock className="size-3.5" />
                <span>稍后处理</span>
              </button>

              {snoozeMenuTargetId === detailItem.id && (
                <div
                  role="menu"
                  className="absolute right-0 top-[calc(100%+6px)] z-30 w-40 rounded-[16px] border border-[#E8E8ED] bg-white/95 p-1.5 shadow-[var(--sh-popover)] backdrop-blur-xl"
                >
                  {SNOOZE_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      role="menuitem"
                      onClick={() => void handleSnooze(detailItem, opt.id)}
                      className="flex w-full items-center rounded-xl px-2.5 py-1.5 text-left text-xs text-[#1D1D1F] transition-colors hover:bg-[#F5F5F7]"
                    >
                      {opt.label}
                    </button>
                  ))}
                  {isSnoozed && (
                    <>
                      <div className="my-1 h-px bg-[#E8E8ED]" />
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => void handleSnooze(detailItem, null)}
                        className="flex w-full items-center rounded-xl px-2.5 py-1.5 text-left text-xs text-[#0066CC] transition-colors hover:bg-[#F5F5F7]"
                      >
                        取消延期
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>

            <button
              type="button"
              title="标为未读"
              onClick={() => {
                void handleToggleRead({ ...detailItem, status: "read" });
                closeActionDetail();
              }}
              className="inline-flex h-8 items-center gap-1 rounded-full px-2.5 text-xs font-medium text-[#424245] transition-colors hover:bg-[#F5F5F7]"
            >
              <Mail className="size-3.5" />
              <span>标未读</span>
            </button>

            <button
              type="button"
              title={isArchived ? "移回活跃" : "归档"}
              onClick={() => void handleToggleArchive(detailItem)}
              className="inline-flex h-8 items-center gap-1 rounded-full px-2.5 text-xs font-medium text-[#424245] transition-colors hover:bg-[#F5F5F7]"
            >
              {isArchived ? (
                <>
                  <ArchiveRestore className="size-3.5" />
                  <span>移回活跃</span>
                </>
              ) : (
                <>
                  <Archive className="size-3.5" />
                  <span>归档</span>
                </>
              )}
            </button>

            {confirmDeleteId === detailItem.id ? (
              <div className="ml-1 flex items-center gap-1 rounded-full bg-[#FFF0F1] px-2 py-1">
                <button
                  type="button"
                  onClick={() => void handleDelete(detailItem)}
                  className="text-xs font-semibold text-[#D70015] hover:underline"
                >
                  确认删除
                </button>
                <span className="text-[#D2D2D7]">·</span>
                <button
                  type="button"
                  onClick={() => setConfirmDeleteId(null)}
                  className="text-xs text-[#6E6E73] hover:text-[#1D1D1F]"
                >
                  取消
                </button>
              </div>
            ) : (
              <button
                type="button"
                title="删除"
                aria-label="删除该待处理事项"
                onClick={() => setConfirmDeleteId(detailItem.id)}
                className="grid size-8 place-items-center rounded-full text-[#86868B] transition-colors hover:bg-[#FFF0F1] hover:text-[#D70015]"
              >
                <Trash2 className="size-4" />
              </button>
            )}
          </div>
        </header>

        {/* Single-Column Reading Body */}
        <div className="flex-1 overflow-y-auto px-6 pt-6 pb-8">
          <article className="mx-auto w-full max-w-[740px]">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`inline-flex rounded-full px-2.5 py-0.5 text-[11px] font-medium ${categoryMeta.className}`}
              >
                {categoryMeta.label}
              </span>
              {isArchived && (
                <span className="inline-flex rounded-full bg-[#F5F5F7] px-2.5 py-0.5 text-[11px] font-medium text-[#6E6E73]">
                  已归档
                </span>
              )}
              {isSnoozed && detailItem.snoozedUntil && (
                <span className="num inline-flex items-center gap-1 rounded-full bg-[#FFF4E5] px-2.5 py-0.5 text-[11px] font-medium text-[#B64400]">
                  <Clock className="size-3" />
                  延期至 {formatFullDateTime(detailItem.snoozedUntil)}
                </span>
              )}
            </div>

            <h1 className="mt-3 text-[20px] font-semibold leading-snug text-[#1D1D1F]">
              {detailItem.subject}
            </h1>

            <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-[#EBEBF0] pb-4 text-xs text-[#6E6E73]">
              <span className="font-semibold text-[#1D1D1F]">{detailItem.fromBotName}</span>
              <span>{formatTierBadge(detailItem.fromTier)}</span>
              <span className="num text-[#86868B]">{formatFullDateTime(detailItem.createdAt)}</span>
              {detailItem.taskId && (
                <span className="num rounded bg-[#F5F5F7] px-1.5 py-0.5 font-mono text-[11px] text-[#6E6E73]">
                  {detailItem.taskId}
                </span>
              )}
              {detailItem.tableRef && (
                <button
                  type="button"
                  onClick={() =>
                    onNavigateToTable?.({
                      workspaceId: detailItem.workspaceId || workspaceId,
                      tableId: detailItem.tableRef!.tableId,
                      rowId: detailItem.tableRef!.rowId,
                    })
                  }
                  className="num inline-flex cursor-pointer items-center gap-1 rounded bg-[#EEF5FE] px-2 py-0.5 font-mono text-[11px] font-medium text-[#0066CC] transition-colors hover:bg-[#DCEBFC]"
                >
                  <span>{detailItem.tableRef.code}</span>
                  <span>›</span>
                </button>
              )}
            </div>

            {/* Plain-Text Body (Zero Nested Contrast Boxes) */}
            <div className="mt-5 whitespace-pre-wrap text-[14.5px] leading-[1.7] text-[#1D1D1F]">
              {detailItem.body}
            </div>

            {/* Chronological Reply Thread */}
            {detailItem.replies.length > 0 && (
              <div className="mt-8 border-t border-[#EBEBF0] pt-5">
                <div className="mb-3 text-xs font-semibold text-[#86868B]">
                  往来回复（<span className="num">{detailItem.replies.length}</span>）
                </div>
                <div className="space-y-4">
                  {detailItem.replies.map((reply) => {
                    const isHuman = reply.from === "human";
                    return (
                      <div
                        key={reply.id}
                        className="border-b border-[#EBEBF0] pb-4 last:border-b-0 last:pb-0"
                      >
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="font-semibold text-[#1D1D1F]">
                            {isHuman
                              ? `我 · ${reply.channel === "wechat" ? "微信" : "桌面端"}`
                              : reply.botName || detailItem.fromBotName}
                          </span>
                          <span className="num text-[#86868B]">
                            {formatFullDateTime(reply.ts)}
                          </span>
                        </div>
                        <div className="mt-1.5 whitespace-pre-wrap text-[14px] leading-[1.6] text-[#424245]">
                          {reply.text}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </article>
        </div>

        {/* Sticky Bottom Inline Reply Composer (16px bottom margin aligned with WorkspaceSwitcher) */}
        <div className="shrink-0 bg-[#FFFFFF] px-6 pt-2 pb-4">
          <div className="mx-auto w-full max-w-[740px] space-y-2.5">
            {replyFeedback && (
              <div
                role="status"
                className={`flex items-center justify-between rounded-xl px-3.5 py-2 text-xs ${
                  replyFeedback.tone === "error"
                    ? "bg-[#FFF0F1] text-[#D70015]"
                    : replyFeedback.tone === "warn"
                      ? "bg-[#FFF4E5] text-[#B64400]"
                      : "bg-[#EEF5FE] text-[#0066CC]"
                }`}
              >
                <span>{replyFeedback.text}</span>
                <button
                  type="button"
                  aria-label="关闭提示"
                  onClick={() => setReplyFeedback(null)}
                  className="ml-2 opacity-70 hover:opacity-100"
                >
                  <X className="size-3.5" />
                </button>
              </div>
            )}

            {detailItem.quickReplies && detailItem.quickReplies.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-[#86868B]">快捷回复：</span>
                {detailItem.quickReplies.map((qr) => (
                  <button
                    key={qr}
                    type="button"
                    onClick={() => {
                      setDraftsByActionId((prev) => ({
                        ...prev,
                        [detailItem.id]: qr,
                      }));
                      replyTextareaRef.current?.focus();
                    }}
                    className="rounded-full bg-[#F5F5F7] px-3 py-1 text-xs font-medium text-[#1D1D1F] transition-colors hover:bg-[#E8E8ED]"
                  >
                    {qr}
                  </button>
                ))}
              </div>
            )}

            <div className="rounded-[16px] border border-transparent bg-[#F5F5F7] p-3 transition-[border-color,box-shadow] focus-within:border-[#0071E3] focus-within:shadow-[0_0_0_1px_#0071E3]">
              <textarea
                ref={replyTextareaRef}
                rows={2}
                value={currentDraft}
                onChange={(e) =>
                  setDraftsByActionId((prev) => ({
                    ...prev,
                    [detailItem.id]: e.target.value,
                  }))
                }
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                    e.preventDefault();
                    void handleSendReply(detailItem);
                  }
                }}
                placeholder={`原地回复 ${detailItem.fromBotName}…（⌘Enter 发送并唤醒）`}
                className="w-full resize-none bg-transparent text-[14px] leading-6 text-[#1D1D1F] placeholder:text-[#86868B] outline-none"
              />
              <div className="mt-2 flex items-center justify-between gap-2">
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-[#6E6E73] select-none">
                  <input
                    type="checkbox"
                    checked={archiveOnReply}
                    onChange={(e) => setArchiveOnReply(e.target.checked)}
                    className="size-3.5 accent-[#0071E3]"
                  />
                  <span>回复后自动归档</span>
                </label>

                <button
                  type="button"
                  disabled={replyBusy || !currentDraft.trim()}
                  onClick={() => void handleSendReply(detailItem)}
                  className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[#0071E3] px-4 text-xs font-medium text-white transition-colors hover:bg-[#0077ED] disabled:opacity-40"
                >
                  <Send className="size-3.5" />
                  <span>{replyBusy ? "发送中…" : "发送回复"}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // ── Screen 02: Pure Flat Gmail List ──────────────────────────────────────
  return (
    <div className="flex h-full flex-col bg-[#FFFFFF]">
      {/* 48px Translucent Top Bar */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-4 border-b border-[#E8E8ED] bg-white/95 px-6 backdrop-blur-xl">
        <div className="flex min-w-0 items-baseline gap-2">
          <h1 className="shrink-0 text-[15px] font-semibold text-[#1D1D1F]">待我处理</h1>
          <span className="truncate text-[13px] text-[#6E6E73]">{workspaceName}</span>
        </div>

        <div className="flex items-center gap-2">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void refreshActions(workspaceId, { q: actionsSearchQuery });
            }}
            className="relative w-56 sm:w-64"
          >
            <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-[#86868B]" />
            <input
              value={actionsSearchQuery}
              onChange={(e) => setActionsSearchQuery(e.target.value)}
              placeholder="搜索主题、发件人或内容"
              aria-label="搜索待处理事项"
              className="h-8 w-full rounded-full border border-transparent bg-[#F5F5F7] pl-8 pr-7 text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none transition-[border-color,box-shadow,background-color] focus:border-[#0071E3] focus:bg-white focus:shadow-[0_0_0_1px_#0071E3]"
            />
            {actionsSearchQuery && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => {
                  setActionsSearchQuery("");
                  void refreshActions(workspaceId, { q: "" });
                }}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#86868B] hover:text-[#1D1D1F]"
              >
                <X className="size-3.5" />
              </button>
            )}
          </form>

          <button
            type="button"
            aria-label="刷新待我处理"
            onClick={() => void refreshActions(workspaceId)}
            className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[#E8E8ED] px-3 text-xs font-medium text-[#1D1D1F] transition-colors hover:bg-[#DEDEE3]"
          >
            <RefreshCw className={`size-3.5 ${loadingActions ? "animate-spin" : ""}`} />
            <span>刷新</span>
          </button>
        </div>
      </header>

      {/* Light Category & Status Filter Bar */}
      <div
        role="tablist"
        aria-label="待处理筛选"
        className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-[#E8E8ED] px-6 py-2"
      >
        {filterTabs.map((tab) => {
          const active = actionsFilter === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => void setActionsFilter(workspaceId, tab.id)}
              className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-3 text-xs transition-colors ${
                active
                  ? "bg-[#1D1D1F] font-medium text-white"
                  : "text-[#6E6E73] hover:bg-[#F5F5F7] hover:text-[#1D1D1F]"
              }`}
            >
              <span>{tab.label}</span>
              <span
                className={`num text-[11px] ${
                  active ? "text-white/80" : "text-[#86868B]"
                }`}
              >
                {tab.count}
              </span>
            </button>
          );
        })}
      </div>

      {actionError && (
        <div className="mx-6 mt-3 flex items-center justify-between rounded-xl bg-[#FFF0F1] px-3.5 py-2 text-xs text-[#D70015]">
          <span>{actionError}</span>
          <button
            type="button"
            aria-label="关闭错误提示"
            onClick={() => setActionError(null)}
            className="ml-2"
          >
            <X className="size-3.5" />
          </button>
        </div>
      )}

      {/* Pure Flat Gmail Rows (Zero Card Nesting) */}
      <div className="flex-1 overflow-y-auto px-6">
        {actionsPreview.length === 0 ? (
          <div className="mx-auto mt-10 flex max-w-[520px] flex-col items-center justify-center rounded-2xl bg-[#F5F5F7] py-14 text-center">
            <Inbox className="size-7 text-[#86868B]" />
            <div className="mt-3 text-sm font-medium text-[#1D1D1F]">
              {actionsSearchQuery.trim()
                ? "没有匹配的待处理事项"
                : actionsFilter === "archived"
                  ? "暂无已归档事项"
                  : actionsFilter === "snoozed"
                    ? "暂无稍后处理事项"
                    : "当前队列清空，一切安好"}
            </div>
            <div className="mt-1 text-xs text-[#6E6E73]">
              当 L1 领导人或团队通过 `push_action_item` 发起拍板、提审或知会时，将自动实时推送至此。
            </div>
          </div>
        ) : (
          <div role="list" aria-label="待处理列表" className="divide-y divide-[#EBEBF0] border-b border-[#EBEBF0]">
            {actionsPreview.map((item) => {
              const isUnread = item.status === "unread";
              const isArchived = item.status === "archived";
              const categoryMeta = CATEGORY_META[item.category] ?? CATEGORY_META.notice;
              const excerpt = singleLineExcerpt(item.body);

              return (
                <div
                  key={item.id}
                  role="listitem"
                  onClick={() => {
                    setReplyFeedback(null);
                    setSnoozeMenuTargetId(null);
                    void openActionDetail(workspaceId, item.id);
                  }}
                  className="group relative flex h-12 cursor-pointer items-center gap-3 px-2 transition-colors hover:bg-[#F5F5F7]/75"
                >
                  {/* Star Toggle */}
                  <button
                    type="button"
                    aria-label={item.starred ? "取消星标" : "加星标"}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleToggleStar(item);
                    }}
                    className="grid size-7 shrink-0 place-items-center rounded-full text-[#D2D2D7] transition-colors hover:bg-black/[.05]"
                  >
                    <Star
                      className={`size-4 ${
                        item.starred
                          ? "fill-[#B64400] text-[#B64400]"
                          : "text-[#D2D2D7] group-hover:text-[#86868B]"
                      }`}
                    />
                  </button>

                  {/* Sender Name */}
                  <span
                    className={`w-28 shrink-0 truncate text-[13px] ${
                      isUnread ? "font-semibold text-[#1D1D1F]" : "font-normal text-[#6E6E73]"
                    }`}
                  >
                    {item.fromBotName}
                  </span>

                  {/* Category Pill */}
                  <span
                    className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${categoryMeta.className}`}
                  >
                    {categoryMeta.label}
                  </span>

                  {/* Subject + Excerpt + Optional tableRef Code */}
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <div className="min-w-0 flex-1 truncate text-[13px]">
                      <span
                        className={
                          isUnread ? "font-semibold text-[#1D1D1F]" : "font-normal text-[#424245]"
                        }
                      >
                        {item.subject}
                      </span>
                      {excerpt && (
                        <span className="ml-2 text-[#86868B]">— {excerpt}</span>
                      )}
                    </div>
                    {item.tableRef && (
                      <button
                        type="button"
                        title={`打开项目规划 ${item.tableRef.code}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onNavigateToTable?.({
                            workspaceId: item.workspaceId || workspaceId,
                            tableId: item.tableRef!.tableId,
                            rowId: item.tableRef!.rowId,
                          });
                        }}
                        className="num shrink-0 cursor-pointer rounded bg-[#F5F5F7] px-1.5 py-0.5 font-mono text-[11px] text-[#6E6E73] transition-colors hover:bg-[#EEF5FE] hover:text-[#0066CC]"
                      >
                        {item.tableRef.code}
                      </button>
                    )}
                  </div>

                  {/* Hover Quick Actions */}
                  <div
                    onClick={(e) => e.stopPropagation()}
                    className={`relative shrink-0 items-center gap-0.5 ${
                      snoozeMenuTargetId === item.id
                        ? "flex"
                        : "hidden group-hover:flex group-focus-within:flex"
                    }`}
                  >
                    <button
                      type="button"
                      title={isUnread ? "标为已读" : "标为未读"}
                      aria-label={isUnread ? "标为已读" : "标为未读"}
                      onClick={() => void handleToggleRead(item)}
                      className="grid size-7 place-items-center rounded-full text-[#6E6E73] transition-colors hover:bg-white hover:text-[#1D1D1F]"
                    >
                      {isUnread ? (
                        <MailOpen className="size-3.5" />
                      ) : (
                        <Mail className="size-3.5" />
                      )}
                    </button>

                    <div className="relative">
                      <button
                        type="button"
                        title="稍后处理"
                        aria-label="稍后处理"
                        onClick={() =>
                          setSnoozeMenuTargetId((prev) => (prev === item.id ? null : item.id))
                        }
                        className="grid size-7 place-items-center rounded-full text-[#6E6E73] transition-colors hover:bg-white hover:text-[#1D1D1F]"
                      >
                        <Clock className="size-3.5" />
                      </button>

                      {snoozeMenuTargetId === item.id && (
                        <div
                          role="menu"
                          className="absolute right-0 top-[calc(100%+4px)] z-30 w-36 rounded-[14px] border border-[#E8E8ED] bg-white/95 p-1 shadow-[var(--sh-popover)] backdrop-blur-xl"
                        >
                          {SNOOZE_OPTIONS.map((opt) => (
                            <button
                              key={opt.id}
                              type="button"
                              role="menuitem"
                              onClick={() => void handleSnooze(item, opt.id)}
                              className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left text-xs text-[#1D1D1F] hover:bg-[#F5F5F7]"
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    <button
                      type="button"
                      title={isArchived ? "移回活跃" : "归档"}
                      aria-label={isArchived ? "移回活跃" : "归档"}
                      onClick={() => void handleToggleArchive(item)}
                      className="grid size-7 place-items-center rounded-full text-[#6E6E73] transition-colors hover:bg-white hover:text-[#1D1D1F]"
                    >
                      {isArchived ? (
                        <ArchiveRestore className="size-3.5" />
                      ) : (
                        <Archive className="size-3.5" />
                      )}
                    </button>
                  </div>

                  {/* Right Time Column */}
                  <span className="num w-12 shrink-0 text-right text-xs text-[#86868B] group-hover:hidden">
                    {formatActionTime(item.updatedAt)}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
