import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  HUB_AUTH_EVENT,
  HubApiClientError,
  emitAuthState,
  resetAuthEventState,
  setDashboardBearerToken,
} from "@/lib/auth-api";
import { resetHubWsForTests } from "@/lib/hub-ws";
import { connectBotWs } from "@/features/bots/api";
import {
  apiAddProjectTableRowComment,
  apiCreateProjectTableRow,
  apiCreateTimer,
  apiCreateTodo,
  apiDeleteAction,
  apiDeleteProjectTable,
  apiDeleteProjectTableRow,
  apiDeleteTimer,
  apiDeleteTodo,
  apiDeleteWorkspaceAnnouncement,
  apiFetchActions,
  apiFetchGroupChannels,
  apiFetchGroupMessages,
  apiFetchProjectTableRows,
  apiFetchProjectTables,
  apiFetchQuietHours,
  apiFetchTimers,
  apiFetchTodosAll,
  apiFetchTodosMyDay,
  apiFetchTodosQuadrant,
  apiFetchWorkspaceAnnouncements,
  apiGetAction,
  apiGetProjectTableRow,
  apiPatchProjectTableRow,
  apiPostGroupMessage,
  apiPutProjectTable,
  apiPutWorkspaceAnnouncement,
  apiReplyAction,
  apiUpdateAction,
  apiUpdateQuietHours,
  apiUpdateTimer,
  apiUpdateTodo,
  connectGlobalEvents,
  type ActionItemRecord,
  type HubGlobalEvent,
  type ProjectTableRowView,
  type ProjectTableSchema,
  type ScheduledTimerRecord,
  type TodoItemRecord,
  type WorkspaceAnnouncementRecord,
} from "./api";
import { computeActiveTableRowCount, useDesktopStore } from "./useDesktopStore";

const originalFetch = globalThis.fetch;
const originalWebSocket = globalThis.WebSocket;

class MockWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readonly url: string;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  sent: string[] = [];
  closeCalls = 0;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  open(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  receive(payload: object): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  triggerClose(code = 1006): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code });
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code = 1000): void {
    this.closeCalls += 1;
    if (this.readyState !== MockWebSocket.CLOSED) {
      this.readyState = MockWebSocket.CLOSED;
      this.onclose?.({ code });
    }
  }
}

function envelopeOk<T>(data: T, status = 200, requestId = "req_desktop_001"): Response {
  return Response.json(
    { ok: true, data, requestId },
    { status, headers: { "X-Request-Id": requestId } },
  );
}

function envelopeError(
  status: number,
  code: string,
  message: string,
  requestId = "req_desktop_err",
): Response {
  return Response.json(
    { ok: false, error: { code, message }, requestId },
    { status, headers: { "X-Request-Id": requestId } },
  );
}

function mockFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    return await handler(url, init);
  }) as typeof fetch;
}

function captureAuthEvents(): {
  events: Array<{ required?: boolean; message?: string }>;
  dispose: () => void;
} {
  const target: EventTarget =
    typeof window !== "undefined" && typeof window.addEventListener === "function"
      ? window
      : globalThis;
  const events: Array<{ required?: boolean; message?: string }> = [];
  const listener = (ev: Event) => {
    const detail = (ev as CustomEvent<{ required?: boolean; message?: string }>).detail ?? {};
    events.push(detail);
  };
  target.addEventListener(HUB_AUTH_EVENT, listener);
  return {
    events,
    dispose: () => target.removeEventListener(HUB_AUTH_EVENT, listener),
  };
}

function sampleAction(id = "act-1"): ActionItemRecord {
  return {
    id,
    workspaceId: "ws-hub",
    category: "review",
    status: "unread",
    starred: false,
    fromBotId: "bot-l1",
    fromBotName: "项目架构师",
    fromTier: "leader",
    subject: "HUB-5 Slice 1 提审",
    body: "请验收桌面骨架",
    replies: [],
    createdAt: "2026-12-25T08:00:00.000Z",
    updatedAt: "2026-12-25T08:00:00.000Z",
  };
}

function sampleTodo(id = "todo-1"): TodoItemRecord {
  return {
    id,
    scope: "personal",
    title: "复核设计稿",
    steps: [{ id: "s1", title: "看截图", done: false }],
    status: "open",
    myDayDate: "2026-12-25",
    starred: true,
    repeatRule: "none",
    urgent: true,
    important: true,
    source: "desktop",
    createdAt: "2026-12-25T08:00:00.000Z",
    updatedAt: "2026-12-25T08:00:00.000Z",
  };
}

function sampleTimer(id = "tmr-1"): ScheduledTimerRecord {
  return {
    id,
    scope: "workspace",
    workspaceId: "ws-hub",
    creatorBotId: "human",
    kind: "notify_user",
    title: "下午复盘",
    message: "核对 Slice 1",
    fireAt: "2026-12-25T10:00:00.000Z",
    repeatRule: "none",
    status: "scheduled",
    createdAt: "2026-12-25T08:00:00.000Z",
    updatedAt: "2026-12-25T08:00:00.000Z",
  };
}

