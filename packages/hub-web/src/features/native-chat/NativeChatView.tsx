import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import type {
  BotConfig,
  BotContextUsage,
  BotHandoffMode,
  BotMessage,
  BotMessageImage,
  BotProject,
  DirectChatPolicy,
} from "../bots/catalog";
import { EMPTY_QUEUE, useBotsStore } from "../bots/useBotsStore";
import { isNearBottom } from "./autoscroll";
import {
  computeThreadContinuity,
  isHandoffMessage,
  resolveMessageEvent,
} from "./messageClassification";
import { NativeComposer } from "./NativeComposer";
import { QueuedMessageStrip } from "./QueuedMessageStrip";
import { LiveTurnRow, TranscriptMessageRow } from "./TranscriptMessageRow";
import { globalTtsPlayer } from "./useTtsPlayer";

const DEFAULT_SUGGESTIONS: Array<{ title: string; label: string; prompt: string }> = [
  {
    title: "分析当前工作区代码",
    label: "快速梳理项目结构、入口和最近改动",
    prompt: "帮我分析一下当前工作目录的代码结构和关键入口。",
  },
  {
    title: "检查运行状态",
    label: "核对当前聚焦目录、信箱与待处理任务",
    prompt: "查看你当前的聚焦目录和团队状态，简要汇报现状。",
  },
];

export interface NativeChatViewProps {
  botId: string;
  botName: string;
  botRoleSubtitle?: string;
  superiorName?: string;
  modelLabel?: string;
  contextUsage?: BotContextUsage;
  supportsCompact?: boolean;
  messages: BotMessage[];
  projects?: BotProject[];
  selectedProjectIds?: string[];
  teammates?: BotConfig[];
  isLoading?: boolean;
  isDisabled?: boolean;
  onSend: (
    text: string,
    deliveryMode?: "queue" | "steer",
    directPolicy?: DirectChatPolicy,
    images?: BotMessageImage[],
  ) => void;
  onResetContext?: (input: { mode: BotHandoffMode; note?: string }) => Promise<unknown>;
  onCompactContext?: (input?: {
    instructions?: string;
  }) => Promise<{ compacted: boolean; reply?: string; unsupportedReason?: string } | void>;
  onInterrupt: () => void;
  onToggleProject?: (projectId: string) => void;
  onClearProjects?: () => void;
  onOpenAddFolder?: () => void;
  onOpenTtsSettings?: () => void;
  injectedDraft?: { id: number; text: string } | null;
}

/**
 * Orca-architected Native Streaming Chat Engine styled in Apple `suzhe-ui` tokens:
 *   - `@tanstack/react-virtual` virtualized transcript with dynamic measurement
 *   - Zero re-renders on settled messages during live delta streaming
 *   - Pure autoscroll state machine with user-scroll-up unlock + frosted `回到底部` pill
 *   - Block-memoized streaming Markdown + `Worked for Xs >` folding + follow-up queue/steer
 */
