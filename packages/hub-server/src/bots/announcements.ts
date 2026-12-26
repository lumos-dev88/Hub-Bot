/**
 * Hub-Bot — Workspace Global Announcements Store (`workspace-announcements`)
 *
 * Physical storage per isolated workspace:
 *   `<HUB_DIR>/state/workspaces/<workspaceId>/announcements.json` (0700 dir / 0600 atomic write)
 *
 * Design guarantees:
 *   - 100% per-workspace physical isolation with strict `workspaceId` path-traversal checks
 *   - Idempotent key-based upsert (`version++` on update) to prevent mailbox spam
 *   - Hard caps: max 5 active `pinnedForNewBots` items, max 20 active items total, max 1500 chars body
 *   - New Bots inherit ONLY `pinnedForNewBots: true` announcements; non-pinned history broadcasts are
 *     visible only to existing Bots (`botCreatedAt <= entry.updatedAt`)
 *   - Per-Bot read cursor (`readBy[botId] = version`) persisted atomically on consumption
 */

import fs from "node:fs";
import path from "node:path";
import { readJsonSafeWithQuarantine, writeJsonAtomicSafe } from "../core/atomic-store.js";
import { AppError } from "../core/http.js";
import { createLogger } from "../core/logger.js";
import type { WorkspaceAnnouncementRecord, WorkspaceAnnouncementScope } from "./types.js";

export const VALID_WORKSPACE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
export const VALID_ANNOUNCEMENT_KEY_RE = /^[a-zA-Z0-9._:/-]{1,64}$/;
export const MAX_ACTIVE_PINNED_ANNOUNCEMENTS = 5;
export const MAX_ACTIVE_ANNOUNCEMENTS = 20;
export const MAX_ANNOUNCEMENT_TITLE_LEN = 120;
export const MAX_ANNOUNCEMENT_BODY_LEN = 1500;
const MAX_BLACKBOARD_REFS = 16;

const announcementsLogger = createLogger({ module: "announcements" });

function cloneRecord(rec: WorkspaceAnnouncementRecord): WorkspaceAnnouncementRecord {
  return {
    ...rec,
    ...(rec.blackboardRefs ? { blackboardRefs: [...rec.blackboardRefs] } : {}),
    readBy: { ...(rec.readBy ?? {}) },
  };
}

function isExpiredAt(entry: WorkspaceAnnouncementRecord, nowMs: number): boolean {
  if (!entry.expiresAt) return false;
  const expMs = Date.parse(entry.expiresAt);
  if (Number.isNaN(expMs)) return false;
  return expMs <= nowMs;
}

function normalizeAnnouncementScope(entry: {
  scope?: WorkspaceAnnouncementScope;
  ownerLeaderBotId?: string;
}): WorkspaceAnnouncementScope {
  return entry.scope === "dept" && typeof entry.ownerLeaderBotId === "string" && entry.ownerLeaderBotId.trim()
    ? "dept"
    : "global";
}

function quotaBucketKey(entry: {
  scope?: WorkspaceAnnouncementScope;
  ownerLeaderBotId?: string;
}): string {
  const scope = normalizeAnnouncementScope(entry);
  return scope === "dept" ? `dept:${entry.ownerLeaderBotId!.trim()}` : "global";
}

function isVisibleToBot(
  entry: WorkspaceAnnouncementRecord,
  botCreatedAt?: string,
  botDeptLeaderId?: string,
): boolean {
  const scope = normalizeAnnouncementScope(entry);
  if (scope === "dept") {
    const cleanBotDept = botDeptLeaderId?.trim();
    if (!cleanBotDept || cleanBotDept !== entry.ownerLeaderBotId?.trim()) {
      return false;
    }
  }
  if (entry.pinnedForNewBots) return true;
  if (!botCreatedAt) return true;
  const botMs = Date.parse(botCreatedAt);
  const updatedMs = Date.parse(entry.updatedAt);
  if (Number.isNaN(botMs) || Number.isNaN(updatedMs)) return true;
  return botMs <= updatedMs;
}

