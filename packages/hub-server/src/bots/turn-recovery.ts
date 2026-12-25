/**
 * Hub-Bot — Unexpected Crash Turn Recovery Store
 *
 * Atomically persists in-flight turns to `<HUB_DIR>/state/inflight-turns.json` (0600)
 * so that if the Hub process terminates abnormally (SIGKILL / OOM / uncaught crash)
 * without running graceful `stopAll()` or turn `finally` cleanup, the next startup can
 * detect residual turns and automatically resume them with a built-in crash-loop
 * circuit breaker (default: max 2 recoveries per Bot within a 10-minute rolling window).
 */

import fs from "node:fs";
import path from "node:path";
import { readJsonSafeWithQuarantine, writeJsonAtomicSafe } from "../core/atomic-store.js";
import { createLogger } from "../core/logger.js";

const recoveryLogger = createLogger({ module: "turn-recovery" });

export const DEFAULT_CRASH_RECOVERY_DELAY_MS = 10_000;
export const DEFAULT_CRASH_RECOVERY_MAX_AGE_MS = 2 * 60 * 60 * 1000; // 2 hours
export const DEFAULT_CRASH_LOOP_MAX_ATTEMPTS = 2;
export const DEFAULT_CRASH_LOOP_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const MAX_PROMPT_PREVIEW_CHARS = 400;

export interface InflightTurnRecord {
  botId: string;
  turnId: string;
  channel: string;
  sender: string;
  promptPreview: string;
  trackedTaskIds?: string[];
  scopedDirs?: string[];
  startedAt: number;
  internal?: boolean;
}

export interface RecoveryAttemptRecord {
  at: number;
  turnId: string;
}

export interface InflightTurnsStateFile {
  version: 1;
  turns: Record<string, InflightTurnRecord>;
  recoveryHistory: Record<string, RecoveryAttemptRecord[]>;
}

export type CrashRecoverySkipReason =
  | "stale"
  | "post_restart_handled"
  | "bot_ineligible"
  | "crash_loop_breaker";

export interface SkippedCrashRecovery {
  record: InflightTurnRecord;
  reason: CrashRecoverySkipReason;
}

export interface ConsumedCrashRecoveries {
  toRecover: InflightTurnRecord[];
  skipped: SkippedCrashRecovery[];
}

export interface TurnRecoveryStoreOptions {
  hubDir: string;
  maxAgeMs?: number;
  maxCrashRecoveries?: number;
  crashLoopWindowMs?: number;
  now?: () => Date;
}

function emptyState(): InflightTurnsStateFile {
  return {
    version: 1,
    turns: {},
    recoveryHistory: {},
  };
}

function isValidStateFile(parsed: unknown): parsed is InflightTurnsStateFile {
  if (!parsed || typeof parsed !== "object") return false;
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1) return false;
  if (!obj.turns || typeof obj.turns !== "object" || Array.isArray(obj.turns)) return false;
  if (
    obj.recoveryHistory !== undefined &&
    (!obj.recoveryHistory || typeof obj.recoveryHistory !== "object" || Array.isArray(obj.recoveryHistory))
  ) {
    return false;
  }
  return true;
}

export function sanitizeRecoveryPromptPreview(raw: string): string {
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (normalized.length <= MAX_PROMPT_PREVIEW_CHARS) return normalized;
  return `${normalized.slice(0, MAX_PROMPT_PREVIEW_CHARS - 1)}…`;
}

export class TurnRecoveryStore {
  readonly filePath: string;
  readonly maxAgeMs: number;
  readonly maxCrashRecoveries: number;
  readonly crashLoopWindowMs: number;
  private readonly nowFn: () => Date;

  constructor(opts: TurnRecoveryStoreOptions) {
    this.filePath = path.join(opts.hubDir, "state", "inflight-turns.json");
    this.maxAgeMs = Math.max(1_000, opts.maxAgeMs ?? DEFAULT_CRASH_RECOVERY_MAX_AGE_MS);
    this.maxCrashRecoveries = Math.max(1, opts.maxCrashRecoveries ?? DEFAULT_CRASH_LOOP_MAX_ATTEMPTS);
    this.crashLoopWindowMs = Math.max(1_000, opts.crashLoopWindowMs ?? DEFAULT_CRASH_LOOP_WINDOW_MS);
    this.nowFn = opts.now ?? (() => new Date());
  }

  private readState(): InflightTurnsStateFile {
    const raw = readJsonSafeWithQuarantine<InflightTurnsStateFile>(this.filePath, emptyState(), {
      validate: isValidStateFile,
      logger: recoveryLogger,
    });
    return {
      version: 1,
      turns: raw.turns && typeof raw.turns === "object" ? { ...raw.turns } : {},
      recoveryHistory:
        raw.recoveryHistory && typeof raw.recoveryHistory === "object" ? { ...raw.recoveryHistory } : {},
    };
  }

