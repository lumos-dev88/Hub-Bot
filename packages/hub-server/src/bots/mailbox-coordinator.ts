/**
 * Hub-Bot — Cross-Bot Async Mailbox, Waiter Delivery & Idle Wakeup Coordinator (HUB-16 Wave 2-B)
 *
 * Extracted from `BotRuntimeManager` via explicit host dependency injection
 * (ZERO imports of `manager.ts` — strictly acyclic, zero behavior change).
 */

import crypto from "node:crypto";
import { AppError } from "../core/http.js";
import type { LogContext } from "../core/logger.js";
import type { EdgeNodeRegistry } from "../nodes/registry.js";
import type { BotStore } from "./store.js";
import type { SwarmTurnSettlementSummary } from "./swarm-task-coordinator.js";
import type {
  BotMailboxMessage,
  BotRecord,
  BotRoleTier,
  BotStreamEvent,
  MailboxDeliveryMode,
  MailboxMessageKind,
} from "./types.js";

export interface SendMailboxInput {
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

export interface WaitMailboxInput {
  taskIds?: string[];
  fromBots?: string[];
  timeoutMs?: number;
}

export interface WaitMailboxResult {
  timedOut: boolean;
  interrupted?: boolean;
  waitedMs: number;
  messages: Array<{
    id: string;
    ts: string;
    fromBotId: string;
    fromBotName: string;
    fromTier: string;
    kind: MailboxMessageKind;
    subject: string;
    body: string;
    taskId?: string;
    guidedDirs?: string[];
  }>;
}

export interface SendMailboxResult {
  message: BotMailboxMessage;
  autoWakeScheduled: boolean;
  wakeSkippedReason?: string;
}

interface ActiveMailboxWaiter {
  id: string;
  botId: string;
  taskIdSet: Set<string> | null;
  fromBotIdSet: Set<string> | null;
  resolve: (result: { timedOut: boolean; interrupted?: boolean; messages: BotMailboxMessage[] }) => void;
  timer: ReturnType<typeof setTimeout>;
  keepaliveTimer: ReturnType<typeof setInterval>;
}

export interface MailboxCoordinatorHost {
  readonly store: BotStore;
  readonly edgeNodes: EdgeNodeRegistry;
  readonly maxAutoWakeHops: number;
  now(): Date;
  isHubLocked(): boolean;
  isShuttingDown(): boolean;
  getActiveTurnMailHopCount(botId: string): number;
  recordSentMail(
    senderBotId: string,
    recipientBotId: string,
    recipientName: string,
    kind: MailboxMessageKind,
    subject: string,
    taskId?: string,
  ): void;
  touchActiveTurnActivity(botId: string): void;
  getOrCreateSlotQueue(botId: string): Promise<unknown>;
  resolveBotInWorkspaceOrThrow(
    idOrName: string,
    workspaceId: string,
    roleLabel?: string,
  ): BotRecord;
  emitBotEvent(botId: string, ev: BotStreamEvent): void;
  dispatchMailboxPrompt(
    botId: string,
    promptText: string,
    senderName: string,
    opts: {
      displayText: string;
      statusLabel: string;
      eventKind: "relay";
      wakeSource: "mailbox";
      threadTaskId?: string;
      sourceMeta: {
        fromBotId: string;
        fromBotName: string;
        subject: string;
        count?: number;
      };
      mailHopCount: number;
      trackedTaskIds: string[];
      onTurnSettled: (summary: SwarmTurnSettlementSummary) => void;
      scopedDirsOverride?: string[];
    },
  ): Promise<unknown>;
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
  ): void;
  logInfo(msg: string, ctx?: LogContext): void;
  logErr(msg: string, ctx?: LogContext): void;
}

export class MailboxCoordinator {
  private readonly host: MailboxCoordinatorHost;
  private readonly pendingMailboxWakes = new Set<string>();
  private readonly mailboxWaiters = new Map<string, Set<ActiveMailboxWaiter>>();
  private readonly mailboxWakePromises = new Set<Promise<void>>();

  constructor(host: MailboxCoordinatorHost) {
    this.host = host;
  }

  hasPendingWake(botId: string): boolean {
    return this.pendingMailboxWakes.has(botId);
  }

