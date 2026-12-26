import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpAdapter } from "../adapters/acp-adapter.js";
import { ClaudeAdapter } from "../adapters/claude-adapter.js";
import { CodexAdapter } from "../adapters/codex-adapter.js";
import { BotRuntimeManager } from "./manager.js";
import { BotStore } from "./store.js";
import { WechatQrManager } from "../channels/wechat/runner.js";
import { handleBotRoutes, handleBotWsClose, handleBotWsMessage, handleBotWsOpen } from "../routes/bots.js";
import type { WsBotSocketData } from "./types.js";
import { handleBotMcpRequest } from "../mcp/mcp-endpoint.js";
import { DevTailorServer } from "../channels/devtailor/server.js";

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

describe("BotStore + DevTailor pairing codes", () => {
  it("persists Bot CRUD, per-Bot isolated credentials, and one-time DevTailor pair codes", () => {
    const dir = makeTempDir("forge-bots-store-");
    const store = new BotStore(dir);

    const botA = store.createBot({
      name: "前端助手",
      description: "Antigravity ACP",
      framework: "antigravity",
      frameworkConfig: { model: "gemini-carbon" },
    });
    const botB = store.createBot({
      name: "值班助手",
      framework: "claude-code",
    });

    expect(store.listBots().map((b) => b.id)).toEqual([botB.id, botA.id]);

    // Per-Bot isolated WeChat accounts
    store.saveWechatAccount(botA.id, {
      token: "wx-token-a",
      baseUrl: "https://ilink.test",
      accountId: "acc-a",
      userId: "user-a",
      savedAt: new Date().toISOString(),
    });
    expect(store.getWechatAccount(botA.id)?.accountId).toBe("acc-a");
    expect(store.getWechatAccount(botB.id)).toBeNull();
    expect(store.getWechatAllowlist(botA.id)).toEqual(["user-a"]);

    // DevTailor LAN pair code: one-time exchange per device → independent hashed botTokens
    const pairMac = store.generateDevTailorPairCode(botA.id, 34781, "192.168.1.88");
    expect(pairMac.connectCode).toBe(`dt://192.168.1.88:34781#${pairMac.code}`);

    const exchangedMac = store.exchangeDevTailorPairCode(pairMac.connectCode, "MacBook Chrome");
    expect(exchangedMac).not.toBeNull();
    expect(exchangedMac!.botId).toBe(botA.id);
    expect(exchangedMac!.botToken.startsWith("dtk_")).toBe(true);

    // Reusing the same one-time code must fail (one code per device)
    expect(store.exchangeDevTailorPairCode(pairMac.connectCode, "Windows Chrome")).toBeNull();

    // A second pair code binds a second device on the same Bot without replacing the first
    const pairWin = store.generateDevTailorPairCode(botA.id, 34781, "192.168.1.88");
    const exchangedWin = store.exchangeDevTailorPairCode(pairWin.connectCode, "Windows Chrome");
    expect(exchangedWin).not.toBeNull();
    expect(exchangedWin!.botId).toBe(botA.id);
    expect(exchangedWin!.tokenId).not.toBe(exchangedMac!.tokenId);
    expect(exchangedWin!.botToken).not.toBe(exchangedMac!.botToken);

    // Token verification returns label & per-device revocation only affects that device
    expect(store.verifyDevTailorToken(exchangedMac!.botToken)).toEqual({
      botId: botA.id,
      tokenId: exchangedMac!.tokenId,
      label: "MacBook Chrome",
    });
    expect(store.listDevTailorDevices(botA.id).length).toBe(2);
    expect(store.revokeDevTailorToken(botA.id, exchangedMac!.tokenId)).toBe(true);
    expect(store.verifyDevTailorToken(exchangedMac!.botToken)).toBeNull();
    expect(store.verifyDevTailorToken(exchangedWin!.botToken)?.label).toBe("Windows Chrome");

    // Deleting Bot A cleans its directory without affecting Bot B
    expect(store.deleteBot(botA.id)).toBe(true);
    expect(fs.existsSync(path.join(dir, "state", "bots", botA.id))).toBe(false);
    expect(store.getBot(botB.id)?.name).toBe("值班助手");
  });
});

