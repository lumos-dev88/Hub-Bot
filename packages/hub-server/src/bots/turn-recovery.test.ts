import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BotRuntimeManager } from "./manager.js";
import { BotStore } from "./store.js";
import { TurnRecoveryStore } from "./turn-recovery.js";
import type { AdapterStartContext, BotAgentAdapter } from "./types.js";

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

async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe("HUB-15 Architect Track — Idle ACP Park / Crash Recovery / Mailbox Watchdog", () => {
  it("parks idle antigravity ACP adapter after idleAdapterParkMs while keeping view green, and seamlessly unparks with saved sessionId", async () => {
    const hubDir = makeTempDir("hub-h15-park-");
    const store = new BotStore(hubDir);
    const agyBot = store.createBot({ name: "agy-worker", framework: "antigravity", enabled: true });
    const claudeBot = store.createBot({ name: "claude-worker", framework: "claude-code", enabled: true });

    let fakeNowMs = Date.parse("2026-12-26T04:00:00.000Z");
    let agyStopCount = 0;
    let claudeStopCount = 0;
    const startHistory: Array<{ botId: string; resumeSessionId?: string }> = [];
    const seenPrompts: Array<{ botId: string; text: string }> = [];

    const createMockAdapter = (botId: string, framework: "antigravity" | "claude-code"): BotAgentAdapter => {
      let running = false;
      let sessionId: string | undefined;
      return {
        framework,
        start: async (ctx: AdapterStartContext) => {
          running = true;
          sessionId = ctx.resumeSessionId || `sid-${botId}-initial`;
          startHistory.push({ botId, resumeSessionId: ctx.resumeSessionId });
        },
        stop: async () => {
          running = false;
          if (botId === agyBot.id) agyStopCount++;
          if (botId === claudeBot.id) claudeStopCount++;
        },
        interrupt: async () => {},
        health: () => ({
          ok: running,
          status: running ? "running" : "stopped",
          sessionId,
          currentModelId: "gemini-pro",
          promptCapabilities: { image: true },
          supportsCompact: framework === "antigravity",
        }),
        sendPrompt: async (input) => {
          seenPrompts.push({ botId, text: input.text });
          return { finalText: `reply:${botId}`, sessionId, stopReason: "end_turn" };
        },
      };
    };

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      streamCoalesceMs: 0,
      idleAdapterParkMs: 15 * 60 * 1000,
      crashRecoveryDelayMs: -1,
      timerOptions: { now: () => new Date(fakeNowMs) },
      createAdapter: (bot) =>
        createMockAdapter(bot.id, bot.framework === "claude-code" ? "claude-code" : "antigravity"),
    });

    try {
      // Seed a memory fact to verify unpark safely re-injects <bot_memory>
      manager.memory.rememberFact(agyBot.id, { text: "重启前须跑全量 typecheck", actor: "user", pinned: true });

      await manager.startBot(agyBot.id);
      await manager.startBot(claudeBot.id);
      expect(manager.isBotAdapterParked(agyBot.id)).toBe(false);
      expect(startHistory).toHaveLength(2);

      // Idle 10 minutes (< 15min threshold): must NOT park yet
      fakeNowMs += 10 * 60 * 1000;
      expect(await manager.sweepIdleAdapters()).toBe(0);
      expect(manager.isBotAdapterParked(agyBot.id)).toBe(false);
      expect(agyStopCount).toBe(0);

      // Advance past 15 minutes: antigravity parks, claude-code does NOT park
      fakeNowMs += 6 * 60 * 1000;
      expect(await manager.sweepIdleAdapters()).toBe(1);
      expect(agyStopCount).toBe(1);
      expect(claudeStopCount).toBe(0);
      expect(manager.isBotAdapterParked(agyBot.id)).toBe(true);
      expect(manager.isBotAdapterParked(claudeBot.id)).toBe(false);

      // View remains 100% green and retains cached session/model/capabilities while parked
      const parkedView = manager.getBotView(agyBot.id)!;
      expect(parkedView.runtime.status).toBe("running");
      expect(parkedView.runtime.sessionId).toBe(`sid-${agyBot.id}-initial`);
      expect(parkedView.runtime.currentModelId).toBe("gemini-pro");
      expect(parkedView.runtime.promptCapabilities?.image).toBe(true);
      expect(parkedView.runtime.supportsCompact).toBe(true);

      // Next prompt seamlessly unparks with saved resumeSessionId and re-injects <bot_memory>
      fakeNowMs += 60 * 1000;
      const res = await manager.dispatchPrompt(agyBot.id, "休眠后第一条消息", "dashboard", "tester");
      expect(res.finalText).toBe(`reply:${agyBot.id}`);
      expect(manager.isBotAdapterParked(agyBot.id)).toBe(false);
      const agyStarts = startHistory.filter((s) => s.botId === agyBot.id);
      expect(agyStarts).toHaveLength(2);
      expect(agyStarts[1]?.resumeSessionId).toBe(`sid-${agyBot.id}-initial`);
      expect(seenPrompts[0]?.text).toContain("<bot_memory");
      expect(seenPrompts[0]?.text).toContain("休眠后第一条消息");

      // Re-park, then /new --clean while parked must clear saved sessionId before next unpark
      fakeNowMs += 20 * 60 * 1000;
      expect(await manager.sweepIdleAdapters()).toBe(1);
      expect(manager.isBotAdapterParked(agyBot.id)).toBe(true);
      await manager.resetBotContext(agyBot.id, { mode: "clean" });
      await manager.dispatchPrompt(agyBot.id, "重置后唤醒", "dashboard", "tester");
      const agyStartsAfterReset = startHistory.filter((s) => s.botId === agyBot.id);
      expect(agyStartsAfterReset).toHaveLength(3);
      expect(agyStartsAfterReset[2]?.resumeSessionId).toBeUndefined();
    } finally {
      await manager.stopAll();
    }
  });

  it("never parks an ACP adapter that has an active turn", async () => {
    const hubDir = makeTempDir("hub-h15-park-busy-");
    const store = new BotStore(hubDir);
    const bot = store.createBot({ name: "busy-agy", framework: "antigravity", enabled: true });

    let fakeNowMs = Date.parse("2026-12-26T04:00:00.000Z");
    let releaseTurn!: () => void;
    let inPrompt = false;
    let stopCount = 0;

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      streamCoalesceMs: 0,
      idleAdapterParkMs: 5 * 60 * 1000,
      crashRecoveryDelayMs: -1,
      timerOptions: { now: () => new Date(fakeNowMs) },
      createAdapter: () => {
        let running = false;
        return {
          framework: "antigravity",
          start: async () => {
            running = true;
          },
          stop: async () => {
            running = false;
            stopCount++;
          },
          interrupt: async () => {},
          health: () => ({ ok: running, status: running ? "running" : "stopped", sessionId: "sid-busy" }),
          sendPrompt: async () => {
            inPrompt = true;
            await new Promise<void>((r) => {
              releaseTurn = r;
            });
            return { finalText: "done", stopReason: "end_turn" };
          },
        };
      },
    });

    try {
      await manager.startBot(bot.id);
      const turnPromise = manager.dispatchPrompt(bot.id, "long task", "dashboard", "tester");
      await waitFor(() => inPrompt);

      fakeNowMs += 30 * 60 * 1000;
      expect(await manager.sweepIdleAdapters()).toBe(0);
      expect(stopCount).toBe(0);
      expect(manager.isBotAdapterParked(bot.id)).toBe(false);

      releaseTurn();
      await turnPromise;
    } finally {
      await manager.stopAll();
    }
  });

  it("recovers residual inflight turns after an unexpected crash, clears them on graceful stopAll, and enforces the 2x/10min crash-loop circuit breaker", async () => {
    const hubDir = makeTempDir("hub-h15-recovery-");
    const workDir = makeTempDir("hub-h15-rec-work-");
    const store = new BotStore(hubDir);
    const bot = store.createBot({ name: "crash-bot", framework: "custom", enabled: true });

    // Pure read on missing inflight-turns.json must NOT create file
    const recoveryStore = new TurnRecoveryStore({ hubDir });
    expect(recoveryStore.hasPendingInflightTurns()).toBe(false);
    expect(fs.existsSync(recoveryStore.filePath)).toBe(false);

    // Phase 1: Verify inflight turn is recorded at 0600 during turn and cleared on graceful stopAll()
    let releaseGracefulTurn!: () => void;
    let enteredTurn = false;
    const manager1 = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      createAdapter: () => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {
          releaseGracefulTurn?.();
        },
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: "sid-1" }),
        sendPrompt: async () => {
          enteredTurn = true;
          await new Promise<void>((r) => {
            releaseGracefulTurn = r;
          });
          return { finalText: "graceful", stopReason: "end_turn" };
        },
      }),
    });

    const gracefulPromise = manager1.dispatchPrompt(bot.id, "graceful task", "dashboard", "tester", undefined, undefined, {
      scopedDirsOverride: [workDir],
    });
    await waitFor(() => enteredTurn);
    expect(fs.existsSync(recoveryStore.filePath)).toBe(true);
    expect(fs.statSync(recoveryStore.filePath).mode & 0o777).toBe(0o600);
    expect(recoveryStore.listInflightTurns()).toHaveLength(1);

    // Graceful shutdown clears inflight turns so next boot will NOT recover them
    await manager1.stopAll();
    await gracefulPromise.catch(() => {});
    expect(recoveryStore.hasPendingInflightTurns()).toBe(false);

    // Phase 2: Simulate unexpected crash (SIGKILL leaves inflight-turns.json on disk)
    let fakeNowMs = Date.parse("2026-12-26T04:10:00.000Z");
    const seededStore = new TurnRecoveryStore({
      hubDir,
      now: () => new Date(fakeNowMs),
    });
    seededStore.recordInflightTurn({
      botId: bot.id,
      turnId: "turn-crash-1",
      channel: "dashboard",
      sender: "boss",
      promptPreview: "继续推进 HUB-15 核心实现",
      trackedTaskIds: ["task-abc"],
      scopedDirs: [workDir],
      startedAt: fakeNowMs - 60_000,
    });

    const recoveredPrompts: Array<{ text: string; dirs: string[] }> = [];
    const manager2 = new BotRuntimeManager({
      store: new BotStore(hubDir),
      isHubLocked: () => false,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: 30,
      crashRecoveryMaxAttempts: 2,
      crashRecoveryWindowMs: 10 * 60 * 1000,
      timerOptions: { now: () => new Date(fakeNowMs) },
      createAdapter: () => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: "sid-2" }),
        sendPrompt: async (input) => {
          recoveredPrompts.push({ text: input.text, dirs: input.editableDirs ?? [] });
          return { finalText: "resumed ok", stopReason: "end_turn" };
        },
      }),
    });

    try {
      await manager2.startEnabledBots();
      await waitFor(() => recoveredPrompts.length === 1);
      expect(recoveredPrompts).toHaveLength(1);
      expect(recoveredPrompts[0]?.text).toContain("<system_crash_recovery");
      expect(recoveredPrompts[0]?.text).toContain("继续推进 HUB-15 核心实现");
      expect(recoveredPrompts[0]?.text).toContain("task-abc");
      expect(recoveredPrompts[0]?.dirs).toContain(workDir);

      // Attempt #2 within 10 minutes: allowed (2/2)
      fakeNowMs += 60_000;
      seededStore.recordInflightTurn({
        botId: bot.id,
        turnId: "turn-crash-2",
        channel: "dashboard",
        sender: "boss",
        promptPreview: "第二次崩溃残留",
        startedAt: fakeNowMs - 30_000,
      });
      const sweep2 = await manager2.runCrashRecoverySweep();
      expect(sweep2.dispatched).toBe(1);
      await waitFor(() => recoveredPrompts.length === 2);

      // Attempt #3 within 10 minutes: MUST trip crash-loop circuit breaker (0 dispatched)
      fakeNowMs += 60_000;
      seededStore.recordInflightTurn({
        botId: bot.id,
        turnId: "turn-crash-3",
        channel: "dashboard",
        sender: "boss",
        promptPreview: "第三次崩溃应被熔断",
        startedAt: fakeNowMs - 10_000,
      });
      const sweep3 = await manager2.runCrashRecoverySweep();
      expect(sweep3.dispatched).toBe(0);
      expect(sweep3.skipped).toHaveLength(1);
      expect(sweep3.skipped[0]?.reason).toBe("crash_loop_breaker");
      expect(recoveredPrompts).toHaveLength(2);
      const msgs = manager2.store.listMessages(bot.id, 50);
      expect(msgs.some((m) => m.meta === "crash-recovery-breaker")).toBe(true);

      // Stale record (> 2h) is skipped cleanly
      fakeNowMs += 15 * 60 * 1000; // past 10min breaker window
      seededStore.recordInflightTurn({
        botId: bot.id,
        turnId: "turn-stale",
        channel: "dashboard",
        sender: "boss",
        promptPreview: "陈旧记录",
        startedAt: fakeNowMs - 3 * 60 * 60 * 1000,
      });
      const sweepStale = await manager2.runCrashRecoverySweep();
      expect(sweepStale.dispatched).toBe(0);
      expect(sweepStale.skipped[0]?.reason).toBe("stale");
    } finally {
      await manager2.stopAll();
    }
  });

  it("skips crash recovery for a bot already handled by post_restart_hook and skips when Hub is locked", async () => {
    const hubDir = makeTempDir("hub-h15-rec-skip-");
    const store = new BotStore(hubDir);
    const bot = store.createBot({ name: "hook-bot", framework: "custom", enabled: true });

    let fakeNowMs = Date.parse("2026-12-26T04:20:00.000Z");
    let locked = true;
    const recoveryStore = new TurnRecoveryStore({ hubDir, now: () => new Date(fakeNowMs) });
    recoveryStore.recordInflightTurn({
      botId: bot.id,
      turnId: "turn-locked",
      channel: "dashboard",
      sender: "boss",
      promptPreview: "锁定期间不应恢复",
      startedAt: fakeNowMs - 5_000,
    });

    const seenPrompts: string[] = [];
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => locked,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      timerOptions: { now: () => new Date(fakeNowMs) },
      createAdapter: () => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: "sid-hook" }),
        sendPrompt: async (input) => {
          seenPrompts.push(input.text);
          return { finalText: "ok", stopReason: "end_turn" };
        },
      }),
    });

    try {
      // While locked: sweep must skip and leave inflight-turns.json intact
      const lockedSweep = await manager.runCrashRecoverySweep();
      expect(lockedSweep.dispatched).toBe(0);
      expect(recoveryStore.hasPendingInflightTurns()).toBe(true);

      // Unlock & seed a pending post_restart_hook for the same bot
      locked = false;
      fs.writeFileSync(
        path.join(hubDir, ".pending-post-restart.json"),
        JSON.stringify({
          jobId: "rst-test-1",
          botId: bot.id,
          channel: "dashboard",
          reason: "upgrade",
          resumePrompt: "核验上线",
          createdAt: Date.now(),
        }),
        { encoding: "utf-8", mode: 0o600 },
      );

      await manager.runPendingPostRestartHook();
      const postHookSweep = await manager.runCrashRecoverySweep();
      expect(postHookSweep.dispatched).toBe(0);
      expect(postHookSweep.skipped).toHaveLength(1);
      expect(postHookSweep.skipped[0]?.reason).toBe("post_restart_handled");
      expect(seenPrompts).toHaveLength(1);
      expect(seenPrompts[0]).toContain("post_restart_hook");
    } finally {
      await manager.stopAll();
    }
  });

  it("watchdog compensates stranded eligible wakeup mails after bot re-enable and escalates tasks blocked by hop-budget-exceeded unread mails", async () => {
    const hubDir = makeTempDir("hub-h15-watchdog-mail-");
    const store = new BotStore(hubDir);
    const leader = store.createBot({ name: "boss-leader", framework: "custom", tier: "leader", enabled: true });
    const worker = store.createBot({
      name: "paused-worker",
      framework: "custom",
      tier: "worker",
      reportsTo: leader.id,
      enabled: false,
    });
    const hopWorker = store.createBot({
      name: "hop-worker",
      framework: "custom",
      tier: "worker",
      reportsTo: leader.id,
      enabled: true,
    });

    let fakeNowMs = Date.parse("2026-12-26T04:30:00.000Z");
    const wokeByBot = new Map<string, string[]>();

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      streamCoalesceMs: 0,
      maxAutoWakeHops: 2,
      crashRecoveryDelayMs: -1,
      timerOptions: { now: () => new Date(fakeNowMs) },
      taskWatchdogOptions: {
        orphanGraceMs: 5 * 60 * 1000,
        stallThresholdMs: 30 * 60 * 1000,
        alertCooldownMs: 30 * 60 * 1000,
      },
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input) => {
          const list = wokeByBot.get(bot.id) ?? [];
          list.push(input.text);
          wokeByBot.set(bot.id, list);
          return { finalText: "ack", stopReason: "end_turn" };
        },
      }),
    });

    try {
      // 1) Send a wakeup mail while `worker` is disabled -> stranded unread mail
      const sendRes = manager.sendMailboxMessage({
        fromBotId: leader.id,
        to: worker.id,
        kind: "assign",
        subject: "滞留任务通知",
        body: "请恢复后立刻跟进",
      });
      expect(sendRes.autoWakeScheduled).toBe(false);
      expect(sendRes.wakeSkippedReason).toBe("recipient_paused");
      expect(store.countUnreadWakeupMailbox(worker.id)).toBe(1);

      // Re-enable worker, then runTaskWatchdogSweep() must compensate and wake it!
      store.updateBot(worker.id, { enabled: true });
      manager.runTaskWatchdogSweep();
      await waitFor(() => (wokeByBot.get(worker.id)?.length ?? 0) === 1);
      expect(wokeByBot.get(worker.id)?.[0]).toContain("滞留任务通知");
      expect(store.countUnreadWakeupMailbox(worker.id)).toBe(0);

      // 2) Hop-budget dead zone: open task on `hopWorker` + unread mail exceeding maxAutoWakeHops (hopCount=5 > 2)
      const createdTask = store.createSwarmTask({
        workspaceId: leader.workspaceId,
        title: "超跳数卡死任务",
        description: "验证 watchdog 不再被超 hop 未读邮件静默屏蔽",
        creatorBotId: leader.id,
        creatorBotName: leader.name,
        assigneeBotId: hopWorker.id,
        assigneeBotName: hopWorker.name,
      });
      store.appendMailboxMessage({
        fromBotId: leader.id,
        fromBotName: leader.name,
        fromTier: "leader",
        toBotId: hopWorker.id,
        toBotName: hopWorker.name,
        kind: "ask",
        deliveryMode: "wakeup",
        subject: "超预算追问",
        body: "hop 已超上限，不会自动唤醒",
        taskId: createdTask.id,
        hopCount: 5,
      });
      expect(store.countUnreadWakeupMailbox(hopWorker.id)).toBe(1);

      // Advance past orphanGraceMs and run sweep: must NOT wake hopWorker, MUST escalate alert to leader!
      fakeNowMs = Date.parse(createdTask.updatedAt) + 10 * 60 * 1000;
      const alerts = manager.runTaskWatchdogSweep();
      expect(alerts).toBe(1);
      expect(wokeByBot.get(hopWorker.id) ?? []).toHaveLength(0);

      // Leader receives watchdog alert mentioning hop-budget-blocked unread mail
      await waitFor(() => (wokeByBot.get(leader.id)?.length ?? 0) >= 1);
      expect(wokeByBot.get(leader.id)?.[0]).toContain("防乒乓跳数预算");
    } finally {
      await manager.stopAll();
    }
  });
});