function sampleTableSchema(id = "roadmap"): ProjectTableSchema {
  return {
    id,
    workspaceId: "ws-hub",
    name: "需求研发表",
    codePrefix: "HUB",
    nextSeq: 6,
    schemaVersion: 2,
    statusOptions: [
      { id: "todo", label: "已排期", semantic: "todo", tone: "neutral" },
      { id: "active", label: "进行中", semantic: "active", tone: "blue" },
      { id: "review", label: "待我验收", semantic: "review", tone: "orange" },
      { id: "done", label: "已完成", semantic: "done", tone: "neutral" },
    ],
    columns: [
      {
        key: "milestone",
        label: "里程碑",
        type: "single_select",
        options: [{ id: "m2", label: "M2 桌面能力", tone: "blue" }],
      },
    ],
    defaultGroupBy: "milestone",
    createdByBotId: "bot-l1",
    createdByName: "项目架构师",
    createdAt: "2026-12-25T07:00:00.000Z",
    updatedAt: "2026-12-25T08:00:00.000Z",
  };
}

function sampleTableRow(id = "row-5"): ProjectTableRowView {
  return {
    id,
    tableId: "roadmap",
    workspaceId: "ws-hub",
    code: "HUB-5",
    title: "桌面端苹果双栏骨架",
    statusId: "active",
    statusSemantic: "active",
    statusLabel: "进行中",
    cells: { milestone: "m2" },
    ownerBotId: "bot-fe",
    ownerName: "hub前端",
    comments: [],
    linkedTasksSummary: {
      total: 1,
      pending: 0,
      inProgress: 1,
      review: 0,
      completed: 0,
      blocked: 0,
    },
    createdAt: "2026-12-25T08:00:00.000Z",
    updatedAt: "2026-12-25T08:00:00.000Z",
  };
}

function sampleAnnouncement(key = "onboarding/hub-bot-rules"): WorkspaceAnnouncementRecord {
  return {
    key,
    workspaceId: "ws-hub",
    title: "研发规范",
    body: "所有 API 走 ApiEnvelope",
    pinnedForNewBots: true,
    createdByBotId: "bot-l1",
    createdByName: "项目架构师",
    version: 1,
    createdAt: "2026-12-25T07:00:00.000Z",
    updatedAt: "2026-12-25T08:00:00.000Z",
    readBy: {},
  };
}

