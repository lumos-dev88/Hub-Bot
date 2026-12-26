/**
 * Hub-Bot Web — Desktop Control-Plane Zustand Store
 *
 * Manages:
 *   - Active right-pane L0 view (`chat` | `actions` | `my-day` | `tables`)
 *   - Workspace-scoped L0 sidebar badge counts (unread actions, open todos, active table rows)
 *   - Slice 2 interactive state: Actions filter/search/detail, My Day / Auto-Quadrant, Timers, Quiet Hours
 *   - Slice 3 interactive state: AI Multi-Dimensional Tables, row CRUD, row detail modal, comments & schema updates
 *   - Global real-time events multiplexed over singleton `/ws` (`workspace_event`) with auto-refresh & cleanup
 */

import { create } from "zustand";
import { HubApiClientError } from "@/lib/auth-api";
import { useMcpStore } from "@/features/mcp/useMcpStore";
import { useNodesStore } from "@/features/nodes/useNodesStore";
import {
  GLOBAL_GROUP_CHANNEL_ID,
  apiAddProjectTableRowComment,
  apiCloseGroupTopic,
  apiCreateProjectTableRow,
  apiCreateTimer,
  apiCreateTodo,
  apiDeleteAction,
  apiDeleteProjectTable,
  apiDeleteProjectTableRow,
  apiDeleteTodo,
  apiFetchActions,
  apiFetchGroupChannels,
  apiFetchGroupMessages,
  apiFetchProjectTableRows,
  apiFetchProjectTables,
  apiFetchQuietHours,
  apiFetchTimers,
  apiFetchTodosMyDay,
  apiFetchTodosQuadrant,
  apiFetchWorkspaceAnnouncements,
  apiGetAction,
  apiGetProjectTableRow,
  apiPatchProjectTableRow,
  apiPostGroupMessage,
  apiPutProjectTable,
  apiReplyAction,
  apiSummarizeGroupTopic,
  apiUpdateAction,
  apiUpdateQuietHours,
  apiUpdateTimer,
  apiUpdateTodo,
  connectGlobalEvents,
  normalizeGroupChannelId,
  type ActionItemRecord,
  type ActionQueueCounts,
  type CloseGroupTopicResult,
  type CommentProjectTableRowResult,
  type CreateProjectTableRowInput,
  type CreateTimerInput,
  type CreateTodoInput,
  type DefineProjectTableInput,
  type GlobalEventsConnectionState,
  type GlobalEventsHandle,
  type GroupBotCursorStatus,
  type GroupChannelSummary,
  type GroupDiscussionTopic,
  type GroupMessageRecord,
  type HubGlobalEvent,
  type ListActionsParams,
  type MyDayTodosView,
  type PatchProjectTableRowInput,
  type PostGroupMessageInput,
  type PostGroupMessageResult,
  type ProjectTableRowDetailResult,
  type ProjectTableRowView,
  type ProjectTableSchema,
  type ProjectTableSummary,
  type QuadrantTodosView,
  type QuietHoursConfig,
  type ReplyActionInput,
  type ReplyActionResult,
  type ScheduledTimerRecord,
  type SummarizeGroupTopicResult,
  type TodoScope,
  type UpdateActionPatch,
  type UpdateQuietHoursInput,
  type UpdateTodoInput,
  type UpsertProjectTableRowResult,
  type WorkspaceAnnouncementRecord,
} from "./api";

export type DesktopView = "chat" | "group" | "actions" | "my-day" | "tables" | "nodes" | "mcp";

export type ActionFilterTab =
  | "all"
  | "decision"
  | "review"
  | "notice"
  | "starred"
  | "snoozed"
  | "archived";

export type MyDaySubView = "today" | "quadrant";
export type TodoScopeFilter = TodoScope | "all";

export interface DesktopSidebarCounts {
  unreadActionCount: number;
  openTodoCount: number;
  activeTableRowCount: number;
  scheduledTimerCount: number;
  announcementCount: number;
  groupUnreadCount: number;
  onlineNodeCount: number;
  enabledMcpCount: number;
}

export interface DesktopDataSlice {
  activeView: DesktopView;
  activeWorkspaceId: string | null;
  eventsConnectionState: GlobalEventsConnectionState;
  loadingOverview: boolean;
  loadingActions: boolean;
  loadingTodos: boolean;
  loadingTables: boolean;
  loadingRowDetail: boolean;
  loadingGroup: boolean;
  lastError: string | null;

  counts: DesktopSidebarCounts;

  // Project Sync Group (`# 项目大群` + L1 `# 部门群` · HUB-18 / HUB-20 / HUB-45)
  activeGroupChannelId: string;
  groupChannels: GroupChannelSummary[];
  groupMessages: GroupMessageRecord[];
  groupLatestSeq: number;
  groupMembers: GroupBotCursorStatus[];
  activeTopics: GroupDiscussionTopic[];
  groupUnreadByChannel: Record<string, number>;
  groupUnreadCount: number;

  // Screen 02 / 02b — Actions
  actionsFilter: ActionFilterTab;
  actionsSearchQuery: string;
  actionCounts: ActionQueueCounts | null;
  actionsPreview: ActionItemRecord[];
  selectedActionId: string | null;
  selectedActionDetail: ActionItemRecord | null;

  // Screen 03 / 04 — My Day, Auto-Quadrant, Timers & Quiet Hours
  myDaySubView: MyDaySubView;
  todoScopeFilter: TodoScopeFilter;
  myDayView: MyDayTodosView | null;
  quadrantView: QuadrantTodosView | null;
  timers: ScheduledTimerRecord[];
  quietHours: QuietHoursConfig | null;

  // Screen 05c / 05b — Project Tables & Row Detail Modal
  tables: ProjectTableSummary[];
  selectedTableId: string | null;
  selectedTableSchema: ProjectTableSchema | null;
  selectedTableRows: ProjectTableRowView[];
  selectedRowId: string | null;
  selectedRowDetail: ProjectTableRowDetailResult | null;
  announcements: WorkspaceAnnouncementRecord[];
}

export interface ConnectWorkspaceEventsCallbacks {
  onWorkspaceUpdated?: () => void;
  onEdgeNodeUpdated?: (
    event: Extract<HubGlobalEvent, { type: "edge_node_updated" }>,
  ) => void;
  onMcpServersUpdated?: (
    event: Extract<HubGlobalEvent, { type: "mcp_servers_updated" }>,
  ) => void;
  baseRetryMs?: number;
  maxRetryMs?: number;
}

