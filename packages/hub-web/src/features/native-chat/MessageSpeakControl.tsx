import { memo } from "react";
import { Loader2, Square, Volume2 } from "lucide-react";
import { formatAudioTime, useTtsMessageState } from "./useTtsPlayer";

export interface MessageSpeakControlProps {
  messageId: string;
  text: string;
  onOpenTtsSettings?: () => void;
  idleLabel?: string;
}

/**
 * Shared Apple minimal TTS speak control (reused by Chat `TranscriptMessageRow` & `# 项目同步群`).
 * Uses `useTtsMessageState(messageId)` so non-active rows never re-render on 250ms `timeupdate` ticks.
 */
export const MessageSpeakControl = memo(function MessageSpeakControl({
  messageId,
  text,
  onOpenTtsSettings,
  idleLabel = "朗读回复",
}: MessageSpeakControlProps) {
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

  const actionLabel =
    myStatus === "playing"
      ? "停止朗读"
      : myStatus === "loading"
        ? "取消语音合成"
        : idleLabel;

  return (
    <span className="inline-flex items-center gap-1.5">
      <button
        type="button"
        title={actionLabel}
        aria-label={actionLabel}
        onClick={() => toggleSpeak(messageId, text)}
        className={`inline-flex items-center gap-1 rounded-full transition-colors ${
          myStatus === "playing"
            ? "bg-[#EEF5FE] px-2 py-0.5 font-medium text-[#0066CC] hover:bg-[#DCEBFC]"
            : myStatus === "loading"
              ? "bg-[#F5F5F7] px-2 py-0.5 text-[#424245] hover:bg-[#E8E8ED]"
              : "rounded-md px-1.5 py-1 text-[#86868B] hover:bg-[#F5F5F7] hover:text-[#1D1D1F]"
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
          <span className="max-w-[200px] truncate" title={errorMessage}>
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
});
