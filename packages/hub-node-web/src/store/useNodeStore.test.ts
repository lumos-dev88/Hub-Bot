import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { resetNodeAuthStateForTests } from "@/lib/node-api";
import { resetNodeWsForTests } from "@/lib/node-ws";
import type { NodeBotView, NodeInfo } from "@/lib/types";
import { useNodeStore } from "./useNodeStore";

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

function makeBot(id: string, name: string, status: "running" | "stopped" = "running"): NodeBotView {
  return {
    bot: {
      id,
      name,
      description: `${name} desc`,
      framework: "antigravity",
      workingDir: `/tmp/${id}`,
      enabled: status === "running",
      createdAt: "2026-12-26T00:00:00Z",
      updatedAt: "2026-12-26T00:00:00Z",
    },
    runtime: {
      status,
      activeTurns: 0,
      pid: status === "running" ? 12345 : undefined,
      updatedAt: "2026-12-26T00:00:00Z",
    },
  };
}

function makeNodeInfo(): NodeInfo {
  return {
    nodeId: "node-1",
    name: "Edge Mac",
    hostname: "edge-mac.local",
    os: "darwin",
    arch: "arm64",
    version: "0.1.0",
    listenAddr: "127.0.0.1:9910",
    dataDir: "/tmp/hub-node",
    uptimeSec: 300,
    botStats: { total: 2, running: 1 },
    hubUplink: {
      enabled: false,
      hubUrl: "",
      hasNodeToken: false,
      status: "disabled",
    },
    detectedFrameworks: [
      {
        id: "antigravity",
        label: "Antigravity (ACP)",
        command: "agy",
        args: ["acp"],
        available: true,
        resolvedPath: "/usr/local/bin/agy",
      },
    ],
  };
}

