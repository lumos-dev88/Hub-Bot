/**
 * Hub-Bot — Persistent Scheduled Timer & Wake Scheduler (`<HUB_DIR>/state/timers.json`)
 *
 * Supports two kinds of timers:
 *   - `notify_user`: Zero-LLM-token proactive WeChat text reminder
 *   - `wake_bot`:    Dispatches a wake prompt to a same-workspace Bot's serial FIFO queue
 *
 * Guarantees:
 *   - Atomic 0700/0600 JSON persistence under `<HUB_DIR>/state/timers.json`
 *   - Single-flight tick loop (no overlapping tick re-entry)
 *   - 12-hour expiry anti-avalanche guard (one-shot >12h -> `expired`; repeating -> advance to next future slot)
 *   - Respects global emergency lock (`isLocked()` skips firing without dropping timers)
 *   - Hard isolation: L2/L3 (`lead`/`worker`) cannot read or write `scope: "personal"`;
 *     `wake_bot` never crosses `workspaceId`
 */

import crypto from "node:crypto";
import path from "node:path";
import { readJsonSafeWithQuarantine, writeJsonAtomicSafe } from "../core/atomic-store.js";
import { isLocked } from "../core/config.js";
import { AppError } from "../core/http.js";
import { createLogger } from "../core/logger.js";
import { computeQuietHoursEndIso, isInQuietHours } from "./quiet-hours.js";
import type {
  BotRecord,
  BotRoleTier,
  QuietHoursConfig,
  ScheduledTimerRecord,
  TimerKind,
  TimerRepeatRule,
  TimerScope,
  TimerStatus,
} from "./types.js";

export const DEFAULT_TIMER_TICK_INTERVAL_MS = 15_000;
export const DEFAULT_TIMER_EXPIRY_WINDOW_MS = 12 * 60 * 60 * 1000;
export const DEFAULT_MAINTENANCE_TIMEOUT_MS = 15_000;
const DAY_MS = 24 * 60 * 60 * 1000;

const VALID_SCOPES = new Set<TimerScope>(["personal", "workspace"]);
const VALID_KINDS = new Set<TimerKind>(["notify_user", "wake_bot"]);
const VALID_REPEAT_RULES = new Set<TimerRepeatRule>(["none", "daily", "weekdays", "weekly"]);
const VALID_STATUSES = new Set<TimerStatus>([
  "scheduled",
  "firing",
  "completed",
  "cancelled",
  "expired",
  "failed",
]);

const timersLogger = createLogger({ module: "timers" });

export interface TimerCallerContext {
  botId: string;
  tier: BotRoleTier | "human";
  workspaceId?: string;
}

export interface CreateTimerInput {
  scope?: TimerScope;
  workspaceId?: string;
  creatorBotId?: string;
  kind?: TimerKind;
  title: string;
  message?: string;
  targetBotId?: string;
  targetBot?: string;
  fireAt?: string;
  delayMinutes?: number;
  repeatRule?: TimerRepeatRule;
  urgent?: boolean;
  linkedTodoId?: string;
}

export interface UpdateTimerInput {
  title?: string;
  message?: string;
  fireAt?: string;
  delayMinutes?: number;
  repeatRule?: TimerRepeatRule;
  status?: TimerStatus;
  urgent?: boolean;
  targetBotId?: string;
  targetBot?: string;
  linkedTodoId?: string | null;
}

export interface ListTimersFilter {
  workspaceId?: string;
  scope?: TimerScope;
  status?: TimerStatus;
}

export interface TimerTickReport {
  skippedInFlight: boolean;
  skippedLocked: boolean;
  fired: number;
  expired: number;
  advanced: number;
  deferred: number;
  failed: number;
}

export interface TimerEventPayload {
  scope: TimerScope;
  workspaceId?: string;
  timerId?: string;
  reason: "created" | "updated" | "fired" | "cancelled" | "deleted" | "deferred";
}

export interface TimerSchedulerOptions {
  hubDir: string;
  tickIntervalMs?: number;
  expiryWindowMs?: number;
  maintenanceTimeoutMs?: number;
  now?: () => Date;
  isLocked?: () => boolean;
  getQuietHours?: () => QuietHoursConfig;
  onTickMaintenance?: () => Promise<void> | void;
  onEvent?: (ev: TimerEventPayload) => void;
  sendWechatText?: (botId: string, text: string) => Promise<void>;
  wakeBot?: (timer: ScheduledTimerRecord) => Promise<void>;
  resolveBotInWorkspace?: (idOrName: string, workspaceId: string) => BotRecord | null;
  resolveBotGlobal?: (idOrName: string) => BotRecord | null;
  hasWorkspace?: (workspaceId: string) => boolean;
  getDefaultWorkspaceId?: () => string;
  findWechatBot?: (workspaceId?: string) => BotRecord | null;
}

