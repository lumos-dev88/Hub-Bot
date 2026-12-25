/**
 * Hub-Bot Web — Per-Bot Message Reconciliation Ledger (`contract/hub-15-v1`)
 *
 * Inspired by Alma `threadStateLedger.ts`:
 *   - Tracks live WS/optimistic message write timestamps (`liveWrites`) and deletions (`tombstones`)
 *   - Enforces a `requestedAt` fence when reconciling slow REST snapshots against live messages:
 *     any live message written after `requestedAt` is preserved and merged rather than clobbered
 *   - Deduplicates by message id and preserves the more complete message payload (never regresses text/blocks/tools)
 *   - Bounded capacity (`MAX_ENTRIES = 1000` per bot) to prevent unbounded memory growth
 */

import type { BotMessage } from "./catalog";

export const MAX_ENTRIES = 1000;

interface BotThreadLedger {
  liveWrites: Map<string, number>;
  tombstones: Map<string, number>;
}

const ledgersByBot = new Map<string, BotThreadLedger>();

function getOrCreateLedger(botId: string): BotThreadLedger {
  let ledger = ledgersByBot.get(botId);
  if (!ledger) {
    ledger = {
      liveWrites: new Map<string, number>(),
      tombstones: new Map<string, number>(),
    };
    ledgersByBot.set(botId, ledger);
  }
  return ledger;
}

