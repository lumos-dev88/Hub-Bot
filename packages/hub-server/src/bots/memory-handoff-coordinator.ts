/**
 * Hub-Bot — Bionic Layered Bot Memory (HUB-11) & Session Handoff / Compaction (HUB-12) Coordinator
 *
 * Extracted from `BotRuntimeManager` via explicit host dependency injection
 * (ZERO imports of `manager.ts` — strictly acyclic).
 */

import { AppError } from "../core/http.js";
import type { LogContext } from "../core/logger.js";
import type { BotHandoffStore } from "./bot-handoff.js";
import {
  formatMemoryLocalDate,
  type BotMemorySearchResult,
  type BotMemoryStore,
} from "./bot-memory.js";
import { runBotMemorySleepConsolidation } from "./bot-memory-sleep.js";
import { isInQuietHours, type QuietHoursStore } from "./quiet-hours.js";
import type { ScoutService } from "./scout.js";
import type { BotStore } from "./store.js";
import type {
  AcpPromptCapabilities,
  BotAgentAdapter,
  BotContextUsage,
  BotHandoffMode,
  BotHandoffRecord,
  BotHandoffSummary,
  BotMemoryActor,
  BotMemoryFactView,
  BotMemorySleepReport,
  BotMemorySnapshot,
  BotMessageRecord,
  BotModelOption,
  BotQueuePauseReason,
  BotQueuedMessageRecord,
  BotRecord,
  BotRuntimeView,
  BotStreamEvent,
} from "./types.js";

export interface MemoryHandoffSlotView {
  adapter: BotAgentAdapter | null;
  queue: Promise<unknown>;
  activeTurns: number;
  queuedMessages: BotQueuedMessageRecord[];
  queuePausedReason: BotQueuePauseReason | null;
  drainingQueue: boolean;
  contextOpInFlight: boolean;
  lastMemorySessionId?: string;
  lastMemoryFingerprint?: string;
  contextUsage?: BotContextUsage;
  lastActivityAt?: number;
  parkedMeta?: {
    sessionId?: string;
    currentModelId?: string;
    availableModels?: BotModelOption[];
    promptCapabilities?: AcpPromptCapabilities;
    supportsCompact?: boolean;
  };
}

export interface MemoryHandoffCoordinatorHost {
  readonly store: BotStore;
  readonly memory: BotMemoryStore;
  readonly handoffs: BotHandoffStore;
  readonly quietHours: QuietHoursStore;
  readonly scout: ScoutService;
  now(): Date;
  isHubLocked(): boolean;
  isShuttingDown(): boolean;
  getSlot(botId: string): MemoryHandoffSlotView | undefined;
  getOrCreateSlot(botId: string): MemoryHandoffSlotView;
  createAdapter(bot: BotRecord): BotAgentAdapter | null;
  startBot(botId: string): Promise<BotRuntimeView>;
  getBotView(botId: string): BotRuntimeView | null;
  emitBotEvent(botId: string, ev: BotStreamEvent): void;
  scheduleQueueDrain(botId: string): void;
  logInfo(msg: string, ctx?: LogContext): void;
  logErr(msg: string, ctx?: LogContext): void;
}

export class MemoryHandoffCoordinator {
  private readonly host: MemoryHandoffCoordinatorHost;
  private readonly activeSleepBots = new Set<string>();

  constructor(host: MemoryHandoffCoordinatorHost) {
    this.host = host;
  }

  private requireBotForMemory(botId: string): BotRecord {
    const bot = this.host.store.getBot(botId);
    if (!bot) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    return bot;
  }

  // ── Bionic Layered Bot Memory & Sleep Consolidation (HUB-11) ──────────────

  getBotMemorySnapshot(botId: string): BotMemorySnapshot {
    const bot = this.requireBotForMemory(botId);
    const qh = this.host.quietHours.getConfig();
    const now = this.host.now();
    return this.host.memory.getSnapshot(botId, {
      quietHoursEnabled: qh.enabled,
      inQuietHours: isInQuietHours(qh, now),
      llmAvailable: Boolean(this.host.scout.resolveTargetForWorkspace(bot.workspaceId)),
    });
  }

