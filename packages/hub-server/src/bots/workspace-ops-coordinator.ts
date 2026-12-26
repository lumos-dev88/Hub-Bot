/**
 * Hub-Bot — Workspace Operations Coordinator (Multi-Dimensional Tables & Global Announcements)
 *
 * Extracted from `BotRuntimeManager` via explicit host dependency injection
 * (ZERO imports of `manager.ts` — strictly acyclic).
 */

import { AppError } from "../core/http.js";
import type { LogContext } from "../core/logger.js";
import type { ActionQueueStore, ActionReplyWakeResult } from "./action-queue.js";
import type { WorkspaceAnnouncementStore } from "./announcements.js";
import type {
  DefineTableSchemaInput,
  ProjectTableGroup,
  ProjectTableStore,
  QueryTableRowsOptions,
  UpsertTableRowInput,
} from "./project-tables.js";
import { buildWorkspaceAnnouncementsBlock } from "./prompt-builders.js";
import type { BotStore } from "./store.js";
import type {
  ActionItemRecord,
  ActionItemReply,
  BotRecord,
  LinkedTasksRollup,
  MailboxMessageKind,
  ProjectRowComment,
  ProjectStatusSemantic,
  ProjectTableRow,
  ProjectTableRowView,
  ProjectTableSchema,
  SwarmTaskRecord,
  SwarmTaskStatus,
  SwarmTaskWorktreeRecord,
  WorkspaceAnnouncementRecord,
} from "./types.js";

export interface PublishWorkspaceAnnouncementInput {
  workspaceId: string;
  key: string;
  title: string;
  body: string;
  pinnedForNewBots?: boolean;
  blackboardRefs?: string[];
  expiresAt?: string | null;
  autoWake?: boolean;
  callerBotId?: string;
  callerName?: string;
}

export interface PublishWorkspaceAnnouncementResult {
  announcement: WorkspaceAnnouncementRecord;
  wakeScheduledCount: number;
}

export interface WorkspaceOpsCoordinatorHost {
  readonly store: BotStore;
  readonly tables: ProjectTableStore;
  readonly actions: ActionQueueStore;
  readonly announcements: WorkspaceAnnouncementStore;
  isHubLocked(): boolean;
  isShuttingDown(): boolean;
  getOrCreateSlotQueue(botId: string): Promise<unknown>;
  trackWakePromise(promise: Promise<void>): void;
  sendMailboxMessage(input: {
    fromBotId: string;
    to: string;
    kind?: MailboxMessageKind;
    subject?: string;
    body: string;
  }): { autoWakeScheduled: boolean };
  dispatchAnnouncementPrompt(
    botId: string,
    promptText: string,
    headline: string,
  ): Promise<unknown>;
  dispatchActionReplyPrompt(
    botId: string,
    promptText: string,
    opts: {
      displayText: string;
      statusLabel: string;
      eventKind: "relay";
      wakeSource: "action-reply";
      threadTaskId?: string;
      sourceMeta: { actionId: string; subject: string };
    },
  ): Promise<unknown>;
  logErr(msg: string, ctx?: LogContext): void;
}

export class WorkspaceOpsCoordinator {
  private readonly host: WorkspaceOpsCoordinatorHost;
  private readonly pendingAnnouncementWakes = new Set<string>();

  constructor(host: WorkspaceOpsCoordinatorHost) {
    this.host = host;
  }

  hasPendingAnnouncementWake(botId: string): boolean {
    return this.pendingAnnouncementWakes.has(botId);
  }

  // ── Workspace Built-In AI-Definable Multi-Dimensional Tables ─────────────

  listProjectTables(workspaceId: string) {
    return this.host.tables.listTables(workspaceId);
  }

  getProjectTableSchema(workspaceId: string, tableId: string): ProjectTableSchema {
    return this.host.tables.getTable(workspaceId, tableId);
  }