export interface DesktopStore extends DesktopDataSlice {
  setActiveView: (view: DesktopView) => void;
  clearLastError: () => void;
  selectTable: (workspaceId: string, tableId: string) => Promise<void>;
  navigateToTableRow: (
    workspaceId: string,
    tableId: string,
    rowId?: string,
  ) => Promise<void>;

  // Actions (Screen 02 / 02b)
  setActionsFilter: (workspaceId: string, filter: ActionFilterTab) => Promise<void>;
  setActionsSearchQuery: (query: string) => void;
  openActionDetail: (workspaceId: string, actionId: string) => Promise<ActionItemRecord | null>;
  closeActionDetail: () => void;
  updateActionItem: (
    workspaceId: string,
    actionId: string,
    patch: UpdateActionPatch,
  ) => Promise<ActionItemRecord>;
  replyToActionItem: (
    workspaceId: string,
    actionId: string,
    input: ReplyActionInput,
  ) => Promise<ReplyActionResult>;
  deleteActionItem: (workspaceId: string, actionId: string) => Promise<void>;

  // My Day / Auto-Quadrant / Timers / Quiet Hours (Screen 03 / 04)
  setMyDaySubView: (workspaceId: string, subView: MyDaySubView) => Promise<void>;
  setTodoScopeFilter: (workspaceId: string, scope: TodoScopeFilter) => Promise<void>;
  refreshQuadrant: (workspaceId: string) => Promise<void>;
  createTodoItem: (workspaceId: string, input: CreateTodoInput) => Promise<void>;
  updateTodoItem: (workspaceId: string, todoId: string, patch: UpdateTodoInput) => Promise<void>;
  deleteTodoItem: (workspaceId: string, todoId: string) => Promise<void>;
  createTimerItem: (workspaceId: string, input: CreateTimerInput) => Promise<void>;
  cancelTimerItem: (workspaceId: string, timerId: string) => Promise<void>;
  saveQuietHours: (input: UpdateQuietHoursInput) => Promise<QuietHoursConfig>;

  // Project Tables & Screen 05b Row Detail Modal (Slice 3)
  openTableRowDetail: (
    workspaceId: string,
    tableId: string,
    rowId: string,
  ) => Promise<ProjectTableRowDetailResult | null>;
  closeTableRowDetail: () => void;
  createTableRow: (
    workspaceId: string,
    tableId: string,
    input: CreateProjectTableRowInput,
  ) => Promise<UpsertProjectTableRowResult>;
  patchTableRow: (
    workspaceId: string,
    tableId: string,
    rowId: string,
    patch: PatchProjectTableRowInput,
  ) => Promise<UpsertProjectTableRowResult>;
  deleteTableRow: (workspaceId: string, tableId: string, rowId: string) => Promise<void>;
  addTableRowComment: (
    workspaceId: string,
    tableId: string,
    rowId: string,
    text: string,
  ) => Promise<CommentProjectTableRowResult>;
  saveTableSchema: (
    workspaceId: string,
    tableId: string,
    input: DefineProjectTableInput,
  ) => Promise<ProjectTableSchema>;
  deleteTable: (workspaceId: string, tableId: string) => Promise<void>;

  // Project Sync Group (HUB-18 / HUB-20 / HUB-45)
  setActiveGroupChannel: (workspaceId: string, channelId: string) => Promise<void>;
  refreshGroupChannels: (workspaceId: string) => Promise<void>;
  refreshGroupMessages: (workspaceId: string, channelId?: string) => Promise<void>;
  postGroupMessage: (
    workspaceId: string,
    input: PostGroupMessageInput,
  ) => Promise<PostGroupMessageResult>;
  summarizeGroupTopic: (
    workspaceId: string,
    topicId: string,
    channelId?: string,
  ) => Promise<SummarizeGroupTopicResult>;
  closeGroupTopic: (
    workspaceId: string,
    topicId: string,
    channelId?: string,
  ) => Promise<CloseGroupTopicResult>;

  // Overview & SSE
  refreshWorkspaceOverview: (workspaceId: string) => Promise<void>;
  refreshActions: (workspaceId: string, opts?: { q?: string; filter?: ActionFilterTab }) => Promise<void>;
  refreshTodos: (workspaceId: string) => Promise<void>;
  refreshTimers: (workspaceId: string) => Promise<void>;
  refreshTables: (workspaceId: string) => Promise<void>;
  refreshAnnouncements: (workspaceId: string) => Promise<void>;
  refreshQuietHours: () => Promise<void>;
  handleGlobalEvent: (
    workspaceId: string,
    event: HubGlobalEvent,
    callbacks?: ConnectWorkspaceEventsCallbacks,
  ) => void;
  connectWorkspaceEvents: (
    workspaceId: string,
    callbacks?: ConnectWorkspaceEventsCallbacks,
  ) => () => void;
  reset: () => void;
}

const EMPTY_COUNTS: DesktopSidebarCounts = {
  unreadActionCount: 0,
  openTodoCount: 0,
  activeTableRowCount: 0,
  scheduledTimerCount: 0,
  announcementCount: 0,
  groupUnreadCount: 0,
  onlineNodeCount: 0,
  enabledMcpCount: 0,
};

const INITIAL_STATE: DesktopDataSlice = {
  activeView: "chat",
  activeWorkspaceId: null,
  eventsConnectionState: "idle",
  loadingOverview: false,
  loadingActions: false,
  loadingTodos: false,
  loadingTables: false,
  loadingRowDetail: false,
  loadingGroup: false,
  lastError: null,
  counts: { ...EMPTY_COUNTS },
  activeGroupChannelId: GLOBAL_GROUP_CHANNEL_ID,
  groupChannels: [],
  groupMessages: [],
  groupLatestSeq: 0,
  groupMembers: [],
  activeTopics: [],
  groupUnreadByChannel: {},
  groupUnreadCount: 0,
  actionsFilter: "all",
  actionsSearchQuery: "",
  actionCounts: null,
  actionsPreview: [],
  selectedActionId: null,
  selectedActionDetail: null,
  myDaySubView: "today",
  todoScopeFilter: "all",
  myDayView: null,
  quadrantView: null,
  timers: [],
  quietHours: null,
  tables: [],
  selectedTableId: null,
  selectedTableSchema: null,
  selectedTableRows: [],
  selectedRowId: null,
  selectedRowDetail: null,
  announcements: [],
};

export function computeActiveTableRowCount(tables: ProjectTableSummary[]): number {
  return tables.reduce(
    (sum, item) =>
      sum +
      (item.statusCounts.todo ?? 0) +
      (item.statusCounts.active ?? 0) +
      (item.statusCounts.review ?? 0),
    0,
  );
}

