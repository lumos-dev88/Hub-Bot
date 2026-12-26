import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "bun";
import { BotRuntimeManager } from "./manager.js";
import {
  formatEdgeLeaseDir,
  leaseKeysOverlap,
} from "./prompt-builders.js";
import {
  RemoteEdgeAdapter,
  buildEdgeHubMcpUrl,
  mergeEdgeHubMcpServers,
  removeEdgeHubMcpServers,
} from "./remote-edge-adapter.js";
import { BotStore } from "./store.js";
import type { WsBotSocketData } from "./types.js";
import { startHttpServer } from "../http-server.js";
import type { NodeBotView, NodeMcpServerSpec } from "../nodes/types.js";
import { closeAllBotWebSockets } from "../routes/bots.js";

const tempDirs: string[] = [];
const activeServers: Array<Server<WsBotSocketData>> = [];
const activeManagers: BotRuntimeManager[] = [];
const activeSockets: WebSocket[] = [];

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

interface MockEdgeNodeHandle {
  ws: WebSocket;
  bots: Map<string, NodeBotView>;
  rpcLog: Array<{ method: string; params: Record<string, unknown> }>;
  frameLog: Array<Record<string, unknown>>;
  sendBotEvent: (botId: string, event: Record<string, unknown>) => void;
  close: () => void;
}