  enrichTableRow(
    workspaceId: string,
    table: ProjectTableSchema,
    row: ProjectTableRow,
    preloadedTasks?: SwarmTaskRecord[],
  ): ProjectTableRowView {
    const statusOpt = table.statusOptions.find((o) => o.id === row.statusId);
    const tasks = preloadedTasks ?? this.host.store.listSwarmTasks({ workspaceId });
    const summary: LinkedTasksRollup = {
      total: 0,
      pending: 0,
      inProgress: 0,
      review: 0,
      completed: 0,
      blocked: 0,
    };
    for (const t of tasks) {
      if (t.tableRef?.tableId !== table.id || t.tableRef?.rowId !== row.id) continue;
      summary.total++;
      if (t.status === "pending") summary.pending++;
      else if (t.status === "in_progress") summary.inProgress++;
      else if (t.status === "review") summary.review++;
      else if (t.status === "completed") summary.completed++;
      else if (t.status === "blocked") summary.blocked++;
    }
    return {
      ...row,
      statusSemantic: statusOpt?.semantic ?? "todo",
      statusLabel: statusOpt?.label ?? row.statusId,
      linkedTasksSummary: summary,
    };
  }

  queryProjectTableRows(
    workspaceId: string,
    tableId: string,
    opts?: QueryTableRowsOptions,
  ): {
    table: ProjectTableSchema;
    rows: ProjectTableRowView[];
    groups?: ProjectTableGroup<ProjectTableRowView>[];
  } {
    const raw = this.host.tables.queryRows(workspaceId, tableId, opts);
    const tasks = this.host.store.listSwarmTasks({ workspaceId });
    const enrichedById = new Map<string, ProjectTableRowView>();
    const rows = raw.rows.map((r) => {
      const view = this.enrichTableRow(workspaceId, raw.table, r, tasks);
      enrichedById.set(r.id, view);
      return view;
    });
    const groups = raw.groups?.map((g) => ({
      ...g,
      rows: g.rows.map((r) => enrichedById.get(r.id) ?? this.enrichTableRow(workspaceId, raw.table, r, tasks)),
    }));
    return {
      table: raw.table,
      rows,
      ...(groups ? { groups } : {}),
    };
  }

  getProjectTableRowDetail(
    workspaceId: string,
    tableId: string,
    rowId: string,
  ): {
    table: ProjectTableSchema;
    row: ProjectTableRowView;
    linkedTasks: Array<{
      id: string;
      title: string;
      status: SwarmTaskStatus;
      assigneeBotId: string;
      assigneeBotName: string;
      updatedAt: string;
      worktree?: SwarmTaskWorktreeRecord;
    }>;
  } {
    const { table, row } = this.host.tables.getRow(workspaceId, tableId, rowId);
    const allTasks = this.host.store.listSwarmTasks({ workspaceId });
    const matchedTasks = allTasks.filter(
      (t) => t.tableRef?.tableId === table.id && t.tableRef?.rowId === row.id,
    );
    return {
      table,
      row: this.enrichTableRow(workspaceId, table, row, matchedTasks),
      linkedTasks: matchedTasks.map((t) => ({
        id: t.id,
        title: t.title,
        status: t.status,
        assigneeBotId: t.assigneeBotId,
        assigneeBotName: t.assigneeBotName,
        updatedAt: t.updatedAt,
        ...(t.worktree ? { worktree: t.worktree } : {}),
      })),
    };
  }

  private assertTableWriteAccess(
    workspaceId: string,
    callerBotId = "human",
    allowLeaderBot = true,
  ): { botId: string; name: string } {
    if (this.host.isHubLocked()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止修改项目多维表格");
    }
    const cleanCaller = callerBotId?.trim() || "human";
    if (cleanCaller === "human" || cleanCaller === "system") {
      return { botId: cleanCaller, name: cleanCaller === "human" ? "Human" : "System" };
    }
    const caller = this.host.store.getBot(cleanCaller);
    if (!caller) {
      throw AppError.notFound("BOT_NOT_FOUND", `发起方 Bot 不存在: ${cleanCaller}`);
    }
    if (!allowLeaderBot) {
      throw AppError.forbidden("物理删除表格或行仅限 L0 人类管理员通过控制台操作，Bot 不可物理删除");
    }
    if (caller.tier !== "leader") {
      throw AppError.forbidden("仅 L1 领导人（leader）可修改项目多维表格结构、行数据或发表评论");
    }
    if (caller.workspaceId !== workspaceId) {
      throw AppError.forbidden("禁止跨项目操作其他隔离项目的多维表格");
    }
    return { botId: caller.id, name: caller.name };
  }

