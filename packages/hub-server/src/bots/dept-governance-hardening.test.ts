import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AppError } from "../core/http.js";
import { callToolForBot } from "../mcp/tool-groups.js";
import type { BotToolContext } from "../mcp/types.js";
import { handleBotRoutes } from "../routes/bots.js";
import { handleWorkspaceRoutes } from "../routes/workspaces.js";
import {
  MAX_ACTIVE_PINNED_ANNOUNCEMENTS,
  WorkspaceAnnouncementStore,
} from "./announcements.js";
import { BotRuntimeManager } from "./manager.js";
import { isBotInLeaderScopeOrUnassigned } from "./org-hierarchy.js";
import { BotStore } from "./store.js";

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

function makeToolCtx(botId: string, manager: BotRuntimeManager): BotToolContext {
  return {
    botId,
    manager,
    isHubLocked: () => false,
    restartHandler: () => ({
      accepted: false,
      mode: "detached",
      reason: "test",
      message: "disabled in test",
    }),
  };
}

function parseToolJson<T = Record<string, unknown>>(
  res: Awaited<ReturnType<typeof callToolForBot>>,
): T {
  const text = res?.content[0]?.text;
  if (!text) {
    throw new Error("Expected non-empty MCP tool response text");
  }
  return JSON.parse(text) as T;
}

function createTestManager(opts?: {
  onPrompt?: (botId: string, channel: string, text: string) => void;
}) {
  const hubDir = makeTempDir("hub-46-");
  const workDir = makeTempDir("hub-46-work-");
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
      sendPrompt: async (input) => {
        opts?.onPrompt?.(bot.id, input.channel ?? "", input.text);
        return { finalText: "ok", sessionId: `sid-${bot.id}` };
      },
    }),
    log: () => {},
    logError: () => {},
  });
  return { hubDir, workDir, store, manager };
}

function setupDualDeptOrg(store: BotStore, workDir: string, wsId?: string) {
  const workspaceId = wsId ?? store.defaultWorkspaceId();
  const leaderA = store.createBot({
    workspaceId,
    name: "架构部L1",
    tier: "leader",
    framework: "custom",
    frameworkConfig: { workingDir: workDir, endpointOrCommand: "noop" },
  });
  const leadA = store.createBot({
    workspaceId,
    name: "架构部L2",
    tier: "lead",
    reportsTo: leaderA.id,
    framework: "custom",
    frameworkConfig: { workingDir: workDir, endpointOrCommand: "noop" },
  });
  const workerA = store.createBot({
    workspaceId,
    name: "架构部L3",
    tier: "worker",
    reportsTo: leadA.id,
    framework: "custom",
    frameworkConfig: { workingDir: workDir, endpointOrCommand: "noop" },
  });

  const leaderB = store.createBot({
    workspaceId,
    name: "测试部L1",
    tier: "leader",
    framework: "custom",
    frameworkConfig: { workingDir: workDir, endpointOrCommand: "noop" },
  });
  const leadB = store.createBot({
    workspaceId,
    name: "测试部L2",
    tier: "lead",
    reportsTo: leaderB.id,
    framework: "custom",
    frameworkConfig: { workingDir: workDir, endpointOrCommand: "noop" },
  });
  const workerB = store.createBot({
    workspaceId,
    name: "测试部L3",
    tier: "worker",
    reportsTo: leadB.id,
    framework: "custom",
    frameworkConfig: { workingDir: workDir, endpointOrCommand: "noop" },
  });

  const unassigned = store.createBot({
    workspaceId,
    name: "未分配员工",
    tier: "worker",
    framework: "custom",
    frameworkConfig: { workingDir: workDir, endpointOrCommand: "noop" },
  });

  return { workspaceId, leaderA, leadA, workerA, leaderB, leadB, workerB, unassigned };
}

