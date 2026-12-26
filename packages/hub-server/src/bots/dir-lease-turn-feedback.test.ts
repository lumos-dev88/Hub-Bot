import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DirectoryLeaseManager } from "./dir-leases.js";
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
): BotAgentAdapter {
  let started = false;
  return {
    framework: "codex",
    start: async () => {
      started = true;
    },
    stop: async () => {
      started = false;
    },
    interrupt: async () => {},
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

describe("BotRuntimeManager — directory write lease visibility, queueing & interrupt", () => {
  it("immediately persists userMessage, emits turn_start with blocker statusLabel, queues follow-ups, and clears statusLabel once lease is acquired", async () => {
    const hubDir = makeTempDir("hub-lease-vis-");
    const sharedRepoDir = makeTempDir("hub-shared-repo-");
    const store = new BotStore(hubDir);
    const ws = store.createWorkspace({ name: "测试项目", rootDir: sharedRepoDir });
    const botA = store.createBot({
      workspaceId: ws.id,
      name: "测试负责人",
      tier: "leader",
      framework: "codex",
      frameworkConfig: { workingDir: sharedRepoDir },
    });
    const botB = store.createBot({
      workspaceId: ws.id,
      name: "回归验收测试",
      tier: "worker",
      reportsTo: botA.id,
      framework: "codex",
      frameworkConfig: { workingDir: sharedRepoDir },
    });

    const botAGate = createDeferred<PromptResult>();
    let botAEntered = false;
    const botBPrompts: string[] = [];

    const manager = new BotRuntimeManager({
      store,
      streamCoalesceMs: 0,
      createAdapter: (bot) => {
        if (bot.id === botA.id) {
          return createControlledAdapter(async () => {
            botAEntered = true;
            return await botAGate.promise;
          });
        }
        return createControlledAdapter(async (promptText) => {
          botBPrompts.push(promptText);
          return { finalText: `B已处理:${botBPrompts.length}` };
        });
      },
    });
    activeManagers.push(manager);

    const botBEvents: BotStreamEvent[] = [];
    const unsubB = manager.subscribeEvents(botB.id, (ev) => {
      botBEvents.push(ev);
    });

    // 1. Bot A acquires the shared directory write lease and stays busy
    const botATurn = manager.dispatchPrompt(botA.id, "开始回归汇总", "dashboard", "boss");
    await waitFor(() => botAEntered);

    // 2. Boss sends message 1 to Bot B via dashboard while Bot A holds the write lease
    const send1 = manager.enqueueDashboardMessage(botB.id, "你在吗？回归跑完了吗", "queue", "boss");
    expect(send1.queued).toBe(false);

    // Immediately (while Bot A is still holding the lock!) Bot B MUST emit turn_start with userMessage + statusLabel
    await waitFor(() => botBEvents.some((e) => e.type === "turn_start"));

    const turnStartEv = botBEvents.find(
      (e): e is Extract<BotStreamEvent, { type: "turn_start" }> => e.type === "turn_start",
    );
    expect(turnStartEv).toBeDefined();
    expect(turnStartEv!.userMessage?.text).toBe("你在吗？回归跑完了吗");
    expect(turnStartEv!.statusLabel).toContain("等待目录写锁");
    expect(turnStartEv!.statusLabel).toContain("测试负责人");

    // User message is already persisted on disk & Bot B reports activeTurns === 1 + activeTurn snapshot
    const persistedMsgs = store.listMessages(botB.id, 10);
    expect(persistedMsgs.some((m) => m.role === "user" && m.text === "你在吗？回归跑完了吗")).toBe(true);
    expect(manager.getBotView(botB.id)?.runtime.activeTurns).toBe(1);
    expect(manager.getActiveTurnSnapshot(botB.id)?.statusLabel).toContain("测试负责人");

    // Bot B's adapter has NOT executed yet because Bot A still owns the write lease
    expect(botBPrompts).toHaveLength(0);

    // 3. A 2nd dashboard message sent while Bot B is waiting on the lease enters visible queue (NOT silently piled!)
    const send2 = manager.enqueueDashboardMessage(botB.id, "第二条追问", "queue", "boss");
    expect(send2.queued).toBe(true);
    expect(manager.getBotQueueState(botB.id).items).toHaveLength(1);
    expect(manager.getBotQueueState(botB.id).items[0]?.text).toBe("第二条追问");

    // 4. Bot A releases the lease -> Bot B clears statusLabel via turn_status and runs both messages sequentially
    botAGate.resolve({ finalText: "A已完成" });
    await botATurn;

    await waitFor(() => botBEvents.filter((e) => e.type === "turn_end").length >= 2);
    expect(botBPrompts).toHaveLength(2);

    const statusClearEv = botBEvents.find(
      (e): e is Extract<BotStreamEvent, { type: "turn_status" }> =>
        e.type === "turn_status" && e.statusLabel === undefined,
    );
    expect(statusClearEv).toBeDefined();
    expect(manager.getBotView(botB.id)?.runtime.activeTurns).toBe(0);
    unsubB();
  });

  it("allows interruptBot to cancel a turn blocked in directory write lease wait immediately without waiting for holder", async () => {
    const hubDir = makeTempDir("hub-lease-abort-");
    const sharedRepoDir = makeTempDir("hub-shared-repo-abort-");
    const store = new BotStore(hubDir);
    const ws = store.createWorkspace({ name: "中断测试项目", rootDir: sharedRepoDir });
    const botA = store.createBot({
      workspaceId: ws.id,
      name: "后端接口测试",
      tier: "worker",
      framework: "codex",
      frameworkConfig: { workingDir: sharedRepoDir },
    });
    const botB = store.createBot({
      workspaceId: ws.id,
      name: "回归验收测试",
      tier: "worker",
      framework: "codex",
      frameworkConfig: { workingDir: sharedRepoDir },
    });

    const botAGate = createDeferred<PromptResult>();
    let botAEntered = false;
    let botBAdapterCalled = false;

    const manager = new BotRuntimeManager({
      store,
      streamCoalesceMs: 0,
      createAdapter: (bot) => {
        if (bot.id === botA.id) {
          return createControlledAdapter(async () => {
            botAEntered = true;
            return await botAGate.promise;
          });
        }
        return createControlledAdapter(async () => {
          botBAdapterCalled = true;
          return { finalText: "不应执行" };
        });
      },
    });
    activeManagers.push(manager);

    const botBEvents: BotStreamEvent[] = [];
    const unsubB = manager.subscribeEvents(botB.id, (ev) => {
      botBEvents.push(ev);
    });

    const botATurn = manager.dispatchPrompt(botA.id, "长任务占锁", "dashboard", "boss");
    await waitFor(() => botAEntered);

    const botBTurnPromise = manager
      .dispatchPrompt(botB.id, "等锁期间取消我", "dashboard", "boss")
      .catch((err) => err);

    await waitFor(() => botBEvents.some((e) => e.type === "turn_start"));
    expect(manager.getBotView(botB.id)?.runtime.activeTurns).toBe(1);

    // Interrupt Bot B while Bot A STILL holds the lease (botB adapter was never even started!)
    const interrupted = await manager.interruptBot(botB.id);
    expect(interrupted).toBe(true);

    // Bot B MUST settle immediately while Bot A is STILL running!
    await botBTurnPromise;
    await waitFor(() => botBEvents.some((e) => e.type === "turn_end"));

    const turnEndEv = botBEvents.find(
      (e): e is Extract<BotStreamEvent, { type: "turn_end" }> => e.type === "turn_end",
    );
    expect(turnEndEv?.botMessage.text).toBe("本轮已停止");
    expect(turnEndEv?.botMessage.turnMeta?.verdict).toBe("interrupted");
    expect(botBAdapterCalled).toBe(false);
    expect(manager.getBotView(botB.id)?.runtime.activeTurns).toBe(0);
    expect(manager.getBotView(botB.id)?.runtime.lastError).toBeUndefined();
    expect(manager.getActiveTurnSnapshot(botB.id)).toBeNull();

    // Release Bot A cleanly
    botAGate.resolve({ finalText: "A结束" });
    await botATurn;
    unsubB();
  });

  it("unblocks lease-waiting turns cleanly on stopAll without hanging", async () => {
    const hubDir = makeTempDir("hub-lease-stopall-");
    const sharedRepoDir = makeTempDir("hub-shared-repo-stopall-");
    const store = new BotStore(hubDir);
    const ws = store.createWorkspace({ name: "停机测试项目", rootDir: sharedRepoDir });
    const botA = store.createBot({
      workspaceId: ws.id,
      name: "占锁Bot",
      tier: "worker",
      framework: "codex",
      frameworkConfig: { workingDir: sharedRepoDir },
    });
    const botB = store.createBot({
      workspaceId: ws.id,
      name: "等锁Bot",
      tier: "worker",
      framework: "codex",
      frameworkConfig: { workingDir: sharedRepoDir },
    });

    const botAGate = createDeferred<PromptResult>();
    let botAEntered = false;

    const manager = new BotRuntimeManager({
      store,
      streamCoalesceMs: 0,
      createAdapter: (bot) => {
        if (bot.id === botA.id) {
          return {
            framework: "codex",
            start: async () => {},
            stop: async () => {
              botAGate.reject(new Error("ACP adapter stopped"));
            },
            interrupt: async () => {},
            health: () => ({ ok: true, status: "running" }),
            sendPrompt: async () => {
              botAEntered = true;
              return await botAGate.promise;
            },
          };
        }
        return createControlledAdapter(async () => ({ finalText: "不应执行" }));
      },
    });
    activeManagers.push(manager);

    const botBEvents: BotStreamEvent[] = [];
    const unsubB = manager.subscribeEvents(botB.id, (ev) => {
      botBEvents.push(ev);
    });

    const botATurn = manager.dispatchPrompt(botA.id, "占锁", "dashboard", "boss").catch(() => undefined);
    await waitFor(() => botAEntered);

    const botBTurn = manager.dispatchPrompt(botB.id, "等锁", "dashboard", "boss").catch(() => undefined);
    await waitFor(() => botBEvents.some((e) => e.type === "turn_start"));

    await manager.stopAll();
    await Promise.all([botATurn, botBTurn]);

    const endEv = botBEvents.find(
      (e): e is Extract<BotStreamEvent, { type: "turn_end" }> => e.type === "turn_end",
    );
    expect(endEv?.botMessage.turnMeta?.verdict).toBe("interrupted");
    expect(manager.getBotView(botB.id)?.runtime.activeTurns).toBe(0);
    unsubB();
  });

  it("DirectoryLeaseManager enforces strict per-resource FIFO order while allowing non-overlapping dirs immediately", async () => {
    const names: Record<string, string> = {
      botA: "占锁A",
      botB: "先来B",
      botC: "后来C",
      botD: "无关D",
    };
    const leases = new DirectoryLeaseManager({
      resolveBotName: (id) => names[id] ?? id,
      isShuttingDown: () => false,
    });

    const releaseA = await leases.acquire("botA", ["/repo"], ["botA"]);
    const order: string[] = [];
    const cBlockerHistory: string[][] = [];

    const bPromise = leases.acquire("botB", ["/repo"], ["botB"]).then((rel) => {
      order.push("botB");
      return rel;
    });
    const cPromise = leases
      .acquire("botC", ["/repo"], ["botC"], {
        onWaitingChange: (holders) => cBlockerHistory.push(holders),
      })
      .then((rel) => {
        order.push("botC");
        return rel;
      });

    // D targets a disjoint directory -> MUST acquire immediately without waiting for B/C
    const releaseD = await leases.acquire("botD", ["/other-repo"], ["botD"]);
    order.push("botD");
    releaseD();

    const snapWhileBlocked = leases.getSnapshot();
    expect(snapWhileBlocked.active.map((a) => a.holderBotId)).toEqual(["botA"]);
    expect(snapWhileBlocked.waiting.map((w) => w.botId)).toEqual(["botB", "botC"]);
    expect(snapWhileBlocked.waiting[0]?.blockedByBotIds).toEqual(["botA"]);
    expect(snapWhileBlocked.waiting[1]?.blockedByBotIds).toEqual(["botA", "botB"]);

    // Release A -> B MUST acquire strictly before C
    releaseA();
    const releaseB = await bPromise;
    expect(order).toEqual(["botD", "botB"]);
    expect(cBlockerHistory.some((h) => h.includes("先来B"))).toBe(true);

    // Release B -> C acquires
    releaseB();
    const releaseC = await cPromise;
    expect(order).toEqual(["botD", "botB", "botC"]);
    releaseC();

    const snapAfter = leases.getSnapshot();
    expect(snapAfter.active).toHaveLength(0);
    expect(snapAfter.waiting).toHaveLength(0);
  });

  it("exempts group and scout turns from shared directory write leases and exposes dirLeases in diagnostics", async () => {
    const hubDir = makeTempDir("hub-lease-exempt-");
    const sharedRepoDir = makeTempDir("hub-shared-repo-exempt-");
    const store = new BotStore(hubDir);
    const ws = store.createWorkspace({ name: "并发免锁测试", rootDir: sharedRepoDir });
    const botA = store.createBot({
      workspaceId: ws.id,
      name: "写代码Bot",
      tier: "worker",
      framework: "codex",
      frameworkConfig: { workingDir: sharedRepoDir },
    });
    const botB = store.createBot({
      workspaceId: ws.id,
      name: "群聊Bot",
      tier: "worker",
      framework: "codex",
      frameworkConfig: { workingDir: sharedRepoDir },
    });
    const botC = store.createBot({
      workspaceId: ws.id,
      name: "等待写Bot",
      tier: "worker",
      framework: "codex",
      frameworkConfig: { workingDir: sharedRepoDir },
    });

    const botAGate = createDeferred<PromptResult>();
    let botAEntered = false;
    const botBChannels: string[] = [];

    const manager = new BotRuntimeManager({
      store,
      streamCoalesceMs: 0,
      createAdapter: (bot) => {
        if (bot.id === botA.id) {
          return createControlledAdapter(async () => {
            botAEntered = true;
            return await botAGate.promise;
          });
        }
        if (bot.id === botB.id) {
          return createControlledAdapter(async (promptText) => {
            botBChannels.push(promptText);
            return { finalText: "并行完成" };
          });
        }
        return createControlledAdapter(async () => ({ finalText: "C完成" }));
      },
    });
    activeManagers.push(manager);

    // Bot A holds the shared directory write lease
    const botATurn = manager.dispatchPrompt(botA.id, "修改代码", "dashboard", "boss");
    await waitFor(() => botAEntered);

    // Bot C (dashboard write turn) waits on the lease -> visible in diagnostics.dirLeases
    const botCTurn = manager.dispatchPrompt(botC.id, "也要写代码", "dashboard", "boss");
    await waitFor(() => manager.getDiagnosticsSnapshot().dirLeases.waiting.length === 1);
    const diag = manager.getDiagnosticsSnapshot();
    expect(diag.dirLeases.active.some((l) => l.holderBotId === botA.id)).toBe(true);
    expect(diag.dirLeases.waiting[0]?.botId).toBe(botC.id);
    expect(diag.dirLeases.waiting[0]?.blockedByBotIds).toEqual([botA.id]);

    // Bot B runs BOTH group and scout turns while Bot A still holds the write lease -> must NOT block!
    const groupRes = await manager.dispatchPrompt(botB.id, "群里讨论方案", "group", "boss");
    expect(groupRes.finalText).toBe("并行完成");

    const scoutRes = await manager.dispatchPrompt(botB.id, "快筛结果汇总", "scout", "hub-scout");
    expect(scoutRes.finalText).toBe("并行完成");
    expect(botBChannels).toHaveLength(2);

    // Release Bot A -> Bot C finishes cleanly and diagnostics clears
    botAGate.resolve({ finalText: "A完成" });
    await Promise.all([botATurn, botCTurn]);
    const finalDiag = manager.getDiagnosticsSnapshot();
    expect(finalDiag.dirLeases.active).toHaveLength(0);
    expect(finalDiag.dirLeases.waiting).toHaveLength(0);
  });
});
