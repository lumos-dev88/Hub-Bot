/**
 * Hub-Bot — Workspace Two-Tier Project Group Channels & Roundtable Coordinator (HUB-18, HUB-20, HUB-45)
 *
 * Extracted from `BotRuntimeManager` via explicit host dependency injection
 * (ZERO imports of `manager.ts` — strictly acyclic).
 *
 * Two-tier channels per isolated workspace:
 *   - `global` (`# 项目大群`): project-wide channel; multi-L1 `@全员` by L1 only wakes peer enabled L1s
 *   - `dept:<leaderBotId>` (`# <L1名称> · 部门群`): per-L1 reporting-tree department channel;
 *     cross-dept read-only (posting returns 403), `@Bot` / `@全员` strictly scoped to department members.
 */

import crypto from "node:crypto";
import { AppError } from "../core/http.js";
import type { LogContext } from "../core/logger.js";
import {
  GLOBAL_GROUP_CHANNEL_ID,
  MAX_DISCUSSION_ROUNDS,
  assertValidGroupChannelId,
  makeDepartmentChannelId,
  parseDepartmentChannelLeaderId,
  resolveGroupMentions,
  type GroupBotCursorStatus,
  type GroupChannelScope,
  type GroupChannelSummary,
  type GroupDiscussionTopic,
  type GroupMessageKind,
  type GroupMessageRecord,
  type WorkspaceGroupChatStore,
} from "./group-chat.js";
import { listDepartmentMembers, resolveDepartmentLeaderId } from "./org-hierarchy.js";
import type { BotStore } from "./store.js";
import type { BotRecord, BotRoleTier, HubGlobalEvent } from "./types.js";

export const MY_DEPT_CHANNEL_ALIAS = "my_dept" as const;

