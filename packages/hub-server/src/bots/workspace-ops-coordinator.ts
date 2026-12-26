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
import {
  listDepartmentMembers,
  resolveDepartmentLeaderId as resolveDepartmentLeaderIdFromStore,
} from "./org-hierarchy.js";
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
  WorkspaceAnnouncementScope,
} from "./types.js";

export interface PublishWorkspaceAnnouncementInput {
  workspaceId: string;
  key: string;
  title: string;
  body: string;
  pinnedForNewBots?: boolean;
  blackboardRefs?: string[];
  expiresAt?: string | null;
  scope?: WorkspaceAnnouncementScope;
  ownerLeaderBotId?: string;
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

  resolveDepartmentLeaderId(workspaceId: string, botId: string): string | undefined {
    return resolveDepartmentLeaderIdFromStore(this.host.store, workspaceId, botId);
  }

  resolveEffectiveTableOwner(
    workspaceId: string,
    schema: ProjectTableSchema,
  ): { ownerLeaderBotId?: string; ownerLeaderName?: string } {
    const explicitId = schema.ownerLeaderBotId?.trim();
    if (explicitId) {
      const ownerBot = this.host.store.getBot(explicitId);
      if (ownerBot && ownerBot.workspaceId === workspaceId) {
        return { ownerLeaderBotId: explicitId, ownerLeaderName: ownerBot.name };
      }
      return {
        ownerLeaderBotId: explicitId,
        ...(schema.ownerLeaderName?.trim()
          ? { ownerLeaderName: schema.ownerLeaderName.trim() }
          : {}),
      };
    }

    // Legacy table backward-compatible backfill (skipped if human L0 explicitly cleared ownership)
    if (!this.host.tables.isTableOwnerCleared(workspaceId, schema.id)) {
      const creatorId = schema.createdByBotId?.trim();
      if (creatorId && creatorId !== "human" && creatorId !== "system") {
        const creatorBot = this.host.store.getBot(creatorId);
        if (creatorBot && creatorBot.workspaceId === workspaceId && creatorBot.tier === "leader") {
          return { ownerLeaderBotId: creatorBot.id, ownerLeaderName: creatorBot.name };
        }
      }
    }

    return {};
  }

  enrichTableSchema(workspaceId: string, schema: ProjectTableSchema): ProjectTableSchema {
    const effective = this.resolveEffectiveTableOwner(workspaceId, schema);
    const enriched: ProjectTableSchema = { ...schema };
    if (effective.ownerLeaderBotId) {
      enriched.ownerLeaderBotId = effective.ownerLeaderBotId;
      if (effective.ownerLeaderName) {
        enriched.ownerLeaderName = effective.ownerLeaderName;
      } else {
        delete enriched.ownerLeaderName;
      }
    } else {
      delete enriched.ownerLeaderBotId;
      delete enriched.ownerLeaderName;
    }
    return enriched;
  }

  computeTableAccessForBot(
    workspaceId: string,
    schema: ProjectTableSchema,
    botId: string,
  ): {
    ownerLeaderBotId?: string;
    ownerLeaderName?: string;
    canEditSchema: boolean;
    canWriteRows: boolean;
  } {
    const effective = this.resolveEffectiveTableOwner(workspaceId, schema);
    const bot = this.host.store.getBot(botId);
    if (!bot || bot.workspaceId !== workspaceId) {
      return {
        ...(effective.ownerLeaderBotId ? { ownerLeaderBotId: effective.ownerLeaderBotId } : {}),
        ...(effective.ownerLeaderName ? { ownerLeaderName: effective.ownerLeaderName } : {}),
        canEditSchema: false,
        canWriteRows: false,
      };
    }

    if (bot.tier === "leader") {
      const canWrite = !effective.ownerLeaderBotId || effective.ownerLeaderBotId === bot.id;
      return {
        ...(effective.ownerLeaderBotId ? { ownerLeaderBotId: effective.ownerLeaderBotId } : {}),
        ...(effective.ownerLeaderName ? { ownerLeaderName: effective.ownerLeaderName } : {}),
        canEditSchema: canWrite,
        canWriteRows: canWrite,
      };
    }

    const deptLeaderId = this.resolveDepartmentLeaderId(workspaceId, bot.id);
    const canWriteRows = Boolean(
      effective.ownerLeaderBotId && deptLeaderId === effective.ownerLeaderBotId,
    );
    return {
      ...(effective.ownerLeaderBotId ? { ownerLeaderBotId: effective.ownerLeaderBotId } : {}),
      ...(effective.ownerLeaderName ? { ownerLeaderName: effective.ownerLeaderName } : {}),
      canEditSchema: false,
      canWriteRows,
    };
  }