function sortAnnouncements(items: WorkspaceAnnouncementRecord[]): WorkspaceAnnouncementRecord[] {
  return [...items].sort((a, b) => {
    if (a.pinnedForNewBots !== b.pinnedForNewBots) {
      return a.pinnedForNewBots ? -1 : 1;
    }
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

function normalizeBlackboardRefs(refs: string[] | undefined): string[] | undefined {
  if (!refs) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of refs) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.length > 128) {
      throw AppError.badRequest("blackboardRefs 中单条 key 长度不能超过 128 字符", "VALIDATION_ERROR", {
        field: "blackboardRefs",
      });
    }
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length > MAX_BLACKBOARD_REFS) {
      throw AppError.badRequest(`blackboardRefs 最多支持 ${MAX_BLACKBOARD_REFS} 个指针`, "VALIDATION_ERROR", {
        field: "blackboardRefs",
      });
    }
  }
  return out.length > 0 ? out : undefined;
}

export interface UpsertAnnouncementInput {
  key: string;
  title: string;
  body: string;
  pinnedForNewBots?: boolean;
  blackboardRefs?: string[];
  expiresAt?: string | null;
  scope?: WorkspaceAnnouncementScope;
  ownerLeaderBotId?: string;
  ownerLeaderName?: string;
}

export interface AnnouncementCaller {
  botId: string;
  name: string;
}

export interface ListAnnouncementsOptions {
  includeExpired?: boolean;
  botId?: string;
  botCreatedAt?: string;
  botDeptLeaderId?: string;
  unreadOnly?: boolean;
  scope?: WorkspaceAnnouncementScope;
  ownerLeaderBotId?: string;
}

export interface WorkspaceAnnouncementStoreOptions {
  hubDir: string;
  now?: () => Date;
  hasWorkspace?: (workspaceId: string) => boolean;
}

export class WorkspaceAnnouncementStore {
  private readonly hubDir: string;
  private readonly nowFn: () => Date;
  private readonly hasWorkspaceFn?: (workspaceId: string) => boolean;

  constructor(opts: WorkspaceAnnouncementStoreOptions) {
    this.hubDir = opts.hubDir;
    this.nowFn = opts.now ?? (() => new Date());
    this.hasWorkspaceFn = opts.hasWorkspace;
  }

  private assertValidWorkspaceId(workspaceId: string): string {
    const trimmed = typeof workspaceId === "string" ? workspaceId.trim() : "";
    if (!trimmed || !VALID_WORKSPACE_ID_RE.test(trimmed)) {
      throw AppError.badRequest(`非法的项目 ID: ${workspaceId || "(空)"}`, "VALIDATION_ERROR", {
        field: "workspaceId",
      });
    }
    return trimmed;
  }

  private assertWorkspaceExists(workspaceId: string): string {
    const cleanId = this.assertValidWorkspaceId(workspaceId);
    if (this.hasWorkspaceFn && !this.hasWorkspaceFn(cleanId)) {
      throw AppError.notFound("WORKSPACE_NOT_FOUND", `顶层项目不存在: ${cleanId}`);
    }
    return cleanId;
  }

  private assertValidKey(key: string): string {
    const trimmed = typeof key === "string" ? key.trim() : "";
    if (!trimmed || !VALID_ANNOUNCEMENT_KEY_RE.test(trimmed)) {
      throw AppError.badRequest(
        "公告 key 不合法（仅允许 1-64 位字母、数字与 . _ : / - 字符）",
        "VALIDATION_ERROR",
        { field: "key" },
      );
    }
    if (trimmed.includes("..")) {
      throw AppError.badRequest("公告 key 不允许包含 '..'", "VALIDATION_ERROR", { field: "key" });
    }
    return trimmed;
  }

  announcementsFilePath(workspaceId: string): string {
    const cleanId = this.assertValidWorkspaceId(workspaceId);
    return path.join(this.hubDir, "state", "workspaces", cleanId, "announcements.json");
  }

