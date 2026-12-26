import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BotRuntimeManager } from "./manager.js";
import { BotStore } from "./store.js";
import { TimerScheduler, computeNextFireAt } from "./timers.js";
import type { BotAgentAdapter, PromptInput, ScheduledTimerRecord } from "./types.js";
import { AppError } from "../core/http.js";
import { handleTimerRoutes } from "../routes/timers.js";
import { handleBotMcpRequest } from "../mcp/mcp-endpoint.js";
import { callToolForBot, listToolsForBot } from "../mcp/tool-groups.js";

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

describe("TimerScheduler — persistence, single-flight, 12h expiry, repeatRule & lock guard", () => {
  it("persists timers atomically with 0600 mode and recovers across restarts (including interrupted firing state)", async () => {
    const dir = makeTempDir("hub-timers-persist-");
    let currentTime = new Date("2026-12-25T08:00:00.000Z");

    const scheduler1 = new TimerScheduler({
      hubDir: dir,
      now: () => currentTime,
      isLocked: () => false,
      sendWechatText: async () => {},
    });

    const created = scheduler1.createTimer({
      title: "喝水休息",
      message: "站起来活动五分钟",
      fireAt: "2026-12-25T08:30:00.000Z",
      kind: "notify_user",
      scope: "personal",
      targetBotId: "bot-leader",
    });

    expect(created.id).toMatch(/^tmr-/);
    expect(fs.existsSync(scheduler1.timersFile)).toBe(true);
    const stat = fs.statSync(scheduler1.timersFile);
    expect(stat.mode & 0o777).toBe(0o600);

    // Simulate process crash while a timer was mid-flight in `firing` status
    const persisted = JSON.parse(fs.readFileSync(scheduler1.timersFile, "utf-8")) as ScheduledTimerRecord[];
    persisted[0]!.status = "firing";
    fs.writeFileSync(scheduler1.timersFile, JSON.stringify(persisted, null, 2), { mode: 0o600 });

    const sent: Array<{ botId: string; text: string }> = [];
    currentTime = new Date("2026-12-25T08:31:00.000Z");

    const scheduler2 = new TimerScheduler({
      hubDir: dir,
      now: () => currentTime,
      isLocked: () => false,
      sendWechatText: async (botId, text) => {
        sent.push({ botId, text });
      },
    });

    // Recovered from firing -> scheduled on boot
    expect(scheduler2.getTimer(created.id)?.status).toBe("scheduled");

    const report = await scheduler2.tick();
    expect(report.fired).toBe(1);
    expect(sent).toEqual([{ botId: "bot-leader", text: "⏰ 定时提醒：喝水休息\n站起来活动五分钟" }]);
    expect(scheduler2.getTimer(created.id)?.status).toBe("completed");
    expect(scheduler2.getTimer(created.id)?.lastFiredAt).toBe("2026-12-25T08:31:00.000Z");
  });

  it("enforces single-flight tick execution so concurrent ticks never double-fire", async () => {
    const dir = makeTempDir("hub-timers-singleflight-");
    const now = new Date("2026-12-25T09:00:00.000Z");

    let releaseSend!: () => void;
    const sendBlocked = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    let sendCount = 0;

    const scheduler = new TimerScheduler({
      hubDir: dir,
      now: () => now,
      isLocked: () => false,
      sendWechatText: async () => {
        sendCount++;
        await sendBlocked;
      },
    });

    scheduler.createTimer({
      title: "单飞验证",
      fireAt: "2026-12-25T08:59:00.000Z",
      kind: "notify_user",
      targetBotId: "bot-a",
    });

    const firstTick = scheduler.tick();
    // Allow first tick to enter sendWechatText
    await new Promise((r) => setTimeout(r, 10));
    const secondReport = await scheduler.tick();
    expect(secondReport.skippedInFlight).toBe(true);
    expect(secondReport.fired).toBe(0);

    releaseSend();
    const firstReport = await firstTick;
    expect(firstReport.skippedInFlight).toBe(false);
    expect(firstReport.fired).toBe(1);
    expect(sendCount).toBe(1);
  });

  it("enforces 12h expiry anti-avalanche for one-shot and advances repeating timers without burst firing", async () => {
    const dir = makeTempDir("hub-timers-avalanche-");
    let currentTime = new Date("2026-12-25T08:00:00.000Z");
    const sent: string[] = [];

    const scheduler = new TimerScheduler({
      hubDir: dir,
      now: () => currentTime,
      isLocked: () => false,
      sendWechatText: async (_botId, text) => {
        sent.push(text);
      },
    });

    const oneShotStale = scheduler.createTimer({
      title: "过期单次提醒",
      fireAt: "2026-12-24T19:00:00.000Z", // 13h ago -> > 12h
      kind: "notify_user",
      repeatRule: "none",
      targetBotId: "bot-a",
    });

    const repeatStale = scheduler.createTimer({
      title: "工作日早报",
      fireAt: "2026-12-21T09:00:00.000Z", // Monday 4 days ago -> > 12h
      kind: "notify_user",
      repeatRule: "weekdays",
      targetBotId: "bot-a",
    });

    const withinWindow = scheduler.createTimer({
      title: "窗口内提醒",
      fireAt: "2026-12-25T02:00:00.000Z", // 6h ago -> <= 12h
      kind: "notify_user",
      repeatRule: "none",
      targetBotId: "bot-a",
    });

    const report = await scheduler.tick();
    expect(report.expired).toBe(1);
    expect(report.advanced).toBe(1);
    expect(report.fired).toBe(1);
    expect(sent).toEqual(["⏰ 定时提醒：窗口内提醒"]);

    expect(scheduler.getTimer(oneShotStale.id)?.status).toBe("expired");
    const advancedRecord = scheduler.getTimer(repeatStale.id)!;
    expect(advancedRecord.status).toBe("scheduled");
    // 2026-12-25 is Friday; next weekday slot strictly after 08:00Z is 2026-12-25T09:00:00.000Z
    expect(advancedRecord.fireAt).toBe("2026-12-25T09:00:00.000Z");
    expect(scheduler.getTimer(withinWindow.id)?.status).toBe("completed");

    // Verify repeatRule advancement math across daily, weekdays (Fri -> Mon), and weekly
    expect(computeNextFireAt("2026-12-25T09:00:00.000Z", "daily", new Date("2026-12-25T09:00:05.000Z"))).toBe(
      "2026-12-26T09:00:00.000Z",
    );
    expect(computeNextFireAt("2026-12-25T09:00:00.000Z", "weekdays", new Date("2026-12-25T09:00:05.000Z"))).toBe(
      "2026-12-28T09:00:00.000Z", // skips Sat 26 & Sun 27
    );
    expect(computeNextFireAt("2026-12-25T09:00:00.000Z", "weekly", new Date("2026-12-25T09:00:05.000Z"))).toBe(
      "2027-01-01T09:00:00.000Z",
    );

    // Advance clock to Friday 09:01Z -> repeatStale fires ONCE and advances to Monday 2026-12-28T09:00Z
    currentTime = new Date("2026-12-25T09:01:00.000Z");
    const report2 = await scheduler.tick();
    expect(report2.fired).toBe(1);
    expect(sent).toHaveLength(2);
    expect(scheduler.getTimer(repeatStale.id)?.fireAt).toBe("2026-12-28T09:00:00.000Z");
    expect(scheduler.getTimer(repeatStale.id)?.status).toBe("scheduled");
  });

  it("pauses firing when isLocked() is true without dropping timers, then fires after unlock", async () => {
    const dir = makeTempDir("hub-timers-lock-");
    let locked = true;
    const now = new Date("2026-12-25T10:00:00.000Z");
    const sent: string[] = [];

    const scheduler = new TimerScheduler({
      hubDir: dir,
      now: () => now,
      isLocked: () => locked,
      sendWechatText: async (_botId, text) => {
        sent.push(text);
      },
    });

    const timer = scheduler.createTimer({
      title: "解锁后补发",
      fireAt: "2026-12-25T09:55:00.000Z",
      kind: "notify_user",
      targetBotId: "bot-a",
    });

    const lockedReport = await scheduler.tick();
    expect(lockedReport.skippedLocked).toBe(true);
    expect(lockedReport.fired).toBe(0);
    expect(sent).toHaveLength(0);
    expect(scheduler.getTimer(timer.id)?.status).toBe("scheduled");

    locked = false;
    const unlockedReport = await scheduler.tick();
    expect(unlockedReport.skippedLocked).toBe(false);
    expect(unlockedReport.fired).toBe(1);
    expect(sent).toEqual(["⏰ 定时提醒：解锁后补发"]);
    expect(scheduler.getTimer(timer.id)?.status).toBe("completed");
  });
});