  updateBotMemorySoul(botId: string, soul: string, actor: BotMemoryActor = "user"): BotMemorySnapshot {
    this.requireBotForMemory(botId);
    if (this.host.isHubLocked()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止修改 Bot 记忆");
    }
    this.host.memory.updateSoul(botId, soul, actor);
    return this.getBotMemorySnapshot(botId);
  }

  rememberBotMemoryFact(
    botId: string,
    input: { text: string; pinned?: boolean; actor: "user" | "bot" },
  ): {
    fact: BotMemoryFactView;
    deduplicated: boolean;
    similarFacts?: Array<{ id: string; text: string }>;
    snapshot: BotMemorySnapshot;
  } {
    this.requireBotForMemory(botId);
    if (this.host.isHubLocked()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止写入 Bot 记忆");
    }
    const res = this.host.memory.rememberFact(botId, input);
    return {
      ...res,
      snapshot: this.getBotMemorySnapshot(botId),
    };
  }

  updateBotMemoryFact(
    botId: string,
    factId: string,
    patch: { text?: string; pinned?: boolean },
  ): { fact: BotMemoryFactView; snapshot: BotMemorySnapshot } {
    this.requireBotForMemory(botId);
    if (this.host.isHubLocked()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止修改 Bot 记忆");
    }
    const fact = this.host.memory.updateFact(botId, factId, patch, "user");
    return { fact, snapshot: this.getBotMemorySnapshot(botId) };
  }

  deleteBotMemoryFact(
    botId: string,
    factId: string,
    opts: { permanent?: boolean; actor: "user" | "bot" },
  ): BotMemorySnapshot {
    this.requireBotForMemory(botId);
    if (this.host.isHubLocked()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止修改 Bot 记忆");
    }
    this.host.memory.deleteOrArchiveFact(botId, factId, opts);
    return this.getBotMemorySnapshot(botId);
  }

  reviveBotMemoryFact(
    botId: string,
    factId: string,
    actor: "user" | "bot" = "user",
  ): { fact: BotMemoryFactView; snapshot: BotMemorySnapshot } {
    this.requireBotForMemory(botId);
    if (this.host.isHubLocked()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止修改 Bot 记忆");
    }
    const fact = this.host.memory.reviveFact(botId, factId, actor);
    return { fact, snapshot: this.getBotMemorySnapshot(botId) };
  }

  appendBotMemoryJournal(
    botId: string,
    entry: string,
    actor: "user" | "bot",
  ): { date: string; entry: string; snapshot: BotMemorySnapshot } {
    this.requireBotForMemory(botId);
    if (this.host.isHubLocked()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止写入 Bot 工作日记");
    }
    const appended = this.host.memory.appendJournal(botId, entry, actor);
    return { ...appended, snapshot: this.getBotMemorySnapshot(botId) };
  }

  searchBotMemory(
    botId: string,
    opts: {
      query: string;
      includeArchive?: boolean;
      includeJournal?: boolean;
      reviveOnHit?: boolean;
      limit?: number;
    },
  ): BotMemorySearchResult {
    this.requireBotForMemory(botId);
    return this.host.memory.searchMemory(botId, opts);
  }

  forgetBotMemoryForBot(
    botId: string,
    input: { factId?: string; query?: string },
  ): { archivedCount: number; archivedIds: string[] } {
    this.requireBotForMemory(botId);
    if (this.host.isHubLocked()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止遗忘 Bot 记忆");
    }
    return this.host.memory.forgetForBot(botId, input);
  }

  undoBotMemoryHistory(
    botId: string,
    historyId: string,
  ): { undoneId: string; snapshot: BotMemorySnapshot } {
    this.requireBotForMemory(botId);
    if (this.host.isHubLocked()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止撤销 Bot 记忆变更");
    }
    const res = this.host.memory.undoHistory(botId, historyId);
    return { ...res, snapshot: this.getBotMemorySnapshot(botId) };
  }

