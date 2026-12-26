import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AppError } from "../core/http.js";
import { startHttpServer } from "../http-server.js";
import { callToolForBot } from "../mcp/tool-groups.js";
import type { HubRestartResponse } from "./hub-restart.js";
import { BotRuntimeManager } from "./manager.js";
import { ScoutRunner, ScoutUpstreamHttpError, type ScoutFetchLike } from "./scout-runner.js";
import { ScoutService } from "./scout.js";
import { BotStore } from "./store.js";
import type { BotAgentAdapter } from "./types.js";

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

function makeChatResponse(message: Record<string, unknown>, promptTokens = 100, completionTokens = 20): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message }],
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

describe("HUB-21 — Scout soft-convergence, tool-less max-steps synthesis & 400/403 circuit breaker", () => {
  it("injects step 13 & step 15 budget reminders and synthesizes final text without tools when hitting maxSteps", async () => {
    const repoDir = makeTempDir("hub-h21-scout-soft-");
    fs.writeFileSync(path.join(repoDir, "alpha.ts"), "export const answer = 42;\n", "utf-8");

    const capturedBodies: Array<Record<string, unknown>> = [];
    let callIdx = 0;

    const fetchImpl: ScoutFetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      capturedBodies.push(body);
      callIdx++;

      if (callIdx <= 16) {
        return makeChatResponse({
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: `tc-${callIdx}`,
              type: "function",
              function: {
                name: "read_slice",
                arguments: JSON.stringify({ path: "alpha.ts", start_line: 1, end_line: callIdx }),
              },
            },
          ],
        });
      }

      // 17th call: tool-less fallback synthesis
      return makeChatResponse({
        role: "assistant",
        content: "已核实结论：alpha.ts:L1 导出 answer = 42；其余文件未读完。",
      });
    };

    const runner = new ScoutRunner({ fetchImpl, disableRg: true });
    const res = await runner.runTask({
      prompt: "检查 alpha.ts",
      provider: {
        name: "local-mock",
        baseUrl: "http://127.0.0.1:9999/v1",
        defaultModel: "fast-model",
        models: [{ id: "fast-model" }],
        localOnly: true,
      },
      modelId: "fast-model",
      laneId: "lane-soft-1",
      allowedRoots: [repoDir],
      maxSteps: 16,
    });

    expect(res.stoppedReason).toBe("max_steps_synthesized");
    expect(res.steps).toBe(16);
    expect(res.summary).toContain("alpha.ts:L1");
    expect(capturedBodies.length).toBe(17);

    // Step 14 request (index 13) carries step 13's tool output with [系统预算提醒]
    const req14Messages = capturedBodies[13]!.messages as Array<{ role: string; content: string }>;
    const lastTool13 = [...req14Messages].reverse().find((m) => m.role === "tool");
    expect(lastTool13?.content).toContain("[系统预算提醒]");
    expect(lastTool13?.content).toContain("13/16");

    // Step 16 request (index 15) carries step 15's tool output with [系统最终轮提醒]
    const req16Messages = capturedBodies[15]!.messages as Array<{ role: string; content: string }>;
    const lastTool15 = [...req16Messages].reverse().find((m) => m.role === "tool");
    expect(lastTool15?.content).toContain("[系统最终轮提醒]");
    expect(lastTool15?.content).toContain("15/16");

    // 17th synthesis request MUST omit `tools` and `tool_choice`, and include forced-summary user prompt
    const synthReq = capturedBodies[16]!;
    expect(synthReq.tools).toBeUndefined();
    expect(synthReq.tool_choice).toBeUndefined();
    const synthMessages = synthReq.messages as Array<{ role: string; content: string }>;
    expect(synthMessages[synthMessages.length - 1]?.role).toBe("user");
    expect(synthMessages[synthMessages.length - 1]?.content).toContain("严禁继续调用工具");
  });

  it("falls back to stoppedReason='max_steps' when tool-less synthesis fails or returns empty text", async () => {
    const repoDir = makeTempDir("hub-h21-scout-maxsteps-fallback-");
    fs.writeFileSync(path.join(repoDir, "beta.ts"), "export const beta = true;\n", "utf-8");

    let calls = 0;
    const fetchImpl: ScoutFetchLike = async () => {
      calls++;
      if (calls <= 3) {
        return makeChatResponse({
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: `tc-${calls}`,
              type: "function",
              function: {
                name: "read_slice",
                arguments: JSON.stringify({ path: "beta.ts", start_line: 1, end_line: calls }),
              },
            },
          ],
        });
      }
      return new Response("upstream synthesis error", { status: 500 });
    };

    const runner = new ScoutRunner({ fetchImpl, retryBaseDelayMs: 1, disableRg: true });
    const res = await runner.runTask({
      prompt: "检查 beta.ts",
      provider: {
        name: "local-mock",
        baseUrl: "http://127.0.0.1:9999/v1",
        defaultModel: "fast-model",
        models: [{ id: "fast-model" }],
        localOnly: true,
      },
      modelId: "fast-model",
      laneId: "lane-fallback-1",
      allowedRoots: [repoDir],
      maxSteps: 3,
    });

    expect(res.stoppedReason).toBe("max_steps");
    expect(res.summary).toContain("[步数上限]");
  });

  it("throws structured ScoutUpstreamHttpError on non-2xx and trips 400/403 per-(provider, model) circuit with healthy fallback and recovery", async () => {
    const hubDir = makeTempDir("hub-h21-scout-cb-hub-");
    const repoDir = makeTempDir("hub-h21-scout-cb-repo-");
    fs.writeFileSync(path.join(repoDir, "index.ts"), "export const ok = 1;\n", "utf-8");

    let fakeNow = 1_700_000_000_000;
    const modelBehaviors = new Map<string, "ok" | 400 | 403>([
      ["p1::m1", 403],
      ["p1::m2", 400],
      ["p2::m3", "ok"],
      ["pRemote::mRemote", "ok"],
    ]);
    const invokedTargets: string[] = [];

    const fetchImpl: ScoutFetchLike = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
      const model = body.model ?? "";
      const provider = url.includes("127.0.0.1:10001")
        ? "p1"
        : url.includes("127.0.0.1:10002")
          ? "p2"
          : "pRemote";
      const key = `${provider}::${model}`;
      invokedTargets.push(key);

      const behavior = modelBehaviors.get(key) ?? "ok";
      if (behavior === 403) {
        return new Response("quota exceeded for sk-secret-1234567890", { status: 403 });
      }
      if (behavior === 400) {
        return new Response("invalid model parameters", { status: 400 });
      }
      return makeChatResponse({ role: "assistant", content: `ok from ${key}` });
    };

    const scout = new ScoutService({
      hubDir,
      fetchImpl,
      retryBaseDelayMs: 1,
      circuitCooldownMs: 60_000,
      now: () => fakeNow,
      isLocked: () => false,
    });

    try {
      // Direct ScoutRunner throws ScoutUpstreamHttpError on 403
      await expect(
        scout.runner.runTask({
          prompt: "probe",
          provider: {
            name: "p1",
            baseUrl: "http://127.0.0.1:10001/v1",
            defaultModel: "m1",
            models: [{ id: "m1" }],
            localOnly: true,
          },
          modelId: "m1",
          laneId: "l0",
          allowedRoots: [repoDir],
        }),
      ).rejects.toBeInstanceOf(ScoutUpstreamHttpError);

      scout.saveConfig({
        enabled: true,
        defaultProvider: "p1",
        allowRemoteWorkspaceIds: [],
        providers: [
          {
            name: "p1",
            baseUrl: "http://127.0.0.1:10001/v1",
            defaultModel: "m1",
            models: [{ id: "m1" }, { id: "m2" }],
            localOnly: true,
          },
          {
            name: "pRemote",
            baseUrl: "https://remote.example.com/v1",
            defaultModel: "mRemote",
            models: [{ id: "mRemote" }],
            localOnly: false,
          },
          {
            name: "p2",
            baseUrl: "http://127.0.0.1:10002/v1",
            defaultModel: "m3",
            models: [{ id: "m3" }],
            localOnly: true,
          },
        ],
      });

      // 1. Default route hits p1::m1 -> 403 -> trips p1::m1
      const batch1 = await scout.runScout({
        callerBotId: "bot-a",
        workspaceId: "ws-default",
        allowedRoots: [repoDir],
        task: "scan 1",
        waitMs: 5_000,
      });
      expect(batch1.items[0]?.status).toBe("error");
      const status1 = await scout.getStatus();
      expect(status1.trippedModels).toHaveLength(1);
      expect(status1.trippedModels[0]?.provider).toBe("p1");
      expect(status1.trippedModels[0]?.model).toBe("m1");
      expect(status1.trippedModels[0]?.status).toBe(403);
      expect(status1.trippedModels[0]?.remainingMs).toBe(60_000);
      expect(status1.trippedModels[0]?.reason).not.toContain("sk-secret-1234567890");

      // 2. Explicitly locked p1/m1 fails fast with SCOUT_MODEL_CIRCUIT_OPEN + remaining seconds
      let lockedErr: unknown;
      try {
        await scout.runScout({
          callerBotId: "bot-a",
          workspaceId: "ws-default",
          allowedRoots: [repoDir],
          provider: "p1",
          model: "m1",
          task: "scan explicit",
          waitMs: 5_000,
        });
      } catch (err) {
        lockedErr = err;
      }
      expect(lockedErr).toBeInstanceOf(AppError);
      expect((lockedErr as AppError).code).toBe("SCOUT_MODEL_CIRCUIT_OPEN");
      expect((lockedErr as AppError).message).toContain("SCOUT_MODEL_CIRCUIT_OPEN");
      expect((lockedErr as AppError).message).toContain("60s");

      // 3. Default route degrades to p1::m2 (same provider healthy model), which hits 400 and trips p1::m2
      const batch2 = await scout.runScout({
        callerBotId: "bot-a",
        workspaceId: "ws-default",
        allowedRoots: [repoDir],
        task: "scan 2",
        waitMs: 5_000,
      });
      expect(batch2.items[0]?.provider).toBe("p1");
      expect(batch2.items[0]?.model).toBe("m2");
      expect(batch2.items[0]?.status).toBe("error");

      // 4. Default route now skips pRemote (localOnly=false not whitelisted) and degrades to p2::m3 -> succeeds!
      const batch3 = await scout.runScout({
        callerBotId: "bot-a",
        workspaceId: "ws-default",
        allowedRoots: [repoDir],
        task: "scan 3",
        waitMs: 5_000,
      });
      expect(batch3.items[0]?.status).toBe("ok");
      expect(batch3.items[0]?.provider).toBe("p2");
      expect(batch3.items[0]?.model).toBe("m3");
      expect(invokedTargets).not.toContain("pRemote::mRemote");

      // 5. After cooldown expires, p1::m1 is retried automatically and succeeds -> cleared from trippedModels
      fakeNow += 61_000;
      modelBehaviors.set("p1::m1", "ok");
      const batch4 = await scout.runScout({
        callerBotId: "bot-a",
        workspaceId: "ws-default",
        allowedRoots: [repoDir],
        task: "scan 4",
        waitMs: 5_000,
      });
      expect(batch4.items[0]?.status).toBe("ok");
      expect(batch4.items[0]?.provider).toBe("p1");
      expect(batch4.items[0]?.model).toBe("m1");
      expect((await scout.getStatus()).trippedModels).toHaveLength(0);

      // 6. Trip again, then verify saveConfig() clears all tripped entries immediately
      modelBehaviors.set("p1::m1", 403);
      await scout.runScout({
        callerBotId: "bot-a",
        workspaceId: "ws-default",
        allowedRoots: [repoDir],
        task: "scan 5",
        waitMs: 5_000,
      });
      expect((await scout.getStatus()).trippedModels).toHaveLength(1);
      scout.saveConfig({ maxConcurrency: 6 });
      expect((await scout.getStatus()).trippedModels).toHaveLength(0);
    } finally {
      scout.stop();
    }
  });
});