describe("AcpAdapter stdio JSON-RPC integration", () => {
  it("completes initialize -> session/new -> session/prompt streaming and stops cleanly", async () => {
    const dir = makeTempDir("forge-acp-mock-");
    const mockScript = path.join(dir, "mock-acp.ts");
    fs.writeFileSync(
      mockScript,
      `
const decoder = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  const lines = buf.split("\\n");
  buf = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
    } else if (msg.method === "session/new") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-sess-42" } }));
    } else if (msg.method === "session/prompt") {
      const promptText = msg.params.prompt[0].text;
      console.log(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "acp-sess-42", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Echo: " } } }
      }));
      console.log(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "acp-sess-42", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: promptText } } }
      }));
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }));
    }
  }
}
`,
      "utf-8",
    );

    const adapter = new AcpAdapter({
      framework: "antigravity",
      command: process.execPath,
      args: () => [mockScript],
    });

    await adapter.start({
      botId: "bot-test",
      workingDir: dir,
      config: {},
      log: () => {},
      logError: () => {},
    });

    expect(adapter.health().ok).toBe(true);
    expect(adapter.health().sessionId).toBe("acp-sess-42");

    const deltas: string[] = [];
    const res = await adapter.sendPrompt({ text: "你好 ACP" }, (ev) => {
      if (ev.type === "delta") deltas.push(ev.text);
    });

    expect(deltas).toEqual(["Echo: ", "你好 ACP"]);
    expect(res.finalText).toBe("Echo: 你好 ACP");
    expect(res.sessionId).toBe("acp-sess-42");

    await adapter.stop();
    expect(adapter.health().status).toBe("stopped");
  });

  it("coalesces concurrent start() calls into a single spawned ACP process", async () => {
    const dir = makeTempDir("forge-acp-race-");
    const spawnLog = path.join(dir, "spawns.log");
    const mockScript = path.join(dir, "mock-slow-acp.ts");
    fs.writeFileSync(
      mockScript,
      `
import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(spawnLog)}, String(process.pid) + "\\n");
const decoder = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  const lines = buf.split("\\n");
  buf = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      await Bun.sleep(80);
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
    } else if (msg.method === "session/new") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-sess-race" } }));
    }
  }
}
`,
      "utf-8",
    );

    const adapter = new AcpAdapter({
      framework: "antigravity",
      command: process.execPath,
      args: () => [mockScript],
    });

    const ctx = {
      botId: "bot-race",
      workingDir: dir,
      config: {},
      log: () => {},
      logError: () => {},
    };

    try {
      await Promise.all([adapter.start(ctx), adapter.start(ctx)]);
      const pids = fs.readFileSync(spawnLog, "utf-8").trim().split("\n").filter(Boolean);
      expect(pids.length).toBe(1);
      expect(adapter.health().ok).toBe(true);
    } finally {
      await adapter.stop();
      // Clean up any leaked orphan spawned by the buggy pre-fix implementation
      if (fs.existsSync(spawnLog)) {
        for (const pidStr of fs.readFileSync(spawnLog, "utf-8").trim().split("\n").filter(Boolean)) {
          try { process.kill(Number(pidStr), "SIGKILL"); } catch { /* already exited */ }
        }
      }
    }
  });

  it("sends session/cancel when session/prompt times out so stale updates do not bleed into the next turn", async () => {
    const dir = makeTempDir("forge-acp-timeout-");
    const methodLog = path.join(dir, "methods.log");
    const mockScript = path.join(dir, "mock-timeout-acp.ts");
    fs.writeFileSync(
      mockScript,
      `
import fs from "node:fs";
const decoder = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  const lines = buf.split("\\n");
  buf = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    fs.appendFileSync(${JSON.stringify(methodLog)}, String(msg.method ?? "") + "\\n");
    if (msg.method === "initialize") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
    } else if (msg.method === "session/new") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-sess-timeout" } }));
    } else if (msg.method === "session/prompt") {
      // Intentionally hang without replying to trigger timeout
    }
  }
}
`,
      "utf-8",
    );

    const adapter = new AcpAdapter({
      framework: "antigravity",
      command: process.execPath,
      args: () => [mockScript],
      promptTimeoutMs: 120,
    });

    await adapter.start({
      botId: "bot-timeout",
      workingDir: dir,
      config: {},
      log: () => {},
      logError: () => {},
    });

    try {
      await expect(adapter.sendPrompt({ text: "slow turn" })).rejects.toThrow("timed out");
      await Bun.sleep(60);
      const methods = fs.readFileSync(methodLog, "utf-8").trim().split("\n").filter(Boolean);
      expect(methods).toContain("session/cancel");
    } finally {
      await adapter.stop();
    }
  });

  it("renews session/prompt idle timeout on streaming session/update activity so long active turns are not killed", async () => {
    const dir = makeTempDir("forge-acp-active-stream-");
    const mockScript = path.join(dir, "mock-active-stream-acp.ts");
    fs.writeFileSync(
      mockScript,
      `
const decoder = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  const lines = buf.split("\\n");
  buf = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
    } else if (msg.method === "session/new") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-sess-long" } }));
    } else if (msg.method === "session/prompt") {
      for (let i = 1; i <= 4; i++) {
        await Bun.sleep(50);
        console.log(JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp-sess-long",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "step-" + i + " " } }
          }
        }));
      }
      await Bun.sleep(30);
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }));
    }
  }
}
`,
      "utf-8",
    );

    // Idle timeout = 120ms, total turn takes ~230ms (> 120ms) with heartbeats every 50ms
    const adapter = new AcpAdapter({
      framework: "antigravity",
      command: process.execPath,
      args: () => [mockScript],
      promptTimeoutMs: 120,
    });

    await adapter.start({
      botId: "bot-active-long",
      workingDir: dir,
      config: {},
      log: () => {},
      logError: () => {},
    });

    try {
      const res = await adapter.sendPrompt({ text: "run 4-part refactor" });
      expect(res.finalText).toBe("step-1 step-2 step-3 step-4");
    } finally {
      await adapter.stop();
    }
  });

  it("captures availableModels, applies configured model on startup, and hot-switches model without restarting", async () => {
    const dir = makeTempDir("forge-acp-model-");
    const modelLog = path.join(dir, "models.log");
    const mockScript = path.join(dir, "mock-model-acp.ts");
    fs.writeFileSync(
      mockScript,
      `
import fs from "node:fs";
const decoder = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  const lines = buf.split("\\n");
  buf = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
    } else if (msg.method === "session/new") {
      console.log(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "acp-sess-model",
          models: {
            currentModelId: "gemini-4-neon-high",
            availableModels: [
              { modelId: "gemini-4-neon-high", name: "Gemini Neon (High)" },
              { modelId: "gemini-4-carbon-high", name: "Gemini Carbon (High)" },
            ],
          },
        },
      }));
    } else if (msg.method === "session/set_model") {
      fs.appendFileSync(${JSON.stringify(modelLog)}, String(msg.params?.modelId ?? "") + "\\n");
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
    }
  }
}
`,
      "utf-8",
    );

    let spawnCount = 0;
    const store = new BotStore(dir);
    const manager = new BotRuntimeManager({
      store,
      createAdapter: () => {
        spawnCount++;
        return new AcpAdapter({
          framework: "antigravity",
          command: process.execPath,
          args: () => [mockScript],
        });
      },
      log: () => {},
      logError: () => {},
    });

    try {
      const created = await manager.createBot({
        name: "模型切换测试",
        framework: "antigravity",
        frameworkConfig: { workingDir: dir, model: "gemini-4-carbon-high" },
      });

      expect(spawnCount).toBe(1);
      expect(created.runtime.currentModelId).toBe("gemini-4-carbon-high");
      expect(created.runtime.availableModels?.map((m) => m.modelId)).toEqual([
        "gemini-4-neon-high",
        "gemini-4-carbon-high",
      ]);

      // Updating ONLY model must hot-switch without restarting the adapter
      const updated = await manager.updateBot(created.bot.id, {
        frameworkConfig: { workingDir: dir, model: "gemini-4-neon-high" },
      });
      expect(spawnCount).toBe(1);
      expect(updated.runtime.currentModelId).toBe("gemini-4-neon-high");

      const applied = fs.readFileSync(modelLog, "utf-8").trim().split("\n").filter(Boolean);
      expect(applied).toEqual(["gemini-4-carbon-high", "gemini-4-neon-high"]);
    } finally {
      await manager.stopAll();
    }
  });
});