  defineProjectTableSchema(
    workspaceId: string,
    input: DefineTableSchemaInput,
    callerBotId = "human",
  ): ProjectTableSchema {
    const caller = this.assertTableWriteAccess(workspaceId, callerBotId, true);
    return this.host.tables.defineTableSchema(workspaceId, input, caller);
  }

  deleteProjectTable(
    workspaceId: string,
    tableId: string,
    callerBotId = "human",
  ): { deleted: true; workspaceId: string; tableId: string } {
    this.assertTableWriteAccess(workspaceId, callerBotId, false);
    this.host.tables.deleteTable(workspaceId, tableId);
    return { deleted: true, workspaceId, tableId };
  }

  upsertProjectTableRow(
    workspaceId: string,
    tableId: string,
    input: UpsertTableRowInput & { notifyReview?: boolean; reviewComment?: string },
    callerBotId = "human",
  ): {
    table: ProjectTableSchema;
    row: ProjectTableRowView;
    created: boolean;
    actionItem?: ActionItemRecord;
    comment?: ProjectRowComment;
    archivedActionIds?: string[];
    reviewWake?: {
      dispatched: boolean;
      targetBotId?: string;
      targetBotName?: string;
      skippedReason?: string;
    };
  } {
    const caller = this.assertTableWriteAccess(workspaceId, callerBotId, true);

    let prevSemantic: ProjectStatusSemantic | undefined;
    if (input.rowId?.trim()) {
      try {
        const existing = this.host.tables.getRow(workspaceId, tableId, input.rowId.trim());
        prevSemantic = existing.table.statusOptions.find((o) => o.id === existing.row.statusId)?.semantic;
      } catch {
        // let tables.upsertRow report TABLE_NOT_FOUND / TABLE_ROW_NOT_FOUND cleanly
      }
    }

    let ownerName = input.ownerName;
    if (input.ownerBotId && input.ownerName === undefined) {
      const ownerBot = this.host.store.getBot(input.ownerBotId.trim());
      if (ownerBot && ownerBot.workspaceId === workspaceId) {
        ownerName = ownerBot.name;
      }
    }

    const res = this.host.tables.upsertRow(
      workspaceId,
      tableId,
      {
        ...input,
        ...(ownerName !== undefined ? { ownerName } : {}),
      },
      caller,
    );

    const trimmedReviewComment = input.reviewComment?.trim();
    let commentRecord: ProjectRowComment | undefined;
    let finalTable = res.table;
    let finalRow = res.row;
    if (trimmedReviewComment) {
      const commentRes = this.host.tables.addComment(
        workspaceId,
        res.table.id,
        res.row.id,
        trimmedReviewComment,
        caller,
      );
      finalTable = commentRes.table;
      finalRow = commentRes.row;
      commentRecord = commentRes.comment;
    }

    const rowView = this.enrichTableRow(workspaceId, finalTable, finalRow);

    let actionItem: ActionItemRecord | undefined;
    if (input.notifyReview === true && rowView.statusSemantic === "review") {
      const callerBot =
        caller.botId !== "human" && caller.botId !== "system"
          ? this.host.store.getBot(caller.botId)
          : null;
      actionItem = this.host.actions.pushAction({
        workspaceId,
        category: "review",
        fromBotId: caller.botId,
        fromBotName: caller.name,
        fromTier: callerBot ? callerBot.tier : "human",
        subject: `[待验收 ${finalRow.code}] ${finalRow.title}`,
        body:
          finalRow.description?.trim() ||
          `项目多维表格「${finalTable.name}」行 ${finalRow.code}（${finalRow.title}）已进入「${rowView.statusLabel}」，请审阅验收。`,
        tableRef: {
          tableId: finalTable.id,
          rowId: finalRow.id,
          code: finalRow.code,
        },
        quickReplies: ["通过验收", "退回修改"],
      });
    }

    // Closed-loop review transitions initiated by L0 human (never triggered on Bot MCP calls to prevent echo loops)
    let archivedActionIds: string[] | undefined;
    let reviewWake:
      | {
          dispatched: boolean;
          targetBotId?: string;
          targetBotName?: string;
          skippedReason?: string;
        }
      | undefined;

    if (!res.created && callerBotId === "human" && prevSemantic && prevSemantic !== rowView.statusSemantic) {
      const isHumanAccept = prevSemantic === "review" && rowView.statusSemantic === "done";
      const isHumanReject =
        (prevSemantic === "review" && rowView.statusSemantic === "active") ||
        (prevSemantic === "done" && rowView.statusSemantic === "active" && Boolean(trimmedReviewComment));

      if (isHumanAccept) {
        const archived = this.host.actions.archiveActionsByTableRef(
          workspaceId,
          finalTable.id,
          finalRow.id,
          {
            categories: ["review"],
            note: trimmedReviewComment
              ? `已在项目规划表通过验收（${finalRow.code}）：${trimmedReviewComment}`
              : `已在项目规划表通过验收（${finalRow.code}）`,
          },
        );
        if (archived.length > 0) archivedActionIds = archived;
      } else if (isHumanReject) {
        const archived = this.host.actions.archiveActionsByTableRef(
          workspaceId,
          finalTable.id,
          finalRow.id,
          {
            categories: ["review"],
            note: trimmedReviewComment
              ? `已在项目规划表退回修改（${finalRow.code}）：${trimmedReviewComment}`
              : `已在项目规划表退回修改（${finalRow.code}）`,
          },
        );
        if (archived.length > 0) archivedActionIds = archived;

        reviewWake = this.wakeBotForTableRowRejection(
          workspaceId,
          finalTable,
          rowView,
          trimmedReviewComment,
        );
      }
    }

    return {
      table: finalTable,
      row: rowView,
      created: res.created,
      ...(actionItem ? { actionItem } : {}),
      ...(commentRecord ? { comment: commentRecord } : {}),
      ...(archivedActionIds ? { archivedActionIds } : {}),
      ...(reviewWake ? { reviewWake } : {}),
    };
  }

