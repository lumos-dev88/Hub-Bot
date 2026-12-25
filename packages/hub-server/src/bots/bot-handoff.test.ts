import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpAdapter } from "../adapters/acp-adapter.js";
import { ClaudeAdapter } from "../adapters/claude-adapter.js";
import { CodexAdapter } from "../adapters/codex-adapter.js";
import { handleBotRoutes } from "../routes/bots.js";
import { collectSegmentMessages, extractTouchedFiles } from "./bot-handoff.js";
import { BotRuntimeManager } from "./manager.js";
import { BotStore } from "./store.js";
import type {
  AdapterStartContext,
  BotHandoffRecord,
  BotHandoffSummary,
  BotMessageRecord,
  BotStreamEvent,
  NormalizedAgentEvent,
} from "./types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeExecutableBunMock(dir: string, name: string, jsBody: string): string {
  const jsPath = path.join(dir, `${name}.mjs`);
  const shPath = path.join(dir, name);
  fs.writeFileSync(jsPath, jsBody, { encoding: "utf8" });
  const script = `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`;
  fs.writeFileSync(shPath, script, { encoding: "utf8", mode: 0o755 });
  fs.chmodSync(shPath, 0o755);
  return shPath;
}

function createAdapterContext(
  workingDir: string,
  model?: string,
): AdapterStartContext {
  return {
    botId: "bot-adapter-handoff",
    workingDir,
    config: { workingDir, ...(model ? { model } : {}) },
    log: () => {},
    logError: () => {},
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("HUB-12 — Compaction anti-amnesia, /new normative handoff engine & /compact adapters", () => {
  it("generates 7-section LLM handoff with frontmatter/deterministic blocks/HUB-11 journal link, degrades cleanly on localOnly, preserves handoff on send failure & consumes once on success", async () => {
    const hubDir = makeTempDir("hub-handoff-core-");
    const store = new BotStore(hubDir);

    let llmCalls = 0;
    let shouldFailNextSend = false;
    let resetCalls = 0;
    const seenPrompts: string[] = [];

    const manager = new BotRuntimeManager({
      store,
      scoutFetchImpl: async () => {
        llmCalls += 1;
        return Response.json({
          choices: [
            {
              message: {
                content: [
                  "## 1. 当前目标与验收标准 (Goal & Acceptance)",
                  "- 完成 HUB-12 会话交接与防压缩失忆\u200B后端落地",
                  "",
                  "## 2. 当前进度 (Progress: Done / In Progress / Blocked)",
                  "- Done: 完成适配器事件解析",
                  "- In Progress: 正在补齐单测",
                  "",
                  "## 3. 关键决策与理由 (Key Decisions & Why)",
                  "- 复用 ScoutService 保持 localOnly 隐私边界",
                  "",
                  "## 4. 踩坑与已排除路线 (Dead Ends & Guardrails)",
                  "- 禁止暴露假 /compact 能力",
                  "",
                  "## 5. 已验证与未验证项 (Verification Evidence)",
                  "- 待运行全量单测",
                  "",
                  "## 6. 紧接下一步 (Immediate Next Step)",
                  "- 运行 tsc 与 bun test 验收",
                  "",
                  "## 7. 关键上下文索引 (Critical Context)",
                  "- 契约黑板 contract/session-handoff-v1",
                ].join("\n"),
              },
            },
          ],
        });
      },
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}-${resetCalls}` }),
        resetSession: async () => {
          resetCalls += 1;
        },
        sendPrompt: async (input) => {
          seenPrompts.push(input.text);
          if (shouldFailNextSend) {
            shouldFailNextSend = false;
            throw new Error("simulated network outage");
          }
          return { finalText: "已收到交接并继续推进", sessionId: `sid-${bot.id}-${resetCalls}` };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const wsOpen = store.createWorkspace({ name: "开放项目" });
      const botOpen = store.createBot({ workspaceId: wsOpen.id, name: "OpenWorker", tier: "worker", framework: "custom" });
      const botPrivate = store.createBot({ name: "PrivateWorker", tier: "worker", framework: "custom" });

      // Pure read before any handoff NEVER creates handoffs directory
      expect(manager.listBotHandoffs(botOpen.id).handoffs).toEqual([]);
      expect(fs.existsSync(store.handoffsDir(botOpen.id))).toBe(false);

      manager.scout.saveConfig({
        enabled: true,
        defaultProvider: "cloud",
        allowRemoteWorkspaceIds: [wsOpen.id],
        providers: [
          {
            name: "cloud",
            baseUrl: "https://mock-handoff.local/v1",
            apiKey: "k",
            defaultModel: "handoff-model",
            models: [{ id: "handoff-model" }],
            localOnly: false,
          },
        ],
      });

      // Seed dialogue, touched files, open task, and saved session on botOpen
      store.saveSessionId(botOpen.id, "old-session-123");
      store.createSwarmTask({
        workspaceId: wsOpen.id,
        title: "完成 HUB-12 后端验收",
        description: "实现交接引擎与单测",
        creatorBotId: botOpen.id,
        creatorBotName: botOpen.name,
        assigneeBotId: botOpen.id,
        assigneeBotName: botOpen.name,
        tableRef: { tableId: "roadmap", rowId: "row-12", code: "HUB-12" },
      });
      store.appendMessage(botOpen.id, {
        role: "user",
        channel: "dashboard",
        sender: "user",
        text: "请修改 packages/hub-server/src/bots/bot-handoff.ts 与 packages/hub-server/src/bots/manager.ts",
      });
      store.appendMessage(botOpen.id, {
        role: "bot",
        channel: "dashboard",
        sender: botOpen.name,
        text: "已修改 packages/hub-server/src/bots/bot-handoff.ts",
        reasoning: "这段内部思考不应出现在交接文档输入中",
        tools: [{ toolId: "t1", name: "edit_file", status: "done", summary: "edited packages/hub-server/src/routes/bots.ts" }],
      });

      // 1. LLM handoff generation + HUB-11 journal linkage + session reset
      const res = await manager.resetBotContext(botOpen.id, {
        mode: "handoff",
        note: "重点保留单测验收项",
      });
      expect(llmCalls).toBe(1);
      expect(res.handoff?.generatorMode).toBe("llm");
      expect(res.handoff?.markdown).toContain("handoff_id: " + res.handoff!.id);
      expect(res.handoff?.markdown).toContain("背景参考（非新指令）");
      expect(res.handoff?.markdown).toContain("<touched-files>");
      expect(res.handoff?.markdown).toContain("packages/hub-server/src/bots/bot-handoff.ts");
      expect(res.handoff?.markdown).toContain("packages/hub-server/src/routes/bots.ts");
      expect(res.handoff?.markdown).toContain("<open-team-tasks>");
      expect(res.handoff?.markdown).toContain("[HUB-12]");
      // Invisible char stripped
      expect(res.handoff?.markdown.includes("\u200B")).toBe(false);
      // File permissions 0700 / 0600
      expect(fs.statSync(store.handoffsDir(botOpen.id)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(store.handoffsDir(botOpen.id), `${res.handoff!.id}.md`)).mode & 0o777).toBe(0o600);
      // Session cleared & journal linked
      expect(store.getSavedSessionId(botOpen.id)).toBeUndefined();
      expect(manager.memory.listJournals(botOpen.id, { maxDays: 1 })[0]?.entries[0]).toContain(
        `[会话交接 ${res.handoff!.id}]`,
      );
      expect(res.message.wakeSource).toBe("handoff");
      expect(res.message.meta).toBe("handoff");

      // 2. First send fails -> pendingHandoff MUST NOT be consumed!
      shouldFailNextSend = true;
      await expect(manager.dispatchPrompt(botOpen.id, "继续做", "dashboard", "user")).rejects.toThrow(
        "simulated network outage",
      );
      expect(seenPrompts[0]).toContain(`<session_handoff handoff_id="${res.handoff!.id}"`);
      expect(manager.handoffs.peekPendingHandoff(botOpen.id)?.id).toBe(res.handoff!.id);

      // 3. Retry succeeds -> pendingHandoff IS injected and marked consumed!
      await manager.dispatchPrompt(botOpen.id, "重试继续", "dashboard", "user");
      expect(seenPrompts[1]).toContain(`<session_handoff handoff_id="${res.handoff!.id}"`);
      expect(manager.handoffs.peekPendingHandoff(botOpen.id)).toBeNull();
      expect(manager.getBotHandoff(botOpen.id, res.handoff!.id).consumedAt).toBeTruthy();

      // 4. Subsequent turn does NOT inject <session_handoff> again
      await manager.dispatchPrompt(botOpen.id, "下一轮普通提问", "dashboard", "user");
      expect(seenPrompts[2]).not.toContain("<session_handoff");

      // 5. Private workspace blocked by localOnly -> graceful deterministic_fallback (0 extra LLM calls)
      store.appendMessage(botPrivate.id, {
        role: "user",
        channel: "dashboard",
        sender: "user",
        text: "分析 src/core/http.ts 错误码",
      });
      const fallbackRes = await manager.resetBotContext(botPrivate.id, { mode: "handoff" });
      expect(llmCalls).toBe(1); // still 1!
      expect(fallbackRes.handoff?.generatorMode).toBe("deterministic_fallback");
      expect(fallbackRes.handoff?.fallbackReason).toContain("localOnly");
      expect(fallbackRes.handoff?.markdown).toContain("## 1. 当前目标与验收标准");
      expect(fallbackRes.handoff?.markdown).toContain("src/core/http.ts");

      // 6. Clean mode clears pendingHandoffId without calling LLM
      const cleanRes = await manager.resetBotContext(botPrivate.id, { mode: "clean" });
      expect(llmCalls).toBe(1);
      expect(cleanRes.handoff).toBeUndefined();
      expect(cleanRes.message.meta).toBe("handoff:clean");
      expect(manager.handoffs.peekPendingHandoff(botPrivate.id)).toBeNull();
    } finally {
      await manager.stopAll();
    }
  });

  it("prevents compaction amnesia: context_compacted clears memory fingerprint mid-turn so next turn re-injects full <bot_memory>", async () => {
    const hubDir = makeTempDir("hub-handoff-amnesia-");
    const store = new BotStore(hubDir);
    const seenPrompts: string[] = [];
    let emitCompactOnNextTurn = false;

    const manager = new BotRuntimeManager({
      store,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input, onEvent) => {
          seenPrompts.push(input.text);
          if (emitCompactOnNextTurn) {
            emitCompactOnNextTurn = false;
            onEvent?.({ type: "context_usage", usedTokens: 90_000, windowTokens: 100_000 });
            onEvent?.({ type: "context_compacted", source: "claude_boundary", summary: "auto compact" });
          } else {
            onEvent?.({ type: "context_usage", usedTokens: 12_000, windowTokens: 100_000 });
          }
          return { finalText: "done", sessionId: `sid-${bot.id}` };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const bot = store.createBot({ name: "AntiAmnesiaBot", tier: "leader", framework: "custom" });
      manager.updateBotMemorySoul(bot.id, "铁律：压缩后不可遗忘项目规范。");
      manager.rememberBotMemoryFact(bot.id, { text: "后端 API 必须走 ApiEnvelope", pinned: true, actor: "user" });

      const events: BotStreamEvent[] = [];
      const unsub = manager.subscribeEvents(bot.id, (ev) => events.push(ev));

      // Turn 1: injects full <bot_memory>, records usage 12%
      await manager.dispatchPrompt(bot.id, "第一轮", "dashboard", "user");
      expect(seenPrompts[0]).toContain("<bot_memory ");
      expect(manager.getBotView(bot.id)?.runtime.contextUsage?.percentage).toBe(12);

      // Turn 2: same session, unchanged -> 0 extra memory tokens; mid-turn compaction fires!
      emitCompactOnNextTurn = true;
      await manager.dispatchPrompt(bot.id, "第二轮触发底层压缩", "dashboard", "user");
      expect(seenPrompts[1]).not.toContain("<bot_memory");
      expect(manager.getBotView(bot.id)?.runtime.contextUsage).toBeUndefined();
      expect(events.some((e) => e.type === "context_usage" && e.usage === null)).toBe(true);

      // Turn 3 (immediately after compaction, SAME sessionId): MUST re-inject full <bot_memory>!
      await manager.dispatchPrompt(bot.id, "压缩后的下一轮", "dashboard", "user");
      expect(seenPrompts[2]).toContain("<bot_memory ");
      expect(seenPrompts[2]).toContain("铁律：压缩后不可遗忘项目规范");
      expect(seenPrompts[2]).toContain("后端 API 必须走 ApiEnvelope");

      // Turn 4 (no compaction): back to 0 extra tokens!
      await manager.dispatchPrompt(bot.id, "第四轮正常对话", "dashboard", "user");
      expect(seenPrompts[3]).not.toContain("<bot_memory");

      unsub();
    } finally {
      await manager.stopAll();
    }
  });

  it("tests AcpAdapter (available_commands/usage_update/compactionUsageIsStale/resetSession/compactSession), ClaudeAdapter & CodexAdapter compaction + usage events", async () => {
    const tmpDir = makeTempDir("hub-adapters-handoff-");

    // ── 1. AcpAdapter with compact supported ──
    const acpCapture = path.join(tmpDir, "acp-events.jsonl");
    const mockAcp = writeExecutableBunMock(
      tmpDir,
      "mock-acp-hub12",
      `
      import fs from "node:fs";
      import readline from "node:readline";
      let sessCount = 0;
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        fs.appendFileSync(${JSON.stringify(acpCapture)}, JSON.stringify(msg) + "\\n");
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
        } else if (msg.method === "session/new") {
          sessCount += 1;
          const sid = "acp-s-" + sessCount;
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, models: { currentModelId: "default-m" } } }) + "\\n");
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: { update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact" }, { name: "help" }] } }
          }) + "\\n");
        } else if (msg.method === "session/set_model") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
        } else if (msg.method === "session/close") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
        } else if (msg.method === "session/prompt") {
          const text = msg.params?.prompt?.[0]?.text ?? "";
          if (text.startsWith("/compact")) {
            // Emit stale high usage during compaction (must be ignored by compactionUsageIsStale!)
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: { update: { sessionUpdate: "usage_update", used: 95000, size: 100000 } }
            }) + "\\n");
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Compacted OK" } } }
            }) + "\\n");
          } else {
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: { update: { sessionUpdate: "usage_update", used: 25000, size: 100000 } }
            }) + "\\n");
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } } }
            }) + "\\n");
          }
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
        }
      });
      `,
    );

    const acp = new AcpAdapter({ framework: "antigravity", command: mockAcp, args: () => ["acp"] });
    try {
      await acp.start(createAdapterContext(tmpDir, "pro-model"));
      await new Promise((r) => setTimeout(r, 40));
      expect(acp.health().supportsCompact).toBe(true);

      const acpEvents: NormalizedAgentEvent[] = [];
      await acp.sendPrompt({ text: "hi" }, (ev) => acpEvents.push(ev));
      expect(acp.health().contextUsage?.percentage).toBe(25);
      expect(acpEvents.some((e) => e.type === "context_usage" && e.usedTokens === 25000 && e.windowTokens === 100000)).toBe(
        true,
      );

      // compactSession: stale used=95000 MUST NOT emit context_usage; emits context_compacted & clears contextUsage
      const compactEvents: NormalizedAgentEvent[] = [];
      const compactRes = await acp.compactSession("focus on backend", (ev) => compactEvents.push(ev));
      expect(compactRes.ok).toBe(true);
      expect(compactRes.reply).toContain("Compacted OK");
      expect(compactEvents.some((e) => e.type === "context_usage" && e.usedTokens === 95000)).toBe(false);
      expect(compactEvents.some((e) => e.type === "context_compacted" && e.source === "acp_compact")).toBe(true);
      expect(acp.health().contextUsage).toBeUndefined();

      // resetSession: closes old session, opens new session, restores configured model
      await acp.resetSession();
      expect(acp.health().sessionId).toBe("acp-s-2");
      expect(acp.health().contextUsage).toBeUndefined();
      const rpcLog = fs
        .readFileSync(acpCapture, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });
      expect(rpcLog.some((m) => m.method === "session/close" && m.params?.sessionId === "acp-s-1")).toBe(true);
      expect(
        rpcLog.some(
          (m) => m.method === "session/set_model" && m.params?.sessionId === "acp-s-2" && m.params?.modelId === "pro-model",
        ),
      ).toBe(true);
    } finally {
      await acp.stop();
    }

    // ── 2. ClaudeAdapter compact_boundary + result usage + resetSession ──
    const mockClaude = writeExecutableBunMock(
      tmpDir,
      "mock-claude-hub12",
      `
      const lines = [
        { type: "system", session_id: "claude-s-10", subtype: "compact_boundary", compact_metadata: { trigger: "auto" } },
        { type: "assistant", session_id: "claude-s-10", message: { content: [{ type: "text", text: "ok" }] } },
        {
          type: "result",
          session_id: "claude-s-10",
          result: "ok",
          usage: { input_tokens: 40000, cache_read_input_tokens: 10000, output_tokens: 500 },
          modelUsage: { "claude-sonnet": { contextWindow: 200000 } }
        }
      ];
      for (const l of lines) process.stdout.write(JSON.stringify(l) + "\\n");
      `,
    );
    const claude = new ClaudeAdapter(mockClaude);
    await claude.start(createAdapterContext(tmpDir));
    expect(claude.health().supportsCompact).toBe(false);
    const claudeEvents: NormalizedAgentEvent[] = [];
    await claude.sendPrompt({ text: "hello" }, (ev) => claudeEvents.push(ev));
    expect(claudeEvents.some((e) => e.type === "context_compacted" && e.source === "claude_boundary")).toBe(true);
    expect(claudeEvents.some((e) => e.type === "context_usage" && e.usedTokens === 50000 && e.windowTokens === 200000)).toBe(
      true,
    );
    expect(claude.health().contextUsage?.percentage).toBe(25);
    await claude.resetSession();
    expect(claude.health().sessionId).toBeUndefined();
    expect(claude.health().contextUsage).toBeUndefined();

    // ── 2b. ClaudeAdapter multi-step tool turn prefers last assistant.message.usage over cumulative result.usage & matches main model window ──
    const mockClaudeMultiStep = writeExecutableBunMock(
      tmpDir,
      "mock-claude-multistep-hub12",
      `
      const lines = [
        {
          type: "assistant",
          session_id: "claude-s-11",
          message: {
            model: "claude-opus-5-5[1m]",
            usage: { input_tokens: 1000, cache_read_input_tokens: 29000, cache_creation_input_tokens: 0, output_tokens: 120 },
            content: [{ type: "tool_use", id: "t1", name: "Read" }]
          }
        },
        {
          type: "assistant",
          session_id: "claude-s-11",
          message: {
            model: "claude-opus-5-5[1m]",
            usage: { input_tokens: 500, cache_read_input_tokens: 44500, cache_creation_input_tokens: 0, output_tokens: 200 },
            content: [{ type: "text", text: "done" }]
          }
        },
        {
          type: "result",
          session_id: "claude-s-11",
          result: "done",
          usage: { input_tokens: 1500, cache_read_input_tokens: 73500, output_tokens: 320 },
          modelUsage: {
            "claude-haiku-sidecar": { contextWindow: 100000 },
            "claude-opus-5-5[1m]": { contextWindow: 1000000, canonicalModel: "claude-opus-5-5" }
          }
        }
      ];
      for (const l of lines) process.stdout.write(JSON.stringify(l) + "\\n");
      `,
    );
    const claudeMulti = new ClaudeAdapter(mockClaudeMultiStep);
    await claudeMulti.start(createAdapterContext(tmpDir, "claude-opus-5-5[1m]"));
    const claudeMultiEvents: NormalizedAgentEvent[] = [];
    await claudeMulti.sendPrompt({ text: "multi-step" }, (ev) => claudeMultiEvents.push(ev));
    expect(claudeMulti.health().contextUsage?.usedTokens).toBe(45000);
    expect(claudeMulti.health().contextUsage?.windowTokens).toBe(1000000);
    expect(claudeMulti.health().contextUsage?.percentage).toBe(5);
    expect(claudeMultiEvents.some((e) => e.type === "context_usage" && e.usedTokens === 75000)).toBe(false);

    // ── 3. CodexAdapter context_compaction + turn.completed usage (with & without window) + thread.token_usage + resetSession ──
    const mockCodex = writeExecutableBunMock(
      tmpDir,
      "mock-codex-hub12",
      `
      const lines = [
        { type: "thread.started", thread_id: "codex-th-77" },
        { type: "item.completed", item: { id: "cmp-1", type: "context_compaction", summary: "compacted" } },
        { type: "item.completed", item: { type: "agent_message", text: "done" } },
        { type: "turn.completed", usage: { input_tokens: 30000, cached_input_tokens: 24000, output_tokens: 400, context_window: 128000 } }
      ];
      for (const l of lines) process.stdout.write(JSON.stringify(l) + "\\n");
      `,
    );
    const codex = new CodexAdapter(mockCodex);
    await codex.start(createAdapterContext(tmpDir));
    expect(codex.health().supportsCompact).toBe(false);
    const codexEvents: NormalizedAgentEvent[] = [];
    await codex.sendPrompt({ text: "hello" }, (ev) => codexEvents.push(ev));
    expect(codexEvents.some((e) => e.type === "context_compacted" && e.source === "codex_compaction")).toBe(true);
    expect(codexEvents.some((e) => e.type === "context_usage" && e.usedTokens === 30000 && e.windowTokens === 128000)).toBe(
      true,
    );
    expect(codex.health().contextUsage?.percentage).toBe(23);
    await codex.resetSession();
    expect(codex.health().sessionId).toBeUndefined();
    expect(codex.health().contextUsage).toBeUndefined();

    // ── 3b. CodexAdapter omits context_window -> still emits usedTokens without percentage; nested thread.token_usage sets percentage ──
    const mockCodexNoWindow = writeExecutableBunMock(
      tmpDir,
      "mock-codex-nowin-hub12",
      `
      const lines = [
        { type: "thread.started", thread_id: "codex-th-78" },
        { type: "item.completed", item: { type: "agent_message", text: "ok" } },
        { type: "turn.completed", usage: { input_tokens: 42500, cached_input_tokens: 30000, output_tokens: 300 } }
      ];
      for (const l of lines) process.stdout.write(JSON.stringify(l) + "\\n");
      `,
    );
    const codexNoWin = new CodexAdapter(mockCodexNoWindow);
    await codexNoWin.start(createAdapterContext(tmpDir));
    await codexNoWin.sendPrompt({ text: "no-win" });
    expect(codexNoWin.health().contextUsage?.usedTokens).toBe(42500);
    expect(codexNoWin.health().contextUsage?.windowTokens).toBeUndefined();
    expect(codexNoWin.health().contextUsage?.percentage).toBeUndefined();

    const mockCodexNested = writeExecutableBunMock(
      tmpDir,
      "mock-codex-nested-hub12",
      `
      const lines = [
        { type: "thread.started", thread_id: "codex-th-79" },
        { type: "thread.token_usage", tokenUsage: { last: { totalTokens: 164000 }, modelContextWindow: 200000 } },
        { type: "item.completed", item: { type: "agent_message", text: "ok" } }
      ];
      for (const l of lines) process.stdout.write(JSON.stringify(l) + "\\n");
      `,
    );
    const codexNested = new CodexAdapter(mockCodexNested);
    await codexNested.start(createAdapterContext(tmpDir));
    await codexNested.sendPrompt({ text: "nested" });
    expect(codexNested.health().contextUsage?.usedTokens).toBe(164000);
    expect(codexNested.health().contextUsage?.windowTokens).toBe(200000);
    expect(codexNested.health().contextUsage?.percentage).toBe(82);
  });

  it("handles /new, /new --clean, /clear, /compact slash commands & all 4 REST routes (including 404/423/409 guards)", async () => {
    const hubDir = makeTempDir("hub-handoff-routes-");
    const store = new BotStore(hubDir);
    let locked = false;
    let adapterPromptCalls = 0;
    let blockTurn = false;
    const releaseTurn: { fn: (() => void) | null } = { fn: null };

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => locked,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}`, supportsCompact: false }),
        resetSession: async () => {},
        sendPrompt: async () => {
          adapterPromptCalls += 1;
          if (blockTurn) {
            blockTurn = false;
            await new Promise<void>((r) => {
              releaseTurn.fn = r;
            });
          }
          return { finalText: "normal-reply", sessionId: `sid-${bot.id}` };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const bot = store.createBot({ name: "SlashBot", tier: "worker", framework: "custom" });
      const events: BotStreamEvent[] = [];
      const unsub = manager.subscribeEvents(bot.id, (ev) => events.push(ev));

      // 1. Slash /new <note> runs WITHOUT invoking underlying adapter.sendPrompt and WITHOUT duplicating messages
      const slashNew = await manager.dispatchPrompt(bot.id, "/new 保留接口契约", "dashboard", "user");
      expect(slashNew.stopReason).toBe("command");
      expect(adapterPromptCalls).toBe(0);
      expect(events.some((e) => e.type === "context_reset")).toBe(true);
      const msgsAfterNew = store.listMessages(bot.id, 20);
      expect(msgsAfterNew.length).toBe(1);
      expect(msgsAfterNew[0]?.meta).toBe("handoff");

      // 2. Slash /new --clean & /clear
      const slashClean = await manager.dispatchPrompt(bot.id, "/new --clean", "dashboard", "user");
      expect(slashClean.stopReason).toBe("command");
      expect(manager.handoffs.peekPendingHandoff(bot.id)).toBeNull();
      const slashClear = await manager.dispatchPrompt(bot.id, "/clear", "dashboard", "user");
      expect(slashClear.stopReason).toBe("command");
      expect(adapterPromptCalls).toBe(0);

      // 3. Slash /compact on unsupported framework honestly guides to /new
      const slashCompact = await manager.dispatchPrompt(bot.id, "/compact", "dashboard", "user");
      expect(slashCompact.stopReason).toBe("command");
      expect(slashCompact.finalText).toContain("/new");

      // 4. REST: POST /context/new
      const newRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/${bot.id}/context/new`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mode: "handoff", note: "从 REST 创建交接" }),
        }),
        `/bots/${bot.id}/context/new`,
        manager,
        "req_ctx_new",
      );
      expect(newRes?.status).toBe(200);
      const newBody = (await newRes!.json()) as {
        ok: boolean;
        data: { handoff: BotHandoffRecord; message: BotMessageRecord };
      };
      expect(newBody.ok).toBe(true);
      const createdId = newBody.data.handoff.id;

      // 5. REST: GET /handoffs & GET /handoffs/:handoffId & 404 HANDOFF_NOT_FOUND
      const listRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/${bot.id}/handoffs?limit=10`, { method: "GET" }),
        `/bots/${bot.id}/handoffs`,
        manager,
        "req_ho_list",
      );
      expect(listRes?.status).toBe(200);
      const listBody = (await listRes!.json()) as {
        data: { pendingHandoffId?: string; handoffs: BotHandoffSummary[] };
      };
      expect(listBody.data.pendingHandoffId).toBe(createdId);
      expect(listBody.data.handoffs.length).toBeGreaterThanOrEqual(4);

      const detailRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/${bot.id}/handoffs/${createdId}`, { method: "GET" }),
        `/bots/${bot.id}/handoffs/${createdId}`,
        manager,
        "req_ho_get",
      );
      expect(detailRes?.status).toBe(200);
      const detailBody = (await detailRes!.json()) as { data: { handoff: BotHandoffRecord } };
      expect(detailBody.data.handoff.markdown).toContain("从 REST 创建交接");

      const missingRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/${bot.id}/handoffs/ho-missing-000000`, { method: "GET" }),
        `/bots/${bot.id}/handoffs/ho-missing-000000`,
        manager,
        "req_ho_404",
      );
      expect(missingRes?.status).toBe(404);
      expect(((await missingRes!.json()) as { error: { code: string } }).error.code).toBe("HANDOFF_NOT_FOUND");

      // 6. REST: POST /context/compact (unsupported framework returns 200 compacted=false)
      const cmpRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/${bot.id}/context/compact`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ instructions: "keep tests" }),
        }),
        `/bots/${bot.id}/context/compact`,
        manager,
        "req_ctx_cmp",
      );
      expect(cmpRes?.status).toBe(200);
      const cmpBody = (await cmpRes!.json()) as { data: { compacted: boolean; unsupportedReason?: string } };
      expect(cmpBody.data.compacted).toBe(false);
      expect(cmpBody.data.unsupportedReason).toBe("unsupported_framework");

      // 7. Busy guard -> 409 CONFLICT
      blockTurn = true;
      const busyTurn = manager.dispatchPrompt(bot.id, "阻塞中", "dashboard", "user");
      await new Promise((r) => setTimeout(r, 20));
      const busyNewRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/${bot.id}/context/new`, { method: "POST" }),
        `/bots/${bot.id}/context/new`,
        manager,
        "req_ctx_busy",
      );
      expect(busyNewRes?.status).toBe(409);
      releaseTurn.fn?.();
      await busyTurn;

      // 8. HUB_LOCKED guard -> 423 HUB_LOCKED
      locked = true;
      const lockedNewRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/${bot.id}/context/new`, { method: "POST" }),
        `/bots/${bot.id}/context/new`,
        manager,
        "req_ctx_423",
      );
      expect(lockedNewRes?.status).toBe(423);

      // 9. Segment helper unit check: stops at previous handoff boundary & deduplicates touched files
      const sampleMsgs: BotMessageRecord[] = [
        { id: "1", ts: "2026-01-01T00:00:00Z", role: "user", channel: "dashboard", sender: "u", text: "旧文件 src/old.ts" },
        { id: "2", ts: "2026-01-01T00:01:00Z", role: "bot", channel: "dashboard", sender: "b", text: "ho", wakeSource: "handoff", meta: "handoff" },
        { id: "3", ts: "2026-01-01T00:02:00Z", role: "user", channel: "dashboard", sender: "u", text: "新文件 packages/hub-server/src/a.ts 与 packages/hub-server/src/a.ts" },
      ];
      const seg = collectSegmentMessages(sampleMsgs);
      expect(seg.map((m) => m.id)).toEqual(["3"]);
      expect(extractTouchedFiles(seg)).toEqual(["packages/hub-server/src/a.ts"]);

      unsub();
    } finally {
      await manager.stopAll();
    }
  });
});