async function connectMockEdgeNode(opts: {
  wsBase: string;
  nodeToken: string;
  nodeId: string;
  name: string;
  os?: string;
  arch?: string;
  initialBots?: NodeBotView[];
  failCreateBot?: boolean;
  onSendPrompt?: (
    params: { botId: string; text: string },
    handle: MockEdgeNodeHandle,
  ) => { turnId?: string } | Promise<{ turnId?: string }>;
}): Promise<MockEdgeNodeHandle> {
  const bots = new Map<string, NodeBotView>();
  for (const b of opts.initialBots ?? []) {
    bots.set(b.bot.id, structuredClone(b));
  }
  const rpcLog: Array<{ method: string; params: Record<string, unknown> }> = [];
  const frameLog: Array<Record<string, unknown>> = [];
  let welcomeReceived = false;
  let botSeq = 1;

  const ws = new WebSocket(`${opts.wsBase}/ws/node?token=${encodeURIComponent(opts.nodeToken)}`);
  activeSockets.push(ws);

  const handle: MockEdgeNodeHandle = {
    ws,
    bots,
    rpcLog,
    frameLog,
    sendBotEvent(botId, event) {
      ws.send(JSON.stringify({ type: "bot_event", botId, event }));
    },
    close() {
      try {
        ws.close();
      } catch {
        // ignore
      }
    },
  };

  ws.onmessage = async (rawEv) => {
    const frame = JSON.parse(String(rawEv.data)) as Record<string, unknown>;
    frameLog.push(frame);

    if (frame.type === "hub_welcome") {
      welcomeReceived = true;
      ws.send(
        JSON.stringify({
          type: "node_hello",
          nodeId: opts.nodeId,
          name: opts.name,
          hostname: `${opts.nodeId}.local`,
          os: opts.os ?? "windows",
          arch: opts.arch ?? "amd64",
          version: "0.2.0-test",
          gitEngine: { mode: "builtin", systemAvailable: false, version: "go-git/v5" },
          detectedFrameworks: [
            { id: "antigravity", label: "Antigravity", command: "agy", args: ["acp"], available: true },
            { id: "opencode", label: "OpenCode", command: "opencode", args: ["acp"], available: true },
          ],
          bots: [...bots.values()],
          ts: new Date().toISOString(),
        }),
      );
      return;
    }

    if (frame.type === "sub_bot") {
      const botId = String(frame.botId ?? "");
      const target = bots.get(botId);
      ws.send(
        JSON.stringify({
          type: "bot_event",
          botId,
          event: {
            type: "connected",
            status: target?.runtime.status ?? "stopped",
            activeTurns: target?.runtime.activeTurns ?? 0,
            ts: new Date().toISOString(),
          },
        }),
      );
      return;
    }

    if (frame.type === "rpc_request") {
      const reqId = String(frame.reqId ?? "");
      const method = String(frame.method ?? "");
      const params = (frame.params ?? {}) as Record<string, unknown>;
      rpcLog.push({ method, params });

      const replyOk = (data: unknown) => {
        ws.send(JSON.stringify({ type: "rpc_response", reqId, ok: true, data }));
      };
      const replyErr = (code: string, message: string) => {
        ws.send(
          JSON.stringify({
            type: "rpc_response",
            reqId,
            ok: false,
            error: { code, message },
          }),
        );
      };

      if (method === "list_bots") {
        replyOk({ bots: [...bots.values()] });
        return;
      }

      if (method === "create_bot") {
        if (opts.failCreateBot) {
          replyErr("BOT_START_FAILED", "simulated remote create_bot failure");
          return;
        }
        const id = `nbot-${opts.nodeId}-${botSeq++}`;
        const now = new Date().toISOString();
        const created: NodeBotView = {
          bot: {
            id,
            name: String(params.name ?? "remote"),
            description: String(params.description ?? ""),
            framework: String(params.framework ?? "opencode"),
            workingDir: String(params.workingDir ?? "C:\\Work\\demo"),
            ...(typeof params.model === "string" ? { model: params.model } : {}),
            ...(typeof params.command === "string" ? { command: params.command } : {}),
            ...(Array.isArray(params.args) ? { args: params.args as string[] } : {}),
            enabled: params.enabled !== false,
            mcpServers: Array.isArray(params.mcpServers)
              ? (params.mcpServers as NodeMcpServerSpec[])
              : [],
            createdAt: now,
            updatedAt: now,
          },
          runtime: {
            status: "stopped",
            activeTurns: 0,
            updatedAt: now,
          },
        };
        bots.set(id, created);
        replyOk(created);
        return;
      }

      if (method === "update_bot") {
        const botId = String(params.botId ?? "");
        const existing = bots.get(botId);
        if (!existing) {
          replyErr("BOT_NOT_FOUND", `bot not found: ${botId}`);
          return;
        }
        if (Array.isArray(params.mcpServers)) {
          existing.bot.mcpServers = params.mcpServers as NodeMcpServerSpec[];
        }
        if (typeof params.model === "string") {
          existing.bot.model = params.model;
        }
        existing.bot.updatedAt = new Date().toISOString();
        replyOk(existing);
        return;
      }

      if (method === "start_bot" || method === "restart_bot") {
        const botId = String(params.botId ?? "");
        const existing = bots.get(botId);
        if (!existing) {
          replyErr("BOT_NOT_FOUND", `bot not found: ${botId}`);
          return;
        }
        existing.runtime.status = "running";
        existing.runtime.sessionId = `sess-${botId}`;
        existing.runtime.updatedAt = new Date().toISOString();
        replyOk(existing);
        return;
      }

      if (method === "stop_bot") {
        const botId = String(params.botId ?? "");
        const existing = bots.get(botId);
        if (existing) {
          existing.runtime.status = "stopped";
          existing.runtime.updatedAt = new Date().toISOString();
          replyOk(existing);
        } else {
          replyErr("BOT_NOT_FOUND", `bot not found: ${botId}`);
        }
        return;
      }

      if (method === "delete_bot") {
        const botId = String(params.botId ?? "");
        bots.delete(botId);
        replyOk({ deleted: true, id: botId });
        return;
      }

      if (method === "interrupt_bot") {
        replyOk({ interrupted: true });
        return;
      }

      if (method === "send_prompt") {
        const botId = String(params.botId ?? "");
        const text = String(params.text ?? "");
        const turnId = `turn-${Date.now().toString(36)}`;
        if (opts.onSendPrompt) {
          const custom = await opts.onSendPrompt({ botId, text }, handle);
          replyOk({ turnId: custom?.turnId ?? turnId, botId, accepted: true });
        } else {
          replyOk({ turnId, botId, accepted: true });
          setTimeout(() => {
            handle.sendBotEvent(botId, { type: "delta", turnId, text: "收到：" });
            handle.sendBotEvent(botId, { type: "turn_end", turnId, text: `收到：${text.slice(0, 32)}` });
          }, 15);
        }
        return;
      }

      replyErr("UNKNOWN_METHOD", `unhandled rpc: ${method}`);
    }
  };

  await waitFor(() => welcomeReceived);
  return handle;
}

