import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BotRuntimeManager } from "./manager.js";
import { BotStore } from "./store.js";
import type { PromptInput } from "./types.js";
import type { ScoutBatchSnapshot } from "./scout-pool.js";
import type { ScoutFetchLike } from "./scout-runner.js";
import { handleSettingsRoutes } from "../routes/settings.js";
import { handleBotMcpRequest } from "../mcp/mcp-endpoint.js";
import { callToolForBot, summarizeBotToolGroups } from "../mcp/tool-groups.js";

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

describe("hub-scout end-to-end integration — conditional MCP, REST settings, async scout wakeup, ephemeral vs warm leases & lifecycle cleanup", () => {
  it("conditionally mounts hub-scout MCP tools only after configuration via PUT /api/settings/scout, redacts apiKey, and hot-reloads gate limits", async () => {
    const hubDir = makeTempDir("hub-scout-int-cfg-");
    const repoDir = makeTempDir("hub-scout-int-repo-");
    fs.writeFileSync(path.join(repoDir, "index.ts"), "export const answer = 42;\n");

    const store = new BotStore(hubDir);
    const ws = store.resolveWorkspaceOrThrow();

    const mockFetch: ScoutFetchLike = async (url) => {
      if (String(url).endsWith("/models")) {
        return Response.json({ data: [{ id: "deepseek-flash" }] });
      }
      return Response.json({
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "fin-1",
                  type: "function",
                  function: {
                    name: "finish",
                    arguments: JSON.stringify({ summary: "找到 answer=42 位于 index.ts:L1" }),
                  },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 120, completion_tokens: 20, cached_tokens: 40 },
      });
    };

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      scoutFetchImpl: mockFetch,
      scoutCoalesceMs: 25,
      scoutDisableRg: true,
      log: () => {},
      logError: () => {},
    });

    try {
      const bot = store.createBot({
        workspaceId: ws.id,
        name: "架构师",
        tier: "leader",
        framework: "custom",
        frameworkConfig: { workingDir: repoDir },
      });

      // 1. Before configuration: hub-scout MUST NOT appear in tools/list (zero context pollution)
      const listBefore = (await mcpPost(manager, bot.id, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      })) as { result: { tools: Array<{ name: string }> } };
      expect(listBefore.result.tools.some((t) => t.name === "scout_run")).toBe(false);

      const summaryBefore = summarizeBotToolGroups({
        botId: bot.id,
        manager,
        restartHandler: () => ({ accepted: false, message: "noop" }),
      });
      expect(summaryBefore.find((g) => g.id === "hub-scout")).toMatchObject({ enabled: false, toolCount: 0 });

      // 2. Configure & enable via PUT /api/settings/scout -> redacts apiKey & hot-reloads gate capacity
      const putRes = await handleSettingsRoutes(
        new Request("http://127.0.0.1/api/settings/scout", {
          method: "PUT",
          headers: { "Content-Type": "application/json", "X-Request-Id": "req_scout_put" },
          body: JSON.stringify({
            enabled: true,
            defaultProvider: "home",
            maxConcurrency: 4,
            maxSessions: 2,
            providers: [
              {
                name: "home",
                baseUrl: "http://127.0.0.1:8080/v1",
                apiKey: "sk-super-secret-scout-12345",
                defaultModel: "deepseek-flash",
                models: [{ id: "deepseek-flash" }],
                maxConcurrency: 2,
                localOnly: true,
              },
            ],
          }),
        }),
        "/settings/scout",
        manager,
        "req_scout_put",
      );
      expect(putRes!.status).toBe(200);
      expect(putRes!.headers.get("X-Request-Id")).toBe("req_scout_put");
      const putText = await putRes!.text();
      expect(putText).not.toContain("sk-super-secret-scout-12345");
      const putJson = JSON.parse(putText) as {
        ok: true;
        data: { scout: { providers: Array<{ apiKeyConfigured: boolean; apiKeyPreview?: string }> }; status: { gates: { global: { max: number } } } };
      };
      expect(putJson.data.scout.providers[0]).toMatchObject({ apiKeyConfigured: true, apiKeyPreview: "sk-s***" });
      expect(putJson.data.status.gates.global.max).toBe(4);

      // 3. GET /api/settings/scout?probe=true probes models and stays redacted
      const getRes = await handleSettingsRoutes(
        new Request("http://127.0.0.1/api/settings/scout?probe=true", { method: "GET" }),
        "/settings/scout",
        manager,
        "req_scout_get",
      );
      expect(getRes!.status).toBe(200);
      const getText = await getRes!.text();
      expect(getText).not.toContain("sk-super-secret-scout-12345");
      const getJson = JSON.parse(getText) as {
        data: { status: { providers: Array<{ probe?: { ok: boolean; modelIds?: string[] } }> } };
      };
      expect(getJson.data.status.providers[0]!.probe?.ok).toBe(true);
      expect(getJson.data.status.providers[0]!.probe?.modelIds).toEqual(["deepseek-flash"]);

      // 4. After configuration: hub-scout dynamically mounts all 4 tools!
      const listAfter = (await mcpPost(manager, bot.id, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
      })) as { result: { tools: Array<{ name: string }> } };
      const toolNames = listAfter.result.tools.map((t) => t.name);
      expect(toolNames).toContain("scout_run");
      expect(toolNames).toContain("scout_status");
      expect(toolNames).toContain("scout_release");
      expect(toolNames).toContain("scout_result");

      // 5. Synchronous fast-return scout_run completes within waitMs
      const ctx = {
        botId: bot.id,
        manager,
        restartHandler: () => ({ accepted: false, message: "noop" }),
        isHubLocked: () => false,
      };
      const fastRes = await callToolForBot(ctx, "scout_run", {
        task: "查找 answer 常量",
        waitMs: 5000,
      });
      expect(fastRes?.isError).toBeUndefined();
      const fastSnap = JSON.parse(fastRes!.content[0]!.text!) as ScoutBatchSnapshot;
      expect(fastSnap.status).toBe("completed");
      expect(fastSnap.detached).toBe(false);
      expect(fastSnap.items[0]!.summary).toContain("index.ts:L1");
      // One-shot task used ephemeral lane and did NOT occupy ScoutLeasePool
      expect(fastSnap.items[0]!.laneId).toMatch(/^ephemeral-/);
      expect(fastSnap.items[0]!.leaseId).toBeUndefined();
      expect(manager.scout.leases.listLeases()).toHaveLength(0);
    } finally {
      await manager.stopAll();
    }
  });

  it("handles waitMs=0 detached batch -> single <scout_results> wakeup on 'scout' channel (zero mailbox pollution) + L1 proactive WeChat push", async () => {
    const hubDir = makeTempDir("hub-scout-int-async-");
    const repoDir = makeTempDir("hub-scout-int-async-repo-");
    fs.writeFileSync(path.join(repoDir, "a.ts"), "export const a = 1;\n");

    const store = new BotStore(hubDir);
    const ws = store.resolveWorkspaceOrThrow();
    const receivedPrompts: Array<{ botId: string; input: PromptInput }> = [];
    const wechatSent: Array<{ to: string; text: string }> = [];

    let releaseUpstream!: () => void;
    const upstreamGate = new Promise<void>((resolve) => {
      releaseUpstream = resolve;
    });

    const mockFetch: ScoutFetchLike = async (_url, init) => {
      await upstreamGate;
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
      const userPrompt = body.messages[body.messages.length - 1]?.content ?? "";
      return Response.json({
        choices: [
          {
            message: {
              role: "assistant",
              content: `快筛完成: ${userPrompt}`,
            },
          },
        ],
        usage: { prompt_tokens: 80, completion_tokens: 15 },
      });
    };

    const manager: BotRuntimeManager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      scoutFetchImpl: mockFetch,
      scoutCoalesceMs: 30,
      scoutDisableRg: true,
      sendWechatText: async (_base, _tok, to, text) => {
        wechatSent.push({ to, text });
      },
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input) => {
          receivedPrompts.push({ botId: bot.id, input });
          // L1 leader replies proactively to WeChat during "scout" callback turn
          if (input.channel === "scout") {
            const outcome = await manager.deliverToolReply(bot.id, "快筛已全部完成，结论已汇总");
            expect(outcome.delivered).toBe(true);
          }
          return { finalText: "summarized", sessionId: `sid-${bot.id}` };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const leader = store.createBot({
        workspaceId: ws.id,
        name: "总控Leader",
        tier: "leader",
        framework: "custom",
        frameworkConfig: { workingDir: repoDir },
      });
      store.saveWechatAccount(leader.id, {
        token: "wx-tok-scout",
        baseUrl: "https://ilink.test",
        accountId: "acc-scout",
        userId: "boss-scout-wx",
        savedAt: new Date().toISOString(),
      });

      manager.scout.saveConfig({
        enabled: true,
        defaultProvider: "home",
        providers: [
          {
            name: "home",
            baseUrl: "http://127.0.0.1:8080/v1",
            defaultModel: "m1",
            models: [{ id: "m1" }],
            localOnly: true,
          },
        ],
      });

      const ctx = {
        botId: leader.id,
        manager,
        restartHandler: () => ({ accepted: false, message: "noop" }),
        isHubLocked: () => false,
      };

      const trickyLabel = `模块 "A" <check>`;
      const asyncRes = await callToolForBot(ctx, "scout_run", {
        waitMs: 0,
        tasks: [
          { task: "分析模块 A", label: trickyLabel },
          { task: "分析模块 B", label: "模块 B" },
        ],
      });
      expect(asyncRes?.isError).toBeUndefined();
      const asyncSnap = JSON.parse(asyncRes!.content[0]!.text!) as ScoutBatchSnapshot;
      expect(asyncSnap.status).toBe("running");
      expect(asyncSnap.detached).toBe(true);
      expect(asyncSnap.total).toBe(2);

      // Release mock upstream and wait for coalesced callback wakeup
      releaseUpstream();
      await new Promise((r) => setTimeout(r, 90));
      await manager.waitForIdleMailboxWakes();

      // Woke leader ONCE on dedicated "scout" channel with JSON-escaped XML attributes
      expect(receivedPrompts).toHaveLength(1);
      expect(receivedPrompts[0]!.botId).toBe(leader.id);
      expect(receivedPrompts[0]!.input.channel).toBe("scout");
      expect(receivedPrompts[0]!.input.text).toContain("<scout_results ");
      expect(receivedPrompts[0]!.input.text).toContain(`label=${JSON.stringify(trickyLabel)}`);
      expect(receivedPrompts[0]!.input.text).toContain("快筛完成: 分析模块 A");
      expect(receivedPrompts[0]!.input.text).toContain("快筛完成: 分析模块 B");

      // ZERO mailbox pollution!
      expect(store.countUnreadMailbox(leader.id)).toBe(0);
      expect(store.listMailboxMessages(leader.id)).toHaveLength(0);

      // L1 proactive WeChat push succeeded in "scout" callback turn!
      expect(wechatSent).toEqual([{ to: "boss-scout-wx", text: "快筛已全部完成，结论已汇总" }]);

      // scout_result retrieves the completed batch snapshot
      const fetchedRes = await callToolForBot(ctx, "scout_result", { batchId: asyncSnap.batchId });
      expect(fetchedRes?.isError).toBeUndefined();
      const fetchedBatch = JSON.parse(fetchedRes!.content[0]!.text!) as ScoutBatchSnapshot;
      expect(fetchedBatch.status).toBe("completed");
      expect(fetchedBatch.done).toBe(2);
    } finally {
      await manager.stopAll();
    }
  });

  it("preserves warm keepAlive leases across one-shot runs, supports renewal/release, cleans up on stopBot/deleteWorkspace, and enforces isLocked on scout_run", async () => {
    const hubDir = makeTempDir("hub-scout-int-lease-");
    const repoDir = makeTempDir("hub-scout-int-lease-repo-");
    fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 1;\n");

    const store = new BotStore(hubDir);
    const wsA = store.resolveWorkspaceOrThrow();
    const wsB = store.createWorkspace({ name: "临时项目 B", rootDir: repoDir });
    let locked = false;

    const mockFetch: ScoutFetchLike = async () =>
      Response.json({
        choices: [{ message: { role: "assistant", content: "ok" } }],
        usage: { prompt_tokens: 50, completion_tokens: 10 },
      });

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => locked,
      scoutFetchImpl: mockFetch,
      scoutCoalesceMs: 20,
      scoutDisableRg: true,
      log: () => {},
      logError: () => {},
    });

    try {
      manager.scout.saveConfig({
        enabled: true,
        defaultProvider: "home",
        maxSessions: 1, // Strict 1-slot warm lease pool!
        providers: [
          {
            name: "home",
            baseUrl: "http://127.0.0.1:8080/v1",
            defaultModel: "m1",
            models: [{ id: "m1" }],
            localOnly: true,
          },
        ],
      });

      const botA = store.createBot({
        workspaceId: wsA.id,
        name: "BotA",
        tier: "worker",
        framework: "custom",
        frameworkConfig: { workingDir: repoDir },
      });
      const botB = store.createBot({
        workspaceId: wsB.id,
        name: "BotB",
        tier: "worker",
        framework: "custom",
        frameworkConfig: { workingDir: repoDir },
      });

      const ctxA = {
        botId: botA.id,
        manager,
        restartHandler: () => ({ accepted: false, message: "noop" }),
        isHubLocked: () => locked,
      };
      const ctxB = {
        botId: botB.id,
        manager,
        restartHandler: () => ({ accepted: false, message: "noop" }),
        isHubLocked: () => locked,
      };

      // 1. botA creates a warm lease (fills the 1/1 maxSessions pool)
      const warmRes = await callToolForBot(ctxA, "scout_run", {
        task: "首轮预热",
        keepAlive: true,
        waitMs: 3000,
      });
      expect(warmRes?.isError).toBeUndefined();
      const warmSnap = JSON.parse(warmRes!.content[0]!.text!) as ScoutBatchSnapshot;
      const leaseIdA = warmSnap.items[0]!.leaseId!;
      expect(leaseIdA).toMatch(/^sl-/);
      expect(warmSnap.items[0]!.laneId).toBe("lane-1");

      // 2. botB runs a ONE-SHOT task (keepAlive omitted) -> uses ephemeral lane and MUST NOT evict botA's warm lease!
      const oneShotRes = await callToolForBot(ctxB, "scout_run", {
        task: "一次性快筛",
        waitMs: 3000,
      });
      expect(oneShotRes?.isError).toBeUndefined();
      const oneShotSnap = JSON.parse(oneShotRes!.content[0]!.text!) as ScoutBatchSnapshot;
      expect(oneShotSnap.items[0]!.laneId).toMatch(/^ephemeral-/);

      // botA's warm lease is still intact and can be renewed on the same lane-1!
      const renewRes = await callToolForBot(ctxA, "scout_run", {
        task: "续轮提问",
        leaseId: leaseIdA,
        waitMs: 3000,
      });
      expect(renewRes?.isError).toBeUndefined();
      const renewSnap = JSON.parse(renewRes!.content[0]!.text!) as ScoutBatchSnapshot;
      expect(renewSnap.items[0]!.laneId).toBe("lane-1");
      expect(manager.scout.leases.listLeases({ ownerBotId: botA.id })[0]!.taskCount).toBe(2);

      // 3. When Hub is locked: scout_run is blocked with 423 HUB_LOCKED, while scout_status & scout_release still work!
      locked = true;
      const lockedRun = await callToolForBot(ctxA, "scout_run", { task: "锁定期间禁止" });
      expect(lockedRun?.isError).toBe(true);
      expect(lockedRun?.content[0]?.text).toContain("423 HUB_LOCKED");

      const statusWhileLocked = await callToolForBot(ctxA, "scout_status", {});
      expect(statusWhileLocked?.isError).toBeUndefined();

      const releaseWhileLocked = await callToolForBot(ctxA, "scout_release", { leaseId: leaseIdA });
      expect(releaseWhileLocked?.isError).toBeUndefined();
      expect(manager.scout.leases.listLeases()).toHaveLength(0);

      // 4. stopBot releases bot's leases, and deleteWorkspace releases workspace's leases
      locked = false;
      const bWarm = await callToolForBot(ctxB, "scout_run", {
        task: "项目B热会话",
        keepAlive: true,
        waitMs: 3000,
      });
      expect(bWarm?.isError).toBeUndefined();
      expect(manager.scout.leases.listLeases({ ownerBotId: botB.id })).toHaveLength(1);

      // Sending a channel reply or unbinding a channel MUST NOT destroy the bot's active scout leases/batches
      await manager.deliverToolReply(botB.id, "进度同步");
      expect(manager.scout.leases.listLeases({ ownerBotId: botB.id })).toHaveLength(1);

      await manager.stopBot(botB.id, false);
      expect(manager.scout.leases.listLeases({ ownerBotId: botB.id })).toHaveLength(0);

      // Re-create warm lease on wsB, delete botB from store, then deleteWorkspace(wsB.id) -> cleans up wsB leases
      const bWarm2 = await manager.scout.runScout({
        callerBotId: botB.id,
        workspaceId: wsB.id,
        allowedRoots: [repoDir],
        task: "项目B再次预热",
        keepAlive: true,
        waitMs: 3000,
      });
      expect(bWarm2.status).toBe("completed");
      expect(manager.scout.leases.listLeases({ workspaceId: wsB.id })).toHaveLength(1);

      store.deleteBot(botB.id);
      expect(manager.deleteWorkspace(wsB.id)).toBe(true);
      expect(manager.scout.leases.listLeases({ workspaceId: wsB.id })).toHaveLength(0);
    } finally {
      await manager.stopAll();
    }
  });

  it("exposes workspace-scoped MCP initialize.instructions, dynamic scout_run catalog, and 1-line workspace_scope proactive hint", async () => {
    const hubDir = makeTempDir("hub-scout-prompt-");
    const repoDir = makeTempDir("hub-scout-prompt-repo-");
    const store = new BotStore(hubDir);
    const wsOpen = store.createWorkspace({ name: "OpenWS", rootDir: repoDir });

    const seenPrompts: string[] = [];
    const manager = new BotRuntimeManager({
      store,
      createAdapter: () => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running" as const }),
        sendPrompt: async (input: PromptInput) => {
          seenPrompts.push(input.text);
          return { finalText: "ok" };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const botPrivate = store.createBot({
        workspaceId: store.defaultWorkspaceId(),
        name: "PrivateBot",
        tier: "worker",
        framework: "custom",
        frameworkConfig: { workingDir: repoDir },
      });
      const botOpen = store.createBot({
        workspaceId: wsOpen.id,
        name: "OpenBot",
        tier: "worker",
        framework: "custom",
        frameworkConfig: { workingDir: repoDir },
      });

      // 1. Unconfigured: initialize has NO scout instructions, normal prompt has NO scout hint
      const initBefore = await mcpPost(manager, botPrivate.id, { jsonrpc: "2.0", id: 1, method: "initialize" });
      const initBeforeInstr = String((initBefore.result as Record<string, unknown>).instructions ?? "");
      expect(initBeforeInstr).not.toContain("scout_run");
      expect(initBeforeInstr).toContain("memory_remember");
      await manager.dispatchPrompt(botPrivate.id, "hello", "dashboard", "user");
      expect(seenPrompts.at(-1)).toContain("hello");
      expect(seenPrompts.at(-1)).not.toContain("内置并发代码快筛可用");

      // 2. Configure local + remote (remote allowed ONLY for wsOpen)
      manager.scout.saveConfig({
        enabled: true,
        defaultProvider: "cloud",
        maxConcurrency: 12,
        allowRemoteWorkspaceIds: [wsOpen.id],
        providers: [
          {
            name: "home",
            baseUrl: "http://127.0.0.1:8080/v1",
            defaultModel: "deepseek-flash",
            models: [{ id: "deepseek-flash" }],
            localOnly: true,
          },
          {
            name: "cloud",
            baseUrl: "https://api.example.com/v1",
            defaultModel: "longcat-2.5",
            models: [{ id: "longcat-2.5" }],
            localOnly: false,
          },
        ],
      });

      // Private workspace only sees `home` (never `cloud`) in initialize.instructions and scout_run description
      const initPrivate = await mcpPost(manager, botPrivate.id, { jsonrpc: "2.0", id: 2, method: "initialize" });
      const instrPrivate = String((initPrivate.result as Record<string, unknown>).instructions ?? "");
      expect(instrPrivate).toContain("scout_run");
      expect(instrPrivate).toContain("home/deepseek-flash");
      expect(instrPrivate).not.toContain("cloud/longcat-2.5");

      const listPrivate = await mcpPost(manager, botPrivate.id, { jsonrpc: "2.0", id: 3, method: "tools/list" });
      const runToolPrivate = ((listPrivate.result as { tools: Array<{ name: string; description: string }> }).tools).find(
        (t) => t.name === "scout_run",
      )!;
      expect(runToolPrivate.description).toContain("主动优先使用");
      expect(runToolPrivate.description).toContain("home[本地]");
      expect(runToolPrivate.description).not.toContain("cloud[公网]");

      // Open workspace sees `cloud` as default
      const initOpen = await mcpPost(manager, botOpen.id, { jsonrpc: "2.0", id: 4, method: "initialize" });
      const instrOpen = String((initOpen.result as Record<string, unknown>).instructions ?? "");
      expect(instrOpen).toContain("cloud/longcat-2.5");
      expect(instrOpen).toContain("12 槽");

      // Normal dashboard turn gets 1-line proactive scout hint; `"scout"` callback turn does NOT redundantly inject it
      await manager.dispatchPrompt(botOpen.id, "帮我梳理代码结构", "dashboard", "user");
      expect(seenPrompts.at(-1)).toContain("内置并发代码快筛可用 (hub-scout)");
      expect(seenPrompts.at(-1)).toContain("scout_run");

      await manager.dispatchPrompt(botOpen.id, "<scout_results />", "scout", "hub-scout");
      expect(seenPrompts.at(-1)).not.toContain("内置并发代码快筛可用 (hub-scout)");
    } finally {
      await manager.stopAll();
    }
  });

  it("allows read-only scouting inside dedicated scoutReposDir (0700) while blocking sibling tmp dirs and symlink escapes", async () => {
    const hubDir = makeTempDir("hub-scout-repos-hub-");
    const botRepoDir = makeTempDir("hub-scout-repos-proj-");
    const tmpSandboxParent = makeTempDir("hub-scout-tmp-parent-");
    const dedicatedReposDir = path.join(tmpSandboxParent, "hub-scout-repos");
    const siblingSecretDir = path.join(tmpSandboxParent, "other-tmp-secret");

    fs.writeFileSync(path.join(botRepoDir, "app.ts"), "export const APP_TAG = 'bot-own-project';\n", "utf-8");
    fs.mkdirSync(siblingSecretDir, { recursive: true });
    fs.writeFileSync(path.join(siblingSecretDir, "secret.txt"), "TOP_SECRET_SIBLING\n", "utf-8");

    const store = new BotStore(hubDir);
    let readCallSeen = false;
    const mockFetch: ScoutFetchLike = async (_url, init) => {
      const payload = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: Array<{ role: string; content?: string }>;
      };
      const toolReply = payload.messages?.find((m) => m.role === "tool");
      if (!toolReply) {
        readCallSeen = true;
        return Response.json({
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "tc-read-oss",
                    type: "function",
                    function: {
                      name: "read_slice",
                      arguments: JSON.stringify({ path: "index.ts", start_line: 1, end_line: 10 }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 80, completion_tokens: 18 },
        });
      }
      return Response.json({
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "tc-fin-oss",
                  type: "function",
                  function: {
                    name: "finish",
                    arguments: JSON.stringify({
                      summary: `已读取外部开源文件: ${String(toolReply.content ?? "").slice(0, 80)}`,
                    }),
                  },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 120, completion_tokens: 24 },
      });
    };
    const manager = new BotRuntimeManager({
      store,
      scoutReposDir: dedicatedReposDir,
      scoutFetchImpl: mockFetch,
      scoutDisableRg: true,
      log: () => {},
      logError: () => {},
    });

    try {
      manager.scout.saveConfig({
        enabled: true,
        defaultProvider: "local-mock",
        maxConcurrency: 4,
        providers: [
          {
            name: "local-mock",
            baseUrl: "http://127.0.0.1:9999/v1",
            defaultModel: "mock-scout",
            models: [{ id: "mock-scout" }],
            localOnly: true,
          },
        ],
      });

      const bot = store.createBot({
        workspaceId: store.defaultWorkspaceId(),
        name: "OssScoutBot",
        tier: "worker",
        framework: "custom",
        frameworkConfig: { workingDir: botRepoDir },
      });

      // 1) Resolve allowed roots: botRepoDir stays FIRST (default "."), dedicatedReposDir auto-created 0700 at tail
      const roots = manager.resolveBotAllowedScoutRoots(bot.id);
      expect(roots[0]).toBe(fs.realpathSync(botRepoDir));
      expect(roots.at(-1)).toBe(path.resolve(dedicatedReposDir));
      const stat = fs.statSync(dedicatedReposDir);
      expect(stat.isDirectory()).toBe(true);
      if (process.platform !== "win32") {
        expect(stat.mode & 0o777).toBe(0o700);
      }

      // 2) MCP instructions & prompt hint advertise dedicatedReposDir
      const init = await mcpPost(manager, bot.id, { jsonrpc: "2.0", id: 10, method: "initialize" });
      expect(String((init.result as Record<string, unknown>).instructions ?? "")).toContain(dedicatedReposDir);

      // 3) Simulated external OSS repo cloned into dedicatedReposDir -> scout_run succeeds
      const clonedOssDir = path.join(dedicatedReposDir, "awesome-oss");
      fs.mkdirSync(clonedOssDir, { recursive: true });
      fs.writeFileSync(path.join(clonedOssDir, "index.ts"), "export const OSS_MARKER = 42;\n", "utf-8");

      const okRes = await mcpPost(manager, bot.id, {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "scout_run",
          arguments: {
            dir: clonedOssDir,
            task: "分析外部开源仓库 index.ts",
            waitMs: 3000,
          },
        },
      });
      const okPayload = okRes.result as { isError?: boolean; content: Array<{ text: string }> };
      expect(okPayload.isError).toBeUndefined();
      const batch = JSON.parse(okPayload.content[0]!.text) as {
        status: string;
        items: Array<{ status: string; summary?: string }>;
      };
      expect(batch.status).toBe("completed");
      expect(batch.items[0]?.status).toBe("ok");
      expect(readCallSeen).toBe(true);
      expect(batch.items[0]?.summary).toContain("OSS_MARKER = 42");

      // 4) Sibling directory outside dedicatedReposDir (e.g. /tmp/other-tmp-secret) -> 403 FORBIDDEN
      const siblingBlocked = await mcpPost(manager, bot.id, {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: {
          name: "scout_run",
          arguments: { dir: siblingSecretDir, task: "越界读取兄弟目录", waitMs: 3000 },
        },
      });
      expect((siblingBlocked.result as { isError?: boolean }).isError).toBe(true);
      expect((siblingBlocked.result as { content: Array<{ text: string }> }).content[0]!.text).toContain("403");

      // 5) Parent /tmp root itself -> 403 FORBIDDEN
      const parentBlocked = await mcpPost(manager, bot.id, {
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: {
          name: "scout_run",
          arguments: { dir: tmpSandboxParent, task: "越界读取父级 tmp 目录", waitMs: 3000 },
        },
      });
      expect((parentBlocked.result as { isError?: boolean }).isError).toBe(true);

      // 6) Symlink inside dedicatedReposDir escaping to siblingSecretDir -> 403 FORBIDDEN
      const escapeLink = path.join(dedicatedReposDir, "escape-link");
      fs.symlinkSync(siblingSecretDir, escapeLink);
      const escapeBlocked = await mcpPost(manager, bot.id, {
        jsonrpc: "2.0",
        id: 14,
        method: "tools/call",
        params: {
          name: "scout_run",
          arguments: { dir: escapeLink, task: "尝试符号链接逃逸", waitMs: 3000 },
        },
      });
      expect((escapeBlocked.result as { isError?: boolean }).isError).toBe(true);
      expect((escapeBlocked.result as { content: Array<{ text: string }> }).content[0]!.text).toContain("403");

      // 7) Pre-planted symlink AS dedicatedReposDir itself is refused by ensureSafeScoutReposDir
      const plantedLink = path.join(tmpSandboxParent, "planted-repos-link");
      fs.symlinkSync(siblingSecretDir, plantedLink);
      const plantedMgr = new BotRuntimeManager({
        store,
        scoutReposDir: plantedLink,
        scoutFetchImpl: mockFetch,
        log: () => {},
        logError: () => {},
      });
      try {
        const safeRoots = plantedMgr.resolveBotAllowedScoutRoots(bot.id);
        expect(safeRoots).not.toContain(plantedLink);
        expect(safeRoots).not.toContain(fs.realpathSync(siblingSecretDir));
      } finally {
        await plantedMgr.stopAll();
      }
    } finally {
      await manager.stopAll();
    }
  });
});
