/**
 * Hub-Bot — ScoutService Facade
 *
 * Orchestrates `ScoutConfigStore`, `ScoutGateRegistry`, `ScoutLeasePool`,
 * `ScoutBatchTracker`, and `ScoutRunner`:
 *   - Hot-reloads gate & lease pool capacities on `saveConfig` without restart
 *   - Uses temporary `ephemeral-*` lanes for one-shot tasks (`!leaseId && !keepAlive`)
 *     so one-shot queries NEVER occupy `maxSessions` or evict warm leases
 *   - Uses `ScoutLeasePool` ONLY when `keepAlive: true` or renewing an existing `leaseId`
 *   - Fail-fast pre-validation (`isLocked`, `isConfigured`, batch bounds, `localOnly`, path sandbox)
 *     with automatic lease rollback on partial batch validation failure
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isLocked } from "../core/config.js";
import { AppError } from "../core/http.js";
import { createLogger, redactSensitiveText } from "../core/logger.js";
import {
  DEFAULT_SESSION_MAX_TOKENS,
  DEFAULT_SESSION_WARN_TOKENS,
  ScoutConfigStore,
  type RedactedScoutConfig,
  type ResolvedScoutTarget,
  type ScoutConfig,
  type ScoutModelSpec,
  type ScoutProviderConfig,
} from "./scout-config.js";
import {
  ScoutBatchTracker,
  ScoutGateRegistry,
  ScoutLeasePool,
  ScoutQueueAbortedError,
  type ScoutBatchSnapshot,
  type ScoutGateStats,
  type ScoutLeaseEntry,
  type ScoutLeaseSummary,
} from "./scout-pool.js";
import {
  ScoutRunner,
  ScoutUpstreamHttpError,
  probeProvider,
  resolveScoutPath,
  type ScoutFetchLike,
  type ScoutProviderProbeResult,
  type ScoutToolBackend,
} from "./scout-runner.js";

const scoutLogger = createLogger({ module: "scout" });
const DEFAULT_CIRCUIT_COOLDOWN_MS = 300_000;

export interface ScoutTrippedModelView {
  provider: string;
  model: string;
  status: number;
  reason: string;
  remainingMs: number;
  failureCount: number;
}

interface ScoutTrippedModelEntry {
  provider: string;
  model: string;
  status: number;
  reason: string;
  trippedAt: number;
  until: number;
  failureCount: number;
}

export interface ScoutTaskInput {
  task: string;
  dir?: string;
  label?: string;
  provider?: string;
  model?: string;
  leaseId?: string;
  keepAlive?: boolean;
}

export interface ScoutRunRequest {
  callerBotId: string;
  workspaceId: string;
  allowedRoots: string[];
  createTaskBackend?: (dir?: string) => ScoutToolBackend;
  originChannel?: string;
  task?: string;
  tasks?: ScoutTaskInput[];
  dir?: string;
  provider?: string;
  model?: string;
  leaseId?: string;
  keepAlive?: boolean;
  waitMs?: number;
}

export const DEFAULT_POSIX_SCOUT_REPOS_DIR = "/tmp/hub-scout-repos";

export function resolveDefaultScoutReposDir(): string {
  const fromEnv = process.env.HUB_BOT_SCOUT_REPOS_DIR?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  if (process.platform === "win32") {
    return path.join(os.tmpdir(), "hub-scout-repos");
  }
  return DEFAULT_POSIX_SCOUT_REPOS_DIR;
}

/**
 * Ensures the dedicated external OSS research directory (e.g. `/tmp/hub-scout-repos`)
 * exists with strict `0700` permissions, is NOT a pre-planted symlink, is owned by the
 * current user on POSIX, and never overlaps `<HUB_DIR>`.
 * Returns the lexical resolved path (preserving `/tmp/...` on macOS so both `/tmp/...`
 * and `/private/tmp/...` match `resolveScoutPath`'s lexical+realpath dual check).
 */
