import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BotRuntimeManager } from "./manager.js";
import { BotStore } from "./store.js";
import type { MyDayTodosView, QuadrantTodosView } from "./todos.js";
import type { TodoItemRecord } from "./types.js";
import { handleTodoRoutes } from "../routes/todos.js";
import { handleBotMcpRequest } from "../mcp/mcp-endpoint.js";
import { callToolForBot } from "../mcp/tool-groups.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

async function mcpPost(manager: BotRuntimeManager, botId: string, body: Record<string, unknown>) {
  const res = await handleBotMcpRequest(
    new Request(`http://127.0.0.1/mcp/bots/${botId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    `/mcp/bots/${botId}`,
    manager,
  );
  return (await res!.json()) as Record<string, unknown>;
}

describe("Local Todos — physical split-file isolation, RBAC, My Day, Auto-Quadrant & Timer linkage", () => {
  it("physically isolates personal.json vs ws-<id>.json with 0600 mode and blocks L2/L3 from reading or writing personal scope", async () => {
    const dir = makeTempDir("hub-todos-iso-");
    const store = new BotStore(dir);
    const wsA = store.resolveWorkspaceOrThrow();
    const wsB = store.createWorkspace({ name: "隔离项目 B" });

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      timerOptions: { now: () => new Date("2026-12-25T10:00:00.000Z") },
      log: () => {},
      logError: () => {},
    });

    try {
      const leaderA = store.createBot({ workspaceId: wsA.id, name: "L1总控", tier: "leader", framework: "custom" });
      const leadA = store.createBot({
        workspaceId: wsA.id,
        name: "L2负责人",
        tier: "lead",
        reportsTo: leaderA.id,
        framework: "custom",
      });
      const workerA = store.createBot({
        workspaceId: wsA.id,
        name: "L3员工",
        tier: "worker",
        reportsTo: leadA.id,
        framework: "custom",
      });

      const personalTodo = manager.todos.createTodo({
        scope: "personal",
        title: "老板私人体检预约",
        notes: "绝不可被 L2/L3 看到",
        starred: true,
      });
      const wsATodo = manager.todos.createTodo({
        scope: "workspace",
        workspaceId: wsA.id,
        title: "项目A接口联调",
      });
      const wsBTodo = manager.todos.createTodo({
        scope: "workspace",
        workspaceId: wsB.id,
        title: "项目B部署脚本",
      });

      // Verify physical split files & 0600 permissions & no workspaceId on personal item
      expect(personalTodo.workspaceId).toBeUndefined();
      const personalFile = manager.todos.personalFile();
      const wsAFile = manager.todos.workspaceFile(wsA.id);
      const wsBFile = manager.todos.workspaceFile(wsB.id);
      expect(fs.existsSync(personalFile)).toBe(true);
      expect(fs.existsSync(wsAFile)).toBe(true);
      expect(fs.existsSync(wsBFile)).toBe(true);
      expect(fs.statSync(personalFile).mode & 0o777).toBe(0o600);
      expect(fs.statSync(wsAFile).mode & 0o777).toBe(0o600);

      // Verify MCP tools/list hides hub-todos by default to trim per-turn schema bloat,
      // while direct callToolForBot remains backward-compatible and enforces tier isolation
      const listToolsRes = (await mcpPost(manager, workerA.id, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      })) as { result: { tools: Array<{ name: string }> } };
      const toolNames = listToolsRes.result.tools.map((t) => t.name);
      expect(toolNames).not.toContain("create_todo");
      expect(toolNames).not.toContain("list_todos");
      expect(toolNames).not.toContain("update_todo");

      const makeCtx = (botId: string) => ({
        botId,
        manager,
        restartHandler: () => ({ accepted: false, message: "noop" }),
        isHubLocked: () => false,
      });

      // L2 lead cannot create personal todo -> 403 FORBIDDEN
      const l2CreatePersonal = await callToolForBot(makeCtx(leadA.id), "create_todo", {
        title: "越权个人待办",
        scope: "personal",
      });
      expect(l2CreatePersonal?.isError).toBe(true);
      expect(l2CreatePersonal?.content[0]?.text).toContain("403 FORBIDDEN");

      // L3 worker cannot list personal todos -> 403 FORBIDDEN
      const l3ListPersonal = await callToolForBot(makeCtx(workerA.id), "list_todos", {
        scope: "personal",
      });
      expect(l3ListPersonal?.isError).toBe(true);
      expect(l3ListPersonal?.content[0]?.text).toContain("403 FORBIDDEN");

      // L3 worker default list_todos MUST NOT leak personal or wsB todos
      const l3ListDefault = await callToolForBot(makeCtx(workerA.id), "list_todos", {});
      expect(l3ListDefault?.isError).toBeUndefined();
      const l3Todos = (JSON.parse(l3ListDefault!.content[0]!.text!) as { todos: TodoItemRecord[] }).todos;
      expect(l3Todos.map((t) => t.id)).toEqual([wsATodo.id]);
      expect(l3Todos.some((t) => t.id === personalTodo.id || t.id === wsBTodo.id)).toBe(false);

      // L3 worker cannot update personal todo OR wsB todo -> 403 FORBIDDEN
      const l3UpdatePersonal = await callToolForBot(makeCtx(workerA.id), "update_todo", {
        todoId: personalTodo.id,
        status: "done",
      });
      expect(l3UpdatePersonal?.isError).toBe(true);
      expect(l3UpdatePersonal?.content[0]?.text).toContain("403 FORBIDDEN");

      const l3UpdateOtherWs = await callToolForBot(makeCtx(workerA.id), "update_todo", {
        todoId: wsBTodo.id,
        status: "done",
      });
      expect(l3UpdateOtherWs?.isError).toBe(true);
      expect(l3UpdateOtherWs?.content[0]?.text).toContain("403 FORBIDDEN");

      // L1 leader CAN create/list/update personal todo, but still blocked from wsB
      const l1CreatePersonal = await callToolForBot(makeCtx(leaderA.id), "create_todo", {
        title: "老板个人采购",
        scope: "personal",
      });
      expect(l1CreatePersonal?.isError).toBeUndefined();

      const l1UpdateWsB = await callToolForBot(makeCtx(leaderA.id), "update_todo", {
        todoId: wsBTodo.id,
        status: "done",
      });
      expect(l1UpdateWsB?.isError).toBe(true);
      expect(l1UpdateWsB?.content[0]?.text).toContain("403 FORBIDDEN");

      // L3 worker CAN create & update workspace todo
      const l3CreateWs = await callToolForBot(makeCtx(workerA.id), "create_todo", {
        title: "补齐单测覆盖",
        steps: [{ title: "写 action-queue 测试" }, { title: "写 todos 测试", done: true }],
      });
      expect(l3CreateWs?.isError).toBeUndefined();
      const createdId = (JSON.parse(l3CreateWs!.content[0]!.text!) as { todo: TodoItemRecord }).todo.id;

      const l3UpdateWs = await callToolForBot(makeCtx(workerA.id), "update_todo", {
        todoId: createdId,
        status: "done",
      });
      expect(l3UpdateWs?.isError).toBeUndefined();
      expect(manager.todos.getTodo(createdId).status).toBe("done");
      expect(manager.todos.getTodo(createdId).completedAt).toBeDefined();
    } finally {
      await manager.stopAll();
    }
  });

  it("computes My Day view (open, completed, yesterday suggestions) and Auto-Quadrant without mixing workspace items into personal scope", async () => {
    const dir = makeTempDir("hub-todos-views-");
    const store = new BotStore(dir);
    const ws = store.resolveWorkspaceOrThrow();

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      timerOptions: { now: () => new Date("2026-12-25T10:00:00.000Z") },
      log: () => {},
      logError: () => {},
    });

    try {
      const leader = store.createBot({ workspaceId: ws.id, name: "L1总控", tier: "leader", framework: "custom" });
      const worker = store.createBot({
        workspaceId: ws.id,
        name: "后端员工",
        tier: "worker",
        reportsTo: leader.id,
        framework: "custom",
      });

      // Personal todos
      const pQ1 = manager.todos.createTodo({
        scope: "personal",
        title: "私人紧急重要事项",
        urgent: true,
        important: true,
        myDayDate: "2026-12-25",
      });
      const pYesterday = manager.todos.createTodo({
        scope: "personal",
        title: "昨日未完成私人待办",
        important: true,
        myDayDate: "2026-12-24",
      });
      const pDoneToday = manager.todos.createTodo({
        scope: "personal",
        title: "今日已完成私人待办",
        myDayDate: "2026-12-25",
      });
      manager.todos.updateTodo(pDoneToday.id, { status: "done" });

      // Workspace todos
      const wQ2Starred = manager.todos.createTodo({
        scope: "workspace",
        workspaceId: ws.id,
        title: "重要但不紧急星标项",
        starred: true,
        myDayDate: "2026-12-25",
      });
      const wQ3Delegated = manager.todos.createTodo({
        scope: "workspace",
        workspaceId: ws.id,
        title: "跟进后端接口开发",
        linkedBotId: worker.id,
      });
      const wQ4Later = manager.todos.createTodo({
        scope: "workspace",
        workspaceId: ws.id,
        title: "稍后整理文档目录",
      });

      // Workspace ActionItems (decision -> Q1, review -> Q2, notice -> not in Q1/Q2, archived -> excluded)
      const actDecision = manager.actions.pushAction({
        workspaceId: ws.id,
        category: "decision",
        fromBotId: leader.id,
        fromBotName: leader.name,
        fromTier: "leader",
        subject: "架构选型待拍板",
        body: "方案对比",
      });
      const actReview = manager.actions.pushAction({
        workspaceId: ws.id,
        category: "review",
        fromBotId: worker.id,
        fromBotName: worker.name,
        fromTier: "worker",
        subject: "Slice 2 待审阅",
        body: "请验收",
      });
      const actArchived = manager.actions.pushAction({
        workspaceId: ws.id,
        category: "decision",
        fromBotId: leader.id,
        fromBotName: leader.name,
        fromTier: "leader",
        subject: "已归档决策",
        body: "历史",
      });
      manager.actions.updateAction(actArchived.id, { status: "archived" }, { workspaceId: ws.id });

      // Workspace SwarmTasks (pending/in_progress -> Q3; completed -> excluded)
      const taskPending = store.createSwarmTask({
        workspaceId: ws.id,
        title: "AI 正在实现的任务",
        creatorBotId: leader.id,
        creatorBotName: leader.name,
        assigneeBotId: worker.id,
        assigneeBotName: worker.name,
      });
      const taskDone = store.createSwarmTask({
        workspaceId: ws.id,
        title: "已完成历史任务",
        creatorBotId: leader.id,
        creatorBotName: leader.name,
        assigneeBotId: worker.id,
        assigneeBotName: worker.name,
      });
      store.updateSwarmTask(taskDone.id, { status: "completed" }, ws.id);

      // 1. My Day view via REST API
      const myDayRes = await handleTodoRoutes(
        new Request(`http://127.0.0.1/api/todos?view=my-day&scope=all&workspaceId=${ws.id}&date=2026-12-25`, {
          method: "GET",
        }),
        "/todos",
        manager,
        "req_myday",
      );
      expect(myDayRes!.status).toBe(200);
      const myDayData = ((await myDayRes!.json()) as { data: MyDayTodosView }).data;
      expect(myDayData.open.map((t) => t.id).sort()).toEqual([pQ1.id, wQ2Starred.id].sort());
      expect(myDayData.completed.map((t) => t.id)).toEqual([pDoneToday.id]);
      expect(myDayData.suggestions.map((t) => t.id)).toEqual([pYesterday.id]);
      expect(myDayData.counts).toEqual({ open: 2, completed: 1, suggestions: 1 });

      // 2. Quadrant view (scope=all) aggregates Todos + Workspace decision/review Actions + pending/in_progress Tasks
      const quadAllRes = await handleTodoRoutes(
        new Request(`http://127.0.0.1/api/todos?view=quadrant&scope=all&workspaceId=${ws.id}`, {
          method: "GET",
        }),
        "/todos",
        manager,
        "req_quad_all",
      );
      expect(quadAllRes!.status).toBe(200);
      const quadAll = ((await quadAllRes!.json()) as { data: QuadrantTodosView }).data;
      expect(quadAll.q1_do_now.map((i) => i.id)).toContain(pQ1.id);
      expect(quadAll.q1_do_now.map((i) => i.id)).toContain(actDecision.id);
      expect(quadAll.q1_do_now.some((i) => i.id === actArchived.id)).toBe(false);

      expect(quadAll.q2_schedule.map((i) => i.id)).toContain(pYesterday.id);
      expect(quadAll.q2_schedule.map((i) => i.id)).toContain(wQ2Starred.id);
      expect(quadAll.q2_schedule.map((i) => i.id)).toContain(actReview.id);

      expect(quadAll.q3_delegated.map((i) => i.id)).toContain(wQ3Delegated.id);
      expect(quadAll.q3_delegated.map((i) => i.id)).toContain(taskPending.id);
      expect(quadAll.q3_delegated.some((i) => i.id === taskDone.id)).toBe(false);

      expect(quadAll.q4_later.map((i) => i.id)).toEqual([wQ4Later.id]);

      // 3. CRITICAL PRIVACY RULE: Quadrant view with scope=personal MUST NOT mix workspace Actions, Tasks, or workspace Todos!
      const quadPersonalRes = await handleTodoRoutes(
        new Request(`http://127.0.0.1/api/todos?view=quadrant&scope=personal&workspaceId=${ws.id}`, {
          method: "GET",
        }),
        "/todos",
        manager,
        "req_quad_personal",
      );
      expect(quadPersonalRes!.status).toBe(200);
      const quadPersonal = ((await quadPersonalRes!.json()) as { data: QuadrantTodosView }).data;
      const allPersonalIds = [
        ...quadPersonal.q1_do_now,
        ...quadPersonal.q2_schedule,
        ...quadPersonal.q3_delegated,
        ...quadPersonal.q4_later,
      ];
      expect(allPersonalIds.every((i) => i.itemType === "todo" && i.scope === "personal")).toBe(true);
      expect(quadPersonal.q1_do_now.map((i) => i.id)).toEqual([pQ1.id]);
      expect(quadPersonal.q2_schedule.map((i) => i.id)).toEqual([pYesterday.id]);
      expect(quadPersonal.q3_delegated).toHaveLength(0);
      expect(quadPersonal.q4_later).toHaveLength(0);
    } finally {
      await manager.stopAll();
    }
  });

  it("links POST /api/todos with createTimer=true to TimerScheduler notify_user and validates REST CRUD/Zod/404", async () => {
    const dir = makeTempDir("hub-todos-rest-");
    const store = new BotStore(dir);
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      timerOptions: { now: () => new Date("2026-12-25T10:00:00.000Z") },
      log: () => {},
      logError: () => {},
    });

    try {
      // 1. Validation error: createTimer=true without remindAt -> 400 VALIDATION_ERROR
      const badRes = await handleTodoRoutes(
        new Request("http://127.0.0.1/api/todos", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Request-Id": "req_todo_bad" },
          body: JSON.stringify({ title: "缺少提醒时间", createTimer: true }),
        }),
        "/todos",
        manager,
        "req_todo_bad",
      );
      expect(badRes!.status).toBe(400);
      expect(badRes!.headers.get("X-Request-Id")).toBe("req_todo_bad");
      expect(((await badRes!.json()) as { error: { code: string } }).error.code).toBe("VALIDATION_ERROR");

      // 2. POST /api/todos with remindAt + createTimer: true -> 201 + linked notify_user timer
      const createRes = await handleTodoRoutes(
        new Request("http://127.0.0.1/api/todos", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Request-Id": "req_todo_create" },
          body: JSON.stringify({
            title: "准时服药提醒",
            notes: "晚饭后温水服用",
            scope: "personal",
            myDayDate: "2026-12-25",
            remindAt: "2026-12-25T12:00:00.000Z",
            repeatRule: "daily",
            steps: [{ title: "准备温水" }],
            createTimer: true,
          }),
        }),
        "/todos",
        manager,
        "req_todo_create",
      );
      expect(createRes!.status).toBe(201);
      const createJson = (await createRes!.json()) as { ok: true; data: { todo: TodoItemRecord } };
      const todo = createJson.data.todo;
      expect(todo.timerId).toMatch(/^tmr-/);
      expect(todo.steps).toHaveLength(1);

      const linkedTimer = manager.timers.getTimer(todo.timerId!);
      expect(linkedTimer).not.toBeNull();
      expect(linkedTimer!.kind).toBe("notify_user");
      expect(linkedTimer!.scope).toBe("personal");
      expect(linkedTimer!.linkedTodoId).toBe(todo.id);
      expect(linkedTimer!.repeatRule).toBe("daily");

      // 3. PATCH /api/todos/:todoId (steps, status done -> open, remove from myDayDate)
      const patchRes = await handleTodoRoutes(
        new Request(`http://127.0.0.1/api/todos/${todo.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            status: "done",
            myDayDate: null,
            starred: true,
            steps: [{ id: todo.steps[0]!.id, title: "准备温水", done: true }],
          }),
        }),
        `/todos/${todo.id}`,
        manager,
        "req_todo_patch",
      );
      expect(patchRes!.status).toBe(200);
      const patched = ((await patchRes!.json()) as { data: { todo: TodoItemRecord } }).data.todo;
      expect(patched.status).toBe("done");
      expect(patched.completedAt).toBeDefined();
      expect(patched.myDayDate).toBeUndefined();
      expect(patched.starred).toBe(true);
      expect(patched.steps[0]!.done).toBe(true);

      // 4. DELETE /api/todos/:todoId cancels linked timer & 404 TODO_NOT_FOUND
      const delRes = await handleTodoRoutes(
        new Request(`http://127.0.0.1/api/todos/${todo.id}`, { method: "DELETE" }),
        `/todos/${todo.id}`,
        manager,
        "req_todo_del",
      );
      expect(delRes!.status).toBe(200);
      expect(((await delRes!.json()) as { data: { deleted: boolean } }).data.deleted).toBe(true);
      expect(manager.timers.getTimer(todo.timerId!)?.status).toBe("cancelled");

      // 4b. Urgent-only todo must still route to q1_do_now (never dropped into q4_later)
      const urgentOnly = manager.todos.createTodo({
        scope: "personal",
        title: "顺手下楼拿快递",
        urgent: true,
        important: false,
      });
      const qPersonal = manager.todos.getQuadrantView({ scope: "personal" });
      expect(qPersonal.q1_do_now.map((i) => i.id)).toContain(urgentOnly.id);
      expect(qPersonal.q4_later.map((i) => i.id)).not.toContain(urgentOnly.id);

      const notFoundRes = await handleTodoRoutes(
        new Request("http://127.0.0.1/api/todos/todo-missing-404", { method: "DELETE" }),
        "/todos/todo-missing-404",
        manager,
        "req_todo_404",
      );
      expect(notFoundRes!.status).toBe(404);
      expect(((await notFoundRes!.json()) as { error: { code: string } }).error.code).toBe("TODO_NOT_FOUND");
    } finally {
      await manager.stopAll();
    }
  });
});
