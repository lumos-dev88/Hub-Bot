import { memo, useMemo, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  ArrowRightLeft,
  ArrowUpRight,
  Bell,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Loader2,
  Mail,
  Megaphone,
  Reply,
  RotateCcw,
  SearchCheck,
} from "lucide-react";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import type { BotMessage, BotWakeSource } from "../bots/catalog";
import { useBotsStore } from "../bots/useBotsStore";
import { partitionBotMessage } from "./autoscroll";
import { resolveMessageEvent } from "./messageClassification";
import { StreamingMarkdown } from "./StreamingMarkdown";
import { LiveTurnWorkBar, SettledTurnWorkBar } from "./TurnWorkAccordion";

function formatUserDisplayText(message: BotMessage): string {
  const parts: string[] = [];
  if (message.collab) {
    const modeLabel = message.collab.mode === "consult" ? "只读咨询" : "委托修改";
    parts.push(`⇄ 跨 Bot 协同（来自 ${message.collab.peerBotName} · ${modeLabel}）`);
  }
  if (message.text.trim()) parts.push(message.text.trim());
  const ctx = message.context;
  if (ctx) {
    if (ctx.marks && ctx.marks.length > 0) {
      const markLines = ctx.marks.map((mk) => {
        const target = mk.desc || mk.selector;
        return mk.annotation
          ? `#${mk.index} [${target}] ${mk.annotation}`
          : `#${mk.index} [${target}]`;
      });
      parts.push(markLines.join("\n"));
    }
    if (ctx.references && ctx.references.length > 0) {
      const refLines = ctx.references.map((rf) => {
        const target = rf.title || rf.selector || rf.url || "参考元素";
        return rf.note ? `参考 [${target}] ${rf.note}` : `参考 [${target}]`;
      });
      parts.push(refLines.join("\n"));
    }
    if (ctx.imageCount && ctx.imageCount > 0) {
      parts.push(`[附带 ${ctx.imageCount} 张图片]`);
    }
    if (ctx.pageUrl) {
      parts.push(`页面：${ctx.pageUrl}`);
    }
  }
  return parts.join("\n");
}

function formatMessageTime(message: BotMessage): string {
  if (message.time) return message.time;
  if (message.ts) {
    const d = new Date(message.ts);
    if (!Number.isNaN(d.getTime())) {
      return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
    }
  }
  return "";
}

function renderWakeSourceIcon(wakeSource?: BotWakeSource, eventKind?: "relay" | "notice") {
  switch (wakeSource) {
    case "mailbox":
      return <Mail className="size-3.5 shrink-0 text-[#0071E3]" />;
    case "peer-bot":
      return <ArrowRightLeft className="size-3.5 shrink-0 text-[#0071E3]" />;
    case "action-reply":
      return <Reply className="size-3.5 shrink-0 text-[#0071E3]" />;
    case "scout":
      return <SearchCheck className="size-3.5 shrink-0 text-[#6E6E73]" />;
    case "timer":
      return <Clock className="size-3.5 shrink-0 text-[#B64400]" />;
    case "announcement":
      return <Megaphone className="size-3.5 shrink-0 text-[#6E6E73]" />;
    default:
      return eventKind === "relay" ? (
        <Mail className="size-3.5 shrink-0 text-[#0071E3]" />
      ) : (
        <Bell className="size-3.5 shrink-0 text-[#6E6E73]" />
      );
  }
}

function ThreadContinuityWrapper({
  chainTaskId,
  chainStart,
  chainConnectsPrev,
  chainConnectsNext,
  children,
}: {
  chainTaskId?: string;
  chainStart?: boolean;
  chainConnectsPrev?: boolean;
  chainConnectsNext?: boolean;
  children: ReactNode;
}) {
  const inChain = Boolean(chainTaskId && (chainConnectsPrev || chainConnectsNext));
  if (!inChain) return <>{children}</>;

  return (
    <div
      data-thread-chain-id={chainTaskId}
      className="relative pl-4"
    >
      {/* Continuous 2px #E8E8ED vertical continuity rail */}
      <span
        aria-hidden="true"
        className="pointer-events-none absolute left-[5px] w-[2px] bg-[#E8E8ED]"
        style={{
          top: chainConnectsPrev ? 0 : 14,
          bottom: chainConnectsNext ? 0 : 18,
        }}
      />

      {chainStart && (
        <div className="mb-1.5 flex items-center gap-2 text-[11px] text-[#86868B]">
          <span
            aria-hidden="true"
            className="absolute left-[2px] top-[7px] size-2 rounded-full bg-[#D2D2D7] ring-2 ring-[#FFFFFF]"
          />
          <span className="num rounded bg-[#F5F5F7] px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-[#6E6E73]">
            {chainTaskId}
          </span>
          <span>协作任务脉络</span>
        </div>
      )}

      {children}
    </div>
  );
}

