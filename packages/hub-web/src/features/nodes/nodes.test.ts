import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { connectBotWs } from "@/features/bots/api";
import { defaultFrameworkConfig, getFrameworkMeta } from "@/features/bots/catalog";
import { deriveBotsFromViews, useBotsStore } from "@/features/bots/useBotsStore";
import { connectGlobalEvents, type HubGlobalEvent } from "@/features/desktop/api";
import { buildCommandPaletteItems, filterCommandPaletteItems } from "@/features/desktop/command-palette";
import { useDesktopStore } from "@/features/desktop/useDesktopStore";
import {
  HubApiClientError,
  emitAuthState,
  resetAuthEventState,
} from "@/lib/auth-api";
import { hubWs, resetHubWsForTests, type NodeBotStreamEvent } from "@/lib/hub-ws";
import {
  apiAdoptRemoteBot,
  apiCleanupGitWorktree,
  apiCreateInternalGitRepo,
  apiCreateRemoteBot,
  apiDeleteInternalGitBranch,
  apiDeleteRemoteBot,
  apiFetchEdgeNodes,
  apiFetchInternalGitDiff,
  apiFetchInternalGitRepos,
  apiFetchRemoteBotMessages,
  apiFetchRemoteNodeLogs,
  apiGetInternalGitBranchDiff,
  apiGrepRemoteBotFiles,
  apiInspectRemoteBotChanges,
  apiInterruptRemoteBot,
  apiListGitWorktrees,
  apiListInternalGitBranches,
  apiListRemoteBotFiles,
  apiMergeInternalGitBranch,
  apiPairEdgeNode,
  apiPushRemoteBotGitBranch,
  apiReadRemoteBotFile,
  apiRestartRemoteBot,
  apiRevokeEdgeNode,
  apiSendRemoteBotPrompt,
  apiStartRemoteBot,
  apiStopRemoteBot,
  apiSyncRemoteBotGit,
  apiUpdateRemoteBot,
  buildEdgeNodeUpgradeGuide,
  buildHubNodeWsUrl,
  extractHeadMismatchDetails,
  extractMergeConflictFiles,
  fetchEdgeNodes,
  fetchHubDoctor,
  formatWorktreeStatusMeta,
  normalizeBranchFileStatus,
  runHubDoctorFix,
  shouldShowDirtyBehindBranchHint,
  type EdgeNodeView,
  type GitWorktreeView,
  type NodeBotView,
} from "./api";
import {
  EMPTY_GIT_WORKTREES,
  EMPTY_INTERNAL_GIT_REPOS,
  EMPTY_REMOTE_STREAM,
  reduceRemoteStreamEvent,
  remoteBotKey,
  useNodesStore,
} from "./useNodesStore";

function envelopeOk<T>(data: T, status = 200): Response {
  return Response.json({ ok: true, data, requestId: "req-nodes-test" }, { status });
}

function envelopeErr(code: string, message: string, status: number): Response {
  return Response.json(
    { ok: false, error: { code, message }, requestId: "req-nodes-err" },
    { status },
  );
}

function sampleRemoteBot(id = "nbot-1", status: NodeBotView["runtime"]["status"] = "running"): NodeBotView {
  return {
    bot: {
      id,
      name: `Remote ${id}`,
      description: "edge worker",
      framework: "antigravity",
      workingDir: "/workspace/app",
      enabled: true,
      createdAt: "2026-12-26T05:00:00.000Z",
      updatedAt: "2026-12-26T05:00:00.000Z",
    },
    runtime: {
      status,
      activeTurns: 0,
      pid: 4321,
      currentModelId: "gemini-4-neon-high",
      updatedAt: "2026-12-26T05:00:00.000Z",
    },
  };
}

function sampleNode(id = "pair-1", online = true, bots: NodeBotView[] = [sampleRemoteBot()]): EdgeNodeView {
  return {
    id,
    pairingId: id,
    nodeId: `node-${id}`,
    label: "MacBook-Dev",
    name: "MacBook-Dev",
    online,
    hostname: "macbook.local",
    os: "darwin",
    arch: "arm64",
    version: "0.1.0",
    tokenPreview: "hn_***",
    bots,
    detectedFrameworks: [
      {
        id: "antigravity",
        label: "Antigravity (ACP)",
        command: "agy",
        args: ["acp"],
        available: true,
        resolvedPath: "/usr/local/bin/agy",
      },
      {
        id: "opencode",
        label: "OpenCode (ACP)",
        command: "opencode",
        args: ["acp"],
        available: false,
      },
    ],
    createdAt: "2026-12-26T05:00:00.000Z",
    connectedAt: online ? "2026-12-26T05:10:00.000Z" : undefined,
    lastSeenAt: "2026-12-26T05:20:00.000Z",
  };
}

class MockWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readonly url: string;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  sent: string[] = [];
  closeCalls = 0;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  open(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  receive(payload: object): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  triggerClose(code = 1006): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code });
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code = 1000): void {
    this.closeCalls += 1;
    if (this.readyState !== MockWebSocket.CLOSED) {
      this.readyState = MockWebSocket.CLOSED;
      this.onclose?.({ code });
    }
  }
}