  private loadAll(workspaceId: string): WorkspaceAnnouncementRecord[] {
    const filePath = this.announcementsFilePath(workspaceId);
    const raw = readJsonSafeWithQuarantine<unknown>(filePath, [], {
      validate: Array.isArray,
      logger: announcementsLogger,
    });
    if (!Array.isArray(raw)) return [];
    const out: WorkspaceAnnouncementRecord[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Partial<WorkspaceAnnouncementRecord>;
      if (typeof rec.key !== "string" || typeof rec.title !== "string" || typeof rec.body !== "string") {
        continue;
      }
      const scope = normalizeAnnouncementScope({
        scope: rec.scope,
        ownerLeaderBotId: typeof rec.ownerLeaderBotId === "string" ? rec.ownerLeaderBotId : undefined,
      });
      const ownerLeaderBotId =
        scope === "dept" && typeof rec.ownerLeaderBotId === "string" ? rec.ownerLeaderBotId.trim() : undefined;
      const ownerLeaderName =
        scope === "dept" && typeof rec.ownerLeaderName === "string" && rec.ownerLeaderName.trim()
          ? rec.ownerLeaderName.trim()
          : undefined;
      out.push({
        key: rec.key,
        workspaceId: typeof rec.workspaceId === "string" ? rec.workspaceId : workspaceId,
        title: rec.title,
        body: rec.body,
        pinnedForNewBots: Boolean(rec.pinnedForNewBots),
        ...(Array.isArray(rec.blackboardRefs) && rec.blackboardRefs.length > 0
          ? { blackboardRefs: rec.blackboardRefs.filter((v): v is string => typeof v === "string") }
          : {}),
        createdByBotId: typeof rec.createdByBotId === "string" ? rec.createdByBotId : "human",
        createdByName: typeof rec.createdByName === "string" ? rec.createdByName : "Human",
        version: typeof rec.version === "number" && Number.isFinite(rec.version) && rec.version >= 1 ? rec.version : 1,
        createdAt: typeof rec.createdAt === "string" ? rec.createdAt : new Date(0).toISOString(),
        updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : new Date(0).toISOString(),
        ...(typeof rec.expiresAt === "string" && rec.expiresAt ? { expiresAt: rec.expiresAt } : {}),
        scope,
        ...(ownerLeaderBotId ? { ownerLeaderBotId } : {}),
        ...(ownerLeaderName ? { ownerLeaderName } : {}),
        readBy:
          rec.readBy && typeof rec.readBy === "object" && !Array.isArray(rec.readBy)
            ? Object.fromEntries(
                Object.entries(rec.readBy).filter(
                  ([k, v]) => typeof k === "string" && typeof v === "number" && Number.isFinite(v),
                ),
              )
            : {},
      });
    }
    return out;
  }

  private saveAll(workspaceId: string, items: WorkspaceAnnouncementRecord[]): void {
    const filePath = this.announcementsFilePath(workspaceId);
    writeJsonAtomicSafe(filePath, items, { fileMode: 0o600, logger: announcementsLogger });
  }