  private wakeBotForTableRowRejection(
    workspaceId: string,
    table: ProjectTableSchema,
    row: ProjectTableRowView,
    reviewComment?: string,
  ): {
    dispatched: boolean;
    targetBotId?: string;
    targetBotName?: string;
    skippedReason?: string;
  } {
    if (this.host.isShuttingDown() || this.host.isHubLocked()) {
      return { dispatched: false, skippedReason: "hub_shutting_down_or_locked" };
    }

    let targetBot: BotRecord | null = null;
    if (row.ownerBotId?.trim()) {
      const candidate = this.host.store.getBot(row.ownerBotId.trim());
      if (candidate && candidate.workspaceId === workspaceId && candidate.enabled) {
        targetBot = candidate;
      }
    }
    if (!targetBot) {
      targetBot =
        this.host.store
          .listBots(workspaceId)
          .find((b) => b.enabled && b.tier === "leader") ?? null;
    }
    if (!targetBot) {
      return { dispatched: false, skippedReason: "no_active_owner_or_leader" };
    }

    const bodyLines = [
      `老板已在项目多维表格「${table.name}」（tableId=${table.id}）将 **${row.code} · ${row.title}** 退回修改（当前状态：${row.statusLabel}）。`,
      ...(reviewComment ? [`**退回意见**：\n${reviewComment}`] : []),
      ...(row.linkedTasksSummary.total > 0
        ? [
            `当前关联子单汇总：${row.linkedTasksSummary.completed}/${row.linkedTasksSummary.total} 已完成` +
              (row.linkedTasksSummary.inProgress > 0 ? `，${row.linkedTasksSummary.inProgress} 进行中` : "") +
              (row.linkedTasksSummary.blocked > 0 ? `，${row.linkedTasksSummary.blocked} 阻塞` : ""),
          ]
        : []),
      `请调用 get_row(tableId="${table.id}", rowId="${row.id}") 查看完整详情与评论，统筹修订并重新提审。`,
    ];

    try {
      const mailRes = this.host.sendMailboxMessage({
        fromBotId: "human",
        to: targetBot.id,
        kind: "assign",
        subject: `[退回修改 ${row.code}] ${row.title}`,
        body: bodyLines.join("\n\n"),
      });
      return {
        dispatched: mailRes.autoWakeScheduled,
        targetBotId: targetBot.id,
        targetBotName: targetBot.name,
        ...(mailRes.autoWakeScheduled ? {} : { skippedReason: "mailbox_wake_not_scheduled" }),
      };
    } catch (err) {
      this.host.logErr(`退回修改唤醒 Bot ${targetBot.id} 失败: ${String(err)}`, {
        module: "tables",
        workspaceId,
        tableId: table.id,
        rowId: row.id,
      });
      return {
        dispatched: false,
        targetBotId: targetBot.id,
        targetBotName: targetBot.name,
        skippedReason: err instanceof Error ? err.message : "mailbox_send_failed",
      };
    }
  }

