import { memo, useEffect, useState } from "react";
import {
  AlertCircle,
  Brain,
  Check,
  ChevronRight,
  Loader2,
  MessageSquareText,
  Wrench,
} from "lucide-react";
import type { BotStreamViewState } from "../bots/useBotsStore";
import {
  deriveActiveTurnLine,
  describeSettledTurnHeadline,
  formatTurnDurationMs,
  formatTurnDurationSeconds,
  type PartitionedBotMessage,
  type TurnWorkStep,
} from "./autoscroll";

function StepItem({ step }: { step: TurnWorkStep }) {
  const [open, setOpen] = useState(false);

  if (step.kind === "reasoning") {
    const preview = step.text.replace(/\s+/g, " ").slice(0, 96);
    const hasMore = step.text.length > 96 || step.text.includes("\n");
    return (
      <div className="rounded-[10px] bg-[#F5F5F7] px-3 py-2 text-[12.5px] text-[#6E6E73]">
        <button
          type="button"
          onClick={() => hasMore && setOpen((v) => !v)}
          className={`flex w-full items-center gap-1.5 text-left ${hasMore ? "cursor-pointer" : "cursor-default"}`}
        >
          <Brain className="size-3.5 shrink-0 text-[#86868B]" />
          <span className="font-medium text-[#424245]">
            思考过程
            {step.durationMs !== undefined ? (
              <span className="ml-1 font-normal tabular-nums text-[#86868B]">
                {formatTurnDurationMs(step.durationMs)}
              </span>
            ) : null}
          </span>
          {!open && (
            <span className="min-w-0 flex-1 truncate text-[12px] text-[#86868B]">{preview}</span>
          )}
          {hasMore && (
            <ChevronRight
              className={`ml-auto size-3.5 shrink-0 text-[#86868B] transition-transform duration-150 ${
                open ? "rotate-90" : ""
              }`}
            />
          )}
        </button>
        {(open || !hasMore) && (
          <div className="mt-1.5 max-h-64 overflow-y-auto whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-[#6E6E73]">
            {step.text}
          </div>
        )}
      </div>
    );
  }

  if (step.kind === "note") {
    return (
      <div className="flex items-start gap-2 px-1 py-0.5 text-[12.5px] leading-relaxed text-[#6E6E73]">
        <MessageSquareText className="mt-0.5 size-3.5 shrink-0 text-[#86868B]" />
        <span className="min-w-0 whitespace-pre-wrap break-words">{step.text}</span>
      </div>
    );
  }

  const hasDetail = Boolean(step.summary && step.summary.length > 0);
  return (
    <div className="rounded-[10px] bg-[#F5F5F7] px-3 py-1.5 text-[12.5px]">
      <button
        type="button"
        onClick={() => hasDetail && setOpen((v) => !v)}
        className={`flex w-full items-center gap-2 text-left ${hasDetail ? "cursor-pointer" : "cursor-default"}`}
      >
        {step.status === "running" ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin text-[#0071E3]" />
        ) : step.status === "error" ? (
          <AlertCircle className="size-3.5 shrink-0 text-[#D70015]" />
        ) : (
          <Check className="size-3.5 shrink-0 text-[#1D7D38]" />
        )}
        <Wrench className="size-3 shrink-0 text-[#86868B]" />
        <span className="font-mono text-[12px] font-medium text-[#1D1D1F]">{step.name}</span>
        {step.summary && !open && (
          <span className="min-w-0 flex-1 truncate text-[12px] text-[#6E6E73]">{step.summary}</span>
        )}
        {step.durationMs !== undefined && (
          <span className="ml-auto shrink-0 font-mono text-[11px] tabular-nums text-[#86868B]">
            {formatTurnDurationMs(step.durationMs)}
          </span>
        )}
        {hasDetail && (
          <ChevronRight
            className={`size-3.5 shrink-0 text-[#86868B] transition-transform duration-150 ${
              open ? "rotate-90" : ""
            }`}
          />
        )}
      </button>
      {open && step.summary && (
        <div className="mt-1.5 max-h-56 overflow-y-auto whitespace-pre-wrap break-words border-t border-[#E8E8ED] pt-1.5 font-mono text-[11.5px] leading-relaxed text-[#424245]">
          {step.summary}
        </div>
      )}
    </div>
  );
}

/**
 * Orca-style settled turn fold row (`已处理 48s >`) rendered above assistant prose.
 * Clicking lazily mounts the chronological timeline of reasoning & tool steps.
 */
