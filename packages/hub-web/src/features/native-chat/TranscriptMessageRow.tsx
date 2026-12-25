import { memo, useEffect, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  ArrowRightLeft,
  Bell,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock,
  Copy,
  FileText,
  Loader2,
  Mail,
  Megaphone,
  Reply,
  RotateCcw,
  SearchCheck,
  Square,
  Volume2,
  X,
} from "lucide-react";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import type { BotMessage, BotMessageImage, BotWakeSource } from "../bots/catalog";
import { useBotsStore } from "../bots/useBotsStore";
import { partitionBotMessage } from "./autoscroll";
import { BotMediaImage } from "./BotMediaImage";
import {
  formatHandoffMarkdownForDisplay,
  isCleanHandoffMessage,
  isHandoffMessage,
  resolveMessageEvent,
} from "./messageClassification";
import { StreamingMarkdown } from "./StreamingMarkdown";
import { LiveTurnWorkBar, SettledTurnWorkBar } from "./TurnWorkAccordion";
import {
  formatAudioTime,
  useIsTtsMessageActive,
  useTtsMessageState,
} from "./useTtsPlayer";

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
    if (ctx.imageCount && ctx.imageCount > 0 && !(message.images && message.images.length > 0)) {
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
    case "handoff":
      return <FileText className="size-3.5 shrink-0 text-[#0071E3]" />;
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
    <div data-thread-chain-id={chainTaskId}>
      {chainStart && (
        <div className="mb-1.5 flex items-center gap-2 text-[11px] text-[#86868B]">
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
  isLatestAssistant?: boolean;
  onRetry?: (messageId: string) => void;
  onOpenTtsSettings?: () => void;
  chainTaskId?: string;
  chainStart?: boolean;
  chainConnectsPrev?: boolean;
  chainConnectsNext?: boolean;
}

function MessageSpeakControl({
  messageId,
  text,
  onOpenTtsSettings,
}: {
  messageId: string;
  text: string;
  onOpenTtsSettings?: () => void;
}) {
  const {
    isActive: isMine,
    status: myStatus,
    currentTime,
    duration,
    segmentIndex,
    segmentCount,
    errorMessage,
    errorCode,
    toggleSpeak,
  } = useTtsMessageState(messageId);

  return (
    <span className="inline-flex items-center gap-1.5">
      <button
        type="button"
        title={
          myStatus === "playing"
            ? "停止朗读"
            : myStatus === "loading"
              ? "取消语音合成"
              : "朗读回复"
        }
        aria-label={
          myStatus === "playing"
            ? "停止朗读"
            : myStatus === "loading"
              ? "取消语音合成"
              : "朗读回复"
        }
        onClick={() => toggleSpeak(messageId, text)}
        className={`inline-flex items-center gap-1 rounded-full transition-colors ${
          myStatus === "playing"
            ? "bg-[#EEF5FE] px-2 py-0.5 font-medium text-[#0066CC] hover:bg-[#DCEBFC]"
            : myStatus === "loading"
              ? "bg-[#F5F5F7] px-2 py-0.5 text-[#424245] hover:bg-[#E8E8ED]"
              : "rounded-md px-1.5 py-1 hover:bg-[#F5F5F7] hover:text-[#1D1D1F]"
        }`}
      >
        {myStatus === "loading" ? (
          <>
            <Loader2 className="size-3 animate-spin text-[#0071E3]" />
            <span>
              {segmentCount > 1 ? `缓冲 ${segmentIndex + 1}/${segmentCount}` : "合成中"}
            </span>
          </>
        ) : myStatus === "playing" ? (
          <>
            <Square className="size-2.5 fill-current" />
            <span>停止</span>
            {segmentCount > 1 ? (
              <span className="tabular-nums opacity-80">
                {segmentIndex + 1}/{segmentCount}
                {duration > 0 ? ` · ${formatAudioTime(currentTime)}` : ""}
              </span>
            ) : duration > 0 ? (
              <span className="tabular-nums opacity-80">
                {formatAudioTime(currentTime)} / {formatAudioTime(duration)}
              </span>
            ) : null}
          </>
        ) : (
          <Volume2 className="size-3.5" />
        )}
      </button>

      {isMine && myStatus === "error" && errorMessage && (
        <span className="inline-flex items-center gap-1 text-[11px] text-[#D70015]">
          <span className="max-w-[240px] truncate" title={errorMessage}>
            {errorMessage}
          </span>
          {errorCode === "TTS_NOT_CONFIGURED" && onOpenTtsSettings && (
            <button
              type="button"
              onClick={onOpenTtsSettings}
              className="shrink-0 font-medium text-[#0066CC] underline-offset-2 hover:underline"
            >
              去配置
            </button>
          )}
        </span>
      )}
    </span>
  );
}

/**
 * Memoized settled transcript message row.
 * Never re-renders while a subsequent live turn is streaming deltas.
 */
export const TranscriptMessageRow = memo(function TranscriptMessageRow({
  message,
  canRetry = false,
  isLatestAssistant = false,
  onRetry,
  onOpenTtsSettings,
  chainTaskId,
  chainStart = false,
  chainConnectsPrev = false,
  chainConnectsNext = false,
}: TranscriptMessageRowProps) {
  const { isCopied, copyToClipboard } = useCopyToClipboard();
  const [expanded, setExpanded] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<BotMessageImage | null>(null);
  const isActiveTtsRow = useIsTtsMessageActive(message.id);

  useEffect(() => {
    if (!lightboxImage) return;
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setLightboxImage(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightboxImage]);

  const timeLabel = useMemo(() => formatMessageTime(message), [message]);
  const isHandoff = useMemo(() => isHandoffMessage(message), [message]);
  const resolvedEvent = useMemo(
    () => (isHandoff || message.role === "user" ? resolveMessageEvent(message) : null),
    [isHandoff, message],
  );
  const partitioned = useMemo(
    () => (!isHandoff && message.role === "bot" ? partitionBotMessage(message) : null),
    [isHandoff, message],
  );

  // ── Session Handoff / Context Reset Centered Divider Card (`contract/session-handoff-v1`) ──
  if (isHandoff) {
    const isClean = isCleanHandoffMessage(message);
    if (isClean) {
      return (
        <div
          data-native-chat-role="handoff-clean"
          data-wake-source="handoff"
          data-message-id={message.id}
          className="py-2 pb-5 tracking-normal"
        >
          <div className="flex items-center gap-3">
            <span aria-hidden="true" className="h-px flex-1 bg-[#E8E8ED]" />
            <span className="inline-flex items-center gap-1.5 text-[11.5px] text-[#86868B]">
              <span>上下文已空白重置 · 长期记忆保持连贯</span>
              {timeLabel && <span className="tabular-nums text-[#AEAEB2]">· {timeLabel}</span>}
            </span>
            <span aria-hidden="true" className="h-px flex-1 bg-[#E8E8ED]" />
          </div>
        </div>
      );
    }

    const handoffSummary = resolvedEvent?.summary || "规范交接文档已生成";
    const displayMarkdown = formatHandoffMarkdownForDisplay(message.text);
    const generatorLabel =
      message.sourceMeta?.generatorMode === "llm"
        ? "模型生成"
        : message.sourceMeta?.generatorMode === "deterministic_fallback"
          ? "离线汇总"
          : null;

    return (
      <div
        data-native-chat-role="handoff"
        data-wake-source="handoff"
        data-message-id={message.id}
        className="py-2 pb-5 tracking-normal"
      >
        <div className="flex items-center gap-3">
          <span aria-hidden="true" className="h-px flex-1 bg-[#E8E8ED]" />
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            className="inline-flex max-w-[88%] items-center gap-1.5 rounded-full border border-[#E8E8ED] bg-[#FFFFFF] px-3 py-1.5 text-[12px] text-[#424245] shadow-[var(--sh-card)] transition-colors hover:bg-[#F5F5F7]"
          >
            <FileText className="size-3.5 shrink-0 text-[#0071E3]" />
            <span className="shrink-0 font-medium text-[#1D1D1F]">会话已交接重置</span>
            <span aria-hidden="true" className="shrink-0 text-[#D2D2D7]">
              ·
            </span>
            <span className="min-w-0 truncate text-[#6E6E73]">{handoffSummary}</span>
            <span aria-hidden="true" className="shrink-0 text-[#D2D2D7]">
              ·
            </span>
            <span className="inline-flex shrink-0 items-center gap-0.5 font-medium text-[#0066CC]">
              <span>{expanded ? "收起文档" : "查看交接文档"}</span>
              {expanded ? (
                <ChevronUp className="size-3.5" />
              ) : (
                <ChevronDown className="size-3.5" />
              )}
            </span>
          </button>
          <span aria-hidden="true" className="h-px flex-1 bg-[#E8E8ED]" />
        </div>

        {expanded && (
          <div className="mt-2.5 rounded-[12px] border border-[#E8E8ED] bg-[#FFFFFF] p-4 shadow-[var(--sh-card)]">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-[#E8E8ED] pb-2.5">
              <div className="flex min-w-0 items-center gap-2">
                <span className="text-[12.5px] font-semibold text-[#1D1D1F]">规范交接文档</span>
                {generatorLabel && (
                  <span className="rounded-full bg-[#F5F5F7] px-2 py-0.5 text-[10.5px] text-[#6E6E73]">
                    {generatorLabel}
                  </span>
                )}
                {timeLabel && (
                  <span className="tabular-nums text-[11px] text-[#86868B]">{timeLabel}</span>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => copyToClipboard(message.text)}
                  className="inline-flex items-center gap-1 rounded-full bg-[#F5F5F7] px-2.5 py-1 text-[11px] font-medium text-[#424245] transition-colors hover:bg-[#E8E8ED] hover:text-[#1D1D1F]"
                >
                  {isCopied ? (
                    <>
                      <Check className="size-3 text-[#0071E3]" />
                      <span>已复制</span>
                    </>
                  ) : (
                    <>
                      <Copy className="size-3" />
                      <span>复制</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setExpanded(false)}
                  className="inline-flex items-center gap-0.5 rounded-full px-2 py-1 text-[11px] text-[#6E6E73] transition-colors hover:bg-[#F5F5F7] hover:text-[#1D1D1F]"
                >
                  <span>收起</span>
                  <ChevronUp className="size-3" />
                </button>
              </div>
            </div>
            <StreamingMarkdown content={displayMarkdown} streaming={false} />
          </div>
        )}
      </div>
    );
  }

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

  // ── Human User Right-Aligned Bubble (Apple #F5F5F7 capsule + multimodal images) ───
  if (message.role === "user") {
    const displayText = formatUserDisplayText(message);
    const images = message.images ?? [];
    const hasImages = images.length > 0;
    const hasText = displayText.length > 0;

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
          {hasImages && !hasText ? (
            <div className="max-w-[82%]">
              {images.length === 1 ? (
                <button
                  type="button"
                  onClick={() => setLightboxImage(images[0]!)}
                  aria-label={`预览图片 ${images[0]!.name ?? ""}`}
                  className="group/img block overflow-hidden rounded-[12px] bg-[#F5F5F7] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
                >
                  <BotMediaImage
                    url={images[0]!.url}
                    alt={images[0]!.name ?? "用户图片"}
                    className="block max-h-[220px] max-w-[260px] rounded-[12px] object-cover transition-transform duration-150 group-hover/img:scale-[1.01]"
                  />
                </button>
              ) : (
                <div className="grid max-w-[280px] grid-cols-2 gap-1.5">
                  {images.map((img) => (
                    <button
                      key={img.id || img.fileName}
                      type="button"
                      onClick={() => setLightboxImage(img)}
                      aria-label={`预览图片 ${img.name ?? ""}`}
                      className="group/img block overflow-hidden rounded-[12px] bg-[#F5F5F7] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
                    >
                      <BotMediaImage
                        url={img.url}
                        alt={img.name ?? "用户图片"}
                        className="block aspect-square w-full rounded-[12px] object-cover transition-transform duration-150 group-hover/img:scale-[1.02]"
                      />
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div
              className={`max-w-[82%] rounded-[18px] bg-[#F5F5F7] text-[14.5px] leading-[1.55] text-[#1D1D1F] ${
                hasImages ? "p-2.5" : "px-4 py-2.5"
              }`}
            >
              {hasImages && (
                <div className="mb-2">
                  {images.length === 1 ? (
                    <button
                      type="button"
                      onClick={() => setLightboxImage(images[0]!)}
                      aria-label={`预览图片 ${images[0]!.name ?? ""}`}
                      className="group/img block overflow-hidden rounded-[12px] bg-white/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
                    >
                      <BotMediaImage
                        url={images[0]!.url}
                        alt={images[0]!.name ?? "用户图片"}
                        className="block max-h-[220px] max-w-[260px] rounded-[12px] object-cover transition-transform duration-150 group-hover/img:scale-[1.01]"
                      />
                    </button>
                  ) : (
                    <div className="grid max-w-[280px] grid-cols-2 gap-1.5">
                      {images.map((img) => (
                        <button
                          key={img.id || img.fileName}
                          type="button"
                          onClick={() => setLightboxImage(img)}
                          aria-label={`预览图片 ${img.name ?? ""}`}
                          className="group/img block overflow-hidden rounded-[12px] bg-white/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
                        >
                          <BotMediaImage
                            url={img.url}
                            alt={img.name ?? "用户图片"}
                            className="block aspect-square w-full rounded-[12px] object-cover transition-transform duration-150 group-hover/img:scale-[1.02]"
                          />
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {hasText && (
                <div className={`whitespace-pre-wrap break-words ${hasImages ? "px-1.5 pb-0.5" : ""}`}>
                  {displayText}
                </div>
              )}
            </div>
          )}

          <div className="mt-1 flex items-center gap-2 pr-1 text-[11px] text-[#86868B] opacity-0 transition-opacity duration-150 group-hover/user-row:opacity-100">
            {hasText && (
              <button
                type="button"
                title="复制消息"
                onClick={() => copyToClipboard(displayText)}
                className="inline-flex items-center gap-1 rounded px-1 py-0.5 hover:bg-black/[.05] hover:text-[#1D1D1F]"
              >
                {isCopied ? <Check className="size-3 text-[#1D7D38]" /> : <Copy className="size-3" />}
              </button>
            )}
            {timeLabel && <span className="tabular-nums">{timeLabel}</span>}
          </div>
        </div>

        {lightboxImage &&
          typeof document !== "undefined" &&
          createPortal(
            <div
              role="dialog"
              aria-modal="true"
              aria-label={lightboxImage.name ? `图片预览：${lightboxImage.name}` : "图片预览"}
              onClick={() => setLightboxImage(null)}
              className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6 backdrop-blur-md"
            >
              <button
                type="button"
                aria-label="关闭图片预览"
                onClick={(e) => {
                  e.stopPropagation();
                  setLightboxImage(null);
                }}
                className="fixed top-5 right-5 z-10 p-2 text-white/80 transition-colors hover:text-white focus:outline-none"
              >
                <X className="size-6 stroke-[1.75]" />
              </button>
              <div
                onClick={(e) => e.stopPropagation()}
                className="flex max-h-full max-w-full flex-col items-center"
              >
                <BotMediaImage
                  url={lightboxImage.url}
                  alt={lightboxImage.name ?? "图片预览"}
                  loading="eager"
                  className="max-h-[86vh] max-w-[90vw] rounded-[12px] object-contain"
                />
                {lightboxImage.name && (
                  <span className="mt-3 max-w-[80vw] truncate text-[12px] text-white/80">
                    {lightboxImage.name}
                  </span>
                )}
              </div>
            </div>,
            document.body,
          )}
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

        {/* Quiet bottom control bar: always visible on latest assistant turn or active TTS playback, hover-reveal on history */}
        {!isError && (
          <div
            className={`mt-2 flex flex-wrap items-center gap-1.5 text-[11.5px] text-[#86868B] transition-opacity duration-150 ${
              isLatestAssistant || isActiveTtsRow
                ? "opacity-100"
                : "opacity-0 focus-within:opacity-100 group-hover/bot-row:opacity-100"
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
            {answerText && (
              <MessageSpeakControl
                messageId={message.id}
                text={answerText}
                onOpenTtsSettings={onOpenTtsSettings}
              />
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