  private pruneHistory(
    history: Record<string, RecoveryAttemptRecord[]>,
    nowMs: number,
  ): Record<string, RecoveryAttemptRecord[]> {
    const pruned: Record<string, RecoveryAttemptRecord[]> = {};
    for (const [botId, entries] of Object.entries(history)) {
      if (!Array.isArray(entries)) continue;
      const valid = entries.filter(
        (e) =>
          e &&
          typeof e === "object" &&
          typeof e.at === "number" &&
          Number.isFinite(e.at) &&
          typeof e.turnId === "string" &&
          nowMs - e.at <= this.crashLoopWindowMs &&
          e.at <= nowMs + 60_000,
      );
      if (valid.length > 0) {
        pruned[botId] = valid;
      }
    }
    return pruned;
  }

  private writeState(state: InflightTurnsStateFile): void {
    const nowMs = this.nowFn().getTime();
    const cleaned: InflightTurnsStateFile = {
      version: 1,
      turns: state.turns,
      recoveryHistory: this.pruneHistory(state.recoveryHistory, nowMs),
    };
    writeJsonAtomicSafe(this.filePath, cleaned, {
      dirMode: 0o700,
      fileMode: 0o600,
      logger: recoveryLogger,
    });
  }

  /** Pure read: never creates directories or files on disk. */
  hasPendingInflightTurns(): boolean {
    if (!fs.existsSync(this.filePath)) return false;
    const state = this.readState();
    return Object.keys(state.turns).length > 0;
  }

  /** Pure read snapshot for diagnostics and tests. */
  listInflightTurns(): InflightTurnRecord[] {
    if (!fs.existsSync(this.filePath)) return [];
    const state = this.readState();
    return Object.values(state.turns);
  }

  recordInflightTurn(record: InflightTurnRecord): void {
    const state = this.readState();
    state.turns[record.botId] = {
      ...record,
      promptPreview: sanitizeRecoveryPromptPreview(record.promptPreview),
      ...(record.trackedTaskIds && record.trackedTaskIds.length > 0
        ? { trackedTaskIds: [...new Set(record.trackedTaskIds)] }
        : {}),
      ...(record.scopedDirs && record.scopedDirs.length > 0 ? { scopedDirs: [...record.scopedDirs] } : {}),
    };
    this.writeState(state);
  }

  clearInflightTurn(botId: string, expectedTurnId?: string): boolean {
    if (!fs.existsSync(this.filePath)) return false;
    const state = this.readState();
    const existing = state.turns[botId];
    if (!existing) return false;
    if (expectedTurnId && existing.turnId !== expectedTurnId) {
      return false;
    }
    delete state.turns[botId];
    this.writeState(state);
    return true;
  }

  /**
   * Called during graceful `stopAll()` shutdown so intentionally stopped turns
   * are never mistaken for unexpected crashes on the next boot.
   * Preserves recent `recoveryHistory` without creating the file if absent.
   */
  clearAllInflightTurns(): number {
    if (!fs.existsSync(this.filePath)) return 0;
    const state = this.readState();
    const count = Object.keys(state.turns).length;
    if (count === 0) return 0;
    state.turns = {};
    this.writeState(state);
    return count;
  }

  /**
   * Atomically inspects and consumes all residual in-flight turns left behind by an
   * unexpected crash, applying staleness checks, `post_restart_hook` deduplication,
   * bot eligibility filtering, and the per-Bot crash-loop circuit breaker.
   *
   * All consumed records are removed from `state.turns` BEFORE returning so an
   * error during recovery dispatch cannot cause an unthrottled infinite loop.
   */
  consumeRecoverableTurns(filter?: {
    skipBotIds?: Set<string>;
    isBotEligible?: (botId: string) => boolean;
  }): ConsumedCrashRecoveries {
    if (!fs.existsSync(this.filePath)) {
      return { toRecover: [], skipped: [] };
    }
    const state = this.readState();
    const entries = Object.entries(state.turns);
    if (entries.length === 0) {
      return { toRecover: [], skipped: [] };
    }

    const nowMs = this.nowFn().getTime();
    const prunedHistory = this.pruneHistory(state.recoveryHistory, nowMs);
    const toRecover: InflightTurnRecord[] = [];
    const skipped: SkippedCrashRecovery[] = [];

    for (const [botId, record] of entries) {
      if (!record || typeof record !== "object" || typeof record.startedAt !== "number") {
        continue;
      }
      if (nowMs - record.startedAt > this.maxAgeMs) {
        skipped.push({ record, reason: "stale" });
        continue;
      }
      if (filter?.skipBotIds?.has(botId)) {
        skipped.push({ record, reason: "post_restart_handled" });
        continue;
      }
      if (filter?.isBotEligible && !filter.isBotEligible(botId)) {
        skipped.push({ record, reason: "bot_ineligible" });
        continue;
      }

      const recent = prunedHistory[botId] ?? [];
      if (recent.length >= this.maxCrashRecoveries) {
        skipped.push({ record, reason: "crash_loop_breaker" });
        continue;
      }

      prunedHistory[botId] = [...recent, { at: nowMs, turnId: record.turnId }];
      toRecover.push(record);
    }

    this.writeState({
      version: 1,
      turns: {},
      recoveryHistory: prunedHistory,
    });

    return { toRecover, skipped };
  }
}