  async runBotMemorySleep(
    botId: string,
    opts?: { force?: boolean },
  ): Promise<BotMemorySleepReport> {
    const bot = this.requireBotForMemory(botId);
    const now = this.host.now();
    if (this.activeSleepBots.has(botId)) {
      return {
        botId,
        ranAt: now.toISOString(),
        mode: "skipped",
        skippedReason: "busy",
        promotedCount: 0,
        mergedCount: 0,
        supersededCount: 0,
        decayedCount: 0,
        evictedCount: 0,
        lossCapTriggered: false,
        summary: "该 Bot 正在执行睡眠整理，已跳过重入",
      };
    }
    this.activeSleepBots.add(botId);
    try {
      return await runBotMemorySleepConsolidation({
        botId,
        workspaceId: bot.workspaceId,
        force: opts?.force === true,
        memoryStore: this.host.memory,
        scout: this.host.scout,
        quietHoursConfig: this.host.quietHours.getConfig(),
        now,
        isLocked: () => this.host.isHubLocked(),
        isBusy: () => {
          const s = this.host.getSlot(botId);
          return Boolean(s && (s.activeTurns > 0 || s.contextOpInFlight));
        },
      });
    } finally {
      this.activeSleepBots.delete(botId);
    }
  }

  /**
   * Staggered nighttime sweep invoked by `timers.onTickMaintenance`:
   * during quiet hours, consolidates at most 1 eligible idle enabled Bot per tick.
   */
  async triggerQuietHoursMemorySleepSweep(): Promise<BotMemorySleepReport | null> {
    if (this.host.isShuttingDown() || this.host.isHubLocked()) return null;
    const qh = this.host.quietHours.getConfig();
    const now = this.host.now();
    if (!isInQuietHours(qh, now)) return null;

    const todayLocalDate = formatMemoryLocalDate(now, qh.timezoneOffsetMinutes);
    for (const bot of this.host.store.listBots()) {
      if (!bot.enabled) continue;
      const candidateSlot = this.host.getSlot(bot.id);
      if (candidateSlot && (candidateSlot.activeTurns > 0 || candidateSlot.contextOpInFlight)) continue;
      if (this.activeSleepBots.has(bot.id)) continue;
      const state = this.host.memory.readState(bot.id);
      if (state.lastSleepDate === todayLocalDate) continue;

      const report = await this.runBotMemorySleep(bot.id, { force: false });
      if (report.mode !== "skipped") {
        return report;
      }
    }
    return null;
  }

  // ── Session Handoff, Context Reset & Compaction (HUB-12) ──────────────────

  listBotHandoffs(
    botId: string,
    limit = 20,
  ): { botId: string; pendingHandoffId?: string; handoffs: BotHandoffSummary[] } {
    this.requireBotForMemory(botId);
    return this.host.handoffs.listHandoffs(botId, limit);
  }

  getBotHandoff(botId: string, handoffId: string): BotHandoffRecord {
    this.requireBotForMemory(botId);
    const rec = this.host.handoffs.getHandoff(botId, handoffId);
    if (!rec) {
      throw AppError.notFound("HANDOFF_NOT_FOUND", `交接文档不存在: ${handoffId}`);
    }
    return rec;
  }

