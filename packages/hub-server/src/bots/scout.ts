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
import { isLocked } from "../core/config.js";
import { AppError } from "../core/http.js";
import { createLogger } from "../core/logger.js";
import {
  ScoutConfigStore,
  type RedactedScoutConfig,
  type ResolvedScoutTarget,
  type ScoutConfig,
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
  probeProvider,
  resolveScoutPath,
  type ScoutFetchLike,
  type ScoutProviderProbeResult,
} from "./scout-runner.js";

const scoutLogger = createLogger({ module: "scout" });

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

export interface ScoutStatusView {
  enabled: boolean;
  configured: boolean;
  defaultProvider?: string;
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
}

export interface ScoutServiceOptions {
  hubDir: string;
  isLocked?: () => boolean;
  fetchImpl?: ScoutFetchLike;
  retryBaseDelayMs?: number;
  disableRg?: boolean;
  coalesceWindowMs?: number;
  onBatchesReady?: (ownerBotId: string, batches: ScoutBatchSnapshot[]) => void | Promise<void>;
}

interface PreparedTask {
  index: number;
  task: string;
  label?: string;
  resolvedDir: string;
  target: ResolvedScoutTarget;
  laneId: string;
  lease?: ScoutLeaseEntry;
  leaseCreated: boolean;
}

export class ScoutService {
  readonly hubDir: string;
  readonly configStore: ScoutConfigStore;
  readonly gates: ScoutGateRegistry;
  readonly leases: ScoutLeasePool;
  readonly batches: ScoutBatchTracker;
  readonly runner: ScoutRunner;
  private readonly isLockedFn: () => boolean;
  private readonly fetchImpl: ScoutFetchLike;

  constructor(opts: ScoutServiceOptions) {
    this.hubDir = opts.hubDir;
    this.isLockedFn = opts.isLocked ?? isLocked;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.configStore = new ScoutConfigStore(opts.hubDir);

    const initialCfg = this.configStore.getConfig();
    this.gates = new ScoutGateRegistry(
      initialCfg.maxConcurrency,
      this.extractProviderLimits(initialCfg),
    );
    this.leases = new ScoutLeasePool({
      maxSessions: initialCfg.maxSessions,
      defaultIdleTtlMs: initialCfg.idleTtlSeconds * 1000,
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

  saveConfig(input: Partial<ScoutConfig>): RedactedScoutConfig {
    const saved = this.configStore.saveConfig(input);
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

      const target = this.configStore.resolveTarget({
        provider: providerName,
        model: modelId,
        workspaceId: req.workspaceId,
      });

      const resolvedDir = resolveScoutPath(req.allowedRoots, dirSpec ?? ".", [this.hubDir]);

      validated.push({
        index: i,
        task: taskText,
        label: item.label?.trim() || undefined,
        resolvedDir,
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
              history: item.lease?.messages,
              maxSteps: cfg.maxSteps,
              maxRepeat: cfg.maxRepeat,
              toolResultCap: cfg.toolResultCap,
              requestTimeoutSeconds: cfg.requestTimeoutSeconds,
              signal: controller.signal,
            });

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
