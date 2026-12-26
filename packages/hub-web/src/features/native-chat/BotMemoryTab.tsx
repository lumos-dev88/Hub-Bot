import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  BookOpen,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  History,
  Loader2,
  Moon,
  Pencil,
  Pin,
  RefreshCw,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Empty, EmptyDescription, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  BOT_MEMORY_MAX_FACT_CHARS,
  BOT_MEMORY_MAX_JOURNAL_ENTRY_CHARS,
  BOT_MEMORY_MAX_SOUL_CHARS,
  apiAddBotMemoryFact,
  apiAppendBotMemoryJournal,
  apiDeleteBotMemoryFact,
  apiFetchBotMemory,
  apiReviveBotMemoryFact,
  apiRunBotMemorySleep,
  apiUndoBotMemoryHistory,
  apiUpdateBotMemoryFact,
  apiUpdateBotSoul,
  classifyBotMemoryStrength,
  formatBotMemoryArchiveReason,
  formatBotMemoryHistoryKind,
  formatBotMemorySleepReport,
  sortBotMemoryActiveFacts,
  type BotMemorySleepReport,
  type BotMemorySnapshot,
} from "../bots/api";
import type { BotConfig } from "../bots/catalog";

type MemorySubTab = "active" | "soul" | "journal" | "archive";

export interface BotMemoryTabProps {
  bot: BotConfig;
}

