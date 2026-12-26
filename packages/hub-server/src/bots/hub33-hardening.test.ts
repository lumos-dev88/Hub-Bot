import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "bun";
import { AcpAdapter } from "../adapters/acp-adapter.js";
import type { BotChannelRunner } from "../channels/contract.js";
import { AppError } from "../core/http.js";
import { startHttpServer } from "../http-server.js";
import {
  MAX_MCP_TOOL_NAME_LENGTH,
  buildNamespacedMcpToolName,
  normalizeMcpToolName,
} from "../mcp/gateway.js";
import { handleBotMcpRequest } from "../mcp/mcp-endpoint.js";
import { callToolForBot } from "../mcp/tool-groups.js";
import type { NodeBotView } from "../nodes/types.js";
import { closeAllBotWebSockets } from "../routes/bots.js";
import { requestHubRestart } from "./hub-restart.js";
import { BotRuntimeManager } from "./manager.js";
import { BotStore } from "./store.js";
import type { BotAgentAdapter, NormalizedAgentEvent, WsBotSocketData } from "./types.js";

const tempDirs: string[] = [];
const activeManagers: BotRuntimeManager[] = [];
const activeServers: Array<Server<WsBotSocketData>> = [];
const activeMockServers: Array<Server<undefined>> = [];
const activeSockets: WebSocket[] = [];
const activeAdapters: AcpAdapter[] = [];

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

async function waitFor(check: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  if (!check()) {
    throw new Error(`waitFor timed out after ${timeoutMs}ms`);
  }
}

function createFakeChannelRunner(
  botId: string,
  channelType: "dingtalk" | "feishu",
  sentLog: Array<{ channel: string; text: string; to?: string }>,
  connected = true,
): BotChannelRunner {
  return {
    botId,
    channelType,
    start: () => {},
    stop: () => {},
    status: { connected },
    sendText: async (text: string, to?: string) => {
      sentLog.push({ channel: channelType, text, to });
    },
  };
}

