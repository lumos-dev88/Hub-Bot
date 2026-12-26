/**
 * Hub-Bot Web — Screen 03 (My Day) & Screen 04 (Auto-Quadrant)
 *
 * Strictly follows `hub-bot-desktop-ui` & `contract/desktop-ui-v1`:
 *   - Unified 48px translucent top bar with scope filter pills, Apple `#E8E8ED` segmented control
 *     (今日聚焦 / 自动四象限), and Quiet Hours popover trigger.
 *   - Screen 03: Microsoft To Do light cards with physical color isolation — `#FAF9F5` warm paper
 *     for `personal` vs `#F5F5F7` cool gray for `workspace` (ZERO shadows on white).
 *   - Screen 04: Pure white `#FFFFFF` canvas with crisp `1px #E8E8ED` crosshair dividers
 *     (ZERO 4 heavy nested cards).
 */

import { useState } from "react";
import {
  ArrowRight,
  Bell,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  Flame,
  Flag,
  Moon,
  Plus,
  RefreshCw,
  Sparkles,
  Star,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import type {
  QuadrantAggregatedItem,
  TodoItemRecord,
  TodoQuadrant,
  TodoScope,
  TodoStepInput,
} from "./api";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { formatQuietHoursSummary } from "./helpers";
import { QuietHoursPopover } from "./QuietHoursPopover";
import { useDesktopStore, type TodoScopeFilter } from "./useDesktopStore";

function localTodayYmd(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function isoToLocalDatetimeInput(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${y}-${m}-${day}T${hh}:${mi}`;
}

function localDatetimeInputToIso(val: string): string | undefined {
  const trimmed = val.trim();
  if (!trimmed) return undefined;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return parsed.toISOString();
}

function formatClockTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  if (sameDay) return `${hh}:${mi}`;
  return `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")} ${hh}:${mi}`;
}

const QUADRANT_CONFIG: Array<{
  key: TodoQuadrant;
  title: string;
  subtitle: string;
  accentClass: string;
  urgent: boolean;
  important: boolean;
}> = [
  {
    key: "q1_do_now",
    title: "Q1 · 立即处理",
    subtitle: "紧急且重要 · 含未读待拍板/审阅",
    accentClass: "text-[#B64400]",
    urgent: true,
    important: true,
  },
  {
    key: "q2_schedule",
    title: "Q2 · 排期推进",
    subtitle: "重要不紧急 · 深度专注事项",
    accentClass: "text-[#0071E3]",
    urgent: false,
    important: true,
  },
  {
    key: "q3_delegated",
    title: "Q3 · 委派与跟进",
    subtitle: "团队进行中 / 审核 / 阻塞任务",
    accentClass: "text-[#424245]",
    urgent: true,
    important: false,
  },
  {
    key: "q4_later",
    title: "Q4 · 稍后备忘",
    subtitle: "其余轻量备忘事项",
    accentClass: "text-[#86868B]",
    urgent: false,
    important: false,
  },
];

export interface MyDayViewProps {
  workspaceId: string;
  workspaceName: string;
  onOpenAction?: (actionId: string) => void;
  onNavigateToBot?: (botId: string) => void;
}

export function MyDayView({
  workspaceId,
  workspaceName,
  onOpenAction,
  onNavigateToBot,
}: MyDayViewProps) {
  const myDaySubView = useDesktopStore((s) => s.myDaySubView);
  const todoScopeFilter = useDesktopStore((s) => s.todoScopeFilter);
  const myDayView = useDesktopStore((s) => s.myDayView);
  const quadrantView = useDesktopStore((s) => s.quadrantView);
  const timers = useDesktopStore((s) => s.timers);
  const quietHours = useDesktopStore((s) => s.quietHours);
  const loadingTodos = useDesktopStore((s) => s.loadingTodos);

  const setMyDaySubView = useDesktopStore((s) => s.setMyDaySubView);
  const setTodoScopeFilter = useDesktopStore((s) => s.setTodoScopeFilter);
  const refreshTodos = useDesktopStore((s) => s.refreshTodos);
  const refreshQuadrant = useDesktopStore((s) => s.refreshQuadrant);
  const refreshTimers = useDesktopStore((s) => s.refreshTimers);
  const createTodoItem = useDesktopStore((s) => s.createTodoItem);
  const updateTodoItem = useDesktopStore((s) => s.updateTodoItem);
  const deleteTodoItem = useDesktopStore((s) => s.deleteTodoItem);
  const createTimerItem = useDesktopStore((s) => s.createTimerItem);
  const cancelTimerItem = useDesktopStore((s) => s.cancelTimerItem);
  const saveQuietHours = useDesktopStore((s) => s.saveQuietHours);

  const todayDate = myDayView?.date || localTodayYmd();

  // Quick-add form state (Screen 03)
  const [newTitle, setNewTitle] = useState("");
  const [newScope, setNewScope] = useState<TodoScope>("workspace");
  const [newStarred, setNewStarred] = useState(false);
  const [newUrgent, setNewUrgent] = useState(false);
  const [newImportant, setNewImportant] = useState(false);
  const [newRemindLocal, setNewRemindLocal] = useState("");
  const [creatingTodo, setCreatingTodo] = useState(false);

  // Expanded inline editor state
  const [expandedTodoId, setExpandedTodoId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editNotes, setEditNotes] = useState("");
  const [editSteps, setEditSteps] = useState<TodoStepInput[]>([]);
  const [newStepText, setNewStepText] = useState("");
  const [editUrgent, setEditUrgent] = useState(false);
  const [editImportant, setEditImportant] = useState(false);
  const [editDueLocal, setEditDueLocal] = useState("");
  const [editRemindLocal, setEditRemindLocal] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const [confirmDeleteTodoId, setConfirmDeleteTodoId] = useState<string | null>(null);

  // Collapsible sections
  const [suggestionsOpen, setSuggestionsOpen] = useState(true);
  const [completedOpen, setCompletedOpen] = useState(false);
  const [timersOpen, setTimersOpen] = useState(false);

  // Quick timer creation
  const [timerTitle, setTimerTitle] = useState("");
  const [timerDelayMinutes, setTimerDelayMinutes] = useState<number>(30);
  const [timerScope, setTimerScope] = useState<TodoScope>("personal");
  const [creatingTimer, setCreatingTimer] = useState(false);

  // Screen 04 inline quadrant quick-add
  const [addingQuadrant, setAddingQuadrant] = useState<TodoQuadrant | null>(null);
  const [quadrantDraftTitle, setQuadrantDraftTitle] = useState("");
  const [quadrantDraftScope, setQuadrantDraftScope] = useState<TodoScope>("workspace");

  // Quiet Hours popover
  const [quietHoursOpen, setQuietHoursOpen] = useState(false);
  const [viewError, setViewError] = useState<string | null>(null);

  function openInlineEditor(todo: TodoItemRecord) {
    if (expandedTodoId === todo.id) {
      setExpandedTodoId(null);
      setConfirmDeleteTodoId(null);
      return;
    }
    setExpandedTodoId(todo.id);
    setConfirmDeleteTodoId(null);
    setEditTitle(todo.title);
    setEditNotes(todo.notes ?? "");
    setEditSteps(todo.steps.map((s) => ({ id: s.id, title: s.title, done: s.done })));
    setNewStepText("");
    setEditUrgent(todo.urgent);
    setEditImportant(todo.important);
    setEditDueLocal(isoToLocalDatetimeInput(todo.dueAt));
    setEditRemindLocal(isoToLocalDatetimeInput(todo.remindAt));
  }

  async function handleQuickCreateTodo(e: React.FormEvent) {
    e.preventDefault();
    const title = newTitle.trim();
    if (!title || creatingTodo) return;
    setCreatingTodo(true);
    setViewError(null);
    try {
      const remindAtIso = localDatetimeInputToIso(newRemindLocal);
      await createTodoItem(workspaceId, {
        title,
        scope: newScope,
        ...(newScope === "workspace" ? { workspaceId } : {}),
        myDayDate: todayDate,
        starred: newStarred,
        urgent: newUrgent,
        important: newImportant,
        source: "desktop",
        ...(remindAtIso ? { remindAt: remindAtIso, createTimer: true } : {}),
      });
      setNewTitle("");
      setNewStarred(false);
      setNewUrgent(false);
      setNewImportant(false);
      setNewRemindLocal("");
    } catch (err) {
      setViewError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingTodo(false);
    }
  }

  async function handleSaveInlineEdit(todo: TodoItemRecord) {
    const cleanTitle = editTitle.trim();
    if (!cleanTitle || savingEdit) return;
    setSavingEdit(true);
    setViewError(null);
    try {
      const nextSteps = newStepText.trim()
        ? [...editSteps, { title: newStepText.trim(), done: false }]
        : editSteps;
      const dueIso = localDatetimeInputToIso(editDueLocal);
      const remindIso = localDatetimeInputToIso(editRemindLocal);
      await updateTodoItem(workspaceId, todo.id, {
        title: cleanTitle,
        notes: editNotes.trim() || null,
        steps: nextSteps,
        urgent: editUrgent,
        important: editImportant,
        dueAt: dueIso ?? null,
        remindAt: remindIso ?? null,
      });
      setNewStepText("");
      setExpandedTodoId(null);
    } catch (err) {
      setViewError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingEdit(false);
    }
  }

  async function handleToggleTodoDone(todo: TodoItemRecord) {
    setViewError(null);
    try {
      await updateTodoItem(workspaceId, todo.id, {
        status: todo.status === "done" ? "open" : "done",
      });
    } catch (err) {
      setViewError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleToggleTodoStar(todo: TodoItemRecord) {
    setViewError(null);
    try {
      await updateTodoItem(workspaceId, todo.id, { starred: !todo.starred });
    } catch (err) {
      setViewError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleAddSuggestionToToday(todo: TodoItemRecord) {
    setViewError(null);
    try {
      await updateTodoItem(workspaceId, todo.id, { myDayDate: todayDate });
    } catch (err) {
      setViewError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleRemoveFromToday(todo: TodoItemRecord) {
    setViewError(null);
    try {
      await updateTodoItem(workspaceId, todo.id, { myDayDate: null });
      if (expandedTodoId === todo.id) setExpandedTodoId(null);
    } catch (err) {
      setViewError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleDeleteTodo(todoId: string) {
    setViewError(null);
    setConfirmDeleteTodoId(null);
    try {
      await deleteTodoItem(workspaceId, todoId);
      if (expandedTodoId === todoId) setExpandedTodoId(null);
    } catch (err) {
      setViewError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCreateQuickTimer(e: React.FormEvent) {
    e.preventDefault();
    const title = timerTitle.trim();
    if (!title || creatingTimer) return;
    setCreatingTimer(true);
    setViewError(null);
    try {
      await createTimerItem(workspaceId, {
        title,
        kind: "notify_user",
        scope: timerScope,
        ...(timerScope === "workspace" ? { workspaceId } : {}),
        delayMinutes: timerDelayMinutes,
      });
      setTimerTitle("");
    } catch (err) {
      setViewError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingTimer(false);
    }
  }

  async function handleQuadrantQuickAdd(
    q: (typeof QUADRANT_CONFIG)[number],
    e: React.FormEvent,
  ) {
    e.preventDefault();
    const title = quadrantDraftTitle.trim();
    if (!title) return;
    setViewError(null);
    try {
      await createTodoItem(workspaceId, {
        title,
        scope: quadrantDraftScope,
        ...(quadrantDraftScope === "workspace" ? { workspaceId } : {}),
        myDayDate: todayDate,
        urgent: q.urgent,
        important: q.important,
        source: "desktop",
      });
      setQuadrantDraftTitle("");
      setAddingQuadrant(null);
    } catch (err) {
      setViewError(err instanceof Error ? err.message : String(err));
    }
  }

  const scopePills: Array<{ id: TodoScopeFilter; label: string }> = [
    { id: "all", label: "全部" },
    { id: "personal", label: "个人" },
    { id: "workspace", label: workspaceName },
  ];

  const openList = myDayView?.open ?? [];
  const completedList = myDayView?.completed ?? [];
  const suggestionsList = myDayView?.suggestions ?? [];

  function renderQuadrantItem(item: QuadrantAggregatedItem) {
    if (item.itemType === "todo" && item.todo) {
      const todo = item.todo;
      const isPersonal = todo.scope === "personal";
      return (
        <div
          key={`todo:${item.id}`}
          className="group flex items-center gap-2.5 rounded-xl px-2 py-2 transition-colors hover:bg-[#F5F5F7]/75"
        >
          <button
            type="button"
            aria-label={todo.status === "done" ? "标为未完成" : "完成待办"}
            onClick={() => void handleToggleTodoDone(todo)}
            className="shrink-0 text-[#86868B] transition-colors hover:text-[#0071E3]"
          >
            {todo.status === "done" ? (
              <CheckCircle2 className="size-4 text-[#0071E3]" />
            ) : (
              <Circle className="size-4" />
            )}
          </button>

          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-medium text-[#1D1D1F]">{todo.title}</div>
            <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-[#86868B]">
              <span
                className={`rounded-full px-1.5 py-0.2 ${
                  isPersonal ? "bg-[#FAF9F5] text-[#5C5850]" : "bg-[#F5F5F7] text-[#6E6E73]"
                }`}
              >
                {isPersonal ? "个人" : workspaceName}
              </span>
              {todo.remindAt && (
                <span className="num inline-flex items-center gap-0.5">
                  <Clock className="size-2.5" />
                  {formatClockTime(todo.remindAt)}
                </span>
              )}
            </div>
          </div>

          <button
            type="button"
            aria-label={todo.starred ? "取消星标" : "加星标"}
            onClick={() => void handleToggleTodoStar(todo)}
            className="shrink-0 p-1"
          >
            <Star
              className={`size-3.5 ${
                todo.starred
                  ? "fill-[#B64400] text-[#B64400]"
                  : "text-[#D2D2D7] opacity-0 group-hover:opacity-100"
              }`}
            />
          </button>
        </div>
      );
    }

    if (item.itemType === "action" && item.action) {
      const act = item.action;
      return (
        <button
          key={`action:${item.id}`}
          type="button"
          onClick={() => onOpenAction?.(act.id)}
          className="group flex w-full items-center gap-2.5 rounded-xl px-2 py-2 text-left transition-colors hover:bg-[#F5F5F7]/75"
        >
          <span className="shrink-0 rounded-full bg-[#FFF4E5] px-2 py-0.5 text-[10px] font-medium text-[#B64400]">
            {act.category === "decision" ? "待拍板" : "待审阅"}
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-medium text-[#1D1D1F]">{act.subject}</div>
            <div className="mt-0.5 truncate text-[11px] text-[#6E6E73]">
              来自 {act.fromBotName}
            </div>
          </div>
          <ArrowRight className="size-3.5 shrink-0 text-[#86868B] opacity-0 transition-opacity group-hover:opacity-100" />
        </button>
      );
    }

    if (item.itemType === "task" && item.task) {
      const task = item.task;
      return (
        <button
          key={`task:${item.id}`}
          type="button"
          onClick={() => onNavigateToBot?.(task.assigneeBotId)}
          className="group flex w-full items-center gap-2.5 rounded-xl px-2 py-2 text-left transition-colors hover:bg-[#F5F5F7]/75"
        >
          <span
            className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${
              task.status === "blocked"
                ? "bg-[#FFF0F1] text-[#D70015]"
                : task.status === "review"
                  ? "bg-[#FFF4E5] text-[#B64400]"
                  : "bg-[#EEF5FE] text-[#0071E3]"
            }`}
          >
            {task.status === "blocked"
              ? "阻塞"
              : task.status === "review"
                ? "待验收"
                : "执行中"}
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-medium text-[#1D1D1F]">{task.title}</div>
            <div className="mt-0.5 truncate text-[11px] text-[#6E6E73]">
              执行人：{task.assigneeBotName}
            </div>
          </div>
          <ArrowRight className="size-3.5 shrink-0 text-[#86868B] opacity-0 transition-opacity group-hover:opacity-100" />
        </button>
      );
    }

    return null;
  }

  return (
    <div className="flex h-full flex-col bg-[#FFFFFF]">
      {/* Unified 48px Translucent Top Bar */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-[#E8E8ED] bg-white/95 px-6 backdrop-blur-xl">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex items-baseline gap-2">
            <h1 className="shrink-0 text-[15px] font-semibold text-[#1D1D1F]">我的一天</h1>
            <span className="num hidden text-[13px] text-[#6E6E73] sm:inline">{todayDate}</span>
          </div>

          {/* Scope Filter Pills */}
          <div
            role="group"
            aria-label="待办范围筛选"
            className="flex items-center gap-1 border-l border-[#E8E8ED] pl-3"
          >
            {scopePills.map((pill) => {
              const active = todoScopeFilter === pill.id;
              return (
                <button
                  key={pill.id}
                  type="button"
                  onClick={() => void setTodoScopeFilter(workspaceId, pill.id)}
                  className={`h-7 rounded-full px-2.5 text-xs transition-colors ${
                    active
                      ? "bg-[#1D1D1F] font-medium text-white"
                      : "text-[#6E6E73] hover:bg-[#F5F5F7] hover:text-[#1D1D1F]"
                  }`}
                >
                  {pill.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {/* Apple #E8E8ED Segmented Control: 今日聚焦 / 自动四象限 */}
          <div
            role="tablist"
            aria-label="我的一天视图切换"
            className="inline-flex h-8 items-center rounded-full bg-[#E8E8ED] p-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={myDaySubView === "today"}
              onClick={() => void setMyDaySubView(workspaceId, "today")}
              className={`h-7 rounded-full px-3 text-xs font-medium transition-all ${
                myDaySubView === "today"
                  ? "bg-white text-[#1D1D1F] shadow-[var(--sh-card)]"
                  : "text-[#6E6E73] hover:text-[#1D1D1F]"
              }`}
            >
              今日聚焦
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={myDaySubView === "quadrant"}
              onClick={() => void setMyDaySubView(workspaceId, "quadrant")}
              className={`h-7 rounded-full px-3 text-xs font-medium transition-all ${
                myDaySubView === "quadrant"
                  ? "bg-white text-[#1D1D1F] shadow-[var(--sh-card)]"
                  : "text-[#6E6E73] hover:text-[#1D1D1F]"
              }`}
            >
              自动四象限
            </button>
          </div>

          {/* Quiet Hours Radix Popover */}
          <QuietHoursPopover
            open={quietHoursOpen}
            onOpenChange={setQuietHoursOpen}
            config={quietHours}
            onSave={saveQuietHours}
          >
            <button
              type="button"
              className={`num inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors ${
                quietHours?.enabled
                  ? "bg-[#EEF5FE] text-[#0066CC] hover:bg-[#DCEBFC]"
                  : "bg-[#F5F5F7] text-[#424245] hover:bg-[#E8E8ED]"
              }`}
            >
              <Moon className="size-3.5" />
              <span>{formatQuietHoursSummary(quietHours)}</span>
            </button>
          </QuietHoursPopover>

          <button
            type="button"
            aria-label="刷新我的一天"
            onClick={() => {
              void refreshTodos(workspaceId);
              void refreshTimers(workspaceId);
              if (myDaySubView === "quadrant") {
                void refreshQuadrant(workspaceId);
              }
            }}
            className="grid size-8 place-items-center rounded-full bg-[#F5F5F7] text-[#424245] transition-colors hover:bg-[#E8E8ED]"
          >
            <RefreshCw className={`size-3.5 ${loadingTodos ? "animate-spin" : ""}`} />
          </button>
        </div>
      </header>

      {viewError && (
        <div className="mx-6 mt-3 flex items-center justify-between rounded-xl bg-[#FFF0F1] px-3.5 py-2 text-xs text-[#D70015]">
          <span>{viewError}</span>
          <button
            type="button"
            aria-label="关闭错误提示"
            onClick={() => setViewError(null)}
            className="ml-2"
          >
            <X className="size-3.5" />
          </button>
        </div>
      )}

      {/* ── Screen 04: Auto-Quadrant (Pure White Crosshair Canvas, Zero Heavy Cards) ── */}
      {myDaySubView === "quadrant" ? (
        <div className="flex-1 overflow-y-auto bg-[#FFFFFF]">
          <div className="grid min-h-full grid-cols-1 md:grid-cols-2">
            {QUADRANT_CONFIG.map((q, idx) => {
              const items = quadrantView?.[q.key] ?? [];
              const borderClasses = [
                idx % 2 === 0 ? "md:border-r md:border-[#E8E8ED]" : "",
                idx < 2 ? "border-b border-[#E8E8ED]" : "border-b border-[#E8E8ED] md:border-b-0",
              ].join(" ");

              return (
                <section
                  key={q.key}
                  aria-label={q.title}
                  className={`flex min-h-[280px] flex-col bg-[#FFFFFF] px-6 py-5 ${borderClasses}`}
                >
                  <div className="flex items-start justify-between gap-2 pb-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <h2 className={`text-[13px] font-semibold ${q.accentClass}`}>{q.title}</h2>
                        <span className="num rounded-full bg-[#F5F5F7] px-2 py-0.5 text-[11px] font-medium text-[#6E6E73]">
                          {items.length}
                        </span>
                      </div>
                      <p className="mt-0.5 text-[11px] text-[#86868B]">{q.subtitle}</p>
                    </div>

                    <button
                      type="button"
                      aria-label={`在 ${q.title} 快速添加待办`}
                      onClick={() => {
                        setAddingQuadrant((prev) => (prev === q.key ? null : q.key));
                        setQuadrantDraftTitle("");
                      }}
                      className="grid size-7 shrink-0 place-items-center rounded-full text-[#6E6E73] transition-colors hover:bg-[#F5F5F7] hover:text-[#1D1D1F]"
                    >
                      <Plus className="size-4" />
                    </button>
                  </div>

                  {addingQuadrant === q.key && (
                    <form
                      onSubmit={(e) => void handleQuadrantQuickAdd(q, e)}
                      className="mb-3 rounded-xl border border-transparent bg-[#F5F5F7] p-2.5 focus-within:border-[#0071E3] focus-within:shadow-[0_0_0_1px_#0071E3]"
                    >
                      <input
                        autoFocus
                        value={quadrantDraftTitle}
                        onChange={(e) => setQuadrantDraftTitle(e.target.value)}
                        placeholder={`添加到 ${q.title}，回车保存…`}
                        className="w-full bg-transparent text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none"
                      />
                      <div className="mt-2 flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => setQuadrantDraftScope("personal")}
                            className={`rounded-full px-2 py-0.5 text-[11px] ${
                              quadrantDraftScope === "personal"
                                ? "bg-[#FAF9F5] font-medium text-[#1D1D1F] ring-1 ring-[#D2D2D7]"
                                : "text-[#6E6E73]"
                            }`}
                          >
                            个人
                          </button>
                          <button
                            type="button"
                            onClick={() => setQuadrantDraftScope("workspace")}
                            className={`rounded-full px-2 py-0.5 text-[11px] ${
                              quadrantDraftScope === "workspace"
                                ? "bg-white font-medium text-[#1D1D1F] ring-1 ring-[#D2D2D7]"
                                : "text-[#6E6E73]"
                            }`}
                          >
                            {workspaceName}
                          </button>
                        </div>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => setAddingQuadrant(null)}
                            className="px-2 py-0.5 text-[11px] text-[#86868B] hover:text-[#1D1D1F]"
                          >
                            取消
                          </button>
                          <button
                            type="submit"
                            disabled={!quadrantDraftTitle.trim()}
                            className="rounded-full bg-[#0071E3] px-3 py-0.5 text-[11px] font-medium text-white disabled:opacity-40"
                          >
                            添加
                          </button>
                        </div>
                      </div>
                    </form>
                  )}

                  {items.length === 0 ? (
                    <div className="flex flex-1 items-center justify-center py-8 text-xs text-[#86868B]">
                      该象限暂无事项
                    </div>
                  ) : (
                    <div className="space-y-0.5">{items.map(renderQuadrantItem)}</div>
                  )}
                </section>
              );
            })}
          </div>
        </div>
      ) : (
        /* ── Screen 03: My Day Today Focus (Microsoft To Do Light Cards) ── */
        <div className="flex-1 overflow-y-auto px-6 py-5">
          <div className="mx-auto w-full max-w-[740px] space-y-5">
            {/* Quick-Add Bar (#F5F5F7 shadowless, focus 2px #0071E3) */}
            <form
              onSubmit={(e) => void handleQuickCreateTodo(e)}
              className="rounded-[16px] border border-transparent bg-[#F5F5F7] p-3.5 transition-[border-color,box-shadow] focus-within:border-[#0071E3] focus-within:shadow-[0_0_0_1px_#0071E3]"
            >
              <div className="flex items-center gap-2.5">
                <Plus className="size-4 shrink-0 text-[#0071E3]" />
                <input
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  placeholder="添加今日待办，按 Enter 立即加入我的一天…"
                  aria-label="添加今日待办"
                  className="w-full bg-transparent text-[14px] text-[#1D1D1F] placeholder:text-[#86868B] outline-none"
                />
              </div>

              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[#E8E8ED] pt-2.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setNewScope("personal")}
                    className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                      newScope === "personal"
                        ? "bg-[#FAF9F5] text-[#1D1D1F] ring-1 ring-[#D2D2D7]"
                        : "text-[#6E6E73] hover:text-[#1D1D1F]"
                    }`}
                  >
                    个人生活
                  </button>
                  <button
                    type="button"
                    onClick={() => setNewScope("workspace")}
                    className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                      newScope === "workspace"
                        ? "bg-white text-[#1D1D1F] ring-1 ring-[#D2D2D7]"
                        : "text-[#6E6E73] hover:text-[#1D1D1F]"
                    }`}
                  >
                    {workspaceName}
                  </button>

                  <span className="mx-0.5 h-3.5 w-px bg-[#D2D2D7]" />

                  <button
                    type="button"
                    title="星标"
                    onClick={() => setNewStarred((v) => !v)}
                    className={`inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11px] transition-colors ${
                      newStarred
                        ? "bg-[#FFF4E5] font-medium text-[#B64400]"
                        : "text-[#6E6E73] hover:text-[#1D1D1F]"
                    }`}
                  >
                    <Star className={`size-3 ${newStarred ? "fill-[#B64400]" : ""}`} />
                    <span>星标</span>
                  </button>

                  <button
                    type="button"
                    title="紧急"
                    onClick={() => setNewUrgent((v) => !v)}
                    className={`inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11px] transition-colors ${
                      newUrgent
                        ? "bg-[#FFF0F1] font-medium text-[#D70015]"
                        : "text-[#6E6E73] hover:text-[#1D1D1F]"
                    }`}
                  >
                    <Flame className="size-3" />
                    <span>紧急</span>
                  </button>

                  <button
                    type="button"
                    title="重要"
                    onClick={() => setNewImportant((v) => !v)}
                    className={`inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11px] transition-colors ${
                      newImportant
                        ? "bg-[#EEF5FE] font-medium text-[#0071E3]"
                        : "text-[#6E6E73] hover:text-[#1D1D1F]"
                    }`}
                  >
                    <Flag className="size-3" />
                    <span>重要</span>
                  </button>

                  <label className="inline-flex items-center gap-1 rounded-full bg-white/80 px-2.5 py-0.5 text-[11px] text-[#6E6E73]">
                    <Bell className="size-3 shrink-0" />
                    <input
                      type="datetime-local"
                      aria-label="设置提醒时间"
                      value={newRemindLocal}
                      onChange={(e) => setNewRemindLocal(e.target.value)}
                      className="num bg-transparent text-[11px] text-[#1D1D1F] outline-none"
                    />
                  </label>
                </div>

                <button
                  type="submit"
                  disabled={creatingTodo || !newTitle.trim()}
                  className="h-7 rounded-full bg-[#0071E3] px-3.5 text-xs font-medium text-white transition-colors hover:bg-[#0077ED] disabled:opacity-40"
                >
                  {creatingTodo ? "添加中…" : "添加"}
                </button>
              </div>
            </form>

            {/* Open Today Light Cards (Personal = #FAF9F5 Warm Paper, Workspace = #F5F5F7 Cool Gray, Zero Shadow) */}
            {openList.length === 0 ? (
              <div className="flex flex-col items-center justify-center rounded-2xl bg-[#F5F5F7] py-12 text-center">
                <Sun className="size-7 text-[#86868B]" />
                <div className="mt-3 text-sm font-medium text-[#1D1D1F]">今日聚焦已清空</div>
                <div className="mt-1 text-xs text-[#6E6E73]">
                  在上方输入待办并回车，或从下方「今日建议」一键加入。个人生活与项目待办将以暖纸白 / 冷灰自然分区。
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                {openList.map((todo) => {
                  const isPersonal = todo.scope === "personal";
                  const isExpanded = expandedTodoId === todo.id;
                  const doneSteps = todo.steps.filter((s) => s.done).length;

                  return (
                    <div
                      key={todo.id}
                      className={`rounded-[16px] transition-colors ${
                        isPersonal ? "bg-[#FAF9F5]" : "bg-[#F5F5F7]"
                      }`}
                    >
                      <div className="flex min-h-[64px] items-center gap-3 px-4 py-3">
                        <button
                          type="button"
                          aria-label="完成待办"
                          onClick={() => void handleToggleTodoDone(todo)}
                          className="shrink-0 text-[#86868B] transition-colors hover:text-[#0071E3]"
                        >
                          <Circle className="size-[18px]" />
                        </button>

                        <div
                          role="button"
                          tabIndex={0}
                          onClick={() => openInlineEditor(todo)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              openInlineEditor(todo);
                            }
                          }}
                          className="min-w-0 flex-1 cursor-pointer"
                        >
                          <div className="truncate text-[14px] font-medium text-[#1D1D1F]">
                            {todo.title}
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-[#6E6E73]">
                            <span
                              className={`font-medium ${
                                isPersonal ? "text-[#7A6A53]" : "text-[#6E6E73]"
                              }`}
                            >
                              {isPersonal ? "个人" : workspaceName}
                            </span>
                            {todo.steps.length > 0 && (
                              <span className="num text-[#86868B]">
                                步骤 {doneSteps}/{todo.steps.length}
                              </span>
                            )}
                            {todo.remindAt && (
                              <span className="num inline-flex items-center gap-1 text-[#0066CC]">
                                <Bell className="size-3" />
                                {formatClockTime(todo.remindAt)}
                              </span>
                            )}
                            {todo.dueAt && (
                              <span className="num inline-flex items-center gap-1 text-[#86868B]">
                                <Clock className="size-3" />
                                截止 {formatClockTime(todo.dueAt)}
                              </span>
                            )}
                            {todo.urgent && (
                              <span className="text-[11px] font-medium text-[#D70015]">紧急</span>
                            )}
                            {todo.important && (
                              <span className="text-[11px] font-medium text-[#0071E3]">重要</span>
                            )}
                          </div>
                        </div>

                        <button
                          type="button"
                          aria-label={todo.starred ? "取消星标" : "加星标"}
                          onClick={() => void handleToggleTodoStar(todo)}
                          className="grid size-8 shrink-0 place-items-center rounded-full transition-colors hover:bg-black/[.04]"
                        >
                          <Star
                            className={`size-4 ${
                              todo.starred
                                ? "fill-[#B64400] text-[#B64400]"
                                : "text-[#C7C7CC]"
                            }`}
                          />
                        </button>
                      </div>

                      {/* Lightweight Inline Editor */}
                      {isExpanded && (
                        <div className="border-t border-black/[.06] px-4 pt-3 pb-4 space-y-3">
                          <input
                            value={editTitle}
                            onChange={(e) => setEditTitle(e.target.value)}
                            aria-label="编辑待办标题"
                            className="h-9 w-full rounded-xl border border-[#D2D2D7] bg-white px-3 text-sm text-[#1D1D1F] outline-none focus:border-[#0071E3] focus:shadow-[0_0_0_1px_#0071E3]"
                          />

                          <textarea
                            rows={2}
                            value={editNotes}
                            onChange={(e) => setEditNotes(e.target.value)}
                            placeholder="补充备注…"
                            aria-label="编辑待办备注"
                            className="w-full resize-none rounded-xl border border-[#D2D2D7] bg-white px-3 py-2 text-xs leading-relaxed text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:border-[#0071E3] focus:shadow-[0_0_0_1px_#0071E3]"
                          />

                          {/* Sub-Steps */}
                          <div className="space-y-1.5">
                            <div className="text-[11px] font-medium text-[#6E6E73]">子步骤</div>
                            {editSteps.map((step, idx) => (
                              <div key={step.id ?? `step-${idx}`} className="flex items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setEditSteps((prev) =>
                                      prev.map((item, i) =>
                                        i === idx ? { ...item, done: !item.done } : item,
                                      ),
                                    )
                                  }
                                  className="grid size-4 shrink-0 place-items-center rounded-full border border-[#86868B]"
                                >
                                  {step.done && <Check className="size-3 text-[#0071E3]" />}
                                </button>
                                <span
                                  className={`flex-1 text-xs ${
                                    step.done ? "text-[#86868B] line-through" : "text-[#1D1D1F]"
                                  }`}
                                >
                                  {step.title}
                                </span>
                                <button
                                  type="button"
                                  aria-label="删除子步骤"
                                  onClick={() =>
                                    setEditSteps((prev) => prev.filter((_, i) => i !== idx))
                                  }
                                  className="text-[#86868B] hover:text-[#D70015]"
                                >
                                  <X className="size-3.5" />
                                </button>
                              </div>
                            ))}
                            <div className="flex items-center gap-2">
                              <input
                                value={newStepText}
                                onChange={(e) => setNewStepText(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") {
                                    e.preventDefault();
                                    const text = newStepText.trim();
                                    if (!text) return;
                                    setEditSteps((prev) => [...prev, { title: text, done: false }]);
                                    setNewStepText("");
                                  }
                                }}
                                placeholder="新增子步骤并回车…"
                                className="h-8 flex-1 rounded-lg border border-[#D2D2D7] bg-white px-2.5 text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:border-[#0071E3]"
                              />
                              <button
                                type="button"
                                onClick={() => {
                                  const text = newStepText.trim();
                                  if (!text) return;
                                  setEditSteps((prev) => [...prev, { title: text, done: false }]);
                                  setNewStepText("");
                                }}
                                className="h-8 rounded-lg bg-[#E8E8ED] px-2.5 text-xs font-medium text-[#1D1D1F] hover:bg-[#DEDEE3]"
                              >
                                添加步骤
                              </button>
                            </div>
                          </div>

                          {/* Priority & Dates */}
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              onClick={() => setEditUrgent((v) => !v)}
                              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs ${
                                editUrgent
                                  ? "bg-[#FFF0F1] font-medium text-[#D70015]"
                                  : "bg-white text-[#6E6E73]"
                              }`}
                            >
                              <Flame className="size-3" />
                              紧急
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditImportant((v) => !v)}
                              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs ${
                                editImportant
                                  ? "bg-[#EEF5FE] font-medium text-[#0071E3]"
                                  : "bg-white text-[#6E6E73]"
                              }`}
                            >
                              <Flag className="size-3" />
                              重要
                            </button>
                            <label className="inline-flex items-center gap-1 rounded-full bg-white px-2.5 py-1 text-[11px] text-[#6E6E73]">
                              <span>截止</span>
                              <input
                                type="datetime-local"
                                value={editDueLocal}
                                onChange={(e) => setEditDueLocal(e.target.value)}
                                className="num bg-transparent text-[#1D1D1F] outline-none"
                              />
                            </label>
                            <label className="inline-flex items-center gap-1 rounded-full bg-white px-2.5 py-1 text-[11px] text-[#6E6E73]">
                              <span>提醒</span>
                              <input
                                type="datetime-local"
                                value={editRemindLocal}
                                onChange={(e) => setEditRemindLocal(e.target.value)}
                                className="num bg-transparent text-[#1D1D1F] outline-none"
                              />
                            </label>
                          </div>

                          <div className="flex items-center justify-between gap-2 pt-1">
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => void handleRemoveFromToday(todo)}
                                className="text-xs text-[#6E6E73] hover:text-[#1D1D1F]"
                              >
                                移出今日
                              </button>
                              {confirmDeleteTodoId === todo.id ? (
                                <span className="inline-flex items-center gap-1.5 text-xs">
                                  <button
                                    type="button"
                                    onClick={() => void handleDeleteTodo(todo.id)}
                                    className="font-semibold text-[#D70015] hover:underline"
                                  >
                                    确认删除
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteTodoId(null)}
                                    className="text-[#6E6E73]"
                                  >
                                    取消
                                  </button>
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteTodoId(todo.id)}
                                  className="inline-flex items-center gap-1 text-xs text-[#D70015] hover:underline"
                                >
                                  <Trash2 className="size-3" />
                                  删除
                                </button>
                              )}
                            </div>

                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => setExpandedTodoId(null)}
                                className="h-8 rounded-full px-3 text-xs text-[#6E6E73] hover:bg-black/[.04]"
                              >
                                取消
                              </button>
                              <button
                                type="button"
                                disabled={savingEdit || !editTitle.trim()}
                                onClick={() => void handleSaveInlineEdit(todo)}
                                className="h-8 rounded-full bg-[#0071E3] px-4 text-xs font-medium text-white hover:bg-[#0077ED] disabled:opacity-40"
                              >
                                {savingEdit ? "保存中…" : "保存"}
                              </button>
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* Collapsible: 今日建议 (Suggestions) */}
            {suggestionsList.length > 0 && (
              <section className="pt-1">
                <button
                  type="button"
                  onClick={() => setSuggestionsOpen((v) => !v)}
                  className="mb-2 inline-flex items-center gap-1.5 text-xs font-semibold text-[#6E6E73] hover:text-[#1D1D1F]"
                >
                  {suggestionsOpen ? (
                    <ChevronDown className="size-3.5" />
                  ) : (
                    <ChevronRight className="size-3.5" />
                  )}
                  <Sparkles className="size-3.5 text-[#0071E3]" />
                  <span>今日建议</span>
                  <span className="num text-[#86868B]">({suggestionsList.length})</span>
                </button>
                {suggestionsOpen && (
                  <div className="space-y-1.5">
                    {suggestionsList.map((todo) => (
                      <div
                        key={todo.id}
                        className={`flex items-center justify-between gap-3 rounded-xl px-4 py-2.5 ${
                          todo.scope === "personal" ? "bg-[#FAF9F5]" : "bg-[#F5F5F7]"
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[13px] font-medium text-[#1D1D1F]">
                            {todo.title}
                          </div>
                          <div className="mt-0.5 text-[11px] text-[#86868B]">
                            {todo.scope === "personal" ? "个人" : workspaceName}
                            {todo.myDayDate ? ` · 原定 ${todo.myDayDate}` : ""}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleAddSuggestionToToday(todo)}
                          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-white px-3 text-xs font-medium text-[#0066CC] shadow-[var(--sh-card)] transition-colors hover:bg-[#EEF5FE]"
                        >
                          <Plus className="size-3" />
                          加入我的一天
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}

            {/* Collapsible: 已完成 (Completed) */}
            {completedList.length > 0 && (
              <section className="pt-1">
                <button
                  type="button"
                  onClick={() => setCompletedOpen((v) => !v)}
                  className="mb-2 inline-flex items-center gap-1.5 text-xs font-semibold text-[#86868B] hover:text-[#1D1D1F]"
                >
                  {completedOpen ? (
                    <ChevronDown className="size-3.5" />
                  ) : (
                    <ChevronRight className="size-3.5" />
                  )}
                  <span>已完成</span>
                  <span className="num">({completedList.length})</span>
                </button>
                {completedOpen && (
                  <div className="space-y-1.5">
                    {completedList.map((todo) => (
                      <div
                        key={todo.id}
                        className="flex items-center gap-3 rounded-xl bg-[#F5F5F7]/70 px-4 py-2.5 text-sm text-[#86868B]"
                      >
                        <button
                          type="button"
                          aria-label="撤销完成"
                          onClick={() => void handleToggleTodoDone(todo)}
                          className="shrink-0 text-[#86868B] hover:text-[#0071E3]"
                        >
                          <CheckCircle2 className="size-4" />
                        </button>
                        <span className="flex-1 truncate line-through">{todo.title}</span>
                        <span className="text-[11px]">
                          {todo.scope === "personal" ? "个人" : workspaceName}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}

            {/* Collapsible: 定时提醒 (Scheduled Timers Strip) */}
            <section className="border-t border-[#EBEBF0] pt-4">
              <button
                type="button"
                onClick={() => setTimersOpen((v) => !v)}
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#6E6E73] hover:text-[#1D1D1F]"
              >
                {timersOpen ? (
                  <ChevronDown className="size-3.5" />
                ) : (
                  <ChevronRight className="size-3.5" />
                )}
                <Bell className="size-3.5 text-[#0071E3]" />
                <span>定时提醒</span>
                <span className="num text-[#86868B]">({timers.length})</span>
              </button>

              {timersOpen && (
                <div className="mt-3 space-y-2.5">
                  <form
                    onSubmit={(e) => void handleCreateQuickTimer(e)}
                    className="flex flex-wrap items-center gap-2 rounded-xl bg-[#F5F5F7] p-2.5"
                  >
                    <input
                      value={timerTitle}
                      onChange={(e) => setTimerTitle(e.target.value)}
                      placeholder="新建提醒内容…"
                      aria-label="新建定时提醒标题"
                      className="h-8 min-w-[160px] flex-1 rounded-lg bg-white px-2.5 text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:ring-1 focus:ring-[#0071E3]"
                    />
                    <Select
                      value={String(timerDelayMinutes)}
                      onValueChange={(val) => setTimerDelayMinutes(Number(val))}
                    >
                      <SelectTrigger
                        aria-label="提醒延迟时间"
                        className="num h-8 w-auto min-w-[104px] bg-white px-2.5 text-xs hover:bg-white"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="15">15 分钟后</SelectItem>
                        <SelectItem value="30">30 分钟后</SelectItem>
                        <SelectItem value="60">1 小时后</SelectItem>
                        <SelectItem value="180">3 小时后</SelectItem>
                      </SelectContent>
                    </Select>
                    <Select
                      value={timerScope}
                      onValueChange={(val) => setTimerScope(val as TodoScope)}
                    >
                      <SelectTrigger
                        aria-label="提醒归属范围"
                        className="h-8 w-auto min-w-[84px] bg-white px-2.5 text-xs hover:bg-white"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="personal">个人</SelectItem>
                        <SelectItem value="workspace">{workspaceName}</SelectItem>
                      </SelectContent>
                    </Select>
                    <button
                      type="submit"
                      disabled={creatingTimer || !timerTitle.trim()}
                      className="h-8 rounded-full bg-[#0071E3] px-3.5 text-xs font-medium text-white hover:bg-[#0077ED] disabled:opacity-40"
                    >
                      设提醒
                    </button>
                  </form>

                  {timers.length === 0 ? (
                    <div className="px-1 text-xs text-[#86868B]">当前没有待触发的定时提醒。</div>
                  ) : (
                    <div className="divide-y divide-[#EBEBF0] border-t border-[#EBEBF0]">
                      {timers.map((tmr) => (
                        <div
                          key={tmr.id}
                          className="flex items-center justify-between gap-3 py-2.5 text-xs"
                        >
                          <div className="min-w-0 flex-1">
                            <span className="font-medium text-[#1D1D1F]">{tmr.title}</span>
                            <span className="ml-2 text-[#86868B]">
                              {tmr.scope === "personal" ? "个人" : workspaceName}
                            </span>
                          </div>
                          <span className="num shrink-0 text-[#0066CC]">
                            {formatClockTime(tmr.fireAt)}
                          </span>
                          <button
                            type="button"
                            onClick={() => void cancelTimerItem(workspaceId, tmr.id)}
                            className="shrink-0 text-[#86868B] hover:text-[#D70015]"
                          >
                            取消
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </section>
          </div>
        </div>
      )}

    </div>
  );
}