  commentProjectTableRow(
    workspaceId: string,
    tableId: string,
    rowId: string,
    text: string,
    callerBotId = "human",
  ): { table: ProjectTableSchema; row: ProjectTableRowView; comment: ProjectRowComment } {
    const caller = this.assertTableWriteAccess(workspaceId, callerBotId, true);
    const res = this.host.tables.addComment(workspaceId, tableId, rowId, text, caller);
    return {
      table: res.table,
      row: this.enrichTableRow(workspaceId, res.table, res.row),
      comment: res.comment,
    };
  }

  deleteProjectTableRow(
    workspaceId: string,
    tableId: string,
    rowId: string,
    callerBotId = "human",
  ): { deleted: true; workspaceId: string; tableId: string; rowId: string } {
    this.assertTableWriteAccess(workspaceId, callerBotId, false);
    this.host.tables.deleteRow(workspaceId, tableId, rowId);
    return { deleted: true, workspaceId, tableId, rowId };
  }

  syncTableRowFromActionReply(item: ActionItemRecord, reply: ActionItemReply): void {
    if (reply.from !== "human" || item.category !== "review" || !item.tableRef) return;
    const text = reply.text.trim();
    const isExactAccept = text === "通过验收";
    const isExactReject =
      text === "退回修改" || text.startsWith("退回修改：") || text.startsWith("退回修改:");
    if (!isExactAccept && !isExactReject) return;

    try {
      const { table, row } = this.host.tables.getRow(
        item.workspaceId,
        item.tableRef.tableId,
        item.tableRef.rowId,
      );
      const currentSemantic = table.statusOptions.find((o) => o.id === row.statusId)?.semantic;
      if (currentSemantic !== "review") return;

      const targetSemantic: ProjectStatusSemantic = isExactAccept ? "done" : "active";
      const targetOpt = table.statusOptions.find((o) => o.semantic === targetSemantic);
      if (!targetOpt) return;

      const humanCaller = { botId: "human", name: "Human" };
      this.host.tables.upsertRow(
        item.workspaceId,
        table.id,
        { rowId: row.id, statusId: targetOpt.id },
        humanCaller,
      );
      const commentPrefix = isExactAccept ? "【待我处理 · 通过验收】" : "【待我处理 · 退回修改】";
      this.host.tables.addComment(
        item.workspaceId,
        table.id,
        row.id,
        `${commentPrefix}${text}`,
        humanCaller,
      );

      // Also archive any duplicate active review cards referencing the same row
      this.host.actions.archiveActionsByTableRef(item.workspaceId, table.id, row.id, {
        categories: ["review"],
        excludeActionId: item.id,
        note: `已在待我处理同步处理（${row.code}）：${text}`,
      });
    } catch (err) {
      this.host.logErr(`同步 Action 回复至项目多维表失败: ${String(err)}`, {
        module: "tables",
        workspaceId: item.workspaceId,
        actionId: item.id,
      });
    }
  }

