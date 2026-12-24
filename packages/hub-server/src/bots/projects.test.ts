import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpAdapter } from "../adapters/acp-adapter.js";
import { BotRuntimeManager } from "./manager.js";
import { BotStore } from "./store.js";
import { handleBotRoutes } from "../routes/bots.js";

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

describe("Per-Bot Multi-Project Sessions (Mode 2)", () => {
  it("preserves legacy default messages/session, isolates new projects, and hot-switches ACP sessions without restarting", async () => {
    const hubDir = makeTempDir("forge-multi-proj-hub-");
    const projADir = makeTempDir("forge-proj-a-");
    const projBDir = makeTempDir("forge-proj-b-");
    fs.mkdirSync(path.join(projBDir, ".git"), { recursive: true });

    const mockScript = path.join(hubDir, "mock-multi-acp.ts");
    fs.writeFileSync(
      mockScript,
      `
const decoder = new TextDecoder();
let buf = "";
let counter = 0;
const sessionCwds = new Map<string, string>();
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
      sessionCwds.set(sid, String(msg.params?.cwd ?? ""));
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } }));
    } else if (msg.method === "session/resume") {
      const sid = String(msg.params?.sessionId ?? "");
      if (sessionCwds.has(sid)) {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } }));
      } else {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "unknown session" } }));
      }
    } else if (msg.method === "session/prompt") {
      const sid = String(msg.params?.sessionId ?? "");
      const cwd = sessionCwds.get(sid) ?? "unknown";
      const reply = "sid=" + sid + "|cwd=" + cwd;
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
        name: "全栈助手",
        framework: "antigravity",
        frameworkConfig: { workingDir: projADir },
      });
      expect(spawnCount).toBe(1);
      expect(created.projects.length).toBe(1);
      expect(created.activeProjectId).toBe("default");

      // Send a message in default project (Project A)
      const resA = await manager.dispatchPrompt(created.bot.id, "hello A", "dashboard", "user");
      expect(resA.finalText).toContain(`cwd=${fs.realpathSync(projADir).replace(/^\/private/, "")}`);

      // Add Project B and activate via HTTP route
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
        data: { bot: { activeProjectId: string; projects: Array<{ id: string; name: string }> } };
      };
      expect(addJson.ok).toBe(true);
      const projBId = addJson.data.bot.activeProjectId;
      expect(projBId).not.toBe("default");
      expect(addJson.data.bot.projects.length).toBe(2);
      // Must NOT respawn agy acp process!
      expect(spawnCount).toBe(1);

      // Send a message in Project B
      const resB = await manager.dispatchPrompt(created.bot.id, "hello B", "dashboard", "user");
      expect(resB.finalText).toContain("sid=sess-2");

      // Messages are strictly isolated per project
      const msgsA = store.listMessages(created.bot.id, 50, "default");
      const msgsB = store.listMessages(created.bot.id, 50, projBId);
      expect(msgsA.some((m) => m.text === "hello A")).toBe(true);
      expect(msgsA.some((m) => m.text === "hello B")).toBe(false);
      expect(msgsB.some((m) => m.text === "hello B")).toBe(true);
      expect(msgsB.some((m) => m.text === "hello A")).toBe(false);

      // WeChat slash command /projects and /use 1 (switch back to default without restarting!)
      const wxReplies: string[] = [];
      await manager.dispatchPrompt(created.bot.id, "/projects", "wechat", "u1", undefined, (t) => {
        wxReplies.push(t);
      });
      expect(wxReplies[0]).toContain("sant-ops");

      await manager.dispatchPrompt(created.bot.id, "/use 1", "wechat", "u1", undefined, (t) => {
        wxReplies.push(t);
      });
      expect(wxReplies[1]).toContain("已切换到项目");
      expect(store.getProjectsState(created.bot.id).activeProjectId).toBe("default");
      expect(spawnCount).toBe(1);

      // Subsequent prompt in default reuses sess-1 (O(1) cached session!)
      const resA2 = await manager.dispatchPrompt(created.bot.id, "back in A", "dashboard", "user");
      expect(resA2.finalText).toContain("sid=sess-1");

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
      expect(browseJson.ok).toBe(true);
      const foundB = browseJson.data.dirs.find((d) => d.name === path.basename(projBDir));
      expect(foundB?.isGitRepo).toBe(true);
    } finally {
      await manager.stopAll();
    }
  });
});