describe("HUB-46 — Pillar 1: L1 Organization, Recruit, Task Dispatch & Update Guardrails", () => {
  it("evaluates isBotInLeaderScopeOrUnassigned accurately across own tree, unassigned, peer L1, and other dept", () => {
    const { store, workDir } = createTestManager();
    const { workspaceId, leaderA, leadA, workerA, leaderB, leadB, workerB, unassigned } =
      setupDualDeptOrg(store, workDir);

    expect(isBotInLeaderScopeOrUnassigned(store, workspaceId, leaderA.id, leaderA.id)).toBe(true);
    expect(isBotInLeaderScopeOrUnassigned(store, workspaceId, leaderA.id, leadA.id)).toBe(true);
    expect(isBotInLeaderScopeOrUnassigned(store, workspaceId, leaderA.id, workerA.id)).toBe(true);
    expect(isBotInLeaderScopeOrUnassigned(store, workspaceId, leaderA.id, unassigned.id)).toBe(true);

    expect(isBotInLeaderScopeOrUnassigned(store, workspaceId, leaderA.id, leaderB.id)).toBe(false);
    expect(isBotInLeaderScopeOrUnassigned(store, workspaceId, leaderA.id, leadB.id)).toBe(false);
    expect(isBotInLeaderScopeOrUnassigned(store, workspaceId, leaderA.id, workerB.id)).toBe(false);
  });

  it("enforces L1 guardrails on assignTeamRole, recruitAgentStaff, createTeamTask (shared & worktree), and updateTeamTask while keeping L0 & unassigned open", async () => {
    const { store, workDir, manager } = createTestManager();
    const { workspaceId, leaderA, leadA, workerA, leaderB, leadB, workerB, unassigned } =
      setupDualDeptOrg(store, workDir);
    const otherWs = manager.createWorkspace({ name: "外部项目" });
    const foreignBot = store.createBot({
      workspaceId: otherWs.id,
      name: "外项目员工",
      tier: "worker",
      framework: "custom",
      frameworkConfig: { workingDir: workDir, endpointOrCommand: "noop" },
    });

    try {
      // 1. assignTeamRole: empty patch 400 order preserved
      await expect(
        manager.assignTeamRole(leaderA.id, { targetBotId: workerB.id }),
      ).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR" });

      // L1 A cannot mutate Dept B subordinate
      await expect(
        manager.assignTeamRole(leaderA.id, { targetBotId: workerB.id, roleTitle: "偷改头衔" }),
      ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
      await expect(
        manager.assignTeamRole(leaderA.id, { targetBotId: leadB.id, enabled: false }),
      ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });

      // L1 A cannot move own subordinate under Dept B leader/lead
      await expect(
        manager.assignTeamRole(leaderA.id, { targetBotId: workerA.id, reportsTo: leaderB.id }),
      ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
      await expect(
        manager.assignTeamRole(leaderA.id, { targetBotId: workerA.id, reportsTo: leadB.id }),
      ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });

      // L1 A CAN adopt unassigned worker into own dept
      const adopted = await manager.assignTeamRole(leaderA.id, {
        targetBotId: unassigned.id,
        reportsTo: leadA.id,
        roleTitle: "架构部新人",
      });
      expect(adopted.bot.reportsTo).toBe(leadA.id);

      // L0 ("human") CAN transfer across departments
      const transferred = await manager.assignTeamRole("human", {
        targetBotId: adopted.bot.id,
        reportsTo: leadB.id,
      });
      expect(transferred.bot.reportsTo).toBe(leadB.id);
      // Reset back to unassigned for subsequent tests
      store.updateBot(unassigned.id, { reportsTo: "" });

      // 2. recruitAgentStaff: non-leader keeps "仅 L1 领导人" prefix
      await expect(
        manager.recruitAgentStaff(leadA.id, { name: "越权招募", tier: "worker" }),
      ).rejects.toThrow(/仅 L1 领导人/);

      // L1 A cannot recruit reporting to Dept B leader or lead
      await expect(
        manager.recruitAgentStaff(leaderA.id, {
          name: "串门新人1",
          tier: "worker",
          reportsTo: leaderB.id,
        }),
      ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
      await expect(
        manager.recruitAgentStaff(leaderA.id, {
          name: "串门新人2",
          tier: "worker",
          reportsTo: leadB.id,
        }),
      ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });

      // L1 A CAN recruit under own leadA
      const recruitedA = await manager.recruitAgentStaff(leaderA.id, {
        name: "架构部新兵",
        tier: "worker",
        reportsTo: leadA.id,
      });
      expect(recruitedA.bot.reportsTo).toBe(leadA.id);

      // 3. createTeamTask (shared) & createTeamTaskAsync (worktree)
      // Cross-workspace check MUST still trigger BEFORE department check ("禁止跨项目")
      expect(() =>
        manager.createTeamTask(leaderA.id, {
          title: "跨项目派单",
          assignee: foreignBot.id,
          notifyAssignee: false,
        }),
      ).toThrow(/禁止跨项目/);

      // L1 A cannot assign shared task to Dept B leader or worker
      expect(() =>
        manager.createTeamTask(leaderA.id, {
          title: "越权派单B",
          assignee: workerB.id,
          notifyAssignee: false,
        }),
      ).toThrow(/归属其他 L1 部门/);
      expect(() =>
        manager.createTeamTask(leaderA.id, {
          title: "越权派单L1B",
          assignee: leaderB.id,
          notifyAssignee: false,
        }),
      ).toThrow(/归属其他 L1 部门/);

      // L1 A cannot bypass via isolation: "worktree"
      await expect(
        manager.createTeamTaskAsync(leaderA.id, {
          title: "越权worktree派单",
          assignee: workerB.id,
          isolation: "worktree",
          notifyAssignee: false,
        }),
      ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });

      // L1 A CAN assign task to own worker and unassigned worker
      const taskA = manager.createTeamTask(leaderA.id, {
        title: "本部门任务",
        assignee: workerA.id,
        notifyAssignee: false,
      }).task;
      const taskUnassigned = manager.createTeamTask(leaderA.id, {
        title: "未分配员工任务",
        assignee: unassigned.id,
        notifyAssignee: false,
      }).task;
      expect(taskUnassigned.assigneeBotId).toBe(unassigned.id);

      // L1 B creates a Dept B task; L0 also creates a Dept B task
      const taskB = manager.createTeamTask(leaderB.id, {
        title: "测试部任务",
        assignee: workerB.id,
        notifyAssignee: false,
      }).task;
      const humanTaskB = manager.createTeamTask("human", {
        workspaceId,
        title: "老板直派测试部任务",
        assignee: workerB.id,
        notifyAssignee: false,
      }).task;

      // 4. updateTeamTask & MCP update_task_status guardrails
      // L1 A cannot modify Dept B's task (whether created by L1 B or by human!)
      expect(() =>
        manager.updateTeamTask(taskB.id, { status: "completed" }, workspaceId, leaderA.id),
      ).toThrow(/无权修改其他部门的任务状态/);
      expect(() =>
        manager.updateTeamTask(humanTaskB.id, { status: "completed" }, workspaceId, leaderA.id),
      ).toThrow(/无权修改其他部门的任务状态/);

      // MCP update_task_status passes ctx.botId and rejects cross-dept L1
      const mcpCrossUpdate = await callToolForBot(
        makeToolCtx(leaderA.id, manager),
        "update_task_status",
        { taskId: taskB.id, status: "completed" },
      );
      expect(mcpCrossUpdate?.isError).toBe(true);
      expect(mcpCrossUpdate?.content[0]?.text).toContain("无权修改其他部门的任务状态");

      // Unrelated worker in Dept A cannot update someone else's task
      expect(() =>
        manager.updateTeamTask(taskUnassigned.id, { status: "in_progress" }, workspaceId, workerA.id),
      ).toThrow(/无权修改其他部门的任务状态/);

      // Assignee, own lead, own leader, and L0 ("human" / omitted) CAN update
      expect(
        manager.updateTeamTask(taskB.id, { status: "in_progress" }, workspaceId, workerB.id).status,
      ).toBe("in_progress");
      expect(
        manager.updateTeamTask(taskB.id, { status: "review" }, workspaceId, leadB.id).status,
      ).toBe("review");
      expect(
        manager.updateTeamTask(humanTaskB.id, { status: "in_progress" }, workspaceId, leaderB.id).status,
      ).toBe("in_progress");
      expect(
        manager.updateTeamTask(taskA.id, { status: "completed" }, workspaceId).status,
      ).toBe("completed");
    } finally {
      await manager.stopAll();
    }
  });
});