export interface ResolvedGroupChannelContext {
  channelId: string;
  channelScope: GroupChannelScope;
  channelName: string;
  leaderBot: BotRecord | null;
  members: BotRecord[];
}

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
    groupChannelId?: string;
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
      groupChannelId?: string;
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
    { workspaceId: string; channelId: string; botId: string; triggers: GroupMessageRecord[] }
  >();
  private readonly groupWakeGates = new Map<
    string,
    { active: number; waiters: Array<() => void> }
  >();
  private readonly discussionTimers = new Map<
    string,
    { workspaceId: string; channelId: string; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(host: GroupChatCoordinatorHost) {
    this.host = host;
  }

  hasPendingGroupMentionWake(botId: string): boolean {
    const prefix = `${botId}::`;
    for (const key of this.pendingGroupMentionWakes.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }

  private collectAllWorkspaceChannelIds(workspaceId: string): string[] {
    const ids = new Set<string>([GLOBAL_GROUP_CHANNEL_ID]);
    for (const chId of this.host.groupChat.listExistingChannelIds(workspaceId)) {
      ids.add(chId);
    }
    for (const bot of this.host.store.listBots(workspaceId)) {
      if (bot.tier === "leader") {
        ids.add(makeDepartmentChannelId(bot.id));
      }
    }
    return [...ids];
  }

  getDiscussionDiagnostics(): { openCount: number; summarizingCount: number } {
    let openCount = 0;
    let summarizingCount = 0;
    for (const ws of this.host.store.listWorkspaces()) {
      for (const chId of this.collectAllWorkspaceChannelIds(ws.id)) {
        const topics = this.host.groupChat.listActiveAndRecentTopics(ws.id, 0, chId);
        for (const topic of topics) {
          if (topic.status === "open") openCount++;
          else if (topic.status === "summarizing") summarizingCount++;
        }
      }
    }
    return { openCount, summarizingCount };
  }

  listWorkspaceGroupChannels(workspaceId: string): GroupChannelSummary[] {
    const cleanWsId = workspaceId.trim();
    if (!this.host.store.getWorkspace(cleanWsId)) {
      throw AppError.notFound("WORKSPACE_NOT_FOUND", `顶层项目不存在: ${cleanWsId}`);
    }

    const allBots = this.host.store.listBots(cleanWsId);
    const globalTopics = this.host.groupChat.listActiveAndRecentTopics(
      cleanWsId,
      0,
      GLOBAL_GROUP_CHANNEL_ID,
    );
    const channels: GroupChannelSummary[] = [
      {
        id: GLOBAL_GROUP_CHANNEL_ID,
        scope: "global",
        name: "项目大群",
        description: "项目公共里程碑、上线通告、日报与跨部门 L1 圆桌",
        memberCount: allBots.length,
        latestSeq: this.host.groupChat.getLatestSeq(cleanWsId, GLOBAL_GROUP_CHANNEL_ID),
        activeTopicCount: globalTopics.filter(
          (t) => t.status === "open" || t.status === "summarizing",
        ).length,
      },
    ];

    const leaders = allBots
      .filter((b) => b.tier === "leader")
      .sort((a, b) => {
        const enabledDiff = Number(b.enabled) - Number(a.enabled);
        if (enabledDiff !== 0) return enabledDiff;
        return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
      });

    for (const leader of leaders) {
      const chId = makeDepartmentChannelId(leader.id);
      const members = listDepartmentMembers(this.host.store, cleanWsId, leader.id, allBots);
      const topics = this.host.groupChat.listActiveAndRecentTopics(cleanWsId, 0, chId);
      channels.push({
        id: chId,
        scope: "department",
        name: `${leader.name} · 部门群`,
        description: `${leader.name} 汇报树专属协作群（本部门可写，跨部门只读）`,
        leaderBotId: leader.id,
        leaderName: leader.name,
        memberCount: members.length,
        latestSeq: this.host.groupChat.getLatestSeq(cleanWsId, chId),
        activeTopicCount: topics.filter(
          (t) => t.status === "open" || t.status === "summarizing",
        ).length,
      });
    }

    return channels;
  }

  resolveChannelContext(
    workspaceId: string,
    rawChannelId?: string,
    opts?: { callerBotId?: string; allowMyDeptAlias?: boolean },
  ): ResolvedGroupChannelContext {
    const cleanWsId = workspaceId.trim();
    const trimmedRaw = rawChannelId?.trim();
    let effectiveRaw = trimmedRaw;

    if (trimmedRaw === MY_DEPT_CHANNEL_ALIAS) {
      if (!opts?.allowMyDeptAlias || !opts.callerBotId) {
        throw AppError.badRequest(
          `频道别名 "my_dept" 仅支持 Bot MCP 调用时解析`,
          "VALIDATION_ERROR",
          { field: "channelId" },
        );
      }
      const deptLeaderId = resolveDepartmentLeaderId(this.host.store, cleanWsId, opts.callerBotId);
      if (!deptLeaderId) {
        throw AppError.badRequest(
          "当前 Bot 未归属任何部门 L1 汇报链，无法定位 my_dept 部门群",
          "VALIDATION_ERROR",
          { field: "channelId" },
        );
      }
      effectiveRaw = makeDepartmentChannelId(deptLeaderId);
    }

    const channelId = assertValidGroupChannelId(effectiveRaw);
    const allBots = this.host.store.listBots(cleanWsId);

    if (channelId === GLOBAL_GROUP_CHANNEL_ID) {
      return {
        channelId: GLOBAL_GROUP_CHANNEL_ID,
        channelScope: "global",
        channelName: "项目大群",
        leaderBot: null,
        members: allBots,
      };
    }

    const leaderId = parseDepartmentChannelLeaderId(channelId);
    const leaderBot = leaderId ? this.host.store.getBot(leaderId) : null;
    if (!leaderBot || leaderBot.workspaceId !== cleanWsId || leaderBot.tier !== "leader") {
      throw AppError.notFound("BOT_NOT_FOUND", `部门群不存在或归属 L1 无效: ${channelId}`);
    }

    const members = listDepartmentMembers(this.host.store, cleanWsId, leaderBot.id, allBots);
    return {
      channelId,
      channelScope: "department",
      channelName: `${leaderBot.name} · 部门群`,
      leaderBot,
      members,
    };
  }

  private resolveChannelNameSafe(workspaceId: string, channelId: string): string {
    if (channelId === GLOBAL_GROUP_CHANNEL_ID) return "项目大群";
    const leaderId = parseDepartmentChannelLeaderId(channelId);
    const leader = leaderId ? this.host.store.getBot(leaderId) : null;
    if (leader && leader.workspaceId === workspaceId) {
      return `${leader.name} · 部门群`;
    }
    return `部门群 (${leaderId ?? channelId})`;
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
      channelId: topic.channelId || GLOBAL_GROUP_CHANNEL_ID,
      topicId: topic.id,
      status: topic.status,
      round: topic.round,
    });
  }

  private findChannelModerator(
    workspaceId: string,
    channelId: string,
    preferredInitiatorLeader?: BotRecord | null,
  ): BotRecord | null {
    if (channelId !== GLOBAL_GROUP_CHANNEL_ID) {
      const leaderId = parseDepartmentChannelLeaderId(channelId);
      if (!leaderId) return null;
      const leader = this.host.store.getBot(leaderId);
      return leader && leader.enabled && leader.workspaceId === workspaceId && leader.tier === "leader"
        ? leader
        : null;
    }
    if (
      preferredInitiatorLeader &&
      preferredInitiatorLeader.enabled &&
      preferredInitiatorLeader.workspaceId === workspaceId &&
      preferredInitiatorLeader.tier === "leader"
    ) {
      return preferredInitiatorLeader;
    }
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
      for (const chId of this.collectAllWorkspaceChannelIds(ws.id)) {
        const topics = this.host.groupChat.listActiveAndRecentTopics(ws.id, 0, chId);
        for (const topic of topics) {
          if (topic.status !== "open") continue;
          const deadlineMs = Date.parse(topic.deadlineAt);
          if (Number.isFinite(deadlineMs) && deadlineMs > nowMs) {
            this.scheduleDiscussionDeadlineTimer(ws.id, chId, topic);
            restored++;
          } else {
            this.clearDiscussionTimer(topic.id);
            const timer = setTimeout(() => {
              this.discussionTimers.delete(topic.id);
              this.handleDiscussionDeadlineTimeout(ws.id, chId, topic.id);
            }, 200);
            if (typeof timer.unref === "function") {
              timer.unref();
            }
            this.discussionTimers.set(topic.id, { workspaceId: ws.id, channelId: chId, timer });
            expiredTriggered++;
          }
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

  private scheduleDiscussionDeadlineTimer(
    workspaceId: string,
    channelId: string,
    topic: GroupDiscussionTopic,
  ): void {
    this.clearDiscussionTimer(topic.id);
    if (this.host.isShuttingDown() || topic.status !== "open") return;

    const deadlineMs = Date.parse(topic.deadlineAt);
    const delayMs = Number.isFinite(deadlineMs)
      ? Math.max(10, deadlineMs - this.host.now().getTime())
      : this.host.discussionGraceTimeoutMs;

    const timer = setTimeout(() => {
      this.discussionTimers.delete(topic.id);
      this.handleDiscussionDeadlineTimeout(workspaceId, channelId, topic.id);
    }, delayMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
    this.discussionTimers.set(topic.id, { workspaceId, channelId, timer });
  }

  private handleDiscussionDeadlineTimeout(
    workspaceId: string,
    channelId: string,
    topicId: string,
  ): void {
    if (this.host.isShuttingDown() || this.host.isHubLocked()) return;

    const existing = this.host.groupChat.getTopic(workspaceId, topicId, channelId);
    if (!existing || existing.status !== "open") return;

    const moderator =
      (existing.moderatorBotId ? this.host.store.getBot(existing.moderatorBotId) : null) ??
      this.findChannelModerator(workspaceId, channelId);
    const activeModerator =
      moderator && moderator.enabled && moderator.workspaceId === workspaceId ? moderator : null;

    if (!activeModerator) {
      return;
    }

    const flipped = this.host.groupChat.transitionTopicToSummarizing(
      workspaceId,
      topicId,
      {
        botId: activeModerator.id,
        botName: activeModerator.name,
      },
      channelId,
    );
    if (!flipped || !flipped.transitioned) return;

    this.emitGroupTopicUpdated(flipped.topic);
    this.scheduleDiscussionSummaryWakeup(workspaceId, channelId, flipped.topic, "timeout");
  }

  private locateTopicChannel(
    workspaceId: string,
    topicId: string,
    explicitChannelId?: string,
  ): { channelId: string; topic: GroupDiscussionTopic } | null {
    if (explicitChannelId?.trim()) {
      const chId = assertValidGroupChannelId(explicitChannelId);
      const found = this.host.groupChat.getTopic(workspaceId, topicId, chId);
      return found ? { channelId: chId, topic: found } : null;
    }
    for (const chId of this.collectAllWorkspaceChannelIds(workspaceId)) {
      const found = this.host.groupChat.getTopic(workspaceId, topicId, chId);
      if (found) return { channelId: chId, topic: found };
    }
    return null;
  }

  listWorkspaceGroupMessages(
    workspaceId: string,
    opts?: { channelId?: string; sinceSeq?: number; limit?: number },
  ): {
    workspaceId: string;
    channelId: string;
    channelName: string;
    channelScope: GroupChannelScope;
    leaderBotId?: string;
    latestSeq: number;
    messages: GroupMessageRecord[];
    members: GroupBotCursorStatus[];
    activeTopics: GroupDiscussionTopic[];
    channels: GroupChannelSummary[];
  } {
    const cleanWsId = workspaceId.trim();
    if (!this.host.store.getWorkspace(cleanWsId)) {
      throw AppError.notFound("WORKSPACE_NOT_FOUND", `顶层项目不存在: ${cleanWsId}`);
    }
    const chCtx = this.resolveChannelContext(cleanWsId, opts?.channelId);
    const listed = this.host.groupChat.listMessages(cleanWsId, {
      channelId: chCtx.channelId,
      sinceSeq: opts?.sinceSeq,
      limit: opts?.limit,
    });
    const members = this.host.groupChat.listCursorStatuses(cleanWsId, chCtx.members, chCtx.channelId);
    const activeTopics = this.host.groupChat.listActiveAndRecentTopics(cleanWsId, 5, chCtx.channelId);
    const channels = this.listWorkspaceGroupChannels(cleanWsId);

    return {
      workspaceId: listed.workspaceId,
      channelId: chCtx.channelId,
      channelName: chCtx.channelName,
      channelScope: chCtx.channelScope,
      ...(chCtx.leaderBot ? { leaderBotId: chCtx.leaderBot.id } : {}),
      latestSeq: listed.latestSeq,
      messages: listed.messages,
      members,
      activeTopics,
      channels,
    };
  }

  readBotGroupMessages(
    botId: string,
    opts?: { channelId?: string; sinceSeq?: number; limit?: number; unreadOnly?: boolean },
  ): {
    workspaceId: string;
    channelId: string;
    channelName: string;
    latestSeq: number;
    myLastReadSeq: number;
    unreadCount: number;
    messages: GroupMessageRecord[];
    channels: GroupChannelSummary[];
  } {
    const bot = this.host.store.getBot(botId);
    if (!bot) {
      throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    }
    const workspaceId = bot.workspaceId;
    const chCtx = this.resolveChannelContext(workspaceId, opts?.channelId, {
      callerBotId: bot.id,
      allowMyDeptAlias: true,
    });
    const myLastReadSeq = this.host.groupChat.getBotCursor(workspaceId, bot.id, chCtx.channelId);
    const unreadInfo = this.host.groupChat.peekUnreadForBot(workspaceId, bot.id, {
      channelId: chCtx.channelId,
      botCreatedAt: bot.createdAt,
      maxMessages: Math.min(200, Math.max(1, opts?.limit ?? 30)),
    });
    const channels = this.listWorkspaceGroupChannels(workspaceId);

    if (opts?.unreadOnly) {
      return {
        workspaceId,
        channelId: chCtx.channelId,
        channelName: chCtx.channelName,
        latestSeq: unreadInfo.latestSeq,
        myLastReadSeq,
        unreadCount: unreadInfo.totalUnread,
        messages: unreadInfo.messages,
        channels,
      };
    }

    const listed = this.host.groupChat.listMessages(workspaceId, {
      channelId: chCtx.channelId,
      sinceSeq: opts?.sinceSeq,
      limit: Math.min(100, Math.max(1, opts?.limit ?? 30)),
    });
    return {
      workspaceId,
      channelId: chCtx.channelId,
      channelName: chCtx.channelName,
      latestSeq: listed.latestSeq,
      myLastReadSeq,
      unreadCount: unreadInfo.totalUnread,
      messages: listed.messages,
      channels,
    };
  }

  summarizeWorkspaceGroupTopic(
    workspaceId: string,
    topicId: string,
    channelId?: string,
  ): { topic: GroupDiscussionTopic; triggered: boolean } {
    if (this.host.isHubLocked()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止触发圆桌总结");
    }
    const cleanWsId = workspaceId.trim();
    if (!this.host.store.getWorkspace(cleanWsId)) {
      throw AppError.notFound("WORKSPACE_NOT_FOUND", `顶层项目不存在: ${cleanWsId}`);
    }
    const cleanTopicId = topicId.trim();
    const located = this.locateTopicChannel(cleanWsId, cleanTopicId, channelId);
    if (!located) {
      throw AppError.notFound("TOPIC_NOT_FOUND", `讨论议题不存在: ${cleanTopicId}`);
    }
    const { channelId: resolvedChannelId, topic: existing } = located;
    if (existing.status !== "open") {
      return { topic: existing, triggered: false };
    }

    const preferredMod = existing.moderatorBotId ? this.host.store.getBot(existing.moderatorBotId) : null;
    const moderator =
      preferredMod && preferredMod.enabled && preferredMod.workspaceId === cleanWsId
        ? preferredMod
        : this.findChannelModerator(cleanWsId, resolvedChannelId);
    if (!moderator) {
      throw AppError.badRequest(
        "当前频道无可用的已启用 L1 主持人，无法触发总结",
        "NO_MODERATOR_AVAILABLE",
        { workspaceId: cleanWsId, channelId: resolvedChannelId, topicId: cleanTopicId },
      );
    }

    const flipped = this.host.groupChat.transitionTopicToSummarizing(
      cleanWsId,
      cleanTopicId,
      {
        botId: moderator.id,
        botName: moderator.name,
      },
      resolvedChannelId,
    );
    if (!flipped || !flipped.transitioned) {
      return { topic: flipped?.topic ?? existing, triggered: false };
    }

    this.clearDiscussionTimer(cleanTopicId);
    this.emitGroupTopicUpdated(flipped.topic);
    this.scheduleDiscussionSummaryWakeup(cleanWsId, resolvedChannelId, flipped.topic, "manual");
    return { topic: flipped.topic, triggered: true };
  }

  closeWorkspaceGroupTopic(
    workspaceId: string,
    topicId: string,
    channelId?: string,
  ): { topic: GroupDiscussionTopic } {
    if (this.host.isHubLocked()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止结束圆桌议题");
    }
    const cleanWsId = workspaceId.trim();
    if (!this.host.store.getWorkspace(cleanWsId)) {
      throw AppError.notFound("WORKSPACE_NOT_FOUND", `顶层项目不存在: ${cleanWsId}`);
    }
    const cleanTopicId = topicId.trim();
    const located = this.locateTopicChannel(cleanWsId, cleanTopicId, channelId);
    if (!located) {
      throw AppError.notFound("TOPIC_NOT_FOUND", `讨论议题不存在: ${cleanTopicId}`);
    }

    this.clearDiscussionTimer(cleanTopicId);
    const closed = this.host.groupChat.closeTopic(cleanWsId, cleanTopicId, undefined, located.channelId);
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
    channelId?: string;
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
    channelId: string;
    channelName: string;
    latestSeq: number;
    wokenBotIds: string[];
    wakeSkipped: Array<{ botId: string; reason: string }>;
    topic?: GroupDiscussionTopic;
    mentionAllIgnored?: boolean;
  } {
    if (this.host.isHubLocked()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止向项目群聊发言");
    }

    const cleanWsId = input.workspaceId.trim();
    if (!this.host.store.getWorkspace(cleanWsId)) {
      throw AppError.notFound("WORKSPACE_NOT_FOUND", `顶层项目不存在: ${cleanWsId}`);
    }

    let senderName = input.senderName?.trim() || "老板";
    let senderTier: BotRoleTier | "human" = "human";
    let senderBot: BotRecord | null = null;
    let hopCount = 1;
    let excludeBotId: string | undefined;
    let activeTurnTopicId: string | undefined;
    let activeTurnRound: number | undefined;
    let activeTurnChannelId: string | undefined;

    if (input.senderType === "bot") {
      senderBot = this.host.store.getBot(input.senderId) ?? null;
      if (!senderBot) {
        throw AppError.notFound("BOT_NOT_FOUND", `发言方 Bot 不存在: ${input.senderId}`);
      }
      if (senderBot.workspaceId !== cleanWsId) {
        throw AppError.forbidden("禁止跨项目向其他项目的群聊发言");
      }
      senderName = senderBot.name;
      senderTier = senderBot.tier;
      const activeTurn = this.host.getActiveTurnMeta(senderBot.id);
      const currentTurnHop = activeTurn?.mailHopCount ?? 0;
      hopCount = currentTurnHop + 1;
      excludeBotId = senderBot.id;
      activeTurnTopicId = activeTurn?.discussionTopicId;
      activeTurnRound = activeTurn?.discussionRound;
      activeTurnChannelId = activeTurn?.groupChannelId;
    } else if (input.senderType === "system") {
      senderName = input.senderName?.trim() || "系统";
      senderTier = "human";
    }

    // Channel resolution: explicit channelId > active group wake turn channelId > global
    const rawChannelInput = input.channelId?.trim() || activeTurnChannelId || GLOBAL_GROUP_CHANNEL_ID;
    const chCtx = this.resolveChannelContext(cleanWsId, rawChannelInput, {
      callerBotId: senderBot?.id,
      allowMyDeptAlias: input.senderType === "bot",
    });

    // Department channel write ACL: ONLY L0 human/system or members of that department may post
    if (chCtx.channelScope === "department" && input.senderType === "bot" && senderBot) {
      const senderDeptLeaderId = resolveDepartmentLeaderId(
        this.host.store,
        cleanWsId,
        senderBot.id,
      );
      if (senderDeptLeaderId !== chCtx.leaderBot!.id) {
        throw AppError.forbidden(
          `跨部门群聊仅支持只读：当前 Bot 不属于「${chCtx.channelName}」，无权在该部门群发言`,
        );
      }
    }

    const allowMentionAll =
      chCtx.channelScope === "department"
        ? input.senderType === "human" ||
          (input.senderType === "bot" && senderBot?.id === chCtx.leaderBot!.id)
        : input.senderType === "human" || (input.senderType === "bot" && senderTier === "leader");
    const canManageDiscussion = allowMentionAll;

    const requestedKind: GroupMessageKind = input.kind ?? "update";
    const explicitTopicId = input.topicId?.trim() || undefined;
    const isFollowUp = input.followUp === true;

    if (isFollowUp) {
      if (!canManageDiscussion) {
        throw AppError.forbidden("仅老板或归属 L1 领导人可对圆桌议题发起追问");
      }
      if (!explicitTopicId) {
        throw AppError.badRequest("followUp=true 时必须提供 topicId", "VALIDATION_ERROR", {
          field: "topicId",
        });
      }
    }

    // Only backfill topicId from activeTurn when posting to the same channel
    const effectiveTopicId =
      explicitTopicId ??
      (activeTurnTopicId && (!activeTurnChannelId || activeTurnChannelId === chCtx.channelId)
        ? activeTurnTopicId
        : undefined);
    const existingTopic = effectiveTopicId
      ? this.host.groupChat.getTopic(cleanWsId, effectiveTopicId, chCtx.channelId)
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

    // Scoped mention & anti-avalanche `@全员` candidate pools
    const mentionPool = chCtx.members;
    let mentionAllPool: readonly BotRecord[] = chCtx.members;
    if (chCtx.channelScope === "global" && input.senderType === "bot" && senderTier === "leader") {
      const enabledLeaders = chCtx.members.filter((b) => b.tier === "leader" && b.enabled);
      if (enabledLeaders.length >= 2) {
        // Multi-L1 anti-avalanche: L1 `@全员` in global channel wakes ONLY peer enabled L1 leaders
        mentionAllPool = enabledLeaders;
      }
    }

    const botMap = new Map(mentionPool.map((b) => [b.id, b]));
    const resolved = isClosingTopicPost
      ? {
          mentions: [] as string[],
          mentionNames: [] as string[],
          mentionAll: false,
          mentionAllIgnored: false,
        }
      : resolveGroupMentions({
          text: input.text,
          explicitMentions: input.mentions,
          workspaceBots: mentionPool,
          mentionAllEligibleBots: mentionAllPool,
          workspaceId: cleanWsId,
          excludeBotId,
          allowMentionAll,
        });

    const moderator = this.findChannelModerator(
      cleanWsId,
      chCtx.channelId,
      input.senderType === "bot" && senderTier === "leader" ? senderBot : null,
    );

    const enabledMentionTargets = resolved.mentions.filter((id) => {
      const b = botMap.get(id);
      return Boolean(b && b.enabled);
    });

    const opensNewTopic =
      requestedKind === "discussion" &&
      !effectiveTopicId &&
      canManageDiscussion &&
      enabledMentionTargets.length > 0;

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
      channelId: chCtx.channelId,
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
      channelId: chCtx.channelId,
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
        channelId: chCtx.channelId,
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
      this.scheduleDiscussionDeadlineTimer(cleanWsId, chCtx.channelId, createdTopic);
      this.emitGroupTopicUpdated(createdTopic);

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
      const reopened = this.host.groupChat.reopenTopicForFollowUp(
        cleanWsId,
        existingTopic.id,
        {
          participantBotIds: followUpParticipants,
          participantNames: followUpParticipants.map((id) => botMap.get(id)?.name ?? id),
          moderatorBotId: moderator?.id ?? existingTopic.moderatorBotId,
          moderatorBotName: moderator?.name ?? existingTopic.moderatorBotName,
          deadlineAt,
        },
        chCtx.channelId,
      );
      activeTopicResult = reopened;
      this.scheduleDiscussionDeadlineTimer(cleanWsId, chCtx.channelId, reopened);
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
        const closed = this.host.groupChat.closeTopic(
          cleanWsId,
          existingTopic.id,
          { messageId: message.id, seq: message.seq },
          chCtx.channelId,
        );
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
          chCtx.channelId,
        );
        if (recorded) {
          activeTopicResult = recorded.topic;
          if (recorded.recorded || recorded.transitionedToSummarizing) {
            this.emitGroupTopicUpdated(recorded.topic);
          }
          if (recorded.transitionedToSummarizing) {
            this.clearDiscussionTimer(existingTopic.id);
            this.scheduleDiscussionSummaryWakeup(
              cleanWsId,
              chCtx.channelId,
              recorded.topic,
              "all_responded",
            );
          }
        }
      }
    }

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
          `项目群聊 @点名 触达防乒乓跳数预算 (hop=${hopCount}/${this.host.maxAutoWakeHops})，消息已入群但暂停自动开麦唤醒`,
          {
            module: "group-chat",
            workspaceId: cleanWsId,
            channelId: chCtx.channelId,
            botId: targetBotId,
            seq: message.seq,
          },
        );
        wakeSkipped.push({ botId: targetBotId, reason: "hop_budget_exceeded" });
        continue;
      }

      this.scheduleGroupMentionWakeup(cleanWsId, chCtx.channelId, chCtx.channelName, targetBotId, message);
      wokenBotIds.push(targetBotId);
    }

    return {
      message,
      channelId: chCtx.channelId,
      channelName: chCtx.channelName,
      latestSeq: message.seq,
      wokenBotIds,
      wakeSkipped,
      ...(activeTopicResult ? { topic: activeTopicResult } : {}),
      ...(resolved.mentionAllIgnored ? { mentionAllIgnored: true } : {}),
    };
  }

  private scheduleGroupMentionWakeup(
    workspaceId: string,
    channelId: string,
    channelName: string,
    botId: string,
    trigger: GroupMessageRecord,
  ): void {
    if (this.host.isShuttingDown() || this.host.isHubLocked()) return;

    const wakeKey = `${botId}::${channelId}`;
    const existing = this.pendingGroupMentionWakes.get(wakeKey);
    if (existing) {
      existing.triggers.push(trigger);
      return;
    }

    this.pendingGroupMentionWakes.set(wakeKey, {
      workspaceId,
      channelId,
      botId,
      triggers: [trigger],
    });

    const task = (async () => {
      let cleared = false;
      try {
        await Promise.resolve();
        await this.host.getOrCreateSlotQueue(botId).catch(() => {});

        const entry = this.pendingGroupMentionWakes.get(wakeKey);
        this.pendingGroupMentionWakes.delete(wakeKey);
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
          const resolvedChannelName =
            channelName || this.resolveChannelNameSafe(entry.workspaceId, entry.channelId);

          const unread = this.host.groupChat.peekUnreadForBot(entry.workspaceId, botId, {
            channelId: entry.channelId,
            botCreatedAt: refreshedBot.createdAt,
          });
          const syncContextBlock =
            unread.messages.length > 0
              ? this.host.groupChat.buildSyncPromptBlock(workspaceName, unread, {
                  channelId: entry.channelId,
                  channelName: resolvedChannelName,
                })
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
              `本次为圆桌讨论（频道=${resolvedChannelName} / ${entry.channelId}，topicId=${discussionTrigger.topicId}，第 ${roundNum} 轮），请调用 post_group_message(channelId=${JSON.stringify(entry.channelId)}, kind="discussion", topicId=${JSON.stringify(discussionTrigger.topicId)}, text="...") 从你的领域简短发表观点，严禁连环 @ 其他人；全员发言完毕后系统将自动唤醒主持人总结。`,
            );
          }

          const mentionAttrs = [
            `workspace=${JSON.stringify(workspaceName)}`,
            `channel=${JSON.stringify(entry.channelId)}`,
            `channel_name=${JSON.stringify(resolvedChannelName)}`,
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
            `你在「# ${resolvedChannelName}」（channelId=${entry.channelId}）中被 @ 点名开麦：`,
            ...triggerLines,
            ...disciplineLines,
            `（系统提示：你在本回合的普通文本输出不会自动发送到群聊；如需公开回复请调用 post_group_message（默认自动保持同频道 channelId=${JSON.stringify(entry.channelId)}），无需公开回复时直接结束回合。）`,
            `</project_group_mention>`,
          ]
            .filter(Boolean)
            .join("\n\n");

          const summaryText = latestTrigger.text.replace(/\s+/g, " ").trim().slice(0, 60);
          const displaySummary =
            triggers.length === 1
              ? `@ [${resolvedChannelName} · ${latestTrigger.senderName}] ${summaryText}`
              : `@ [${resolvedChannelName} · ${triggers.length} 次点名] 最新来自 ${latestTrigger.senderName}: ${summaryText}`;

          await this.host.dispatchGroupPrompt(
            botId,
            wakePrompt,
            latestTrigger.senderName,
            {
              displayText: displaySummary,
              statusLabel: discussionTrigger?.topicId
                ? `${resolvedChannelName}圆桌讨论「${latestTrigger.senderName}」邀请你表态…`
                : `${resolvedChannelName}「${latestTrigger.senderName}」点名你开麦…`,
              eventKind: "relay",
              wakeSource: "group-mention",
              groupChannelId: entry.channelId,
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
          this.host.groupChat.advanceBotCursor(
            entry.workspaceId,
            botId,
            advanceToSeq,
            entry.channelId,
          );
        });
      } catch (err) {
        this.host.logErr(`Bot ${botId} 群聊频道 ${channelId} @点名 唤醒执行失败: ${String(err)}`, {
          module: "group-chat",
          botId,
          channelId,
        });
      } finally {
        if (!cleared) {
          this.pendingGroupMentionWakes.delete(wakeKey);
        }
      }
    })();

    this.host.trackWakePromise(task);
  }

  private scheduleDiscussionSummaryWakeup(
    workspaceId: string,
    channelId: string,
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
          const latestTopic = this.host.groupChat.getTopic(workspaceId, topic.id, channelId);
          if (!latestTopic || latestTopic.status !== "summarizing") return;

          const workspace = this.host.store.getWorkspace(workspaceId);
          const workspaceName = workspace?.name || workspaceId;
          const channelName = this.resolveChannelNameSafe(workspaceId, channelId);
          const topicMsgs = this.host.groupChat.listMessagesByTopic(
            workspaceId,
            latestTopic.id,
            channelId,
          );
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
            `<project_group_discussion_summary workspace=${JSON.stringify(workspaceName)} channel=${JSON.stringify(channelId)} channel_name=${JSON.stringify(channelName)} topic_id=${JSON.stringify(latestTopic.id)} round=${JSON.stringify(String(latestTopic.round))} reason=${JSON.stringify(reason)}>`,
            `你是「# ${channelName}」（channelId=${channelId}）圆桌讨论的 L1 主持人（触发原因：${reasonLabel}）。`,
            `议题：${latestTopic.title}（第 ${latestTopic.round}/${latestTopic.maxRounds} 轮）`,
            `已发言进度：${latestTopic.respondedBotIds.length}/${latestTopic.participantBotIds.length}`,
            ...(missingNames.length > 0 ? [`超时未发言成员：${missingNames.join("、")}`] : []),
            `本议题全部发言记录：`,
            ...(opinionLines.length > 0 ? opinionLines : ["（暂无发言记录）"]),
            `请综合各方观点，调用 post_group_message(channelId=${JSON.stringify(channelId)}, kind="decision", topicId=${JSON.stringify(latestTopic.id)}, text="...") 发布清晰结论以自动闭环本议题；如确需第 2 轮补充讨论（仅当 round < 2），可带 followUp=true 追问。`,
            `</project_group_discussion_summary>`,
          ].join("\n");

          await this.host.dispatchGroupPrompt(
            moderatorBotId,
            wakePrompt,
            "system:discussion",
            {
              displayText: `[圆桌总结 · ${channelName} · ${latestTopic.title}] ${reasonLabel}（已发言 ${latestTopic.respondedBotIds.length}/${latestTopic.participantBotIds.length}）`,
              statusLabel: `${channelName}圆桌讨论「${latestTopic.title}」待你作为主持人总结…`,
              eventKind: "relay",
              wakeSource: "group-mention",
              groupChannelId: channelId,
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

          const latestSeq = this.host.groupChat.getLatestSeq(workspaceId, channelId);
          if (latestSeq > 0) {
            this.host.groupChat.advanceBotCursor(workspaceId, moderatorBotId, latestSeq, channelId);
          }
        });
      } catch (err) {
        this.host.logErr(`Bot ${moderatorBotId} 频道 ${channelId} 圆桌主持人总结唤醒失败: ${String(err)}`, {
          module: "group-chat",
          botId: moderatorBotId,
          channelId,
          topicId: topic.id,
        });
      }
    })();

    this.host.trackWakePromise(task);
  }
}
