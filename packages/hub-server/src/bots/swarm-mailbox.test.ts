import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BotRuntimeManager } from "./manager.js";
import { BotStore } from "./store.js";
import { callToolForBot, listToolsForBot } from "../mcp/tool-groups.js";
import { handleBotRoutes } from "../routes/bots.js";
import { handleWorkspaceRoutes } from "../routes/workspaces.js";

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

describe("Three-Tier Hierarchical Swarm (Leader -> Lead -> Worker) & Async Mailbox", () => {
  it("exposes tiered MCP tools by role, lets Leader recruit Lead & Worker, dispatches tasks via async mailbox wakeup, and reports back", async () => {
    const hubDir = makeTempDir("hub-swarm-3tier-");
    const workDir = makeTempDir("hub-swarm-work-");
    const store = new BotStore(hubDir);

    const wokenPrompts: Array<{ botName: string; channel: string; text: string }> = [];

    const manager = new BotRuntimeManager({
      store,
      maxStaffBots: 5,
      maxAutoWakeHops: 4,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sess-${bot.id}` }),
        sendPrompt: async (input) => {
          wokenPrompts.push({
            botName: bot.name,
            channel: input.channel ?? "",
            text: input.text,
          });

          // When Worker receives a `<teammate_message>` from Frontend Lead, it decides to update task status and reply via `send_message`
          if (bot.name === "UI 组件员工" && input.channel === "mailbox") {
            const taskMatch = /task_id="(task-[a-z0-9-]+)"/i.exec(input.text);
            if (taskMatch) {
              await callToolForBot(
                {
                  botId: bot.id,
                  manager,
                  restartHandler: () => ({ accepted: false, message: "noop" }),
                  isHubLocked: () => false,
                },
                "update_task_status",
                {
                  taskId: taskMatch[1],
                  status: "completed",
                  resultSummary: "已完成多目录胶囊与邮箱徽标组件",
                },
              );
              await callToolForBot(
                {
                  botId: bot.id,
                  manager,
                  restartHandler: () => ({ accepted: false, message: "noop" }),
                  isHubLocked: () => false,
                },
                "send_message",
                {
                  to: "前端负责人",
                  kind: "report",
                  subject: "组件开发完成汇报",
                  body: "所有测试已通过，代码位于 packages/hub-web",
                  taskId: taskMatch[1],
                },
              );
            }
          }
          return { finalText: `[${bot.name}] 已处理`, sessionId: `sess-${bot.id}` };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      // 1. Create L1 Leader Bot
      const leader = await manager.createBot({
        name: "总架构领导人",
        tier: "leader",
        roleTitle: "全局总控 Leader",
        framework: "custom",
        frameworkConfig: { workingDir: workDir, endpointOrCommand: "noop" },
      });

      const leaderTools = listToolsForBot({
        botId: leader.bot.id,
        manager,
        restartHandler: () => ({ accepted: false, message: "noop" }),
      }).map((t) => t.name);
      expect(leaderTools).toContain("recruit_agent");
      expect(leaderTools).toContain("assign_team_role");
      expect(leaderTools).toContain("create_team_task");
      expect(leaderTools).toContain("send_message");

      // 2. Leader dynamically recruits an L2 Lead (`前端负责人`) and an L3 Worker (`UI 组件员工` reporting to `前端负责人`)
      const recruitLeadRes = await callToolForBot(
        {
          botId: leader.bot.id,
          manager,
          restartHandler: () => ({ accepted: false, message: "noop" }),
          isHubLocked: () => false,
        },
        "recruit_agent",
        {
          name: "前端负责人",
          tier: "lead",
          roleTitle: "桌面端负责人",
          description: "负责前端任务拆解与验收",
          guidedDirs: [workDir],
        },
      );
      expect(recruitLeadRes?.isError).toBeUndefined();
      const leadInfo = JSON.parse(recruitLeadRes!.content[0]!.text!) as { botId: string; reportsTo: string };
      expect(leadInfo.reportsTo).toBe(leader.bot.id);

      const recruitWorkerRes = await callToolForBot(
        {
          botId: leader.bot.id,
          manager,
          restartHandler: () => ({ accepted: false, message: "noop" }),
          isHubLocked: () => false,
        },
        "recruit_agent",
        {
          name: "UI 组件员工",
          tier: "worker",
          roleTitle: "React 组件工程师",
          reportsTo: "前端负责人",
          guidedDirs: [workDir],
        },
      );
      expect(recruitWorkerRes?.isError).toBeUndefined();
      const workerInfo = JSON.parse(recruitWorkerRes!.content[0]!.text!) as { botId: string; reportsTo: string };
      expect(workerInfo.reportsTo).toBe(leadInfo.botId);

      // Verify tiered tool visibility: Lead has `create_team_task` but NOT `recruit_agent`; Worker has neither
      const leadTools = listToolsForBot({
        botId: leadInfo.botId,
        manager,
        restartHandler: () => ({ accepted: false, message: "noop" }),
      }).map((t) => t.name);
      expect(leadTools).toContain("create_team_task");
      expect(leadTools).not.toContain("recruit_agent");

      const workerTools = listToolsForBot({
        botId: workerInfo.botId,
        manager,
        restartHandler: () => ({ accepted: false, message: "noop" }),
      }).map((t) => t.name);
      expect(workerTools).toContain("send_message");
      expect(workerTools).not.toContain("create_team_task");
      expect(workerTools).not.toContain("recruit_agent");

      // L2 Lead attempting to call `recruit_agent` directly is strictly forbidden
      const forbiddenRecruit = await callToolForBot(
        {
          botId: leadInfo.botId,
          manager,
          restartHandler: () => ({ accepted: false, message: "noop" }),
          isHubLocked: () => false,
        },
        "recruit_agent",
        { name: "越权员工", tier: "worker" },
      );
      expect(forbiddenRecruit?.isError).toBe(true);
      expect(forbiddenRecruit?.content[0]?.text).toContain("仅 L1 领导人");

      // 3. L2 Lead creates a task for its direct-report Worker -> triggers async mailbox delivery + reactive wakeup chain!
      const createTaskRes = await callToolForBot(
        {
          botId: leadInfo.botId,
          manager,
          restartHandler: () => ({ accepted: false, message: "noop" }),
          isHubLocked: () => false,
        },
        "create_team_task",
        {
          title: "实现侧栏三层组织树",
          description: "按 leader / lead / worker 分组展示",
          acceptance: "bun test 全过",
          assignee: "UI 组件员工",
          guidedDirs: [workDir],
        },
      );
      expect(createTaskRes?.isError).toBeUndefined();

      // Wait deterministically for async reactive mailbox wakeups (Lead -> Worker assign -> Lead report)
      await manager.waitForIdleMailboxWakes();

      expect(wokenPrompts.map((p) => `${p.botName}:${p.channel}`)).toEqual([
        "UI 组件员工:mailbox",
        "前端负责人:mailbox",
      ]);

      const tasks = store.listSwarmTasks();
      expect(tasks).toHaveLength(1);
      expect(tasks[0]!.status).toBe("completed");
      expect(tasks[0]!.resultSummary).toContain("已完成多目录胶囊与邮箱徽标组件");

      // 4. Verify reporting cycle rejection via REST PATCH
      const cycleRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/bots/${leadInfo.botId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reportsTo: workerInfo.botId }),
        }),
        `/bots/${leadInfo.botId}`,
        manager,
      );
      expect(cycleRes!.status).toBe(400);
      const cycleJson = (await cycleRes!.json()) as { ok: boolean; error: { code: string; message: string } };
      expect(cycleJson.ok).toBe(false);
      expect(cycleJson.error.message).toContain("循环引用");
    } finally {
      await manager.stopAll();
    }
  });

  it("enforces ping-pong hop budget so endless back-and-forth send_message loops pause auto-wakeup safely", async () => {
    const hubDir = makeTempDir("hub-swarm-hop-");
    const store = new BotStore(hubDir);
    let wakeExecutions = 0;

    const manager = new BotRuntimeManager({
      store,
      maxAutoWakeHops: 3,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `s-${bot.id}` }),
        sendPrompt: async () => {
          wakeExecutions++;
          const peer = bot.name === "AgentAlpha" ? "AgentBeta" : "AgentAlpha";
          manager.sendMailboxMessage({
            fromBotId: bot.id,
            to: peer,
            kind: "ask",
            subject: `ping-${wakeExecutions}`,
            body: "无限互发测试",
          });
          return { finalText: "pinged" };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const a = await manager.createBot({
        name: "AgentAlpha",
        tier: "lead",
        framework: "custom",
        frameworkConfig: { endpointOrCommand: "noop" },
      });
      await manager.createBot({
        name: "AgentBeta",
        tier: "lead",
        framework: "custom",
        frameworkConfig: { endpointOrCommand: "noop" },
      });

      // Kick off hop 1: Alpha -> Beta
      const first = manager.sendMailboxMessage({
        fromBotId: a.bot.id,
        to: "AgentBeta",
        kind: "ask",
        subject: "start",
        body: "开始互问",
      });
      expect(first.autoWakeScheduled).toBe(true);

      await manager.waitForIdleMailboxWakes();

      // With maxAutoWakeHops = 3: hop 1 wakes Beta, Beta sends hop 2 waking Alpha, Alpha sends hop 3 waking Beta,
      // Beta sends hop 4 (> 3) which lands in Alpha's inbox WITHOUT auto-waking!
      expect(wakeExecutions).toBe(3);
      expect(store.countUnreadMailbox(a.bot.id)).toBe(1);
    } finally {
      await manager.stopAll();
    }
  });

  it("isolates org-chart, mailbox, tasks, and blackboard strictly across top-level workspaces (zero cross-project contamination)", async () => {
    const hubDir = makeTempDir("hub-ws-isolation-");
    const store = new BotStore(hubDir);
    const wokenBots: string[] = [];

    const manager = new BotRuntimeManager({
      store,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sess-${bot.id}` }),
        sendPrompt: async () => {
          wokenBots.push(`${bot.workspaceId}:${bot.name}`);
          return { finalText: "ok" };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      // 1. Default workspace ("ws-default") exists automatically; rename it to "ops-server" and create "hub-bot"
      expect(manager.listWorkspaces()).toHaveLength(1);
      expect(manager.listWorkspaces()[0]!.id).toBe("ws-default");

      const renameRes = await handleWorkspaceRoutes(
        new Request("http://127.0.0.1/workspaces/ws-default", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "ops-server", rootDir: "/repo/ops-server" }),
        }),
        "/workspaces/ws-default",
        manager,
      );
      expect(renameRes!.status).toBe(200);

      const createWsRes = await handleWorkspaceRoutes(
        new Request("http://127.0.0.1/workspaces", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "hub-bot", rootDir: "/repo/hub-bot" }),
        }),
        "/workspaces",
        manager,
      );
      expect(createWsRes!.status).toBe(201);
      const createdWsBody = (await createWsRes!.json()) as {
        ok: true;
        data: { workspace: { id: string; name: string } };
      };
      const hubWsId = createdWsBody.data.workspace.id;

      // 2. Create identically-named Agents ("项目架构师" & "前端负责人") in BOTH projects!
      const opsLeader = await manager.createBot({
        workspaceId: "ws-default",
        name: "项目架构师",
        tier: "leader",
        framework: "custom",
        frameworkConfig: { endpointOrCommand: "noop" },
      });
      const opsLead = await manager.createBot({
        workspaceId: "ws-default",
        name: "前端负责人",
        tier: "lead",
        reportsTo: opsLeader.bot.id,
        framework: "custom",
        frameworkConfig: { endpointOrCommand: "noop" },
      });

      const hubLeader = await manager.createBot({
        workspaceId: hubWsId,
        name: "项目架构师",
        tier: "leader",
        framework: "custom",
        frameworkConfig: { endpointOrCommand: "noop" },
      });
      const hubLead = await manager.createBot({
        workspaceId: hubWsId,
        name: "前端负责人",
        tier: "lead",
        reportsTo: hubLeader.bot.id,
        framework: "custom",
        frameworkConfig: { endpointOrCommand: "noop" },
      });

      const opsLeaderCtx = {
        botId: opsLeader.bot.id,
        manager,
        restartHandler: () => ({ accepted: false, message: "noop" }),
        isHubLocked: () => false,
      };
      const hubLeaderCtx = {
        botId: hubLeader.bot.id,
        manager,
        restartHandler: () => ({ accepted: false, message: "noop" }),
        isHubLocked: () => false,
      };

      // 3. `get_org_chart` called by ops-server Leader ONLY sees ops-server bots (zero leakage)
      const opsOrgRes = await callToolForBot(opsLeaderCtx, "get_org_chart", {});
      const opsOrg = JSON.parse(opsOrgRes!.content[0]!.text!) as {
        workspaceId: string;
        leaders: Array<{ botId: string }>;
        leads: Array<{ botId: string }>;
      };
      expect(opsOrg.workspaceId).toBe("ws-default");
      expect(opsOrg.leaders.map((b) => b.botId)).toEqual([opsLeader.bot.id]);
      expect(opsOrg.leads.map((b) => b.botId)).toEqual([opsLead.bot.id]);

      // 4. Same-name `send_message(to="前端负责人")` routes strictly inside ops-server!
      const mailRes = await callToolForBot(opsLeaderCtx, "send_message", {
        to: "前端负责人",
        body: "请检查 sant-ops 登录页",
      });
      expect(mailRes?.isError).toBeUndefined();
      await manager.waitForIdleMailboxWakes();
      expect(wokenBots).toEqual(["ws-default:前端负责人"]);
      expect(store.listMailboxMessages(hubLead.bot.id)).toHaveLength(0);

      // 5. Explicit cross-project ID access (`opsLeader -> hubLead.bot.id`) is blocked with FORBIDDEN!
      const crossMail = await callToolForBot(opsLeaderCtx, "send_message", {
        to: hubLead.bot.id,
        body: "越界投递测试",
      });
      expect(crossMail?.isError).toBe(true);
      expect(crossMail?.content[0]?.text).toContain("禁止跨项目");

      const crossTask = await callToolForBot(opsLeaderCtx, "create_team_task", {
        title: "越界派单测试",
        assignee: hubLead.bot.id,
      });
      expect(crossTask?.isError).toBe(true);
      expect(crossTask?.content[0]?.text).toContain("禁止跨项目");

      // 6. Blackboard keys with identical names in two projects never collide or leak
      await callToolForBot(opsLeaderCtx, "blackboard_write", {
        key: "contract/api",
        content: "Go Gin Envelope",
      });
      await callToolForBot(hubLeaderCtx, "blackboard_write", {
        key: "contract/api",
        content: "Bun ApiEnvelope",
      });

      const opsBb = await callToolForBot(opsLeaderCtx, "blackboard_read", { key: "contract/api" });
      const hubBb = await callToolForBot(hubLeaderCtx, "blackboard_read", { key: "contract/api" });
      expect(opsBb?.content[0]?.text).toContain("Go Gin Envelope");
      expect(opsBb?.content[0]?.text).not.toContain("Bun ApiEnvelope");
      expect(hubBb?.content[0]?.text).toContain("Bun ApiEnvelope");
      expect(hubBb?.content[0]?.text).not.toContain("Go Gin Envelope");

      // 7. Deleting a non-empty workspace is rejected with 409 CONFLICT; succeeds once empty
      const delBlocked = await handleWorkspaceRoutes(
        new Request(`http://127.0.0.1/workspaces/${hubWsId}`, { method: "DELETE" }),
        `/workspaces/${hubWsId}`,
        manager,
      );
      expect(delBlocked!.status).toBe(409);

      await manager.deleteBot(hubLead.bot.id);
      await manager.deleteBot(hubLeader.bot.id);

      const delOk = await handleWorkspaceRoutes(
        new Request(`http://127.0.0.1/workspaces/${hubWsId}`, { method: "DELETE" }),
        `/workspaces/${hubWsId}`,
        manager,
      );
      expect(delOk!.status).toBe(200);
      expect(manager.listWorkspaces()).toHaveLength(1);
    } finally {
      await manager.stopAll();
    }
  });
});
