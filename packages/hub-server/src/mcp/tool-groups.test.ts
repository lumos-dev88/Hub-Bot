import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handleBotMcpRequest } from "./mcp-endpoint.js";
import { BotRuntimeManager, type BrowserToolsProvider } from "../bots/manager.js";
import { BotStore } from "../bots/store.js";
import {
  READ_ONLY_MCP_TOOLS,
  callToolForBot,
  listToolsForBot,
  summarizeBotToolGroups,
} from "./tool-groups.js";
import { extractInboundContent } from "../channels/wechat/runner.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function createStubBrowserTools(calls: Array<{ name: string; args: Record<string, unknown> }>): BrowserToolsProvider {
  return {
    list: () => [
      {
        name: "get_page_snapshot",
        description: "stub snapshot tool",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "click_page",
        description: "stub click tool",
        inputSchema: { type: "object", properties: {} },
      },
    ],
    call: async (name: string, args: unknown) => {
      calls.push({ name, args: (args ?? {}) as Record<string, unknown> });
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, tool: name }) }] };
    },
  };
}

async function mcpPost(manager: BotRuntimeManager, botId: string, body: Record<string, unknown>) {
  const res = await handleBotMcpRequest(
    new Request(`http://127.0.0.1/mcp/bots/${botId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    `/mcp/bots/${botId}`,
    manager,
  );
  return (await res!.json()) as Record<string, unknown>;
}

describe("Bot MCP tool groups (auto-mounted by channel binding)", () => {
  it("mounts devtailor browser tool group only when the Bot has paired DevTailor, and unmounts on revoke", async () => {
    const dir = makeTempDir("forge-tool-groups-");
    const store = new BotStore(dir);
    const manager = new BotRuntimeManager({ store, log: () => {}, logError: () => {} });
    const bot = store.createBot({ name: "跨渠道助手", framework: "antigravity" });

    const browserCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    manager.setDevTailorBrowserTools(createStubBrowserTools(browserCalls));

    // 1. Before binding DevTailor: hub-core + hub-collab + hub-swarm (worker tier) tools are always exposed
    const listBefore = (await mcpPost(manager, bot.id, { jsonrpc: "2.0", id: 1, method: "tools/list" })) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(listBefore.result.tools.map((t) => t.name)).toEqual([
      "send_channel_reply",
      "restart_hub",
      "get_chat_history",
      "blackboard_read",
      "blackboard_write",
      "post_group_message",
      "read_group_messages",
      "send_message",
      "check_mailbox",
      "get_org_chart",
      "list_team_tasks",
      "update_task_status",
      "schedule_reminder",
      "list_reminders",
      "cancel_reminder",
      "push_action_item",
      "list_action_items",
      "create_todo",
      "list_todos",
      "update_todo",
      "list_tables",
      "query_rows",
      "get_row",
      "memory_remember",
      "memory_journal",
      "memory_search",
      "memory_forget",
    ]);

    // Calling an unbound channel tool must be rejected
    const callBefore = (await mcpPost(manager, bot.id, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "get_page_snapshot", arguments: {} },
    })) as { error?: { code: number; message: string } };
    expect(callBefore.error?.code).toBe(-32601);
    expect(browserCalls.length).toBe(0);

    // 2. Bind DevTailor via pair code -> entire devtailor group mounts automatically
    const pair = store.generateDevTailorPairCode(bot.id, 34781, "127.0.0.1");
    const paired = store.exchangeDevTailorPairCode(pair.connectCode, "Chrome Sidebar");
    expect(paired).not.toBeNull();

    const listAfterBind = (await mcpPost(manager, bot.id, { jsonrpc: "2.0", id: 3, method: "tools/list" })) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(listAfterBind.result.tools.map((t) => t.name)).toEqual([
      "send_channel_reply",
      "restart_hub",
      "get_chat_history",
      "blackboard_read",
      "blackboard_write",
      "post_group_message",
      "read_group_messages",
      "send_message",
      "check_mailbox",
      "get_org_chart",
      "list_team_tasks",
      "update_task_status",
      "schedule_reminder",
      "list_reminders",
      "cancel_reminder",
      "push_action_item",
      "list_action_items",
      "create_todo",
      "list_todos",
      "update_todo",
      "list_tables",
      "query_rows",
      "get_row",
      "memory_remember",
      "memory_journal",
      "memory_search",
      "memory_forget",
      "get_page_snapshot",
      "click_page",
    ]);

    const summaryBound = summarizeBotToolGroups({
      botId: bot.id,
      manager,
      restartHandler: () => ({ accepted: false, message: "noop" }),
    });
    expect(summaryBound.find((g) => g.id === "hub-core")).toMatchObject({ enabled: true, toolCount: 3 });
    expect(summaryBound.find((g) => g.id === "hub-collab")).toMatchObject({ enabled: true, toolCount: 4 });
    expect(summaryBound.find((g) => g.id === "hub-swarm")).toMatchObject({ enabled: true, toolCount: 5 });
    expect(summaryBound.find((g) => g.id === "hub-schedule")).toMatchObject({ enabled: true, toolCount: 3 });
    expect(summaryBound.find((g) => g.id === "hub-inbox")).toMatchObject({ enabled: true, toolCount: 2 });
    expect(summaryBound.find((g) => g.id === "hub-todos")).toMatchObject({ enabled: true, toolCount: 3 });
    expect(summaryBound.find((g) => g.id === "hub-tables")).toMatchObject({ enabled: true, toolCount: 3 });
    expect(summaryBound.find((g) => g.id === "hub-memory")).toMatchObject({ enabled: true, toolCount: 4 });
    expect(summaryBound.find((g) => g.id === "devtailor")).toMatchObject({ enabled: true, toolCount: 2 });

    // Calling a DevTailor browser tool now succeeds
    const callAfterBind = (await mcpPost(manager, bot.id, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "get_page_snapshot", arguments: { level: "summary" } },
    })) as { result: { content: Array<{ text: string }> } };
    expect(browserCalls).toEqual([{ name: "get_page_snapshot", args: { level: "summary" } }]);
    expect(callAfterBind.result.content[0].text).toContain("get_page_snapshot");

    // 3. Revoke DevTailor device -> group automatically unmounts
    expect(store.revokeDevTailorToken(bot.id, paired!.tokenId)).toBe(true);
    const listAfterRevoke = (await mcpPost(manager, bot.id, { jsonrpc: "2.0", id: 5, method: "tools/list" })) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(listAfterRevoke.result.tools.map((t) => t.name)).toEqual([
      "send_channel_reply",
      "restart_hub",
      "get_chat_history",
      "blackboard_read",
      "blackboard_write",
      "post_group_message",
      "read_group_messages",
      "send_message",
      "check_mailbox",
      "get_org_chart",
      "list_team_tasks",
      "update_task_status",
      "schedule_reminder",
      "list_reminders",
      "cancel_reminder",
      "push_action_item",
      "list_action_items",
      "create_todo",
      "list_todos",
      "update_todo",
      "list_tables",
      "query_rows",
      "get_row",
      "memory_remember",
      "memory_journal",
      "memory_search",
      "memory_forget",
    ]);
  });

  it("supports get_chat_history with channel filtering and per-Bot isolation", async () => {
    const dir = makeTempDir("forge-history-tool-");
    const store = new BotStore(dir);
    const manager = new BotRuntimeManager({ store, log: () => {}, logError: () => {} });
    const botA = store.createBot({ name: "Bot A", framework: "antigravity" });
    const botB = store.createBot({ name: "Bot B", framework: "antigravity" });

    store.appendMessage(botA.id, { role: "user", channel: "wechat", sender: "u1", text: "微信消息1" });
    store.appendMessage(botA.id, { role: "bot", channel: "devtailor", sender: "Bot A", text: "侧边栏回复1" });
    store.appendMessage(botB.id, { role: "user", channel: "wechat", sender: "u2", text: "其他Bot机密" });

    const allRes = (await mcpPost(manager, botA.id, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "get_chat_history", arguments: { limit: 10 } },
    })) as { result: { content: Array<{ text: string }> } };
    expect(allRes.result.content[0].text).toContain("微信消息1");
    expect(allRes.result.content[0].text).toContain("侧边栏回复1");
    expect(allRes.result.content[0].text).not.toContain("其他Bot机密");

    const wxOnlyRes = (await mcpPost(manager, botA.id, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "get_chat_history", arguments: { channel: "wechat", limit: 5 } },
    })) as { result: { content: Array<{ text: string }> } };
    expect(wxOnlyRes.result.content[0].text).toContain("微信消息1");
    expect(wxOnlyRes.result.content[0].text).not.toContain("侧边栏回复1");
  });

  it("mounts wechat_send_file and wechat_send_voice only when WeChat is bound and enforces path + lock guards", async () => {
    const dir = makeTempDir("forge-wechat-tools-");
    const outsideDir = makeTempDir("forge-outside-");
    const store = new BotStore(dir);
    const manager = new BotRuntimeManager({ store, log: () => {}, logError: () => {} });
    const bot = store.createBot({ name: "微信助手", framework: "antigravity" });

    // Unbound: wechat tools are absent
    const listBefore = (await mcpPost(manager, bot.id, { jsonrpc: "2.0", id: 1, method: "tools/list" })) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(listBefore.result.tools.some((t) => t.name === "wechat_send_file")).toBe(false);

    // Bind WeChat account
    store.saveWechatAccount(bot.id, {
      token: "wx-tok-test",
      baseUrl: "https://ilink.test",
      accountId: "acc-1",
      userId: "user-1",
      savedAt: new Date().toISOString(),
    });

    const listAfter = (await mcpPost(manager, bot.id, { jsonrpc: "2.0", id: 2, method: "tools/list" })) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(listAfter.result.tools.map((t) => t.name)).toContain("wechat_send_file");
    expect(listAfter.result.tools.map((t) => t.name)).toContain("wechat_send_voice");

    // Prepare allowed & disallowed files
    const outsideFile = path.join(outsideDir, "secret.txt");
    fs.writeFileSync(outsideFile, "secret", "utf-8");

    const shotDir = path.join(dir, "devtailor", "images");
    fs.mkdirSync(shotDir, { recursive: true });
    const shotFile = path.join(shotDir, "shot-1.png");
    fs.writeFileSync(shotFile, "fake-png", "utf-8");

    const sentFiles: Array<{ to: string; filePath: string }> = [];
    const sentVoices: Array<{ to: string; text: string }> = [];

    const baseCtx = {
      botId: bot.id,
      manager,
      restartHandler: () => ({ accepted: false, message: "noop" }),
      isHubLocked: () => false,
      sendWechatFile: async (_baseUrl: string, _token: string, to: string, filePath: string) => {
        sentFiles.push({ to, filePath });
      },
      sendWechatVoice: async (_baseUrl: string, _token: string, to: string, text: string) => {
        sentVoices.push({ to, text });
      },
    };

    // Outside path must be blocked
    const blockedRes = await callToolForBot(baseCtx, "wechat_send_file", { path: outsideFile });
    expect(blockedRes?.isError).toBe(true);
    expect(blockedRes?.content[0].text).toContain("安全拦截");
    expect(sentFiles.length).toBe(0);

    // DevTailor screenshot path is allowed
    const allowedRes = await callToolForBot(baseCtx, "wechat_send_file", { path: shotFile });
    expect(allowedRes?.isError).toBeUndefined();
    expect(sentFiles.length).toBe(1);
    expect(sentFiles[0].to).toBe("user-1");

    // Remote HTTPS URL is allowed
    const urlRes = await callToolForBot(baseCtx, "wechat_send_file", { path: "https://example.com/a.png" });
    expect(urlRes?.isError).toBeUndefined();
    expect(sentFiles.length).toBe(2);

    // Voice send works
    const voiceRes = await callToolForBot(baseCtx, "wechat_send_voice", { text: "测试语音播报" });
    expect(voiceRes?.isError).toBeUndefined();
    expect(sentVoices).toEqual([{ to: "user-1", text: "测试语音播报" }]);

    // Locked Hub blocks outbound WeChat tools
    const lockedRes = await callToolForBot(
      { ...baseCtx, isHubLocked: () => true },
      "wechat_send_voice",
      { text: "should block" },
    );
    expect(lockedRes?.isError).toBe(true);
    expect(lockedRes?.content[0].text).toContain("Hub 已锁定");
  });

  it("extractInboundContent handles quoted text, ASR voice, downloaded media, and fallback", async () => {
    const mediaDir = makeTempDir("forge-wx-inbound-");
    const content = await extractInboundContent(
      {
        item_list: [
          {
            type: 1,
            text_item: { text: "帮我看下这张图" },
            ref_msg: { message_item: { text_item: { text: "上一条消息" } } },
          },
          {
            type: 2,
            image_item: { media: { encrypt_query_param: "p1", aes_key: "k1" } },
          },
          {
            type: 4,
            file_item: { file_name: "broken.pdf" },
          },
        ],
      },
      mediaDir,
      async (item, dir) => {
        if (item.type === 2) {
          const p = path.join(dir, "img_test.png");
          fs.writeFileSync(p, "png");
          return { type: "image", filePath: p, fileName: "img_test.png" };
        }
        return null;
      },
    );

    expect(content).toContain("[引用: 上一条消息]\n帮我看下这张图");
    expect(content).toContain(`[图片] ${path.join(mediaDir, "img_test.png")}`);
    expect(content).toContain("[文件] (无法下载)");
  });

  it("mounts dingtalk_send_file and feishu_send_file dynamically when DingTalk/Feishu are bound and enforces path & lock guards", async () => {
    const dir = makeTempDir("hub-dt-fs-tools-");
    const outsideDir = makeTempDir("hub-dt-fs-outside-");
    const store = new BotStore(dir);
    const sent: Array<{ channel: string; filePath: string; to?: string }> = [];

    const manager = new BotRuntimeManager({
      store,
      runnerFactories: {
        createDingTalkRunner: (botId) => ({
          botId,
          channelType: "dingtalk",
          status: { connected: true },
          start() {},
          stop() {},
          async sendFile(filePath, to) {
            sent.push({ channel: "dingtalk", filePath, to });
          },
        }),
        createFeishuRunner: (botId) => ({
          botId,
          channelType: "feishu",
          status: { connected: true },
          start() {},
          stop() {},
          async sendFile(filePath, to) {
            sent.push({ channel: "feishu", filePath, to });
          },
        }),
      },
      log: () => {},
      logError: () => {},
    });

    const bot = store.createBot({ name: "企业协作助手", framework: "antigravity" });
    await manager.bindDingTalkChannel(bot.id, { clientId: "ding_app_1", clientSecret: "ding_sec_1" });
    await manager.bindFeishuChannel(bot.id, { appId: "cli_app_1", appSecret: "cli_sec_1", domain: "feishu" });

    const listRes = (await mcpPost(manager, bot.id, { jsonrpc: "2.0", id: 1, method: "tools/list" })) as {
      result: { tools: Array<{ name: string }> };
    };
    const names = listRes.result.tools.map((t) => t.name);
    expect(names).toContain("dingtalk_send_file");
    expect(names).toContain("feishu_send_file");

    const sendableDir = path.join(dir, "sendable");
    fs.mkdirSync(sendableDir, { recursive: true });
    const reportPath = path.join(sendableDir, "report.pdf");
    fs.writeFileSync(reportPath, "pdf-bytes", "utf-8");

    const outsidePath = path.join(outsideDir, "passwd");
    fs.writeFileSync(outsidePath, "nope", "utf-8");

    const ctx = {
      botId: bot.id,
      manager,
      restartHandler: () => ({ accepted: false, message: "noop" }),
      isHubLocked: () => false,
    };

    const blockedDt = await callToolForBot(ctx, "dingtalk_send_file", { path: outsidePath });
    expect(blockedDt?.isError).toBe(true);

    const blockedFs = await callToolForBot(ctx, "feishu_send_file", { path: outsidePath });
    expect(blockedFs?.isError).toBe(true);
    expect(sent.length).toBe(0);

    const okDt = await callToolForBot(ctx, "dingtalk_send_file", { path: reportPath, to: "cid_group_1" });
    expect(okDt?.isError).toBeUndefined();
    const okFs = await callToolForBot(ctx, "feishu_send_file", { path: reportPath, to: "oc_chat_1" });
    expect(okFs?.isError).toBeUndefined();
    expect(sent.length).toBe(2);
    expect(sent[0]?.channel).toBe("dingtalk");
    expect(sent[0]?.to).toBe("cid_group_1");
    expect(sent[1]?.channel).toBe("feishu");
    expect(sent[1]?.to).toBe("oc_chat_1");

    await manager.stopAll();
  });

  it("retires synchronous collaborate_with_bot/list_peer_bots from MCP tools while keeping blackboard & runtime lease safety", async () => {
    const dir = makeTempDir("hub-collab-tools-");
    const repoDir = makeTempDir("hub-collab-repo-");
    const store = new BotStore(dir);

    let simulateReverseCycle = false;
    const manager: BotRuntimeManager = new BotRuntimeManager({
      store,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input): Promise<{ finalText: string; sessionId?: string }> => {
          if (bot.name === "前端 Agent") {
            const collabRes = await manager.collaborateWithBot({
              fromBotId: bot.id,
              toBotId: store.findBotByIdOrName("后端 Agent")!.id,
              mode: "delegate_edit",
              goal: "请在共享目录补充 workspace API 类型定义",
              scopedDirs: [repoDir],
            });
            return {
              finalText: `前端汇总 -> ${collabRes.reply}`,
              sessionId: `sid-${bot.id}`,
            };
          }
          if (bot.name === "后端 Agent") {
            if (simulateReverseCycle) {
              try {
                await manager.collaborateWithBot({
                  fromBotId: bot.id,
                  toBotId: store.findBotByIdOrName("前端 Agent")!.id,
                  mode: "consult",
                  goal: "反向同步循环调用测试",
                });
                return { finalText: "unexpected-ok", sessionId: `sid-${bot.id}` };
              } catch (err) {
                return {
                  finalText: `cycleErr=true|${err instanceof Error ? err.message : String(err)}`,
                  sessionId: `sid-${bot.id}`,
                };
              }
            }
            return {
              finalText: `后端已完成修改 (ro=${String(input.readOnlyScope)}, dirs=${(input.editableDirs ?? []).join(",")})`,
              sessionId: `sid-${bot.id}`,
            };
          }
          return { finalText: "ok" };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const fe = await manager.createBot({
        name: "前端 Agent",
        description: "负责 React 桌面工作台",
        framework: "custom",
        frameworkConfig: { workingDir: repoDir, endpointOrCommand: "noop" },
      });
      const be = await manager.createBot({
        name: "后端 Agent",
        description: "负责 Hub-Server 存储与契约",
        framework: "custom",
        frameworkConfig: { workingDir: repoDir, endpointOrCommand: "noop" },
      });

      const feCtx = {
        botId: fe.bot.id,
        manager,
        restartHandler: () => ({ accepted: false, message: "noop" }),
        isHubLocked: () => false,
      };

      // 1. MCP tools/list exposes async mailbox/org-chart + blackboard, and does NOT expose blocking collaborate_with_bot / list_peer_bots
      const toolNames = listToolsForBot(feCtx).map((t) => t.name);
      expect(toolNames).toContain("get_org_chart");
      expect(toolNames).toContain("send_message");
      expect(toolNames).toContain("blackboard_write");
      expect(toolNames).toContain("blackboard_read");
      expect(toolNames).not.toContain("collaborate_with_bot");
      expect(toolNames).not.toContain("list_peer_bots");
      expect(await callToolForBot(feCtx, "collaborate_with_bot", { toBotId: be.bot.id, goal: "x" })).toBeNull();

      // 2. Blackboard write + read
      const bbWrite = await callToolForBot(feCtx, "blackboard_write", {
        key: "contract/workspace-scope",
        title: "多目录作用域 API 契约",
        content: "PUT /api/bots/:botId/projects/selection { selectedProjectIds: string[] }",
        scopedDirs: [repoDir],
      });
      expect(bbWrite?.isError).toBeUndefined();

      const bbRead = await callToolForBot(
        { ...feCtx, botId: be.bot.id },
        "blackboard_read",
        { key: "contract/workspace-scope" },
      );
      expect(bbRead?.content[0]?.text).toContain("selectedProjectIds");

      // 3. Parent -> Child delegate_edit inherits parent's write lease on `repoDir` without deadlocking!
      const turnRes = await manager.dispatchPrompt(fe.bot.id, "请联调后端完成契约", "dashboard", "u");
      expect(turnRes.finalText).toContain("后端已完成修改 (ro=false");
      expect(turnRes.finalText).toContain(repoDir);

      // Verify peer-bot collaboration metadata recorded on target Bot's unified timeline
      const beMsgs = store.listMessages(be.bot.id, 10);
      expect(beMsgs.some((m) => m.collab?.peerBotId === fe.bot.id && m.collab?.mode === "delegate_edit")).toBe(true);

      // 4. Reverse cycle (Frontend -> Backend -> Frontend) is immediately blocked so FIFO queues never deadlock!
      simulateReverseCycle = true;
      const cycleTurn = await manager.dispatchPrompt(fe.bot.id, "测试循环拦截", "dashboard", "u");
      expect(cycleTurn.finalText).toContain("cycleErr=true");
      expect(cycleTurn.finalText).toContain("检测到跨 Bot 循环同步调用");
    } finally {
      await manager.stopAll();
    }
  });

  it("exposes publish_announcement in hub-swarm ONLY to L1 leader, not to L2 lead or L3 worker", async () => {
    const dir = makeTempDir("hub-swarm-announce-tier-");
    const store = new BotStore(dir);
    const manager = new BotRuntimeManager({ store, log: () => {}, logError: () => {} });

    const leader = store.createBot({ name: "L1 架构师", framework: "antigravity", tier: "leader" });
    const lead = store.createBot({ name: "L2 负责人", framework: "antigravity", tier: "lead", reportsTo: leader.id });
    const worker = store.createBot({ name: "L3 员工", framework: "antigravity", tier: "worker", reportsTo: lead.id });

    const leaderTools = listToolsForBot({
      botId: leader.id,
      manager,
      restartHandler: () => ({ accepted: false, message: "noop" }),
    }).map((t) => t.name);
    const leadTools = listToolsForBot({
      botId: lead.id,
      manager,
      restartHandler: () => ({ accepted: false, message: "noop" }),
    }).map((t) => t.name);
    const workerTools = listToolsForBot({
      botId: worker.id,
      manager,
      restartHandler: () => ({ accepted: false, message: "noop" }),
    }).map((t) => t.name);

    expect(leaderTools).toContain("publish_announcement");
    expect(leadTools).not.toContain("publish_announcement");
    expect(workerTools).not.toContain("publish_announcement");

    // wait_mailbox: exposed ONLY to L1 leader and L2 lead, NOT L3 worker
    expect(leaderTools).toContain("wait_mailbox");
    expect(leadTools).toContain("wait_mailbox");
    expect(workerTools).not.toContain("wait_mailbox");

    // hub-tables role tiering: all tiers get read-only tools, ONLY L1 leader gets write tools, NO tier gets physical delete tools
    for (const t of ["list_tables", "query_rows", "get_row"]) {
      expect(leaderTools).toContain(t);
      expect(leadTools).toContain(t);
      expect(workerTools).toContain(t);
    }
    for (const t of ["define_table_schema", "upsert_row", "comment_row"]) {
      expect(leaderTools).toContain(t);
      expect(leadTools).not.toContain(t);
      expect(workerTools).not.toContain(t);
    }
    expect(leaderTools).not.toContain("delete_table");
    expect(leaderTools).not.toContain("delete_row");

    const leaderSummary = summarizeBotToolGroups({
      botId: leader.id,
      manager,
      restartHandler: () => ({ accepted: false, message: "noop" }),
    });
    expect(leaderSummary.find((g) => g.id === "hub-swarm")).toMatchObject({ enabled: true, toolCount: 10 });
    expect(leaderSummary.find((g) => g.id === "hub-tables")).toMatchObject({ enabled: true, toolCount: 6 });

    await manager.stopAll();
  });

  it("enforces unified 423 HUB_LOCKED in callToolForBot for write tools & mutating check_mailbox, while allowing READ_ONLY_MCP_TOOLS and check_mailbox(markAsRead=false)", async () => {
    const dir = makeTempDir("hub-mcp-unified-lock-");
    const store = new BotStore(dir);
    let locked = false;
    const browserCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => locked,
      log: () => {},
      logError: () => {},
    });
    manager.setDevTailorBrowserTools(createStubBrowserTools(browserCalls));

    try {
      const sender = store.createBot({ name: "发件Bot", framework: "antigravity", tier: "leader" });
      const worker = store.createBot({ name: "收件Bot", framework: "antigravity", tier: "worker" });

      // Bind DevTailor so both read-only and write browser tools are mounted
      const pair = store.generateDevTailorPairCode(worker.id, 34781, "127.0.0.1");
      expect(store.exchangeDevTailorPairCode(pair.connectCode, "Chrome")).not.toBeNull();

      // Seed an unread mailbox message, blackboard entry, and memory fact before locking
      store.appendMailboxMessage({
        fromBotId: sender.id,
        fromBotName: sender.name,
        fromTier: sender.tier,
        toBotId: worker.id,
        toBotName: worker.name,
        kind: "notice",
        subject: "锁定前未读信件",
        body: "测试只读查看不应改写未读状态",
      });
      store.upsertBlackboardEntry({
        workspaceId: worker.workspaceId,
        key: "doc/lock-test",
        content: "hello-blackboard",
        authorBotId: sender.id,
        authorBotName: sender.name,
      });
      manager.rememberBotMemoryFact(worker.id, { text: "喜欢用简洁中文回复", actor: "bot" });
      expect(store.countUnreadMailbox(worker.id)).toBe(1);

      // Engage global lock
      locked = true;
      const lockedCtx = {
        botId: worker.id,
        manager,
        restartHandler: () => ({ accepted: false, message: "noop" }),
        isHubLocked: () => locked,
      };

      // 1. check_mailbox with default markAsRead (true) and explicit markAsRead: true MUST be blocked with [423 HUB_LOCKED] without mutating unread state
      const defaultCheck = await callToolForBot(lockedCtx, "check_mailbox", {});
      expect(defaultCheck?.isError).toBe(true);
      expect(defaultCheck?.content[0]?.text).toContain("423 HUB_LOCKED");
      expect(store.countUnreadMailbox(worker.id)).toBe(1);

      const explicitTrueCheck = await callToolForBot(lockedCtx, "check_mailbox", { markAsRead: true });
      expect(explicitTrueCheck?.isError).toBe(true);
      expect(explicitTrueCheck?.content[0]?.text).toContain("423 HUB_LOCKED");
      expect(store.countUnreadMailbox(worker.id)).toBe(1);

      // 2. check_mailbox({ markAsRead: false }) MUST pass as pure read-only and preserve unread count
      const peekCheck = await callToolForBot(lockedCtx, "check_mailbox", { markAsRead: false });
      expect(peekCheck?.isError).toBeUndefined();
      expect(peekCheck?.content[0]?.text).toContain("锁定前未读信件");
      expect(store.countUnreadMailbox(worker.id)).toBe(1);

      // 3. Explicit READ_ONLY_MCP_TOOLS MUST pass while locked
      expect(READ_ONLY_MCP_TOOLS.has("get_org_chart")).toBe(true);
      expect(READ_ONLY_MCP_TOOLS.has("list_todos")).toBe(true);
      expect(READ_ONLY_MCP_TOOLS.has("blackboard_read")).toBe(true);
      expect(READ_ONLY_MCP_TOOLS.has("memory_search")).toBe(true);
      expect(READ_ONLY_MCP_TOOLS.has("get_page_snapshot")).toBe(true);
      expect(READ_ONLY_MCP_TOOLS.has("blackboard_write")).toBe(false);
      expect(READ_ONLY_MCP_TOOLS.has("check_mailbox")).toBe(false);

      const orgRes = await callToolForBot(lockedCtx, "get_org_chart", {});
      expect(orgRes?.isError).toBeUndefined();

      const todosRes = await callToolForBot(lockedCtx, "list_todos", {});
      expect(todosRes?.isError).toBeUndefined();

      const bbReadRes = await callToolForBot(lockedCtx, "blackboard_read", { key: "doc/lock-test" });
      expect(bbReadRes?.isError).toBeUndefined();
      expect(bbReadRes?.content[0]?.text).toContain("hello-blackboard");

      const memSearchRes = await callToolForBot(lockedCtx, "memory_search", { query: "中文" });
      expect(memSearchRes?.isError).toBeUndefined();
      expect(memSearchRes?.content[0]?.text).toContain("简洁中文回复");

      const snapshotRes = await callToolForBot(lockedCtx, "get_page_snapshot", {});
      expect(snapshotRes?.isError).toBeUndefined();
      expect(browserCalls).toHaveLength(1);

      // 4. Mutating tools MUST be uniformly blocked at callToolForBot entrypoint with [423 HUB_LOCKED]
      for (const [toolName, toolArgs] of [
        ["blackboard_write", { key: "doc/blocked", content: "nope" }],
        ["create_todo", { title: "锁定时不应创建" }],
        ["memory_remember", { text: "锁定时不应写入记忆" }],
        ["click_page", { selector: "#submit" }],
      ] as const) {
        const res = await callToolForBot(lockedCtx, toolName, toolArgs);
        expect(res?.isError).toBe(true);
        expect(res?.content[0]?.text).toContain("423 HUB_LOCKED");
      }
      expect(browserCalls).toHaveLength(1);

      // 5. Unknown tools MUST still return null while locked so MCP endpoint emits -32601
      const unknownRes = await callToolForBot(lockedCtx, "nonexistent_tool", {});
      expect(unknownRes).toBeNull();
    } finally {
      await manager.stopAll();
    }
  });
});
