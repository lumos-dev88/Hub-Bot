import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handleBotRoutes } from "../routes/bots.js";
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

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("BotStreamCoalescer", () => {
  it("coalesces rapid deltas within window, flushes synchronously on barriers, and assigns monotonic seq", async () => {
    const received: BotStreamEvent[] = [];
    const coalescer = new BotStreamCoalescer((_botId, ev) => received.push(ev), {
      coalesceMs: 30,
      maxBufferBytes: 1024,
    });

    try {
      coalescer.emit("b1", { type: "reasoning_delta", botId: "b1", text: "思" });
      coalescer.emit("b1", { type: "reasoning_delta", botId: "b1", text: "考" });
      // Switching to text delta flushes reasoning immediately
      coalescer.emit("b1", { type: "delta", botId: "b1", text: "你" });
      coalescer.emit("b1", { type: "delta", botId: "b1", text: "好" });
      // Tool barrier flushes text delta synchronously before emitting tool_start
      coalescer.emit("b1", { type: "tool_start", botId: "b1", toolId: "t1", name: "read_file" });

      expect(received).toHaveLength(3);
      expect(received[0]).toMatchObject({ type: "reasoning_delta", text: "思考", seq: 1 });
      expect(received[1]).toMatchObject({ type: "delta", text: "你好", seq: 2 });
      expect(received[2]).toMatchObject({ type: "tool_start", toolId: "t1", seq: 3 });

      // Timed flush for standalone trailing deltas
      coalescer.emit("b1", { type: "delta", botId: "b1", text: "完成" });
      coalescer.emit("b1", { type: "delta", botId: "b1", text: "！" });
      expect(received).toHaveLength(3);
      await new Promise((r) => setTimeout(r, 50));
      expect(received).toHaveLength(4);
      expect(received[3]).toMatchObject({ type: "delta", text: "完成！", seq: 4 });
    } finally {
      coalescer.disposeAll();
    }
  });

  it("flushes immediately when coalesced bytes exceed maxBufferBytes", () => {
    const received: BotStreamEvent[] = [];
    const coalescer = new BotStreamCoalescer((_botId, ev) => received.push(ev), {
      coalesceMs: 1_000,
      maxBufferBytes: 256,
    });

    try {
      coalescer.emit("b1", { type: "delta", botId: "b1", text: "a".repeat(200) });
      expect(received).toHaveLength(0);
      coalescer.emit("b1", { type: "delta", botId: "b1", text: "b".repeat(100) });
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({ type: "delta", seq: 1 });
      if (received[0]?.type === "delta") {
        expect(received[0].text.length).toBe(300);
      }
    } finally {
      coalescer.disposeAll();
    }
  });
});

