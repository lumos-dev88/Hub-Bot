import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BotRuntimeManager } from "./manager.js";
import { BotStore } from "./store.js";
import {
  classifyUpstreamErrorText,
  isRetryableAdapterError,
  shouldSuppressWatchdogAlert,
} from "./task-watchdog.js";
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

async function waitForCondition(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe("task-watchdog pure classifiers & dedup", () => {
  it("classifies short upstream error banners accurately without false-triggering on long prose", () => {
    const netBanner = classifyUpstreamErrorText(
      "⚠ There was a network issue connecting to the server, please try again.",
    );
    expect(netBanner.isError).toBe(true);
    expect(netBanner.retryable).toBe(true);

    const quotaBanner = classifyUpstreamErrorText("⚠ Error: 401 Unauthorized / insufficient_quota");
    expect(quotaBanner.isError).toBe(true);
    expect(quotaBanner.retryable).toBe(false);

    const modelKeyBanner = classifyUpstreamErrorText(
      "⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found",
    );
    expect(modelKeyBanner.isError).toBe(true);
    expect(modelKeyBanner.retryable).toBe(false);

    const eofBanner = classifyUpstreamErrorText(
      '⚠ API error (attempt 7): Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": EOF',
    );
    expect(eofBanner.isError).toBe(true);
    expect(eofBanner.retryable).toBe(true);

    // Mid-turn trailing Antigravity network disconnect banner after progress prose MUST trigger retryable error
    const midTurnDisconnect =
      "已将 task-my4my3ce-e1128e 置为 in_progress，四项默认全仓门禁已全部通过（737 pass / 0 fail）。正在后台执行专项复测，完成后更新台账并汇报。\n" +
      "⚠ There was a network issue connecting to the server, please try again.";
    const midTurnCheck = classifyUpstreamErrorText(midTurnDisconnect);
    expect(midTurnCheck.isError).toBe(true);
    expect(midTurnCheck.retryable).toBe(true);
    expect(midTurnCheck.summary).toContain("network issue");

    // Long normal review report quoting the phrase "network issue" must NOT false-trigger
    const longReview =
      "已完成代码审查与验证：".repeat(45) +
      "我们在文档里说明了遇到 network issue 时的处理策略，所有测试已全部通过。";
    expect(longReview.length).toBeGreaterThan(450);
    expect(classifyUpstreamErrorText(longReview).isError).toBe(false);

    // BUG-12 TP-3 (len=312): 221~450 char mid-turn progress + trailing network banner MUST trigger retryable error
    const tp3 =
      "A".repeat(240) +
      "\n⚠ There was a network issue connecting to the server, please try again.";
    expect(tp3.length).toBeGreaterThan(240);
    expect(tp3.length).toBeLessThan(450);
    expect(classifyUpstreamErrorText(tp3)).toMatchObject({ isError: true, retryable: true });

    // BUG-12 TP-4 (len=325): 250 char progress mentioning 403 + trailing network banner MUST stay retryable=true
    const tp4 =
      "已完成 403 越权用例校验，" +
      "回归执行中。".repeat(39) +
      "\n⚠ There was a network issue connecting to the server, please try again.";
    expect(tp4.length).toBeGreaterThan(240);
    expect(tp4.length).toBeLessThan(450);
    expect(classifyUpstreamErrorText(tp4)).toMatchObject({ isError: true, retryable: true });

    // BUG-12 TP-5 (len=99): <=240 char progress mentioning 403 + trailing network banner MUST NOT downgrade to non-retryable
    const tp5 =
      "已完成 403 越权用例验证，正在执行下一组回归测试。\n⚠ There was a network issue connecting to the server, please try again.";
    expect(tp5.length).toBeLessThanOrEqual(240);
    expect(classifyUpstreamErrorText(tp5)).toMatchObject({ isError: true, retryable: true });

    // BUG-12 FP-5a & FP-5b: normal QA report ending with ⚠️ 注意 / ❌ BUG-1 mentioning timeout MUST NOT false-trigger
    const fp5a =
      "本次全量回归已执行完毕，核心链路 100% 通过。\n" +
      "⚠️ 注意：长连接场景下需重点关注 timeout 边界配置。";
    expect(classifyUpstreamErrorText(fp5a).isError).toBe(false);
    const fp5b =
      "缺陷汇总如下：\n" +
      "❌ BUG-1：高并发下偶发 timeout，已提交复现脚本待研发处理。";
    expect(classifyUpstreamErrorText(fp5b).isError).toBe(false);

    // BUG-12 FP-6: long inspection summary starting with ⚠️ 巡检摘要： and mentioning 403/timeout MUST NOT false-trigger
    const fp6 =
      "⚠️ 巡检摘要：\n" +
      "本轮检查覆盖 403 鉴权与 timeout 边界，详细条目如下：\n".repeat(40);
    expect(fp6.length).toBeGreaterThan(1000);
    expect(classifyUpstreamErrorText(fp6).isError).toBe(false);

    // BUG-12 FP-7: short normal Chinese status reply mentioning 403 and timeout MUST NOT false-trigger
    const fp7 = "已完成 403 越权用例与 timeout 边界验证，全部通过并已更新任务单。";
    expect(classifyUpstreamErrorText(fp7).isError).toBe(false);

    expect(isRetryableAdapterError("ACP RPC session/prompt timed out after 300000ms")).toBe(true);
    expect(isRetryableAdapterError("ACP process exited (code=137)")).toBe(true);
    expect(isRetryableAdapterError("401 Unauthorized: invalid api key")).toBe(false);
    expect(isRetryableAdapterError("ENOENT: binary not found")).toBe(false);

    const nowMs = Date.parse("2026-12-25T10:10:00.000Z");
    expect(
      shouldSuppressWatchdogAlert(
        { lastAlertedAt: "2026-12-25T10:05:00.000Z", lastAlertReason: "orphaned_idle" },
        "orphaned_idle",
        nowMs,
        10 * 60 * 1000,
      ),
    ).toBe(true);
    expect(
      shouldSuppressWatchdogAlert(
        { lastAlertedAt: "2026-12-25T10:05:00.000Z", lastAlertReason: "turn_stalled" },
        "adapter_error",
        nowMs,
        10 * 60 * 1000,
      ),
    ).toBe(false);
  });
});

describe("BotRuntimeManager — closed-loop task interruption, 1x bounded auto-resume & maintenance watchdog", () => {
  it("auto-resumes once on transient upstream network error text and completes cleanly without escalating", async () => {
    const hubDir = makeTempDir("hub-wd-retry-ok-");
    const store = new BotStore(hubDir);
    let workerAttempts = 0;
    const leaderNotices: string[] = [];

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      taskWatchdogOptions: { maxAutoRetries: 1, retryDelayMs: 25 },
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input) => {
          if (bot.name === "Worker") {
            workerAttempts++;
            if (workerAttempts === 1) {
              // Exact reproduction of the real upstream network banner!
              return {
                finalText: "⚠ There was a network issue connecting to the server, please try again.",
                sessionId: `sid-${bot.id}`,
              };
            }
            expect(input.text).toContain("[系统自动续跑 1/1]");
            const taskMatch = /task_id="(task-[a-z0-9-]+)"/i.exec(input.text);
            expect(taskMatch).not.toBeNull();
            await callToolForBot(
              {
                botId: bot.id,
                manager,
                restartHandler: () => ({ accepted: false, message: "noop" }),
                isHubLocked: () => false,
              },
              "update_task_status",
              { taskId: taskMatch![1], status: "review", resultSummary: "续跑完成" },
            );
            await callToolForBot(
              {
                botId: bot.id,
                manager,
                restartHandler: () => ({ accepted: false, message: "noop" }),
                isHubLocked: () => false,
              },
              "send_message",
              { to: "Leader", kind: "report", subject: "已完成", body: "已续跑完成", taskId: taskMatch![1] },
            );
            return { finalText: "续跑成功", sessionId: `sid-${bot.id}` };
          }
          leaderNotices.push(input.text);
          return { finalText: "leader ack", sessionId: `sid-${bot.id}` };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const leader = await manager.createBot({ name: "Leader", tier: "leader", framework: "custom" });
      const worker = await manager.createBot({
        name: "Worker",
        tier: "worker",
        reportsTo: leader.bot.id,
        framework: "custom",
      });

      const created = manager.createTeamTask(leader.bot.id, {
        title: "绘制 Screen 05c",
        assignee: worker.bot.id,
      });

      await waitForCondition(() => store.getSwarmTask(created.task.id)?.status === "review" && leaderNotices.length > 0);
      await manager.waitForIdleMailboxWakes();

      expect(workerAttempts).toBe(2);
      const finalTask = store.getSwarmTask(created.task.id)!;
      expect(finalTask.status).toBe("review");
      expect(finalTask.autoRetryCount).toBe(1);
      // Diagnostics cleared upon reaching review
      expect(finalTask.lastFailureReason).toBeUndefined();
      // Leader got only the normal completion report, NOT an interruption alert
      expect(leaderNotices).toHaveLength(1);
      expect(leaderNotices[0]).toContain("已完成");
      expect(leaderNotices[0]).not.toContain("任务中断告警");
      // No Action Queue escalation needed
      expect(manager.actions.listActions({ workspaceId: leader.bot.workspaceId }).items).toHaveLength(0);
    } finally {
      await manager.stopAll();
    }
  });

  it("caps retries at 1 when retry also fails, immediately alerts L1 and pushes Action Queue fallback with tableRef", async () => {
    const hubDir = makeTempDir("hub-wd-retry-exhaust-");
    const store = new BotStore(hubDir);
    let workerAttempts = 0;
    const leaderPrompts: string[] = [];

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      taskWatchdogOptions: { maxAutoRetries: 1, retryDelayMs: 20 },
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input) => {
          if (bot.name === "FlakyWorker") {
            workerAttempts++;
            return {
              finalText: "⚠ There was a network issue connecting to the server, please try again.",
              sessionId: `sid-${bot.id}`,
            };
          }
          leaderPrompts.push(input.text);
          return { finalText: "received alert", sessionId: `sid-${bot.id}` };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const leader = await manager.createBot({ name: "Leader", tier: "leader", framework: "custom" });
      const worker = await manager.createBot({
        name: "FlakyWorker",
        tier: "worker",
        reportsTo: leader.bot.id,
        framework: "custom",
      });

      const table = manager.defineProjectTableSchema(
        leader.bot.workspaceId,
        { id: "roadmap", name: "路线图", codePrefix: "HUB" },
        leader.bot.id,
      );
      const rowRes = manager.upsertProjectTableRow(
        leader.bot.workspaceId,
        table.id,
        { title: "多维表格视图" },
        leader.bot.id,
      );

      const created = manager.createTeamTask(leader.bot.id, {
        title: "持续网络故障测试",
        assignee: worker.bot.id,
        tableRef: { tableId: table.id, rowId: rowRes.row.id, code: rowRes.row.code },
      });

      await waitForCondition(() => leaderPrompts.length >= 1);
      await manager.waitForIdleMailboxWakes();
      // Give extra margin to prove NO 3rd attempt happens
      await new Promise((r) => setTimeout(r, 60));

      expect(workerAttempts).toBe(2); // 1 initial + 1 bounded retry ONLY
      expect(leaderPrompts).toHaveLength(1);
      expect(leaderPrompts[0]).toContain("任务中断告警");
      expect(leaderPrompts[0]).toContain("upstream_error_text");
      expect(leaderPrompts[0]).toContain("1/1");

      // L0 Action Queue fallback pushed with linked taskId + tableRef + quickReplies
      const actions = manager.actions.listActions({ workspaceId: leader.bot.workspaceId }).items;
      expect(actions).toHaveLength(1);
      expect(actions[0]?.category).toBe("decision");
      expect(actions[0]?.taskId).toBe(created.task.id);
      expect(actions[0]?.tableRef?.code).toBe("HUB-1");
      expect(actions[0]?.fromBotId).toBe(leader.bot.id);
      expect(actions[0]?.quickReplies).toEqual(["续派原人", "改派其他员工", "暂缓处理"]);
    } finally {
      await manager.stopAll();
    }
  });

  it("alerts immediately without retrying on non-retryable adapter error, catches silent_exit, and never false-alarms on valid L2->L3 delegation", async () => {
    const hubDir = makeTempDir("hub-wd-silent-delegate-");
    const store = new BotStore(hubDir);
    const leaderAlerts: string[] = [];
    let authWorkerRuns = 0;

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      taskWatchdogOptions: { maxAutoRetries: 1, retryDelayMs: 20 },
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input) => {
          if (bot.name === "AuthCrashWorker") {
            authWorkerRuns++;
            throw new Error("401 Unauthorized: invalid API key");
          }
          if (bot.name === "SilentWorker") {
            // Exits cleanly without calling update_task_status or send_message!
            return { finalText: "好的我知道了", sessionId: `sid-${bot.id}` };
          }
          if (bot.name === "DelegatingLead") {
            const taskMatch = /task_id="(task-[a-z0-9-]+)"/i.exec(input.text);
            if (taskMatch) {
              // Legitimately delegates to SubWorker and exits turn waiting for report
              manager.createTeamTask(bot.id, {
                title: "下级子任务",
                assignee: "SubWorker",
                parentTaskId: taskMatch[1],
                notifyAssignee: false,
              });
            }
            return { finalText: "已拆单给 SubWorker，等待回报", sessionId: `sid-${bot.id}` };
          }
          if (bot.name === "Leader") {
            leaderAlerts.push(input.text);
          }
          return { finalText: "ok", sessionId: `sid-${bot.id}` };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const leader = await manager.createBot({ name: "Leader", tier: "leader", framework: "custom" });
      const authWorker = await manager.createBot({
        name: "AuthCrashWorker",
        tier: "worker",
        reportsTo: leader.bot.id,
        framework: "custom",
      });
      const silentWorker = await manager.createBot({
        name: "SilentWorker",
        tier: "worker",
        reportsTo: leader.bot.id,
        framework: "custom",
      });
      const lead = await manager.createBot({
        name: "DelegatingLead",
        tier: "lead",
        reportsTo: leader.bot.id,
        framework: "custom",
      });
      await manager.createBot({
        name: "SubWorker",
        tier: "worker",
        reportsTo: lead.bot.id,
        framework: "custom",
      });

      // 1. Non-retryable 401 crash -> 0 retries, immediate adapter_error alert to Leader
      const tAuth = manager.createTeamTask(leader.bot.id, { title: "鉴权失败任务", assignee: authWorker.bot.id });
      await waitForCondition(() => leaderAlerts.some((a) => a.includes(tAuth.task.id)));
      await manager.waitForIdleMailboxWakes();
      expect(authWorkerRuns).toBe(1);
      expect(store.getSwarmTask(tAuth.task.id)?.autoRetryCount ?? 0).toBe(0);
      expect(store.getSwarmTask(tAuth.task.id)?.lastFailureReason).toBe("adapter_error");

      // 2. Silent exit without closing task or replying -> immediate silent_exit alert to Leader
      const tSilent = manager.createTeamTask(leader.bot.id, { title: "静默退出任务", assignee: silentWorker.bot.id });
      await waitForCondition(() => leaderAlerts.some((a) => a.includes(tSilent.task.id)));
      await manager.waitForIdleMailboxWakes();
      expect(store.getSwarmTask(tSilent.task.id)?.lastFailureReason).toBe("silent_exit");

      // 3. Valid L2 -> L3 delegation -> ZERO false alarm!
      const alertsBeforeDelegation = leaderAlerts.length;
      const tParent = manager.createTeamTask(leader.bot.id, { title: "L2 拆单任务", assignee: lead.bot.id });
      await manager.waitForIdleMailboxWakes();
      await new Promise((r) => setTimeout(r, 40));
      expect(leaderAlerts.length).toBe(alertsBeforeDelegation);
      expect(store.getSwarmTask(tParent.task.id)?.lastFailureReason).toBeUndefined();
    } finally {
      await manager.stopAll();
    }
  });

  it("marks standalone upstream executor/model error text with meta='error' and clears lastError on recovery", async () => {
    const hubDir = makeTempDir("hub-wd-soft-err-msg-");
    const store = new BotStore(hubDir);
    let callCount = 0;

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async () => {
          callCount++;
          if (callCount === 1) {
            return {
              finalText:
                "⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found",
              sessionId: `sid-${bot.id}`,
            };
          }
          return { finalText: "已恢复正常响应", sessionId: `sid-${bot.id}` };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const bot = await manager.createBot({ name: "SoloBot", tier: "leader", framework: "custom" });

      await manager.dispatchPrompt(bot.bot.id, "第一次测试", "dashboard", "human");
      const msgsAfterFail = store.listMessages(bot.bot.id);
      const botErrMsg = msgsAfterFail.filter((m) => m.role === "bot").at(-1);
      expect(botErrMsg?.meta).toBe("error");
      expect(manager.getBotView(bot.bot.id)?.runtime.lastError).toContain("MODEL_PLACEHOLDER_M535");

      await manager.dispatchPrompt(bot.bot.id, "恢复后测试", "dashboard", "human");
      const msgsAfterOk = store.listMessages(bot.bot.id);
      const botOkMsg = msgsAfterOk.filter((m) => m.role === "bot").at(-1);
      expect(botOkMsg?.meta).toBe("custom · dashboard");
      expect(manager.getBotView(bot.bot.id)?.runtime.lastError).toBeUndefined();
    } finally {
      await manager.stopAll();
    }
  });

  it("sweeps orphaned post-restart idle tasks, paused assignees, and long-stalled turns with cooldown dedup and HUB_LOCKED guard", async () => {
    const hubDir = makeTempDir("hub-wd-sweep-");
    const store = new BotStore(hubDir);
    let nowMs = Date.now();
    let locked = false;

    let releaseStalledTurn!: () => void;
    const stalledGate = new Promise<void>((r) => {
      releaseStalledTurn = r;
    });
    let stalledEntered!: () => void;
    const stalledEnteredPromise = new Promise<void>((r) => {
      stalledEntered = r;
    });

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => locked,
      timerOptions: { now: () => new Date(nowMs) },
      taskWatchdogOptions: {
        orphanGraceMs: 2 * 60 * 1000,
        stallThresholdMs: 15 * 60 * 1000,
        alertCooldownMs: 10 * 60 * 1000,
      },
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async () => {
          if (bot.name === "StalledWorker") {
            stalledEntered();
            await stalledGate;
            return { finalText: "finally done", sessionId: `sid-${bot.id}` };
          }
          return { finalText: "ok", sessionId: `sid-${bot.id}` };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const leader = await manager.createBot({ name: "Leader", tier: "leader", framework: "custom" });
      const idleWorker = await manager.createBot({
        name: "IdleWorker",
        tier: "worker",
        reportsTo: leader.bot.id,
        framework: "custom",
      });
      const pausedWorker = await manager.createBot({
        name: "PausedWorker",
        tier: "worker",
        reportsTo: leader.bot.id,
        framework: "custom",
        enabled: false,
      });
      const stalledWorker = await manager.createBot({
        name: "StalledWorker",
        tier: "worker",
        reportsTo: leader.bot.id,
        framework: "custom",
      });

      // Simulate orphaned post-restart task (created with notifyAssignee: false so queue is empty)
      const tOrphan = manager.createTeamTask(leader.bot.id, {
        title: "重启遗留孤儿单",
        assignee: idleWorker.bot.id,
        notifyAssignee: false,
      });
      // Backdate updatedAt by 5 minutes
      const allTasks = store.listSwarmTasks();
      expect(allTasks.some((t) => t.id === tOrphan.task.id)).toBe(true);

      // Simulate task assigned to paused worker
      const tPaused = manager.createTeamTask("human", {
        workspaceId: leader.bot.workspaceId,
        title: "暂停员工任务",
        assignee: pausedWorker.bot.id,
        notifyAssignee: false,
      });

      // Simulate active stalled turn on StalledWorker
      const tStalled = manager.createTeamTask(leader.bot.id, {
        title: "长耗时卡死任务",
        assignee: stalledWorker.bot.id,
      });
      await stalledEnteredPromise;

      // Locked Hub must suppress sweep completely
      locked = true;
      nowMs += 20 * 60 * 1000;
      expect(manager.runTaskWatchdogSweep()).toBe(0);
      locked = false;

      // Advance time by 20 minutes from task creation -> catches orphan, paused, AND stalled!
      const emitted1 = manager.runTaskWatchdogSweep();
      expect(emitted1).toBe(3);

      expect(store.getSwarmTask(tOrphan.task.id)?.lastAlertReason).toBe("orphaned_idle");
      expect(store.getSwarmTask(tPaused.task.id)?.lastAlertReason).toBe("bot_paused");
      expect(store.getSwarmTask(tStalled.task.id)?.lastAlertReason).toBe("turn_stalled");

      // Human-dispatched paused task must have pushed an Action Queue decision card
      const actions = manager.actions.listActions({ workspaceId: leader.bot.workspaceId }).items;
      expect(actions.some((a) => a.taskId === tPaused.task.id && a.category === "decision")).toBe(true);

      // Immediate second sweep within 10m cooldown -> 0 duplicate alerts!
      nowMs += 3 * 60 * 1000;
      expect(manager.runTaskWatchdogSweep()).toBe(0);

      releaseStalledTurn();
      await manager.waitForIdleMailboxWakes();
    } finally {
      releaseStalledTurn();
      await manager.stopAll();
    }
  });
});