  upsertAnnouncement(
    workspaceId: string,
    input: UpsertAnnouncementInput,
    caller: AnnouncementCaller,
  ): WorkspaceAnnouncementRecord {
    const cleanWsId = this.assertWorkspaceExists(workspaceId);
    const key = this.assertValidKey(input.key);

    const title = typeof input.title === "string" ? input.title.trim() : "";
    if (!title) {
      throw AppError.badRequest("公告标题 title 不能为空", "VALIDATION_ERROR", { field: "title" });
    }
    if (title.length > MAX_ANNOUNCEMENT_TITLE_LEN) {
      throw AppError.badRequest(
        `公告标题长度不能超过 ${MAX_ANNOUNCEMENT_TITLE_LEN} 字符（当前 ${title.length}）`,
        "VALIDATION_ERROR",
        { field: "title" },
      );
    }

    const body = typeof input.body === "string" ? input.body.trim() : "";
    if (!body) {
      throw AppError.badRequest("公告正文 body 不能为空", "VALIDATION_ERROR", { field: "body" });
    }
    if (body.length > MAX_ANNOUNCEMENT_BODY_LEN) {
      throw AppError.badRequest(
        `公告正文长度不能超过 ${MAX_ANNOUNCEMENT_BODY_LEN} 字符（当前 ${body.length}）；长文档请写入项目共享黑板，并在公告中通过 blackboardRefs 给出指针`,
        "VALIDATION_ERROR",
        { field: "body" },
      );
    }

    let expiresAt: string | undefined;
    if (input.expiresAt !== undefined && input.expiresAt !== null && input.expiresAt !== "") {
      if (typeof input.expiresAt !== "string") {
        throw AppError.badRequest("expiresAt 必须是 ISO 8601 时间字符串", "VALIDATION_ERROR", {
          field: "expiresAt",
        });
      }
      const parsedMs = Date.parse(input.expiresAt.trim());
      if (Number.isNaN(parsedMs)) {
        throw AppError.badRequest(`expiresAt 不是合法的 ISO 8601 时间: ${input.expiresAt}`, "VALIDATION_ERROR", {
          field: "expiresAt",
        });
      }
      expiresAt = new Date(parsedMs).toISOString();
    }

    const blackboardRefs = normalizeBlackboardRefs(input.blackboardRefs);

    const nowDate = this.nowFn();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();

    const all = this.loadAll(cleanWsId);
    const existingIdx = all.findIndex((item) => item.key === key);
    const existing = existingIdx >= 0 ? all[existingIdx] : undefined;

    const pinnedForNewBots =
      input.pinnedForNewBots !== undefined ? Boolean(input.pinnedForNewBots) : (existing?.pinnedForNewBots ?? false);

    const rawScope = input.scope ?? existing?.scope ?? "global";
    if (rawScope !== "global" && rawScope !== "dept") {
      throw AppError.badRequest("公告范围 scope 仅允许 global 或 dept", "VALIDATION_ERROR", {
        field: "scope",
      });
    }
    const scope: WorkspaceAnnouncementScope = rawScope;
    const ownerLeaderBotId =
      scope === "dept" ? (input.ownerLeaderBotId?.trim() || existing?.ownerLeaderBotId?.trim() || "") : "";
    if (scope === "dept" && !ownerLeaderBotId) {
      throw AppError.badRequest("部门公告必须指定归属 L1 领导人 ownerLeaderBotId", "VALIDATION_ERROR", {
        field: "ownerLeaderBotId",
      });
    }
    const ownerLeaderName =
      scope === "dept"
        ? input.ownerLeaderName?.trim() || existing?.ownerLeaderName?.trim() || undefined
        : undefined;

    const targetBucket = quotaBucketKey({ scope, ownerLeaderBotId });
    const isNextActive = !expiresAt || Date.parse(expiresAt) > nowMs;
    if (isNextActive) {
      const otherActiveInBucket = all.filter(
        (item) => item.key !== key && !isExpiredAt(item, nowMs) && quotaBucketKey(item) === targetBucket,
      );
      if (pinnedForNewBots) {
        const otherActivePinned = otherActiveInBucket.filter((item) => item.pinnedForNewBots).length;
        if (otherActivePinned >= MAX_ACTIVE_PINNED_ANNOUNCEMENTS) {
          throw AppError.conflict(
            "CONFLICT",
            scope === "dept"
              ? `该部门常驻新人公告（pinnedForNewBots: true）已达上限 ${MAX_ACTIVE_PINNED_ANNOUNCEMENTS} 条，请按已有 key 覆盖更新或先下架旧公告`
              : `该项目常驻新人公告（pinnedForNewBots: true）已达上限 ${MAX_ACTIVE_PINNED_ANNOUNCEMENTS} 条，请按已有 key 覆盖更新或先下架旧公告`,
          );
        }
      }
      if (otherActiveInBucket.length >= MAX_ACTIVE_ANNOUNCEMENTS) {
        throw AppError.conflict(
          "CONFLICT",
          scope === "dept"
            ? `该部门活跃公告数量已达上限 ${MAX_ACTIVE_ANNOUNCEMENTS} 条，请覆盖已有 key 或先下架过期/旧公告`
            : `该项目活跃公告数量已达上限 ${MAX_ACTIVE_ANNOUNCEMENTS} 条，请覆盖已有 key 或先下架过期/旧公告`,
        );
      }
    }

    const version = existing ? existing.version + 1 : 1;
    const readBy: Record<string, number> = existing ? { ...existing.readBy } : {};
    if (caller.botId && caller.botId !== "human" && caller.botId !== "system") {
      readBy[caller.botId] = version;
    }

    const record: WorkspaceAnnouncementRecord = {
      key,
      workspaceId: cleanWsId,
      title,
      body,
      pinnedForNewBots,
      ...(blackboardRefs ? { blackboardRefs } : {}),
      createdByBotId: caller.botId || "human",
      createdByName: caller.name || caller.botId || "Human",
      version,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
      ...(expiresAt ? { expiresAt } : {}),
      scope,
      ...(scope === "dept" && ownerLeaderBotId ? { ownerLeaderBotId } : {}),
      ...(scope === "dept" && ownerLeaderName ? { ownerLeaderName } : {}),
      readBy,
    };

    if (existingIdx >= 0) {
      all[existingIdx] = record;
    } else {
      all.push(record);
    }

    this.saveAll(cleanWsId, all);
    announcementsLogger.info(`已${existing ? "更新" : "发布"}项目全局公告: ${key} (v${version})`, {
      workspaceId: cleanWsId,
      key,
      version,
      pinnedForNewBots,
      callerBotId: record.createdByBotId,
    });
    return cloneRecord(record);
  }