  async resetBotContext(
    botId: string,
    opts?: { mode?: BotHandoffMode; note?: string; fromSlashCommand?: boolean },
  ): Promise<{ handoff?: BotHandoffRecord; message: BotMessageRecord; bot: BotRuntimeView }> {
    const bot = this.requireBotForMemory(botId);
    if (this.host.isHubLocked()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止重置会话上下文");
    }

    const slot = this.host.getOrCreateSlot(botId);
    if (slot.contextOpInFlight) {
      throw AppError.conflict("CONFLICT", "当前 Bot 正在执行上下文重置或压缩，请等待完成后重试");
    }
    if (!opts?.fromSlashCommand && (slot.activeTurns > 0 || slot.drainingQueue)) {
      throw AppError.conflict("CONFLICT", "当前 Bot 正在执行回合，请先等待当前回合完成或停止后再新开上下文");
    }

    slot.contextOpInFlight = true;
    const executeReset = async (): Promise<{
      handoff?: BotHandoffRecord;
      message: BotMessageRecord;
      bot: BotRuntimeView;
    }> => {
      try {
        const mode: BotHandoffMode = opts?.mode === "clean" ? "clean" : "handoff";
        const allMessages = this.host.store.listMessages(botId, 1000);
        const openTasks = this.host.store
          .listSwarmTasks({ workspaceId: bot.workspaceId })
          .filter((t) => t.status !== "completed" && (t.assigneeBotId === botId || t.creatorBotId === botId));
        const focusedDirs = this.host.store.getSelectedDirs(botId);

        const handoff = await this.host.handoffs.createHandoff({
          botId,
          workspaceId: bot.workspaceId,
          mode,
          note: opts?.note,
          focusedDirs,
          allMessages,
          openTasks,
          scout: this.host.scout,
        });

        // Link with HUB-11 bionic memory journal (never block reset on journal error)
        if (mode === "handoff") {
          try {
            this.host.memory.appendJournal(botId, `[会话交接 ${handoff.id}] ${handoff.summary}`, "bot");
          } catch (err) {
            this.host.logInfo(`会话交接联动写入记忆日记失败（已忽略）: ${String(err)}`, {
              module: "bot-handoff",
              botId,
            });
          }
        }

        // Clear persisted session handle & reset active adapter session
        this.host.store.clearSessionId(botId);
        if (slot.parkedMeta) {
          slot.parkedMeta = { ...slot.parkedMeta, sessionId: undefined };
        }
        if (slot.adapter?.resetSession) {
          try {
            await slot.adapter.resetSession();
            const freshSid = slot.adapter.health().sessionId;
            if (freshSid) {
              const baseCwd =
                focusedDirs[0] ||
                bot.frameworkConfig.workingDir ||
                this.host.store.getActiveProject(bot.id).workingDir ||
                "";
              this.host.store.saveSessionId(bot.id, freshSid, baseCwd);
            }
          } catch (err) {
            this.host.logErr(`重置 Bot ${botId} 底层会话失败: ${String(err)}`, { botId });
          }
        }

        // Always wipe memory fingerprint & context usage so next turn re-injects full <bot_memory>
        slot.lastMemoryFingerprint = undefined;
        slot.lastMemorySessionId = undefined;
        slot.contextUsage = undefined;

        const { markdown: _md, ...handoffSummary } = handoff;
        const message = this.host.store.appendMessage(botId, {
          role: "bot",
          channel: "dashboard",
          sender: bot.name,
          text: handoff.markdown,
          eventKind: "notice",
          wakeSource: "handoff",
          meta: mode === "clean" ? "handoff:clean" : "handoff",
          sourceMeta: {
            subject: handoff.summary,
            handoffId: handoff.id,
            handoffMode: handoff.mode,
            generatorMode: handoff.generatorMode,
          },
        });

        this.host.emitBotEvent(botId, { type: "context_usage", botId, usage: null });
        this.host.emitBotEvent(botId, {
          type: "context_reset",
          botId,
          message,
          ...(mode === "handoff" ? { handoff: handoffSummary } : {}),
        });

        return {
          ...(mode === "handoff" ? { handoff } : {}),
          message,
          bot: this.host.getBotView(botId)!,
        };
      } finally {
        slot.lastActivityAt = this.host.now().getTime();
        slot.contextOpInFlight = false;
        if (
          slot.activeTurns === 0 &&
          !slot.drainingQueue &&
          slot.queuedMessages.length > 0 &&
          !slot.queuePausedReason &&
          !this.host.isShuttingDown()
        ) {
          this.host.scheduleQueueDrain(botId);
        }
      }
    };

    if (opts?.fromSlashCommand) {
      return await executeReset();
    }

    const next = slot.queue.then(executeReset, executeReset);
    slot.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return await next;
  }