/**
 * Computes the next strictly-future ISO timestamp (`> now`) for a repeating timer,
 * advancing in O(1) without firing skipped occurrences.
 */
export function computeNextFireAt(
  baseFireAtIso: string,
  repeatRule: Exclude<TimerRepeatRule, "none">,
  now: Date,
): string {
  const baseMs = Date.parse(baseFireAtIso);
  const nowMs = now.getTime();
  const safeBaseMs = Number.isFinite(baseMs) ? baseMs : nowMs;

  if (repeatRule === "daily") {
    const steps = safeBaseMs > nowMs ? 1 : Math.floor((nowMs - safeBaseMs) / DAY_MS) + 1;
    return new Date(safeBaseMs + steps * DAY_MS).toISOString();
  }

  if (repeatRule === "weekly") {
    const weekMs = 7 * DAY_MS;
    const steps = safeBaseMs > nowMs ? 1 : Math.floor((nowMs - safeBaseMs) / weekMs) + 1;
    return new Date(safeBaseMs + steps * weekMs).toISOString();
  }

  // weekdays (Mon-Fri in UTC for timezone determinism)
  const steps = safeBaseMs > nowMs ? 1 : Math.floor((nowMs - safeBaseMs) / DAY_MS) + 1;
  let candidateMs = safeBaseMs + steps * DAY_MS;
  while (true) {
    const day = new Date(candidateMs).getUTCDay();
    if (day !== 0 && day !== 6) {
      return new Date(candidateMs).toISOString();
    }
    candidateMs += DAY_MS;
  }
}

export function formatNotifyReminderText(timer: ScheduledTimerRecord): string {
  const title = timer.title.trim();
  const msg = timer.message.trim();
  if (!msg || msg === title) {
    return `⏰ 定时提醒：${title}`;
  }
  return `⏰ 定时提醒：${title}\n${msg}`;
}

export class TimerScheduler {
  readonly hubDir: string;
  readonly timersFile: string;
  private readonly tickIntervalMs: number;
  private readonly expiryWindowMs: number;
  private readonly maintenanceTimeoutMs: number;
  private readonly nowFn: () => Date;
  private readonly isLockedFn: () => boolean;
  private readonly getQuietHoursFn?: () => QuietHoursConfig;
  private readonly onTickMaintenanceFn?: () => Promise<void> | void;
  private readonly onEventFn?: (ev: TimerEventPayload) => void;
  private readonly sendWechatTextFn?: (botId: string, text: string) => Promise<void>;
  private readonly wakeBotFn?: (timer: ScheduledTimerRecord) => Promise<void>;
  private readonly resolveBotInWorkspaceFn?: (idOrName: string, workspaceId: string) => BotRecord | null;
  private readonly resolveBotGlobalFn?: (idOrName: string) => BotRecord | null;
  private readonly hasWorkspaceFn?: (workspaceId: string) => boolean;
  private readonly getDefaultWorkspaceIdFn?: () => string;
  private readonly findWechatBotFn?: (workspaceId?: string) => BotRecord | null;

  private intervalHandle: ReturnType<typeof setInterval> | null = null;
  private tickInFlight = false;
  private maintenanceInFlight = false;

  constructor(opts: TimerSchedulerOptions) {
    this.hubDir = opts.hubDir;
    this.timersFile = path.join(this.hubDir, "state", "timers.json");
    this.tickIntervalMs = Math.max(50, opts.tickIntervalMs ?? DEFAULT_TIMER_TICK_INTERVAL_MS);
    this.expiryWindowMs = Math.max(1_000, opts.expiryWindowMs ?? DEFAULT_TIMER_EXPIRY_WINDOW_MS);
    this.maintenanceTimeoutMs = Math.max(10, opts.maintenanceTimeoutMs ?? DEFAULT_MAINTENANCE_TIMEOUT_MS);
    this.nowFn = opts.now ?? (() => new Date());
    this.isLockedFn = opts.isLocked ?? isLocked;
    this.getQuietHoursFn = opts.getQuietHours;
    this.onTickMaintenanceFn = opts.onTickMaintenance;
    this.onEventFn = opts.onEvent;
    this.sendWechatTextFn = opts.sendWechatText;
    this.wakeBotFn = opts.wakeBot;
    this.resolveBotInWorkspaceFn = opts.resolveBotInWorkspace;
    this.resolveBotGlobalFn = opts.resolveBotGlobal;
    this.hasWorkspaceFn = opts.hasWorkspace;
    this.getDefaultWorkspaceIdFn = opts.getDefaultWorkspaceId;
    this.findWechatBotFn = opts.findWechatBot;

    this.recoverInterruptedFiring();
  }

  // ── Persistence Helpers ───────────────────────────────────────────────────

