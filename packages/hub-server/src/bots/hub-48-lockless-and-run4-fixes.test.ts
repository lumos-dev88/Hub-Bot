import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BotRuntimeManager } from "./manager.js";
import { BotStore } from "./store.js";
import type { BotAgentAdapter, BotStreamEvent, PromptResult } from "./types.js";

const tempDirs: string[] = [];
const activeManagers: BotRuntimeManager[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createControlledAdapter(
  onPrompt: (text: string) => Promise<PromptResult>,
  hooks?: {
    onInterrupt?: () => void;
    onStop?: () => void;
  },
): BotAgentAdapter {
  let started = false;
  return {
    framework: "codex",
    start: async () => {
      started = true;
    },
    stop: async () => {
      started = false;
      hooks?.onStop?.();
    },
    interrupt: async () => {
      hooks?.onInterrupt?.();
    },
    health: () => ({ ok: started, status: started ? "running" : "stopped" }),
    sendPrompt: async (req) => onPrompt(req.text),
  };
}

afterEach(async () => {
  while (activeManagers.length > 0) {
    const mgr = activeManagers.pop()!;
    await mgr.stopAll().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
});

describe("HUB-48 — lockless shared workspace, soft concurrency hint, and RUN-4 bug fixes", () => {
  it("runs 4 bots on identical shared directory concurrently with 0ms lock wait, injects soft concurrency hint, and eliminates BUG-8 3-way deadlock", async () => {
    const hubDir = makeTempDir("hub-h48-lockless-");
    const sharedRepoDir = makeTempDir("hub-h48-shared-");
    const store = new BotStore(hubDir);
    const ws = store.createWorkspace({ name: "协同项目", rootDir: sharedRepoDir });

    const parentA = store.createBot({
      workspaceId: ws.id,
      name: "ParentA",
      tier: "leader",
      framework: "codex",
      frameworkConfig: { workingDir: sharedRepoDir },
    });
    const peerB = store.createBot({
      workspaceId: ws.id,
      name: "PeerB",
      tier: "worker",
      reportsTo: parentA.id,
      framework: "codex",
      frameworkConfig: { workingDir: sharedRepoDir },
    });
    const childC = store.createBot({
      workspaceId: ws.id,
      name: "ChildC",
      tier: "worker",
      reportsTo: parentA.id,
      framework: "codex",
      frameworkConfig: { workingDir: sharedRepoDir },
    });
    const observerD = store.createBot({
      workspaceId: ws.id,
      name: "ObserverD",
      tier: "worker",
      reportsTo: parentA.id,
      framework: "codex",
      frameworkConfig: { workingDir: sharedRepoDir },
    });

    const gates = {
      parentA: createDeferred<PromptResult>(),
      peerB: createDeferred<PromptResult>(),
      childC: createDeferred<PromptResult>(),
      observerD: createDeferred<PromptResult>(),
    };
    const startedBots = new Set<string>();
    const receivedPrompts = new Map<string, string>();

    const manager = new BotRuntimeManager({
      store,
      streamCoalesceMs: 0,
      createAdapter: (bot) =>
        createControlledAdapter(async (text) => {
          startedBots.add(bot.name);
          receivedPrompts.set(bot.name, text);
          if (bot.id === parentA.id) return await gates.parentA.promise;
          if (bot.id === peerB.id) return await gates.peerB.promise;
          if (bot.id === childC.id) return await gates.childC.promise;
          return await gates.observerD.promise;
        }),
    });
    activeManagers.push(manager);

    // 1. Start ParentA -> wait until running
    const pA = manager.dispatchPrompt(parentA.id, "主任务", "dashboard", "boss");
    await waitFor(() => startedBots.has("ParentA"));

    // 2. Start PeerB, ChildC (nested callChain=[parentA, childC]), and ObserverD concurrently on EXACT SAME dir
    const pB = manager.dispatchPrompt(peerB.id, "并行任务 B", "dashboard", "boss");
    const pC = manager.dispatchPrompt(childC.id, "子委派任务 C", "peer-bot", "ParentA", undefined, undefined, {
      callChain: [parentA.id, childC.id],
    });
    const pD = manager.dispatchPrompt(observerD.id, "只读巡检 D", "dashboard", "boss", undefined, undefined, {
      readOnlyScope: true,
    });

    // ALL FOUR must enter sendPrompt concurrently with ZERO lock wait and ZERO deadlock!
    await waitFor(() => startedBots.size === 4);
    expect(startedBots.size).toBe(4);

    // Backward-compatible empty lock diagnostics
    expect(manager.getLockedWriteDirs()).toEqual([]);
    expect(manager.getDiagnosticsSnapshot().dirLeases).toEqual({ active: [], waiting: [] });

    // Non-read-only concurrent peer receives soft non-blocking hint mentioning active overlapping teammate
    expect(receivedPrompts.get("PeerB")).toContain("并发协作提示");
    expect(receivedPrompts.get("PeerB")).toContain("ParentA");
    expect(receivedPrompts.get("PeerB")).toContain('isolation="worktree"');
    // Read-only turn does NOT get write concurrency hint
    expect(receivedPrompts.get("ObserverD")).not.toContain("并发协作提示");

    gates.parentA.resolve({ finalText: "A done" });
    gates.peerB.resolve({ finalText: "B done" });
    gates.childC.resolve({ finalText: "C done" });
    gates.observerD.resolve({ finalText: "D done" });

    const [rA, rB, rC, rD] = await Promise.all([pA, pB, pC, pD]);
    expect([rA.finalText, rB.finalText, rC.finalText, rD.finalText]).toEqual([
      "A done",
      "B done",
      "C done",
      "D done",
    ]);
  });

  it("BUG-10: same-tick double enqueueDashboardMessage queues 2nd item visibly and same-tick steer aborts 1st pre-start", async () => {
    const hubDir = makeTempDir("hub-h48-bug10-");
    const store = new BotStore(hubDir);
    const bot = store.createBot({ name: "QueueBot", tier: "leader", framework: "codex" });

    const seenPrompts: string[] = [];
    let firstGate = createDeferred<PromptResult>();

    const manager = new BotRuntimeManager({
      store,
      streamCoalesceMs: 0,
      createAdapter: () =>
        createControlledAdapter(async (text) => {
          seenPrompts.push(text);
          if (text.includes("first-slow")) {
            return await firstGate.promise;
          }
          return { finalText: `ok:${text}` };
        }),
    });
    activeManagers.push(manager);

    // Case A: Same-tick normal double send -> 2nd MUST return queued:true and be immediately cancellable!
    const r1 = manager.enqueueDashboardMessage(bot.id, "first-slow", "queue", "boss");
    const r2 = manager.enqueueDashboardMessage(bot.id, "second-queued", "queue", "boss");
    expect(r1.queued).toBe(false);
    expect(r2.queued).toBe(true);
    expect(r2.item?.text).toBe("second-queued");
    expect(manager.getBotQueueState(bot.id).items).toHaveLength(1);

    // Cancel 2nd synchronously before microtask even runs
    const cancelled = manager.cancelQueuedMessage(bot.id, r2.item!.id);
    expect(cancelled.removed).toBe(true);
    expect(cancelled.items).toHaveLength(0);

    await waitFor(() => seenPrompts.some((p) => p.includes("first-slow")));
    firstGate.resolve({ finalText: "first done" });
    await waitFor(() => !manager.hasActiveTurn(bot.id));
    await new Promise((r) => setTimeout(r, 30));
    expect(seenPrompts).toHaveLength(1);

    // Case B: Same-tick queue + steer -> steer MUST abort slow-1 before adapter start and run steer-2 FIRST!
    seenPrompts.length = 0;
    firstGate = createDeferred<PromptResult>();
    const s1 = manager.enqueueDashboardMessage(bot.id, "first-slow", "queue", "boss");
    const s2 = manager.enqueueDashboardMessage(bot.id, "steer-urgent", "steer", "boss");
    expect(s1.queued).toBe(false);
    expect(s2.queued).toBe(true);
    expect(s2.item?.deliveryMode).toBe("steer");

    await waitFor(() => seenPrompts.some((p) => p.includes("steer-urgent")));
    await waitFor(() => !manager.hasActiveTurn(bot.id));
    await new Promise((r) => setTimeout(r, 30));

    expect(seenPrompts).toHaveLength(1);
    expect(seenPrompts[0]).toContain("steer-urgent");
    expect(manager.getBotQueueState(bot.id)).toEqual({ items: [], pausedReason: null });
    expect(manager.getBotView(bot.id)?.runtime.lastError).toBeUndefined();
  });

  it("BUG-11: stopBot emits queue_updated, drains cleanly without poisoning post-restart messages, and cancelQueuedMessage clears steerPending", async () => {
    const hubDir = makeTempDir("hub-h48-bug11-");
    const store = new BotStore(hubDir);
    const bot = store.createBot({ name: "StopBot", tier: "leader", framework: "codex" });

    let activeGate: Deferred<PromptResult> | null = null;
    const processedPrompts: string[] = [];

    const manager = new BotRuntimeManager({
      store,
      streamCoalesceMs: 0,
      createAdapter: () =>
        createControlledAdapter(
          async (text) => {
            processedPrompts.push(text);
            if (text.includes("blocking-turn")) {
              activeGate = createDeferred<PromptResult>();
              return await activeGate.promise;
            }
            return { finalText: `replied:${text}` };
          },
          {
            onInterrupt: () => {
              activeGate?.reject(new Error("aborted by interrupt"));
            },
            onStop: () => {
              // Simulate slight async rejection delay on stop (like ACP process close)
              const gate = activeGate;
              setTimeout(() => gate?.reject(new Error("aborted by stop")), 25);
            },
          },
        ),
    });
    activeManagers.push(manager);

    const queueEvents: Array<Extract<BotStreamEvent, { type: "queue_updated" }>> = [];
    manager.subscribeEvents(bot.id, (ev) => {
      if (ev.type === "queue_updated") queueEvents.push(ev);
    });

    // 1. Start blocking turn, queue a follow-up, then stopBot -> must emit queue_updated with empty items
    manager.enqueueDashboardMessage(bot.id, "blocking-turn-1", "queue", "boss");
    await waitFor(() => processedPrompts.some((p) => p.includes("blocking-turn-1")));
    const qFollow = manager.enqueueDashboardMessage(bot.id, "pending-before-stop", "queue", "boss");
    expect(qFollow.queued).toBe(true);

    await manager.stopBot(bot.id);
    expect(queueEvents.at(-1)?.items).toEqual([]);
    expect(queueEvents.at(-1)?.pausedReason).toBeNull();

    // 2. Immediately restart bot & enqueue a new message -> MUST execute cleanly, NOT get stuck in pausedReason="interrupted"
    await manager.startBot(bot.id);
    const postRestart = manager.enqueueDashboardMessage(bot.id, "after-restart-msg", "queue", "boss");
    expect(postRestart.queued).toBe(false);
    await waitFor(() => processedPrompts.some((p) => p.includes("after-restart-msg")));
    await waitFor(() => !manager.hasActiveTurn(bot.id));
    expect(manager.getBotQueueState(bot.id)).toEqual({ items: [], pausedReason: null });

    // 3. Companion BUG-11: cancelling a steer item while another normal item remains MUST clear steerPending
    // so when the active turn finishes interrupted, the remaining normal item pauses instead of auto-running!
    let turn2Gate: Deferred<PromptResult> | null = null;
    const bot2 = store.createBot({ name: "SteerCancelBot", tier: "leader", framework: "codex" });
    const bot2Prompts: string[] = [];
    const manager2 = new BotRuntimeManager({
      store,
      streamCoalesceMs: 0,
      createAdapter: () =>
        createControlledAdapter(async (text) => {
          bot2Prompts.push(text);
          if (text.includes("slow-active")) {
            turn2Gate = createDeferred<PromptResult>();
            return await turn2Gate.promise;
          }
          return { finalText: `ok:${text}` };
        }),
    });
    activeManagers.push(manager2);

    manager2.enqueueDashboardMessage(bot2.id, "slow-active", "queue", "boss");
    await waitFor(() => bot2Prompts.length === 1);
    const normalItem = manager2.enqueueDashboardMessage(bot2.id, "normal-waiter", "queue", "boss");
    const steerItem = manager2.enqueueDashboardMessage(bot2.id, "steer-item", "steer", "boss");
    expect(normalItem.queued).toBe(true);
    expect(steerItem.queued).toBe(true);

    // Cancel the steer item BEFORE active turn settles -> steerPending must reset to false!
    const cancelRes = manager2.cancelQueuedMessage(bot2.id, steerItem.item!.id);
    expect(cancelRes.removed).toBe(true);
    expect(cancelRes.items.map((i) => i.id)).toEqual([normalItem.item!.id]);

    // Active turn now rejects due to the earlier interrupt -> remaining normal item MUST be paused, NOT auto-sent!
    turn2Gate!.reject(new Error("aborted by user"));
    await waitFor(() => manager2.getBotQueueState(bot2.id).pausedReason === "interrupted");
    await new Promise((r) => setTimeout(r, 40));
    expect(bot2Prompts).toHaveLength(1);
    expect(manager2.getBotQueueState(bot2.id).items).toHaveLength(1);
  });

  it("BUG-13 & BUG-14: blocks L1 vertical escalation/self-demotion (403) and cross-workspace updateTeamTask without workspaceId (403)", async () => {
    const hubDir = makeTempDir("hub-h48-acl-");
    const store = new BotStore(hubDir);
    const manager = new BotRuntimeManager({ store, streamCoalesceMs: 0 });
    activeManagers.push(manager);

    const wsA = manager.createWorkspace({ name: "项目 A" });
    const wsB = manager.createWorkspace({ name: "项目 B" });

    const leaderA = store.createBot({ workspaceId: wsA.id, name: "LeaderA", tier: "leader", framework: "codex" });
    const workerA = store.createBot({
      workspaceId: wsA.id,
      name: "WorkerA",
      tier: "worker",
      reportsTo: leaderA.id,
      framework: "codex",
    });
    const leaderB = store.createBot({ workspaceId: wsB.id, name: "LeaderB", tier: "leader", framework: "codex" });
    const workerB = store.createBot({
      workspaceId: wsB.id,
      name: "WorkerB",
      tier: "worker",
      reportsTo: leaderB.id,
      framework: "codex",
    });

    // BUG-13: L1 leader cannot promote worker to leader (403)
    await expect(
      manager.assignTeamRole(leaderA.id, { targetBotId: workerA.id, tier: "leader" }),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(store.getBot(workerA.id)?.tier).toBe("worker");

    // BUG-13: L1 leader cannot demote self to worker/lead (403)
    await expect(
      manager.assignTeamRole(leaderA.id, { targetBotId: leaderA.id, tier: "worker" }),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    await expect(
      manager.assignTeamRole(leaderA.id, { targetBotId: leaderA.id, tier: "lead" }),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(store.getBot(leaderA.id)?.tier).toBe("leader");

    // L1 can still promote worker to lead and update own roleTitle
    await manager.assignTeamRole(leaderA.id, { targetBotId: workerA.id, tier: "lead" });
    expect(store.getBot(workerA.id)?.tier).toBe("lead");
    await manager.assignTeamRole(leaderA.id, { targetBotId: leaderA.id, roleTitle: "总架构师" });
    expect(store.getBot(leaderA.id)?.roleTitle).toBe("总架构师");

    // L0 ("human") can still promote to leader
    await manager.assignTeamRole("human", { targetBotId: workerA.id, tier: "leader" });
    expect(store.getBot(workerA.id)?.tier).toBe("leader");

    // BUG-14: Bot in wsA calling manager.updateTeamTask(taskInWsB, ..., undefined, workerA.id) MUST throw 403
    const taskB = manager.createTeamTask(leaderB.id, {
      title: "项目B核心任务",
      assignee: workerB.id,
      notifyAssignee: false,
    });
    expect(() =>
      manager.updateTeamTask(taskB.task.id, { status: "completed" }, undefined, leaderA.id),
    ).toThrow(/无权跨项目修改/);
    expect(() =>
      manager.updateTeamTask(taskB.task.id, { status: "completed" }, wsB.id, leaderA.id),
    ).toThrow(/无权跨项目修改/);
    // Verify taskB was NEVER mutated
    expect(store.getSwarmTask(taskB.task.id, wsB.id)?.status).toBe("pending");
  });
});