export const SettledTurnWorkBar = memo(function SettledTurnWorkBar({
  partitioned,
}: {
  partitioned: PartitionedBotMessage;
}) {
  const [expanded, setExpanded] = useState(false);

  if (!partitioned.hasWorkSteps && partitioned.durationMs === undefined) {
    return null;
  }

  const headline = describeSettledTurnHeadline(partitioned);
  const metaParts: string[] = [];
  if (partitioned.durationMs !== undefined && partitioned.toolCount > 0) {
    metaParts.push(`${partitioned.toolCount} 次工具`);
  }
  if (partitioned.failedToolCount > 0) {
    metaParts.push(`${partitioned.failedToolCount} 项异常`);
  }

  const toneClass =
    partitioned.verdict === "failed"
      ? "text-[#D70015]"
      : partitioned.verdict === "interrupted"
        ? "text-[#B64400]"
        : "text-[#6E6E73] hover:text-[#1D1D1F]";

  if (!partitioned.hasWorkSteps) {
    return (
      <div className="mb-2 flex items-center gap-2 text-[12.5px] tabular-nums text-[#86868B]">
        <span>{headline}</span>
      </div>
    );
  }

  return (
    <div className="mb-2.5">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className={`group/turn-bar inline-flex items-center gap-1.5 py-0.5 text-[12.5px] tabular-nums transition-colors ${toneClass}`}
      >
        <span className="font-medium">{headline}</span>
        {metaParts.length > 0 && (
          <span className="text-[12px] font-normal text-[#86868B]">· {metaParts.join(" · ")}</span>
        )}
        <ChevronRight
          className={`size-3.5 text-[#86868B] transition-transform duration-150 group-hover/turn-bar:text-current ${
            expanded ? "rotate-90" : ""
          }`}
        />
      </button>

      {expanded && (
        <div className="mt-2 space-y-1.5 border-l-2 border-[#E8E8ED] pl-3">
          {partitioned.workSteps.map((step) => (
            <StepItem key={step.key} step={step} />
          ))}
        </div>
      )}
    </div>
  );
});

/**
 * Orca-style live turn status row (`正在处理 12s · 正在调用 scout_run`)
 * with shared 1s clock, slow-wait escalation (15s blue / 30s amber + Stop button),
 * and collapsible live step inspector.
 */
export function LiveTurnWorkBar({
  stream,
  onInterrupt,
}: {
  stream: BotStreamViewState;
  onInterrupt: () => void;
}) {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    if (!stream.isStreaming) return;
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => clearInterval(timer);
  }, [stream.isStreaming]);

  const elapsedSeconds = stream.startedAt
    ? Math.max(0, Math.floor((nowMs - stream.startedAt) / 1000))
    : 0;
  const isWaitingFirstByte =
    !stream.text && !stream.reasoning && stream.tools.length === 0;
  const waitingFirstByteSeconds = isWaitingFirstByte ? elapsedSeconds : 0;

  const activity = deriveActiveTurnLine(stream, waitingFirstByteSeconds);

  const liveSteps: TurnWorkStep[] = [];
  stream.blocks.forEach((block, idx) => {
    if (block.type === "reasoning" && block.text.trim()) {
      liveSteps.push({
        kind: "reasoning",
        key: `live-r-${idx}`,
        text: block.text.trim(),
      });
    } else if (block.type === "tool") {
      liveSteps.push({
        kind: "tool",
        key: `live-t-${block.toolId}-${idx}`,
        toolId: block.toolId,
        name: block.name,
        status: block.status,
        summary: block.summary,
        durationMs: block.durationMs,
      });
    }
  });

  const canExpand = liveSteps.length > 0;

  const pillToneClass =
    activity.tone === "warn"
      ? "rounded-[10px] bg-[#FFF4E5] px-3 py-1.5 text-[#B64400]"
      : activity.tone === "blue"
        ? "rounded-[10px] bg-[#EEF5FE] px-3 py-1.5 text-[#0066CC]"
        : "py-0.5 text-[#6E6E73]";

  return (
    <div className="mb-2.5">
      <div
        role="status"
        className={`flex flex-wrap items-center gap-2 text-[12.5px] tabular-nums ${pillToneClass}`}
      >
        <span
          className={`size-1.5 shrink-0 rounded-full ${
            activity.tone === "warn"
              ? "bg-[#B64400]"
              : "bg-[#0071E3]"
          } ${activity.isPulse ? "animate-pulse" : ""}`}
        />

        <span className="font-medium text-[#1D1D1F]">
          {stream.stopping ? "停止中" : `处理中 ${formatTurnDurationSeconds(elapsedSeconds)}`}
        </span>

        <span
          className={`min-w-0 truncate ${
            activity.tone === "normal" ? "text-[#6E6E73]" : "text-current"
          }`}
        >
          · {activity.label}
        </span>

        {activity.showStopButton && (
          <button
            type="button"
            onClick={onInterrupt}
            className="ml-1 rounded-full bg-white px-2.5 py-0.5 text-[11px] font-medium text-[#B64400] shadow-[var(--sh-card)] transition-colors hover:bg-[#FFF0F1] hover:text-[#D70015]"
          >
            停止本轮
          </button>
        )}

        {canExpand && (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
            className="ml-auto inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11.5px] text-[#6E6E73] transition-colors hover:bg-black/[.05] hover:text-[#1D1D1F]"
          >
            <span>{liveSteps.length} 步</span>
            <ChevronRight
              className={`size-3 transition-transform duration-150 ${expanded ? "rotate-90" : ""}`}
            />
          </button>
        )}
      </div>

      {expanded && liveSteps.length > 0 && (
        <div className="mt-2 space-y-1.5 border-l-2 border-[#E8E8ED] pl-3">
          {liveSteps.map((step) => (
            <StepItem key={step.key} step={step} />
          ))}
        </div>
      )}
    </div>
  );
}
