import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BotRuntimeManager } from "./manager.js";
import { BotStore } from "./store.js";
import type { HubGlobalEvent } from "./types.js";
import { AppError } from "../core/http.js";
import { handleEventRoutes } from "../routes/events.js";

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

async function readNextSseText(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  const { value, done } = await reader.read();
  if (done || !value) return "";
  return decoder.decode(value);
}

describe("Global SSE Event Stream (/api/events) & Workspace Summary / Safe Cascade Delete", () => {
  it("streams connected frame, filters by workspaceId while passing through personal events, sends heartbeat, and cleans up on abort", async () => {
    const dir = makeTempDir("hub-events-sse-");
    const store = new BotStore(dir);
    const wsA = store.resolveWorkspaceOrThrow();
    const wsB = store.createWorkspace({ name: "项目 B" });

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      timerOptions: { now: () => new Date("2026-12-25T10:00:00.000Z") },
      log: () => {},
      logError: () => {},
    });

    try {
      const ac = new AbortController();
      const res = handleEventRoutes(
        new Request(`http://127.0.0.1/api/events?workspaceId=${wsA.id}`, {
          method: "GET",
          signal: ac.signal,
        }),
        "/events",
        manager,
        "req_sse_1",
        { heartbeatIntervalMs: 80 },
      );

      expect(res).not.toBeNull();
      expect(res!.status).toBe(200);
      expect(res!.headers.get("Content-Type")).toContain("text/event-stream");
      expect(res!.headers.get("X-Request-Id")).toBe("req_sse_1");
      expect(manager.getGlobalEventSubscriberCount()).toBe(1);

      const reader = res!.body!.getReader();

      // 1. Initial `connected` frame
      const firstChunk = await readNextSseText(reader);
      expect(firstChunk).toContain("data: ");
      const connectedEv = JSON.parse(firstChunk.replace(/^data:\s*/, "").trim()) as HubGlobalEvent;
      expect(connectedEv).toMatchObject({ type: "connected", workspaceId: wsA.id });

      // 2. Emit wsB event (must be filtered out), personal todo event (must pass through!), and wsA action event (must pass through!)
      manager.actions.pushAction({
        workspaceId: wsB.id,
        category: "notice",
        fromBotId: "bot-b",
        fromBotName: "B",
        fromTier: "worker",
        subject: "B项目通知",
        body: "不应推送给 wsA 订阅者",
      });
      const personalTodo = manager.todos.createTodo({
        scope: "personal",
        title: "个人全局待办",
      });
      const wsAAction = manager.actions.pushAction({
        workspaceId: wsA.id,
        category: "decision",
        fromBotId: "bot-a",
        fromBotName: "A",
        fromTier: "leader",
        subject: "A项目决策",
        body: "应推送给 wsA 订阅者",
      });

      const received: HubGlobalEvent[] = [];
      let sawHeartbeat = false;
      const deadline = Date.now() + 1_000;
      while ((received.length < 2 || !sawHeartbeat) && Date.now() < deadline) {
        const chunk = await readNextSseText(reader);
        for (const frame of chunk.split("\n\n").filter(Boolean)) {
          if (frame.startsWith(": ping")) {
            sawHeartbeat = true;
          } else if (frame.startsWith("data: ")) {
            received.push(JSON.parse(frame.slice(6)) as HubGlobalEvent);
          }
        }
      }

      expect(received).toHaveLength(2);
      expect(received[0]).toMatchObject({
        type: "todo_updated",
        scope: "personal",
        todoId: personalTodo.id,
        reason: "created",
      });
      expect(received[1]).toMatchObject({
        type: "action_updated",
        workspaceId: wsA.id,
        actionId: wsAAction.id,
        reason: "pushed",
      });
      expect(sawHeartbeat).toBe(true);

      // 3. Client disconnect -> immediately cleans up listener & timer
      ac.abort();
      await reader.cancel().catch(() => {});
      expect(manager.getGlobalEventSubscriberCount()).toBe(0);
    } finally {
      await manager.stopAll();
    }
  });

  it("aggregates WorkspaceSummary counts accurately and cascade-purges workspace artifacts on deleteWorkspace without touching personal data", async () => {
    const dir = makeTempDir("hub-ws-cascade-");
    const store = new BotStore(dir);
    const wsA = store.resolveWorkspaceOrThrow();
    const wsB = store.createWorkspace({ name: "待删除项目 B" });
    const now = new Date("2026-12-25T10:00:00.000Z");

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      timerOptions: { now: () => now },
      log: () => {},
      logError: () => {},
    });

    const wsEvents: HubGlobalEvent[] = [];
    const unsub = manager.subscribeGlobalEvents((ev) => {
      if (ev.type === "workspace_updated") wsEvents.push(ev);
    });

    try {
      const botB = store.createBot({ workspaceId: wsB.id, name: "项目B员工", tier: "worker", framework: "custom" });

      // Seed personal data (MUST survive wsB deletion 100% intact!)
      const personalTodo = manager.todos.createTodo({ scope: "personal", title: "老板个人重要待办" });
      const personalTimer = manager.timers.createTimer({
        scope: "personal",
        title: "老板个人提醒",
        kind: "notify_user",
        fireAt: "2026-12-25T12:00:00.000Z",
      });

      // Seed wsA data (MUST survive wsB deletion 100% intact!)
      manager.actions.pushAction({
        workspaceId: wsA.id,
        category: "decision",
        fromBotId: "bot-a",
        fromBotName: "A",
        fromTier: "leader",
        subject: "A项目未读",
        body: "正文",
      });

      // Seed wsB data: 2 unread actions (1 snoozed -> should NOT count in unreadActionCount), 1 open todo + 1 done todo, 1 scheduled timer
      manager.actions.pushAction({
        workspaceId: wsB.id,
        category: "review",
        fromBotId: botB.id,
        fromBotName: botB.name,
        fromTier: botB.tier,
        subject: "B项目活跃未读",
        body: "正文",
      });
      const snoozedB = manager.actions.pushAction({
        workspaceId: wsB.id,
        category: "notice",
        fromBotId: botB.id,
        fromBotName: botB.name,
        fromTier: botB.tier,
        subject: "B项目稍后处理",
        body: "正文",
      });
      manager.actions.updateAction(
        snoozedB.id,
        { snoozedUntil: "2026-12-26T10:00:00.000Z" },
        { workspaceId: wsB.id },
      );

      manager.todos.createTodo({ scope: "workspace", workspaceId: wsB.id, title: "B未完成待办" });
      const doneTodoB = manager.todos.createTodo({ scope: "workspace", workspaceId: wsB.id, title: "B已完成待办" });
      manager.todos.updateTodo(doneTodoB.id, { status: "done" });

      const wsBTimer = manager.timers.createTimer({
        scope: "workspace",
        workspaceId: wsB.id,
        title: "B项目定时任务",
        kind: "notify_user",
        fireAt: "2026-12-25T13:00:00.000Z",
      });

      // 1. Verify WorkspaceSummary extended counts
      const summaries = manager.listWorkspaceSummaries();
      const summaryA = summaries.find((s) => s.workspace.id === wsA.id)!;
      const summaryB = summaries.find((s) => s.workspace.id === wsB.id)!;
      expect(summaryA).toMatchObject({ unreadActionCount: 1, openTodoCount: 0, scheduledTimerCount: 0 });
      expect(summaryB).toMatchObject({
        botCount: 1,
        unreadActionCount: 1, // active unread only (excludes snoozedB)
        openTodoCount: 1, // open workspace todos only (excludes personalTodo & doneTodoB)
        scheduledTimerCount: 1, // scheduled workspace timers only (excludes personalTimer)
      });

      // 2. Attempting deleteWorkspace while wsB still has botB -> throws 409 CONFLICT and does ZERO cleanup!
      let conflictErr: unknown;
      try {
        manager.deleteWorkspace(wsB.id);
      } catch (err) {
        conflictErr = err;
      }
      expect(conflictErr).toBeInstanceOf(AppError);
      expect((conflictErr as AppError).status).toBe(409);
      expect(fs.existsSync(manager.actions.actionsFile(wsB.id))).toBe(true);
      expect(fs.existsSync(manager.todos.workspaceFile(wsB.id))).toBe(true);
      expect(manager.timers.getTimer(wsBTimer.id)).not.toBeNull();

      // 3. Remove botB, then deleteWorkspace(wsB.id) -> cascades cleanly while keeping personal data & wsA 100% intact
      store.deleteBot(botB.id);
      expect(manager.deleteWorkspace(wsB.id)).toBe(true);

      expect(fs.existsSync(manager.actions.actionsFile(wsB.id))).toBe(false);
      expect(fs.existsSync(manager.todos.workspaceFile(wsB.id))).toBe(false);
      expect(manager.timers.getTimer(wsBTimer.id)).toBeNull();

      // Personal files & timers untouched!
      expect(fs.existsSync(manager.todos.personalFile())).toBe(true);
      expect(manager.todos.getTodo(personalTodo.id).title).toBe("老板个人重要待办");
      expect(manager.timers.getTimer(personalTimer.id)?.title).toBe("老板个人提醒");
      // wsA untouched!
      expect(manager.actions.listActions({ workspaceId: wsA.id }).counts.unread).toBe(1);
      // workspace_updated(deleted) emitted!
      expect(wsEvents.some((e) => e.type === "workspace_updated" && e.workspaceId === wsB.id && e.reason === "deleted")).toBe(true);
    } finally {
      unsub();
      await manager.stopAll();
    }
  });
});