export function ensureSafeScoutReposDir(rawDir: string, hubDir: string): string | null {
  const trimmed = rawDir.trim();
  if (!trimmed) return null;
  const lexicalDir = path.resolve(trimmed);

  const realHubDir = (() => {
    try {
      return fs.realpathSync(path.resolve(hubDir));
    } catch {
      return path.resolve(hubDir);
    }
  })();

  const isInsideHub = (candidate: string) =>
    candidate === realHubDir || candidate.startsWith(`${realHubDir}${path.sep}`);

  if (isInsideHub(lexicalDir)) {
    scoutLogger.warn("拒绝将 HUB_DIR 内路径作为外部调研白名单目录", { dir: lexicalDir });
    return null;
  }

  try {
    let exists = false;
    try {
      const lst = fs.lstatSync(lexicalDir);
      exists = true;
      if (lst.isSymbolicLink()) {
        scoutLogger.warn("外部调研白名单目录为符号链接，已拒绝放行", { dir: lexicalDir });
        return null;
      }
      if (!lst.isDirectory()) {
        scoutLogger.warn("外部调研白名单路径不是目录，已拒绝放行", { dir: lexicalDir });
        return null;
      }
      if (typeof process.getuid === "function" && lst.uid !== process.getuid()) {
        scoutLogger.warn("外部调研白名单目录不属于当前用户，已拒绝放行", {
          dir: lexicalDir,
          ownerUid: lst.uid,
        });
        return null;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
    }

    if (!exists) {
      fs.mkdirSync(lexicalDir, { recursive: true, mode: 0o700 });
    }
    try {
      fs.chmodSync(lexicalDir, 0o700);
    } catch {
      // ignore chmod errors on filesystems without POSIX modes
    }

    const realDir = fs.realpathSync(lexicalDir);
    if (isInsideHub(realDir)) {
      scoutLogger.warn("外部调研白名单目录真实路径落入 HUB_DIR，已拒绝放行", { dir: lexicalDir });
      return null;
    }
    return lexicalDir;
  } catch (err) {
    scoutLogger.warn("初始化外部调研白名单目录失败", {
      dir: lexicalDir,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export interface ScoutStatusView {
  enabled: boolean;
  configured: boolean;
  defaultProvider?: string;
  reposDir: string;
  providers: Array<{
    name: string;
    baseUrl: string;
    defaultModel: string;
    models: Array<{ id: string; description?: string }>;
    maxConcurrency?: number;
    localOnly: boolean;
    promptCache?: string;
    apiKeyConfigured: boolean;
    apiKeyPreview?: string;
    probe?: ScoutProviderProbeResult;
  }>;
  gates: {
    global: ScoutGateStats;
    providers: Record<string, ScoutGateStats>;
  };
  leases: ScoutLeaseSummary[];
  batches: ScoutBatchSnapshot[];
  trippedModels: ScoutTrippedModelView[];
}

export interface ScoutServiceOptions {
  hubDir: string;
  scoutReposDir?: string;
  isLocked?: () => boolean;
  fetchImpl?: ScoutFetchLike;
  retryBaseDelayMs?: number;
  requestTimeoutMs?: number;
  maxBusyMs?: number;
  disableRg?: boolean;
  coalesceWindowMs?: number;
  circuitCooldownMs?: number;
  now?: () => number;
  onBatchesReady?: (ownerBotId: string, batches: ScoutBatchSnapshot[]) => void | Promise<void>;
}

interface PreparedTask {
  index: number;
  task: string;
  label?: string;
  resolvedDir: string;
  toolBackend?: ScoutToolBackend;
  target: ResolvedScoutTarget;
  laneId: string;
  lease?: ScoutLeaseEntry;
  leaseCreated: boolean;
}

export class ScoutService {
  readonly hubDir: string;
  readonly reposDir: string;
  readonly configStore: ScoutConfigStore;
  readonly gates: ScoutGateRegistry;
  readonly leases: ScoutLeasePool;
  readonly batches: ScoutBatchTracker;
  readonly runner: ScoutRunner;
  private readonly isLockedFn: () => boolean;
  private readonly fetchImpl: ScoutFetchLike;
  private readonly requestTimeoutMsOverride?: number;
  private readonly circuitCooldownMs: number;
  private readonly nowFn: () => number;
  private readonly trippedModels = new Map<string, ScoutTrippedModelEntry>();

  constructor(opts: ScoutServiceOptions) {
    this.hubDir = opts.hubDir;
    this.reposDir = path.resolve(opts.scoutReposDir?.trim() || resolveDefaultScoutReposDir());
    this.isLockedFn = opts.isLocked ?? isLocked;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.requestTimeoutMsOverride = opts.requestTimeoutMs;
    this.circuitCooldownMs =
      opts.circuitCooldownMs !== undefined
        ? Math.max(10, Math.floor(opts.circuitCooldownMs))
        : DEFAULT_CIRCUIT_COOLDOWN_MS;
    this.nowFn = opts.now ?? (() => Date.now());
    this.configStore = new ScoutConfigStore(opts.hubDir);

    const initialCfg = this.configStore.getConfig();
    this.gates = new ScoutGateRegistry(
      initialCfg.maxConcurrency,
      this.extractProviderLimits(initialCfg),
    );
    this.leases = new ScoutLeasePool({
      maxSessions: initialCfg.maxSessions,
      defaultIdleTtlMs: initialCfg.idleTtlSeconds * 1000,
      ...(opts.maxBusyMs !== undefined ? { maxBusyMs: opts.maxBusyMs } : {}),
    });
    this.batches = new ScoutBatchTracker({
      coalesceWindowMs: opts.coalesceWindowMs ?? 300,
      onBatchesReady: opts.onBatchesReady,
    });
    this.runner = new ScoutRunner({
      fetchImpl: opts.fetchImpl,
      retryBaseDelayMs: opts.retryBaseDelayMs,
      disableRg: opts.disableRg,
    });
  }

  private extractProviderLimits(cfg: ScoutConfig): Record<string, number | undefined> {
    const out: Record<string, number | undefined> = {};
    for (const p of cfg.providers) {
      out[p.name] = p.maxConcurrency;
    }
    return out;
  }

  isConfigured(): boolean {
    return this.configStore.isConfigured();
  }

  getConfig(): ScoutConfig {
    return this.configStore.getConfig();
  }

  getRedactedConfig(): RedactedScoutConfig {
    return this.configStore.getRedactedConfig();
  }

  private circuitKey(provider: string, model: string): string {
    return `${provider}::${model}`;
  }

  private getActiveCircuit(provider: string, model: string, nowMs = this.nowFn()): ScoutTrippedModelEntry | null {
    const key = this.circuitKey(provider, model);
    const entry = this.trippedModels.get(key);
    if (!entry) return null;
    if (entry.until <= nowMs) {
      this.trippedModels.delete(key);
      return null;
    }
    return entry;
  }

  private recordModelCircuitTrip(provider: string, model: string, status: number, rawReason: string): void {
    const nowMs = this.nowFn();
    const key = this.circuitKey(provider, model);
    const prev = this.trippedModels.get(key);
    const failureCount = (prev && prev.until > nowMs ? prev.failureCount : 0) + 1;
    const reason = redactSensitiveText(rawReason, 220);
    const entry: ScoutTrippedModelEntry = {
      provider,
      model,
      status,
      reason,
      trippedAt: nowMs,
      until: nowMs + this.circuitCooldownMs,
      failureCount,
    };
    this.trippedModels.set(key, entry);
    scoutLogger.warn("快筛上游模型触发 400/403 熔断冷却", {
      provider,
      model,
      status,
      cooldownMs: this.circuitCooldownMs,
      failureCount,
    });
  }

  private clearModelCircuit(provider: string, model: string): void {
    this.trippedModels.delete(this.circuitKey(provider, model));
  }

  listTrippedModels(): ScoutTrippedModelView[] {
    const nowMs = this.nowFn();
    const active: ScoutTrippedModelView[] = [];
    for (const [key, entry] of this.trippedModels.entries()) {
      if (entry.until <= nowMs) {
        this.trippedModels.delete(key);
        continue;
      }
      active.push({
        provider: entry.provider,
        model: entry.model,
        status: entry.status,
        reason: entry.reason,
        remainingMs: Math.max(0, entry.until - nowMs),
        failureCount: entry.failureCount,
      });
    }
    active.sort((a, b) => b.remainingMs - a.remainingMs);
    return active;
  }

  private buildResolvedTarget(provider: ScoutProviderConfig, model: ScoutModelSpec): ResolvedScoutTarget {
    return {
      provider,
      model,
      sessionWarnTokens: model.sessionWarnTokens ?? DEFAULT_SESSION_WARN_TOKENS,
      sessionMaxTokens: model.sessionMaxTokens ?? DEFAULT_SESSION_MAX_TOKENS,
    };
  }

  private buildCircuitOpenError(entry: ScoutTrippedModelEntry, nowMs: number): AppError {
    const remainingMs = Math.max(0, entry.until - nowMs);
    const remainSec = Math.max(1, Math.ceil(remainingMs / 1000));
    return new AppError(
      503,
      "SCOUT_MODEL_CIRCUIT_OPEN",
      `快筛模型 ${entry.provider}/${entry.model} 因上游 HTTP ${entry.status} 处于熔断冷却中（剩余 ${remainSec}s，SCOUT_MODEL_CIRCUIT_OPEN）：${entry.reason}`,
      {
        provider: entry.provider,
        model: entry.model,
        status: entry.status,
        remainingMs,
        remainingSeconds: remainSec,
      },
    );
  }

  resolveTarget(params: {
    provider?: string;
    model?: string;
    workspaceId: string;
    leaseId?: string;
  }): ResolvedScoutTarget {
    const primary = this.configStore.resolveTarget({
      provider: params.provider,
      model: params.model,
      workspaceId: params.workspaceId,
    });
    const nowMs = this.nowFn();
    const primaryTripped = this.getActiveCircuit(primary.provider.name, primary.model.id, nowMs);
    if (!primaryTripped) {
      return primary;
    }

    const reqProvider = params.provider?.trim();
    const reqModel = params.model?.trim();
    const isExplicitlyLocked = Boolean(params.leaseId?.trim() || (reqProvider && reqModel) || reqModel);

    if (isExplicitlyLocked) {
      throw this.buildCircuitOpenError(primaryTripped, nowMs);
    }

    const cfg = this.configStore.getConfig();
    const wsId = params.workspaceId.trim();
    const allowRemote = Boolean(wsId) && cfg.allowRemoteWorkspaceIds.includes(wsId);
    const allowedProviders = cfg.providers.filter((p) => p.localOnly || allowRemote);

    // 1. Try another healthy model within the same provider first
    const sameProvider = allowedProviders.find((p) => p.name === primary.provider.name);
    if (sameProvider) {
      for (const candidateModel of sameProvider.models) {
        if (candidateModel.id === primary.model.id) continue;
        if (!this.getActiveCircuit(sameProvider.name, candidateModel.id, nowMs)) {
          scoutLogger.info("快筛首选模型处于熔断期，已自动降级到同网关健康模型", {
            from: `${primary.provider.name}/${primary.model.id}`,
            to: `${sameProvider.name}/${candidateModel.id}`,
          });
          return this.buildResolvedTarget(sameProvider, candidateModel);
        }
      }
    }

    // 2. If caller did NOT lock provider either, try the next healthy workspace-allowed provider
    if (!reqProvider) {
      for (const candidateProvider of allowedProviders) {
        if (candidateProvider.name === primary.provider.name) continue;
        const defaultSpec =
          candidateProvider.models.find((m) => m.id === candidateProvider.defaultModel) ??
          candidateProvider.models[0];
        if (defaultSpec && !this.getActiveCircuit(candidateProvider.name, defaultSpec.id, nowMs)) {
          scoutLogger.info("快筛首选网关处于熔断期，已自动降级到下一健康网关默认模型", {
            from: `${primary.provider.name}/${primary.model.id}`,
            to: `${candidateProvider.name}/${defaultSpec.id}`,
          });
          return this.buildResolvedTarget(candidateProvider, defaultSpec);
        }
        for (const candidateModel of candidateProvider.models) {
          if (candidateModel.id === defaultSpec?.id) continue;
          if (!this.getActiveCircuit(candidateProvider.name, candidateModel.id, nowMs)) {
            scoutLogger.info("快筛首选网关处于熔断期，已自动降级到下一健康网关备选模型", {
              from: `${primary.provider.name}/${primary.model.id}`,
              to: `${candidateProvider.name}/${candidateModel.id}`,
            });
            return this.buildResolvedTarget(candidateProvider, candidateModel);
          }
        }
      }
    }

    throw this.buildCircuitOpenError(primaryTripped, nowMs);
  }

  /**
   * Read-only helper resolving a workspace-compliant LLM target (honoring `localOnly`
   * and `allowRemoteWorkspaceIds`). Returns `null` if scout is disabled/unconfigured
   * or if no compliant provider exists for the given workspace.
   */
  resolveTargetForWorkspace(workspaceId: string): ResolvedScoutTarget | null {
    const cfg = this.configStore.getConfig();
    if (!cfg.enabled || cfg.providers.length === 0) return null;
    const wsId = workspaceId.trim();
    const allowRemote = Boolean(wsId) && cfg.allowRemoteWorkspaceIds.includes(wsId);
    const allowedProviders = cfg.providers.filter((p) => p.localOnly || allowRemote);
    if (allowedProviders.length === 0) return null;
    const preferred =
      (cfg.defaultProvider ? allowedProviders.find((p) => p.name === cfg.defaultProvider) : undefined) ??
      allowedProviders[0]!;
    const nowMs = this.nowFn();
    const ordered = [preferred, ...allowedProviders.filter((p) => p.name !== preferred.name)];
    for (const p of ordered) {
      const defModel = p.models.find((m) => m.id === p.defaultModel) ?? p.models[0];
      if (defModel && !this.getActiveCircuit(p.name, defModel.id, nowMs)) {
        return this.buildResolvedTarget(p, defModel);
      }
      for (const m of p.models) {
        if (!this.getActiveCircuit(p.name, m.id, nowMs)) {
          return this.buildResolvedTarget(p, m);
        }
      }
    }
    try {
      return this.configStore.resolveTarget({
        provider: preferred.name,
        workspaceId: wsId,
      });
    } catch {
      return null;
    }
  }

  getFetchImpl(): ScoutFetchLike {
    return this.fetchImpl;
  }

  getAvailableProvidersForWorkspace(workspaceId: string): RedactedScoutConfig["providers"] {
    const cfg = this.configStore.getRedactedConfig();
    if (!cfg.enabled) return [];
    const wsId = workspaceId.trim();
    const allowRemote = Boolean(wsId) && cfg.allowRemoteWorkspaceIds.includes(wsId);
    return cfg.providers.filter((p) => p.localOnly || allowRemote);
  }

  private resolveWorkspaceDefaultSummary(workspaceId: string): {
    cfg: RedactedScoutConfig;
    allowed: RedactedScoutConfig["providers"];
    defaultLabel: string;
  } | null {
    const cfg = this.configStore.getRedactedConfig();
    if (!cfg.enabled) return null;
    const allowed = this.getAvailableProvidersForWorkspace(workspaceId);
    if (allowed.length === 0) return null;
    const def =
      (cfg.defaultProvider ? allowed.find((p) => p.name === cfg.defaultProvider) : undefined) ??
      allowed[0]!;
    return {
      cfg,
      allowed,
      defaultLabel: `${def.name}/${def.defaultModel}`,
    };
  }

  buildMcpInstructions(workspaceId: string, opts?: { isEdgeBot?: boolean }): string | undefined {
    const info = this.resolveWorkspaceDefaultSummary(workspaceId);
    if (!info) return undefined;
    const scopeGuidance = opts?.isEdgeBot
      ? `你的 scout_run 已自动桥接到当前边缘设备工作目录，dir 留空表示根目录或传相对子路径即可直接并发只读快筛。`
      : `如需调研外部开源项目，请统一先 git clone --depth=1 到专用调研目录 ${this.reposDir}/<repo>（已有同名目录可直接复用），再对该路径调用 scout_run 并行快筛。`;
    return (
      `Hub-Bot 内置并发只读代码快筛引擎 hub-scout 已就绪（默认 ${info.defaultLabel}，全局共享 ${info.cfg.maxConcurrency} 槽）。` +
      `面对陌生项目梳理、跨目录检索、调用链追踪或改动前影响面排查时，请主动优先调用 scout_run(tasks: [...]) 并行扇出定位` +
      `（大范围梳理可传 waitMs: 0 后台运行，整批完成后自动回调唤醒，无需轮询；已知路径的单文件小改无需调用）。` +
      scopeGuidance +
      `快筛结果仅作定位线索，动手改代码前请用本地读文件工具核对关键行。`
    );
  }

  buildPromptHint(workspaceId: string, opts?: { isEdgeBot?: boolean }): string | undefined {
    const info = this.resolveWorkspaceDefaultSummary(workspaceId);
    if (!info) return undefined;
    const scopeHint = opts?.isEdgeBot
      ? `；直接快筛当前边缘设备工作目录，dir 传相对子路径或留空即可`
      : `；调研外部开源项目统一 git clone --depth=1 到 ${this.reposDir}/<repo> 再快筛`;
    return (
      `【内置并发代码快筛可用 (hub-scout)】默认 ${info.defaultLabel} · 共享 ${info.cfg.maxConcurrency} 槽：` +
      `做陌生目录梳理、多文件定位、调用链追踪或影响面排查时，请主动优先调用 hub-bot 的 scout_run(tasks:[...]) 并行只读快筛` +
      `（比逐文件串行翻找更快；大扫描可传 waitMs: 0 后台跑完自动唤醒${scopeHint}），单文件已知路径小改无需调用。`
    );
  }

  buildScoutRunDescription(workspaceId: string, opts?: { isEdgeBot?: boolean }): string {
    const scopeTail = opts?.isEdgeBot
      ? "直接快筛当前边缘设备工作目录，dir 留空或传相对子路径即可。"
      : `调研外部开源项目请先浅克隆至专用白名单目录 ${this.reposDir}/<repo>（复用缓存），再传入该 dir 快筛；本机 Bot 亦可传 nodeKey + remoteBotId 跨设备快筛指定边缘节点 Bot。`;
    const base =
      "【主动优先使用】调用 Hub-Bot 内置并发只读代码快筛引擎，用于陌生项目梳理、多目录定位、调用链追踪与改动前影响面排查。" +
      "支持单路（task）或批量并行扇出（tasks[]）及 waitMs 混合快等（默认 15000ms，传 0 立刻转后台并在整批完成时通过 <scout_results> 自动唤醒，无需轮询）。" +
      scopeTail;
    const info = this.resolveWorkspaceDefaultSummary(workspaceId);
    if (!info) return base;
    const catalog = info.allowed
      .map((p) => {
        const capTip = p.maxConcurrency ? `, 限${p.maxConcurrency}并发` : "";
        const models = p.models.map((m) => (m.id === p.defaultModel ? `${m.id}(默认)` : m.id)).join(", ");
        return `${p.name}[${p.localOnly ? "本地" : "公网"}${capTip}]: ${models}`;
      })
      .join(" | ");
    return `${base} 当前共享 ${info.cfg.maxConcurrency} 槽，默认 ${info.defaultLabel}；本项目可用网关: ${catalog}`;
  }

  saveConfig(input: Partial<ScoutConfig>): RedactedScoutConfig {
    const saved = this.configStore.saveConfig(input);
    this.trippedModels.clear();
    this.gates.configure(saved.maxConcurrency, this.extractProviderLimits(saved));
    this.leases.configure({
      maxSessions: saved.maxSessions,
      defaultIdleTtlMs: saved.idleTtlSeconds * 1000,
    });
    return this.configStore.getRedactedConfig();
  }

  async runScout(req: ScoutRunRequest): Promise<ScoutBatchSnapshot> {
    if (this.isLockedFn()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止发起并发代码快筛任务");
    }

    const cfg = this.configStore.getConfig();
    if (!cfg.enabled || cfg.providers.length === 0) {
      throw new AppError(400, "SCOUT_NOT_CONFIGURED", "尚未配置并启用并发代码快筛引擎 (hub-scout)");
    }

    const hasSingleTask = typeof req.task === "string" && req.task.trim().length > 0;
    const hasTasksArray = Array.isArray(req.tasks) && req.tasks.length > 0;
    if (!hasSingleTask && !hasTasksArray) {
      throw AppError.badRequest("必须提供 task 或非空 tasks 数组", "VALIDATION_ERROR", { field: "task" });
    }
    if (hasSingleTask && hasTasksArray) {
      throw AppError.badRequest("task 与 tasks 只能二选一", "VALIDATION_ERROR", { field: "tasks" });
    }

    const rawItems: ScoutTaskInput[] = hasTasksArray
      ? req.tasks!
      : [
          {
            task: req.task!,
            dir: req.dir,
            provider: req.provider,
            model: req.model,
            leaseId: req.leaseId,
            keepAlive: req.keepAlive,
          },
        ];

    if (rawItems.length < 1 || rawItems.length > cfg.maxBatchTasks) {
      throw AppError.badRequest(
        `单批次快筛任务数须在 1..${cfg.maxBatchTasks} 之间（当前 ${rawItems.length}）`,
        "VALIDATION_ERROR",
        { field: "tasks" },
      );
    }

    const waitMs =
      req.waitMs !== undefined
        ? Math.max(0, Math.min(120_000, Math.floor(req.waitMs)))
        : cfg.defaultWaitMs;

    // Step 1: Pure pre-validation (no side effects on lease pool yet)
    const validated: Array<{
      index: number;
      task: string;
      label?: string;
      resolvedDir: string;
      toolBackend?: ScoutToolBackend;
      target: ResolvedScoutTarget;
      leaseId?: string;
      keepAlive: boolean;
    }> = [];
    const seenLeaseIds = new Set<string>();

    for (let i = 0; i < rawItems.length; i++) {
      const item = rawItems[i]!;
      const taskText = (item.task ?? "").trim();
      if (!taskText) {
        throw AppError.badRequest(`第 ${i + 1} 项任务描述 task 不能为空`, "VALIDATION_ERROR", {
          field: "tasks",
        });
      }
      const providerName = item.provider ?? req.provider;
      const modelId = item.model ?? req.model;
      const dirSpec = item.dir ?? req.dir;
      const leaseId = (item.leaseId ?? (!hasTasksArray ? req.leaseId : undefined))?.trim() || undefined;
      const keepAlive = item.keepAlive ?? req.keepAlive ?? false;

      if (leaseId) {
        if (seenLeaseIds.has(leaseId)) {
          throw AppError.badRequest(`同一批次中不能并发复用相同 leaseId: ${leaseId}`, "VALIDATION_ERROR", {
            field: "leaseId",
          });
        }
        seenLeaseIds.add(leaseId);
      }

      const target = this.resolveTarget({
        provider: providerName,
        model: modelId,
        workspaceId: req.workspaceId,
        leaseId,
      });

      let resolvedDir: string;
      let toolBackend: ScoutToolBackend | undefined;
      if (req.createTaskBackend) {
        toolBackend = req.createTaskBackend(dirSpec);
        resolvedDir = toolBackend.rootLabel;
      } else {
        resolvedDir = resolveScoutPath(req.allowedRoots, dirSpec ?? ".", [this.hubDir]);
      }

      validated.push({
        index: i,
        task: taskText,
        label: item.label?.trim() || undefined,
        resolvedDir,
        ...(toolBackend ? { toolBackend } : {}),
        target,
        leaseId,
        keepAlive,
      });
    }

    // Step 2: Acquire warm leases ONLY for items with `leaseId` or `keepAlive: true`;
    // one-shot items use ephemeral lanes without touching ScoutLeasePool.
    const prepared: PreparedTask[] = [];
    try {
      for (const item of validated) {
        if (item.leaseId) {
          const lease = this.leases.acquireExistingLease({
            leaseId: item.leaseId,
            callerBotId: req.callerBotId,
            workspaceId: req.workspaceId,
            workingDir: item.resolvedDir,
            provider: item.target.provider.name,
            model: item.target.model.id,
          });
          prepared.push({
            index: item.index,
            task: item.task,
            label: item.label,
            resolvedDir: item.resolvedDir,
            ...(item.toolBackend ? { toolBackend: item.toolBackend } : {}),
            target: item.target,
            laneId: lease.laneId,
            lease,
            leaseCreated: false,
          });
        } else if (item.keepAlive) {
          const lease = this.leases.createLease({
            ownerBotId: req.callerBotId,
            workspaceId: req.workspaceId,
            workingDir: item.resolvedDir,
            provider: item.target.provider.name,
            model: item.target.model.id,
            warnTokens: item.target.sessionWarnTokens,
            maxTokens: item.target.sessionMaxTokens,
            idleTtlMs: cfg.idleTtlSeconds * 1000,
          });
          prepared.push({
            index: item.index,
            task: item.task,
            label: item.label,
            resolvedDir: item.resolvedDir,
            ...(item.toolBackend ? { toolBackend: item.toolBackend } : {}),
            target: item.target,
            laneId: lease.laneId,
            lease,
            leaseCreated: true,
          });
        } else {
          const ephemeralLane = `ephemeral-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
          prepared.push({
            index: item.index,
            task: item.task,
            label: item.label,
            resolvedDir: item.resolvedDir,
            ...(item.toolBackend ? { toolBackend: item.toolBackend } : {}),
            target: item.target,
            laneId: ephemeralLane,
            leaseCreated: false,
          });
        }
      }
    } catch (err) {
      // Rollback any leases acquired earlier in this batch before rethrowing
      for (const acquired of prepared) {
        if (!acquired.lease) continue;
        try {
          if (acquired.leaseCreated) {
            this.leases.releaseLease(acquired.lease.leaseId, req.callerBotId, req.workspaceId);
          } else {
            this.leases.markIdle(acquired.lease.leaseId);
          }
        } catch {
          // ignore rollback error
        }
      }
      throw err;
    }

    // Step 3: Create batch & fan out parallel workers through dual-level gates
    const { batchId, controller } = this.batches.createBatch({
      ownerBotId: req.callerBotId,
      workspaceId: req.workspaceId,
      originChannel: req.originChannel,
      total: prepared.length,
      labels: prepared.map((p) => p.label),
    });

    scoutLogger.info("已启动并发代码快筛批次", {
      batchId,
      botId: req.callerBotId,
      workspaceId: req.workspaceId,
      total: prepared.length,
      waitMs,
    });

    for (const item of prepared) {
      const startedItemMs = Date.now();
      void this.gates
        .run(
          item.target.provider.name,
          async () => {
            const res = await this.runner.runTask({
              prompt: item.task,
              provider: item.target.provider,
              modelId: item.target.model.id,
              laneId: item.laneId,
              allowedRoots: [item.resolvedDir],
              forbiddenRoots: [this.hubDir],
              ...(item.toolBackend ? { toolBackend: item.toolBackend } : {}),
              history: item.lease?.messages,
              maxSteps: cfg.maxSteps,
              maxRepeat: cfg.maxRepeat,
              toolResultCap: cfg.toolResultCap,
              requestTimeoutSeconds: cfg.requestTimeoutSeconds,
              ...(this.requestTimeoutMsOverride !== undefined
                ? { requestTimeoutMs: this.requestTimeoutMsOverride }
                : {}),
              signal: controller.signal,
            });

            this.clearModelCircuit(item.target.provider.name, item.target.model.id);

            if (item.lease) {
              this.leases.markIdle(item.lease.leaseId, {
                messages: res.messages,
                lastPrompt: res.promptTokens,
                incrementTaskCount: true,
              });
            }

            this.batches.recordItemResult(batchId, item.index, {
              status: "ok",
              ...(item.lease ? { leaseId: item.lease.leaseId } : {}),
              laneId: item.laneId,
              provider: item.target.provider.name,
              model: item.target.model.id,
              summary: res.summary,
              steps: res.steps,
              promptTokens: res.promptTokens,
              cachedTokens: res.cachedTokens,
              durationMs: res.durationMs,
            });
          },
          controller.signal,
        )
        .catch((err) => {
          if (err instanceof ScoutUpstreamHttpError && (err.status === 400 || err.status === 403)) {
            this.recordModelCircuitTrip(
              item.target.provider.name,
              item.target.model.id,
              err.status,
              err.message,
            );
          }
          if (item.lease) {
            try {
              if (item.leaseCreated) {
                this.leases.releaseLease(item.lease.leaseId, req.callerBotId, req.workspaceId);
              } else {
                this.leases.markIdle(item.lease.leaseId);
              }
            } catch {
              // ignore cleanup errors
            }
          }
          const isCancelled = controller.signal.aborted || err instanceof ScoutQueueAbortedError;
          const errMsg = err instanceof Error ? err.message : String(err);
          this.batches.recordItemResult(batchId, item.index, {
            status: isCancelled ? "cancelled" : "error",
            ...(item.lease && !item.leaseCreated ? { leaseId: item.lease.leaseId } : {}),
            laneId: item.laneId,
            provider: item.target.provider.name,
            model: item.target.model.id,
            error: errMsg,
            durationMs: Math.max(0, Date.now() - startedItemMs),
          });
        });
    }

    return await this.batches.waitBatch(batchId, waitMs);
  }

  async getStatus(opts?: {
    callerBotId?: string;
    workspaceId?: string;
    probe?: boolean;
  }): Promise<ScoutStatusView> {
    const rawCfg = this.configStore.getConfig();
    const redacted = this.configStore.getRedactedConfig();
    const probeMap = new Map<string, ScoutProviderProbeResult>();

    if (opts?.probe && rawCfg.providers.length > 0) {
      const results = await Promise.all(
        rawCfg.providers.map(async (p) => ({
          name: p.name,
          result: await probeProvider(p, 3_000, this.fetchImpl),
        })),
      );
      for (const r of results) {
        probeMap.set(r.name, r.result);
      }
    }

    return {
      enabled: redacted.enabled,
      configured: this.isConfigured(),
      ...(redacted.defaultProvider ? { defaultProvider: redacted.defaultProvider } : {}),
      reposDir: this.reposDir,
      providers: redacted.providers.map((p) => ({
        name: p.name,
        baseUrl: p.baseUrl,
        defaultModel: p.defaultModel,
        models: p.models.map((m) => ({
          id: m.id,
          ...(m.description ? { description: m.description } : {}),
        })),
        ...(p.maxConcurrency !== undefined ? { maxConcurrency: p.maxConcurrency } : {}),
        localOnly: p.localOnly,
        ...(p.promptCache ? { promptCache: p.promptCache } : {}),
        apiKeyConfigured: p.apiKeyConfigured,
        ...(p.apiKeyPreview ? { apiKeyPreview: p.apiKeyPreview } : {}),
        ...(probeMap.has(p.name) ? { probe: probeMap.get(p.name) } : {}),
      })),
      gates: this.gates.stats(),
      leases: this.leases.listLeases({
        ownerBotId: opts?.callerBotId,
        workspaceId: opts?.workspaceId,
      }),
      batches: this.batches.listBatches({
        ownerBotId: opts?.callerBotId,
        workspaceId: opts?.workspaceId,
      }),
      trippedModels: this.listTrippedModels(),
    };
  }

  getDiagnosticsSummary(): {
    enabled: boolean;
    running: number;
    free: number;
    queued: number;
    maxConcurrency: number;
    trippedModels: ScoutTrippedModelView[];
  } {
    const cfg = this.configStore.getConfig();
    const globalGate = this.gates.stats().global;
    return {
      enabled: cfg.enabled && cfg.providers.length > 0,
      running: globalGate.running,
      free: globalGate.free,
      queued: globalGate.queued,
      maxConcurrency: globalGate.max,
      trippedModels: this.listTrippedModels(),
    };
  }

  release(params: {
    callerBotId: string;
    workspaceId: string;
    leaseId?: string;
    batchId?: string;
  }): { releasedLease: boolean; cancelledBatch?: ScoutBatchSnapshot } {
    const leaseId = params.leaseId?.trim();
    const batchId = params.batchId?.trim();
    if (!leaseId && !batchId) {
      throw AppError.badRequest("必须至少提供 leaseId 或 batchId 之一", "VALIDATION_ERROR", {
        field: "leaseId",
      });
    }

    let releasedLease = false;
    let cancelledBatch: ScoutBatchSnapshot | undefined;

    if (leaseId) {
      releasedLease = this.leases.releaseLease(leaseId, params.callerBotId, params.workspaceId);
    }
    if (batchId) {
      cancelledBatch = this.batches.cancelBatch(batchId, params.callerBotId, params.workspaceId);
    }

    return {
      releasedLease,
      ...(cancelledBatch ? { cancelledBatch } : {}),
    };
  }

  getBatchResult(params: {
    callerBotId: string;
    workspaceId: string;
    batchId: string;
  }): ScoutBatchSnapshot {
    return this.batches.getBatch(params.batchId, params.callerBotId, params.workspaceId);
  }

  onBotStopped(botId: string): void {
    const cancelled = this.batches.cancelByBot(botId);
    const released = this.leases.releaseByBot(botId);
    if (cancelled > 0 || released > 0) {
      scoutLogger.info("Bot 停止时已清理关联快筛批次与租约", { botId, cancelled, released });
    }
  }

  onWorkspaceDeleted(workspaceId: string): void {
    const cancelled = this.batches.cancelByWorkspace(workspaceId);
    const released = this.leases.releaseByWorkspace(workspaceId);
    if (cancelled > 0 || released > 0) {
      scoutLogger.info("项目删除时已清理关联快筛批次与租约", { workspaceId, cancelled, released });
    }
  }

  stop(): void {
    this.batches.stop();
    this.leases.stop();
  }
}
