/**
 * Hub-Bot — Workspace Project Group Chat Store, Controlled @All, Roundtable Discussion Topics & Cursor Sync
 *
 * Physical storage per isolated workspace:
 *   - `<HUB_DIR>/state/workspaces/<workspaceId>/group-messages.jsonl` (0700 dir / 0600 file; capped at 2000 messages)
 *   - `<HUB_DIR>/state/workspaces/<workspaceId>/group-state.json` (0600 atomic write + corruption quarantine)
 *
 * Design guarantees:
 *   - Strict `workspaceId` path-traversal rejection (`/^[a-zA-Z0-9_-]{1,64}$/` + resolved-root check)
 *   - Pure read operations NEVER create directories or files
 *   - Monotonic `seq` self-heals from JSONL max seq if `group-state.json` is missing or quarantined
 *   - Backwards-compatible `group-state.json` optional `topics?: GroupDiscussionTopic[]` (capped at 30)
 *   - Controlled `@全员`/`@all`/`@所有人`/`@everyone` expansion (L0/L1 only, up to 12; L2/L3 degraded)
 *   - Bot self-messages automatically advance that Bot's `lastReadSeq` cursor
 *   - `<project_group_sync>` prompt builder enforces a strict `maxChars` ceiling (default 2000 chars)
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  readJsonSafeWithQuarantine,
  writeJsonAtomicSafe,
  writeTextAtomicSafe,
} from "../core/atomic-store.js";
import { AppError } from "../core/http.js";
import { StatValidatedJsonlCache } from "../core/jsonl-cache.js";
import { createLogger } from "../core/logger.js";
import type { BotRoleTier } from "./types.js";

export type GroupMessageSenderType = "human" | "bot" | "system";
export type GroupMessageKind = "update" | "decision" | "question" | "notice" | "discussion";
export type GroupDiscussionStatus = "open" | "summarizing" | "closed";

export const GLOBAL_GROUP_CHANNEL_ID = "global" as const;
export type GroupChannelScope = "global" | "department";
export const VALID_DEPT_GROUP_CHANNEL_RE = /^dept:([a-zA-Z0-9_-]{1,64})$/;

export interface GroupChannelSummary {
  id: string; // "global" | "dept:<leaderBotId>"
  scope: GroupChannelScope;
  name: string; // "项目大群" | "<L1名称> · 部门群"
  description: string;
  leaderBotId?: string;
  leaderName?: string;
  memberCount: number;
  latestSeq: number;
  activeTopicCount: number;
}

export function makeDepartmentChannelId(leaderBotId: string): string {
  return `dept:${leaderBotId.trim()}`;
}

export function parseDepartmentChannelLeaderId(channelId: string): string | null {
  const m = VALID_DEPT_GROUP_CHANNEL_RE.exec(channelId.trim());
  return m?.[1] ?? null;
}

export function assertValidGroupChannelId(raw?: string): string {
  if (raw === undefined || raw === null) return GLOBAL_GROUP_CHANNEL_ID;
  if (typeof raw !== "string") {
    throw AppError.badRequest("群聊频道 ID 必须是字符串", "VALIDATION_ERROR", {
      field: "channelId",
    });
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed === GLOBAL_GROUP_CHANNEL_ID) {
    return GLOBAL_GROUP_CHANNEL_ID;
  }
  if (
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    !VALID_DEPT_GROUP_CHANNEL_RE.test(trimmed)
  ) {
    throw AppError.badRequest(
      `非法的群聊频道 ID: ${trimmed}（仅允许 "global" 或 "dept:<leaderBotId>"）`,
      "VALIDATION_ERROR",
      { field: "channelId" },
    );
  }
  return trimmed;
}

export const VALID_GROUP_WORKSPACE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
export const MAX_GROUP_MESSAGE_LEN = 2000;
export const MAX_GROUP_MENTIONS = 5;
export const MAX_GROUP_ALL_MENTIONS = 12;
export const MAX_GROUP_BLACKBOARD_REFS = 8;
export const MAX_GROUP_HISTORY_MESSAGES = 2000;
export const MAX_GROUP_SYNC_MESSAGES = 15;
export const MAX_GROUP_SYNC_CHARS = 2000;
export const MAX_GROUP_TOPICS_STORED = 30;
export const MAX_DISCUSSION_ROUNDS = 2;
export const DEFAULT_DISCUSSION_GRACE_TIMEOUT_MS = 90_000;

export const GROUP_MENTION_ALL_TOKENS: ReadonlySet<string> = new Set([
  "全员",
  "all",
  "所有人",
  "everyone",
]);

const MAX_GROUP_LIST_LIMIT = 200;
const DEFAULT_GROUP_LIST_LIMIT = 50;
const MAX_MENTION_TOKEN_LEN = 40;
const MAX_BLACKBOARD_REF_LEN = 128;
const MAX_TOPIC_TITLE_LEN = 60;

const VALID_SENDER_TYPES = new Set<GroupMessageSenderType>(["human", "bot", "system"]);
const VALID_MESSAGE_KINDS = new Set<GroupMessageKind>([
  "update",
  "decision",
  "question",
  "notice",
  "discussion",
]);
const VALID_DISCUSSION_STATUSES = new Set<GroupDiscussionStatus>(["open", "summarizing", "closed"]);

/**
 * Characters allowed immediately before `@` to recognize a mention (whitespace or
 * common ASCII/CJK punctuation). Excludes email local-part characters such as
 * letters, digits, `.`, `_`, `+`, `-`, `%` so `foo@bar.com` is never matched.
 */
const MENTION_BOUNDARY_RE = /[\s,;:!?()[\]{}<>"'“”‘’（）、，。！？；：【】《》「」『』/\\|]/u;
const MENTION_SCAN_RE = /@([\p{L}\p{N}_-]+)/gu;

const groupChatLogger = createLogger({ module: "group-chat" });

export interface GroupMessageRecord {
  id: string;
  seq: number;
  workspaceId: string;
  channelId: string;
  senderType: GroupMessageSenderType;
  senderId: string;
  senderName: string;
  senderTier?: BotRoleTier | "human";
  kind: GroupMessageKind;
  text: string;
  mentions: string[];
  mentionNames: string[];
  mentionAll?: boolean;
  topicId?: string;
  round?: number;
  blackboardRefs?: string[];
  taskId?: string;
  hopCount: number;
  ts: string;
}

export interface GroupDiscussionTopic {
  id: string;
  workspaceId: string;
  channelId: string;
  title: string;
  openingMessageId: string;
  openingSeq: number;
  initiatorType: "human" | "bot";
  initiatorId: string;
  initiatorName: string;
  moderatorBotId: string | null;
  moderatorBotName?: string;
  round: number;
  maxRounds: number;
  participantBotIds: string[];
  participantNames: string[];
  respondedBotIds: string[];
  status: GroupDiscussionStatus;
  summaryMessageId?: string;
  summarySeq?: number;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
  deadlineAt: string;
}

export interface GroupBotCursorStatus {
  botId: string;
  botName: string;
  tier: BotRoleTier;
  enabled: boolean;
  lastReadSeq: number;
  unreadCount: number;
  synced: boolean;
}

export interface WorkspaceGroupStateFile {
  version: 1;
  nextSeq: number;
  cursors: Record<string, number>;
  topics?: GroupDiscussionTopic[];
  updatedAt: string;
}

export interface GroupMentionBotRef {
  id: string;
  name: string;
  workspaceId?: string;
  enabled?: boolean;
}

export interface ResolveGroupMentionsInput {
  text: string;
  explicitMentions?: string[];
  workspaceBots: readonly GroupMentionBotRef[];
  /** Optional restricted pool used ONLY when expanding authorized `@全员` (e.g. peer L1s in multi-L1 global channel). */
  mentionAllEligibleBots?: readonly GroupMentionBotRef[];
  workspaceId?: string;
  excludeBotId?: string;
  allowMentionAll?: boolean;
}

export interface ResolveGroupMentionsResult {
  mentions: string[];
  mentionNames: string[];
  mentionAll: boolean;
  mentionAllIgnored: boolean;
}

export interface AppendGroupMessageInput {
  channelId?: string;
  senderType: GroupMessageSenderType;
  senderId: string;
  senderName: string;
  senderTier?: BotRoleTier | "human";
  kind?: GroupMessageKind;
  text: string;
  mentions?: string[];
  mentionNames?: string[];
  mentionAll?: boolean;
  topicId?: string;
  round?: number;
  blackboardRefs?: string[];
  taskId?: string;
  hopCount?: number;
}

export interface CreateGroupDiscussionTopicInput {
  channelId?: string;
  id?: string;
  title?: string;
  openingText?: string;
  openingMessageId: string;
  openingSeq: number;
  initiatorType: "human" | "bot";
  initiatorId: string;
  initiatorName: string;
  moderatorBotId: string | null;
  moderatorBotName?: string;
  maxRounds?: number;
  participantBotIds: string[];
  participantNames: string[];
  deadlineAt: string;
}

export interface ReopenGroupDiscussionTopicInput {
  participantBotIds: string[];
  participantNames: string[];
  moderatorBotId: string | null;
  moderatorBotName?: string;
  deadlineAt: string;
}

export interface ListGroupMessagesOptions {
  channelId?: string;
  sinceSeq?: number;
  limit?: number;
}

export interface ListGroupMessagesResult {
  workspaceId: string;
  channelId: string;
  latestSeq: number;
  messages: GroupMessageRecord[];
}

export interface PeekUnreadGroupOptions {
  channelId?: string;
  botCreatedAt?: string;
  maxMessages?: number;
}

export interface PeekUnreadGroupResult {
  messages: GroupMessageRecord[];
  latestSeq: number;
  totalUnread: number;
  omittedCount: number;
}

export interface GroupCursorBotInput {
  id: string;
  name: string;
  tier: BotRoleTier;
  enabled: boolean;
  createdAt?: string;
}

export interface WorkspaceGroupChatStoreOptions {
  hubDir: string;
  now?: () => Date;
  hasWorkspace?: (workspaceId: string) => boolean;
}

// ── Mention Parsing & Controlled @All Resolution ────────────────────────────

export function isMentionAllToken(token: string): boolean {
  const cleaned = token.trim().replace(/^@+/, "").toLowerCase();
  return GROUP_MENTION_ALL_TOKENS.has(cleaned);
}

/**
 * Extracts deduplicated `@<token>` mentions from message text.
 * Supports Chinese/English letters, digits, `-`, and `_` (1..40 chars).
 * Requires `@` to be at start-of-string or preceded by whitespace/punctuation
 * so email addresses like `foo@bar.com` are never falsely matched.
 */
export function extractMentionTokens(text: string): string[] {
  if (typeof text !== "string" || !text.includes("@")) {
    return [];
  }

  const out: string[] = [];
  const seen = new Set<string>();
  MENTION_SCAN_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = MENTION_SCAN_RE.exec(text)) !== null) {
    const atIndex = match.index;
    const token = match[1] ?? "";
    if (!token || token.length > MAX_MENTION_TOKEN_LEN) {
      continue;
    }

    if (atIndex > 0) {
      const prevChar = text[atIndex - 1] ?? "";
      if (!MENTION_BOUNDARY_RE.test(prevChar)) {
        continue;
      }
    }

    if (!seen.has(token)) {
      seen.add(token);
      out.push(token);
    }
  }

  return out;
}