export function buildActionQueryParams(
  workspaceId: string,
  filter: ActionFilterTab,
  q: string,
): ListActionsParams {
  const params: ListActionsParams = { workspaceId, limit: 50 };
  const trimmedQ = q.trim();
  if (trimmedQ) params.q = trimmedQ;

  switch (filter) {
    case "decision":
    case "review":
    case "notice":
      params.category = filter;
      break;
    case "starred":
      params.starred = true;
      break;
    case "snoozed":
      params.status = "snoozed";
      break;
    case "archived":
      params.status = "archived";
      break;
    default:
      break;
  }
  return params;
}

interface ActiveEventsEntry {
  workspaceId: string;
  handle: GlobalEventsHandle;
  cleanup: () => void;
}

let activeEventsRef: ActiveEventsEntry | null = null;

interface DesktopSliceGenerations {
  actions: number;
  todos: number;
  quadrant: number;
  timers: number;
  tables: number;
  announcements: number;
  quietHours: number;
  selectTable: number;
  actionDetail: number;
  rowDetail: number;
  group: number;
  groupChannels: number;
}

const sliceGen: DesktopSliceGenerations = {
  actions: 0,
  todos: 0,
  quadrant: 0,
  timers: 0,
  tables: 0,
  announcements: 0,
  quietHours: 0,
  selectTable: 0,
  actionDetail: 0,
  rowDetail: 0,
  group: 0,
  groupChannels: 0,
};

function resetSliceGenerations(): void {
  sliceGen.actions = 0;
  sliceGen.todos = 0;
  sliceGen.quadrant = 0;
  sliceGen.timers = 0;
  sliceGen.tables = 0;
  sliceGen.announcements = 0;
  sliceGen.quietHours = 0;
  sliceGen.selectTable = 0;
  sliceGen.actionDetail = 0;
  sliceGen.rowDetail = 0;
  sliceGen.group = 0;
  sliceGen.groupChannels = 0;
}

function sumChannelUnread(map: Record<string, number>): number {
  let total = 0;
  for (const count of Object.values(map)) {
    if (Number.isFinite(count) && count > 0) {
      total += Math.floor(count);
    }
  }
  return total;
}

function clearChannelUnread(
  map: Record<string, number>,
  channelId: string,
): { nextByChannel: Record<string, number>; nextTotal: number } {
  if (!(channelId in map)) {
    return { nextByChannel: map, nextTotal: sumChannelUnread(map) };
  }
  const nextByChannel = { ...map };
  delete nextByChannel[channelId];
  return { nextByChannel, nextTotal: sumChannelUnread(nextByChannel) };
}