  private loadAll(): ScheduledTimerRecord[] {
    const raw = readJsonSafeWithQuarantine<unknown>(this.timersFile, [], {
      validate: Array.isArray,
      logger: timersLogger,
    });
    if (!Array.isArray(raw)) return [];
    const out: ScheduledTimerRecord[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const r = item as Partial<ScheduledTimerRecord>;
      const id = typeof r.id === "string" ? r.id.trim() : "";
      const title = typeof r.title === "string" ? r.title.trim() : "";
      const fireAt = typeof r.fireAt === "string" ? r.fireAt.trim() : "";
      if (!id || !title || !fireAt || !Number.isFinite(Date.parse(fireAt))) continue;
      const scope: TimerScope = VALID_SCOPES.has(r.scope as TimerScope) ? (r.scope as TimerScope) : "workspace";
      const kind: TimerKind = VALID_KINDS.has(r.kind as TimerKind) ? (r.kind as TimerKind) : "notify_user";
      const repeatRule: TimerRepeatRule = VALID_REPEAT_RULES.has(r.repeatRule as TimerRepeatRule)
        ? (r.repeatRule as TimerRepeatRule)
        : "none";
      const status: TimerStatus = VALID_STATUSES.has(r.status as TimerStatus)
        ? (r.status as TimerStatus)
        : "scheduled";
      out.push({
        id,
        scope,
        ...(typeof r.workspaceId === "string" && r.workspaceId.trim() ? { workspaceId: r.workspaceId.trim() } : {}),
        creatorBotId: typeof r.creatorBotId === "string" && r.creatorBotId.trim() ? r.creatorBotId.trim() : "human",
        kind,
        title,
        message: typeof r.message === "string" ? r.message : title,
        ...(typeof r.targetBotId === "string" && r.targetBotId.trim() ? { targetBotId: r.targetBotId.trim() } : {}),
        fireAt: new Date(Date.parse(fireAt)).toISOString(),
        repeatRule,
        status,
        ...(r.urgent === true ? { urgent: true } : {}),
        ...(typeof r.lastFiredAt === "string" && r.lastFiredAt.trim() ? { lastFiredAt: r.lastFiredAt.trim() } : {}),
        ...(typeof r.lastError === "string" && r.lastError.trim() ? { lastError: r.lastError.trim() } : {}),
        ...(typeof r.linkedTodoId === "string" && r.linkedTodoId.trim() ? { linkedTodoId: r.linkedTodoId.trim() } : {}),
        createdAt: typeof r.createdAt === "string" && r.createdAt.trim() ? r.createdAt.trim() : this.nowFn().toISOString(),
        updatedAt: typeof r.updatedAt === "string" && r.updatedAt.trim() ? r.updatedAt.trim() : this.nowFn().toISOString(),
      });
    }
    return out;
  }

  private saveAll(records: ScheduledTimerRecord[]): void {
    writeJsonAtomicSafe(this.timersFile, records, { fileMode: 0o600, logger: timersLogger });
  }