/**
 * Merges `explicitMentions` and `@token` extracted from `text`, resolves them
 * within `workspaceBots` (exact `id` match first, then case-insensitive `name` match),
 * filters out cross-workspace bots (when `workspaceId` is provided) and `excludeBotId`,
 * handles controlled `@全员`/`@all`/`@所有人`/`@everyone` expansion (`allowMentionAll` for L0/L1),
 * deduplicates, and caps at 5 (normal) or 12 (authorized `@all`).
 */
export function resolveGroupMentions(input: ResolveGroupMentionsInput): ResolveGroupMentionsResult {
  const eligibleBots = input.workspaceBots.filter((bot) => {
    if (!bot || typeof bot.id !== "string" || !bot.id.trim()) return false;
    if (input.workspaceId && bot.workspaceId !== undefined && bot.workspaceId !== input.workspaceId) {
      return false;
    }
    return true;
  });

  const rawCandidates: string[] = [];
  if (Array.isArray(input.explicitMentions)) {
    for (const item of input.explicitMentions) {
      if (typeof item !== "string") continue;
      const cleaned = item.trim().replace(/^@+/, "");
      if (cleaned) rawCandidates.push(cleaned);
    }
  }
  for (const token of extractMentionTokens(input.text)) {
    rawCandidates.push(token);
  }

  const hasMentionAll = rawCandidates.some((c) => isMentionAllToken(c));
  const excludeId = input.excludeBotId?.trim();

  if (hasMentionAll && input.allowMentionAll === true) {
    const allPool = (input.mentionAllEligibleBots ?? eligibleBots).filter((bot) => {
      if (!bot || typeof bot.id !== "string" || !bot.id.trim()) return false;
      if (input.workspaceId && bot.workspaceId !== undefined && bot.workspaceId !== input.workspaceId) {
        return false;
      }
      return true;
    });
    const mentions: string[] = [];
    const mentionNames: string[] = [];
    const seenBotIds = new Set<string>();
    for (const bot of allPool) {
      if (mentions.length >= MAX_GROUP_ALL_MENTIONS) break;
      if (bot.enabled === false) continue;
      if (excludeId && bot.id === excludeId) continue;
      if (seenBotIds.has(bot.id)) continue;
      seenBotIds.add(bot.id);
      mentions.push(bot.id);
      mentionNames.push(bot.name);
    }
    return {
      mentions,
      mentionNames,
      mentionAll: true,
      mentionAllIgnored: false,
    };
  }

  const mentionAllIgnored = hasMentionAll && input.allowMentionAll !== true;
  if (eligibleBots.length === 0) {
    return { mentions: [], mentionNames: [], mentionAll: false, mentionAllIgnored };
  }

  const byId = new Map<string, GroupMentionBotRef>();
  const byLowerName = new Map<string, GroupMentionBotRef>();
  for (const bot of eligibleBots) {
    byId.set(bot.id, bot);
    const lowerName = bot.name.trim().toLowerCase();
    if (lowerName && !byLowerName.has(lowerName)) {
      byLowerName.set(lowerName, bot);
    }
  }

  const mentions: string[] = [];
  const mentionNames: string[] = [];
  const seenBotIds = new Set<string>();

  for (const candidate of rawCandidates) {
    if (mentions.length >= MAX_GROUP_MENTIONS) break;
    if (isMentionAllToken(candidate)) continue;
    const matched = byId.get(candidate) ?? byLowerName.get(candidate.toLowerCase());
    if (!matched) continue;
    if (excludeId && matched.id === excludeId) continue;
    if (seenBotIds.has(matched.id)) continue;
    seenBotIds.add(matched.id);
    mentions.push(matched.id);
    mentionNames.push(matched.name);
  }

  return {
    mentions,
    mentionNames,
    mentionAll: false,
    mentionAllIgnored,
  };
}

export function extractDiscussionTitle(text: string): string {
  const firstLine = (text ?? "")
    .split(/\r?\n/)
    .map((line) => line.replace(/@[\p{L}\p{N}_-]+/gu, "").replace(/\s+/g, " ").trim())
    .find((line) => line.length > 0);
  const fallback = (text ?? "").replace(/\s+/g, " ").trim();
  const base = firstLine || fallback || "项目圆桌讨论";
  if (base.length <= MAX_TOPIC_TITLE_LEN) return base;
  return `${base.slice(0, MAX_TOPIC_TITLE_LEN - 1)}…`;
}

// ── Internal Validation & Helpers ───────────────────────────────────────────