  listProjectTables(workspaceId: string) {
    return this.host.tables.listTables(workspaceId).map((summary) => ({
      ...summary,
      table: this.enrichTableSchema(workspaceId, summary.table),
    }));
  }

  getProjectTableSchema(workspaceId: string, tableId: string): ProjectTableSchema {
    return this.enrichTableSchema(workspaceId, this.host.tables.getTable(workspaceId, tableId));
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
    const enrichedTable = this.enrichTableSchema(workspaceId, raw.table);
    const tasks = this.host.store.listSwarmTasks({ workspaceId });
    const enrichedById = new Map<string, ProjectTableRowView>();
    const rows = raw.rows.map((r) => {
      const view = this.enrichTableRow(workspaceId, enrichedTable, r, tasks);
      enrichedById.set(r.id, view);
      return view;
    });
    const groups = raw.groups?.map((g) => ({
      ...g,
      rows: g.rows.map(
        (r) => enrichedById.get(r.id) ?? this.enrichTableRow(workspaceId, enrichedTable, r, tasks),
      ),
    }));
    return {
      table: enrichedTable,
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
    const enrichedTable = this.enrichTableSchema(workspaceId, table);
    const allTasks = this.host.store.listSwarmTasks({ workspaceId });
    const matchedTasks = allTasks.filter(
      (t) => t.tableRef?.tableId === enrichedTable.id && t.tableRef?.rowId === row.id,
    );
    return {
      table: enrichedTable,
      row: this.enrichTableRow(workspaceId, enrichedTable, row, matchedTasks),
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

  private assertTablePhysicalDeleteAccess(
    workspaceId: string,
    callerBotId = "human",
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
    if (caller.workspaceId !== workspaceId) {
      throw AppError.forbidden("禁止跨项目操作其他隔离项目的多维表格");
    }
    throw AppError.forbidden("物理删除表格或行仅限 L0 人类管理员通过控制台操作，Bot 不可物理删除");
  }

  private assertTableSchemaWriteAccess(
    workspaceId: string,
    input: DefineTableSchemaInput,
    callerBotId = "human",
  ): { caller: { botId: string; name: string }; normalizedInput: DefineTableSchemaInput } {
    if (this.host.isHubLocked()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止修改项目多维表格");
    }
    const cleanCaller = callerBotId?.trim() || "human";
    if (cleanCaller === "human" || cleanCaller === "system") {
      const caller = { botId: cleanCaller, name: cleanCaller === "human" ? "Human" : "System" };
      if (input.ownerLeaderBotId === undefined) {
        return { caller, normalizedInput: input };
      }
      if (
        input.ownerLeaderBotId === null ||
        (typeof input.ownerLeaderBotId === "string" && input.ownerLeaderBotId.trim() === "")
      ) {
        return {
          caller,
          normalizedInput: {
            ...input,
            ownerLeaderBotId: null,
            ownerLeaderName: undefined,
          },
        };
      }
      const targetLeaderId = input.ownerLeaderBotId.trim();
      const targetBot = this.host.store.getBot(targetLeaderId);
      if (!targetBot || targetBot.workspaceId !== workspaceId || targetBot.tier !== "leader") {
        throw AppError.badRequest(
          `归属部门负责人必须为当前项目中的 L1 领导人（leader）: ${targetLeaderId}`,
          "VALIDATION_ERROR",
          { field: "ownerLeaderBotId" },
        );
      }
      return {
        caller,
        normalizedInput: {
          ...input,
          ownerLeaderBotId: targetBot.id,
          ownerLeaderName: targetBot.name,
        },
      };
    }

    const caller = this.host.store.getBot(cleanCaller);
    if (!caller) {
      throw AppError.notFound("BOT_NOT_FOUND", `发起方 Bot 不存在: ${cleanCaller}`);
    }
    if (caller.workspaceId !== workspaceId) {
      throw AppError.forbidden("禁止跨项目操作其他隔离项目的多维表格");
    }
    if (caller.tier !== "leader") {
      throw AppError.forbidden("仅 L1 领导人（leader）可定义或修改项目多维表格结构");
    }

    let existingTable: ProjectTableSchema | null = null;
    try {
      existingTable = this.host.tables.getTable(workspaceId, input.id);
    } catch (err) {
      if (!(err instanceof AppError && (err.code === "TABLE_NOT_FOUND" || err.code === "VALIDATION_ERROR"))) {
        throw err;
      }
    }

    const requestedOwner =
      typeof input.ownerLeaderBotId === "string" ? input.ownerLeaderBotId.trim() : input.ownerLeaderBotId;

    if (existingTable) {
      const effective = this.resolveEffectiveTableOwner(workspaceId, existingTable);
      if (effective.ownerLeaderBotId && effective.ownerLeaderBotId !== caller.id) {
        throw AppError.forbidden(
          `跨部门表格仅支持只读：表格「${existingTable.name}」归属于「${effective.ownerLeaderName || effective.ownerLeaderBotId}」部门，当前 L1 无权修改表结构`,
        );
      }
      if (typeof requestedOwner === "string" && requestedOwner !== "" && requestedOwner !== caller.id) {
        throw AppError.forbidden(
          "L1 领导人不能将表格归属伪造或移交给其他 L1，移交归属仅限人类管理员（L0）操作",
        );
      }
      if ((requestedOwner === null || requestedOwner === "") && effective.ownerLeaderBotId) {
        throw AppError.forbidden("解除表格部门归属仅限人类管理员（L0）操作");
      }
      // Preserve existing ownership untouched when an owning L1 edits schema
      return {
        caller: { botId: caller.id, name: caller.name },
        normalizedInput: {
          ...input,
          ownerLeaderBotId: undefined,
          ownerLeaderName: undefined,
        },
      };
    }

    // Creating a new table as L1 leader: auto-bind to caller (forbid spoofing another L1)
    if (typeof requestedOwner === "string" && requestedOwner !== "" && requestedOwner !== caller.id) {
      throw AppError.forbidden("L1 领导人新建表格时不可将归属指定为其他 L1");
    }
    return {
      caller: { botId: caller.id, name: caller.name },
      normalizedInput: {
        ...input,
        ownerLeaderBotId: caller.id,
        ownerLeaderName: caller.name,
      },
    };
  }

  private assertTableRowWriteAccess(
    workspaceId: string,
    tableId: string,
    callerBotId = "human",
  ): { botId: string; name: string; isLeaderOrHuman: boolean } {
    if (this.host.isHubLocked()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止修改项目多维表格");
    }
    const cleanCaller = callerBotId?.trim() || "human";
    if (cleanCaller === "human" || cleanCaller === "system") {
      return {
        botId: cleanCaller,
        name: cleanCaller === "human" ? "Human" : "System",
        isLeaderOrHuman: true,
      };
    }

    const caller = this.host.store.getBot(cleanCaller);
    if (!caller) {
      throw AppError.notFound("BOT_NOT_FOUND", `发起方 Bot 不存在: ${cleanCaller}`);
    }
    if (caller.workspaceId !== workspaceId) {
      throw AppError.forbidden("禁止跨项目操作其他隔离项目的多维表格");
    }

    const table = this.host.tables.getTable(workspaceId, tableId);
    const effective = this.resolveEffectiveTableOwner(workspaceId, table);

    if (caller.tier === "leader") {
      if (effective.ownerLeaderBotId && effective.ownerLeaderBotId !== caller.id) {
        throw AppError.forbidden(
          `跨部门表格仅支持只读：表格「${table.name}」归属于「${effective.ownerLeaderName || effective.ownerLeaderBotId}」部门，无权写入行或发表评论`,
        );
      }
      return { botId: caller.id, name: caller.name, isLeaderOrHuman: true };
    }

    // L2 lead / L3 worker: allowed ONLY when table is bound to their department L1 leader
    const deptLeaderId = this.resolveDepartmentLeaderId(workspaceId, caller.id);
    if (!effective.ownerLeaderBotId) {
      throw AppError.forbidden(
        `表格「${table.name}」为项目公共表（未绑定部门 L1），仅限 L1 领导人或人类管理员写入，当前员工仅支持只读`,
      );
    }
    if (!deptLeaderId) {
      throw AppError.forbidden(
        "当前员工未归属有效部门 L1 汇报链（无上级或汇报链异常），无权写入多维表格（仅支持只读）",
      );
    }
    if (deptLeaderId !== effective.ownerLeaderBotId) {
      throw AppError.forbidden(
        `跨部门表格仅支持只读：表格「${table.name}」归属于「${effective.ownerLeaderName || effective.ownerLeaderBotId}」部门，当前员工无权写入行或发表评论`,
      );
    }

    return { botId: caller.id, name: caller.name, isLeaderOrHuman: false };
  }

  defineProjectTableSchema(
    workspaceId: string,
    input: DefineTableSchemaInput,
    callerBotId = "human",
  ): ProjectTableSchema {
    const { caller, normalizedInput } = this.assertTableSchemaWriteAccess(
      workspaceId,
      input,
      callerBotId,
    );
    const saved = this.host.tables.defineTableSchema(workspaceId, normalizedInput, caller);
    return this.enrichTableSchema(workspaceId, saved);
  }

  deleteProjectTable(
    workspaceId: string,
    tableId: string,
    callerBotId = "human",
  ): { deleted: true; workspaceId: string; tableId: string } {
    this.assertTablePhysicalDeleteAccess(workspaceId, callerBotId);
    this.host.tables.deleteTable(workspaceId, tableId);
    this.host.store.clearSwarmTasksTableRef(workspaceId, tableId);
    this.host.actions.archiveActionsByTableRef(workspaceId, tableId, undefined, {
      categories: "all",
      note: "关联项目规划表已删除，自动归档",
    });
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
    const caller = this.assertTableRowWriteAccess(workspaceId, tableId, callerBotId);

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

    const enrichedFinalTable = this.enrichTableSchema(workspaceId, finalTable);
    const rowView = this.enrichTableRow(workspaceId, enrichedFinalTable, finalRow);

    let actionItem: ActionItemRecord | undefined;
    // Suppress L0 notifyReview Action Queue cards for L2/L3 employees to prevent spamming boss
    if (caller.isLeaderOrHuman && input.notifyReview === true && rowView.statusSemantic === "review") {
      const callerBot =
        caller.botId !== "human" && caller.botId !== "system"
          ? this.host.store.getBot(caller.botId)
          : null;
      actionItem = this.host.actions.upsertReviewActionByTableRef({
        workspaceId,
        category: "review",
        fromBotId: caller.botId,
        fromBotName: caller.name,
        fromTier: callerBot ? callerBot.tier : "human",
        subject: `[待验收 ${finalRow.code}] ${finalRow.title}`,
        body:
          finalRow.description?.trim() ||
          `项目多维表格「${enrichedFinalTable.name}」行 ${finalRow.code}（${finalRow.title}）已进入「${rowView.statusLabel}」，请审阅验收。`,
        tableRef: {
          tableId: enrichedFinalTable.id,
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
          enrichedFinalTable,
          rowView,
          trimmedReviewComment,
        );
      } else if (prevSemantic === "review") {
        // Any other transition out of review (e.g. review -> todo) also archives pending review cards
        const archived = this.host.actions.archiveActionsByTableRef(
          workspaceId,
          finalTable.id,
          finalRow.id,
          {
            categories: ["review"],
            note: trimmedReviewComment
              ? `已在项目规划表退回待排期（${finalRow.code}）：${trimmedReviewComment}`
              : `已在项目规划表退回待排期（${finalRow.code}）`,
          },
        );
        if (archived.length > 0) archivedActionIds = archived;
      }
    }

    return {
      table: enrichedFinalTable,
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
      const effectiveOwner = this.resolveEffectiveTableOwner(workspaceId, table);
      if (effectiveOwner.ownerLeaderBotId) {
        const ownerLeader = this.host.store.getBot(effectiveOwner.ownerLeaderBotId);
        if (ownerLeader && ownerLeader.workspaceId === workspaceId && ownerLeader.enabled) {
          targetBot = ownerLeader;
        }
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
    const caller = this.assertTableRowWriteAccess(workspaceId, tableId, callerBotId);
    const res = this.host.tables.addComment(workspaceId, tableId, rowId, text, caller);
    const enrichedTable = this.enrichTableSchema(workspaceId, res.table);
    return {
      table: enrichedTable,
      row: this.enrichTableRow(workspaceId, enrichedTable, res.row),
      comment: res.comment,
    };
  }

  deleteProjectTableRow(
    workspaceId: string,
    tableId: string,
    rowId: string,
    callerBotId = "human",
  ): { deleted: true; workspaceId: string; tableId: string; rowId: string } {
    this.assertTablePhysicalDeleteAccess(workspaceId, callerBotId);
    this.host.tables.deleteRow(workspaceId, tableId, rowId);
    this.host.store.clearSwarmTasksTableRef(workspaceId, tableId, rowId);
    this.host.actions.archiveActionsByTableRef(workspaceId, tableId, rowId, {
      categories: "all",
      note: "关联项目规划行已删除，自动归档",
    });
    return { deleted: true, workspaceId, tableId, rowId };
  }

  syncTableRowFromActionReply(
    item: ActionItemRecord,
    reply: ActionItemReply,
  ): { targetMissing?: boolean } {
    if (reply.from !== "human" || item.category !== "review" || !item.tableRef) return {};
    const text = reply.text.trim();
    if (!text) return {};
    const isExactAccept = text === "通过验收";
    const isExactReject =
      text === "退回修改" || text.startsWith("退回修改：") || text.startsWith("退回修改:");

    try {
      const { table, row } = this.host.tables.getRow(
        item.workspaceId,
        item.tableRef.tableId,
        item.tableRef.rowId,
      );
      const humanCaller = { botId: "human", name: "Human" };

      if (!isExactAccept && !isExactReject) {
        this.host.tables.addComment(
          item.workspaceId,
          table.id,
          row.id,
          `【待我处理 · 批复】${text}`,
          humanCaller,
        );
        return {};
      }

      const currentSemantic = table.statusOptions.find((o) => o.id === row.statusId)?.semantic;
      if (currentSemantic !== "review") return {};

      const targetSemantic: ProjectStatusSemantic = isExactAccept ? "done" : "active";
      const targetOpt = table.statusOptions.find((o) => o.semantic === targetSemantic);
      if (!targetOpt) return {};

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
      return {};
    } catch (err) {
      this.host.logErr(`同步 Action 回复至项目多维表失败: ${String(err)}`, {
        module: "tables",
        workspaceId: item.workspaceId,
        actionId: item.id,
      });
      if (
        err instanceof AppError &&
        (err.code === "TABLE_NOT_FOUND" || err.code === "TABLE_ROW_NOT_FOUND")
      ) {
        return { targetMissing: true };
      }
      return {};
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
    const isL0 = callerBotId === "human" || callerBotId === "system";
    let callerName = input.callerName?.trim() || "Human";
    if (!isL0) {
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

    const existing = this.host.announcements.getAnnouncement(input.workspaceId, input.key);
    if (!isL0 && existing) {
      const existingScope = existing.scope ?? "global";
      if (existingScope === "dept" && existing.ownerLeaderBotId !== callerBotId) {
        throw AppError.forbidden("无权修改其他部门的专属公告");
      }
      if (existingScope === "global" && existing.createdByBotId !== callerBotId) {
        throw AppError.forbidden("无权覆盖管理员（L0）或其他 L1 发布的全局公告");
      }
    }

    const effectiveScope: WorkspaceAnnouncementScope =
      input.scope ?? existing?.scope ?? "global";
    if (effectiveScope !== "global" && effectiveScope !== "dept") {
      throw AppError.badRequest("公告范围 scope 仅支持 global 或 dept", "VALIDATION_ERROR", {
        field: "scope",
      });
    }

    let ownerLeaderBotId: string | undefined;
    let ownerLeaderName: string | undefined;
    if (effectiveScope === "dept") {
      if (!isL0) {
        const requestedOwner = input.ownerLeaderBotId?.trim();
        if (requestedOwner && requestedOwner !== callerBotId) {
          throw AppError.forbidden("L1 领导人仅可发布本部门公告，不能代其他部门发布");
        }
        ownerLeaderBotId = callerBotId;
        ownerLeaderName = callerName;
      } else {
        const targetLeaderId =
          input.ownerLeaderBotId?.trim() || existing?.ownerLeaderBotId?.trim() || "";
        if (!targetLeaderId) {
          throw AppError.badRequest(
            "发布部门公告必须指定归属 L1 领导人 ownerLeaderBotId",
            "VALIDATION_ERROR",
            { field: "ownerLeaderBotId" },
          );
        }
        const ownerBot = this.host.store.getBot(targetLeaderId);
        if (!ownerBot || ownerBot.workspaceId !== input.workspaceId || ownerBot.tier !== "leader") {
          throw AppError.badRequest(
            `指定的部门公告归属 L1 领导人不存在或非当前项目 leader: ${targetLeaderId}`,
            "VALIDATION_ERROR",
            { field: "ownerLeaderBotId" },
          );
        }
        ownerLeaderBotId = ownerBot.id;
        ownerLeaderName = ownerBot.name;
      }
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
        scope: effectiveScope,
        ownerLeaderBotId,
        ownerLeaderName,
      },
      { botId: callerBotId, name: callerName },
    );

    let wakeScheduledCount = 0;
    if (input.autoWake === true && !this.host.isShuttingDown()) {
      const allBots = this.host.store.listBots(announcement.workspaceId);
      const pool =
        announcement.scope === "dept" && announcement.ownerLeaderBotId
          ? listDepartmentMembers(
              this.host.store,
              announcement.workspaceId,
              announcement.ownerLeaderBotId,
              allBots,
            )
          : allBots;
      const targets = pool.filter((b) => b.enabled && b.id !== callerBotId);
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
    const isL0 = callerBotId === "human" || callerBotId === "system";
    if (!isL0) {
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
      const existing = this.host.announcements.getAnnouncement(input.workspaceId, input.key);
      if (existing) {
        const existingScope = existing.scope ?? "global";
        if (existingScope === "dept" && existing.ownerLeaderBotId !== callerBotId) {
          throw AppError.forbidden("无权删除其他部门的专属公告");
        }
        if (existingScope === "global" && existing.createdByBotId !== callerBotId) {
          throw AppError.forbidden("无权删除管理员（L0）或其他 L1 发布的全局公告");
        }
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

        const botDeptLeaderId = this.resolveDepartmentLeaderId(workspaceId, botId);
        const unread = this.host.announcements.peekUnreadForBot(
          workspaceId,
          botId,
          latestBot.createdAt,
          botDeptLeaderId,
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
    const syncRes = this.syncTableRowFromActionReply(item, reply);
    if (syncRes.targetMissing) {
      return { wakeDispatched: false, wakeSkippedReason: "table_row_deleted" };
    }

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