afterEach(async () => {
  closeAllBotWebSockets();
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

describe("HUB-27 — Unified Edge Employees (RemoteEdgeAdapter, Scoped MCP Auth, Adoption & Reconnect Wakeup)", () => {
  it("merges/strips hub-bot MCP entries cleanly and isolates edge write-lease namespaces from local & other nodes", () => {
    const userMcp: NodeMcpServerSpec = {
      name: "figma",
      url: "http://127.0.0.1:3055/mcp",
      headers: [{ name: "X-Custom", value: "1" }],
    };

    const m1 = mergeEdgeHubMcpServers([userMcp], "bot-edge-1");
    expect(m1.changed).toBe(true);
    expect(m1.next).toEqual([
      userMcp,
      { name: "hub-bot", url: buildEdgeHubMcpUrl("bot-edge-1") },
    ]);

    // Idempotent second merge makes zero changes
    const m2 = mergeEdgeHubMcpServers(m1.next, "bot-edge-1");
    expect(m2.changed).toBe(false);
    expect(m2.next).toHaveLength(2);

    // Strips any accidentally injected Authorization header on hub-bot entry
    const m3 = mergeEdgeHubMcpServers(
      [
        userMcp,
        {
          name: "hub-bot",
          url: "/mcp/bots/bot-edge-1",
          headers: [{ name: "Authorization", value: "Bearer hn_leak" }],
        },
      ],
      "bot-edge-1",
    );
    expect(m3.changed).toBe(true);
    expect(m3.next.find((s) => s.name === "hub-bot")?.headers).toBeUndefined();

    // Detach removal keeps user MCP intact
    const removed = removeEdgeHubMcpServers(m1.next, "bot-edge-1");
    expect(removed.changed).toBe(true);
    expect(removed.next).toEqual([userMcp]);

    // Write-lease namespace isolation
    const edgeA = formatEdgeLeaseDir("pair-win-1", "C:\\Work\\Project\\");
    const edgeASub = formatEdgeLeaseDir("pair-win-1", "c:/work/project/src");
    const edgeB = formatEdgeLeaseDir("pair-win-2", "C:\\Work\\Project");
    const localSameName = "/Work/Project";
    const edgeUnix = formatEdgeLeaseDir("pair-linux-1", "/Work/Project");

    expect(edgeA).toBe("edge:pair-win-1:C:\\Work\\Project");
    expect(leaseKeysOverlap(edgeA, edgeASub)).toBe(true);
    expect(leaseKeysOverlap(edgeA, edgeB)).toBe(false);
    expect(leaseKeysOverlap(localSameName, edgeUnix)).toBe(false);
  });

  it("enforces scoped /mcp/bots/:botId dual auth (401 invalid/revoked, 403 cross-node/local/missing, 200 bound edge) and hides/blocks restart_hub for edge employees", async () => {
    const hubDir = makeTempDir("hub-h27-mcp-auth-");
    const adminToken = "hub-master-secret-token-27";
    process.env.HUB_BOT_DIR = hubDir;
    process.env.HUB_API_TOKEN = adminToken;

    const store = new BotStore(hubDir);
    const manager: BotRuntimeManager = new BotRuntimeManager({
      store,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      log: () => {},
      logError: () => {},
    });
    activeManagers.push(manager);

    const server = startHttpServer({ port: 0, host: "127.0.0.1" }, manager);
    activeServers.push(server);
    const httpBase = `http://127.0.0.1:${server.port}`;

    const localBot = store.createBot({
      name: "本机架构师",
      tier: "leader",
      framework: "antigravity",
    });

    const pairA = manager.edgeNodes.pairNode("Win11-A");
    const pairB = manager.edgeNodes.pairNode("Linux-B");

    const edgeBotA = store.createBot({
      name: "Win开发员工",
      tier: "worker",
      reportsTo: localBot.id,
      framework: "opencode",
      frameworkConfig: { workingDir: "C:\\Work\\Demo" },
      executionHost: {
        kind: "edge",
        nodeId: pairA.node.pairingId,
        remoteBotId: "nbot-a1",
        nodeLabel: "Win11-A",
      },
    });

    const edgeBotB = store.createBot({
      name: "Linux测试员工",
      tier: "worker",
      reportsTo: localBot.id,
      framework: "opencode",
      frameworkConfig: { workingDir: "/srv/demo" },
      executionHost: {
        kind: "edge",
        nodeId: pairB.node.pairingId,
        remoteBotId: "nbot-b1",
        nodeLabel: "Linux-B",
      },
    });

    const callMcp = (botId: string, token: string | null, method: string, params: Record<string, unknown> = {}) =>
      fetch(`${httpBase}/mcp/bots/${botId}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });

    // 1. Bound edge node token calling its own edgeBotA -> 200 OK
    const listOwnRes = await callMcp(edgeBotA.id, pairA.nodeToken, "tools/list");
    expect(listOwnRes.status).toBe(200);
    const listOwnJson = (await listOwnRes.json()) as { result: { tools: Array<{ name: string }> } };
    const toolNames = listOwnJson.result.tools.map((t) => t.name);
    expect(toolNames).toContain("get_org_chart");
    expect(toolNames).toContain("blackboard_write");
    // Defense-in-depth: edge employee MUST NOT see restart_hub
    expect(toolNames).not.toContain("restart_hub");

    // 2. Real MCP tool call (blackboard_write) by edgeBotA succeeds
    const writeRes = await callMcp(edgeBotA.id, pairA.nodeToken, "tools/call", {
      name: "blackboard_write",
      arguments: { key: "edge/smoke", content: "from Win11-A" },
    });
    expect(writeRes.status).toBe(200);
    const writeJson = (await writeRes.json()) as { result: { isError?: boolean } };
    expect(writeJson.result.isError).toBeUndefined();
    expect(store.getBlackboardEntry("edge/smoke")?.content).toBe("from Win11-A");

    // 3. Edge employee attempting direct call to restart_hub is rejected with 403 FORBIDDEN
    const restartAttempt = await callMcp(edgeBotA.id, pairA.nodeToken, "tools/call", {
      name: "restart_hub",
      arguments: { confirm: true, reason: "should be denied" },
    });
    expect(restartAttempt.status).toBe(200);
    const restartJson = (await restartAttempt.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(restartJson.result.isError).toBe(true);
    expect(restartJson.result.content[0]?.text).toContain("403 FORBIDDEN");

    // 4. Cross-scope attempts with valid Node A token MUST all return 403 FORBIDDEN
    const crossLocal = await callMcp(localBot.id, pairA.nodeToken, "tools/list");
    expect(crossLocal.status).toBe(403);
    expect(((await crossLocal.json()) as { error: { code: string } }).error.code).toBe("FORBIDDEN");

    const crossOtherNode = await callMcp(edgeBotB.id, pairA.nodeToken, "tools/list");
    expect(crossOtherNode.status).toBe(403);
    expect(((await crossOtherNode.json()) as { error: { code: string } }).error.code).toBe("FORBIDDEN");

    const crossMissing = await callMcp("bot-does-not-exist", pairA.nodeToken, "tools/list");
    expect(crossMissing.status).toBe(403);
    expect(((await crossMissing.json()) as { error: { code: string } }).error.code).toBe("FORBIDDEN");

    // 5. Invalid or revoked hn_* token returns 401 UNAUTHORIZED
    const invalidEdge = await callMcp(edgeBotA.id, "hn_totally_invalid_token_123456", "tools/list");
    expect(invalidEdge.status).toBe(401);

    const noToken = await callMcp(edgeBotA.id, null, "tools/list");
    expect(noToken.status).toBe(401);

    // 6. Master admin token can access BOTH localBot (sees restart_hub) and edgeBotA
    const adminLocal = await callMcp(localBot.id, adminToken, "tools/list");
    expect(adminLocal.status).toBe(200);
    const adminLocalTools = ((await adminLocal.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map(
      (t) => t.name,
    );
    expect(adminLocalTools).toContain("restart_hub");

    const adminEdge = await callMcp(edgeBotA.id, adminToken, "tools/list");
    expect(adminEdge.status).toBe(200);

    // 7. Revoking Node A immediately invalidates its hn_* token -> 401
    manager.edgeNodes.revokeNode(pairA.node.pairingId);
    const revokedEdge = await callMcp(edgeBotA.id, pairA.nodeToken, "tools/list");
    expect(revokedEdge.status).toBe(401);
  });

  it("supports direct edge creation via POST /api/bots & /api/swarm/recruit & MCP recruit_agent (with rollback on failure), one-click adopt (409 dup + auto-restart), and safe detach vs cascade delete", async () => {
    const hubDir = makeTempDir("hub-h27-lifecycle-");
    process.env.HUB_BOT_DIR = hubDir;
    delete process.env.HUB_API_TOKEN;

    const store = new BotStore(hubDir);
    const manager: BotRuntimeManager = new BotRuntimeManager({
      store,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      log: () => {},
      logError: () => {},
    });
    activeManagers.push(manager);

    const server = startHttpServer({ port: 0, host: "127.0.0.1" }, manager);
    activeServers.push(server);
    const httpBase = `http://127.0.0.1:${server.port}`;
    const wsBase = `ws://127.0.0.1:${server.port}`;

    const leader = store.createBot({
      name: "项目架构师",
      tier: "leader",
      framework: "antigravity",
      frameworkConfig: { workingDir: hubDir },
    });

    const pairOk = manager.edgeNodes.pairNode("Win-Main");
    const pairFail = manager.edgeNodes.pairNode("Win-Fail");

    const existingRemoteBot: NodeBotView = {
      bot: {
        id: "nbot-orphan-1",
        name: "Win孤儿助手",
        description: "已存在远端",
        framework: "opencode",
        workingDir: "D:\\Repos\\App",
        enabled: true,
        mcpServers: [{ name: "my-local-mcp", url: "http://127.0.0.1:4100/mcp" }],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      runtime: {
        status: "running",
        activeTurns: 0,
        sessionId: "sess-orphan-1",
        updatedAt: new Date().toISOString(),
      },
    };

    const nodeOk = await connectMockEdgeNode({
      wsBase,
      nodeToken: pairOk.nodeToken,
      nodeId: "node-win-main",
      name: "Win11-Workstation",
      initialBots: [existingRemoteBot],
    });
    const nodeFail = await connectMockEdgeNode({
      wsBase,
      nodeToken: pairFail.nodeToken,
      nodeId: "node-win-fail",
      name: "Win11-Broken",
      failCreateBot: true,
    });
    await waitFor(() => manager.edgeNodes.getNodeView("node-win-main")?.online === true);
    await waitFor(() => manager.edgeNodes.getNodeView("node-win-fail")?.online === true);

    // 1. POST /api/bots with nodeKey creates edge employee + injects /mcp/bots/<centerId>
    const createRes = await fetch(`${httpBase}/api/bots`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Win研发员",
        tier: "worker",
        roleTitle: "Windows 后端",
        reportsTo: leader.id,
        framework: "opencode",
        nodeKey: "node-win-main",
        frameworkConfig: { workingDir: "D:\\Repos\\Service" },
      }),
    });
    expect(createRes.status).toBe(201);
    const createJson = (await createRes.json()) as {
      ok: boolean;
      data: {
        bot: {
          bot: { id: string; framework: string; executionHost?: { kind: string; nodeId: string; remoteBotId: string } };
          runtime: { status: string; edgeHost?: { online: boolean; nodeName: string; remoteBotId: string } };
        };
      };
    };
    const createdCenterId = createJson.data.bot.bot.id;
    expect(createJson.data.bot.bot.framework).toBe("opencode");
    expect(createJson.data.bot.bot.executionHost).toMatchObject({
      kind: "edge",
      nodeId: pairOk.node.pairingId,
    });
    expect(createJson.data.bot.runtime.edgeHost).toMatchObject({
      online: true,
      nodeName: "Win11-Workstation",
    });

    const remoteCreatedId = createJson.data.bot.bot.executionHost!.remoteBotId;
    const remoteCreated = nodeOk.bots.get(remoteCreatedId);
    expect(remoteCreated?.bot.mcpServers).toEqual([
      { name: "hub-bot", url: `/mcp/bots/${createdCenterId}` },
    ]);

    // 2. Remote create_bot failure rolls back center BotRecord (zero orphan!)
    const beforeFailCount = store.listBots().length;
    const failCreateRes = await fetch(`${httpBase}/api/bots`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "不应残留员工",
        framework: "opencode",
        nodeKey: "node-win-fail",
        frameworkConfig: { workingDir: "C:\\Broken" },
      }),
    });
    expect(failCreateRes.status).toBe(502);
    expect(store.listBots().length).toBe(beforeFailCount);
    expect(nodeFail.rpcLog.some((r) => r.method === "create_bot")).toBe(true);

    // 3. POST /api/swarm/recruit with nodeKey works & enforces remote workingDir
    const recruitNoDir = await fetch(`${httpBase}/api/swarm/recruit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        callerBotId: leader.id,
        name: "缺目录员工",
        tier: "worker",
        framework: "opencode",
        nodeKey: "node-win-main",
      }),
    });
    expect(recruitNoDir.status).toBe(400);

    const recruitOk = await fetch(`${httpBase}/api/swarm/recruit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        callerBotId: leader.id,
        name: "边缘测试员",
        tier: "worker",
        roleTitle: "QA",
        framework: "opencode",
        nodeKey: "node-win-main",
        guidedDirs: ["D:\\Repos\\QA"],
      }),
    });
    expect(recruitOk.status).toBe(201);
    const recruitOkJson = (await recruitOk.json()) as {
      data: { bot: { bot: { id: string; executionHost?: { kind: string; remoteBotId: string } } } };
    };
    const recruitedCenterId = recruitOkJson.data.bot.bot.id;
    expect(recruitOkJson.data.bot.bot.executionHost?.kind).toBe("edge");

    // 4. One-click adopt existing running remote bot -> preserves custom MCP + adds hub-bot + auto restarts!
    const adoptRes = await fetch(`${httpBase}/api/nodes/node-win-main/bots/nbot-orphan-1/adopt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roleTitle: "Windows 构建专家" }),
    });
    expect(adoptRes.status).toBe(201);
    const adoptJson = (await adoptRes.json()) as {
      data: { bot: { bot: { id: string; reportsTo?: string; tier: string; roleTitle?: string } } };
    };
    const adoptedCenterId = adoptJson.data.bot.bot.id;
    expect(adoptJson.data.bot.bot.tier).toBe("worker");
    expect(adoptJson.data.bot.bot.reportsTo).toBe(leader.id);
    expect(adoptJson.data.bot.bot.roleTitle).toBe("Windows 构建专家");

    const adoptedRemote = nodeOk.bots.get("nbot-orphan-1");
    expect(adoptedRemote?.bot.mcpServers).toEqual([
      { name: "my-local-mcp", url: "http://127.0.0.1:4100/mcp" },
      { name: "hub-bot", url: `/mcp/bots/${adoptedCenterId}` },
    ]);
    expect(
      nodeOk.rpcLog.some((r) => r.method === "restart_bot" && r.params.botId === "nbot-orphan-1"),
    ).toBe(true);

    // EdgeNodeView.adoptedBindings includes the adopted remote bot
    const nodesListRes = await fetch(`${httpBase}/api/nodes`);
    expect(nodesListRes.status).toBe(200);
    const nodesListJson = (await nodesListRes.json()) as {
      data: {
        nodes: Array<{
          pairingId: string;
          adoptedBindings?: Array<{ remoteBotId: string; centerBotId: string }>;
        }>;
      };
    };
    const mainNodeView = nodesListJson.data.nodes.find((n) => n.pairingId === pairOk.node.pairingId);
    expect(
      mainNodeView?.adoptedBindings?.some(
        (b) => b.remoteBotId === "nbot-orphan-1" && b.centerBotId === adoptedCenterId,
      ),
    ).toBe(true);

    // 5. Duplicate adopt returns 409 CONFLICT with existingBotId
    const dupAdopt = await fetch(`${httpBase}/api/nodes/node-win-main/bots/nbot-orphan-1/adopt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(dupAdopt.status).toBe(409);
    const dupJson = (await dupAdopt.json()) as {
      error: { code: string; details?: { existingBotId?: string } };
    };
    expect(dupJson.error.code).toBe("CONFLICT");
    expect(dupJson.error.details?.existingBotId).toBe(adoptedCenterId);

    // 6. Default DELETE /api/bots/:id detaches safely (strips hub-bot MCP, preserves my-local-mcp, NO stop_bot/delete_bot)
    const beforeDetachRpcs = nodeOk.rpcLog.length;
    const detachRes = await fetch(`${httpBase}/api/bots/${adoptedCenterId}`, { method: "DELETE" });
    expect(detachRes.status).toBe(200);
    expect(store.getBot(adoptedCenterId)).toBeNull();
    expect(nodeOk.bots.has("nbot-orphan-1")).toBe(true);
    expect(nodeOk.bots.get("nbot-orphan-1")?.bot.mcpServers).toEqual([
      { name: "my-local-mcp", url: "http://127.0.0.1:4100/mcp" },
    ]);
    const detachRpcs = nodeOk.rpcLog.slice(beforeDetachRpcs).map((r) => r.method);
    expect(detachRpcs).not.toContain("delete_bot");
    expect(detachRpcs).not.toContain("stop_bot");

    // 7. DELETE /api/bots/:id?deleteRemote=true cascades delete_bot RPC
    const cascadeRes = await fetch(`${httpBase}/api/bots/${recruitedCenterId}?deleteRemote=true`, {
      method: "DELETE",
    });
    expect(cascadeRes.status).toBe(200);
    expect(store.getBot(recruitedCenterId)).toBeNull();
    expect(nodeOk.rpcLog.some((r) => r.method === "delete_bot")).toBe(true);
  });

  it("streams RemoteEdgeAdapter prompts (sub_bot before send_prompt), rejects promptly on mid-turn disconnect without deadlocking FIFO queue, and auto-wakes offline edge employees on reconnect", async () => {
    const hubDir = makeTempDir("hub-h27-stream-wake-");
    process.env.HUB_BOT_DIR = hubDir;
    delete process.env.HUB_API_TOKEN;

    const store = new BotStore(hubDir);
    const manager: BotRuntimeManager = new BotRuntimeManager({
      store,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      log: () => {},
      logError: () => {},
    });
    activeManagers.push(manager);

    const server = startHttpServer({ port: 0, host: "127.0.0.1" }, manager);
    activeServers.push(server);
    const wsBase = `ws://127.0.0.1:${server.port}`;

    const leader = store.createBot({
      name: "主架构师",
      tier: "leader",
      framework: "antigravity",
    });

    const paired = manager.edgeNodes.pairNode("Win-Stream");
    const remoteBot: NodeBotView = {
      bot: {
        id: "nbot-stream-1",
        name: "Win执行员",
        description: "",
        framework: "opencode",
        workingDir: "C:\\Work\\Stream",
        enabled: true,
        mcpServers: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      runtime: {
        status: "running",
        activeTurns: 0,
        updatedAt: new Date().toISOString(),
      },
    };

    let promptMode: "stream_ok" | "drop_mid_turn" = "stream_ok";
    const receivedPrompts: string[] = [];

    let edgeHandle = await connectMockEdgeNode({
      wsBase,
      nodeToken: paired.nodeToken,
      nodeId: "node-win-stream",
      name: "Win-Stream-Box",
      initialBots: [remoteBot],
      onSendPrompt: async ({ botId, text }, h) => {
        receivedPrompts.push(text);
        const turnId = `turn-${receivedPrompts.length}`;
        if (promptMode === "stream_ok") {
          setTimeout(() => {
            h.sendBotEvent(botId, { type: "reasoning_delta", turnId, text: "分析中" });
            h.sendBotEvent(botId, { type: "tool_start", turnId, toolId: "t1", toolName: "read_file" });
            h.sendBotEvent(botId, { type: "tool_end", turnId, toolId: "t1", ok: true });
            h.sendBotEvent(botId, { type: "delta", turnId, text: "远端完成: " });
            h.sendBotEvent(botId, { type: "delta", turnId, text: "OK" });
            h.sendBotEvent(botId, { type: "turn_end", turnId, text: "远端完成: OK" });
          }, 15);
        } else {
          // Simulate abrupt network disconnect mid-turn (never sends turn_end)
          setTimeout(() => {
            h.close();
          }, 25);
        }
        return { turnId };
      },
    });
    await waitFor(() => manager.edgeNodes.getNodeView("node-win-stream")?.online === true);

    const adopted = await manager.adoptEdgeBot("node-win-stream", "nbot-stream-1", {
      roleTitle: "远程构建员",
    });
    const edgeBotId = adopted.bot.id;

    // 1. Streaming prompt: verify sub_bot precedes send_prompt and all events map cleanly
    const seenEvents: string[] = [];
    const res1 = await manager.dispatchPrompt(
      edgeBotId,
      "请跑一次快速构建",
      "dashboard",
      "老板",
      (ev) => seenEvents.push(ev.type),
    );
    expect(res1.finalText).toBe("远端完成: OK");
    expect(seenEvents).toContain("reasoning_delta");
    expect(seenEvents).toContain("tool_start");
    expect(seenEvents).toContain("tool_end");
    expect(seenEvents).toContain("delta");
    expect(seenEvents).toContain("done");

    const subIdx = edgeHandle.frameLog.findIndex(
      (f) => f.type === "sub_bot" && f.botId === "nbot-stream-1",
    );
    const promptRpcIdx = edgeHandle.frameLog.findIndex(
      (f) => f.type === "rpc_request" && f.method === "send_prompt",
    );
    expect(subIdx).toBeGreaterThanOrEqual(0);
    expect(promptRpcIdx).toBeGreaterThan(subIdx);

    // 2. Mid-turn disconnect MUST reject quickly (NODE_OFFLINE) and NEVER deadlock FIFO queue
    promptMode = "drop_mid_turn";
    const t0 = Date.now();
    await expect(
      manager.dispatchPrompt(edgeBotId, "断线测试任务", "dashboard", "老板"),
    ).rejects.toThrow(/断开|离线|NODE_OFFLINE/);
    expect(Date.now() - t0).toBeLessThan(2_000);
    await waitFor(() => manager.edgeNodes.getNodeView("node-win-stream")?.online === false);

    // 3. Dispatch mailbox task while edge node is OFFLINE -> unread mail MUST stay intact
    manager.sendMailboxMessage({
      fromBotId: leader.id,
      to: edgeBotId,
      kind: "assign",
      deliveryMode: "wakeup",
      subject: "离线派单验证",
      body: "设备上线后请立刻执行回归测试",
    });
    await manager.waitForIdleMailboxWakes(1_000);
    expect(store.countUnreadMailbox(edgeBotId)).toBe(1);

    // 4. Reconnect edge node -> onEvent("connected") auto-wakes edge employee & delivers unread mail!
    promptMode = "stream_ok";
    const beforeReconnectPrompts = receivedPrompts.length;
    edgeHandle = await connectMockEdgeNode({
      wsBase,
      nodeToken: paired.nodeToken,
      nodeId: "node-win-stream",
      name: "Win-Stream-Box",
      initialBots: [
        {
          ...remoteBot,
          bot: {
            ...remoteBot.bot,
            mcpServers: [{ name: "hub-bot", url: `/mcp/bots/${edgeBotId}` }],
          },
        },
      ],
      onSendPrompt: async ({ botId, text }, h) => {
        receivedPrompts.push(text);
        const turnId = `turn-reconn-${receivedPrompts.length}`;
        setTimeout(() => {
          h.sendBotEvent(botId, { type: "delta", turnId, text: "已收到离线派单" });
          h.sendBotEvent(botId, { type: "turn_end", turnId, text: "已收到离线派单" });
        }, 15);
        return { turnId };
      },
    });

    await waitFor(() => receivedPrompts.length > beforeReconnectPrompts, 4_000);
    await manager.waitForIdleMailboxWakes(4_000);
    expect(receivedPrompts[receivedPrompts.length - 1]).toContain("离线派单验证");
    expect(receivedPrompts[receivedPrompts.length - 1]).toContain("设备上线后请立刻执行回归测试");
    expect(store.countUnreadMailbox(edgeBotId)).toBe(0);
    void edgeHandle;
  });

  it("supports MCP recruit_agent with nodeKey and isolates edge write leases from local Mac directories", async () => {
    const hubDir = makeTempDir("hub-h27-mcp-recruit-lease-");
    process.env.HUB_BOT_DIR = hubDir;
    delete process.env.HUB_API_TOKEN;

    let releaseLocalTurn!: () => void;
    let markLocalStarted!: () => void;
    const localStartedGate = new Promise<void>((r) => {
      markLocalStarted = r;
    });
    const localFinishGate = new Promise<void>((r) => {
      releaseLocalTurn = r;
    });

    const store = new BotStore(hubDir);
    const manager: BotRuntimeManager = new BotRuntimeManager({
      store,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      log: () => {},
      logError: () => {},
      createAdapter: (bot) => {
        if (bot.executionHost?.kind === "edge") {
          return new RemoteEdgeAdapter({
            botId: bot.id,
            framework: bot.framework,
            nodeId: bot.executionHost.nodeId,
            remoteBotId: bot.executionHost.remoteBotId,
            edgeNodes: manager.edgeNodes,
          });
        }
        return {
          framework: bot.framework,
          async start() {},
          async stop() {},
          async interrupt() {},
          health: () => ({ ok: true, status: "running", sessionId: `local-${bot.id}` }),
          async sendPrompt() {
            markLocalStarted();
            await localFinishGate;
            return { finalText: "local-done" };
          },
        };
      },
    });
    activeManagers.push(manager);

    const server = startHttpServer({ port: 0, host: "127.0.0.1" }, manager);
    activeServers.push(server);
    const httpBase = `http://127.0.0.1:${server.port}`;
    const wsBase = `ws://127.0.0.1:${server.port}`;

    const sharedPath = makeTempDir("hub-h27-shared-");
    const leader = store.createBot({
      name: "总架构师",
      tier: "leader",
      framework: "antigravity",
      frameworkConfig: { workingDir: sharedPath },
    });

    const paired = manager.edgeNodes.pairNode("Linux-Edge");
    let observedEdgeLease: string[] = [];
    let observedEdgePrompt = "";
    const edgeNode = await connectMockEdgeNode({
      wsBase,
      nodeToken: paired.nodeToken,
      nodeId: "node-linux-lease",
      name: "Linux-Lease-Box",
      os: "linux",
      onSendPrompt: async ({ botId, text }, h) => {
        const turnId = "turn-lease-1";
        observedEdgePrompt = text;
        setTimeout(() => {
          const allLeases = manager.getLockedWriteDirs();
          observedEdgeLease = allLeases.map((l) => l.dir);
          h.sendBotEvent(botId, { type: "turn_end", turnId, text: "edge-done" });
        }, 15);
        return { turnId };
      },
    });
    await waitFor(() => manager.edgeNodes.getNodeView("node-linux-lease")?.online === true);

    // 1. Call MCP recruit_agent as L1 leader with nodeKey -> creates edge employee directly
    const mcpRecruitRes = await fetch(`${httpBase}/mcp/bots/${leader.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "recruit_agent",
          arguments: {
            name: "Linux编译员工",
            tier: "worker",
            roleTitle: "Linux Runner",
            framework: "opencode",
            nodeKey: "node-linux-lease",
            guidedDirs: [sharedPath],
          },
        },
      }),
    });
    expect(mcpRecruitRes.status).toBe(200);
    const mcpRecruitJson = (await mcpRecruitRes.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(mcpRecruitJson.result.isError).toBeUndefined();
    const recruitPayload = JSON.parse(mcpRecruitJson.result.content[0]!.text) as {
      recruited: boolean;
      botId: string;
    };
    expect(recruitPayload.recruited).toBe(true);
    const edgeBotId = recruitPayload.botId;
    expect(store.getBot(edgeBotId)?.executionHost?.kind).toBe("edge");
    expect(edgeNode.rpcLog.some((r) => r.method === "create_bot")).toBe(true);

    // 2. Start a blocking turn on local leader holding `sharedPath`, then run edge bot on the EXACT SAME path string!
    const localPromise = manager.dispatchPrompt(leader.id, "本地长任务", "dashboard", "老板");
    await localStartedGate;

    const edgeRes = await manager.dispatchPrompt(edgeBotId, "边缘并发任务", "dashboard", "老板");
    expect(edgeRes.finalText).toBe("edge-done");
    // HUB-48: Turn-level write leases are abolished (always empty) AND edge/local path namespaces
    // never cross-trigger soft concurrency hints!
    expect(observedEdgeLease).toEqual([]);
    expect(observedEdgePrompt).not.toContain("并发协作提示");

    releaseLocalTurn();
    expect((await localPromise).finalText).toBe("local-done");

    // 3. Verify skipPermissions defaults to true on edge create_bot & forwards updates via update_bot RPC
    const createRpc = edgeNode.rpcLog.find((r) => r.method === "create_bot");
    expect(createRpc?.params?.skipPermissions).toBe(true);
    expect(store.getBot(edgeBotId)?.frameworkConfig.skipPermissions).toBe(true);

    await manager.updateBot(edgeBotId, {
      frameworkConfig: {
        ...store.getBot(edgeBotId)!.frameworkConfig,
        skipPermissions: false,
      },
    });
    const updateRpc = [...edgeNode.rpcLog]
      .reverse()
      .find((r) => r.method === "update_bot");
    expect(updateRpc?.params?.skipPermissions).toBe(false);
    expect(store.getBot(edgeBotId)?.frameworkConfig.skipPermissions).toBe(false);
  });
});