function normalizeTopicRecord(
  raw: unknown,
  fallbackWorkspaceId: string,
  fallbackChannelId: string = GLOBAL_GROUP_CHANNEL_ID,
): GroupDiscussionTopic | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Partial<GroupDiscussionTopic>;
  if (typeof obj.id !== "string" || !obj.id.trim()) return null;
  if (typeof obj.openingMessageId !== "string" || !obj.openingMessageId.trim()) return null;
  if (typeof obj.openingSeq !== "number" || !Number.isInteger(obj.openingSeq) || obj.openingSeq < 1) {
    return null;
  }
  const status: GroupDiscussionStatus =
    obj.status && VALID_DISCUSSION_STATUSES.has(obj.status) ? obj.status : "closed";
  const round =
    typeof obj.round === "number" && Number.isInteger(obj.round) && obj.round >= 1
      ? Math.min(MAX_DISCUSSION_ROUNDS, obj.round)
      : 1;
  const maxRounds =
    typeof obj.maxRounds === "number" && Number.isInteger(obj.maxRounds) && obj.maxRounds >= 1
      ? Math.min(MAX_DISCUSSION_ROUNDS, Math.max(round, obj.maxRounds))
      : round;
  const participantBotIds = Array.isArray(obj.participantBotIds)
    ? obj.participantBotIds
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .slice(0, MAX_GROUP_ALL_MENTIONS)
    : [];
  const participantNames = Array.isArray(obj.participantNames)
    ? obj.participantNames
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .slice(0, MAX_GROUP_ALL_MENTIONS)
    : [];
  const respondedBotIds = Array.isArray(obj.respondedBotIds)
    ? obj.respondedBotIds
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .slice(0, MAX_GROUP_ALL_MENTIONS)
    : [];

  return {
    id: obj.id.trim(),
    workspaceId:
      typeof obj.workspaceId === "string" && obj.workspaceId.trim()
        ? obj.workspaceId.trim()
        : fallbackWorkspaceId,
    channelId:
      typeof obj.channelId === "string" && obj.channelId.trim()
        ? obj.channelId.trim()
        : fallbackChannelId,
    title: typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : "项目圆桌讨论",
    openingMessageId: obj.openingMessageId.trim(),
    openingSeq: obj.openingSeq,
    initiatorType: obj.initiatorType === "bot" ? "bot" : "human",
    initiatorId: typeof obj.initiatorId === "string" && obj.initiatorId.trim() ? obj.initiatorId.trim() : "human",
    initiatorName: typeof obj.initiatorName === "string" && obj.initiatorName.trim() ? obj.initiatorName.trim() : "老板",
    moderatorBotId:
      typeof obj.moderatorBotId === "string" && obj.moderatorBotId.trim()
        ? obj.moderatorBotId.trim()
        : null,
    ...(typeof obj.moderatorBotName === "string" && obj.moderatorBotName.trim()
      ? { moderatorBotName: obj.moderatorBotName.trim() }
      : {}),
    round,
    maxRounds,
    participantBotIds,
    participantNames,
    respondedBotIds,
    status,
    ...(typeof obj.summaryMessageId === "string" && obj.summaryMessageId.trim()
      ? { summaryMessageId: obj.summaryMessageId.trim() }
      : {}),
    ...(typeof obj.summarySeq === "number" && Number.isInteger(obj.summarySeq) && obj.summarySeq >= 1
      ? { summarySeq: obj.summarySeq }
      : {}),
    createdAt: typeof obj.createdAt === "string" && obj.createdAt ? obj.createdAt : new Date(0).toISOString(),
    updatedAt: typeof obj.updatedAt === "string" && obj.updatedAt ? obj.updatedAt : new Date(0).toISOString(),
    ...(typeof obj.closedAt === "string" && obj.closedAt ? { closedAt: obj.closedAt } : {}),
    deadlineAt: typeof obj.deadlineAt === "string" && obj.deadlineAt ? obj.deadlineAt : new Date(0).toISOString(),
  };
}

function cloneTopic(topic: GroupDiscussionTopic): GroupDiscussionTopic {
  return {
    ...topic,
    participantBotIds: [...topic.participantBotIds],
    participantNames: [...topic.participantNames],
    respondedBotIds: [...topic.respondedBotIds],
  };
}

function pruneTopicsForStorage(topics: GroupDiscussionTopic[]): GroupDiscussionTopic[] {
  if (topics.length <= MAX_GROUP_TOPICS_STORED) {
    return topics.map(cloneTopic);
  }
  const active = topics
    .filter((t) => t.status === "open" || t.status === "summarizing")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const closed = topics
    .filter((t) => t.status === "closed")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const remainingSlots = Math.max(0, MAX_GROUP_TOPICS_STORED - active.length);
  return [...active.slice(0, MAX_GROUP_TOPICS_STORED), ...closed.slice(0, remainingSlots)].map(cloneTopic);
}

function isValidStateFile(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1) return false;
  if (typeof obj.nextSeq !== "number" || !Number.isInteger(obj.nextSeq) || obj.nextSeq < 1) {
    return false;
  }
  if (!obj.cursors || typeof obj.cursors !== "object" || Array.isArray(obj.cursors)) {
    return false;
  }
  for (const val of Object.values(obj.cursors as Record<string, unknown>)) {
    if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
      return false;
    }
  }
  if (obj.topics !== undefined && !Array.isArray(obj.topics)) {
    return false;
  }
  return true;
}

function normalizeMessageRecord(
  raw: unknown,
  fallbackWorkspaceId: string,
  fallbackChannelId: string = GLOBAL_GROUP_CHANNEL_ID,
): GroupMessageRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Partial<GroupMessageRecord>;
  if (typeof obj.id !== "string" || !obj.id.trim()) return null;
  if (typeof obj.seq !== "number" || !Number.isInteger(obj.seq) || obj.seq < 1) return null;
  if (typeof obj.text !== "string") return null;

  const senderType: GroupMessageSenderType =
    obj.senderType && VALID_SENDER_TYPES.has(obj.senderType) ? obj.senderType : "system";
  const kind: GroupMessageKind =
    obj.kind && VALID_MESSAGE_KINDS.has(obj.kind) ? obj.kind : "update";

  const mentions = Array.isArray(obj.mentions)
    ? obj.mentions
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .slice(0, MAX_GROUP_ALL_MENTIONS)
    : [];
  const mentionNames = Array.isArray(obj.mentionNames)
    ? obj.mentionNames
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .slice(0, MAX_GROUP_ALL_MENTIONS)
    : [];
  const blackboardRefs = Array.isArray(obj.blackboardRefs)
    ? obj.blackboardRefs
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .slice(0, MAX_GROUP_BLACKBOARD_REFS)
    : undefined;

  return {
    id: obj.id,
    seq: obj.seq,
    workspaceId: typeof obj.workspaceId === "string" && obj.workspaceId ? obj.workspaceId : fallbackWorkspaceId,
    channelId:
      typeof obj.channelId === "string" && obj.channelId.trim()
        ? obj.channelId.trim()
        : fallbackChannelId,
    senderType,
    senderId: typeof obj.senderId === "string" ? obj.senderId : "system",
    senderName: typeof obj.senderName === "string" ? obj.senderName : "System",
    ...(obj.senderTier ? { senderTier: obj.senderTier } : {}),
    kind,
    text: obj.text,
    mentions,
    mentionNames,
    ...(obj.mentionAll === true ? { mentionAll: true } : {}),
    ...(typeof obj.topicId === "string" && obj.topicId.trim() ? { topicId: obj.topicId.trim() } : {}),
    ...(typeof obj.round === "number" && Number.isInteger(obj.round) && obj.round >= 1
      ? { round: obj.round }
      : {}),
    ...(blackboardRefs && blackboardRefs.length > 0 ? { blackboardRefs } : {}),
    ...(typeof obj.taskId === "string" && obj.taskId.trim() ? { taskId: obj.taskId.trim() } : {}),
    hopCount:
      typeof obj.hopCount === "number" && Number.isInteger(obj.hopCount) && obj.hopCount >= 1
        ? obj.hopCount
        : 1,
    ts: typeof obj.ts === "string" && obj.ts ? obj.ts : new Date(0).toISOString(),
  };
}

function normalizeBlackboardRefs(refs: string[] | undefined): string[] | undefined {
  if (!refs) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of refs) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.length > MAX_BLACKBOARD_REF_LEN) {
      throw AppError.badRequest(
        `blackboardRefs 中单条 key 长度不能超过 ${MAX_BLACKBOARD_REF_LEN} 字符`,
        "VALIDATION_ERROR",
        { field: "blackboardRefs" },
      );
    }
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length > MAX_GROUP_BLACKBOARD_REFS) {
      throw AppError.badRequest(
        `blackboardRefs 最多支持 ${MAX_GROUP_BLACKBOARD_REFS} 个指针`,
        "VALIDATION_ERROR",
        { field: "blackboardRefs" },
      );
    }
  }
  return out.length > 0 ? out : undefined;
}

function formatShortTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "00:00";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function formatCompactGroupLine(m: GroupMessageRecord): string {
  const compactText = m.text.replace(/\s+/g, " ").trim();
  const refsPart =
    m.blackboardRefs && m.blackboardRefs.length > 0
      ? ` [黑板: ${m.blackboardRefs.join(", ")}]`
      : "";
  return `[#${m.seq} ${formatShortTime(m.ts)} | ${m.senderName} · ${m.kind}] ${compactText}${refsPart}`;
}

function truncateToMaxChars(input: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (input.length <= maxChars) return input;
  if (maxChars === 1) return "…";
  return `${input.slice(0, maxChars - 1)}…`;
}