describe("routes/bots.ts + WechatQrManager", () => {
  it("handles Bot CRUD, WeChat QR polling, and DevTailor pair-code endpoints without leaking secrets", async () => {
    const dir = makeTempDir("forge-bots-routes-");
    const store = new BotStore(dir);
    let pollStep = 0;

    const fakeFetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.includes("get_bot_qrcode")) {
        return new Response(JSON.stringify({ qrcode: "qr-key-1", qrcode_img_content: "https://wx.test/qr/1" }), { status: 200 });
      }
      if (url.includes("get_qrcode_status")) {
        pollStep++;
        if (pollStep === 1) {
          return new Response(JSON.stringify({ status: "scanned" }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            status: "confirmed",
            bot_token: "secret-wx-bot-token",
            baseurl: "https://ilink.test",
            ilink_bot_id: "ilink-bot-999",
            ilink_user_id: "wx-user-777",
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const manager = new BotRuntimeManager({
      store,
      wechatQr: new WechatQrManager("https://ilink.test", fakeFetch),
      createAdapter: () => null,
      log: () => {},
      logError: () => {},
    });

    try {
      // Create Bot (disabled so WeChat runner won't actually poll external URL in unit test)
      const createRes = await handleBotRoutes(
        new Request("http://127.0.0.1:9900/bots", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "测试 Bot", framework: "antigravity", enabled: false }),
        }),
        "/bots",
        manager,
      );
      expect(createRes?.status).toBe(201);
      expect(createRes?.headers.get("X-Request-Id")).toBeTruthy();
      const createdJson = (await createRes!.json()) as {
        ok: boolean;
        requestId: string;
        data: { bot: { bot: { id: string } } };
      };
      expect(createdJson.ok).toBe(true);
      const botId = createdJson.data.bot.bot.id;

      // Start WeChat QR
      const qrRes = await handleBotRoutes(
        new Request(`http://127.0.0.1:9900/bots/${botId}/channels/wechat/qr`, { method: "POST" }),
        `/bots/${botId}/channels/wechat/qr`,
        manager,
      );
      const qrJson = (await qrRes!.json()) as { ok: boolean; data: { qrSessionId: string; qrUrl: string } };
      expect(qrJson.ok).toBe(true);
      expect(qrJson.data.qrUrl).toBe("https://wx.test/qr/1");

      // Poll 1: scanned
      const poll1 = await handleBotRoutes(
        new Request(`http://127.0.0.1:9900/bots/${botId}/channels/wechat/qr/${qrJson.data.qrSessionId}`),
        `/bots/${botId}/channels/wechat/qr/${qrJson.data.qrSessionId}`,
        manager,
      );
      expect(((await poll1!.json()) as { data: { status: string } }).data.status).toBe("scanned");

      // Poll 2: confirmed -> saves account, never leaks bot_token in bot view
      const poll2 = await handleBotRoutes(
        new Request(`http://127.0.0.1:9900/bots/${botId}/channels/wechat/qr/${qrJson.data.qrSessionId}`),
        `/bots/${botId}/channels/wechat/qr/${qrJson.data.qrSessionId}`,
        manager,
      );
      const poll2Text = await poll2!.text();
      expect(poll2Text).toContain("confirmed");
      expect(poll2Text).not.toContain("secret-wx-bot-token");

      // DevTailor pair code
      const dtRes = await handleBotRoutes(
        new Request(`http://127.0.0.1:9900/bots/${botId}/channels/devtailor/pair-code`, { method: "POST" }),
        `/bots/${botId}/channels/devtailor/pair-code`,
        manager,
      );
      const dtJson = (await dtRes!.json()) as { ok: boolean; data: { connectCode: string } };
      expect(dtJson.ok).toBe(true);
      expect(dtJson.data.connectCode).toMatch(/^dt:\/\/.+:34781#\d{6}$/);

      // Bind DingTalk Stream credentials + allowlist (never leaks clientSecret)
      const dingRes = await handleBotRoutes(
        new Request(`http://127.0.0.1:9900/bots/${botId}/channels/dingtalk/bind`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            clientId: "ding_client_001",
            clientSecret: "ding_top_secret_999",
            robotCode: "ding_robot_001",
            allowlist: ["staff_01", "cid_group_01"],
          }),
        }),
        `/bots/${botId}/channels/dingtalk/bind`,
        manager,
      );
      expect(dingRes?.status).toBe(200);
      const dingText = await dingRes!.text();
      expect(dingText).toContain("ding_clien");
      expect(dingText).not.toContain("ding_top_secret_999");

      // Bind Feishu SDK credentials + update allowlist (never leaks appSecret)
      const fsRes = await handleBotRoutes(
        new Request(`http://127.0.0.1:9900/bots/${botId}/channels/feishu/bind`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            appId: "cli_feishu_001",
            appSecret: "feishu_top_secret_888",
            domain: "feishu",
            allowlist: ["ou_user_01"],
          }),
        }),
        `/bots/${botId}/channels/feishu/bind`,
        manager,
      );
      expect(fsRes?.status).toBe(200);
      const fsText = await fsRes!.text();
      expect(fsText).toContain("cli_feishu");
      expect(fsText).not.toContain("feishu_top_secret_888");

      const putAllowRes = await handleBotRoutes(
        new Request(`http://127.0.0.1:9900/bots/${botId}/channels/feishu/allowlist`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ allowlist: ["ou_user_01", "oc_chat_02"] }),
        }),
        `/bots/${botId}/channels/feishu/allowlist`,
        manager,
      );
      expect(putAllowRes?.status).toBe(200);
      expect(store.getChannelAllowlist(botId, "feishu")).toEqual(["ou_user_01", "oc_chat_02"]);

      // Continuous message timeline persistence
      store.appendMessage(botId, { role: "user", channel: "wechat", sender: "wx-user-777", text: "你好" });
      store.appendMessage(botId, { role: "bot", channel: "wechat", sender: "测试 Bot", text: "在的" });
      const msgsRes = await handleBotRoutes(
        new Request(`http://127.0.0.1:9900/bots/${botId}/messages?limit=50`),
        `/bots/${botId}/messages`,
        manager,
      );
      const msgsJson = (await msgsRes!.json()) as {
        ok: boolean;
        data: { messages: Array<{ role: string; text: string }> };
      };
      expect(msgsJson.ok).toBe(true);
      expect(msgsJson.data.messages.map((m) => `${m.role}:${m.text}`)).toEqual(["user:你好", "bot:在的"]);
    } finally {
      await manager.stopAll();
    }
  });
});

