import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AppError } from "../core/http.js";
import { handleBotMcpRequest } from "../mcp/mcp-endpoint.js";
import { BotWechatRunner } from "../channels/wechat/runner.js";
import { BotFeishuRunner } from "../channels/feishu/runner.js";
import { BotDingTalkRunner } from "../channels/dingtalk/runner.js";
import { requestHubRestart } from "./hub-restart.js";
import { BotRuntimeManager } from "./manager.js";
import { BotStore } from "./store.js";
import type { PromptInput } from "./types.js";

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

describe("Emergency Lock (HUB_LOCKED) — mid-turn outbound, MCP, post-restart hook & IM runners", () => {
  it("blocks mid-turn send_channel_reply, deliverToolReply turn.sink, dispatchPrompt fallback sink, sendChannelFile, assignTeamRole, and restart_hub", async () => {
    const hubDir = makeTempDir("hub-lock-audit-");
    const store = new BotStore(hubDir);
    let locked = false;
    const deliveredTexts: string[] = [];

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => locked,
      createAdapter: () => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running" as const }),
        sendPrompt: async (_input: PromptInput) => {
          // Simulate Hub getting locked MID-TURN before reply goes out!
          locked = true;
          return { finalText: "回合中途加锁后不该发出的兜底文本" };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const leader = store.createBot({
        name: "Leader",
        tier: "leader",
        framework: "custom",
        frameworkConfig: { workingDir: hubDir },
      });
      const worker = store.createBot({
        name: "Worker",
        tier: "worker",
        framework: "custom",
        frameworkConfig: { workingDir: hubDir },
      });

      // 1. Mid-turn lock MUST block dispatchPrompt's end-of-turn fallback `turn.sink`
      await manager.dispatchPrompt(leader.id, "hi", "wechat", "wx-u1", undefined, async (txt) => {
        deliveredTexts.push(txt);
      });
      expect(deliveredTexts).toHaveLength(0);

      // 2. MCP send_channel_reply & restart_hub MUST be rejected with [423 HUB_LOCKED]
      const replyRes = await mcpPost(manager, leader.id, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "send_channel_reply", arguments: { text: "locked outbound" } },
      });
      const replyResult = replyRes.result as { isError?: boolean; content: Array<{ text: string }> };
      expect(replyResult.isError).toBe(true);
      expect(replyResult.content[0]!.text).toContain("423 HUB_LOCKED");

      const restartRes = await mcpPost(manager, leader.id, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "restart_hub", arguments: { confirm: true, reason: "test while locked" } },
      });
      const restartResult = restartRes.result as { isError?: boolean; content: Array<{ text: string }> };
      expect(restartResult.isError).toBe(true);
      expect(restartResult.content[0]!.text).toContain("423 HUB_LOCKED");

      // 3. Direct manager.sendChannelFile & manager.assignTeamRole MUST throw 423 HUB_LOCKED
      let fileErr: unknown;
      try {
        await manager.sendChannelFile(leader.id, "wechat", "/tmp/a.png");
      } catch (err) {
        fileErr = err;
      }
      expect(fileErr).toBeInstanceOf(AppError);
      expect((fileErr as AppError).status).toBe(423);
      expect((fileErr as AppError).code).toBe("HUB_LOCKED");

      let roleErr: unknown;
      try {
        await manager.assignTeamRole(leader.id, { targetBotId: worker.id, roleTitle: "新头衔" });
      } catch (err) {
        roleErr = err;
      }
      expect(roleErr).toBeInstanceOf(AppError);
      expect((roleErr as AppError).status).toBe(423);

      // 4. Direct deliverToolReply with active turn.sink MUST throw 423 HUB_LOCKED when locked
      let midTurnToolReplyErr: unknown;
      const manager2 = new BotRuntimeManager({
        store,
        isHubLocked: () => locked,
        createAdapter: () => ({
          framework: "custom",
          start: async () => {},
          stop: async () => {},
          interrupt: async () => {},
          health: () => ({ ok: true, status: "running" as const }),
          sendPrompt: async () => {
            locked = true;
            try {
              await manager2.deliverToolReply(leader.id, "mid-turn tool reply");
            } catch (err) {
              midTurnToolReplyErr = err;
            }
            return { finalText: "fallback blocked too" };
          },
        }),
        log: () => {},
        logError: () => {},
      });
      locked = false;
      try {
        await manager2.dispatchPrompt(leader.id, "trigger", "wechat", "wx-u1", undefined, async (txt) => {
          deliveredTexts.push(txt);
        });
      } finally {
        await manager2.stopAll();
      }
      expect(midTurnToolReplyErr).toBeInstanceOf(AppError);
      expect((midTurnToolReplyErr as AppError).status).toBe(423);
      expect(deliveredTexts).toHaveLength(0);

      // 5. Post-restart hook skipped while locked, and requestHubRestart rejected when lock.json locked=true
      locked = true;
      let wxPushCount = 0;
      fs.writeFileSync(
        path.join(hubDir, ".pending-post-restart.json"),
        JSON.stringify({
          jobId: "rst-locked-test",
          botId: leader.id,
          channel: "wechat",
          reason: "test",
          resumePrompt: "should not run while locked",
          createdAt: Date.now(),
          notifyWechat: {
            baseUrl: "http://127.0.0.1:1",
            token: "tok",
            toUserId: "u1",
            contextToken: "",
          },
        }),
        { mode: 0o600 },
      );
      const resumed = await manager.runPendingPostRestartHook({
        sendWechatText: async () => {
          wxPushCount++;
        },
      });
      expect(resumed).toBe(false);
      expect(wxPushCount).toBe(0);

      fs.writeFileSync(path.join(hubDir, "lock.json"), JSON.stringify({ locked: true }), { mode: 0o600 });
      const directRestart = requestHubRestart({ confirm: true, reason: "locked", hubDir });
      expect(directRestart.accepted).toBe(false);
      expect(directRestart.message).toContain("423 HUB_LOCKED");
    } finally {
      await manager.stopAll();
    }
  });

  it("blocks outbound sendText/sendFile at WeChat, Feishu, and DingTalk runner layers when isLocked returns true", async () => {
    const hubDir = makeTempDir("hub-lock-runners-");
    const store = new BotStore(hubDir);
    const bot = store.createBot({ name: "RunnerBot", framework: "custom" });
    const lockedFn = () => true;

    const wx = new BotWechatRunner(bot.id, store, async () => {}, () => {}, () => {}, lockedFn);
    await expect(wx.sendText("hi")).rejects.toThrow("Hub 当前已锁定");
    await expect(wx.sendFile("/tmp/a.png")).rejects.toThrow("Hub 当前已锁定");

    const fsRunner = new BotFeishuRunner({
      botId: bot.id,
      getCredentials: () => null,
      getAllowlist: () => [],
      mediaDir: hubDir,
      onInboundMessage: async () => {},
      log: () => {},
      logError: () => {},
      isLocked: lockedFn,
    });
    await expect(fsRunner.sendText("hi")).rejects.toThrow("Hub 当前已锁定");
    await expect(fsRunner.sendFile("/tmp/a.png")).rejects.toThrow("Hub 当前已锁定");

    const dtRunner = new BotDingTalkRunner({
      botId: bot.id,
      mediaDir: hubDir,
      onInboundMessage: async () => {},
      isLocked: lockedFn,
    });
    await expect(dtRunner.sendText("hi")).rejects.toThrow("Hub 当前已锁定");
    await expect(dtRunner.sendFile("/tmp/a.png")).rejects.toThrow("Hub 当前已锁定");
  });
});
