/**
 * Hub-Bot — Swarm Tasks, DAG Auto-Unlock, Task Watchdog & Git Worktree Coordinator (HUB-16 Wave 2)
 *
 * Extracted from `BotRuntimeManager` via explicit host dependency injection
 * (ZERO imports of `manager.ts` — strictly acyclic, zero behavior change).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AppError } from "../core/http.js";
import type { LogContext } from "../core/logger.js";
import {
  InternalGitStore,
  normalizeEdgePushBranch,
  resolveGitTopLevel,
} from "../git/store.js";
import type {
  GitWorktreeView,
  InternalGitWorktreeCleanupWarning,
} from "../git/types.js";
import {
  cleanupLocalTaskWorktree,
  createLocalTaskWorktree,
  inspectLocalWorktreeStatus,
  pushLocalTaskWorktree,
  type PushLocalTaskWorktreeResult,
} from "../git/worktree.js";
import type { ActionQueueStore } from "./action-queue.js";
import { isBotInLeaderScopeOrUnassigned } from "./org-hierarchy.js";
import type { ProjectTableStore } from "./project-tables.js";
import type { BotStore } from "./store.js";
import {
  buildTaskAutoRetryPrompt,
  buildTaskInterruptionAlertBody,
  classifyUpstreamErrorText,
  describeInterruptionReason,
  isRetryableAdapterError,
  resolveTaskWatchdogConfig,
  shouldSuppressWatchdogAlert,
  type ResolvedTaskWatchdogConfig,
  type TaskWatchdogOptions,
} from "./task-watchdog.js";
import type {
  BotMailboxMessage,
  BotRecord,
  HubGlobalEvent,
  MailboxDeliveryMode,
  MailboxMessageKind,
  SwarmTaskIsolationMode,
  SwarmTaskRecord,
  SwarmTaskStatus,
  SwarmTaskWorktreeRecord,
  TableRowRef,
  TaskInterruptionReason,
} from "./types.js";

export interface CreateTeamTaskInput {
  workspaceId?: string;
  title: string;
  description?: string;
  acceptance?: string;
  tableRef?: TableRowRef;
  assignee: string;
  parentTaskId?: string;
  blockedBy?: string[];
  guidedDirs?: string[];
  notifyAssignee?: boolean;
  isolation?: SwarmTaskIsolationMode;
  branchName?: string;
  baseBranch?: string;
}

export interface SwarmTurnSettlementSummary {
  outcome: "ok" | "error" | "shutdown";
  finalText: string;
  errorMessage?: string;
  durationMs: number;
  toolCount: number;
  sentMailRecipients: Set<string>;
  sentMailTaskIds: Set<string>;
  delegatedParentTaskIds: Set<string>;
}

export interface SwarmMailboxSendInput {
  fromBotId: string;
  to: string;
  kind?: MailboxMessageKind;
  deliveryMode?: MailboxDeliveryMode;
  subject?: string;
  body: string;
  taskId?: string;
  guidedDirs?: string[];
  autoWake?: boolean;
}

export interface SwarmMailboxSendResult {
  message: BotMailboxMessage;
  autoWakeScheduled: boolean;
  wakeSkippedReason?: string;
}

export interface SwarmTaskCoordinatorHost {
  readonly store: BotStore;
  readonly tables: ProjectTableStore;
  readonly actions: ActionQueueStore;
  readonly gitRepos: InternalGitStore;
  readonly maxAutoWakeHops: number;
  now(): Date;
  isHubLocked(): boolean;
  isShuttingDown(): boolean;
  hasActiveTurn(botId: string): boolean;
  isSlotBusyForWatchdog(botId: string): boolean;
  getActiveTurnInfo(botId: string): {
    activeTurns: number;
    trackedTaskIds: ReadonlySet<string>;
    lastActivityAt: number;
    startedAt: number;
    toolCount: number;
  } | null;
  recordDelegatedParentTask(botId: string, parentTaskId: string): void;
  hasPendingMailboxWake(botId: string): boolean;
  hasActiveMailboxWaiter(botId: string): boolean;
  scheduleMailboxWakeup(botId: string): void;
  resolveBotInWorkspaceOrThrow(
    idOrName: string,
    workspaceId: string,
    roleLabel?: string,
  ): BotRecord;
  resolveWorkspaceGitSource(
    workspaceId: string,
    opts?: { repoName?: string; branch?: string },
  ): Promise<
    | {
        mode: "external";
        workspaceId: string;
        repoUrl: string;
        defaultBranch: string;
      }
    | {
        mode: "internal";
        workspaceId: string;
        repoName: string;
        clonePath: string;
        localDir?: string;
        defaultBranch?: string;
      }
  >;
  sendMailboxMessage(input: SwarmMailboxSendInput): SwarmMailboxSendResult;
  emitGlobalEvent(ev: HubGlobalEvent): void;
  logInfo(msg: string, ctx?: LogContext): void;
  logErr(msg: string, ctx?: LogContext): void;
}

export class SwarmTaskCoordinator {
  private readonly host: SwarmTaskCoordinatorHost;
  private readonly pendingTaskRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly taskWatchdogConfig: ResolvedTaskWatchdogConfig;

  constructor(host: SwarmTaskCoordinatorHost, watchdogOptions?: TaskWatchdogOptions) {
    this.host = host;
    this.taskWatchdogConfig = resolveTaskWatchdogConfig(watchdogOptions);
  }

  // ── Task Retry Timers & Watchdog Lifecycle ───────────────────────────────

  cancelPendingTaskRetriesForBot(botId: string): void {
    for (const [taskId, timer] of [...this.pendingTaskRetryTimers.entries()]) {
      const task = this.host.store.getSwarmTask(taskId);
      if (!task || task.assigneeBotId === botId) {
        clearTimeout(timer);
        this.pendingTaskRetryTimers.delete(taskId);
      }
    }
  }

  cancelPendingTaskRetriesForWorkspace(workspaceId: string): void {
    for (const [taskId, timer] of [...this.pendingTaskRetryTimers.entries()]) {
      const task = this.host.store.getSwarmTask(taskId);
      if (!task || task.workspaceId === workspaceId) {
        clearTimeout(timer);
        this.pendingTaskRetryTimers.delete(taskId);
      }
    }
  }

  clearAllPendingTaskRetries(): void {
    for (const timer of this.pendingTaskRetryTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingTaskRetryTimers.clear();
  }

  hasActiveChildTasks(task: SwarmTaskRecord): boolean {
    return this.host.store
      .listSwarmTasks({ workspaceId: task.workspaceId })
      .some(
        (t) =>
          t.parentTaskId === task.id &&
          (t.status === "pending" || t.status === "in_progress"),
      );
  }

  handleMailboxTurnClosedLoop(
    botId: string,
    unread: Array<{
      fromBotId: string;
      fromBotName: string;
      kind: MailboxMessageKind;
      subject: string;
      taskId?: string;
    }>,
    trackedTaskIds: string[],
    outcome: SwarmTurnSettlementSummary,
  ): void {
    if (outcome.outcome === "shutdown" || this.host.isShuttingDown() || this.host.isHubLocked()) {
      return;
    }

    let turnFailure: { reason: TaskInterruptionReason; retryable: boolean; detail: string } | null = null;
    if (outcome.outcome === "error") {
      const msg = outcome.errorMessage || "未知适配器异常";
      turnFailure = {
        reason: "adapter_error",
        retryable: isRetryableAdapterError(msg),
        detail: msg,
      };
    } else {
      const check = classifyUpstreamErrorText(outcome.finalText);
      if (check.isError) {
        turnFailure = {
          reason: "upstream_error_text",
          retryable: check.retryable,
          detail: check.summary,
        };
      }
    }

    const alertedSenders = new Set<string>();

    // 1. Closed-loop audit on every tracked delegated SwarmTask in this turn
    for (const taskId of trackedTaskIds) {
      const task = this.host.store.getSwarmTask(taskId);
      if (!task || task.assigneeBotId !== botId) continue;
      if (task.status !== "pending" && task.status !== "in_progress") continue;

      if (turnFailure) {
        if (
          turnFailure.retryable &&
          this.tryScheduleTaskAutoRetry(task, turnFailure.reason, turnFailure.detail)
        ) {
          continue;
        }
        const escalated = this.escalateTaskInterruption(task, turnFailure.reason, turnFailure.detail, {
          durationMs: outcome.durationMs,
          toolCount: outcome.toolCount,
        });
        if (escalated && task.creatorBotId !== "human") {
          alertedSenders.add(task.creatorBotId);
        }
        continue;
      }

      // Clean turn: guard against legitimate non-terminal pauses (replied to creator, delegated to child, etc.)
      if (outcome.sentMailRecipients.has(task.creatorBotId)) continue;
      if (outcome.delegatedParentTaskIds.has(task.id) || this.hasActiveChildTasks(task)) continue;
      if (outcome.sentMailTaskIds.has(task.id)) continue;
      if (this.host.hasPendingMailboxWake(botId) || this.host.store.countUnreadWakeupMailbox(botId) > 0) continue;

      const escalated = this.escalateTaskInterruption(
        task,
        "silent_exit",
        outcome.finalText || "(空回复)",
        {
          durationMs: outcome.durationMs,
          toolCount: outcome.toolCount,
        },
      );
      if (escalated && task.creatorBotId !== "human") {
        alertedSenders.add(task.creatorBotId);
      }
    }

    // 2. For taskless assign/ask mails that hit a hard/upstream error, notify sender once
    if (turnFailure) {
      const worker = this.host.store.getBot(botId);
      const workerName = worker?.name ?? botId;
      for (const mail of unread) {
        if (mail.taskId?.trim()) continue;
        if (mail.kind !== "assign" && mail.kind !== "ask") continue;
        if (mail.fromBotId === "human" || mail.fromBotId === "system:watchdog" || mail.fromBotId === botId) continue;
        if (alertedSenders.has(mail.fromBotId)) continue;
        const senderBot = this.host.store.getBot(mail.fromBotId);
        if (!senderBot || !senderBot.enabled) continue;
        alertedSenders.add(mail.fromBotId);
        try {
          this.host.sendMailboxMessage({
            fromBotId: "system:watchdog",
            to: senderBot.id,
            kind: "notice",
            subject: `[协作中断告警] ${workerName} 处理「${mail.subject.slice(0, 40)}」异常中断`,
            body: [
              `「${workerName}」（${botId}）处理你发送的信件「${mail.subject}」时发生异常中断：`,
              `- 归因: ${describeInterruptionReason(turnFailure.reason)} (${turnFailure.reason})`,
              `- 已运行耗时: ${Math.round(outcome.durationMs / 1000)}s · 工具数: ${outcome.toolCount}`,
              `- 错误摘要: ${turnFailure.detail.slice(0, 320)}`,
            ].join("\n"),
          });
        } catch (err) {
          this.host.logErr(`看门狗通知无单发件方失败: ${String(err)}`, { module: "watchdog", botId });
        }
      }
    }
  }

  emitTableLinkedTaskUpdated(
    workspaceId: string,
    tableRef?: TableRowRef | null,
  ): void {
    if (!tableRef?.tableId || !tableRef?.rowId) return;
    this.host.emitGlobalEvent({
      type: "table_updated",
      ts: this.host.now().toISOString(),
      workspaceId,
      tableId: tableRef.tableId,
      rowId: tableRef.rowId,
      reason: "row_updated",
    });
  }

  tryScheduleTaskAutoRetry(
    task: SwarmTaskRecord,
    reason: TaskInterruptionReason,
    detail: string,
  ): boolean {
    if (this.host.isShuttingDown() || this.host.isHubLocked()) return false;
    const currentRetries = task.autoRetryCount ?? 0;
    if (currentRetries >= this.taskWatchdogConfig.maxAutoRetries) return false;
    if (this.pendingTaskRetryTimers.has(task.id)) return true;

    const assignee = this.host.store.getBot(task.assigneeBotId);
    if (!assignee || !assignee.enabled) return false;

    const nextAttempt = currentRetries + 1;
    const retryUpdated = this.host.store.updateSwarmTask(
      task.id,
      {
        autoRetryCount: nextAttempt,
        lastFailureReason: reason,
        lastFailureMessage: detail,
      },
      task.workspaceId,
    );
    this.emitTableLinkedTaskUpdated(retryUpdated.workspaceId, retryUpdated.tableRef);

    this.host.logInfo(
      `任务 ${task.id} 命中可重试瞬断 (${reason})，将在 ${this.taskWatchdogConfig.retryDelayMs}ms 后自动续跑 (${nextAttempt}/${this.taskWatchdogConfig.maxAutoRetries})`,
      { module: "watchdog", workspaceId: task.workspaceId, botId: task.assigneeBotId, taskId: task.id },
    );

    const timer = setTimeout(() => {
      this.pendingTaskRetryTimers.delete(task.id);
      if (this.host.isShuttingDown() || this.host.isHubLocked()) return;

      const latestTask = this.host.store.getSwarmTask(task.id);
      if (!latestTask || (latestTask.status !== "pending" && latestTask.status !== "in_progress")) return;
      const latestAssignee = this.host.store.getBot(latestTask.assigneeBotId);
      if (!latestAssignee || !latestAssignee.enabled) return;
      if (this.host.hasActiveTurn(latestAssignee.id)) return;

      try {
        const retryPrompt = buildTaskAutoRetryPrompt({
          task: latestTask,
          reason,
          detail,
          attempt: nextAttempt,
          maxRetries: this.taskWatchdogConfig.maxAutoRetries,
        });
        this.host.sendMailboxMessage({
          fromBotId: "system:watchdog",
          to: latestAssignee.id,
          kind: "assign",
          subject: `[自动续跑 ${nextAttempt}/${this.taskWatchdogConfig.maxAutoRetries}] ${latestTask.title}`,
          body: retryPrompt,
          taskId: latestTask.id,
          guidedDirs: latestTask.guidedDirs,
        });
      } catch (err) {
        this.host.logErr(`任务 ${latestTask.id} 自动续跑投递失败，转为立即告警: ${String(err)}`, {
          module: "watchdog",
          workspaceId: latestTask.workspaceId,
          taskId: latestTask.id,
        });
        this.escalateTaskInterruption(latestTask, reason, detail);
      }
    }, this.taskWatchdogConfig.retryDelayMs);

    if (typeof timer.unref === "function") timer.unref();
    this.pendingTaskRetryTimers.set(task.id, timer);
    return true;
  }

  escalateTaskInterruption(
    task: SwarmTaskRecord,
    reason: TaskInterruptionReason,
    detail: string,
    stats?: { durationMs?: number; toolCount?: number },
  ): boolean {
    if (this.host.isShuttingDown() || this.host.isHubLocked()) return false;

    const nowMs = this.host.now().getTime();
    if (shouldSuppressWatchdogAlert(task, reason, nowMs, this.taskWatchdogConfig.alertCooldownMs)) {
      return false;
    }

    const nowIso = new Date(nowMs).toISOString();
    const updatedTask = this.host.store.updateSwarmTask(
      task.id,
      {
        lastFailureReason: reason,
        lastFailureMessage: detail,
        lastAlertedAt: nowIso,
        lastAlertReason: reason,
      },
      task.workspaceId,
    );
    this.emitTableLinkedTaskUpdated(updatedTask.workspaceId, updatedTask.tableRef);

    const autoRetryCount = updatedTask.autoRetryCount ?? 0;
    const alertBody = buildTaskInterruptionAlertBody({
      task: updatedTask,
      reason,
      detail,
      durationMs: stats?.durationMs,
      toolCount: stats?.toolCount,
      autoRetryCount,
      maxAutoRetries: this.taskWatchdogConfig.maxAutoRetries,
    });
    const subject = `[任务中断告警] ${updatedTask.assigneeBotName} · ${updatedTask.title}`.slice(0, 120);

    let creatorNotifiedAndWoken = false;
    let creatorBot: BotRecord | null = null;
    if (updatedTask.creatorBotId !== "human" && updatedTask.creatorBotId !== updatedTask.assigneeBotId) {
      creatorBot = this.host.store.getBot(updatedTask.creatorBotId);
      if (creatorBot && creatorBot.enabled) {
        try {
          const mailRes = this.host.sendMailboxMessage({
            fromBotId: "system:watchdog",
            to: creatorBot.id,
            kind: "notice",
            subject,
            body: alertBody,
            taskId: updatedTask.id,
          });
          creatorNotifiedAndWoken = mailRes.autoWakeScheduled;
        } catch (err) {
          this.host.logErr(`看门狗唤醒派单方 ${creatorBot.id} 失败: ${String(err)}`, {
            module: "watchdog",
            workspaceId: updatedTask.workspaceId,
            taskId: updatedTask.id,
          });
        }
      }
    }

    // L0 Action Queue fallback: whenever human dispatched, creator unavailable/not woken, or retry already exhausted
    const needsHumanFallback =
      updatedTask.creatorBotId === "human" ||
      !creatorNotifiedAndWoken ||
      autoRetryCount >= this.taskWatchdogConfig.maxAutoRetries;

    if (needsHumanFallback) {
      const workspaceLeader = this.host.store
        .listBots(updatedTask.workspaceId)
        .find((b) => b.enabled && b.tier === "leader");
      const replyTarget =
        (creatorBot && creatorBot.enabled ? creatorBot : null) ??
        workspaceLeader ??
        null;
      try {
        this.host.actions.pushAction({
          workspaceId: updatedTask.workspaceId,
          category: "decision",
          fromBotId: replyTarget ? replyTarget.id : "human",
          fromBotName: replyTarget ? `${replyTarget.name} · 系统看门狗` : "系统看门狗",
          fromTier: replyTarget ? replyTarget.tier : "human",
          subject,
          body: alertBody,
          taskId: updatedTask.id,
          ...(updatedTask.tableRef ? { tableRef: updatedTask.tableRef } : {}),
          quickReplies: ["续派原人", "改派其他员工", "暂缓处理"],
        });
      } catch (err) {
        this.host.logErr(`看门狗写入待我处理告警失败: ${String(err)}`, {
          module: "watchdog",
          workspaceId: updatedTask.workspaceId,
          taskId: updatedTask.id,
        });
      }
    }

    this.host.logInfo(`已触发任务中断告警 (${reason})`, {
      module: "watchdog",
      workspaceId: updatedTask.workspaceId,
      taskId: updatedTask.id,
      assigneeBotId: updatedTask.assigneeBotId,
      creatorNotifiedAndWoken,
      needsHumanFallback,
    });
    return true;
  }

  /**
   * Returns true if `botId` has at least one unread non-passive mailbox message
   * that is still within the anti-ping-pong hop budget (i.e. eligible to auto-wake).
   */
  hasEligibleUnreadWakeupMail(botId: string): boolean {
    if (!this.host.store.getBot(botId)) return false;
    const unreadWakeups = this.host.store.listMailboxMessages(botId, {
      status: "unread",
      deliveryMode: "wakeup",
      limit: 200,
    });
    if (unreadWakeups.length === 0) return false;
    for (const msg of unreadWakeups) {
      if ((msg.hopCount || 1) > this.host.maxAutoWakeHops) continue;
      if (msg.taskId?.trim()) {
        const task = this.host.store.getSwarmTask(msg.taskId.trim());
        if (task && (task.wakeHopsUsed ?? 0) > this.host.maxAutoWakeHops * 2) continue;
      }
      return true;
    }
    return false;
  }

  /**
   * Periodic maintenance sweep (invoked by `timers.onTickMaintenance`) catching:
   *   0. Stranded eligible unread wakeup mails left while a Bot was paused or Hub was locked
   *   1. Long-running stalled active turns (zero streaming/tool activity >= stallThresholdMs)
   *   2. Orphaned idle tasks (including hop-budget-blocked unread mails that can no longer auto-wake)
   */
  runTaskWatchdogSweep(): number {
    if (this.host.isShuttingDown() || this.host.isHubLocked()) return 0;

    // 0. Compensate stranded eligible unread wakeup mails for enabled idle bots
    for (const bot of this.host.store.listBots()) {
      if (!bot.enabled) continue;
      if (this.host.isSlotBusyForWatchdog(bot.id)) continue;
      if (this.host.hasPendingMailboxWake(bot.id)) continue;
      if (this.host.hasActiveMailboxWaiter(bot.id)) continue;
      if (this.hasEligibleUnreadWakeupMail(bot.id)) {
        this.host.logInfo("检测到 Bot 存在未超跳数预算的滞留未读唤醒邮件，已自动补偿触发唤醒", {
          module: "watchdog",
          botId: bot.id,
        });
        this.host.scheduleMailboxWakeup(bot.id);
      }
    }

    const nowMs = this.host.now().getTime();
    const openTasks = this.host.store
      .listSwarmTasks()
      .filter((t) => t.status === "pending" || t.status === "in_progress");

    let alertsEmitted = 0;
    for (const task of openTasks) {
      if (this.pendingTaskRetryTimers.has(task.id)) continue;

      const activeTurnInfo = this.host.getActiveTurnInfo(task.assigneeBotId);

      // Case A: Assignee is actively running this task, check for prolonged silence/stall
      if (activeTurnInfo && activeTurnInfo.activeTurns > 0 && activeTurnInfo.trackedTaskIds.has(task.id)) {
        const silentMs = nowMs - activeTurnInfo.lastActivityAt;
        if (silentMs >= this.taskWatchdogConfig.stallThresholdMs) {
          const alerted = this.escalateTaskInterruption(
            task,
            "turn_stalled",
            `已连续 ${Math.round(silentMs / 60_000)} 分钟无流式输出或工具调用进展`,
            {
              durationMs: nowMs - activeTurnInfo.startedAt,
              toolCount: activeTurnInfo.toolCount,
            },
          );
          if (alerted) alertsEmitted++;
        }
        continue;
      }

      // Case B: Assignee is idle (activeTurns === 0)
      if (this.host.hasActiveTurn(task.assigneeBotId)) continue;
      if (this.host.hasPendingMailboxWake(task.assigneeBotId)) continue;
      // Only suppress escalation if an unread wakeup mail is still eligible to auto-wake;
      // unread mails that exceeded hop budget will never auto-wake and must NOT mask stalled tasks.
      if (this.hasEligibleUnreadWakeupMail(task.assigneeBotId)) continue;
      if (this.hasActiveChildTasks(task)) continue;

      const assignee = this.host.store.getBot(task.assigneeBotId);
      if (!assignee || !assignee.enabled) {
        const alerted = this.escalateTaskInterruption(
          task,
          "bot_paused",
          assignee ? `执行人「${assignee.name}」当前处于暂停状态` : `执行人 Bot (${task.assigneeBotId}) 已被删除`,
        );
        if (alerted) alertsEmitted++;
        continue;
      }

      const updatedMs = Date.parse(task.updatedAt);
      if (!Number.isNaN(updatedMs) && nowMs - updatedMs >= this.taskWatchdogConfig.orphanGraceMs) {
        const hasHopBlockedUnread = this.host.store.countUnreadWakeupMailbox(task.assigneeBotId) > 0;
        const detail = hasHopBlockedUnread
          ? `任务已保持 ${task.status} 超过 ${Math.round((nowMs - updatedMs) / 60_000)} 分钟且执行人处于空闲（且存在因超出防乒乓跳数预算而暂停自动唤醒的未读邮件）`
          : `任务已保持 ${task.status} 超过 ${Math.round((nowMs - updatedMs) / 60_000)} 分钟且执行人处于空闲（可能因 Hub 重启或会话中断遗留）`;
        const alerted = this.escalateTaskInterruption(task, "orphaned_idle", detail);
        if (alerted) alertsEmitted++;
      }
    }

    return alertsEmitted;
  }

  // ── Swarm Task Creation & Worktree Isolation Orchestration ───────────────

  createTeamTask(
    callerBotId: string,
    input: CreateTeamTaskInput,
  ): { task: SwarmTaskRecord; mailResult?: SwarmMailboxSendResult } {
    if (this.host.isHubLocked()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止派发蜂群任务");
    }

    let creatorName = "管理员";
    let callerWorkspaceId = input.workspaceId?.trim() || undefined;
    let callerBot: BotRecord | null = null;
    if (callerBotId !== "human") {
      callerBot = this.host.store.getBot(callerBotId);
      if (!callerBot) throw AppError.notFound("BOT_NOT_FOUND", `发起方 Bot 不存在: ${callerBotId}`);
      if (callerBot.tier === "worker") {
        throw AppError.forbidden(
          "专职员工（worker）不能向下创建派单任务，请通过 send_message 向直属负责人请求协调",
        );
      }
      callerWorkspaceId = callerBot.workspaceId;
      creatorName = callerBot.name;
    }

    const assignee = callerWorkspaceId
      ? this.host.resolveBotInWorkspaceOrThrow(input.assignee, callerWorkspaceId, "任务接收方 Bot")
      : this.host.store.findBotByIdOrName(input.assignee);
    if (!assignee) {
      throw AppError.notFound("BOT_NOT_FOUND", `未找到任务接收方 Bot: ${input.assignee}`);
    }
    if (callerBot && callerBot.tier === "lead" && assignee.id !== callerBot.id && assignee.reportsTo !== callerBot.id) {
      throw AppError.forbidden(
        `负责人「${callerBot.name}」仅可向本组直属员工派单（目标「${assignee.name}」不在你的汇报线下，请发信联系对方负责人或上报领导人）`,
      );
    }
    if (
      callerBot &&
      callerBot.tier === "leader" &&
      !isBotInLeaderScopeOrUnassigned(this.host.store, callerBot.workspaceId, callerBot.id, assignee.id)
    ) {
      throw AppError.forbidden(
        `目标「${assignee.name}」归属其他 L1 部门，请通过 send_message 或 # 项目大群 联系对方 L1 协作`,
      );
    }

    let validatedTableRef: TableRowRef | undefined;
    if (input.tableRef) {
      const { row } = this.host.tables.getRow(
        assignee.workspaceId,
        input.tableRef.tableId,
        input.tableRef.rowId,
      );
      validatedTableRef = {
        tableId: row.tableId,
        rowId: row.id,
        code: row.code,
      };
    }

    const blockedBy = [...new Set((input.blockedBy ?? []).map((id) => id.trim()).filter(Boolean))];
    const hasIncompleteDeps =
      blockedBy.length > 0 &&
      blockedBy.some((depId) => {
        const dep = this.host.store.getSwarmTask(depId, assignee.workspaceId);
        return !dep || dep.status !== "completed";
      });

    const guidedDirs = (input.guidedDirs ?? []).map((d) => d.trim()).filter(Boolean);
    const task = this.host.store.createSwarmTask({
      workspaceId: assignee.workspaceId,
      title: input.title,
      description: input.description,
      acceptance: input.acceptance,
      ...(validatedTableRef ? { tableRef: validatedTableRef } : {}),
      creatorBotId: callerBotId,
      creatorBotName: creatorName,
      assigneeBotId: assignee.id,
      assigneeBotName: assignee.name,
      parentTaskId: input.parentTaskId,
      ...(blockedBy.length > 0 ? { blockedBy } : {}),
      initialStatus: hasIncompleteDeps ? "blocked" : "pending",
      guidedDirs,
    });
    this.emitTableLinkedTaskUpdated(task.workspaceId, task.tableRef);

    if (callerBotId !== "human" && input.parentTaskId?.trim()) {
      this.host.recordDelegatedParentTask(callerBotId, input.parentTaskId.trim());
    }

    let mailResult: SwarmMailboxSendResult | undefined;
    if (!hasIncompleteDeps && input.notifyAssignee !== false && assignee.id !== callerBotId) {
      const bodyLines = [
        `任务单 ID: ${task.id}`,
        `任务标题: ${task.title}`,
        ...(task.description ? [`任务说明:\n${task.description}`] : []),
        ...(task.acceptance ? [`验收标准:\n${task.acceptance}`] : []),
      ];
      mailResult = this.host.sendMailboxMessage({
        fromBotId: callerBotId,
        to: assignee.id,
        kind: "assign",
        subject: `[任务派单 ${task.id}] ${task.title}`,
        body: bodyLines.join("\n\n"),
        taskId: task.id,
        guidedDirs,
      });
    }

    return { task, ...(mailResult ? { mailResult } : {}) };
  }

  async createTeamTaskAsync(
    callerBotId: string,
    input: CreateTeamTaskInput,
  ): Promise<{ task: SwarmTaskRecord; mailResult?: SwarmMailboxSendResult }> {
    if (input.isolation !== "worktree") {
      return this.createTeamTask(callerBotId, input);
    }

    if (this.host.isHubLocked()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止派发蜂群任务");
    }

    let creatorName = "管理员";
    let callerWorkspaceId = input.workspaceId?.trim() || undefined;
    let callerBot: BotRecord | null = null;
    if (callerBotId !== "human") {
      callerBot = this.host.store.getBot(callerBotId);
      if (!callerBot) throw AppError.notFound("BOT_NOT_FOUND", `发起方 Bot 不存在: ${callerBotId}`);
      if (callerBot.tier === "worker") {
        throw AppError.forbidden(
          "专职员工（worker）不能向下创建派单任务，请通过 send_message 向直属负责人请求协调",
        );
      }
      callerWorkspaceId = callerBot.workspaceId;
      creatorName = callerBot.name;
    }

    const assignee = callerWorkspaceId
      ? this.host.resolveBotInWorkspaceOrThrow(input.assignee, callerWorkspaceId, "任务接收方 Bot")
      : this.host.store.findBotByIdOrName(input.assignee);
    if (!assignee) {
      throw AppError.notFound("BOT_NOT_FOUND", `未找到任务接收方 Bot: ${input.assignee}`);
    }
    if (callerBot && callerBot.tier === "lead" && assignee.id !== callerBot.id && assignee.reportsTo !== callerBot.id) {
      throw AppError.forbidden(
        `负责人「${callerBot.name}」仅可向本组直属员工派单（目标「${assignee.name}」不在你的汇报线下，请发信联系对方负责人或上报领导人）`,
      );
    }
    if (
      callerBot &&
      callerBot.tier === "leader" &&
      !isBotInLeaderScopeOrUnassigned(this.host.store, callerBot.workspaceId, callerBot.id, assignee.id)
    ) {
      throw AppError.forbidden(
        `目标「${assignee.name}」归属其他 L1 部门，请通过 send_message 或 # 项目大群 联系对方 L1 协作`,
      );
    }

    let validatedTableRef: TableRowRef | undefined;
    if (input.tableRef) {
      const { row } = this.host.tables.getRow(
        assignee.workspaceId,
        input.tableRef.tableId,
        input.tableRef.rowId,
      );
      validatedTableRef = {
        tableId: row.tableId,
        rowId: row.id,
        code: row.code,
      };
    }

    const blockedBy = [...new Set((input.blockedBy ?? []).map((id) => id.trim()).filter(Boolean))];
    const hasIncompleteDeps =
      blockedBy.length > 0 &&
      blockedBy.some((depId) => {
        const dep = this.host.store.getSwarmTask(depId, assignee.workspaceId);
        return !dep || dep.status !== "completed";
      });

    const rawGuidedDirs = (input.guidedDirs ?? []).map((d) => d.trim()).filter(Boolean);
    const taskId = `task-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;

    let worktreeRecord: SwarmTaskWorktreeRecord | undefined;
    let effectiveGuidedDirs = rawGuidedDirs;
    let edgeSuggestedBranch: string | undefined;

    if (assignee.executionHost?.kind === "edge") {
      edgeSuggestedBranch = normalizeEdgePushBranch(
        input.branchName?.trim() || taskId,
        assignee.executionHost.remoteBotId,
      );
    } else {
      let localRepoCandidate: string | undefined;
      let repoName: string | undefined;
      let defaultBaseBranch = input.baseBranch?.trim() || undefined;

      try {
        const source = await this.host.resolveWorkspaceGitSource(assignee.workspaceId, {
          branch: defaultBaseBranch,
        });
        if (source.mode === "internal") {
          repoName = source.repoName;
          if (source.localDir) {
            localRepoCandidate = source.localDir;
          }
          if (!defaultBaseBranch && source.defaultBranch) {
            defaultBaseBranch = source.defaultBranch;
          }
        }
      } catch {
        // Fallback to assignee / guidedDirs git top-level below
      }

      if (!localRepoCandidate) {
        const fallbackDirs = [
          ...rawGuidedDirs,
          ...this.host.store.getSelectedDirs(assignee.id),
          ...(assignee.frameworkConfig.workingDir ? [assignee.frameworkConfig.workingDir] : []),
        ];
        for (const dir of fallbackDirs) {
          const top = await resolveGitTopLevel(dir);
          if (top) {
            localRepoCandidate = top;
            break;
          }
        }
      }

      if (!localRepoCandidate) {
        throw AppError.badRequest(
          "当前项目未定位到有效的本机 Git 仓库目录，无法以 worktree 隔离模式创建任务",
          "VALIDATION_ERROR",
          { field: "isolation" },
        );
      }

      worktreeRecord = await createLocalTaskWorktree({
        hubDir: this.host.store.hubDir,
        workspaceId: assignee.workspaceId,
        repoRoot: localRepoCandidate,
        repoName,
        taskId,
        assigneeBotId: assignee.id,
        branchName: input.branchName,
        baseBranch: defaultBaseBranch,
      });

      const realRepoRoot = (() => {
        try {
          return fs.realpathSync(path.resolve(worktreeRecord.repoRoot));
        } catch {
          return path.resolve(worktreeRecord.repoRoot);
        }
      })();
      const isInsideSharedRepo = (dir: string): boolean => {
        let resolved: string;
        try {
          resolved = fs.realpathSync(path.resolve(dir));
        } catch {
          resolved = path.resolve(dir);
        }
        return resolved === realRepoRoot || resolved.startsWith(`${realRepoRoot}${path.sep}`);
      };
      const nonSharedDirs = rawGuidedDirs.filter(
        (d) =>
          !isInsideSharedRepo(d) &&
          path.resolve(d) !== path.resolve(worktreeRecord!.worktreePath),
      );
      effectiveGuidedDirs = [worktreeRecord.worktreePath, ...nonSharedDirs];
    }

    let task: SwarmTaskRecord;
    try {
      task = this.host.store.createSwarmTask({
        id: taskId,
        workspaceId: assignee.workspaceId,
        title: input.title,
        description: input.description,
        acceptance: input.acceptance,
        ...(validatedTableRef ? { tableRef: validatedTableRef } : {}),
        creatorBotId: callerBotId,
        creatorBotName: creatorName,
        assigneeBotId: assignee.id,
        assigneeBotName: assignee.name,
        parentTaskId: input.parentTaskId,
        ...(blockedBy.length > 0 ? { blockedBy } : {}),
        initialStatus: hasIncompleteDeps ? "blocked" : "pending",
        guidedDirs: effectiveGuidedDirs,
        ...(worktreeRecord ? { worktree: worktreeRecord } : {}),
      });
    } catch (err) {
      if (worktreeRecord) {
        await cleanupLocalTaskWorktree({
          hubDir: this.host.store.hubDir,
          workspaceId: assignee.workspaceId,
          worktree: worktreeRecord,
          force: true,
          deleteLocalBranch: true,
        }).catch(() => {});
      }
      throw err;
    }
    this.emitTableLinkedTaskUpdated(task.workspaceId, task.tableRef);

    if (callerBotId !== "human" && input.parentTaskId?.trim()) {
      this.host.recordDelegatedParentTask(callerBotId, input.parentTaskId.trim());
    }

    let mailResult: SwarmMailboxSendResult | undefined;
    if (!hasIncompleteDeps && input.notifyAssignee !== false && assignee.id !== callerBotId) {
      const isolationGuidance = worktreeRecord
        ? [
            "【隔离 Worktree 开发规范】",
            `- 专属工作树路径: ${worktreeRecord.worktreePath}（严禁修改共享主仓 ${worktreeRecord.repoRoot}）`,
            `- 隔离分支: ${worktreeRecord.branch}（基线 ${worktreeRecord.baseBranch}@${worktreeRecord.baseCommit.slice(0, 8)}）`,
            `- 完工提审步骤: 在专属工作树完成验证后，调用 push_workspace_branch({ taskId: "${task.id}", commitMessage: "..." }) 推送分支至中心内部裸仓，随后调用 update_task_status({ taskId: "${task.id}", status: "review", resultSummary: "..." }) 并通过 send_message 向派单人汇报分支与验证结论。`,
          ].join("\n")
        : edgeSuggestedBranch
          ? [
              "【边缘分支隔离建议】",
              `- 建议任务分支: ${edgeSuggestedBranch}`,
              `- 同步与提审步骤: 先调用 sync_workspace_repo({ checkoutBranch: "${edgeSuggestedBranch}" }) 切出隔离分支开发，完工后调用 push_workspace_branch({ branch: "${edgeSuggestedBranch}", commitMessage: "..." }) 推送至中心内部裸仓并提审。`,
            ].join("\n")
          : "";

      const bodyLines = [
        `任务单 ID: ${task.id}`,
        `任务标题: ${task.title}`,
        ...(isolationGuidance ? [isolationGuidance] : []),
        ...(task.description ? [`任务说明:\n${task.description}`] : []),
        ...(task.acceptance ? [`验收标准:\n${task.acceptance}`] : []),
      ];
      mailResult = this.host.sendMailboxMessage({
        fromBotId: callerBotId,
        to: assignee.id,
        kind: "assign",
        subject: `[任务派单 ${task.id}] ${task.title}`,
        body: bodyLines.join("\n\n"),
        taskId: task.id,
        guidedDirs: effectiveGuidedDirs,
      });
    }

    return { task, ...(mailResult ? { mailResult } : {}) };
  }

  async listGitWorktrees(
    workspaceId?: string,
  ): Promise<{ workspaceId: string; worktrees: GitWorktreeView[] }> {
    const targetWsId = workspaceId?.trim() || this.host.store.defaultWorkspaceId();
    this.host.store.resolveWorkspaceOrThrow(targetWsId);
    const tasks = this.host.store.listSwarmTasks({ workspaceId: targetWsId });
    const withWorktree = tasks.filter((t) => Boolean(t.worktree));

    const views = await Promise.all(
      withWorktree.map(async (task): Promise<GitWorktreeView> => {
        const wt = task.worktree!;
        const status = await inspectLocalWorktreeStatus(wt);
        return {
          taskId: task.id,
          title: task.title,
          taskStatus: task.status,
          assigneeBotId: task.assigneeBotId,
          assigneeBotName: task.assigneeBotName,
          repoName: wt.repoName,
          branch: wt.branch,
          baseBranch: wt.baseBranch,
          baseCommit: wt.baseCommit,
          ...(wt.pushedCommit ? { pushedCommit: wt.pushedCommit } : {}),
          ...(wt.mergedCommit ? { mergedCommit: wt.mergedCommit } : {}),
          status: wt.status,
          worktreePath: wt.worktreePath,
          exists: status.exists,
          dirtyCount: status.dirtyCount,
          aheadCount: status.aheadCount,
          createdAt: wt.createdAt,
          ...(wt.pushedAt ? { pushedAt: wt.pushedAt } : {}),
          ...(wt.cleanedAt ? { cleanedAt: wt.cleanedAt } : {}),
        };
      }),
    );

    return { workspaceId: targetWsId, worktrees: views };
  }

  async cleanupTaskWorktree(
    taskId: string,
    opts?: { force?: boolean; deleteLocalBranch?: boolean; acceptedHeadCommit?: string },
  ): Promise<{ cleaned: true; taskId: string; branch: string; deletedLocalBranch: boolean }> {
    const task = this.host.store.getSwarmTask(taskId);
    if (!task) {
      throw AppError.notFound("TASK_NOT_FOUND", `蜂群任务不存在: ${taskId}`);
    }
    if (!task.worktree) {
      throw AppError.badRequest(`任务 ${task.id} 未关联本机隔离 worktree`, "VALIDATION_ERROR", {
        field: "taskId",
      });
    }

    const res = await cleanupLocalTaskWorktree({
      hubDir: this.host.store.hubDir,
      workspaceId: task.workspaceId,
      worktree: task.worktree,
      gitRepos: this.host.gitRepos,
      force: opts?.force,
      deleteLocalBranch: opts?.deleteLocalBranch,
      isBotBusy: () => this.host.hasActiveTurn(task.assigneeBotId),
      acceptedHeadCommit: opts?.acceptedHeadCommit,
    });

    const cleanedTask = this.host.store.updateSwarmTask(
      task.id,
      {
        worktree: {
          ...task.worktree,
          status: "cleaned",
          cleanedAt: new Date().toISOString(),
        },
      },
      task.workspaceId,
    );
    this.emitTableLinkedTaskUpdated(cleanedTask.workspaceId, cleanedTask.tableRef);

    return {
      cleaned: true,
      taskId: task.id,
      branch: task.worktree.branch,
      deletedLocalBranch: res.deletedLocalBranch,
    };
  }

  reconcileCompletedMissingWorktrees(
    workspaceId: string,
    onlyTaskId?: string,
  ): SwarmTaskRecord | null {
    const tasks = onlyTaskId
      ? [this.host.store.getSwarmTask(onlyTaskId, workspaceId)].filter(
          (t): t is SwarmTaskRecord => Boolean(t),
        )
      : this.host.store.listSwarmTasks({ workspaceId });
    let lastUpdated: SwarmTaskRecord | null = null;
    for (const task of tasks) {
      if (task.status !== "completed" || task.worktree?.status !== "active") continue;
      if (fs.existsSync(task.worktree.worktreePath)) continue;
      lastUpdated = this.host.store.updateSwarmTask(
        task.id,
        {
          worktree: {
            ...task.worktree,
            status: "cleaned",
            cleanedAt: this.host.now().toISOString(),
          },
        },
        task.workspaceId,
      );
      this.emitTableLinkedTaskUpdated(lastUpdated.workspaceId, lastUpdated.tableRef);
      this.host.logInfo(`任务已完工且隔离工作树目录已移除，已自动对账标为 cleaned`, {
        module: "git-worktree",
        taskId: task.id,
        branch: task.worktree.branch,
      });
    }
    return lastUpdated;
  }

  async reconcileWorktreesAfterMerge(input: {
    workspaceId: string;
    repoName: string;
    sourceBranch: string;
    sourceCommit: string;
    mergedCommit: string;
  }): Promise<{
    cleanedWorktreeTaskIds: string[];
    worktreeCleanupWarnings: InternalGitWorktreeCleanupWarning[];
  }> {
    const cleanedWorktreeTaskIds: string[] = [];
    const worktreeCleanupWarnings: InternalGitWorktreeCleanupWarning[] = [];

    const tasks = this.host.store.listSwarmTasks({ workspaceId: input.workspaceId });
    const matching = tasks.filter(
      (t) =>
        t.worktree?.status === "active" &&
        t.worktree.branch === input.sourceBranch &&
        (!t.worktree.repoName || t.worktree.repoName === input.repoName),
    );

    for (const task of matching) {
      const wt = task.worktree!;
      const mergedTask = this.host.store.updateSwarmTask(
        task.id,
        {
          worktree: {
            ...wt,
            status: "merged",
            mergedCommit: input.mergedCommit,
          },
        },
        task.workspaceId,
      );
      this.emitTableLinkedTaskUpdated(mergedTask.workspaceId, mergedTask.tableRef);

      try {
        await this.cleanupTaskWorktree(task.id, {
          force: false,
          deleteLocalBranch: true,
          acceptedHeadCommit: input.sourceCommit,
        });
        cleanedWorktreeTaskIds.push(task.id);
      } catch (err) {
        worktreeCleanupWarnings.push({
          taskId: task.id,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return { cleanedWorktreeTaskIds, worktreeCleanupWarnings };
  }

  async pushLocalWorktreeBranchForBot(
    botId: string,
    opts?: { taskId?: string; commitMessage?: string },
  ): Promise<PushLocalTaskWorktreeResult> {
    const self = this.host.store.getBot(botId);
    if (!self) {
      throw AppError.notFound("BOT_NOT_FOUND", `员工 Bot 不存在: ${botId}`);
    }

    let task: SwarmTaskRecord | null = null;
    if (opts?.taskId?.trim()) {
      task = this.host.store.getSwarmTask(opts.taskId.trim(), self.workspaceId);
      if (!task) {
        throw AppError.notFound("TASK_NOT_FOUND", `任务不存在: ${opts.taskId.trim()}`);
      }
      if (task.assigneeBotId !== botId) {
        throw AppError.forbidden(
          `越权操作：任务 ${task.id} 归属于「${task.assigneeBotName}」，仅执行人本人可推送该隔离 worktree`,
        );
      }
      if (!task.worktree || task.worktree.status !== "active") {
        throw AppError.badRequest(
          `任务 ${task.id} 当前不存在活跃的本机隔离 worktree（状态: ${task.worktree?.status ?? "无"}）`,
          "VALIDATION_ERROR",
          { field: "taskId" },
        );
      }
    } else {
      const candidates = this.host.store
        .listSwarmTasks({ workspaceId: self.workspaceId, assigneeBotId: botId })
        .filter((t) => t.worktree?.status === "active");
      if (candidates.length === 0) {
        throw AppError.forbidden(
          "当前本机员工没有活跃的隔离 worktree 任务，无法调用 push_workspace_branch",
        );
      }
      if (candidates.length > 1) {
        const listText = candidates
          .map((c) => `${c.id} (${c.worktree?.branch ?? "unknown"})`)
          .join("、");
        throw AppError.badRequest(
          `当前员工同时拥有 ${candidates.length} 个活跃隔离 worktree 任务，请显式传入 taskId：${listText}`,
          "VALIDATION_ERROR",
          { field: "taskId", candidateTaskIds: candidates.map((c) => c.id) },
        );
      }
      task = candidates[0]!;
    }

    const result = await pushLocalTaskWorktree({
      hubDir: this.host.store.hubDir,
      workspaceId: task.workspaceId,
      taskId: task.id,
      taskTitle: task.title,
      worktree: task.worktree!,
      gitRepos: this.host.gitRepos,
      commitMessage: opts?.commitMessage,
    });

    if (result.pushed && result.commitHash) {
      const pushedTask = this.host.store.updateSwarmTask(
        task.id,
        {
          worktree: {
            ...task.worktree!,
            pushedCommit: result.commitHash,
            pushedAt: new Date().toISOString(),
          },
        },
        task.workspaceId,
      );
      this.emitTableLinkedTaskUpdated(pushedTask.workspaceId, pushedTask.tableRef);
    }

    return result;
  }

  // ── Task Status Updates & P1 DAG Auto-Unlock ─────────────────────────────

  updateTeamTask(
    taskId: string,
    patch: {
      status?: SwarmTaskStatus;
      resultSummary?: string;
      acceptance?: string;
      blockedBy?: string[];
      guidedDirs?: string[];
    },
    workspaceId?: string,
    callerBotId?: string,
  ): SwarmTaskRecord {
    const cleanCallerId = callerBotId?.trim();
    const explicitWorkspaceId = workspaceId?.trim() || undefined;
    let effectiveWorkspaceId = explicitWorkspaceId;

    if (cleanCallerId && cleanCallerId !== "human") {
      const caller = this.host.store.getBot(cleanCallerId);
      if (!caller) {
        throw AppError.notFound("BOT_NOT_FOUND", `发起方 Bot 不存在: ${cleanCallerId}`);
      }
      if (explicitWorkspaceId && explicitWorkspaceId !== caller.workspaceId) {
        throw AppError.forbidden("无权跨项目修改其他工作区的任务状态");
      }
      effectiveWorkspaceId = caller.workspaceId;
      const existingTask = this.host.store.getSwarmTask(taskId);
      if (existingTask) {
        if (existingTask.workspaceId !== caller.workspaceId) {
          throw AppError.forbidden("无权跨项目修改其他工作区的任务状态");
        }
        const isDirectParticipant =
          existingTask.assigneeBotId === caller.id || existingTask.creatorBotId === caller.id;
        let allowed = isDirectParticipant;
        if (!allowed && caller.tier === "leader") {
          const assigneeInScope = isBotInLeaderScopeOrUnassigned(
            this.host.store,
            existingTask.workspaceId,
            caller.id,
            existingTask.assigneeBotId,
          );
          const creatorIsBot =
            existingTask.creatorBotId !== "human" &&
            existingTask.creatorBotId !== "system" &&
            Boolean(this.host.store.getBot(existingTask.creatorBotId));
          const creatorInScope =
            creatorIsBot &&
            isBotInLeaderScopeOrUnassigned(
              this.host.store,
              existingTask.workspaceId,
              caller.id,
              existingTask.creatorBotId,
            );
          allowed = assigneeInScope || creatorInScope;
        } else if (!allowed && caller.tier === "lead") {
          const assigneeBot = this.host.store.getBot(existingTask.assigneeBotId);
          allowed = Boolean(assigneeBot && assigneeBot.reportsTo === caller.id);
        }
        if (!allowed) {
          throw AppError.forbidden("无权修改其他部门的任务状态");
        }
      }
    }

    let updated = this.host.store.updateSwarmTask(taskId, patch, effectiveWorkspaceId);

    // Self-heal stale active worktree metadata when a completed task's directory was already removed via CLI.
    let emittedByReconcile = false;
    if (updated.status === "completed" && updated.worktree?.status === "active") {
      const reconciled = this.reconcileCompletedMissingWorktrees(updated.workspaceId, updated.id);
      if (reconciled) {
        updated = reconciled;
        emittedByReconcile = true;
      }
    }
    if (!emittedByReconcile) {
      this.emitTableLinkedTaskUpdated(updated.workspaceId, updated.tableRef);
    }

    // P1 DAG auto-unlock: when a task becomes completed, scan blocked downstream tasks in the same workspace.
    if (updated.status === "completed") {
      const wsTasks = this.host.store.listSwarmTasks({ workspaceId: updated.workspaceId });
      const statusById = new Map(wsTasks.map((t) => [t.id, t.status]));
      for (const candidate of wsTasks) {
        if (candidate.status !== "blocked") continue;
        if (!candidate.blockedBy || candidate.blockedBy.length === 0) continue;
        if (!candidate.blockedBy.includes(updated.id)) continue;

        const allDepsCompleted = candidate.blockedBy.every((depId) => statusById.get(depId) === "completed");
        if (!allDepsCompleted) continue;

        const unlocked = this.host.store.updateSwarmTask(
          candidate.id,
          { status: "pending" },
          updated.workspaceId,
        );
        statusById.set(unlocked.id, "pending");
        this.emitTableLinkedTaskUpdated(unlocked.workspaceId, unlocked.tableRef);

        if (!this.host.isShuttingDown() && !this.host.isHubLocked()) {
          try {
            const wtNotice = unlocked.worktree
              ? [
                  "【隔离 Worktree 开发规范】",
                  `- 专属工作树路径: ${unlocked.worktree.worktreePath}（严禁修改共享主仓 ${unlocked.worktree.repoRoot}）`,
                  `- 隔离分支: ${unlocked.worktree.branch}（基线 ${unlocked.worktree.baseBranch}@${unlocked.worktree.baseCommit.slice(0, 8)}）`,
                  `- 完工后请调用 push_workspace_branch({ taskId: "${unlocked.id}", commitMessage: "..." }) 推送分支并提审。`,
                ].join("\n")
              : "";
            const bodyLines = [
              `任务单 ID: ${unlocked.id}`,
              `任务标题: ${unlocked.title}`,
              `前置依赖已全部完成（触发解锁任务: ${updated.id}），请开始执行：`,
              ...(wtNotice ? [wtNotice] : []),
              ...(unlocked.description ? [`任务说明:\n${unlocked.description}`] : []),
              ...(unlocked.acceptance ? [`验收标准:\n${unlocked.acceptance}`] : []),
            ];
            this.host.sendMailboxMessage({
              fromBotId: unlocked.creatorBotId,
              to: unlocked.assigneeBotId,
              kind: "assign",
              subject: `[依赖就绪 · 任务派单 ${unlocked.id}] ${unlocked.title}`,
              body: bodyLines.join("\n\n"),
              taskId: unlocked.id,
              guidedDirs: unlocked.guidedDirs,
            });
          } catch (err) {
            this.host.logErr(`任务 ${unlocked.id} 解锁后唤醒执行人失败: ${String(err)}`, {
              botId: unlocked.assigneeBotId,
              taskId: unlocked.id,
            });
          }
        }
      }
    }

    return updated;
  }
}