function formatShortTimestamp(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

function formatActorLabel(actor: "user" | "bot" | "sleep"): string {
  if (actor === "user") return "手动";
  if (actor === "bot") return "Bot";
  return "睡眠";
}

/**
 * HUB-11 Bot Memory Panel for `BotContextDrawer` (`contract/bot-memory-v1`).
 * Styled strictly in Apple `suzhe-ui` light palette (#F5F5F7 surface, #FFFFFF cards + `--sh-card`,
 * #0071E3 primary blue, warm amber #D97706 for fading facts, zero green dots, zero dark mode).
 */
export function BotMemoryTab({ bot }: BotMemoryTabProps) {
  const [subTab, setSubTab] = useState<MemorySubTab>("active");

  const [snapshotState, setSnapshotState] = useState<{
    botId: string;
    data: BotMemorySnapshot | null;
  }>({ botId: "", data: null });
  const [errorState, setErrorState] = useState<{
    botId: string;
    message: string | null;
  }>({ botId: "", message: null });
  const [isRefreshing, setIsRefreshing] = useState(false);

  // Quick-add active fact
  const [factDraft, setFactDraft] = useState("");
  const [factPinned, setFactPinned] = useState(false);
  const [addingFact, setAddingFact] = useState(false);

  // Inline fact edit
  const [editingFactId, setEditingFactId] = useState<string | null>(null);
  const [editingFactText, setEditingFactText] = useState("");
  const [busyFactId, setBusyFactId] = useState<string | null>(null);

  // Permanent delete confirm for archived facts
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // Soul editor scoped by bot.id
  const [soulState, setSoulState] = useState<{
    botId: string;
    text: string;
    dirty: boolean;
  }>({ botId: "", text: "", dirty: false });
  const [savingSoul, setSavingSoul] = useState(false);

  // Journal quick append + accordion toggle overrides scoped by bot.id
  const [journalDraft, setJournalDraft] = useState("");
  const [savingJournal, setSavingJournal] = useState(false);
  const [journalOpenMap, setJournalOpenMap] = useState<{
    botId: string;
    overrides: Record<string, boolean>;
  }>({ botId: "", overrides: {} });

  // Sleep consolidation + inline banner
  const [runningSleep, setRunningSleep] = useState(false);
  const [sleepBanner, setSleepBanner] = useState<{
    botId: string;
    report: BotMemorySleepReport;
    undoHistoryId?: string;
  } | null>(null);

  // Undo busy state
  const [undoingHistoryId, setUndoingHistoryId] = useState<string | null>(null);

  const reqSeqRef = useRef(0);
  const botId = bot.id;

  const snapshot = snapshotState.botId === botId ? snapshotState.data : null;
  const errorMessage = errorState.botId === botId ? errorState.message : null;
  const isInitialLoading = snapshotState.botId !== botId && !errorMessage;

  const loadMemory = useCallback(async (targetBotId: string, showSpinner = false) => {
    const seq = ++reqSeqRef.current;
    if (showSpinner) setIsRefreshing(true);
    try {
      const data = await apiFetchBotMemory(targetBotId);
      if (reqSeqRef.current !== seq) return;
      setSnapshotState({ botId: targetBotId, data });
      setErrorState({ botId: targetBotId, message: null });
    } catch (err) {
      if (reqSeqRef.current !== seq) return;
      const msg = err instanceof Error && err.message ? err.message : "加载记忆失败";
      setErrorState({ botId: targetBotId, message: msg });
    } finally {
      if (reqSeqRef.current === seq) {
        setIsRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const seq = ++reqSeqRef.current;
    void apiFetchBotMemory(botId)
      .then((data) => {
        if (cancelled || reqSeqRef.current !== seq) return;
        setSnapshotState({ botId, data });
        setErrorState({ botId, message: null });
      })
      .catch((err) => {
        if (cancelled || reqSeqRef.current !== seq) return;
        const msg = err instanceof Error && err.message ? err.message : "加载记忆失败";
        setErrorState({ botId, message: msg });
      });
    return () => {
      cancelled = true;
    };
  }, [botId]);

  const sortedActiveFacts = useMemo(
    () => (snapshot ? sortBotMemoryActiveFacts(snapshot.activeFacts) : []),
    [snapshot],
  );

  const soulText =
    soulState.botId === botId && soulState.dirty ? soulState.text : (snapshot?.soul ?? "");
  const isSoulDirty =
    soulState.botId === botId && soulState.dirty && soulState.text !== (snapshot?.soul ?? "");

  const activeSleepBanner =
    sleepBanner && sleepBanner.botId === botId ? sleepBanner : null;

  const capacityPercent = useMemo(() => {
    if (!snapshot || snapshot.maxActiveFacts <= 0) return 0;
    return Math.min(100, Math.round((snapshot.stats.activeCount / snapshot.maxActiveFacts) * 100));
  }, [snapshot]);

  const journalOverrides = useMemo(
    () => (journalOpenMap.botId === botId ? journalOpenMap.overrides : {}),
    [journalOpenMap, botId],
  );

  function applySnapshot(next: BotMemorySnapshot) {
    setSnapshotState({ botId, data: next });
    setErrorState({ botId, message: null });
  }

  function reportError(err: unknown, fallback: string) {
    const msg = err instanceof Error && err.message ? err.message : fallback;
    setErrorState({ botId, message: msg });
  }

  async function handleAddFact() {
    const text = factDraft.trim();
    if (!text || addingFact) return;
    setAddingFact(true);
    try {
      const res = await apiAddBotMemoryFact(botId, { text, pinned: factPinned });
      applySnapshot(res.snapshot);
      setFactDraft("");
      setFactPinned(false);
    } catch (err) {
      reportError(err, "添加记忆失败");
    } finally {
      setAddingFact(false);
    }
  }

  async function handleSaveEditFact(factId: string) {
    const text = editingFactText.trim();
    if (!text || busyFactId) return;
    setBusyFactId(factId);
    try {
      const res = await apiUpdateBotMemoryFact(botId, factId, { text });
      applySnapshot(res.snapshot);
      setEditingFactId(null);
      setEditingFactText("");
    } catch (err) {
      reportError(err, "更新记忆失败");
    } finally {
      setBusyFactId(null);
    }
  }

  async function handleTogglePin(factId: string, nextPinned: boolean) {
    if (busyFactId) return;
    setBusyFactId(factId);
    try {
      const res = await apiUpdateBotMemoryFact(botId, factId, { pinned: nextPinned });
      applySnapshot(res.snapshot);
    } catch (err) {
      reportError(err, "更新固定状态失败");
    } finally {
      setBusyFactId(null);
    }
  }

  async function handleArchiveFact(factId: string) {
    if (busyFactId) return;
    setBusyFactId(factId);
    try {
      const res = await apiDeleteBotMemoryFact(botId, factId);
      applySnapshot(res.snapshot);
    } catch (err) {
      reportError(err, "归档记忆失败");
    } finally {
      setBusyFactId(null);
    }
  }

  async function handlePermanentDeleteFact(factId: string) {
    if (busyFactId) return;
    setBusyFactId(factId);
    try {
      const res = await apiDeleteBotMemoryFact(botId, factId, { permanent: true });
      applySnapshot(res.snapshot);
      setConfirmDeleteId(null);
    } catch (err) {
      reportError(err, "彻底移除记忆失败");
    } finally {
      setBusyFactId(null);
    }
  }

  async function handleReviveFact(factId: string) {
    if (busyFactId) return;
    setBusyFactId(factId);
    try {
      const res = await apiReviveBotMemoryFact(botId, factId);
      applySnapshot(res.snapshot);
    } catch (err) {
      reportError(err, "复活记忆失败");
    } finally {
      setBusyFactId(null);
    }
  }

  async function handleSaveSoul() {
    if (savingSoul || !isSoulDirty) return;
    setSavingSoul(true);
    try {
      const res = await apiUpdateBotSoul(botId, soulText);
      applySnapshot(res.snapshot);
      setSoulState({ botId, text: res.snapshot.soul, dirty: false });
    } catch (err) {
      reportError(err, "保存人格原则失败");
    } finally {
      setSavingSoul(false);
    }
  }

  async function handleAppendJournal() {
    const entry = journalDraft.trim();
    if (!entry || savingJournal) return;
    setSavingJournal(true);
    try {
      const res = await apiAppendBotMemoryJournal(botId, entry);
      applySnapshot(res.snapshot);
      setJournalDraft("");
    } catch (err) {
      reportError(err, "记录今日日记失败");
    } finally {
      setSavingJournal(false);
    }
  }

  async function handleRunSleep() {
    if (runningSleep) return;
    setRunningSleep(true);
    try {
      const res = await apiRunBotMemorySleep(botId, { force: true });
      applySnapshot(res.snapshot);
      const undoableSleepEntry = res.snapshot.history.find(
        (h) => h.kind === "sleep_consolidated" && h.canUndo && !h.undoneAt,
      );
      setSleepBanner({
        botId,
        report: res.report,
        undoHistoryId:
          res.report.mode !== "skipped" ? undoableSleepEntry?.id : undefined,
      });
    } catch (err) {
      reportError(err, "执行睡眠整理失败");
    } finally {
      setRunningSleep(false);
    }
  }

  async function handleUndoHistory(historyId: string) {
    if (undoingHistoryId) return;
    setUndoingHistoryId(historyId);
    try {
      const res = await apiUndoBotMemoryHistory(botId, historyId);
      applySnapshot(res.snapshot);
      if (sleepBanner?.undoHistoryId === historyId) {
        setSleepBanner(null);
      }
    } catch (err) {
      reportError(err, "撤销操作失败");
    } finally {
      setUndoingHistoryId(null);
    }
  }

  function toggleJournalDay(date: string, currentlyOpen: boolean) {
    setJournalOpenMap((prev) => ({
      botId,
      overrides: {
        ...(prev.botId === botId ? prev.overrides : {}),
        [date]: !currentlyOpen,
      },
    }));
  }

  if (isInitialLoading) {
    return (
      <div className="flex flex-col gap-3">
        <div className="rounded-[12px] bg-white p-3.5 shadow-[var(--sh-card)]">
          <div className="flex items-center gap-2 text-[12px] text-[#6E6E73]">
            <Loader2 className="size-3.5 animate-spin text-[#0071E3]" />
            <span>正在加载 {bot.name} 的长期记忆…</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3 tracking-normal">
      {/* Inline error notice */}
      {errorMessage && (
        <Alert
          variant="destructive"
          className="flex items-start justify-between gap-2 px-3 py-2 text-[11.5px]"
        >
          <AlertDescription className="min-w-0 flex-1 break-words text-[11.5px]">
            {errorMessage}
          </AlertDescription>
          <button
            type="button"
            aria-label="关闭错误提示"
            onClick={() => setErrorState({ botId, message: null })}
            className="shrink-0 cursor-pointer p-0.5 text-[#D70015]/75 hover:text-[#D70015]"
          >
            <X className="size-3.5" />
          </button>
        </Alert>
      )}

      {/* Overview & Sleep Consolidation White Card */}
      <div className="rounded-[12px] bg-white p-3 shadow-[var(--sh-card)]">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Brain className="size-3.5 text-[#0071E3]" />
            <span className="text-[12px] font-semibold text-[#1D1D1F]">长期记忆</span>
          </div>
          <div className="flex items-center gap-2">
            <span className="tabular-nums text-[11.5px] font-medium text-[#6E6E73]">
              {snapshot?.stats.activeCount ?? 0} / {snapshot?.maxActiveFacts ?? 120}
            </span>
            <button
              type="button"
              disabled={isRefreshing}
              aria-label="刷新记忆"
              title="刷新记忆"
              onClick={() => void loadMemory(botId, true)}
              className="rounded-md p-1 text-[#86868B] transition-colors hover:bg-[#F5F5F7] hover:text-[#1D1D1F] disabled:opacity-50"
            >
              <RefreshCw className={`size-3 ${isRefreshing ? "animate-spin" : ""}`} />
            </button>
          </div>
        </div>

        {/* Capacity progress bar */}
        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[#E8E8ED]">
          <div
            className="h-full rounded-full transition-all duration-300"
            style={{
              width: `${capacityPercent}%`,
              backgroundColor: capacityPercent >= 85 ? "#D97706" : "#0071E3",
            }}
          />
        </div>

        {/* Compact counters */}
        <div className="mt-2 flex items-center justify-between text-[11px] text-[#6E6E73]">
          <div className="flex items-center gap-3 tabular-nums">
            <span>
              固定 <strong className="font-medium text-[#1D1D1F]">{snapshot?.stats.pinnedCount ?? 0}</strong>
            </span>
            <span>
              渐淡{" "}
              <strong
                className={`font-medium ${
                  (snapshot?.stats.fadingSoonCount ?? 0) > 0 ? "text-[#D97706]" : "text-[#1D1D1F]"
                }`}
              >
                {snapshot?.stats.fadingSoonCount ?? 0}
              </strong>
            </span>
            <span>
              归档 <strong className="font-medium text-[#1D1D1F]">{snapshot?.stats.archivedCount ?? 0}</strong>
            </span>
          </div>
          {snapshot?.stats.todayJournalCount ? (
            <span className="tabular-nums text-[#86868B]">
              今日日记 {snapshot.stats.todayJournalCount}
            </span>
          ) : null}
        </div>

        {/* Sleep consolidation status & action */}
        <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-[#E8E8ED] pt-2.5">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1 text-[11px] text-[#6E6E73]">
              <Moon className="size-3 shrink-0 text-[#86868B]" />
              <span className="truncate">
                {snapshot?.sleep.lastSleepSummary
                  ? snapshot.sleep.lastSleepSummary
                  : snapshot?.sleep.quietHoursEnabled
                    ? "夜间免打扰时段自动整理"
                    : "手动触发衰减与提炼"}
              </span>
            </div>
            {snapshot?.sleep.lastSleepAt && (
              <div className="mt-0.5 tabular-nums text-[10.5px] text-[#86868B]">
                上次整理：{formatShortTimestamp(snapshot.sleep.lastSleepAt)}
                {snapshot.sleep.llmAvailable ? " · 模型提炼" : " · 数学衰减"}
              </div>
            )}
          </div>

          <button
            type="button"
            disabled={runningSleep || !snapshot}
            onClick={() => void handleRunSleep()}
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[#F5F5F7] px-2.5 py-1 text-[11px] font-medium text-[#1D1D1F] transition-colors hover:bg-[#E8E8ED] disabled:opacity-50"
          >
            {runningSleep ? (
              <Loader2 className="size-3 animate-spin text-[#0071E3]" />
            ) : (
              <Moon className="size-3 text-[#0071E3]" />
            )}
            <span className="whitespace-nowrap">立即睡眠整理</span>
          </button>
        </div>

        {/* Inline Sleep Consolidation Report Banner */}
        {activeSleepBanner && (() => {
          const formatted = formatBotMemorySleepReport(activeSleepBanner.report);
          const alertVariant =
            formatted.tone === "amber"
              ? "warning"
              : formatted.tone === "blue"
                ? "info"
                : "default";
          const undoId = activeSleepBanner.undoHistoryId;
          const isUndoing = Boolean(undoId && undoingHistoryId === undoId);
          return (
            <Alert variant={alertVariant} className="mt-2.5 px-2.5 py-2 text-[11.5px]">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="font-medium">{formatted.headline}</div>
                  <div className="mt-0.5 text-[11px] leading-snug text-[#6E6E73]">
                    {formatted.detail}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {undoId && (
                    <button
                      type="button"
                      disabled={isUndoing}
                      onClick={() => void handleUndoHistory(undoId)}
                      className="inline-flex cursor-pointer items-center gap-0.5 rounded-full bg-white px-2 py-0.5 text-[10.5px] font-medium text-[#0066CC] shadow-[var(--sh-card)] hover:bg-[#F5F5F7] disabled:opacity-50"
                    >
                      <RotateCcw className="size-2.5" />
                      <span>{isUndoing ? "撤销中" : "撤销"}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label="关闭整理报告"
                    onClick={() => setSleepBanner(null)}
                    className="cursor-pointer p-0.5 text-[#86868B] hover:text-[#1D1D1F]"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              </div>
            </Alert>
          );
        })()}
      </div>

      {/* 4-Way Compact Secondary Segmented Switch via Radix Tabs */}
      <Tabs
        value={subTab}
        onValueChange={(v) => setSubTab(v as MemorySubTab)}
        className="flex flex-col gap-3"
      >
        <TabsList className="grid w-full grid-cols-4 text-[11.5px]">
          <TabsTrigger value="active" className="py-1 text-[11.5px]">
            活跃
          </TabsTrigger>
          <TabsTrigger value="soul" className="py-1 text-[11.5px]">
            人格
          </TabsTrigger>
          <TabsTrigger value="journal" className="py-1 text-[11.5px]">
            日记
          </TabsTrigger>
          <TabsTrigger value="archive" className="py-1 text-[11.5px]">
            归档
          </TabsTrigger>
        </TabsList>

        {/* 1. Active Facts View */}
        <TabsContent value="active" className="mt-0 flex flex-col gap-2.5">
          {/* Quick-Add Form */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleAddFact();
            }}
            className="rounded-[12px] bg-white p-2.5 shadow-[var(--sh-card)]"
          >
            <div className="flex items-center gap-1.5">
              <input
                value={factDraft}
                maxLength={BOT_MEMORY_MAX_FACT_CHARS}
                disabled={addingFact}
                onChange={(e) => setFactDraft(e.target.value)}
                placeholder="让它长期记住一条偏好或事实…"
                className="h-7 min-w-0 flex-1 rounded-full bg-[#F5F5F7] px-3 text-[12px] text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:ring-2 focus:ring-[#0071E3]"
              />
              <button
                type="button"
                disabled={addingFact}
                aria-pressed={factPinned}
                title={factPinned ? "已设为固定记忆（永不衰减）" : "点击设为固定记忆（永不衰减）"}
                onClick={() => setFactPinned((v) => !v)}
                className={`grid size-7 shrink-0 cursor-pointer place-items-center rounded-full transition-colors ${
                  factPinned
                    ? "bg-[#EEF5FE] text-[#0071E3]"
                    : "bg-[#F5F5F7] text-[#86868B] hover:text-[#1D1D1F]"
                }`}
              >
                <Pin className="size-3.5" />
              </button>
              <button
                type="submit"
                disabled={addingFact || !factDraft.trim()}
                className="inline-flex h-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[#0071E3] px-3 text-[11.5px] font-medium text-white transition-colors hover:bg-[#0077ED] disabled:bg-[#D2D2D7]"
              >
                {addingFact ? "保存…" : "记住"}
              </button>
            </div>
          </form>

          {sortedActiveFacts.length === 0 ? (
            <Empty className="rounded-[12px] border-none bg-white px-4 py-6 shadow-[var(--sh-card)]">
              <EmptyMedia className="size-9 rounded-xl bg-[#F5F5F7]">
                <Brain className="size-4 text-[#86868B]" />
              </EmptyMedia>
              <EmptyTitle className="text-[12.5px]">暂无活跃长期记忆</EmptyTitle>
              <EmptyDescription className="text-[11.5px]">
                在上方添加关键偏好，或让 Bot 在对话中自动沉淀。
              </EmptyDescription>
            </Empty>
          ) : (
            <div className="flex flex-col gap-2">
              {sortedActiveFacts.map((fact) => {
                const strength = classifyBotMemoryStrength(fact);
                const isEditing = editingFactId === fact.id;
                const isBusy = busyFactId === fact.id;

                return (
                  <div
                    key={fact.id}
                    className="rounded-[12px] bg-white p-3 shadow-[var(--sh-card)]"
                  >
                    {isEditing ? (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          void handleSaveEditFact(fact.id);
                        }}
                        className="flex flex-col gap-2"
                      >
                        <textarea
                          rows={2}
                          maxLength={BOT_MEMORY_MAX_FACT_CHARS}
                          value={editingFactText}
                          disabled={isBusy}
                          onChange={(e) => setEditingFactText(e.target.value)}
                          className="w-full resize-none rounded-[8px] bg-[#F5F5F7] px-2.5 py-1.5 text-[12px] leading-relaxed text-[#1D1D1F] outline-none focus:ring-2 focus:ring-[#0071E3]"
                        />
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => {
                              setEditingFactId(null);
                              setEditingFactText("");
                            }}
                            className="cursor-pointer rounded-full px-2.5 py-0.5 text-[11px] text-[#6E6E73] hover:bg-[#F5F5F7]"
                          >
                            取消
                          </button>
                          <button
                            type="submit"
                            disabled={isBusy || !editingFactText.trim()}
                            className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-[#0071E3] px-2.5 py-0.5 text-[11px] font-medium text-white hover:bg-[#0077ED] disabled:bg-[#D2D2D7]"
                          >
                            <Check className="size-3" />
                            <span>保存</span>
                          </button>
                        </div>
                      </form>
                    ) : (
                      <>
                        <div className="flex items-start justify-between gap-2">
                          <p className="min-w-0 flex-1 break-words text-[12.5px] leading-relaxed text-[#1D1D1F]">
                            {fact.text}
                          </p>
                          {fact.pinned ? (
                            <Badge variant="info" className="shrink-0 px-1.5 text-[10px]">
                              永久
                            </Badge>
                          ) : (
                            <span
                              className={`shrink-0 tabular-nums text-[10.5px] font-medium ${
                                strength.tier === "fading" ? "text-[#D97706]" : "text-[#86868B]"
                              }`}
                            >
                              {strength.label}
                            </span>
                          )}
                        </div>

                        {/* 2px decay strength bar */}
                        <div className="mt-2 h-[2px] w-full overflow-hidden rounded-full bg-[#E8E8ED]">
                          <div
                            className="h-full rounded-full transition-all"
                            style={{
                              width: `${strength.percent}%`,
                              backgroundColor: strength.barColor,
                            }}
                          />
                        </div>

                        <div className="mt-2 flex items-center justify-between gap-2">
                          <span className="tabular-nums text-[10.5px] text-[#86868B]">
                            半衰期 {fact.halfLifeDays}d · 召回 {fact.recallCount}x
                          </span>

                          <div className="flex items-center gap-0.5">
                            <button
                              type="button"
                              disabled={isBusy}
                              aria-label="编辑记忆"
                              title="编辑"
                              onClick={() => {
                                setEditingFactId(fact.id);
                                setEditingFactText(fact.text);
                              }}
                              className="cursor-pointer rounded-md p-1 text-[#86868B] transition-colors hover:bg-[#F5F5F7] hover:text-[#1D1D1F] disabled:opacity-40"
                            >
                              <Pencil className="size-3" />
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              aria-label={fact.pinned ? "取消固定" : "固定记忆"}
                              title={fact.pinned ? "取消固定" : "设为固定（免衰减）"}
                              onClick={() => void handleTogglePin(fact.id, !fact.pinned)}
                              className={`cursor-pointer rounded-md p-1 transition-colors disabled:opacity-40 ${
                                fact.pinned
                                  ? "text-[#0071E3] hover:bg-[#EEF5FE]"
                                  : "text-[#86868B] hover:bg-[#F5F5F7] hover:text-[#1D1D1F]"
                              }`}
                            >
                              <Pin className="size-3" />
                            </button>
                            <button
                              type="button"
                              disabled={isBusy || fact.pinned}
                              aria-label="移入冷归档"
                              title={
                                fact.pinned ? "固定记忆需先取消固定才可归档" : "移入冷归档"
                              }
                              onClick={() => void handleArchiveFact(fact.id)}
                              className="cursor-pointer rounded-md p-1 text-[#86868B] transition-colors hover:bg-[#F5F5F7] hover:text-[#D70015] disabled:opacity-30"
                            >
                              <Archive className="size-3" />
                            </button>
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </TabsContent>

        {/* 2. Soul (`SOUL.md`) View */}
        <TabsContent value="soul" className="mt-0">
          <div className="rounded-[12px] bg-white p-3 shadow-[var(--sh-card)]">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12px] font-semibold text-[#1D1D1F]">
                人格与原则（SOUL.md）
              </span>
              {isSoulDirty && (
                <Badge variant="warning" className="text-[10.5px]">
                  未保存
                </Badge>
              )}
            </div>
            <p className="mt-1 text-[11px] leading-relaxed text-[#6E6E73]">
              定义身份定位、表达风格与固定红线，永不衰减，换底层框架后仍自动生效。
            </p>
            <textarea
              rows={10}
              maxLength={BOT_MEMORY_MAX_SOUL_CHARS}
              value={soulText}
              disabled={savingSoul}
              onChange={(e) =>
                setSoulState({ botId, text: e.target.value, dirty: true })
              }
              placeholder="例如：回复结论先行、遵守项目架构红线、严禁擅自重启宿主机服务…"
              className="mt-2.5 block w-full resize-y rounded-[10px] bg-[#F5F5F7] p-2.5 text-[12px] leading-relaxed text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:ring-2 focus:ring-[#0071E3]"
            />
            <div className="mt-2.5 flex items-center justify-between gap-2">
              <span
                className={`tabular-nums text-[11px] ${
                  soulText.length >= BOT_MEMORY_MAX_SOUL_CHARS * 0.9
                    ? "text-[#D97706]"
                    : "text-[#86868B]"
                }`}
              >
                {soulText.length} / {BOT_MEMORY_MAX_SOUL_CHARS}
              </span>
              <button
                type="button"
                disabled={savingSoul || !isSoulDirty}
                onClick={() => void handleSaveSoul()}
                className="inline-flex h-7 cursor-pointer items-center justify-center rounded-full bg-[#0071E3] px-3.5 text-[11.5px] font-medium text-white transition-colors hover:bg-[#0077ED] disabled:bg-[#D2D2D7]"
              >
                {savingSoul ? "保存中…" : "保存原则"}
              </button>
            </div>
          </div>
        </TabsContent>

        {/* 3. Work Journal (`journal`) View */}
        <TabsContent value="journal" className="mt-0 flex flex-col gap-2.5">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleAppendJournal();
            }}
            className="rounded-[12px] bg-white p-2.5 shadow-[var(--sh-card)]"
          >
            <div className="flex items-center gap-1.5">
              <input
                value={journalDraft}
                maxLength={BOT_MEMORY_MAX_JOURNAL_ENTRY_CHARS}
                disabled={savingJournal}
                onChange={(e) => setJournalDraft(e.target.value)}
                placeholder="记入今日日记…"
                className="h-7 min-w-0 flex-1 rounded-full bg-[#F5F5F7] px-3 text-[12px] text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:ring-2 focus:ring-[#0071E3]"
              />
              <button
                type="submit"
                disabled={savingJournal || !journalDraft.trim()}
                className="inline-flex h-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[#0071E3] px-3 text-[11.5px] font-medium text-white transition-colors hover:bg-[#0077ED] disabled:bg-[#D2D2D7]"
              >
                {savingJournal ? "记录…" : "记录"}
              </button>
            </div>
          </form>

          {!snapshot || snapshot.recentJournals.length === 0 ? (
            <Empty className="rounded-[12px] border-none bg-white px-4 py-6 shadow-[var(--sh-card)]">
              <EmptyMedia className="size-9 rounded-xl bg-[#F5F5F7]">
                <BookOpen className="size-4 text-[#86868B]" />
              </EmptyMedia>
              <EmptyTitle className="text-[12.5px]">近 7 天暂无工作日记</EmptyTitle>
              <EmptyDescription className="text-[11.5px]">
                记录关键进展与踩坑，夜间睡眠整理会自动提炼为长期记忆。
              </EmptyDescription>
            </Empty>
          ) : (
            <div className="flex flex-col gap-2">
              {snapshot.recentJournals.map((day, idx) => {
                const isOpen =
                  day.date in journalOverrides ? Boolean(journalOverrides[day.date]) : idx === 0;
                return (
                  <Collapsible
                    key={day.date}
                    open={isOpen}
                    onOpenChange={() => toggleJournalDay(day.date, isOpen)}
                    className="overflow-hidden rounded-[12px] bg-white shadow-[var(--sh-card)]"
                  >
                    <CollapsibleTrigger asChild>
                      <button
                        type="button"
                        className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2.5 text-left transition-colors hover:bg-[#F5F5F7]/60"
                      >
                        <div className="flex items-center gap-1.5">
                          {isOpen ? (
                            <ChevronDown className="size-3.5 text-[#86868B]" />
                          ) : (
                            <ChevronRight className="size-3.5 text-[#86868B]" />
                          )}
                          <span className="font-mono text-[12px] font-medium tabular-nums text-[#1D1D1F]">
                            {day.date}
                          </span>
                        </div>
                        <span className="tabular-nums text-[11px] text-[#86868B]">
                          {day.lineCount} 条
                        </span>
                      </button>
                    </CollapsibleTrigger>

                    <CollapsibleContent>
                      <div className="flex flex-col gap-1.5 border-t border-[#E8E8ED] px-3 py-2.5">
                        {day.entries.map((line, lineIdx) => (
                          <p
                            key={`${day.date}-${lineIdx}`}
                            className="break-words text-[11.5px] leading-relaxed text-[#424245]"
                          >
                            {line}
                          </p>
                        ))}
                      </div>
                    </CollapsibleContent>
                  </Collapsible>
                );
              })}
            </div>
          )}
        </TabsContent>

        {/* 4. Cold Archive & Change History View */}
        <TabsContent value="archive" className="mt-0 flex flex-col gap-3">
          {/* Cold Archive Section */}
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between px-0.5 text-[11px] text-[#6E6E73]">
              <span>冷归档（{snapshot?.archivedFacts.length ?? 0}）</span>
              <span className="text-[10.5px] text-[#86868B]">复活后自动强化回活跃库</span>
            </div>

            {!snapshot || snapshot.archivedFacts.length === 0 ? (
              <Empty className="rounded-[12px] border-none bg-white px-4 py-5 shadow-[var(--sh-card)]">
                <EmptyMedia className="size-8 rounded-xl bg-[#F5F5F7]">
                  <Archive className="size-4 text-[#86868B]" />
                </EmptyMedia>
                <EmptyDescription className="text-[12px]">暂无冷归档记忆</EmptyDescription>
              </Empty>
            ) : (
              snapshot.archivedFacts.map((fact) => {
                const isBusy = busyFactId === fact.id;
                const confirming = confirmDeleteId === fact.id;
                return (
                  <div
                    key={fact.id}
                    className="rounded-[12px] bg-white p-3 shadow-[var(--sh-card)]"
                  >
                    <p className="break-words text-[12px] leading-relaxed text-[#6E6E73]">
                      {fact.text}
                    </p>
                    <div className="mt-2 flex items-center justify-between gap-2">
                      <Badge variant="secondary" className="text-[10px]">
                        {formatBotMemoryArchiveReason(fact.archivedReason)}
                      </Badge>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleReviveFact(fact.id)}
                          className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-[#0071E3] px-2.5 py-0.5 text-[11px] font-medium text-white transition-colors hover:bg-[#0077ED] disabled:opacity-50"
                        >
                          <RotateCcw className="size-2.5" />
                          <span>复活</span>
                        </button>
                        {confirming ? (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handlePermanentDeleteFact(fact.id)}
                            className="cursor-pointer rounded-full bg-[#FFF0F1] px-2 py-0.5 text-[10.5px] font-medium text-[#D70015] hover:bg-[#FFE0E3] disabled:opacity-50"
                          >
                            确认移除
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={isBusy}
                            aria-label="彻底移除记忆"
                            title="彻底移除"
                            onClick={() => setConfirmDeleteId(fact.id)}
                            className="cursor-pointer rounded-md p-1 text-[#86868B] transition-colors hover:bg-[#F5F5F7] hover:text-[#D70015] disabled:opacity-40"
                          >
                            <Trash2 className="size-3" />
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Recent Change History Section */}
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-1.5 px-0.5 text-[11px] text-[#6E6E73]">
              <History className="size-3 text-[#86868B]" />
              <span>最近变更历史（{snapshot?.history.length ?? 0}）</span>
            </div>

            {!snapshot || snapshot.history.length === 0 ? (
              <Empty className="rounded-[12px] border-none bg-white px-4 py-4 shadow-[var(--sh-card)]">
                <EmptyDescription className="text-[11.5px]">暂无变更记录</EmptyDescription>
              </Empty>
            ) : (
              <div className="divide-y divide-[#E8E8ED] rounded-[12px] bg-white shadow-[var(--sh-card)]">
                {snapshot.history.map((item) => {
                  const isUndoing = undoingHistoryId === item.id;
                  const canUndoNow = item.canUndo && !item.undoneAt;
                  return (
                    <div key={item.id} className="px-3 py-2.5">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 text-[10.5px] text-[#86868B]">
                            <span className="font-medium text-[#424245]">
                              {formatBotMemoryHistoryKind(item.kind)}
                            </span>
                            <span>·</span>
                            <span>{formatActorLabel(item.actor)}</span>
                            <span>·</span>
                            <span className="tabular-nums">
                              {formatShortTimestamp(item.ts)}
                            </span>
                          </div>
                          <p className="mt-0.5 break-words text-[11.5px] leading-snug text-[#1D1D1F]">
                            {item.summary}
                          </p>
                        </div>
                        {canUndoNow ? (
                          <button
                            type="button"
                            disabled={isUndoing}
                            onClick={() => void handleUndoHistory(item.id)}
                            className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded-full bg-[#F5F5F7] px-2 py-0.5 text-[10.5px] font-medium text-[#0066CC] transition-colors hover:bg-[#EEF5FE] disabled:opacity-50"
                          >
                            <RotateCcw className="size-2.5" />
                            <span>{isUndoing ? "撤销…" : "撤销"}</span>
                          </button>
                        ) : item.undoneAt ? (
                          <span className="shrink-0 text-[10.5px] text-[#86868B]">已撤销</span>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}