  async compactBotContext(
    botId: string,
    opts?: { instructions?: string; fromSlashCommand?: boolean },
  ): Promise<{ compacted: boolean; reply: string; unsupportedReason?: string; bot: BotRuntimeView }> {
    const bot = this.requireBotForMemory(botId);
    if (this.host.isHubLocked()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止执行上下文压缩");
    }
    if (!bot.enabled) {
      throw AppError.conflict("BOT_PAUSED", `Bot「${bot.name}」当前已暂停，请先启动`);
    }

    const slot = this.host.getOrCreateSlot(botId);
    if (slot.contextOpInFlight) {
      throw AppError.conflict("CONFLICT", "当前 Bot 正在执行上下文重置或压缩，请等待完成后重试");
    }
    if (!opts?.fromSlashCommand && (slot.activeTurns > 0 || slot.drainingQueue)) {
      throw AppError.conflict("CONFLICT", "当前 Bot 正在执行回合，请等待完成后再执行上下文压缩");
    }

    slot.contextOpInFlight = true;
    const executeCompact = async (): Promise<{
      compacted: boolean;
      reply: string;
      unsupportedReason?: string;
      bot: BotRuntimeView;
    }> => {
      try {
        if (!slot.adapter) {
          slot.adapter = this.host.createAdapter(bot);
        }
        if (!slot.adapter || !slot.adapter.compactSession) {
          return {
            compacted: false,
            reply: "当前底层框架暂不支持原地 /compact，请直接使用 /new 生成规范交接文档并新开上下文。",
            unsupportedReason: "unsupported_framework",
            bot: this.host.getBotView(botId)!,
          };
        }

        if (!slot.adapter.health().ok) {
          await this.host.startBot(botId);
        }
        if (!slot.adapter.health().ok) {
          throw new AppError(502, "ADAPTER_ERROR", `Bot「${bot.name}」底层适配器未就绪，无法执行压缩`);
        }

        const res = await slot.adapter.compactSession(opts?.instructions, (ev) => {
          if (ev.type === "context_compacted") {
            slot.lastMemoryFingerprint = undefined;
            slot.lastMemorySessionId = undefined;
            slot.contextUsage = undefined;
            this.host.emitBotEvent(botId, { type: "context_usage", botId, usage: null });
          }
        });

        if (!res.ok) {
          return {
            compacted: false,
            reply:
              res.unsupportedReason ||
              res.reply ||
              "当前底层框架未暴露 /compact 能力，请使用 /new 生成规范交接文档并新开上下文。",
            unsupportedReason: res.unsupportedReason || "unsupported_command",
            bot: this.host.getBotView(botId)!,
          };
        }

        slot.lastMemoryFingerprint = undefined;
        slot.lastMemorySessionId = undefined;
        slot.contextUsage = undefined;
        this.host.emitBotEvent(botId, { type: "context_usage", botId, usage: null });

        const reply = res.reply || "底层会话已完成上下文压缩，下一轮将自动重新注入长期记忆。";
        const compactNotice = this.host.store.appendMessage(botId, {
          role: "bot",
          channel: "dashboard",
          sender: bot.name,
          text: reply,
          eventKind: "notice",
          meta: "compact",
          sourceMeta: { subject: "底层会话上下文已压缩" },
        });
        this.host.emitBotEvent(botId, { type: "turn_end", botId, botMessage: compactNotice });

        return {
          compacted: true,
          reply,
          bot: this.host.getBotView(botId)!,
        };
      } finally {
        slot.lastActivityAt = this.host.now().getTime();
        slot.contextOpInFlight = false;
        if (
          slot.activeTurns === 0 &&
          !slot.drainingQueue &&
          slot.queuedMessages.length > 0 &&
          !slot.queuePausedReason &&
          !this.host.isShuttingDown()
        ) {
          this.host.scheduleQueueDrain(botId);
        }
      }
    };

    if (opts?.fromSlashCommand) {
      return await executeCompact();
    }

    const next = slot.queue.then(executeCompact, executeCompact);
    slot.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return await next;
  }
}
