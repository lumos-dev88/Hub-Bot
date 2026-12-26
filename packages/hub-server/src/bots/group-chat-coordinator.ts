/**
 * Hub-Bot — Workspace Project Sync Group & Roundtable Discussion Coordinator (HUB-18 & HUB-20)
 *
 * Extracted from `BotRuntimeManager` via explicit host dependency injection
 * (ZERO imports of `manager.ts` — strictly acyclic).
 *
 * Responsibilities:
 *   - Per-workspace staggered concurrency gate (`maxConcurrentGroupWakes`, default 3)
 *   - Roundtable discussion deadline timers & restart recovery (`restoreOpenDiscussionTimers`)
 *   - Controlled `@全员`/`@all` & speaker/listener wakeup coalescing (`pendingGroupMentionWakes`)
 *   - Moderator summary wakeup (`<project_group_discussion_summary>`) & round-2 follow-up lifecycle
 */

import crypto from "node:crypto";
import { AppError } from "../core/http.js";
import type { LogContext } from "../core/logger.js";
import {
  MAX_DISCUSSION_ROUNDS,
  resolveGroupMentions,
  type GroupBotCursorStatus,
  type GroupDiscussionTopic,
  type GroupMessageKind,
  type GroupMessageRecord,
  type WorkspaceGroupChatStore,
} from "./group-chat.js";
import type { BotStore } from "./store.js";
import type { BotRecord, BotRoleTier, HubGlobalEvent } from "./types.js";

export interface GroupChatCoordinatorHost {
  readonly store: BotStore;
  readonly groupChat: WorkspaceGroupChatStore;
  readonly maxConcurrentGroupWakes: number;
  readonly discussionGraceTimeoutMs: number;
  readonly maxAutoWakeHops: number;
  now(): Date;
  isHubLocked(): boolean;
  isShuttingDown(): boolean;
  getActiveTurnMeta(botId: string): {
    mailHopCount?: number;
    discussionTopicId?: string;
    discussionRound?: number;
  } | null;
  getOrCreateSlotQueue(botId: string): Promise<unknown>;
  trackWakePromise(promise: Promise<void>): void;
  emitGlobalEvent(ev: HubGlobalEvent): void;
  dispatchGroupPrompt(
    botId: string,
    promptText: string,
    sender: string,
    opts: {
      displayText: string;
      statusLabel: string;
      eventKind: "relay";
      wakeSource: "group-mention";
      threadTaskId?: string;
      discussionTopicId?: string;
      discussionRound?: number;
      sourceMeta: {
        fromBotId: string;
        fromBotName: string;
        subject: string;
        count?: number;
      };
      mailHopCount: number;
    },
  ): Promise<unknown>;
  logInfo(msg: string, ctx?: LogContext): void;
  logErr(msg: string, ctx?: LogContext): void;
}