  getAnnouncement(workspaceId: string, key: string): WorkspaceAnnouncementRecord | null {
    const cleanWsId = this.assertWorkspaceExists(workspaceId);
    const cleanKey = this.assertValidKey(key);
    const hit = this.loadAll(cleanWsId).find((item) => item.key === cleanKey);
    return hit ? cloneRecord(hit) : null;
  }

  listAnnouncements(workspaceId: string, opts: ListAnnouncementsOptions = {}): WorkspaceAnnouncementRecord[] {
    const cleanWsId = this.assertWorkspaceExists(workspaceId);
    const nowMs = this.nowFn().getTime();
    const all = this.loadAll(cleanWsId);

    const filterOwnerId = opts.ownerLeaderBotId?.trim();
    const filtered = all.filter((item) => {
      if (!opts.includeExpired && isExpiredAt(item, nowMs)) return false;
      if (opts.scope && normalizeAnnouncementScope(item) !== opts.scope) return false;
      if (filterOwnerId && item.ownerLeaderBotId?.trim() !== filterOwnerId) return false;
      if (opts.botId) {
        if (!isVisibleToBot(item, opts.botCreatedAt, opts.botDeptLeaderId)) return false;
        if (opts.unreadOnly && (item.readBy[opts.botId] ?? 0) >= item.version) return false;
      }
      return true;
    });

    return sortAnnouncements(filtered).map(cloneRecord);
  }

  deleteAnnouncement(workspaceId: string, key: string): boolean {
    const cleanWsId = this.assertWorkspaceExists(workspaceId);
    const cleanKey = this.assertValidKey(key);
    const all = this.loadAll(cleanWsId);
    const next = all.filter((item) => item.key !== cleanKey);
    if (next.length === all.length) {
      throw AppError.notFound("ANNOUNCEMENT_NOT_FOUND", `项目全局公告不存在: ${cleanKey}`);
    }
    this.saveAll(cleanWsId, next);
    announcementsLogger.info(`已下架项目全局公告: ${cleanKey}`, {
      workspaceId: cleanWsId,
      key: cleanKey,
    });
    return true;
  }