describe("BotRuntimeManager — ordered blocks, turnMeta, and follow-up queue/steer", () => {
  it("persists interleaved chronological blocks and turnMeta alongside legacy fields", async () => {
    const hubDir = makeTempDir("hub-stream-blocks-");
    const store = new BotStore(hubDir);
    let nowMs = 1_760_000_000_000;
    const events: BotStreamEvent[] = [];

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      streamCoalesceMs: 25,
      timerOptions: { now: () => new Date(nowMs) },
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (_input, onEvent) => {
          onEvent?.({ type: "reasoning_delta", text: "先查文件" });
          nowMs += 1_500;
          onEvent?.({ type: "tool_start", toolId: "t1", name: "read_file" });
          nowMs += 500;
          onEvent?.({ type: "tool_end", toolId: "t1", ok: true, durationMs: 500 });
          onEvent?.({ type: "delta", text: "第一段分析。" });
          nowMs += 1_000;
          onEvent?.({ type: "tool_start", toolId: "t2", name: "run_test" });
          nowMs += 1_200;
          onEvent?.({ type: "tool_end", toolId: "t2", ok: true, durationMs: 1200 });
          onEvent?.({ type: "delta", text: "全部通过。" });
          nowMs += 800;
          return { finalText: "第一段分析。全部通过。", sessionId: `sid-${bot.id}` };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const created = await manager.createBot({ name: "Coder", tier: "leader", framework: "custom" });
      const unsub = manager.subscribeEvents(created.bot.id, (ev) => events.push(ev));

      await manager.dispatchPrompt(created.bot.id, "检查测试", "dashboard", "human");
      unsub();

      const botMsg = store.listMessages(created.bot.id).filter((m) => m.role === "bot").at(-1);
      expect(botMsg).toBeDefined();
      expect(botMsg?.text).toBe("第一段分析。全部通过。");
      expect(botMsg?.reasoning).toBe("先查文件");
      expect(botMsg?.tools).toHaveLength(2);
      expect(botMsg?.turnMeta).toEqual({
        startedAt: 1_760_000_000_000,
        completedAt: 1_760_000_005_000,
        durationMs: 5_000,
        verdict: "completed",
      });
      expect(botMsg?.blocks?.map((b) => b.type)).toEqual([
        "reasoning",
        "tool",
        "text",
        "tool",
        "text",
      ]);

      // Verify monotonic seq across emitted WS events
      const seqs = events.map((e) => ("seq" in e ? e.seq : undefined)).filter((s): s is number => s !== undefined);
      expect(seqs.length).toBeGreaterThanOrEqual(5);
      for (let i = 1; i < seqs.length; i++) {
        expect(seqs[i]!).toBeGreaterThan(seqs[i - 1]!);
      }
    } finally {
      await manager.stopAll();
    }
  });

  it("queues follow-up dashboard messages FIFO while busy, pauses on manual interrupt, and supports resume & steer", async () => {
    const hubDir = makeTempDir("hub-stream-queue-");
    const store = new BotStore(hubDir);
    const seenPrompts: string[] = [];

    let releaseTurn1!: () => void;
    const turn1Gate = new Promise<void>((r) => {
      releaseTurn1 = r;
    });
    let turn1Entered!: () => void;
    const turn1EnteredPromise = new Promise<void>((r) => {
      turn1Entered = r;
    });
    let interruptTurn1Reject: ((err: Error) => void) | null = null;
    let turnIndex = 0;

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      streamCoalesceMs: 0,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {
          interruptTurn1Reject?.(new Error("Turn cancelled by user"));
        },
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input) => {
          turnIndex++;
          seenPrompts.push(input.text);
          if (turnIndex === 1) {
            turn1Entered();
            await new Promise<void>((resolve, reject) => {
              interruptTurn1Reject = reject;
              void turn1Gate.then(resolve);
            });
            interruptTurn1Reject = null;
            return { finalText: "第一轮完成", sessionId: `sid-${bot.id}` };
          }
          return { finalText: `完成:${input.text}`, sessionId: `sid-${bot.id}` };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const created = await manager.createBot({ name: "Worker", tier: "leader", framework: "custom" });
      const botId = created.bot.id;

      // Start turn 1
      const r1 = manager.enqueueDashboardMessage(botId, "第一条", "queue");
      expect(r1.queued).toBe(false);
      await turn1EnteredPromise;

      // Queue 2 follow-up messages while turn 1 is active
      const q1 = manager.enqueueDashboardMessage(botId, "第二条", "queue");
      const q2 = manager.enqueueDashboardMessage(botId, "第三条", "queue");
      expect(q1.queued).toBe(true);
      expect(q2.queued).toBe(true);
      expect(manager.getBotQueueState(botId).items.map((i) => i.text)).toEqual(["第二条", "第三条"]);
      expect(manager.getBotView(botId)?.runtime.queuedCount).toBe(2);

      // REST GET /bots/:id/queue returns ApiEnvelope with queued items
      const getRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/bots/${botId}/queue`, { method: "GET" }),
        `/bots/${botId}/queue`,
        manager,
        "req-test-q",
      );
      expect(getRes?.status).toBe(200);
      const getBody = (await getRes!.json()) as { ok: boolean; data: { items: Array<{ text: string }> } };
      expect(getBody.ok).toBe(true);
      expect(getBody.data.items.map((i) => i.text)).toEqual(["第二条", "第三条"]);

      // Manual interrupt pauses the queue instead of blindly firing follow-ups
      await manager.interruptBot(botId);
      await waitFor(() => manager.getBotQueueState(botId).pausedReason === "interrupted");
      expect(manager.getBotQueueState(botId).pausedReason).toBe("interrupted");
      expect(seenPrompts).toHaveLength(1);

      // Verify interrupted turn verdict persisted
      const interruptedMsg = store.listMessages(botId).filter((m) => m.role === "bot").at(-1);
      expect(interruptedMsg?.turnMeta?.verdict).toBe("interrupted");

      // Cancel "第三条" via manager
      manager.cancelQueuedMessage(botId, q2.item!.id);
      expect(manager.getBotQueueState(botId).items.map((i) => i.text)).toEqual(["第二条"]);

      // Resume drains "第二条" cleanly
      manager.resumeQueuedMessages(botId);
      await waitFor(() => seenPrompts.length === 2 && manager.getBotQueueState(botId).items.length === 0);
      expect(seenPrompts[1]).toContain("第二条");
      expect(manager.getBotQueueState(botId).pausedReason).toBeNull();
    } finally {
      releaseTurn1();
      await manager.stopAll();
    }
  });

  it("supports deliveryMode='steer' to interrupt active turn and immediately run steered prompt without pausing queue", async () => {
    const hubDir = makeTempDir("hub-stream-steer-");
    const store = new BotStore(hubDir);
    const seenPrompts: string[] = [];

    let turn1Entered!: () => void;
    const turn1EnteredPromise = new Promise<void>((r) => {
      turn1Entered = r;
    });
    const turn1Abort: { fn: ((err: Error) => void) | null } = { fn: null };
    let turnNo = 0;

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      streamCoalesceMs: 0,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {
          turn1Abort.fn?.(new Error("Turn cancelled by steer"));
        },
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input) => {
          turnNo++;
          seenPrompts.push(input.text);
          if (turnNo === 1) {
            turn1Entered();
            await new Promise<void>((_resolve, reject) => {
              turn1Abort.fn = reject;
            });
          }
          return { finalText: `steer-ok:${input.text}`, sessionId: `sid-${bot.id}` };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const created = await manager.createBot({ name: "SteerBot", tier: "leader", framework: "custom" });
      const botId = created.bot.id;

      manager.enqueueDashboardMessage(botId, "慢任务一", "queue");
      await turn1EnteredPromise;

      manager.enqueueDashboardMessage(botId, "普通排队二", "queue");
      manager.enqueueDashboardMessage(botId, "紧急插队三", "steer");

      await waitFor(() => seenPrompts.length === 3);
      expect(seenPrompts[1]).toContain("紧急插队三");
      expect(seenPrompts[2]).toContain("普通排队二");
      expect(manager.getBotQueueState(botId).pausedReason).toBeNull();
    } finally {
      turn1Abort.fn?.(new Error("cleanup"));
      await manager.stopAll();
    }
  });
});
