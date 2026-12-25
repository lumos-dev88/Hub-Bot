/**
 * Hub-Bot — Structured Turn Message Block Reducers
 *
 * Extracted from `bots/manager.ts` (HUB-16 Wave 1) with zero behavior change.
 * Pure helpers managing streaming text, reasoning, and tool-call blocks during
 * a Bot turn and finalizing them for durable JSONL persistence.
 */

import type { BotMessageBlock } from "./types.js";

export function closeOpenReasoningBlock(blocks: BotMessageBlock[], nowMs: number): void {
  const last = blocks.at(-1);
  if (last && last.type === "reasoning" && last.completedAt === undefined) {
    last.completedAt = nowMs;
  }
}

export function appendTextBlock(blocks: BotMessageBlock[], text: string, nowMs: number): void {
  if (!text) return;
  closeOpenReasoningBlock(blocks, nowMs);
  const last = blocks.at(-1);
  if (last && last.type === "text") {
    last.text += text;
  } else {
    blocks.push({ type: "text", text });
  }
}

export function appendReasoningBlock(blocks: BotMessageBlock[], text: string, nowMs: number): void {
  if (!text) return;
  const last = blocks.at(-1);
  if (last && last.type === "reasoning" && last.completedAt === undefined) {
    last.text += text;
  } else {
    blocks.push({ type: "reasoning", text, startedAt: nowMs });
  }
}

export function upsertToolBlock(
  blocks: BotMessageBlock[],
  tool: {
    toolId: string;
    name: string;
    status: "running" | "done" | "error";
    summary?: string;
    durationMs?: number;
  },
  nowMs: number,
): void {
  closeOpenReasoningBlock(blocks, nowMs);
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b && b.type === "tool" && b.toolId === tool.toolId) {
      b.name = tool.name || b.name;
      b.status = tool.status;
      if (tool.summary !== undefined) b.summary = tool.summary;
      if (tool.durationMs !== undefined) b.durationMs = tool.durationMs;
      return;
    }
  }
  blocks.push({
    type: "tool",
    toolId: tool.toolId,
    name: tool.name,
    status: tool.status,
    ...(tool.summary !== undefined ? { summary: tool.summary } : {}),
    ...(tool.durationMs !== undefined ? { durationMs: tool.durationMs } : {}),
  });
}

export function finalizeTurnBlocks(
  blocks: BotMessageBlock[],
  fallbackStatus: "done" | "error",
  nowMs: number,
): BotMessageBlock[] {
  closeOpenReasoningBlock(blocks, nowMs);
  return blocks
    .map((b): BotMessageBlock | null => {
      if (b.type === "text") {
        return b.text ? { type: "text", text: b.text } : null;
      }
      if (b.type === "reasoning") {
        return b.text.trim()
          ? {
              type: "reasoning",
              text: b.text.trim(),
              ...(b.startedAt !== undefined ? { startedAt: b.startedAt } : {}),
              ...(b.completedAt !== undefined ? { completedAt: b.completedAt } : {}),
            }
          : null;
      }
      return {
        type: "tool",
        toolId: b.toolId,
        name: b.name,
        status: b.status === "running" ? fallbackStatus : b.status,
        ...(b.summary !== undefined ? { summary: b.summary } : {}),
        ...(b.durationMs !== undefined ? { durationMs: b.durationMs } : {}),
      };
    })
    .filter((b): b is BotMessageBlock => b !== null);
}