  private recoverInterruptedFiring(): void {
    const records = this.loadAll();
    let changed = false;
    const nowIso = this.nowFn().toISOString();
    for (const r of records) {
      if (r.status === "firing") {
        r.status = "scheduled";
        r.updatedAt = nowIso;
        changed = true;
      }
    }
    if (changed) {
      this.saveAll(records);
      timersLogger.info("已恢复上次异常中断的 firing 定时任务状态");
    }
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  start(): void {
    if (this.intervalHandle) return;
    this.intervalHandle = setInterval(() => {
      void this.tick().catch((err) => {
        timersLogger.error("定时调度器 tick 异常", { err });
      });
    }, this.tickIntervalMs);
    this.intervalHandle.unref?.();
    timersLogger.info("定时调度器已启动", { tickIntervalMs: this.tickIntervalMs });
  }

  stop(): void {
    if (!this.intervalHandle) return;
    clearInterval(this.intervalHandle);
    this.intervalHandle = null;
    timersLogger.info("定时调度器已停止");
  }

  isRunning(): boolean {
    return this.intervalHandle !== null;
  }

  // ── Access Control & Validation Helpers ───────────────────────────────────

  private assertNotLowerTierPersonal(scope: TimerScope, caller: TimerCallerContext): void {
    if (scope === "personal" && (caller.tier === "lead" || caller.tier === "worker")) {
      throw AppError.forbidden("仅 L1 领导人或人类用户可读写 personal 作用域定时任务");
    }
  }

  private assertCanAccessRecord(record: ScheduledTimerRecord, caller: TimerCallerContext): void {
    if (caller.tier === "human") return;
    this.assertNotLowerTierPersonal(record.scope, caller);
    if (record.scope === "workspace" && caller.workspaceId && record.workspaceId !== caller.workspaceId) {
      throw AppError.forbidden("禁止跨项目访问或修改其他隔离项目的定时任务");
    }
  }

  private resolveTargetBotForWorkspace(
    rawTarget: string,
    workspaceId: string | undefined,
    purpose: "wake_bot" | "notify_user",
  ): BotRecord {
    const query = rawTarget.trim();
    if (workspaceId && this.resolveBotInWorkspaceFn) {
      const inWs = this.resolveBotInWorkspaceFn(query, workspaceId);
      if (inWs) return inWs;
    }
    if (this.resolveBotGlobalFn) {
      const globalHit = this.resolveBotGlobalFn(query);
      if (globalHit) {
        if (workspaceId && globalHit.workspaceId !== workspaceId) {
          throw AppError.forbidden(
            purpose === "wake_bot"
              ? "禁止跨项目定时唤醒：目标 Bot 不属于当前项目"
              : "禁止跨项目指定推送 Bot：目标 Bot 不属于当前项目",
          );
        }
        return globalHit;
      }
      throw AppError.notFound("BOT_NOT_FOUND", `目标 Bot 不存在: ${query}`);
    }
    // Standalone unit-test mode without BotStore resolvers: synthesize minimal record
    return {
      id: query,
      workspaceId: workspaceId ?? "ws-default",
      name: query,
      description: "",
      tier: "worker",
      framework: "custom",
      frameworkConfig: {},
      enabled: true,
      avatarSeed: 1,
      avatarShape: "circle",
      createdAt: "",
      updatedAt: "",
    };
  }

  private resolveFireAtIso(fireAt?: string, delayMinutes?: number): string {
    const hasFireAt = typeof fireAt === "string" && fireAt.trim().length > 0;
    const hasDelay = delayMinutes !== undefined;
    if (!hasFireAt && !hasDelay) {
      throw AppError.badRequest("必须提供 fireAt 或 delayMinutes（二选一）", "VALIDATION_ERROR", {
        field: "fireAt",
      });
    }
    if (hasFireAt && hasDelay) {
      throw AppError.badRequest("fireAt 与 delayMinutes 只能二选一，不能同时提供", "VALIDATION_ERROR", {
        field: "fireAt",
      });
    }
    if (hasDelay) {
      if (typeof delayMinutes !== "number" || !Number.isFinite(delayMinutes) || delayMinutes <= 0) {
        throw AppError.badRequest("delayMinutes 必须是大于 0 的有效数字", "VALIDATION_ERROR", {
          field: "delayMinutes",
        });
      }
      return new Date(this.nowFn().getTime() + delayMinutes * 60_000).toISOString();
    }
    const parsedMs = Date.parse(fireAt!.trim());
    if (!Number.isFinite(parsedMs)) {
      throw AppError.badRequest("fireAt 必须是合法的 ISO 8601 时间字符串", "VALIDATION_ERROR", {
        field: "fireAt",
      });
    }
    return new Date(parsedMs).toISOString();
  }

  // ── CRUD Operations ───────────────────────────────────────────────────────

  getTimer(timerId: string, caller: TimerCallerContext = { botId: "human", tier: "human" }): ScheduledTimerRecord | null {
    const hit = this.loadAll().find((r) => r.id === timerId.trim()) ?? null;
    if (!hit) return null;
    this.assertCanAccessRecord(hit, caller);
    return hit;
  }

  listTimers(
    filter?: ListTimersFilter,
    caller: TimerCallerContext = { botId: "human", tier: "human" },
  ): ScheduledTimerRecord[] {
    if (filter?.scope) {
      this.assertNotLowerTierPersonal(filter.scope, caller);
    }

    let records = this.loadAll();

    if (caller.tier === "lead" || caller.tier === "worker") {
      records = records.filter(
        (r) => r.scope === "workspace" && (!caller.workspaceId || r.workspaceId === caller.workspaceId),
      );
    } else if (caller.tier === "leader") {
      records = records.filter(
        (r) => r.scope === "personal" || !caller.workspaceId || r.workspaceId === caller.workspaceId,
      );
    }

    if (filter?.scope) {
      records = records.filter((r) => r.scope === filter.scope);
    }
    if (filter?.workspaceId?.trim()) {
      const ws = filter.workspaceId.trim();
      if (caller.tier !== "human" && caller.workspaceId && ws !== caller.workspaceId) {
        throw AppError.forbidden("禁止跨项目查询其他隔离项目的定时任务");
      }
      records = records.filter((r) => r.workspaceId === ws);
    }
    if (filter?.status) {
      records = records.filter((r) => r.status === filter.status);
    }

    records.sort((a, b) => {
      const diff = Date.parse(a.fireAt) - Date.parse(b.fireAt);
      if (diff !== 0) return diff;
      return a.createdAt.localeCompare(b.createdAt);
    });
    return records;
  }

  createTimer(
    input: CreateTimerInput,
    caller: TimerCallerContext = { botId: input.creatorBotId?.trim() || "human", tier: "human" },
  ): ScheduledTimerRecord {
    const title = (input.title ?? "").trim();
    if (!title) {
      throw AppError.badRequest("提醒标题 title 不能为空", "VALIDATION_ERROR", { field: "title" });
    }

    const scope: TimerScope = input.scope ?? "workspace";
    if (!VALID_SCOPES.has(scope)) {
      throw AppError.badRequest(`非法的作用域: ${String(scope)}`, "VALIDATION_ERROR", { field: "scope" });
    }
    this.assertNotLowerTierPersonal(scope, caller);

    const kind: TimerKind = input.kind ?? "notify_user";
    if (!VALID_KINDS.has(kind)) {
      throw AppError.badRequest(`非法的定时任务类型: ${String(kind)}`, "VALIDATION_ERROR", { field: "kind" });
    }
    if (scope === "personal" && kind === "wake_bot") {
      throw AppError.badRequest("personal 作用域仅支持 notify_user 纯提醒，禁止唤醒项目 Bot", "VALIDATION_ERROR", {
        field: "scope",
      });
    }

    const repeatRule: TimerRepeatRule = input.repeatRule ?? "none";
    if (!VALID_REPEAT_RULES.has(repeatRule)) {
      throw AppError.badRequest(`非法的重复规则: ${String(repeatRule)}`, "VALIDATION_ERROR", { field: "repeatRule" });
    }

    const fireAtIso = this.resolveFireAtIso(input.fireAt, input.delayMinutes);

    let workspaceId = input.workspaceId?.trim() || undefined;
    if (scope === "workspace") {
      if (caller.tier !== "human") {
        if (workspaceId && caller.workspaceId && workspaceId !== caller.workspaceId) {
          throw AppError.forbidden("禁止跨项目创建定时任务");
        }
        workspaceId = caller.workspaceId ?? workspaceId;
      }
      if (!workspaceId) {
        workspaceId = this.getDefaultWorkspaceIdFn?.() ?? "ws-default";
      }
      if (this.hasWorkspaceFn && !this.hasWorkspaceFn(workspaceId)) {
        throw AppError.notFound("WORKSPACE_NOT_FOUND", `顶层项目不存在: ${workspaceId}`);
      }
    } else if (workspaceId && this.hasWorkspaceFn && !this.hasWorkspaceFn(workspaceId)) {
      throw AppError.notFound("WORKSPACE_NOT_FOUND", `顶层项目不存在: ${workspaceId}`);
    }

    const rawTarget = (input.targetBotId ?? input.targetBot ?? "").trim();
    let targetBotId: string | undefined;

    if (kind === "wake_bot") {
      if (!rawTarget) {
        throw AppError.badRequest("wake_bot 任务必须指定 targetBotId", "VALIDATION_ERROR", {
          field: "targetBotId",
        });
      }
      const enforcedWorkspaceId =
        workspaceId ?? (caller.tier !== "human" ? caller.workspaceId : undefined);
      const resolvedBot = this.resolveTargetBotForWorkspace(rawTarget, enforcedWorkspaceId, "wake_bot");
      targetBotId = resolvedBot.id;
      if (!workspaceId) {
        workspaceId = resolvedBot.workspaceId;
      }
    } else if (rawTarget) {
      const enforcedWorkspaceId =
        scope === "workspace"
          ? workspaceId
          : caller.tier !== "human"
            ? caller.workspaceId
            : workspaceId;
      const resolvedBot = this.resolveTargetBotForWorkspace(rawTarget, enforcedWorkspaceId, "notify_user");
      targetBotId = resolvedBot.id;
    } else if (caller.botId !== "human") {
      targetBotId = caller.botId;
    }

    const nowIso = this.nowFn().toISOString();
    const record: ScheduledTimerRecord = {
      id: `tmr-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
      scope,
      ...(workspaceId ? { workspaceId } : {}),
      creatorBotId: caller.botId || input.creatorBotId?.trim() || "human",
      kind,
      title,
      message: input.message?.trim() ? input.message.trim() : title,
      ...(targetBotId ? { targetBotId } : {}),
      fireAt: fireAtIso,
      repeatRule,
      status: "scheduled",
      ...(input.urgent === true ? { urgent: true } : {}),
      ...(input.linkedTodoId?.trim() ? { linkedTodoId: input.linkedTodoId.trim() } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const existing = this.loadAll();
    existing.push(record);
    this.saveAll(existing);

    timersLogger.info("已创建定时任务", {
      timerId: record.id,
      scope: record.scope,
      kind: record.kind,
      workspaceId: record.workspaceId,
      targetBotId: record.targetBotId,
      fireAt: record.fireAt,
      repeatRule: record.repeatRule,
      ...(record.urgent ? { urgent: true } : {}),
    });
    this.onEventFn?.({
      scope: record.scope,
      ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
      timerId: record.id,
      reason: "created",
    });
    return record;
  }

  updateTimer(
    timerId: string,
    patch: UpdateTimerInput,
    caller: TimerCallerContext = { botId: "human", tier: "human" },
  ): ScheduledTimerRecord {
    const records = this.loadAll();
    const idx = records.findIndex((r) => r.id === timerId.trim());
    if (idx === -1) {
      throw AppError.notFound("TIMER_NOT_FOUND", `定时任务不存在: ${timerId}`);
    }
    const cur = records[idx]!;
    this.assertCanAccessRecord(cur, caller);

    const next: ScheduledTimerRecord = { ...cur };

    if (patch.title !== undefined) {
      const t = patch.title.trim();
      if (!t) {
        throw AppError.badRequest("提醒标题 title 不能为空", "VALIDATION_ERROR", { field: "title" });
      }
      next.title = t;
    }

    if (patch.message !== undefined) {
      next.message = patch.message.trim() || next.title;
    }

    if (patch.fireAt !== undefined || patch.delayMinutes !== undefined) {
      next.fireAt = this.resolveFireAtIso(patch.fireAt, patch.delayMinutes);
    }

    if (patch.repeatRule !== undefined) {
      if (!VALID_REPEAT_RULES.has(patch.repeatRule)) {
        throw AppError.badRequest(`非法的重复规则: ${String(patch.repeatRule)}`, "VALIDATION_ERROR", {
          field: "repeatRule",
        });
      }
      next.repeatRule = patch.repeatRule;
    }

    if (patch.status !== undefined) {
      if (!VALID_STATUSES.has(patch.status)) {
        throw AppError.badRequest(`非法的定时任务状态: ${String(patch.status)}`, "VALIDATION_ERROR", {
          field: "status",
        });
      }
      if (patch.status === "firing") {
        throw AppError.badRequest("不允许手动将定时任务状态置为 firing", "VALIDATION_ERROR", {
          field: "status",
        });
      }
      next.status = patch.status;
      if (patch.status === "scheduled") {
        delete next.lastError;
      }
    }

    const rawTarget = patch.targetBotId ?? patch.targetBot;
    if (rawTarget !== undefined) {
      const trimmed = rawTarget.trim();
      if (!trimmed) {
        if (next.kind === "wake_bot") {
          throw AppError.badRequest("wake_bot 任务必须指定 targetBotId", "VALIDATION_ERROR", {
            field: "targetBotId",
          });
        }
        delete next.targetBotId;
      } else {
        const resolved = this.resolveTargetBotForWorkspace(trimmed, next.workspaceId, next.kind);
        next.targetBotId = resolved.id;
      }
    }

    if (patch.urgent !== undefined) {
      if (patch.urgent) {
        next.urgent = true;
      } else {
        delete next.urgent;
      }
    }

    if (patch.linkedTodoId !== undefined) {
      if (patch.linkedTodoId === null || !patch.linkedTodoId.trim()) {
        delete next.linkedTodoId;
      } else {
        next.linkedTodoId = patch.linkedTodoId.trim();
      }
    }

    next.updatedAt = this.nowFn().toISOString();
    records[idx] = next;
    this.saveAll(records);
    this.onEventFn?.({
      scope: next.scope,
      ...(next.workspaceId ? { workspaceId: next.workspaceId } : {}),
      timerId: next.id,
      reason: patch.status === "cancelled" ? "cancelled" : "updated",
    });
    return next;
  }

  cancelTimer(
    timerId: string,
    caller: TimerCallerContext = { botId: "human", tier: "human" },
  ): ScheduledTimerRecord {
    return this.updateTimer(timerId, { status: "cancelled" }, caller);
  }

  deleteTimer(
    timerId: string,
    caller: TimerCallerContext = { botId: "human", tier: "human" },
  ): boolean {
    const records = this.loadAll();
    const idx = records.findIndex((r) => r.id === timerId.trim());
    if (idx === -1) {
      throw AppError.notFound("TIMER_NOT_FOUND", `定时任务不存在: ${timerId}`);
    }
    const removed = records[idx]!;
    this.assertCanAccessRecord(removed, caller);
    records.splice(idx, 1);
    this.saveAll(records);
    timersLogger.info("已删除定时任务", { timerId: timerId.trim() });
    this.onEventFn?.({
      scope: removed.scope,
      ...(removed.workspaceId ? { workspaceId: removed.workspaceId } : {}),
      timerId: removed.id,
      reason: "deleted",
    });
    return true;
  }

  /**
   * Removes ONLY `scope === "workspace"` timers belonging to `workspaceId`.
   * NEVER touches any `scope === "personal"` timer.
   */
  purgeWorkspace(workspaceId: string): number {
    const targetWs = workspaceId.trim();
    if (!targetWs) return 0;
    const records = this.loadAll();
    const remaining: ScheduledTimerRecord[] = [];
    let removedCount = 0;
    for (const r of records) {
      if (r.scope === "workspace" && r.workspaceId === targetWs) {
        removedCount++;
        continue;
      }
      remaining.push(r);
    }
    if (removedCount > 0) {
      this.saveAll(remaining);
      timersLogger.info("已级联清理项目定时任务（保留所有 personal 任务）", {
        workspaceId: targetWs,
        removedCount,
      });
    }
    return removedCount;
  }

  // ── Single-Flight Tick Execution ──────────────────────────────────────────

  async tick(): Promise<TimerTickReport> {
    if (this.tickInFlight) {
      return {
        skippedInFlight: true,
        skippedLocked: false,
        fired: 0,
        expired: 0,
        advanced: 0,
        deferred: 0,
        failed: 0,
      };
    }

    if (this.isLockedFn()) {
      return {
        skippedInFlight: false,
        skippedLocked: true,
        fired: 0,
        expired: 0,
        advanced: 0,
        deferred: 0,
        failed: 0,
      };
    }

    this.tickInFlight = true;
    const report: TimerTickReport = {
      skippedInFlight: false,
      skippedLocked: false,
      fired: 0,
      expired: 0,
      advanced: 0,
      deferred: 0,
      failed: 0,
    };

    try {
      await this.runTickMaintenanceSafely();

      const now = this.nowFn();
      const nowMs = now.getTime();
      const nowIso = now.toISOString();
      const quietHours = this.getQuietHoursFn?.();
      const inQuietWindow = quietHours ? isInQuietHours(quietHours, now) : false;

      const snapshot = this.loadAll();
      const dueIds: string[] = [];
      const deferredEvents: TimerEventPayload[] = [];
      let mutated = false;

      for (const timer of snapshot) {
        if (timer.status !== "scheduled") continue;
        const fireMs = Date.parse(timer.fireAt);
        if (!Number.isFinite(fireMs) || fireMs > nowMs) continue;

        const lagMs = nowMs - fireMs;
        if (lagMs > this.expiryWindowMs) {
          if (timer.repeatRule === "none") {
            timer.status = "expired";
            timer.lastError = "超过 12 小时未触发，已自动过期防雪崩";
            timer.updatedAt = nowIso;
            report.expired++;
            mutated = true;
            timersLogger.warn("单次定时任务超过 12h 窗口，标记为 expired 不补发", {
              timerId: timer.id,
              fireAt: timer.fireAt,
              lagMs,
            });
          } else {
            const nextFireAt = computeNextFireAt(timer.fireAt, timer.repeatRule, now);
            timer.fireAt = nextFireAt;
            timer.updatedAt = nowIso;
            report.advanced++;
            mutated = true;
            timersLogger.warn("周期定时任务超过 12h 窗口，推进至下一次未来触发点不连发", {
              timerId: timer.id,
              repeatRule: timer.repeatRule,
              nextFireAt,
              lagMs,
            });
          }
          continue;
        }

        // Quiet Hours deferral for non-urgent `notify_user` reminders (`wake_bot` and `urgent: true` bypass)
        if (inQuietWindow && quietHours && timer.kind === "notify_user" && !timer.urgent) {
          const deferredFireAt = computeQuietHoursEndIso(quietHours, now);
          timer.fireAt = deferredFireAt;
          timer.updatedAt = nowIso;
          report.deferred++;
          mutated = true;
          deferredEvents.push({
            scope: timer.scope,
            ...(timer.workspaceId ? { workspaceId: timer.workspaceId } : {}),
            timerId: timer.id,
            reason: "deferred",
          });
          timersLogger.info("夜间免打扰生效，非紧急微信提醒已顺延至免打扰结束", {
            timerId: timer.id,
            deferredFireAt,
          });
          continue;
        }

        dueIds.push(timer.id);
      }

      if (mutated) {
        this.saveAll(snapshot);
      }
      for (const ev of deferredEvents) {
        this.onEventFn?.(ev);
      }

      for (const id of dueIds) {
        if (this.isLockedFn()) {
          report.skippedLocked = true;
          break;
        }

        // Mark as firing atomically before executing side effects
        const beforeList = this.loadAll();
        const curIdx = beforeList.findIndex((r) => r.id === id);
        if (curIdx === -1) continue;
        const target = beforeList[curIdx]!;
        if (target.status !== "scheduled") continue;

        target.status = "firing";
        target.updatedAt = this.nowFn().toISOString();
        this.saveAll(beforeList);

        let errMsg: string | null = null;
        try {
          await this.executeTimer(target);
        } catch (err) {
          errMsg = err instanceof Error ? err.message : String(err);
          timersLogger.error("定时任务触发执行失败", {
            timerId: target.id,
            kind: target.kind,
            targetBotId: target.targetBotId,
            err,
          });
        }

        // Reload to avoid clobbering concurrent cancel/delete/update during async execution
        const afterList = this.loadAll();
        const afterIdx = afterList.findIndex((r) => r.id === id);
        if (afterIdx === -1) continue;
        const latest = afterList[afterIdx]!;
        if (latest.status !== "firing") {
          // Was cancelled or modified mid-flight; preserve user's latest state
          continue;
        }

        const doneNow = this.nowFn();
        const doneIso = doneNow.toISOString();
        latest.updatedAt = doneIso;

        if (errMsg) {
          report.failed++;
          latest.lastError = errMsg;
          if (latest.repeatRule !== "none") {
            latest.fireAt = computeNextFireAt(latest.fireAt, latest.repeatRule, doneNow);
            latest.status = "scheduled";
          } else {
            latest.status = "failed";
          }
        } else {
          report.fired++;
          latest.lastFiredAt = doneIso;
          delete latest.lastError;
          if (latest.repeatRule !== "none") {
            latest.fireAt = computeNextFireAt(latest.fireAt, latest.repeatRule, doneNow);
            latest.status = "scheduled";
          } else {
            latest.status = "completed";
          }
        }

        this.saveAll(afterList);
        if (!errMsg) {
          this.onEventFn?.({
            scope: latest.scope,
            ...(latest.workspaceId ? { workspaceId: latest.workspaceId } : {}),
            timerId: latest.id,
            reason: "fired",
          });
        }
      }

      return report;
    } finally {
      this.tickInFlight = false;
    }
  }

  private async runTickMaintenanceSafely(): Promise<void> {
    if (!this.onTickMaintenanceFn) return;
    if (this.maintenanceInFlight) {
      timersLogger.warn("上一轮周期维护任务尚未结束，本轮跳过重复执行以保障定时触发", {
        maintenanceTimeoutMs: this.maintenanceTimeoutMs,
      });
      return;
    }

    this.maintenanceInFlight = true;
    let timedOut = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

    const maintenancePromise = Promise.resolve()
      .then(() => this.onTickMaintenanceFn!())
      .catch((err) => {
        if (timedOut) {
          timersLogger.error("定时调度器周期维护任务超时后发生异常", { err });
        } else {
          throw err;
        }
      })
      .finally(() => {
        this.maintenanceInFlight = false;
      });

    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        reject(new Error(`onTickMaintenance timed out after ${this.maintenanceTimeoutMs}ms`));
      }, this.maintenanceTimeoutMs);
      timeoutHandle.unref?.();
    });

    try {
      await Promise.race([maintenancePromise, timeoutPromise]);
    } catch (err) {
      if (timedOut) {
        timersLogger.warn("定时调度器周期维护任务执行超时，已隔离并继续执行定时触发", {
          maintenanceTimeoutMs: this.maintenanceTimeoutMs,
          err,
        });
      } else {
        timersLogger.error("定时调度器周期维护任务执行异常", { err });
      }
    } finally {
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
      }
    }
  }

  private async executeTimer(timer: ScheduledTimerRecord): Promise<void> {
    if (timer.kind === "notify_user") {
      if (!this.sendWechatTextFn) {
        throw AppError.internal("未配置主动微信推送处理器");
      }
      const senderBotId =
        timer.targetBotId ||
        (timer.creatorBotId !== "human" ? timer.creatorBotId : undefined) ||
        this.findWechatBotFn?.(timer.scope === "personal" ? undefined : timer.workspaceId)?.id;
      if (!senderBotId) {
        throw AppError.conflict("CONFLICT", "未找到可用于微信提醒推送的已绑定 Bot");
      }
      const text = formatNotifyReminderText(timer);
      await this.sendWechatTextFn(senderBotId, text);
      timersLogger.info("定时微信提醒推送成功（零 Token）", {
        timerId: timer.id,
        botId: senderBotId,
        scope: timer.scope,
      });
      return;
    }

    // kind === "wake_bot"
    if (!timer.targetBotId) {
      throw AppError.badRequest("wake_bot 任务缺少 targetBotId", "VALIDATION_ERROR", {
        field: "targetBotId",
      });
    }
    if (this.resolveBotGlobalFn) {
      const targetBot = this.resolveBotGlobalFn(timer.targetBotId);
      if (!targetBot) {
        throw AppError.notFound("BOT_NOT_FOUND", `定时唤醒目标 Bot 不存在: ${timer.targetBotId}`);
      }
      if (timer.workspaceId && targetBot.workspaceId !== timer.workspaceId) {
        throw AppError.forbidden("禁止跨项目定时唤醒：目标 Bot 不属于该任务所在项目");
      }
    }
    if (!this.wakeBotFn) {
      throw AppError.internal("未配置 Bot 定时唤醒处理器");
    }
    await this.wakeBotFn(timer);
    timersLogger.info("定时 Bot 唤醒派发成功", {
      timerId: timer.id,
      targetBotId: timer.targetBotId,
      workspaceId: timer.workspaceId,
    });
  }
}