  hasActiveWaiter(botId: string): boolean {
    return (this.mailboxWaiters.get(botId)?.size ?? 0) > 0;
  }

  trackWakePromise(promise: Promise<void>): void {
    this.mailboxWakePromises.add(promise);
    void promise.finally(() => {
      this.mailboxWakePromises.delete(promise);
    });
  }

  abortAllWaiters(): void {
    for (const botId of [...this.mailboxWaiters.keys()]) {
      this.abortMailboxWaitersForBot(botId);
    }
  }

  sendMailboxMessage(input: SendMailboxInput): SendMailboxResult {
    if (this.host.isHubLocked()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止投递跨 Bot 邮件");
    }

    let fromBotName = "管理员";
    let fromTier: BotRoleTier | "human" = "human";
    let currentTurnHop = 0;
    let senderWorkspaceId: string | undefined;

    const isSystemSender =
      input.fromBotId === "human" ||
      input.fromBotId === "system:watchdog" ||
      input.fromBotId === "system:restart-coordinator";

    if (input.fromBotId === "system:watchdog") {
      fromBotName = "系统看门狗";
      fromTier = "human";
    } else if (input.fromBotId === "system:restart-coordinator") {
      fromBotName = "系统重启协调器";
      fromTier = "human";
    } else if (input.fromBotId !== "human") {
      const sender = this.host.store.getBot(input.fromBotId);
      if (!sender) {
        throw AppError.notFound("BOT_NOT_FOUND", `发件方 Bot 不存在: ${input.fromBotId}`);
      }
      senderWorkspaceId = sender.workspaceId;
      fromBotName = sender.name;
      fromTier = sender.tier;
      currentTurnHop = this.host.getActiveTurnMailHopCount(sender.id);
    }

    const recipient = senderWorkspaceId
      ? this.host.resolveBotInWorkspaceOrThrow(input.to, senderWorkspaceId, "收件方 Agent Bot")
      : this.host.store.findBotByIdOrName(input.to);
    if (!recipient) {
      throw AppError.notFound("BOT_NOT_FOUND", `未找到收件方 Agent Bot: ${input.to}`);
    }
    if (!isSystemSender && input.fromBotId === recipient.id) {
      throw AppError.badRequest("Bot 不能向自己的邮箱投递消息", "VALIDATION_ERROR", { field: "to" });
    }

    const nextHopCount = currentTurnHop + 1;
    let taskHops = 0;
    if (input.taskId?.trim()) {
      taskHops = this.host.store.incrementTaskWakeHops(input.taskId.trim());
    }

    const effectiveDeliveryMode: MailboxDeliveryMode =
      input.deliveryMode ?? (input.autoWake === false ? "passive" : "wakeup");

    const message = this.host.store.appendMailboxMessage({
      fromBotId: input.fromBotId,
      fromBotName,
      fromTier,
      toBotId: recipient.id,
      toBotName: recipient.name,
      kind: input.kind ?? "notice",
      deliveryMode: effectiveDeliveryMode,
      subject: input.subject,
      body: input.body,
      taskId: input.taskId,
      guidedDirs: input.guidedDirs,
      hopCount: nextHopCount,
    });

    // Attach concise tool card summary on sender's active turn if running
    if (!isSystemSender) {
      this.host.recordSentMail(
        input.fromBotId,
        recipient.id,
        recipient.name,
        message.kind,
        message.subject,
        input.taskId,
      );
    }

    // Invariant B: if recipient has an active matching `wait_mailbox` waiter, mark read & deliver directly
    // without scheduling any duplicate `scheduleMailboxWakeup`.
    const deliveredToWaiter = this.tryDeliverToActiveMailboxWaiter(recipient.id, message);
    if (deliveredToWaiter) {
      return {
        message: deliveredToWaiter,
        autoWakeScheduled: false,
        wakeSkippedReason: "delivered_to_active_waiter",
      };
    }

    const unreadMailCount = this.host.store.countUnreadMailbox(recipient.id);
    this.host.emitBotEvent(recipient.id, {
      type: "mailbox_updated",
      botId: recipient.id,
      unreadMailCount,
    });

    if (effectiveDeliveryMode === "passive" || input.autoWake === false) {
      return {
        message,
        autoWakeScheduled: false,
        wakeSkippedReason: effectiveDeliveryMode === "passive" ? "passive_delivery" : "auto_wake_disabled",
      };
    }
    if (!recipient.enabled) {
      return { message, autoWakeScheduled: false, wakeSkippedReason: "recipient_paused" };
    }
    if (this.host.isShuttingDown() || this.host.isHubLocked()) {
      return { message, autoWakeScheduled: false, wakeSkippedReason: "hub_shutting_down_or_locked" };
    }
    if (nextHopCount > this.host.maxAutoWakeHops || (taskHops > 0 && taskHops > this.host.maxAutoWakeHops * 2)) {
      this.host.logInfo(
        `邮箱投递触达防乒乓跳数预算 (hop=${nextHopCount}/${this.host.maxAutoWakeHops})，信件已入箱但暂停自动唤醒`,
        { botId: recipient.id },
      );
      return { message, autoWakeScheduled: false, wakeSkippedReason: "hop_budget_exceeded" };
    }

    this.scheduleMailboxWakeup(recipient.id);
    return { message, autoWakeScheduled: true };
  }

