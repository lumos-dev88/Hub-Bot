import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BotRuntimeManager } from "./manager.js";
import { BotStore } from "./store.js";
import { BotStreamCoalescer } from "./stream-coalescer.js";
import type { BotStreamEvent } from "./types.js";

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

describe("HUB-14 P0-1 / P0-4 Turn State Machine & /new Serial Mutex", () => {
  it("releases directory write lease, activeTurns, and activeTurn if appendMessage throws before adapter try block", async () => {
    const hubDir = makeTempDir("hub-p0-lease-");
    const workDir = makeTempDir("hub-p0-work-");
    const store = new BotStore(hubDir);
    const botA = store.createBot({ name: "bot-a", framework: "custom", enabled: true });
    const botB = store.createBot({ name: "bot-b", framework: "custom", enabled: true });

    const prompts: Array<{ botId: string; text: string }> = [];
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      streamCoalesceMs: 0,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input) => {
          prompts.push({ botId: bot.id, text: input.text });
          return { finalText: `ok:${bot.id}`, stopReason: "end_turn" };
        },
      }),
    });

    try {
      // Inject a one-time disk failure on user-message append (after lease acquisition & activeTurns++, before inner try)
      const origAppend = store.appendMessage.bind(store);
      let injectedFailure = false;
      store.appendMessage = ((targetBotId, msg) => {
        if (targetBotId === botA.id && msg.role === "user" && !injectedFailure) {
          injectedFailure = true;
          throw new Error("simulated disk full during appendMessage");
        }
        return origAppend(targetBotId, msg);
      }) as typeof store.appendMessage;

      await expect(
        manager.dispatchPrompt(botA.id, "trigger failure", "dashboard", "tester", undefined, undefined, {
          scopedDirsOverride: [workDir],
        }),
      ).rejects.toThrow("simulated disk full");

      // Must NOT leak activeTurns / activeTurn
      expect(manager.hasActiveTurn(botA.id)).toBe(false);
      expect(manager.getBotView(botA.id)?.runtime.activeTurns).toBe(0);

      // Must NOT leak directory write lease: botB must acquire the same workDir immediately without waiting
      const botBRes = await Promise.race([
        manager.dispatchPrompt(botB.id, "hello from B", "dashboard", "tester", undefined, undefined, {
          scopedDirsOverride: [workDir],
        }),
        new Promise<null>((r) => setTimeout(() => r(null), 500)),
      ]);
      expect(botBRes).not.toBeNull();
      expect(botBRes?.finalText).toBe(`ok:${botB.id}`);

      // botA itself must remain usable on subsequent enqueueDashboardMessage
      const enq = manager.enqueueDashboardMessage(botA.id, "recover A", "queue", "tester");
      expect(enq.queued).toBe(false);
      await waitFor(() => prompts.some((p) => p.botId === botA.id && p.text.includes("recover A")));
      expect(prompts.some((p) => p.botId === botA.id && p.text.includes("recover A"))).toBe(true);
    } finally {
      await manager.stopAll();
    }
  });

  it("serializes /new context reset against concurrent dashboard messages and rejects overlapping resets", async () => {
    const hubDir = makeTempDir("hub-p0-handoff-race-");
    const store = new BotStore(hubDir);
    const bot = store.createBot({ name: "race-bot", framework: "custom", enabled: true });

    let sessionSeq = 1;
    let currentSessionId = `sid-${sessionSeq}`;
    const eventsLog: string[] = [];
    const seenPrompts: Array<{ sessionId: string; text: string }> = [];

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      streamCoalesceMs: 0,
      createAdapter: () => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        resetSession: async () => {
          eventsLog.push("reset_start");
          await new Promise((r) => setTimeout(r, 120));
          sessionSeq += 1;
          currentSessionId = `sid-${sessionSeq}`;
          eventsLog.push(`reset_done:${currentSessionId}`);
        },
        health: () => ({ ok: true, status: "running", sessionId: currentSessionId }),
        sendPrompt: async (input) => {
          eventsLog.push(`prompt:${currentSessionId}`);
          seenPrompts.push({ sessionId: currentSessionId, text: input.text });
          return { finalText: `reply:${currentSessionId}`, stopReason: "end_turn" };
        },
      }),
    });

    try {
      // Seed turn 1 so handoff has conversation history
      await manager.dispatchPrompt(bot.id, "第一轮任务：排查稳定性", "dashboard", "tester");
      expect(seenPrompts).toHaveLength(1);
      expect(seenPrompts[0]?.sessionId).toBe("sid-1");

      // Trigger /new via resetBotContext (takes >=120ms in resetSession)
      const resetPromise = manager.resetBotContext(bot.id, { mode: "handoff", note: "切新会话" });

      // Overlapping reset must fail with 409 CONFLICT
      await expect(manager.resetBotContext(bot.id, { mode: "clean" })).rejects.toThrow(/正在|执行|重置/);

      // A new dashboard message arriving while /new is in flight MUST queue instead of racing on old session
      const enq = manager.enqueueDashboardMessage(bot.id, "新会话首条消息", "queue", "tester");
      expect(enq.queued).toBe(true);

      await resetPromise;

      // Queued message must automatically drain AFTER reset completes, on sid-2, with <session_handoff> injected
      await waitFor(() => seenPrompts.length >= 2);
      expect(seenPrompts).toHaveLength(2);
      expect(seenPrompts[1]?.sessionId).toBe("sid-2");
      expect(seenPrompts[1]?.text).toContain("<session_handoff");
      expect(seenPrompts[1]?.text).toContain("新会话首条消息");
      expect(eventsLog.indexOf("reset_done:sid-2")).toBeLessThan(eventsLog.indexOf("prompt:sid-2"));
    } finally {
      await manager.stopAll();
    }
  });

  it("drains follow-up queued message automatically after a queued /new slash command finishes", async () => {
    const hubDir = makeTempDir("hub-p0-slash-drain-");
    const store = new BotStore(hubDir);
    const bot = store.createBot({ name: "slash-bot", framework: "custom", enabled: true });

    let releaseFirstTurn!: () => void;
    let sessionSeq = 1;
    let currentSessionId = `sid-${sessionSeq}`;
    const seenPrompts: Array<{ sessionId: string; text: string }> = [];

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      streamCoalesceMs: 0,
      createAdapter: () => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        resetSession: async () => {
          sessionSeq += 1;
          currentSessionId = `sid-${sessionSeq}`;
        },
        health: () => ({ ok: true, status: "running", sessionId: currentSessionId }),
        sendPrompt: async (input) => {
          seenPrompts.push({ sessionId: currentSessionId, text: input.text });
          if (seenPrompts.length === 1) {
            await new Promise<void>((resolve) => {
              releaseFirstTurn = resolve;
            });
          }
          return { finalText: `done:${seenPrompts.length}`, stopReason: "end_turn" };
        },
      }),
    });

    try {
      const turn1 = manager.dispatchPrompt(bot.id, "阻塞首轮", "dashboard", "tester");
      await waitFor(() => seenPrompts.length === 1);

      const q1 = manager.enqueueDashboardMessage(bot.id, "/new 继续第二阶段", "queue", "tester");
      const q2 = manager.enqueueDashboardMessage(bot.id, "第二阶段首条指令", "queue", "tester");
      expect(q1.queued).toBe(true);
      expect(q2.queued).toBe(true);

      releaseFirstTurn();
      await turn1;

      await waitFor(() => seenPrompts.length >= 2);
      expect(seenPrompts).toHaveLength(2);
      expect(seenPrompts[1]?.sessionId).toBe("sid-2");
      expect(seenPrompts[1]?.text).toContain("第二阶段首条指令");
      expect(manager.getBotQueueState(bot.id).items).toHaveLength(0);
    } finally {
      await manager.stopAll();
    }
  });

  it("aborts turn before calling sendPrompt if user interrupts while adapter.start() is still running", async () => {
    const hubDir = makeTempDir("hub-p0-interrupt-start-");
    const store = new BotStore(hubDir);
    const bot = store.createBot({ name: "start-int-bot", framework: "custom", enabled: true });

    let started = false;
    let sendPromptCalled = false;
    let releaseStart!: () => void;

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      streamCoalesceMs: 0,
      createAdapter: () => ({
        framework: "custom",
        start: async () => {
          started = true;
          await new Promise<void>((resolve) => {
            releaseStart = resolve;
          });
        },
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: false, status: "starting" }),
        sendPrompt: async () => {
          sendPromptCalled = true;
          return { finalText: "should not happen", stopReason: "end_turn" };
        },
      }),
    });

    try {
      const turnPromise = manager.dispatchPrompt(bot.id, "slow start", "dashboard", "tester");
      await waitFor(() => started);

      await manager.interruptBot(bot.id);
      releaseStart();

      await expect(turnPromise).rejects.toThrow();
      expect(sendPromptCalled).toBe(false);
      expect(manager.hasActiveTurn(bot.id)).toBe(false);
    } finally {
      await manager.stopAll();
    }
  });

  it("BotStreamCoalescer flushes pending deltas before dispose when flushAll is called", () => {
    const received: BotStreamEvent[] = [];
    const coalescer = new BotStreamCoalescer((_botId, ev) => received.push(ev), {
      coalesceMs: 500,
      maxBufferBytes: 1024,
    });

    coalescer.emit("b1", { type: "delta", botId: "b1", text: "尾部未落盘文本" });
    expect(received).toHaveLength(0);

    coalescer.flushAll();
    coalescer.disposeAll();
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ type: "delta", botId: "b1", text: "尾部未落盘文本", seq: 1 });
  });
});
