/**
 * Hub-Bot — L0 "Pending My Action" Action Queue Store
 *
 * Physical storage per isolated workspace:
 *   `<HUB_DIR>/state/workspaces/<workspaceId>/actions.json` (0700 dir / 0600 atomic write)
 *
 * Responsibilities:
 *   - Collect structured human-in-the-loop items pushed by Bots (`decision` / `review` / `notice`)
 *   - Support read/unread/star/snooze/archive workflow, counts, search, and pagination
 *   - In-place reply (`replyToAction`) with default auto-archive and async sender-Bot wake
 *   - Hard cross-workspace isolation and global emergency lock protection
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readJsonSafeWithQuarantine, writeJsonAtomicSafe } from "../core/atomic-store.js";
import { isLocked } from "../core/config.js";
import { AppError } from "../core/http.js";
import { createLogger } from "../core/logger.js";
import type {
  ActionItemCategory,
  ActionItemRecord,
  ActionItemReply,
  ActionItemReplyChannel,
  ActionItemStatus,
  ActionQueueCounts,
  BotRoleTier,
  TableRowRef,
} from "./types.js";

const VALID_WORKSPACE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const VALID_CATEGORIES = new Set<ActionItemCategory>(["decision", "review", "notice"]);
const VALID_STATUSES = new Set<ActionItemStatus>(["unread", "read", "archived"]);
const VALID_REPLY_CHANNELS = new Set<ActionItemReplyChannel>(["desktop", "wechat", "bot"]);
const MAX_QUICK_REPLIES = 8;

const actionsLogger = createLogger({ module: "actions" });

export interface PushActionItemInput {
  workspaceId: string;
  category?: ActionItemCategory;
  fromBotId: string;
  fromBotName: string;
  fromTier: BotRoleTier | "human";
  subject: string;
  body: string;
  taskId?: string;
  tableRef?: TableRowRef;
  quickReplies?: string[];
  starred?: boolean;
}

export interface ListActionItemsFilter {
  workspaceId?: string;
  category?: ActionItemCategory;
  status?: ActionItemStatus | "snoozed" | "all";
  includeSnoozed?: boolean;
  starred?: boolean;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface ListActionItemsResult {
  workspaceId: string;
  items: ActionItemRecord[];
  total: number;
  counts: ActionQueueCounts;
}

export interface UpdateActionItemInput {
  status?: ActionItemStatus;
  starred?: boolean;
  snoozedUntil?: string | null;
}

export interface ReplyActionItemInput {
  text: string;
  archive?: boolean;
  channel?: ActionItemReplyChannel;
  from?: "human" | "bot";
  botId?: string;
  botName?: string;
}

export interface ActionReplyWakeResult {
  wakeDispatched: boolean;
  wakeSkippedReason?: string;
}

export interface ReplyActionItemResult {
  item: ActionItemRecord;
  reply: ActionItemReply;
  wakeDispatched: boolean;
  wakeSkippedReason?: string;
}

export interface ActionEventPayload {
  workspaceId: string;
  actionId?: string;
  reason: "pushed" | "updated" | "replied" | "deleted" | "snooze_resurfaced";
}

export interface ActionQueueStoreOptions {
  hubDir: string;
  now?: () => Date;
  isLocked?: () => boolean;
  hasWorkspace?: (workspaceId: string) => boolean;
  listWorkspaceIds?: () => string[];
  getDefaultWorkspaceId?: () => string;
  onReplyWakeBot?: (item: ActionItemRecord, reply: ActionItemReply) => ActionReplyWakeResult;
  onEvent?: (ev: ActionEventPayload) => void;
}

export class ActionQueueStore {
  readonly hubDir: string;
  private readonly nowFn: () => Date;
  private readonly isLockedFn: () => boolean;
  private readonly hasWorkspaceFn?: (workspaceId: string) => boolean;
  private readonly listWorkspaceIdsFn?: () => string[];
  private readonly getDefaultWorkspaceIdFn?: () => string;
  private readonly onReplyWakeBotFn?: (item: ActionItemRecord, reply: ActionItemReply) => ActionReplyWakeResult;
  private readonly onEventFn?: (ev: ActionEventPayload) => void;

  constructor(opts: ActionQueueStoreOptions) {
    this.hubDir = opts.hubDir;
    this.nowFn = opts.now ?? (() => new Date());
    this.isLockedFn = opts.isLocked ?? isLocked;
    this.hasWorkspaceFn = opts.hasWorkspace;
    this.listWorkspaceIdsFn = opts.listWorkspaceIds;
    this.getDefaultWorkspaceIdFn = opts.getDefaultWorkspaceId;
    this.onReplyWakeBotFn = opts.onReplyWakeBot;
    this.onEventFn = opts.onEvent;
  }

  // ── Path & Validation Helpers ─────────────────────────────────────────────

  actionsFile(workspaceId: string): string {
    const cleanWs = workspaceId.trim();
    if (!VALID_WORKSPACE_ID_RE.test(cleanWs)) {
      throw AppError.badRequest(`非法的项目 ID: ${workspaceId}`, "VALIDATION_ERROR", { field: "workspaceId" });
    }
    return path.join(this.hubDir, "state", "workspaces", cleanWs, "actions.json");
  }

  private resolveWorkspaceId(rawWorkspaceId?: string): string {
    const trimmed = rawWorkspaceId?.trim();
    if (!trimmed) {
      return this.getDefaultWorkspaceIdFn?.() ?? "ws-default";
    }
    if (!VALID_WORKSPACE_ID_RE.test(trimmed)) {
      throw AppError.badRequest(`非法的项目 ID: ${trimmed}`, "VALIDATION_ERROR", { field: "workspaceId" });
    }
    if (this.hasWorkspaceFn && !this.hasWorkspaceFn(trimmed)) {
      throw AppError.notFound("WORKSPACE_NOT_FOUND", `顶层项目不存在: ${trimmed}`);
    }
    return trimmed;
  }

  private discoverWorkspaceIds(): string[] {
    const set = new Set<string>();
    if (this.listWorkspaceIdsFn) {
      for (const wsId of this.listWorkspaceIdsFn()) {
        if (VALID_WORKSPACE_ID_RE.test(wsId)) set.add(wsId);
      }
    }
    const wsRoot = path.join(this.hubDir, "state", "workspaces");
    try {
      if (fs.existsSync(wsRoot)) {
        for (const entry of fs.readdirSync(wsRoot, { withFileTypes: true })) {
          if (entry.isDirectory() && VALID_WORKSPACE_ID_RE.test(entry.name)) {
            set.add(entry.name);
          }
        }
      }
    } catch {
      // ignore
    }
    if (set.size === 0) {
      set.add(this.getDefaultWorkspaceIdFn?.() ?? "ws-default");
    }
    return [...set];
  }

  private normalizeReply(raw: unknown): ActionItemReply | null {
    if (!raw || typeof raw !== "object") return null;
    const r = raw as Partial<ActionItemReply>;
    const id = typeof r.id === "string" ? r.id.trim() : "";
    const text = typeof r.text === "string" ? r.text : "";
    if (!id || !text.trim()) return null;
    const channel: ActionItemReplyChannel = VALID_REPLY_CHANNELS.has(r.channel as ActionItemReplyChannel)
      ? (r.channel as ActionItemReplyChannel)
      : "desktop";
    return {
      id,
      ts: typeof r.ts === "string" && r.ts.trim() ? r.ts.trim() : this.nowFn().toISOString(),
      from: r.from === "bot" ? "bot" : "human",
      ...(typeof r.botId === "string" && r.botId.trim() ? { botId: r.botId.trim() } : {}),
      ...(typeof r.botName === "string" && r.botName.trim() ? { botName: r.botName.trim() } : {}),
      text,
      channel,
    };
  }

  private loadWorkspaceItems(workspaceId: string): ActionItemRecord[] {
    const file = this.actionsFile(workspaceId);
    const raw = readJsonSafeWithQuarantine<unknown>(file, [], {
      validate: Array.isArray,
      logger: actionsLogger,
    });
    if (!Array.isArray(raw)) return [];
    const out: ActionItemRecord[] = [];
    for (const entry of raw) {
      if (!entry || typeof entry !== "object") continue;
      const r = entry as Partial<ActionItemRecord>;
      const id = typeof r.id === "string" ? r.id.trim() : "";
      const subject = typeof r.subject === "string" ? r.subject.trim() : "";
      if (!id || !subject) continue;
      const category: ActionItemCategory = VALID_CATEGORIES.has(r.category as ActionItemCategory)
        ? (r.category as ActionItemCategory)
        : "notice";
      const status: ActionItemStatus = VALID_STATUSES.has(r.status as ActionItemStatus)
        ? (r.status as ActionItemStatus)
        : "unread";
      const replies: ActionItemReply[] = Array.isArray(r.replies)
        ? r.replies.map((item) => this.normalizeReply(item)).filter((item): item is ActionItemReply => item !== null)
        : [];
      const quickReplies = Array.isArray(r.quickReplies)
        ? r.quickReplies
            .filter((q): q is string => typeof q === "string" && q.trim().length > 0)
            .map((q) => q.trim())
            .slice(0, MAX_QUICK_REPLIES)
        : undefined;
      out.push({
        id,
        workspaceId,
        category,
        status,
        starred: Boolean(r.starred),
        ...(typeof r.snoozedUntil === "string" && r.snoozedUntil.trim() ? { snoozedUntil: r.snoozedUntil.trim() } : {}),
        fromBotId: typeof r.fromBotId === "string" && r.fromBotId.trim() ? r.fromBotId.trim() : "human",
        fromBotName: typeof r.fromBotName === "string" && r.fromBotName.trim() ? r.fromBotName.trim() : "Agent",
        fromTier:
          r.fromTier === "leader" || r.fromTier === "lead" || r.fromTier === "worker" || r.fromTier === "human"
            ? r.fromTier
            : "worker",
        subject,
        body: typeof r.body === "string" ? r.body : "",
        ...(typeof r.taskId === "string" && r.taskId.trim() ? { taskId: r.taskId.trim() } : {}),
        ...(r.tableRef &&
        typeof r.tableRef === "object" &&
        typeof r.tableRef.tableId === "string" &&
        typeof r.tableRef.rowId === "string" &&
        typeof r.tableRef.code === "string"
          ? {
              tableRef: {
                tableId: r.tableRef.tableId,
                rowId: r.tableRef.rowId,
                code: r.tableRef.code,
              },
            }
          : {}),
        ...(quickReplies && quickReplies.length > 0 ? { quickReplies } : {}),
        replies,
        createdAt: typeof r.createdAt === "string" && r.createdAt.trim() ? r.createdAt.trim() : this.nowFn().toISOString(),
        updatedAt: typeof r.updatedAt === "string" && r.updatedAt.trim() ? r.updatedAt.trim() : this.nowFn().toISOString(),
        ...(typeof r.readAt === "string" && r.readAt.trim() ? { readAt: r.readAt.trim() } : {}),
        ...(typeof r.archivedAt === "string" && r.archivedAt.trim() ? { archivedAt: r.archivedAt.trim() } : {}),
      });
    }
    return out;
  }

  private saveWorkspaceItems(workspaceId: string, items: ActionItemRecord[]): void {
    writeJsonAtomicSafe(this.actionsFile(workspaceId), items, { fileMode: 0o600, logger: actionsLogger });
  }

  private locateAction(
    actionId: string,
    workspaceId?: string,
    strictWorkspace = false,
  ): { workspaceId: string; items: ActionItemRecord[]; index: number } | null {
    const cleanId = actionId.trim();
    if (!cleanId) return null;

    if (workspaceId?.trim()) {
      const wsId = this.resolveWorkspaceId(workspaceId);
      const items = this.loadWorkspaceItems(wsId);
      const index = items.findIndex((i) => i.id === cleanId);
      if (index >= 0) {
        return { workspaceId: wsId, items, index };
      }
      if (strictWorkspace) {
        for (const otherWs of this.discoverWorkspaceIds()) {
          if (otherWs === wsId) continue;
          const otherItems = this.loadWorkspaceItems(otherWs);
          if (otherItems.some((i) => i.id === cleanId)) {
            throw AppError.forbidden("禁止跨项目访问或操作其他隔离项目的待处理事项");
          }
        }
      }
      return null;
    }

    for (const wsId of this.discoverWorkspaceIds()) {
      const items = this.loadWorkspaceItems(wsId);
      const index = items.findIndex((i) => i.id === cleanId);
      if (index >= 0) {
        return { workspaceId: wsId, items, index };
      }
    }
    return null;
  }

  // ── CRUD & Workflow Operations ────────────────────────────────────────────

  private isActivelySnoozed(item: ActionItemRecord, nowMs: number): boolean {
    if (item.status === "archived" || !item.snoozedUntil) return false;
    const ms = Date.parse(item.snoozedUntil);
    return Number.isFinite(ms) && ms > nowMs;
  }

  /**
   * Scans the specified workspace (or all workspaces if omitted) for non-archived items
   * whose `snoozedUntil <= now`, clears `snoozedUntil`, resets them to `unread`, persists
   * atomically, and emits `snooze_resurfaced` events.
   */
  resurfaceDueSnoozed(workspaceId?: string): ActionItemRecord[] {
    const now = this.nowFn();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const targets = workspaceId?.trim() ? [this.resolveWorkspaceId(workspaceId)] : this.discoverWorkspaceIds();
    const resurfaced: ActionItemRecord[] = [];

    for (const wsId of targets) {
      const items = this.loadWorkspaceItems(wsId);
      let mutated = false;
      const wsResurfaced: ActionItemRecord[] = [];

      for (let i = 0; i < items.length; i++) {
        const cur = items[i]!;
        if (cur.status === "archived" || !cur.snoozedUntil) continue;
        const snoozeMs = Date.parse(cur.snoozedUntil);
        if (!Number.isFinite(snoozeMs) || snoozeMs > nowMs) continue;

        const next: ActionItemRecord = {
          ...cur,
          status: "unread",
          updatedAt: nowIso,
        };
        delete next.snoozedUntil;
        delete next.readAt;
        items[i] = next;
        mutated = true;
        wsResurfaced.push(next);
        resurfaced.push(next);
      }

      if (mutated) {
        this.saveWorkspaceItems(wsId, items);
        for (const item of wsResurfaced) {
          actionsLogger.info("稍后处理的待办已到期自动浮起", {
            actionId: item.id,
            workspaceId: wsId,
          });
          this.onEventFn?.({
            workspaceId: wsId,
            actionId: item.id,
            reason: "snooze_resurfaced",
          });
        }
      }
    }

    return resurfaced;
  }

  computeCounts(items: ActionItemRecord[], nowMs: number = this.nowFn().getTime()): ActionQueueCounts {
    const counts: ActionQueueCounts = {
      all: 0,
      unread: 0,
      decision: 0,
      review: 0,
      notice: 0,
      archived: 0,
      starred: 0,
      snoozed: 0,
    };
    for (const item of items) {
      if (item.status === "archived") {
        counts.archived++;
        continue;
      }
      if (this.isActivelySnoozed(item, nowMs)) {
        counts.snoozed++;
        continue;
      }
      counts.all++;
      if (item.status === "unread") counts.unread++;
      if (item.category === "decision") counts.decision++;
      else if (item.category === "review") counts.review++;
      else counts.notice++;
      if (item.starred) counts.starred++;
    }
    return counts;
  }

  pushAction(input: PushActionItemInput): ActionItemRecord {
    const workspaceId = this.resolveWorkspaceId(input.workspaceId);
    const subject = (input.subject ?? "").trim();
    if (!subject) {
      throw AppError.badRequest("标题 subject 不能为空", "VALIDATION_ERROR", { field: "subject" });
    }
    const body = (input.body ?? "").trim();
    if (!body) {
      throw AppError.badRequest("正文 body 不能为空", "VALIDATION_ERROR", { field: "body" });
    }
    const category: ActionItemCategory = input.category ?? "notice";
    if (!VALID_CATEGORIES.has(category)) {
      throw AppError.badRequest(`非法的待处理分类: ${String(category)}`, "VALIDATION_ERROR", { field: "category" });
    }

    const quickReplies = input.quickReplies
      ?.map((q) => q.trim())
      .filter(Boolean)
      .slice(0, MAX_QUICK_REPLIES);

    const nowIso = this.nowFn().toISOString();
    const record: ActionItemRecord = {
      id: `act-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
      workspaceId,
      category,
      status: "unread",
      starred: Boolean(input.starred),
      fromBotId: input.fromBotId.trim() || "human",
      fromBotName: input.fromBotName.trim() || input.fromBotId.trim() || "Agent",
      fromTier: input.fromTier,
      subject,
      body,
      ...(input.taskId?.trim() ? { taskId: input.taskId.trim() } : {}),
      ...(input.tableRef
        ? {
            tableRef: {
              tableId: input.tableRef.tableId,
              rowId: input.tableRef.rowId,
              code: input.tableRef.code,
            },
          }
        : {}),
      ...(quickReplies && quickReplies.length > 0 ? { quickReplies } : {}),
      replies: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const existing = this.loadWorkspaceItems(workspaceId);
    existing.push(record);
    this.saveWorkspaceItems(workspaceId, existing);

    actionsLogger.info("已写入待我处理事项", {
      actionId: record.id,
      workspaceId,
      category: record.category,
      fromBotId: record.fromBotId,
      taskId: record.taskId,
    });
    this.onEventFn?.({
      workspaceId,
      actionId: record.id,
      reason: "pushed",
    });
    return record;
  }

  listActions(filter?: ListActionItemsFilter): ListActionItemsResult {
    const workspaceId = this.resolveWorkspaceId(filter?.workspaceId);
    this.resurfaceDueSnoozed(workspaceId);
    const nowMs = this.nowFn().getTime();
    const allItems = this.loadWorkspaceItems(workspaceId);
    const counts = this.computeCounts(allItems, nowMs);

    let filtered = allItems;
    if (!filter?.status) {
      filtered = filtered.filter(
        (item) =>
          item.status !== "archived" &&
          (filter?.includeSnoozed === true || !this.isActivelySnoozed(item, nowMs)),
      );
    } else if (filter.status === "snoozed") {
      filtered = filtered.filter((item) => this.isActivelySnoozed(item, nowMs));
    } else if (filter.status !== "all") {
      filtered = filtered.filter(
        (item) =>
          item.status === filter.status &&
          (filter.status === "archived" ||
            filter.includeSnoozed === true ||
            !this.isActivelySnoozed(item, nowMs)),
      );
    }

    if (filter?.category) {
      filtered = filtered.filter((item) => item.category === filter.category);
    }
    if (typeof filter?.starred === "boolean") {
      filtered = filtered.filter((item) => item.starred === filter.starred);
    }
    if (filter?.q?.trim()) {
      const needle = filter.q.trim().toLowerCase();
      filtered = filtered.filter((item) => {
        if (item.subject.toLowerCase().includes(needle)) return true;
        if (item.body.toLowerCase().includes(needle)) return true;
        if (item.fromBotName.toLowerCase().includes(needle)) return true;
        if (item.taskId?.toLowerCase().includes(needle)) return true;
        return item.replies.some((r) => r.text.toLowerCase().includes(needle));
      });
    }

    filtered = [...filtered].sort((a, b) => {
      const diff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
      if (diff !== 0) return diff;
      return b.createdAt.localeCompare(a.createdAt);
    });

    const total = filtered.length;
    const offset = Math.max(0, Math.floor(filter?.offset ?? 0));
    const limit = Math.max(1, Math.min(200, Math.floor(filter?.limit ?? 50)));
    const items = filtered.slice(offset, offset + limit);

    return { workspaceId, items, total, counts };
  }

  listActiveWorkspaceActions(workspaceId?: string): ActionItemRecord[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    this.resurfaceDueSnoozed(wsId);
    const nowMs = this.nowFn().getTime();
    return this.loadWorkspaceItems(wsId).filter(
      (item) => item.status !== "archived" && !this.isActivelySnoozed(item, nowMs),
    );
  }

  getAction(actionId: string, workspaceId?: string, strictWorkspace = false): ActionItemRecord {
    const hit = this.locateAction(actionId, workspaceId, strictWorkspace);
    if (!hit) {
      throw AppError.notFound("ACTION_NOT_FOUND", `待处理事项不存在: ${actionId}`);
    }
    return hit.items[hit.index]!;
  }

  updateAction(
    actionId: string,
    patch: UpdateActionItemInput,
    opts?: { workspaceId?: string; strictWorkspace?: boolean },
  ): ActionItemRecord {
    const hit = this.locateAction(actionId, opts?.workspaceId, opts?.strictWorkspace);
    if (!hit) {
      throw AppError.notFound("ACTION_NOT_FOUND", `待处理事项不存在: ${actionId}`);
    }
    const cur = hit.items[hit.index]!;
    const nowIso = this.nowFn().toISOString();
    const next: ActionItemRecord = { ...cur };

    if (patch.status !== undefined) {
      if (!VALID_STATUSES.has(patch.status)) {
        throw AppError.badRequest(`非法的待处理状态: ${String(patch.status)}`, "VALIDATION_ERROR", {
          field: "status",
        });
      }
      next.status = patch.status;
      if (patch.status === "read") {
        next.readAt = cur.readAt ?? nowIso;
        delete next.archivedAt;
      } else if (patch.status === "unread") {
        delete next.readAt;
        delete next.archivedAt;
      } else if (patch.status === "archived") {
        next.readAt = cur.readAt ?? nowIso;
        next.archivedAt = nowIso;
      }
    }

    if (patch.starred !== undefined) {
      next.starred = Boolean(patch.starred);
    }

    if (patch.snoozedUntil !== undefined) {
      if (patch.snoozedUntil === null || !patch.snoozedUntil.trim()) {
        delete next.snoozedUntil;
      } else {
        const ms = Date.parse(patch.snoozedUntil.trim());
        if (!Number.isFinite(ms)) {
          throw AppError.badRequest("snoozedUntil 必须是合法的 ISO 8601 时间字符串", "VALIDATION_ERROR", {
            field: "snoozedUntil",
          });
        }
        next.snoozedUntil = new Date(ms).toISOString();
      }
    }

    next.updatedAt = nowIso;
    hit.items[hit.index] = next;
    this.saveWorkspaceItems(hit.workspaceId, hit.items);
    this.onEventFn?.({
      workspaceId: hit.workspaceId,
      actionId: next.id,
      reason: "updated",
    });
    return next;
  }

  /**
   * Finds the first active (non-archived) Action Queue item linked to a specific
   * `(workspaceId, tableId, rowId)` and `category`.
   */
  findActiveActionByTableRef(
    workspaceId: string,
    tableId: string,
    rowId: string,
    category: ActionItemCategory = "review",
  ): ActionItemRecord | null {
    const wsId = this.resolveWorkspaceId(workspaceId);
    const cleanTableId = tableId.trim();
    const cleanRowId = rowId.trim();
    if (!cleanTableId || !cleanRowId) return null;
    const items = this.loadWorkspaceItems(wsId);
    return (
      items.find(
        (cur) =>
          cur.status !== "archived" &&
          cur.category === category &&
          cur.tableRef?.tableId === cleanTableId &&
          cur.tableRef?.rowId === cleanRowId,
      ) ?? null
    );
  }

  /**
   * Idempotently pushes or updates a `review` Action Queue card linked to a specific
   * `(workspaceId, tableId, rowId)`. If an active (non-archived) review card already exists
   * for the row, updates its `subject`/`body`/`updatedAt` in place instead of creating a duplicate.
   */
  upsertReviewActionByTableRef(input: PushActionItemInput): ActionItemRecord {
    const tableRef = input.tableRef;
    if (!tableRef?.tableId?.trim() || !tableRef?.rowId?.trim()) {
      return this.pushAction(input);
    }
    if (this.isLockedFn()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止推送待我处理事项");
    }

    const wsId = this.resolveWorkspaceId(input.workspaceId);
    const cleanTableId = tableRef.tableId.trim();
    const cleanRowId = tableRef.rowId.trim();
    const items = this.loadWorkspaceItems(wsId);
    const idx = items.findIndex(
      (cur) =>
        cur.status !== "archived" &&
        cur.category === "review" &&
        cur.tableRef?.tableId === cleanTableId &&
        cur.tableRef?.rowId === cleanRowId,
    );

    if (idx === -1) {
      return this.pushAction(input);
    }

    const subject = (input.subject ?? "").trim();
    if (!subject) {
      throw AppError.badRequest("标题 subject 不能为空", "VALIDATION_ERROR", {
        field: "subject",
      });
    }
    const body = (input.body ?? "").trim();
    if (!body) {
      throw AppError.badRequest("正文 body 不能为空", "VALIDATION_ERROR", {
        field: "body",
      });
    }

    const cur = items[idx]!;
    const nowIso = this.nowFn().toISOString();
    const quickReplies = Array.isArray(input.quickReplies)
      ? input.quickReplies
          .filter((q): q is string => typeof q === "string" && q.trim().length > 0)
          .map((q) => q.trim())
          .slice(0, MAX_QUICK_REPLIES)
      : cur.quickReplies;

    const next: ActionItemRecord = {
      ...cur,
      fromBotId: (input.fromBotId ?? cur.fromBotId).trim() || cur.fromBotId,
      fromBotName: (input.fromBotName ?? cur.fromBotName).trim() || cur.fromBotName,
      fromTier: input.fromTier ?? cur.fromTier,
      subject,
      body,
      tableRef: {
        tableId: cleanTableId,
        rowId: cleanRowId,
        code: tableRef.code.trim(),
      },
      ...(quickReplies && quickReplies.length > 0 ? { quickReplies } : {}),
      updatedAt: nowIso,
    };

    items[idx] = next;
    this.saveWorkspaceItems(wsId, items);
    actionsLogger.info("已幂等更新关联项目规划行的待验收事项", {
      actionId: next.id,
      workspaceId: wsId,
      tableId: cleanTableId,
      rowId: cleanRowId,
    });
    this.onEventFn?.({
      workspaceId: wsId,
      actionId: next.id,
      reason: "updated",
    });
    return next;
  }

  /**
   * Automatically archives active (non-archived) Action Queue items linked to a specific
   * project table (`rowId` omitted) or table row (`tableRef`).
   */
  archiveActionsByTableRef(
    workspaceId: string,
    tableId: string,
    rowId?: string,
    opts?: {
      categories?: ActionItemCategory[] | "all";
      note?: string;
      excludeActionId?: string;
    },
  ): string[] {
    const wsId = this.resolveWorkspaceId(workspaceId);
    const cleanTableId = tableId.trim();
    const cleanRowId = rowId?.trim() || "";
    if (!cleanTableId) return [];

    const matchAllCategories = opts?.categories === "all";
    const allowedCategories = matchAllCategories
      ? null
      : new Set<ActionItemCategory>(Array.isArray(opts?.categories) ? opts.categories : ["review"]);
    const items = this.loadWorkspaceItems(wsId);
    const nowIso = this.nowFn().toISOString();
    const note = opts?.note?.trim();
    const archivedIds: string[] = [];

    for (let i = 0; i < items.length; i++) {
      const cur = items[i]!;
      if (cur.status === "archived") continue;
      if (opts?.excludeActionId && cur.id === opts.excludeActionId) continue;
      if (allowedCategories && !allowedCategories.has(cur.category)) continue;
      if (cur.tableRef?.tableId !== cleanTableId) continue;
      if (cleanRowId && cur.tableRef?.rowId !== cleanRowId) continue;

      const next: ActionItemRecord = {
        ...cur,
        status: "archived",
        readAt: cur.readAt ?? nowIso,
        archivedAt: nowIso,
        updatedAt: nowIso,
      };
      delete next.snoozedUntil;
      if (note) {
        next.replies = [
          ...cur.replies,
          {
            id: `arep-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
            ts: nowIso,
            from: "human",
            text: note,
            channel: "desktop",
          },
        ];
      }
      items[i] = next;
      archivedIds.push(next.id);
    }

    if (archivedIds.length === 0) return [];

    this.saveWorkspaceItems(wsId, items);
    for (const actionId of archivedIds) {
      actionsLogger.info("已按项目规划关联自动归档待处理事项", {
        actionId,
        workspaceId: wsId,
        tableId: cleanTableId,
        ...(cleanRowId ? { rowId: cleanRowId } : {}),
      });
      this.onEventFn?.({
        workspaceId: wsId,
        actionId,
        reason: "updated",
      });
    }
    return archivedIds;
  }

  replyToAction(
    actionId: string,
    input: ReplyActionItemInput,
    opts?: { workspaceId?: string; strictWorkspace?: boolean },
  ): ReplyActionItemResult {
    if (this.isLockedFn()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止回复待处理事项并唤醒 Bot");
    }

    const text = (input.text ?? "").trim();
    if (!text) {
      throw AppError.badRequest("回复内容 text 不能为空", "VALIDATION_ERROR", { field: "text" });
    }

    const hit = this.locateAction(actionId, opts?.workspaceId, opts?.strictWorkspace);
    if (!hit) {
      throw AppError.notFound("ACTION_NOT_FOUND", `待处理事项不存在: ${actionId}`);
    }

    const cur = hit.items[hit.index]!;
    const nowIso = this.nowFn().toISOString();
    const channel: ActionItemReplyChannel = input.channel ?? "desktop";
    if (!VALID_REPLY_CHANNELS.has(channel)) {
      throw AppError.badRequest(`非法的回复通道: ${String(channel)}`, "VALIDATION_ERROR", { field: "channel" });
    }

    const reply: ActionItemReply = {
      id: `arep-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
      ts: nowIso,
      from: input.from ?? "human",
      ...(input.botId?.trim() ? { botId: input.botId.trim() } : {}),
      ...(input.botName?.trim() ? { botName: input.botName.trim() } : {}),
      text,
      channel,
    };

    const shouldArchive = input.archive !== false;
    const next: ActionItemRecord = {
      ...cur,
      replies: [...cur.replies, reply],
      status: shouldArchive ? "archived" : cur.status === "unread" ? "read" : cur.status,
      readAt: cur.readAt ?? nowIso,
      ...(shouldArchive ? { archivedAt: nowIso } : {}),
      updatedAt: nowIso,
    };

    // Persist reply BEFORE waking sender Bot so reply is never lost even if Bot is paused/deleted
    hit.items[hit.index] = next;
    this.saveWorkspaceItems(hit.workspaceId, hit.items);

    let wakeResult: ActionReplyWakeResult = {
      wakeDispatched: false,
      wakeSkippedReason: "wake_handler_not_configured",
    };
    if (this.onReplyWakeBotFn) {
      wakeResult = this.onReplyWakeBotFn(next, reply);
    }

    actionsLogger.info("已保存待处理事项回复", {
      actionId: next.id,
      workspaceId: hit.workspaceId,
      archived: shouldArchive,
      wakeDispatched: wakeResult.wakeDispatched,
      ...(wakeResult.wakeSkippedReason ? { wakeSkippedReason: wakeResult.wakeSkippedReason } : {}),
    });
    this.onEventFn?.({
      workspaceId: hit.workspaceId,
      actionId: next.id,
      reason: "replied",
    });

    return {
      item: next,
      reply,
      wakeDispatched: wakeResult.wakeDispatched,
      ...(wakeResult.wakeSkippedReason ? { wakeSkippedReason: wakeResult.wakeSkippedReason } : {}),
    };
  }

  deleteAction(actionId: string, opts?: { workspaceId?: string; strictWorkspace?: boolean }): boolean {
    const hit = this.locateAction(actionId, opts?.workspaceId, opts?.strictWorkspace);
    if (!hit) {
      throw AppError.notFound("ACTION_NOT_FOUND", `待处理事项不存在: ${actionId}`);
    }
    hit.items.splice(hit.index, 1);
    this.saveWorkspaceItems(hit.workspaceId, hit.items);
    actionsLogger.info("已删除待处理事项", {
      actionId: actionId.trim(),
      workspaceId: hit.workspaceId,
    });
    this.onEventFn?.({
      workspaceId: hit.workspaceId,
      actionId: actionId.trim(),
      reason: "deleted",
    });
    return true;
  }

  /**
   * Removes persisted action queue storage for a deleted workspace.
   */
  purgeWorkspace(workspaceId: string): boolean {
    const file = this.actionsFile(workspaceId);
    let removed = false;
    try {
      if (fs.existsSync(file)) {
        fs.unlinkSync(file);
        removed = true;
      }
      const wsDir = path.dirname(file);
      if (fs.existsSync(wsDir)) {
        const entries = fs.readdirSync(wsDir);
        if (entries.length === 0) {
          fs.rmdirSync(wsDir);
        }
      }
    } catch (err) {
      actionsLogger.warn("清理已删除项目的 Action Queue 文件时出现异常", {
        workspaceId,
        err,
      });
    }
    if (removed) {
      actionsLogger.info("已级联清理项目的 Action Queue 文件", { workspaceId });
    }
    return removed;
  }
}
