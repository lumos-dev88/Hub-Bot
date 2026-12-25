/**
 * Hub-Bot CLI — Workspace Productivity & Control Subcommands
 *
 * Zero third-party dependencies. Reuses `doctor.ts` (`fetchWithTimeout`, `parseApiEnvelope`)
 * and `env.ts` (`readApiToken`, `resolveHubDirInfo`, `resolveHubUrl`).
 *
 * Subcommands:
 *   - `actions`     -> GET /api/actions
 *   - `todos`       -> GET /api/todos
 *   - `reminders`   -> GET /api/timers
 *   - `quiet-hours` -> GET / PUT /api/settings/quiet-hours
 *   - `scout`       -> GET /api/settings/scout
 *   - `announcements` -> GET /api/workspaces/:workspaceId/announcements
 *   - `tables`      -> GET /api/workspaces/:workspaceId/tables(/:tableId/rows)
 */

import { fetchWithTimeout, parseApiEnvelope, type FetchLike } from "./doctor.js";
import { readApiToken, resolveHubDirInfo, resolveHubUrl } from "./env.js";

export type CliActionCategory = "decision" | "review" | "notice";
export type CliActionStatusFilter = "unread" | "read" | "snoozed" | "archived" | "all";
export type CliTodoView = "my-day" | "quadrant" | "all";
export type CliTodoScopeFilter = "all" | "personal" | "workspace";
export type CliReminderScopeFilter = "personal" | "workspace";
export type CliReminderStatusFilter =
  | "scheduled"
  | "firing"
  | "completed"
  | "cancelled"
  | "expired"
  | "failed";

export interface CliActionItem {
  id: string;
  workspaceId: string;
  category: CliActionCategory;
  status: "unread" | "read" | "archived";
  starred: boolean;
  snoozedUntil?: string;
  fromBotId: string;
  fromBotName: string;
  subject: string;
  body: string;
  taskId?: string;
  replies?: Array<{ id: string; ts: string; from: string; text: string }>;
  createdAt: string;
  updatedAt: string;
}

export interface CliActionCounts {
  all: number;
  unread: number;
  decision: number;
  review: number;
  notice: number;
  archived: number;
  starred: number;
  snoozed?: number;
}

export interface CliActionsResponseData {
  workspaceId: string;
  items: CliActionItem[];
  total: number;
  counts: CliActionCounts;
}

