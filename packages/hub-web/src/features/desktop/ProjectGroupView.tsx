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
  MessageSquareText,
  RefreshCw,
  UserRound,
  Users,
} from "lucide-react";
import { Avatar } from "@/icons";
import { Badge } from "@/components/ui/badge";
import type { BotConfig, BotRoleTier } from "@/features/bots/catalog";
import { MessageSpeakControl } from "@/features/native-chat/MessageSpeakControl";
import { globalTtsPlayer } from "@/features/native-chat/useTtsPlayer";
import {
  MAX_GROUP_MESSAGE_LEN,
  applyGroupMentionSelection,
  detectGroupMentionTrigger,
  extractGroupMentionNames,
  hasGroupMentionAll,
  isGroupMentionAllQuery,
  tokenizeGroupMessageText,
  type GroupBotCursorStatus,
  type GroupDiscussionTopic,
  type GroupMessageKind,
  type GroupMessageRecord,
} from "./api";
import {
  deriveGroupChannels,
  getChannelScopedBots,
  resolveActiveGroupChannel,
} from "./group-channels";
import { useDesktopStore } from "./useDesktopStore";

export interface ProjectGroupViewProps {
  workspaceId: string;
  workspaceName: string;
  bots: BotConfig[];
  hubLocked?: boolean;
  onOpenBlackboard?: () => void;
  onNavigateToBot?: (botId: string) => void;
  onOpenTtsSettings?: () => void;
}

type MentionCandidate =
  | { kind: "all"; key: "__all__"; insertText: "全员" }
  | { kind: "bot"; key: string; bot: BotConfig; insertText: string };

