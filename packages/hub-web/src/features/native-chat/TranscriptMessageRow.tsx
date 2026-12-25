import { memo, useMemo } from "react";
import { AlertTriangle, Check, Copy, RotateCcw } from "lucide-react";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import type { BotMessage } from "../bots/catalog";
import { useBotsStore } from "../bots/useBotsStore";
import { partitionBotMessage } from "./autoscroll";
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

export interface TranscriptMessageRowProps {
  message: BotMessage;
  canRetry?: boolean;
  onRetry?: (messageId: string) => void;
}

/**
 * Memoized settled transcript message row.
 * Never re-renders while a subsequent live turn is streaming deltas.
 */
export const TranscriptMessageRow = memo(function TranscriptMessageRow({
  message,
  canRetry = false,
  onRetry,
}: TranscriptMessageRowProps) {
  const { isCopied, copyToClipboard } = useCopyToClipboard();
  const timeLabel = useMemo(() => formatMessageTime(message), [message]);
  const partitioned = useMemo(
    () => (message.role === "bot" ? partitionBotMessage(message) : null),
    [message],
  );

  if (message.role === "user") {
    const displayText = formatUserDisplayText(message);
    return (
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
    );
  }

  const isError = message.meta === "error";
  const answerText = partitioned?.answerText ?? message.text;

  return (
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
        <div className="mt-2 flex items-center gap-1.5 text-[11.5px] text-[#86868B] opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover/bot-row:opacity-100">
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
          {timeLabel && <span className="ml-1 tabular-nums">{timeLabel}</span>}
        </div>
      )}
    </div>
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