export interface CliWorkspaceAnnouncement {
  key: string;
  workspaceId: string;
  title: string;
  body: string;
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

export interface CliAnnouncementsResponseData {
  workspaceId: string;
  announcements: CliWorkspaceAnnouncement[];
}

export interface CliProjectTableSchema {
  id: string;
  workspaceId: string;
  name: string;
  description?: string;
  codePrefix: string;
  nextSeq: number;
  schemaVersion: number;
  statusOptions: Array<{ id: string; label: string; semantic: string; tone?: string }>;
  columns: Array<{
    key: string;
    label: string;
    type: string;
    options?: Array<{ id: string; label: string; tone?: string }>;
    required?: boolean;
  }>;
  defaultGroupBy?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CliProjectTableSummary {
  table: CliProjectTableSchema;
  rowCount: number;
  statusCounts: { todo: number; active: number; review: number; done: number };
}

export interface CliTablesListResponseData {
  workspaceId: string;
  tables: CliProjectTableSummary[];
}

export interface CliProjectTableRowView {
  id: string;
  tableId: string;
  workspaceId: string;
  code: string;
  title: string;
  description?: string;
  statusId: string;
  statusSemantic: string;
  statusLabel: string;
  cells: Record<string, string | string[] | number>;
  ownerBotId?: string;
  ownerName?: string;
  comments?: Array<{ id: string; authorName: string; text: string; createdAt: string }>;
  linkedTasksSummary: {
    total: number;
    pending: number;
    inProgress: number;
    review: number;
    completed: number;
    blocked: number;
  };
  updatedAt: string;
}

export interface CliProjectTableGroup {
  key: string;
  label: string;
  tone?: string;
  count: number;
  rows: CliProjectTableRowView[];
}

export interface CliTableRowsResponseData {
  workspaceId: string;
  table: CliProjectTableSchema;
  rows: CliProjectTableRowView[];
  groups?: CliProjectTableGroup[];
}

export interface CliTodoItem {
  id: string;
  scope: "personal" | "workspace";
  workspaceId?: string;
  title: string;
  notes?: string;
  status: "open" | "done";
  myDayDate?: string;
  starred: boolean;
  dueAt?: string;
  remindAt?: string;
  repeatRule: string;
  urgent: boolean;
  important: boolean;
  linkedBotId?: string;
  linkedTaskId?: string;
  timerId?: string;
}

export interface CliQuadrantItem {
  quadrant: "q1_do_now" | "q2_schedule" | "q3_delegated" | "q4_later";
  itemType: "todo" | "action" | "task";
  id: string;
  title: string;
  scope: "personal" | "workspace";
  workspaceId?: string;
}

export type CliTodosResponseData =
  | {
      view: "all";
      todos: CliTodoItem[];
    }
  | {
      view: "my-day";
      date: string;
      scope: CliTodoScopeFilter;
      workspaceId?: string;
      open: CliTodoItem[];
      completed: CliTodoItem[];
      suggestions: CliTodoItem[];
      counts: { open: number; completed: number; suggestions: number };
    }
  | {
      view: "quadrant";
      scope: CliTodoScopeFilter;
      workspaceId?: string;
      q1_do_now: CliQuadrantItem[];
      q2_schedule: CliQuadrantItem[];
      q3_delegated: CliQuadrantItem[];
      q4_later: CliQuadrantItem[];
      counts: {
        q1_do_now: number;
        q2_schedule: number;
        q3_delegated: number;
        q4_later: number;
        total: number;
      };
    };

export interface CliReminderItem {
  id: string;
  scope: "personal" | "workspace";
  workspaceId?: string;
  kind: "notify_user" | "wake_bot";
  title: string;
  message: string;
  targetBotId?: string;
  fireAt: string;
  repeatRule: string;
  status: string;
  urgent?: boolean;
  lastFiredAt?: string;
  lastError?: string;
}

export interface CliRemindersResponseData {
  timers: CliReminderItem[];
}

export interface CliQuietHoursConfig {
  enabled: boolean;
  startHour: number;
  endHour: number;
  timezoneOffsetMinutes: number;
}

export interface CliScoutGateStats {
  max: number;
  running: number;
  queued: number;
  free: number;
}

export interface CliScoutProviderProbe {
  ok: boolean;
  status?: number;
  latencyMs: number;
  modelIds?: string[];
  error?: string;
}

export interface CliScoutProviderSummary {
  name: string;
  baseUrl: string;
  defaultModel: string;
  models: Array<{ id: string; description?: string }>;
  maxConcurrency?: number;
  localOnly: boolean;
  promptCache?: string;
  apiKeyConfigured: boolean;
  apiKeyPreview?: string;
  probe?: CliScoutProviderProbe;
}

export interface CliScoutLeaseSummary {
  leaseId: string;
  laneId: string;
  ownerBotId: string;
  workspaceId: string;
  provider: string;
  model: string;
  state: "busy" | "held_idle";
  lastPrompt: number;
  maxTokens: number;
  contextStatus: "ok" | "warn" | "over";
  taskCount: number;
}

export interface CliScoutBatchSummary {
  batchId: string;
  ownerBotId: string;
  workspaceId: string;
  status: "running" | "completed" | "cancelled";
  done: number;
  total: number;
  detached: boolean;
}

export interface CliScoutStatusResponseData {
  scout: {
    enabled: boolean;
    defaultProvider?: string;
    maxConcurrency: number;
    maxSessions: number;
    idleTtlSeconds: number;
    defaultWaitMs: number;
    maxBatchTasks: number;
    allowRemoteWorkspaceIds: string[];
    providers: CliScoutProviderSummary[];
  };
  status: {
    enabled: boolean;
    configured: boolean;
    defaultProvider?: string;
    providers: CliScoutProviderSummary[];
    gates: {
      global: CliScoutGateStats;
      providers: Record<string, CliScoutGateStats>;
    };
    leases: CliScoutLeaseSummary[];
    batches: CliScoutBatchSummary[];
  };
}

export interface CliApiConnectionOptions {
  dirOverride?: string;
  urlOverride?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

export type CliApiCallResult<T> =
  | { ok: true; data: T; requestId: string }
  | { ok: false; status?: number; error: string };

const ACTION_CATEGORIES = new Set<string>(["decision", "review", "notice"]);
const ACTION_STATUSES = new Set<string>(["unread", "read", "snoozed", "archived", "all"]);
const TODO_VIEWS = new Set<string>(["my-day", "quadrant", "all"]);
const TODO_SCOPES = new Set<string>(["all", "personal", "workspace"]);
const REMINDER_SCOPES = new Set<string>(["personal", "workspace"]);
const REMINDER_STATUSES = new Set<string>([
  "scheduled",
  "firing",
  "completed",
  "cancelled",
  "expired",
  "failed",
]);

export function isValidActionCategory(v: string): v is CliActionCategory {
  return ACTION_CATEGORIES.has(v);
}

export function isValidActionStatus(v: string): v is CliActionStatusFilter {
  return ACTION_STATUSES.has(v);
}

export function isValidTodoView(v: string): v is CliTodoView {
  return TODO_VIEWS.has(v);
}

export function isValidTodoScope(v: string): v is CliTodoScopeFilter {
  return TODO_SCOPES.has(v);
}

export function isValidReminderScope(v: string): v is CliReminderScopeFilter {
  return REMINDER_SCOPES.has(v);
}

export function isValidReminderStatus(v: string): v is CliReminderStatusFilter {
  return REMINDER_STATUSES.has(v);
}

export function parseHourFlag(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const num = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(num) || num < 0 || num > 23) return null;
  return num;
}

async function callHubApi<T>(
  pathWithQuery: string,
  opts: CliApiConnectionOptions & { method?: "GET" | "PUT"; body?: unknown } = {},
): Promise<CliApiCallResult<T>> {
  const env = opts.env ?? process.env;
  const dirInfo = resolveHubDirInfo(opts.dirOverride, env);
  const baseUrl = resolveHubUrl(opts.urlOverride, env);
  const token = readApiToken(dirInfo.hubDir, env);

  try {
    const res = await fetchWithTimeout(`${baseUrl}${pathWithQuery}`, {
      method: opts.method ?? "GET",
      token,
      body: opts.body,
      timeoutMs: opts.timeoutMs ?? 2500,
      fetchImpl: opts.fetchImpl,
    });
    const envRes = parseApiEnvelope<T>(res.status, res.body);
    if (envRes.kind === "api_error") {
      return { ok: false, status: res.status, error: envRes.formatted };
    }
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        status: res.status,
        error: `鉴权失败 (HTTP ${res.status})：请确认 api-token 或环境变量 HUB_BOT_API_TOKEN 正确`,
      };
    }
    if (envRes.kind === "invalid") {
      return {
        ok: false,
        status: res.status,
        error: res.status !== 200 ? `HTTP ${res.status}: ${res.body.slice(0, 200)}` : envRes.reason,
      };
    }
    return { ok: true, data: envRes.data, requestId: envRes.requestId };
  } catch (err) {
    return {
      ok: false,
      error: `无法连接 Hub (${baseUrl}): ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function formatShortTs(iso: string | undefined): string {
  if (!iso) return "-";
  return iso.length >= 16 ? iso.slice(0, 16).replace("T", " ") : iso;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatTimezoneOffset(offsetMinutes: number): string {
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  const hours = Math.floor(abs / 60);
  const mins = abs % 60;
  return mins > 0 ? `UTC${sign}${hours}:${pad2(mins)}` : `UTC${sign}${hours}`;
}

// ── 1. hub-bot actions ──────────────────────────────────────────────────────

export async function queryHubActions(
  opts: CliApiConnectionOptions & {
    workspaceId?: string;
    category?: CliActionCategory;
    status?: CliActionStatusFilter;
  } = {},
): Promise<CliApiCallResult<CliActionsResponseData>> {
  const params = new URLSearchParams();
  if (opts.workspaceId) params.set("workspaceId", opts.workspaceId);
  if (opts.category) params.set("category", opts.category);
  if (opts.status) params.set("status", opts.status);
  const qs = params.toString();
  return await callHubApi<CliActionsResponseData>(`/api/actions${qs ? `?${qs}` : ""}`, opts);
}

export function formatActionsReport(data: CliActionsResponseData): string {
  const c = data.counts;
  const lines: string[] = [];
  lines.push(`📬 待我处理 Action Queue (项目: ${data.workspaceId})`);
  lines.push("────────────────────────────────────────────────────────");
  lines.push(
    `统计: 活跃:${c.all} | 未读:${c.unread} | 待拍板:${c.decision} | 待审阅:${c.review} | 知会:${c.notice} | 稍后:${c.snoozed ?? 0} | 归档:${c.archived} | 星标:${c.starred}`,
  );
  lines.push("");

  if (data.items.length === 0) {
    lines.push("  (暂无符合条件的待处理事项)");
    return lines.join("\n");
  }

  const catLabels: Record<CliActionCategory, string> = {
    decision: "待拍板",
    review: "待审阅",
    notice: "知会",
  };

  for (const item of data.items) {
    const unreadDot = item.status === "unread" ? "●" : item.status === "archived" ? "✓" : "○";
    const star = item.starred ? " ★" : "";
    const snoozeTip = item.snoozedUntil ? ` [稍后至 ${formatShortTs(item.snoozedUntil)}]` : "";
    const replyTip = item.replies && item.replies.length > 0 ? ` · 回复:${item.replies.length}` : "";
    lines.push(
      `  ${unreadDot} [${catLabels[item.category] ?? item.category}] ${item.subject}${star}${snoozeTip}`,
    );
    lines.push(
      `    ID: ${item.id} · 来自: ${item.fromBotName} · 状态: ${item.status} · 更新: ${formatShortTs(item.updatedAt)}${replyTip}`,
    );
  }

  return lines.join("\n");
}

// ── 2. hub-bot todos ────────────────────────────────────────────────────────

export async function queryHubTodos(
  opts: CliApiConnectionOptions & {
    view?: CliTodoView;
    scope?: CliTodoScopeFilter;
    workspaceId?: string;
  } = {},
): Promise<CliApiCallResult<CliTodosResponseData>> {
  const params = new URLSearchParams();
  if (opts.view) params.set("view", opts.view);
  if (opts.scope) params.set("scope", opts.scope);
  if (opts.workspaceId) params.set("workspaceId", opts.workspaceId);
  const qs = params.toString();
  return await callHubApi<CliTodosResponseData>(`/api/todos${qs ? `?${qs}` : ""}`, opts);
}

function formatTodoLine(item: CliTodoItem): string {
  const check = item.status === "done" ? "✓" : "○";
  const scopeTag = item.scope === "personal" ? "[个人]" : `[项目:${item.workspaceId ?? "-"}]`;
  const star = item.starred ? " ★" : "";
  const flags: string[] = [];
  if (item.urgent) flags.push("紧急");
  if (item.important) flags.push("重要");
  if (item.myDayDate) flags.push(`我的一天:${item.myDayDate}`);
  if (item.remindAt) flags.push(`提醒:${formatShortTs(item.remindAt)}`);
  const flagText = flags.length > 0 ? ` (${flags.join(" · ")})` : "";
  return `  ${check} ${scopeTag} ${item.title}${star}${flagText} [${item.id}]`;
}

export function formatTodosReport(data: CliTodosResponseData): string {
  const lines: string[] = [];

  if (data.view === "my-day") {
    lines.push(`☀️ 我的一天 (${data.date}) [scope=${data.scope}]`);
    lines.push("────────────────────────────────────────────────────────");
    lines.push(
      `统计: 今日待办:${data.counts.open} | 已完成:${data.counts.completed} | 昨日建议:${data.counts.suggestions}`,
    );
    lines.push("");
    lines.push(`今日待办 (${data.open.length}):`);
    if (data.open.length === 0) {
      lines.push("  (暂无今日待办)");
    } else {
      for (const item of data.open) lines.push(formatTodoLine(item));
    }
    if (data.completed.length > 0) {
      lines.push("");
      lines.push(`今日已完成 (${data.completed.length}):`);
      for (const item of data.completed) lines.push(formatTodoLine(item));
    }
    if (data.suggestions.length > 0) {
      lines.push("");
      lines.push(`昨日未完成建议 (${data.suggestions.length}):`);
      for (const item of data.suggestions) lines.push(formatTodoLine(item));
    }
    return lines.join("\n");
  }

  if (data.view === "quadrant") {
    lines.push(`🧭 自动四象限 [scope=${data.scope}] (共 ${data.counts.total} 项)`);
    lines.push("────────────────────────────────────────────────────────");
    const typeLabels: Record<CliQuadrantItem["itemType"], string> = {
      todo: "待办",
      action: "待处理",
      task: "AI任务",
    };
    const renderSection = (title: string, items: CliQuadrantItem[]) => {
      lines.push(`${title} (${items.length}):`);
      if (items.length === 0) {
        lines.push("  (空)");
        return;
      }
      for (const item of items) {
        const scopeTag = item.scope === "personal" ? "个人" : item.workspaceId ?? "项目";
        lines.push(`  • [${typeLabels[item.itemType] ?? item.itemType}·${scopeTag}] ${item.title} (${item.id})`);
      }
    };
    renderSection("Q1 重要且紧急", data.q1_do_now);
    lines.push("");
    renderSection("Q2 重要不紧急", data.q2_schedule);
    lines.push("");
    renderSection("Q3 已委派给 AI", data.q3_delegated);
    lines.push("");
    renderSection("Q4 稍后处理", data.q4_later);
    return lines.join("\n");
  }

  lines.push(`📝 本地轻清单 (${data.todos.length})`);
  lines.push("────────────────────────────────────────────────────────");
  if (data.todos.length === 0) {
    lines.push("  (暂无待办事项)");
    return lines.join("\n");
  }
  for (const item of data.todos) {
    lines.push(formatTodoLine(item));
  }
  return lines.join("\n");
}

// ── 3. hub-bot reminders ────────────────────────────────────────────────────

export async function queryHubReminders(
  opts: CliApiConnectionOptions & {
    workspaceId?: string;
    scope?: CliReminderScopeFilter;
    status?: CliReminderStatusFilter;
  } = {},
): Promise<CliApiCallResult<CliRemindersResponseData>> {
  const params = new URLSearchParams();
  if (opts.workspaceId) params.set("workspaceId", opts.workspaceId);
  if (opts.scope) params.set("scope", opts.scope);
  if (opts.status) params.set("status", opts.status);
  const qs = params.toString();
  return await callHubApi<CliRemindersResponseData>(`/api/timers${qs ? `?${qs}` : ""}`, opts);
}

export function formatRemindersReport(data: CliRemindersResponseData): string {
  const lines: string[] = [];
  lines.push(`⏰ 定时提醒与唤醒任务 (${data.timers.length})`);
  lines.push("────────────────────────────────────────────────────────");
  if (data.timers.length === 0) {
    lines.push("  (暂无定时任务)");
    return lines.join("\n");
  }
  for (const timer of data.timers) {
    const kindLabel = timer.kind === "wake_bot" ? "唤醒Bot" : "微信提醒";
    const urgentBadge = timer.urgent ? " 🚨紧急" : "";
    const scopeTag = timer.scope === "personal" ? "个人" : timer.workspaceId ?? "项目";
    const targetTip = timer.targetBotId ? ` · 目标Bot:${timer.targetBotId}` : "";
    lines.push(`  • [${kindLabel}·${scopeTag}] ${timer.title}${urgentBadge} (${timer.status})`);
    lines.push(
      `    ID: ${timer.id} · 触发: ${formatShortTs(timer.fireAt)} · 重复: ${timer.repeatRule}${targetTip}`,
    );
  }
  return lines.join("\n");
}

// ── 4. hub-bot quiet-hours ──────────────────────────────────────────────────

export async function queryOrUpdateQuietHours(
  opts: CliApiConnectionOptions & {
    enable?: boolean;
    disable?: boolean;
    startHour?: number;
    endHour?: number;
  } = {},
): Promise<
  | { ok: true; updated: boolean; quietHours: CliQuietHoursConfig; requestId: string }
  | { ok: false; status?: number; error: string }
> {
  const hasMutation =
    Boolean(opts.enable) ||
    Boolean(opts.disable) ||
    opts.startHour !== undefined ||
    opts.endHour !== undefined;

  const currentRes = await callHubApi<{ quietHours: CliQuietHoursConfig }>(
    "/api/settings/quiet-hours",
    opts,
  );
  if (!currentRes.ok) {
    return currentRes;
  }

  if (!hasMutation) {
    return {
      ok: true,
      updated: false,
      quietHours: currentRes.data.quietHours,
      requestId: currentRes.requestId,
    };
  }

  const cur = currentRes.data.quietHours;
  const nextBody: CliQuietHoursConfig = {
    enabled: opts.enable ? true : opts.disable ? false : cur.enabled,
    startHour: opts.startHour ?? cur.startHour,
    endHour: opts.endHour ?? cur.endHour,
    timezoneOffsetMinutes: cur.timezoneOffsetMinutes,
  };

  const putRes = await callHubApi<{ quietHours: CliQuietHoursConfig }>(
    "/api/settings/quiet-hours",
    {
      ...opts,
      method: "PUT",
      body: nextBody,
    },
  );
  if (!putRes.ok) {
    return putRes;
  }

  return {
    ok: true,
    updated: true,
    quietHours: putRes.data.quietHours,
    requestId: putRes.requestId,
  };
}

export function formatQuietHoursReport(config: CliQuietHoursConfig, updated = false): string {
  const statusText = config.enabled ? "🌙 已开启" : "☀️ 已关闭";
  const overnightTag = config.startHour > config.endHour ? " (跨午夜)" : "";
  const lines = [
    `🔕 夜间免打扰配置${updated ? " (已更新)" : ""}`,
    "────────────────────────────────────────────────────────",
    `当前状态:  ${statusText}`,
    `免打扰时段: ${pad2(config.startHour)}:00 ~ ${pad2(config.endHour)}:00${overnightTag}`,
    `时区偏移:  ${formatTimezoneOffset(config.timezoneOffsetMinutes)} (${config.timezoneOffsetMinutes}m)`,
  ];
  return lines.join("\n");
}

// ── 5. hub-bot scout ────────────────────────────────────────────────────────

export async function queryHubScout(
  opts: CliApiConnectionOptions & { probe?: boolean } = {},
): Promise<CliApiCallResult<CliScoutStatusResponseData>> {
  const qs = opts.probe ? "?probe=true" : "";
  return await callHubApi<CliScoutStatusResponseData>(`/api/settings/scout${qs}`, opts);
}

export function formatScoutReport(data: CliScoutStatusResponseData): string {
  const { scout, status } = data;
  const lines: string[] = [];
  const stateBadge = status.configured
    ? "● 已启用"
    : scout.enabled
      ? "○ 已开启但未配置 Provider"
      : "○ 未启用";
  lines.push(`🔎 并发代码快筛引擎 (hub-scout) — ${stateBadge}`);
  lines.push("────────────────────────────────────────────────────────");
  lines.push(
    `默认网关:  ${scout.defaultProvider || "(未设置)"} · 全局并发上限:${scout.maxConcurrency} · 热会话上限:${scout.maxSessions} · 默认快等:${scout.defaultWaitMs}ms`,
  );
  const g = status.gates.global;
  lines.push(`全局槽位:  running=${g.running} / free=${g.free} / queued=${g.queued} (max=${g.max})`);
  if (scout.allowRemoteWorkspaceIds.length > 0) {
    lines.push(`公网白名单: ${scout.allowRemoteWorkspaceIds.join(", ")}`);
  }

  lines.push("");
  lines.push(`Providers (${status.providers.length}):`);
  if (status.providers.length === 0) {
    lines.push("  (暂无已配置 Provider，可通过 PUT /api/settings/scout 配置)");
  } else {
    for (const p of status.providers) {
      const localBadge = p.localOnly ? "本地/局域网" : "公网远程";
      const keyBadge = p.apiKeyConfigured ? `密钥:${p.apiKeyPreview || "已配置"}` : "无密钥";
      const gate = status.gates.providers[p.name];
      const gateTip = gate ? ` · 槽位:${gate.running}/${gate.max}(排队${gate.queued})` : "";
      const probeTip = p.probe
        ? p.probe.ok
          ? ` · 探活:✓ ${p.probe.latencyMs}ms`
          : ` · 探活:✗ ${p.probe.error || "失败"}`
        : "";
      lines.push(`  • ${p.name} [${localBadge}] (${p.baseUrl}) — 默认模型:${p.defaultModel}`);
      lines.push(`    ${keyBadge} · 模型数:${p.models.length}${gateTip}${probeTip}`);
    }
  }

  lines.push("");
  lines.push(`活跃热会话租约 (${status.leases.length}):`);
  if (status.leases.length === 0) {
    lines.push("  (暂无热会话租约)");
  } else {
    for (const l of status.leases) {
      lines.push(
        `  • ${l.leaseId} [${l.laneId}] (${l.state}) — ${l.provider}/${l.model} · Bot:${l.ownerBotId} · 上下文:${l.lastPrompt}/${l.maxTokens} (${l.contextStatus}) · 任务:${l.taskCount}`,
      );
    }
  }

  lines.push("");
  lines.push(`最近快筛批次 (${status.batches.length}):`);
  if (status.batches.length === 0) {
    lines.push("  (暂无批次记录)");
  } else {
    for (const b of status.batches.slice(0, 10)) {
      lines.push(
        `  • ${b.batchId} (${b.status}) — 进度:${b.done}/${b.total} · Bot:${b.ownerBotId} · 项目:${b.workspaceId}${b.detached ? " · 后台" : ""}`,
      );
    }
  }

  return lines.join("\n");
}

// ── 6. hub-bot announcements ────────────────────────────────────────────────

export async function queryHubAnnouncements(
  opts: CliApiConnectionOptions & { workspaceId?: string } = {},
): Promise<CliApiCallResult<CliAnnouncementsResponseData>> {
  const wsId = opts.workspaceId?.trim() || "ws-default";
  return await callHubApi<CliAnnouncementsResponseData>(
    `/api/workspaces/${encodeURIComponent(wsId)}/announcements`,
    opts,
  );
}

export function formatAnnouncementsReport(data: CliAnnouncementsResponseData): string {
  const lines: string[] = [];
  const pinnedCount = data.announcements.filter((a) => a.pinnedForNewBots).length;
  lines.push(`📢 项目全局公告邮箱 (项目: ${data.workspaceId})`);
  lines.push("────────────────────────────────────────────────────────");
  lines.push(`统计: 共 ${data.announcements.length} 条活跃公告 | 常驻新人信: ${pinnedCount}/5`);
  lines.push("");

  if (data.announcements.length === 0) {
    lines.push("  (该项目暂无活跃全局公告)");
    return lines.join("\n");
  }

  for (const item of data.announcements) {
    const pinBadge = item.pinnedForNewBots ? "📌常驻新人" : "📣广播";
    const readCount = Object.keys(item.readBy ?? {}).length;
    const expTip = item.expiresAt ? ` · 过期:${formatShortTs(item.expiresAt)}` : "";
    lines.push(`  • [${pinBadge}] ${item.title} (${item.key} · v${item.version})`);
    lines.push(
      `    发布人: ${item.createdByName} · 更新: ${formatShortTs(item.updatedAt)} · 已读Bot:${readCount}${expTip}`,
    );
    if (item.blackboardRefs && item.blackboardRefs.length > 0) {
      lines.push(`    黑板指针: ${item.blackboardRefs.join(", ")}`);
    }
    const preview = item.body.replace(/\s+/g, " ").trim();
    lines.push(`    摘要: ${preview.length > 100 ? `${preview.slice(0, 100)}…` : preview}`);
  }

  return lines.join("\n");
}

// ── 7. hub-bot tables ───────────────────────────────────────────────────────

export async function queryHubTables(
  opts: CliApiConnectionOptions & { workspaceId?: string } = {},
): Promise<CliApiCallResult<CliTablesListResponseData>> {
  const wsId = opts.workspaceId?.trim() || "ws-default";
  return await callHubApi<CliTablesListResponseData>(
    `/api/workspaces/${encodeURIComponent(wsId)}/tables`,
    opts,
  );
}

export async function queryHubTableRows(
  opts: CliApiConnectionOptions & {
    workspaceId?: string;
    tableId: string;
    groupBy?: string;
  },
): Promise<CliApiCallResult<CliTableRowsResponseData>> {
  const wsId = opts.workspaceId?.trim() || "ws-default";
  const params = new URLSearchParams();
  if (opts.groupBy?.trim()) params.set("groupBy", opts.groupBy.trim());
  const qs = params.toString();
  return await callHubApi<CliTableRowsResponseData>(
    `/api/workspaces/${encodeURIComponent(wsId)}/tables/${encodeURIComponent(opts.tableId.trim())}/rows${qs ? `?${qs}` : ""}`,
    opts,
  );
}

export function formatTablesListReport(data: CliTablesListResponseData): string {
  const lines: string[] = [];
  lines.push(`📊 项目多维表格列表 (项目: ${data.workspaceId})`);
  lines.push("────────────────────────────────────────────────────────");
  lines.push(`共 ${data.tables.length} 张表 (上限 5 张)`);
  lines.push("");

  if (data.tables.length === 0) {
    lines.push("  (该项目暂无多维表格)");
    return lines.join("\n");
  }

  for (const item of data.tables) {
    const t = item.table;
    const sc = item.statusCounts;
    const gbTip = t.defaultGroupBy ? ` · 默认分组:${t.defaultGroupBy}` : "";
    lines.push(`  • ${t.name} [${t.id}] (前缀:${t.codePrefix} · v${t.schemaVersion} · ${t.columns.length}列 · ${item.rowCount}行${gbTip})`);
    lines.push(
      `    状态统计: 待排期:${sc.todo} | 进行中:${sc.active} | 待验收:${sc.review} | 已完成:${sc.done}`,
    );
    if (t.description) {
      lines.push(`    简介: ${t.description}`);
    }
  }
  return lines.join("\n");
}

function formatTableRowLine(row: CliProjectTableRowView): string {
  const ownerTip = row.ownerName ? ` · 负责:${row.ownerName}` : "";
  const tasks = row.linkedTasksSummary;
  const taskTip =
    tasks && tasks.total > 0
      ? ` · 任务:${tasks.completed}/${tasks.total}(进行:${tasks.inProgress}/待审:${tasks.review}/阻塞:${tasks.blocked})`
      : "";
  const cellPairs = Object.entries(row.cells ?? {}).map(([k, v]) =>
    Array.isArray(v) ? `${k}=[${v.join(",")}]` : `${k}=${String(v)}`,
  );
  const cellTip = cellPairs.length > 0 ? ` · ${cellPairs.join(" · ")}` : "";
  return `  • [${row.code}] (${row.statusLabel}) ${row.title}${ownerTip}${taskTip}${cellTip}`;
}

export function formatTableRowsReport(data: CliTableRowsResponseData): string {
  const lines: string[] = [];
  lines.push(`📋 ${data.table.name} [${data.table.id}] (项目: ${data.workspaceId} · 共 ${data.rows.length} 行)`);
  lines.push("────────────────────────────────────────────────────────");

  if (data.groups && data.groups.length > 0) {
    for (const grp of data.groups) {
      lines.push(`[${grp.label}] (${grp.count})`);
      if (grp.rows.length === 0) {
        lines.push("  (空)");
      } else {
        for (const row of grp.rows) {
          lines.push(formatTableRowLine(row));
        }
      }
      lines.push("");
    }
    return lines.join("\n").trimEnd();
  }

  if (data.rows.length === 0) {
    lines.push("  (暂无行数据)");
    return lines.join("\n");
  }

  for (const row of data.rows) {
    lines.push(formatTableRowLine(row));
  }
  return lines.join("\n");
}