describe("ClaudeAdapter & CodexAdapter + DevTailor LAN /pair", () => {
  it("runs ClaudeAdapter stream-json and captures session_id for resume", async () => {
    const dir = makeTempDir("forge-claude-mock-");
    const mockScript = path.join(dir, "mock-claude.sh");
    fs.writeFileSync(
      mockScript,
      `#!/bin/sh
echo '{"type":"system","session_id":"cc-sess-1"}'
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"Hello from Claude"}]}}'
echo '{"type":"result","session_id":"cc-sess-1","result":"Hello from Claude"}'
`,
      { mode: 0o755 },
    );

    const adapter = new ClaudeAdapter(mockScript);
    await adapter.start({ botId: "b1", workingDir: dir, config: {}, log: () => {}, logError: () => {} });
    const res = await adapter.sendPrompt({ text: "hi" });
    expect(res.finalText).toBe("Hello from Claude");
    expect(res.sessionId).toBe("cc-sess-1");
    await adapter.stop();
  });

  it("runs CodexAdapter exec --json and captures thread_id for resume", async () => {
    const dir = makeTempDir("forge-codex-mock-");
    const mockScript = path.join(dir, "mock-codex.sh");
    fs.writeFileSync(
      mockScript,
      `#!/bin/sh
echo '{"type":"thread.started","thread_id":"cdx-thread-9"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"Hello from Codex"}}'
`,
      { mode: 0o755 },
    );

    const adapter = new CodexAdapter(mockScript);
    await adapter.start({ botId: "b2", workingDir: dir, config: {}, log: () => {}, logError: () => {} });
    const res = await adapter.sendPrompt({ text: "hi" });
    expect(res.finalText).toBe("Hello from Codex");
    expect(res.sessionId).toBe("cdx-thread-9");
    await adapter.stop();
  });

  it("exchanges DevTailor LAN pair code via POST /pair and verifies botToken", async () => {
    const dir = makeTempDir("forge-dt-pair-");
    const store = new BotStore(dir);
    const bot = store.createBot({ name: "LAN Bot", framework: "antigravity" });
    const pair = store.generateDevTailorPairCode(bot.id, 34781, "192.168.1.20");

    const server = new DevTailorServer({
      port: 0,
      host: "127.0.0.1",
      allowLan: true,
      exchangePairCode: (code, label) => {
        const res = store.exchangeDevTailorPairCode(code, label);
        return res ? { ...res, botName: bot.name } : null;
      },
      verifyBotToken: (token) => store.verifyDevTailorToken(token),
    });

    const port = await server.start();
    try {
      const pairRes = await fetch(`http://127.0.0.1:${port}/pair`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-DevTailor-Client": "abcdefghijklmnop",
        },
        body: JSON.stringify({ code: pair.code, deviceLabel: "Test Browser" }),
      });
      expect(pairRes.status).toBe(200);
      const data = (await pairRes.json()) as { ok: boolean; botId: string; botToken: string; botName: string };
      expect(data.ok).toBe(true);
      expect(data.botId).toBe(bot.id);
      expect(data.botName).toBe("LAN Bot");
      expect(store.verifyDevTailorToken(data.botToken)?.botId).toBe(bot.id);
    } finally {
      await server.stop();
    }
  });

  it("rejects unpaired/invalid /review and disables /cancel in Bot mode (no legacy Claude fallback)", async () => {
    const dir = makeTempDir("forge-dt-botmode-");
    const store = new BotStore(dir);
    const bot = store.createBot({ name: "Strict Bot", framework: "antigravity" });

    const server = new DevTailorServer({
      port: 0,
      host: "127.0.0.1",
      allowLan: true,
      verifyBotToken: (token) => store.verifyDevTailorToken(token),
      onBotReview: async () => {},
    });

    const port = await server.start();
    try {
      // Unpaired WS upgrade must be rejected in strict Bot mode (no legacy fallback)
      const wsRejected = await new Promise<boolean>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?clientId=tab_strict`, {
          headers: { Origin: "chrome-extension://abcdefghijklmnop" },
        } as unknown as string[]);
        ws.onopen = () => { ws.close(); resolve(false); };
        ws.onerror = () => resolve(true);
      });
      expect(wsRejected).toBe(true);

      const activateNoToken = await fetch(`http://127.0.0.1:${port}/activate`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-DevTailor-Client": "abcdefghijklmnop" },
        body: JSON.stringify({ clientId: "tab_strict" }),
      });
      expect(activateNoToken.status).toBe(401);

      const noTokenRes = await fetch(`http://127.0.0.1:${port}/review`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-DevTailor-Client": "abcdefghijklmnop" },
        body: JSON.stringify({ type: "review", clientId: "tab_strict", payload: { text: "hi" } }),
      });
      expect(noTokenRes.status).toBe(401);
      const noTokenBody = (await noTokenRes.json()) as { code: string };
      expect(noTokenBody.code).toBe("bot_not_paired");

      const badTokenRes = await fetch(`http://127.0.0.1:${port}/review`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-DevTailor-Client": "abcdefghijklmnop",
          "X-DevTailor-Token": "dtk_invalid",
        },
        body: JSON.stringify({ type: "review", clientId: "tab_strict", payload: { text: "hi" } }),
      });
      expect(badTokenRes.status).toBe(401);
      const badTokenBody = (await badTokenRes.json()) as { code: string };
      expect(badTokenBody.code).toBe("bot_token_invalid");

      const cancelRes = await fetch(`http://127.0.0.1:${port}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-DevTailor-Client": "abcdefghijklmnop" },
        body: JSON.stringify({ clientId: "tab_strict" }),
      });
      expect(cancelRes.status).toBe(410);
      const cancelBody = (await cancelRes.json()) as { code: string };
      expect(cancelBody.code).toBe("gone");

      expect(bot.id).toBeTruthy();
    } finally {
      await server.stop();
    }
  });

  it("serves Hub BotStore history on GET /sessions/active and disables legacy DevTailor session endpoints", async () => {
    const dir = makeTempDir("forge-dt-hub-history-");
    const store = new BotStore(dir);
    const bot = store.createBot({ name: "History Bot", framework: "antigravity" });
    const pair = store.generateDevTailorPairCode(bot.id, 34781, "127.0.0.1");
    const exchanged = store.exchangeDevTailorPairCode(pair.code, "Test Chrome")!;

    store.appendMessage(bot.id, { role: "user", channel: "wechat", sender: "wx-u1", text: "微信来的消息" });
    store.appendMessage(bot.id, {
      role: "user",
      channel: "devtailor",
      sender: "tab_1",
      text: "",
      context: {
        pageUrl: "https://localhost:5173/node",
        marks: [{ index: 1, selector: "button.status", desc: "离线 / 掉线", annotation: "移出状态列" }],
      },
    });
    store.appendMessage(bot.id, { role: "bot", channel: "wechat", sender: bot.name, text: "Hub 统一历史回复" });

    const server = new DevTailorServer({
      port: 0,
      host: "127.0.0.1",
      allowLan: true,
      verifyBotToken: (token) => {
        const hit = store.verifyDevTailorToken(token);
        return hit ? { ...hit, botName: bot.name } : null;
      },
      getBotHistory: (botId, limit = 200) => ({
        botId,
        botName: bot.name,
        messages: store.listMessages(botId, limit).map((m) => ({
          id: m.id,
          role: (m.role === "user" ? "user" : "assistant") as "user" | "assistant",
          type: "text" as const,
          content: m.text || (m.context?.marks?.length ? `发送 ${m.context.marks.length} 个标记` : ""),
          ...(m.context?.marks?.length
            ? { marks: m.context.marks.map((mk) => ({ index: mk.index, selector: mk.selector, desc: mk.desc, comment: mk.annotation })) }
            : {}),
          ...(m.context ? { context: m.context } : {}),
          timestamp: Date.parse(m.ts) || Date.now(),
        })),
      }),
      onBotReview: async () => {},
    });

    const port = await server.start();
    try {
      // Unpaired returns empty hub_bot history
      const unpairedRes = await fetch(`http://127.0.0.1:${port}/sessions/active`, {
        headers: { "X-DevTailor-Client": "abcdefghijklmnop" },
      });
      expect(unpairedRes.status).toBe(200);
      const unpairedBody = (await unpairedRes.json()) as { source: string; activeSessionId: string; messages: unknown[] };
      expect(unpairedBody.source).toBe("hub_bot");
      expect(unpairedBody.activeSessionId).toBe("unpaired");
      expect(unpairedBody.messages).toEqual([]);

      // Paired returns Hub BotStore history directly
      const activeRes = await fetch(`http://127.0.0.1:${port}/sessions/active`, {
        headers: {
          "X-DevTailor-Client": "abcdefghijklmnop",
          "X-DevTailor-Token": exchanged.botToken,
        },
      });
      expect(activeRes.status).toBe(200);
      const activeBody = (await activeRes.json()) as {
        source: string;
        activeSessionId: string;
        messages: Array<{ role: string; content: string; marks?: Array<{ index: number; selector: string }>; context?: { pageUrl?: string } }>;
      };
      expect(activeBody.source).toBe("hub_bot");
      expect(activeBody.activeSessionId).toBe(`bot:${bot.id}`);
      expect(activeBody.messages.map((m) => `${m.role}:${m.content}`)).toEqual([
        "user:微信来的消息",
        "user:发送 1 个标记",
        "assistant:Hub 统一历史回复",
      ]);
      expect(activeBody.messages[1].marks?.[0].selector).toBe("button.status");
      expect(activeBody.messages[1].context?.pageUrl).toBe("https://localhost:5173/node");

      // Legacy session list & new-session are disabled (410)
      const listRes = await fetch(`http://127.0.0.1:${port}/sessions`, {
        headers: { "X-DevTailor-Client": "abcdefghijklmnop" },
      });
      expect(listRes.status).toBe(410);

      const newRes = await fetch(`http://127.0.0.1:${port}/new-session`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-DevTailor-Client": "abcdefghijklmnop" },
        body: JSON.stringify({ clientId: "tab_1" }),
      });
      expect(newRes.status).toBe(410);
    } finally {
      await server.stop();
    }
  });

  it("serves Streamable HTTP MCP tools/list and send_channel_reply without duplicate fallback", async () => {
    const dir = makeTempDir("forge-bot-mcp-");
    const store = new BotStore(dir);
    const bot = store.createBot({ name: "MCP Bot", framework: "antigravity" });
    const sinkReplies: string[] = [];
    const sinkMessageIds: Array<string | undefined> = [];

    const manager = new BotRuntimeManager({
      store,
      createAdapter: () => ({
        framework: "antigravity",
        async start() {},
        async stop() {},
        health: () => ({ ok: true, status: "running", sessionId: "s-mcp" }),
        async sendPrompt(_input, onEvent) {
          onEvent?.({ type: "tool_start", toolId: "t-read", name: "read_file" });
          onEvent?.({ type: "tool_end", toolId: "t-read", ok: true, durationMs: 42 });
          onEvent?.({ type: "tool_start", toolId: "t-send", name: "forge-bot/send_channel_reply" });
          // Simulate model calling MCP send_channel_reply mid-turn
          const callRes = await handleBotMcpRequest(
            new Request(`http://127.0.0.1:9900/mcp/bots/${bot.id}`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: { name: "send_channel_reply", arguments: { text: "精简结论：已修复按钮样式" } },
              }),
            }),
            `/mcp/bots/${bot.id}`,
            manager,
          );
          expect(callRes?.status).toBe(200);
          onEvent?.({ type: "tool_end", toolId: "t-send", ok: true, durationMs: 18 });
          return { finalText: "这是冗长的内部推理总结，不应再重复发给渠道", sessionId: "s-mcp" };
        },
        async interrupt() {},
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      // Unbound bot omits send_channel_reply; binding DevTailor mounts it automatically
      const pair = store.generateDevTailorPairCode(bot.id, 34781, "127.0.0.1");
      store.exchangeDevTailorPairCode(pair.connectCode, "Chrome Test");

      const listRes = await handleBotMcpRequest(
        new Request(`http://127.0.0.1:9900/mcp/bots/${bot.id}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
        `/mcp/bots/${bot.id}`,
        manager,
      );
      const listJson = (await listRes!.json()) as { result: { tools: Array<{ name: string }> } };
      expect(listJson.result.tools.some((t) => t.name === "send_channel_reply")).toBe(true);

      await manager.dispatchPrompt(bot.id, "帮我改按钮", "devtailor", "c1", undefined, (text, messageId) => {
        sinkReplies.push(text);
        sinkMessageIds.push(messageId);
      });

      // Only the concise MCP tool reply was sent to the channel sink; verbose finalText was NOT duplicated to sink
      expect(sinkReplies).toEqual(["精简结论：已修复按钮样式"]);
      // Web timeline has ONE bot message with tools[] (including enriched send_channel_reply) + full finalText
      const msgs = store.listMessages(bot.id);
      const botMsgs = msgs.filter((m) => m.role === "bot");
      expect(botMsgs.length).toBe(1);
      // Channel WS push and persisted BotStore record share the exact same authoritative messageId
      expect(sinkMessageIds).toEqual([botMsgs[0].id]);
      expect(botMsgs[0].text).toBe("这是冗长的内部推理总结，不应再重复发给渠道");
      expect(botMsgs[0].tools).toEqual([
        { toolId: "t-read", name: "read_file", status: "done", durationMs: 42 },
        {
          toolId: "t-send",
          name: "forge-bot/send_channel_reply",
          status: "done",
          summary: "精简结论：已修复按钮样式",
          durationMs: 18,
        },
      ]);
    } finally {
      await manager.stopAll();
    }
  });

  it("wraps devtailor and wechat with <channel> protocol while keeping dashboard raw", async () => {
    const dir = makeTempDir("forge-bot-channel-protocol-");
    const store = new BotStore(dir);
    const bot = store.createBot({ name: "Channel Bot", framework: "antigravity" });
    const receivedPrompts: Array<{ channel: string; text: string }> = [];
    const devtailorSinkReplies: string[] = [];
    const wechatSinkReplies: string[] = [];

    const manager = new BotRuntimeManager({
      store,
      createAdapter: () => ({
        framework: "antigravity",
        async start() {},
        async stop() {},
        health: () => ({ ok: true, status: "running", sessionId: "s-proto" }),
        async sendPrompt(input) {
          receivedPrompts.push({ channel: input.channel ?? "", text: input.text });
          if (input.channel === "devtailor") {
            return { finalText: "侧边栏兜底结论", sessionId: "s-proto" };
          }
          if (input.channel === "wechat") {
            return { finalText: "微信兜底结论", sessionId: "s-proto" };
          }
          return { finalText: "控制台完整回复", sessionId: "s-proto" };
        },
        async interrupt() {},
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      await manager.dispatchPrompt(bot.id, "控制台提问", "dashboard", "user");
      await manager.dispatchPrompt(bot.id, "帮我看看页面", "devtailor", "c1", undefined, (text) => {
        devtailorSinkReplies.push(text);
      });
      await manager.dispatchPrompt(bot.id, "微信发来的消息", "wechat", "wx-u1", undefined, (text) => {
        wechatSinkReplies.push(text);
      });

      // Dashboard: raw prompt, no <channel> wrapper
      expect(receivedPrompts[0]).toEqual({ channel: "dashboard", text: "控制台提问" });

      // DevTailor & WeChat: ops-server style <channel> wrapper + fallback when tool not called
      expect(receivedPrompts[1].text).toContain('<channel source="devtailor" event="message">');
      expect(receivedPrompts[1].text).toContain("send_channel_reply");
      expect(devtailorSinkReplies).toEqual(["侧边栏兜底结论"]);

      expect(receivedPrompts[2].text).toContain('<channel source="wechat" event="message">');
      expect(receivedPrompts[2].text).toContain("send_channel_reply");
      expect(wechatSinkReplies).toEqual(["微信兜底结论"]);
    } finally {
      await manager.stopAll();
    }
  });

  it("streams Bot lifecycle events over WebSocket (/ws?bot=...) for both dashboard send and external channel turns", async () => {
    const dir = makeTempDir("forge-bot-ws-");
    const store = new BotStore(dir);
    const bot = store.createBot({ name: "WS Bot", framework: "antigravity" });

    const manager = new BotRuntimeManager({
      store,
      createAdapter: () => ({
        framework: "antigravity",
        async start() {},
        async stop() {},
        health: () => ({ ok: true, status: "running", sessionId: "s-ws" }),
        async sendPrompt(input, onEvent) {
          onEvent?.({ type: "reasoning_delta", text: "先检查文件再回复" });
          onEvent?.({ type: "tool_start", toolId: "t1", name: "read_file" });
          onEvent?.({ type: "tool_end", toolId: "t1", ok: true, durationMs: 12 });
          onEvent?.({ type: "delta", text: "你好，" });
          onEvent?.({ type: "delta", text: `收到 ${input.channel}` });
          return { finalText: `你好，收到 ${input.channel}`, sessionId: "s-ws" };
        },
        async interrupt() {},
      }),
      log: () => {},
      logError: () => {},
    });

    const server = Bun.serve<WsBotSocketData>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        const url = new URL(req.url);
        const botId = url.searchParams.get("bot") ?? "";
        if (url.pathname === "/ws" && botId) {
          const ok = srv.upgrade(req, { data: { botId } });
          if (ok) return undefined as unknown as Response;
        }
        return new Response("not found", { status: 404 });
      },
      websocket: {
        open(ws) { handleBotWsOpen(ws, manager); },
        message(ws, msg) { handleBotWsMessage(ws, msg, manager); },
        close(ws) { handleBotWsClose(ws); },
      },
    });

    try {
      const events: Array<Record<string, unknown>> = [];
      const waitForEvent = (predicate: (ev: Record<string, unknown>) => boolean, timeoutMs = 3000) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const existing = events.find(predicate);
          if (existing) return resolve(existing);
          const timer = setTimeout(() => reject(new Error("timed out waiting for WS event")), timeoutMs);
          const check = () => {
            const hit = events.find(predicate);
            if (hit) {
              clearTimeout(timer);
              resolve(hit);
            } else {
              setTimeout(check, 10);
            }
          };
          check();
        });

      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws?bot=${encodeURIComponent(bot.id)}`);
      ws.addEventListener("message", (ev) => {
        events.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
      });

      await waitForEvent((e) => e.type === "connected");

      // Ping/pong
      ws.send(JSON.stringify({ type: "ping" }));
      await waitForEvent((e) => e.type === "pong");

      // Dashboard send over WS
      ws.send(JSON.stringify({ type: "send", text: "WS 测试" }));
      const end1 = await waitForEvent(
        (e) => e.type === "turn_end" && (e.botMessage as { text?: string })?.text === "你好，收到 dashboard",
      );
      expect(events.some((e) => e.type === "reasoning_delta" && e.text === "先检查文件再回复")).toBe(true);
      const streamedText = events
        .filter((e) => e.type === "delta")
        .map((e) => String(e.text ?? ""))
        .join("");
      expect(streamedText).toBe("你好，收到 dashboard");
      expect(events.some((e) => e.type === "tool_start" && e.name === "read_file")).toBe(true);
      expect(((end1.botMessage as { tools?: unknown[] }).tools ?? []).length).toBe(1);
      expect((end1.botMessage as { reasoning?: string }).reasoning).toBe("先检查文件再回复");

      // External devtailor turn also broadcasts live to connected WS client
      await manager.dispatchPrompt(bot.id, "侧边栏来的消息", "devtailor", "c1");
      await waitForEvent(
        (e) => e.type === "turn_end" && (e.botMessage as { text?: string })?.text === "你好，收到 devtailor",
      );

      ws.close();
    } finally {
      server.stop(true);
      await manager.stopAll();
    }
  });

  it("handles expected ACP adapter shutdown after restart_hub without recording a red error", async () => {
    const dir = makeTempDir("forge-bot-restart-shutdown-");
    const store = new BotStore(dir);
    const bot = store.createBot({ name: "Restart Bot", framework: "antigravity" });
    const emitted: string[] = [];

    const manager = new BotRuntimeManager({
      store,
      createAdapter: () => ({
        framework: "antigravity",
        async start() {},
        async stop() {},
        health: () => ({ ok: true, status: "running", sessionId: "s-restart" }),
        async sendPrompt(_input, onEvent) {
          onEvent?.({ type: "tool_start", toolId: "t-restart", name: "restart_hub" });
          manager.markRestartRequested(bot.id);
          onEvent?.({ type: "tool_end", toolId: "t-restart", ok: true, durationMs: 80 });
          throw new Error("ACP adapter stopped");
        },
        async interrupt() {},
      }),
    });

    const unsub = manager.subscribeEvents(bot.id, (ev) => emitted.push(ev.type));
    try {
      const res = await manager.dispatchPrompt(bot.id, "重启 hub", "dashboard", "u1");
      expect(res.finalText).toContain("Hub 正在重启");
      expect(emitted).not.toContain("error");
      expect(emitted).toContain("turn_end");
      const msgs = store.listMessages(bot.id, 10);
      const last = msgs[msgs.length - 1];
      expect(last?.meta).not.toBe("error");
      expect(last?.text).not.toContain("执行失败");
    } finally {
      unsub();
      await manager.stopAll();
    }
  });
});