  // ── Workspace Global Announcements & Urgent Broadcast Wakeup ─────────────

  publishWorkspaceAnnouncement(
    input: PublishWorkspaceAnnouncementInput,
  ): PublishWorkspaceAnnouncementResult {
    if (this.host.isHubLocked()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止发布项目全局公告");
    }

    const callerBotId = input.callerBotId?.trim() || "human";
    let callerName = input.callerName?.trim() || "Human";
    if (callerBotId !== "human" && callerBotId !== "system") {
      const caller = this.host.store.getBot(callerBotId);
      if (!caller) {
        throw AppError.notFound("BOT_NOT_FOUND", `发起方 Bot 不存在: ${callerBotId}`);
      }
      if (caller.tier !== "leader") {
        throw AppError.forbidden("仅 L1 领导人（leader）可发布或更新项目全局公告");
      }
      if (caller.workspaceId !== input.workspaceId) {
        throw AppError.forbidden("禁止跨项目发布全局公告");
      }
      callerName = caller.name;
    }

    const announcement = this.host.announcements.upsertAnnouncement(
      input.workspaceId,
      {
        key: input.key,
        title: input.title,
        body: input.body,
        pinnedForNewBots: input.pinnedForNewBots,
        blackboardRefs: input.blackboardRefs,
        expiresAt: input.expiresAt,
      },
      { botId: callerBotId, name: callerName },
    );

    let wakeScheduledCount = 0;
    if (input.autoWake === true && !this.host.isShuttingDown()) {
      const targets = this.host.store
        .listBots(announcement.workspaceId)
        .filter((b) => b.enabled && b.id !== callerBotId);
      for (const target of targets) {
        this.scheduleAnnouncementWakeup(announcement.workspaceId, target.id, announcement.title);
        wakeScheduledCount++;
      }
    }

    return { announcement, wakeScheduledCount };
  }

  deleteWorkspaceAnnouncement(input: {
    workspaceId: string;
    key: string;
    callerBotId?: string;
  }): { deleted: true; workspaceId: string; key: string } {
    if (this.host.isHubLocked()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止下架项目全局公告");
    }

    const callerBotId = input.callerBotId?.trim() || "human";
    if (callerBotId !== "human" && callerBotId !== "system") {
      const caller = this.host.store.getBot(callerBotId);
      if (!caller) {
        throw AppError.notFound("BOT_NOT_FOUND", `发起方 Bot 不存在: ${callerBotId}`);
      }
      if (caller.tier !== "leader") {
        throw AppError.forbidden("仅 L1 领导人（leader）可下架项目全局公告");
      }
      if (caller.workspaceId !== input.workspaceId) {
        throw AppError.forbidden("禁止跨项目下架全局公告");
      }
    }

    this.host.announcements.deleteAnnouncement(input.workspaceId, input.key);
    return { deleted: true, workspaceId: input.workspaceId, key: input.key };
  }

