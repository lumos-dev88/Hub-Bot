import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import {
  ArrowUp,
  AtSign,
  Hash,
  Layers,
  Loader2,
  Lock,
  RefreshCw,
  UserRound,
} from "lucide-react";
import { Avatar } from "@/icons";
import type { BotConfig, BotRoleTier } from "@/features/bots/catalog";
import {
  MAX_GROUP_MESSAGE_LEN,
  applyGroupMentionSelection,
  detectGroupMentionTrigger,
  extractGroupMentionNames,
  tokenizeGroupMessageText,
  type GroupBotCursorStatus,
  type GroupMessageKind,
  type GroupMessageRecord,
} from "./api";
import { useDesktopStore } from "./useDesktopStore";

export interface ProjectGroupViewProps {
  workspaceId: string;
  workspaceName: string;
  bots: BotConfig[];
  hubLocked?: boolean;
  onOpenBlackboard?: () => void;
  onNavigateToBot?: (botId: string) => void;
}

const KIND_OPTIONS: Array<{
  id: GroupMessageKind;
  label: string;
  badgeClass: string;
}> = [
  { id: "update", label: "进展", badgeClass: "bg-[#F5F5F7] text-[#6E6E73]" },
  { id: "decision", label: "拍板", badgeClass: "bg-[#EEF5FE] text-[#0066CC]" },
  { id: "question", label: "提问", badgeClass: "bg-[#FFF4E5] text-[#B64400]" },
  { id: "notice", label: "公告", badgeClass: "bg-[#F5F5F7] text-[#424245]" },
];

function getKindMeta(kind: GroupMessageKind) {
  return KIND_OPTIONS.find((item) => item.id === kind) ?? KIND_OPTIONS[0]!;
}

function formatTierLabel(
  senderType: GroupMessageRecord["senderType"],
  senderTier?: BotRoleTier | "human",
): string {
  if (senderType === "human" || senderTier === "human") return "L0";
  if (senderType === "system") return "系统";
  if (senderTier === "leader") return "L1";
  if (senderTier === "lead") return "L2";
  return "L3";
}

function formatGroupTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${month}-${day} ${hh}:${mm}`;
}

/**
 * HUB-18 `# 项目同步群` — Apple `suzhe-ui` Light-First Workspace Sync Group View.
 *   - 48px frosted top bar + compact Listener Sync Strip (click pill to insert `@BotName `)
 *   - Clean timeline with tier badges, kind pills, `#seq`, `@mention` blue highlights, and clickable `blackboardRefs`
 *   - Bottom composer with kind switcher, `@` frosted popover with keyboard nav, live wake preview, and `hubLocked` guard
 */