  private matchesMailboxWaiter(waiter: ActiveMailboxWaiter, msg: BotMailboxMessage): boolean {
    if (waiter.taskIdSet && (!msg.taskId || !waiter.taskIdSet.has(msg.taskId))) {
      return false;
    }
    if (waiter.fromBotIdSet && !waiter.fromBotIdSet.has(msg.fromBotId)) {
      return false;
    }
    return true;
  }

  private tryDeliverToActiveMailboxWaiter(recipientBotId: string, msg: BotMailboxMessage): BotMailboxMessage | null {
    const set = this.mailboxWaiters.get(recipientBotId);
    if (!set || set.size === 0) return null;
    for (const waiter of set) {
      if (!this.matchesMailboxWaiter(waiter, msg)) continue;
      set.delete(waiter);
      if (set.size === 0) this.mailboxWaiters.delete(recipientBotId);
      clearTimeout(waiter.timer);
      clearInterval(waiter.keepaliveTimer);
      const consumed = this.host.store.consumeUnreadMailbox(recipientBotId, [msg.id]);
      const delivered = consumed[0] ?? { ...msg, status: "read" as const, readAt: this.host.now().toISOString() };
      this.host.emitBotEvent(recipientBotId, {
        type: "mailbox_updated",
        botId: recipientBotId,
        unreadMailCount: this.host.store.countUnreadMailbox(recipientBotId),
      });
      waiter.resolve({ timedOut: false, messages: [delivered] });
      return delivered;
    }
    return null;
  }

  abortMailboxWaitersForBot(botId: string): void {
    const set = this.mailboxWaiters.get(botId);
    if (!set || set.size === 0) return;
    this.mailboxWaiters.delete(botId);
    for (const waiter of set) {
      clearTimeout(waiter.timer);
      clearInterval(waiter.keepaliveTimer);
      waiter.resolve({ timedOut: false, interrupted: true, messages: [] });
    }
  }

  async waitForMailboxMessages(
    botId: string,
    input: WaitMailboxInput = {},
    opts?: { allowShortTimeoutForTest?: boolean; keepaliveIntervalMs?: number },
  ): Promise<WaitMailboxResult> {
    const bot = this.host.store.getBot(botId);
    if (!bot) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    if (bot.tier === "worker") {
      throw AppError.forbidden("专职员工（worker）不允许调用 wait_mailbox，请通过 send_message 异步汇报后结束本轮");
    }

    const timeoutMs = input.timeoutMs ?? 30_000;
    const minTimeout = opts?.allowShortTimeoutForTest ? 10 : 5_000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < minTimeout || timeoutMs > 120_000) {
      throw AppError.badRequest(
        `timeoutMs 必须是 ${minTimeout}..120000 之间的整数（当前 ${String(input.timeoutMs)}）`,
        "VALIDATION_ERROR",
        { field: "timeoutMs" },
      );
    }

    const cleanedTaskIds = [...new Set((input.taskIds ?? []).map((id) => id.trim()).filter(Boolean))];
    const taskIdSet = cleanedTaskIds.length > 0 ? new Set(cleanedTaskIds) : null;