export class GroupChatCoordinator {
  private readonly host: GroupChatCoordinatorHost;
  private readonly pendingGroupMentionWakes = new Map<
    string,
    { workspaceId: string; triggers: GroupMessageRecord[] }
  >();
  private readonly groupWakeGates = new Map<
    string,
    { active: number; waiters: Array<() => void> }
  >();
  private readonly discussionTimers = new Map<
    string,
    { workspaceId: string; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(host: GroupChatCoordinatorHost) {
    this.host = host;
  }

  hasPendingGroupMentionWake(botId: string): boolean {
    return this.pendingGroupMentionWakes.has(botId);
  }

  getDiscussionDiagnostics(): { openCount: number; summarizingCount: number } {
    let openCount = 0;
    let summarizingCount = 0;
    for (const ws of this.host.store.listWorkspaces()) {
      const topics = this.host.groupChat.listActiveAndRecentTopics(ws.id, 0);
      for (const topic of topics) {
        if (topic.status === "open") openCount++;
        else if (topic.status === "summarizing") summarizingCount++;
      }
    }
    return { openCount, summarizingCount };
  }

  private async withWorkspaceGroupWakeSlot<T>(
    workspaceId: string,
    fn: () => Promise<T>,
  ): Promise<T | undefined> {
    let gate = this.groupWakeGates.get(workspaceId);
    if (!gate) {
      gate = { active: 0, waiters: [] };
      this.groupWakeGates.set(workspaceId, gate);
    }

    while (gate.active >= this.host.maxConcurrentGroupWakes && !this.host.isShuttingDown()) {
      await new Promise<void>((resolve) => {
        gate!.waiters.push(resolve);
      });
    }

    if (this.host.isShuttingDown()) {
      return undefined;
    }

    gate.active += 1;
    try {
      return await fn();
    } finally {
      gate.active = Math.max(0, gate.active - 1);
      const next = gate.waiters.shift();
      if (next) {
        next();
      } else if (gate.active === 0 && gate.waiters.length === 0) {
        this.groupWakeGates.delete(workspaceId);
      }
    }
  }

  releaseAllGroupWakeWaiters(): void {
    for (const gate of this.groupWakeGates.values()) {
      const waiters = gate.waiters.splice(0, gate.waiters.length);
      for (const resolve of waiters) {
        resolve();
      }
    }
    this.groupWakeGates.clear();
  }

  private clearDiscussionTimer(topicId: string): void {
    const entry = this.discussionTimers.get(topicId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.discussionTimers.delete(topicId);
  }

  clearDiscussionTimersForWorkspace(workspaceId: string): void {
    const cleanWsId = workspaceId.trim();
    for (const [topicId, entry] of [...this.discussionTimers.entries()]) {
      if (entry.workspaceId === cleanWsId) {
        clearTimeout(entry.timer);
        this.discussionTimers.delete(topicId);
      }
    }
  }

  clearAllDiscussionTimers(): void {
    for (const entry of this.discussionTimers.values()) {
      clearTimeout(entry.timer);
    }
    this.discussionTimers.clear();
  }

  private emitGroupTopicUpdated(topic: GroupDiscussionTopic): void {
    this.host.emitGlobalEvent({
      type: "group_topic_updated",
      ts: this.host.now().toISOString(),
      workspaceId: topic.workspaceId,
      topicId: topic.id,
      status: topic.status,
      round: topic.round,
    });
  }

  private findWorkspaceModerator(workspaceId: string): BotRecord | null {
    const bots = this.host.store.listBots(workspaceId);
    return bots.find((b) => b.tier === "leader" && b.enabled) ?? null;
  }

  restoreOpenDiscussionTimers(): { restored: number; expiredTriggered: number } {
    if (this.host.isShuttingDown() || this.host.isHubLocked()) {
      return { restored: 0, expiredTriggered: 0 };
    }
    const nowMs = this.host.now().getTime();
    let restored = 0;
    let expiredTriggered = 0;

    for (const ws of this.host.store.listWorkspaces()) {
      const topics = this.host.groupChat.listActiveAndRecentTopics(ws.id, 0);
      for (const topic of topics) {
        if (topic.status !== "open") continue;
        const deadlineMs = Date.parse(topic.deadlineAt);
        if (Number.isFinite(deadlineMs) && deadlineMs > nowMs) {
          this.scheduleDiscussionDeadlineTimer(ws.id, topic);
          restored++;
        } else {
          this.clearDiscussionTimer(topic.id);
          const timer = setTimeout(() => {
            this.discussionTimers.delete(topic.id);
            this.handleDiscussionDeadlineTimeout(ws.id, topic.id);
          }, 200);
          if (typeof timer.unref === "function") {
            timer.unref();
          }
          this.discussionTimers.set(topic.id, { workspaceId: ws.id, timer });
          expiredTriggered++;
        }
      }
    }

    if (restored > 0 || expiredTriggered > 0) {
      this.host.logInfo("已恢复重启前未闭环圆桌讨论定时器", {
        module: "group-chat",
        restored,
        expiredTriggered,
      });
    }
    return { restored, expiredTriggered };
  }

  private scheduleDiscussionDeadlineTimer(workspaceId: string, topic: GroupDiscussionTopic): void {
    this.clearDiscussionTimer(topic.id);
    if (this.host.isShuttingDown() || topic.status !== "open") return;

    const deadlineMs = Date.parse(topic.deadlineAt);
    const delayMs = Number.isFinite(deadlineMs)
      ? Math.max(10, deadlineMs - this.host.now().getTime())
      : this.host.discussionGraceTimeoutMs;

    const timer = setTimeout(() => {
      this.discussionTimers.delete(topic.id);
      this.handleDiscussionDeadlineTimeout(workspaceId, topic.id);
    }, delayMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
    this.discussionTimers.set(topic.id, { workspaceId, timer });
  }

  private handleDiscussionDeadlineTimeout(workspaceId: string, topicId: string): void {
    if (this.host.isShuttingDown() || this.host.isHubLocked()) return;

    const existing = this.host.groupChat.getTopic(workspaceId, topicId);
    if (!existing || existing.status !== "open") return;

    const moderator =
      (existing.moderatorBotId ? this.host.store.getBot(existing.moderatorBotId) : null) ??
      this.findWorkspaceModerator(workspaceId);
    const activeModerator = moderator && moderator.enabled && moderator.workspaceId === workspaceId ? moderator : null;

    if (!activeModerator) {
      return;
    }

    const flipped = this.host.groupChat.transitionTopicToSummarizing(workspaceId, topicId, {
      botId: activeModerator.id,
      botName: activeModerator.name,
    });
    if (!flipped || !flipped.transitioned) return;

    this.emitGroupTopicUpdated(flipped.topic);
    this.scheduleDiscussionSummaryWakeup(workspaceId, flipped.topic, "timeout");
  }

  listWorkspaceGroupMessages(
    workspaceId: string,
    opts?: { sinceSeq?: number; limit?: number },
  ): {
    workspaceId: string;
    latestSeq: number;
    messages: GroupMessageRecord[];
    members: GroupBotCursorStatus[];
    activeTopics: GroupDiscussionTopic[];
  } {
    const cleanWsId = workspaceId.trim();
    if (!this.host.store.getWorkspace(cleanWsId)) {
      throw AppError.notFound("WORKSPACE_NOT_FOUND", `顶层项目不存在: ${cleanWsId}`);
    }
    const listed = this.host.groupChat.listMessages(cleanWsId, opts);
    const members = this.host.groupChat.listCursorStatuses(cleanWsId, this.host.store.listBots(cleanWsId));
    const activeTopics = this.host.groupChat.listActiveAndRecentTopics(cleanWsId, 5);
    return {
      workspaceId: listed.workspaceId,
      latestSeq: listed.latestSeq,
      messages: listed.messages,
      members,
      activeTopics,
    };
  }

  readBotGroupMessages(
    botId: string,
    opts?: { sinceSeq?: number; limit?: number; unreadOnly?: boolean },
  ): {
    workspaceId: string;
    latestSeq: number;
    myLastReadSeq: number;
    unreadCount: number;
    messages: GroupMessageRecord[];
  } {
    const bot = this.host.store.getBot(botId);
    if (!bot) {
      throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    }
    const workspaceId = bot.workspaceId;
    const myLastReadSeq = this.host.groupChat.getBotCursor(workspaceId, bot.id);
    const unreadInfo = this.host.groupChat.peekUnreadForBot(workspaceId, bot.id, {
      botCreatedAt: bot.createdAt,
      maxMessages: Math.min(200, Math.max(1, opts?.limit ?? 30)),
    });

    if (opts?.unreadOnly) {
      return {
        workspaceId,
        latestSeq: unreadInfo.latestSeq,
        myLastReadSeq,
        unreadCount: unreadInfo.totalUnread,
        messages: unreadInfo.messages,
      };
    }

    const listed = this.host.groupChat.listMessages(workspaceId, {
      sinceSeq: opts?.sinceSeq,
      limit: Math.min(100, Math.max(1, opts?.limit ?? 30)),
    });
    return {
      workspaceId,
      latestSeq: listed.latestSeq,
      myLastReadSeq,
      unreadCount: unreadInfo.totalUnread,
      messages: listed.messages,
    };
  }

  summarizeWorkspaceGroupTopic(
    workspaceId: string,
    topicId: string,
  ): { topic: GroupDiscussionTopic; triggered: boolean } {
    if (this.host.isHubLocked()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止触发圆桌总结");
    }
    const cleanWsId = workspaceId.trim();
    if (!this.host.store.getWorkspace(cleanWsId)) {
      throw AppError.notFound("WORKSPACE_NOT_FOUND", `顶层项目不存在: ${cleanWsId}`);
    }
    const cleanTopicId = topicId.trim();
    const existing = this.host.groupChat.getTopic(cleanWsId, cleanTopicId);
    if (!existing) {
      throw AppError.notFound("TOPIC_NOT_FOUND", `讨论议题不存在: ${cleanTopicId}`);
    }
    if (existing.status !== "open") {
      return { topic: existing, triggered: false };
    }

    const preferredMod = existing.moderatorBotId ? this.host.store.getBot(existing.moderatorBotId) : null;
    const moderator =
      preferredMod && preferredMod.enabled && preferredMod.workspaceId === cleanWsId
        ? preferredMod
        : this.findWorkspaceModerator(cleanWsId);
    if (!moderator) {
      throw AppError.badRequest(
        "当前项目无可用的已启用 L1 主持人，无法触发总结",
        "NO_MODERATOR_AVAILABLE",
        { workspaceId: cleanWsId, topicId: cleanTopicId },
      );
    }

    const flipped = this.host.groupChat.transitionTopicToSummarizing(cleanWsId, cleanTopicId, {
      botId: moderator.id,
      botName: moderator.name,
    });
    if (!flipped || !flipped.transitioned) {
      return { topic: flipped?.topic ?? existing, triggered: false };
    }

    this.clearDiscussionTimer(cleanTopicId);
    this.emitGroupTopicUpdated(flipped.topic);
    this.scheduleDiscussionSummaryWakeup(cleanWsId, flipped.topic, "manual");
    return { topic: flipped.topic, triggered: true };
  }

  closeWorkspaceGroupTopic(
    workspaceId: string,
    topicId: string,
  ): { topic: GroupDiscussionTopic } {
    if (this.host.isHubLocked()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止结束圆桌议题");
    }
    const cleanWsId = workspaceId.trim();
    if (!this.host.store.getWorkspace(cleanWsId)) {
      throw AppError.notFound("WORKSPACE_NOT_FOUND", `顶层项目不存在: ${cleanWsId}`);
    }
    const cleanTopicId = topicId.trim();
    const existing = this.host.groupChat.getTopic(cleanWsId, cleanTopicId);
    if (!existing) {
      throw AppError.notFound("TOPIC_NOT_FOUND", `讨论议题不存在: ${cleanTopicId}`);
    }

    this.clearDiscussionTimer(cleanTopicId);
    const closed = this.host.groupChat.closeTopic(cleanWsId, cleanTopicId);
    if (!closed) {
      throw AppError.notFound("TOPIC_NOT_FOUND", `讨论议题不存在: ${cleanTopicId}`);
    }
    if (closed.changed) {
      this.emitGroupTopicUpdated(closed.topic);
    }
    return { topic: closed.topic };
  }

  postWorkspaceGroupMessage(input: {
    workspaceId: string;
    senderType: "human" | "bot" | "system";
    senderId: string;
    senderName?: string;
    kind?: GroupMessageKind;
    text: string;
    mentions?: string[];
    blackboardRefs?: string[];
    taskId?: string;
    topicId?: string;
    followUp?: boolean;
    maxRounds?: number;
  }): {
    message: GroupMessageRecord;
    latestSeq: number;
    wokenBotIds: string[];
    wakeSkipped: Array<{ botId: string; reason: string }>;
    topic?: GroupDiscussionTopic;
    mentionAllIgnored?: boolean;
  } {
    if (this.host.isHubLocked()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止向项目同步群发言");
    }

    const cleanWsId = input.workspaceId.trim();
    if (!this.host.store.getWorkspace(cleanWsId)) {
      throw AppError.notFound("WORKSPACE_NOT_FOUND", `顶层项目不存在: ${cleanWsId}`);
    }

    let senderName = input.senderName?.trim() || "老板";
    let senderTier: BotRoleTier | "human" = "human";
    let hopCount = 1;
    let excludeBotId: string | undefined;
    let activeTurnTopicId: string | undefined;
    let activeTurnRound: number | undefined;

    if (input.senderType === "bot") {
      const senderBot = this.host.store.getBot(input.senderId);
      if (!senderBot) {
        throw AppError.notFound("BOT_NOT_FOUND", `发言方 Bot 不存在: ${input.senderId}`);
      }
      if (senderBot.workspaceId !== cleanWsId) {
        throw AppError.forbidden("禁止跨项目向其他项目的同步群发言");
      }
      senderName = senderBot.name;
      senderTier = senderBot.tier;
      const activeTurn = this.host.getActiveTurnMeta(senderBot.id);
      const currentTurnHop = activeTurn?.mailHopCount ?? 0;
      hopCount = currentTurnHop + 1;
      excludeBotId = senderBot.id;
      activeTurnTopicId = activeTurn?.discussionTopicId;
      activeTurnRound = activeTurn?.discussionRound;
    } else if (input.senderType === "system") {
      senderName = input.senderName?.trim() || "系统";
      senderTier = "human";
    }

    const allowMentionAll =
      input.senderType === "human" || (input.senderType === "bot" && senderTier === "leader");
    const canManageDiscussion = allowMentionAll;

    const requestedKind: GroupMessageKind = input.kind ?? "update";
    const explicitTopicId = input.topicId?.trim() || undefined;
    const isFollowUp = input.followUp === true;

    if (isFollowUp) {
      if (!canManageDiscussion) {
        throw AppError.forbidden("仅老板或 L1 领导人可对圆桌议题发起追问");
      }
      if (!explicitTopicId) {
        throw AppError.badRequest("followUp=true 时必须提供 topicId", "VALIDATION_ERROR", {
          field: "topicId",
        });
      }
    }

    // Backfill topicId automatically from activeTurn if participant/moderator omitted it
    const effectiveTopicId = explicitTopicId ?? activeTurnTopicId;
    const existingTopic = effectiveTopicId
      ? this.host.groupChat.getTopic(cleanWsId, effectiveTopicId)
      : null;

    if (isFollowUp && !existingTopic) {
      throw AppError.notFound("TOPIC_NOT_FOUND", `讨论议题不存在: ${explicitTopicId}`);
    }
    if (isFollowUp && existingTopic && existingTopic.round >= MAX_DISCUSSION_ROUNDS) {
      throw AppError.badRequest(
        `讨论议题已达到最大轮次上限（${MAX_DISCUSSION_ROUNDS} 轮），请发起新议题`,
        "VALIDATION_ERROR",
        { field: "followUp", topicId: existingTopic.id, round: existingTopic.round },
      );
    }

    // A closing summary/decision on an existing topic (without followUp=true) concludes
    // the roundtable — never trigger fresh @全员/@member wakeups when prose quotes them.
    const isClosingTopicPost =
      !isFollowUp &&
      Boolean(existingTopic) &&
      ((existingTopic!.status === "summarizing" &&
        input.senderType === "bot" &&
        input.senderId === existingTopic!.moderatorBotId) ||
        (requestedKind === "decision" &&
          (existingTopic!.status === "summarizing" || existingTopic!.status === "open") &&
          (input.senderType === "human" ||
            (input.senderType === "bot" && input.senderId === existingTopic!.moderatorBotId))));

    const workspaceBots = this.host.store.listBots(cleanWsId);
    const botMap = new Map(workspaceBots.map((b) => [b.id, b]));
    const resolved = isClosingTopicPost
      ? { mentions: [] as string[], mentionNames: [] as string[], mentionAll: false, mentionAllIgnored: false }
      : resolveGroupMentions({
          text: input.text,
          explicitMentions: input.mentions,
          workspaceBots,
          workspaceId: cleanWsId,
          excludeBotId,
          allowMentionAll,
        });

    const moderator = this.findWorkspaceModerator(cleanWsId);

    // Pre-determine if this post opens a new roundtable discussion or reopens round 2
    const enabledMentionTargets = resolved.mentions.filter((id) => {
      const b = botMap.get(id);
      return Boolean(b && b.enabled);
    });

    const opensNewTopic =
      requestedKind === "discussion" &&
      !effectiveTopicId &&
      canManageDiscussion &&
      enabledMentionTargets.length > 0;

    // Avoid double-waking L1 moderator when non-moderator participants exist in round 1
    let newTopicParticipants: string[] = [];
    let shouldCreateTopic = false;
    if (opensNewTopic) {
      const nonModTargets = moderator
        ? enabledMentionTargets.filter((id) => id !== moderator.id)
        : enabledMentionTargets;
      if (nonModTargets.length > 0) {
        newTopicParticipants = nonModTargets;
        shouldCreateTopic = true;
      }
    }

    // For follow-up round 2: determine round-2 participants
    let followUpParticipants: string[] = [];
    if (isFollowUp && existingTopic) {
      const candidateIds =
        enabledMentionTargets.length > 0
          ? enabledMentionTargets
          : existingTopic.participantBotIds.filter((id) => {
              const b = botMap.get(id);
              return Boolean(b && b.enabled && id !== excludeBotId);
            });
      const nonMod = moderator ? candidateIds.filter((id) => id !== moderator.id) : candidateIds;
      followUpParticipants = nonMod.length > 0 ? nonMod : candidateIds;
    }

    const preAllocatedTopicId = shouldCreateTopic
      ? `topic-${this.host.now().getTime().toString(36)}-${crypto.randomBytes(3).toString("hex")}`
      : existingTopic?.id;

    const messageRound = shouldCreateTopic
      ? 1
      : isFollowUp && existingTopic
        ? existingTopic.round + 1
        : existingTopic
          ? existingTopic.round
          : activeTurnRound;

    const effectiveKind: GroupMessageKind = isFollowUp ? "discussion" : requestedKind;

    const message = this.host.groupChat.appendMessage(cleanWsId, {
      senderType: input.senderType,
      senderId: input.senderId,
      senderName,
      senderTier,
      kind: effectiveKind,
      text: input.text,
      mentions: resolved.mentions,
      mentionNames: resolved.mentionNames,
      ...(resolved.mentionAll ? { mentionAll: true } : {}),
      ...(preAllocatedTopicId ? { topicId: preAllocatedTopicId } : {}),
      ...(messageRound !== undefined ? { round: messageRound } : {}),
      blackboardRefs: input.blackboardRefs,
      taskId: input.taskId,
      hopCount,
    });

    this.host.emitGlobalEvent({
      type: "group_message_created",
      ts: message.ts,
      workspaceId: message.workspaceId,
      messageId: message.id,
      seq: message.seq,
      senderName: message.senderName,
      mentions: message.mentions,
    });

    let activeTopicResult: GroupDiscussionTopic | undefined;
    let wakeTargetIds: string[] = [...message.mentions];
    const wakeSkipped: Array<{ botId: string; reason: string }> = [];

    if (shouldCreateTopic && preAllocatedTopicId) {
      const deadlineAt = new Date(
        this.host.now().getTime() + this.host.discussionGraceTimeoutMs,
      ).toISOString();
      const createdTopic = this.host.groupChat.createTopic(cleanWsId, {
        id: preAllocatedTopicId,
        openingText: message.text,
        openingMessageId: message.id,
        openingSeq: message.seq,
        initiatorType: input.senderType === "bot" ? "bot" : "human",
        initiatorId: input.senderId,
        initiatorName: senderName,
        moderatorBotId: moderator?.id ?? null,
        moderatorBotName: moderator?.name,
        maxRounds: input.maxRounds ?? 1,
        participantBotIds: newTopicParticipants,
        participantNames: newTopicParticipants.map((id) => botMap.get(id)?.name ?? id),
        deadlineAt,
      });
      activeTopicResult = createdTopic;
      this.scheduleDiscussionDeadlineTimer(cleanWsId, createdTopic);
      this.emitGroupTopicUpdated(createdTopic);

      // Only wake non-moderator participants in round 1 (moderator wakes at summary time);
      // still record any paused mentions in wakeSkipped for observability.
      const participantSet = new Set(newTopicParticipants);
      for (const mId of message.mentions) {
        const b = botMap.get(mId);
        if (!b || !b.enabled) {
          wakeSkipped.push({ botId: mId, reason: "recipient_paused" });
        } else if (moderator && mId === moderator.id && !participantSet.has(mId)) {
          wakeSkipped.push({ botId: mId, reason: "deferred_as_moderator" });
        }
      }
      wakeTargetIds = newTopicParticipants;
    } else if (isFollowUp && existingTopic) {
      const deadlineAt = new Date(
        this.host.now().getTime() + this.host.discussionGraceTimeoutMs,
      ).toISOString();
      const reopened = this.host.groupChat.reopenTopicForFollowUp(cleanWsId, existingTopic.id, {
        participantBotIds: followUpParticipants,
        participantNames: followUpParticipants.map((id) => botMap.get(id)?.name ?? id),
        moderatorBotId: moderator?.id ?? existingTopic.moderatorBotId,
        moderatorBotName: moderator?.name ?? existingTopic.moderatorBotName,
        deadlineAt,
      });
      activeTopicResult = reopened;
      this.scheduleDiscussionDeadlineTimer(cleanWsId, reopened);
      this.emitGroupTopicUpdated(reopened);

      const participantSet = new Set(followUpParticipants);
      for (const mId of message.mentions) {
        const b = botMap.get(mId);
        if (!b || !b.enabled) {
          wakeSkipped.push({ botId: mId, reason: "recipient_paused" });
        } else if (moderator && mId === moderator.id && !participantSet.has(mId)) {
          wakeSkipped.push({ botId: mId, reason: "deferred_as_moderator" });
        }
      }
      wakeTargetIds = followUpParticipants;
    } else if (existingTopic) {
      if (isClosingTopicPost) {
        this.clearDiscussionTimer(existingTopic.id);
        const closed = this.host.groupChat.closeTopic(cleanWsId, existingTopic.id, {
          messageId: message.id,
          seq: message.seq,
        });
        if (closed) {
          activeTopicResult = closed.topic;
          if (closed.changed) {
            this.emitGroupTopicUpdated(closed.topic);
          }
        }
        wakeTargetIds = [];
      } else if (
        input.senderType === "bot" &&
        existingTopic.status === "open" &&
        existingTopic.participantBotIds.includes(input.senderId)
      ) {
        const recorded = this.host.groupChat.recordTopicParticipantResponse(
          cleanWsId,
          existingTopic.id,
          input.senderId,
        );
        if (recorded) {
          activeTopicResult = recorded.topic;
          if (recorded.recorded || recorded.transitionedToSummarizing) {
            this.emitGroupTopicUpdated(recorded.topic);
          }
          if (recorded.transitionedToSummarizing) {
            this.clearDiscussionTimer(existingTopic.id);
            this.scheduleDiscussionSummaryWakeup(cleanWsId, recorded.topic, "all_responded");
          }
        }
      }
    }

    // Speaker/Listener policy: unmentioned listeners stay muted (zero tokens);
    // ONLY target Bots within hop budget are woken to speak.
    const wokenBotIds: string[] = [];
    const alreadySkippedIds = new Set(wakeSkipped.map((s) => s.botId));

    for (const targetBotId of wakeTargetIds) {
      const targetBot = this.host.store.getBot(targetBotId);
      if (!targetBot || !targetBot.enabled) {
        if (!alreadySkippedIds.has(targetBotId)) {
          wakeSkipped.push({ botId: targetBotId, reason: "recipient_paused" });
        }
        continue;
      }
      if (this.host.isShuttingDown() || this.host.isHubLocked()) {
        wakeSkipped.push({ botId: targetBotId, reason: "hub_shutting_down_or_locked" });
        continue;
      }
      if (hopCount > this.host.maxAutoWakeHops) {
        this.host.logInfo(
          `项目同步群 @点名 触达防乒乓跳数预算 (hop=${hopCount}/${this.host.maxAutoWakeHops})，消息已入群但暂停自动开麦唤醒`,
          { module: "group-chat", workspaceId: cleanWsId, botId: targetBotId, seq: message.seq },
        );
        wakeSkipped.push({ botId: targetBotId, reason: "hop_budget_exceeded" });
        continue;
      }

      this.scheduleGroupMentionWakeup(cleanWsId, targetBotId, message);
      wokenBotIds.push(targetBotId);
    }

    return {
      message,
      latestSeq: message.seq,
      wokenBotIds,
      wakeSkipped,
      ...(activeTopicResult ? { topic: activeTopicResult } : {}),
      ...(resolved.mentionAllIgnored ? { mentionAllIgnored: true } : {}),
    };
  }

  private scheduleGroupMentionWakeup(
    workspaceId: string,
    botId: string,
    trigger: GroupMessageRecord,
  ): void {
    if (this.host.isShuttingDown() || this.host.isHubLocked()) return;

    const existing = this.pendingGroupMentionWakes.get(botId);
    if (existing) {
      existing.triggers.push(trigger);
      return;
    }

    this.pendingGroupMentionWakes.set(botId, { workspaceId, triggers: [trigger] });

    const task = (async () => {
      let cleared = false;
      try {
        await Promise.resolve();
        await this.host.getOrCreateSlotQueue(botId).catch(() => {});

        const entry = this.pendingGroupMentionWakes.get(botId);
        this.pendingGroupMentionWakes.delete(botId);
        cleared = true;
        if (!entry || entry.triggers.length === 0) return;

        if (this.host.isShuttingDown() || this.host.isHubLocked()) return;
        const latestBot = this.host.store.getBot(botId);
        if (!latestBot || !latestBot.enabled || latestBot.workspaceId !== entry.workspaceId) return;

        await this.withWorkspaceGroupWakeSlot(entry.workspaceId, async () => {
          if (this.host.isShuttingDown() || this.host.isHubLocked()) return;
          const refreshedBot = this.host.store.getBot(botId);
          if (!refreshedBot || !refreshedBot.enabled || refreshedBot.workspaceId !== entry.workspaceId) {
            return;
          }

          const triggers = entry.triggers;
          const latestTrigger = triggers[triggers.length - 1]!;
          const maxHop = triggers.reduce((acc, m) => Math.max(acc, m.hopCount || 1), 1);
          const workspace = this.host.store.getWorkspace(entry.workspaceId);
          const workspaceName = workspace?.name || entry.workspaceId;

          const unread = this.host.groupChat.peekUnreadForBot(entry.workspaceId, botId, {
            botCreatedAt: refreshedBot.createdAt,
          });
          const syncContextBlock =
            unread.messages.length > 0
              ? this.host.groupChat.buildSyncPromptBlock(workspaceName, unread)
              : "";

          const triggerLines = triggers.map((m) => {
            const refs =
              m.blackboardRefs && m.blackboardRefs.length > 0
                ? ` [黑板: ${m.blackboardRefs.join(", ")}]`
                : "";
            return `- [#${m.seq} | ${m.senderName} · ${m.kind}] ${m.text}${refs}`;
          });

          const hasMentionAll = triggers.some((m) => m.mentionAll === true);
          const discussionTrigger = [...triggers]
            .reverse()
            .find((m) => m.kind === "discussion" && m.topicId);

          const disciplineLines: string[] = [];
          if (hasMentionAll) {
            disciplineLines.push(
              `本次为 @全员 并发征集，请仅从你的职责视角简短表态（≤200 字），严禁再次 @全员 或随意连环 @他人。`,
            );
          }
          if (discussionTrigger?.topicId) {
            const roundNum = discussionTrigger.round ?? 1;
            disciplineLines.push(
              `本次为圆桌讨论（topicId=${discussionTrigger.topicId}，第 ${roundNum} 轮），请调用 post_group_message(kind="discussion", topicId=${JSON.stringify(discussionTrigger.topicId)}, text="...") 从你的领域简短发表观点，严禁连环 @ 其他人；全员发言完毕后系统将自动唤醒主持人总结。`,
            );
          }

          const mentionAttrs = [
            `workspace=${JSON.stringify(workspaceName)}`,
            `trigger_seq=${JSON.stringify(String(latestTrigger.seq))}`,
            `from=${JSON.stringify(latestTrigger.senderName)}`,
            ...(hasMentionAll ? [`mention_all="true"`] : []),
            ...(discussionTrigger?.topicId
              ? [
                  `topic_id=${JSON.stringify(discussionTrigger.topicId)}`,
                  `round=${JSON.stringify(String(discussionTrigger.round ?? 1))}`,
                ]
              : []),
          ].join(" ");

          const wakePrompt = [
            syncContextBlock,
            `<project_group_mention ${mentionAttrs}>`,
            `你在项目同步群中被 @ 点名开麦：`,
            ...triggerLines,
            ...disciplineLines,
            `（系统提示：你在本回合的普通文本输出不会自动发送到项目同步群；如需向群里公开回复同步进展或点名下一位成员，请调用 post_group_message，无需公开回复时直接结束回合。）`,
            `</project_group_mention>`,
          ]
            .filter(Boolean)
            .join("\n\n");

          const summaryText = latestTrigger.text.replace(/\s+/g, " ").trim().slice(0, 60);
          const displaySummary =
            triggers.length === 1
              ? `@ [项目同步群 · ${latestTrigger.senderName}] ${summaryText}`
              : `@ [项目同步群 · ${triggers.length} 次点名] 最新来自 ${latestTrigger.senderName}: ${summaryText}`;

          await this.host.dispatchGroupPrompt(
            botId,
            wakePrompt,
            latestTrigger.senderName,
            {
              displayText: displaySummary,
              statusLabel: discussionTrigger?.topicId
                ? `项目同步群圆桌讨论「${latestTrigger.senderName}」邀请你表态…`
                : `项目同步群「${latestTrigger.senderName}」点名你开麦…`,
              eventKind: "relay",
              wakeSource: "group-mention",
              ...(latestTrigger.taskId ? { threadTaskId: latestTrigger.taskId } : {}),
              ...(discussionTrigger?.topicId
                ? {
                    discussionTopicId: discussionTrigger.topicId,
                    discussionRound: discussionTrigger.round ?? 1,
                  }
                : {}),
              sourceMeta: {
                fromBotId: latestTrigger.senderId,
                fromBotName: latestTrigger.senderName,
                subject: summaryText,
                count: triggers.length,
              },
              mailHopCount: maxHop,
            },
          );

          const advanceToSeq = Math.max(unread.latestSeq, latestTrigger.seq);
          this.host.groupChat.advanceBotCursor(entry.workspaceId, botId, advanceToSeq);
        });
      } catch (err) {
        this.host.logErr(`Bot ${botId} 项目同步群 @点名 唤醒执行失败: ${String(err)}`, {
          module: "group-chat",
          botId,
        });
      } finally {
        if (!cleared) {
          this.pendingGroupMentionWakes.delete(botId);
        }
      }
    })();

    this.host.trackWakePromise(task);
  }

  private scheduleDiscussionSummaryWakeup(
    workspaceId: string,
    topic: GroupDiscussionTopic,
    reason: "all_responded" | "timeout" | "manual",
  ): void {
    const moderatorBotId = topic.moderatorBotId;
    if (!moderatorBotId || this.host.isShuttingDown() || this.host.isHubLocked()) return;

    const task = (async () => {
      try {
        await Promise.resolve();
        await this.host.getOrCreateSlotQueue(moderatorBotId).catch(() => {});

        if (this.host.isShuttingDown() || this.host.isHubLocked()) return;
        const modBot = this.host.store.getBot(moderatorBotId);
        if (!modBot || !modBot.enabled || modBot.workspaceId !== workspaceId) return;

        await this.withWorkspaceGroupWakeSlot(workspaceId, async () => {
          if (this.host.isShuttingDown() || this.host.isHubLocked()) return;
          const latestTopic = this.host.groupChat.getTopic(workspaceId, topic.id);
          if (!latestTopic || latestTopic.status !== "summarizing") return;

          const workspace = this.host.store.getWorkspace(workspaceId);
          const workspaceName = workspace?.name || workspaceId;
          const topicMsgs = this.host.groupChat.listMessagesByTopic(workspaceId, latestTopic.id);
          const respondedSet = new Set(latestTopic.respondedBotIds);
          const missingNames = latestTopic.participantBotIds
            .map((id, idx) => ({ id, name: latestTopic.participantNames[idx] ?? id }))
            .filter((p) => !respondedSet.has(p.id))
            .map((p) => p.name);

          const opinionLines = topicMsgs.map((m) => {
            const compact = m.text.replace(/\s+/g, " ").trim().slice(0, 400);
            return `- [#${m.seq} | ${m.senderName} · ${m.kind}${m.round ? ` R${m.round}` : ""}] ${compact}`;
          });

          const reasonLabel =
            reason === "all_responded"
              ? "全员已表态集齐"
              : reason === "timeout"
                ? "等待超时自动兜底"
                : "老板手动触发总结";

          const wakePrompt = [
            `<project_group_discussion_summary workspace=${JSON.stringify(workspaceName)} topic_id=${JSON.stringify(latestTopic.id)} round=${JSON.stringify(String(latestTopic.round))} reason=${JSON.stringify(reason)}>`,
            `你是本项目同步群圆桌讨论的 L1 主持人（触发原因：${reasonLabel}）。`,
            `议题：${latestTopic.title}（第 ${latestTopic.round}/${latestTopic.maxRounds} 轮）`,
            `已发言进度：${latestTopic.respondedBotIds.length}/${latestTopic.participantBotIds.length}`,
            ...(missingNames.length > 0 ? [`超时未发言成员：${missingNames.join("、")}`] : []),
            `本议题全部发言记录：`,
            ...(opinionLines.length > 0 ? opinionLines : ["（暂无发言记录）"]),
            `请综合各方观点，调用 post_group_message(kind="decision", topicId=${JSON.stringify(latestTopic.id)}, text="...") 发布清晰结论以自动闭环本议题；如确需第 2 轮补充讨论（仅当 round < 2），可带 followUp=true 追问。`,
            `</project_group_discussion_summary>`,
          ].join("\n");

          await this.host.dispatchGroupPrompt(
            moderatorBotId,
            wakePrompt,
            "system:discussion",
            {
              displayText: `[圆桌总结 · ${latestTopic.title}] ${reasonLabel}（已发言 ${latestTopic.respondedBotIds.length}/${latestTopic.participantBotIds.length}）`,
              statusLabel: `圆桌讨论「${latestTopic.title}」待你作为主持人总结…`,
              eventKind: "relay",
              wakeSource: "group-mention",
              discussionTopicId: latestTopic.id,
              discussionRound: latestTopic.round,
              sourceMeta: {
                fromBotId: latestTopic.initiatorId,
                fromBotName: latestTopic.initiatorName,
                subject: latestTopic.title,
              },
              mailHopCount: 1,
            },
          );

          const latestSeq = this.host.groupChat.getLatestSeq(workspaceId);
          if (latestSeq > 0) {
            this.host.groupChat.advanceBotCursor(workspaceId, moderatorBotId, latestSeq);
          }
        });
      } catch (err) {
        this.host.logErr(`Bot ${moderatorBotId} 圆桌主持人总结唤醒失败: ${String(err)}`, {
          module: "group-chat",
          botId: moderatorBotId,
          topicId: topic.id,
        });
      }
    })();

    this.host.trackWakePromise(task);
  }
}