function filterUnreadMessages(
  messages: readonly GroupMessageRecord[],
  botId: string,
  lastReadSeq: number,
  botCreatedAt?: string,
): GroupMessageRecord[] {
  const createdMs =
    lastReadSeq === 0 && botCreatedAt ? Date.parse(botCreatedAt) : Number.NaN;
  const hasCreatedCutoff = lastReadSeq === 0 && !Number.isNaN(createdMs);

  const out: GroupMessageRecord[] = [];
  for (const m of messages) {
    if (m.senderId === botId) continue;
    if (lastReadSeq > 0) {
      if (m.seq <= lastReadSeq) continue;
    } else if (hasCreatedCutoff) {
      const msgMs = Date.parse(m.ts);
      if (!Number.isNaN(msgMs) && msgMs < createdMs) continue;
    }
    out.push(m);
  }
  return out;
}

// ── WorkspaceGroupChatStore ─────────────────────────────────────────────────

export class WorkspaceGroupChatStore {
  private readonly hubDir: string;
  private readonly nowFn: () => Date;
  private readonly hasWorkspaceFn?: (workspaceId: string) => boolean;
  private readonly messagesCache = new StatValidatedJsonlCache<GroupMessageRecord>();

  constructor(opts: WorkspaceGroupChatStoreOptions) {
    this.hubDir = opts.hubDir;
    this.nowFn = opts.now ?? (() => new Date());
    this.hasWorkspaceFn = opts.hasWorkspace;
  }

  private assertValidWorkspaceId(workspaceId: string): string {
    if (typeof workspaceId !== "string" || !VALID_GROUP_WORKSPACE_ID_RE.test(workspaceId)) {
      throw AppError.badRequest(
        `非法的项目 ID: ${String(workspaceId || "(空)")}`,
        "VALIDATION_ERROR",
        { field: "workspaceId" },
      );
    }
    return workspaceId;
  }

  private assertWorkspaceExists(workspaceId: string): string {
    const cleanId = this.assertValidWorkspaceId(workspaceId);
    if (this.hasWorkspaceFn && !this.hasWorkspaceFn(cleanId)) {
      throw AppError.notFound("WORKSPACE_NOT_FOUND", `顶层项目不存在: ${cleanId}`);
    }
    return cleanId;
  }

  private workspaceDirPath(workspaceId: string): string {
    const cleanId = this.assertValidWorkspaceId(workspaceId);
    const root = path.resolve(this.hubDir, "state", "workspaces");
    const target = path.resolve(root, cleanId);
    if (!target.startsWith(`${root}${path.sep}`)) {
      throw AppError.badRequest(`非法的项目路径: ${workspaceId}`, "VALIDATION_ERROR", {
        field: "workspaceId",
      });
    }
    return target;
  }

  private channelDirPath(workspaceId: string, channelId: string = GLOBAL_GROUP_CHANNEL_ID): string {
    const cleanChannelId = assertValidGroupChannelId(channelId);
    const wsDir = this.workspaceDirPath(workspaceId);
    if (cleanChannelId === GLOBAL_GROUP_CHANNEL_ID) {
      return wsDir;
    }
    const leaderId = parseDepartmentChannelLeaderId(cleanChannelId);
    if (!leaderId) {
      throw AppError.badRequest(`非法的部门群频道 ID: ${channelId}`, "VALIDATION_ERROR", {
        field: "channelId",
      });
    }
    const channelsRoot = path.resolve(wsDir, "group-channels");
    const safeDirName = `dept__${leaderId}`;
    const target = path.resolve(channelsRoot, safeDirName);
    if (!target.startsWith(`${channelsRoot}${path.sep}`)) {
      throw AppError.badRequest(`非法的群聊频道路径: ${channelId}`, "VALIDATION_ERROR", {
        field: "channelId",
      });
    }
    return target;
  }

  messagesFilePath(workspaceId: string, channelId: string = GLOBAL_GROUP_CHANNEL_ID): string {
    return path.join(this.channelDirPath(workspaceId, channelId), "group-messages.jsonl");
  }

  stateFilePath(workspaceId: string, channelId: string = GLOBAL_GROUP_CHANNEL_ID): string {
    return path.join(this.channelDirPath(workspaceId, channelId), "group-state.json");
  }

  /**
   * Pure read listing all channel IDs that exist on disk for `workspaceId` (always includes `"global"`).
   */
  listExistingChannelIds(workspaceId: string): string[] {
    const cleanWsId = this.assertValidWorkspaceId(workspaceId);
    const out: string[] = [GLOBAL_GROUP_CHANNEL_ID];
    const channelsRoot = path.join(this.workspaceDirPath(cleanWsId), "group-channels");
    try {
      const entries = fs.readdirSync(channelsRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (!entry.name.startsWith("dept__")) continue;
        const leaderId = entry.name.slice("dept__".length);
        const candidate = `dept:${leaderId}`;
        if (VALID_DEPT_GROUP_CHANNEL_RE.test(candidate)) {
          out.push(candidate);
        }
      }
    } catch {
      // directory absent -> only global exists
    }
    return out;
  }

