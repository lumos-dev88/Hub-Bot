import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AppError } from "../core/http.js";
import { BotRuntimeManager } from "./manager.js";
import { BotStore } from "./store.js";
import type { BotStreamEvent } from "./types.js";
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

describe("HUB-8 P0 — wait_mailbox same-turn continuity, lease yield, zero double-wake & interrupt", () => {
  it("yields caller directory write lease during wait_mailbox so subordinate can write, delivers directly without double-wake, and reacquires lease", async () => {
    const hubDir = makeTempDir("hub-wait-lease-");
    const sharedDir = makeTempDir("hub-wait-shared-repo-");
    const store = new BotStore(hubDir);

    let leaderTurns = 0;
    let workerTurns = 0;
    let leaseHeldWhileWorkerRan = true;
    let leaseReacquiredAfterWait = false;
    let directDeliveryReason: string | undefined;
    let waiterMessagesCount = 0;

    const manager: BotRuntimeManager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input) => {
          if (bot.tier === "leader") {
            leaderTurns++;
            // Dispatch task to worker on the EXACT SAME directory that leader currently holds a write lease on!
            const created = manager.createTeamTask(bot.id, {
              title: "修改共享仓库",
              assignee: "L3-Worker",
              guidedDirs: [sharedDir],
            });
            // Leader MUST hold the write lease before wait_mailbox
            expect(manager.getLockedWriteDirs(bot.id).length).toBe(1);

            // Suspend in the SAME turn waiting for worker reply
            const waitRes = await manager.waitForMailboxMessages(bot.id, {
              taskIds: [created.task.id],
              fromBots: ["L3-Worker"],
              timeoutMs: 10_000,
            });
            waiterMessagesCount = waitRes.messages.length;
            expect(waitRes.timedOut).toBe(false);
            expect(waitRes.messages[0]?.body).toBe("共享目录改动已完成");

            // After wait_mailbox returns, leader MUST have reacquired its write lease!
            leaseReacquiredAfterWait = manager.getLockedWriteDirs(bot.id).length === 1;
            return { finalText: "同回合汇总完成", sessionId: `sid-${bot.id}` };
          }

          if (bot.tier === "worker") {
            workerTurns++;
            // When worker runs, leader MUST have yielded its write lease so worker wasn't deadlocked!
            const leaderBot = store.findBotByIdOrName("L1-Leader")!;
            leaseHeldWhileWorkerRan = manager.getLockedWriteDirs(leaderBot.id).length > 0;
            const taskMatch = /task_id="(task-[a-z0-9-]+)"/i.exec(input.text);
            const sendRes = manager.sendMailboxMessage({
              fromBotId: bot.id,
              to: leaderBot.id,
              kind: "report",
              subject: "任务汇报",
              body: "共享目录改动已完成",
              taskId: taskMatch?.[1],
            });
            directDeliveryReason = sendRes.wakeSkippedReason;
            expect(sendRes.autoWakeScheduled).toBe(false);
            return { finalText: "已汇报", sessionId: `sid-${bot.id}` };
          }
          return { finalText: "ok" };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const leader = store.createBot({
        name: "L1-Leader",
        tier: "leader",
        framework: "custom",
        frameworkConfig: { workingDir: sharedDir, endpointOrCommand: "noop" },
      });
      await manager.addProject(leader.id, { workingDir: sharedDir, activate: true });

      const worker = store.createBot({
        name: "L3-Worker",
        tier: "worker",
        reportsTo: leader.id,
        framework: "custom",
        frameworkConfig: { workingDir: sharedDir, endpointOrCommand: "noop" },
      });
      await manager.addProject(worker.id, { workingDir: sharedDir, activate: true });

      const turnRes = await manager.dispatchPrompt(leader.id, "请协同完成共享目录修改", "dashboard", "user");
      expect(turnRes.finalText).toBe("同回合汇总完成");

      // Let any stray microtasks settle to prove NO duplicate wakeup turn fired on leader
      await new Promise((r) => setTimeout(r, 80));

      expect(workerTurns).toBe(1);
      expect(leaderTurns).toBe(1); // ZERO double wakeup!
      expect(leaseHeldWhileWorkerRan).toBe(false);
      expect(leaseReacquiredAfterWait).toBe(true);
      expect(directDeliveryReason).toBe("delivered_to_active_waiter");
      expect(waiterMessagesCount).toBe(1);
      expect(store.countUnreadMailbox(leader.id)).toBe(0);
    } finally {
      await manager.stopAll();
    }
  });

  it("returns immediately on existing unread mail, enforces guards (worker/self/cross-workspace/timeout), and aborts immediately on interruptBot", async () => {
    const hubDir = makeTempDir("hub-wait-guards-");
    const store = new BotStore(hubDir);
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      log: () => {},
      logError: () => {},
    });

    try {
      const wsA = manager.createWorkspace({ name: "项目 A" });
      const wsB = manager.createWorkspace({ name: "项目 B" });
      const leaderA = store.createBot({ workspaceId: wsA.id, name: "A-L1", tier: "leader", framework: "custom" });
      const workerA = store.createBot({
        workspaceId: wsA.id,
        name: "A-L3",
        tier: "worker",
        reportsTo: leaderA.id,
        framework: "custom",
      });
      const workerB = store.createBot({ workspaceId: wsB.id, name: "B-L3", tier: "worker", framework: "custom" });

      // 1. Worker blocked with 403 FORBIDDEN
      await expect(manager.waitForMailboxMessages(workerA.id, {})).rejects.toMatchObject({
        status: 403,
        code: "FORBIDDEN",
      });

      // 2. Waiting on self blocked with 400 VALIDATION_ERROR
      await expect(
        manager.waitForMailboxMessages(leaderA.id, { fromBots: [leaderA.id] }),
      ).rejects.toMatchObject({
        status: 400,
        code: "VALIDATION_ERROR",
      });

      // 3. Cross-workspace Bot blocked with 403 FORBIDDEN
      await expect(
        manager.waitForMailboxMessages(leaderA.id, { fromBots: [workerB.id] }),
      ).rejects.toMatchObject({
        status: 403,
        code: "FORBIDDEN",
      });

      // 4. MCP Zod rejects timeoutMs out of [5000..120000]
      const badTimeout = await callToolForBot(
        {
          botId: leaderA.id,
          manager,
          restartHandler: () => ({ accepted: false, message: "noop" }),
          isHubLocked: () => false,
        },
        "wait_mailbox",
        { timeoutMs: 1000 },
      );
      expect(badTimeout?.isError).toBe(true);

      // 5. Existing unread matching mail returns immediately with waitedMs=0 and marks read
      manager.sendMailboxMessage({
        fromBotId: workerA.id,
        to: leaderA.id,
        kind: "report",
        subject: "已有回报",
        body: "早已就绪",
        taskId: "task-ready-1",
        deliveryMode: "passive",
      });
      expect(store.countUnreadMailbox(leaderA.id)).toBe(1);

      const immRes = await manager.waitForMailboxMessages(leaderA.id, {
        taskIds: ["task-ready-1"],
        fromBots: ["A-L3"],
        timeoutMs: 10_000,
      });
      expect(immRes.timedOut).toBe(false);
      expect(immRes.waitedMs).toBe(0);
      expect(immRes.messages).toHaveLength(1);
      expect(immRes.messages[0]?.body).toBe("早已就绪");
      expect(store.countUnreadMailbox(leaderA.id)).toBe(0);

      // 6. Active wait is aborted immediately when interruptBot(leaderA.id) is called
      const waitPromise = manager.waitForMailboxMessages(leaderA.id, {
        fromBots: ["A-L3"],
        timeoutMs: 30_000,
      });
      await new Promise((r) => setTimeout(r, 25));
      await manager.interruptBot(leaderA.id);
      const interruptedRes = await waitPromise;
      expect(interruptedRes.timedOut).toBe(false);
      expect(interruptedRes.interrupted).toBe(true);
      expect(interruptedRes.messages).toEqual([]);
      expect(interruptedRes.waitedMs).toBeLessThan(2000);
    } finally {
      await manager.stopAll();
    }
  });
});

