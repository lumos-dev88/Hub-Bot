import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Brain,
  ChevronDown,
  ChevronUp,
  FilePenLine,
  FileText,
  GitBranch,
  Globe,
  Layers,
  Loader2,
  MessageSquareText,
  Plug,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import type { BotStreamViewState } from "../bots/useBotsStore";
import {
  classifyToolStep,
  deriveActiveTurnLine,
  describeSettledTurnHeadline,
  formatTurnDurationMs,
  formatTurnDurationSeconds,
  stripMarkdownForPreview,
  summarizeWorkStepActivities,
  type PartitionedBotMessage,
  type ToolStepCategory,
  type TurnWorkStep,
} from "./autoscroll";
import { StreamingMarkdown } from "./StreamingMarkdown";

function toSingleLinePreview(text: string, maxLen = 120): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, maxLen)}…`;
}

function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

function ToolCategoryIcon({
  category,
  className,
}: {
  category: ToolStepCategory;
  className?: string;
}) {
  switch (category) {
    case "read":
      return <FileText className={className} />;
    case "edit":
      return <FilePenLine className={className} />;
    case "search":
      return <Search className={className} />;
    case "command":
      return <Terminal className={className} />;
    case "web":
      return <Globe className={className} />;
    case "mcp":
      return <Plug className={className} />;
    case "subagent":
      return <GitBranch className={className} />;
    case "context":
      return <Layers className={className} />;
    default:
      return <Wrench className={className} />;
  }
}

/**
 * Bounded-height scrollable container for expanded work steps with edge fade masks
 * and optional auto-follow during live streaming (pauses when user scrolls up).
 */
function WorkStepsList({
  steps,
  live = false,
}: {
  steps: TurnWorkStep[];
  live?: boolean;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const autoFollowRef = useRef(live);
  const [fade, setFade] = useState<{ top: boolean; bottom: boolean }>({
    top: false,
    bottom: false,
  });

  const updateFade = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const hasOverflow = el.scrollHeight > el.clientHeight + 2;
    const top = hasOverflow && el.scrollTop > 4;
    const bottom = hasOverflow && el.scrollTop + el.clientHeight < el.scrollHeight - 4;
    setFade((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }));
  }, []);

  const handleScroll = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    if (live) {
      autoFollowRef.current = el.scrollHeight - el.clientHeight - el.scrollTop <= 24;
    }
    updateFade();
  }, [live, updateFade]);

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (live && autoFollowRef.current) {
      el.scrollTop = el.scrollHeight;
    }
    const raf = requestAnimationFrame(updateFade);
    return () => cancelAnimationFrame(raf);
  }, [steps, live, updateFade]);

  const fadeClass =
    fade.top && fade.bottom
      ? "work-steps-mask-both"
      : fade.top
        ? "work-steps-mask-top"
        : fade.bottom
          ? "work-steps-mask-bottom"
          : "";

  return (
    <div
      ref={listRef}
      onScroll={handleScroll}
      className={`mt-1.5 max-h-[min(360px,42vh)] space-y-1 overflow-y-auto overscroll-contain ${fadeClass}`}
    >
      {steps.map((step, idx) => (
        <StepItem
          key={step.key}
          step={step}
          isLiveActive={live && idx === steps.length - 1}
        />
      ))}
    </div>
  );
}

function StepItem({
  step,
  isLiveActive = false,
}: {
  step: TurnWorkStep;
  isLiveActive?: boolean;
}) {
  const [open, setOpen] = useState(false);

  if (step.kind === "reasoning") {
    const preview = stripMarkdownForPreview(step.text);
    const expandable = step.text.trim().length > 0;
    return (
      <div className="min-w-0">
        <button
          type="button"
          aria-expanded={expandable ? open : undefined}
          onClick={() => expandable && setOpen((v) => !v)}
          className={`group/step flex w-full min-w-0 items-center gap-2 overflow-hidden py-[3px] text-left text-[13px] leading-[1.45] text-[#6E6E73] transition-colors ${
            expandable ? "cursor-pointer hover:text-[#1D1D1F]" : "cursor-default"
          }`}
        >
          <span className="flex size-4 shrink-0 items-center justify-center text-[#86868B] transition-colors group-hover/step:text-[#424245]">
            {open ? (
              <ChevronUp className="size-3.5" />
            ) : (
              <Brain className="size-3.5" />
            )}
          </span>
          <span
            className={`shrink-0 text-[#424245] group-hover/step:text-[#1D1D1F] ${
              isLiveActive ? "shimmer" : ""
            }`}
          >
            思考
          </span>
          {preview && (
            <>
              <span className="shrink-0 text-[#AEAEB2]">·</span>
              <span className="min-w-0 flex-1 truncate text-[12.5px] text-[#86868B]">
                {preview}
              </span>
            </>
          )}
          {step.durationMs !== undefined && (
            <span className="ml-auto shrink-0 font-mono text-[11px] tabular-nums text-[#86868B]">
              {formatTurnDurationMs(step.durationMs)}
            </span>
          )}
        </button>

        {open && (
          <div className="ml-6 mt-1.5 mb-1.5 max-h-64 overflow-y-auto rounded-[10px] bg-[#F5F5F7] px-3.5 py-2.5">
            <StreamingMarkdown content={step.text} streaming={isLiveActive} compact />
          </div>
        )}
      </div>
    );
  }

  if (step.kind === "note") {
    const isLong = step.text.length > 100 || step.text.includes("\n");
    const preview = toSingleLinePreview(step.text, 100);
    return (
      <div className="min-w-0">
        <button
          type="button"
          aria-expanded={isLong ? open : undefined}
          onClick={() => isLong && setOpen((v) => !v)}
          className={`group/step flex w-full min-w-0 items-center gap-2 overflow-hidden py-[3px] text-left text-[13px] leading-[1.45] text-[#6E6E73] transition-colors ${
            isLong ? "cursor-pointer hover:text-[#1D1D1F]" : "cursor-default"
          }`}
        >
          <span className="flex size-4 shrink-0 items-center justify-center text-[#86868B] transition-colors group-hover/step:text-[#424245]">
            {open ? (
              <ChevronUp className="size-3.5" />
            ) : (
              <MessageSquareText className="size-3.5" />
            )}
          </span>
          <span className="min-w-0 flex-1 truncate text-[12.5px] text-[#6E6E73]">
            {preview}
          </span>
        </button>
        {open && isLong && (
          <div className="ml-6 mt-1.5 mb-1.5 max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded-[10px] bg-[#F5F5F7] px-3.5 py-2.5 text-[12.5px] leading-[1.6] text-[#424245]">
            {step.text}
          </div>
        )}
      </div>
    );
  }

  const singleLineName = toSingleLinePreview(step.name, 200);
  const isLongName = step.name.length > 64 || step.name.includes("\n");
  const hasSummary = Boolean(step.summary && step.summary.trim().length > 0);
  const hasDetail = hasSummary || isLongName;
  const singleLineSummary = step.summary ? toSingleLinePreview(step.summary) : "";
  const category = classifyToolStep(step.name);

  return (
    <div className="min-w-0">
      <button
        type="button"
        aria-expanded={hasDetail ? open : undefined}
        onClick={() => hasDetail && setOpen((v) => !v)}
        className={`group/step flex w-full min-w-0 items-center gap-2 overflow-hidden py-[3px] text-left text-[13px] leading-[1.45] text-[#6E6E73] transition-colors ${
          hasDetail ? "cursor-pointer hover:text-[#1D1D1F]" : "cursor-default"
        }`}
      >
        <span className="flex size-4 shrink-0 items-center justify-center">
          {open ? (
            <ChevronUp className="size-3.5 text-[#86868B] group-hover/step:text-[#1D1D1F]" />
          ) : step.status === "running" ? (
            <Loader2 className="size-3.5 animate-spin text-[#0071E3]" />
          ) : step.status === "error" ? (
            <AlertCircle className="size-3.5 text-[#D70015]" />
          ) : (
            <ToolCategoryIcon
              category={category}
              className="size-3.5 text-[#86868B] transition-colors group-hover/step:text-[#424245]"
            />
          )}
        </span>

        <span
          title={isLongName ? step.name : undefined}
          className={`min-w-0 truncate ${
            singleLineSummary ? "max-w-[55%] shrink" : "flex-1"
          } ${
            step.status === "error"
              ? "text-[#D70015]"
              : "text-[#424245] group-hover/step:text-[#1D1D1F]"
          } ${step.status === "running" ? "shimmer" : ""}`}
        >
          {singleLineName}
        </span>

        {singleLineSummary && (
          <>
            <span className="shrink-0 text-[#AEAEB2]">·</span>
            <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-[#86868B]">
              {singleLineSummary}
            </span>
          </>
        )}

        {step.durationMs !== undefined && (
          <span className="ml-auto shrink-0 font-mono text-[11px] tabular-nums text-[#86868B]">
            {formatTurnDurationMs(step.durationMs)}
          </span>
        )}
      </button>

      {open && hasDetail && (
        <div className="ml-6 mt-1.5 mb-1.5 max-h-60 overflow-y-auto whitespace-pre-wrap break-all rounded-[10px] bg-[#F5F5F7] px-3.5 py-2.5 font-mono text-[12px] leading-[1.6] text-[#424245]">
          {isLongName && hasSummary ? (
            <>
              <div className="text-[#1D1D1F]">{step.name}</div>
              <div className="mt-2 border-t border-[#E8E8ED] pt-2">{step.summary}</div>
            </>
          ) : hasSummary ? (
            step.summary
          ) : (
            step.name
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Minimalist flat streaming-strip fold row rendered above settled assistant prose.
 * Collapsed: `[icon] 已处理 48s · 读取文件并执行命令（3 次）`
 * Expanded:  `^ 已处理 48s · ...` followed by bounded-height borderless flat step rows.
 */
export const SettledTurnWorkBar = memo(function SettledTurnWorkBar({
  partitioned,
}: {
  partitioned: PartitionedBotMessage;
}) {
  const [expanded, setExpanded] = useState(false);

  const activitySummary = useMemo(
    () => summarizeWorkStepActivities(partitioned.workSteps),
    [partitioned.workSteps],
  );

  if (!partitioned.hasWorkSteps && partitioned.durationMs === undefined) {
    return null;
  }

  const headline = describeSettledTurnHeadline(partitioned);
  const metaParts: string[] = [];
  if (activitySummary) {
    metaParts.push(
      partitioned.toolCount > 0
        ? `${activitySummary}（${partitioned.toolCount} 次）`
        : activitySummary,
    );
  } else if (partitioned.durationMs !== undefined && partitioned.toolCount > 0) {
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
      <div className="mb-2.5 flex items-center gap-2 py-[3px] text-[13px] tabular-nums text-[#86868B]">
        <span className="flex size-4 shrink-0 items-center justify-center">
          <Brain className="size-3.5" />
        </span>
        <span>{headline}</span>
      </div>
    );
  }

  return (
    <div className="mb-3 min-w-0">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className={`group/turn-bar inline-flex max-w-full min-w-0 items-center gap-2 py-[3px] text-[13px] leading-[1.45] tabular-nums transition-colors ${toneClass}`}
      >
        <span className="flex size-4 shrink-0 items-center justify-center text-[#86868B] transition-colors group-hover/turn-bar:text-current">
          {expanded ? (
            <ChevronUp className="size-3.5" />
          ) : partitioned.verdict === "failed" ? (
            <AlertCircle className="size-3.5 text-[#D70015]" />
          ) : (
            <Brain className="size-3.5" />
          )}
        </span>
        <span className="shrink-0 font-normal">{headline}</span>
        {metaParts.length > 0 && (
          <span className="min-w-0 truncate text-[12.5px] font-normal text-[#86868B]">
            · {metaParts.join(" · ")}
          </span>
        )}
      </button>

      {expanded && <WorkStepsList steps={partitioned.workSteps} />}
    </div>
  );
});

/**
 * Minimalist live streaming tool strip rendered during active turns.
 * Streams flat tool & reasoning rows in place (default expanded) with 150ms debounced
 * live activity headline, shimmer cue, and bounded-height auto-following list.
 */
export function LiveTurnWorkBar({
  stream,
  onInterrupt,
}: {
  stream: BotStreamViewState;
  onInterrupt: () => void;
}) {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [expanded, setExpanded] = useState(true);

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
  const stableActivityLabel = useDebouncedValue(activity.label, 150);

  const liveSteps: TurnWorkStep[] = useMemo(() => {
    const out: TurnWorkStep[] = [];
    stream.blocks.forEach((block, idx) => {
      if (block.type === "reasoning" && block.text.trim()) {
        out.push({
          kind: "reasoning",
          key: `live-r-${idx}`,
          text: block.text.trim(),
        });
      } else if (block.type === "tool") {
        out.push({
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
    return out;
  }, [stream.blocks]);

  const canExpand = liveSteps.length > 0;

  const statusToneClass =
    activity.tone === "warn"
      ? "text-[#B64400]"
      : activity.tone === "blue"
        ? "text-[#0066CC]"
        : "text-[#86868B]";

  return (
    <div className="mb-3 min-w-0">
      <div
        role="status"
        className="flex flex-wrap items-center gap-2 py-[3px] text-[13px] leading-[1.45] tabular-nums"
      >
        <button
          type="button"
          disabled={!canExpand}
          aria-expanded={canExpand ? expanded : undefined}
          onClick={() => canExpand && setExpanded((v) => !v)}
          className={`group/live-bar inline-flex max-w-full min-w-0 items-center gap-2 text-left transition-colors ${
            canExpand
              ? "cursor-pointer text-[#424245] hover:text-[#1D1D1F]"
              : "cursor-default text-[#424245]"
          }`}
        >
          <span className="flex size-4 shrink-0 items-center justify-center">
            {activity.tone === "warn" ? (
              <AlertCircle className="size-3.5 text-[#B64400]" />
            ) : (
              <Loader2 className="size-3.5 animate-spin text-[#0071E3]" />
            )}
          </span>

          <span className="shimmer shrink-0 font-normal">
            {stream.stopping ? "停止中" : `处理中 ${formatTurnDurationSeconds(elapsedSeconds)}`}
          </span>

          <span className={`min-w-0 truncate text-[12.5px] ${statusToneClass}`}>
            · {stableActivityLabel}
          </span>

          {canExpand && (
            <span className="shrink-0 text-[#86868B] transition-colors group-hover/live-bar:text-[#1D1D1F]">
              {expanded ? (
                <ChevronUp className="size-3.5" />
              ) : (
                <ChevronDown className="size-3.5" />
              )}
            </span>
          )}
        </button>

        {activity.showStopButton && (
          <button
            type="button"
            onClick={onInterrupt}
            className="ml-1 rounded-full bg-[#FFF4E5] px-2.5 py-0.5 text-[11.5px] font-medium text-[#B64400] transition-colors hover:bg-[#FFF0F1] hover:text-[#D70015]"
          >
            停止本轮
          </button>
        )}
      </div>

      {expanded && liveSteps.length > 0 && <WorkStepsList steps={liveSteps} live />}
    </div>
  );
}
