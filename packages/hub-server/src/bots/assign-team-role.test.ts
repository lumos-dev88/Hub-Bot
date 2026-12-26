import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AppError } from "../core/http.js";
import { callToolForBot, listToolsForBot } from "../mcp/tool-groups.js";
import type { EdgeNodeRpcMethod, EdgeNodeView, NodeBotView } from "../nodes/types.js";
import { BotRuntimeManager } from "./manager.js";
import { BotStore } from "./store.js";
import type { BotAgentAdapter } from "./types.js";

const tempDirs: string[] = [];
const managers: BotRuntimeManager[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface AdapterTracker {
  startCalls: number;
  stopCalls: number;
  running: boolean;
}

function createHarness(opts?: { isHubLocked?: () => boolean }) {
  const hubDir = makeTempDir("hub-assign-role-");
  const workDir = makeTempDir("hub-assign-work-");
  const store = new BotStore(hubDir);
  const trackers = new Map<string, AdapterTracker>();

  const manager = new BotRuntimeManager({
    store,
    isHubLocked: opts?.isHubLocked ?? (() => false),
    createAdapter: (bot): BotAgentAdapter => {
      let tracker = trackers.get(bot.id);
      if (!tracker) {
        tracker = { startCalls: 0, stopCalls: 0, running: false };
        trackers.set(bot.id, tracker);
      }
      const t = tracker;
      return {
        framework: "custom",
        start: async () => {
          t.startCalls += 1;
          t.running = true;
        },
        stop: async () => {
          t.stopCalls += 1;
          t.running = false;
        },
        interrupt: async () => {},
        health: () => ({
          ok: t.running,
          status: t.running ? "running" : "stopped",
          ...(t.running ? { sessionId: `sess-${bot.id}` } : {}),
        }),
        sendPrompt: async () => ({ finalText: "ok", sessionId: `sess-${bot.id}` }),
      };
    },
    log: () => {},
    logError: () => {},
  });
  managers.push(manager);

  return { hubDir, workDir, store, manager, trackers };
}

afterEach(async () => {
  while (managers.length > 0) {
    const m = managers.pop()!;
    await m.stopAll().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("assign_team_role: enabled / name / description + RBAC guardrails", () => {
  it("exposes name, description, enabled in MCP tool schema and updates/stops/starts local bots end-to-end", async () => {
    const { workDir, manager, trackers } = createHarness();

    const leader = await manager.createBot({
      name: "项目架构师",
      tier: "leader",
      roleTitle: "架构总控",
      framework: "custom",
      frameworkConfig: { workingDir: workDir, endpointOrCommand: "noop" },
    });
    const worker = await manager.createBot({
      name: "旧名字员工",
      tier: "worker",
      roleTitle: "开发",
      description: "旧职责",
      reportsTo: leader.bot.id,
      framework: "custom",
      frameworkConfig: { workingDir: workDir, endpointOrCommand: "noop" },
    });

    await manager.startBot(leader.bot.id);
    await manager.startBot(worker.bot.id);
    expect(trackers.get(worker.bot.id)?.running).toBe(true);
    expect(trackers.get(worker.bot.id)?.startCalls).toBe(1);

    // 1. Verify MCP tool schema exposes the 3 new fields to leader
    const leaderTools = listToolsForBot({
      botId: leader.bot.id,
      manager,
      restartHandler: () => ({ accepted: false, message: "noop" }),
    });
    const assignTool = leaderTools.find((t) => t.name === "assign_team_role");
    expect(assignTool).toBeDefined();
    const props = (assignTool!.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
    expect(props.name).toBeDefined();
    expect(props.description).toBeDefined();
    expect(props.enabled).toBeDefined();

    // 2. Rename + update description + keep running (enabled: true on already running bot does NOT restart)
    const renameRes = await callToolForBot(
      {
        botId: leader.bot.id,
        manager,
        restartHandler: () => ({ accepted: false, message: "noop" }),
        isHubLocked: () => false,
      },
      "assign_team_role",
      {
        targetBotId: "旧名字员工",
        name: "  新名字员工  ",
        description: "  负责 HUB 核心模块研发与单测  ",
        roleTitle: "高级后端",
        enabled: true,
      },
    );
    expect(renameRes?.isError).toBeUndefined();
    const renamePayload = JSON.parse(renameRes!.content[0]!.text!) as Record<string, unknown>;
    expect(renamePayload.updated).toBe(true);
    expect(renamePayload.name).toBe("新名字员工");
    expect(renamePayload.description).toBe("负责 HUB 核心模块研发与单测");
    expect(renamePayload.roleTitle).toBe("高级后端");
    expect(renamePayload.enabled).toBe(true);
    expect(renamePayload.status).toBe("running");
    expect(trackers.get(worker.bot.id)?.startCalls).toBe(1);
    expect(trackers.get(worker.bot.id)?.stopCalls).toBe(0);

    // 3. Disable worker -> stops adapter & persists enabled=false
    const disableRes = await callToolForBot(
      {
        botId: leader.bot.id,
        manager,
        restartHandler: () => ({ accepted: false, message: "noop" }),
        isHubLocked: () => false,
      },
      "assign_team_role",
      {
        targetBotId: "新名字员工",
        enabled: false,
      },
    );
    expect(disableRes?.isError).toBeUndefined();
    const disablePayload = JSON.parse(disableRes!.content[0]!.text!) as Record<string, unknown>;
    expect(disablePayload.enabled).toBe(false);
    expect(disablePayload.status).toBe("stopped");
    expect(trackers.get(worker.bot.id)?.running).toBe(false);
    expect(trackers.get(worker.bot.id)?.stopCalls).toBe(1);
    expect(manager.store.getBot(worker.bot.id)?.enabled).toBe(false);

    // 4. Re-enable worker -> starts adapter & persists enabled=true
    const enableRes = await callToolForBot(
      {
        botId: leader.bot.id,
        manager,
        restartHandler: () => ({ accepted: false, message: "noop" }),
        isHubLocked: () => false,
      },
      "assign_team_role",
      {
        targetBotId: worker.bot.id,
        enabled: true,
      },
    );
    expect(enableRes?.isError).toBeUndefined();
    const enablePayload = JSON.parse(enableRes!.content[0]!.text!) as Record<string, unknown>;
    expect(enablePayload.enabled).toBe(true);
    expect(enablePayload.status).toBe("running");
    expect(trackers.get(worker.bot.id)?.running).toBe(true);
    expect(trackers.get(worker.bot.id)?.startCalls).toBe(2);
    expect(manager.store.getBot(worker.bot.id)?.enabled).toBe(true);

    // 5. get_org_chart reflects all persisted changes
    const orgChart = manager.getOrgChart(leader.bot.workspaceId);
    const workerNode = orgChart.workers.find((w) => w.botId === worker.bot.id);
    expect(workerNode?.name).toBe("新名字员工");
    expect(workerNode?.description).toBe("负责 HUB 核心模块研发与单测");
    expect(workerNode?.enabled).toBe(true);
    expect(workerNode?.status).toBe("running");
  });

  it("enforces RBAC, self-disable, peer-leader, validation, uniqueness, and hub-lock guardrails", async () => {
    let locked = false;
    const { workDir, store, manager, trackers } = createHarness({ isHubLocked: () => locked });

    const leaderA = await manager.createBot({
      name: "LeaderA",
      tier: "leader",
      framework: "custom",
      frameworkConfig: { workingDir: workDir, endpointOrCommand: "noop" },
    });
    const leaderB = await manager.createBot({
      name: "LeaderB",
      tier: "leader",
      framework: "custom",
      frameworkConfig: { workingDir: workDir, endpointOrCommand: "noop" },
    });
    const lead = await manager.createBot({
      name: "LeadOne",
      tier: "lead",
      reportsTo: leaderA.bot.id,
      framework: "custom",
      frameworkConfig: { workingDir: workDir, endpointOrCommand: "noop" },
    });
    const directWorker = await manager.createBot({
      name: "WorkerAlpha",
      tier: "worker",
      reportsTo: lead.bot.id,
      framework: "custom",
      frameworkConfig: { workingDir: workDir, endpointOrCommand: "noop" },
    });
    const otherWorker = await manager.createBot({
      name: "WorkerBeta",
      tier: "worker",
      reportsTo: leaderA.bot.id,
      framework: "custom",
      frameworkConfig: { workingDir: workDir, endpointOrCommand: "noop" },
    });

    await manager.startBot(leaderA.bot.id);
    await manager.startBot(directWorker.bot.id);

    // 1. Leader self-disable forbidden
    await expect(
      manager.assignTeamRole(leaderA.bot.id, { targetBotId: leaderA.bot.id, enabled: false }),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(trackers.get(leaderA.bot.id)?.running).toBe(true);
    expect(store.getBot(leaderA.bot.id)?.enabled).toBe(true);

    // 2. Leader CAN update own description / name / roleTitle
    const selfUpdated = await manager.assignTeamRole(leaderA.bot.id, {
      targetBotId: leaderA.bot.id,
      description: "L1 总架构师职责",
      roleTitle: "首席架构师",
    });
    expect(selfUpdated.bot.description).toBe("L1 总架构师职责");
    expect(selfUpdated.bot.roleTitle).toBe("首席架构师");

    // 3. Leader mutating another peer Leader is forbidden
    await expect(
      manager.assignTeamRole(leaderA.bot.id, { targetBotId: leaderB.bot.id, name: "被改名" }),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    await expect(
      manager.assignTeamRole(leaderA.bot.id, { targetBotId: leaderB.bot.id, enabled: false }),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    await expect(
      manager.assignTeamRole(leaderA.bot.id, { targetBotId: leaderB.bot.id, description: "篡改" }),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });

    // 4. Worker cannot call assignTeamRole
    await expect(
      manager.assignTeamRole(directWorker.bot.id, { targetBotId: otherWorker.bot.id, description: "越权" }),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });

    // 5. Lead CAN update direct report's description & roleTitle, but CANNOT rename/disable/mutate non-direct
    const leadUpdated = await manager.assignTeamRole(lead.bot.id, {
      targetBotId: directWorker.bot.id,
      roleTitle: "前端工程师",
      description: "负责组件库开发",
    });
    expect(leadUpdated.bot.roleTitle).toBe("前端工程师");
    expect(leadUpdated.bot.description).toBe("负责组件库开发");

    await expect(
      manager.assignTeamRole(lead.bot.id, { targetBotId: directWorker.bot.id, name: "偷改名" }),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    await expect(
      manager.assignTeamRole(lead.bot.id, { targetBotId: directWorker.bot.id, enabled: false }),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    await expect(
      manager.assignTeamRole(lead.bot.id, { targetBotId: otherWorker.bot.id, description: "跨组修改" }),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });

    // 6. Empty patch rejected (400)
    await expect(
      manager.assignTeamRole(leaderA.bot.id, { targetBotId: directWorker.bot.id }),
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR" });

    // 7. Name length & empty validation (400)
    await expect(
      manager.assignTeamRole(leaderA.bot.id, { targetBotId: directWorker.bot.id, name: "   " }),
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
    await expect(
      manager.assignTeamRole(leaderA.bot.id, { targetBotId: directWorker.bot.id, name: "x".repeat(65) }),
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR" });

    // 8. Description length validation (400)
    await expect(
      manager.assignTeamRole(leaderA.bot.id, {
        targetBotId: directWorker.bot.id,
        description: "d".repeat(2001),
      }),
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR" });

    // 9. Case-insensitive duplicate name within same workspace rejected (409 CONFLICT)
    await expect(
      manager.assignTeamRole(leaderA.bot.id, { targetBotId: directWorker.bot.id, name: "workerbeta" }),
    ).rejects.toMatchObject({ status: 409, code: "CONFLICT" });

    // 10. Changing casing of own name is allowed
    const selfCase = await manager.assignTeamRole(leaderA.bot.id, {
      targetBotId: directWorker.bot.id,
      name: "workeralpha",
    });
    expect(selfCase.bot.name).toBe("workeralpha");

    // 11. Same name in another workspace does NOT conflict
    const secondWs = store.createWorkspace({ name: "第二项目" });
    const foreignWorker = await manager.createBot({
      workspaceId: secondWs.id,
      name: "WorkerBeta",
      tier: "worker",
      framework: "custom",
      frameworkConfig: { workingDir: workDir, endpointOrCommand: "noop" },
    });
    expect(foreignWorker.bot.name).toBe("WorkerBeta");
    const foreignRenamed = await manager.assignTeamRole("human", {
      targetBotId: foreignWorker.bot.id,
      name: "workeralpha",
    });
    expect(foreignRenamed.bot.name).toBe("workeralpha");

    // 12. 423 HUB_LOCKED blocks mutations
    locked = true;
    await expect(
      manager.assignTeamRole(leaderA.bot.id, { targetBotId: otherWorker.bot.id, enabled: false }),
    ).rejects.toMatchObject({ status: 423, code: "HUB_LOCKED" });
  });

  it("syncs name, description, and enabled lifecycle to online/offline remote edge bots", async () => {
    const hubDir = makeTempDir("hub-assign-edge-");
    const workDir = makeTempDir("hub-assign-edge-work-");
    const store = new BotStore(hubDir);
    const manager = new BotRuntimeManager({
      store,
      log: () => {},
      logError: () => {},
    });
    managers.push(manager);

    const leader = await manager.createBot({
      name: "边缘总控",
      tier: "leader",
      framework: "custom",
      frameworkConfig: { workingDir: workDir, endpointOrCommand: "noop" },
    });

    const nodeId = "node-win-01";
    const remoteBotId = "rbot-win-01";
    let nodeOnline = true;
    let remoteStatus: "running" | "stopped" = "running";
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const globalEvents: Array<Record<string, unknown>> = [];
    manager.subscribeGlobalEvents((ev) => globalEvents.push(ev as unknown as Record<string, unknown>));

    const makeRemoteView = (): NodeBotView => ({
      bot: {
        id: remoteBotId,
        name: "Win测试员",
        description: "旧描述",
        framework: "codex",
        workingDir: "D:\\code\\repo",
        enabled: remoteStatus === "running",
        mcpServers: [{ name: "hub-bot", url: "/mcp/bots/placeholder" }],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      runtime: {
        status: remoteStatus,
        sessionId: "remote-sess-1",
        activeTurns: 0,
        updatedAt: new Date().toISOString(),
      },
    });

    const edgeBotRecord = store.createBot({
      workspaceId: leader.bot.workspaceId,
      name: "Win测试员",
      description: "旧描述",
      tier: "worker",
      reportsTo: leader.bot.id,
      framework: "codex",
      frameworkConfig: { workingDir: "D:\\code\\repo" },
      executionHost: { kind: "edge", nodeId, remoteBotId, nodeLabel: "DESKTOP-WIN" },
      enabled: true,
    });

    // Stub edgeNodes registry methods directly for deterministic isolated unit testing
    const origGetNodeView = manager.edgeNodes.getNodeView.bind(manager.edgeNodes);
    const origCallRpc = manager.edgeNodes.callRpc.bind(manager.edgeNodes);
    manager.edgeNodes.getNodeView = ((id: string): EdgeNodeView | null => {
      if (id !== nodeId) return origGetNodeView(id);
      const rv = makeRemoteView();
      rv.bot.mcpServers = [{ name: "hub-bot", url: `/mcp/bots/${edgeBotRecord.id}` }];
      return {
        id: nodeId,
        pairingId: nodeId,
        name: "DESKTOP-WIN",
        label: "DESKTOP-WIN",
        tokenPreview: "hn_test...1234",
        detectedFrameworks: [],
        online: nodeOnline,
        bots: [rv],
        createdAt: new Date().toISOString(),
      };
    }) as typeof manager.edgeNodes.getNodeView;

    manager.edgeNodes.callRpc = (async <T = unknown>(
      targetNodeId: string,
      method: EdgeNodeRpcMethod,
      params: Record<string, unknown>,
    ): Promise<T> => {
      if (targetNodeId !== nodeId) return origCallRpc(targetNodeId, method, params);
      if (!nodeOnline) {
        throw new AppError(503, "NODE_OFFLINE", "边缘节点不在线");
      }
      rpcCalls.push({ method, params });
      if (method === "stop_bot") {
        remoteStatus = "stopped";
      } else if (method === "start_bot") {
        remoteStatus = "running";
      } else if (method === "update_bot" && params.enabled === false) {
        remoteStatus = "stopped";
      }
      return {} as T;
    }) as typeof manager.edgeNodes.callRpc;

    // 1. Start edge bot first so center slot holds RemoteEdgeAdapter
    await manager.startBot(edgeBotRecord.id);
    rpcCalls.length = 0;

    // 2. Leader renames + updates description + disables edge bot
    const disabledView = await manager.assignTeamRole(leader.bot.id, {
      targetBotId: edgeBotRecord.id,
      name: "Win回归测试",
      description: "负责 Windows 冒烟与回归测试",
      enabled: false,
    });
    expect(disabledView.bot.name).toBe("Win回归测试");
    expect(disabledView.bot.description).toBe("负责 Windows 冒烟与回归测试");
    expect(disabledView.bot.enabled).toBe(false);
    expect(disabledView.runtime.status).toBe("stopped");
    expect(rpcCalls.some((c) => c.method === "update_bot" && c.params.name === "Win回归测试" && c.params.description === "负责 Windows 冒烟与回归测试" && c.params.enabled === false)).toBe(true);
    expect(rpcCalls.some((c) => c.method === "stop_bot" && c.params.botId === remoteBotId)).toBe(true);
    expect(globalEvents.some((ev) => ev.type === "edge_node_updated" && ev.nodeId === nodeId)).toBe(true);

    // 3. Leader re-enables edge bot while node online -> calls update_bot(enabled:true) + start_bot
    rpcCalls.length = 0;
    const enabledView = await manager.assignTeamRole(leader.bot.id, {
      targetBotId: "Win回归测试",
      enabled: true,
    });
    expect(enabledView.bot.enabled).toBe(true);
    expect(enabledView.runtime.status).toBe("running");
    expect(rpcCalls.some((c) => c.method === "update_bot" && c.params.enabled === true)).toBe(true);
    expect(rpcCalls.some((c) => c.method === "start_bot" && c.params.botId === remoteBotId)).toBe(true);

    // 4. Disable then mark edge node offline -> re-enabling persists enabled=true cleanly without throwing
    await manager.assignTeamRole(leader.bot.id, { targetBotId: edgeBotRecord.id, enabled: false });
    nodeOnline = false;
    rpcCalls.length = 0;

    const offlineEnabled = await manager.assignTeamRole(leader.bot.id, {
      targetBotId: edgeBotRecord.id,
      enabled: true,
    });
    expect(offlineEnabled.bot.enabled).toBe(true);
    expect(store.getBot(edgeBotRecord.id)?.enabled).toBe(true);
    expect(rpcCalls.length).toBe(0);
  });
});