describe("HUB-8 P1 — passive deliveryMode piggyback & blockedBy DAG auto-unlock", () => {
  it("never wakes idle Bot on passive mail (even after wakeup turn finally re-check), and piggybacks passive updates on next normal turn", async () => {
    const hubDir = makeTempDir("hub-passive-mail-");
    const store = new BotStore(hubDir);
    const prompts: Array<{ botId: string; channel: string; text: string }> = [];

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input) => {
          prompts.push({ botId: bot.id, channel: input.channel ?? "", text: input.text });
          // During leader's mailbox wakeup turn, inject a passive mail to test `finally` does NOT spuriously re-wake!
          if (bot.tier === "leader" && input.channel === "mailbox") {
            const w = store.findBotByIdOrName("L3-Worker")!;
            manager.sendMailboxMessage({
              fromBotId: w.id,
              to: bot.id,
              kind: "notice",
              deliveryMode: "passive",
              subject: "静默进度更新",
              body: "已完成 50%，无需打扰",
            });
          }
          return { finalText: "收到", sessionId: `sid-${bot.id}` };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const leader = store.createBot({ name: "L1-Leader", tier: "leader", framework: "custom" });
      const worker = store.createBot({
        name: "L3-Worker",
        tier: "worker",
        reportsTo: leader.id,
        framework: "custom",
      });

      // 1. Standalone passive mail -> never wakes idle leader
      const passiveRes = manager.sendMailboxMessage({
        fromBotId: worker.id,
        to: leader.id,
        kind: "notice",
        deliveryMode: "passive",
        subject: "纯静默日志",
        body: "构建缓存已预热",
      });
      expect(passiveRes.autoWakeScheduled).toBe(false);
      expect(passiveRes.wakeSkippedReason).toBe("passive_delivery");
      await new Promise((r) => setTimeout(r, 60));
      expect(prompts).toHaveLength(0);

      // 2. Normal dashboard turn piggybacks the unread passive mail inside <passive_mailbox_updates>
      await manager.dispatchPrompt(leader.id, "帮我看下当前状态", "dashboard", "user");
      expect(prompts).toHaveLength(1);
      expect(prompts[0]?.text).toContain('<passive_mailbox_updates count="1">');
      expect(prompts[0]?.text).toContain("构建缓存已预热");
      expect(store.countUnreadMailbox(leader.id)).toBe(0);

      // 3. A wakeup mail triggers 1 mailbox turn; during that turn another passive mail arrives;
      //    finally re-check MUST NOT fire a second wakeup turn!
      const wakeRes = manager.sendMailboxMessage({
        fromBotId: worker.id,
        to: leader.id,
        kind: "report",
        deliveryMode: "wakeup",
        subject: "重要汇报",
        body: "请验收",
      });
      expect(wakeRes.autoWakeScheduled).toBe(true);
      await manager.waitForIdleMailboxWakes(2000);
      await new Promise((r) => setTimeout(r, 60));

      const mailboxTurns = prompts.filter((p) => p.channel === "mailbox");
      expect(mailboxTurns).toHaveLength(1); // Only 1 wakeup turn, passive mail did NOT re-wake!
      expect(store.countUnreadMailbox(leader.id)).toBe(1);
      expect(store.countUnreadWakeupMailbox(leader.id)).toBe(0);

      // Next dashboard turn piggybacks that passive mail
      await manager.dispatchPrompt(leader.id, "继续下一步", "dashboard", "user");
      expect(prompts.at(-1)?.text).toContain("已完成 50%，无需打扰");
      expect(store.countUnreadMailbox(leader.id)).toBe(0);
    } finally {
      await manager.stopAll();
    }
  });

  it("enforces blockedBy DAG cycle detection, starts dependent task as blocked without assign mail, and auto-unlocks & wakes when upstream completes", async () => {
    const hubDir = makeTempDir("hub-dag-blockedby-");
    const store = new BotStore(hubDir);
    const wokenPrompts: Array<{ botName: string; text: string }> = [];

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input) => {
          wokenPrompts.push({ botName: bot.name, text: input.text });
          return { finalText: "已执行", sessionId: `sid-${bot.id}` };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const wsA = manager.createWorkspace({ name: "DAG 项目" });
      const wsB = manager.createWorkspace({ name: "隔离项目 B" });
      const leader = store.createBot({ workspaceId: wsA.id, name: "架构师", tier: "leader", framework: "custom" });
      const backend = store.createBot({
        workspaceId: wsA.id,
        name: "后端",
        tier: "worker",
        reportsTo: leader.id,
        framework: "custom",
      });
      const frontend = store.createBot({
        workspaceId: wsA.id,
        name: "前端",
        tier: "worker",
        reportsTo: leader.id,
        framework: "custom",
      });
      const otherBot = store.createBot({ workspaceId: wsB.id, name: "B-Bot", tier: "leader", framework: "custom" });
      const otherTask = manager.createTeamTask(otherBot.id, {
        title: "其他项目任务",
        assignee: otherBot.id,
        notifyAssignee: false,
      }).task;

      // Create upstream task A (pending, notifyAssignee=false so we isolate downstream unlock wakeup)
      const taskA = manager.createTeamTask(leader.id, {
        title: "后端 API 开发",
        assignee: backend.id,
        notifyAssignee: false,
      }).task;
      expect(taskA.status).toBe("pending");

      // Cross-workspace blockedBy rejected with 400 VALIDATION_ERROR
      expect(() =>
        manager.createTeamTask(leader.id, {
          title: "跨项目依赖",
          assignee: frontend.id,
          blockedBy: [otherTask.id],
        }),
      ).toThrow(AppError);

      // Create downstream task B blockedBy [taskA.id] -> starts blocked, NO assign mail sent yet!
      const createdB = manager.createTeamTask(leader.id, {
        title: "前端联调接入",
        assignee: frontend.id,
        blockedBy: [taskA.id],
      });
      expect(createdB.task.status).toBe("blocked");
      expect(createdB.task.blockedBy).toEqual([taskA.id]);
      expect(createdB.mailResult).toBeUndefined();
      expect(store.countUnreadMailbox(frontend.id)).toBe(0);

      // Attempting to make taskA depend on taskB (A -> B -> A cycle) -> 400 VALIDATION_ERROR
      try {
        manager.updateTeamTask(taskA.id, { blockedBy: [createdB.task.id] }, wsA.id);
        expect.unreachable("should reject DAG cycle");
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).status).toBe(400);
        expect((err as AppError).code).toBe("VALIDATION_ERROR");
      }

      // Self-dependency rejected
      expect(() => manager.updateTeamTask(taskA.id, { blockedBy: [taskA.id] }, wsA.id)).toThrow(AppError);

      // Completing taskA via MCP `update_task_status` automatically unlocks taskB -> pending AND wakes frontend!
      const mcpRes = await callToolForBot(
        {
          botId: backend.id,
          manager,
          restartHandler: () => ({ accepted: false, message: "noop" }),
          isHubLocked: () => false,
        },
        "update_task_status",
        { taskId: taskA.id, status: "completed", resultSummary: "API 已就绪" },
      );
      expect(mcpRes?.isError).toBeUndefined();

      const reloadedB = store.getSwarmTask(createdB.task.id, wsA.id);
      expect(reloadedB?.status).toBe("pending");

      await manager.waitForIdleMailboxWakes(2000);
      expect(wokenPrompts.some((p) => p.botName === "前端" && p.text.includes(createdB.task.id))).toBe(true);
    } finally {
      await manager.stopAll();
    }
  });
});

