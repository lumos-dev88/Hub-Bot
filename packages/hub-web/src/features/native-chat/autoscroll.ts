/**
 * Hub-Bot Native Chat — Pure Autoscroll, Duration, Turn-Status & Block-Folding Helpers
 *
 * Modeled directly on Orca's pure transcript state helpers:
 *   - `native-chat-autoscroll.ts`
 *   - `native-chat-duration.ts`
 *   - `native-chat-live-line.ts`
 *   - `native-chat-turn-fold.ts`
 */

import type { BotMessage, BotMessageBlock, BotTurnVerdict } from "../bots/catalog";
import type { BotStreamViewState } from "../bots/useBotsStore";

export const AUTOSCROLL_BOTTOM_THRESHOLD_PX = 48;

export function isNearBottom(
  scrollTop: number,
  clientHeight: number,
  scrollHeight: number,
  thresholdPx = AUTOSCROLL_BOTTOM_THRESHOLD_PX,
): boolean {
  const distanceFromBottom = scrollHeight - clientHeight - scrollTop;
  return distanceFromBottom <= thresholdPx;
}

/** Orca `formatNativeChatDuration`: 48 -> "48s", 90 -> "1m 30s", 3665 -> "1h 1m 5s" */
export function formatTurnDurationSeconds(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  if (safe < 60) return `${safe}s`;
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  if (hours > 0) {
    return seconds > 0 ? `${hours}h ${minutes}m ${seconds}s` : `${hours}h ${minutes}m`;
  }
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

export function formatTurnDurationMs(durationMs: number): string {
  if (durationMs < 1_000) return "<1s";
  return formatTurnDurationSeconds(Math.round(durationMs / 1000));
}

export interface ActiveTurnLineSummary {
  label: string;
  tone: "normal" | "blue" | "warn";
  showStopButton: boolean;
  isPulse: boolean;
}

/**
 * Orca priority ladder for live turn activity line:
 *   stopping > slow-wait/retry >=30s > active running tool > slow-wait >=15s > thinking > statusLabel > waiting
 */
export function deriveActiveTurnLine(
  stream: BotStreamViewState,
  waitingFirstByteSeconds: number,
): ActiveTurnLineSummary {
  if (stream.stopping) {
    return {
      label: "正在停止本轮…",
      tone: "warn",
      showStopButton: false,
      isPulse: true,
    };
  }

  const runningTool = [...stream.tools].reverse().find((t) => t.status === "running");
  if (runningTool) {
    const detail = runningTool.summary ? ` · ${runningTool.summary}` : "";
    return {
      label: `正在调用 ${runningTool.name}${detail}`,
      tone: "normal",
      showStopButton: false,
      isPulse: true,
    };
  }

  const hasAnyOutput =
    Boolean(stream.text) || Boolean(stream.reasoning) || stream.tools.length > 0;

  if (!hasAnyOutput && waitingFirstByteSeconds >= 30) {
    return {
      label: `上游模型响应较慢（已等待 ${waitingFirstByteSeconds}s，可能正在网络退避重试），可继续等待或点击停止`,
      tone: "warn",
      showStopButton: true,
      isPulse: true,
    };
  }

  if (!hasAnyOutput && waitingFirstByteSeconds >= 15) {
    return {
      label: stream.statusLabel
        ? `${stream.statusLabel}（已等待 ${waitingFirstByteSeconds}s）`
        : `正在等待上游模型响应（已等待 ${waitingFirstByteSeconds}s）…`,
      tone: "blue",
      showStopButton: false,
      isPulse: true,
    };
  }

  const lastBlock = stream.blocks.at(-1);
  if (lastBlock?.type === "reasoning" || (Boolean(stream.reasoning) && !stream.text)) {
    return {
      label: "思考中…",
      tone: "normal",
      showStopButton: false,
      isPulse: true,
    };
  }

  if (stream.statusLabel) {
    return {
      label: stream.statusLabel,
      tone: "blue",
      showStopButton: false,
      isPulse: true,
    };
  }

  if (!hasAnyOutput) {
    return {
      label: "等待模型响应…",
      tone: "normal",
      showStopButton: false,
      isPulse: true,
    };
  }

  return {
    label: "生成回复中…",
    tone: "normal",
    showStopButton: false,
    isPulse: true,
  };
}

export type TurnWorkStep =
  | {
      kind: "reasoning";
      key: string;
      text: string;
      durationMs?: number;
    }
  | {
      kind: "tool";
      key: string;
      toolId: string;
      name: string;
      status: "running" | "done" | "error";
      summary?: string;
      durationMs?: number;
    }
  | {
      kind: "note";
      key: string;
      text: string;
    };

export interface PartitionedBotMessage {
  workSteps: TurnWorkStep[];
  answerText: string;
  hasWorkSteps: boolean;
  toolCount: number;
  failedToolCount: number;
  verdict: BotTurnVerdict;
  durationMs?: number;
}

/**
 * Partitions a settled assistant message into:
 *   - `workSteps`: collapsed inside the Orca-style `已处理 Xs >` row
 *   - `answerText`: the final assistant prose rendered directly on the white canvas
 *
 * Fully backward-compatible with legacy JSONL messages lacking `blocks` / `turnMeta`.
 */
export function partitionBotMessage(message: BotMessage): PartitionedBotMessage {
  const verdict: BotTurnVerdict =
    message.turnMeta?.verdict ?? (message.meta === "error" ? "failed" : "completed");
  const durationMs = message.turnMeta?.durationMs;

  const isLegacyChannelSend =
    !message.tools?.length &&
    !message.blocks?.length &&
    Boolean(message.meta?.startsWith("channel_send"));

  if (isLegacyChannelSend) {
    const step: TurnWorkStep = {
      kind: "tool",
      key: `legacy-${message.id}`,
      toolId: `legacy-${message.id}`,
      name: "send_channel_reply",
      status: "done",
      summary: message.text,
    };
    return {
      workSteps: [step],
      answerText: "",
      hasWorkSteps: true,
      toolCount: 1,
      failedToolCount: 0,
      verdict,
      durationMs,
    };
  }

  // Modern ordered blocks path
  if (message.blocks && message.blocks.length > 0) {
    const blocks = message.blocks;
    // Keep the last trailing text block(s) after the final non-text step as visible answer prose
    let lastWorkIdx = -1;
    for (let i = blocks.length - 1; i >= 0; i--) {
      if (blocks[i]!.type !== "text") {
        lastWorkIdx = i;
        break;
      }
    }

    const workSteps: TurnWorkStep[] = [];
    const answerParts: string[] = [];
    let toolCount = 0;
    let failedToolCount = 0;

    blocks.forEach((block: BotMessageBlock, idx: number) => {
      if (block.type === "reasoning") {
        const trimmed = block.text.trim();
        if (!trimmed) return;
        const rDuration =
          block.startedAt !== undefined && block.completedAt !== undefined
            ? Math.max(0, block.completedAt - block.startedAt)
            : undefined;
        workSteps.push({
          kind: "reasoning",
          key: `r-${idx}`,
          text: trimmed,
          durationMs: rDuration,
        });
      } else if (block.type === "tool") {
        toolCount++;
        if (block.status === "error") failedToolCount++;
        workSteps.push({
          kind: "tool",
          key: `t-${block.toolId}-${idx}`,
          toolId: block.toolId,
          name: block.name,
          status: block.status,
          summary: block.summary,
          durationMs: block.durationMs,
        });
      } else if (block.type === "text") {
        if (idx < lastWorkIdx) {
          const trimmed = block.text.trim();
          if (trimmed) {
            workSteps.push({ kind: "note", key: `n-${idx}`, text: trimmed });
          }
        } else {
          answerParts.push(block.text);
        }
      }
    });

    const answerText = answerParts.join("").trim() || (workSteps.length === 0 ? message.text : "");
    return {
      workSteps,
      answerText,
      hasWorkSteps: workSteps.length > 0,
      toolCount,
      failedToolCount,
      verdict,
      durationMs,
    };
  }

  // Legacy fallback (messages persisted before Slice 1 `blocks`)
  const workSteps: TurnWorkStep[] = [];
  if (message.reasoning?.trim()) {
    workSteps.push({
      kind: "reasoning",
      key: `legacy-r-${message.id}`,
      text: message.reasoning.trim(),
    });
  }
  let toolCount = 0;
  let failedToolCount = 0;
  for (const [idx, tool] of (message.tools ?? []).entries()) {
    toolCount++;
    if (tool.status === "error") failedToolCount++;
    workSteps.push({
      kind: "tool",
      key: `legacy-t-${tool.toolId}-${idx}`,
      toolId: tool.toolId,
      name: tool.name,
      status: tool.status,
      summary: tool.summary,
      durationMs: tool.durationMs,
    });
  }

  return {
    workSteps,
    answerText: message.text,
    hasWorkSteps: workSteps.length > 0,
    toolCount,
    failedToolCount,
    verdict,
    durationMs,
  };
}

export function describeSettledTurnHeadline(part: PartitionedBotMessage): string {
  const durationLabel =
    part.durationMs !== undefined ? formatTurnDurationMs(part.durationMs) : null;

  if (part.verdict === "interrupted") {
    return durationLabel ? `已中断 · ${durationLabel}` : "已中断";
  }
  if (part.verdict === "failed") {
    return durationLabel ? `执行失败 · ${durationLabel}` : "执行失败";
  }
  if (durationLabel) {
    return `已处理 ${durationLabel}`;
  }
  if (part.toolCount > 0) {
    return `已执行 ${part.toolCount} 项工具调用`;
  }
  return "已思考";
}