describe("HUB-46 — Pillar 2: Shared Blackboard Global Read + Department Anti-Overwrite", () => {
  it("allows global read, blocks cross-dept overwrite with 403, lazily backfills legacy entries, preserves public entries, and lets L0 clear ownership", async () => {
    const { store, workDir, manager } = createTestManager();
    const { workspaceId, leaderA, workerA, leaderB, workerB, unassigned } =
      setupDualDeptOrg(store, workDir);

    try {
      const ctxWorkerA = makeToolCtx(workerA.id, manager);
      const ctxLeaderA = makeToolCtx(leaderA.id, manager);
      const ctxWorkerB = makeToolCtx(workerB.id, manager);
      const ctxLeaderB = makeToolCtx(leaderB.id, manager);
      const ctxUnassigned = makeToolCtx(unassigned.id, manager);

      // 1. Dept A worker writes a new blackboard entry -> auto-bound to leaderA
      const writeA = await callToolForBot(ctxWorkerA, "blackboard_write", {
        key: "contract/dept-a-spec",
        title: "架构部契约",
        content: "v1 内容",
      });
      expect(writeA?.isError).toBeUndefined();
      const savedA = parseToolJson<{ entry: { ownerLeaderBotId?: string; ownerLeaderName?: string } }>(writeA).entry;
      expect(savedA.ownerLeaderBotId).toBe(leaderA.id);
      expect(savedA.ownerLeaderName).toBe(leaderA.name);

      // 2. Dept B worker CAN read both full entry and list summary with owner metadata
      const readOneB = await callToolForBot(ctxWorkerB, "blackboard_read", {
        key: "contract/dept-a-spec",
      });
      expect(readOneB?.isError).toBeUndefined();
      const parsedOne = parseToolJson<{ content: string; ownerLeaderBotId?: string }>(readOneB);
      expect(parsedOne.content).toBe("v1 内容");
      expect(parsedOne.ownerLeaderBotId).toBe(leaderA.id);

      const readListB = await callToolForBot(ctxWorkerB, "blackboard_read", {});
      expect(readListB?.isError).toBeUndefined();
      const listed = parseToolJson<{
        entries: Array<{ key: string; ownerLeaderBotId?: string; ownerLeaderName?: string }>;
      }>(readListB).entries;
      expect(listed[0]?.ownerLeaderBotId).toBe(leaderA.id);
      expect(listed[0]?.ownerLeaderName).toBe(leaderA.name);

      // 3. Dept B L1, Dept B worker, and unassigned worker CANNOT overwrite Dept A entry (403)
      for (const intruderCtx of [ctxLeaderB, ctxWorkerB, ctxUnassigned]) {
        const res = await callToolForBot(intruderCtx, "blackboard_write", {
          key: "contract/dept-a-spec",
          content: "恶意篡改",
        });
        expect(res?.isError).toBe(true);
        expect(res?.content[0]?.text).toContain("403 FORBIDDEN");
        expect(res?.content[0]?.text).toContain("跨部门仅支持只读，禁止覆盖");
      }
      expect(store.getBlackboardEntry("contract/dept-a-spec", workspaceId)?.content).toBe("v1 内容");

      // 4. Same-dept L1 CAN update Dept A entry and preserves ownerLeaderBotId
      const updateSameDept = await callToolForBot(ctxLeaderA, "blackboard_write", {
        key: "contract/dept-a-spec",
        content: "v2 同部门更新",
      });
      expect(updateSameDept?.isError).toBeUndefined();
      const updatedA = parseToolJson<{ entry: { content: string; ownerLeaderBotId?: string } }>(
        updateSameDept,
      ).entry;
      expect(updatedA.content).toBe("v2 同部门更新");
      expect(updatedA.ownerLeaderBotId).toBe(leaderA.id);

      // 5. Legacy entry without ownerLeaderBotId on disk authored by workerA -> lazy backfill + protected
      store.upsertBlackboardEntry({
        workspaceId,
        key: "legacy/dept-a-doc",
        title: "历史老契约",
        content: "历史内容",
        authorBotId: workerA.id,
        authorBotName: workerA.name,
      });
      const legacyRead = store.getBlackboardEntry("legacy/dept-a-doc", workspaceId);
      expect(legacyRead?.ownerLeaderBotId).toBe(leaderA.id);
      expect(legacyRead?.ownerLeaderName).toBe(leaderA.name);

      const legacyIntrude = await callToolForBot(ctxWorkerB, "blackboard_write", {
        key: "legacy/dept-a-doc",
        content: "覆盖历史文档",
      });
      expect(legacyIntrude?.isError).toBe(true);
      expect(legacyIntrude?.content[0]?.text).toContain("403 FORBIDDEN");

      // 6. L0 HTTP PUT with ownerLeaderBotId=null clears ownership & sets ownerCleared=true (no lazy backfill!)
      const clearReq = new Request("http://localhost/api/bots/blackboard", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId,
          key: "legacy/dept-a-doc",
          title: "公开化契约",
          content: "L0 已清空归属",
          authorBotId: workerA.id,
          ownerLeaderBotId: null,
        }),
      });
      const clearRes = await handleBotRoutes(clearReq, "/bots/blackboard", manager);
      expect(clearRes!.status).toBe(200);
      const clearedEntry = (await clearRes!.json()).data.entry;
      expect(clearedEntry.ownerLeaderBotId).toBeUndefined();
      expect(clearedEntry.ownerCleared).toBe(true);

      // Now Dept B CAN update the public entry, AND it stays public (not hijacked by Dept B!)
      const publicUpdate = await callToolForBot(ctxWorkerB, "blackboard_write", {
        key: "legacy/dept-a-doc",
        content: "公共文档由测试部补充",
      });
      expect(publicUpdate?.isError).toBeUndefined();
      const afterPublicUpdate = store.getBlackboardEntry("legacy/dept-a-doc", workspaceId);
      expect(afterPublicUpdate?.content).toBe("公共文档由测试部补充");
      expect(afterPublicUpdate?.ownerLeaderBotId).toBeUndefined();

      // 7. L0 HTTP PUT can also explicitly assign ownership to leaderB
      const assignReq = new Request("http://localhost/api/bots/blackboard", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId,
          key: "contract/dept-a-spec",
          content: "L0 转交测试部",
          ownerLeaderBotId: leaderB.id,
        }),
      });
      const assignRes = await handleBotRoutes(assignReq, "/bots/blackboard", manager);
      expect(assignRes!.status).toBe(200);
      const reassigned = (await assignRes!.json()).data.entry;
      expect(reassigned.ownerLeaderBotId).toBe(leaderB.id);
      expect(reassigned.ownerLeaderName).toBe(leaderB.name);
    } finally {
      await manager.stopAll();
    }
  });
});