export interface TranscriptMessageRowProps {
  message: BotMessage;
  canRetry?: boolean;
  onRetry?: (messageId: string) => void;
  superiorName?: string;
  isEscalated?: boolean;
  onEscalate?: (messageId: string) => Promise<void>;
  chainTaskId?: string;
  chainStart?: boolean;
  chainConnectsPrev?: boolean;
  chainConnectsNext?: boolean;
}

/**
 * Memoized settled transcript message row.
 * Never re-renders while a subsequent live turn is streaming deltas.
 */
export const TranscriptMessageRow = memo(function TranscriptMessageRow({
  message,
  canRetry = false,
  onRetry,
  superiorName,
  isEscalated = false,
  onEscalate,
  chainTaskId,
  chainStart = false,
  chainConnectsPrev = false,
  chainConnectsNext = false,
}: TranscriptMessageRowProps) {
  const { isCopied, copyToClipboard } = useCopyToClipboard();
  const [expanded, setExpanded] = useState(false);
  const [escalateState, setEscalateState] = useState<"idle" | "sending" | "escalated" | "error">(
    "idle",
  );
  const [escalateError, setEscalateError] = useState("");
  const effectiveEscalateState = isEscalated ? "escalated" : escalateState;

  const timeLabel = useMemo(() => formatMessageTime(message), [message]);
  const resolvedEvent = useMemo(
    () => (message.role === "user" ? resolveMessageEvent(message) : null),
    [message],
  );
  const partitioned = useMemo(
    () => (message.role === "bot" ? partitionBotMessage(message) : null),
    [message],
  );

  // ── Non-human relay / notice compact hairline event strip ────────────────
  if (
    message.role === "user" &&
    resolvedEvent &&
    (resolvedEvent.eventKind === "relay" || resolvedEvent.eventKind === "notice")
  ) {
    const isExpandable = resolvedEvent.detailText.trim().length > 0;
    const badgeTaskId = resolvedEvent.threadTaskId;
    const hideDuplicateChainBadge = Boolean(
      chainStart && chainTaskId && badgeTaskId === chainTaskId,
    );

    return (
      <ThreadContinuityWrapper
        chainTaskId={chainTaskId}
        chainStart={chainStart}
        chainConnectsPrev={chainConnectsPrev}
        chainConnectsNext={chainConnectsNext}
      >
        <div
          data-native-chat-role={resolvedEvent.eventKind}
          data-wake-source={resolvedEvent.wakeSource ?? ""}
          data-message-id={message.id}
          className="pb-3.5"
        >
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => {
              if (isExpandable) setExpanded((prev) => !prev);
            }}
            className="group/event flex w-full items-center gap-2 rounded-[10px] border border-[#E8E8ED] bg-[#FFFFFF] px-3 py-2 text-left transition-colors hover:bg-[#F5F5F7]/75"
          >
            {renderWakeSourceIcon(resolvedEvent.wakeSource, resolvedEvent.eventKind)}

            <span className="shrink-0 text-[12px] font-medium text-[#1D1D1F]">
              {resolvedEvent.sourceLabel}
            </span>

            <span aria-hidden="true" className="shrink-0 text-[#D2D2D7]">
              ·
            </span>

            <span className="min-w-0 flex-1 truncate text-[12px] text-[#6E6E73]">
              {resolvedEvent.summary}
            </span>

            {badgeTaskId && !hideDuplicateChainBadge && (
              <span className="num hidden shrink-0 rounded bg-[#F5F5F7] px-1.5 py-0.5 font-mono text-[10.5px] text-[#6E6E73] sm:inline-block">
                {badgeTaskId}
              </span>
            )}

            {timeLabel && (
              <span className="num shrink-0 text-[11px] text-[#86868B]">{timeLabel}</span>
            )}

            {isExpandable && (
              <span className="shrink-0 text-[#86868B] transition-colors group-hover/event:text-[#1D1D1F]">
                {expanded ? (
                  <ChevronDown className="size-3.5" />
                ) : (
                  <ChevronRight className="size-3.5" />
                )}
              </span>
            )}
          </button>

          {expanded && isExpandable && (
            <div className="mt-1.5 rounded-[10px] bg-[#F5F5F7] px-3.5 py-2.5 text-[12.5px] leading-relaxed text-[#424245]">
              <div className="whitespace-pre-wrap break-words">{resolvedEvent.detailText}</div>
              <div className="mt-2 flex items-center justify-between gap-2 border-t border-[#E8E8ED] pt-2 text-[11px] text-[#86868B]">
                <span className="num font-mono">
                  {resolvedEvent.eventKind}
                  {resolvedEvent.wakeSource ? ` · ${resolvedEvent.wakeSource}` : ""}
                  {badgeTaskId ? ` · ${badgeTaskId}` : ""}
                </span>
                <button
                  type="button"
                  onClick={() => copyToClipboard(resolvedEvent.detailText)}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[#6E6E73] transition-colors hover:bg-black/[.05] hover:text-[#1D1D1F]"
                >
                  {isCopied ? (
                    <>
                      <Check className="size-3 text-[#1D7D38]" />
                      <span>已复制</span>
                    </>
                  ) : (
                    <>
                      <Copy className="size-3" />
                      <span>复制原文</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          )}
        </div>
      </ThreadContinuityWrapper>
    );
  }

  // ── Human User Right-Aligned Bubble (unchanged Apple #F5F5F7 capsule) ───
  if (message.role === "user") {
    const displayText = formatUserDisplayText(message);
    return (
      <ThreadContinuityWrapper
        chainTaskId={chainTaskId}
        chainStart={chainStart}
        chainConnectsPrev={chainConnectsPrev}
        chainConnectsNext={chainConnectsNext}
      >
        <div
          data-native-chat-role="user"
          data-message-id={message.id}
          className="group/user-row flex flex-col items-end pb-5"
        >
          <div className="max-w-[82%] whitespace-pre-wrap break-words rounded-[18px] bg-[#F5F5F7] px-4 py-2.5 text-[14.5px] leading-[1.55] text-[#1D1D1F]">
            {displayText}
          </div>
          <div className="mt-1 flex items-center gap-2 pr-1 text-[11px] text-[#86868B] opacity-0 transition-opacity duration-150 group-hover/user-row:opacity-100">
            <button
              type="button"
              title="复制消息"
              onClick={() => copyToClipboard(displayText)}
              className="inline-flex items-center gap-1 rounded px-1 py-0.5 hover:bg-black/[.05] hover:text-[#1D1D1F]"
            >
              {isCopied ? <Check className="size-3 text-[#1D7D38]" /> : <Copy className="size-3" />}
            </button>
            {timeLabel && <span className="tabular-nums">{timeLabel}</span>}
          </div>
        </div>
      </ThreadContinuityWrapper>
    );
  }

  // ── Assistant Response Row ───────────────────────────────────────────────
  const isError = message.meta === "error";
  const answerText = partitioned?.answerText ?? message.text;

  return (
    <ThreadContinuityWrapper
      chainTaskId={chainTaskId}
      chainStart={chainStart}
      chainConnectsPrev={chainConnectsPrev}
      chainConnectsNext={chainConnectsNext}
    >
      <div
        data-native-chat-role="assistant"
        data-message-id={message.id}
        className="group/bot-row pb-6"
      >
        {partitioned && <SettledTurnWorkBar partitioned={partitioned} />}

        {isError ? (
          <div className="rounded-[12px] bg-[#FFF0F1] px-4 py-3 text-[13.5px] text-[#D70015]">
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[#D70015]" />
              <div className="min-w-0 flex-1 whitespace-pre-wrap break-words leading-relaxed">
                {answerText || "本轮执行遇到异常"}
              </div>
            </div>
            {canRetry && onRetry && (
              <div className="mt-2.5 flex justify-end">
                <button
                  type="button"
                  onClick={() => onRetry(message.id)}
                  className="inline-flex items-center gap-1 rounded-full bg-white px-3 py-1 text-[11.5px] font-medium text-[#1D1D1F] shadow-[var(--sh-card)] transition-colors hover:bg-[#F5F5F7]"
                >
                  <RotateCcw className="size-3" />
                  <span>重新生成</span>
                </button>
              </div>
            )}
          </div>
        ) : answerText ? (
          <StreamingMarkdown content={answerText} streaming={false} />
        ) : null}

        {/* Orca-style quiet bottom control bar */}
        {!isError && (
          <div
            className={`mt-2 flex flex-wrap items-center gap-1.5 text-[11.5px] text-[#86868B] transition-opacity duration-150 focus-within:opacity-100 group-hover/bot-row:opacity-100 ${
              effectiveEscalateState !== "idle" ? "opacity-100" : "opacity-0"
            }`}
          >
            {answerText && (
              <button
                type="button"
                title="复制回复"
                onClick={() => copyToClipboard(answerText)}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 transition-colors hover:bg-[#F5F5F7] hover:text-[#1D1D1F]"
              >
                {isCopied ? (
                  <Check className="size-3.5 text-[#1D7D38]" />
                ) : (
                  <Copy className="size-3.5" />
                )}
              </button>
            )}
            {canRetry && onRetry && (
              <button
                type="button"
                title="重新生成"
                onClick={() => onRetry(message.id)}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 transition-colors hover:bg-[#F5F5F7] hover:text-[#1D1D1F]"
              >
                <RotateCcw className="size-3.5" />
              </button>
            )}
            {answerText.trim() && superiorName && onEscalate && (
              effectiveEscalateState === "escalated" ? (
                <span
                  data-escalate-state="escalated"
                  className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11.5px] font-medium text-[#1D7D38]"
                >
                  <Check className="size-3.5 text-[#1D7D38]" />
                  <span>已转报 {superiorName}</span>
                </span>
              ) : effectiveEscalateState === "sending" ? (
                <span
                  data-escalate-state="sending"
                  className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11.5px] text-[#6E6E73]"
                >
                  <Loader2 className="size-3 animate-spin" />
                  <span>转报中…</span>
                </span>
              ) : (
                <button
                  type="button"
                  data-escalate-state={effectiveEscalateState}
                  title={
                    effectiveEscalateState === "error"
                      ? `${escalateError || "转报失败"}，点击重试`
                      : `将该回复转报给上级「${superiorName}」并唤醒统筹`
                  }
                  onClick={() => {
                    setEscalateState("sending");
                    setEscalateError("");
                    void onEscalate(message.id)
                      .then(() => {
                        setEscalateState("escalated");
                      })
                      .catch((err) => {
                        setEscalateError(err instanceof Error ? err.message : "转报失败");
                        setEscalateState("error");
                      });
                  }}
                  className={`inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11.5px] transition-colors ${
                    effectiveEscalateState === "error"
                      ? "text-[#D70015] hover:bg-[#FFF0F1]"
                      : "text-[#6E6E73] hover:bg-[#F5F5F7] hover:text-[#1D1D1F]"
                  }`}
                >
                  {effectiveEscalateState === "error" ? (
                    <>
                      <AlertTriangle className="size-3 shrink-0" />
                      <span className="max-w-[180px] truncate">
                        {escalateError || "转报失败"} · 重试
                      </span>
                    </>
                  ) : (
                    <>
                      <ArrowUpRight className="size-3.5 shrink-0" />
                      <span>转报 {superiorName}</span>
                    </>
                  )}
                </button>
              )
            )}
            {timeLabel && <span className="ml-1 tabular-nums">{timeLabel}</span>}
          </div>
        )}
      </div>
    </ThreadContinuityWrapper>
  );
});

/**
 * Isolated live streaming turn row.
 * Subscribes directly to `streamStateByBot[botId]` so streaming deltas never
 * trigger re-renders in settled `TranscriptMessageRow` siblings.
 */
export function LiveTurnRow({
  botId,
  onInterrupt,
}: {
  botId: string;
  onInterrupt: () => void;
}) {
  const stream = useBotsStore((s) => s.streamStateByBot[botId]);
  if (!stream?.isStreaming) return null;

  // Determine live prose tail (text emitted after the latest tool/reasoning block)
  let liveProse = stream.text;
  if (stream.blocks.length > 0) {
    let lastWorkIdx = -1;
    for (let i = stream.blocks.length - 1; i >= 0; i--) {
      if (stream.blocks[i]!.type !== "text") {
        lastWorkIdx = i;
        break;
      }
    }
    const tailText = stream.blocks
      .slice(lastWorkIdx + 1)
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("");
    liveProse = tailText;
  }

  return (
    <div data-native-chat-role="live-assistant" className="pb-6">
      <LiveTurnWorkBar stream={stream} onInterrupt={onInterrupt} />
      {liveProse && <StreamingMarkdown content={liveProse} streaming={true} />}
    </div>
  );
}