export const useDesktopStore = create<DesktopStore>((set, get) => ({
  ...INITIAL_STATE,

  setActiveView: (view) => {
    if (view === "group") {
      const wsId = get().activeWorkspaceId;
      const activeChannelId = normalizeGroupChannelId(get().activeGroupChannelId);
      set((state) => {
        const { nextByChannel, nextTotal } = clearChannelUnread(
          state.groupUnreadByChannel,
          activeChannelId,
        );
        return {
          activeView: view,
          groupUnreadByChannel: nextByChannel,
          groupUnreadCount: nextTotal,
          counts: { ...state.counts, groupUnreadCount: nextTotal },
        };
      });
      if (wsId) {
        void get().refreshGroupMessages(wsId, activeChannelId);
      }
      return;
    }
    set({ activeView: view });
  },

  clearLastError: () => set({ lastError: null }),

  selectTable: async (workspaceId, tableId) => {
    const tablesGen = ++sliceGen.tables;
    const selectGen = ++sliceGen.selectTable;
    ++sliceGen.rowDetail;
    set({
      selectedTableId: tableId,
      selectedTableSchema: null,
      selectedTableRows: [],
      selectedRowId: null,
      selectedRowDetail: null,
      loadingRowDetail: false,
      loadingTables: true,
      lastError: null,
    });
    try {
      const res = await apiFetchProjectTableRows(workspaceId, tableId);
      if (sliceGen.selectTable !== selectGen || sliceGen.tables !== tablesGen) return;
      if (get().activeWorkspaceId !== workspaceId && get().activeWorkspaceId !== null) {
        set({ loadingTables: false });
        return;
      }
      if (get().selectedTableId !== tableId) {
        set({ loadingTables: false });
        return;
      }
      set({
        loadingTables: false,
        selectedTableId: res.table.id,
        selectedTableSchema: res.table,
        selectedTableRows: res.rows,
      });
    } catch (err) {
      if (sliceGen.selectTable !== selectGen || sliceGen.tables !== tablesGen) return;
      set({
        loadingTables: false,
        lastError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  navigateToTableRow: async (workspaceId, tableId, rowId) => {
    const tablesGen = ++sliceGen.tables;
    const selectGen = ++sliceGen.selectTable;
    const rowDetailGen = ++sliceGen.rowDetail;
    const prevState = get();
    const isWorkspaceSwitch =
      prevState.activeWorkspaceId !== null && prevState.activeWorkspaceId !== workspaceId;
    const sameTable =
      !isWorkspaceSwitch &&
      prevState.selectedTableId === tableId &&
      prevState.selectedTableSchema?.id === tableId;

    const cachedRow =
      sameTable && rowId
        ? prevState.selectedTableRows.find((r) => r.id === rowId && r.tableId === tableId)
        : undefined;
    const prevDetail = prevState.selectedRowDetail;
    const optimisticDetail: ProjectTableRowDetailResult | null =
      cachedRow && prevState.selectedTableSchema
        ? {
            workspaceId,
            table: prevState.selectedTableSchema,
            row: cachedRow,
            linkedTasks:
              prevDetail &&
              prevDetail.row.id === rowId &&
              prevDetail.table.id === tableId
                ? prevDetail.linkedTasks
                : [],
          }
        : null;

    const needTableList =
      isWorkspaceSwitch ||
      prevState.tables.length === 0 ||
      !prevState.tables.some((t) => t.table.id === tableId);

    set({
      activeWorkspaceId: workspaceId,
      activeView: "tables",
      selectedTableId: tableId,
      ...(sameTable
        ? {}
        : {
            selectedTableSchema: null,
            selectedTableRows: [],
          }),
      selectedRowId: rowId ?? null,
      selectedRowDetail: optimisticDetail,
      loadingTables: true,
      loadingRowDetail: Boolean(rowId),
      lastError: null,
    });

    try {
      const [tablesRes, rowsRes, detailRes] = await Promise.all([
        needTableList ? apiFetchProjectTables(workspaceId).catch(() => null) : Promise.resolve(null),
        apiFetchProjectTableRows(workspaceId, tableId),
        rowId
          ? apiGetProjectTableRow(workspaceId, tableId, rowId).catch((err: unknown) => ({
              __rowDetailError: err,
            }))
          : Promise.resolve(null),
      ]);

      if (sliceGen.selectTable !== selectGen || sliceGen.tables !== tablesGen) return;
      if (get().activeWorkspaceId && get().activeWorkspaceId !== workspaceId) {
        set({ loadingTables: false, loadingRowDetail: false });
        return;
      }

      const rowDetailFailed =
        detailRes !== null &&
        typeof detailRes === "object" &&
        "__rowDetailError" in detailRes;
      const rowDetailErr = rowDetailFailed
        ? (detailRes as { __rowDetailError: unknown }).__rowDetailError
        : null;
      const resolvedDetail =
        !rowDetailFailed && detailRes ? (detailRes as ProjectTableRowDetailResult) : null;

      const rowDetailStillCurrent =
        sliceGen.rowDetail === rowDetailGen && get().selectedRowId === (rowId ?? null);

      set((state) => ({
        loadingTables: false,
        ...(tablesRes
          ? {
              tables: tablesRes.tables,
              counts: {
                ...state.counts,
                activeTableRowCount: computeActiveTableRowCount(tablesRes.tables),
              },
            }
          : {}),
        selectedTableId: rowsRes.table.id,
        selectedTableSchema: rowsRes.table,
        selectedTableRows: rowsRes.rows,
        ...(rowId && rowDetailStillCurrent
          ? rowDetailFailed
            ? {
                loadingRowDetail: false,
                selectedRowId: null,
                selectedRowDetail: null,
                lastError:
                  rowDetailErr instanceof Error ? rowDetailErr.message : String(rowDetailErr),
              }
            : {
                loadingRowDetail: false,
                selectedRowDetail: resolvedDetail,
              }
          : !rowId
            ? { loadingRowDetail: false }
            : {}),
      }));
    } catch (err) {
      if (sliceGen.selectTable !== selectGen || sliceGen.tables !== tablesGen) return;
      set({
        loadingTables: false,
        loadingRowDetail: false,
        lastError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  // ── Actions (Screen 02 / 02b) ────────────────────────────────────────────

  setActionsFilter: async (workspaceId, filter) => {
    set({ actionsFilter: filter, selectedActionId: null, selectedActionDetail: null });
    await get().refreshActions(workspaceId, { filter });
  },

  setActionsSearchQuery: (query) => set({ actionsSearchQuery: query }),

  openActionDetail: async (workspaceId, actionId) => {
    const gen = ++sliceGen.actionDetail;
    const cached = get().actionsPreview.find((item) => item.id === actionId) ?? null;
    set({
      activeView: "actions",
      selectedActionId: actionId,
      ...(cached ? { selectedActionDetail: cached } : {}),
    });
    try {
      let item = await apiGetAction(actionId, workspaceId);
      if (sliceGen.actionDetail !== gen || get().selectedActionId !== actionId) return item;

      if (item.status === "unread") {
        item = await apiUpdateAction(actionId, { status: "read" }, workspaceId);
        if (sliceGen.actionDetail !== gen) return item;
        if (get().selectedActionId === actionId) {
          set({ selectedActionDetail: item });
        }
        await get().refreshActions(workspaceId);
        if (get().quadrantView) {
          void get().refreshQuadrant(workspaceId);
        }
      } else {
        set({ selectedActionDetail: item });
      }
      return item;
    } catch (err) {
      if (sliceGen.actionDetail !== gen) return cached;
      set({ lastError: err instanceof Error ? err.message : String(err) });
      return cached;
    }
  },

  closeActionDetail: () => set({ selectedActionId: null, selectedActionDetail: null }),

  updateActionItem: async (workspaceId, actionId, patch) => {
    const updated = await apiUpdateAction(actionId, patch, workspaceId);
    set((state) => ({
      actionsPreview: state.actionsPreview.map((item) => (item.id === actionId ? updated : item)),
      selectedActionDetail:
        state.selectedActionId === actionId ? updated : state.selectedActionDetail,
    }));
    await get().refreshActions(workspaceId);
    if (get().quadrantView) {
      void get().refreshQuadrant(workspaceId);
    }
    return updated;
  },

  replyToActionItem: async (workspaceId, actionId, input) => {
    const result = await apiReplyAction(actionId, input, workspaceId);
    set((state) => ({
      actionsPreview: state.actionsPreview.map((item) =>
        item.id === actionId ? result.item : item,
      ),
      selectedActionDetail:
        state.selectedActionId === actionId ? result.item : state.selectedActionDetail,
    }));
    await get().refreshActions(workspaceId);
    if (get().quadrantView) {
      void get().refreshQuadrant(workspaceId);
    }
    return result;
  },

  deleteActionItem: async (workspaceId, actionId) => {
    await apiDeleteAction(actionId, workspaceId);
    set((state) => ({
      actionsPreview: state.actionsPreview.filter((item) => item.id !== actionId),
      selectedActionId: state.selectedActionId === actionId ? null : state.selectedActionId,
      selectedActionDetail:
        state.selectedActionId === actionId ? null : state.selectedActionDetail,
    }));
    await get().refreshActions(workspaceId);
    if (get().quadrantView) {
      void get().refreshQuadrant(workspaceId);
    }
  },

  // ── My Day / Auto-Quadrant / Timers / Quiet Hours (Screen 03 / 04) ───────

  setMyDaySubView: async (workspaceId, subView) => {
    set({ myDaySubView: subView });
    if (subView === "quadrant") {
      await get().refreshQuadrant(workspaceId);
    } else {
      await get().refreshTodos(workspaceId);
    }
  },

  setTodoScopeFilter: async (workspaceId, scope) => {
    set({ todoScopeFilter: scope });
    await Promise.all([
      get().refreshTodos(workspaceId),
      get().myDaySubView === "quadrant" || get().quadrantView
        ? get().refreshQuadrant(workspaceId)
        : Promise.resolve(),
    ]);
  },

  refreshQuadrant: async (workspaceId) => {
    const gen = ++sliceGen.quadrant;
    set({ loadingTodos: true });
    try {
      const scope = get().todoScopeFilter;
      const quadrantView = await apiFetchTodosQuadrant({ scope, workspaceId });
      if (sliceGen.quadrant !== gen) return;
      if (get().activeWorkspaceId && get().activeWorkspaceId !== workspaceId) return;
      set({ quadrantView, loadingTodos: false });
    } catch (err) {
      if (sliceGen.quadrant !== gen) return;
      set({
        loadingTodos: false,
        lastError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  createTodoItem: async (workspaceId, input) => {
    await apiCreateTodo(input);
    await Promise.all([
      get().refreshTodos(workspaceId),
      get().myDaySubView === "quadrant" || get().quadrantView
        ? get().refreshQuadrant(workspaceId)
        : Promise.resolve(),
      input.createTimer || input.remindAt ? get().refreshTimers(workspaceId) : Promise.resolve(),
    ]);
  },

  updateTodoItem: async (workspaceId, todoId, patch) => {
    await apiUpdateTodo(todoId, patch);
    await Promise.all([
      get().refreshTodos(workspaceId),
      get().myDaySubView === "quadrant" || get().quadrantView
        ? get().refreshQuadrant(workspaceId)
        : Promise.resolve(),
      patch.remindAt !== undefined ? get().refreshTimers(workspaceId) : Promise.resolve(),
    ]);
  },

  deleteTodoItem: async (workspaceId, todoId) => {
    await apiDeleteTodo(todoId);
    await Promise.all([
      get().refreshTodos(workspaceId),
      get().myDaySubView === "quadrant" || get().quadrantView
        ? get().refreshQuadrant(workspaceId)
        : Promise.resolve(),
      get().refreshTimers(workspaceId),
    ]);
  },

  createTimerItem: async (workspaceId, input) => {
    await apiCreateTimer(input);
    await get().refreshTimers(workspaceId);
  },

  cancelTimerItem: async (workspaceId, timerId) => {
    await apiUpdateTimer(timerId, { status: "cancelled" });
    await get().refreshTimers(workspaceId);
  },

  saveQuietHours: async (input) => {
    const saved = await apiUpdateQuietHours(input);
    set({ quietHours: saved });
    return saved;
  },

  // ── Project Tables & Screen 05b Modal (Slice 3) ──────────────────────────

  openTableRowDetail: async (workspaceId, tableId, rowId) => {
    const gen = ++sliceGen.rowDetail;
    const cachedSchema = get().selectedTableSchema;
    const schemaMatches = Boolean(cachedSchema && cachedSchema.id === tableId);
    const cachedRow = schemaMatches
      ? get().selectedTableRows.find((r) => r.id === rowId && r.tableId === tableId)
      : undefined;
    const prevDetail = get().selectedRowDetail;
    set({
      selectedRowId: rowId,
      loadingRowDetail: true,
      selectedRowDetail:
        cachedRow && cachedSchema
          ? {
              workspaceId,
              table: cachedSchema,
              row: cachedRow,
              linkedTasks:
                prevDetail?.row.id === rowId && prevDetail.table.id === tableId
                  ? prevDetail.linkedTasks
                  : [],
            }
          : null,
    });
    try {
      const detail = await apiGetProjectTableRow(workspaceId, tableId, rowId);
      if (sliceGen.rowDetail !== gen || get().selectedRowId !== rowId) return detail;
      if (get().activeWorkspaceId && get().activeWorkspaceId !== workspaceId) {
        set({ loadingRowDetail: false });
        return detail;
      }
      set((state) => ({
        loadingRowDetail: false,
        selectedRowDetail: detail,
        selectedTableSchema:
          state.selectedTableId === tableId ? detail.table : state.selectedTableSchema,
      }));
      return detail;
    } catch (err) {
      if (sliceGen.rowDetail !== gen) return get().selectedRowDetail;
      set({
        loadingRowDetail: false,
        lastError: err instanceof Error ? err.message : String(err),
      });
      return get().selectedRowDetail;
    }
  },

  closeTableRowDetail: () =>
    set({ selectedRowId: null, selectedRowDetail: null, loadingRowDetail: false }),

  createTableRow: async (workspaceId, tableId, input) => {
    const res = await apiCreateProjectTableRow(workspaceId, tableId, input);
    set((state) => ({
      selectedTableSchema:
        state.selectedTableId === tableId ? res.table : state.selectedTableSchema,
      selectedTableRows:
        state.selectedTableId === tableId
          ? [res.row, ...state.selectedTableRows.filter((r) => r.id !== res.row.id)]
          : state.selectedTableRows,
    }));
    await get().refreshTables(workspaceId);
    return res;
  },

  patchTableRow: async (workspaceId, tableId, rowId, patch) => {
    const res = await apiPatchProjectTableRow(workspaceId, tableId, rowId, patch);
    set((state) => ({
      selectedTableSchema:
        state.selectedTableId === tableId ? res.table : state.selectedTableSchema,
      selectedTableRows: state.selectedTableRows.map((r) => (r.id === rowId ? res.row : r)),
      selectedRowDetail:
        state.selectedRowDetail && state.selectedRowDetail.row.id === rowId
          ? { ...state.selectedRowDetail, table: res.table, row: res.row }
          : state.selectedRowDetail,
    }));
    await Promise.all([
      get().refreshTables(workspaceId),
      res.archivedActionIds && res.archivedActionIds.length > 0
        ? get().refreshActions(workspaceId)
        : Promise.resolve(),
    ]);
    return res;
  },

  deleteTableRow: async (workspaceId, tableId, rowId) => {
    await apiDeleteProjectTableRow(workspaceId, tableId, rowId);
    set((state) => ({
      selectedTableRows: state.selectedTableRows.filter((r) => r.id !== rowId),
      selectedRowId: state.selectedRowId === rowId ? null : state.selectedRowId,
      selectedRowDetail:
        state.selectedRowDetail?.row.id === rowId ? null : state.selectedRowDetail,
    }));
    await get().refreshTables(workspaceId);
  },

  addTableRowComment: async (workspaceId, tableId, rowId, text) => {
    const res = await apiAddProjectTableRowComment(workspaceId, tableId, rowId, text);
    set((state) => ({
      selectedTableRows: state.selectedTableRows.map((r) => (r.id === rowId ? res.row : r)),
      selectedRowDetail:
        state.selectedRowDetail && state.selectedRowDetail.row.id === rowId
          ? { ...state.selectedRowDetail, table: res.table, row: res.row }
          : state.selectedRowDetail,
    }));
    await get().refreshTables(workspaceId);
    return res;
  },

  saveTableSchema: async (workspaceId, tableId, input) => {
    const schema = await apiPutProjectTable(workspaceId, tableId, input);
    set({ selectedTableId: schema.id, selectedTableSchema: schema });
    await get().refreshTables(workspaceId);
    return schema;
  },

  deleteTable: async (workspaceId, tableId) => {
    await apiDeleteProjectTable(workspaceId, tableId);
    set((state) => ({
      selectedTableId: state.selectedTableId === tableId ? null : state.selectedTableId,
      selectedTableSchema:
        state.selectedTableId === tableId ? null : state.selectedTableSchema,
      selectedTableRows: state.selectedTableId === tableId ? [] : state.selectedTableRows,
      selectedRowId: state.selectedTableId === tableId ? null : state.selectedRowId,
      selectedRowDetail:
        state.selectedTableId === tableId ? null : state.selectedRowDetail,
    }));
    await get().refreshTables(workspaceId);
  },

  // ── Refresh & Global SSE ─────────────────────────────────────────────────

  refreshActions: async (workspaceId, opts) => {
    const gen = ++sliceGen.actions;
    set({ loadingActions: true });
    try {
      const filter = opts?.filter ?? get().actionsFilter;
      const q = opts?.q ?? get().actionsSearchQuery;
      const res = await apiFetchActions(buildActionQueryParams(workspaceId, filter, q));
      if (sliceGen.actions !== gen) return;
      if (get().activeWorkspaceId && get().activeWorkspaceId !== workspaceId) return;

      const selectedId = get().selectedActionId;
      let nextSelectedDetail = get().selectedActionDetail;
      if (selectedId) {
        const hitInList = res.items.find((item) => item.id === selectedId);
        if (hitInList) {
          nextSelectedDetail = hitInList;
        } else {
          try {
            nextSelectedDetail = await apiGetAction(selectedId, workspaceId);
          } catch {
            // keep existing detail snapshot if transiently filtered out
          }
          if (sliceGen.actions !== gen) return;
        }
      }

      set((state) => ({
        loadingActions: false,
        actionCounts: res.counts,
        actionsPreview: res.items,
        selectedActionDetail: nextSelectedDetail,
        counts: {
          ...state.counts,
          unreadActionCount: res.counts.unread,
        },
      }));
    } catch (err) {
      if (sliceGen.actions !== gen) return;
      set({
        loadingActions: false,
        lastError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  refreshTodos: async (workspaceId) => {
    const gen = ++sliceGen.todos;
    set({ loadingTodos: true });
    try {
      const scope = get().todoScopeFilter;
      const myDay = await apiFetchTodosMyDay({ scope, workspaceId });
      if (sliceGen.todos !== gen) return;
      if (get().activeWorkspaceId && get().activeWorkspaceId !== workspaceId) return;
      set((state) => ({
        loadingTodos: false,
        myDayView: myDay,
        counts: {
          ...state.counts,
          openTodoCount: scope === "all" ? myDay.counts.open : state.counts.openTodoCount,
        },
      }));
    } catch (err) {
      if (sliceGen.todos !== gen) return;
      set({
        loadingTodos: false,
        lastError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  refreshTimers: async (workspaceId) => {
    const gen = ++sliceGen.timers;
    try {
      const timers = await apiFetchTimers({ workspaceId, status: "scheduled" });
      if (sliceGen.timers !== gen) return;
      if (get().activeWorkspaceId && get().activeWorkspaceId !== workspaceId) return;
      set((state) => ({
        timers,
        counts: {
          ...state.counts,
          scheduledTimerCount: timers.length,
        },
      }));
    } catch (err) {
      if (sliceGen.timers !== gen) return;
      set({ lastError: err instanceof Error ? err.message : String(err) });
    }
  },

  refreshTables: async (workspaceId) => {
    const gen = ++sliceGen.tables;
    set({ loadingTables: true });
    try {
      const { tables } = await apiFetchProjectTables(workspaceId);
      if (sliceGen.tables !== gen) return;
      if (get().activeWorkspaceId && get().activeWorkspaceId !== workspaceId) {
        set({ loadingTables: false });
        return;
      }

      const currentSelected = get().selectedTableId;
      const targetTableId =
        currentSelected && tables.some((t) => t.table.id === currentSelected)
          ? currentSelected
          : tables[0]?.table.id ?? null;

      let selectedTableSchema: ProjectTableSchema | null = null;
      let selectedTableRows: ProjectTableRowView[] = [];
      let nextRowDetail = get().selectedRowDetail;
      let nextRowId = get().selectedRowId;
      let rowDetailGen = sliceGen.rowDetail;

      if (targetTableId) {
        try {
          const rowsRes = await apiFetchProjectTableRows(workspaceId, targetTableId);
          if (sliceGen.tables !== gen) return;
          selectedTableSchema = rowsRes.table;
          selectedTableRows = rowsRes.rows;
        } catch {
          if (sliceGen.tables !== gen) return;
          selectedTableSchema =
            tables.find((t) => t.table.id === targetTableId)?.table ?? null;
        }

        if (nextRowId) {
          if (selectedTableRows.some((r) => r.id === nextRowId)) {
            rowDetailGen = ++sliceGen.rowDetail;
            try {
              nextRowDetail = await apiGetProjectTableRow(workspaceId, targetTableId, nextRowId);
              if (sliceGen.tables !== gen) return;
            } catch {
              const hit = selectedTableRows.find((r) => r.id === nextRowId);
              if (hit && selectedTableSchema && nextRowDetail) {
                nextRowDetail = { ...nextRowDetail, table: selectedTableSchema, row: hit };
              }
            }
          } else {
            nextRowId = null;
            nextRowDetail = null;
          }
        }
      } else {
        nextRowId = null;
        nextRowDetail = null;
      }

      if (sliceGen.tables !== gen) return;
      if (get().activeWorkspaceId && get().activeWorkspaceId !== workspaceId) {
        set({ loadingTables: false });
        return;
      }
      const rowDetailStillCurrent = sliceGen.rowDetail === rowDetailGen;
      set((state) => ({
        loadingTables: false,
        lastError: null,
        tables,
        selectedTableId: targetTableId,
        selectedTableSchema,
        selectedTableRows,
        ...(rowDetailStillCurrent
          ? {
              selectedRowId: nextRowId,
              selectedRowDetail: nextRowDetail,
            }
          : {}),
        counts: {
          ...state.counts,
          activeTableRowCount: computeActiveTableRowCount(tables),
        },
      }));
    } catch (err) {
      if (sliceGen.tables !== gen) return;
      set({
        loadingTables: false,
        lastError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  refreshAnnouncements: async (workspaceId) => {
    const gen = ++sliceGen.announcements;
    try {
      const res = await apiFetchWorkspaceAnnouncements(workspaceId);
      if (sliceGen.announcements !== gen) return;
      if (get().activeWorkspaceId && get().activeWorkspaceId !== workspaceId) return;
      set((state) => ({
        announcements: res.announcements,
        counts: {
          ...state.counts,
          announcementCount: res.announcements.length,
        },
      }));
    } catch (err) {
      if (sliceGen.announcements !== gen) return;
      set({ lastError: err instanceof Error ? err.message : String(err) });
    }
  },

  refreshQuietHours: async () => {
    const gen = ++sliceGen.quietHours;
    try {
      const quietHours = await apiFetchQuietHours();
      if (sliceGen.quietHours !== gen) return;
      set({ quietHours });
    } catch {
      // non-fatal optional preference fetch
    }
  },

  setActiveGroupChannel: async (workspaceId, channelId) => {
    const targetChannelId = normalizeGroupChannelId(channelId);
    const prevChannelId = normalizeGroupChannelId(get().activeGroupChannelId);
    const changed = prevChannelId !== targetChannelId;
    set((state) => {
      const { nextByChannel, nextTotal } = clearChannelUnread(
        state.groupUnreadByChannel,
        targetChannelId,
      );
      return {
        activeGroupChannelId: targetChannelId,
        groupUnreadByChannel: nextByChannel,
        groupUnreadCount: nextTotal,
        counts: { ...state.counts, groupUnreadCount: nextTotal },
        ...(changed
          ? {
              groupMessages: [],
              groupLatestSeq: 0,
              groupMembers: [],
              activeTopics: [],
            }
          : {}),
      };
    });
    await get().refreshGroupMessages(workspaceId, targetChannelId);
  },

  refreshGroupChannels: async (workspaceId) => {
    const gen = ++sliceGen.groupChannels;
    try {
      const res = await apiFetchGroupChannels(workspaceId);
      if (sliceGen.groupChannels !== gen) return;
      if (get().activeWorkspaceId && get().activeWorkspaceId !== workspaceId) return;
      set({ groupChannels: res.channels });
    } catch (err) {
      if (sliceGen.groupChannels !== gen) return;
      set({ lastError: err instanceof Error ? err.message : String(err) });
    }
  },

  refreshGroupMessages: async (workspaceId, channelId) => {
    const targetChannelId = normalizeGroupChannelId(channelId ?? get().activeGroupChannelId);
    const gen = ++sliceGen.group;
    set({ loadingGroup: true });
    try {
      const res = await apiFetchGroupMessages(workspaceId, {
        channelId: targetChannelId,
        limit: 100,
      });
      if (sliceGen.group !== gen) return;
      if (get().activeWorkspaceId && get().activeWorkspaceId !== workspaceId) return;
      if (normalizeGroupChannelId(get().activeGroupChannelId) !== targetChannelId) return;
      set((state) => {
        const shouldClearActiveUnread =
          state.activeView === "group" &&
          (state.groupUnreadByChannel[targetChannelId] ?? 0) > 0;
        const unreadPatch = shouldClearActiveUnread
          ? (() => {
              const { nextByChannel, nextTotal } = clearChannelUnread(
                state.groupUnreadByChannel,
                targetChannelId,
              );
              return {
                groupUnreadByChannel: nextByChannel,
                groupUnreadCount: nextTotal,
                counts: { ...state.counts, groupUnreadCount: nextTotal },
              };
            })()
          : {};
        return {
          loadingGroup: false,
          groupMessages: res.messages,
          groupLatestSeq: res.latestSeq,
          groupMembers: res.members,
          activeTopics: res.activeTopics ?? [],
          ...(Array.isArray(res.channels) ? { groupChannels: res.channels } : {}),
          ...unreadPatch,
        };
      });
    } catch (err) {
      if (sliceGen.group !== gen) return;
      if (
        targetChannelId !== GLOBAL_GROUP_CHANNEL_ID &&
        err instanceof HubApiClientError &&
        err.status === 404
      ) {
        await get().setActiveGroupChannel(workspaceId, GLOBAL_GROUP_CHANNEL_ID);
        return;
      }
      set({
        loadingGroup: false,
        lastError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  postGroupMessage: async (workspaceId, input) => {
    const targetChannelId = normalizeGroupChannelId(
      input.channelId ?? get().activeGroupChannelId,
    );
    const res = await apiPostGroupMessage(workspaceId, {
      ...input,
      channelId: targetChannelId,
    });
    if (normalizeGroupChannelId(get().activeGroupChannelId) === targetChannelId) {
      set((state) => {
        const exists = state.groupMessages.some((m) => m.id === res.message.id);
        const nextMessages = exists
          ? state.groupMessages.map((m) => (m.id === res.message.id ? res.message : m))
          : [...state.groupMessages, res.message].sort((a, b) => a.seq - b.seq);
        const nextTopics = res.topic
          ? [res.topic, ...state.activeTopics.filter((t) => t.id !== res.topic!.id)]
          : state.activeTopics;
        return {
          groupMessages: nextMessages,
          groupLatestSeq: Math.max(state.groupLatestSeq, res.latestSeq),
          activeTopics: nextTopics,
        };
      });
      void get().refreshGroupMessages(workspaceId, targetChannelId);
    }
    return res;
  },

  summarizeGroupTopic: async (workspaceId, topicId, channelId) => {
    const targetChannelId = normalizeGroupChannelId(
      channelId ?? get().activeGroupChannelId,
    );
    const res = await apiSummarizeGroupTopic(workspaceId, topicId, targetChannelId);
    if (normalizeGroupChannelId(get().activeGroupChannelId) === targetChannelId) {
      set((state) => ({
        activeTopics: [res.topic, ...state.activeTopics.filter((t) => t.id !== res.topic.id)],
      }));
      void get().refreshGroupMessages(workspaceId, targetChannelId);
    }
    return res;
  },

  closeGroupTopic: async (workspaceId, topicId, channelId) => {
    const targetChannelId = normalizeGroupChannelId(
      channelId ?? get().activeGroupChannelId,
    );
    const res = await apiCloseGroupTopic(workspaceId, topicId, targetChannelId);
    if (normalizeGroupChannelId(get().activeGroupChannelId) === targetChannelId) {
      set((state) => ({
        activeTopics: [res.topic, ...state.activeTopics.filter((t) => t.id !== res.topic.id)],
      }));
      void get().refreshGroupMessages(workspaceId, targetChannelId);
    }
    return res;
  },

  refreshWorkspaceOverview: async (workspaceId) => {
    const isWorkspaceSwitch = get().activeWorkspaceId !== workspaceId;
    set((state) => ({
      activeWorkspaceId: workspaceId,
      loadingOverview: true,
      lastError: null,
      ...(isWorkspaceSwitch
        ? {
            selectedActionId: null,
            selectedActionDetail: null,
            quadrantView: null,
            selectedTableId: null,
            selectedTableSchema: null,
            selectedTableRows: [],
            selectedRowId: null,
            selectedRowDetail: null,
            activeGroupChannelId: GLOBAL_GROUP_CHANNEL_ID,
            groupChannels: [],
            groupMessages: [],
            groupLatestSeq: 0,
            groupMembers: [],
            activeTopics: [],
            groupUnreadByChannel: {},
            groupUnreadCount: 0,
            counts: { ...state.counts, groupUnreadCount: 0 },
          }
        : {}),
    }));

    await Promise.all([
      get().refreshActions(workspaceId),
      get().refreshTodos(workspaceId),
      get().myDaySubView === "quadrant" ? get().refreshQuadrant(workspaceId) : Promise.resolve(),
      get().refreshTimers(workspaceId),
      get().refreshTables(workspaceId),
      get().refreshAnnouncements(workspaceId),
      get().refreshGroupMessages(workspaceId),
      get().refreshQuietHours(),
    ]);

    if (get().activeWorkspaceId === workspaceId) {
      set({ loadingOverview: false });
    }
  },

  handleGlobalEvent: (workspaceId, event, callbacks) => {
    if (
      (event.type === "action_updated" ||
        event.type === "todo_updated" ||
        event.type === "timer_updated" ||
        event.type === "table_updated") &&
      event.workspaceId &&
      event.workspaceId !== workspaceId
    ) {
      return;
    }
    if (event.type === "action_updated") {
      void get().refreshActions(workspaceId);
      if (get().quadrantView || get().activeView === "my-day") {
        void get().refreshQuadrant(workspaceId);
      }
      return;
    }
    if (event.type === "todo_updated") {
      void get().refreshTodos(workspaceId);
      if (get().quadrantView || get().activeView === "my-day") {
        void get().refreshQuadrant(workspaceId);
      }
      return;
    }
    if (event.type === "timer_updated") {
      void get().refreshTimers(workspaceId);
      return;
    }
    if (event.type === "table_updated") {
      void get().refreshTables(workspaceId);
      return;
    }
    if (event.type === "group_message_created") {
      if (event.workspaceId !== workspaceId) return;
      const eventChannelId = normalizeGroupChannelId(event.channelId);
      const currentChannelId = normalizeGroupChannelId(get().activeGroupChannelId);
      const isViewingChannel =
        get().activeView === "group" && currentChannelId === eventChannelId;

      if (!isViewingChannel) {
        set((state) => {
          const nextByChannel = {
            ...state.groupUnreadByChannel,
            [eventChannelId]: (state.groupUnreadByChannel[eventChannelId] ?? 0) + 1,
          };
          const nextTotal = sumChannelUnread(nextByChannel);
          return {
            groupUnreadByChannel: nextByChannel,
            groupUnreadCount: nextTotal,
            counts: { ...state.counts, groupUnreadCount: nextTotal },
            groupChannels: state.groupChannels.map((ch) =>
              ch.id === eventChannelId
                ? { ...ch, latestSeq: Math.max(ch.latestSeq, event.seq) }
                : ch,
            ),
          };
        });
      }

      if (currentChannelId === eventChannelId) {
        void get().refreshGroupMessages(workspaceId, eventChannelId);
      }
      return;
    }
    if (event.type === "group_topic_updated") {
      if (event.workspaceId !== workspaceId) return;
      const eventChannelId = normalizeGroupChannelId(event.channelId);
      if (normalizeGroupChannelId(get().activeGroupChannelId) !== eventChannelId) {
        return;
      }
      set((state) => ({
        activeTopics: state.activeTopics.map((t) =>
          t.id === event.topicId
            ? { ...t, status: event.status, round: event.round, updatedAt: event.ts }
            : t,
        ),
      }));
      void get().refreshGroupMessages(workspaceId, eventChannelId);
      return;
    }
    if (event.type === "edge_node_updated") {
      void useNodesStore.getState().refreshNodes();
      callbacks?.onEdgeNodeUpdated?.(event);
      return;
    }
    if (event.type === "mcp_servers_updated") {
      void useMcpStore.getState().refreshServers();
      callbacks?.onMcpServersUpdated?.(event);
      return;
    }
    if (event.type === "workspace_updated") {
      void get().refreshAnnouncements(workspaceId);
      callbacks?.onWorkspaceUpdated?.();
    }
  },

  connectWorkspaceEvents: (workspaceId, callbacks) => {
    if (activeEventsRef) {
      const prevCleanup = activeEventsRef.cleanup;
      activeEventsRef = null;
      prevCleanup();
    }

    let disposed = false;
    void get().refreshWorkspaceOverview(workspaceId);

    const handle = connectGlobalEvents(workspaceId, {
      baseRetryMs: callbacks?.baseRetryMs,
      maxRetryMs: callbacks?.maxRetryMs,
      onConnectionChange: (connState) => {
        if (!disposed) {
          set({ eventsConnectionState: connState });
        }
      },
      onReconnect: () => {
        if (!disposed && get().activeWorkspaceId === workspaceId) {
          void get().refreshWorkspaceOverview(workspaceId);
          if (get().activeView === "nodes" || useNodesStore.getState().nodes.length > 0) {
            void useNodesStore.getState().refreshNodes();
          }
          if (get().activeView === "mcp" || useMcpStore.getState().servers.length > 0) {
            void useMcpStore.getState().refreshServers();
          }
        }
      },
      onEvent: (event) => {
        if (disposed) return;
        get().handleGlobalEvent(workspaceId, event, callbacks);
      },
    });

    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      handle.close();
      set({ eventsConnectionState: "closed" });
      if (activeEventsRef?.cleanup === cleanup) {
        activeEventsRef = null;
      }
    };

    activeEventsRef = { workspaceId, handle, cleanup };
    return cleanup;
  },

  reset: () => {
    if (activeEventsRef) {
      const prevCleanup = activeEventsRef.cleanup;
      activeEventsRef = null;
      prevCleanup();
    }
    resetSliceGenerations();
    set({
      ...INITIAL_STATE,
      counts: { ...EMPTY_COUNTS },
    });
  },
}));

useNodesStore.subscribe((state) => {
  const nextOnline = state.nodes.filter((n) => n.online).length;
  if (useDesktopStore.getState().counts.onlineNodeCount !== nextOnline) {
    useDesktopStore.setState((prev) => ({
      counts: { ...prev.counts, onlineNodeCount: nextOnline },
    }));
  }
});

useMcpStore.subscribe((state) => {
  const nextEnabled = state.servers.filter((s) => s.enabled).length;
  if (useDesktopStore.getState().counts.enabledMcpCount !== nextEnabled) {
    useDesktopStore.setState((prev) => ({
      counts: { ...prev.counts, enabledMcpCount: nextEnabled },
    }));
  }
});