describe("HUB-25 — Edge Nodes REST API, single-WS subscribeNodeBot multiplexing & store sync", () => {
  const originalFetch = globalThis.fetch;
  const originalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    MockWebSocket.instances = [];
    resetHubWsForTests();
    resetAuthEventState();
    useNodesStore.getState().reset();
    useDesktopStore.getState().reset();
    useBotsStore.getState().reset();
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
      MockWebSocket as unknown as typeof WebSocket;
  });

  afterEach(() => {
    useNodesStore.getState().reset();
    useDesktopStore.getState().reset();
    useBotsStore.getState().reset();
    resetHubWsForTests();
    resetAuthEventState();
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWebSocket;
  });

  test("1) REST API client covers all 13 /api/nodes endpoints, ApiEnvelope unwrapping & 503 NODE_OFFLINE error", async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const node = sampleNode("pair-1", true);
    const bot = sampleRemoteBot("nbot-1");

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });

      if (url === "/api/nodes" && method === "GET") return envelopeOk({ nodes: [node] });
      if (url === "/api/nodes/pair" && method === "POST") {
        return envelopeOk({ node, nodeToken: "hn_secret1234567890abcdef123456", wsPath: "/ws/node" }, 201);
      }
      if (url === "/api/nodes/pair-1" && method === "DELETE") {
        return envelopeOk({ deleted: true, id: "pair-1" });
      }
      if (url === "/api/nodes/pair-1/bots" && method === "POST") return envelopeOk(bot, 201);
      if (url === "/api/nodes/pair-1/bots/nbot-1" && method === "PATCH") return envelopeOk(bot);
      if (url === "/api/nodes/pair-1/bots/nbot-1" && method === "DELETE") {
        return envelopeOk({ deleted: true, id: "nbot-1" });
      }
      if (url === "/api/nodes/pair-1/bots/nbot-1/start" && method === "POST") return envelopeOk(bot);
      if (url === "/api/nodes/pair-1/bots/nbot-1/stop" && method === "POST") {
        return envelopeOk(sampleRemoteBot("nbot-1", "stopped"));
      }
      if (url === "/api/nodes/pair-1/bots/nbot-1/restart" && method === "POST") return envelopeOk(bot);
      if (url === "/api/nodes/pair-1/bots/nbot-1/interrupt" && method === "POST") {
        return envelopeOk({ interrupted: true });
      }
      if (url.startsWith("/api/nodes/pair-1/bots/nbot-1/messages") && method === "GET") {
        return envelopeOk({ botId: "nbot-1", messages: [] });
      }
      if (url === "/api/nodes/pair-1/bots/nbot-1/prompt" && method === "POST") {
        return envelopeOk({ turnId: "turn-1", botId: "nbot-1", accepted: true }, 202);
      }
      if (url.startsWith("/api/nodes/pair-1/logs") && method === "GET") {
        return envelopeOk({
          entries: [
            {
              id: "log-1",
              ts: "2026-12-26T05:25:00.000Z",
              level: "info",
              module: "runtime",
              botId: "nbot-1",
              message: "bot started",
            },
          ],
        });
      }
      if (url === "/api/nodes/pair-offline/bots/nbot-1/start") {
        return envelopeErr("NODE_OFFLINE", "边缘设备不在线", 503);
      }
      return envelopeErr("NOT_FOUND", `unexpected ${method} ${url}`, 404);
    }) as typeof fetch;

    const listRes = await apiFetchEdgeNodes();
    expect(listRes.nodes).toHaveLength(1);

    const pairRes = await apiPairEdgeNode({ label: "MacBook-Dev" });
    expect(pairRes.nodeToken.startsWith("hn_")).toBe(true);
    expect(buildHubNodeWsUrl(pairRes.wsPath)).toBe("ws://127.0.0.1:9900/ws/node");

    await apiCreateRemoteBot("pair-1", {
      name: "Remote nbot-1",
      framework: "antigravity",
      workingDir: "/workspace/app",
    });
    await apiUpdateRemoteBot("pair-1", "nbot-1", { description: "updated" });
    await apiStartRemoteBot("pair-1", "nbot-1");
    await apiStopRemoteBot("pair-1", "nbot-1");
    await apiRestartRemoteBot("pair-1", "nbot-1");
    expect((await apiInterruptRemoteBot("pair-1", "nbot-1")).interrupted).toBe(true);
    expect((await apiFetchRemoteBotMessages("pair-1", "nbot-1", 50)).botId).toBe("nbot-1");
    expect((await apiSendRemoteBotPrompt("pair-1", "nbot-1", "ping")).accepted).toBe(true);
    const logsRes = await apiFetchRemoteNodeLogs("pair-1", { limit: 100, level: "info", botId: "nbot-1" });
    expect(logsRes.entries).toHaveLength(1);
    await apiDeleteRemoteBot("pair-1", "nbot-1");
    await apiRevokeEdgeNode("pair-1");

    // Verify 503 NODE_OFFLINE error unwrapping
    let caught: unknown = null;
    try {
      await apiStartRemoteBot("pair-offline", "nbot-1");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(HubApiClientError);
    expect((caught as HubApiClientError).code).toBe("NODE_OFFLINE");
    expect((caught as HubApiClientError).status).toBe(503);

    expect(calls.some((c) => c.url === "/api/nodes/pair-1/logs?limit=100&botId=nbot-1&level=info")).toBe(true);
  });

  test("2) hubWs.subscribeNodeBot shares single /ws with workspace & local bot, switches remote bots with zero disconnect, filters stale frames, and re-subscribes on reconnect", async () => {
    const wsEvents: HubGlobalEvent[] = [];
    const localBotEvents: string[] = [];
    const remoteAEvents: NodeBotStreamEvent[] = [];
    const remoteBEvents: NodeBotStreamEvent[] = [];
    let remoteBReconnects = 0;
    let remoteBAuthErrors = 0;

    const wsHandle = connectGlobalEvents("ws-hub", {
      baseRetryMs: 15,
      maxRetryMs: 30,
      random: () => 0.5,
      onEvent: (ev) => wsEvents.push(ev),
    });
    const localHandle = connectBotWs("local-bot-1", {
      onEvent: (ev) => localBotEvents.push(ev.type),
    });
    const remoteA = hubWs.subscribeNodeBot("pair-1", "nbot-a", {
      onEvent: (ev) => remoteAEvents.push(ev),
    });

    // Strictly ONE WebSocket across workspace + local bot + remote edge bot
    expect(MockWebSocket.instances).toHaveLength(1);
    const ws1 = MockWebSocket.instances[0]!;
    expect(ws1.url.endsWith("/ws")).toBe(true);
    ws1.open();

    expect(ws1.sent.map((s) => JSON.parse(s))).toEqual([
      { type: "sub_workspace", workspaceId: "ws-hub" },
      { type: "sub_bot", botId: "local-bot-1" },
      { type: "sub_node_bot", nodeId: "pair-1", botId: "nbot-a" },
    ]);

    // Uplink commands send exact protocol frames
    expect(remoteA.sendPrompt("hello edge")).toBe(true);
    expect(remoteA.interrupt()).toBe(true);
    expect(ws1.sent.slice(3).map((s) => JSON.parse(s))).toEqual([
      { type: "node_bot_send", nodeId: "pair-1", botId: "nbot-a", text: "hello edge" },
      { type: "node_bot_interrupt", nodeId: "pair-1", botId: "nbot-a" },
    ]);

    // Switch remote bot across different edge node with ZERO disconnect
    remoteA.close();
    const remoteB = hubWs.subscribeNodeBot("pair-2", "nbot-b", {
      baseRetryMs: 15,
      maxRetryMs: 30,
      random: () => 0.5,
      onEvent: (ev) => remoteBEvents.push(ev),
      onReconnect: () => {
        remoteBReconnects += 1;
      },
      onAuthError: () => {
        remoteBAuthErrors += 1;
      },
    });
    await Promise.resolve();

    expect(ws1.closeCalls).toBe(0);
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(JSON.parse(ws1.sent.at(-1)!)).toEqual({
      type: "sub_node_bot",
      nodeId: "pair-2",
      botId: "nbot-b",
    });

    // Stale frames from (pair-1, nbot-a) or wrong nodeId must be dropped; fresh (pair-2, nbot-b) delivered; never leaks to localBotEvents!
    ws1.receive({
      type: "node_bot_event",
      nodeId: "pair-1",
      botId: "nbot-a",
      event: { type: "delta", text: "stale-a" },
    });
    ws1.receive({
      type: "node_bot_event",
      nodeId: "pair-1",
      botId: "nbot-b",
      event: { type: "delta", text: "wrong-node" },
    });
    ws1.receive({
      type: "node_bot_event",
      nodeId: "pair-2",
      botId: "nbot-b",
      event: { type: "delta", text: "fresh-b" },
    });
    ws1.receive({
      type: "workspace_event",
      event: {
        type: "edge_node_updated",
        ts: "2026-12-26T05:30:00.000Z",
        nodeId: "pair-2",
        reason: "bots_updated",
      },
    });

    expect(remoteAEvents).toEqual([]);
    expect(localBotEvents).toEqual([]);
    expect(remoteBEvents).toEqual([{ type: "delta", text: "fresh-b" }]);
    expect(wsEvents).toHaveLength(1);
    expect(wsEvents[0]?.type).toBe("edge_node_updated");

    // Transient disconnect -> reconnect automatically re-subscribes all active slots including sub_node_bot
    ws1.triggerClose(1006);
    await new Promise((r) => setTimeout(r, 35));
    expect(MockWebSocket.instances).toHaveLength(2);
    const ws2 = MockWebSocket.instances[1]!;
    ws2.open();
    expect(ws2.sent.map((s) => JSON.parse(s))).toEqual([
      { type: "sub_workspace", workspaceId: "ws-hub" },
      { type: "sub_bot", botId: "local-bot-1" },
      { type: "sub_node_bot", nodeId: "pair-2", botId: "nbot-b" },
    ]);
    expect(remoteBReconnects).toBe(1);

    // Terminal 4401 halts reconnect and heals cleanly on re-auth
    ws2.triggerClose(4401);
    await new Promise((r) => setTimeout(r, 40));
    expect(MockWebSocket.instances).toHaveLength(2);
    expect(remoteBAuthErrors).toBe(1);

    emitAuthState(false);
    expect(MockWebSocket.instances).toHaveLength(3);
    const ws3 = MockWebSocket.instances[2]!;
    ws3.open();
    expect(ws3.sent.map((s) => JSON.parse(s))).toContainEqual({
      type: "sub_node_bot",
      nodeId: "pair-2",
      botId: "nbot-b",
    });

    // Unsubscribing remote bot sends unsub_node_bot while keeping shared WS open for remaining subscribers
    remoteB.close();
    await Promise.resolve();
    expect(ws3.closeCalls).toBe(0);
    expect(JSON.parse(ws3.sent.at(-1)!)).toEqual({
      type: "unsub_node_bot",
      nodeId: "pair-2",
      botId: "nbot-b",
    });

    // Closing remaining subscribers tears down underlying socket
    localHandle.close();
    wsHandle.close();
    await Promise.resolve();
    expect(ws3.closeCalls).toBe(1);
  });

  test("3) reduceRemoteStreamEvent & useNodesStore handle full turn lifecycle and edge_node_updated syncs sidebar onlineNodeCount", async () => {
    // Pure reducer verification
    let stream = EMPTY_REMOTE_STREAM;
    stream = reduceRemoteStreamEvent(stream, { type: "turn_start", turnId: "t1" }).nextStream;
    expect(stream.isStreaming).toBe(true);
    stream = reduceRemoteStreamEvent(stream, { type: "reasoning_delta", text: "检查状态" }).nextStream;
    stream = reduceRemoteStreamEvent(stream, { type: "tool_start", toolId: "c1", toolName: "shell" }).nextStream;
    stream = reduceRemoteStreamEvent(stream, { type: "tool_end", toolId: "c1", ok: true }).nextStream;
    stream = reduceRemoteStreamEvent(stream, { type: "delta", text: "一切正常" }).nextStream;
    const endRes = reduceRemoteStreamEvent(stream, {
      type: "turn_end",
      turnId: "t1",
      ts: "2026-12-26T05:31:00.000Z",
    });
    expect(endRes.nextStream.isStreaming).toBe(false);
    expect(endRes.finalizedMessage?.text).toBe("一切正常");
    expect(endRes.finalizedMessage?.reasoning).toBe("检查状态");
    expect(endRes.finalizedMessage?.tools).toEqual([{ id: "c1", name: "shell", status: "done" }]);

    // Store + edge_node_updated global event integration
    const onlineNode = sampleNode("pair-1", true);
    const offlineNode = sampleNode("pair-2", false, []);
    let nodesFetches = 0;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/nodes") {
        nodesFetches += 1;
        return envelopeOk({ nodes: [onlineNode, offlineNode] });
      }
      if (url.startsWith("/api/nodes/pair-1/bots/nbot-1/messages")) {
        return envelopeOk({
          botId: "nbot-1",
          messages: [
            {
              id: "m1",
              botId: "nbot-1",
              role: "user",
              text: "你好",
              status: "done",
              ts: "2026-12-26T05:30:00.000Z",
            },
          ],
        });
      }
      return envelopeErr("NOT_FOUND", url, 404);
    }) as typeof fetch;

    // Trigger edge_node_updated through useDesktopStore.handleGlobalEvent
    let edgeCallbackReason = "";
    useDesktopStore.getState().handleGlobalEvent(
      "ws-default",
      {
        type: "edge_node_updated",
        ts: "2026-12-26T05:32:00.000Z",
        nodeId: "pair-1",
        reason: "connected",
      },
      {
        onEdgeNodeUpdated: (ev) => {
          edgeCallbackReason = ev.reason;
        },
      },
    );

    await new Promise((r) => setTimeout(r, 15));
    expect(edgeCallbackReason).toBe("connected");
    expect(nodesFetches).toBe(1);
    expect(useNodesStore.getState().nodes).toHaveLength(2);
    // Sidebar onlineNodeCount automatically stays in sync!
    expect(useDesktopStore.getState().counts.onlineNodeCount).toBe(1);

    // Connect remote bot via store and stream a live turn
    const cleanup = useNodesStore.getState().connectRemoteBot("pair-1", "nbot-1");
    const ws = MockWebSocket.instances[0]!;
    ws.open();
    await new Promise((r) => setTimeout(r, 10));

    await useNodesStore.getState().sendRemotePrompt("pair-1", "nbot-1", "检查磁盘");
    expect(ws.sent.map((s) => JSON.parse(s))).toContainEqual({
      type: "node_bot_send",
      nodeId: "pair-1",
      botId: "nbot-1",
      text: "检查磁盘",
    });

    ws.receive({
      type: "node_bot_event",
      nodeId: "pair-1",
      botId: "nbot-1",
      event: { type: "delta", text: "剩余 120GB" },
    });
    expect(useNodesStore.getState().streamByKey[remoteBotKey("pair-1", "nbot-1")]?.text).toBe(
      "剩余 120GB",
    );

    cleanup();
    await Promise.resolve();
    expect(ws.closeCalls).toBe(1);
  });

  test("4) CommandPalette includes 边缘设备 (nodes) view with Chinese & English search", () => {
    const items = buildCommandPaletteItems({
      workspaceName: "hub-bot",
      bots: [],
      tableRows: [],
    });
    const zhHit = filterCommandPaletteItems(items, "边缘设备");
    expect(zhHit[0]?.action).toEqual({ type: "view", view: "nodes" });

    const enHit = filterCommandPaletteItems(items, "hub-node");
    expect(enHit[0]?.action).toEqual({ type: "view", view: "nodes" });
  });

  test("5) HUB-26 REST endpoints: lazy per-file changes/diff, snapshot refreshBaseline, files/file/grep, internal Git repos & push", async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });

      if (url === "/api/nodes/pair-1/bots/nbot-1/changes" && method === "GET") {
        return envelopeOk({
          botId: "nbot-1",
          workingDir: "/workspace/app",
          mode: "git",
          gitEngine: { mode: "builtin", systemAvailable: false },
          branch: "bot/nbot-1",
          files: [{ path: "src/app.ts", status: "modified", sizeBytes: 1280 }],
          totalFiles: 1,
          skippedCount: 2,
        });
      }
      if (url === "/api/nodes/pair-1/bots/nbot-1/changes?path=src%2Fapp.ts" && method === "GET") {
        return envelopeOk({
          botId: "nbot-1",
          workingDir: "/workspace/app",
          mode: "git",
          gitEngine: { mode: "builtin", systemAvailable: false },
          branch: "bot/nbot-1",
          files: [{ path: "src/app.ts", status: "modified", sizeBytes: 1280 }],
          totalFiles: 1,
          selectedPath: "src/app.ts",
          diff: "@@ -1,2 +1,2 @@\n-old\n+new\n",
          binary: false,
          truncated: false,
        });
      }
      if (url === "/api/nodes/pair-1/bots/nbot-1/changes?refreshBaseline=true" && method === "GET") {
        return envelopeOk({
          botId: "nbot-1",
          workingDir: "/workspace/app",
          mode: "snapshot",
          gitEngine: { mode: "builtin", systemAvailable: false },
          baseTime: "2026-12-26T06:40:00.000Z",
          files: [],
          totalFiles: 0,
        });
      }
      if (url === "/api/nodes/pair-1/bots/nbot-1/files?path=src&maxDepth=3" && method === "GET") {
        return envelopeOk({
          botId: "nbot-1",
          root: "src",
          entries: [{ path: "src/app.ts", name: "app.ts", isDir: false, sizeBytes: 1280 }],
          truncated: false,
        });
      }
      if (url === "/api/nodes/pair-1/bots/nbot-1/file?path=src%2Fapp.ts&startLine=1&endLine=50" && method === "GET") {
        return envelopeOk({
          botId: "nbot-1",
          path: "src/app.ts",
          content: "export const ok = true;\n",
          totalLines: 1,
          startLine: 1,
          endLine: 1,
          truncated: false,
          binary: false,
        });
      }
      if (url === "/api/nodes/pair-1/bots/nbot-1/file?path=.env" && method === "GET") {
        return envelopeErr("FORBIDDEN", "敏感文件禁止读取", 403);
      }
      if (url === "/api/nodes/pair-1/bots/nbot-1/grep?query=ok&path=src&maxResults=50" && method === "GET") {
        return envelopeOk({
          botId: "nbot-1",
          query: "ok",
          matches: [{ path: "src/app.ts", line: 1, text: "export const ok = true;" }],
          truncated: false,
        });
      }
      if (url === "/api/nodes/pair-1/bots/nbot-1/git/sync" && method === "POST") {
        return envelopeOk({
          botId: "nbot-1",
          engine: "builtin",
          remoteName: "hub-internal",
          branch: "main",
          headCommit: "abc1234",
          synced: true,
        });
      }
      if (url === "/api/nodes/pair-1/bots/nbot-1/git/push" && method === "POST") {
        return envelopeOk({
          botId: "nbot-1",
          engine: "builtin",
          remoteName: "hub-internal",
          branch: "bot/nbot-1",
          commitHash: "def567890abcdef",
          pushed: true,
          filesCommitted: 2,
          skippedFiles: [".env"],
        });
      }
      if (url === "/api/git/repos?workspaceId=ws-default" && method === "GET") {
        return envelopeOk({
          repos: [
            {
              workspaceId: "ws-default",
              name: "demo-app",
              clonePath: "/git/ws-default/demo-app.git",
              defaultBranch: "main",
              branches: ["main", "bot/nbot-1"],
              headCommit: "abc1234",
              updatedAt: "2026-12-26T06:40:00.000Z",
            },
          ],
        });
      }
      if (url === "/api/git/repos" && method === "POST") {
        return envelopeOk(
          {
            repo: {
              workspaceId: "ws-default",
              name: "new-repo",
              clonePath: "/git/ws-default/new-repo.git",
              defaultBranch: "main",
              branches: [],
              updatedAt: "2026-12-26T06:41:00.000Z",
            },
          },
          201,
        );
      }
      return envelopeErr("NOT_FOUND", `unexpected ${method} ${url}`, 404);
    }) as typeof fetch;

    const listOnly = await apiInspectRemoteBotChanges("pair-1", "nbot-1");
    expect(listOnly.mode).toBe("git");
    expect(listOnly.diff).toBeUndefined();
    expect(listOnly.files).toHaveLength(1);

    const fileDiff = await apiInspectRemoteBotChanges("pair-1", "nbot-1", { path: "src/app.ts" });
    expect(fileDiff.selectedPath).toBe("src/app.ts");
    expect(fileDiff.diff).toContain("+new");

    const snap = await apiInspectRemoteBotChanges("pair-1", "nbot-1", { refreshBaseline: true });
    expect(snap.mode).toBe("snapshot");
    expect(snap.baseTime).toBe("2026-12-26T06:40:00.000Z");

    expect((await apiListRemoteBotFiles("pair-1", "nbot-1", { path: "src", maxDepth: 3 })).entries).toHaveLength(1);
    expect((await apiReadRemoteBotFile("pair-1", "nbot-1", { path: "src/app.ts", startLine: 1, endLine: 50 })).content).toContain("ok");
    expect((await apiGrepRemoteBotFiles("pair-1", "nbot-1", { query: "ok", path: "src", maxResults: 50 })).matches).toHaveLength(1);

    let forbiddenErr: unknown = null;
    try {
      await apiReadRemoteBotFile("pair-1", "nbot-1", { path: ".env" });
    } catch (err) {
      forbiddenErr = err;
    }
    expect(forbiddenErr).toBeInstanceOf(HubApiClientError);
    expect((forbiddenErr as HubApiClientError).status).toBe(403);

    const syncRes = await apiSyncRemoteBotGit("pair-1", "nbot-1", { repoUrl: "/git/ws-default/demo-app.git" });
    expect(syncRes.synced).toBe(true);
    expect(syncRes.engine).toBe("builtin");

    const pushRes = await apiPushRemoteBotGitBranch("pair-1", "nbot-1", {
      repoUrl: "/git/ws-default/demo-app.git",
      branch: "bot/nbot-1",
      commitMessage: "feat: remote review",
    });
    expect(pushRes.pushed).toBe(true);
    expect(pushRes.skippedFiles).toEqual([".env"]);

    const reposRes = await apiFetchInternalGitRepos("ws-default");
    expect(reposRes.repos[0]?.clonePath).toBe("/git/ws-default/demo-app.git");

    const createdRepo = await apiCreateInternalGitRepo({ workspaceId: "ws-default", name: "new-repo" });
    expect(createdRepo.repo.name).toBe("new-repo");
    expect(calls.some((c) => c.url === "/api/git/repos" && c.method === "POST")).toBe(true);
  });

  test("6) HUB-26 store: internal Git repos CRUD, push, follow-up draft handoff & stable empty refs", async () => {
    const node = sampleNode("pair-1", true);
    node.gitEngine = { mode: "builtin", systemAvailable: false };

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/nodes") return envelopeOk({ nodes: [node] });
      if (url === "/api/git/repos?workspaceId=ws-hub" && method === "GET") {
        return envelopeOk({
          repos: [
            {
              workspaceId: "ws-hub",
              name: "hub-demo",
              clonePath: "/git/ws-hub/hub-demo.git",
              defaultBranch: "main",
              branches: ["main"],
              updatedAt: "2026-12-26T06:40:00.000Z",
            },
          ],
        });
      }
      if (url === "/api/git/repos" && method === "POST") {
        return envelopeOk(
          {
            repo: {
              workspaceId: "ws-hub",
              name: "extra-repo",
              clonePath: "/git/ws-hub/extra-repo.git",
              defaultBranch: "main",
              branches: [],
              updatedAt: "2026-12-26T06:42:00.000Z",
            },
          },
          201,
        );
      }
      if (url === "/api/nodes/pair-1/bots/nbot-1/git/push" && method === "POST") {
        return envelopeOk({
          botId: "nbot-1",
          engine: "builtin",
          remoteName: "hub-internal",
          branch: "bot/nbot-1",
          commitHash: "1234567890",
          pushed: true,
          filesCommitted: 1,
        });
      }
      return envelopeErr("NOT_FOUND", url, 404);
    }) as typeof fetch;

    const store = useNodesStore.getState();
    // Stable empty reference guard (prevents React 19 + Zustand v5 #185)
    expect(store.gitReposByWorkspace["ws-missing"] ?? EMPTY_INTERNAL_GIT_REPOS).toBe(
      EMPTY_INTERNAL_GIT_REPOS,
    );

    const fetched = await store.refreshInternalGitRepos("ws-hub");
    expect(fetched).toHaveLength(1);
    expect(useNodesStore.getState().gitReposByWorkspace["ws-hub"]?.[0]?.name).toBe("hub-demo");

    const created = await store.createInternalGitRepo({ workspaceId: "ws-hub", name: "extra-repo" });
    expect(created.name).toBe("extra-repo");
    expect(useNodesStore.getState().gitReposByWorkspace["ws-hub"]?.map((r) => r.name)).toEqual([
      "extra-repo",
      "hub-demo",
    ]);

    const pushRes = await store.pushRemoteBotGitBranch("pair-1", "nbot-1", {
      repoUrl: "/git/ws-hub/extra-repo.git",
      branch: "bot/nbot-1",
    });
    expect(pushRes.pushed).toBe(true);

    // Follow-up in chat opens target remote bot and prefills draft
    store.openRemoteBotChatWithDraft("pair-1", "nbot-1", "请说明 `src/app.ts` 的改动原因：");
    const nextState = useNodesStore.getState();
    expect(nextState.activeRemoteBot).toEqual({ nodeId: "pair-1", botId: "nbot-1" });
    expect(nextState.chatDraftByKey[remoteBotKey("pair-1", "nbot-1")]).toBe(
      "请说明 `src/app.ts` 的改动原因：",
    );
    expect(nextState.draftFocusSeq).toBe(1);

    store.setRemoteChatDraft("pair-1", "nbot-1", "");
    expect(useNodesStore.getState().chatDraftByKey[remoteBotKey("pair-1", "nbot-1")]).toBe("");
  });

  test("7) HUB-27: opencode framework, executionHost/edgeHost derivation, apiAdoptRemoteBot & dual store sync + nodeKey creation", async () => {
    expect(getFrameworkMeta("opencode").name).toBe("OpenCode");
    expect(defaultFrameworkConfig("opencode")).toEqual({ workingDir: "~/代码" });

    const createdRequests: Array<{ url: string; body?: unknown }> = [];
    const adoptedCenterBot = {
      bot: {
        id: "bot-edge-win11",
        workspaceId: "ws-default",
        name: "Win11 构建员工",
        description: "边缘构建与回归",
        tier: "worker" as const,
        roleTitle: "Windows 研发",
        reportsTo: "bot-l1",
        framework: "opencode" as const,
        frameworkConfig: { workingDir: "C:\\workspace\\app" },
        executionHost: {
          kind: "edge" as const,
          nodeId: "pair-1",
          remoteBotId: "nbot-1",
          nodeLabel: "Win11-Dev",
        },
        enabled: true,
        avatarSeed: 120,
        avatarShape: "orbit",
        createdAt: "2026-12-26T07:00:00.000Z",
        updatedAt: "2026-12-26T07:00:00.000Z",
      },
      runtime: {
        status: "running" as const,
        activeTurns: 0,
        edgeHost: {
          nodeId: "pair-1",
          nodeName: "Win11-Dev",
          remoteBotId: "nbot-1",
          online: true,
          os: "windows",
          arch: "amd64",
          gitEngine: { mode: "builtin" as const, systemAvailable: false },
          gitBranch: "bot/nbot-1",
          gitDirtyCount: 2,
        },
      },
      channels: [],
    };

    const nodeWithBinding: EdgeNodeView = {
      ...sampleNode("pair-1", true),
      name: "Win11-Dev",
      os: "windows",
      adoptedBindings: [
        {
          remoteBotId: "nbot-1",
          centerBotId: "bot-edge-win11",
          workspaceId: "ws-default",
          name: "Win11 构建员工",
          tier: "worker",
          roleTitle: "Windows 研发",
        },
      ],
    };

    let nodesRefreshCalls = 0;
    let botsRefreshCalls = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      createdRequests.push({ url, body });

      if (url === "/api/nodes/pair-1/bots/nbot-1/adopt" && method === "POST") {
        return envelopeOk({ bot: adoptedCenterBot }, 201);
      }
      if (url === "/api/nodes/pair-1/bots/nbot-dup/adopt" && method === "POST") {
        return envelopeErr("CONFLICT", "该远端 Bot 已纳编", 409);
      }
      if (url === "/api/nodes" && method === "GET") {
        nodesRefreshCalls += 1;
        return envelopeOk({ nodes: [nodeWithBinding] });
      }
      if (url === "/api/bots" && method === "GET") {
        botsRefreshCalls += 1;
        return envelopeOk({ bots: [adoptedCenterBot], workspaces: [] });
      }
      if (url === "/api/bots" && method === "POST") {
        return envelopeOk({ bot: adoptedCenterBot }, 201);
      }
      return envelopeErr("NOT_FOUND", `unexpected ${method} ${url}`, 404);
    }) as typeof fetch;

    // 1. adoptRemoteBot updates both useNodesStore and useBotsStore
    const adoptedView = await useNodesStore.getState().adoptRemoteBot("pair-1", "nbot-1", {
      workspaceId: "ws-default",
      name: "Win11 构建员工",
      tier: "worker",
      roleTitle: "Windows 研发",
      reportsTo: "bot-l1",
    });
    expect(adoptedView.bot.id).toBe("bot-edge-win11");
    expect(nodesRefreshCalls).toBe(1);
    expect(botsRefreshCalls).toBe(1);
    expect(useNodesStore.getState().nodes[0]?.adoptedBindings?.[0]?.centerBotId).toBe(
      "bot-edge-win11",
    );

    // 2. deriveBotsFromViews preserves executionHost & edgeHost cleanly
    const derived = deriveBotsFromViews(useBotsStore.getState().serverViews, {});
    expect(derived).toHaveLength(1);
    expect(derived[0]?.framework).toBe("opencode");
    expect(derived[0]?.executionHost).toEqual({
      kind: "edge",
      nodeId: "pair-1",
      remoteBotId: "nbot-1",
      nodeLabel: "Win11-Dev",
    });
    expect(derived[0]?.edgeHost?.nodeName).toBe("Win11-Dev");
    expect(derived[0]?.edgeHost?.online).toBe(true);

    // 3. 409 CONFLICT error unwrapping
    let conflictErr: unknown = null;
    try {
      await apiAdoptRemoteBot("pair-1", "nbot-dup", { workspaceId: "ws-default" });
    } catch (err) {
      conflictErr = err;
    }
    expect(conflictErr).toBeInstanceOf(HubApiClientError);
    expect((conflictErr as HubApiClientError).status).toBe(409);

    // 4. saveBot transmits nodeKey when creating directly on an edge node
    await useBotsStore.getState().saveBot({
      workspaceId: "ws-default",
      name: "Win11 构建员工",
      description: "边缘构建与回归",
      tier: "worker",
      roleTitle: "Windows 研发",
      framework: "opencode",
      frameworkConfig: { workingDir: "C:\\workspace\\app" },
      nodeKey: "pair-1",
      avatarSeed: 120,
      avatarShape: "orbit",
    });
    const postBotCall = createdRequests.find((r) => r.url === "/api/bots" && r.body);
    expect((postBotCall?.body as { nodeKey?: string })?.nodeKey).toBe("pair-1");
  });

  test("8) HUB-31: internal Git branch PR diff (summary & lazy path), serial merge, 409 MERGE_CONFLICT extraction, branch delete & behindCount", async () => {
    expect(normalizeBranchFileStatus("A")).toBe("added");
    expect(normalizeBranchFileStatus("D")).toBe("deleted");
    expect(normalizeBranchFileStatus("R100")).toBe("renamed");
    expect(normalizeBranchFileStatus("M")).toBe("modified");
    expect(normalizeBranchFileStatus("??")).toBe("untracked");

    const calls: Array<{ method: string; url: string; body?: unknown }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });

      if (url === "/api/nodes/pair-1/bots/nbot-1/changes" && method === "GET") {
        return envelopeOk({
          botId: "nbot-1",
          workingDir: "/workspace/app",
          mode: "git",
          gitEngine: { mode: "builtin", systemAvailable: false },
          branch: "bot/nbot-1",
          behindCount: 3,
          aheadCount: 2,
          trackingRemote: "hub-internal",
          files: [{ path: "src/index.ts", status: "modified" }],
          totalFiles: 1,
        });
      }
      if (url === "/api/git/repos/ws-default/demo/branches" && method === "GET") {
        return envelopeOk({
          workspaceId: "ws-default",
          name: "demo",
          defaultBranch: "main",
          branches: [
            { name: "main", commit: "1111111", isBotBranch: false },
            { name: "bot/nbot-1", commit: "2222222", isBotBranch: true, updatedAt: "2026-12-26T08:30:00.000Z" },
          ],
        });
      }
      if (url === "/api/git/repos/ws-default/demo/diff?base=main&head=bot%2Fnbot-1" && method === "GET") {
        return envelopeOk({
          workspaceId: "ws-default",
          name: "demo",
          base: "main",
          head: "bot/nbot-1",
          aheadCount: 2,
          behindCount: 1,
          commits: [
            {
              hash: "2222222abcdef",
              shortHash: "2222222",
              subject: "feat: add branch review",
              author: "nbot-1",
              date: "2026-12-26T08:30:00.000Z",
            },
          ],
          files: [{ path: "src/index.ts", status: "M" }],
          diff: "",
          truncated: false,
        });
      }
      if (
        url ===
          "/api/git/repos/ws-default/demo/diff?base=main&head=bot%2Fnbot-1&path=src%2Findex.ts" &&
        method === "GET"
      ) {
        return envelopeOk({
          workspaceId: "ws-default",
          name: "demo",
          base: "main",
          head: "bot/nbot-1",
          selectedPath: "src/index.ts",
          files: [{ path: "src/index.ts", status: "M" }],
          diff: "@@ -1 +1 @@\n-a\n+b\n",
          truncated: false,
        });
      }
      if (url === "/api/git/repos/ws-default/demo/merge" && method === "POST") {
        const reqBody = body as { sourceBranch?: string };
        if (reqBody.sourceBranch === "bot/conflict") {
          return Response.json(
            {
              ok: false,
              requestId: "req-conflict",
              error: {
                code: "MERGE_CONFLICT",
                message: "合入冲突",
                details: { conflictFiles: ["src/index.ts", "README.md"] },
              },
            },
            { status: 409 },
          );
        }
        return envelopeOk({
          workspaceId: "ws-default",
          name: "demo",
          sourceBranch: "bot/nbot-1",
          targetBranch: "main",
          strategy: "squash",
          baseCommit: "1111111",
          sourceCommit: "2222222",
          mergedCommit: "3333333abcdef",
          deletedSourceBranch: true,
          localSyncStatus: "synced",
        });
      }
      if (url === "/api/git/repos/ws-default/demo/branch?name=bot%2Fold" && method === "DELETE") {
        return envelopeOk({
          deleted: true,
          workspaceId: "ws-default",
          name: "demo",
          branch: "bot/old",
        });
      }
      return envelopeErr("NOT_FOUND", `unexpected ${method} ${url}`, 404);
    }) as typeof fetch;

    // 1. InspectChangesResult preserves behindCount / aheadCount / trackingRemote
    const inspect = await apiInspectRemoteBotChanges("pair-1", "nbot-1");
    expect(inspect.behindCount).toBe(3);
    expect(inspect.aheadCount).toBe(2);
    expect(inspect.trackingRemote).toBe("hub-internal");

    // 2. List branches + PR diff summary + lazy per-file diff
    const branches = await apiListInternalGitBranches("ws-default", "demo");
    expect(branches.defaultBranch).toBe("main");
    expect(branches.branches.filter((b) => b.isBotBranch).map((b) => b.name)).toEqual(["bot/nbot-1"]);

    const summary = await apiFetchInternalGitDiff("ws-default", "demo", "main", "bot/nbot-1");
    expect(summary.aheadCount).toBe(2);
    expect(summary.behindCount).toBe(1);
    expect(summary.commits?.[0]?.shortHash).toBe("2222222");

    const fileDiff = await apiFetchInternalGitDiff(
      "ws-default",
      "demo",
      "main",
      "bot/nbot-1",
      "src/index.ts",
    );
    expect(fileDiff.selectedPath).toBe("src/index.ts");
    expect(fileDiff.diff).toContain("+b");

    // 3. Merge branch success
    const merged = await apiMergeInternalGitBranch("ws-default", "demo", {
      sourceBranch: "bot/nbot-1",
      targetBranch: "main",
      strategy: "squash",
      deleteSourceBranch: true,
      syncToLocalWorkspace: true,
    });
    expect(merged.mergedCommit).toBe("3333333abcdef");
    expect(merged.localSyncStatus).toBe("synced");

    // 4. 409 MERGE_CONFLICT extracts details.conflictFiles cleanly
    let conflictErr: unknown = null;
    try {
      await apiMergeInternalGitBranch("ws-default", "demo", {
        sourceBranch: "bot/conflict",
      });
    } catch (err) {
      conflictErr = err;
    }
    expect(extractMergeConflictFiles(conflictErr)).toEqual(["src/index.ts", "README.md"]);
    expect(extractMergeConflictFiles(new Error("other"))).toBeNull();

    // 5. Delete bot/* branch
    const deleted = await apiDeleteInternalGitBranch("ws-default", "demo", "bot/old");
    expect(deleted.deleted).toBe(true);
    expect(deleted.branch).toBe("bot/old");
    expect(calls.some((c) => c.method === "DELETE" && c.url.includes("name=bot%2Fold"))).toBe(true);
  });

  test("9) HUB-35: expectedEdgeVersion & versionOutdated sync, GET /api/doctor & POST /api/doctor/fix, upgrade guide & dirty+behind branch hint", async () => {
    const outdatedNode: EdgeNodeView = {
      id: "pair-win",
      pairingId: "pair-win",
      nodeId: "node-win",
      label: "DESKTOP-WIN",
      name: "DESKTOP-WIN",
      os: "windows",
      arch: "amd64",
      version: "6d877c9",
      versionOutdated: true,
      online: true,
      tokenPreview: "hn_test…9999",
      bots: [],
      detectedFrameworks: [],
      createdAt: "2026-12-26T00:00:00.000Z",
    };

    const sampleReport = {
      generatedAt: "2026-12-26T10:45:00.000Z",
      hubDir: "/tmp/hub-bot",
      version: "0.2.0",
      expectedEdgeVersion: "fca0d85",
      summary: { status: "warn" as const, ok: 6, warn: 2, error: 0, fixable: 1 },
      checks: [
        { id: "hub_dir_layout", label: "目录布局", status: "ok" as const, summary: "正常" },
        {
          id: "secret_permissions",
          label: "敏感文件权限",
          status: "warn" as const,
          summary: "api-token 权限非 0600",
          fixable: true,
          suggestion: "执行一键安全修复",
        },
        { id: "temp_files", label: "孤儿临时文件", status: "ok" as const, summary: "无残留" },
        { id: "state_files_json", label: "状态文件 JSON", status: "ok" as const, summary: "有效" },
        { id: "runtime_package_sync", label: "运行态同步", status: "ok" as const, summary: "完整" },
        {
          id: "edge_nodes_health",
          label: "边缘节点健康",
          status: "warn" as const,
          summary: "1 台节点版本落后",
        },
        { id: "mcp_gateway_health", label: "MCP 网关", status: "ok" as const, summary: "就绪" },
        { id: "hub_lock_status", label: "紧急锁定状态", status: "ok" as const, summary: "未锁定" },
      ],
    };

    let fixLocked = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();

      if (url === "/api/nodes" && method === "GET") {
        return envelopeOk({
          nodes: [outdatedNode],
          expectedEdgeVersion: "fca0d85",
        });
      }
      if (url === "/api/doctor" && method === "GET") {
        return envelopeOk(sampleReport);
      }
      if (url === "/api/doctor/fix" && method === "POST") {
        if (fixLocked) {
          return envelopeErr("HUB_LOCKED", "Hub 已紧急锁定", 423);
        }
        return envelopeOk({
          fixed: [{ id: "secret_permissions", action: "chmod 0600 api-token" }],
          report: {
            generatedAt: "2026-12-26T10:46:00.000Z",
            summary: { status: "warn", ok: 7, warn: 1, error: 0, fixable: 0 },
            checks: sampleReport.checks.map((c) =>
              c.id === "secret_permissions"
                ? { ...c, status: "ok", summary: "权限已修正为 0600", fixable: false }
                : c,
            ),
          },
        });
      }
      return envelopeErr("NOT_FOUND", `unexpected ${method} ${url}`, 404);
    }) as typeof fetch;

    // 1. fetchEdgeNodes & useNodesStore persist expectedEdgeVersion and versionOutdated
    const listRes = await fetchEdgeNodes();
    expect(listRes.expectedEdgeVersion).toBe("fca0d85");
    expect(listRes.nodes[0]?.versionOutdated).toBe(true);

    await useNodesStore.getState().refreshNodes();
    expect(useNodesStore.getState().expectedEdgeVersion).toBe("fca0d85");
    expect(useNodesStore.getState().nodes[0]?.versionOutdated).toBe(true);

    // 2. fetchHubDoctor & runHubDoctorFix (+ 423 HUB_LOCKED error propagation)
    const doctor = await fetchHubDoctor();
    expect(doctor.checks).toHaveLength(8);
    expect(doctor.summary.fixable).toBe(1);
    expect(doctor.expectedEdgeVersion).toBe("fca0d85");

    const fixRes = await runHubDoctorFix();
    expect(fixRes.fixed).toHaveLength(1);
    expect(fixRes.report.summary.fixable).toBe(0);

    fixLocked = true;
    let lockedCode = "";
    try {
      await runHubDoctorFix();
    } catch (err) {
      lockedCode = err instanceof HubApiClientError ? err.code : "";
    }
    expect(lockedCode).toBe("HUB_LOCKED");

    // 3. buildEdgeNodeUpgradeGuide generates Windows & POSIX commands cleanly
    const winGuide = buildEdgeNodeUpgradeGuide(outdatedNode, "fca0d85");
    expect(winGuide.binaryName).toBe("hub-node-windows-amd64.exe");
    expect(winGuide.versionDelta).toBe("6d877c9 → fca0d85");
    expect(winGuide.command).toContain("Get-FileHash");

    const macGuide = buildEdgeNodeUpgradeGuide(
      { name: "Mac-Mini", os: "darwin", arch: "arm64", version: "0.1.0-dev" },
      "fca0d85",
    );
    expect(macGuide.binaryName).toBe("hub-node-darwin-arm64");
    expect(macGuide.command).toContain("shasum -a 256");

    // 4. shouldShowDirtyBehindBranchHint strictly requires git + behindCount > 0 + files.length > 0
    expect(
      shouldShowDirtyBehindBranchHint({
        mode: "git",
        behindCount: 2,
        files: [{ path: "src/a.ts", status: "modified" }],
      }),
    ).toBe(true);
    expect(
      shouldShowDirtyBehindBranchHint({
        mode: "git",
        behindCount: 0,
        files: [{ path: "src/a.ts", status: "modified" }],
      }),
    ).toBe(false);
    expect(
      shouldShowDirtyBehindBranchHint({
        mode: "git",
        behindCount: 3,
        files: [],
      }),
    ).toBe(false);
    expect(
      shouldShowDirtyBehindBranchHint({
        mode: "snapshot",
        behindCount: 3,
        files: [{ path: "src/a.ts", status: "modified" }],
      }),
    ).toBe(false);
    expect(shouldShowDirtyBehindBranchHint(null)).toBe(false);
  });

  test("10) HUB-39: expectedHeadSha anti-drift gate (409 HEAD_MISMATCH), baseCommit/headCommit, isolated Git worktrees list/cleanup & status formatting", async () => {
    const sampleWorktree: GitWorktreeView = {
      taskId: "task-wt-1",
      title: "HUB-39 frontend worktree",
      taskStatus: "in_progress",
      assigneeBotId: "bot-web",
      assigneeBotName: "hub前端",
      repoName: "hub-bot",
      branch: "bot/hub-39-web",
      baseBranch: "main",
      baseCommit: "ca48035000000000000000000000000000000000",
      pushedCommit: "a1b2c3d000000000000000000000000000000000",
      status: "active",
      worktreePath: "/tmp/hub-bot/worktrees/ws-default/bot-hub-39-web",
      exists: true,
      dirtyCount: 2,
      aheadCount: 1,
      createdAt: "2026-12-26T12:00:00.000Z",
      pushedAt: "2026-12-26T12:15:00.000Z",
    };

    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    let worktreesList: GitWorktreeView[] = [sampleWorktree];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });

      if (url === "/api/git/repos/ws-default/hub-bot/diff?base=main&head=bot%2Fhub-39-web" && method === "GET") {
        return envelopeOk({
          workspaceId: "ws-default",
          name: "hub-bot",
          base: "main",
          head: "bot/hub-39-web",
          baseCommit: "ca48035000000000000000000000000000000000",
          headCommit: "a1b2c3d000000000000000000000000000000000",
          aheadCount: 1,
          behindCount: 0,
          files: [{ path: "packages/hub-web/src/features/nodes/api.ts", status: "M" }],
          diff: "",
          truncated: false,
        });
      }

      if (url === "/api/git/repos/ws-default/hub-bot/merge" && method === "POST") {
        const reqBody = body as { expectedHeadSha?: string; sourceBranch?: string };
        if (reqBody.expectedHeadSha === "1111111") {
          return Response.json(
            {
              ok: false,
              requestId: "req-head-mismatch",
              error: {
                code: "HEAD_MISMATCH",
                message: "分支头指针已推进，请重新审阅最新 Diff 后再合入",
                details: {
                  expectedHeadSha: "1111111",
                  actualHeadSha: "a1b2c3d000000000000000000000000000000000",
                  sourceBranch: "bot/hub-39-web",
                },
              },
            },
            { status: 409 },
          );
        }
        return envelopeOk({
          workspaceId: "ws-default",
          name: "hub-bot",
          sourceBranch: reqBody.sourceBranch ?? "bot/hub-39-web",
          targetBranch: "main",
          strategy: "merge",
          baseCommit: "ca48035",
          sourceCommit: "a1b2c3d",
          mergedCommit: "f00ba1234567",
          deletedSourceBranch: true,
          localSyncStatus: "synced",
          cleanedWorktreeTaskIds: ["task-wt-1"],
          worktreeCleanupWarnings: [],
        });
      }

      if (url === "/api/git/worktrees?workspaceId=ws-default" && method === "GET") {
        return envelopeOk({
          workspaceId: "ws-default",
          worktrees: worktreesList,
        });
      }

      if (url === "/api/git/worktrees/task-wt-1?force=false" && method === "DELETE") {
        return Response.json(
          {
            ok: false,
            requestId: "req-wt-dirty",
            error: {
              code: "CONFLICT",
              message: "worktree 存在 2 个未提交改动，拒绝自动清理",
            },
          },
          { status: 409 },
        );
      }

      if (url === "/api/git/worktrees/task-wt-1?force=true" && method === "DELETE") {
        worktreesList = [
          { ...sampleWorktree, status: "cleaned", exists: false, dirtyCount: 0, aheadCount: 0 },
        ];
        return envelopeOk({
          cleaned: true,
          taskId: "task-wt-1",
          branch: "bot/hub-39-web",
          deletedLocalBranch: true,
        });
      }

      return envelopeErr("NOT_FOUND", `unexpected ${method} ${url}`, 404);
    }) as typeof fetch;

    // 1. Diff returns baseCommit & headCommit
    const diffRes = await apiGetInternalGitBranchDiff("ws-default", "hub-bot", "main", "bot/hub-39-web");
    expect(diffRes.baseCommit).toBe("ca48035000000000000000000000000000000000");
    expect(diffRes.headCommit).toBe("a1b2c3d000000000000000000000000000000000");

    // 2. Merge with stale expectedHeadSha triggers 409 HEAD_MISMATCH (and NOT MERGE_CONFLICT)
    let mismatchErr: unknown = null;
    try {
      await apiMergeInternalGitBranch("ws-default", "hub-bot", {
        sourceBranch: "bot/hub-39-web",
        targetBranch: "main",
        expectedHeadSha: "1111111",
      });
    } catch (err) {
      mismatchErr = err;
    }
    expect(extractHeadMismatchDetails(mismatchErr)).toEqual({
      expectedHeadSha: "1111111",
      actualHeadSha: "a1b2c3d000000000000000000000000000000000",
      sourceBranch: "bot/hub-39-web",
    });
    expect(extractMergeConflictFiles(mismatchErr)).toBeNull();
    expect(extractHeadMismatchDetails(new Error("other"))).toBeNull();

    // 3. Merge with matching expectedHeadSha succeeds & returns cleanedWorktreeTaskIds
    const mergeRes = await apiMergeInternalGitBranch("ws-default", "hub-bot", {
      sourceBranch: "bot/hub-39-web",
      targetBranch: "main",
      expectedHeadSha: "a1b2c3d000000000000000000000000000000000",
      deleteSourceBranch: true,
    });
    expect(mergeRes.cleanedWorktreeTaskIds).toEqual(["task-wt-1"]);
    const mergeCall = calls.find(
      (c) =>
        c.method === "POST" &&
        c.url === "/api/git/repos/ws-default/hub-bot/merge" &&
        (c.body as { expectedHeadSha?: string })?.expectedHeadSha ===
          "a1b2c3d000000000000000000000000000000000",
    );
    expect(mergeCall).toBeDefined();

    // 4. List worktrees + store sync + safe 409 guard + force cleanup
    const wtList = await apiListGitWorktrees("ws-default");
    expect(wtList.worktrees).toHaveLength(1);
    expect(wtList.worktrees[0]?.branch).toBe("bot/hub-39-web");

    await useNodesStore.getState().refreshGitWorktrees("ws-default");
    expect(
      useNodesStore.getState().worktreesByWorkspace["ws-default"] ?? EMPTY_GIT_WORKTREES,
    ).toHaveLength(1);

    let dirtyErrStatus = 0;
    try {
      await apiCleanupGitWorktree("task-wt-1", false);
    } catch (err) {
      dirtyErrStatus = err instanceof HubApiClientError ? err.status : 0;
    }
    expect(dirtyErrStatus).toBe(409);

    const cleaned = await useNodesStore.getState().cleanupGitWorktree("ws-default", "task-wt-1", true);
    expect(cleaned.cleaned).toBe(true);
    expect(cleaned.deletedLocalBranch).toBe(true);
    expect(
      useNodesStore.getState().worktreesByWorkspace["ws-default"]?.[0]?.status,
    ).toBe("cleaned");

    // 5. Worktree status badge formatting (zero green classes)
    expect(formatWorktreeStatusMeta("active").label).toBe("隔离开发中");
    expect(formatWorktreeStatusMeta("merged").label).toBe("已合入");
    expect(formatWorktreeStatusMeta("cleaned").label).toBe("已清理");
  });
});