function trimBoundedMap(map: Map<string, number>, maxEntries = MAX_ENTRIES): void {
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

export function markLiveWrite(botId: string, messageId: string, nowMs = Date.now()): void {
  if (!botId || !messageId) return;
  const ledger = getOrCreateLedger(botId);
  ledger.tombstones.delete(messageId);
  ledger.liveWrites.delete(messageId);
  ledger.liveWrites.set(messageId, nowMs);
  trimBoundedMap(ledger.liveWrites);
}

export function addTombstone(botId: string, messageId: string, nowMs = Date.now()): void {
  if (!botId || !messageId) return;
  const ledger = getOrCreateLedger(botId);
  ledger.liveWrites.delete(messageId);
  ledger.tombstones.delete(messageId);
  ledger.tombstones.set(messageId, nowMs);
  trimBoundedMap(ledger.tombstones);
}

export function isTombstoned(botId: string, messageId: string): boolean {
  return ledgersByBot.get(botId)?.tombstones.has(messageId) ?? false;
}

export function getLiveWriteTime(botId: string, messageId: string): number | undefined {
  return ledgersByBot.get(botId)?.liveWrites.get(messageId);
}

export function getLedgerSizes(botId: string): { liveWrites: number; tombstones: number } {
  const ledger = ledgersByBot.get(botId);
  return {
    liveWrites: ledger?.liveWrites.size ?? 0,
    tombstones: ledger?.tombstones.size ?? 0,
  };
}

export function clearBotLedger(botId: string): void {
  ledgersByBot.delete(botId);
}

export function clearAllLedgers(): void {
  ledgersByBot.clear();
}

/**
 * Merges two versions of the same message id without regressing streamed text,
 * blocks, tool records, reasoning, turn metadata, or attachments.
 * `preferred` wins on scalar metadata ties while richer collections/text are preserved.
 */
export function mergeMessageVersions(base: BotMessage, preferred: BotMessage): BotMessage {
  const text =
    preferred.text.length >= base.text.length ? preferred.text : base.text;

  const baseBlocks = base.blocks ?? [];
  const prefBlocks = preferred.blocks ?? [];
  const blocks =
    prefBlocks.length >= baseBlocks.length
      ? prefBlocks.length > 0
        ? prefBlocks
        : undefined
      : baseBlocks;

  const baseTools = base.tools ?? [];
  const prefTools = preferred.tools ?? [];
  const tools =
    prefTools.length >= baseTools.length
      ? prefTools.length > 0
        ? prefTools
        : undefined
      : baseTools;

  const baseReasoning = base.reasoning ?? "";
  const prefReasoning = preferred.reasoning ?? "";
  const reasoning =
    prefReasoning.length >= baseReasoning.length
      ? prefReasoning || undefined
      : baseReasoning;

  const images =
    preferred.images && preferred.images.length > 0
      ? preferred.images
      : base.images && base.images.length > 0
        ? base.images
        : undefined;

  const scopedDirs =
    preferred.scopedDirs && preferred.scopedDirs.length > 0
      ? preferred.scopedDirs
      : base.scopedDirs && base.scopedDirs.length > 0
        ? base.scopedDirs
        : undefined;

  return {
    ...base,
    ...preferred,
    text,
    time: preferred.time || base.time,
    ...(preferred.ts ?? base.ts ? { ts: preferred.ts ?? base.ts } : {}),
    ...(preferred.meta ?? base.meta ? { meta: preferred.meta ?? base.meta } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(blocks !== undefined ? { blocks } : {}),
    ...(images !== undefined ? { images } : {}),
    ...(scopedDirs !== undefined ? { scopedDirs } : {}),
    ...(preferred.context ?? base.context ? { context: preferred.context ?? base.context } : {}),
    ...(preferred.turnMeta ?? base.turnMeta ? { turnMeta: preferred.turnMeta ?? base.turnMeta } : {}),
    ...(preferred.collab ?? base.collab ? { collab: preferred.collab ?? base.collab } : {}),
    ...(preferred.eventKind ?? base.eventKind
      ? { eventKind: preferred.eventKind ?? base.eventKind }
      : {}),
    ...(preferred.wakeSource ?? base.wakeSource
      ? { wakeSource: preferred.wakeSource ?? base.wakeSource }
      : {}),
    ...(preferred.threadTaskId ?? base.threadTaskId
      ? { threadTaskId: preferred.threadTaskId ?? base.threadTaskId }
      : {}),
    ...(preferred.sourceMeta ?? base.sourceMeta
      ? { sourceMeta: preferred.sourceMeta ?? base.sourceMeta }
      : {}),
  };
}

/**
 * Reconciles a REST `serverSnapshot` requested at `requestedAt` against the
 * current in-memory `prevMessages`:
 *   1. Drops any tombstoned message ids.
 *   2. Deduplicates by id and merges overlapping messages without regressing richer live payloads.
 *   3. Force-retains any message present in `prevMessages` whose `liveWriteTime > requestedAt`
 *      even if absent from `serverSnapshot` (prevents slow REST snapshots from wiping WS live messages).
 */
export function reconcileMessagesSnapshot(
  botId: string,
  prevMessages: BotMessage[],
  serverSnapshot: BotMessage[],
  requestedAt: number,
): BotMessage[] {
  const ledger = ledgersByBot.get(botId);
  const liveWrites = ledger?.liveWrites;
  const tombstones = ledger?.tombstones;

  const prevById = new Map<string, BotMessage>();
  for (const msg of prevMessages) {
    const existing = prevById.get(msg.id);
    prevById.set(msg.id, existing ? mergeMessageVersions(existing, msg) : msg);
  }

  const merged: BotMessage[] = [];
  const mergedIndexById = new Map<string, number>();

  for (const rawServerMsg of serverSnapshot) {
    if (tombstones?.has(rawServerMsg.id)) continue;

    const prevMsg = prevById.get(rawServerMsg.id);
    const liveWriteAt = liveWrites?.get(rawServerMsg.id);
    const liveIsNewer = liveWriteAt !== undefined && liveWriteAt > requestedAt;

    let candidate = rawServerMsg;
    if (prevMsg) {
      candidate = liveIsNewer
        ? mergeMessageVersions(rawServerMsg, prevMsg)
        : mergeMessageVersions(prevMsg, rawServerMsg);
    }

    const existingIdx = mergedIndexById.get(candidate.id);
    if (existingIdx !== undefined) {
      merged[existingIdx] = mergeMessageVersions(merged[existingIdx]!, candidate);
    } else {
      mergedIndexById.set(candidate.id, merged.length);
      merged.push(candidate);
    }
  }

  // Rescue live-written messages created after `requestedAt` that are absent from `serverSnapshot`
  for (const prevMsg of prevMessages) {
    if (tombstones?.has(prevMsg.id)) continue;
    if (mergedIndexById.has(prevMsg.id)) continue;
    const liveWriteAt = liveWrites?.get(prevMsg.id);
    if (liveWriteAt !== undefined && liveWriteAt > requestedAt) {
      mergedIndexById.set(prevMsg.id, merged.length);
      merged.push(prevMsg);
    }
  }

  return merged;
}