  peekUnreadForBot(
    workspaceId: string,
    botId: string,
    botCreatedAt?: string,
    botDeptLeaderId?: string,
  ): WorkspaceAnnouncementRecord[] {
    const cleanWsId = this.assertValidWorkspaceId(workspaceId);
    if (!botId?.trim()) return [];
    const nowMs = this.nowFn().getTime();
    const all = this.loadAll(cleanWsId);
    const matched = all.filter(
      (item) =>
        !isExpiredAt(item, nowMs) &&
        isVisibleToBot(item, botCreatedAt, botDeptLeaderId) &&
        (item.readBy[botId] ?? 0) < item.version,
    );
    return sortAnnouncements(matched).map(cloneRecord);
  }

  peekUnreadCountForBot(
    workspaceId: string,
    botId: string,
    botCreatedAt?: string,
    botDeptLeaderId?: string,
  ): number {
    return this.peekUnreadForBot(workspaceId, botId, botCreatedAt, botDeptLeaderId).length;
  }

  markReadForBot(
    workspaceId: string,
    botId: string,
    items: Array<{ key: string; version: number }>,
  ): number {
    const cleanWsId = this.assertValidWorkspaceId(workspaceId);
    if (!botId?.trim() || items.length === 0) return 0;
    const versionMap = new Map<string, number>();
    for (const item of items) {
      if (!item.key || typeof item.version !== "number" || !Number.isFinite(item.version)) continue;
      const prev = versionMap.get(item.key) ?? 0;
      if (item.version > prev) versionMap.set(item.key, item.version);
    }
    if (versionMap.size === 0) return 0;

    const all = this.loadAll(cleanWsId);
    let updatedCount = 0;
    for (const entry of all) {
      const deliveredVersion = versionMap.get(entry.key);
      if (deliveredVersion === undefined) continue;
      const current = entry.readBy[botId] ?? 0;
      if (deliveredVersion > current) {
        entry.readBy[botId] = Math.min(entry.version, deliveredVersion);
        updatedCount++;
      }
    }
    if (updatedCount > 0) {
      this.saveAll(cleanWsId, all);
    }
    return updatedCount;
  }

  consumeUnreadForBot(
    workspaceId: string,
    botId: string,
    botCreatedAt?: string,
    botDeptLeaderId?: string,
  ): WorkspaceAnnouncementRecord[] {
    const cleanWsId = this.assertValidWorkspaceId(workspaceId);
    if (!botId?.trim()) return [];
    const nowMs = this.nowFn().getTime();
    const all = this.loadAll(cleanWsId);
    const matched: WorkspaceAnnouncementRecord[] = [];
    let mutated = false;

    for (const item of all) {
      if (isExpiredAt(item, nowMs)) continue;
      if (!isVisibleToBot(item, botCreatedAt, botDeptLeaderId)) continue;
      if ((item.readBy[botId] ?? 0) >= item.version) continue;
      item.readBy[botId] = item.version;
      matched.push(item);
      mutated = true;
    }

    if (!mutated) return [];
    this.saveAll(cleanWsId, all);
    announcementsLogger.debug(`Bot ${botId} 已静默消费 ${matched.length} 条未读项目公告`, {
      workspaceId: cleanWsId,
      botId,
      count: matched.length,
    });
    return sortAnnouncements(matched).map(cloneRecord);
  }

  purgeWorkspace(workspaceId: string): void {
    const cleanWsId = this.assertValidWorkspaceId(workspaceId);
    const filePath = this.announcementsFilePath(cleanWsId);
    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
        announcementsLogger.info(`已随项目删除级联清理项目公告存储`, { workspaceId: cleanWsId });
      }
    } catch (err) {
      announcementsLogger.warn(`清理项目公告文件失败: ${String(err)}`, { workspaceId: cleanWsId });
    }
  }
}