    let fromBotIdSet: Set<string> | null = null;
    const rawFromBots = (input.fromBots ?? []).map((s) => s.trim()).filter(Boolean);
    if (rawFromBots.length > 0) {
      const resolvedIds: string[] = [];
      for (const target of rawFromBots) {
        const sameWs = this.host.store.findBotByIdOrName(target, bot.workspaceId);
        if (!sameWs) {
          const globalHit = this.host.store.findBotByIdOrName(target);
          if (globalHit && globalHit.workspaceId !== bot.workspaceId) {
            throw AppError.forbidden(`禁止跨项目等待其他隔离项目的 Bot 来信: ${target}`);
          }
          throw AppError.notFound("BOT_NOT_FOUND", `当前项目内未找到目标 Bot: ${target}`);
        }
        if (sameWs.id === bot.id) {
          throw AppError.badRequest("wait_mailbox 禁止等待自身来信", "VALIDATION_ERROR", {
            field: "fromBots",
          });
        }
        resolvedIds.push(sameWs.id);
      }
      if (resolvedIds.length > 0) {
        fromBotIdSet = new Set(resolvedIds);
      }
    }

    const formatMessages = (list: BotMailboxMessage[]): WaitMailboxResult["messages"] =>
      list.map((m) => ({
        id: m.id,
        ts: m.ts,
        fromBotId: m.fromBotId,
        fromBotName: m.fromBotName,
        fromTier: m.fromTier,
        kind: m.kind,
        subject: m.subject,
        body: m.body,
        ...(m.taskId ? { taskId: m.taskId } : {}),
        ...(m.guidedDirs && m.guidedDirs.length > 0 ? { guidedDirs: m.guidedDirs } : {}),
      }));

    // Invariant B: sync check existing unread matching messages -> immediate consume & return
    const existingUnread = this.host.store.listMailboxMessages(botId, { status: "unread", limit: 200 });
    const matchedExisting = existingUnread.filter((m) => {
      if (taskIdSet && (!m.taskId || !taskIdSet.has(m.taskId))) return false;
      if (fromBotIdSet && !fromBotIdSet.has(m.fromBotId)) return false;
      return true;
    });
    if (matchedExisting.length > 0) {
      const consumed = this.host.store.consumeUnreadMailbox(
        botId,
        matchedExisting.map((m) => m.id),
      );
      this.host.emitBotEvent(botId, {
        type: "mailbox_updated",
        botId,
        unreadMailCount: this.host.store.countUnreadMailbox(botId),
      });
      this.host.touchActiveTurnActivity(botId);
      return {
        timedOut: false,
        waitedMs: 0,
        messages: formatMessages(consumed),
      };
    }

    if (this.host.isShuttingDown()) {
      return { timedOut: false, interrupted: true, waitedMs: 0, messages: [] };
    }

    const startedAt = Date.now();

