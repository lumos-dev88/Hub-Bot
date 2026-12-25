/**
 * Hub-Bot — Concurrent Scout Concurrency Gates, Sticky Lane Lease Pool & Batch Tracker
 *
 * Components:
 *   1. `ScoutSemaphore` & `ScoutGateRegistry`:
 *        Two-level semaphore acquiring ProviderGate BEFORE GlobalGate so slow providers
 *        never starve global slots, with AbortSignal queue cancellation and smooth reconfiguration.
 *   2. `ScoutLeasePool`:
 *        Three-state (`busy` / `held_idle` / evicted) sticky-lane KV-cache lease pool with
 *        strong ownerBotId+workspaceId isolation, idle TTL sweeper (`unref()`), LRU eviction
 *        of `held_idle` ONLY (never interrupts `busy`), and `409 LEASE_EVICTED` tombstones.
 *   3. `ScoutBatchTracker`:
 *        Hybrid `waitMs` sync/detached batch orchestration with single final callback per batch,
 *        300ms per-Bot coalescing window, `cancelBatch` wake suppression, and completed TTL cache.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AppError } from "../core/http.js";
import { createLogger } from "../core/logger.js";

const scoutLogger = createLogger({ module: "scout" });

// ── 1. Two-Level Semaphore (ProviderGate before GlobalGate) ─────────────────

export class ScoutQueueAbortedError extends Error {
  constructor(message = "快筛排队已被取消") {
    super(message);
    this.name = "ScoutQueueAbortedError";
  }
}

export interface ScoutGateStats {
  max: number;
  running: number;
  queued: number;
  free: number;
}

interface GateWaiter {
  resolve: (release: () => void) => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

export class ScoutSemaphore {
  private maxLimit: number;
  private runningCount = 0;
  private readonly waiters: GateWaiter[] = [];

  constructor(max: number) {
    this.maxLimit = Math.max(1, Math.floor(max));
  }

  get max(): number {
    return this.maxLimit;
  }

  setMax(nextMax: number): void {
    this.maxLimit = Math.max(1, Math.floor(nextMax));
    this.drain();
  }

  stats(): ScoutGateStats {
    return {
      max: this.maxLimit,
      running: this.runningCount,
      queued: this.waiters.length,
      free: Math.max(0, this.maxLimit - this.runningCount),
    };
  }

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.runningCount = Math.max(0, this.runningCount - 1);
      this.drain();
    };
  }

  private drain(): void {
    while (this.runningCount < this.maxLimit && this.waiters.length > 0) {
      const next = this.waiters.shift()!;
      next.cleanup();
      this.runningCount++;
      next.resolve(this.makeRelease());
    }
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(new ScoutQueueAbortedError());
    }
    if (this.runningCount < this.maxLimit) {
      this.runningCount++;
      return Promise.resolve(this.makeRelease());
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter: GateWaiter = {
        resolve,
        reject,
        cleanup: () => {},
      };

      if (signal) {
        const onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) {
            this.waiters.splice(idx, 1);
            waiter.cleanup();
            reject(new ScoutQueueAbortedError());
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanup = () => {
          signal.removeEventListener("abort", onAbort);
        };
      }

      this.waiters.push(waiter);
    });
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal);
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export class ScoutGateRegistry {
  private readonly globalGate: ScoutSemaphore;
  private readonly providerGates = new Map<string, ScoutSemaphore>();

  constructor(globalMax = 8, providerLimits: Record<string, number | undefined> = {}) {
    this.globalGate = new ScoutSemaphore(globalMax);
    this.configure(globalMax, providerLimits);
  }

  configure(globalMax: number, providerLimits: Record<string, number | undefined>): void {
    this.globalGate.setMax(globalMax);
    const activeNames = new Set<string>();

    for (const [name, limit] of Object.entries(providerLimits)) {
      if (typeof limit === "number" && Number.isInteger(limit) && limit >= 1) {
        activeNames.add(name);
        const existing = this.providerGates.get(name);
        if (existing) {
          existing.setMax(limit);
        } else {
          this.providerGates.set(name, new ScoutSemaphore(limit));
        }
      }
    }

    for (const [name, gate] of [...this.providerGates.entries()]) {
      if (!activeNames.has(name)) {
        const s = gate.stats();
        if (s.running === 0 && s.queued === 0) {
          this.providerGates.delete(name);
        } else {
          // Relax limit smoothly while existing tasks drain
          gate.setMax(globalMax);
        }
      }
    }
  }

  /**
   * Acquires ProviderGate BEFORE GlobalGate so slow providers never starve global slots.
   */
  async run<T>(providerName: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const providerGate = this.providerGates.get(providerName);
    if (!providerGate) {
      return await this.globalGate.run(fn, signal);
    }
    return await providerGate.run(() => this.globalGate.run(fn, signal), signal);
  }

  stats(): { global: ScoutGateStats; providers: Record<string, ScoutGateStats> } {
    const providers: Record<string, ScoutGateStats> = {};
    for (const [name, gate] of this.providerGates.entries()) {
      providers[name] = gate.stats();
    }
    return {
      global: this.globalGate.stats(),
      providers,
    };
  }
}