describe("BotRuntimeManager integration — notify_user zero-token, wake_bot workspace isolation, MCP & mailbox proactive WeChat", () => {
  it("executes notify_user with zero LLM tokens and wake_bot inside same workspace while blocking cross-workspace 403", async () => {
    const dir = makeTempDir("hub-timers-mgr-");
    const store = new BotStore(dir);
    const wsA = store.resolveWorkspaceOrThrow();
    const wsB = store.createWorkspace({ name: "隔离项目 B" });

    let currentTime = new Date("2026-12-25T10:00:00.000Z");
    const wechatSent: Array<{ to: string; text: string }> = [];
    const adapterPrompts: Array<{ botId: string; input: PromptInput }> = [];

    const makeAdapter = (botId: string): BotAgentAdapter => ({
      framework: "custom",
      start: async () => {},
      stop: async () => {},
      interrupt: async () => {},
      health: () => ({ ok: true, status: "running", sessionId: `sid-${botId}` }),
      sendPrompt: async (input) => {
        adapterPrompts.push({ botId, input });
        return { finalText: `woke:${botId}`, sessionId: `sid-${botId}` };
      },
    });

    const manager = new BotRuntimeManager({
      store,
      createAdapter: (bot) => makeAdapter(bot.id),
      sendWechatText: async (_baseUrl, _token, to, text) => {
        wechatSent.push({ to, text });
      },
      isHubLocked: () => false,
      timerOptions: { now: () => currentTime },
      log: () => {},
      logError: () => {},
    });

    try {
      const leaderA = store.createBot({
        workspaceId: wsA.id,
        name: "项目A领导",
        tier: "leader",
        framework: "custom",
      });
      const workerA = store.createBot({
        workspaceId: wsA.id,
        name: "项目A后端",
        tier: "worker",
        reportsTo: leaderA.id,
        framework: "custom",
      });
      const workerB = store.createBot({
        workspaceId: wsB.id,
        name: "项目B员工",
        tier: "worker",
        framework: "custom",
      });

      store.saveWechatAccount(leaderA.id, {
        token: "wx-tok-secret",
        baseUrl: "https://ilink.test",
        accountId: "acc-leader",
        userId: "wx-boss-1",
        savedAt: currentTime.toISOString(),
      });

      // 1. notify_user -> Zero LLM tokens (adapterPrompts remains 0), cleans markdown and pushes WeChat
      manager.timers.createTimer(
        {
          title: "周会提醒",
          message: "请准备 **进度汇报**",
          kind: "notify_user",
          scope: "workspace",
          workspaceId: wsA.id,
          targetBotId: leaderA.id,
          delayMinutes: 5,
        },
        { botId: leaderA.id, tier: "leader", workspaceId: wsA.id },
      );

      currentTime = new Date("2026-12-25T10:06:00.000Z");
      const r1 = await manager.timers.tick();
      expect(r1.fired).toBe(1);
      expect(adapterPrompts).toHaveLength(0); // Zero LLM Token!
      expect(wechatSent).toEqual([
        { to: "wx-boss-1", text: "⏰ 定时提醒：周会提醒\n请准备 进度汇报" },
      ]);

      // 2. Cross-workspace wake_bot MUST throw 403 FORBIDDEN
      let crossWsErr: unknown;
      try {
        manager.timers.createTimer(
          {
            title: "越权唤醒",
            message: "偷看项目B代码",
            kind: "wake_bot",
            scope: "workspace",
            workspaceId: wsA.id,
            targetBotId: workerB.id,
            delayMinutes: 1,
          },
          { botId: leaderA.id, tier: "leader", workspaceId: wsA.id },
        );
      } catch (err) {
        crossWsErr = err;
      }
      expect(crossWsErr).toBeInstanceOf(AppError);
      expect((crossWsErr as AppError).status).toBe(403);
      expect((crossWsErr as AppError).code).toBe("FORBIDDEN");

      // 3. Same-workspace wake_bot succeeds and dispatches prompt to workerA
      const wakeTimer = manager.timers.createTimer(
        {
          title: "每日巡检",
          message: "请检查日志并汇报",
          kind: "wake_bot",
          scope: "workspace",
          workspaceId: wsA.id,
          targetBotId: workerA.id,
          delayMinutes: 2,
        },
        { botId: leaderA.id, tier: "leader", workspaceId: wsA.id },
      );

      currentTime = new Date("2026-12-25T10:09:00.000Z");
      const r2 = await manager.timers.tick();
      expect(r2.fired).toBe(1);
      expect(adapterPrompts).toHaveLength(1);
      expect(adapterPrompts[0]!.botId).toBe(workerA.id);
      expect(adapterPrompts[0]!.input.channel).toBe("timer");
      expect(adapterPrompts[0]!.input.text).toContain("请检查日志并汇报");
      expect(manager.timers.getTimer(wakeTimer.id)?.status).toBe("completed");
    } finally {
      await manager.stopAll();
    }
  });

  it("enforces L2/L3 forbidden personal scope via MCP hub-schedule while allowing L1 leader and workspace scope", async () => {
    const dir = makeTempDir("hub-timers-mcp-");
    const store = new BotStore(dir);
    const ws = store.resolveWorkspaceOrThrow();
    const currentTime = new Date("2026-12-25T10:00:00.000Z");

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      timerOptions: { now: () => currentTime },
      log: () => {},
      logError: () => {},
    });

    try {
      const leader = store.createBot({ workspaceId: ws.id, name: "L1总控", tier: "leader", framework: "custom" });
      const lead = store.createBot({ workspaceId: ws.id, name: "L2架构", tier: "lead", reportsTo: leader.id, framework: "custom" });
      const worker = store.createBot({ workspaceId: ws.id, name: "L3后端", tier: "worker", reportsTo: lead.id, framework: "custom" });

      // Verify MCP tools/list mounts hub-schedule automatically whenever a communication channel is bound
      // (channel-driven, NOT tier-gated): unbound bots omit it; binding WeChat on even an L3 worker mounts it
      const listUnboundLeaderRes = (await mcpPost(manager, leader.id, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      })) as { result: { tools: Array<{ name: string }> } };
      expect(listUnboundLeaderRes.result.tools.map((t) => t.name)).not.toContain("schedule_reminder");

      store.saveWechatAccount(worker.id, {
        token: "wx-tok-timer-test",
        baseUrl: "https://ilink.test",
        accountId: "acc-timer",
        userId: "u-timer",
        savedAt: new Date().toISOString(),
      });
      const listBoundWorkerRes = (await mcpPost(manager, worker.id, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
      })) as { result: { tools: Array<{ name: string }> } };
      const workerToolNames = listBoundWorkerRes.result.tools.map((t) => t.name);
      expect(workerToolNames).toContain("schedule_reminder");
      expect(workerToolNames).toContain("list_reminders");
      expect(workerToolNames).toContain("cancel_reminder");

      const makeCtx = (botId: string) => ({
        botId,
        manager,
        restartHandler: () => ({ accepted: false, message: "noop" }),
        isHubLocked: () => false,
      });

      // L1 leader creates personal timer -> allowed
      const l1Create = await callToolForBot(makeCtx(leader.id), "schedule_reminder", {
        title: "老板个人日程",
        delayMinutes: 15,
        scope: "personal",
      });
      expect(l1Create?.isError).toBeUndefined();
      const personalTimerId = (JSON.parse(l1Create!.content[0]!.text!) as { timer: ScheduledTimerRecord }).timer.id;

      // L2 lead tries to create personal timer -> 403 FORBIDDEN
      const l2CreatePersonal = await callToolForBot(makeCtx(lead.id), "schedule_reminder", {
        title: "越权个人提醒",
        delayMinutes: 10,
        scope: "personal",
      });
      expect(l2CreatePersonal?.isError).toBe(true);
      expect(l2CreatePersonal?.content[0]?.text).toContain("403 FORBIDDEN");

      // L3 worker tries to list personal timers -> 403 FORBIDDEN
      const l3ListPersonal = await callToolForBot(makeCtx(worker.id), "list_reminders", {
        scope: "personal",
      });
      expect(l3ListPersonal?.isError).toBe(true);
      expect(l3ListPersonal?.content[0]?.text).toContain("403 FORBIDDEN");

      // L3 worker lists without scope -> does NOT leak personal timers
      const l3ListDefault = await callToolForBot(makeCtx(worker.id), "list_reminders", {});
      expect(l3ListDefault?.isError).toBeUndefined();
      const l3Timers = (JSON.parse(l3ListDefault!.content[0]!.text!) as { timers: ScheduledTimerRecord[] }).timers;
      expect(l3Timers.some((t) => t.id === personalTimerId)).toBe(false);

      // L3 worker tries to cancel personal timer -> 403 FORBIDDEN
      const l3CancelPersonal = await callToolForBot(makeCtx(worker.id), "cancel_reminder", {
        timerId: personalTimerId,
      });
      expect(l3CancelPersonal?.isError).toBe(true);
      expect(l3CancelPersonal?.content[0]?.text).toContain("403 FORBIDDEN");

      // L3 worker creates & cancels workspace timer -> allowed
      const l3CreateWs = await callToolForBot(makeCtx(worker.id), "schedule_reminder", {
        title: "检查构建产物",
        delayMinutes: 30,
        scope: "workspace",
      });
      expect(l3CreateWs?.isError).toBeUndefined();
      const wsTimerId = (JSON.parse(l3CreateWs!.content[0]!.text!) as { timer: ScheduledTimerRecord }).timer.id;

      const l3CancelWs = await callToolForBot(makeCtx(worker.id), "cancel_reminder", {
        timerId: wsTimerId,
      });
      expect(l3CancelWs?.isError).toBeUndefined();
      expect(manager.timers.getTimer(wsTimerId)?.status).toBe("cancelled");

      // Verify listToolsForBot mounts hub-schedule strictly by channel binding (regardless of tier)
      expect(listToolsForBot(makeCtx(worker.id)).map((t) => t.name)).toContain("schedule_reminder");
      expect(listToolsForBot(makeCtx(leader.id)).map((t) => t.name)).not.toContain("schedule_reminder");
      expect(listToolsForBot(makeCtx(lead.id)).map((t) => t.name)).not.toContain("schedule_reminder");
    } finally {
      await manager.stopAll();
    }
  });

  it("handles REST /api/timers CRUD with Zod v4 validation, ApiEnvelope, X-Request-Id and 404 TIMER_NOT_FOUND", async () => {
    const dir = makeTempDir("hub-timers-rest-");
    const store = new BotStore(dir);
    const ws = store.resolveWorkspaceOrThrow();
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      timerOptions: { now: () => new Date("2026-12-25T12:00:00.000Z") },
      log: () => {},
      logError: () => {},
    });

    try {
      // 1. Validation error: missing fireAt and delayMinutes
      const badRes1 = await handleTimerRoutes(
        new Request("http://127.0.0.1/api/timers", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Request-Id": "req_timer_bad1" },
          body: JSON.stringify({ title: "缺时间" }),
        }),
        "/timers",
        manager,
        "req_timer_bad1",
      );
      expect(badRes1!.status).toBe(400);
      expect(badRes1!.headers.get("X-Request-Id")).toBe("req_timer_bad1");
      const badJson1 = (await badRes1!.json()) as { ok: boolean; error: { code: string }; requestId: string };
      expect(badJson1.ok).toBe(false);
      expect(badJson1.error.code).toBe("VALIDATION_ERROR");
      expect(badJson1.requestId).toBe("req_timer_bad1");

      // 2. Validation error: providing both fireAt and delayMinutes
      const badRes2 = await handleTimerRoutes(
        new Request("http://127.0.0.1/api/timers", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title: "双时间冲突",
            fireAt: "2026-12-25T13:00:00.000Z",
            delayMinutes: 10,
          }),
        }),
        "/timers",
        manager,
        "req_timer_bad2",
      );
      expect(badRes2!.status).toBe(400);

      // 3. POST /api/timers -> 201
      const createRes = await handleTimerRoutes(
        new Request("http://127.0.0.1/api/timers", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title: "下午评审",
            message: "准时参加架构评审",
            delayMinutes: 45,
            scope: "workspace",
            workspaceId: ws.id,
            repeatRule: "daily",
          }),
        }),
        "/timers",
        manager,
        "req_timer_create",
      );
      expect(createRes!.status).toBe(201);
      const createJson = (await createRes!.json()) as {
        ok: true;
        data: { timer: ScheduledTimerRecord };
        requestId: string;
      };
      expect(createJson.ok).toBe(true);
      expect(createJson.data.timer.fireAt).toBe("2026-12-25T12:45:00.000Z");
      const timerId = createJson.data.timer.id;

      // 4. GET /api/timers?workspaceId=...&scope=workspace&status=scheduled
      const listRes = await handleTimerRoutes(
        new Request(`http://127.0.0.1/api/timers?workspaceId=${ws.id}&scope=workspace&status=scheduled`, {
          method: "GET",
        }),
        "/timers",
        manager,
        "req_timer_list",
      );
      expect(listRes!.status).toBe(200);
      const listJson = (await listRes!.json()) as { ok: true; data: { timers: ScheduledTimerRecord[] } };
      expect(listJson.data.timers).toHaveLength(1);
      expect(listJson.data.timers[0]!.id).toBe(timerId);

      // 5. PATCH /api/timers/:timerId
      const patchRes = await handleTimerRoutes(
        new Request(`http://127.0.0.1/api/timers/${timerId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title: "下午评审（改期）",
            repeatRule: "weekly",
          }),
        }),
        `/timers/${timerId}`,
        manager,
        "req_timer_patch",
      );
      expect(patchRes!.status).toBe(200);
      const patchJson = (await patchRes!.json()) as { ok: true; data: { timer: ScheduledTimerRecord } };
      expect(patchJson.data.timer.title).toBe("下午评审（改期）");
      expect(patchJson.data.timer.repeatRule).toBe("weekly");

      // 5b. Forbid manual PATCH status="firing" & personal+wake_bot isolation guard
      const badFiringRes = await handleTimerRoutes(
        new Request(`http://127.0.0.1/api/timers/${timerId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: "firing" }),
        }),
        `/timers/${timerId}`,
        manager,
        "req_timer_bad_firing",
      );
      expect(badFiringRes!.status).toBe(400);
      expect(((await badFiringRes!.json()) as { error: { code: string } }).error.code).toBe("VALIDATION_ERROR");

      const badPersonalWakeRes = await handleTimerRoutes(
        new Request("http://127.0.0.1/api/timers", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title: "越界个人唤醒",
            scope: "personal",
            kind: "wake_bot",
            targetBotId: "bot-any",
            delayMinutes: 10,
          }),
        }),
        "/timers",
        manager,
        "req_timer_bad_personal_wake",
      );
      expect(badPersonalWakeRes!.status).toBe(400);
      expect(((await badPersonalWakeRes!.json()) as { error: { code: string } }).error.code).toBe("VALIDATION_ERROR");

      // 6. DELETE /api/timers/:timerId
      const delRes = await handleTimerRoutes(
        new Request(`http://127.0.0.1/api/timers/${timerId}`, { method: "DELETE" }),
        `/timers/${timerId}`,
        manager,
        "req_timer_del",
      );
      expect(delRes!.status).toBe(200);
      const delJson = (await delRes!.json()) as { ok: true; data: { deleted: boolean; timerId: string } };
      expect(delJson.data).toEqual({ deleted: true, timerId });

      // 7. 404 TIMER_NOT_FOUND on missing ID
      const notFoundRes = await handleTimerRoutes(
        new Request("http://127.0.0.1/api/timers/tmr-does-not-exist", { method: "DELETE" }),
        "/timers/tmr-does-not-exist",
        manager,
        "req_timer_404",
      );
      expect(notFoundRes!.status).toBe(404);
      const notFoundJson = (await notFoundRes!.json()) as { ok: false; error: { code: string } };
      expect(notFoundJson.error.code).toBe("TIMER_NOT_FOUND");
    } finally {
      await manager.stopAll();
    }
  });

  it("proactively pushes WeChat text during L1 leader mailbox turn via deliverToolReply while keeping worker/unbound semantics intact", async () => {
    const dir = makeTempDir("hub-mailbox-wechat-");
    const store = new BotStore(dir);
    let locked = false;
    const wechatSent: Array<{ to: string; text: string }> = [];

    const outcomes: Array<{ botName: string; delivered: boolean; note: string }> = [];

    const manager: BotRuntimeManager = new BotRuntimeManager({
      store,
      sendWechatText: async (_baseUrl, _token, to, text) => {
        wechatSent.push({ to, text });
      },
      isHubLocked: () => locked,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async () => {
          const outcome = await manager.deliverToolReply(bot.id, `**汇报**：${bot.name} 收到邮箱回报`);
          outcomes.push({ botName: bot.name, ...outcome });
          return { finalText: "done", sessionId: `sid-${bot.id}` };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const leaderBound = store.createBot({ name: "L1绑微信", tier: "leader", framework: "custom" });
      const leaderUnbound = store.createBot({ name: "L1未绑微信", tier: "leader", framework: "custom" });
      const workerBound = store.createBot({ name: "L3绑微信", tier: "worker", framework: "custom" });

      store.saveWechatAccount(leaderBound.id, {
        token: "wx-tok-leader",
        baseUrl: "https://ilink.test",
        accountId: "acc-1",
        userId: "boss-wx-id",
        savedAt: new Date().toISOString(),
      });
      store.saveWechatAccount(workerBound.id, {
        token: "wx-tok-worker",
        baseUrl: "https://ilink.test",
        accountId: "acc-2",
        userId: "worker-wx-id",
        savedAt: new Date().toISOString(),
      });

      // 1. L1 leader with WeChat bound in mailbox turn -> auto proactive WeChat push!
      await manager.dispatchPrompt(leaderBound.id, "下属汇报已完成", "mailbox", "system:mailbox");
      expect(wechatSent).toEqual([{ to: "boss-wx-id", text: "汇报：L1绑微信 收到邮箱回报" }]);
      expect(outcomes[0]).toMatchObject({ botName: "L1绑微信", delivered: true });
      const leaderMsgs = store.listMessages(leaderBound.id, 10);
      expect(leaderMsgs.some((m) => m.tools?.some((t) => t.name === "send_channel_reply"))).toBe(true);

      // 2. L1 leader WITHOUT WeChat bound -> preserves existing non-delivered semantics
      await manager.dispatchPrompt(leaderUnbound.id, "下属汇报已完成", "mailbox", "system:mailbox");
      expect(wechatSent).toHaveLength(1);
      expect(outcomes[1]).toEqual({
        botName: "L1未绑微信",
        delivered: false,
        note: "当前无外部渠道上下文，已记录到本轮工具流",
      });

      // 3. L3 worker WITH WeChat bound -> preserves existing non-delivered semantics (non-leader must not auto-push)
      await manager.dispatchPrompt(workerBound.id, "收到派单", "mailbox", "system:mailbox");
      expect(wechatSent).toHaveLength(1);
      expect(outcomes[2]).toEqual({
        botName: "L3绑微信",
        delivered: false,
        note: "当前无外部渠道上下文，已记录到本轮工具流",
      });

      // 4. Direct sendProactiveWechatText rejects with 423 HUB_LOCKED when locked
      locked = true;
      let lockedErr: unknown;
      try {
        await manager.sendProactiveWechatText(leaderBound.id, "锁定测试");
      } catch (err) {
        lockedErr = err;
      }
      expect(lockedErr).toBeInstanceOf(AppError);
      expect((lockedErr as AppError).status).toBe(423);
      expect((lockedErr as AppError).code).toBe("HUB_LOCKED");
    } finally {
      await manager.stopAll();
    }
  });

  it("isolates throwing or hanging onTickMaintenance with timeout protection so normal timers and subsequent ticks never stall", async () => {
    const dir = makeTempDir("hub-timers-maint-");
    let fakeNow = new Date("2026-12-25T10:00:00.000Z");
    const firedTexts: string[] = [];

    // 1. Synchronous & async throwing maintenance never blocks normal timer firing or next tick
    let throwMode: "sync" | "async" = "sync";
    let throwCalls = 0;
    const throwingScheduler = new TimerScheduler({
      hubDir: dir,
      now: () => fakeNow,
      isLocked: () => false,
      maintenanceTimeoutMs: 50,
      onTickMaintenance: () => {
        throwCalls++;
        if (throwMode === "sync") {
          throw new Error("sync maintenance crash");
        }
        return Promise.reject(new Error("async maintenance crash"));
      },
      sendWechatText: async (_botId, text) => {
        firedTexts.push(text);
      },
    });

    throwingScheduler.createTimer({
      title: "维护同步抛错时仍应触发",
      targetBotId: "bot-a",
      fireAt: "2026-12-25T10:00:00.000Z",
    });
    const r1 = await throwingScheduler.tick();
    expect(r1.skippedInFlight).toBe(false);
    expect(r1.fired).toBe(1);
    expect(throwCalls).toBe(1);

    throwMode = "async";
    throwingScheduler.createTimer({
      title: "维护异步抛错时仍应触发",
      targetBotId: "bot-a",
      fireAt: "2026-12-25T10:00:00.000Z",
    });
    const r2 = await throwingScheduler.tick();
    expect(r2.skippedInFlight).toBe(false);
    expect(r2.fired).toBe(1);
    expect(throwCalls).toBe(2);
    expect(firedTexts).toHaveLength(2);

    // 2. Hanging maintenance times out cleanly, fires due timers, releases tick lock, and next tick works!
    const dir2 = makeTempDir("hub-timers-maint-hang-");
    const hangFired: string[] = [];
    let releaseHangingMaint!: () => void;
    let hangCallCount = 0;

    const hangingScheduler = new TimerScheduler({
      hubDir: dir2,
      now: () => fakeNow,
      isLocked: () => false,
      maintenanceTimeoutMs: 40,
      onTickMaintenance: () => {
        hangCallCount++;
        if (hangCallCount === 1) {
          return new Promise<void>((resolve) => {
            releaseHangingMaint = resolve;
          });
        }
        return Promise.resolve();
      },
      sendWechatText: async (_botId, text) => {
        hangFired.push(text);
      },
    });

    hangingScheduler.createTimer({
      title: "维护超时期间仍需正常触发-1",
      targetBotId: "bot-a",
      fireAt: "2026-12-25T10:00:00.000Z",
    });

    const tStart = Date.now();
    const hr1 = await hangingScheduler.tick();
    const elapsedMs = Date.now() - tStart;
    expect(hr1.skippedInFlight).toBe(false);
    expect(hr1.fired).toBe(1);
    expect(elapsedMs).toBeLessThan(1000);
    expect(hangFired).toHaveLength(1);

    // Next tick while first maintenance is still hanging: tick lock MUST be released,
    // duplicate maintenance MUST be skipped, and newly due timer MUST still fire!
    hangingScheduler.createTimer({
      title: "上一轮维护挂起时下一轮仍应触发-2",
      targetBotId: "bot-a",
      fireAt: "2026-12-25T10:00:00.000Z",
    });
    const hr2 = await hangingScheduler.tick();
    expect(hr2.skippedInFlight).toBe(false);
    expect(hr2.fired).toBe(1);
    expect(hangCallCount).toBe(1); // did not spawn overlapping duplicate maintenance
    expect(hangFired).toHaveLength(2);

    // Once hanging maintenance finally resolves, future tick resumes maintenance normally
    releaseHangingMaint();
    await new Promise((r) => setTimeout(r, 10));
    const hr3 = await hangingScheduler.tick();
    expect(hr3.skippedInFlight).toBe(false);
    expect(hangCallCount).toBe(2);
  });
});