  /**
   * Pure read of `group-messages.jsonl`. Never creates dirs or files.
   */
  private readMessagesFromDisk(
    workspaceId: string,
    channelId: string = GLOBAL_GROUP_CHANNEL_ID,
  ): GroupMessageRecord[] {
    const cleanChannelId = assertValidGroupChannelId(channelId);
    const filePath = this.messagesFilePath(workspaceId, cleanChannelId);
    try {
      return this.messagesCache.get(filePath, (raw) => {
        const out: GroupMessageRecord[] = [];
        const lines = raw.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]?.trim();
          if (!line) continue;
          try {
            const parsed: unknown = JSON.parse(line);
            const rec = normalizeMessageRecord(parsed, workspaceId, cleanChannelId);
            if (rec) out.push(rec);
          } catch (err) {
            groupChatLogger.warn("跳过损坏的群聊 JSONL 行", {
              workspaceId,
              channelId: cleanChannelId,
              lineNumber: i + 1,
              err,
            });
          }
        }
        out.sort((a, b) => a.seq - b.seq);
        return out;
      });
    } catch (err) {
      groupChatLogger.error("读取项目同步群消息流水失败", {
        workspaceId,
        channelId: cleanChannelId,
        filePath,
        err,
      });
      return [];
    }
  }

  /**
   * Pure read of `group-state.json` (with quarantine on corrupt JSON). Never creates dirs/files.
   */
  private readStateFromDisk(
    workspaceId: string,
    channelId: string = GLOBAL_GROUP_CHANNEL_ID,
  ): WorkspaceGroupStateFile | null {
    const cleanChannelId = assertValidGroupChannelId(channelId);
    const filePath = this.stateFilePath(workspaceId, cleanChannelId);
    const parsed = readJsonSafeWithQuarantine<WorkspaceGroupStateFile | null>(filePath, null, {
      validate: isValidStateFile,
      logger: groupChatLogger,
    });
    if (!parsed) return null;
    const topics = Array.isArray(parsed.topics)
      ? parsed.topics
          .map((item) => normalizeTopicRecord(item, workspaceId, cleanChannelId))
          .filter((t): t is GroupDiscussionTopic => t !== null)
      : undefined;
    return {
      version: 1,
      nextSeq: parsed.nextSeq,
      cursors: { ...parsed.cursors },
      ...(topics !== undefined ? { topics } : {}),
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date(0).toISOString(),
    };
  }

  private writeStateToDisk(
    workspaceId: string,
    state: WorkspaceGroupStateFile,
    channelId: string = GLOBAL_GROUP_CHANNEL_ID,
  ): void {
    const cleanChannelId = assertValidGroupChannelId(channelId);
    const normalized: WorkspaceGroupStateFile = {
      version: 1,
      nextSeq: state.nextSeq,
      cursors: state.cursors,
      ...(state.topics && state.topics.length > 0
        ? { topics: pruneTopicsForStorage(state.topics) }
        : {}),
      updatedAt: state.updatedAt,
    };
    writeJsonAtomicSafe(this.stateFilePath(workspaceId, cleanChannelId), normalized, {
      dirMode: 0o700,
      fileMode: 0o600,
      logger: groupChatLogger,
    });
  }

  private computeMaxSeq(messages: readonly GroupMessageRecord[]): number {
    let maxSeq = 0;
    for (const m of messages) {
      if (m.seq > maxSeq) maxSeq = m.seq;
    }
    return maxSeq;
  }

  private computeLatestSeq(
    state: WorkspaceGroupStateFile | null,
    messages: readonly GroupMessageRecord[],
  ): number {
    const stateLatest = state ? Math.max(0, state.nextSeq - 1) : 0;
    return Math.max(stateLatest, this.computeMaxSeq(messages));
  }

  // ── Public API: Messages & Cursors ────────────────────────────────────────

  /**
   * Appends a new message to the workspace group chat.
   * - Validates `text` (1..2000), `kind`, `blackboardRefs` (<= 8), `mentions` (<= 5 or <= 12 for `@all`).
   * - Atomically allocates monotonic `seq`, self-healing from JSONL max seq if state was missing/corrupt.
   * - Truncates `group-messages.jsonl` atomically to keep the latest 2000 messages when exceeding cap.
   * - Auto-advances `cursors[senderId]` when `senderType === "bot"`, preserving stored `topics`.
   */
  appendMessage(workspaceId: string, input: AppendGroupMessageInput): GroupMessageRecord {
    const cleanWorkspaceId = this.assertWorkspaceExists(workspaceId);
    const cleanChannelId = assertValidGroupChannelId(input.channelId);

    const text = typeof input.text === "string" ? input.text.trim() : "";
    if (!text) {
      throw AppError.badRequest("群消息内容 text 不能为空", "VALIDATION_ERROR", { field: "text" });
    }
    if (text.length > MAX_GROUP_MESSAGE_LEN) {
      throw AppError.badRequest(
        `群消息内容不能超过 ${MAX_GROUP_MESSAGE_LEN} 字符（长文档请写入共享黑板并附 blackboardRefs）`,
        "VALIDATION_ERROR",
        { field: "text", maxLength: MAX_GROUP_MESSAGE_LEN },
      );
    }

    const senderType: GroupMessageSenderType = input.senderType;
    if (!VALID_SENDER_TYPES.has(senderType)) {
      throw AppError.badRequest(`非法的 senderType: ${String(senderType)}`, "VALIDATION_ERROR", {
        field: "senderType",
      });
    }

    const senderId = typeof input.senderId === "string" ? input.senderId.trim() : "";
    if (!senderId) {
      throw AppError.badRequest("senderId 不能为空", "VALIDATION_ERROR", { field: "senderId" });
    }

    const senderName = typeof input.senderName === "string" ? input.senderName.trim() : "";
    if (!senderName) {
      throw AppError.badRequest("senderName 不能为空", "VALIDATION_ERROR", { field: "senderName" });
    }

    const kind: GroupMessageKind = input.kind ?? "update";
    if (!VALID_MESSAGE_KINDS.has(kind)) {
      throw AppError.badRequest(
        `非法的群消息类型 kind: ${String(kind)}（允许 update | decision | question | notice | discussion）`,
        "VALIDATION_ERROR",
        { field: "kind" },
      );
    }

    const blackboardRefs = normalizeBlackboardRefs(input.blackboardRefs);
    const mentionCap = input.mentionAll === true ? MAX_GROUP_ALL_MENTIONS : MAX_GROUP_MENTIONS;

    const mentions: string[] = [];
    const mentionNames: string[] = [];
    const seenMentionIds = new Set<string>();
    const rawMentions = Array.isArray(input.mentions) ? input.mentions : [];
    const rawMentionNames = Array.isArray(input.mentionNames) ? input.mentionNames : [];
    for (let i = 0; i < rawMentions.length; i++) {
      const mId = typeof rawMentions[i] === "string" ? rawMentions[i]!.trim() : "";
      if (!mId || seenMentionIds.has(mId)) continue;
      seenMentionIds.add(mId);
      mentions.push(mId);
      const mName =
        typeof rawMentionNames[i] === "string" && rawMentionNames[i]!.trim()
          ? rawMentionNames[i]!.trim()
          : mId;
      mentionNames.push(mName);
      if (mentions.length >= mentionCap) break;
    }

    const hopCount =
      typeof input.hopCount === "number" && Number.isInteger(input.hopCount) && input.hopCount >= 1
        ? input.hopCount
        : 1;

    const existingMessages = this.readMessagesFromDisk(cleanWorkspaceId, cleanChannelId);
    const maxJsonlSeq = this.computeMaxSeq(existingMessages);
    const existingState = this.readStateFromDisk(cleanWorkspaceId, cleanChannelId);

    const stateNextSeq = existingState?.nextSeq ?? 1;
    const seq = Math.max(stateNextSeq, maxJsonlSeq + 1, 1);

    const nowDate = this.nowFn();
    const nowIso = nowDate.toISOString();
    const record: GroupMessageRecord = {
      id: `grp-${nowDate.getTime().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
      seq,
      workspaceId: cleanWorkspaceId,
      channelId: cleanChannelId,
      senderType,
      senderId,
      senderName,
      ...(input.senderTier ? { senderTier: input.senderTier } : {}),
      kind,
      text,
      mentions,
      mentionNames,
      ...(input.mentionAll === true ? { mentionAll: true } : {}),
      ...(typeof input.topicId === "string" && input.topicId.trim()
        ? { topicId: input.topicId.trim() }
        : {}),
      ...(typeof input.round === "number" && Number.isInteger(input.round) && input.round >= 1
        ? { round: input.round }
        : {}),
      ...(blackboardRefs ? { blackboardRefs } : {}),
      ...(typeof input.taskId === "string" && input.taskId.trim() ? { taskId: input.taskId.trim() } : {}),
      hopCount,
      ts: nowIso,
    };

    const msgPath = this.messagesFilePath(cleanWorkspaceId, cleanChannelId);
    const channelDir = path.dirname(msgPath);
    fs.mkdirSync(channelDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(channelDir, 0o700);
    } catch {
      // best-effort on non-POSIX filesystems
    }

    if (existingMessages.length + 1 > MAX_GROUP_HISTORY_MESSAGES) {
      const kept = [...existingMessages, record].slice(-MAX_GROUP_HISTORY_MESSAGES);
      const serialized = `${kept.map((item) => JSON.stringify(item)).join("\n")}\n`;
      writeTextAtomicSafe(msgPath, serialized, {
        dirMode: 0o700,
        fileMode: 0o600,
        logger: groupChatLogger,
      });
    } else {
      fs.appendFileSync(msgPath, `${JSON.stringify(record)}\n`, {
        encoding: "utf-8",
        mode: 0o600,
      });
      try {
        fs.chmodSync(msgPath, 0o600);
      } catch {
        // best-effort
      }
    }
    this.messagesCache.invalidate(msgPath);

    const nextCursors: Record<string, number> = { ...(existingState?.cursors ?? {}) };
    if (senderType === "bot") {
      nextCursors[senderId] = Math.max(nextCursors[senderId] ?? 0, seq);
    }

    this.writeStateToDisk(
      cleanWorkspaceId,
      {
        version: 1,
        nextSeq: seq + 1,
        cursors: nextCursors,
        ...(existingState?.topics ? { topics: existingState.topics } : {}),
        updatedAt: nowIso,
      },
      cleanChannelId,
    );

    return record;
  }

  /**
   * Pure read of workspace group messages in ascending `seq` order.
   */
  listMessages(workspaceId: string, opts?: ListGroupMessagesOptions): ListGroupMessagesResult {
    const cleanWorkspaceId = this.assertValidWorkspaceId(workspaceId);
    const cleanChannelId = assertValidGroupChannelId(opts?.channelId);
    const all = this.readMessagesFromDisk(cleanWorkspaceId, cleanChannelId);
    const state = this.readStateFromDisk(cleanWorkspaceId, cleanChannelId);
    const latestSeq = this.computeLatestSeq(state, all);

    const rawLimit = opts?.limit;
    const limit =
      typeof rawLimit === "number" && Number.isFinite(rawLimit)
        ? Math.min(MAX_GROUP_LIST_LIMIT, Math.max(1, Math.floor(rawLimit)))
        : DEFAULT_GROUP_LIST_LIMIT;

    let messages: GroupMessageRecord[];
    if (typeof opts?.sinceSeq === "number" && Number.isFinite(opts.sinceSeq)) {
      const sinceSeq = Math.floor(opts.sinceSeq);
      messages = all.filter((m) => m.seq > sinceSeq).slice(0, limit);
    } else {
      messages = all.slice(-limit);
    }

    return {
      workspaceId: cleanWorkspaceId,
      channelId: cleanChannelId,
      latestSeq,
      messages,
    };
  }

  /**
   * Pure read returning all messages belonging to a specific discussion `topicId`.
   */
  listMessagesByTopic(
    workspaceId: string,
    topicId: string,
    channelId: string = GLOBAL_GROUP_CHANNEL_ID,
  ): GroupMessageRecord[] {
    const cleanWorkspaceId = this.assertValidWorkspaceId(workspaceId);
    const cleanChannelId = assertValidGroupChannelId(channelId);
    const cleanTopicId = topicId.trim();
    if (!cleanTopicId) return [];
    return this.readMessagesFromDisk(cleanWorkspaceId, cleanChannelId).filter(
      (m) => m.topicId === cleanTopicId,
    );
  }

  /**
   * Pure read returning the latest monotonic `seq` in this workspace channel (0 if empty).
   */
  getLatestSeq(workspaceId: string, channelId: string = GLOBAL_GROUP_CHANNEL_ID): number {
    const cleanWorkspaceId = this.assertValidWorkspaceId(workspaceId);
    const cleanChannelId = assertValidGroupChannelId(channelId);
    const all = this.readMessagesFromDisk(cleanWorkspaceId, cleanChannelId);
    const state = this.readStateFromDisk(cleanWorkspaceId, cleanChannelId);
    return this.computeLatestSeq(state, all);
  }

  /**
   * Pure read returning the Bot's last read `seq` in this channel (0 if unset).
   */
  getBotCursor(workspaceId: string, botId: string, channelId: string = GLOBAL_GROUP_CHANNEL_ID): number {
    const cleanWorkspaceId = this.assertValidWorkspaceId(workspaceId);
    const cleanChannelId = assertValidGroupChannelId(channelId);
    const cleanBotId = typeof botId === "string" ? botId.trim() : "";
    if (!cleanBotId) return 0;
    const state = this.readStateFromDisk(cleanWorkspaceId, cleanChannelId);
    const val = state?.cursors[cleanBotId];
    return typeof val === "number" && Number.isFinite(val) && val >= 0 ? val : 0;
  }

  /**
   * Monotonically advances a Bot's `lastReadSeq` cursor for `channelId`.
   * No-op (does not write to disk) if `seq <= currentCursor`.
   */
  advanceBotCursor(
    workspaceId: string,
    botId: string,
    seq: number,
    channelId: string = GLOBAL_GROUP_CHANNEL_ID,
  ): number {
    const cleanWorkspaceId = this.assertWorkspaceExists(workspaceId);
    const cleanChannelId = assertValidGroupChannelId(channelId);
    const cleanBotId = typeof botId === "string" ? botId.trim() : "";
    if (!cleanBotId) {
      throw AppError.badRequest("botId 不能为空", "VALIDATION_ERROR", { field: "botId" });
    }
    if (typeof seq !== "number" || !Number.isFinite(seq) || seq < 0) {
      throw AppError.badRequest("seq 必须是非负整数", "VALIDATION_ERROR", { field: "seq" });
    }
    const targetSeq = Math.floor(seq);

    const existingState = this.readStateFromDisk(cleanWorkspaceId, cleanChannelId);
    const prev = existingState?.cursors[cleanBotId] ?? 0;
    if (targetSeq <= prev) {
      return prev;
    }

    const existingMessages = this.readMessagesFromDisk(cleanWorkspaceId, cleanChannelId);
    const maxJsonlSeq = this.computeMaxSeq(existingMessages);
    this.writeStateToDisk(
      cleanWorkspaceId,
      {
        version: 1,
        nextSeq: Math.max(existingState?.nextSeq ?? 1, maxJsonlSeq + 1, 1),
        cursors: {
          ...(existingState?.cursors ?? {}),
          [cleanBotId]: targetSeq,
        },
        ...(existingState?.topics ? { topics: existingState.topics } : {}),
        updatedAt: this.nowFn().toISOString(),
      },
      cleanChannelId,
    );

    return targetSeq;
  }

  // ── Public API: Roundtable Discussion Topics ──────────────────────────────

  /**
   * Pure read returning all stored discussion topics sorted by `updatedAt` desc.
   */
  listTopics(workspaceId: string, channelId: string = GLOBAL_GROUP_CHANNEL_ID): GroupDiscussionTopic[] {
    const cleanWorkspaceId = this.assertValidWorkspaceId(workspaceId);
    const cleanChannelId = assertValidGroupChannelId(channelId);
    const state = this.readStateFromDisk(cleanWorkspaceId, cleanChannelId);
    if (!state?.topics || state.topics.length === 0) return [];
    return state.topics
      .map(cloneTopic)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /**
   * Pure read returning all `open` / `summarizing` topics (updatedAt desc) plus up to
   * `maxRecentClosed` (default 5) most recent `closed` topics. Zero disk writes.
   */
  listActiveAndRecentTopics(
    workspaceId: string,
    maxRecentClosed = 5,
    channelId: string = GLOBAL_GROUP_CHANNEL_ID,
  ): GroupDiscussionTopic[] {
    const all = this.listTopics(workspaceId, channelId);
    if (all.length === 0) return [];
    const active = all.filter((t) => t.status === "open" || t.status === "summarizing");
    const closed = all
      .filter((t) => t.status === "closed")
      .slice(0, Math.max(0, Math.floor(maxRecentClosed)));
    return [...active, ...closed];
  }

  /**
   * Pure read returning a single discussion topic by ID (null if absent).
   */
  getTopic(
    workspaceId: string,
    topicId: string,
    channelId: string = GLOBAL_GROUP_CHANNEL_ID,
  ): GroupDiscussionTopic | null {
    const cleanWorkspaceId = this.assertValidWorkspaceId(workspaceId);
    const cleanChannelId = assertValidGroupChannelId(channelId);
    const cleanTopicId = typeof topicId === "string" ? topicId.trim() : "";
    if (!cleanTopicId) return null;
    const state = this.readStateFromDisk(cleanWorkspaceId, cleanChannelId);
    const found = state?.topics?.find((t) => t.id === cleanTopicId);
    return found ? cloneTopic(found) : null;
  }

  /**
   * Creates and persists a new `open` roundtable discussion topic in `group-state.json`.
   */
  createTopic(workspaceId: string, input: CreateGroupDiscussionTopicInput): GroupDiscussionTopic {
    const cleanWorkspaceId = this.assertWorkspaceExists(workspaceId);
    const cleanChannelId = assertValidGroupChannelId(input.channelId);
    const nowDate = this.nowFn();
    const nowIso = nowDate.toISOString();

    const maxRounds =
      typeof input.maxRounds === "number" && Number.isInteger(input.maxRounds)
        ? Math.min(MAX_DISCUSSION_ROUNDS, Math.max(1, input.maxRounds))
        : 1;

    const topicId =
      input.id?.trim() ||
      `topic-${nowDate.getTime().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;

    const topic: GroupDiscussionTopic = {
      id: topicId,
      workspaceId: cleanWorkspaceId,
      channelId: cleanChannelId,
      title: input.title?.trim()
        ? extractDiscussionTitle(input.title)
        : extractDiscussionTitle(input.openingText ?? ""),
      openingMessageId: input.openingMessageId,
      openingSeq: input.openingSeq,
      initiatorType: input.initiatorType,
      initiatorId: input.initiatorId,
      initiatorName: input.initiatorName,
      moderatorBotId: input.moderatorBotId,
      ...(input.moderatorBotName?.trim() ? { moderatorBotName: input.moderatorBotName.trim() } : {}),
      round: 1,
      maxRounds,
      participantBotIds: [...input.participantBotIds].slice(0, MAX_GROUP_ALL_MENTIONS),
      participantNames: [...input.participantNames].slice(0, MAX_GROUP_ALL_MENTIONS),
      respondedBotIds: [],
      status: "open",
      createdAt: nowIso,
      updatedAt: nowIso,
      deadlineAt: input.deadlineAt,
    };

    const existingState = this.readStateFromDisk(cleanWorkspaceId, cleanChannelId);
    const existingMessages = this.readMessagesFromDisk(cleanWorkspaceId, cleanChannelId);
    const maxJsonlSeq = this.computeMaxSeq(existingMessages);
    const nextTopics = [
      topic,
      ...(existingState?.topics ?? []).filter((t) => t.id !== topic.id),
    ];

    this.writeStateToDisk(
      cleanWorkspaceId,
      {
        version: 1,
        nextSeq: Math.max(existingState?.nextSeq ?? 1, maxJsonlSeq + 1, 1),
        cursors: { ...(existingState?.cursors ?? {}) },
        topics: nextTopics,
        updatedAt: nowIso,
      },
      cleanChannelId,
    );

    return cloneTopic(topic);
  }

  /**
   * Records a participant Bot's reply on an `open` discussion topic.
   */
  recordTopicParticipantResponse(
    workspaceId: string,
    topicId: string,
    botId: string,
    channelId: string = GLOBAL_GROUP_CHANNEL_ID,
  ): {
    topic: GroupDiscussionTopic;
    recorded: boolean;
    allResponded: boolean;
    transitionedToSummarizing: boolean;
  } | null {
    const cleanWorkspaceId = this.assertWorkspaceExists(workspaceId);
    const cleanChannelId = assertValidGroupChannelId(channelId);
    const cleanTopicId = topicId.trim();
    const cleanBotId = botId.trim();
    if (!cleanTopicId || !cleanBotId) return null;

    const existingState = this.readStateFromDisk(cleanWorkspaceId, cleanChannelId);
    const topics = existingState?.topics ? existingState.topics.map(cloneTopic) : [];
    const idx = topics.findIndex((t) => t.id === cleanTopicId);
    if (idx === -1) return null;

    const topic = topics[idx]!;
    if (topic.status !== "open") {
      return {
        topic: cloneTopic(topic),
        recorded: false,
        allResponded: false,
        transitionedToSummarizing: false,
      };
    }

    if (!topic.participantBotIds.includes(cleanBotId)) {
      return {
        topic: cloneTopic(topic),
        recorded: false,
        allResponded: false,
        transitionedToSummarizing: false,
      };
    }

    let recorded = false;
    if (!topic.respondedBotIds.includes(cleanBotId)) {
      topic.respondedBotIds.push(cleanBotId);
      recorded = true;
    }

    const respondedSet = new Set(topic.respondedBotIds);
    const allResponded =
      topic.participantBotIds.length > 0 &&
      topic.participantBotIds.every((id) => respondedSet.has(id));

    let transitionedToSummarizing = false;
    if (allResponded && topic.moderatorBotId) {
      topic.status = "summarizing";
      transitionedToSummarizing = true;
    }

    if (recorded || transitionedToSummarizing) {
      const nowIso = this.nowFn().toISOString();
      topic.updatedAt = nowIso;
      topics[idx] = topic;
      const maxJsonlSeq = this.computeMaxSeq(
        this.readMessagesFromDisk(cleanWorkspaceId, cleanChannelId),
      );
      this.writeStateToDisk(
        cleanWorkspaceId,
        {
          version: 1,
          nextSeq: Math.max(existingState?.nextSeq ?? 1, maxJsonlSeq + 1, 1),
          cursors: { ...(existingState?.cursors ?? {}) },
          topics,
          updatedAt: nowIso,
        },
        cleanChannelId,
      );
    }

    return {
      topic: cloneTopic(topic),
      recorded,
      allResponded,
      transitionedToSummarizing,
    };
  }

  /**
   * Atomically transitions a topic from `open -> summarizing`.
   */
  transitionTopicToSummarizing(
    workspaceId: string,
    topicId: string,
    moderatorOverride?: { botId: string; botName?: string },
    channelId: string = GLOBAL_GROUP_CHANNEL_ID,
  ): { topic: GroupDiscussionTopic; transitioned: boolean } | null {
    const cleanWorkspaceId = this.assertWorkspaceExists(workspaceId);
    const cleanChannelId = assertValidGroupChannelId(channelId);
    const cleanTopicId = topicId.trim();
    if (!cleanTopicId) return null;

    const existingState = this.readStateFromDisk(cleanWorkspaceId, cleanChannelId);
    const topics = existingState?.topics ? existingState.topics.map(cloneTopic) : [];
    const idx = topics.findIndex((t) => t.id === cleanTopicId);
    if (idx === -1) return null;

    const topic = topics[idx]!;
    if (topic.status !== "open") {
      return { topic: cloneTopic(topic), transitioned: false };
    }

    const nowIso = this.nowFn().toISOString();
    topic.status = "summarizing";
    if (moderatorOverride?.botId) {
      topic.moderatorBotId = moderatorOverride.botId;
      if (moderatorOverride.botName) {
        topic.moderatorBotName = moderatorOverride.botName;
      }
    }
    topic.updatedAt = nowIso;
    topics[idx] = topic;

    const maxJsonlSeq = this.computeMaxSeq(
      this.readMessagesFromDisk(cleanWorkspaceId, cleanChannelId),
    );
    this.writeStateToDisk(
      cleanWorkspaceId,
      {
        version: 1,
        nextSeq: Math.max(existingState?.nextSeq ?? 1, maxJsonlSeq + 1, 1),
        cursors: { ...(existingState?.cursors ?? {}) },
        topics,
        updatedAt: nowIso,
      },
      cleanChannelId,
    );

    return { topic: cloneTopic(topic), transitioned: true };
  }

  /**
   * Reopens a topic for a follow-up round (hard capped at `MAX_DISCUSSION_ROUNDS = 2`).
   */
  reopenTopicForFollowUp(
    workspaceId: string,
    topicId: string,
    input: ReopenGroupDiscussionTopicInput,
    channelId: string = GLOBAL_GROUP_CHANNEL_ID,
  ): GroupDiscussionTopic {
    const cleanWorkspaceId = this.assertWorkspaceExists(workspaceId);
    const cleanChannelId = assertValidGroupChannelId(channelId);
    const cleanTopicId = topicId.trim();
    if (!cleanTopicId) {
      throw AppError.notFound("TOPIC_NOT_FOUND", "讨论议题不存在");
    }

    const existingState = this.readStateFromDisk(cleanWorkspaceId, cleanChannelId);
    const topics = existingState?.topics ? existingState.topics.map(cloneTopic) : [];
    const idx = topics.findIndex((t) => t.id === cleanTopicId);
    if (idx === -1) {
      throw AppError.notFound("TOPIC_NOT_FOUND", `讨论议题不存在: ${cleanTopicId}`);
    }

    const topic = topics[idx]!;
    if (topic.round >= MAX_DISCUSSION_ROUNDS) {
      throw AppError.badRequest(
        `讨论议题已达到最大轮次上限（${MAX_DISCUSSION_ROUNDS} 轮），请发起新议题`,
        "VALIDATION_ERROR",
        { field: "followUp", topicId: cleanTopicId, round: topic.round },
      );
    }

    const nowIso = this.nowFn().toISOString();
    topic.round += 1;
    topic.maxRounds = Math.min(MAX_DISCUSSION_ROUNDS, Math.max(topic.maxRounds, topic.round));
    topic.status = "open";
    topic.respondedBotIds = [];
    topic.participantBotIds = [...input.participantBotIds].slice(0, MAX_GROUP_ALL_MENTIONS);
    topic.participantNames = [...input.participantNames].slice(0, MAX_GROUP_ALL_MENTIONS);
    topic.moderatorBotId = input.moderatorBotId;
    if (input.moderatorBotName?.trim()) {
      topic.moderatorBotName = input.moderatorBotName.trim();
    } else {
      delete topic.moderatorBotName;
    }
    delete topic.closedAt;
    topic.deadlineAt = input.deadlineAt;
    topic.updatedAt = nowIso;
    topics[idx] = topic;

    const maxJsonlSeq = this.computeMaxSeq(
      this.readMessagesFromDisk(cleanWorkspaceId, cleanChannelId),
    );
    this.writeStateToDisk(
      cleanWorkspaceId,
      {
        version: 1,
        nextSeq: Math.max(existingState?.nextSeq ?? 1, maxJsonlSeq + 1, 1),
        cursors: { ...(existingState?.cursors ?? {}) },
        topics,
        updatedAt: nowIso,
      },
      cleanChannelId,
    );

    return cloneTopic(topic);
  }

  /**
   * Closes a discussion topic (idempotent when already `closed`).
   */
  closeTopic(
    workspaceId: string,
    topicId: string,
    summary?: { messageId?: string; seq?: number },
    channelId: string = GLOBAL_GROUP_CHANNEL_ID,
  ): { topic: GroupDiscussionTopic; changed: boolean } | null {
    const cleanWorkspaceId = this.assertWorkspaceExists(workspaceId);
    const cleanChannelId = assertValidGroupChannelId(channelId);
    const cleanTopicId = topicId.trim();
    if (!cleanTopicId) return null;

    const existingState = this.readStateFromDisk(cleanWorkspaceId, cleanChannelId);
    const topics = existingState?.topics ? existingState.topics.map(cloneTopic) : [];
    const idx = topics.findIndex((t) => t.id === cleanTopicId);
    if (idx === -1) return null;

    const topic = topics[idx]!;
    if (topic.status === "closed") {
      return { topic: cloneTopic(topic), changed: false };
    }

    const nowIso = this.nowFn().toISOString();
    topic.status = "closed";
    topic.closedAt = nowIso;
    topic.updatedAt = nowIso;
    if (summary?.messageId) {
      topic.summaryMessageId = summary.messageId;
    }
    if (typeof summary?.seq === "number" && Number.isInteger(summary.seq) && summary.seq >= 1) {
      topic.summarySeq = summary.seq;
    }
    topics[idx] = topic;

    const maxJsonlSeq = this.computeMaxSeq(
      this.readMessagesFromDisk(cleanWorkspaceId, cleanChannelId),
    );
    this.writeStateToDisk(
      cleanWorkspaceId,
      {
        version: 1,
        nextSeq: Math.max(existingState?.nextSeq ?? 1, maxJsonlSeq + 1, 1),
        cursors: { ...(existingState?.cursors ?? {}) },
        topics,
        updatedAt: nowIso,
      },
      cleanChannelId,
    );

    return { topic: cloneTopic(topic), changed: true };
  }

  /**
   * Pure read returning incremental unread group messages for a Bot in `channelId`.
   */
  peekUnreadForBot(
    workspaceId: string,
    botId: string,
    opts?: PeekUnreadGroupOptions,
  ): PeekUnreadGroupResult {
    const cleanWorkspaceId = this.assertValidWorkspaceId(workspaceId);
    const cleanChannelId = assertValidGroupChannelId(opts?.channelId);
    const cleanBotId = typeof botId === "string" ? botId.trim() : "";
    const all = this.readMessagesFromDisk(cleanWorkspaceId, cleanChannelId);
    const state = this.readStateFromDisk(cleanWorkspaceId, cleanChannelId);
    const latestSeq = this.computeLatestSeq(state, all);

    if (!cleanBotId || all.length === 0) {
      return { messages: [], latestSeq, totalUnread: 0, omittedCount: 0 };
    }

    const lastReadSeq = state?.cursors[cleanBotId] ?? 0;
    const unreadAll = filterUnreadMessages(all, cleanBotId, lastReadSeq, opts?.botCreatedAt);
    const totalUnread = unreadAll.length;

    const rawMax = opts?.maxMessages;
    const maxMessages =
      typeof rawMax === "number" && Number.isFinite(rawMax)
        ? Math.min(MAX_GROUP_LIST_LIMIT, Math.max(1, Math.floor(rawMax)))
        : MAX_GROUP_SYNC_MESSAGES;

    if (totalUnread > maxMessages) {
      return {
        messages: unreadAll.slice(-maxMessages),
        latestSeq,
        totalUnread,
        omittedCount: totalUnread - maxMessages,
      };
    }

    return {
      messages: unreadAll,
      latestSeq,
      totalUnread,
      omittedCount: 0,
    };
  }

  /**
   * Builds the compact `<project_group_sync>` prompt block strictly bounded by `maxChars` (default 2000).
   */
  buildSyncPromptBlock(
    workspaceName: string,
    unread: { messages: GroupMessageRecord[]; latestSeq: number; omittedCount: number },
    opts?: { maxChars?: number; channelId?: string; channelName?: string },
  ): string {
    if (!unread.messages || unread.messages.length === 0) {
      return "";
    }

    const maxChars =
      typeof opts?.maxChars === "number" && Number.isFinite(opts.maxChars)
        ? Math.max(80, Math.floor(opts.maxChars))
        : MAX_GROUP_SYNC_CHARS;

    const totalUnread = unread.messages.length + Math.max(0, unread.omittedCount);
    const channelAttrs = [
      ...(opts?.channelId ? [`channel=${JSON.stringify(opts.channelId)}`] : []),
      ...(opts?.channelName ? [`channel_name=${JSON.stringify(opts.channelName)}`] : []),
    ].join(" ");
    const openTag = `<project_group_sync workspace=${JSON.stringify(workspaceName)}${channelAttrs ? ` ${channelAttrs}` : ""} unread=${JSON.stringify(String(totalUnread))} latest_seq=${JSON.stringify(String(unread.latestSeq))}>`;
    const closeTag = `</project_group_sync>`;

    const wrapperLen = openTag.length + closeTag.length + 2;
    if (wrapperLen >= maxChars) {
      return truncateToMaxChars(`${openTag}\n${closeTag}`, maxChars);
    }

    const innerBudget = maxChars - wrapperLen;
    const formattedLines = unread.messages.map((m) => formatCompactGroupLine(m));

    const makeOmittedNotice = (count: number): string =>
      `另有 ${count} 条更早群消息未展开，按需调 read_group_messages 查看`;

    let selectedLines: string[] = [];
    let effectiveOmitted = Math.max(0, unread.omittedCount);

    for (let startIdx = 0; startIdx < formattedLines.length; startIdx++) {
      const candidateLines = formattedLines.slice(startIdx);
      const omitted = Math.max(0, unread.omittedCount) + startIdx;
      const notice = omitted > 0 ? makeOmittedNotice(omitted) : "";
      const bodyLines = notice ? [notice, ...candidateLines] : candidateLines;
      const bodyText = bodyLines.join("\n");
      if (bodyText.length <= innerBudget) {
        selectedLines = bodyLines;
        effectiveOmitted = omitted;
        break;
      }
    }

    if (selectedLines.length === 0) {
      const latestLine = formattedLines[formattedLines.length - 1]!;
      effectiveOmitted = Math.max(0, unread.omittedCount) + Math.max(0, formattedLines.length - 1);
      if (effectiveOmitted > 0) {
        const notice = makeOmittedNotice(effectiveOmitted);
        const remainingForLine = innerBudget - notice.length - 1;
        if (remainingForLine >= 12) {
          selectedLines = [notice, truncateToMaxChars(latestLine, remainingForLine)];
        } else {
          selectedLines = [truncateToMaxChars(latestLine, innerBudget)];
        }
      } else {
        selectedLines = [truncateToMaxChars(latestLine, innerBudget)];
      }
    }

    const result = `${openTag}\n${selectedLines.join("\n")}\n${closeTag}`;
    return result.length <= maxChars ? result : truncateToMaxChars(result, maxChars);
  }

  /**
   * Pure read returning cursor & unread sync statuses for all given Bots in `channelId`.
   */
  listCursorStatuses(
    workspaceId: string,
    workspaceBots: readonly GroupCursorBotInput[],
    channelId: string = GLOBAL_GROUP_CHANNEL_ID,
  ): GroupBotCursorStatus[] {
    const cleanWorkspaceId = this.assertValidWorkspaceId(workspaceId);
    const cleanChannelId = assertValidGroupChannelId(channelId);
    const all = this.readMessagesFromDisk(cleanWorkspaceId, cleanChannelId);
    const state = this.readStateFromDisk(cleanWorkspaceId, cleanChannelId);
    const latestSeq = this.computeLatestSeq(state, all);

    return workspaceBots.map((bot) => {
      const rawCursor = state?.cursors[bot.id];
      const lastReadSeq =
        typeof rawCursor === "number" && Number.isFinite(rawCursor) && rawCursor >= 0
          ? rawCursor
          : 0;
      const unreadCount =
        all.length === 0
          ? 0
          : filterUnreadMessages(all, bot.id, lastReadSeq, bot.createdAt).length;
      const synced = unreadCount === 0 || lastReadSeq >= latestSeq;
      return {
        botId: bot.id,
        botName: bot.name,
        tier: bot.tier,
        enabled: bot.enabled,
        lastReadSeq,
        unreadCount,
        synced,
      };
    });
  }

  /**
   * Deletes global `group-messages.jsonl`, `group-state.json`, any quarantined/temp siblings,
   * and the entire `group-channels/` subdirectory for `workspaceId`.
   */
  purgeWorkspace(workspaceId: string): void {
    const cleanWorkspaceId = this.assertValidWorkspaceId(workspaceId);
    const wsDir = this.workspaceDirPath(cleanWorkspaceId);
    const existingChannels = this.listExistingChannelIds(cleanWorkspaceId);
    for (const chId of existingChannels) {
      this.messagesCache.invalidate(this.messagesFilePath(cleanWorkspaceId, chId));
    }

    const msgPath = this.messagesFilePath(cleanWorkspaceId);
    const statePath = this.stateFilePath(cleanWorkspaceId);
    for (const filePath of [msgPath, statePath]) {
      try {
        fs.unlinkSync(filePath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT") {
          groupChatLogger.warn("清理项目同步群文件失败", { workspaceId: cleanWorkspaceId, filePath, err });
        }
      }
    }

    // Remove department channels directory
    const channelsDir = path.join(wsDir, "group-channels");
    try {
      fs.rmSync(channelsDir, { recursive: true, force: true });
    } catch (err) {
      groupChatLogger.warn("清理项目部门群目录失败", {
        workspaceId: cleanWorkspaceId,
        channelsDir,
        err,
      });
    }

    try {
      const entries = fs.readdirSync(wsDir);
      for (const name of entries) {
        if (
          name.startsWith("group-state.json.corrupt.") ||
          name.startsWith("group-state.json.tmp.") ||
          name.startsWith("group-messages.jsonl.tmp.")
        ) {
          try {
            fs.unlinkSync(path.join(wsDir, name));
          } catch {
            // best-effort
          }
        }
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT") {
        groupChatLogger.warn("清理项目同步群残留临时文件失败", {
          workspaceId: cleanWorkspaceId,
          err,
        });
      }
    }
  }
}
