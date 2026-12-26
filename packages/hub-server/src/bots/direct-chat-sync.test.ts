import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ServerWebSocket } from "bun";
import { BotRuntimeManager, isFileWriteToolName } from "./manager.js";
import { BotStore } from "./store.js";
import type { WsBotSocketData } from "./types.js";
import { handleBotMcpRequest } from "../mcp/mcp-endpoint.js";
import { handleBotRoutes, handleBotWsMessage } from "../routes/bots.js";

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

describe("HUB-9 — Cross-tier direct chat sync protocol, MCP instructions, Codex read-only, fallback sync & /escalate", () => {
  it("resolves escalation targets within workspace with leader exemption, reportsTo priority, leader fallback, and cycle safety", async () => {
    const hubDir = makeTempDir("hub-direct-resolve-");
    const store = new BotStore(hubDir);
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      log: () => {},
      logError: () => {},
    });

    try {
      const wsA = manager.createWorkspace({ name: "项目 A" });
      const wsB = manager.createWorkspace({ name: "项目 B" });

      const leaderA = store.createBot({ workspaceId: wsA.id, name: "A-L1", tier: "leader", framework: "custom" });
      const leadA = store.createBot({
        workspaceId: wsA.id,
        name: "A-L2",
        tier: "lead",
        reportsTo: leaderA.id,
        framework: "custom",
      });
      const workerA = store.createBot({
        workspaceId: wsA.id,
        name: "A-L3",
        tier: "worker",
        reportsTo: leadA.id,
        framework: "custom",
      });
      const soloWorkerB = store.createBot({
        workspaceId: wsB.id,
        name: "B-Solo-L3",
        tier: "worker",
        framework: "custom",
      });

      // 1. L1 leader is exempt -> null
      expect(manager.resolveEscalationTarget(leaderA.id)).toBeNull();

      // 2. L3 resolves to enabled L2 with full chain [L2, L1]
      const targetL3 = manager.resolveEscalationTarget(workerA.id);
      expect(targetL3).toEqual({
        superiorBotId: leadA.id,
        superiorBotName: "A-L2",
        superiorTier: "lead",
        chain: [
          { botId: leadA.id, name: "A-L2", tier: "lead" },
          { botId: leaderA.id, name: "A-L1", tier: "leader" },
        ],
      });

      // 3. L2 resolves to L1
      expect(manager.resolveEscalationTarget(leadA.id)).toEqual({
        superiorBotId: leaderA.id,
        superiorBotName: "A-L1",
        superiorTier: "leader",
        chain: [{ botId: leaderA.id, name: "A-L1", tier: "leader" }],
      });

      // 4. Cross-workspace isolation: solo worker in wsB does NOT resolve to wsA's leader
      expect(manager.resolveEscalationTarget(soloWorkerB.id)).toBeNull();

      // 5. When L2 is paused, L3 falls back to enabled same-workspace L1 leader
      store.updateBot(leadA.id, { enabled: false });
      expect(manager.resolveEscalationTarget(workerA.id)).toEqual({
        superiorBotId: leaderA.id,
        superiorBotName: "A-L1",
        superiorTier: "leader",
        chain: [{ botId: leaderA.id, name: "A-L1", tier: "leader" }],
      });
    } finally {
      await manager.stopAll();
    }
  });

  it("injects <team_context> ONLY for non-leader human direct chats, enforces Codex report_first readOnlyScope=true, and skips internal/peer turns", async () => {
    const hubDir = makeTempDir("hub-direct-prompt-");
    const repoDir = makeTempDir("hub-direct-repo-");
    const store = new BotStore(hubDir);

    const captured: Array<{
      botId: string;
      channel: string;
      text: string;
      readOnlyScope?: boolean;
      editableDirs?: string[];
    }> = [];

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      createAdapter: (bot) => ({
        framework: bot.framework,
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input) => {
          captured.push({
            botId: bot.id,
            channel: input.channel ?? "",
            text: input.text,
            readOnlyScope: input.readOnlyScope,
            editableDirs: input.editableDirs,
          });
          return { finalText: "已处理", sessionId: `sid-${bot.id}` };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const ws = manager.createWorkspace({ name: "研发项目", rootDir: repoDir });
      const leader = store.createBot({
        workspaceId: ws.id,
        name: "架构师",
        tier: "leader",
        framework: "antigravity",
      });
      const codexWorker = store.createBot({
        workspaceId: ws.id,
        name: "后端Codex",
        tier: "worker",
        reportsTo: leader.id,
        framework: "codex",
        frameworkConfig: { workingDir: repoDir },
      });
      await manager.addProject(codexWorker.id, { workingDir: repoDir, activate: true });

      // 1. L1 leader human chat -> NO <team_context>
      await manager.dispatchPrompt(leader.id, "架构讨论", "dashboard", "dashboard-user");
      expect(captured.at(-1)?.text).not.toContain("<team_context");

      // 2. Codex worker default human direct chat -> injects report_first <team_context>, passes readOnlyScope=true to adapter WITHOUT polluting <workspace_scope>
      await manager.dispatchPrompt(codexWorker.id, "帮我看下这个接口并准备改", "dashboard", "dashboard-user");
      const r1 = captured.at(-1)!;
      expect(r1.text).toContain('<team_context bot="后端Codex"');
      expect(r1.text).toContain('policy="report_first"');
      expect(r1.text).toContain('superior="架构师"');
      expect(r1.text).toContain('<workspace_scope mode="guided_dirs"');
      expect(r1.text).not.toContain('<workspace_scope mode="read_only"');
      expect(r1.readOnlyScope).toBe(true);
      expect(r1.editableDirs).toEqual([]);

      // 3. Codex worker with direct_execute -> injects direct_execute <team_context> and readOnlyScope=false
      await manager.dispatchPrompt(
        codexWorker.id,
        "直接动手改完",
        "dashboard",
        "dashboard-user",
        undefined,
        undefined,
        { directPolicy: "direct_execute" },
      );
      const r2 = captured.at(-1)!;
      expect(r2.text).toContain('policy="direct_execute"');
      expect(r2.readOnlyScope).toBe(false);
      expect(r2.editableDirs?.length).toBe(1);

      // 4. Non-human peer/internal channels (mailbox / timer / scout / announcement) -> NO <team_context> and NO forced readOnlyScope
      for (const ch of ["mailbox", "timer", "scout", "announcement"] as const) {
        await manager.dispatchPrompt(codexWorker.id, `内部任务 ${ch}`, ch, "system");
        const r = captured.at(-1)!;
        expect(r.text).not.toContain("<team_context");
        expect(r.readOnlyScope).toBe(false);
      }
    } finally {
      await manager.stopAll();
    }
  });

  it("merges org + scout MCP initialize.instructions cleanly and omits instructions for standalone/leader bots without scout", async () => {
    const hubDir = makeTempDir("hub-direct-mcp-init-");
    const store = new BotStore(hubDir);
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      log: () => {},
      logError: () => {},
    });

    const mcpInit = async (botId: string) => {
      const res = await handleBotMcpRequest(
        new Request(`http://127.0.0.1/mcp/bots/${botId}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
        }),
        `/mcp/bots/${botId}`,
        manager,
      );
      return (await res!.json()) as { result: { instructions?: string } };
    };

    try {
      const wsSolo = manager.createWorkspace({ name: "独立项目" });
      const soloBot = store.createBot({ workspaceId: wsSolo.id, name: "独立Bot", tier: "worker", framework: "custom" });

      const wsTeam = manager.createWorkspace({ name: "团队项目" });
      const leader = store.createBot({ workspaceId: wsTeam.id, name: "总架构师", tier: "leader", framework: "custom" });
      const worker = store.createBot({
        workspaceId: wsTeam.id,
        name: "前端研发",
        tier: "worker",
        reportsTo: leader.id,
        framework: "custom",
      });

      // 1. Standalone worker gets no org/collab/scout instructions (only memory hint);
      //    L1 leader in a multi-bot team gets no org escalation contract, but does get collab channel boundary
      const soloInstr = (await mcpInit(soloBot.id)).result.instructions ?? "";
      const leaderInstr = (await mcpInit(leader.id)).result.instructions ?? "";
      expect(soloInstr).not.toContain("send_message");
      expect(soloInstr).not.toContain("协作渠道分工");
      expect(soloInstr).not.toContain("scout_run");
      expect(soloInstr).toContain("memory_remember");
      expect(leaderInstr).not.toContain("组织协作与上报契约");
      expect(leaderInstr).toContain("协作渠道分工");
      expect(leaderInstr).toContain("publish_announcement");
      expect(leaderInstr).not.toContain("scout_run");
      expect(leaderInstr).toContain("memory_remember");

      // 2. Worker with superior (scout unconfigured) -> org escalation + worker collab boundary (no L1-only announcement)
      const workerInit1 = (await mcpInit(worker.id)).result.instructions;
      expect(workerInit1).toContain("组织协作与上报契约");
      expect(workerInit1).toContain("总架构师");
      expect(workerInit1).toContain("send_message");
      expect(workerInit1).toContain("协作渠道分工");
      expect(workerInit1).toContain("post_group_message");
      expect(workerInit1).not.toContain("publish_announcement");

      // 3. Configure scout -> worker initialize merges org + scout with "\n\n"
      manager.scout.saveConfig({
        enabled: true,
        defaultProvider: "local-test",
        providers: [
          {
            name: "local-test",
            baseUrl: "http://127.0.0.1:18080/v1",
            defaultModel: "fast-model",
            models: [{ id: "fast-model" }],
            localOnly: true,
          },
        ],
      });
      const workerInit2 = (await mcpInit(worker.id)).result.instructions;
      expect(workerInit2).toContain("总架构师");
      expect(workerInit2).toContain("scout_run");
      expect(workerInit2).toContain("\n\n");
    } finally {
      await manager.stopAll();
    }
  });

  it("auto-sends passive [直聊变更同步] report when file-write tool runs without notifying superior, skips when already notified or read-only or locked", async () => {
    const hubDir = makeTempDir("hub-direct-fallback-");
    const store = new BotStore(hubDir);
    let locked = false;
    let scenario: "write_silent" | "write_notified" | "read_only" | "write_locked" = "write_silent";

    const manager: BotRuntimeManager = new BotRuntimeManager({
      store,
      isHubLocked: () => locked,
      createAdapter: (bot) => ({
        framework: "antigravity",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (_input, onEvent) => {
          if (bot.tier === "worker") {
            if (scenario === "read_only") {
              onEvent?.({ type: "tool_start", toolId: "t1", name: "default_api:read_file" });
              onEvent?.({ type: "tool_end", toolId: "t1", ok: true });
            } else {
              onEvent?.({ type: "tool_start", toolId: "t2", name: "default_api:edit_file" });
              onEvent?.({ type: "tool_end", toolId: "t2", ok: true });
              if (scenario === "write_notified") {
                const sup = store.findBotByIdOrName("L1-Boss")!;
                manager.sendMailboxMessage({
                  fromBotId: bot.id,
                  to: sup.id,
                  kind: "report",
                  deliveryMode: "passive",
                  subject: "手动同步",
                  body: "已主动汇报",
                });
              }
            }
          }
          return { finalText: "修改已完成", sessionId: `sid-${bot.id}` };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      expect(isFileWriteToolName("default_api:edit_file")).toBe(true);
      expect(isFileWriteToolName("Edit")).toBe(true);
      expect(isFileWriteToolName("Write")).toBe(true);
      expect(isFileWriteToolName("read_file")).toBe(false);
      expect(isFileWriteToolName("blackboard_write")).toBe(false);

      const leader = store.createBot({ name: "L1-Boss", tier: "leader", framework: "antigravity" });
      const worker = store.createBot({
        name: "L3-Dev",
        tier: "worker",
        reportsTo: leader.id,
        framework: "antigravity",
      });

      // 1. Read-only tool -> NO fallback mail
      scenario = "read_only";
      await manager.dispatchPrompt(worker.id, "查一下代码", "dashboard", "dashboard-user");
      expect(store.listMailboxMessages(leader.id, { status: "all" })).toHaveLength(0);

      // 2. Write tool without notifying superior -> auto-sends 1 passive [直聊变更同步] report (zero wakeup)
      scenario = "write_silent";
      await manager.dispatchPrompt(worker.id, "改一下按钮", "dashboard", "dashboard-user", undefined, undefined, {
        directPolicy: "direct_execute",
      });
      const mailsAfterSilent = store.listMailboxMessages(leader.id, { status: "all" });
      expect(mailsAfterSilent).toHaveLength(1);
      expect(mailsAfterSilent[0]?.deliveryMode).toBe("passive");
      expect(mailsAfterSilent[0]?.kind).toBe("report");
      expect(mailsAfterSilent[0]?.subject).toContain("[直聊变更同步]");
      expect(store.countUnreadWakeupMailbox(leader.id)).toBe(0);

      // 3. Write tool WITH explicit send_message to superior -> NO duplicate fallback mail
      scenario = "write_notified";
      await manager.dispatchPrompt(worker.id, "再改一下", "dashboard", "dashboard-user", undefined, undefined, {
        directPolicy: "direct_execute",
      });
      const mailsAfterNotified = store.listMailboxMessages(leader.id, { status: "all" });
      expect(mailsAfterNotified).toHaveLength(2); // 1 from step 2 + 1 manual from step 3 (no extra fallback)
      expect(mailsAfterNotified[1]?.subject).toBe("手动同步");

      // 4. Write tool while Hub is locked -> NO fallback mail
      locked = true;
      scenario = "write_locked";
      await manager.dispatchPrompt(worker.id, "锁态修改", "dashboard", "dashboard-user");
      expect(store.listMailboxMessages(leader.id, { status: "all" })).toHaveLength(2);
    } finally {
      await manager.stopAll();
    }
  });

  it("propagates directPolicy through queue, WS send, chat/stream, test-message, and validates POST /api/bots/:botId/escalate (201/400/404/423)", async () => {
    const hubDir = makeTempDir("hub-direct-routes-");
    const store = new BotStore(hubDir);
    let locked = false;

    const seenPolicies: Array<{ botId: string; text: string; isDirectExecute: boolean }> = [];
    const releaseFirstTurn: { fn: (() => void) | null } = { fn: null };
    let blockFirstTurn = false;

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => locked,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input) => {
          if (bot.tier === "worker") {
            seenPolicies.push({
              botId: bot.id,
              text: input.text,
              isDirectExecute: input.text.includes('policy="direct_execute"'),
            });
            if (blockFirstTurn) {
              blockFirstTurn = false;
              await new Promise<void>((r) => {
                releaseFirstTurn.fn = r;
              });
            }
          }
          return { finalText: "方案已给出：建议新增索引优化查询。", sessionId: `sid-${bot.id}` };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const leader = store.createBot({ name: "L1-Arch", tier: "leader", framework: "custom" });
      const worker = store.createBot({
        name: "L3-Backend",
        tier: "worker",
        reportsTo: leader.id,
        framework: "custom",
      });

      // 1. POST /bots/:botId/test-message with directPolicy="direct_execute"
      const testMsgRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/${worker.id}/test-message`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: "直做测试", directPolicy: "direct_execute" }),
        }),
        `/bots/${worker.id}/test-message`,
        manager,
        "req_tm_1",
      );
      expect(testMsgRes?.status).toBe(200);
      expect(seenPolicies.at(-1)?.isDirectExecute).toBe(true);

      // 2. POST /bots/:botId/chat/stream with directPolicy="direct_execute"
      const streamRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/${worker.id}/chat/stream`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: "流式直做", directPolicy: "direct_execute" }),
        }),
        `/bots/${worker.id}/chat/stream`,
        manager,
        "req_cs_1",
      );
      expect(streamRes?.status).toBe(200);
      await streamRes!.text();
      expect(seenPolicies.at(-1)?.isDirectExecute).toBe(true);

      // 3. Queue + WS send directPolicy preservation while busy -> drains with direct_execute!
      blockFirstTurn = true;
      const firstPromise = manager.dispatchPrompt(worker.id, "第一轮占位", "dashboard", "dashboard-user");
      await new Promise((r) => setTimeout(r, 20));

      const queueRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/${worker.id}/queue`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: "排队直做", deliveryMode: "queue", directPolicy: "direct_execute" }),
        }),
        `/bots/${worker.id}/queue`,
        manager,
        "req_q_1",
      );
      expect(queueRes?.status).toBe(201);
      const qJson = (await queueRes!.json()) as { data: { item?: { directPolicy?: string } } };
      expect(qJson.data.item?.directPolicy).toBe("direct_execute");

      // WS send with directPolicy="direct_execute"
      const wsSent: unknown[] = [];
      const fakeWs = {
        data: { botId: worker.id },
        send: (payload: string) => wsSent.push(JSON.parse(payload)),
        close: () => {},
      } as unknown as ServerWebSocket<WsBotSocketData>;
      handleBotWsMessage(
        fakeWs,
        JSON.stringify({ type: "send", text: "WS排队直做", deliveryMode: "queue", directPolicy: "direct_execute" }),
        manager,
      );
      expect(manager.getBotQueueState(worker.id).items[1]?.directPolicy).toBe("direct_execute");

      // Release blocking turn and wait for both queued messages to drain
      releaseFirstTurn.fn?.();
      await firstPromise;
      const deadline = Date.now() + 2000;
      while (seenPolicies.length < 5 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(seenPolicies.slice(-2).every((s) => s.isDirectExecute)).toBe(true);

      // 4. POST /api/bots/:botId/escalate -> 201 Created with proposal mail & ApiEnvelope
      const botMsg = store.listMessages(worker.id, 50).find((m) => m.role === "bot")!;
      const escRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/${worker.id}/escalate`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Request-Id": "req_esc_201" },
          body: JSON.stringify({
            messageId: botMsg.id,
            summary: "老板已看方案，请架构师统筹立项",
            deliveryMode: "wakeup",
          }),
        }),
        `/bots/${worker.id}/escalate`,
        manager,
        "req_esc_201",
      );
      expect(escRes?.status).toBe(201);
      expect(escRes?.headers.get("X-Request-Id")).toBe("req_esc_201");
      const escJson = (await escRes!.json()) as {
        ok: boolean;
        requestId: string;
        data: {
          mail: { kind: string; deliveryMode: string; body: string };
          delivered: boolean;
          waking: boolean;
          superiorBotId: string;
          superiorBotName: string;
          superiorTier: string;
          chain: Array<{ botId: string; name: string; tier: string }>;
        };
      };
      expect(escJson.ok).toBe(true);
      expect(escJson.data.delivered).toBe(true);
      expect(escJson.data.waking).toBe(true);
      expect(escJson.data.mail.kind).toBe("proposal");
      expect(escJson.data.mail.deliveryMode).toBe("wakeup");
      expect(escJson.data.mail.body).toContain("建议新增索引优化查询");
      expect(escJson.data.superiorBotId).toBe(leader.id);
      expect(escJson.data.superiorBotName).toBe("L1-Arch");
      expect(escJson.data.chain).toEqual([{ botId: leader.id, name: "L1-Arch", tier: "leader" }]);
      await manager.waitForIdleMailboxWakes(2000);

      // 5. Validation & error cases: missing both fields (400), bad messageId (400), L1 no superior (400), missing bot (404), locked (423)
      const emptyEsc = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/${worker.id}/escalate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        }),
        `/bots/${worker.id}/escalate`,
        manager,
        "req_esc_empty",
      );
      expect(emptyEsc?.status).toBe(400);

      const badMsgEsc = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/${worker.id}/escalate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ messageId: "m-does-not-exist" }),
        }),
        `/bots/${worker.id}/escalate`,
        manager,
        "req_esc_badmsg",
      );
      expect(badMsgEsc?.status).toBe(400);

      const leaderEsc = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/${leader.id}/escalate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ summary: "L1 尝试自报" }),
        }),
        `/bots/${leader.id}/escalate`,
        manager,
        "req_esc_l1",
      );
      expect(leaderEsc?.status).toBe(400);

      const missingBotEsc = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/bot-missing/escalate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ summary: "不存在的Bot" }),
        }),
        `/bots/bot-missing/escalate`,
        manager,
        "req_esc_404",
      );
      expect(missingBotEsc?.status).toBe(404);
      expect(((await missingBotEsc!.json()) as { error: { code: string } }).error.code).toBe("BOT_NOT_FOUND");

      locked = true;
      const lockedEsc = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/${worker.id}/escalate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ summary: "锁态转报" }),
        }),
        `/bots/${worker.id}/escalate`,
        manager,
        "req_esc_423",
      );
      expect(lockedEsc?.status).toBe(423);
      expect(((await lockedEsc!.json()) as { error: { code: string } }).error.code).toBe("HUB_LOCKED");
    } finally {
      await manager.stopAll();
    }
  });
});