describe("HUB-21 — Roundtable restart recovery, restart_hub preflight, stale review hint, TTS cache stats & /api/diagnostics", () => {
  it("restores open roundtable timers on startEnabledBots and triggers expired topics into moderator summary", async () => {
    const hubDir = makeTempDir("hub-h21-roundtable-restore-");
    const store1 = new BotStore(hubDir);
    const wsId = store1.defaultWorkspaceId();
    const leader = store1.createBot({ name: "架构师", framework: "custom", tier: "leader", enabled: true });
    const worker = store1.createBot({ name: "后端", framework: "custom", tier: "worker", enabled: true });

    // Seed two open topics on disk directly via WorkspaceGroupChatStore:
    //   - expiredTopic: deadline in the past
    //   - futureTopic: deadline 60s in the future
    const mgr1 = new BotRuntimeManager({
      store: store1,
      isHubLocked: () => false,
      crashRecoveryDelayMs: -1,
    });
    const expiredCreated = mgr1.groupChat.createTopic(wsId, {
      title: "重启前已过期圆桌",
      openingMessageId: "gmsg-1",
      openingSeq: 1,
      initiatorType: "human",
      initiatorId: "human",
      initiatorName: "老板",
      moderatorBotId: leader.id,
      moderatorBotName: leader.name,
      participantBotIds: [worker.id],
      participantNames: [worker.name],
      deadlineAt: new Date(Date.now() - 10_000).toISOString(),
    });
    const futureCreated = mgr1.groupChat.createTopic(wsId, {
      title: "重启前未到期圆桌",
      openingMessageId: "gmsg-2",
      openingSeq: 2,
      initiatorType: "human",
      initiatorId: "human",
      initiatorName: "老板",
      moderatorBotId: leader.id,
      moderatorBotName: leader.name,
      participantBotIds: [worker.id],
      participantNames: [worker.name],
      deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await mgr1.stopAll();

    // Simulate Hub restart: brand-new BotRuntimeManager reading same hubDir
    const store2 = new BotStore(hubDir);
    const leaderPrompts: string[] = [];
    const mgr2 = new BotRuntimeManager({
      store: store2,
      isHubLocked: () => false,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input) => {
          if (bot.id === leader.id) {
            leaderPrompts.push(input.text);
          }
          return { finalText: "收到汇总", stopReason: "end_turn" };
        },
      }),
    });

    try {
      const counts = mgr2.restoreOpenDiscussionTimers();
      expect(counts.restored).toBe(1);
      expect(counts.expiredTriggered).toBe(1);

      // Expired topic should transition open -> summarizing and wake moderator after ~200ms
      await waitFor(() => leaderPrompts.length > 0, 2_500);
      expect(leaderPrompts[0]).toContain("<project_group_discussion_summary");
      expect(leaderPrompts[0]).toContain(expiredCreated.id);
      expect(mgr2.groupChat.getTopic(wsId, expiredCreated.id)?.status).toBe("summarizing");
      // Future topic remains open until its deadline
      expect(mgr2.groupChat.getTopic(wsId, futureCreated.id)?.status).toBe("open");
    } finally {
      await mgr2.stopAll();
    }
  });

  it("blocks immediate restart_hub while other bots are busy, sends drain wakeup receipt on settle, and accepts retry with requestId", async () => {
    const hubDir = makeTempDir("hub-h21-restart-preflight-");
    const store = new BotStore(hubDir);
    const leader = store.createBot({ name: "架构师", framework: "custom", tier: "leader", enabled: true });
    const worker = store.createBot({ name: "后端干活中", framework: "custom", tier: "worker", enabled: true });

    let releaseWorkerTurn!: () => void;
    let workerTurnStarted = false;
    const workerGate = new Promise<void>((resolve) => {
      releaseWorkerTurn = resolve;
    });

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async () => {
          if (bot.id === worker.id) {
            workerTurnStarted = true;
            await workerGate;
          }
          return { finalText: "done", stopReason: "end_turn" };
        },
      }),
    });

    try {
      const pendingTurn = manager.dispatchPrompt(worker.id, "长任务执行中", "dashboard", "tester", undefined, undefined, {
        statusLabel: "正在执行 HUB-21 联调",
      });
      await waitFor(() => workerTurnStarted);

      const busyForLeader = manager.listActiveBusyBots(leader.id);
      expect(busyForLeader).toHaveLength(1);
      expect(busyForLeader[0]?.botId).toBe(worker.id);
      expect(busyForLeader[0]?.botName).toBe("后端干活中");
      expect(busyForLeader[0]?.activeTurns).toBe(1);
      expect(busyForLeader[0]?.statusLabel).toBe("正在执行 HUB-21 联调");
      // Excluding self omits worker when queried by worker
      expect(manager.listActiveBusyBots(worker.id)).toHaveLength(0);

      let restartExecCount = 0;
      const restartCtx = {
        botId: leader.id,
        manager,
        isHubLocked: () => false,
        restartHandler: (): HubRestartResponse => {
          restartExecCount++;
          return {
            accepted: true,
            jobId: "job-test-1",
            message: "已受理安全重启请求 (job-test-1)",
          };
        },
      };

      // Step 1: While worker is busy, restart_hub enters pending_coordination (non-error) without killing worker
      const firstResult = await callToolForBot(restartCtx, "restart_hub", {
        confirm: true,
        reason: "上线 HUB-21",
      });
      expect(firstResult).not.toBeNull();
      expect(firstResult!.isError).toBeUndefined();
      expect(firstResult!.content[0]?.text).toContain("已登记协同安全重启请求");
      expect(firstResult!.content[0]?.text).toContain("后端干活中");
      expect(restartExecCount).toBe(0);

      const pendingReq = manager.restartCoordinator.listRequests()[0];
      expect(pendingReq).toBeDefined();
      expect(pendingReq?.status).toBe("pending");
      expect(pendingReq?.waitingBusyBots[0]?.botId).toBe(worker.id);

      // Step 2: Finish worker turn -> system:restart-coordinator automatically sends wakeup receipt to leader
      releaseWorkerTurn();
      await pendingTurn;

      await waitFor(() =>
        store
          .listMailboxMessages(leader.id, { status: "all" })
          .some((m) => m.fromBotId === "system:restart-coordinator" && m.subject.includes(pendingReq!.id)),
      );
      const receiptMail = store
        .listMailboxMessages(leader.id, { status: "all" })
        .find((m) => m.fromBotId === "system:restart-coordinator" && m.subject.includes(pendingReq!.id));
      expect(receiptMail?.subject).toContain("重启就绪");
      expect(receiptMail?.body).toContain(pendingReq!.id);

      // Step 3: Re-invoke restart_hub with requestId -> now accepted and executed!
      const secondResult = await callToolForBot(restartCtx, "restart_hub", {
        confirm: true,
        reason: "上线 HUB-21",
        requestId: pendingReq!.id,
      });
      expect(secondResult).not.toBeNull();
      expect(secondResult!.isError).toBeUndefined();
      expect(secondResult!.content[0]?.text).toContain("已受理安全重启请求");
      expect(restartExecCount).toBe(1);
    } finally {
      releaseWorkerTurn?.();
      await manager.stopAll();
    }
  });

  it("appends stale review task reminder ONLY to leader/lead mailbox wakeup and excludes tasks already in current batch", async () => {
    const hubDir = makeTempDir("hub-h21-review-hint-");
    const store = new BotStore(hubDir);
    const wsId = store.defaultWorkspaceId();
    const leader = store.createBot({ name: "项目架构师", framework: "custom", tier: "leader", enabled: true });
    const worker = store.createBot({ name: "hub后端", framework: "custom", tier: "worker", enabled: true });

    const promptsByBot = new Map<string, string[]>();
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input) => {
          const arr = promptsByBot.get(bot.id) ?? [];
          arr.push(input.text);
          promptsByBot.set(bot.id, arr);
          return { finalText: "收到", stopReason: "end_turn" };
        },
      }),
    });

    try {
      const taskInMail = store.createSwarmTask({
        workspaceId: wsId,
        title: "本轮来信已关联任务",
        description: "desc 1",
        creatorBotId: leader.id,
        creatorBotName: leader.name,
        assigneeBotId: worker.id,
        assigneeBotName: worker.name,
      });
      store.updateSwarmTask(taskInMail.id, { status: "review" });

      const staleTask = store.createSwarmTask({
        workspaceId: wsId,
        title: "滞留待验收旧任务",
        description: "desc 2",
        creatorBotId: leader.id,
        creatorBotName: leader.name,
        assigneeBotId: worker.id,
        assigneeBotName: worker.name,
      });
      store.updateSwarmTask(staleTask.id, { status: "review" });

      const inProgressTask = store.createSwarmTask({
        workspaceId: wsId,
        title: "进行中任务不应提醒",
        description: "desc 3",
        creatorBotId: leader.id,
        creatorBotName: leader.name,
        assigneeBotId: worker.id,
        assigneeBotName: worker.name,
      });
      store.updateSwarmTask(inProgressTask.id, { status: "in_progress" });

      // Worker sends report referencing taskInMail -> leader wakeup should mention ONLY staleTask
      manager.sendMailboxMessage({
        fromBotId: worker.id,
        to: leader.id,
        kind: "report",
        subject: "提交 taskInMail",
        body: "已完成验收准备",
        taskId: taskInMail.id,
      });

      await waitFor(() => (promptsByBot.get(leader.id)?.length ?? 0) >= 1, 2_500);
      const leaderPrompt = promptsByBot.get(leader.id)![0]!;
      expect(leaderPrompt).toContain("[待结单提醒] 你派发的任务单中另有 1 条处于 review 待验收");
      expect(leaderPrompt).toContain(staleTask.id);
      expect(leaderPrompt).toContain("滞留待验收旧任务");
      expect(leaderPrompt).not.toContain(`（${taskInMail.id}`);
      expect(leaderPrompt).not.toContain(inProgressTask.id);

      // Leader sends mail to worker -> worker MUST NEVER receive [待结单提醒]
      manager.sendMailboxMessage({
        fromBotId: leader.id,
        to: worker.id,
        kind: "notice",
        subject: "补充说明",
        body: "收到",
      });
      await waitFor(() => (promptsByBot.get(worker.id)?.length ?? 0) >= 1, 2_500);
      const workerPrompt = promptsByBot.get(worker.id)![0]!;
      expect(workerPrompt).not.toContain("[待结单提醒]");
    } finally {
      await manager.stopAll();
    }
  });

  it("tracks TTS cache hits/misses/hitRate and serves pure-read GET /api/diagnostics (including when locked) with parkCount and restartCount", async () => {
    const hubDir = makeTempDir("hub-h21-diagnostics-");
    const store = new BotStore(hubDir);
    const wsId = store.defaultWorkspaceId();
    const bot = store.createBot({ name: "诊断测试Bot", framework: "antigravity", tier: "worker", enabled: true });

    let fakeNowMs = 1_700_000_000_000;
    let locked = false;

    let adapterHealthy = false;
    let startCount = 0;

    const createAdapter = (): BotAgentAdapter => ({
      framework: "antigravity",
      start: async () => {
        startCount++;
        adapterHealthy = true;
      },
      stop: async () => {
        adapterHealthy = false;
      },
      interrupt: async () => {},
      health: () => ({
        ok: adapterHealthy,
        status: adapterHealthy ? "running" : "stopped",
        sessionId: "sid-diag-1",
      }),
      sendPrompt: async () => ({ finalText: "ok", stopReason: "end_turn" }),
    });

    const ttsFetch = async () =>
      new Response(Buffer.from("ID3fake-mp3-audio-payload"), {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      });

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => locked,
      timerOptions: { now: () => new Date(fakeNowMs) },
      idleAdapterParkMs: 1_000,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      createAdapter,
      ttsFetchImpl: ttsFetch,
    });

    const savedHubDir = process.env.HUB_BOT_DIR;
    const savedApiToken = process.env.HUB_API_TOKEN;
    const apiToken = "hub-diag-test-token-123";
    process.env.HUB_BOT_DIR = hubDir;
    process.env.HUB_API_TOKEN = apiToken;
    let srv: ReturnType<typeof startHttpServer> | null = null;

    try {
      // 1. Start bot initially (first boot: restartCount=0, parkCount=0)
      await manager.startBot(bot.id);
      expect(startCount).toBe(1);
      expect(manager.getDiagnosticsSnapshot().bots[0]?.restartCount).toBe(0);
      expect(manager.getDiagnosticsSnapshot().bots[0]?.parkCount).toBe(0);

      // 2. Advance clock & park idle adapter -> parkCount=1, parked=true
      fakeNowMs += 2_000;
      const parked = await manager.sweepIdleAdapters();
      expect(parked).toBe(1);
      const afterPark = manager.getDiagnosticsSnapshot();
      expect(afterPark.bots[0]?.parked).toBe(true);
      expect(afterPark.bots[0]?.parkCount).toBe(1);
      expect(afterPark.bots[0]?.restartCount).toBe(0);

      // 3. Normal turn wakes parked adapter -> unpark MUST NOT increment restartCount
      await manager.dispatchPrompt(bot.id, "唤醒一下", "dashboard", "tester");
      const afterUnpark = manager.getDiagnosticsSnapshot();
      expect(afterUnpark.bots[0]?.parked).toBe(false);
      expect(afterUnpark.bots[0]?.parkCount).toBe(1);
      expect(afterUnpark.bots[0]?.restartCount).toBe(0);

      // 4. Simulate abnormal adapter death (not parked) -> next turn rebuilds adapter -> restartCount=1
      adapterHealthy = false;
      await manager.dispatchPrompt(bot.id, "崩溃后恢复", "dashboard", "tester");
      const afterCrashRestart = manager.getDiagnosticsSnapshot();
      expect(afterCrashRestart.bots[0]?.restartCount).toBe(1);

      // 5. TTS cache stats: 1 miss + 1 hit + 1 miss => hits=1, misses=2, hitRate=0.333
      manager.tts.saveConfig({
        enabled: true,
        providerType: "openai",
        baseUrl: "http://127.0.0.1:18888/v1",
        apiKey: "sk-tts-test",
        model: "tts-1",
        voice: "longanlingxin",
      });
      await manager.tts.synthesize({ text: "你好，这是第一句语音" });
      await manager.tts.synthesize({ text: "你好，这是第一句语音" });
      await manager.tts.synthesize({ text: "你好，这是第二句语音" });
      const cacheStats = manager.tts.getCacheStats();
      expect(cacheStats.entries).toBe(2);
      expect(cacheStats.maxEntries).toBe(40);
      expect(cacheStats.maxBytes).toBe(32 * 1024 * 1024);
      expect(cacheStats.totalBytes).toBeGreaterThan(0);
      expect(cacheStats.hits).toBe(1);
      expect(cacheStats.misses).toBe(2);
      expect(cacheStats.hitRate).toBe(0.333);

      // 6. Create one open roundtable topic so groupDiscussions.openCount === 1
      manager.groupChat.createTopic(wsId, {
        title: "诊断计数圆桌",
        openingMessageId: "gmsg-diag-1",
        openingSeq: 1,
        initiatorType: "human",
        initiatorId: "human",
        initiatorName: "老板",
        moderatorBotId: null,
        participantBotIds: [bot.id],
        participantNames: [bot.name],
        deadlineAt: new Date(fakeNowMs + 60_000).toISOString(),
      });

      // 7. Mount HTTP server and verify auth + locked readability on GET /api/diagnostics
      srv = startHttpServer(
        {
          port: 0,
          host: "127.0.0.1",
        },
        manager,
      );
      const baseUrl = `http://127.0.0.1:${srv.port}`;

      // Unauthenticated -> 401
      const unauth = await fetch(`${baseUrl}/api/diagnostics`);
      expect(unauth.status).toBe(401);

      // Authenticated while Hub is LOCKED -> still 200 pure-read!
      locked = true;
      const res = await fetch(`${baseUrl}/api/diagnostics`, {
        headers: { Authorization: `Bearer ${apiToken}` },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("X-Request-Id")).toBeTruthy();
      const body = (await res.json()) as {
        ok: boolean;
        requestId: string;
        data: ReturnType<BotRuntimeManager["getDiagnosticsSnapshot"]>;
      };
      expect(body.ok).toBe(true);
      expect(body.requestId).toBeTruthy();
      expect(body.data.locked).toBe(true);
      expect(typeof body.data.ts).toBe("string");
      expect(typeof body.data.uptimeSeconds).toBe("number");
      expect(body.data.bots).toHaveLength(1);
      expect(body.data.bots[0]).toMatchObject({
        botId: bot.id,
        botName: "诊断测试Bot",
        workspaceId: wsId,
        tier: "worker",
        parked: false,
        parkCount: 1,
        restartCount: 1,
      });
      expect(body.data.scout).toMatchObject({
        enabled: false,
        running: 0,
        queued: 0,
        trippedModels: [],
      });
      expect(body.data.tts.ready).toBe(true);
      expect(body.data.tts.cache).toMatchObject({
        entries: 2,
        maxEntries: 40,
        hits: 1,
        misses: 2,
        hitRate: 0.333,
      });
      expect(body.data.groupDiscussions).toEqual({
        openCount: 1,
        summarizingCount: 0,
      });
    } finally {
      srv?.stop(true);
      await manager.stopAll();
      if (savedHubDir === undefined) delete process.env.HUB_BOT_DIR;
      else process.env.HUB_BOT_DIR = savedHubDir;
      if (savedApiToken === undefined) delete process.env.HUB_API_TOKEN;
      else process.env.HUB_API_TOKEN = savedApiToken;
    }
  });
});