    let settled: { timedOut: boolean; interrupted?: boolean; messages: BotMailboxMessage[] } = {
      timedOut: true,
      messages: [],
    };
    try {
      settled = await new Promise<{ timedOut: boolean; interrupted?: boolean; messages: BotMailboxMessage[] }>(
        (resolve) => {
          const waiterId = `wait-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
          const keepaliveMs = Math.max(20, opts?.keepaliveIntervalMs ?? 15_000);
          let done = false;

          const finish = (res: { timedOut: boolean; interrupted?: boolean; messages: BotMailboxMessage[] }) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            clearInterval(keepaliveTimer);
            const set = this.mailboxWaiters.get(botId);
            if (set) {
              set.delete(waiter);
              if (set.size === 0) this.mailboxWaiters.delete(botId);
            }
            resolve(res);
          };

          const keepaliveTimer = setInterval(() => {
            this.host.touchActiveTurnActivity(botId);
          }, keepaliveMs);
          keepaliveTimer.unref?.();

          const timer = setTimeout(() => {
            finish({ timedOut: true, messages: [] });
          }, timeoutMs);
          timer.unref?.();

          const waiter: ActiveMailboxWaiter = {
            id: waiterId,
            botId,
            taskIdSet,
            fromBotIdSet,
            resolve: finish,
            timer,
            keepaliveTimer,
          };

          let set = this.mailboxWaiters.get(botId);
          if (!set) {
            set = new Set();
            this.mailboxWaiters.set(botId, set);
          }
          set.add(waiter);
        },
      );
    } finally {
      this.host.touchActiveTurnActivity(botId);
    }

    return {
      timedOut: settled.timedOut,
      ...(settled.interrupted ? { interrupted: true } : {}),
      waitedMs: Math.max(0, Date.now() - startedAt),
      messages: formatMessages(settled.messages),
    };
  }

  scheduleMailboxWakeup(botId: string): void {
    if (this.host.isShuttingDown() || this.pendingMailboxWakes.has(botId)) return;
    this.pendingMailboxWakes.add(botId);

    let pendingCleared = false;
    const task = (async () => {
      try {
        // Yield a microtask + wait for any currently running turn on `botId` to finish so incoming
        // mails coalesce cleanly into a single wakeup batch without deadlocking.
        await Promise.resolve();
        await this.host.getOrCreateSlotQueue(botId).catch(() => {});
        this.pendingMailboxWakes.delete(botId);
        pendingCleared = true;

        if (this.host.isShuttingDown() || this.host.isHubLocked()) return;
        const bot = this.host.store.getBot(botId);
        if (!bot || !bot.enabled) return;

        // If this employee runs on an offline edge device, keep unread mails intact
        // so they auto-wake cleanly once the edge node reconnects.
        if (bot.executionHost?.kind === "edge") {
          const edgeView = this.host.edgeNodes.getNodeView(bot.executionHost.nodeId);
          if (!edgeView?.online) {
            this.host.logInfo(
              `边缘设备「${edgeView?.name || bot.executionHost.nodeLabel || bot.executionHost.nodeId}」当前离线，暂存未读邮件待重连后自动唤醒`,
              { botId, nodeId: bot.executionHost.nodeId },
            );
            return;
          }
        }

        // Only wake if there is at least one non-passive unread mail
        if (this.host.store.countUnreadWakeupMailbox(botId) === 0) return;

        const unread = this.host.store.consumeUnreadMailbox(botId);
        if (unread.length === 0) return;

        this.host.emitBotEvent(botId, {
          type: "mailbox_updated",
          botId,
          unreadMailCount: this.host.store.countUnreadMailbox(botId),
        });

        const maxHop = unread.reduce((acc, m) => Math.max(acc, m.hopCount || 1), 1);
        const latest = unread[unread.length - 1]!;
        const guidedFromMails = [
          ...new Set(unread.flatMap((m) => m.guidedDirs ?? []).map((d) => d.trim()).filter(Boolean)),
        ];

        const mailBlocks = unread
          .map((m) => {
            const attrs = [
              `id=${JSON.stringify(m.id)}`,
              `from=${JSON.stringify(m.fromBotName)}`,
              `from_id=${JSON.stringify(m.fromBotId)}`,
              `tier=${JSON.stringify(m.fromTier)}`,
              ...(m.subject ? [`summary=${JSON.stringify(m.subject)}`] : []),
              ...(m.taskId ? [`task_id=${JSON.stringify(m.taskId)}`] : []),
              ...(m.guidedDirs && m.guidedDirs.length > 0
                ? [`guided_dirs=${JSON.stringify(m.guidedDirs.join(", "))}`]
                : []),
            ].join(" ");
            return `<teammate_message ${attrs}>\n${m.body}\n</teammate_message>`;
          })
          .join("\n\n");

        let staleReviewHintLine = "";
        if (bot.tier === "leader" || bot.tier === "lead") {
          const incomingTaskIds = new Set(
            unread.map((m) => m.taskId?.trim()).filter((id): id is string => Boolean(id)),
          );
          const staleReviewTasks = this.host.store
            .listSwarmTasks({ workspaceId: bot.workspaceId })
            .filter(
              (t) =>
                t.status === "review" &&
                t.creatorBotId === bot.id &&
                !incomingTaskIds.has(t.id),
            );
          if (staleReviewTasks.length > 0) {
            const preview = staleReviewTasks
              .slice(0, 5)
              .map((t) => `${t.id} ${t.title.slice(0, 32)}`)
              .join("、");
            const moreSuffix = staleReviewTasks.length > 5 ? "…" : "";
            staleReviewHintLine = `[待结单提醒] 你派发的任务单中另有 ${staleReviewTasks.length} 条处于 review 待验收（${preview}${moreSuffix}），验收完成后请及时 update_task_status 结单。`;
          }
        }

        const wakeupPrompt = [
          `<mailbox_inbox recipient=${JSON.stringify(bot.name)} tier=${JSON.stringify(bot.tier)} count="${unread.length}">`,
          mailBlocks,
          ...(staleReviewHintLine ? [staleReviewHintLine] : []),
          `</mailbox_inbox>`,
          `（系统提示：你在本回合的普通文本输出对其他 Agent 不可见；需要与某位 Agent 沟通时请调用 send_message，无需回复时直接结束回合。）`,
        ].join("\n");

        const summaryText = latest.subject || latest.body.slice(0, 48).replace(/\s+/g, " ");
        const displaySummary =
          unread.length === 1
            ? `✉ [来自 ${latest.fromBotName}] ${summaryText}`
            : `✉ [收件箱 · ${unread.length} 条新消息] 最新来自 ${latest.fromBotName}: ${summaryText}`;

        const trackedTaskIds = [
          ...new Set(
            unread
              .filter((m) => Boolean(m.taskId?.trim()) && (m.kind === "assign" || m.kind === "ask"))
              .map((m) => m.taskId!.trim()),
          ),
        ];

        const primaryTaskId = unread.find((m) => Boolean(m.taskId?.trim()))?.taskId?.trim();

        let settled: SwarmTurnSettlementSummary | null = null;
        try {
          await this.host.dispatchMailboxPrompt(botId, wakeupPrompt, latest.fromBotName, {
            displayText: displaySummary,
            statusLabel: `正在处理来自「${latest.fromBotName}」的邮箱信件…`,
            eventKind: "relay",
            wakeSource: "mailbox",
            ...(primaryTaskId ? { threadTaskId: primaryTaskId } : {}),
            sourceMeta: {
              fromBotId: latest.fromBotId,
              fromBotName: latest.fromBotName,
              subject: latest.subject,
              count: unread.length,
            },
            mailHopCount: maxHop,
            trackedTaskIds,
            onTurnSettled: (summary) => {
              settled = summary;
            },
            ...(guidedFromMails.length > 0 ? { scopedDirsOverride: guidedFromMails } : {}),
          });
        } catch (err) {
          this.host.logErr(`Bot ${botId} 异步邮箱自动唤醒执行失败: ${String(err)}`, { botId });
          if (!settled) {
            settled = {
              outcome: "error",
              finalText: "",
              errorMessage: err instanceof Error ? err.message : String(err),
              durationMs: 0,
              toolCount: 0,
              sentMailRecipients: new Set(),
              sentMailTaskIds: new Set(),
              delegatedParentTaskIds: new Set(),
            };
          }
        }

        if (settled) {
          this.host.handleMailboxTurnClosedLoop(botId, unread, trackedTaskIds, settled);
        }
      } catch (err) {
        this.host.logErr(`Bot ${botId} 异步邮箱自动唤醒执行失败: ${String(err)}`, { botId });
      } finally {
        if (!pendingCleared) {
          this.pendingMailboxWakes.delete(botId);
        }
        // Only schedule follow-up wakeup for non-passive unread mails (passive mails piggyback on normal turns)
        if (!this.host.isShuttingDown() && !this.host.isHubLocked() && this.host.store.countUnreadWakeupMailbox(botId) > 0) {
          const bot = this.host.store.getBot(botId);
          const edgeOffline =
            bot?.executionHost?.kind === "edge" &&
            !this.host.edgeNodes.getNodeView(bot.executionHost.nodeId)?.online;
          if (bot?.enabled && !edgeOffline) {
            this.scheduleMailboxWakeup(botId);
          }
        }
      }
    })();

    this.trackWakePromise(task);
  }

  async waitForIdleMailboxWakes(timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.mailboxWakePromises.size > 0 && Date.now() < deadline) {
      await Promise.allSettled([...this.mailboxWakePromises]);
    }
  }
}