beforeEach(() => {
  MockWebSocket.instances = [];
  resetHubWsForTests();
  (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
    MockWebSocket as unknown as typeof WebSocket;
});

afterEach(() => {
  useDesktopStore.getState().reset();
  resetHubWsForTests();
  globalThis.fetch = originalFetch;
  globalThis.WebSocket = originalWebSocket;
  setDashboardBearerToken("");
  resetAuthEventState();
});

describe("Desktop control-plane REST API client", () => {
  test("1) wraps actions, todos, timers, quiet-hours, announcements, and project tables via ApiEnvelope", async () => {
    const seen: Array<{ method: string; url: string; body?: string; auth?: string | null }> = [];
    setDashboardBearerToken("tok-desktop-1");

    const act = sampleAction();
    const todo = sampleTodo();
    const timer = sampleTimer();
    const schema = sampleTableSchema();
    const row = sampleTableRow();
    const ann = sampleAnnouncement();

    mockFetch((url, init) => {
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      seen.push({
        method,
        url,
        body: typeof init?.body === "string" ? init.body : undefined,
        auth: headers.get("Authorization"),
      });

      if (url.startsWith("/api/actions?") && method === "GET") {
        return envelopeOk({
          workspaceId: "ws-hub",
          items: [act],
          total: 1,
          counts: {
            all: 1,
            unread: 1,
            decision: 0,
            review: 1,
            notice: 0,
            archived: 0,
            starred: 0,
            snoozed: 0,
          },
        });
      }
      if (url === "/api/actions/act-1?workspaceId=ws-hub" && method === "GET") {
        return envelopeOk({ item: act });
      }
      if (url === "/api/actions/act-1?workspaceId=ws-hub" && method === "PATCH") {
        return envelopeOk({ item: { ...act, starred: true } });
      }
      if (url === "/api/actions/act-1/reply?workspaceId=ws-hub" && method === "POST") {
        return envelopeOk({
          item: { ...act, status: "archived" },
          reply: {
            id: "r1",
            ts: "2026-12-25T08:05:00.000Z",
            from: "human",
            text: "通过",
            channel: "desktop",
          },
          wakeDispatched: true,
        });
      }
      if (url === "/api/actions/act-1?workspaceId=ws-hub" && method === "DELETE") {
        return envelopeOk({ deleted: true, actionId: "act-1" });
      }
      if (url.startsWith("/api/todos?view=all") && method === "GET") {
        return envelopeOk({ view: "all", todos: [todo] });
      }
      if (url.startsWith("/api/todos?view=my-day") && method === "GET") {
        return envelopeOk({
          view: "my-day",
          date: "2026-12-25",
          scope: "all",
          workspaceId: "ws-hub",
          open: [todo],
          completed: [],
          suggestions: [],
          counts: { open: 1, completed: 0, suggestions: 0 },
        });
      }
      if (url.startsWith("/api/todos?view=quadrant") && method === "GET") {
        return envelopeOk({
          view: "quadrant",
          scope: "all",
          workspaceId: "ws-hub",
          q1_do_now: [{ quadrant: "q1_do_now", itemType: "todo", id: todo.id, title: todo.title, scope: "personal", todo }],
          q2_schedule: [],
          q3_delegated: [],
          q4_later: [],
          counts: { q1_do_now: 1, q2_schedule: 0, q3_delegated: 0, q4_later: 0, total: 1 },
        });
      }
      if (url === "/api/todos" && method === "POST") {
        return envelopeOk({ todo }, 201);
      }
      if (url === "/api/todos/todo-1" && method === "PATCH") {
        return envelopeOk({ todo: { ...todo, status: "done" } });
      }
      if (url === "/api/todos/todo-1" && method === "DELETE") {
        return envelopeOk({ deleted: true, todoId: "todo-1" });
      }
      if (url.startsWith("/api/timers") && method === "GET") {
        return envelopeOk({ timers: [timer] });
      }
      if (url === "/api/timers" && method === "POST") {
        return envelopeOk({ timer }, 201);
      }
      if (url === "/api/timers/tmr-1" && method === "PATCH") {
        return envelopeOk({ timer: { ...timer, status: "cancelled" } });
      }
      if (url === "/api/timers/tmr-1" && method === "DELETE") {
        return envelopeOk({ deleted: true, timerId: "tmr-1" });
      }
      if (url === "/api/settings/quiet-hours" && method === "GET") {
        return envelopeOk({
          quietHours: { enabled: true, startHour: 23, endHour: 8, timezoneOffsetMinutes: 480 },
        });
      }
      if (url === "/api/settings/quiet-hours" && method === "PUT") {
        return envelopeOk({
          quietHours: { enabled: false, startHour: 22, endHour: 7, timezoneOffsetMinutes: 480 },
        });
      }
      if (url === "/api/workspaces/ws-hub/announcements" && method === "GET") {
        return envelopeOk({ workspaceId: "ws-hub", announcements: [ann] });
      }
      if (url === "/api/workspaces/ws-hub/announcements/onboarding/hub-bot-rules" && method === "PUT") {
        return envelopeOk({ announcement: ann, wokenBotIds: ["bot-fe"] });
      }
      if (url === "/api/workspaces/ws-hub/announcements/onboarding/hub-bot-rules" && method === "DELETE") {
        return envelopeOk({ deleted: true, workspaceId: "ws-hub", key: "onboarding/hub-bot-rules" });
      }
      if (url === "/api/workspaces/ws-hub/tables" && method === "GET") {
        return envelopeOk({
          workspaceId: "ws-hub",
          tables: [
            {
              table: schema,
              rowCount: 3,
              statusCounts: { todo: 1, active: 1, review: 1, done: 0 },
            },
          ],
        });
      }
      if (url === "/api/workspaces/ws-hub/tables/roadmap" && method === "PUT") {
        return envelopeOk({ table: schema });
      }
      if (url === "/api/workspaces/ws-hub/tables/roadmap" && method === "DELETE") {
        return envelopeOk({ deleted: true, workspaceId: "ws-hub", tableId: "roadmap" });
      }
      if (url.startsWith("/api/workspaces/ws-hub/tables/roadmap/rows") && method === "GET") {
        if (url.endsWith("/row-5")) {
          return envelopeOk({
            workspaceId: "ws-hub",
            table: schema,
            row,
            linkedTasks: [],
          });
        }
        return envelopeOk({
          workspaceId: "ws-hub",
          table: schema,
          rows: [row],
          groups: [{ key: "m2", label: "M2 桌面能力", count: 1, rows: [row] }],
        });
      }
      if (url === "/api/workspaces/ws-hub/tables/roadmap/rows" && method === "POST") {
        return envelopeOk({ table: schema, row, created: true }, 201);
      }
      if (url === "/api/workspaces/ws-hub/tables/roadmap/rows/row-5" && method === "PATCH") {
        return envelopeOk({ table: schema, row: { ...row, statusId: "review" }, created: false });
      }
      if (url === "/api/workspaces/ws-hub/tables/roadmap/rows/row-5/comments" && method === "POST") {
        return envelopeOk(
          {
            table: schema,
            row,
            comment: {
              id: "c1",
              authorBotId: "human",
              authorName: "Human",
              text: "同意",
              createdAt: "2026-12-25T08:10:00.000Z",
            },
          },
          201,
        );
      }
      if (url === "/api/workspaces/ws-hub/tables/roadmap/rows/row-5" && method === "DELETE") {
        return envelopeOk({
          deleted: true,
          workspaceId: "ws-hub",
          tableId: "roadmap",
          rowId: "row-5",
        });
      }

      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    // Actions
    const listAct = await apiFetchActions({ workspaceId: "ws-hub", category: "review", starred: false });
    expect(listAct.counts.unread).toBe(1);
    expect((await apiGetAction("act-1", "ws-hub")).id).toBe("act-1");
    expect((await apiUpdateAction("act-1", { starred: true }, "ws-hub")).starred).toBe(true);
    expect((await apiReplyAction("act-1", { text: "通过", archive: true }, "ws-hub")).wakeDispatched).toBe(true);
    expect((await apiDeleteAction("act-1", "ws-hub")).deleted).toBe(true);

    // Todos
    expect((await apiFetchTodosAll({ workspaceId: "ws-hub" })).todos).toHaveLength(1);
    expect((await apiFetchTodosMyDay({ workspaceId: "ws-hub", date: "2026-12-25" })).counts.open).toBe(1);
    expect((await apiFetchTodosQuadrant({ workspaceId: "ws-hub" })).counts.q1_do_now).toBe(1);
    expect((await apiCreateTodo({ title: "复核设计稿", urgent: true })).id).toBe("todo-1");
    expect((await apiUpdateTodo("todo-1", { status: "done" })).status).toBe("done");
    expect((await apiDeleteTodo("todo-1")).deleted).toBe(true);

    // Timers
    expect(await apiFetchTimers({ workspaceId: "ws-hub", status: "scheduled" })).toHaveLength(1);
    expect((await apiCreateTimer({ title: "下午复盘", delayMinutes: 30 })).id).toBe("tmr-1");
    expect((await apiUpdateTimer("tmr-1", { status: "cancelled" })).status).toBe("cancelled");
    expect((await apiDeleteTimer("tmr-1")).deleted).toBe(true);

    // Quiet hours
    expect((await apiFetchQuietHours()).enabled).toBe(true);
    expect((await apiUpdateQuietHours({ enabled: false, startHour: 22, endHour: 7 })).enabled).toBe(false);

    // Announcements (slash key preserved cleanly)
    expect((await apiFetchWorkspaceAnnouncements("ws-hub")).announcements).toHaveLength(1);
    expect(
      (
        await apiPutWorkspaceAnnouncement("ws-hub", "onboarding/hub-bot-rules", {
          title: "研发规范",
          body: "所有 API 走 ApiEnvelope",
        })
      ).wokenBotIds,
    ).toEqual(["bot-fe"]);
    expect((await apiDeleteWorkspaceAnnouncement("ws-hub", "onboarding/hub-bot-rules")).deleted).toBe(true);

    // Project tables & rows & comments
    const tablesRes = await apiFetchProjectTables("ws-hub");
    expect(computeActiveTableRowCount(tablesRes.tables)).toBe(3);
    expect((await apiPutProjectTable("ws-hub", "roadmap", { name: "需求研发表" })).id).toBe("roadmap");
    expect((await apiFetchProjectTableRows("ws-hub", "roadmap", { groupBy: "milestone" })).rows).toHaveLength(1);
    expect((await apiCreateProjectTableRow("ws-hub", "roadmap", { title: "桌面端苹果双栏骨架" })).created).toBe(true);
    expect((await apiGetProjectTableRow("ws-hub", "roadmap", "row-5")).row.code).toBe("HUB-5");
    expect((await apiPatchProjectTableRow("ws-hub", "roadmap", "row-5", { statusId: "review" })).row.statusId).toBe("review");
    expect((await apiAddProjectTableRowComment("ws-hub", "roadmap", "row-5", "同意")).comment.text).toBe("同意");
    expect((await apiDeleteProjectTableRow("ws-hub", "roadmap", "row-5")).deleted).toBe(true);
    expect((await apiDeleteProjectTable("ws-hub", "roadmap")).deleted).toBe(true);

    // Every single call carried Authorization: Bearer header
    expect(seen.length).toBeGreaterThan(20);
    expect(seen.every((r) => r.auth === "Bearer tok-desktop-1")).toBe(true);
  });

  test("2) dispatches HUB_AUTH_EVENT and throws HubApiClientError on HTTP 401", async () => {
    const capture = captureAuthEvents();
    try {
      mockFetch(() => envelopeError(401, "UNAUTHORIZED", "会话已过期，请重新登录", "req_401_d"));
      let caught: unknown;
      try {
        await apiFetchActions({ workspaceId: "ws-hub" });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HubApiClientError);
      expect((caught as HubApiClientError).status).toBe(401);
      expect((caught as HubApiClientError).code).toBe("UNAUTHORIZED");
      expect(capture.events).toEqual([{ required: true, message: "会话已过期，请重新登录" }]);
    } finally {
      capture.dispose();
    }
  });

  test("3) HUB-23: connectGlobalEvents multiplexes over /ws (zero /api/events), unwraps workspace_event, reconnects & re-subscribes, and halts on 4401", async () => {
    const fetchUrls: string[] = [];
    mockFetch((url) => {
      fetchUrls.push(url);
      throw new Error(`Unexpected fetch during WS-only test: ${url}`);
    });

    const received: HubGlobalEvent[] = [];
    const states: string[] = [];
    let reconnectCount = 0;

    const handle = connectGlobalEvents("ws-hub", {
      baseRetryMs: 15,
      maxRetryMs: 30,
      random: () => 0.5,
      onEvent: (ev) => received.push(ev),
      onConnectionChange: (s) => states.push(s),
      onReconnect: () => {
        reconnectCount += 1;
      },
    });

    expect(MockWebSocket.instances).toHaveLength(1);
    const ws1 = MockWebSocket.instances[0]!;
    expect(ws1.url).toBe("ws://localhost:9900/ws");
    ws1.open();
    expect(ws1.sent.map((s) => JSON.parse(s))).toEqual([
      { type: "sub_workspace", workspaceId: "ws-hub" },
    ]);
    expect(reconnectCount).toBe(0);

    // Internal ws_connected & pong ignored; workspace_event unwrapped cleanly
    ws1.receive({ type: "ws_connected", ts: "2026-12-25T08:00:00.000Z" });
    ws1.receive({ type: "pong" });
    ws1.receive({
      type: "workspace_event",
      event: { type: "connected", ts: "2026-12-25T08:00:00.000Z", workspaceId: "ws-hub" },
    });
    ws1.receive({
      type: "workspace_event",
      event: {
        type: "action_updated",
        ts: "2026-12-25T08:00:01.000Z",
        workspaceId: "ws-hub",
        actionId: "act-1",
        reason: "pushed",
      },
    });

    // Drop connection -> reconnects automatically, re-sends sub_workspace & fires onReconnect
    ws1.triggerClose(1006);
    await new Promise((r) => setTimeout(r, 35));
    expect(MockWebSocket.instances).toHaveLength(2);
    const ws2 = MockWebSocket.instances[1]!;
    ws2.open();
    expect(ws2.sent.map((s) => JSON.parse(s))).toEqual([
      { type: "sub_workspace", workspaceId: "ws-hub" },
    ]);
    expect(reconnectCount).toBe(1);

    ws2.receive({
      type: "workspace_event",
      event: {
        type: "table_updated",
        ts: "2026-12-25T08:00:02.000Z",
        workspaceId: "ws-hub",
        tableId: "roadmap",
        rowId: "row-5",
        reason: "row_updated",
      },
    });

    // Verify 4401 terminal close stops reconnecting immediately and emits HUB_AUTH_EVENT
    const capture = captureAuthEvents();
    try {
      ws2.triggerClose(4401);
      await new Promise((r) => setTimeout(r, 45));
      expect(MockWebSocket.instances).toHaveLength(2);
      expect(states.at(-1)).toBe("closed");
      expect(capture.events).toHaveLength(1);
    } finally {
      capture.dispose();
    }

    handle.close();
    expect(fetchUrls).toEqual([]);
    expect(received.map((e) => e.type)).toEqual(["connected", "action_updated", "table_updated"]);
    expect(states).toContain("connected");
    expect(states).toContain("reconnecting");
  });

  test("4) useDesktopStore refreshes overview and routes workspace_event frames over shared /ws (zero /api/events)", async () => {
    let actionsUnread = 2;
    let workspaceUpdatedCalls = 0;
    const schema = sampleTableSchema();
    const row = sampleTableRow();

    mockFetch((url) => {
      expect(url.startsWith("/api/events")).toBe(false);
      if (url.startsWith("/api/actions")) {
        const currentUnread = actionsUnread;
        actionsUnread = 4; // Next fetch triggered by workspace_event will return 4
        return envelopeOk({
          workspaceId: "ws-hub",
          items: [sampleAction()],
          total: 1,
          counts: {
            all: currentUnread,
            unread: currentUnread,
            decision: 0,
            review: currentUnread,
            notice: 0,
            archived: 0,
            starred: 0,
            snoozed: 0,
          },
        });
      }
      if (url.startsWith("/api/todos")) {
        return envelopeOk({
          view: "my-day",
          date: "2026-12-25",
          scope: "all",
          workspaceId: "ws-hub",
          open: [sampleTodo()],
          completed: [],
          suggestions: [],
          counts: { open: 3, completed: 1, suggestions: 0 },
        });
      }
      if (url.startsWith("/api/timers")) {
        return envelopeOk({ timers: [sampleTimer()] });
      }
      if (url === "/api/workspaces/ws-hub/tables") {
        return envelopeOk({
          workspaceId: "ws-hub",
          tables: [
            {
              table: schema,
              rowCount: 5,
              statusCounts: { todo: 2, active: 2, review: 1, done: 0 },
            },
          ],
        });
      }
      if (url.startsWith("/api/workspaces/ws-hub/tables/roadmap/rows")) {
        return envelopeOk({ workspaceId: "ws-hub", table: schema, rows: [row] });
      }
      if (url.startsWith("/api/workspaces/ws-hub/announcements")) {
        return envelopeOk({ workspaceId: "ws-hub", announcements: [sampleAnnouncement()] });
      }
      if (url.startsWith("/api/workspaces/ws-hub/group/messages")) {
        return envelopeOk({
          workspaceId: "ws-hub",
          latestSeq: 0,
          messages: [],
          members: [],
          activeTopics: [],
        });
      }
      if (url === "/api/settings/quiet-hours") {
        return envelopeOk({
          quietHours: { enabled: false, startHour: 23, endHour: 8, timezoneOffsetMinutes: 480 },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const cleanup = useDesktopStore.getState().connectWorkspaceEvents("ws-hub", {
      baseRetryMs: 25,
      onWorkspaceUpdated: () => {
        workspaceUpdatedCalls += 1;
      },
    });

    // Also attach a bot stream simultaneously -> MUST reuse the exact same single WebSocket!
    const botHandle = connectBotWs("bot-1", { onEvent: () => {} });
    expect(MockWebSocket.instances).toHaveLength(1);

    const ws = MockWebSocket.instances[0]!;
    ws.open();
    expect(ws.sent.map((s) => JSON.parse(s))).toEqual([
      { type: "sub_workspace", workspaceId: "ws-hub" },
      { type: "sub_bot", botId: "bot-1" },
    ]);

    await new Promise((r) => setTimeout(r, 20));
    ws.receive({
      type: "workspace_event",
      event: {
        type: "action_updated",
        ts: "2026-12-25T08:00:01.000Z",
        workspaceId: "ws-hub",
        reason: "pushed",
      },
    });
    ws.receive({
      type: "workspace_event",
      event: {
        type: "workspace_updated",
        ts: "2026-12-25T08:00:02.000Z",
        workspaceId: "ws-hub",
        reason: "updated",
      },
    });

    await new Promise((r) => setTimeout(r, 30));
    botHandle.close();
    cleanup();

    const state = useDesktopStore.getState();
    expect(state.counts.unreadActionCount).toBe(4);
    expect(state.counts.openTodoCount).toBe(3);
    expect(state.counts.activeTableRowCount).toBe(5);
    expect(state.counts.scheduledTimerCount).toBe(1);
    expect(state.counts.announcementCount).toBe(1);
    expect(state.selectedTableId).toBe("roadmap");
    expect(state.selectedTableRows).toHaveLength(1);
    expect(workspaceUpdatedCalls).toBe(1);
  });

  test("5) HUB-23 + HUB-15: self-heals WS after 4001 re-auth, refetches overview on reconnect, and discards stale slow slice refreshes", async () => {
    let allowAuth = false;

    mockFetch((url) => {
      expect(url.startsWith("/api/events")).toBe(false);
      if (!allowAuth) {
        return envelopeError(401, "UNAUTHORIZED", "登录已失效", "req_rest_401");
      }
      if (url.startsWith("/api/actions")) {
        return envelopeOk({
          workspaceId: "ws-hub",
          items: [sampleAction()],
          total: 1,
          counts: {
            all: 1,
            unread: 1,
            decision: 0,
            review: 1,
            notice: 0,
            archived: 0,
            starred: 0,
            snoozed: 0,
          },
        });
      }
      if (url.startsWith("/api/todos")) {
        return envelopeOk({
          view: "my-day",
          date: "2026-12-25",
          scope: "all",
          workspaceId: "ws-hub",
          open: [],
          completed: [],
          suggestions: [],
          counts: { open: 0, completed: 0, suggestions: 0 },
        });
      }
      if (url.startsWith("/api/timers")) return envelopeOk({ timers: [] });
      if (url === "/api/workspaces/ws-hub/tables") return envelopeOk({ workspaceId: "ws-hub", tables: [] });
      if (url.startsWith("/api/workspaces/ws-hub/announcements")) {
        return envelopeOk({ workspaceId: "ws-hub", announcements: [] });
      }
      if (url.startsWith("/api/workspaces/ws-hub/group/messages")) {
        return envelopeOk({
          workspaceId: "ws-hub",
          latestSeq: 0,
          messages: [],
          members: [],
          activeTopics: [],
        });
      }
      if (url === "/api/settings/quiet-hours") {
        return envelopeOk({
          quietHours: { enabled: false, startHour: 23, endHour: 8, timezoneOffsetMinutes: 480 },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const cleanup = useDesktopStore.getState().connectWorkspaceEvents("ws-hub", {
      baseRetryMs: 20,
      maxRetryMs: 40,
    });
    expect(MockWebSocket.instances).toHaveLength(1);
    const ws1 = MockWebSocket.instances[0]!;
    ws1.open();
    ws1.triggerClose(4001);
    await new Promise((r) => setTimeout(r, 40));

    // Halted cleanly on 4001 without looping
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(useDesktopStore.getState().eventsConnectionState).toBe("closed");

    // Re-authentication emits HUB_AUTH_EVENT { required: false } -> WS heals & refetches overview!
    allowAuth = true;
    emitAuthState(false);
    expect(MockWebSocket.instances).toHaveLength(2);
    const ws2 = MockWebSocket.instances[1]!;
    ws2.open();
    await new Promise((r) => setTimeout(r, 40));

    expect(useDesktopStore.getState().eventsConnectionState).toBe("connected");
    expect(useDesktopStore.getState().counts.unreadActionCount).toBe(1);
    cleanup();

    // Per-slice generation counter: slower first refreshActions must NOT clobber newer second refreshActions
    let resolveSlowActions: ((res: Response) => void) | null = null;
    let actionCalls = 0;
    mockFetch((url) => {
      if (url.startsWith("/api/actions")) {
        actionCalls += 1;
        if (actionCalls === 1) {
          return new Promise<Response>((resolve) => {
            resolveSlowActions = resolve;
          });
        }
        return envelopeOk({
          workspaceId: "ws-hub",
          items: [sampleAction("act-new")],
          total: 1,
          counts: {
            all: 1,
            unread: 7,
            decision: 0,
            review: 1,
            notice: 0,
            archived: 0,
            starred: 0,
            snoozed: 0,
          },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const slowReq = useDesktopStore.getState().refreshActions("ws-hub");
    const fastReq = useDesktopStore.getState().refreshActions("ws-hub");
    await fastReq;
    expect(useDesktopStore.getState().counts.unreadActionCount).toBe(7);

    // Now resolve the stale slow first request with unread=1 -> must be discarded!
    resolveSlowActions!(
      envelopeOk({
        workspaceId: "ws-hub",
        items: [sampleAction("act-stale")],
        total: 1,
        counts: {
          all: 1,
          unread: 1,
          decision: 0,
          review: 1,
          notice: 0,
          archived: 0,
          starred: 0,
          snoozed: 0,
        },
      }),
    );
    await slowReq;
    expect(useDesktopStore.getState().counts.unreadActionCount).toBe(7);
    expect(useDesktopStore.getState().actionsPreview.map((a) => a.id)).toEqual(["act-new"]);
  });

  test("6) HUB-43: apiPutProjectTable passes ownerLeaderBotId for bind and null unbind", async () => {
    const putBodies: Array<Record<string, unknown>> = [];
    const baseSchema = sampleTableSchema("roadmap");

    mockFetch((url, init) => {
      expect(url).toBe("/api/workspaces/ws-hub/tables/roadmap");
      expect(init?.method).toBe("PUT");
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      putBodies.push(parsed);

      if (parsed.ownerLeaderBotId === "bot-l1") {
        return envelopeOk({
          table: {
            ...baseSchema,
            ownerLeaderBotId: "bot-l1",
            ownerLeaderName: "项目架构师",
          },
        });
      }
      return envelopeOk({
        table: {
          ...baseSchema,
          ownerLeaderBotId: undefined,
          ownerLeaderName: undefined,
        },
      });
    });

    const bound = await apiPutProjectTable("ws-hub", "roadmap", {
      name: "需求研发表",
      ownerLeaderBotId: "bot-l1",
    });
    expect(bound.ownerLeaderBotId).toBe("bot-l1");
    expect(bound.ownerLeaderName).toBe("项目架构师");

    const unbound = await apiPutProjectTable("ws-hub", "roadmap", {
      name: "需求研发表",
      ownerLeaderBotId: null,
    });
    expect(unbound.ownerLeaderBotId).toBeUndefined();
    expect(unbound.ownerLeaderName).toBeUndefined();

    expect(putBodies).toEqual([
      { name: "需求研发表", ownerLeaderBotId: "bot-l1" },
      { name: "需求研发表", ownerLeaderBotId: null },
    ]);
  });

  test("7) HUB-45: apiFetchGroupChannels & group messages channelId query/body contract", async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];

    mockFetch((url, init) => {
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });

      if (url === "/api/workspaces/ws-hub/group/channels" && method === "GET") {
        return envelopeOk({
          workspaceId: "ws-hub",
          channels: [
            {
              id: "global",
              scope: "global",
              name: "项目大群",
              description: "项目大群",
              memberCount: 3,
              latestSeq: 2,
              activeTopicCount: 0,
            },
            {
              id: "dept:bot-l1",
              scope: "department",
              name: "项目架构师 · 部门群",
              description: "部门内部群",
              leaderBotId: "bot-l1",
              leaderName: "项目架构师",
              memberCount: 2,
              latestSeq: 1,
              activeTopicCount: 0,
            },
          ],
        });
      }

      if (
        url === "/api/workspaces/ws-hub/group/messages?channelId=dept%3Abot-l1&limit=50" &&
        method === "GET"
      ) {
        return envelopeOk({
          workspaceId: "ws-hub",
          channelId: "dept:bot-l1",
          channelName: "项目架构师 · 部门群",
          channelScope: "department",
          leaderBotId: "bot-l1",
          latestSeq: 1,
          messages: [],
          members: [],
        });
      }

      if (url === "/api/workspaces/ws-hub/group/messages" && method === "POST") {
        return envelopeOk(
          {
            channelId: "dept:bot-l1",
            channelName: "项目架构师 · 部门群",
            message: {
              id: "grp-1",
              seq: 1,
              workspaceId: "ws-hub",
              channelId: "dept:bot-l1",
              senderType: "human",
              senderId: "human",
              senderName: "老板",
              kind: "update",
              text: "部门进度",
              mentions: [],
              mentionNames: [],
              hopCount: 1,
              ts: "2026-12-26T14:55:00.000Z",
            },
            latestSeq: 1,
            wokenBotIds: [],
            wakeSkipped: [],
          },
          201,
        );
      }

      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    const ch = await apiFetchGroupChannels("ws-hub");
    expect(ch.channels.map((c) => c.id)).toEqual(["global", "dept:bot-l1"]);

    const msgs = await apiFetchGroupMessages("ws-hub", {
      channelId: "dept:bot-l1",
      limit: 50,
    });
    expect(msgs.channelScope).toBe("department");

    const posted = await apiPostGroupMessage("ws-hub", {
      channelId: "dept:bot-l1",
      text: "部门进度",
    });
    expect(posted.channelId).toBe("dept:bot-l1");
    expect(calls[2]?.body).toEqual({ channelId: "dept:bot-l1", text: "部门进度" });
  });

  test("8) HUB-46: apiFetchWorkspaceAnnouncements & apiPutWorkspaceAnnouncement serialize scope & ownerLeaderBotId", async () => {
    const seen: Array<{ method: string; url: string; body?: unknown }> = [];

    mockFetch((url, init) => {
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      seen.push({ method, url, body });

      if (
        url ===
          "/api/workspaces/ws-hub/announcements?includeExpired=true&scope=dept&ownerLeaderBotId=bot-l1" &&
        method === "GET"
      ) {
        return envelopeOk({
          workspaceId: "ws-hub",
          announcements: [
            {
              ...sampleAnnouncement("dept/eng-rules"),
              scope: "dept",
              ownerLeaderBotId: "bot-l1",
              ownerLeaderName: "项目架构师",
            },
          ],
        });
      }

      if (url === "/api/workspaces/ws-hub/announcements" && method === "GET") {
        return envelopeOk({
          workspaceId: "ws-hub",
          announcements: [sampleAnnouncement("onboarding/hub-bot-rules")],
        });
      }

      if (
        url === "/api/workspaces/ws-hub/announcements/dept/eng-rules" &&
        method === "PUT"
      ) {
        return envelopeOk(
          {
            announcement: {
              ...sampleAnnouncement("dept/eng-rules"),
              scope: "dept",
              ownerLeaderBotId: "bot-l1",
              ownerLeaderName: "项目架构师",
            },
            wokenBotIds: ["bot-fe"],
            skippedBotIds: [],
          },
          200,
        );
      }

      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    const deptList = await apiFetchWorkspaceAnnouncements("ws-hub", {
      includeExpired: true,
      scope: "dept",
      ownerLeaderBotId: "bot-l1",
    });
    expect(deptList.announcements[0]?.scope).toBe("dept");
    expect(deptList.announcements[0]?.ownerLeaderBotId).toBe("bot-l1");

    const defaultList = await apiFetchWorkspaceAnnouncements("ws-hub");
    expect(defaultList.announcements).toHaveLength(1);

    const published = await apiPutWorkspaceAnnouncement("ws-hub", "dept/eng-rules", {
      title: "研发部规范",
      body: "部门内测试隔离要求",
      scope: "dept",
      ownerLeaderBotId: "bot-l1",
      pinnedForNewBots: true,
      autoWake: true,
    });
    expect(published.announcement.scope).toBe("dept");
    expect(published.announcement.ownerLeaderName).toBe("项目架构师");
    expect(seen[2]?.body).toEqual({
      title: "研发部规范",
      body: "部门内测试隔离要求",
      scope: "dept",
      ownerLeaderBotId: "bot-l1",
      pinnedForNewBots: true,
      autoWake: true,
    });
  });
});
