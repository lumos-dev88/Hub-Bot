/**
 * Hub-Bot — "My Day" & Auto-Quadrant Local Todos Store
 *
 * Physical split-file privacy isolation:
 *   - `scope: "personal"`  -> `<HUB_DIR>/state/todos/personal.json` (0600 atomic write; `workspaceId` ALWAYS omitted)
 *   - `scope: "workspace"` -> `<HUB_DIR>/state/todos/ws-<workspaceId>.json` (0600 atomic write; `workspaceId` required)
 *
 * Hard RBAC & privacy guardrails:
 *   - L2/L3 (`lead` / `worker`) MCP callers are strictly forbidden (403 FORBIDDEN) from reading or writing `scope: "personal"`
 *   - Default list for L2/L3 NEVER touches `personal.json` or other workspaces
 *   - `view=quadrant` with `scope="personal"` NEVER mixes workspace ActionItems or SwarmTasks
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AppError } from "../core/http.js";
import { createLogger } from "../core/logger.js";
import type {
  ActionItemRecord,
  BotRoleTier,
  QuadrantAggregatedItem,
  ScheduledTimerRecord,
  SwarmTaskRecord,
  TimerRepeatRule,
  TodoItemRecord,
  TodoScope,
  TodoSource,
  TodoStatus,
  TodoStep,
} from "./types.js";

const VALID_WORKSPACE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const VALID_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const VALID_SCOPES = new Set<TodoScope>(["personal", "workspace"]);
const VALID_STATUSES = new Set<TodoStatus>(["open", "done"]);
const VALID_SOURCES = new Set<TodoSource>(["desktop", "wechat", "bot", "system"]);
const VALID_REPEAT_RULES = new Set<TimerRepeatRule>(["none", "daily", "weekdays", "weekly"]);

const todosLogger = createLogger({ module: "todos" });

function ensureDir(dir: string, mode = 0o700): void {
  fs.mkdirSync(dir, { recursive: true, mode });
}

function writeJsonAtomic(filePath: string, data: unknown, mode = 0o600): void {
  ensureDir(path.dirname(filePath), 0o700);
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf-8", mode });
  try {
    fs.chmodSync(tmp, mode);
  } catch {
    // best-effort on non-POSIX
  }
  fs.renameSync(tmp, filePath);
}

function readJsonSafe<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf-8")) as T;
  } catch {
    return fallback;
  }
}

export function formatUtcDateYmd(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export interface TodoCallerContext {
  botId: string;
  tier: BotRoleTier | "human";
  workspaceId?: string;
}

export interface TodoStepInput {
  id?: string;
  title: string;
  done?: boolean;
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

export interface ListTodosFilter {
  scope?: TodoScope | "all";
  workspaceId?: string;
  status?: TodoStatus;
  starred?: boolean;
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

export interface TodoEventPayload {
  scope: TodoScope;
  workspaceId?: string;
  todoId?: string;
  reason: "created" | "updated" | "deleted";
}

export interface TodoStoreOptions {
  hubDir: string;
  now?: () => Date;
  hasWorkspace?: (workspaceId: string) => boolean;
  listWorkspaceIds?: () => string[];
  getDefaultWorkspaceId?: () => string;
  getWorkspaceActions?: (workspaceId: string) => ActionItemRecord[];
  getWorkspaceTasks?: (workspaceId: string) => SwarmTaskRecord[];
  createLinkedTimer?: (
    todo: TodoItemRecord,
    caller: TodoCallerContext,
  ) => ScheduledTimerRecord;
  cancelLinkedTimer?: (timerId: string) => void;
  onEvent?: (ev: TodoEventPayload) => void;
}

export class TodoStore {
  readonly hubDir: string;
  readonly todosDir: string;
  private readonly nowFn: () => Date;
  private readonly hasWorkspaceFn?: (workspaceId: string) => boolean;
  private readonly listWorkspaceIdsFn?: () => string[];
  private readonly getDefaultWorkspaceIdFn?: () => string;
  private readonly getWorkspaceActionsFn?: (workspaceId: string) => ActionItemRecord[];
  private readonly getWorkspaceTasksFn?: (workspaceId: string) => SwarmTaskRecord[];
  private readonly createLinkedTimerFn?: (
    todo: TodoItemRecord,
    caller: TodoCallerContext,
  ) => ScheduledTimerRecord;
  private readonly cancelLinkedTimerFn?: (timerId: string) => void;
  private readonly onEventFn?: (ev: TodoEventPayload) => void;

  constructor(opts: TodoStoreOptions) {
    this.hubDir = opts.hubDir;
    this.todosDir = path.join(this.hubDir, "state", "todos");
    this.nowFn = opts.now ?? (() => new Date());
    this.hasWorkspaceFn = opts.hasWorkspace;
    this.listWorkspaceIdsFn = opts.listWorkspaceIds;
    this.getDefaultWorkspaceIdFn = opts.getDefaultWorkspaceId;
    this.getWorkspaceActionsFn = opts.getWorkspaceActions;
    this.getWorkspaceTasksFn = opts.getWorkspaceTasks;
    this.createLinkedTimerFn = opts.createLinkedTimer;
    this.cancelLinkedTimerFn = opts.cancelLinkedTimer;
    this.onEventFn = opts.onEvent;
  }

  // ── Physical Split-File Paths ─────────────────────────────────────────────

  personalFile(): string {
    return path.join(this.todosDir, "personal.json");
  }

  workspaceFile(workspaceId: string): string {
    const cleanWs = workspaceId.trim();
    if (!VALID_WORKSPACE_ID_RE.test(cleanWs)) {
      throw AppError.badRequest(`非法的项目 ID: ${workspaceId}`, "VALIDATION_ERROR", { field: "workspaceId" });
    }
    return path.join(this.todosDir, `ws-${cleanWs}.json`);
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
    try {
      if (fs.existsSync(this.todosDir)) {
        for (const entry of fs.readdirSync(this.todosDir)) {
          if (entry.startsWith("ws-") && entry.endsWith(".json")) {
            const wsId = entry.slice(3, -5);
            if (VALID_WORKSPACE_ID_RE.test(wsId)) set.add(wsId);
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

  // ── Normalization & Atomic File IO ────────────────────────────────────────

  private normalizeSteps(raw: unknown): TodoStep[] {
    if (!Array.isArray(raw)) return [];
    const out: TodoStep[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const s = item as Partial<TodoStep>;
      const title = typeof s.title === "string" ? s.title.trim() : "";
      if (!title) continue;
      const id =
        typeof s.id === "string" && s.id.trim()
          ? s.id.trim()
          : `step-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
      out.push({ id, title, done: Boolean(s.done) });
    }
    return out;
  }

  private loadFile(filePath: string, expectedScope: TodoScope, forcedWorkspaceId?: string): TodoItemRecord[] {
    const raw = readJsonSafe<unknown>(filePath, []);
    if (!Array.isArray(raw)) return [];
    const out: TodoItemRecord[] = [];
    for (const entry of raw) {
      if (!entry || typeof entry !== "object") continue;
      const r = entry as Partial<TodoItemRecord>;
      const id = typeof r.id === "string" ? r.id.trim() : "";
      const title = typeof r.title === "string" ? r.title.trim() : "";
      if (!id || !title) continue;
      const status: TodoStatus = VALID_STATUSES.has(r.status as TodoStatus) ? (r.status as TodoStatus) : "open";
      const source: TodoSource = VALID_SOURCES.has(r.source as TodoSource) ? (r.source as TodoSource) : "desktop";
      const repeatRule: TimerRepeatRule = VALID_REPEAT_RULES.has(r.repeatRule as TimerRepeatRule)
        ? (r.repeatRule as TimerRepeatRule)
        : "none";
      const rec: TodoItemRecord = {
        id,
        scope: expectedScope,
        ...(expectedScope === "workspace" && forcedWorkspaceId ? { workspaceId: forcedWorkspaceId } : {}),
        title,
        ...(typeof r.notes === "string" && r.notes.trim() ? { notes: r.notes.trim() } : {}),
        steps: this.normalizeSteps(r.steps),
        status,
        ...(typeof r.myDayDate === "string" && VALID_DATE_RE.test(r.myDayDate.trim())
          ? { myDayDate: r.myDayDate.trim() }
          : {}),
        starred: Boolean(r.starred),
        ...(typeof r.dueAt === "string" && Number.isFinite(Date.parse(r.dueAt))
          ? { dueAt: new Date(Date.parse(r.dueAt)).toISOString() }
          : {}),
        ...(typeof r.remindAt === "string" && Number.isFinite(Date.parse(r.remindAt))
          ? { remindAt: new Date(Date.parse(r.remindAt)).toISOString() }
          : {}),
        repeatRule,
        urgent: Boolean(r.urgent),
        important: Boolean(r.important),
        source,
        ...(typeof r.linkedBotId === "string" && r.linkedBotId.trim() ? { linkedBotId: r.linkedBotId.trim() } : {}),
        ...(typeof r.linkedTaskId === "string" && r.linkedTaskId.trim() ? { linkedTaskId: r.linkedTaskId.trim() } : {}),
        ...(typeof r.timerId === "string" && r.timerId.trim() ? { timerId: r.timerId.trim() } : {}),
        createdAt: typeof r.createdAt === "string" && r.createdAt.trim() ? r.createdAt.trim() : this.nowFn().toISOString(),
        updatedAt: typeof r.updatedAt === "string" && r.updatedAt.trim() ? r.updatedAt.trim() : this.nowFn().toISOString(),
        ...(typeof r.completedAt === "string" && r.completedAt.trim() ? { completedAt: r.completedAt.trim() } : {}),
      };
      out.push(rec);
    }
    return out;
  }

  private loadPersonal(): TodoItemRecord[] {
    return this.loadFile(this.personalFile(), "personal");
  }

  private savePersonal(items: TodoItemRecord[]): void {
    // Enforce privacy invariant: personal items never carry workspaceId
    const sanitized = items.map((item) => {
      const copy: TodoItemRecord = { ...item, scope: "personal" };
      delete copy.workspaceId;
      return copy;
    });
    writeJsonAtomic(this.personalFile(), sanitized, 0o600);
  }

  private loadWorkspace(workspaceId: string): TodoItemRecord[] {
    return this.loadFile(this.workspaceFile(workspaceId), "workspace", workspaceId);
  }

  private saveWorkspace(workspaceId: string, items: TodoItemRecord[]): void {
    const sanitized = items.map((item) => ({ ...item, scope: "workspace" as const, workspaceId }));
    writeJsonAtomic(this.workspaceFile(workspaceId), sanitized, 0o600);
  }

  // ── RBAC & Validation Helpers ─────────────────────────────────────────────

  private assertNotLowerTierPersonal(scope: TodoScope | "all" | undefined, caller: TodoCallerContext): void {
    if (scope === "personal" && (caller.tier === "lead" || caller.tier === "worker")) {
      throw AppError.forbidden("仅 L1 领导人或人类用户可读写 personal 个人清单");
    }
  }

  private validateOptionalIso(value: string | undefined, field: string): string | undefined {
    if (value === undefined) return undefined;
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms)) {
      throw AppError.badRequest(`字段 ${field} 必须是合法的 ISO 8601 时间字符串`, "VALIDATION_ERROR", { field });
    }
    return new Date(ms).toISOString();
  }

  private validateOptionalYmd(value: string | undefined, field: string): string | undefined {
    if (value === undefined) return undefined;
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (!VALID_DATE_RE.test(trimmed)) {
      throw AppError.badRequest(`字段 ${field} 必须是 YYYY-MM-DD 日期格式`, "VALIDATION_ERROR", { field });
    }
    return trimmed;
  }

  private locateTodo(
    todoId: string,
    caller: TodoCallerContext,
    scopeHint?: TodoScope,
    workspaceHint?: string,
  ): { scope: TodoScope; workspaceId?: string; items: TodoItemRecord[]; index: number } {
    const cleanId = todoId.trim();
    if (!cleanId) {
      throw AppError.notFound("TODO_NOT_FOUND", `待办事项不存在: ${todoId}`);
    }

    // 1. Check personal.json first (if scopeHint allows)
    if (!scopeHint || scopeHint === "personal") {
      const personalItems = this.loadPersonal();
      const idx = personalItems.findIndex((t) => t.id === cleanId);
      if (idx >= 0) {
        this.assertNotLowerTierPersonal("personal", caller);
        return { scope: "personal", items: personalItems, index: idx };
      }
    }

    // 2. Check workspace file(s)
    if (!scopeHint || scopeHint === "workspace") {
      const candidateWsIds = workspaceHint?.trim()
        ? [this.resolveWorkspaceId(workspaceHint)]
        : caller.tier !== "human" && caller.workspaceId
          ? [caller.workspaceId, ...this.discoverWorkspaceIds().filter((id) => id !== caller.workspaceId)]
          : this.discoverWorkspaceIds();

      for (const wsId of candidateWsIds) {
        const wsItems = this.loadWorkspace(wsId);
        const idx = wsItems.findIndex((t) => t.id === cleanId);
        if (idx >= 0) {
          if (caller.tier !== "human" && caller.workspaceId && wsId !== caller.workspaceId) {
            throw AppError.forbidden("禁止跨项目访问或修改其他隔离项目的待办事项");
          }
          return { scope: "workspace", workspaceId: wsId, items: wsItems, index: idx };
        }
      }
    }

    throw AppError.notFound("TODO_NOT_FOUND", `待办事项不存在: ${todoId}`);
  }

  private resolveEffectiveQueryScopeAndWorkspace(
    filter: { scope?: TodoScope | "all"; workspaceId?: string } | undefined,
    caller: TodoCallerContext,
  ): { includePersonal: boolean; includeWorkspace: boolean; workspaceId?: string; effectiveScope: TodoScope | "all" } {
    const requestedScope = filter?.scope;
    this.assertNotLowerTierPersonal(requestedScope, caller);

    const isLowerTier = caller.tier === "lead" || caller.tier === "worker";

    if (requestedScope === "personal") {
      return {
        includePersonal: true,
        includeWorkspace: false,
        effectiveScope: "personal",
      };
    }

    let workspaceId: string | undefined;
    if (caller.tier !== "human") {
      if (filter?.workspaceId?.trim() && caller.workspaceId && filter.workspaceId.trim() !== caller.workspaceId) {
        throw AppError.forbidden("禁止跨项目查询其他隔离项目的待办事项");
      }
      workspaceId = caller.workspaceId ?? this.resolveWorkspaceId(filter?.workspaceId);
    } else {
      workspaceId = this.resolveWorkspaceId(filter?.workspaceId);
    }

    if (requestedScope === "workspace" || isLowerTier) {
      return {
        includePersonal: false,
        includeWorkspace: true,
        workspaceId,
        effectiveScope: "workspace",
      };
    }

    // Human or L1 leader requesting `all` (or omitted)
    return {
      includePersonal: true,
      includeWorkspace: true,
      workspaceId,
      effectiveScope: "all",
    };
  }

  private sortTodos(items: TodoItemRecord[]): TodoItemRecord[] {
    return [...items].sort((a, b) => {
      if (a.status !== b.status) return a.status === "open" ? -1 : 1;
      if (a.starred !== b.starred) return a.starred ? -1 : 1;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
  }

  // ── CRUD Operations ───────────────────────────────────────────────────────

  getTodo(
    todoId: string,
    caller: TodoCallerContext = { botId: "human", tier: "human" },
  ): TodoItemRecord {
    const hit = this.locateTodo(todoId, caller);
    return hit.items[hit.index]!;
  }

  createTodo(
    input: CreateTodoInput,
    caller: TodoCallerContext = { botId: "human", tier: "human" },
  ): TodoItemRecord {
    const title = (input.title ?? "").trim();
    if (!title) {
      throw AppError.badRequest("待办标题 title 不能为空", "VALIDATION_ERROR", { field: "title" });
    }

    const scope: TodoScope = input.scope ?? "workspace";
    if (!VALID_SCOPES.has(scope)) {
      throw AppError.badRequest(`非法的清单作用域: ${String(scope)}`, "VALIDATION_ERROR", { field: "scope" });
    }
    this.assertNotLowerTierPersonal(scope, caller);

    const repeatRule: TimerRepeatRule = input.repeatRule ?? "none";
    if (!VALID_REPEAT_RULES.has(repeatRule)) {
      throw AppError.badRequest(`非法的重复规则: ${String(repeatRule)}`, "VALIDATION_ERROR", { field: "repeatRule" });
    }

    const source: TodoSource = input.source ?? (caller.tier === "human" ? "desktop" : "bot");
    if (!VALID_SOURCES.has(source)) {
      throw AppError.badRequest(`非法的来源: ${String(source)}`, "VALIDATION_ERROR", { field: "source" });
    }

    const myDayDate = this.validateOptionalYmd(input.myDayDate, "myDayDate");
    const dueAt = this.validateOptionalIso(input.dueAt, "dueAt");
    const remindAt = this.validateOptionalIso(input.remindAt, "remindAt");

    if (input.createTimer && !remindAt) {
      throw AppError.badRequest("开启 createTimer 自动联动定时提醒时必须提供 remindAt", "VALIDATION_ERROR", {
        field: "remindAt",
      });
    }

    let workspaceId: string | undefined;
    if (scope === "workspace") {
      if (caller.tier !== "human") {
        if (input.workspaceId?.trim() && caller.workspaceId && input.workspaceId.trim() !== caller.workspaceId) {
          throw AppError.forbidden("禁止跨项目创建待办事项");
        }
        workspaceId = caller.workspaceId ?? this.resolveWorkspaceId(input.workspaceId);
      } else {
        workspaceId = this.resolveWorkspaceId(input.workspaceId);
      }
    }

    const nowIso = this.nowFn().toISOString();
    const record: TodoItemRecord = {
      id: `todo-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
      scope,
      ...(scope === "workspace" && workspaceId ? { workspaceId } : {}),
      title,
      ...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
      steps: this.normalizeSteps(input.steps),
      status: "open",
      ...(myDayDate ? { myDayDate } : {}),
      starred: Boolean(input.starred),
      ...(dueAt ? { dueAt } : {}),
      ...(remindAt ? { remindAt } : {}),
      repeatRule,
      urgent: Boolean(input.urgent),
      important: Boolean(input.important),
      source,
      ...(input.linkedBotId?.trim() ? { linkedBotId: input.linkedBotId.trim() } : {}),
      ...(input.linkedTaskId?.trim() ? { linkedTaskId: input.linkedTaskId.trim() } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    if (input.createTimer && remindAt) {
      if (!this.createLinkedTimerFn) {
        throw AppError.internal("未配置定时提醒联动处理器");
      }
      const linkedTimer = this.createLinkedTimerFn(record, caller);
      record.timerId = linkedTimer.id;
    }

    if (scope === "personal") {
      const existing = this.loadPersonal();
      existing.push(record);
      this.savePersonal(existing);
    } else {
      const existing = this.loadWorkspace(workspaceId!);
      existing.push(record);
      this.saveWorkspace(workspaceId!, existing);
    }

    todosLogger.info("已创建待办事项", {
      todoId: record.id,
      scope: record.scope,
      ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
      ...(record.timerId ? { timerId: record.timerId } : {}),
    });
    this.onEventFn?.({
      scope: record.scope,
      ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
      todoId: record.id,
      reason: "created",
    });
    return record;
  }

  listTodos(
    filter?: ListTodosFilter,
    caller: TodoCallerContext = { botId: "human", tier: "human" },
  ): TodoItemRecord[] {
    const { includePersonal, includeWorkspace, workspaceId } =
      this.resolveEffectiveQueryScopeAndWorkspace(filter, caller);

    const combined: TodoItemRecord[] = [];
    if (includePersonal) {
      combined.push(...this.loadPersonal());
    }
    if (includeWorkspace && workspaceId) {
      combined.push(...this.loadWorkspace(workspaceId));
    }

    let filtered = combined;
    if (filter?.status) {
      filtered = filtered.filter((t) => t.status === filter.status);
    }
    if (typeof filter?.starred === "boolean") {
      filtered = filtered.filter((t) => t.starred === filter.starred);
    }
    return this.sortTodos(filtered);
  }

  getMyDayView(
    opts?: { scope?: TodoScope | "all"; workspaceId?: string; date?: string },
    caller: TodoCallerContext = { botId: "human", tier: "human" },
  ): MyDayTodosView {
    const date = opts?.date?.trim()
      ? this.validateOptionalYmd(opts.date, "date")!
      : formatUtcDateYmd(this.nowFn());
    const { includePersonal, includeWorkspace, workspaceId, effectiveScope } =
      this.resolveEffectiveQueryScopeAndWorkspace(opts, caller);

    const all: TodoItemRecord[] = [];
    if (includePersonal) all.push(...this.loadPersonal());
    if (includeWorkspace && workspaceId) all.push(...this.loadWorkspace(workspaceId));

    const open = this.sortTodos(all.filter((t) => t.myDayDate === date && t.status === "open"));
    const completed = this.sortTodos(all.filter((t) => t.myDayDate === date && t.status === "done"));
    const suggestions = this.sortTodos(
      all.filter((t) => Boolean(t.myDayDate) && t.myDayDate! < date && t.status === "open"),
    );

    return {
      view: "my-day",
      date,
      scope: effectiveScope,
      ...(includeWorkspace && workspaceId ? { workspaceId } : {}),
      open,
      completed,
      suggestions,
      counts: {
        open: open.length,
        completed: completed.length,
        suggestions: suggestions.length,
      },
    };
  }

  getQuadrantView(
    opts?: { scope?: TodoScope | "all"; workspaceId?: string },
    caller: TodoCallerContext = { botId: "human", tier: "human" },
  ): QuadrantTodosView {
    const { includePersonal, includeWorkspace, workspaceId, effectiveScope } =
      this.resolveEffectiveQueryScopeAndWorkspace(opts, caller);

    const q1: QuadrantAggregatedItem[] = [];
    const q2: QuadrantAggregatedItem[] = [];
    const q3: QuadrantAggregatedItem[] = [];
    const q4: QuadrantAggregatedItem[] = [];

    const openTodos: TodoItemRecord[] = [];
    if (includePersonal) {
      openTodos.push(...this.loadPersonal().filter((t) => t.status === "open"));
    }
    if (includeWorkspace && workspaceId) {
      openTodos.push(...this.loadWorkspace(workspaceId).filter((t) => t.status === "open"));
    }

    for (const todo of this.sortTodos(openTodos)) {
      const isDelegated = Boolean(todo.linkedBotId || todo.linkedTaskId);
      if (todo.urgent && todo.important) {
        q1.push({
          quadrant: "q1_do_now",
          itemType: "todo",
          id: todo.id,
          title: todo.title,
          scope: todo.scope,
          ...(todo.workspaceId ? { workspaceId: todo.workspaceId } : {}),
          todo,
        });
      } else if (isDelegated) {
        q3.push({
          quadrant: "q3_delegated",
          itemType: "todo",
          id: todo.id,
          title: todo.title,
          scope: todo.scope,
          ...(todo.workspaceId ? { workspaceId: todo.workspaceId } : {}),
          todo,
        });
      } else if (todo.urgent) {
        q1.push({
          quadrant: "q1_do_now",
          itemType: "todo",
          id: todo.id,
          title: todo.title,
          scope: todo.scope,
          ...(todo.workspaceId ? { workspaceId: todo.workspaceId } : {}),
          todo,
        });
      } else if (todo.important || todo.starred) {
        q2.push({
          quadrant: "q2_schedule",
          itemType: "todo",
          id: todo.id,
          title: todo.title,
          scope: todo.scope,
          ...(todo.workspaceId ? { workspaceId: todo.workspaceId } : {}),
          todo,
        });
      } else {
        q4.push({
          quadrant: "q4_later",
          itemType: "todo",
          id: todo.id,
          title: todo.title,
          scope: todo.scope,
          ...(todo.workspaceId ? { workspaceId: todo.workspaceId } : {}),
          todo,
        });
      }
    }

    // Privacy invariant: NEVER mix workspace Actions or SwarmTasks when scope === "personal"
    if (includeWorkspace && workspaceId) {
      const activeActions = this.getWorkspaceActionsFn?.(workspaceId) ?? [];
      for (const action of activeActions) {
        if (action.status === "archived") continue;
        if (action.category === "decision") {
          q1.push({
            quadrant: "q1_do_now",
            itemType: "action",
            id: action.id,
            title: action.subject,
            scope: "workspace",
            workspaceId,
            action,
          });
        } else if (action.category === "review") {
          q2.push({
            quadrant: "q2_schedule",
            itemType: "action",
            id: action.id,
            title: action.subject,
            scope: "workspace",
            workspaceId,
            action,
          });
        }
      }

      const wsTasks = this.getWorkspaceTasksFn?.(workspaceId) ?? [];
      for (const task of wsTasks) {
        if (task.status === "pending" || task.status === "in_progress") {
          q3.push({
            quadrant: "q3_delegated",
            itemType: "task",
            id: task.id,
            title: task.title,
            scope: "workspace",
            workspaceId,
            task,
          });
        }
      }
    }

    return {
      view: "quadrant",
      scope: effectiveScope,
      ...(includeWorkspace && workspaceId ? { workspaceId } : {}),
      q1_do_now: q1,
      q2_schedule: q2,
      q3_delegated: q3,
      q4_later: q4,
      counts: {
        q1_do_now: q1.length,
        q2_schedule: q2.length,
        q3_delegated: q3.length,
        q4_later: q4.length,
        total: q1.length + q2.length + q3.length + q4.length,
      },
    };
  }

  updateTodo(
    todoId: string,
    patch: UpdateTodoInput,
    caller: TodoCallerContext = { botId: "human", tier: "human" },
  ): TodoItemRecord {
    const hit = this.locateTodo(todoId, caller);
    const cur = hit.items[hit.index]!;
    const nowIso = this.nowFn().toISOString();
    const next: TodoItemRecord = { ...cur };

    if (patch.title !== undefined) {
      const t = patch.title.trim();
      if (!t) {
        throw AppError.badRequest("待办标题 title 不能为空", "VALIDATION_ERROR", { field: "title" });
      }
      next.title = t;
    }

    if (patch.notes !== undefined) {
      if (patch.notes === null || !patch.notes.trim()) {
        delete next.notes;
      } else {
        next.notes = patch.notes.trim();
      }
    }

    if (patch.steps !== undefined) {
      next.steps = this.normalizeSteps(patch.steps);
    }

    if (patch.status !== undefined) {
      if (!VALID_STATUSES.has(patch.status)) {
        throw AppError.badRequest(`非法的清单状态: ${String(patch.status)}`, "VALIDATION_ERROR", { field: "status" });
      }
      next.status = patch.status;
      if (patch.status === "done") {
        next.completedAt = cur.completedAt ?? nowIso;
      } else {
        delete next.completedAt;
      }
    }

    if (patch.myDayDate !== undefined) {
      if (patch.myDayDate === null || !patch.myDayDate.trim()) {
        delete next.myDayDate;
      } else {
        next.myDayDate = this.validateOptionalYmd(patch.myDayDate, "myDayDate");
      }
    }

    if (patch.starred !== undefined) {
      next.starred = Boolean(patch.starred);
    }

    if (patch.dueAt !== undefined) {
      if (patch.dueAt === null || !patch.dueAt.trim()) {
        delete next.dueAt;
      } else {
        next.dueAt = this.validateOptionalIso(patch.dueAt, "dueAt");
      }
    }

    if (patch.remindAt !== undefined) {
      if (patch.remindAt === null || !patch.remindAt.trim()) {
        delete next.remindAt;
      } else {
        next.remindAt = this.validateOptionalIso(patch.remindAt, "remindAt");
      }
    }

    if (patch.repeatRule !== undefined) {
      if (!VALID_REPEAT_RULES.has(patch.repeatRule)) {
        throw AppError.badRequest(`非法的重复规则: ${String(patch.repeatRule)}`, "VALIDATION_ERROR", {
          field: "repeatRule",
        });
      }
      next.repeatRule = patch.repeatRule;
    }

    if (patch.urgent !== undefined) {
      next.urgent = Boolean(patch.urgent);
    }

    if (patch.important !== undefined) {
      next.important = Boolean(patch.important);
    }

    if (patch.linkedBotId !== undefined) {
      if (patch.linkedBotId === null || !patch.linkedBotId.trim()) {
        delete next.linkedBotId;
      } else {
        next.linkedBotId = patch.linkedBotId.trim();
      }
    }

    if (patch.linkedTaskId !== undefined) {
      if (patch.linkedTaskId === null || !patch.linkedTaskId.trim()) {
        delete next.linkedTaskId;
      } else {
        next.linkedTaskId = patch.linkedTaskId.trim();
      }
    }

    next.updatedAt = nowIso;
    hit.items[hit.index] = next;

    if (hit.scope === "personal") {
      this.savePersonal(hit.items);
    } else {
      this.saveWorkspace(hit.workspaceId!, hit.items);
    }

    if (
      patch.status === "done" &&
      cur.status !== "done" &&
      next.repeatRule === "none" &&
      next.timerId &&
      this.cancelLinkedTimerFn
    ) {
      try {
        this.cancelLinkedTimerFn(next.timerId);
      } catch {
        // best-effort: linked timer may already have fired or been deleted
      }
    }
    this.onEventFn?.({
      scope: hit.scope,
      ...(hit.workspaceId ? { workspaceId: hit.workspaceId } : {}),
      todoId: next.id,
      reason: "updated",
    });
    return next;
  }

  deleteTodo(
    todoId: string,
    caller: TodoCallerContext = { botId: "human", tier: "human" },
  ): boolean {
    const hit = this.locateTodo(todoId, caller);
    const removed = hit.items[hit.index]!;
    hit.items.splice(hit.index, 1);
    if (hit.scope === "personal") {
      this.savePersonal(hit.items);
    } else {
      this.saveWorkspace(hit.workspaceId!, hit.items);
    }
    if (removed.timerId && this.cancelLinkedTimerFn) {
      try {
        this.cancelLinkedTimerFn(removed.timerId);
      } catch {
        // best-effort
      }
    }
    todosLogger.info("已删除待办事项", {
      todoId: todoId.trim(),
      scope: hit.scope,
      ...(hit.workspaceId ? { workspaceId: hit.workspaceId } : {}),
    });
    this.onEventFn?.({
      scope: hit.scope,
      ...(hit.workspaceId ? { workspaceId: hit.workspaceId } : {}),
      todoId: todoId.trim(),
      reason: "deleted",
    });
    return true;
  }

  /**
   * Removes ONLY the workspace-scoped todo file (`ws-<workspaceId>.json`).
   * NEVER touches `personal.json`.
   */
  purgeWorkspace(workspaceId: string): boolean {
    const file = this.workspaceFile(workspaceId);
    try {
      if (fs.existsSync(file)) {
        fs.unlinkSync(file);
        todosLogger.info("已级联清理项目的待办文件（保留 personal.json）", { workspaceId });
        return true;
      }
    } catch (err) {
      todosLogger.warn("清理已删除项目的待办文件时出现异常", { workspaceId, err });
    }
    return false;
  }
}