  private scheduleAnnouncementWakeup(workspaceId: string, botId: string, headline: string): void {
    if (this.host.isShuttingDown() || this.host.isHubLocked() || this.pendingAnnouncementWakes.has(botId)) return;
    this.pendingAnnouncementWakes.add(botId);

    const task = (async () => {
      try {
        await Promise.resolve();
        await this.host.getOrCreateSlotQueue(botId).catch(() => {});
        this.pendingAnnouncementWakes.delete(botId);
        if (this.host.isShuttingDown() || this.host.isHubLocked()) return;
        const latestBot = this.host.store.getBot(botId);
        if (!latestBot || !latestBot.enabled || latestBot.workspaceId !== workspaceId) return;

        const unread = this.host.announcements.peekUnreadForBot(
          workspaceId,
          botId,
          latestBot.createdAt,
        );
        if (unread.length === 0) return;

        const workspace = this.host.store.getWorkspace(workspaceId);
        const wakePrompt = buildWorkspaceAnnouncementsBlock(
          workspace?.name || workspaceId,
          workspaceId,
          unread,
        );
        await this.host.dispatchAnnouncementPrompt(botId, wakePrompt, headline);
        this.host.announcements.markReadForBot(
          workspaceId,
          botId,
          unread.map((a) => ({ key: a.key, version: a.version })),
        );
      } catch (err) {
        this.host.logErr(`项目全局公告紧急唤醒 Bot ${botId} 失败: ${String(err)}`, {
          module: "announcements",
          workspaceId,
          botId,
        });
      } finally {
        this.pendingAnnouncementWakes.delete(botId);
      }
    })();

    this.host.trackWakePromise(task);
  }

  scheduleActionReplyWake(item: ActionItemRecord, reply: ActionItemReply): ActionReplyWakeResult {
    if (reply.from !== "human") {
      return { wakeDispatched: false, wakeSkippedReason: "reply_not_from_human" };
    }
    this.syncTableRowFromActionReply(item, reply);

    if (this.host.isShuttingDown() || this.host.isHubLocked()) {
      return { wakeDispatched: false, wakeSkippedReason: "hub_shutting_down_or_locked" };
    }
    const targetBotId = item.fromBotId?.trim();
    if (!targetBotId || targetBotId === "human") {
      return { wakeDispatched: false, wakeSkippedReason: "sender_is_not_bot" };
    }
    const targetBot = this.host.store.getBot(targetBotId);
    if (!targetBot) {
      return { wakeDispatched: false, wakeSkippedReason: "sender_bot_not_found" };
    }
    if (targetBot.workspaceId !== item.workspaceId) {
      return { wakeDispatched: false, wakeSkippedReason: "cross_workspace_blocked" };
    }
    if (!targetBot.enabled) {
      return { wakeDispatched: false, wakeSkippedReason: "sender_bot_paused" };
    }

    const attrs = [
      `action_id=${JSON.stringify(item.id)}`,
      `category=${JSON.stringify(item.category)}`,
      `subject=${JSON.stringify(item.subject)}`,
      ...(item.taskId ? [`task_id=${JSON.stringify(item.taskId)}`] : []),
      ...(item.tableRef
        ? [
            `table_id=${JSON.stringify(item.tableRef.tableId)}`,
            `row_id=${JSON.stringify(item.tableRef.rowId)}`,
            `row_code=${JSON.stringify(item.tableRef.code)}`,
          ]
        : []),
      `reply_id=${JSON.stringify(reply.id)}`,
      `channel=${JSON.stringify(reply.channel)}`,
    ].join(" ");

    const wakePrompt = [
      `<human_action_reply ${attrs}>`,
      reply.text,
      `</human_action_reply>`,
    ].join("\n");

    const task = (async () => {
      try {
        await Promise.resolve();
        if (this.host.isShuttingDown() || this.host.isHubLocked()) return;
        await this.host.dispatchActionReplyPrompt(targetBot.id, wakePrompt, {
          displayText: `[待我处理回复 · ${item.subject}] ${reply.text}`,
          statusLabel: `收到用户对「${item.subject}」的回复…`,
          eventKind: "relay",
          wakeSource: "action-reply",
          ...(item.taskId ? { threadTaskId: item.taskId } : {}),
          sourceMeta: {
            actionId: item.id,
            subject: item.subject,
          },
        });
      } catch (err) {
        this.host.logErr(`Action Queue 回复唤醒 Bot ${targetBot.id} 失败: ${String(err)}`, {
          botId: targetBot.id,
          actionId: item.id,
        });
      }
    })();

    this.host.trackWakePromise(task);
    return { wakeDispatched: true };
  }
}