export function ProjectGroupView({
  workspaceId,
  workspaceName,
  bots,
  hubLocked = false,
  onOpenBlackboard,
  onNavigateToBot,
}: ProjectGroupViewProps) {
  const groupMessages = useDesktopStore((s) => s.groupMessages);
  const groupLatestSeq = useDesktopStore((s) => s.groupLatestSeq);
  const groupMembers = useDesktopStore((s) => s.groupMembers);
  const loadingGroup = useDesktopStore((s) => s.loadingGroup);
  const refreshGroupMessages = useDesktopStore((s) => s.refreshGroupMessages);
  const postGroupMessage = useDesktopStore((s) => s.postGroupMessage);

  const [draftState, setDraftState] = useState<{ wsId: string; text: string }>({
    wsId: workspaceId,
    text: "",
  });
  const [kind, setKind] = useState<GroupMessageKind>("update");
  const [cursorPos, setCursorPos] = useState(0);
  const [menuIdx, setMenuIdx] = useState(0);
  const [sending, setSending] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const draft = draftState.wsId === workspaceId ? draftState.text : "";

  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);

  const enabledBots = useMemo(
    () => bots.filter((b) => b.enabled !== false && b.status !== "paused"),
    [bots],
  );

  // Merge backend cursor statuses with local workspace bots so listener strip stays visible even before first message
  const listenerStatuses = useMemo<GroupBotCursorStatus[]>(() => {
    if (groupMembers.length > 0) return groupMembers;
    return bots.map((b) => ({
      botId: b.id,
      botName: b.name,
      tier: b.tier,
      enabled: b.enabled !== false && b.status !== "paused",
      lastReadSeq: groupLatestSeq,
      unreadCount: 0,
      synced: true,
    }));
  }, [groupMembers, bots, groupLatestSeq]);

  // Auto-resize textarea up to 160px
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(160, Math.max(40, el.scrollHeight))}px`;
  }, [draft]);

  // Keep scrolled to latest message when new messages arrive or workspace changes
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const raf = requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight;
    });
    return () => cancelAnimationFrame(raf);
  }, [workspaceId, groupMessages.length]);

  const mentionTrigger = useMemo(
    () => detectGroupMentionTrigger(draft, cursorPos),
    [draft, cursorPos],
  );

  const mentionCandidates = useMemo(() => {
    if (!mentionTrigger) return [];
    const q = mentionTrigger.query.trim().toLowerCase();
    return enabledBots.filter(
      (b) =>
        !q ||
        b.name.toLowerCase().includes(q) ||
        (b.roleTitle ?? "").toLowerCase().includes(q) ||
        b.tier.toLowerCase().includes(q),
    );
  }, [mentionTrigger, enabledBots]);

  const safeMenuIdx =
    mentionCandidates.length > 0 ? Math.min(menuIdx, mentionCandidates.length - 1) : 0;

  const resolvedMentions = useMemo(
    () => extractGroupMentionNames(draft, enabledBots),
    [draft, enabledBots],
  );

  function setDraftText(nextText: string) {
    setDraftState({ wsId: workspaceId, text: nextText });
  }

  function insertBotMention(botName: string) {
    if (hubLocked) return;
    const el = textareaRef.current;
    const start = el?.selectionStart ?? draft.length;
    const end = el?.selectionEnd ?? draft.length;
    const before = draft.slice(0, start);
    const after = draft.slice(end);
    const needsLeadingSpace = before.length > 0 && !/\s$/.test(before);
    const snippet = `${needsLeadingSpace ? " " : ""}@${botName} `;
    const next = `${before}${snippet}${after}`;
    const nextCursor = before.length + snippet.length;
    setDraftText(next);
    setCursorPos(nextCursor);
    setMenuIdx(0);
    requestAnimationFrame(() => {
      const target = textareaRef.current;
      if (target) {
        target.focus();
        target.setSelectionRange(nextCursor, nextCursor);
      }
    });
  }

  function triggerAtPopover() {
    if (hubLocked) return;
    const el = textareaRef.current;
    const pos = el?.selectionStart ?? draft.length;
    const before = draft.slice(0, pos);
    const after = draft.slice(pos);
    const needsLeadingSpace = before.length > 0 && !/\s$/.test(before);
    const insertion = `${needsLeadingSpace ? " " : ""}@`;
    const next = `${before}${insertion}${after}`;
    const nextCursor = before.length + insertion.length;
    setDraftText(next);
    setCursorPos(nextCursor);
    setMenuIdx(0);
    requestAnimationFrame(() => {
      const target = textareaRef.current;
      if (target) {
        target.focus();
        target.setSelectionRange(nextCursor, nextCursor);
      }
    });
  }

  function selectMentionCandidate(idx: number) {
    if (!mentionTrigger || !mentionCandidates[idx]) return;
    const chosen = mentionCandidates[idx]!;
    const { nextValue, nextCursor } = applyGroupMentionSelection(
      draft,
      cursorPos,
      mentionTrigger.triggerIndex,
      chosen.name,
    );
    setDraftText(nextValue);
    setCursorPos(nextCursor);
    setMenuIdx(0);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      }
    });
  }

  async function handleSubmit() {
    const trimmed = draft.trim();
    if (!trimmed || sending || hubLocked) return;
    setSending(true);
    setSubmitError(null);
    try {
      await postGroupMessage(workspaceId, {
        text: trimmed,
        kind,
        ...(resolvedMentions.length > 0
          ? { mentions: resolvedMentions.map((m) => m.id) }
          : {}),
      });
      setDraftText("");
      setCursorPos(0);
      setMenuIdx(0);
    } catch (err) {
      setSubmitError(err instanceof Error && err.message ? err.message : "发送群消息失败");
    } finally {
      setSending(false);
    }
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (mentionCandidates.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMenuIdx((i) => (i + 1) % mentionCandidates.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMenuIdx((i) => (i - 1 + mentionCandidates.length) % mentionCandidates.length);
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey)) {
        e.preventDefault();
        selectMentionCandidate(safeMenuIdx);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setCursorPos(0);
        return;
      }
    }

    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void handleSubmit();
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-[#FFFFFF] text-[#1D1D1F] tracking-normal">
      {/* 48px Apple Frosted Header + Listener Sync Strip */}
      <header className="flex h-12 shrink-0 items-center gap-3 border-b border-[#E8E8ED] bg-white/95 px-6 backdrop-blur-xl">
        <div className="flex shrink-0 items-baseline gap-2">
          <span className="inline-flex items-center gap-1 text-[15px] font-semibold text-[#1D1D1F]">
            <Hash className="size-4 text-[#0071E3]" />
            <span>项目同步群</span>
          </span>
          <span className="text-[13px] text-[#6E6E73]">{workspaceName}</span>
          <span className="hidden text-[11.5px] text-[#86868B] lg:inline">
            · 默认闭麦省 Token · @点名开麦
          </span>
        </div>

        <div className="flex-1" />

        {/* Listener Cursor Sync Strip */}
        <div
          aria-label="成员同步状态"
          className="flex min-w-0 items-center gap-1.5 overflow-x-auto py-1"
        >
          {listenerStatuses.map((member) => {
            const hasUnread = member.unreadCount > 0 && !member.synced;
            return (
              <button
                key={member.botId}
                type="button"
                disabled={hubLocked || !member.enabled}
                title={
                  member.enabled
                    ? `点击在输入框插入 @${member.botName}（已读游标 #${member.lastReadSeq}）`
                    : `${member.botName} 当前已暂停`
                }
                onClick={() => insertBotMention(member.botName)}
                className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] transition-colors disabled:opacity-45 ${
                  hasUnread
                    ? "bg-[#EEF5FE] font-medium text-[#0066CC] hover:bg-[#DCEBFC]"
                    : "bg-[#F5F5F7] text-[#6E6E73] hover:bg-[#E8E8ED] hover:text-[#1D1D1F]"
                }`}
              >
                <span className="max-w-[88px] truncate">{member.botName}</span>
                <span className="tabular-nums opacity-85">
                  {hasUnread ? `待同步 ${member.unreadCount}` : "已同步"}
                </span>
              </button>
            );
          })}
        </div>

        <button
          type="button"
          disabled={loadingGroup}
          aria-label="刷新群消息"
          title="刷新群消息与游标状态"
          onClick={() => void refreshGroupMessages(workspaceId)}
          className="grid size-7 shrink-0 place-items-center rounded-full text-[#6E6E73] transition-colors hover:bg-[#F5F5F7] hover:text-[#1D1D1F] disabled:opacity-45"
        >
          <RefreshCw className={`size-3.5 ${loadingGroup ? "animate-spin" : ""}`} />
        </button>
      </header>

      {hubLocked && (
        <div className="flex items-center justify-center gap-1.5 border-b border-[#E8E8ED] bg-[#FFF4E5] px-4 py-2 text-xs text-[#B64400]">
          <Lock className="size-3.5 shrink-0" />
          <span>Hub 当前处于紧急锁定状态，已暂停群内发言（可只读浏览历史同步记录）。</span>
        </div>
      )}

      {/* Message Timeline */}
      <div
        ref={scrollRef}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
      >
        <div
          className={`mx-auto flex w-full max-w-[760px] flex-col px-6 pt-6 ${
            groupMessages.length === 0 ? "min-h-full justify-center pb-8" : "gap-3 pb-6"
          }`}
        >
          {groupMessages.length === 0 ? (
            <div className="my-auto py-8 text-center">
              <div className="mx-auto grid size-11 place-items-center rounded-2xl bg-[#F5F5F7] text-[#0071E3]">
                <Hash className="size-5" />
              </div>
              <p className="mt-3 text-[16px] font-semibold text-[#1D1D1F]">
                # {workspaceName} · 项目同步群
              </p>
              <p className="mx-auto mt-1.5 max-w-md text-[13px] leading-relaxed text-[#6E6E73]">
                普通发言默认全员闭麦零 Token 消耗，所有成员下次被唤醒时自动按游标增量同频；需要某位成员立即回应时，输入{" "}
                <span className="rounded bg-[#EEF5FE] px-1.5 py-0.5 font-mono text-[12px] text-[#0066CC]">
                  @Bot名
                </span>{" "}
                即可点名开麦。
              </p>
              {enabledBots.length > 0 && !hubLocked && (
                <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
                  {enabledBots.slice(0, 6).map((bot) => (
                    <button
                      key={bot.id}
                      type="button"
                      onClick={() => insertBotMention(bot.name)}
                      className="inline-flex items-center gap-1.5 rounded-full bg-[#F5F5F7] px-3 py-1.5 text-[12px] font-medium text-[#1D1D1F] transition-colors hover:bg-[#EEF5FE] hover:text-[#0066CC]"
                    >
                      <Avatar
                        ai={{ seed: bot.avatarSeed, shape: bot.avatarShape, name: bot.name }}
                        size={18}
                      />
                      <span>@{bot.name}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            groupMessages.map((msg) => {
              const botMeta = msg.senderType === "bot" ? botById.get(msg.senderId) : undefined;
              const kindMeta = getKindMeta(msg.kind);
              const tierLabel = formatTierLabel(msg.senderType, msg.senderTier ?? botMeta?.tier);
              const segments = tokenizeGroupMessageText(msg.text, msg.mentionNames);

              return (
                <article
                  key={msg.id}
                  data-group-seq={msg.seq}
                  className="rounded-[14px] border border-[#E8E8ED] bg-[#FFFFFF] px-4 py-3 transition-colors hover:border-[#D2D2D7]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      {botMeta ? (
                        <Avatar
                          ai={{
                            seed: botMeta.avatarSeed,
                            shape: botMeta.avatarShape,
                            name: botMeta.name,
                          }}
                          size={24}
                        />
                      ) : (
                        <span className="grid size-6 shrink-0 place-items-center rounded-full bg-[#1D1D1F] text-[11px] font-semibold text-white">
                          {msg.senderType === "human" ? "老" : <UserRound className="size-3.5" />}
                        </span>
                      )}

                      {msg.senderType === "bot" && onNavigateToBot ? (
                        <button
                          type="button"
                          onClick={() => onNavigateToBot(msg.senderId)}
                          className="truncate text-[13px] font-semibold text-[#1D1D1F] hover:text-[#0066CC]"
                        >
                          {msg.senderName}
                        </button>
                      ) : (
                        <span className="truncate text-[13px] font-semibold text-[#1D1D1F]">
                          {msg.senderName}
                        </span>
                      )}

                      <span className="shrink-0 rounded-full bg-[#F5F5F7] px-1.5 py-0.5 text-[10px] font-medium text-[#6E6E73]">
                        {tierLabel}
                      </span>

                      <span
                        className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${kindMeta.badgeClass}`}
                      >
                        {kindMeta.label}
                      </span>
                    </div>

                    <div className="flex shrink-0 items-center gap-2 text-[11px] tabular-nums text-[#86868B]">
                      <span className="font-mono">#{msg.seq}</span>
                      <span>{formatGroupTime(msg.ts)}</span>
                    </div>
                  </div>

                  <div className="mt-2 whitespace-pre-wrap break-words text-[13.5px] leading-[1.6] text-[#1D1D1F]">
                    {segments.map((seg, idx) =>
                      seg.type === "mention" ? (
                        <span
                          key={`${msg.id}-seg-${idx}`}
                          className="mx-0.5 inline-block rounded-md bg-[#EEF5FE] px-1.5 py-0.2 text-[12.5px] font-medium text-[#0066CC]"
                        >
                          {seg.value}
                        </span>
                      ) : (
                        <span key={`${msg.id}-seg-${idx}`}>{seg.value}</span>
                      ),
                    )}
                  </div>

                  {msg.blackboardRefs && msg.blackboardRefs.length > 0 && (
                    <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                      {msg.blackboardRefs.map((refKey) => (
                        <button
                          key={refKey}
                          type="button"
                          onClick={() => onOpenBlackboard?.()}
                          className="inline-flex items-center gap-1 rounded-full bg-[#F5F5F7] px-2.5 py-0.5 font-mono text-[11px] text-[#0066CC] transition-colors hover:bg-[#EEF5FE]"
                        >
                          <Layers className="size-3 shrink-0 opacity-75" />
                          <span>{refKey}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </article>
              );
            })
          )}
        </div>
      </div>

      {/* Bottom @Mention Composer (16px bottom margin aligned with WorkspaceSwitcher) */}
      <div className="shrink-0 bg-[#FFFFFF] px-6 pt-1 pb-4">
        <div className="relative mx-auto w-full max-w-[760px]">
          {/* Apple Frosted `@` Mention Autocomplete Popover */}
          {mentionCandidates.length > 0 && !hubLocked && (
            <div
              role="listbox"
              aria-label="点名项目成员"
              className="absolute bottom-full left-0 z-30 mb-2 w-72 max-w-full overflow-hidden rounded-[12px] border border-[#E8E8ED] bg-white/95 p-1.5 shadow-[var(--sh-popover)] backdrop-blur-xl"
            >
              <div className="px-2 py-1 text-[10.5px] font-medium text-[#86868B]">
                点名开麦（↑↓ 选择 · Enter / Tab 确认）
              </div>
              {mentionCandidates.map((candidate, idx) => (
                <button
                  key={candidate.id}
                  type="button"
                  role="option"
                  aria-selected={idx === safeMenuIdx}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    selectMentionCandidate(idx);
                  }}
                  className={`flex w-full items-center gap-2 rounded-[9px] px-2.5 py-1.5 text-left text-[12.5px] transition-colors ${
                    idx === safeMenuIdx
                      ? "bg-[#EEF5FE] text-[#0066CC]"
                      : "text-[#1D1D1F] hover:bg-[#F5F5F7]"
                  }`}
                >
                  <Avatar
                    ai={{
                      seed: candidate.avatarSeed,
                      shape: candidate.avatarShape,
                      name: candidate.name,
                    }}
                    size={20}
                  />
                  <span className="truncate font-medium">{candidate.name}</span>
                  <span className="ml-auto shrink-0 text-[11px] text-[#86868B]">
                    {candidate.roleTitle ||
                      (candidate.tier === "leader"
                        ? "L1"
                        : candidate.tier === "lead"
                          ? "L2"
                          : "L3")}
                  </span>
                </button>
              ))}
            </div>
          )}

          {/* Inset #F5F5F7 Card (no drop shadow on white, crisp 2px Apple Blue focus ring) */}
          <div
            className={`rounded-[18px] bg-[#F5F5F7] px-3.5 pt-2.5 pb-2.5 transition-shadow ${
              hubLocked
                ? "opacity-60"
                : "focus-within:ring-2 focus-within:ring-[#0071E3]"
            }`}
          >
            {/* Top compact toolbar: kind switcher pills + @ mention shortcut */}
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1">
                {KIND_OPTIONS.map((opt) => {
                  const active = kind === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={hubLocked || sending}
                      onClick={() => setKind(opt.id)}
                      className={`h-6 rounded-full px-2.5 text-[11.5px] font-medium transition-all ${
                        active
                          ? "bg-white text-[#1D1D1F] shadow-[var(--sh-card)]"
                          : "text-[#6E6E73] hover:bg-black/[.04] hover:text-[#1D1D1F]"
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}

                <button
                  type="button"
                  disabled={hubLocked || sending || enabledBots.length === 0}
                  onClick={triggerAtPopover}
                  title="点名同项目成员开麦发言"
                  className="ml-1 inline-flex h-6 items-center gap-1 rounded-full px-2 text-[11.5px] font-medium text-[#0066CC] transition-colors hover:bg-black/[.05] disabled:opacity-40"
                >
                  <AtSign className="size-3" />
                  <span>点名</span>
                </button>
              </div>

              <span className="tabular-nums text-[11px] text-[#86868B]">
                {draft.length} / {MAX_GROUP_MESSAGE_LEN}
              </span>
            </div>

            <textarea
              ref={textareaRef}
              rows={1}
              maxLength={MAX_GROUP_MESSAGE_LEN}
              disabled={hubLocked || sending}
              value={draft}
              onChange={(e) => {
                setDraftText(e.target.value);
                setCursorPos(e.target.selectionStart ?? e.target.value.length);
                setMenuIdx(0);
              }}
              onClick={(e) => setCursorPos(e.currentTarget.selectionStart ?? 0)}
              onKeyUp={(e) => setCursorPos(e.currentTarget.selectionStart ?? 0)}
              onKeyDown={handleKeyDown}
              placeholder={
                hubLocked
                  ? "Hub 已锁定，暂不可发言…"
                  : `在 #${workspaceName} 同步群发言，输入 @ 点名成员开麦（Enter 发送，Shift+Enter 换行）…`
              }
              className="block max-h-[160px] w-full resize-none bg-transparent text-[14px] leading-[1.55] text-[#1D1D1F] placeholder:text-[#86868B] focus:outline-none"
            />

            {submitError && (
              <div className="mt-1.5 text-[11.5px] text-[#D70015]">{submitError}</div>
            )}

            <div className="mt-2 flex items-center justify-between gap-2">
              <div className="min-w-0 truncate text-[11.5px]">
                {resolvedMentions.length > 0 ? (
                  <span className="font-medium text-[#0066CC]">
                    将点名开麦：{resolvedMentions.map((m) => `@${m.name}`).join("、")}
                  </span>
                ) : (
                  <span className="text-[#86868B]">
                    全员静默倾听 · 下次唤醒自动增量同频
                  </span>
                )}
              </div>

              <button
                type="button"
                disabled={hubLocked || sending || !draft.trim()}
                aria-label="发送群消息"
                title="发送（Enter）"
                onClick={() => void handleSubmit()}
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-[#0071E3] px-3 text-[12px] font-medium text-white transition-colors hover:bg-[#0077ED] disabled:bg-[#D2D2D7]"
              >
                {sending ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <ArrowUp className="size-3.5" />
                )}
                <span>{sending ? "发送中" : "发送"}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
