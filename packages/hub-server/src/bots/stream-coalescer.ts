/**
 * Hub-Bot — Server-side Bot Stream Delta Coalescer (Orca-inspired)
 *
 * Batches high-frequency `delta` / `reasoning_delta` token chunks per Bot over a
 * short coalescing window (default 60ms) before fanning out to WebSocket listeners,
 * while guaranteeing strict barrier ordering:
 *   - Switching between `delta` and `reasoning_delta` flushes synchronously first.
 *   - Any non-delta barrier event (`turn_start`, `tool_start`, `tool_update`,
 *     `tool_end`, `turn_stopping`, `turn_end`, `error`, `queue_updated`, etc.)
 *     flushes pending text synchronously before emitting the barrier event.
 *   - Buffers exceeding `maxBufferBytes` flush immediately so memory stays bounded.
 *   - Every emitted Bot event receives a per-Bot monotonic `seq` number.
 */

import type { BotStreamEvent } from "./types.js";

export const DEFAULT_STREAM_COALESCE_MS = 60;
export const DEFAULT_STREAM_MAX_BUFFER_BYTES = 16 * 1024;

interface PendingBuffer {
  kind: "delta" | "reasoning_delta";
  text: string;
  bytes: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface BotStreamCoalescerOptions {
  coalesceMs?: number;
  maxBufferBytes?: number;
}

export class BotStreamCoalescer {
  private readonly coalesceMs: number;
  private readonly maxBufferBytes: number;
  private readonly seqByBot = new Map<string, number>();
  private readonly pendingByBot = new Map<string, PendingBuffer>();

  constructor(
    private readonly emitRaw: (botId: string, event: BotStreamEvent) => void,
    opts?: BotStreamCoalescerOptions,
  ) {
    this.coalesceMs = Math.max(0, opts?.coalesceMs ?? DEFAULT_STREAM_COALESCE_MS);
    this.maxBufferBytes = Math.max(256, opts?.maxBufferBytes ?? DEFAULT_STREAM_MAX_BUFFER_BYTES);
  }

  getSeq(botId: string): number {
    return this.seqByBot.get(botId) ?? 0;
  }

  private nextSeq(botId: string): number {
    const next = (this.seqByBot.get(botId) ?? 0) + 1;
    this.seqByBot.set(botId, next);
    return next;
  }

  private dispatchWithSeq(botId: string, event: BotStreamEvent): void {
    if (event.type === "pong") {
      this.emitRaw(botId, event);
      return;
    }
    const seq = this.nextSeq(botId);
    this.emitRaw(botId, { ...event, seq });
  }

  emit(botId: string, event: BotStreamEvent): void {
    if (event.type === "delta" || event.type === "reasoning_delta") {
      if (!event.text) return;

      // Coalescing disabled -> flush directly with seq
      if (this.coalesceMs === 0) {
        this.flushBot(botId);
        this.dispatchWithSeq(botId, event);
        return;
      }

      const existing = this.pendingByBot.get(botId);
      if (existing && existing.kind !== event.type) {
        this.flushBot(botId);
      }

      const current = this.pendingByBot.get(botId);
      const chunkBytes = Buffer.byteLength(event.text, "utf-8");
      if (current) {
        current.text += event.text;
        current.bytes += chunkBytes;
        if (current.bytes >= this.maxBufferBytes) {
          this.flushBot(botId);
        }
        return;
      }

      if (chunkBytes >= this.maxBufferBytes) {
        this.dispatchWithSeq(botId, event);
        return;
      }

      const timer = setTimeout(() => {
        this.flushBot(botId);
      }, this.coalesceMs);
      timer.unref?.();
      const buffer: PendingBuffer = {
        kind: event.type,
        text: event.text,
        bytes: chunkBytes,
        timer,
      };
      this.pendingByBot.set(botId, buffer);
      return;
    }

    // Barrier event: always flush pending deltas synchronously first
    this.flushBot(botId);
    this.dispatchWithSeq(botId, event);
  }

  flushBot(botId: string): void {
    const buffer = this.pendingByBot.get(botId);
    if (!buffer) return;
    if (buffer.timer !== null) {
      clearTimeout(buffer.timer);
      buffer.timer = null;
    }
    this.pendingByBot.delete(botId);
    if (!buffer.text) return;
    if (buffer.kind === "delta") {
      this.dispatchWithSeq(botId, { type: "delta", botId, text: buffer.text });
    } else {
      this.dispatchWithSeq(botId, { type: "reasoning_delta", botId, text: buffer.text });
    }
  }

  flushAll(): void {
    for (const botId of [...this.pendingByBot.keys()]) {
      this.flushBot(botId);
    }
  }

  disposeBot(botId: string): void {
    const buffer = this.pendingByBot.get(botId);
    if (buffer?.timer !== null && buffer?.timer !== undefined) {
      clearTimeout(buffer.timer);
    }
    this.pendingByBot.delete(botId);
  }

  disposeAll(): void {
    for (const buffer of this.pendingByBot.values()) {
      if (buffer.timer !== null) {
        clearTimeout(buffer.timer);
      }
    }
    this.pendingByBot.clear();
  }
}
