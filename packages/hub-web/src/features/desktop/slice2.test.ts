import { afterEach, describe, expect, test } from "bun:test";
import {
  computeSnoozePresetIso,
  formatHourLabel,
  formatQuietHoursSummary,
} from "./helpers";
import type {
  ActionItemRecord,
  ActionQueueCounts,
  QuadrantTodosView,
  QuietHoursConfig,
  ScheduledTimerRecord,
  TodoItemRecord,
} from "./api";
import { buildActionQueryParams, useDesktopStore } from "./useDesktopStore";

const originalFetch = globalThis.fetch;

function envelopeOk<T>(data: T, status = 200, requestId = "req_slice2_ok"): Response {
  return Response.json(
    { ok: true, data, requestId },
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

function makeCounts(overrides: Partial<ActionQueueCounts> = {}): ActionQueueCounts {
  return {
    all: 2,
    unread: 1,
    decision: 1,
    review: 1,
    notice: 0,
    archived: 0,
    starred: 0,
    snoozed: 0,
    ...overrides,
  };
}

function makeAction(overrides: Partial<ActionItemRecord> = {}): ActionItemRecord {
  return {
    id: "act-1",
    workspaceId: "ws-hub",
    category: "decision",
    status: "unread",
    starred: false,
    fromBotId: "bot-l1",
    fromBotName: "项目架构师",
    fromTier: "leader",
    subject: "Slice 2 设计方案拍板",
    body: "请确认四象限采用纯白十字细线布局",
    quickReplies: ["同意方案", "按此推进"],
    replies: [],
    createdAt: "2026-12-25T08:00:00.000Z",
    updatedAt: "2026-12-25T08:00:00.000Z",
    ...overrides,
  };
}

function makeTodo(overrides: Partial<TodoItemRecord> = {}): TodoItemRecord {
  return {
    id: "todo-1",
    scope: "personal",
    title: "晚饭后散步 30 分钟",
    steps: [
      { id: "s1", title: "换运动鞋", done: false },
      { id: "s2", title: "走公园一圈", done: false },
    ],
    status: "open",
    myDayDate: "2026-12-25",
    starred: false,
    repeatRule: "none",
    urgent: false,
    important: true,
    source: "desktop",
    createdAt: "2026-12-25T08:00:00.000Z",
    updatedAt: "2026-12-25T08:00:00.000Z",
    ...overrides,
  };
}

function makeTimer(overrides: Partial<ScheduledTimerRecord> = {}): ScheduledTimerRecord {
  return {
    id: "tmr-1",
    scope: "personal",
    creatorBotId: "human",
    kind: "notify_user",
    title: "提醒喝水",
    message: "",
    fireAt: "2026-12-25T09:00:00.000Z",
    repeatRule: "none",
    status: "scheduled",
    createdAt: "2026-12-25T08:00:00.000Z",
    updatedAt: "2026-12-25T08:00:00.000Z",
    ...overrides,
  };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  useDesktopStore.getState().reset();
});

describe("Phase 6 Slice 2 (HUB-6) — Actions, My Day, Quadrant & Quiet Hours", () => {
  test("1) Actions filter query params, auto-mark-read on open, Snooze preset, reply & delete", async () => {
    expect(buildActionQueryParams("ws-hub", "all", "")).toEqual({
      workspaceId: "ws-hub",
      limit: 50,
    });
    expect(buildActionQueryParams("ws-hub", "decision", "四象限")).toEqual({
      workspaceId: "ws-hub",
      limit: 50,
      category: "decision",
      q: "四象限",
    });
    expect(buildActionQueryParams("ws-hub", "starred", "")).toEqual({
      workspaceId: "ws-hub",
      limit: 50,
      starred: true,
    });
    expect(buildActionQueryParams("ws-hub", "snoozed", "")).toEqual({
      workspaceId: "ws-hub",
      limit: 50,
      status: "snoozed",
    });
    expect(buildActionQueryParams("ws-hub", "archived", "")).toEqual({
      workspaceId: "ws-hub",
      limit: 50,
      status: "archived",
    });

    // Snooze presets compute valid future ISO timestamps
    const refNow = new Date("2026-12-25T10:00:00.000Z");
    const plus1h = computeSnoozePresetIso("1h", refNow);
    expect(Date.parse(plus1h) - refNow.getTime()).toBe(3600_000);
    const tomorrow9 = computeSnoozePresetIso("tomorrow_9", refNow);
    expect(new Date(tomorrow9).getHours()).toBe(9);
    expect(Date.parse(tomorrow9)).toBeGreaterThan(refNow.getTime());

    let currentAction = makeAction({ status: "unread" });
    const seenCalls: Array<{ method: string; url: string; body?: unknown }> = [];

    mockFetch((url, init) => {
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      seenCalls.push({ method, url, body });

      if (url.startsWith("/api/actions?") && method === "GET") {
        return envelopeOk({
          workspaceId: "ws-hub",
          items: [currentAction],
          total: 1,
          counts: makeCounts({
            unread: currentAction.status === "unread" ? 1 : 0,
            snoozed: currentAction.snoozedUntil ? 1 : 0,
            archived: currentAction.status === "archived" ? 1 : 0,
          }),
        });
      }
      if (url === "/api/actions/act-1?workspaceId=ws-hub" && method === "GET") {
        return envelopeOk({ item: currentAction });
      }
      if (url === "/api/actions/act-1?workspaceId=ws-hub" && method === "PATCH") {
        const patch = body as Record<string, unknown>;
        currentAction = {
          ...currentAction,
          ...(patch.status ? { status: patch.status as ActionItemRecord["status"] } : {}),
          ...(patch.starred !== undefined ? { starred: Boolean(patch.starred) } : {}),
          ...(patch.snoozedUntil !== undefined
            ? { snoozedUntil: (patch.snoozedUntil as string | null) ?? undefined }
            : {}),
        };
        return envelopeOk({ item: currentAction });
      }
      if (url === "/api/actions/act-1/reply?workspaceId=ws-hub" && method === "POST") {
        const input = body as { text: string; archive?: boolean };
        const reply = {
          id: "rep-1",
          ts: "2026-12-25T08:15:00.000Z",
          from: "human" as const,
          text: input.text,
          channel: "desktop" as const,
        };
        currentAction = {
          ...currentAction,
          status: input.archive ? "archived" : "read",
          replies: [...currentAction.replies, reply],
        };
        return envelopeOk({
          item: currentAction,
          reply,
          wakeDispatched: true,
        });
      }
      if (url === "/api/actions/act-1?workspaceId=ws-hub" && method === "DELETE") {
        return envelopeOk({ deleted: true, actionId: "act-1" });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    const store = useDesktopStore.getState();
    await store.setActionsFilter("ws-hub", "decision");
    expect(useDesktopStore.getState().actionsFilter).toBe("decision");
    expect(useDesktopStore.getState().counts.unreadActionCount).toBe(1);

    // Opening unread detail auto-marks as read and drops sidebar unread badge to 0
    const opened = await store.openActionDetail("ws-hub", "act-1");
    expect(opened?.status).toBe("read");
    expect(useDesktopStore.getState().selectedActionDetail?.status).toBe("read");
    expect(useDesktopStore.getState().counts.unreadActionCount).toBe(0);

    // Snooze updates item & refreshes counts
    await store.updateActionItem("ws-hub", "act-1", { snoozedUntil: plus1h });
    expect(useDesktopStore.getState().selectedActionDetail?.snoozedUntil).toBe(plus1h);
    expect(useDesktopStore.getState().actionCounts?.snoozed).toBe(1);

    // Reply appends reply, auto-archives, and reports wakeDispatched
    const replyRes = await store.replyToActionItem("ws-hub", "act-1", {
      text: "同意方案",
      archive: true,
      channel: "desktop",
    });
    expect(replyRes.wakeDispatched).toBe(true);
    expect(useDesktopStore.getState().selectedActionDetail?.replies).toHaveLength(1);
    expect(useDesktopStore.getState().selectedActionDetail?.status).toBe("archived");

    // Delete clears detail state cleanly
    await store.deleteActionItem("ws-hub", "act-1");
    expect(useDesktopStore.getState().selectedActionId).toBeNull();
    expect(useDesktopStore.getState().selectedActionDetail).toBeNull();
    expect(seenCalls.some((c) => c.method === "DELETE" && c.url.includes("/api/actions/act-1"))).toBe(true);
  });

  test("2) Todos personal vs workspace creation with steps/reminders, checkoff & timers", async () => {
    const todos: TodoItemRecord[] = [];
    const timers: ScheduledTimerRecord[] = [];
    const createBodies: Array<Record<string, unknown>> = [];

    mockFetch((url, init) => {
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;

      if (url.startsWith("/api/todos?view=my-day") && method === "GET") {
        const parsedUrl = new URL(`http://local${url}`);
        const scope = parsedUrl.searchParams.get("scope") ?? "all";
        const scoped =
          scope === "all" ? todos : todos.filter((t) => t.scope === scope);
        const open = scoped.filter((t) => t.status === "open");
        const completed = scoped.filter((t) => t.status === "done");
        return envelopeOk({
          view: "my-day",
          date: "2026-12-25",
          scope,
          workspaceId: "ws-hub",
          open,
          completed,
          suggestions: [],
          counts: { open: open.length, completed: completed.length, suggestions: 0 },
        });
      }
      if (url === "/api/todos" && method === "POST") {
        createBodies.push(body ?? {});
        const created = makeTodo({
          id: `todo-${todos.length + 1}`,
          title: String(body?.title ?? ""),
          scope: (body?.scope as TodoItemRecord["scope"]) ?? "personal",
          workspaceId: body?.workspaceId as string | undefined,
          remindAt: body?.remindAt as string | undefined,
          urgent: Boolean(body?.urgent),
          important: Boolean(body?.important),
          steps: [],
        });
        todos.push(created);
        if (body?.createTimer && body?.remindAt) {
          timers.push(
            makeTimer({
              id: `tmr-${timers.length + 1}`,
              title: created.title,
              scope: created.scope,
              fireAt: String(body.remindAt),
              linkedTodoId: created.id,
            }),
          );
        }
        return envelopeOk({ todo: created }, 201);
      }
      if (url.startsWith("/api/todos/") && method === "PATCH") {
        const id = decodeURIComponent(url.split("/").pop()!);
        const idx = todos.findIndex((t) => t.id === id);
        const prev = todos[idx]!;
        const updated: TodoItemRecord = {
          ...prev,
          ...(body?.status ? { status: body.status as TodoItemRecord["status"] } : {}),
          ...(body?.steps
            ? {
                steps: (body.steps as Array<{ id?: string; title: string; done?: boolean }>).map(
                  (s, i) => ({ id: s.id ?? `st-${i}`, title: s.title, done: Boolean(s.done) }),
                ),
              }
            : {}),
        };
        todos[idx] = updated;
        return envelopeOk({ todo: updated });
      }
      if (url.startsWith("/api/timers") && method === "GET") {
        return envelopeOk({ timers: timers.filter((t) => t.status === "scheduled") });
      }
      if (url === "/api/timers" && method === "POST") {
        const created = makeTimer({
          id: `tmr-${timers.length + 1}`,
          title: String(body?.title ?? ""),
          scope: (body?.scope as ScheduledTimerRecord["scope"]) ?? "personal",
        });
        timers.push(created);
        return envelopeOk({ timer: created }, 201);
      }
      if (url.startsWith("/api/timers/") && method === "PATCH") {
        const id = decodeURIComponent(url.split("/").pop()!);
        const idx = timers.findIndex((t) => t.id === id);
        timers[idx] = { ...timers[idx]!, status: "cancelled" };
        return envelopeOk({ timer: timers[idx]! });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    const store = useDesktopStore.getState();

    // Create personal todo with remindAt + createTimer
    await store.createTodoItem("ws-hub", {
      scope: "personal",
      title: "买牛奶",
      myDayDate: "2026-12-25",
      remindAt: "2026-12-25T11:00:00.000Z",
      createTimer: true,
    });
    // Create workspace todo
    await store.createTodoItem("ws-hub", {
      scope: "workspace",
      workspaceId: "ws-hub",
      title: "联调 Screen 03 卡片",
      myDayDate: "2026-12-25",
      urgent: true,
      important: true,
    });

    expect(createBodies).toHaveLength(2);
    expect(createBodies[0]?.createTimer).toBe(true);
    expect(useDesktopStore.getState().myDayView?.open).toHaveLength(2);
    expect(useDesktopStore.getState().counts.openTodoCount).toBe(2);
    expect(useDesktopStore.getState().timers).toHaveLength(1);

    // Filter to personal only isolates personal list while preserving workspace badge count
    await store.setTodoScopeFilter("ws-hub", "personal");
    expect(useDesktopStore.getState().myDayView?.open.map((t) => t.title)).toEqual(["买牛奶"]);

    // Add & check step, then mark todo done
    await store.updateTodoItem("ws-hub", "todo-1", {
      steps: [{ title: "选鲜奶", done: true }],
      status: "done",
    });
    expect(useDesktopStore.getState().myDayView?.completed).toHaveLength(1);
    expect(useDesktopStore.getState().myDayView?.completed[0]?.steps[0]?.done).toBe(true);

    // Quick create & cancel timer
    await store.createTimerItem("ws-hub", { title: "站起来活动", delayMinutes: 15, scope: "personal" });
    expect(useDesktopStore.getState().timers).toHaveLength(2);
    await store.cancelTimerItem("ws-hub", "tmr-1");
    expect(useDesktopStore.getState().timers).toHaveLength(1);
  });

  test("3) Auto-Quadrant fetches 4 aggregated buckets and auto-refreshes on SSE todo/action events", async () => {
    let q1Count = 2;
    const seenQuadrantUrls: string[] = [];

    mockFetch((url) => {
      if (url.startsWith("/api/todos?view=quadrant")) {
        seenQuadrantUrls.push(url);
        const quadrant: QuadrantTodosView = {
          view: "quadrant",
          scope: "all",
          workspaceId: "ws-hub",
          q1_do_now: [
            {
              quadrant: "q1_do_now",
              itemType: "action",
              id: "act-1",
              title: "Slice 2 设计方案拍板",
              scope: "workspace",
              workspaceId: "ws-hub",
              action: makeAction(),
            },
            ...(q1Count > 1
              ? [
                  {
                    quadrant: "q1_do_now" as const,
                    itemType: "todo" as const,
                    id: "todo-q1",
                    title: "修复高优缺陷",
                    scope: "workspace" as const,
                    workspaceId: "ws-hub",
                    todo: makeTodo({ id: "todo-q1", urgent: true, important: true, scope: "workspace" }),
                  },
                ]
              : []),
          ],
          q2_schedule: [
            {
              quadrant: "q2_schedule",
              itemType: "todo",
              id: "todo-q2",
              title: "梳理 Slice 3 方案",
              scope: "personal",
              todo: makeTodo({ id: "todo-q2", urgent: false, important: true }),
            },
          ],
          q3_delegated: [
            {
              quadrant: "q3_delegated",
              itemType: "task",
              id: "task-1",
              title: "后端 SSE 压测",
              scope: "workspace",
              workspaceId: "ws-hub",
              task: {
                id: "task-1",
                workspaceId: "ws-hub",
                title: "后端 SSE 压测",
                description: "",
                status: "in_progress",
                creatorBotId: "bot-l1",
                creatorBotName: "项目架构师",
                assigneeBotId: "bot-be",
                assigneeBotName: "hub后端",
                wakeHopsUsed: 1,
                createdAt: "2026-12-25T08:00:00.000Z",
                updatedAt: "2026-12-25T08:00:00.000Z",
              },
            },
          ],
          q4_later: [],
          counts: { q1_do_now: q1Count, q2_schedule: 1, q3_delegated: 1, q4_later: 0, total: q1Count + 2 },
        };
        return envelopeOk(quadrant);
      }
      if (url.startsWith("/api/todos?view=my-day")) {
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
      if (url.startsWith("/api/actions")) {
        return envelopeOk({
          workspaceId: "ws-hub",
          items: [],
          total: 0,
          counts: makeCounts({ unread: 0, all: 0 }),
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const store = useDesktopStore.getState();
    await store.setMyDaySubView("ws-hub", "quadrant");
    const qv = useDesktopStore.getState().quadrantView;
    expect(qv?.q1_do_now.map((i) => i.itemType)).toEqual(["action", "todo"]);
    expect(qv?.q2_schedule).toHaveLength(1);
    expect(qv?.q3_delegated[0]?.itemType).toBe("task");
    expect(qv?.q4_later).toHaveLength(0);

    // SSE todo_updated automatically refreshes active quadrant view
    q1Count = 1;
    store.handleGlobalEvent("ws-hub", {
      type: "todo_updated",
      ts: "2026-12-25T08:20:00.000Z",
      scope: "workspace",
      workspaceId: "ws-hub",
      reason: "updated",
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(seenQuadrantUrls.length).toBeGreaterThanOrEqual(2);
    expect(useDesktopStore.getState().quadrantView?.q1_do_now).toHaveLength(1);
  });

  test("4) QuietHours read/write via store and summary formatting", async () => {
    expect(formatHourLabel(8)).toBe("08:00");
    expect(formatHourLabel(23)).toBe("23:00");
    expect(formatQuietHoursSummary(null)).toBe("免打扰");
    expect(
      formatQuietHoursSummary({ enabled: false, startHour: 23, endHour: 8, timezoneOffsetMinutes: 480 }),
    ).toBe("免打扰");
    expect(
      formatQuietHoursSummary({ enabled: true, startHour: 23, endHour: 8, timezoneOffsetMinutes: 480 }),
    ).toBe("23:00–08:00");

    let stored: QuietHoursConfig = {
      enabled: false,
      startHour: 23,
      endHour: 8,
      timezoneOffsetMinutes: 480,
    };

    mockFetch((url, init) => {
      const method = init?.method ?? "GET";
      if (url === "/api/settings/quiet-hours" && method === "GET") {
        return envelopeOk({ quietHours: stored });
      }
      if (url === "/api/settings/quiet-hours" && method === "PUT") {
        const body = JSON.parse(String(init?.body)) as QuietHoursConfig;
        stored = { ...stored, ...body };
        return envelopeOk({ quietHours: stored });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    const store = useDesktopStore.getState();
    await store.refreshQuietHours();
    expect(useDesktopStore.getState().quietHours?.enabled).toBe(false);

    const saved = await store.saveQuietHours({
      enabled: true,
      startHour: 22,
      endHour: 7,
      timezoneOffsetMinutes: 480,
    });
    expect(saved.enabled).toBe(true);
    expect(saved.startHour).toBe(22);
    expect(saved.endHour).toBe(7);
    expect(useDesktopStore.getState().quietHours).toEqual(saved);
  });
});
