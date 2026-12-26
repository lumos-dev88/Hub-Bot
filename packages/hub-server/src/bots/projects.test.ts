import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpAdapter } from "../adapters/acp-adapter.js";
import { BotRuntimeManager } from "./manager.js";
import { BotStore } from "./store.js";
import { handleBotRoutes } from "../routes/bots.js";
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

describe("Agent Bot Continuous Session + Dynamic Multi-Folder Workspace Scope", () => {
  it("keeps a single continuous sessionId and unified timeline across multi-folder scope changes & read-only mode", async () => {
    const hubDir = makeTempDir("hub-bot-scope-hub-");
    const projADir = makeTempDir("hub-bot-dir-a-");
    const projBDir = makeTempDir("hub-bot-dir-b-");
    fs.mkdirSync(path.join(projBDir, ".git"), { recursive: true });

    const mockScript = path.join(hubDir, "mock-continuous-acp.ts");
    fs.writeFileSync(
      mockScript,
      `
const decoder = new TextDecoder();
let buf = "";
let counter = 0;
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
      counter++;
      const sid = "sess-" + counter;
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } }));
    } else if (msg.method === "session/resume") {
      const sid = String(msg.params?.sessionId ?? "");
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } }));
    } else if (msg.method === "session/prompt") {
      const sid = String(msg.params?.sessionId ?? "");
      const text = String(msg.params?.prompt?.[0]?.text ?? "");
      const modeMatch = /mode="([^"]+)"/.exec(text);
      const reply = "sid=" + sid + "|mode=" + (modeMatch ? modeMatch[1] : "none") + "|body=" + text.replace(/\\n/g, " ");
      console.log(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } }
      }));
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }));
    }
  }
}
`,
      "utf-8",
    );

    let spawnCount = 0;
    const store = new BotStore(hubDir);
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
        name: "前端开发 Agent",
        framework: "antigravity",
        frameworkConfig: { workingDir: projADir },
      });
      expect(spawnCount).toBe(1);
      expect(created.projects.length).toBe(1);
      expect(created.selectedProjectIds).toEqual(["default"]);

      // Turn 1 in folder A -> establishes sess-1
      const res1 = await manager.dispatchPrompt(created.bot.id, "hello folder A", "dashboard", "user");
      expect(res1.finalText).toContain("sid=sess-1|mode=guided_dirs");
      expect(res1.finalText).toContain(projADir);

      // Add folder B with activate=true -> appends/activates folder B WITHOUT resetting sess-1!
      const addRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/bots/${created.bot.id}/projects`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "sant-ops", workingDir: projBDir, activate: true }),
        }),
        `/bots/${created.bot.id}/projects`,
        manager,
      );
      expect(addRes!.status).toBe(201);
      const addJson = (await addRes!.json()) as {
        ok: boolean;
        data: {
          bot: {
            activeProjectId: string;
            selectedProjectIds: string[];
            selectedDirs: string[];
            projects: Array<{ id: string; name: string }>;
          };
        };
      };
      expect(addJson.ok).toBe(true);
      const projBId = addJson.data.bot.activeProjectId;
      expect(projBId).not.toBe("default");
      // Both folder B and default folder A are selected in multi-folder scope!
      expect(addJson.data.bot.selectedProjectIds).toEqual([projBId, "default"]);
      expect(spawnCount).toBe(1);

      // Turn 2 with BOTH folders selected -> MUST keep sid=sess-1 and inject both dirs!
      const res2 = await manager.dispatchPrompt(created.bot.id, "edit across A and B", "dashboard", "user");
      expect(res2.finalText).toContain("sid=sess-1|mode=guided_dirs");
      expect(res2.finalText).toContain(projADir);
      expect(res2.finalText).toContain(projBDir);

      // Clear folder selection via PUT /bots/:botId/projects/selection -> enters GLOBAL access (no scope restriction), STILL sid=sess-1!
      const clearRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/bots/${created.bot.id}/projects/selection`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ selectedProjectIds: [] }),
        }),
        `/bots/${created.bot.id}/projects/selection`,
        manager,
      );
      expect(clearRes!.status).toBe(200);
      const res3 = await manager.dispatchPrompt(created.bot.id, "global workspace access", "dashboard", "user");
      expect(res3.finalText).toContain("sid=sess-1|mode=none|body=global workspace access");

      // Unified continuous timeline contains all turns regardless of folder scope
      const allMessages = store.listMessages(created.bot.id, 50);
      expect(allMessages.some((m) => m.text === "hello folder A")).toBe(true);
      expect(allMessages.some((m) => m.text === "edit across A and B")).toBe(true);
      expect(allMessages.some((m) => m.text === "global workspace access")).toBe(true);

      // WeChat slash commands: /dirs, /dirs 1,2, /use 2
      const wxReplies: string[] = [];
      await manager.dispatchPrompt(created.bot.id, "/dirs", "wechat", "u1", undefined, (t) => {
        wxReplies.push(t);
      });
      expect(wxReplies[0]).toContain("全局访问");

      await manager.dispatchPrompt(created.bot.id, "/dirs 1,2", "wechat", "u1", undefined, (t) => {
        wxReplies.push(t);
      });
      expect(wxReplies[1]).toContain("sant-ops");
      expect(store.getProjectsState(created.bot.id).selectedProjectIds.length).toBe(2);

      await manager.dispatchPrompt(created.bot.id, "/use 2", "wechat", "u1", undefined, (t) => {
        wxReplies.push(t);
      });
      expect(wxReplies[2]).toContain("sant-ops");
      expect(store.getProjectsState(created.bot.id).selectedProjectIds).toEqual([projBId]);

      // Directory browse endpoint lists subdirectories and detects .git repos
      const browseRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/bots/fs/browse?path=${encodeURIComponent(path.dirname(projBDir))}`),
        "/bots/fs/browse",
        manager,
      );
      expect(browseRes!.status).toBe(200);
      const browseJson = (await browseRes!.json()) as {
        ok: boolean;
        data: { dirs: Array<{ name: string; isGitRepo: boolean }> };
      };
      const foundB = browseJson.data.dirs.find((d) => d.name === path.basename(projBDir));
      expect(foundB?.isGitRepo).toBe(true);
    } finally {
      await manager.stopAll();
    }
  });

  it("non-destructively merges legacy per-project messages.jsonl into unified chronological timeline", () => {
    const hubDir = makeTempDir("hub-bot-legacy-merge-");
    const store = new BotStore(hubDir);
    const bot = store.createBot({
      name: "迁移测试 Bot",
      framework: "claude-code",
      frameworkConfig: { workingDir: "/tmp/proj-a" },
    });

    const botDir = store.botDir(bot.id);
    fs.writeFileSync(
      path.join(botDir, "messages.jsonl"),
      `${JSON.stringify({
        id: "m-1",
        ts: "2026-12-24T10:00:00.000Z",
        role: "user",
        channel: "dashboard",
        sender: "u",
        text: "默认目录第一条",
      })}\n${JSON.stringify({
        id: "m-3",
        ts: "2026-12-24T10:02:00.000Z",
        role: "user",
        channel: "dashboard",
        sender: "u",
        text: "默认目录第三条",
      })}\n`,
      { mode: 0o600 },
    );

    const subProjDir = path.join(botDir, "projects", "proj-sub-1");
    fs.mkdirSync(subProjDir, { recursive: true, mode: 0o700 });
    const legacySubFile = path.join(subProjDir, "messages.jsonl");
    fs.writeFileSync(
      legacySubFile,
      `${JSON.stringify({
        id: "m-2",
        ts: "2026-12-24T10:01:00.000Z",
        role: "bot",
        channel: "wechat",
        sender: "迁移测试 Bot",
        text: "子项目第二条",
      })}\n`,
      { mode: 0o600 },
    );

    const merged = store.listMessages(bot.id, 20);
    expect(merged.map((m) => m.id)).toEqual(["m-1", "m-2", "m-3"]);
    expect(fs.existsSync(`${legacySubFile}.migrated`)).toBe(true);
  });

  it("serializes concurrent write turns from two different Bots targeting overlapping folders via write leases", async () => {
    const hubDir = makeTempDir("hub-bot-lease-");
    const sharedDir = makeTempDir("hub-bot-shared-repo-");
    const subDir = path.join(sharedDir, "packages", "web");
    fs.mkdirSync(subDir, { recursive: true });

    const executionOrder: string[] = [];
    let releaseBotA!: () => void;
    const botAGate = new Promise<void>((resolve) => {
      releaseBotA = resolve;
    });

    const store = new BotStore(hubDir);
    const manager = new BotRuntimeManager({
      store,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input: PromptInput) => {
          executionOrder.push(`start:${bot.name}:ro=${Boolean(input.readOnlyScope)}`);
          if (bot.name === "BotA") {
            await botAGate;
          }
          executionOrder.push(`end:${bot.name}`);
          return { finalText: `ok:${bot.name}`, sessionId: `sid-${bot.id}` };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const botA = await manager.createBot({
        name: "BotA",
        framework: "custom",
        frameworkConfig: { workingDir: sharedDir, endpointOrCommand: "noop" },
      });
      const botB = await manager.createBot({
        name: "BotB",
        framework: "custom",
        frameworkConfig: { workingDir: subDir, endpointOrCommand: "noop" },
      });
      const botC = await manager.createBot({
        name: "BotC",
        framework: "custom",
        frameworkConfig: { workingDir: sharedDir, endpointOrCommand: "noop" },
      });
      // Put BotC in read-only mode (0 selected dirs) -> must NOT wait on BotA's write lease!
      await manager.setSelectedProjects(botC.bot.id, []);

      const pA = manager.dispatchPrompt(botA.bot.id, "mutate root", "dashboard", "u");
      // Give BotA a tick to enter active turn on sharedDir
      await new Promise((r) => setTimeout(r, 25));
      expect(manager.getLockedWriteDirs(botA.bot.id).length).toBe(0);

      // HUB-48: Turn-level directory write locks are abolished — BotB on overlapping `sharedDir/packages/web`
      // and BotC in global mode BOTH proceed in parallel without waiting for BotA!
      const [resB, resC] = await Promise.all([
        manager.dispatchPrompt(botB.bot.id, "mutate subdir", "dashboard", "u"),
        manager.dispatchPrompt(botC.bot.id, "global question", "dashboard", "u"),
      ]);
      expect(resB.finalText).toBe("ok:BotB");
      expect(resC.finalText).toBe("ok:BotC");
      expect(executionOrder).toContain("start:BotA:ro=false");
      expect(executionOrder).toContain("end:BotB");
      expect(executionOrder).toContain("end:BotC");
      expect(executionOrder).not.toContain("end:BotA");

      releaseBotA();
      await pA;
      expect(executionOrder).toContain("end:BotA");
      expect(manager.getLockedWriteDirs().length).toBe(0);
    } finally {
      await manager.stopAll();
    }
  });
});
