/**
 * Hub-Bot Web — Desktop Control-Plane HTTP API & Multiplexed WS Event Subscription
 *
 * Strictly reuses `@/lib/auth-api` (`apiUrl`, `authHeaders`, `credentialsMode`,
 * `unwrapApiResponse`) and `@/lib/hub-ws` (single tab-wide `/ws` connection).
 */

import {
  apiUrl,
  authHeaders,
  credentialsMode,
  unwrapApiResponse,
} from "@/lib/auth-api";
import { hubWs } from "@/lib/hub-ws";
import type {
  BotRoleTier,
  SwarmTaskRecord,
  SwarmTaskStatus,
  SwarmTaskWorktreeRecord,
} from "@/features/bots/catalog";

// ── Shared Table Reference ──────────────────────────────────────────────────

export interface TableRowRef {
  tableId: string;
  rowId: string;
  code: string;
}

// ── Action Queue (`/api/actions`) ───────────────────────────────────────────

export type ActionItemCategory = "decision" | "review" | "notice";
export type ActionItemStatus = "unread" | "read" | "archived";
export type ActionItemReplyChannel = "desktop" | "wechat" | "bot";

export interface ActionItemReply {
  id: string;
  ts: string;
  from: "human" | "bot";
  botId?: string;
  botName?: string;
  text: string;
  channel: ActionItemReplyChannel;
}

export interface ActionItemRecord {
  id: string;
  workspaceId: string;
  category: ActionItemCategory;
  status: ActionItemStatus;
  starred: boolean;
  snoozedUntil?: string;
  fromBotId: string;
  fromBotName: string;
  fromTier: BotRoleTier | "human";
  subject: string;
  body: string;
  taskId?: string;
  tableRef?: TableRowRef;
  quickReplies?: string[];
  replies: ActionItemReply[];
  createdAt: string;
  updatedAt: string;
  readAt?: string;
  archivedAt?: string;
}

export interface ActionQueueCounts {
  all: number;
  unread: number;
  decision: number;
  review: number;
  notice: number;
  archived: number;
  starred: number;
  snoozed: number;
}