describe("HUB-8 P2 — Message source metadata (eventKind/wakeSource/threadTaskId/sourceMeta) persistence & WS push", () => {
  it("persists and broadcasts P2 metadata across dashboard, mailbox, action-reply, timer, announcement & scout turns while staying compatible with legacy JSONL", async () => {
    const hubDir = makeTempDir("hub-p2-meta-");
    const store = new BotStore(hubDir);

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async () => ({ finalText: "OK", sessionId: `sid-${bot.id}` }),
      }),
      log: () => {},
      logError: () => {},
    });

    const leader = store.createBot({ name: "主架构师", tier: "leader", framework: "custom" });
    const worker = store.createBot({
      name: "后端员工",
      tier: "worker",
      reportsTo: leader.id,
      framework: "custom",
    });

    const wsEvents: BotStreamEvent[] = [];
    const unsub = manager.subscribeEvents(leader.id, (ev) => wsEvents.push(ev));

    try {
      // Seed a legacy JSONL message without P2 fields to verify backward compatibility
      const msgFile = path.join(hubDir, "state", "bots", leader.id, "messages.jsonl");
      fs.mkdirSync(path.dirname(msgFile), { recursive: true, mode: 0o700 });
      fs.appendFileSync(
        msgFile,
        `${JSON.stringify({ id: "m-legacy", ts: "2026-12-20T00:00:00.000Z", role: "user", channel: "dashboard", sender: "u", text: "旧版消息" })}\n`,
        { mode: 0o600 },
      );

      // 1. Human dashboard turn -> eventKind="user"
      await manager.dispatchPrompt(leader.id, "人类新提问", "dashboard", "dashboard-user");

      // 2. Mailbox wakeup -> eventKind="relay", wakeSource="mailbox", threadTaskId, sourceMeta, botMessage.threadTaskId
      manager.sendMailboxMessage({
        fromBotId: worker.id,
        to: leader.id,
        kind: "report",
        subject: "完成 P2",
        body: "单测全绿",
        taskId: "task-chain-42",
      });
      await manager.waitForIdleMailboxWakes(2000);

      // 3. Action reply wakeup -> eventKind="relay", wakeSource="action-reply", threadTaskId, sourceMeta.actionId
      const action = manager.actions.pushAction({
        workspaceId: leader.workspaceId,
        category: "review",
        fromBotId: leader.id,
        fromBotName: leader.name,
        fromTier: "leader",
        subject: "方案拍板",
        body: "请确认",
        taskId: "task-chain-42",
      });
      manager.actions.replyToAction(action.id, { text: "批准执行", channel: "desktop", from: "human" });
      await manager.waitForIdleMailboxWakes(2000);

      // 4. Urgent announcement wakeup -> eventKind="notice", wakeSource="announcement"
      manager.publishWorkspaceAnnouncement({
        workspaceId: leader.workspaceId,
        key: "p2-smoke",
        title: "全局通告",
        body: "全员知悉",
        autoWake: true,
        callerBotId: "human",
      });
      await manager.waitForIdleMailboxWakes(2000);

      // 5. Timer wake -> eventKind="notice", wakeSource="timer", sourceMeta.timerTitle
      const timer = manager.timers.createTimer(
        {
          title: "每日站会提醒",
          message: "汇总昨日进度",
          kind: "wake_bot",
          scope: "workspace",
          workspaceId: leader.workspaceId,
          targetBotId: leader.id,
          fireAt: new Date(Date.now() - 1000).toISOString(),
        },
        { botId: "human", tier: "leader", workspaceId: leader.workspaceId },
      );
      expect(timer.id).toBeTruthy();
      await manager.timers.tick();

      // Inspect persisted JSONL records
      const persisted = store.listMessages(leader.id, 50);
      expect(persisted.find((m) => m.id === "m-legacy")?.text).toBe("旧版消息");

      const humanMsg = persisted.find((m) => m.text === "人类新提问");
      expect(humanMsg?.eventKind).toBe("user");
      expect(humanMsg?.wakeSource).toBeUndefined();

      const mailboxUserMsg = persisted.find((m) => m.channel === "mailbox" && m.role === "user");
      expect(mailboxUserMsg).toMatchObject({
        eventKind: "relay",
        wakeSource: "mailbox",
        threadTaskId: "task-chain-42",
        sourceMeta: {
          fromBotId: worker.id,
          fromBotName: worker.name,
          subject: "完成 P2",
          count: 1,
        },
      });
      const mailboxBotMsg = persisted.find((m) => m.channel === "mailbox" && m.role === "bot");
      expect(mailboxBotMsg?.threadTaskId).toBe("task-chain-42");

      // Verify WS `turn_start.userMessage` carried live P2 metadata
      const mailboxTurnStart = wsEvents.find(
        (e): e is Extract<BotStreamEvent, { type: "turn_start" }> =>
          e.type === "turn_start" && e.channel === "mailbox",
      );
      expect(mailboxTurnStart?.userMessage?.eventKind).toBe("relay");
      expect(mailboxTurnStart?.userMessage?.wakeSource).toBe("mailbox");
      expect(mailboxTurnStart?.userMessage?.threadTaskId).toBe("task-chain-42");

      const actionReplyMsg = persisted.find((m) => m.channel === "action-reply" && m.role === "user");
      expect(actionReplyMsg).toMatchObject({
        eventKind: "relay",
        wakeSource: "action-reply",
        threadTaskId: "task-chain-42",
        sourceMeta: { actionId: action.id, subject: "方案拍板" },
      });

      const announcementMsg = persisted.find((m) => m.channel === "announcement" && m.role === "user");
      expect(announcementMsg).toMatchObject({
        eventKind: "notice",
        wakeSource: "announcement",
        sourceMeta: { subject: "全局通告" },
      });

      const timerMsg = persisted.find((m) => m.channel === "timer" && m.role === "user");
      expect(timerMsg).toMatchObject({
        eventKind: "notice",
        wakeSource: "timer",
        sourceMeta: { timerTitle: "每日站会提醒" },
      });
    } finally {
      unsub();
      await manager.stopAll();
    }
  });
});
