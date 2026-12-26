import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  emitNodeAuthState,
  resetNodeAuthStateForTests,
  setNodeBearerToken,
} from "./node-api";
import { buildNodeWsUrl, nodeWs, resetNodeWsForTests } from "./node-ws";
import type { NodeBotStreamEvent, NodeWsGlobalEvent } from "./types";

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

describe("node-ws — single multiplexed /ws client", () => {
  const originalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    MockWebSocket.instances = [];
    resetNodeWsForTests();
    resetNodeAuthStateForTests();
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
      MockWebSocket as unknown as typeof WebSocket;
  });

  afterEach(() => {
    resetNodeWsForTests();
    resetNodeAuthStateForTests();
    globalThis.WebSocket = originalWebSocket;
  });

  test("shares one /ws for sub_node + sub_bot, switches bots with zero disconnect, and drops stale bot frames", async () => {
    const nodeEvents: NodeWsGlobalEvent[] = [];
    const botAEvents: NodeBotStreamEvent[] = [];
    const botBEvents: NodeBotStreamEvent[] = [];
    let handshakeNodeId = "";

    const nodeHandle = nodeWs.subscribeNode({
      onHandshake: (info) => {
        handshakeNodeId = info.nodeId;
      },
      onEvent: (ev) => nodeEvents.push(ev),
    });

    const botAHandle = nodeWs.subscribeBot("nbot-a", {
      onEvent: (ev) => botAEvents.push(ev),
    });

    // Strictly ONE WebSocket connection created
    expect(MockWebSocket.instances).toHaveLength(1);
    const ws = MockWebSocket.instances[0]!;
    expect(ws.url.endsWith("/ws")).toBe(true);

    ws.open();
    expect(ws.sent.map((s) => JSON.parse(s))).toEqual([
      { type: "sub_node" },
      { type: "sub_bot", botId: "nbot-a" },
    ]);

    ws.receive({ type: "ws_connected", nodeId: "node-mac-1", ts: "2026-12-26T05:00:00Z" });
    expect(handshakeNodeId).toBe("node-mac-1");

    // Uplink send / interrupt carry target botId
    expect(botAHandle.send("ping bot a")).toBe(true);
    expect(botAHandle.interrupt()).toBe(true);
    expect(ws.sent.slice(2).map((s) => JSON.parse(s))).toEqual([
      { type: "send", botId: "nbot-a", text: "ping bot a" },
      { type: "interrupt", botId: "nbot-a" },
    ]);

    // Switch Bot A -> Bot B over the SAME open socket (zero disconnect, zero spurious unsub)
    botAHandle.close();
    const botBHandle = nodeWs.subscribeBot("nbot-b", {
      onEvent: (ev) => botBEvents.push(ev),
    });
    await Promise.resolve();

    expect(MockWebSocket.instances).toHaveLength(1);
    expect(ws.closeCalls).toBe(0);
    expect(JSON.parse(ws.sent.at(-1)!)).toEqual({ type: "sub_bot", botId: "nbot-b" });

    // Stale handle for Bot A refuses to send
    expect(botAHandle.send("should not send")).toBe(false);

    // Multiplexed dispatch: node_event delivered; stale bot-a frame dropped; bot-b frame delivered
    ws.receive({
      type: "node_event",
      event: {
        type: "log_entry",
        ts: "2026-12-26T05:00:01Z",
        log: {
          id: "log-1",
          ts: "2026-12-26T05:00:01Z",
          level: "info",
          module: "runtime",
          message: "bot started",
        },
      },
    });
    ws.receive({
      type: "bot_event",
      botId: "nbot-a",
      event: { type: "delta", text: "stale chunk from A", ts: "2026-12-26T05:00:02Z" },
    });
    ws.receive({
      type: "bot_event",
      botId: "nbot-b",
      event: { type: "delta", text: "fresh chunk for B", ts: "2026-12-26T05:00:02Z" },
    });

    expect(nodeEvents).toHaveLength(1);
    expect(nodeEvents[0]?.type).toBe("log_entry");
    expect(botAEvents).toEqual([]);
    expect(botBEvents).toEqual([
      { type: "delta", text: "fresh chunk for B", ts: "2026-12-26T05:00:02Z" },
    ]);

    // Closing Bot B sends unsub_bot while keeping socket open for sub_node
    botBHandle.close();
    await Promise.resolve();
    expect(ws.closeCalls).toBe(0);
    expect(JSON.parse(ws.sent.at(-1)!)).toEqual({ type: "unsub_bot", botId: "nbot-b" });

    // Closing the last subscriber tears down the underlying socket
    nodeHandle.close();
    await Promise.resolve();
    expect(ws.closeCalls).toBe(1);
  });

  test("auto-reconnects with backoff, re-subscribes sub_node + sub_bot, and self-heals after 4401 re-auth", async () => {
    let nodeReconnects = 0;
    let botReconnects = 0;
    let authErrors = 0;
    const states: string[] = [];

    const nodeHandle = nodeWs.subscribeNode({
      baseRetryMs: 15,
      maxRetryMs: 30,
      random: () => 0.5,
      onEvent: () => {},
      onConnectionChange: (s) => states.push(s),
      onReconnect: () => {
        nodeReconnects += 1;
      },
      onAuthError: () => {
        authErrors += 1;
      },
    });
    const botHandle = nodeWs.subscribeBot("nbot-1", {
      baseRetryMs: 15,
      maxRetryMs: 30,
      random: () => 0.5,
      onEvent: () => {},
      onReconnect: () => {
        botReconnects += 1;
      },
    });

    expect(MockWebSocket.instances).toHaveLength(1);
    const ws1 = MockWebSocket.instances[0]!;
    ws1.open();
    // Initial connect does NOT trigger onReconnect
    expect(nodeReconnects).toBe(0);
    expect(botReconnects).toBe(0);

    // Unexpected drop triggers reconnect and re-subscription
    ws1.triggerClose(1006);
    expect(states.at(-1)).toBe("reconnecting");

    await new Promise((r) => setTimeout(r, 40));
    expect(MockWebSocket.instances).toHaveLength(2);
    const ws2 = MockWebSocket.instances[1]!;
    ws2.open();
    expect(ws2.sent.map((s) => JSON.parse(s))).toEqual([
      { type: "sub_node" },
      { type: "sub_bot", botId: "nbot-1" },
    ]);
    expect(nodeReconnects).toBe(1);
    expect(botReconnects).toBe(1);

    // Terminal 4401 stops reconnect loop immediately
    ws2.triggerClose(4401);
    await new Promise((r) => setTimeout(r, 50));
    expect(MockWebSocket.instances).toHaveLength(2);
    expect(authErrors).toBe(1);
    expect(states.at(-1)).toBe("closed");

    // Providing a fresh token & emitting auth unlocked heals WS automatically
    setNodeBearerToken("fresh-tok");
    expect(buildNodeWsUrl()).toContain("?token=fresh-tok");
    emitNodeAuthState(false);

    expect(MockWebSocket.instances).toHaveLength(3);
    const ws3 = MockWebSocket.instances[2]!;
    expect(ws3.url).toContain("token=fresh-tok");
    ws3.open();
    expect(ws3.sent.map((s) => JSON.parse(s))).toEqual([
      { type: "sub_node" },
      { type: "sub_bot", botId: "nbot-1" },
    ]);

    botHandle.close();
    nodeHandle.close();
    await Promise.resolve();
    expect(ws3.closeCalls).toBe(1);
  });
});