function writeMockAcpServerScript(dir: string): string {
  const scriptPath = path.join(dir, "mock-acp-hub33.mjs");
  const code = `
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

let pendingSleepTimer = null;

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (msg.method === "session/cancel") {
    if (pendingSleepTimer) {
      clearTimeout(pendingSleepTimer);
      pendingSleepTimer = null;
    }
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { promptCapabilities: { image: true } },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "acp-hub33-sess-1" },
    });
    return;
  }

  if (msg.method === "session/prompt") {
    const blocks = msg.params?.prompt ?? [];
    const text = blocks.map((b) => b.text || "").join("\\n");

    if (text.includes("CMD:SET_USAGE:")) {
      const m = /CMD:SET_USAGE:(\\d+):(\\d+)/.exec(text);
      const used = Number(m[1]);
      const size = Number(m[2]);
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "usage_update", used, size } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "usage-updated" } } },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.includes("CMD:CLIFF_DROP")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "usage_update", used: 12000, size: 100000 } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "after-compaction" } } },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.includes("CMD:SLEEP:")) {
      const m = /CMD:SLEEP:(\\d+)/.exec(text);
      const delay = Number(m[1]);
      pendingSleepTimer = setTimeout(() => {
        pendingSleepTimer = null;
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "woke-after-sleep" } } },
        });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }, delay);
      return;
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;
  fs.writeFileSync(scriptPath, code, "utf-8");
  return scriptPath;
}

afterEach(async () => {
  closeAllBotWebSockets();
  while (activeAdapters.length > 0) {
    try {
      await activeAdapters.pop()!.stop();
    } catch {
      // ignore
    }
  }
  while (activeSockets.length > 0) {
    try {
      activeSockets.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (activeServers.length > 0) {
    try {
      activeServers.pop()!.stop(true);
    } catch {
      // ignore
    }
  }
  while (activeMockServers.length > 0) {
    try {
      activeMockServers.pop()!.stop(true);
    } catch {
      // ignore
    }
  }
  while (activeManagers.length > 0) {
    try {
      await activeManagers.pop()!.stopAll();
    } catch {
      // ignore
    }
  }
  restoreEnv();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("HUB-33 — Async Channel Reply, ACP Compaction Cliff, >64 MCP Tool Normalization & Edge Reconnect Grace", () => {
  it("routes send_channel_reply across group/mailbox/timer/scout async turns, honors explicit channel & to, and enforces 423 HUB_LOCKED", async () => {
    const hubDir = makeTempDir("hub33-channel-reply-");
    const store = new BotStore(hubDir);
    let locked = false;
    const sentLog: Array<{ channel: string; text: string; to?: string }> = [];

    const leader = store.createBot({
      name: "架构师L1",
      tier: "leader",
      framework: "codex",
      frameworkConfig: { workingDir: hubDir },
    });
    const worker = store.createBot({
      name: "后端L3",
      tier: "worker",
      reportsTo: leader.id,
      framework: "codex",
      frameworkConfig: { workingDir: hubDir },
    });

    store.saveWechatAccount(leader.id, {
      accountId: "wx-acc-33",
      token: "wx-tok-33",
      baseUrl: "https://wx.mock.local",
      userId: "wx-boss-1",
      savedAt: new Date().toISOString(),
    });
    store.saveDingTalkCredentials(leader.id, {
      clientId: "dt-id",
      clientSecret: "dt-secret",
    });
    store.saveFeishuCredentials(leader.id, {
      appId: "fs-app",
      appSecret: "fs-secret",
    });
    store.saveFeishuCredentials(worker.id, {
      appId: "fs-app-w",
      appSecret: "fs-secret-w",
    });

    const turnActionByChannel = new Map<string, () => Promise<void>>();
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => locked,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      sendWechatText: async (_baseUrl, _token, toUserId, text) => {
        sentLog.push({ channel: "wechat", text, to: toUserId });
      },
      runnerFactories: {
        createDingTalkRunner: (botId) => createFakeChannelRunner(botId, "dingtalk", sentLog, true),
        createFeishuRunner: (botId) => createFakeChannelRunner(botId, "feishu", sentLog, true),
      },
      createAdapter: (bot): BotAgentAdapter => ({
        framework: bot.framework,
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input) => {
          const fn = turnActionByChannel.get(`${bot.id}:${input.channel}`);
          if (fn) await fn();
          return { finalText: "done", sessionId: `sid-${bot.id}` };
        },
      }),
      log: () => {},
      logError: () => {},
    });
    activeManagers.push(manager);

    await manager.startBot(leader.id);
    await manager.startBot(worker.id);

    const makeCtx = (botId: string) => ({
      botId,
      manager,
      restartHandler: requestHubRestart,
      isHubLocked: () => locked,
    });

    // 1. Simulate inbound DingTalk turn so leader's lastExternalChannel becomes "dingtalk"
    const inboundSinkReplies: string[] = [];
    turnActionByChannel.set(`${leader.id}:dingtalk`, async () => {
      const res = await callToolForBot(makeCtx(leader.id), "send_channel_reply", {
        text: "原通道回执",
      });
      expect(res?.isError).toBeUndefined();
    });
    await manager.dispatchPrompt(
      leader.id,
      "来自钉钉的消息",
      "dingtalk",
      "dt-user-1",
      undefined,
      async (replyText) => {
        inboundSinkReplies.push(replyText);
      },
    );
    expect(inboundSinkReplies).toEqual(["原通道回执"]);

    // 2. Async "group" (roundtable) turn: omitting channel/to auto-routes to lastExternalChannel ("dingtalk")
    turnActionByChannel.set(`${leader.id}:group`, async () => {
      const res = await callToolForBot(makeCtx(leader.id), "send_channel_reply", {
        text: "圆桌已收口，请老板拍板",
      });
      expect(res?.isError).toBeUndefined();
      expect(res?.content[0]?.text).toContain("钉钉");
    });
    await manager.dispatchPrompt(leader.id, "圆桌总结", "group", "system:group");
    expect(sentLog.at(-1)).toEqual({
      channel: "dingtalk",
      text: "圆桌已收口，请老板拍板",
      to: undefined,
    });

    // 3. Explicit channel="feishu" + to="oc_chat_88" during "mailbox" turn on worker
    turnActionByChannel.set(`${worker.id}:mailbox`, async () => {
      const res = await callToolForBot(makeCtx(worker.id), "send_channel_reply", {
        text: "飞书定向汇报",
        channel: "feishu",
        to: "oc_chat_88",
      });
      expect(res?.isError).toBeUndefined();
      expect(res?.content[0]?.text).toContain("飞书");
    });
    await manager.dispatchPrompt(worker.id, "邮箱任务", "mailbox", "leader");
    expect(sentLog.at(-1)).toEqual({
      channel: "feishu",
      text: "飞书定向汇报",
      to: "oc_chat_88",
    });

    // 4. Explicit channel="wechat" + to="wx-vip-99" during "scout" turn
    turnActionByChannel.set(`${leader.id}:scout`, async () => {
      const res = await callToolForBot(makeCtx(leader.id), "send_channel_reply", {
        text: "**快筛结论**",
        channel: "wechat",
        to: "wx-vip-99",
      });
      expect(res?.isError).toBeUndefined();
    });
    await manager.dispatchPrompt(leader.id, "快筛回传", "scout", "hub-scout");
    expect(sentLog.at(-1)).toEqual({
      channel: "wechat",
      text: "快筛结论",
      to: "wx-vip-99",
    });

    // 5. Hub locked blocks explicit external push via both MCP & deliverToolReply (423 HUB_LOCKED)
    locked = true;
    const lockedMcp = await callToolForBot(makeCtx(leader.id), "send_channel_reply", {
      text: "锁定期间禁止外发",
      channel: "dingtalk",
    });
    expect(lockedMcp?.isError).toBe(true);
    expect(lockedMcp?.content[0]?.text).toContain("HUB_LOCKED");

    let directLockErr: unknown;
    try {
      await manager.deliverToolReply(leader.id, "锁定直调拦截", { channel: "feishu", to: "oc_1" });
    } catch (err) {
      directLockErr = err;
    }
    expect(directLockErr).toBeInstanceOf(AppError);
    expect((directLockErr as AppError).status).toBe(423);
  });

  it("detects ACP usedTokens cliff drop as compaction boundary, clears memory fingerprint, extends high-context quiet grace, and preserves low-context timeout", async () => {
    const tmpDir = makeTempDir("hub33-acp-");
    const mockScript = writeMockAcpServerScript(tmpDir);

    const adapter = new AcpAdapter({
      framework: "custom",
      command: process.execPath,
      args: () => [mockScript],
      promptTimeoutMs: 160,
      maxPromptDurationMs: 2_000,
      highContextRatioThreshold: 0.75,
      highContextGraceMultiplier: 3,
      highContextQuietHeartbeatMs: 55,
    });
    activeAdapters.push(adapter);

    await adapter.start({
      botId: "bot-acp-33",
      workingDir: tmpDir,
      config: { workingDir: tmpDir },
      log: () => {},
      logError: () => {},
    });

    // 1. Low watermark (10% = 10,000 / 100,000): small drop (10k -> 4k) MUST NOT trigger cliff compaction
    const lowEvents: NormalizedAgentEvent[] = [];
    await adapter.sendPrompt({ text: "CMD:SET_USAGE:10000:100000" }, (ev) => lowEvents.push(ev));
    await adapter.sendPrompt({ text: "CMD:SET_USAGE:4000:100000" }, (ev) => lowEvents.push(ev));
    expect(lowEvents.some((e) => e.type === "context_compacted")).toBe(false);

    // 2. Low watermark hung prompt (> 160ms) STILL times out promptly (preserves low-watermark stall protection)
    let lowTimeoutErr: unknown;
    try {
      await adapter.sendPrompt({ text: "CMD:SLEEP:300" });
    } catch (err) {
      lowTimeoutErr = err;
    }
    expect(lowTimeoutErr).toBeInstanceOf(Error);
    expect(String(lowTimeoutErr)).toContain("timed out");

    // 3. Raise to high watermark (85% = 85,000 / 100,000): silent 260ms (> 160ms base, < 480ms grace) SUCCEEDS and emits compacting_suspected hint
    await adapter.sendPrompt({ text: "CMD:SET_USAGE:85000:100000" });
    const highQuietEvents: NormalizedAgentEvent[] = [];
    const quietRes = await adapter.sendPrompt({ text: "CMD:SLEEP:260" }, (ev) =>
      highQuietEvents.push(ev),
    );
    expect(quietRes.finalText).toBe("woke-after-sleep");
    expect(
      highQuietEvents.some(
        (e) => e.type === "status_hint" && e.phase === "compacting_suspected",
      ),
    ).toBe(true);

    // 4. Cliff drop (85,000 -> 12,000, < 60% & prev >= 16k) emits context_compacted(source="acp_usage_cliff") BEFORE new context_usage
    const cliffEvents: NormalizedAgentEvent[] = [];
    await adapter.sendPrompt({ text: "CMD:CLIFF_DROP" }, (ev) => cliffEvents.push(ev));
    const compactIdx = cliffEvents.findIndex(
      (e) => e.type === "context_compacted" && e.source === "acp_usage_cliff",
    );
    const usageIdx = cliffEvents.findIndex(
      (e) => e.type === "context_usage" && e.usedTokens === 12_000,
    );
    expect(compactIdx).toBeGreaterThanOrEqual(0);
    expect(usageIdx).toBeGreaterThan(compactIdx);

    // 5. End-to-end with BotRuntimeManager: cliff compaction clears memory fingerprint so next turn re-injects <bot_memory>
    const hubDir = makeTempDir("hub33-mem-cliff-");
    const store = new BotStore(hubDir);
    const bot = store.createBot({
      name: "记忆测试Bot",
      tier: "worker",
      framework: "custom",
      frameworkConfig: { workingDir: hubDir },
    });
    const receivedPrompts: string[] = [];
    let turnNum = 0;
    const manager = new BotRuntimeManager({
      store,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      createAdapter: (): BotAgentAdapter => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: "sess-mem-33" }),
        sendPrompt: async (input, onEvent) => {
          turnNum += 1;
          receivedPrompts.push(input.text);
          if (turnNum === 2) {
            onEvent?.({
              type: "context_compacted",
              source: "acp_usage_cliff",
              summary: "usedTokens cliff",
            });
          }
          return { finalText: `reply-${turnNum}`, sessionId: "sess-mem-33" };
        },
      }),
      log: () => {},
      logError: () => {},
    });
    activeManagers.push(manager);

    manager.rememberBotMemoryFact(bot.id, {
      text: "HUB33_MEMORY_MARKER_MUST_SURVIVE_COMPACTION",
      pinned: true,
      actor: "user",
    });

    await manager.dispatchPrompt(bot.id, "第一轮", "dashboard", "user");
    await manager.dispatchPrompt(bot.id, "第二轮触发压缩", "dashboard", "user");
    await manager.dispatchPrompt(bot.id, "第三轮应重注记忆", "dashboard", "user");

    expect(receivedPrompts[0]).toContain("HUB33_MEMORY_MARKER_MUST_SURVIVE_COMPACTION");
    // Turn 2 did not re-inject because fingerprint matched from turn 1
    expect(receivedPrompts[1]).not.toContain("HUB33_MEMORY_MARKER_MUST_SURVIVE_COMPACTION");
    // Turn 3 MUST re-inject because turn 2 emitted acp_usage_cliff compaction boundary!
    expect(receivedPrompts[2]).toContain("HUB33_MEMORY_MARKER_MUST_SURVIVE_COMPACTION");
  });

  it("deterministically truncates >64-char MCP tool names (including long server slugs) and reverse-routes tools/call to original upstream tool name", async () => {
    const hubDir = makeTempDir("hub33-mcp-long-");
    const store = new BotStore(hubDir);
    const bot = store.createBot({
      name: "MCP测试Bot",
      tier: "worker",
      framework: "codex",
      frameworkConfig: { workingDir: hubDir },
    });

    // Pure determinism & collision-resistance checks
    const longA = buildNamespacedMcpToolName(
      "enterprise_platform_analytics_gateway_server_production_v2",
      "query_distributed_financial_settlement_audit_ledger_with_snapshot_A",
    );
    const longB = buildNamespacedMcpToolName(
      "enterprise_platform_analytics_gateway_server_production_v2",
      "query_distributed_financial_settlement_audit_ledger_with_snapshot_B",
    );
    expect(longA.length).toBeLessThanOrEqual(MAX_MCP_TOOL_NAME_LENGTH);
    expect(longB.length).toBeLessThanOrEqual(MAX_MCP_TOOL_NAME_LENGTH);
    expect(longA).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(longB).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(longA).not.toBe(longB);
    expect(longA).toBe(
      buildNamespacedMcpToolName(
        "enterprise_platform_analytics_gateway_server_production_v2",
        "query_distributed_financial_settlement_audit_ledger_with_snapshot_A",
      ),
    );
    expect(normalizeMcpToolName("a".repeat(120)).length).toBeLessThanOrEqual(64);

    // Real mock HTTP MCP server with 85-char original tool name
    const upstreamToolName =
      "super_extremely_verbose_enterprise_workflow_orchestration_execute_and_verify_step_v3";
    const upstreamCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
    const mockMcp = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const body = (await req.json()) as {
          id?: unknown;
          method?: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (body.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
          });
        }
        if (body.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: upstreamToolName,
                  description: "Very long tool name test",
                  inputSchema: { type: "object", properties: { q: { type: "string" } } },
                },
              ],
            },
          });
        }
        if (body.method === "tools/call") {
          upstreamCalls.push({
            name: body.params?.name ?? "",
            arguments: body.params?.arguments ?? {},
          });
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [{ type: "text", text: `called:${body.params?.name}:${body.params?.arguments?.q}` }],
            },
          });
        }
        return new Response(null, { status: 202 });
      },
    });
    activeMockServers.push(mockMcp);

    const manager = new BotRuntimeManager({
      store,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      log: () => {},
      logError: () => {},
    });
    activeManagers.push(manager);

    const createdSrv = manager.mcpGateway.createServer({
      name: "UltraLongEnterpriseServer",
      transport: "http",
      url: `http://127.0.0.1:${mockMcp.port}/mcp`,
      scope: "global",
      mountMode: "all",
      enabled: true,
    });

    // 1. Call tools/list via /mcp/bots/:botId -> exposed name <= 64 chars
    const listResp = await handleBotMcpRequest(
      new Request(`http://127.0.0.1/mcp/bots/${bot.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
      `/mcp/bots/${bot.id}`,
      manager,
    );
    const listJson = (await listResp!.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    const extTool = listJson.result.tools.find((t) => t.name.startsWith(`mcp__${createdSrv.slug}`));
    expect(extTool).toBeDefined();
    expect(extTool!.name.length).toBeLessThanOrEqual(64);
    expect(extTool!.name).toMatch(/^[A-Za-z0-9_-]{1,64}$/);

    // 2. Call tools/call with truncated name -> reverse-routes back to exact 84-char upstreamToolName
    const callResp = await handleBotMcpRequest(
      new Request(`http://127.0.0.1/mcp/bots/${bot.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: extTool!.name, arguments: { q: "hello-33" } },
        }),
      }),
      `/mcp/bots/${bot.id}`,
      manager,
    );
    const callJson = (await callResp!.json()) as {
      result: { isError?: boolean; content: Array<{ text?: string }> };
    };
    expect(callJson.result.isError).toBeUndefined();
    expect(callJson.result.content[0]?.text).toBe(`called:${upstreamToolName}:hello-33`);
    expect(upstreamCalls).toEqual([{ name: upstreamToolName, arguments: { q: "hello-33" } }]);
  });

  it("holds offline edge bots in awaiting-reconnect grace state on cold start (no false startup error) and auto-promotes once node connects", async () => {
    const hubDir = makeTempDir("hub33-edge-grace-");
    process.env.HUB_BOT_DIR = hubDir;
    delete process.env.HUB_API_TOKEN;

    const store = new BotStore(hubDir);
    const errorLogs: string[] = [];

    const manager = new BotRuntimeManager({
      store,
      edgeReconnectGraceMs: 2_500,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      log: () => {},
      logError: (msg) => errorLogs.push(msg),
    });
    activeManagers.push(manager);

    const paired = manager.edgeNodes.pairNode("Win-Grace-Box");
    const edgeBot = store.createBot({
      name: "Win测试员工",
      tier: "worker",
      framework: "antigravity",
      frameworkConfig: { workingDir: "D:\\code\\test" },
      executionHost: {
        kind: "edge",
        nodeId: paired.node.pairingId,
        remoteBotId: "nbot-grace-1",
        nodeLabel: "Win-Grace-Box",
      },
    });

    // 1. Cold start while edge node hasn't reconnected yet -> NO error log, status="starting", reconnecting=true
    await manager.startEnabledBots();
    expect(errorLogs.filter((m) => m.includes("Agent 启动失败"))).toHaveLength(0);

    const viewDuringGrace = manager.getBotView(edgeBot.id)!;
    expect(viewDuringGrace.runtime.status).toBe("starting");
    expect(viewDuringGrace.runtime.lastError).toBeUndefined();
    expect(viewDuringGrace.runtime.edgeHost?.online).toBe(false);
    expect(viewDuringGrace.runtime.edgeHost?.reconnecting).toBe(true);

    // 2. Edge node connects via /ws/node -> bot auto-promotes to running!
    const server = startHttpServer({ port: 0, host: "127.0.0.1" }, manager);
    activeServers.push(server);

    const remoteBot: NodeBotView = {
      bot: {
        id: "nbot-grace-1",
        name: "Win测试员工",
        description: "",
        framework: "antigravity",
        workingDir: "D:\\code\\test",
        enabled: true,
        mcpServers: [{ name: "hub-bot", url: `/mcp/bots/${edgeBot.id}` }],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      runtime: { status: "running", activeTurns: 0, updatedAt: new Date().toISOString() },
    };

    const ws = new WebSocket(
      `ws://127.0.0.1:${server.port}/ws/node?token=${encodeURIComponent(paired.nodeToken)}`,
    );
    activeSockets.push(ws);
    ws.onmessage = (ev) => {
      const frame = JSON.parse(String(ev.data)) as Record<string, unknown>;
      if (frame.type === "hub_welcome") {
        ws.send(
          JSON.stringify({
            type: "node_hello",
            nodeId: "node-win-grace",
            name: "Win-Grace-Box",
            os: "windows",
            arch: "amd64",
            bots: [remoteBot],
            ts: new Date().toISOString(),
          }),
        );
      }
    };

    await waitFor(() => {
      const v = manager.getBotView(edgeBot.id);
      return v?.runtime.status === "running" && v?.runtime.edgeHost?.online === true;
    });

    const promoted = manager.getBotView(edgeBot.id)!;
    expect(promoted.runtime.edgeHost?.reconnecting).toBeUndefined();
    expect(promoted.runtime.lastError).toBeUndefined();

    // 3. Separate cold-start manager with short grace window: expires cleanly to offline without startup error
    const hubDir2 = makeTempDir("hub33-edge-grace-expire-");
    const store2 = new BotStore(hubDir2);
    const errorLogs2: string[] = [];
    const manager2 = new BotRuntimeManager({
      store: store2,
      edgeReconnectGraceMs: 60,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      log: () => {},
      logError: (msg) => errorLogs2.push(msg),
    });
    activeManagers.push(manager2);

    const paired2 = manager2.edgeNodes.pairNode("Win-Offline-Box");
    const edgeBot2 = store2.createBot({
      name: "Win离线员工",
      tier: "worker",
      framework: "antigravity",
      frameworkConfig: { workingDir: "D:\\code\\test" },
      executionHost: {
        kind: "edge",
        nodeId: paired2.node.pairingId,
        remoteBotId: "nbot-off-1",
      },
    });

    await manager2.startEnabledBots();
    expect(errorLogs2.filter((m) => m.includes("Agent 启动失败"))).toHaveLength(0);
    expect(manager2.getBotView(edgeBot2.id)?.runtime.status).toBe("starting");

    await waitFor(() => manager2.getBotView(edgeBot2.id)?.runtime.status === "stopped", 1_000);
    expect(manager2.getBotView(edgeBot2.id)?.runtime.edgeHost?.reconnecting).toBeUndefined();
    expect(manager2.getBotView(edgeBot2.id)?.runtime.lastError).toBe("边缘设备离线");
  });
});