// ── 2. Three-State Sticky-Lane Hot Session Lease Pool ───────────────────────

export type ScoutLeaseState = "busy" | "held_idle";

export type ScoutEvictionReason =
  | "lru"
  | "ttl"
  | "busy_timeout"
  | "released"
  | "over_budget"
  | "bot_stopped"
  | "workspace_deleted";

export const DEFAULT_MAX_BUSY_MS = 10 * 60 * 1000;

export interface ScoutToolCallMessage {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface ScoutChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  reasoning_content?: string;
  tool_calls?: ScoutToolCallMessage[];
  tool_call_id?: string;
  name?: string;
}

export interface ScoutLeaseEntry {
  leaseId: string;
  laneId: string;
  ownerBotId: string;
  workspaceId: string;
  workingDir: string;
  provider: string;
  model: string;
  state: ScoutLeaseState;
  messages: ScoutChatMessage[];
  lastPrompt: number;
  warnTokens: number;
  maxTokens: number;
  idleTtlMs: number;
  createdAt: number;
  lastUsedAt: number;
  busySince?: number;
  taskCount: number;
}

export interface ScoutLeaseSummary {
  leaseId: string;
  laneId: string;
  ownerBotId: string;
  workspaceId: string;
  workingDir: string;
  provider: string;
  model: string;
  state: ScoutLeaseState;
  lastPrompt: number;
  warnTokens: number;
  maxTokens: number;
  contextStatus: "ok" | "warn" | "over";
  idleTtlMs: number;
  createdAt: number;
  lastUsedAt: number;
  busySince?: number;
  taskCount: number;
}

export interface ScoutLeasePoolOptions {
  maxSessions?: number;
  defaultIdleTtlMs?: number;
  maxBusyMs?: number;
  sweeperIntervalMs?: number;
  maxEvictedHistory?: number;
  now?: () => number;
}