describe("HUB-46 — Pillar 3: Two-Tier Global + Department Announcements, Bucketed Quotas & Anti-Tamper", () => {
  it("enforces independent 5-pinned quotas per bucket (global vs each dept) and filters visibility strictly by botDeptLeaderId", () => {
    const hubDir = makeTempDir("hub-46-ann-quota-");
    const annStore = new WorkspaceAnnouncementStore({
      hubDir,
      hasWorkspace: () => true,
    });

    // Fill global bucket to 5 pinned
    for (let i = 1; i <= MAX_ACTIVE_PINNED_ANNOUNCEMENTS; i++) {
      annStore.upsertAnnouncement(
        "ws-default",
        { key: `global/pin-${i}`, title: `全局置顶 ${i}`, body: "body", pinnedForNewBots: true, scope: "global" },
        { botId: "human", name: "Human" },
      );
    }
    expect(() =>
      annStore.upsertAnnouncement(
        "ws-default",
        { key: "global/pin-6", title: "超出全局", body: "body", pinnedForNewBots: true, scope: "global" },
        { botId: "human", name: "Human" },
      ),
    ).toThrow(AppError);

    // Dept A STILL has its own independent 5-pinned quota!
    for (let i = 1; i <= MAX_ACTIVE_PINNED_ANNOUNCEMENTS; i++) {
      const rec = annStore.upsertAnnouncement(
        "ws-default",
        {
          key: `dept-a/pin-${i}`,
          title: `架构部置顶 ${i}`,
          body: "dept a body",
          pinnedForNewBots: true,
          scope: "dept",
          ownerLeaderBotId: "leader-a",
          ownerLeaderName: "架构部L1",
        },
        { botId: "leader-a", name: "架构部L1" },
      );
      expect(rec.scope).toBe("dept");
      expect(rec.ownerLeaderBotId).toBe("leader-a");
    }
    // 6th pinned in Dept A -> 409 CONFLICT
    try {
      annStore.upsertAnnouncement(
        "ws-default",
        {
          key: "dept-a/pin-6",
          title: "超出架构部",
          body: "boom",
          pinnedForNewBots: true,
          scope: "dept",
          ownerLeaderBotId: "leader-a",
        },
        { botId: "leader-a", name: "架构部L1" },
      );
      expect.unreachable("should enforce dept-a 5 pinned cap");
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).status).toBe(409);
    }

    // Dept B ALSO has its own independent quota!
    const deptBRec = annStore.upsertAnnouncement(
      "ws-default",
      {
        key: "dept-b/pin-1",
        title: "测试部置顶 1",
        body: "dept b body",
        pinnedForNewBots: true,
        scope: "dept",
        ownerLeaderBotId: "leader-b",
        ownerLeaderName: "测试部L1",
      },
      { botId: "leader-b", name: "测试部L1" },
    );
    expect(deptBRec.scope).toBe("dept");

    // Visibility isolation:
    const seenByDeptA = annStore.peekUnreadForBot("ws-default", "worker-a", undefined, "leader-a");
    expect(seenByDeptA.some((a) => a.key === "global/pin-1")).toBe(true);
    expect(seenByDeptA.some((a) => a.key === "dept-a/pin-1")).toBe(true);
    expect(seenByDeptA.some((a) => a.key === "dept-b/pin-1")).toBe(false);

    const seenByDeptB = annStore.peekUnreadForBot("ws-default", "worker-b", undefined, "leader-b");
    expect(seenByDeptB.some((a) => a.key === "global/pin-1")).toBe(true);
    expect(seenByDeptB.some((a) => a.key === "dept-b/pin-1")).toBe(true);
    expect(seenByDeptB.some((a) => a.key === "dept-a/pin-1")).toBe(false);

    const seenByUnassigned = annStore.peekUnreadForBot("ws-default", "orphan", undefined, undefined);
    expect(seenByUnassigned.every((a) => (a.scope ?? "global") === "global")).toBe(true);
    expect(seenByUnassigned).toHaveLength(5);
  });

  it("injects dept announcements ONLY into own dept members, blocks cross-L1/L0 overwrite & delete (403), scopes autoWake to dept, and supports REST scope/owner filters", async () => {
    const prompts: Array<{ botId: string; channel: string; text: string }> = [];
    const { store, workDir, manager } = createTestManager({
      onPrompt: (botId, channel, text) => prompts.push({ botId, channel, text }),
    });
    const { workspaceId, leaderA, leadA, workerA, leaderB, workerB, unassigned } =
      setupDualDeptOrg(store, workDir);

    try {
      const ctxLeaderA = makeToolCtx(leaderA.id, manager);
      const ctxLeaderB = makeToolCtx(leaderB.id, manager);

      // 1. L0 publishes a global announcement
      manager.publishWorkspaceAnnouncement({
        workspaceId,
        key: "global/l0-rule",
        title: "全局铁律",
        body: "全员遵守",
        pinnedForNewBots: true,
        scope: "global",
        callerBotId: "human",
      });

      // 2. L1 A publishes a dept announcement via MCP publish_announcement(scope="dept")
      const mcpDeptPub = await callToolForBot(ctxLeaderA, "publish_announcement", {
        key: "dept/arch-onboarding",
        title: "架构部新人手册",
        body: "仅架构部内部可见的构建规范",
        pinnedForNewBots: true,
        scope: "dept",
        autoWake: false,
      });
      expect(mcpDeptPub?.isError).toBeUndefined();
      const deptAnn = parseToolJson<{
        announcement: { scope?: string; ownerLeaderBotId?: string; ownerLeaderName?: string };
      }>(mcpDeptPub).announcement;
      expect(deptAnn.scope).toBe("dept");
      expect(deptAnn.ownerLeaderBotId).toBe(leaderA.id);
      expect(deptAnn.ownerLeaderName).toBe(leaderA.name);

      // 3. L1 B CANNOT overwrite or delete L1 A's dept announcement OR L0's global announcement (403)
      const crossDeptOverwrite = await callToolForBot(ctxLeaderB, "publish_announcement", {
        key: "dept/arch-onboarding",
        title: "篡改架构部公告",
        body: "boom",
        scope: "dept",
      });
      expect(crossDeptOverwrite?.isError).toBe(true);
      expect(crossDeptOverwrite?.content[0]?.text).toContain("403 FORBIDDEN");

      const crossDeptDelete = await callToolForBot(ctxLeaderB, "publish_announcement", {
        key: "dept/arch-onboarding",
        delete: true,
      });
      expect(crossDeptDelete?.isError).toBe(true);
      expect(crossDeptDelete?.content[0]?.text).toContain("403 FORBIDDEN");

      const overwriteL0Global = await callToolForBot(ctxLeaderB, "publish_announcement", {
        key: "global/l0-rule",
        title: "篡改全局铁律",
        body: "boom",
        scope: "global",
      });
      expect(overwriteL0Global?.isError).toBe(true);
      expect(overwriteL0Global?.content[0]?.text).toContain("403 FORBIDDEN");

      const deleteL0Global = await callToolForBot(ctxLeaderB, "publish_announcement", {
        key: "global/l0-rule",
        delete: true,
      });
      expect(deleteL0Global?.isError).toBe(true);
      expect(deleteL0Global?.content[0]?.text).toContain("403 FORBIDDEN");

      // 4. Normal turn injection & check_mailbox:
      // - Dept A worker gets BOTH global (no scope attr) + dept A (with scope="dept" department="架构部L1")
      await manager.dispatchPrompt(workerA.id, "开始工作", "dashboard", "user");
      const promptA = prompts.find((p) => p.botId === workerA.id)!.text;
      expect(promptA).toContain('key="global/l0-rule"');
      expect(promptA).toContain('key="dept/arch-onboarding"');
      expect(promptA).toContain('scope="dept"');
      expect(promptA).toContain(`department=${JSON.stringify(leaderA.name)}`);

      // - Dept B worker gets ONLY global, NEVER Dept A's announcement!
      await manager.dispatchPrompt(workerB.id, "开始测试", "dashboard", "user");
      const promptB = prompts.find((p) => p.botId === workerB.id)!.text;
      expect(promptB).toContain('key="global/l0-rule"');
      expect(promptB).not.toContain('key="dept/arch-onboarding"');
      expect(promptB).not.toContain('scope="dept"');

      // - Unassigned worker via check_mailbox gets ONLY global, NEVER Dept A's announcement!
      const mbUnassigned = await callToolForBot(
        makeToolCtx(unassigned.id, manager),
        "check_mailbox",
        { markAsRead: true },
      );
      const parsedMb = parseToolJson<{ unreadAnnouncements: Array<{ key: string }> }>(mbUnassigned);
      expect(parsedMb.unreadAnnouncements.map((a) => a.key)).toEqual([
        "global/l0-rule",
      ]);

      // 5. Targeted autoWake on dept announcement wakes ONLY enabled Dept A members (leadA + workerA), never Dept B / unassigned!
      prompts.length = 0;
      const wakeRes = manager.publishWorkspaceAnnouncement({
        workspaceId,
        key: "dept/arch-urgent",
        title: "架构部紧急通知",
        body: "只唤醒架构部成员",
        pinnedForNewBots: false,
        scope: "dept",
        autoWake: true,
        callerBotId: leaderA.id,
      });
      expect(wakeRes.wakeScheduledCount).toBe(2); // leadA + workerA (leaderA excluded as publisher)
      await new Promise((r) => setTimeout(r, 80));

      const wokenBotIds = new Set(prompts.map((p) => p.botId));
      expect(wokenBotIds.has(leadA.id)).toBe(true);
      expect(wokenBotIds.has(workerA.id)).toBe(true);
      expect(wokenBotIds.has(leaderB.id)).toBe(false);
      expect(wokenBotIds.has(workerB.id)).toBe(false);
      expect(wokenBotIds.has(unassigned.id)).toBe(false);

      // 6. REST GET/PUT announcements with scope & ownerLeaderBotId
      const putDeptBReq = new Request(
        `http://localhost/api/workspaces/${workspaceId}/announcements/dept/qa-rule`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title: "测试部准则",
            body: "L0 代测试部发布",
            pinnedForNewBots: true,
            scope: "dept",
            ownerLeaderBotId: leaderB.id,
          }),
        },
      );
      const putDeptBRes = await handleWorkspaceRoutes(
        putDeptBReq,
        `/workspaces/${workspaceId}/announcements/dept/qa-rule`,
        manager,
      );
      expect(putDeptBRes!.status).toBe(200);
      expect((await putDeptBRes!.json()).data.announcement.ownerLeaderBotId).toBe(leaderB.id);

      const getDeptAReq = new Request(
        `http://localhost/api/workspaces/${workspaceId}/announcements?scope=dept&ownerLeaderBotId=${leaderA.id}`,
        { method: "GET" },
      );
      const getDeptARes = await handleWorkspaceRoutes(
        getDeptAReq,
        `/workspaces/${workspaceId}/announcements`,
        manager,
      );
      expect(getDeptARes!.status).toBe(200);
      const deptAList = (await getDeptARes!.json()).data.announcements as Array<{ key: string }>;
      expect(deptAList.map((a) => a.key).sort()).toEqual([
        "dept/arch-onboarding",
        "dept/arch-urgent",
      ]);

      // L0 DELETE succeeds on any dept announcement
      const delRes = manager.deleteWorkspaceAnnouncement({
        workspaceId,
        key: "dept/arch-onboarding",
        callerBotId: "human",
      });
      expect(delRes.deleted).toBe(true);
    } finally {
      await manager.stopAll();
    }
  });
});