describe("useNodeStore", () => {
  const originalFetch = globalThis.fetch;
  const originalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    MockWebSocket.instances = [];
    resetNodeWsForTests();
    resetNodeAuthStateForTests();
    useNodeStore.getState().reset();
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
      MockWebSocket as unknown as typeof WebSocket;
  });

  afterEach(() => {
    useNodeStore.getState().reset();
    resetNodeWsForTests();
    resetNodeAuthStateForTests();
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWebSocket;
  });

  test("switches between multiple bots over 1 WS with zero disconnect and reduces streaming turn lifecycle", async () => {
    const botA = makeBot("nbot-a", "前端 Bot", "running");
    const botB = makeBot("nbot-b", "后端 Bot", "stopped");
    let messageFetches = 0;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/node/info") {
        return Response.json({ ok: true, requestId: "r1", data: makeNodeInfo() });
      }
      if (url === "/api/bots") {
        return Response.json({ ok: true, requestId: "r2", data: { bots: [botA, botB] } });
      }
      if (url.startsWith("/api/logs")) {
        return Response.json({ ok: true, requestId: "r3", data: { entries: [] } });
      }
      if (url.includes("/messages")) {
        messageFetches += 1;
        return Response.json({
          ok: true,
          requestId: `rm-${messageFetches}`,
          data: {
            botId: url.includes("nbot-b") ? "nbot-b" : "nbot-a",
            messages: [
              {
                id: "m-persisted-1",
                botId: "nbot-a",
                role: "bot",
                text: "已落盘回复",
                ts: "2026-12-26T05:10:00Z",
              },
            ],
          },
        });
      }
      return Response.json({ ok: true, requestId: "rx", data: {} });
    }) as typeof fetch;

    const store = useNodeStore.getState();
    await store.loadInitialData();
    const disposeNode = store.connectNodeStream();

    expect(MockWebSocket.instances).toHaveLength(1);
    const ws = MockWebSocket.instances[0]!;
    ws.open();

    // Open Bot A chat -> sends sub_bot(nbot-a) on existing socket
    store.openBotChat("nbot-a");
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(ws.closeCalls).toBe(0);
    expect(JSON.parse(ws.sent.at(-1)!)).toEqual({ type: "sub_bot", botId: "nbot-a" });

    // Send prompt over WS and stream reasoning -> tool -> delta -> turn_end
    const sent = await store.sendPromptAction("nbot-a", "检查当前目录");
    expect(sent).toBe(true);
    expect(JSON.parse(ws.sent.at(-1)!)).toEqual({
      type: "send",
      botId: "nbot-a",
      text: "检查当前目录",
    });

    ws.receive({
      type: "bot_event",
      botId: "nbot-a",
      event: { type: "turn_start", turnId: "t-1", ts: "2026-12-26T05:10:01Z" },
    });
    ws.receive({
      type: "bot_event",
      botId: "nbot-a",
      event: { type: "reasoning_delta", text: "先列出文件", ts: "2026-12-26T05:10:01Z" },
    });
    ws.receive({
      type: "bot_event",
      botId: "nbot-a",
      event: { type: "tool_start", toolId: "tc-1", toolName: "list_dir", ts: "2026-12-26T05:10:01Z" },
    });
    ws.receive({
      type: "bot_event",
      botId: "nbot-a",
      event: { type: "tool_end", toolId: "tc-1", toolName: "list_dir", ok: true, ts: "2026-12-26T05:10:02Z" },
    });
    ws.receive({
      type: "bot_event",
      botId: "nbot-a",
      event: { type: "delta", text: "目录状态正常", ts: "2026-12-26T05:10:02Z" },
    });

    let streamA = useNodeStore.getState().streamByBot["nbot-a"];
    expect(streamA?.isStreaming).toBe(true);
    expect(streamA?.reasoning).toBe("先列出文件");
    expect(streamA?.text).toBe("目录状态正常");
    expect(streamA?.tools).toEqual([{ id: "tc-1", name: "list_dir", status: "done" }]);

    ws.receive({
      type: "bot_event",
      botId: "nbot-a",
      event: { type: "turn_end", turnId: "t-1", ok: true, ts: "2026-12-26T05:10:03Z" },
    });
    streamA = useNodeStore.getState().streamByBot["nbot-a"];
    expect(streamA?.isStreaming).toBe(false);

    // Switch directly to Bot B -> ZERO disconnect!
    store.openBotChat("nbot-b");
    await Promise.resolve();
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(ws.closeCalls).toBe(0);
    expect(JSON.parse(ws.sent.at(-1)!)).toEqual({ type: "sub_bot", botId: "nbot-b" });

    // Real-time node_event updates bot stats and appends deduplicated logs
    const botBRunning = makeBot("nbot-b", "后端 Bot", "running");
    ws.receive({
      type: "node_event",
      event: { type: "bot_updated", botId: "nbot-b", bot: botBRunning, ts: "2026-12-26T05:10:04Z" },
    });
    ws.receive({
      type: "node_event",
      event: {
        type: "log_entry",
        ts: "2026-12-26T05:10:04Z",
        log: {
          id: "log-live-1",
          ts: "2026-12-26T05:10:04Z",
          level: "warn",
          module: "acp",
          botId: "nbot-b",
          message: "slow tool call",
        },
      },
    });
    ws.receive({
      type: "node_event",
      event: {
        type: "log_entry",
        ts: "2026-12-26T05:10:04Z",
        log: {
          id: "log-live-1",
          ts: "2026-12-26T05:10:04Z",
          level: "warn",
          module: "acp",
          botId: "nbot-b",
          message: "slow tool call",
        },
      },
    });

    const state = useNodeStore.getState();
    expect(state.nodeInfo?.botStats).toEqual({ total: 2, running: 2 });
    expect(state.logs).toHaveLength(1);
    expect(state.logs[0]?.id).toBe("log-live-1");

    store.closeBotChat();
    disposeNode();
    await Promise.resolve();
    expect(ws.closeCalls).toBe(1);
  });

  test("falls back to REST for prompt/interrupt when WS is not open and cleans up on deleteBotAction", async () => {
    const botA = makeBot("nbot-a", "前端 Bot", "running");
    const restCalls: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      restCalls.push(`${method} ${url}`);

      if (url === "/api/node/info") {
        return Response.json({ ok: true, requestId: "r1", data: makeNodeInfo() });
      }
      if (url === "/api/bots") {
        return Response.json({ ok: true, requestId: "r2", data: { bots: [botA] } });
      }
      if (url.startsWith("/api/logs")) {
        return Response.json({ ok: true, requestId: "r3", data: { entries: [] } });
      }
      if (url.endsWith("/prompt")) {
        return Response.json(
          { ok: true, requestId: "r4", data: { turnId: "t-rest", botId: "nbot-a", accepted: true } },
          { status: 202 },
        );
      }
      if (url.endsWith("/interrupt")) {
        return Response.json({ ok: true, requestId: "r5", data: { interrupted: true } });
      }
      if (method === "DELETE") {
        return Response.json({ ok: true, requestId: "r6", data: { deleted: true, id: "nbot-a" } });
      }
      return Response.json({ ok: true, requestId: "rx", data: { botId: "nbot-a", messages: [] } });
    }) as typeof fetch;

    const store = useNodeStore.getState();
    await store.loadInitialData();

    // Without opening WS, prompt & interrupt gracefully fall back to REST endpoints
    const ok = await store.sendPromptAction("nbot-a", "离线降级消息");
    expect(ok).toBe(true);
    await store.interruptBotAction("nbot-a");

    expect(restCalls).toContain("POST /api/bots/nbot-a/prompt");
    expect(restCalls).toContain("POST /api/bots/nbot-a/interrupt");

    // Delete cleans bot list and stats
    await store.deleteBotAction("nbot-a");
    expect(useNodeStore.getState().bots).toHaveLength(0);
    expect(useNodeStore.getState().nodeInfo?.botStats).toEqual({ total: 0, running: 0 });
  });

  test("preserves stream error across Go error -> turn_end(status:error) and maps interrupted status", () => {
    globalThis.fetch = (async () =>
      Response.json({ ok: true, requestId: "r-noop", data: { botId: "nbot-a", messages: [] } })) as typeof fetch;

    const store = useNodeStore.getState();

    store.applyBotEvent("nbot-a", { type: "turn_start", turnId: "t-err", ts: "2026-12-26T05:20:00Z" });
    store.applyBotEvent("nbot-a", { type: "error", turnId: "t-err", message: "acp process crashed", ts: "2026-12-26T05:20:01Z" });
    store.applyBotEvent("nbot-a", { type: "turn_end", turnId: "t-err", status: "error", text: "", ts: "2026-12-26T05:20:01Z" });
    expect(useNodeStore.getState().streamByBot["nbot-a"]?.error).toBe("acp process crashed");

    store.applyBotEvent("nbot-a", { type: "turn_start", turnId: "t-int", ts: "2026-12-26T05:20:02Z" });
    store.applyBotEvent("nbot-a", { type: "delta", turnId: "t-int", text: "partial output", ts: "2026-12-26T05:20:02Z" });
    store.applyBotEvent("nbot-a", { type: "turn_end", turnId: "t-int", status: "interrupted", text: "partial output", ts: "2026-12-26T05:20:03Z" });

    const msgs = useNodeStore.getState().messagesByBot["nbot-a"] ?? [];
    expect(msgs.find((m) => m.id === "turn-t-int")?.status).toBe("interrupted");
    expect(useNodeStore.getState().streamByBot["nbot-a"]?.error).toBeNull();
  });
});