function canonicalizeDir(dir: string): string {
  const resolved = path.resolve(dir);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export class ScoutLeasePool {
  private maxSessions: number;
  private defaultIdleTtlMs: number;
  private maxBusyMs: number;
  private readonly maxEvictedHistory: number;
  private readonly nowFn: () => number;
  private readonly leases = new Map<string, ScoutLeaseEntry>();
  private readonly evictedLeaseIds = new Map<string, { reason: ScoutEvictionReason; evictedAt: number }>();
  private sweeperHandle: ReturnType<typeof setInterval> | null = null;

  constructor(opts: ScoutLeasePoolOptions = {}) {
    this.maxSessions = Math.max(1, Math.floor(opts.maxSessions ?? 8));
    this.defaultIdleTtlMs = Math.max(1_000, Math.floor(opts.defaultIdleTtlMs ?? 180_000));
    this.maxBusyMs = Math.max(1, Math.floor(opts.maxBusyMs ?? DEFAULT_MAX_BUSY_MS));
    this.maxEvictedHistory = Math.max(16, Math.floor(opts.maxEvictedHistory ?? 200));
    this.nowFn = opts.now ?? (() => Date.now());

    const sweeperIntervalMs = opts.sweeperIntervalMs ?? 30_000;
    if (sweeperIntervalMs > 0) {
      this.startSweeper(sweeperIntervalMs);
    }
  }

  configure(opts: { maxSessions?: number; defaultIdleTtlMs?: number; maxBusyMs?: number }): void {
    if (opts.maxSessions !== undefined) {
      this.maxSessions = Math.max(1, Math.floor(opts.maxSessions));
    }
    if (opts.defaultIdleTtlMs !== undefined) {
      this.defaultIdleTtlMs = Math.max(1_000, Math.floor(opts.defaultIdleTtlMs));
    }
    if (opts.maxBusyMs !== undefined) {
      this.maxBusyMs = Math.max(1, Math.floor(opts.maxBusyMs));
    }
  }

  startSweeper(intervalMs = 30_000): void {
    this.stop();
    this.sweeperHandle = setInterval(() => {
      this.sweepExpired();
    }, Math.max(20, intervalMs));
    this.sweeperHandle.unref?.();
  }

  stop(): void {
    if (this.sweeperHandle) {
      clearInterval(this.sweeperHandle);
      this.sweeperHandle = null;
    }
  }

  private recordEviction(leaseId: string, reason: ScoutEvictionReason): void {
    this.evictedLeaseIds.delete(leaseId);
    this.evictedLeaseIds.set(leaseId, { reason, evictedAt: this.nowFn() });
    while (this.evictedLeaseIds.size > this.maxEvictedHistory) {
      const oldestKey = this.evictedLeaseIds.keys().next().value;
      if (!oldestKey) break;
      this.evictedLeaseIds.delete(oldestKey);
    }
  }

  private allocateLaneId(): string {
    const used = new Set<string>();
    for (const lease of this.leases.values()) {
      used.add(lease.laneId);
    }
    for (let i = 1; i <= Math.max(this.maxSessions, this.leases.size + 1); i++) {
      const candidate = `lane-${i}`;
      if (!used.has(candidate)) return candidate;
    }
    return `lane-${this.leases.size + 1}`;
  }

  sweepExpired(): number {
    const now = this.nowFn();
    let idleEvicted = 0;
    let busyEvicted = 0;
    for (const [leaseId, entry] of [...this.leases.entries()]) {
      if (entry.state === "held_idle" && now - entry.lastUsedAt >= entry.idleTtlMs) {
        this.leases.delete(leaseId);
        this.recordEviction(leaseId, "ttl");
        idleEvicted++;
      } else if (
        entry.state === "busy" &&
        now - (entry.busySince ?? entry.lastUsedAt) >= this.maxBusyMs
      ) {
        const busyDurationMs = now - (entry.busySince ?? entry.lastUsedAt);
        this.leases.delete(leaseId);
        this.recordEviction(leaseId, "busy_timeout");
        busyEvicted++;
        scoutLogger.warn("检测到超长 busy 僵尸快筛租约，已强制兜底回收", {
          leaseId,
          laneId: entry.laneId,
          ownerBotId: entry.ownerBotId,
          workspaceId: entry.workspaceId,
          provider: entry.provider,
          model: entry.model,
          busyDurationMs,
          maxBusyMs: this.maxBusyMs,
        });
      }
    }
    if (idleEvicted > 0) {
      scoutLogger.debug("已按 Idle TTL 回收闲置快筛租约", { evicted: idleEvicted });
    }
    return idleEvicted + busyEvicted;
  }

  createLease(params: {
    ownerBotId: string;
    workspaceId: string;
    workingDir: string;
    provider: string;
    model: string;
    warnTokens: number;
    maxTokens: number;
    idleTtlMs?: number;
  }): ScoutLeaseEntry {
    this.sweepExpired();

    if (this.leases.size >= this.maxSessions) {
      // LRU eviction of `held_idle` ONLY — NEVER interrupt `busy`
      let victim: ScoutLeaseEntry | null = null;
      for (const entry of this.leases.values()) {
        if (entry.state !== "held_idle") continue;
        if (
          !victim ||
          entry.lastUsedAt < victim.lastUsedAt ||
          (entry.lastUsedAt === victim.lastUsedAt && entry.createdAt < victim.createdAt)
        ) {
          victim = entry;
        }
      }
      if (!victim) {
        throw AppError.conflict(
          "CONFLICT",
          `快筛热会话槽位已满（${this.leases.size}/${this.maxSessions} 均为执行中），请稍后重试或释放闲置租约`,
        );
      }
      this.leases.delete(victim.leaseId);
      this.recordEviction(victim.leaseId, "lru");
      scoutLogger.info("热会话池已满，已按 LRU 驱逐闲置租约", {
        evictedLeaseId: victim.leaseId,
        laneId: victim.laneId,
      });
    }

    const now = this.nowFn();
    const entry: ScoutLeaseEntry = {
      leaseId: `sl-${now.toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
      laneId: this.allocateLaneId(),
      ownerBotId: params.ownerBotId,
      workspaceId: params.workspaceId,
      workingDir: canonicalizeDir(params.workingDir),
      provider: params.provider,
      model: params.model,
      state: "busy",
      messages: [],
      lastPrompt: 0,
      warnTokens: params.warnTokens,
      maxTokens: params.maxTokens,
      idleTtlMs: params.idleTtlMs ?? this.defaultIdleTtlMs,
      createdAt: now,
      lastUsedAt: now,
      busySince: now,
      taskCount: 0,
    };
    this.leases.set(entry.leaseId, entry);
    return entry;
  }

  acquireExistingLease(params: {
    leaseId: string;
    callerBotId: string;
    workspaceId: string;
    workingDir: string;
    provider: string;
    model: string;
  }): ScoutLeaseEntry {
    this.sweepExpired();
    const leaseId = params.leaseId.trim();
    const entry = this.leases.get(leaseId);

    if (!entry) {
      const evicted = this.evictedLeaseIds.get(leaseId);
      if (evicted) {
        throw new AppError(
          409,
          "LEASE_EVICTED",
          `热会话租约已回收 (${evicted.reason})，请省略 leaseId 新开槽位`,
          { leaseId, reason: evicted.reason },
        );
      }
      throw AppError.notFound("SCOUT_LEASE_NOT_FOUND", `热会话租约不存在: ${leaseId}`);
    }

    if (entry.ownerBotId !== params.callerBotId || entry.workspaceId !== params.workspaceId) {
      throw AppError.forbidden("无权续用其他 Bot 或其他项目的热会话租约");
    }

    if (entry.state === "busy") {
      throw AppError.conflict("CONFLICT", `热会话租约正在执行中，禁止并发续用: ${leaseId}`);
    }

    const normalizedDir = canonicalizeDir(params.workingDir);
    if (
      entry.workingDir !== normalizedDir ||
      entry.provider !== params.provider ||
      entry.model !== params.model
    ) {
      throw AppError.badRequest(
        "续用热会话租约时 workingDir、provider 与 model 必须与原租约一致",
        "VALIDATION_ERROR",
        { field: "leaseId" },
      );
    }

    if (entry.lastPrompt >= entry.maxTokens) {
      this.leases.delete(leaseId);
      this.recordEviction(leaseId, "over_budget");
      throw new AppError(
        409,
        "LEASE_EVICTED",
        "会话上下文已超预算，已回收，请省略 leaseId 新开槽位",
        { leaseId, reason: "over_budget", lastPrompt: entry.lastPrompt, maxTokens: entry.maxTokens },
      );
    }

    const now = this.nowFn();
    entry.state = "busy";
    entry.busySince = now;
    entry.lastUsedAt = now;
    return entry;
  }

  markIdle(
    leaseId: string,
    update?: {
      messages?: ScoutChatMessage[];
      lastPrompt?: number;
      incrementTaskCount?: boolean;
    },
  ): ScoutLeaseEntry | null {
    const entry = this.leases.get(leaseId);
    if (!entry) return null;
    if (update?.messages !== undefined) {
      entry.messages = update.messages;
    }
    if (update?.lastPrompt !== undefined && Number.isFinite(update.lastPrompt) && update.lastPrompt >= 0) {
      entry.lastPrompt = update.lastPrompt;
    }
    if (update?.incrementTaskCount) {
      entry.taskCount++;
    }
    entry.state = "held_idle";
    entry.busySince = undefined;
    entry.lastUsedAt = this.nowFn();
    return entry;
  }

  releaseLease(leaseId: string, callerBotId: string, workspaceId?: string): boolean {
    this.sweepExpired();
    const cleanId = leaseId.trim();
    const entry = this.leases.get(cleanId);
    if (!entry) {
      const evicted = this.evictedLeaseIds.get(cleanId);
      if (evicted) {
        throw new AppError(409, "LEASE_EVICTED", `热会话租约已回收 (${evicted.reason})`, {
          leaseId: cleanId,
          reason: evicted.reason,
        });
      }
      throw AppError.notFound("SCOUT_LEASE_NOT_FOUND", `热会话租约不存在: ${cleanId}`);
    }
    if (entry.ownerBotId !== callerBotId || (workspaceId && entry.workspaceId !== workspaceId)) {
      throw AppError.forbidden("仅租约所属 Bot 可主动释放该热会话租约");
    }
    this.leases.delete(cleanId);
    this.recordEviction(cleanId, "released");
    return true;
  }

  releaseByBot(botId: string): number {
    let count = 0;
    for (const [leaseId, entry] of [...this.leases.entries()]) {
      if (entry.ownerBotId === botId) {
        this.leases.delete(leaseId);
        this.recordEviction(leaseId, "bot_stopped");
        count++;
      }
    }
    return count;
  }

  releaseByWorkspace(workspaceId: string): number {
    let count = 0;
    for (const [leaseId, entry] of [...this.leases.entries()]) {
      if (entry.workspaceId === workspaceId) {
        this.leases.delete(leaseId);
        this.recordEviction(leaseId, "workspace_deleted");
        count++;
      }
    }
    return count;
  }

  getEvictionInfo(leaseId: string): { reason: ScoutEvictionReason; evictedAt: number } | undefined {
    return this.evictedLeaseIds.get(leaseId.trim());
  }

  listLeases(filter?: { ownerBotId?: string; workspaceId?: string }): ScoutLeaseSummary[] {
    this.sweepExpired();
    const out: ScoutLeaseSummary[] = [];
    for (const entry of this.leases.values()) {
      if (filter?.ownerBotId && entry.ownerBotId !== filter.ownerBotId) continue;
      if (filter?.workspaceId && entry.workspaceId !== filter.workspaceId) continue;
      const contextStatus: ScoutLeaseSummary["contextStatus"] =
        entry.lastPrompt >= entry.maxTokens
          ? "over"
          : entry.lastPrompt >= entry.warnTokens
            ? "warn"
            : "ok";
      out.push({
        leaseId: entry.leaseId,
        laneId: entry.laneId,
        ownerBotId: entry.ownerBotId,
        workspaceId: entry.workspaceId,
        workingDir: entry.workingDir,
        provider: entry.provider,
        model: entry.model,
        state: entry.state,
        lastPrompt: entry.lastPrompt,
        warnTokens: entry.warnTokens,
        maxTokens: entry.maxTokens,
        contextStatus,
        idleTtlMs: entry.idleTtlMs,
        createdAt: entry.createdAt,
        lastUsedAt: entry.lastUsedAt,
        ...(entry.busySince !== undefined ? { busySince: entry.busySince } : {}),
        taskCount: entry.taskCount,
      });
    }
    return out.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  }
}

// ── 3. Hybrid Sync/Async Batch Tracker & Per-Bot Coalescing Callback ────────

export interface ScoutBatchItemResult {
  index: number;
  label?: string;
  status: "pending" | "ok" | "error" | "cancelled";
  leaseId?: string;
  laneId?: string;
  provider?: string;
  model?: string;
  summary?: string;
  error?: string;
  steps?: number;
  promptTokens?: number;
  cachedTokens?: number;
  durationMs?: number;
}

export interface ScoutBatchSnapshot {
  batchId: string;
  ownerBotId: string;
  workspaceId: string;
  originChannel?: string;
  status: "running" | "completed" | "cancelled";
  total: number;
  done: number;
  items: ScoutBatchItemResult[];
  createdAt: number;
  finishedAt?: number;
  detached: boolean;
  delivered: boolean;
}

interface ScoutBatchInternal extends ScoutBatchSnapshot {
  controller: AbortController;
  settledIndices: Set<number>;
  allDonePromise: Promise<void>;
  resolveAllDone: () => void;
}

export interface ScoutBatchTrackerOptions {
  coalesceWindowMs?: number;
  completedTtlMs?: number;
  now?: () => number;
  onBatchesReady?: (ownerBotId: string, batches: ScoutBatchSnapshot[]) => void | Promise<void>;
}

function cloneSnapshot(b: ScoutBatchInternal): ScoutBatchSnapshot {
  return {
    batchId: b.batchId,
    ownerBotId: b.ownerBotId,
    workspaceId: b.workspaceId,
    ...(b.originChannel ? { originChannel: b.originChannel } : {}),
    status: b.status,
    total: b.total,
    done: b.done,
    items: b.items.map((item) => ({ ...item })),
    createdAt: b.createdAt,
    ...(b.finishedAt !== undefined ? { finishedAt: b.finishedAt } : {}),
    detached: b.detached,
    delivered: b.delivered,
  };
}

export class ScoutBatchTracker {
  private readonly coalesceWindowMs: number;
  private readonly completedTtlMs: number;
  private readonly nowFn: () => number;
  private readonly onBatchesReadyFn?: (ownerBotId: string, batches: ScoutBatchSnapshot[]) => void | Promise<void>;
  private readonly batches = new Map<string, ScoutBatchInternal>();
  private readonly pendingWakeByBot = new Map<string, Set<string>>();
  private readonly coalesceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(opts: ScoutBatchTrackerOptions = {}) {
    this.coalesceWindowMs = Math.max(0, Math.floor(opts.coalesceWindowMs ?? 300));
    this.completedTtlMs = Math.max(1_000, Math.floor(opts.completedTtlMs ?? 30 * 60 * 1000));
    this.nowFn = opts.now ?? (() => Date.now());
    this.onBatchesReadyFn = opts.onBatchesReady;
  }

  private pruneExpiredCompleted(): void {
    const now = this.nowFn();
    for (const [id, b] of [...this.batches.entries()]) {
      if (b.status !== "running" && b.finishedAt !== undefined && now - b.finishedAt >= this.completedTtlMs) {
        this.batches.delete(id);
      }
    }
  }

  createBatch(params: {
    ownerBotId: string;
    workspaceId: string;
    originChannel?: string;
    total: number;
    labels?: Array<string | undefined>;
  }): { batchId: string; controller: AbortController } {
    this.pruneExpiredCompleted();
    const total = Math.max(1, Math.floor(params.total));
    const now = this.nowFn();
    const batchId = `sb-${now.toString(36)}-${crypto.randomBytes(3).toString("hex")}`;

    let resolveAllDone!: () => void;
    const allDonePromise = new Promise<void>((resolve) => {
      resolveAllDone = resolve;
    });

    const items: ScoutBatchItemResult[] = Array.from({ length: total }, (_, index) => ({
      index,
      ...(params.labels?.[index] ? { label: params.labels[index] } : {}),
      status: "pending",
    }));

    const rec: ScoutBatchInternal = {
      batchId,
      ownerBotId: params.ownerBotId,
      workspaceId: params.workspaceId,
      ...(params.originChannel ? { originChannel: params.originChannel } : {}),
      status: "running",
      total,
      done: 0,
      items,
      createdAt: now,
      detached: false,
      delivered: false,
      controller: new AbortController(),
      settledIndices: new Set(),
      allDonePromise,
      resolveAllDone,
    };

    this.batches.set(batchId, rec);
    return { batchId, controller: rec.controller };
  }

  recordItemResult(batchId: string, index: number, result: Omit<ScoutBatchItemResult, "index">): void {
    const batch = this.batches.get(batchId);
    if (!batch) return;
    if (index < 0 || index >= batch.total) return;

    batch.items[index] = {
      ...batch.items[index],
      ...result,
      index,
    };

    if (!batch.settledIndices.has(index)) {
      batch.settledIndices.add(index);
      batch.done = batch.settledIndices.size;
    }

    if (batch.status === "running" && batch.done >= batch.total) {
      batch.status = "completed";
      batch.finishedAt = this.nowFn();
      batch.resolveAllDone();

      if (batch.detached && !batch.delivered) {
        this.enqueueCoalescedWake(batch);
      }
    }
  }

  private enqueueCoalescedWake(batch: ScoutBatchInternal): void {
    if (!this.onBatchesReadyFn) return;
    let set = this.pendingWakeByBot.get(batch.ownerBotId);
    if (!set) {
      set = new Set<string>();
      this.pendingWakeByBot.set(batch.ownerBotId, set);
    }
    set.add(batch.batchId);

    if (this.coalesceTimers.has(batch.ownerBotId)) {
      return;
    }

    const flush = () => {
      this.coalesceTimers.delete(batch.ownerBotId);
      const ids = this.pendingWakeByBot.get(batch.ownerBotId);
      this.pendingWakeByBot.delete(batch.ownerBotId);
      if (!ids || ids.size === 0) return;

      const ready: ScoutBatchSnapshot[] = [];
      for (const id of ids) {
        const b = this.batches.get(id);
        if (!b || b.status !== "completed" || b.delivered) continue;
        b.delivered = true;
        ready.push(cloneSnapshot(b));
      }
      if (ready.length > 0 && this.onBatchesReadyFn) {
        Promise.resolve(this.onBatchesReadyFn(batch.ownerBotId, ready)).catch((err) => {
          scoutLogger.error("快筛批次完成回调执行异常", { ownerBotId: batch.ownerBotId, err });
        });
      }
    };

    if (this.coalesceWindowMs === 0) {
      queueMicrotask(flush);
      return;
    }

    const timer = setTimeout(flush, this.coalesceWindowMs);
    timer.unref?.();
    this.coalesceTimers.set(batch.ownerBotId, timer);
  }

  async waitBatch(batchId: string, waitMs: number): Promise<ScoutBatchSnapshot> {
    const batch = this.batches.get(batchId);
    if (!batch) {
      throw AppError.notFound("SCOUT_BATCH_NOT_FOUND", `快筛批次不存在: ${batchId}`);
    }

    if (batch.status !== "running") {
      if (batch.status === "completed") {
        batch.delivered = true;
      }
      return cloneSnapshot(batch);
    }

    if (waitMs <= 0) {
      batch.detached = true;
      return cloneSnapshot(batch);
    }

    let sleepTimer: ReturnType<typeof setTimeout> | null = null;
    const sleepPromise = new Promise<void>((resolve) => {
      sleepTimer = setTimeout(resolve, waitMs);
      sleepTimer.unref?.();
    });

    await Promise.race([batch.allDonePromise, sleepPromise]);
    if (sleepTimer) {
      clearTimeout(sleepTimer);
      sleepTimer = null;
    }

    if (batch.status === "running") {
      batch.detached = true;
    } else if (batch.status === "completed") {
      batch.delivered = true;
    }
    return cloneSnapshot(batch);
  }

  private removePendingWake(ownerBotId: string, batchId: string): void {
    const pending = this.pendingWakeByBot.get(ownerBotId);
    if (!pending) return;
    pending.delete(batchId);
    if (pending.size === 0) {
      this.pendingWakeByBot.delete(ownerBotId);
      const timer = this.coalesceTimers.get(ownerBotId);
      if (timer) {
        clearTimeout(timer);
        this.coalesceTimers.delete(ownerBotId);
      }
    }
  }

  cancelBatch(batchId: string, callerBotId?: string, workspaceId?: string): ScoutBatchSnapshot {
    const batch = this.batches.get(batchId.trim());
    if (!batch) {
      throw AppError.notFound("SCOUT_BATCH_NOT_FOUND", `快筛批次不存在: ${batchId}`);
    }
    if (
      (callerBotId && batch.ownerBotId !== callerBotId) ||
      (workspaceId && batch.workspaceId !== workspaceId)
    ) {
      throw AppError.forbidden("无权取消其他 Bot 或其他项目的快筛批次");
    }

    if (batch.status === "running") {
      batch.status = "cancelled";
      batch.finishedAt = this.nowFn();
      batch.delivered = true;
      for (const item of batch.items) {
        if (item.status === "pending") {
          item.status = "cancelled";
        }
      }
      batch.controller.abort();
      batch.resolveAllDone();
    } else {
      batch.status = "cancelled";
      batch.delivered = true;
    }

    // Suppress any pending coalesced wake for this batch and clear idle timer
    this.removePendingWake(batch.ownerBotId, batch.batchId);
    return cloneSnapshot(batch);
  }

  cancelByBot(botId: string): number {
    let count = 0;
    for (const batch of this.batches.values()) {
      if (batch.ownerBotId !== botId) continue;
      if (batch.status === "running") {
        this.cancelBatch(batch.batchId);
        count++;
      } else if (!batch.delivered) {
        batch.status = "cancelled";
        batch.delivered = true;
      }
    }
    const timer = this.coalesceTimers.get(botId);
    if (timer) {
      clearTimeout(timer);
      this.coalesceTimers.delete(botId);
    }
    this.pendingWakeByBot.delete(botId);
    return count;
  }

  cancelByWorkspace(workspaceId: string): number {
    let count = 0;
    const affectedBots = new Set<string>();
    for (const batch of this.batches.values()) {
      if (batch.workspaceId !== workspaceId) continue;
      affectedBots.add(batch.ownerBotId);
      if (batch.status === "running") {
        this.cancelBatch(batch.batchId);
        count++;
      } else if (!batch.delivered) {
        // Suppress any completed batch still sitting in the 300ms coalesce window
        batch.status = "cancelled";
        batch.delivered = true;
        this.removePendingWake(batch.ownerBotId, batch.batchId);
      } else {
        this.removePendingWake(batch.ownerBotId, batch.batchId);
      }
    }
    for (const botId of affectedBots) {
      const pending = this.pendingWakeByBot.get(botId);
      if (!pending || pending.size === 0) {
        this.pendingWakeByBot.delete(botId);
        const timer = this.coalesceTimers.get(botId);
        if (timer) {
          clearTimeout(timer);
          this.coalesceTimers.delete(botId);
        }
      }
    }
    return count;
  }

  getBatch(batchId: string, callerBotId?: string, workspaceId?: string): ScoutBatchSnapshot {
    this.pruneExpiredCompleted();
    const batch = this.batches.get(batchId.trim());
    if (!batch) {
      throw AppError.notFound("SCOUT_BATCH_NOT_FOUND", `快筛批次不存在: ${batchId}`);
    }
    if (
      (callerBotId && batch.ownerBotId !== callerBotId) ||
      (workspaceId && batch.workspaceId !== workspaceId)
    ) {
      throw AppError.forbidden("无权查看其他 Bot 或其他项目的快筛批次");
    }
    return cloneSnapshot(batch);
  }

  listBatches(filter?: { ownerBotId?: string; workspaceId?: string }): ScoutBatchSnapshot[] {
    this.pruneExpiredCompleted();
    const out: ScoutBatchSnapshot[] = [];
    for (const batch of this.batches.values()) {
      if (filter?.ownerBotId && batch.ownerBotId !== filter.ownerBotId) continue;
      if (filter?.workspaceId && batch.workspaceId !== filter.workspaceId) continue;
      out.push(cloneSnapshot(batch));
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  stop(): void {
    for (const timer of this.coalesceTimers.values()) {
      clearTimeout(timer);
    }
    this.coalesceTimers.clear();
    this.pendingWakeByBot.clear();
    const now = this.nowFn();
    for (const batch of this.batches.values()) {
      if (batch.status === "running") {
        batch.status = "cancelled";
        batch.finishedAt = now;
        batch.delivered = true;
        for (const item of batch.items) {
          if (item.status === "pending") {
            item.status = "cancelled";
          }
        }
        batch.controller.abort();
        batch.resolveAllDone();
      } else if (!batch.delivered) {
        batch.delivered = true;
      }
    }
  }
}