const KIND_OPTIONS: Array<{
  id: GroupMessageKind;
  label: string;
  badgeClass: string;
}> = [
  { id: "update", label: "进展", badgeClass: "bg-[#F5F5F7] text-[#6E6E73]" },
  {
    id: "discussion",
    label: "讨论",
    badgeClass: "bg-[#EEF5FE] text-[#0071E3] ring-1 ring-inset ring-[#0071E3]/15",
  },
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
 * HUB-18 / HUB-20 / HUB-45 `# 项目群聊` — Apple `suzhe-ui` Light-First Two-Tier Group View.
 *   - 48px frosted top bar + compact Listener Sync Strip (scoped to active channel)
 *   - Compact Apple two-tier channel switcher bar (`# 项目大群` + L1 `# <名称> · 部门群`) with member counts & per-channel unread badges
 *   - Active roundtable discussion progress strip (`#F5F5F7`, shown strictly when open/summarizing in active channel)
 *   - Clean timeline with tier badges, kind pills (`讨论`), `#seq`, `@全员` `#0071E3` highlights, and clickable `blackboardRefs`
 *   - Bottom composer with kind switcher (`讨论`), channel-scoped `@` frosted popover pinning `@全员`, live wake preview, and `hubLocked` guard
 */
export function ProjectGroupView({
  workspaceId,
  workspaceName,
  bots,
  hubLocked = false,
  onOpenBlackboard,
  onNavigateToBot,
  onOpenTtsSettings,
}: ProjectGroupViewProps) {
  const activeGroupChannelId = useDesktopStore((s) => s.activeGroupChannelId);
  const groupChannels = useDesktopStore((s) => s.groupChannels);
  const groupUnreadByChannel = useDesktopStore((s) => s.groupUnreadByChannel);
  const groupMessages = useDesktopStore((s) => s.groupMessages);
  const groupLatestSeq = useDesktopStore((s) => s.groupLatestSeq);
  const groupMembers = useDesktopStore((s) => s.groupMembers);
  const activeTopics = useDesktopStore((s) => s.activeTopics);
  const loadingGroup = useDesktopStore((s) => s.loadingGroup);
  const setActiveGroupChannel = useDesktopStore((s) => s.setActiveGroupChannel);
  const refreshGroupMessages = useDesktopStore((s) => s.refreshGroupMessages);
  const postGroupMessage = useDesktopStore((s) => s.postGroupMessage);
  const summarizeGroupTopic = useDesktopStore((s) => s.summarizeGroupTopic);
  const closeGroupTopic = useDesktopStore((s) => s.closeGroupTopic);

  const channels = useMemo(
    () => deriveGroupChannels(groupChannels, bots, groupLatestSeq),
    [groupChannels, bots, groupLatestSeq],
  );

  const activeChannel = useMemo(
    () => resolveActiveGroupChannel(channels, activeGroupChannelId),
    [channels, activeGroupChannelId],
  );
  const isDepartmentChannel = activeChannel.scope === "department";

  const draftScopeKey = `${workspaceId}:${activeChannel.id}`;
  const [draftState, setDraftState] = useState<{ scopeKey: string; text: string }>({
    scopeKey: draftScopeKey,
    text: "",
  });
  const [kind, setKind] = useState<GroupMessageKind>("update");
  const [cursorPos, setCursorPos] = useState(0);
  const [menuIdx, setMenuIdx] = useState(0);
  const [sending, setSending] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [topicActionBusy, setTopicActionBusy] = useState<
    Record<string, "summarize" | "close">
  >({});
  const [topicActionError, setTopicActionError] = useState<string | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const draft = draftState.scopeKey === draftScopeKey ? draftState.text : "";

  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);

  const channelBots = useMemo(
    () => getChannelScopedBots(activeChannel, bots, groupMembers),
    [activeChannel, bots, groupMembers],
  );

  const enabledBots = useMemo(
    () => channelBots.filter((b) => b.enabled !== false && b.status !== "paused"),
    [channelBots],
  );

  // Merge backend cursor statuses with channel-scoped workspace bots so listener strip stays visible even before first message
  const listenerStatuses = useMemo<GroupBotCursorStatus[]>(() => {
    if (groupMembers.length > 0) return groupMembers;
    return channelBots.map((b) => ({
      botId: b.id,
      botName: b.name,
      tier: b.tier,
      enabled: b.enabled !== false && b.status !== "paused",
      lastReadSeq: groupLatestSeq,
      unreadCount: 0,
      synced: true,
    }));
  }, [groupMembers, channelBots, groupLatestSeq]);

  // Only show live discussion strip when there is an open or summarizing topic (zero placeholder when idle)
  const liveTopics = useMemo(
    () => activeTopics.filter((t) => t.status === "open" || t.status === "summarizing"),
    [activeTopics],
  );

  // Auto-resize textarea up to 160px
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(160, Math.max(40, el.scrollHeight))}px`;
  }, [draft]);

  // Stop global TTS playback when switching workspaces, channels, or leaving the group view
  useEffect(() => {
    return () => {
      globalTtsPlayer.stop();
    };
  }, [workspaceId, activeChannel.id]);

  // Keep scrolled to latest message when new messages arrive or channel/workspace changes
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const raf = requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight;
    });
    return () => cancelAnimationFrame(raf);
  }, [workspaceId, activeChannel.id, groupMessages.length]);

  const mentionTrigger = useMemo(
    () => detectGroupMentionTrigger(draft, cursorPos),
    [draft, cursorPos],
  );

  const mentionCandidates = useMemo<MentionCandidate[]>(() => {
    if (!mentionTrigger) return [];
    const q = mentionTrigger.query.trim().toLowerCase();
    const list: MentionCandidate[] = [];
    if (enabledBots.length > 0 && isGroupMentionAllQuery(q)) {
      list.push({ kind: "all", key: "__all__", insertText: "全员" });
    }
    for (const b of enabledBots) {
      if (
        !q ||
        b.name.toLowerCase().includes(q) ||
        (b.roleTitle ?? "").toLowerCase().includes(q) ||
        b.tier.toLowerCase().includes(q)
      ) {
        list.push({ kind: "bot", key: b.id, bot: b, insertText: b.name });
      }
    }
    return list;
  }, [mentionTrigger, enabledBots]);

  const safeMenuIdx =
    mentionCandidates.length > 0 ? Math.min(menuIdx, mentionCandidates.length - 1) : 0;

  const draftHasMentionAll = useMemo(() => hasGroupMentionAll(draft), [draft]);

  const resolvedMentions = useMemo(
    () => extractGroupMentionNames(draft, enabledBots),
    [draft, enabledBots],
  );

  function setDraftText(nextText: string) {
    setDraftState({ scopeKey: draftScopeKey, text: nextText });
  }

  function handleSelectChannel(channelId: string) {
    if (channelId === activeChannel.id) return;
    setSubmitError(null);
    setTopicActionError(null);
    setCursorPos(0);
    setMenuIdx(0);
    void setActiveGroupChannel(workspaceId, channelId);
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
      chosen.insertText,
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
        channelId: activeChannel.id,
        text: trimmed,
        kind,
        ...(!draftHasMentionAll && resolvedMentions.length > 0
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

  async function handleSummarizeTopic(topic: GroupDiscussionTopic) {
    if (hubLocked || topicActionBusy[topic.id]) return;
    setTopicActionError(null);
    setTopicActionBusy((prev) => ({ ...prev, [topic.id]: "summarize" }));
    try {
      await summarizeGroupTopic(workspaceId, topic.id, activeChannel.id);
    } catch (err) {
      setTopicActionError(
        err instanceof Error && err.message ? err.message : "触发主持人总结失败",
      );
    } finally {
      setTopicActionBusy((prev) => {
        const next = { ...prev };
        delete next[topic.id];
        return next;
      });
    }
  }

  async function handleCloseTopic(topic: GroupDiscussionTopic) {
    if (hubLocked || topicActionBusy[topic.id]) return;
    setTopicActionError(null);
    setTopicActionBusy((prev) => ({ ...prev, [topic.id]: "close" }));
    try {
      await closeGroupTopic(workspaceId, topic.id, activeChannel.id);
    } catch (err) {
      setTopicActionError(err instanceof Error && err.message ? err.message : "结束讨论失败");
    } finally {
      setTopicActionBusy((prev) => {
        const next = { ...prev };
        delete next[topic.id];
        return next;
      });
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
            <span>{activeChannel.name}</span>
          </span>
          <span className="text-[13px] text-[#6E6E73]">{workspaceName}</span>
          <span className="hidden text-[11.5px] text-[#86868B] lg:inline">
            {isDepartmentChannel
              ? "· 本部门协作 · 跨部门只读零噪音"
              : "· 默认闭麦省 Token · @点名开麦"}
          </span>
        </div>

        <div className="flex-1" />

        {/* Listener Cursor Sync Strip */}
        <div
          aria-label={isDepartmentChannel ? "部门成员同步状态" : "成员同步状态"}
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
          title="刷新当前频道消息与游标状态"
          onClick={() => void refreshGroupMessages(workspaceId, activeChannel.id)}
          className="grid size-7 shrink-0 place-items-center rounded-full text-[#6E6E73] transition-colors hover:bg-[#F5F5F7] hover:text-[#1D1D1F] disabled:opacity-45"
        >
          <RefreshCw className={`size-3.5 ${loadingGroup ? "animate-spin" : ""}`} />
        </button>
      </header>

      {/* HUB-45 Two-Tier Channel Switcher Bar (`# 项目大群` + L1 `# 部门群`) */}
      <div className="shrink-0 border-b border-[#E8E8ED] bg-[#F5F5F7]/70 px-6 py-2">
        <div
          role="tablist"
          aria-label="群聊频道切换"
          className="flex items-center gap-1.5 overflow-x-auto"
        >
          {channels.map((channel) => {
            const selected = channel.id === activeChannel.id;
            const unread = groupUnreadByChannel[channel.id] ?? 0;
            const label =
              channel.scope === "global"
                ? "项目大群"
                : channel.leaderName
                  ? `${channel.leaderName} 部门群`
                  : channel.name;

            return (
              <button
                key={channel.id}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => handleSelectChannel(channel.id)}
                title={channel.description}
                className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-[12.5px] transition-all ${
                  selected
                    ? "bg-white font-semibold text-[#1D1D1F] shadow-[var(--sh-card)]"
                    : "font-medium text-[#6E6E73] hover:bg-black/[.04] hover:text-[#1D1D1F]"
                }`}
              >
                <Hash
                  className={`size-3.5 shrink-0 ${
                    selected ? "text-[#0071E3]" : "text-[#86868B]"
                  }`}
                />
                <span className="max-w-[168px] truncate">{label}</span>
                <span className="tabular-nums text-[11px] font-normal text-[#86868B]">
                  {channel.memberCount}
                </span>
                {unread > 0 && (
                  <Badge variant="info" className="tabular-nums px-1.5 py-0.5 text-[10px]">
                    {unread}
                  </Badge>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Active Roundtable Discussion Progress Strip (zero DOM when idle) */}
      {liveTopics.length > 0 && (
        <div
          role="region"
          aria-label="活跃圆桌讨论进度"
          className="shrink-0 divide-y divide-[#E8E8ED] border-b border-[#E8E8ED] bg-[#F5F5F7]"
        >
          {liveTopics.map((topic) => {
            const busyMode = topicActionBusy[topic.id];
            const respondedCount = topic.respondedBotIds.length;
            const totalParticipants = topic.participantBotIds.length;
            const canSummarize =
              topic.status === "open" && Boolean(topic.moderatorBotId);

            return (
              <div
                key={topic.id}
                className="flex items-center justify-between gap-3 px-6 py-2 text-[12px]"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <MessageSquareText className="size-3.5 shrink-0 text-[#0071E3]" />
                  <span className="truncate font-medium text-[#1D1D1F]">{topic.title}</span>
                  <span className="shrink-0 rounded-full bg-white px-2 py-0.5 text-[11px] tabular-nums text-[#6E6E73]">
                    第 {topic.round} 轮
                  </span>
                  {topic.status === "summarizing" ? (
                    <span className="inline-flex shrink-0 items-center gap-1 text-[11.5px] font-medium text-[#0066CC]">
                      <Loader2 className="size-3 animate-spin" />
                      <span>
                        {topic.moderatorBotName
                          ? `${topic.moderatorBotName}总结中…`
                          : "架构师总结中…"}
                      </span>
                    </span>
                  ) : (
                    <span className="shrink-0 tabular-nums text-[11.5px] text-[#6E6E73]">
                      已发言 {respondedCount}/{totalParticipants}
                    </span>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {canSummarize && (
                    <button
                      type="button"
                      disabled={hubLocked || Boolean(busyMode)}
                      onClick={() => void handleSummarizeTopic(topic)}
                      className="inline-flex h-6 items-center gap-1 rounded-full bg-[#0071E3] px-2.5 text-[11px] font-medium text-white transition-colors hover:bg-[#0077ED] disabled:opacity-45"
                    >
                      {busyMode === "summarize" && (
                        <Loader2 className="size-2.5 animate-spin" />
                      )}
                      <span>立即总结</span>
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={hubLocked || Boolean(busyMode)}
                    onClick={() => void handleCloseTopic(topic)}
                    className="inline-flex h-6 items-center gap-1 rounded-full bg-white px-2.5 text-[11px] font-medium text-[#424245] shadow-[var(--sh-card)] transition-colors hover:text-[#1D1D1F] disabled:opacity-45"
                  >
                    {busyMode === "close" && <Loader2 className="size-2.5 animate-spin" />}
                    <span>结束</span>
                  </button>
                </div>
              </div>
            );
          })}
          {topicActionError && (
            <div className="px-6 py-1.5 text-[11.5px] text-[#D70015]">
              {topicActionError}
            </div>
          )}
        </div>
      )}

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
          className={`mx-auto flex w-full max-w-[740px] flex-col px-6 pt-6 ${
            groupMessages.length === 0 ? "min-h-full justify-center pb-8" : "gap-3 pb-6"
          }`}
        >
          {groupMessages.length === 0 ? (
            <div className="my-auto py-8 text-center">
              <div className="mx-auto grid size-11 place-items-center rounded-2xl bg-[#F5F5F7] text-[#0071E3]">
                <Hash className="size-5" />
              </div>
              <p className="mt-3 text-[16px] font-semibold text-[#1D1D1F]">
                # {workspaceName} · {activeChannel.name}
              </p>
              <p className="mx-auto mt-1.5 max-w-md text-[13px] leading-relaxed text-[#6E6E73]">
                {isDepartmentChannel ? (
                  <>
                    仅 {activeChannel.leaderName ?? "本部门"} 及其汇报树成员可在此频道发帖与被{" "}
                    <span className="rounded bg-[#EEF5FE] px-1.5 py-0.5 font-mono text-[12px] text-[#0066CC]">
                      @点名
                    </span>{" "}
                    唤醒（跨部门只读零噪音）；切至「讨论」并{" "}
                    <span className="rounded-full bg-[#0071E3] px-2 py-0.5 text-[11.5px] font-medium text-white">
                      @全员
                    </span>{" "}
                    仅在本部门内开启有限轮次圆桌。
                  </>
                ) : (
                  <>
                    承载项目级里程碑、上线通告与跨部门圆桌，普通发言默认全员闭麦零 Token 消耗；输入{" "}
                    <span className="rounded bg-[#EEF5FE] px-1.5 py-0.5 font-mono text-[12px] text-[#0066CC]">
                      @Bot名
                    </span>{" "}
                    点名开麦，或切至「讨论」并{" "}
                    <span className="rounded-full bg-[#0071E3] px-2 py-0.5 text-[11.5px] font-medium text-white">
                      @全员
                    </span>{" "}
                    开启有限轮次圆桌讨论。
                  </>
                )}
              </p>
              {enabledBots.length > 0 && !hubLocked && (
                <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => insertBotMention("全员")}
                    className="inline-flex items-center gap-1.5 rounded-full bg-[#EEF5FE] px-3 py-1.5 text-[12px] font-medium text-[#0071E3] transition-colors hover:bg-[#DCEBFC]"
                  >
                    <Users className="size-3.5" />
                    <span>@全员</span>
                  </button>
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
              const segments = tokenizeGroupMessageText(
                msg.text,
                msg.mentionNames,
                msg.mentionAll,
              );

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

                      {msg.topicId && (
                        <span className="shrink-0 rounded-full bg-[#F5F5F7] px-2 py-0.5 text-[10px] tabular-nums text-[#6E6E73]">
                          {msg.round ? `第 ${msg.round} 轮` : "圆桌"}
                        </span>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-2 text-[11px] tabular-nums text-[#86868B]">
                      {msg.text.trim().length > 0 && (
                        <MessageSpeakControl
                          messageId={`group:${msg.id}`}
                          text={msg.text}
                          idleLabel="朗读消息"
                          onOpenTtsSettings={onOpenTtsSettings}
                        />
                      )}
                      <span className="font-mono">#{msg.seq}</span>
                      <span>{formatGroupTime(msg.ts)}</span>
                    </div>
                  </div>

                  <div className="mt-2 whitespace-pre-wrap break-words text-[13.5px] leading-[1.6] text-[#1D1D1F]">
                    {segments.map((seg, idx) =>
                      seg.type === "mention_all" ? (
                        <span
                          key={`${msg.id}-seg-${idx}`}
                          className="mx-0.5 inline-block rounded-full bg-[#0071E3] px-2 py-0.2 text-[11.5px] font-medium text-white"
                        >
                          {seg.value}
                        </span>
                      ) : seg.type === "mention" ? (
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
      <div className="shrink-0 bg-[#FFFFFF] px-6 pt-2 pb-4">
        <div className="relative mx-auto w-full max-w-[740px]">
          {/* Apple Frosted `@` Mention Autocomplete Popover (`@全员` pinned at top) */}
          {mentionCandidates.length > 0 && !hubLocked && (
            <div
              role="listbox"
              aria-label={isDepartmentChannel ? "点名本部门成员" : "点名项目成员"}
              className="absolute bottom-full left-0 z-30 mb-2 w-80 max-w-full overflow-hidden rounded-[12px] border border-[#E8E8ED] bg-white/95 p-1.5 shadow-[var(--sh-popover)] backdrop-blur-xl"
            >
              <div className="px-2 py-1 text-[10.5px] font-medium text-[#86868B]">
                {isDepartmentChannel
                  ? "点名本部门成员（↑↓ 选择 · Enter / Tab 确认）"
                  : "点名开麦（↑↓ 选择 · Enter / Tab 确认）"}
              </div>
              {mentionCandidates.map((candidate, idx) =>
                candidate.kind === "all" ? (
                  <button
                    key={candidate.key}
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
                    <span className="grid size-5 shrink-0 place-items-center rounded-full bg-[#0071E3] text-white">
                      <Users className="size-3" />
                    </span>
                    <span className="shrink-0 font-semibold">@全员</span>
                    <span className="ml-auto truncate text-[11px] tabular-nums text-[#86868B]">
                      {isDepartmentChannel
                        ? `本部门广播 · 仅唤醒本部门成员 (${enabledBots.length})`
                        : `大群广播 · 唤醒项目已启用成员 (${enabledBots.length})`}
                    </span>
                  </button>
                ) : (
                  <button
                    key={candidate.key}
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
                        seed: candidate.bot.avatarSeed,
                        shape: candidate.bot.avatarShape,
                        name: candidate.bot.name,
                      }}
                      size={20}
                    />
                    <span className="truncate font-medium">{candidate.bot.name}</span>
                    <span className="ml-auto shrink-0 text-[11px] text-[#86868B]">
                      {candidate.bot.roleTitle ||
                        (candidate.bot.tier === "leader"
                          ? "L1"
                          : candidate.bot.tier === "lead"
                            ? "L2"
                            : "L3")}
                    </span>
                  </button>
                ),
              )}
            </div>
          )}

          {/* Inset #F5F5F7 Card (no drop shadow on white, crisp 2px Apple Blue focus ring) */}
          <div
            className={`rounded-[18px] bg-[#F5F5F7] px-4 py-3 transition-shadow ${
              hubLocked
                ? "opacity-60"
                : "focus-within:ring-2 focus-within:ring-[#0071E3]"
            }`}
          >
            {/* Top compact toolbar: kind switcher pills (`讨论` included) + @ mention shortcut */}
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
                  title={
                    isDepartmentChannel
                      ? "点名本部门成员或 @全员 开麦发言"
                      : "点名同项目成员或 @全员 开麦发言"
                  }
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
                  : kind === "discussion"
                    ? `输入${isDepartmentChannel ? "部门" : "项目"}圆桌议题并 @全员 或 @成员表态（Enter 发送，Shift+Enter 换行）…`
                    : isDepartmentChannel
                      ? `在 #${activeChannel.name} 发言，输入 @ 仅点名本部门成员（Enter 发送，Shift+Enter 换行）…`
                      : `在 #${workspaceName} 项目大群发言，输入 @ 点名成员开麦（Enter 发送，Shift+Enter 换行）…`
              }
              className="block max-h-[160px] w-full resize-none bg-transparent text-[14px] leading-[1.55] text-[#1D1D1F] placeholder:text-[#86868B] focus:outline-none"
            />

            {submitError && (
              <div className="mt-1.5 text-[11.5px] text-[#D70015]">{submitError}</div>
            )}

            <div className="mt-2 flex items-center justify-between gap-2">
              <div className="min-w-0 truncate text-[11.5px]">
                {kind === "discussion" ? (
                  <span className="font-medium text-[#0066CC]">
                    {isDepartmentChannel
                      ? `部门圆桌 · 仅本部门参与，说完后由 ${activeChannel.leaderName ?? "部门负责人"} 总结`
                      : "项目圆桌 · 默认 1 轮表态，全员说完后自动唤醒主持人总结"}
                  </span>
                ) : draftHasMentionAll ? (
                  <span className="font-medium text-[#0071E3] tabular-nums">
                    {isDepartmentChannel
                      ? `将仅广播唤醒本部门成员（${enabledBots.length} 位已启用）`
                      : `将广播唤醒全员（${enabledBots.length} 位已启用成员）`}
                  </span>
                ) : resolvedMentions.length > 0 ? (
                  <span className="font-medium text-[#0066CC]">
                    将点名开麦：{resolvedMentions.map((m) => `@${m.name}`).join("、")}
                  </span>
                ) : (
                  <span className="text-[#86868B]">
                    {isDepartmentChannel
                      ? "本部门静默倾听 · 下次唤醒自动增量同频（跨部门零打扰）"
                      : "全员静默倾听 · 下次唤醒自动增量同频"}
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
