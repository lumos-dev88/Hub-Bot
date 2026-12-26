import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "bun";
import { startHttpServer } from "../http-server.js";
import { callToolForBot, listToolsForBot } from "../mcp/tool-groups.js";
import type { HubRestartRequest, HubRestartResponse } from "./hub-restart.js";
import { BotRuntimeManager } from "./manager.js";
import { BotStore } from "./store.js";
import type { BotRecord, WsBotSocketData } from "./types.js";

const tempDirs: string[] = [];
const activeManagers: BotRuntimeManager[] = [];
const activeServers: Array<Server<WsBotSocketData>> = [];

const savedEnv = {
  HUB_BOT_DIR: process.env.HUB_BOT_DIR,
  FORGE_HUB_DIR: process.env.FORGE_HUB_DIR,
  HUB_API_TOKEN: process.env.HUB_API_TOKEN,
};

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function restoreEnv(): void {
  if (savedEnv.HUB_BOT_DIR === undefined) delete process.env.HUB_BOT_DIR;
  else process.env.HUB_BOT_DIR = savedEnv.HUB_BOT_DIR;

  if (savedEnv.FORGE_HUB_DIR === undefined) delete process.env.FORGE_HUB_DIR;
  else process.env.FORGE_HUB_DIR = savedEnv.FORGE_HUB_DIR;

  if (savedEnv.HUB_API_TOKEN === undefined) delete process.env.HUB_API_TOKEN;
  else process.env.HUB_API_TOKEN = savedEnv.HUB_API_TOKEN;
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function createControllableAdapterFactory(opts?: {
  onSendPrompt?: (bot: BotRecord, promptText: string) => Promise<void> | void;
  statusByBotId?: Map<string, "running" | "stopped" | "error">;
}) {
  return (bot: BotRecord) => ({
    framework: "custom" as const,
    start: async () => {},
    stop: async () => {},
    interrupt: async () => {},
    health: () => ({
      ok: (opts?.statusByBotId?.get(bot.id) ?? "running") === "running",
      status: opts?.statusByBotId?.get(bot.id) ?? "running",
      sessionId: `sid-${bot.id}`,
    }),
    sendPrompt: async (req: { text: string }) => {
      if (opts?.onSendPrompt) {
        await opts.onSendPrompt(bot, req.text);
      }
      return { finalText: "ok", stopReason: "end_turn" as const };
    },
  });
}

afterEach(async () => {
  while (activeServers.length > 0) {
    try {
      activeServers.pop()!.stop(true);
    } catch {
      // ignore
    }
  }
  while (activeManagers.length > 0) {
    await activeManagers.pop()!.stopAll().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  restoreEnv();
});

describe("HUB-44 — Multi-L1 Coordinated Safe Restart Gate & Active-Turn Drain Receipt", () => {
  it("Scenario 1: single online L1 + idle workspace passes through immediately with zero friction (and rejects confirm:false/empty reason without sending mail)", async () => {
    const hubDir = makeTempDir("hub44-s1-");
    const store = new BotStore(hubDir);
    const leader = store.createBot({ name: "研发L1", framework: "custom", tier: "leader", enabled: true });
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      crashRecoveryDelayMs: -1,
      createAdapter: createControllableAdapterFactory(),
    });
    activeManagers.push(manager);
    await manager.startBot(leader.id);

    const execCalls: HubRestartRequest[] = [];
    const ctx = {
      botId: leader.id,
      manager,
      isHubLocked: () => false,
      restartHandler: (req: HubRestartRequest): HubRestartResponse => {
        execCalls.push(req);
        return { accepted: true, jobId: "rst-direct-1", message: "已受理直通重启 (rst-direct-1)" };
      },
    };

    // Dry-run / missing params must be rejected immediately without creating any request
    const badConfirm = await callToolForBot(ctx, "restart_hub", { confirm: false, reason: "test" });
    expect(badConfirm?.isError).toBe(true);
    const badReason = await callToolForBot(ctx, "restart_hub", { confirm: true, reason: "   " });
    expect(badReason?.isError).toBe(true);
    expect(execCalls).toHaveLength(0);
    expect(manager.restartCoordinator.listRequests()).toHaveLength(0);

    // Valid single-L1 idle restart -> zero-friction pass-through
    const ok = await callToolForBot(ctx, "restart_hub", {
      confirm: true,
      reason: "单 L1 空闲上线",
      sync: true,
    });
    expect(ok?.isError).toBeUndefined();
    expect(ok?.content[0]?.text).toContain("已受理直通重启");
    expect(execCalls).toHaveLength(1);
    expect(execCalls[0]?.sync).toBe(true);
    expect(manager.restartCoordinator.listRequests()).toHaveLength(0);
  });

  it("Scenario 2: active busy bot blocks restart, sends system:restart-coordinator wakeup receipt on drain, and retry with requestId executes", async () => {
    const hubDir = makeTempDir("hub44-s2-");
    const store = new BotStore(hubDir);
    const leader = store.createBot({ name: "研发L1", framework: "custom", tier: "leader", enabled: true });
    const worker = store.createBot({
      name: "后端员工",
      framework: "custom",
      tier: "worker",
      reportsTo: leader.id,
      enabled: true,
    });

    let releaseWorker!: () => void;
    let workerRunning = false;
    const workerGate = new Promise<void>((resolve) => {
      releaseWorker = resolve;
    });
    const leaderWokenPrompts: string[] = [];

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      createAdapter: createControllableAdapterFactory({
        onSendPrompt: async (bot, text) => {
          if (bot.id === worker.id) {
            workerRunning = true;
            await workerGate;
          } else if (bot.id === leader.id) {
            leaderWokenPrompts.push(text);
          }
        },
      }),
    });
    activeManagers.push(manager);
    await manager.startBot(leader.id);

    const turnPromise = manager.dispatchPrompt(worker.id, "构建中", "dashboard", "boss", undefined, undefined, {
      statusLabel: "正在执行编译测试",
    });
    await waitFor(() => workerRunning);

    let execCount = 0;
    const ctx = {
      botId: leader.id,
      manager,
      isHubLocked: () => false,
      restartHandler: (): HubRestartResponse => {
        execCount++;
        return { accepted: true, jobId: "rst-drain-1", message: "排空后重启受理成功" };
      },
    };

    const res1 = await callToolForBot(ctx, "restart_hub", { confirm: true, reason: "上线 HUB-44" });
    expect(res1?.isError).toBeUndefined();
    expect(res1?.content[0]?.text).toContain("后端员工");
    expect(execCount).toBe(0);

    const reqId = manager.restartCoordinator.listRequests()[0]!.id;

    // Idempotent duplicate call without requestId reuses same requestId
    const resDup = await callToolForBot(ctx, "restart_hub", { confirm: true, reason: "上线 HUB-44" });
    expect(resDup?.isError).toBeUndefined();
    expect(resDup?.content[0]?.text).toContain(reqId);
    expect(manager.restartCoordinator.listRequests()).toHaveLength(1);

    // Finish worker turn -> automatic system:restart-coordinator wakeup receipt!
    releaseWorker();
    await turnPromise;

    await waitFor(() => leaderWokenPrompts.some((p) => p.includes(reqId) && p.includes("全部在跑任务已排空")));
    const receipt = store
      .listMailboxMessages(leader.id, { status: "all" })
      .find((m) => m.fromBotId === "system:restart-coordinator");
    expect(receipt?.fromBotName).toBe("系统重启协调器");
    expect(receipt?.subject).toContain(`[重启就绪 ${reqId}]`);

    // Diagnostics exposes restartRequests
    expect(manager.getDiagnosticsSnapshot().restartRequests[0]?.status).toBe("ready");

    // Re-invoke with requestId -> executes!
    const res2 = await callToolForBot(ctx, "restart_hub", {
      confirm: true,
      reason: "上线 HUB-44",
      requestId: reqId,
    });
    expect(res2?.isError).toBeUndefined();
    expect(res2?.content[0]?.text).toContain("排空后重启受理成功");
    expect(execCount).toBe(1);
    expect(manager.restartCoordinator.listRequests()[0]?.status).toBe("executed");
  });

  it("Scenario 3: dual online L1 coordination sends wakeup approval mail, approve wakes requester, and retry with requestId executes", async () => {
    const hubDir = makeTempDir("hub44-s3-");
    const store = new BotStore(hubDir);
    const leaderA = store.createBot({ name: "研发架构师", framework: "custom", tier: "leader", enabled: true });
    const leaderB = store.createBot({ name: "测试总监", framework: "custom", tier: "leader", enabled: true });

    const promptsByBot = new Map<string, string[]>();
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      createAdapter: createControllableAdapterFactory({
        onSendPrompt: (bot, text) => {
          const list = promptsByBot.get(bot.id) ?? [];
          list.push(text);
          promptsByBot.set(bot.id, list);
        },
      }),
    });
    activeManagers.push(manager);
    await manager.startBot(leaderA.id);
    await manager.startBot(leaderB.id);

    let execCount = 0;
    const mkCtx = (botId: string) => ({
      botId,
      manager,
      isHubLocked: () => false,
      restartHandler: (): HubRestartResponse => {
        execCount++;
        return { accepted: true, jobId: "rst-dual-l1", message: "双 L1 同意后重启受理" };
      },
    });

    const reqRes = await callToolForBot(mkCtx(leaderA.id), "restart_hub", {
      confirm: true,
      reason: "升级服务端核心",
    });
    expect(reqRes?.isError).toBeUndefined();
    expect(reqRes?.content[0]?.text).toContain("测试总监");
    expect(execCount).toBe(0);

    const req = manager.restartCoordinator.listRequests()[0]!;
    expect(req.requiredApproverBotIds).toEqual([leaderB.id]);

    // Peer L1 received wakeup approval mail
    await waitFor(() => (promptsByBot.get(leaderB.id)?.length ?? 0) > 0);
    expect(promptsByBot.get(leaderB.id)![0]).toContain("respond_restart_request");
    expect(promptsByBot.get(leaderB.id)![0]).toContain(req.id);

    // Duplicate restart_hub call by leaderA must NOT re-spam leaderB
    const mailCountBefore = store.listMailboxMessages(leaderB.id, { status: "all" }).length;
    await callToolForBot(mkCtx(leaderA.id), "restart_hub", {
      confirm: true,
      reason: "升级服务端核心",
    });
    expect(store.listMailboxMessages(leaderB.id, { status: "all" }).length).toBe(mailCountBefore);

    // Peer L1 approves via respond_restart_request
    const approveRes = await callToolForBot(mkCtx(leaderB.id), "respond_restart_request", {
      requestId: req.id,
      decision: "approve",
      reason: "测试部门已收尾，同意重启",
    });
    expect(approveRes?.isError).toBeUndefined();

    // Requester wakes up with ready receipt
    await waitFor(() =>
      (promptsByBot.get(leaderA.id) ?? []).some((p) => p.includes(`[重启就绪 ${req.id}]`)),
    );

    // Non-requester cannot execute with leaderA's requestId
    const hijack = await callToolForBot(mkCtx(leaderB.id), "restart_hub", {
      confirm: true,
      reason: "越权执行",
      requestId: req.id,
    });
    expect(hijack?.isError).toBe(true);
    expect(hijack?.content[0]?.text).toContain("403 FORBIDDEN");

    // Requester re-invokes with requestId -> executes!
    const execRes = await callToolForBot(mkCtx(leaderA.id), "restart_hub", {
      confirm: true,
      reason: "升级服务端核心",
      requestId: req.id,
    });
    expect(execRes?.isError).toBeUndefined();
    expect(execRes?.content[0]?.text).toContain("双 L1 同意后重启受理");
    expect(execCount).toBe(1);
  });

  it("Scenario 4: dual-gate stacking (dual L1 + busy worker) works in approve-then-drain order", async () => {
    const hubDir = makeTempDir("hub44-s4-");
    const store = new BotStore(hubDir);
    const leaderA = store.createBot({ name: "研发L1", framework: "custom", tier: "leader", enabled: true });
    const leaderB = store.createBot({ name: "测试L1", framework: "custom", tier: "leader", enabled: true });
    const worker = store.createBot({
      name: "回归测试员",
      framework: "custom",
      tier: "worker",
      reportsTo: leaderB.id,
      enabled: true,
    });

    let releaseWorker!: () => void;
    let workerStarted = false;
    const workerGate = new Promise<void>((resolve) => {
      releaseWorker = resolve;
    });

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      createAdapter: createControllableAdapterFactory({
        onSendPrompt: async (bot) => {
          if (bot.id === worker.id) {
            workerStarted = true;
            await workerGate;
          }
        },
      }),
    });
    activeManagers.push(manager);
    await manager.startBot(leaderA.id);
    await manager.startBot(leaderB.id);

    const turnPromise = manager.dispatchPrompt(worker.id, "跑回归用例", "dashboard", "boss");
    await waitFor(() => workerStarted);

    let execCount = 0;
    const mkCtx = (botId: string) => ({
      botId,
      manager,
      isHubLocked: () => false,
      restartHandler: (): HubRestartResponse => {
        execCount++;
        return { accepted: true, jobId: "rst-stack", message: "双门禁排空后重启受理" };
      },
    });

    await callToolForBot(mkCtx(leaderA.id), "restart_hub", { confirm: true, reason: "双门禁叠加测试" });
    const req = manager.restartCoordinator.listRequests()[0]!;
    expect(req.requiredApproverBotIds).toEqual([leaderB.id]);
    expect(req.waitingBusyBots).toHaveLength(1);

    // Peer L1 approves while worker is STILL busy -> stays pending (not ready yet), notifies leaderA
    const approveRes = await callToolForBot(mkCtx(leaderB.id), "respond_restart_request", {
      requestId: req.id,
      decision: "approve",
    });
    expect(approveRes?.isError).toBeUndefined();
    expect(manager.restartCoordinator.listRequests()[0]?.status).toBe("pending");
    expect(
      store
        .listMailboxMessages(leaderA.id, { status: "all" })
        .some((m) => m.subject.includes(`[重启审批通过 ${req.id}]`)),
    ).toBe(true);

    // Trying to execute now with requestId still blocks (worker still busy)
    const premature = await callToolForBot(mkCtx(leaderA.id), "restart_hub", {
      confirm: true,
      reason: "双门禁叠加测试",
      requestId: req.id,
    });
    expect(premature?.isError).toBeUndefined();
    expect(execCount).toBe(0);

    // Worker finishes -> drain receipt fires with "重启就绪" -> re-call succeeds!
    releaseWorker();
    await turnPromise;

    await waitFor(() => manager.restartCoordinator.listRequests()[0]?.status === "ready");
    expect(
      store
        .listMailboxMessages(leaderA.id, { status: "all" })
        .some((m) => m.fromBotId === "system:restart-coordinator" && m.subject.includes(`[重启就绪 ${req.id}]`)),
    ).toBe(true);

    const finalRes = await callToolForBot(mkCtx(leaderA.id), "restart_hub", {
      confirm: true,
      reason: "双门禁叠加测试",
      requestId: req.id,
    });
    expect(finalRes?.isError).toBeUndefined();
    expect(execCount).toBe(1);
  });

  it("Scenario 5: peer L1 reject notifies requester via wakeup mail and permanently blocks retrying that requestId", async () => {
    const hubDir = makeTempDir("hub44-s5-");
    const store = new BotStore(hubDir);
    const leaderA = store.createBot({ name: "研发L1", framework: "custom", tier: "leader", enabled: true });
    const leaderB = store.createBot({ name: "数据L1", framework: "custom", tier: "leader", enabled: true });

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      crashRecoveryDelayMs: -1,
      createAdapter: createControllableAdapterFactory(),
    });
    activeManagers.push(manager);
    await manager.startBot(leaderA.id);
    await manager.startBot(leaderB.id);

    let execCount = 0;
    const mkCtx = (botId: string) => ({
      botId,
      manager,
      isHubLocked: () => false,
      restartHandler: (): HubRestartResponse => {
        execCount++;
        return { accepted: true, jobId: "should-not-run", message: "unexpected" };
      },
    });

    await callToolForBot(mkCtx(leaderA.id), "restart_hub", { confirm: true, reason: "临时重启" });
    const reqId = manager.restartCoordinator.listRequests()[0]!.id;

    const rejectRes = await callToolForBot(mkCtx(leaderB.id), "respond_restart_request", {
      requestId: reqId,
      decision: "reject",
      reason: "正在跑数据迁移脚本，10 分钟后再重启",
    });
    expect(rejectRes?.isError).toBeUndefined();
    expect(manager.restartCoordinator.listRequests()[0]?.status).toBe("rejected");

    const rejectMail = store
      .listMailboxMessages(leaderA.id, { status: "all" })
      .find((m) => m.subject.includes(`[重启申请已拒绝 ${reqId}]`));
    expect(rejectMail?.body).toContain("正在跑数据迁移脚本");

    // Re-calling restart_hub with rejected requestId returns isError: true
    const retryRes = await callToolForBot(mkCtx(leaderA.id), "restart_hub", {
      confirm: true,
      reason: "临时重启",
      requestId: reqId,
    });
    expect(retryRes?.isError).toBe(true);
    expect(retryRes?.content[0]?.text).toContain("拒绝");
    expect(execCount).toBe(0);
  });

  it("Scenario 6: TOCTOU race — new busy bot starts after initial drain; re-call blocks again, resets drainNotified, and fires a second drain receipt when settled", async () => {
    const hubDir = makeTempDir("hub44-s6-");
    const store = new BotStore(hubDir);
    const leader = store.createBot({ name: "研发L1", framework: "custom", tier: "leader", enabled: true });
    const worker1 = store.createBot({ name: "员工1", framework: "custom", tier: "worker", enabled: true });
    const worker2 = store.createBot({ name: "员工2", framework: "custom", tier: "worker", enabled: true });

    let releaseW1!: () => void;
    let releaseW2!: () => void;
    let w1Started = false;
    let w2Started = false;
    const w1Gate = new Promise<void>((r) => {
      releaseW1 = r;
    });
    const w2Gate = new Promise<void>((r) => {
      releaseW2 = r;
    });

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      createAdapter: createControllableAdapterFactory({
        onSendPrompt: async (bot) => {
          if (bot.id === worker1.id) {
            w1Started = true;
            await w1Gate;
          } else if (bot.id === worker2.id) {
            w2Started = true;
            await w2Gate;
          }
        },
      }),
    });
    activeManagers.push(manager);
    await manager.startBot(leader.id);

    const turn1 = manager.dispatchPrompt(worker1.id, "任务1", "dashboard", "boss");
    await waitFor(() => w1Started);

    let execCount = 0;
    const ctx = {
      botId: leader.id,
      manager,
      isHubLocked: () => false,
      restartHandler: (): HubRestartResponse => {
        execCount++;
        return { accepted: true, jobId: "rst-toctou", message: "二次排空后重启受理" };
      },
    };

    await callToolForBot(ctx, "restart_hub", { confirm: true, reason: "TOCTOU 校验" });
    const reqId = manager.restartCoordinator.listRequests()[0]!.id;

    // First worker drains -> 1st receipt sent, status becomes ready
    releaseW1();
    await turn1;
    await waitFor(() => manager.restartCoordinator.listRequests()[0]?.status === "ready");
    const receiptsAfterFirst = store
      .listMailboxMessages(leader.id, { status: "all" })
      .filter((m) => m.fromBotId === "system:restart-coordinator");
    expect(receiptsAfterFirst).toHaveLength(1);

    // BEFORE leader re-calls restart_hub, worker2 starts a brand-new turn!
    const turn2 = manager.dispatchPrompt(worker2.id, "突发任务2", "dashboard", "boss");
    await waitFor(() => w2Started);

    // Leader re-calls with requestId -> TOCTOU catches worker2, re-blocks, resets drainNotified=false!
    const toctouBlocked = await callToolForBot(ctx, "restart_hub", {
      confirm: true,
      reason: "TOCTOU 校验",
      requestId: reqId,
    });
    expect(toctouBlocked?.isError).toBeUndefined();
    expect(toctouBlocked?.content[0]?.text).toContain("员工2");
    expect(execCount).toBe(0);
    expect(manager.restartCoordinator.listRequests()[0]?.drainNotified).toBe(false);
    expect(manager.restartCoordinator.listRequests()[0]?.status).toBe("pending");

    // Worker2 finishes -> SECOND drain receipt fires!
    releaseW2();
    await turn2;
    await waitFor(
      () =>
        store
          .listMailboxMessages(leader.id, { status: "all" })
          .filter((m) => m.fromBotId === "system:restart-coordinator").length === 2,
    );

    // Final re-call succeeds!
    const finalRes = await callToolForBot(ctx, "restart_hub", {
      confirm: true,
      reason: "TOCTOU 校验",
      requestId: reqId,
    });
    expect(finalRes?.isError).toBeUndefined();
    expect(execCount).toBe(1);
  });

  it("Scenario 7: anti-deadlock & RBAC — disabled/stopped/crashed/edge L1 excluded, mid-wait offline peer auto-waived, and respond_restart_request strictly local-leader only", async () => {
    const hubDir = makeTempDir("hub44-s7-");
    const store = new BotStore(hubDir);
    const leaderMain = store.createBot({ name: "主L1", framework: "custom", tier: "leader", enabled: true });
    const leaderOnline = store.createBot({ name: "在线L1", framework: "custom", tier: "leader", enabled: true });
    const leaderDisabled = store.createBot({ name: "停用L1", framework: "custom", tier: "leader", enabled: false });
    const leaderStopped = store.createBot({ name: "未启动L1", framework: "custom", tier: "leader", enabled: true });
    const leaderCrashed = store.createBot({ name: "崩溃L1", framework: "custom", tier: "leader", enabled: true });
    const leaderEdge = store.createBot({
      name: "边缘L1",
      framework: "custom",
      tier: "leader",
      enabled: true,
      executionHost: { kind: "edge", nodeId: "pair-1", remoteBotId: "edge-l1" },
    });
    const leadBot = store.createBot({ name: "负责人L2", framework: "custom", tier: "lead", reportsTo: leaderMain.id, enabled: true });
    const workerBot = store.createBot({ name: "员工L3", framework: "custom", tier: "worker", reportsTo: leadBot.id, enabled: true });

    const statusMap = new Map<string, "running" | "stopped" | "error">([
      [leaderMain.id, "running"],
      [leaderOnline.id, "running"],
      [leaderCrashed.id, "error"],
    ]);

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      crashRecoveryDelayMs: -1,
      createAdapter: createControllableAdapterFactory({ statusByBotId: statusMap }),
    });
    activeManagers.push(manager);
    await manager.startBot(leaderMain.id);
    await manager.startBot(leaderOnline.id);
    await manager.startBot(leaderCrashed.id);
    // Note: leaderStopped is intentionally never started!

    // Only leaderOnline is counted as an online peer leader!
    const peers = manager.listOnlinePeerLeaders(leaderMain.workspaceId, leaderMain.id);
    expect(peers.map((p) => p.id)).toEqual([leaderOnline.id]);
    expect(manager.isPeerLeaderOnline(leaderDisabled.id)).toBe(false);
    expect(manager.isPeerLeaderOnline(leaderStopped.id)).toBe(false);
    expect(manager.isPeerLeaderOnline(leaderCrashed.id)).toBe(false);
    expect(manager.isPeerLeaderOnline(leaderEdge.id)).toBe(false);

    const mkCtx = (botId: string) => ({
      botId,
      manager,
      isHubLocked: () => false,
      restartHandler: (): HubRestartResponse => ({
        accepted: true,
        jobId: "rst-waived",
        message: "对端离线自动豁免后重启受理",
      }),
    });

    // MCP tool visibility: respond_restart_request ONLY exposed to local leader
    expect(listToolsForBot(mkCtx(leaderMain.id)).map((t) => t.name)).toContain("respond_restart_request");
    expect(listToolsForBot(mkCtx(leadBot.id)).map((t) => t.name)).not.toContain("respond_restart_request");
    expect(listToolsForBot(mkCtx(workerBot.id)).map((t) => t.name)).not.toContain("respond_restart_request");
    expect(listToolsForBot(mkCtx(leaderEdge.id)).map((t) => t.name)).not.toContain("respond_restart_request");

    // Initiate request -> requires only leaderOnline
    await callToolForBot(mkCtx(leaderMain.id), "restart_hub", { confirm: true, reason: "防死锁验证" });
    const reqId = manager.restartCoordinator.listRequests()[0]!.id;

    // Non-L1 & edge L1 calling respond_restart_request -> 403 FORBIDDEN
    for (const unauthorizedId of [leadBot.id, workerBot.id, leaderEdge.id]) {
      const denied = await callToolForBot(mkCtx(unauthorizedId), "respond_restart_request", {
        requestId: reqId,
        decision: "approve",
      });
      expect(denied?.isError).toBe(true);
      expect(denied?.content[0]?.text).toContain("403 FORBIDDEN");
    }

    // Mid-wait: leaderOnline stops/goes offline -> re-calling restart_hub auto-waives it without deadlock!
    await manager.stopBot(leaderOnline.id);
    expect(manager.isPeerLeaderOnline(leaderOnline.id)).toBe(false);

    const waivedRes = await callToolForBot(mkCtx(leaderMain.id), "restart_hub", {
      confirm: true,
      reason: "防死锁验证",
      requestId: reqId,
    });
    expect(waivedRes?.isError).toBeUndefined();
    expect(waivedRes?.content[0]?.text).toContain("对端离线自动豁免后重启受理");
  });

  it("Scenario 8: L0 HTTP fallback endpoints list, cancel, and emergency-bypass dual L1 + busy bot gates (while respecting 423 HUB_LOCKED)", async () => {
    const hubDir = makeTempDir("hub44-s8-");
    process.env.HUB_BOT_DIR = hubDir;
    process.env.HUB_API_TOKEN = "test-hub44-token";

    const store = new BotStore(hubDir);
    const leaderA = store.createBot({ name: "研发L1", framework: "custom", tier: "leader", enabled: true });
    const leaderB = store.createBot({ name: "测试L1", framework: "custom", tier: "leader", enabled: true });
    const worker = store.createBot({ name: "忙碌员工", framework: "custom", tier: "worker", enabled: true });

    let releaseWorker!: () => void;
    let workerStarted = false;
    const workerGate = new Promise<void>((r) => {
      releaseWorker = r;
    });

    let locked = false;
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => locked,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      createAdapter: createControllableAdapterFactory({
        onSendPrompt: async (bot) => {
          if (bot.id === worker.id) {
            workerStarted = true;
            await workerGate;
          }
        },
      }),
    });
    activeManagers.push(manager);
    await manager.startBot(leaderA.id);
    await manager.startBot(leaderB.id);

    const emergencyCalls: HubRestartRequest[] = [];
    const server = startHttpServer(
      { host: "127.0.0.1", port: 0 },
      manager,
      {
        restartHandler: (req): HubRestartResponse => {
          emergencyCalls.push(req);
          return { accepted: true, jobId: "rst-l0-bypass", message: "L0 紧急直通重启已受理" };
        },
      },
    );
    activeServers.push(server);
    const baseUrl = `http://127.0.0.1:${server.port}`;
    const authHeaders = {
      Authorization: "Bearer test-hub44-token",
      "Content-Type": "application/json",
    };

    const busyTurn = manager.dispatchPrompt(worker.id, "长任务", "dashboard", "boss");
    await waitFor(() => workerStarted);

    // Create a pending request blocked by BOTH leaderB and busy worker
    await callToolForBot(
      {
        botId: leaderA.id,
        manager,
        isHubLocked: () => locked,
        restartHandler: () => ({ accepted: true, message: "noop" }),
      },
      "restart_hub",
      { confirm: true, reason: "待 L0 接管测试" },
    );
    const req1Id = manager.restartCoordinator.listRequests()[0]!.id;

    // 1. GET /api/system/restart-requests
    const listRes = await fetch(`${baseUrl}/api/system/restart-requests`, { headers: authHeaders });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      ok: boolean;
      data: { requests: Array<{ id: string; status: string }> };
    };
    expect(listJson.ok).toBe(true);
    expect(listJson.data.requests).toHaveLength(1);
    expect(listJson.data.requests[0]).toMatchObject({ id: req1Id, status: "pending" });

    // 2. POST /api/system/restart-requests/:id/cancel
    const cancelRes = await fetch(`${baseUrl}/api/system/restart-requests/${req1Id}/cancel`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ reason: "老板手动取消" }),
    });
    expect(cancelRes.status).toBe(200);
    const cancelJson = (await cancelRes.json()) as {
      ok: boolean;
      data: { request: { id: string; status: string } };
    };
    expect(cancelJson.data.request.status).toBe("cancelled");

    // Re-create a fresh pending request before testing L0 emergency bypass
    await callToolForBot(
      {
        botId: leaderA.id,
        manager,
        isHubLocked: () => locked,
        restartHandler: () => ({ accepted: true, message: "noop" }),
      },
      "restart_hub",
      { confirm: true, reason: "二次挂起测试" },
    );
    const req2Id = manager.restartCoordinator.listRequests().find((r) => r.status === "pending")!.id;

    // 3. Locked state -> POST /api/system/restart returns 423 HUB_LOCKED
    locked = true;
    const lockedRes = await fetch(`${baseUrl}/api/system/restart`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ confirm: true, reason: "锁定时尝试" }),
    });
    expect(lockedRes.status).toBe(423);
    expect(emergencyCalls).toHaveLength(0);
    locked = false;

    // 4. Unlocked -> POST /api/system/restart bypasses BOTH peer L1 and busy worker, and cancels pending requests!
    const bypassRes = await fetch(`${baseUrl}/api/system/restart`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ confirm: true, reason: "L0 老板紧急直通重启", sync: true }),
    });
    expect(bypassRes.status).toBe(200);
    const bypassJson = (await bypassRes.json()) as {
      ok: boolean;
      data: { accepted: boolean; jobId: string; cancelledPendingCount: number };
    };
    expect(bypassJson.ok).toBe(true);
    expect(bypassJson.data.accepted).toBe(true);
    expect(bypassJson.data.jobId).toBe("rst-l0-bypass");
    expect(bypassJson.data.cancelledPendingCount).toBe(1);
    expect(emergencyCalls).toHaveLength(1);
    expect(manager.restartCoordinator.listRequests().find((r) => r.id === req2Id)?.status).toBe("cancelled");

    releaseWorker();
    await busyTurn;
  });

  it("Scenario 9: omitting requestId after unanimous peer L1 approval & drain seamlessly executes ready request and preserves original sync=true", async () => {
    const hubDir = makeTempDir("hub44-s9-");
    const store = new BotStore(hubDir);
    const leaderA = store.createBot({ name: "研发L1", framework: "custom", tier: "leader", enabled: true });
    const leaderB = store.createBot({ name: "平台L1", framework: "custom", tier: "leader", enabled: true });

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      crashRecoveryDelayMs: -1,
      createAdapter: createControllableAdapterFactory(),
    });
    activeManagers.push(manager);
    await manager.startBot(leaderA.id);
    await manager.startBot(leaderB.id);

    const executed: HubRestartRequest[] = [];
    const mkCtx = (botId: string) => ({
      botId,
      manager,
      isHubLocked: () => false,
      restartHandler: (req: HubRestartRequest): HubRestartResponse => {
        executed.push(req);
        return { accepted: true, jobId: "rst-omit-reqid", message: "复用已就绪请求执行成功" };
      },
    });

    // Initial request with sync: true
    const initRes = await callToolForBot(mkCtx(leaderA.id), "restart_hub", {
      confirm: true,
      reason: "发布新版本",
      sync: true,
    });
    expect(initRes?.isError).toBeUndefined();
    expect(executed).toHaveLength(0);

    const reqId = manager.restartCoordinator.listRequests()[0]!.id;

    // Peer L1 approves -> wait for peer L1's wakeup turn to drain cleanly -> request is ready
    const approveRes = await callToolForBot(mkCtx(leaderB.id), "respond_restart_request", {
      requestId: reqId,
      decision: "approve",
    });
    expect(approveRes?.isError).toBeUndefined();
    await waitFor(
      () =>
        !manager.hasActiveTurn(leaderB.id) &&
        manager.restartCoordinator.listRequests()[0]?.status === "ready",
    );
    expect(manager.restartCoordinator.listRequests()[0]?.status).toBe("ready");

    // LeaderA re-calls restart_hub WITHOUT requestId and WITHOUT repeating sync -> executes seamlessly & preserves sync=true!
    const execRes = await callToolForBot(mkCtx(leaderA.id), "restart_hub", {
      confirm: true,
      reason: "发布新版本",
    });
    expect(execRes?.isError).toBeUndefined();
    expect(execRes?.content[0]?.text).toContain("复用已就绪请求执行成功");
    expect(executed).toHaveLength(1);
    expect(executed[0]?.sync).toBe(true);
    expect(manager.restartCoordinator.listRequests()[0]?.status).toBe("executed");
  });
});