export interface ListActionsParams {
  workspaceId?: string;
  category?: ActionItemCategory;
  status?: ActionItemStatus | "snoozed" | "all";
  includeSnoozed?: boolean;
  starred?: boolean;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface ListActionsResult {
  workspaceId: string;
  items: ActionItemRecord[];
  total: number;
  counts: ActionQueueCounts;
}

export interface UpdateActionPatch {
  status?: ActionItemStatus;
  starred?: boolean;
  snoozedUntil?: string | null;
}

export interface ReplyActionInput {
  text: string;
  archive?: boolean;
  channel?: ActionItemReplyChannel;
}

export interface ReplyActionResult {
  item: ActionItemRecord;
  reply: ActionItemReply;
  wakeDispatched: boolean;
  wakeSkippedReason?: string;
}

// ── Todos & My Day & Auto-Quadrant (`/api/todos`) ──────────────────────────

export type TimerRepeatRule = "none" | "daily" | "weekdays" | "weekly";
export type TodoScope = "personal" | "workspace";
export type TodoStatus = "open" | "done";
export type TodoSource = "desktop" | "wechat" | "bot" | "system";
export type TodoQuadrant = "q1_do_now" | "q2_schedule" | "q3_delegated" | "q4_later";

export interface TodoStep {
  id: string;
  title: string;
  done: boolean;
}

export interface TodoStepInput {
  id?: string;
  title: string;
  done?: boolean;
}

export interface TodoItemRecord {
  id: string;
  scope: TodoScope;
  workspaceId?: string;
  title: string;
  notes?: string;
  steps: TodoStep[];
  status: TodoStatus;
  myDayDate?: string;
  starred: boolean;
  dueAt?: string;
  remindAt?: string;
  repeatRule: TimerRepeatRule;
  urgent: boolean;
  important: boolean;
  source: TodoSource;
  linkedBotId?: string;
  linkedTaskId?: string;
  timerId?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface QuadrantAggregatedItem {
  quadrant: TodoQuadrant;
  itemType: "todo" | "action" | "task";
  id: string;
  title: string;
  scope: TodoScope;
  workspaceId?: string;
  todo?: TodoItemRecord;
  action?: ActionItemRecord;
  task?: SwarmTaskRecord;
}

export interface AllTodosView {
  view: "all";
  todos: TodoItemRecord[];
}

export interface MyDayTodosView {
  view: "my-day";
  date: string;
  scope: TodoScope | "all";
  workspaceId?: string;
  open: TodoItemRecord[];
  completed: TodoItemRecord[];
  suggestions: TodoItemRecord[];
  counts: {
    open: number;
    completed: number;
    suggestions: number;
  };
}

export interface QuadrantTodosView {
  view: "quadrant";
  scope: TodoScope | "all";
  workspaceId?: string;
  q1_do_now: QuadrantAggregatedItem[];
  q2_schedule: QuadrantAggregatedItem[];
  q3_delegated: QuadrantAggregatedItem[];
  q4_later: QuadrantAggregatedItem[];
  counts: {
    q1_do_now: number;
    q2_schedule: number;
    q3_delegated: number;
    q4_later: number;
    total: number;
  };
}

export interface ListTodosParams {
  scope?: TodoScope | "all";
  workspaceId?: string;
  date?: string;
  status?: TodoStatus;
  starred?: boolean;
}

export interface CreateTodoInput {
  scope?: TodoScope;
  workspaceId?: string;
  title: string;
  notes?: string;
  steps?: TodoStepInput[];
  myDayDate?: string;
  starred?: boolean;
  dueAt?: string;
  remindAt?: string;
  repeatRule?: TimerRepeatRule;
  urgent?: boolean;
  important?: boolean;
  source?: TodoSource;
  linkedBotId?: string;
  linkedTaskId?: string;
  createTimer?: boolean;
}

export interface UpdateTodoInput {
  title?: string;
  notes?: string | null;
  steps?: TodoStepInput[];
  status?: TodoStatus;
  myDayDate?: string | null;
  starred?: boolean;
  dueAt?: string | null;
  remindAt?: string | null;
  repeatRule?: TimerRepeatRule;
  urgent?: boolean;
  important?: boolean;
  linkedBotId?: string | null;
  linkedTaskId?: string | null;
}

// ── Timers (`/api/timers`) ──────────────────────────────────────────────────

export type TimerScope = "personal" | "workspace";
export type TimerKind = "notify_user" | "wake_bot";
export type TimerStatus =
  | "scheduled"
  | "firing"
  | "completed"
  | "cancelled"
  | "expired"
  | "failed";

export interface ScheduledTimerRecord {
  id: string;
  scope: TimerScope;
  workspaceId?: string;
  creatorBotId: string;
  kind: TimerKind;
  title: string;
  message: string;
  targetBotId?: string;
  fireAt: string;
  repeatRule: TimerRepeatRule;
  status: TimerStatus;
  urgent?: boolean;
  lastFiredAt?: string;
  lastError?: string;
  linkedTodoId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ListTimersParams {
  workspaceId?: string;
  scope?: TimerScope;
  status?: TimerStatus;
}

export interface CreateTimerInput {
  title: string;
  message?: string;
  kind?: TimerKind;
  scope?: TimerScope;
  workspaceId?: string;
  targetBotId?: string;
  targetBot?: string;
  fireAt?: string;
  delayMinutes?: number;
  repeatRule?: TimerRepeatRule;
  urgent?: boolean;
  linkedTodoId?: string;
}

export interface UpdateTimerInput {
  title?: string;
  message?: string | null;
  fireAt?: string;
  delayMinutes?: number;
  repeatRule?: TimerRepeatRule;
  status?: TimerStatus;
  urgent?: boolean;
  targetBotId?: string;
  targetBot?: string;
  linkedTodoId?: string | null;
}

// ── Quiet Hours (`/api/settings/quiet-hours`) ───────────────────────────────

export interface QuietHoursConfig {
  enabled: boolean;
  startHour: number;
  endHour: number;
  timezoneOffsetMinutes: number;
}

export interface UpdateQuietHoursInput {
  enabled: boolean;
  startHour: number;
  endHour: number;
  timezoneOffsetMinutes?: number;
}

// ── Workspace Announcements (`/api/workspaces/:wsId/announcements`) ─────────

export type WorkspaceAnnouncementScope = "global" | "dept";

export interface WorkspaceAnnouncementRecord {
  key: string;
  workspaceId: string;
  title: string;
  body: string;
  scope?: WorkspaceAnnouncementScope;
  ownerLeaderBotId?: string;
  ownerLeaderName?: string;
  pinnedForNewBots: boolean;
  blackboardRefs?: string[];
  createdByBotId: string;
  createdByName: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
  readBy: Record<string, number>;
}

export interface UpsertWorkspaceAnnouncementInput {
  title: string;
  body: string;
  scope?: WorkspaceAnnouncementScope;
  ownerLeaderBotId?: string;
  pinnedForNewBots?: boolean;
  blackboardRefs?: string[];
  expiresAt?: string | null;
  autoWake?: boolean;
}

export interface PublishWorkspaceAnnouncementResult {
  announcement: WorkspaceAnnouncementRecord;
  wokenBotIds?: string[];
  skippedBotIds?: string[];
}

// ── Project Multi-Dimensional Tables (`/api/workspaces/:wsId/tables`) ───────

export type ProjectStatusSemantic = "todo" | "active" | "review" | "done";
export type ProjectOptionTone = "neutral" | "blue" | "orange" | "red";
export type ProjectColumnType =
  | "single_select"
  | "multi_select"
  | "text"
  | "number"
  | "date"
  | "url_or_ref";

export interface ProjectStatusOption {
  id: string;
  label: string;
  semantic: ProjectStatusSemantic;
  tone?: ProjectOptionTone;
}

export interface ProjectColumnOption {
  id: string;
  label: string;
  tone?: ProjectOptionTone;
}

export interface ProjectTableColumn {
  key: string;
  label: string;
  type: ProjectColumnType;
  options?: ProjectColumnOption[];
  required?: boolean;
  width?: number;
}

export interface ProjectTableSchema {
  id: string;
  workspaceId: string;
  name: string;
  description?: string;
  codePrefix: string;
  nextSeq: number;
  schemaVersion: number;
  statusOptions: ProjectStatusOption[];
  columns: ProjectTableColumn[];
  defaultGroupBy?: string;
  ownerLeaderBotId?: string;
  ownerLeaderName?: string;
  createdByBotId: string;
  createdByName: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectRowComment {
  id: string;
  authorBotId: string;
  authorName: string;
  text: string;
  createdAt: string;
}

export interface ProjectRowExternalRef {
  provider: string;
  id: string;
  url?: string;
}

export type ProjectTableCellValue = string | string[] | number;

export interface ProjectTableRow {
  id: string;
  tableId: string;
  workspaceId: string;
  code: string;
  title: string;
  description?: string;
  statusId: string;
  cells: Record<string, ProjectTableCellValue>;
  ownerBotId?: string;
  ownerName?: string;
  blackboardRefs?: string[];
  externalRef?: ProjectRowExternalRef;
  comments: ProjectRowComment[];
  createdAt: string;
  updatedAt: string;
}

export interface LinkedTasksRollup {
  total: number;
  pending: number;
  inProgress: number;
  review: number;
  completed: number;
  blocked: number;
}

export interface ProjectTableRowView extends ProjectTableRow {
  statusSemantic: ProjectStatusSemantic;
  statusLabel: string;
  linkedTasksSummary: LinkedTasksRollup;
}

export interface ProjectTableGroup<TRow = ProjectTableRowView> {
  key: string;
  label: string;
  tone?: ProjectOptionTone;
  count: number;
  rows: TRow[];
}

export interface ProjectTableSummary {
  table: ProjectTableSchema;
  rowCount: number;
  statusCounts: Record<ProjectStatusSemantic, number>;
}

export interface DefineProjectTableInput {
  name: string;
  description?: string | null;
  codePrefix?: string;
  statusOptions?: ProjectStatusOption[];
  columns?: ProjectTableColumn[];
  defaultGroupBy?: string | null;
  ownerLeaderBotId?: string | null;
}

export interface QueryProjectTableRowsParams {
  statusId?: string;
  semantic?: ProjectStatusSemantic;
  filterKey?: string;
  filterValue?: string;
  q?: string;
  groupBy?: string;
}

export interface QueryProjectTableRowsResult {
  workspaceId: string;
  table: ProjectTableSchema;
  rows: ProjectTableRowView[];
  groups?: ProjectTableGroup<ProjectTableRowView>[];
}

export interface ProjectTableRowLinkedTask {
  id: string;
  title: string;
  status: SwarmTaskStatus;
  assigneeBotId: string;
  assigneeBotName: string;
  updatedAt: string;
  worktree?: SwarmTaskWorktreeRecord;
}

export interface ProjectTableRowDetailResult {
  workspaceId: string;
  table: ProjectTableSchema;
  row: ProjectTableRowView;
  linkedTasks: ProjectTableRowLinkedTask[];
}

export interface CreateProjectTableRowInput {
  title: string;
  description?: string | null;
  statusId?: string;
  cells?: Record<string, ProjectTableCellValue | null>;
  ownerBotId?: string | null;
  ownerName?: string | null;
  blackboardRefs?: string[] | null;
  externalRef?: ProjectRowExternalRef | null;
  notifyReview?: boolean;
}

export interface PatchProjectTableRowInput {
  title?: string;
  description?: string | null;
  statusId?: string;
  cells?: Record<string, ProjectTableCellValue | null>;
  ownerBotId?: string | null;
  ownerName?: string | null;
  blackboardRefs?: string[] | null;
  externalRef?: ProjectRowExternalRef | null;
  notifyReview?: boolean;
  reviewComment?: string;
}

export interface ProjectTableReviewWakeResult {
  dispatched: boolean;
  targetBotId?: string;
  targetBotName?: string;
  skippedReason?: string;
}

export interface UpsertProjectTableRowResult {
  table: ProjectTableSchema;
  row: ProjectTableRowView;
  created: boolean;
  actionItem?: ActionItemRecord;
  comment?: ProjectRowComment;
  archivedActionIds?: string[];
  reviewWake?: ProjectTableReviewWakeResult;
}

export interface CommentProjectTableRowResult {
  table: ProjectTableSchema;
  row: ProjectTableRowView;
  comment: ProjectRowComment;
}

// ── Workspace Project Sync Group (`/api/workspaces/:wsId/group/*`) ──────────

export const GLOBAL_GROUP_CHANNEL_ID = "global" as const;
export type GroupChannelScope = "global" | "department";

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

export interface ListGroupChannelsResult {
  workspaceId: string;
  channels: GroupChannelSummary[];
}

export function normalizeGroupChannelId(channelId?: string | null): string {
  const trimmed = channelId?.trim();
  return trimmed ? trimmed : GLOBAL_GROUP_CHANNEL_ID;
}

export type GroupMessageSenderType = "human" | "bot" | "system";
export type GroupMessageKind = "update" | "decision" | "question" | "notice" | "discussion";
export type GroupDiscussionStatus = "open" | "summarizing" | "closed";

export const MAX_GROUP_MESSAGE_LEN = 2000;
export const MAX_GROUP_MENTIONS = 5;
export const MAX_GROUP_ALL_MENTIONS = 12;
export const GROUP_MENTION_ALL_TOKENS = ["全员", "all", "所有人", "everyone"] as const;

export interface GroupMessageRecord {
  id: string;
  seq: number;
  workspaceId: string;
  channelId?: string;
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
  channelId?: string;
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

export interface ListGroupMessagesResult {
  workspaceId: string;
  channelId?: string;
  channelName?: string;
  channelScope?: GroupChannelScope;
  leaderBotId?: string;
  channels?: GroupChannelSummary[];
  latestSeq: number;
  messages: GroupMessageRecord[];
  members: GroupBotCursorStatus[];
  activeTopics?: GroupDiscussionTopic[];
}

export interface PostGroupMessageInput {
  channelId?: string;
  text: string;
  kind?: GroupMessageKind;
  mentions?: string[];
  blackboardRefs?: string[];
  taskId?: string;
  senderName?: string;
  topicId?: string;
  followUp?: boolean;
  maxRounds?: number;
}

export interface PostGroupMessageResult {
  channelId?: string;
  channelName?: string;
  message: GroupMessageRecord;
  latestSeq: number;
  wokenBotIds: string[];
  wakeSkipped: Array<{ botId: string; reason: string }>;
  topic?: GroupDiscussionTopic;
  mentionAllIgnored?: boolean;
}

export interface SummarizeGroupTopicResult {
  topic: GroupDiscussionTopic;
  triggered: boolean;
}

export interface CloseGroupTopicResult {
  topic: GroupDiscussionTopic;
}

export interface GroupMentionTrigger {
  query: string;
  triggerIndex: number;
}

export interface GroupMessageSegment {
  type: "text" | "mention" | "mention_all";
  value: string;
}

const GROUP_MENTION_TRIGGER_RE = /(?:^|[\s,，。！？!?;；:：([（【])@([^\s@]{0,40})$/;
const GROUP_MENTION_TOKEN_RE = /(^|[\s,，。！？!?;；:：([（【])@([\u4e00-\u9fa5A-Za-z0-9_-]{1,40})/g;
const GROUP_MENTION_ALL_SET = new Set<string>(GROUP_MENTION_ALL_TOKENS);

export function isGroupMentionAllQuery(query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return GROUP_MENTION_ALL_TOKENS.some((tok) => tok.includes(q));
}

export function hasGroupMentionAll(text: string): boolean {
  if (!text.trim()) return false;
  const re = new RegExp(GROUP_MENTION_TOKEN_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const token = (m[2] ?? "").trim().toLowerCase();
    if (token && GROUP_MENTION_ALL_SET.has(token)) {
      return true;
    }
  }
  return false;
}

export function detectGroupMentionTrigger(
  value: string,
  cursor: number,
): GroupMentionTrigger | null {
  const safeCursor = Math.max(0, Math.min(cursor, value.length));
  const before = value.slice(0, safeCursor);
  const match = GROUP_MENTION_TRIGGER_RE.exec(before);
  if (!match) return null;
  const query = match[1] ?? "";
  const triggerIndex = before.lastIndexOf("@");
  if (triggerIndex < 0) return null;
  return { query, triggerIndex };
}

export function applyGroupMentionSelection(
  value: string,
  cursor: number,
  triggerIndex: number,
  botName: string,
): { nextValue: string; nextCursor: number } {
  const safeCursor = Math.max(triggerIndex, Math.min(cursor, value.length));
  const before = value.slice(0, triggerIndex);
  const after = value.slice(safeCursor);
  const insertion = `@${botName} `;
  return {
    nextValue: `${before}${insertion}${after}`,
    nextCursor: before.length + insertion.length,
  };
}

export function extractGroupMentionNames(
  text: string,
  workspaceBots: ReadonlyArray<{ id: string; name: string; enabled?: boolean; status?: string }>,
): Array<{ id: string; name: string }> {
  if (!text.trim() || workspaceBots.length === 0) return [];
  const enabledBots = workspaceBots.filter(
    (b) => b.enabled !== false && b.status !== "paused",
  );
  if (enabledBots.length === 0) return [];

  const matched: Array<{ id: string; name: string }> = [];
  const seenIds = new Set<string>();
  const re = new RegExp(GROUP_MENTION_TOKEN_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const token = (m[2] ?? "").trim().toLowerCase();
    if (!token) continue;
    const hit = enabledBots.find(
      (b) => b.id.toLowerCase() === token || b.name.trim().toLowerCase() === token,
    );
    if (hit && !seenIds.has(hit.id)) {
      seenIds.add(hit.id);
      matched.push({ id: hit.id, name: hit.name });
      if (matched.length >= MAX_GROUP_MENTIONS) break;
    }
  }
  return matched;
}

export function tokenizeGroupMessageText(
  text: string,
  mentionNames?: readonly string[],
  mentionAll?: boolean,
): GroupMessageSegment[] {
  if (!text) return [];
  const knownLower = new Set(
    (mentionNames ?? []).map((n) => n.trim().toLowerCase()).filter(Boolean),
  );
  const segments: GroupMessageSegment[] = [];
  const re = new RegExp(GROUP_MENTION_TOKEN_RE.source, "g");
  let lastIndex = 0;
  let m: RegExpExecArray | null;

  while ((m = re.exec(text)) !== null) {
    const leading = m[1] ?? "";
    const token = m[2] ?? "";
    const lowerToken = token.toLowerCase();
    const atIndex = m.index + leading.length;
    const isAllToken = GROUP_MENTION_ALL_SET.has(lowerToken);

    if (isAllToken && mentionAll) {
      if (atIndex > lastIndex) {
        segments.push({ type: "text", value: text.slice(lastIndex, atIndex) });
      }
      segments.push({ type: "mention_all", value: `@${token}` });
      lastIndex = atIndex + 1 + token.length;
      continue;
    }

    const shouldHighlight =
      knownLower.size === 0 ? !isAllToken : knownLower.has(lowerToken);
    if (!shouldHighlight) continue;

    if (atIndex > lastIndex) {
      segments.push({ type: "text", value: text.slice(lastIndex, atIndex) });
    }
    segments.push({ type: "mention", value: `@${token}` });
    lastIndex = atIndex + 1 + token.length;
  }

  if (lastIndex < text.length) {
    segments.push({ type: "text", value: text.slice(lastIndex) });
  }
  return segments;
}

// ── Global Real-Time Events (Multiplexed over `/ws` `workspace_event`) ─────

export type HubGlobalEvent =
  | { type: "connected"; ts: string; workspaceId?: string }
  | {
      type: "action_updated";
      ts: string;
      workspaceId: string;
      actionId?: string;
      reason: "pushed" | "updated" | "replied" | "deleted" | "snooze_resurfaced";
    }
  | {
      type: "todo_updated";
      ts: string;
      scope: TodoScope;
      workspaceId?: string;
      todoId?: string;
      reason: "created" | "updated" | "deleted";
    }
  | {
      type: "timer_updated";
      ts: string;
      scope: TimerScope;
      workspaceId?: string;
      timerId?: string;
      reason: "created" | "updated" | "fired" | "cancelled" | "deleted" | "deferred";
    }
  | {
      type: "workspace_updated";
      ts: string;
      workspaceId: string;
      reason: "created" | "updated" | "deleted";
    }
  | {
      type: "table_updated";
      ts: string;
      workspaceId: string;
      tableId: string;
      rowId?: string;
      reason:
        | "schema_updated"
        | "table_deleted"
        | "row_created"
        | "row_updated"
        | "row_commented"
        | "row_deleted";
    }
  | {
      type: "group_message_created";
      ts: string;
      workspaceId: string;
      channelId?: string;
      messageId: string;
      seq: number;
      senderName: string;
      mentions: string[];
    }
  | {
      type: "group_topic_updated";
      ts: string;
      workspaceId: string;
      channelId?: string;
      topicId: string;
      status: GroupDiscussionStatus;
      round: number;
    }
  | {
      type: "edge_node_updated";
      ts: string;
      nodeId: string;
      reason:
        | "paired"
        | "revoked"
        | "connected"
        | "disconnected"
        | "bots_updated"
        | "info_updated";
    }
  | {
      type: "mcp_servers_updated";
      ts: string;
      serverId?: string;
      reason: "created" | "updated" | "deleted" | "tested";
    };

export type GlobalEventsConnectionState =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "closed";

export interface GlobalEventsHandle {
  close: () => void;
}

export interface ConnectGlobalEventsOptions {
  onEvent: (event: HubGlobalEvent) => void;
  onConnectionChange?: (state: GlobalEventsConnectionState) => void;
  onReconnect?: () => void;
  onAuthError?: () => void;
  onError?: (error: unknown) => void;
  baseRetryMs?: number;
  maxRetryMs?: number;
  random?: () => number;
}

// ── Query Helper ────────────────────────────────────────────────────────────

function buildQuery(params: Record<string, string | number | boolean | undefined>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined) continue;
    const str = String(v).trim();
    if (!str) continue;
    qs.set(k, str);
  }
  const encoded = qs.toString();
  return encoded ? `?${encoded}` : "";
}

function encodeAnnouncementKey(key: string): string {
  return key
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

// ── Actions REST API ────────────────────────────────────────────────────────

export async function apiFetchActions(params?: ListActionsParams): Promise<ListActionsResult> {
  const qs = buildQuery({
    workspaceId: params?.workspaceId,
    category: params?.category,
    status: params?.status,
    includeSnoozed: params?.includeSnoozed,
    starred: params?.starred,
    q: params?.q,
    limit: params?.limit,
    offset: params?.offset,
  });
  const res = await fetch(apiUrl(`/actions${qs}`), {
    credentials: credentialsMode(),
    headers: authHeaders(),
  });
  return unwrapApiResponse<ListActionsResult>(res);
}

export async function apiGetAction(
  actionId: string,
  workspaceId?: string,
): Promise<ActionItemRecord> {
  const qs = buildQuery({ workspaceId });
  const res = await fetch(apiUrl(`/actions/${encodeURIComponent(actionId)}${qs}`), {
    credentials: credentialsMode(),
    headers: authHeaders(),
  });
  const data = await unwrapApiResponse<{ item: ActionItemRecord }>(res);
  return data.item;
}

export async function apiUpdateAction(
  actionId: string,
  patch: UpdateActionPatch,
  workspaceId?: string,
): Promise<ActionItemRecord> {
  const qs = buildQuery({ workspaceId });
  const res = await fetch(apiUrl(`/actions/${encodeURIComponent(actionId)}${qs}`), {
    method: "PATCH",
    credentials: credentialsMode(),
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(patch),
  });
  const data = await unwrapApiResponse<{ item: ActionItemRecord }>(res);
  return data.item;
}

export async function apiReplyAction(
  actionId: string,
  input: ReplyActionInput,
  workspaceId?: string,
): Promise<ReplyActionResult> {
  const qs = buildQuery({ workspaceId });
  const res = await fetch(apiUrl(`/actions/${encodeURIComponent(actionId)}/reply${qs}`), {
    method: "POST",
    credentials: credentialsMode(),
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(input),
  });
  return unwrapApiResponse<ReplyActionResult>(res);
}

export async function apiDeleteAction(
  actionId: string,
  workspaceId?: string,
): Promise<{ deleted: true; actionId: string }> {
  const qs = buildQuery({ workspaceId });
  const res = await fetch(apiUrl(`/actions/${encodeURIComponent(actionId)}${qs}`), {
    method: "DELETE",
    credentials: credentialsMode(),
    headers: authHeaders(),
  });
  return unwrapApiResponse<{ deleted: true; actionId: string }>(res);
}

// ── Todos REST API ──────────────────────────────────────────────────────────

export async function apiFetchTodosAll(params?: ListTodosParams): Promise<AllTodosView> {
  const qs = buildQuery({
    view: "all",
    scope: params?.scope,
    workspaceId: params?.workspaceId,
    status: params?.status,
    starred: params?.starred,
  });
  const res = await fetch(apiUrl(`/todos${qs}`), {
    credentials: credentialsMode(),
    headers: authHeaders(),
  });
  return unwrapApiResponse<AllTodosView>(res);
}

export async function apiFetchTodosMyDay(params?: {
  scope?: TodoScope | "all";
  workspaceId?: string;
  date?: string;
}): Promise<MyDayTodosView> {
  const qs = buildQuery({
    view: "my-day",
    scope: params?.scope,
    workspaceId: params?.workspaceId,
    date: params?.date,
  });
  const res = await fetch(apiUrl(`/todos${qs}`), {
    credentials: credentialsMode(),
    headers: authHeaders(),
  });
  return unwrapApiResponse<MyDayTodosView>(res);
}

export async function apiFetchTodosQuadrant(params?: {
  scope?: TodoScope | "all";
  workspaceId?: string;
}): Promise<QuadrantTodosView> {
  const qs = buildQuery({
    view: "quadrant",
    scope: params?.scope,
    workspaceId: params?.workspaceId,
  });
  const res = await fetch(apiUrl(`/todos${qs}`), {
    credentials: credentialsMode(),
    headers: authHeaders(),
  });
  return unwrapApiResponse<QuadrantTodosView>(res);
}

export async function apiCreateTodo(input: CreateTodoInput): Promise<TodoItemRecord> {
  const res = await fetch(apiUrl("/todos"), {
    method: "POST",
    credentials: credentialsMode(),
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(input),
  });
  const data = await unwrapApiResponse<{ todo: TodoItemRecord }>(res);
  return data.todo;
}

export async function apiUpdateTodo(
  todoId: string,
  patch: UpdateTodoInput,
): Promise<TodoItemRecord> {
  const res = await fetch(apiUrl(`/todos/${encodeURIComponent(todoId)}`), {
    method: "PATCH",
    credentials: credentialsMode(),
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(patch),
  });
  const data = await unwrapApiResponse<{ todo: TodoItemRecord }>(res);
  return data.todo;
}

export async function apiDeleteTodo(
  todoId: string,
): Promise<{ deleted: true; todoId: string }> {
  const res = await fetch(apiUrl(`/todos/${encodeURIComponent(todoId)}`), {
    method: "DELETE",
    credentials: credentialsMode(),
    headers: authHeaders(),
  });
  return unwrapApiResponse<{ deleted: true; todoId: string }>(res);
}

// ── Timers REST API ─────────────────────────────────────────────────────────

export async function apiFetchTimers(params?: ListTimersParams): Promise<ScheduledTimerRecord[]> {
  const qs = buildQuery({
    workspaceId: params?.workspaceId,
    scope: params?.scope,
    status: params?.status,
  });
  const res = await fetch(apiUrl(`/timers${qs}`), {
    credentials: credentialsMode(),
    headers: authHeaders(),
  });
  const data = await unwrapApiResponse<{ timers: ScheduledTimerRecord[] }>(res);
  return data.timers ?? [];
}

export async function apiCreateTimer(input: CreateTimerInput): Promise<ScheduledTimerRecord> {
  const res = await fetch(apiUrl("/timers"), {
    method: "POST",
    credentials: credentialsMode(),
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(input),
  });
  const data = await unwrapApiResponse<{ timer: ScheduledTimerRecord }>(res);
  return data.timer;
}

export async function apiUpdateTimer(
  timerId: string,
  patch: UpdateTimerInput,
): Promise<ScheduledTimerRecord> {
  const res = await fetch(apiUrl(`/timers/${encodeURIComponent(timerId)}`), {
    method: "PATCH",
    credentials: credentialsMode(),
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(patch),
  });
  const data = await unwrapApiResponse<{ timer: ScheduledTimerRecord }>(res);
  return data.timer;
}

export async function apiDeleteTimer(
  timerId: string,
): Promise<{ deleted: true; timerId: string }> {
  const res = await fetch(apiUrl(`/timers/${encodeURIComponent(timerId)}`), {
    method: "DELETE",
    credentials: credentialsMode(),
    headers: authHeaders(),
  });
  return unwrapApiResponse<{ deleted: true; timerId: string }>(res);
}

// ── Quiet Hours REST API ────────────────────────────────────────────────────

export async function apiFetchQuietHours(): Promise<QuietHoursConfig> {
  const res = await fetch(apiUrl("/settings/quiet-hours"), {
    credentials: credentialsMode(),
    headers: authHeaders(),
  });
  const data = await unwrapApiResponse<{ quietHours: QuietHoursConfig }>(res);
  return data.quietHours;
}

export async function apiUpdateQuietHours(
  input: UpdateQuietHoursInput,
): Promise<QuietHoursConfig> {
  const res = await fetch(apiUrl("/settings/quiet-hours"), {
    method: "PUT",
    credentials: credentialsMode(),
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(input),
  });
  const data = await unwrapApiResponse<{ quietHours: QuietHoursConfig }>(res);
  return data.quietHours;
}

// ── Workspace Announcements REST API ────────────────────────────────────────

export async function apiFetchWorkspaceAnnouncements(
  workspaceId: string,
  opts?: {
    includeExpired?: boolean;
    scope?: WorkspaceAnnouncementScope;
    ownerLeaderBotId?: string;
  },
): Promise<{ workspaceId: string; announcements: WorkspaceAnnouncementRecord[] }> {
  const qs = buildQuery({
    includeExpired: opts?.includeExpired,
    scope: opts?.scope,
    ownerLeaderBotId: opts?.ownerLeaderBotId,
  });
  const res = await fetch(
    apiUrl(`/workspaces/${encodeURIComponent(workspaceId)}/announcements${qs}`),
    {
      credentials: credentialsMode(),
      headers: authHeaders(),
    },
  );
  return unwrapApiResponse<{ workspaceId: string; announcements: WorkspaceAnnouncementRecord[] }>(
    res,
  );
}

export async function apiPutWorkspaceAnnouncement(
  workspaceId: string,
  key: string,
  input: UpsertWorkspaceAnnouncementInput,
): Promise<PublishWorkspaceAnnouncementResult> {
  const res = await fetch(
    apiUrl(
      `/workspaces/${encodeURIComponent(workspaceId)}/announcements/${encodeAnnouncementKey(key)}`,
    ),
    {
      method: "PUT",
      credentials: credentialsMode(),
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(input),
    },
  );
  return unwrapApiResponse<PublishWorkspaceAnnouncementResult>(res);
}

export async function apiDeleteWorkspaceAnnouncement(
  workspaceId: string,
  key: string,
): Promise<{ deleted: true; workspaceId: string; key: string }> {
  const res = await fetch(
    apiUrl(
      `/workspaces/${encodeURIComponent(workspaceId)}/announcements/${encodeAnnouncementKey(key)}`,
    ),
    {
      method: "DELETE",
      credentials: credentialsMode(),
      headers: authHeaders(),
    },
  );
  return unwrapApiResponse<{ deleted: true; workspaceId: string; key: string }>(res);
}

// ── Project Multi-Dimensional Tables REST API ───────────────────────────────

export async function apiFetchProjectTables(
  workspaceId: string,
): Promise<{ workspaceId: string; tables: ProjectTableSummary[] }> {
  const res = await fetch(
    apiUrl(`/workspaces/${encodeURIComponent(workspaceId)}/tables`),
    {
      credentials: credentialsMode(),
      headers: authHeaders(),
    },
  );
  return unwrapApiResponse<{ workspaceId: string; tables: ProjectTableSummary[] }>(res);
}

export async function apiPutProjectTable(
  workspaceId: string,
  tableId: string,
  input: DefineProjectTableInput,
): Promise<ProjectTableSchema> {
  const res = await fetch(
    apiUrl(`/workspaces/${encodeURIComponent(workspaceId)}/tables/${encodeURIComponent(tableId)}`),
    {
      method: "PUT",
      credentials: credentialsMode(),
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(input),
    },
  );
  const data = await unwrapApiResponse<{ table: ProjectTableSchema }>(res);
  return data.table;
}

export async function apiDeleteProjectTable(
  workspaceId: string,
  tableId: string,
): Promise<{ deleted: true; workspaceId: string; tableId: string }> {
  const res = await fetch(
    apiUrl(`/workspaces/${encodeURIComponent(workspaceId)}/tables/${encodeURIComponent(tableId)}`),
    {
      method: "DELETE",
      credentials: credentialsMode(),
      headers: authHeaders(),
    },
  );
  return unwrapApiResponse<{ deleted: true; workspaceId: string; tableId: string }>(res);
}

export async function apiFetchProjectTableRows(
  workspaceId: string,
  tableId: string,
  params?: QueryProjectTableRowsParams,
): Promise<QueryProjectTableRowsResult> {
  const qs = buildQuery({
    statusId: params?.statusId,
    semantic: params?.semantic,
    filterKey: params?.filterKey,
    filterValue: params?.filterValue,
    q: params?.q,
    groupBy: params?.groupBy,
  });
  const res = await fetch(
    apiUrl(
      `/workspaces/${encodeURIComponent(workspaceId)}/tables/${encodeURIComponent(tableId)}/rows${qs}`,
    ),
    {
      credentials: credentialsMode(),
      headers: authHeaders(),
    },
  );
  return unwrapApiResponse<QueryProjectTableRowsResult>(res);
}

export async function apiCreateProjectTableRow(
  workspaceId: string,
  tableId: string,
  input: CreateProjectTableRowInput,
): Promise<UpsertProjectTableRowResult> {
  const res = await fetch(
    apiUrl(
      `/workspaces/${encodeURIComponent(workspaceId)}/tables/${encodeURIComponent(tableId)}/rows`,
    ),
    {
      method: "POST",
      credentials: credentialsMode(),
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(input),
    },
  );
  return unwrapApiResponse<UpsertProjectTableRowResult>(res);
}

export async function apiGetProjectTableRow(
  workspaceId: string,
  tableId: string,
  rowId: string,
): Promise<ProjectTableRowDetailResult> {
  const res = await fetch(
    apiUrl(
      `/workspaces/${encodeURIComponent(workspaceId)}/tables/${encodeURIComponent(tableId)}/rows/${encodeURIComponent(rowId)}`,
    ),
    {
      credentials: credentialsMode(),
      headers: authHeaders(),
    },
  );
  return unwrapApiResponse<ProjectTableRowDetailResult>(res);
}

export async function apiPatchProjectTableRow(
  workspaceId: string,
  tableId: string,
  rowId: string,
  patch: PatchProjectTableRowInput,
): Promise<UpsertProjectTableRowResult> {
  const res = await fetch(
    apiUrl(
      `/workspaces/${encodeURIComponent(workspaceId)}/tables/${encodeURIComponent(tableId)}/rows/${encodeURIComponent(rowId)}`,
    ),
    {
      method: "PATCH",
      credentials: credentialsMode(),
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(patch),
    },
  );
  return unwrapApiResponse<UpsertProjectTableRowResult>(res);
}

export async function apiAddProjectTableRowComment(
  workspaceId: string,
  tableId: string,
  rowId: string,
  text: string,
): Promise<CommentProjectTableRowResult> {
  const res = await fetch(
    apiUrl(
      `/workspaces/${encodeURIComponent(workspaceId)}/tables/${encodeURIComponent(tableId)}/rows/${encodeURIComponent(rowId)}/comments`,
    ),
    {
      method: "POST",
      credentials: credentialsMode(),
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ text }),
    },
  );
  return unwrapApiResponse<CommentProjectTableRowResult>(res);
}

export async function apiDeleteProjectTableRow(
  workspaceId: string,
  tableId: string,
  rowId: string,
): Promise<{ deleted: true; workspaceId: string; tableId: string; rowId: string }> {
  const res = await fetch(
    apiUrl(
      `/workspaces/${encodeURIComponent(workspaceId)}/tables/${encodeURIComponent(tableId)}/rows/${encodeURIComponent(rowId)}`,
    ),
    {
      method: "DELETE",
      credentials: credentialsMode(),
      headers: authHeaders(),
    },
  );
  return unwrapApiResponse<{
    deleted: true;
    workspaceId: string;
    tableId: string;
    rowId: string;
  }>(res);
}

// ── Workspace Project Sync Group REST API ───────────────────────────────────

export async function apiFetchGroupChannels(
  workspaceId: string,
): Promise<ListGroupChannelsResult> {
  const res = await fetch(
    apiUrl(`/workspaces/${encodeURIComponent(workspaceId)}/group/channels`),
    {
      credentials: credentialsMode(),
      headers: authHeaders(),
    },
  );
  return unwrapApiResponse<ListGroupChannelsResult>(res);
}

export async function apiFetchGroupMessages(
  workspaceId: string,
  opts?: { channelId?: string; sinceSeq?: number; limit?: number },
): Promise<ListGroupMessagesResult> {
  const qs = buildQuery({
    channelId: opts?.channelId,
    sinceSeq: opts?.sinceSeq,
    limit: opts?.limit,
  });
  const res = await fetch(
    apiUrl(`/workspaces/${encodeURIComponent(workspaceId)}/group/messages${qs}`),
    {
      credentials: credentialsMode(),
      headers: authHeaders(),
    },
  );
  return unwrapApiResponse<ListGroupMessagesResult>(res);
}

export async function apiPostGroupMessage(
  workspaceId: string,
  input: PostGroupMessageInput,
): Promise<PostGroupMessageResult> {
  const res = await fetch(
    apiUrl(`/workspaces/${encodeURIComponent(workspaceId)}/group/messages`),
    {
      method: "POST",
      credentials: credentialsMode(),
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(input),
    },
  );
  return unwrapApiResponse<PostGroupMessageResult>(res);
}

export async function apiSummarizeGroupTopic(
  workspaceId: string,
  topicId: string,
  channelId?: string,
): Promise<SummarizeGroupTopicResult> {
  const trimmedChannelId = channelId?.trim();
  const res = await fetch(
    apiUrl(
      `/workspaces/${encodeURIComponent(workspaceId)}/group/topics/${encodeURIComponent(topicId)}/summarize`,
    ),
    {
      method: "POST",
      credentials: credentialsMode(),
      headers: trimmedChannelId
        ? authHeaders({ "Content-Type": "application/json" })
        : authHeaders(),
      ...(trimmedChannelId ? { body: JSON.stringify({ channelId: trimmedChannelId }) } : {}),
    },
  );
  return unwrapApiResponse<SummarizeGroupTopicResult>(res);
}

export async function apiCloseGroupTopic(
  workspaceId: string,
  topicId: string,
  channelId?: string,
): Promise<CloseGroupTopicResult> {
  const trimmedChannelId = channelId?.trim();
  const res = await fetch(
    apiUrl(
      `/workspaces/${encodeURIComponent(workspaceId)}/group/topics/${encodeURIComponent(topicId)}/close`,
    ),
    {
      method: "POST",
      credentials: credentialsMode(),
      headers: trimmedChannelId
        ? authHeaders({ "Content-Type": "application/json" })
        : authHeaders(),
      ...(trimmedChannelId ? { body: JSON.stringify({ channelId: trimmedChannelId }) } : {}),
    },
  );
  return unwrapApiResponse<CloseGroupTopicResult>(res);
}

// ── Global Workspace Events (Multiplexed over shared singleton `/ws`) ───────

/**
 * Subscribes to workspace-scoped `HubGlobalEvent` frames over the shared
 * singleton WebSocket (`/ws` via `sub_workspace` / `workspace_event`).
 */
export function connectGlobalEvents(
  workspaceId: string | undefined,
  options: ConnectGlobalEventsOptions,
): GlobalEventsHandle {
  return hubWs.subscribeWorkspace(workspaceId, {
    onEvent: options.onEvent,
    onConnectionChange: options.onConnectionChange,
    onReconnect: options.onReconnect,
    onAuthError: options.onAuthError,
    baseRetryMs: options.baseRetryMs,
    maxRetryMs: options.maxRetryMs,
    random: options.random,
  });
}
