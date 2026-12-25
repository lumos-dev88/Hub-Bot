import { AlertTriangle, CornerDownRight, Image as ImageIcon, Play, Trash2, X, Zap } from "lucide-react";
import type { BotQueuedMessage, BotQueuePauseReason } from "../bots/catalog";

export interface QueuedMessageStripProps {
  items: BotQueuedMessage[];
  pausedReason: BotQueuePauseReason | null;
  onCancel: (queueId: string) => void;
  onClear: () => void;
  onResume: () => void;
  onSendNow: (queueId: string) => void;
}

/**
 * Orca-inspired follow-up message queue strip docked right above the composer.
 * Styled natively in Apple `suzhe-ui` tokens (#F5F5F7 on #FFFFFF, zero drop shadow).
 */
export function QueuedMessageStrip({
  items,
  pausedReason,
  onCancel,
  onClear,
  onResume,
  onSendNow,
}: QueuedMessageStripProps) {
  if (items.length === 0) return null;

  const pauseLabel =
    pausedReason === "interrupted"
      ? "因手动停止，待发队列已暂停"
      : pausedReason === "failed"
        ? "因上一轮执行失败，待发队列已暂停"
        : null;

  return (
    <div className="mb-2 rounded-[14px] bg-[#F5F5F7] px-3 py-2 text-[12px] text-[#1D1D1F]">
      <div className="flex items-center justify-between gap-2 pb-1.5">
        <div className="flex items-center gap-1.5 font-medium text-[#424245]">
          <CornerDownRight className="size-3.5 text-[#0071E3]" />
          <span className="tabular-nums">待发队列（{items.length}）</span>
          {!pausedReason && (
            <span className="text-[11px] font-normal text-[#86868B]">本轮结束后自动发送</span>
          )}
        </div>
        <div className="flex items-center gap-1">
          {pausedReason && (
            <button
              type="button"
              onClick={onResume}
              className="inline-flex items-center gap-1 rounded-full bg-[#0071E3] px-2.5 py-0.5 text-[11px] font-medium text-white transition-colors hover:bg-[#0077ED]"
            >
              <Play className="size-2.5 fill-current" />
              <span>继续发送</span>
            </button>
          )}
          <button
            type="button"
            title="清空队列"
            onClick={onClear}
            className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] text-[#6E6E73] transition-colors hover:bg-black/[.06] hover:text-[#1D1D1F]"
          >
            <Trash2 className="size-3" />
            <span>清空</span>
          </button>
        </div>
      </div>

      {pauseLabel && (
        <div className="mb-1.5 flex items-center gap-1.5 rounded-[8px] bg-[#FFF4E5] px-2.5 py-1 text-[11.5px] text-[#B64400]">
          <AlertTriangle className="size-3.5 shrink-0" />
          <span>{pauseLabel}，确认后点击「继续发送」或单条插队。</span>
        </div>
      )}

      <div className="space-y-1">
        {items.map((item, idx) => {
          const imageCount = item.images?.length ?? 0;
          const trimmedText = item.text.trim();
          return (
            <div
              key={item.id}
              className="group/q flex items-center gap-2 rounded-[10px] bg-white px-2.5 py-1.5 shadow-[var(--sh-card)]"
            >
              <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-[#86868B]">
                #{idx + 1}
              </span>
              {imageCount > 0 && !trimmedText ? (
                <span className="inline-flex min-w-0 flex-1 items-center gap-1 truncate text-[12.5px] tabular-nums text-[#424245]">
                  <ImageIcon className="size-3.5 shrink-0 text-[#6E6E73]" />
                  <span>[{imageCount} 张图片]</span>
                </span>
              ) : (
                <>
                  {imageCount > 0 && (
                    <span className="inline-flex shrink-0 items-center gap-1 rounded bg-[#F5F5F7] px-1.5 py-0.5 text-[11px] tabular-nums text-[#6E6E73]">
                      <ImageIcon className="size-3 shrink-0" />
                      <span>[{imageCount} 张图片]</span>
                    </span>
                  )}
                  <span className="min-w-0 flex-1 truncate text-[12.5px] text-[#1D1D1F]">
                    {item.text}
                  </span>
                </>
              )}
              <button
                type="button"
                title="停止当前回合，立即发送这条消息（Steer）"
                onClick={() => onSendNow(item.id)}
                className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-[#EEF5FE] px-2 py-0.5 text-[11px] font-medium text-[#0066CC] opacity-85 transition-all hover:bg-[#0071E3] hover:text-white group-hover/q:opacity-100"
              >
                <Zap className="size-2.5" />
                <span>插队</span>
              </button>
              <button
                type="button"
                aria-label="撤回排队消息"
                title="撤回"
                onClick={() => onCancel(item.id)}
                className="grid size-5 shrink-0 place-items-center rounded-full text-[#86868B] transition-colors hover:bg-black/[.06] hover:text-[#1D1D1F]"
              >
                <X className="size-3" />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