export function NativeChatView({
  botId,
  botName,
  botRoleSubtitle,
  superiorName,
  modelLabel,
  contextUsage,
  supportsCompact = false,
  messages,
  projects = [],
  selectedProjectIds = [],
  teammates = [],
  isLoading = false,
  isDisabled = false,
  onSend,
  onResetContext,
  onCompactContext,
  onInterrupt,
  onToggleProject,
  onClearProjects,
  onOpenAddFolder,
  onOpenTtsSettings,
  injectedDraft = null,
}: NativeChatViewProps) {
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const autoFollowRef = useRef(true);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);

  // Narrow subscriptions: only boolean/count flags at viewport level; full text stays inside LiveTurnRow
  const isStreaming = useBotsStore((s) => Boolean(s.streamStateByBot[botId]?.isStreaming));
  const isStopping = useBotsStore((s) => Boolean(s.streamStateByBot[botId]?.stopping));
  const streamGrowthKey = useBotsStore((s) => {
    const st = s.streamStateByBot[botId];
    if (!st?.isStreaming) return 0;
    return st.text.length + (st.reasoning?.length ?? 0) + st.tools.length * 100;
  });

  const queue = useBotsStore((s) => s.queueByBot[botId] ?? EMPTY_QUEUE);
  const cancelQueuedMessage = useBotsStore((s) => s.cancelQueuedMessage);
  const clearQueuedMessages = useBotsStore((s) => s.clearQueuedMessages);
  const resumeQueuedMessages = useBotsStore((s) => s.resumeQueuedMessages);
  const sendQueuedMessageNow = useBotsStore((s) => s.sendQueuedMessageNow);

  const totalItems = messages.length + (isStreaming ? 1 : 0);

  const continuityList = useMemo(() => computeThreadContinuity(messages), [messages]);

  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: totalItems,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: (index) => {
      const msg = messages[index];
      if (!msg) return 120;
      if (isHandoffMessage(msg)) return 56;
      if (msg.role === "user") {
        const kind = resolveMessageEvent(msg).eventKind;
        if (kind !== "user") return 48;
        return msg.images && msg.images.length > 0 ? 236 : 68;
      }
      const len = msg.text.length;
      return Math.min(480, Math.max(88, Math.ceil(len / 3.5)));
    },
    overscan: 6,
    getItemKey: (index) => messages[index]?.id ?? `live-${botId}`,
  });

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "auto") => {
    const el = scrollContainerRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
  }, []);

  const handleScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const near = isNearBottom(el.scrollTop, el.clientHeight, el.scrollHeight);
    autoFollowRef.current = near;
    setShowJumpToLatest((prev) => (prev === !near ? prev : !near));
  }, []);

  // Reset follow lock cleanly and stop active TTS playback when switching bots or unmounting
  useEffect(() => {
    autoFollowRef.current = true;
    globalTtsPlayer.stop();
    const raf = requestAnimationFrame(() => {
      setShowJumpToLatest(false);
      scrollToBottom("auto");
    });
    return () => {
      cancelAnimationFrame(raf);
      globalTtsPlayer.stop();
    };
  }, [botId, scrollToBottom]);

  const isEmpty = messages.length === 0 && !isStreaming;
  const virtualRows = virtualizer.getVirtualItems();
  const totalVirtualHeight = virtualizer.getTotalSize();

  // Keep locked at true bottom as virtual rows dynamically measure or stream grows
  useEffect(() => {
    if (!autoFollowRef.current) return;
    const raf = requestAnimationFrame(() => {
      scrollToBottom("auto");
    });
    return () => cancelAnimationFrame(raf);
  }, [totalItems, totalVirtualHeight, streamGrowthKey, scrollToBottom]);

  // Find the nearest preceding user prompt for "重新生成"
  const handleRetry = useCallback(
    (botMessageId: string) => {
      const idx = messages.findIndex((m) => m.id === botMessageId);
      if (idx <= 0) return;
      for (let i = idx - 1; i >= 0; i--) {
        const candidate = messages[i];
        if (
          candidate?.role === "user" &&
          (candidate.text.trim() || (candidate.images && candidate.images.length > 0))
        ) {
          onSend(candidate.text.trim(), "queue", undefined, candidate.images);
          return;
        }
      }
    },
    [messages, onSend],
  );

  const handleSendWithScroll = useCallback(
    (
      text: string,
      deliveryMode?: "queue" | "steer",
      directPolicy?: DirectChatPolicy,
      images?: BotMessageImage[],
    ) => {
      autoFollowRef.current = true;
      setShowJumpToLatest(false);
      onSend(text, deliveryMode, directPolicy, images);
      requestAnimationFrame(() => scrollToBottom("smooth"));
    },
    [onSend, scrollToBottom],
  );

  const lastMessageId = useMemo(() => messages.at(-1)?.id ?? null, [messages]);

  // Double-Escape shortcut to interrupt live streaming safely without accidental single-Esc stops
  const [escStopArmed, setEscStopArmed] = useState(false);
  const escArmedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!isStreaming || isStopping) {
      if (escArmedTimerRef.current) {
        clearTimeout(escArmedTimerRef.current);
        escArmedTimerRef.current = null;
      }
      setEscStopArmed(false);
      return;
    }

    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.repeat) return;
      if (document.querySelector('[role="dialog"]')) return;

      if (escArmedTimerRef.current) {
        clearTimeout(escArmedTimerRef.current);
        escArmedTimerRef.current = null;
        setEscStopArmed(false);
        onInterrupt();
      } else {
        setEscStopArmed(true);
        escArmedTimerRef.current = setTimeout(() => {
          escArmedTimerRef.current = null;
          setEscStopArmed(false);
        }, 1_500);
      }
    };

    window.addEventListener("keydown", onWindowKeyDown);
    return () => {
      window.removeEventListener("keydown", onWindowKeyDown);
      if (escArmedTimerRef.current) {
        clearTimeout(escArmedTimerRef.current);
        escArmedTimerRef.current = null;
      }
    };
  }, [isStreaming, isStopping, botId, onInterrupt]);

  return (
    <div className="relative flex h-full min-h-0 flex-col bg-[#FFFFFF] text-[#1D1D1F]">
      {isDisabled && (
        <div className="border-b border-[#E8E8ED] bg-[#FFF4E5] px-4 py-2 text-center text-xs text-[#B64400]">
          该 Agent 当前已暂停，请右键侧栏节点或点击右上角头像启动后再发送消息。
        </div>
      )}

      {/* Virtualized Transcript Viewport */}
      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain"
      >
        <div
          className={`mx-auto flex w-full max-w-[740px] flex-col px-6 pt-6 ${
            isEmpty ? "min-h-full justify-center pb-8" : "pb-6"
          }`}
        >
          {isEmpty && isLoading ? (
            <div role="status" className="flex flex-col gap-y-6">
              <span className="sr-only">正在加载会话记录</span>
              <Skeleton className="ml-auto h-10 w-2/5 rounded-[18px]" />
              <div className="flex flex-col gap-y-2.5">
                <Skeleton className="h-4 w-11/12" />
                <Skeleton className="h-4 w-4/5" />
                <Skeleton className="h-4 w-3/5" />
              </div>
            </div>
          ) : isEmpty ? (
            <div className="my-auto py-8">
              <p className="text-[24px] font-semibold leading-snug text-[#1D1D1F]">
                {botName}
                {botRoleSubtitle && (
                  <span className="ml-2 font-normal text-[#6E6E73]">· {botRoleSubtitle}</span>
                )}
              </p>
              <p className="mt-1.5 text-[14px] text-[#6E6E73]">
                单连续会话记忆，可随时调整聚焦目录，不重置上下文。
              </p>
              <div className="mt-6 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                {DEFAULT_SUGGESTIONS.map((item) => (
                  <button
                    key={item.title}
                    type="button"
                    disabled={isDisabled}
                    onClick={() => handleSendWithScroll(item.prompt)}
                    className="flex flex-col items-start gap-1 rounded-[14px] bg-[#F5F5F7] px-4 py-3 text-left transition-colors hover:bg-[#E8E8ED]/80 disabled:opacity-50"
                  >
                    <span className="text-[13.5px] font-medium text-[#1D1D1F]">{item.title}</span>
                    <span className="text-[12px] text-[#6E6E73]">{item.label}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div
              style={{
                height: `${totalVirtualHeight}px`,
                width: "100%",
                position: "relative",
              }}
            >
              {virtualRows.map((virtualRow) => {
                const isLiveRow = virtualRow.index >= messages.length;
                const message = !isLiveRow ? messages[virtualRow.index] : undefined;
                const continuity = !isLiveRow ? continuityList[virtualRow.index] : undefined;
                return (
                  <div
                    key={virtualRow.key}
                    data-index={virtualRow.index}
                    ref={virtualizer.measureElement}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      transform: `translateY(${virtualRow.start}px)`,
                    }}
                  >
                    {isLiveRow ? (
                      <LiveTurnRow botId={botId} onInterrupt={onInterrupt} />
                    ) : message ? (
                      <TranscriptMessageRow
                        message={message}
                        canRetry={message.role === "bot" && message.id === lastMessageId && !isStreaming}
                        isLatestAssistant={message.role === "bot" && message.id === lastMessageId && !isStreaming}
                        onRetry={handleRetry}
                        onOpenTtsSettings={onOpenTtsSettings}
                        chainTaskId={continuity?.threadTaskId}
                        chainStart={continuity?.isChainStart}
                        chainConnectsPrev={continuity?.connectsPrev}
                        chainConnectsNext={continuity?.connectsNext}
                      />
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Frosted Jump-to-Latest Pill + Esc×2 Hint + Docked Queue Strip & Composer */}
      <div className="relative shrink-0 bg-[#FFFFFF] px-6 pt-1 pb-4">
        {escStopArmed && isStreaming && !isStopping && (
          <div
            role="status"
            aria-live="polite"
            className="pointer-events-none absolute -top-9 inset-x-0 flex justify-center"
          >
            <span className="rounded-full border border-[#E8E8ED] bg-white/95 px-3 py-1 text-[11.5px] font-medium text-[#424245] shadow-[var(--sh-popover)] backdrop-blur-xl">
              再按一次 <kbd className="font-mono text-[#1D1D1F]">Esc</kbd> 停止生成
            </span>
          </div>
        )}
        {showJumpToLatest && !isEmpty && !escStopArmed && (
          <div className="pointer-events-none absolute -top-11 inset-x-0 flex justify-center">
            <button
              type="button"
              onClick={() => {
                autoFollowRef.current = true;
                setShowJumpToLatest(false);
                scrollToBottom("smooth");
              }}
              className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-[#E8E8ED] bg-white/90 px-3 py-1.5 text-[12px] font-medium text-[#1D1D1F] shadow-[var(--sh-popover)] backdrop-blur-xl transition-transform hover:scale-[1.02]"
            >
              {isStreaming && (
                <span className="size-1.5 rounded-full bg-[#0071E3] animate-pulse" />
              )}
              <span>{isStreaming ? "查看实时输出" : "回到底部"}</span>
              <ArrowDown className="size-3.5 text-[#6E6E73]" />
            </button>
          </div>
        )}

        <div className="mx-auto w-full max-w-[740px]">
          <QueuedMessageStrip
            items={queue.items}
            pausedReason={queue.pausedReason}
            onCancel={(queueId) => cancelQueuedMessage(botId, queueId)}
            onClear={() => clearQueuedMessages(botId)}
            onResume={() => resumeQueuedMessages(botId)}
            onSendNow={(queueId) => sendQueuedMessageNow(botId, queueId)}
          />
          <NativeComposer
            botId={botId}
            botName={botName}
            superiorName={superiorName}
            modelLabel={modelLabel}
            contextUsage={contextUsage}
            supportsCompact={supportsCompact}
            isDisabled={isDisabled}
            isStreaming={isStreaming}
            isStopping={isStopping}
            projects={projects}
            selectedProjectIds={selectedProjectIds}
            teammates={teammates}
            onSend={handleSendWithScroll}
            onResetContext={onResetContext}
            onCompactContext={onCompactContext}
            onInterrupt={onInterrupt}
            onToggleProject={onToggleProject}
            onClearProjects={onClearProjects}
            onOpenAddFolder={onOpenAddFolder}
            injectedDraft={injectedDraft}
          />
        </div>
      </div>
    </div>
  );
}
