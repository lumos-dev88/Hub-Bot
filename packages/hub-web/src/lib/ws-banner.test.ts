import { afterEach, describe, expect, it } from "bun:test";
import { emitAuthState } from "./auth-api";
import { hubWs, resetHubWsForTests, type HubWsConnectionState } from "./hub-ws";
import {
  WS_BANNER_DEBOUNCE_MS,
  WS_BANNER_RECOVERED_MS,
  createWsBannerScheduler,
  type WsBannerVisualState,
} from "./ws-banner";
import {
  countBotAdvancedCustomizations,
  defaultFrameworkConfig,
} from "@/features/bots/catalog";
import {
  DEFAULT_MCP_TIMEOUT_MS,
  countMcpAdvancedCustomizations,
} from "@/features/mcp/api";

interface FakeTimerEntry {
  id: number;
  fireAt: number;
  fn: () => void;
  cleared: boolean;
}

function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const timers: FakeTimerEntry[] = [];

  return {
    setTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
      const id = nextId++;
      timers.push({ id, fireAt: now + ms, fn, cleared: false });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer(id: ReturnType<typeof setTimeout>): void {
      const numericId = id as unknown as number;
      const hit = timers.find((t) => t.id === numericId);
      if (hit) hit.cleared = true;
    },
    advance(ms: number): void {
      now += ms;
      while (true) {
        const due = timers
          .filter((t) => !t.cleared && t.fireAt <= now)
          .sort((a, b) => a.fireAt - b.fireAt)[0];
        if (!due) break;
        due.cleared = true;
        due.fn();
      }
    },
    pendingCount(): number {
      return timers.filter((t) => !t.cleared).length;
    },
  };
}

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  url: string;
  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  triggerOpen() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.(new Event("open"));
  }

  triggerClose(code = 1006) {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code } as CloseEvent);
  }

  close(code = 1000) {
    if (this.readyState === MockWebSocket.CLOSED) return;
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code } as CloseEvent);
  }
}

const originalWebSocket = globalThis.WebSocket;

afterEach(() => {
  resetHubWsForTests();
  emitAuthState(false);
  globalThis.WebSocket = originalWebSocket;
  MockWebSocket.instances = [];
});

describe("HUB-33 — WS reconnect banner debounce, manual retry & modal advanced disclosure", () => {
  it("1) WS banner suppresses cold-start and transient sub-debounce disconnects, then shows and auto-collapses on recovery", () => {
    const clock = createFakeClock();
    const transitions: WsBannerVisualState[] = [];
    const scheduler = createWsBannerScheduler((next) => transitions.push(next), {
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    // Cold boot: idle -> connecting -> connected -> zero visual flicker
    scheduler.update("idle");
    scheduler.update("connecting");
    clock.advance(1_000);
    scheduler.update("connected");
    expect(scheduler.getVisualState()).toBe("hidden");
    expect(transitions).toEqual([]);

    // Brief drop shorter than debounce (399ms) -> zero flicker
    scheduler.update("reconnecting");
    clock.advance(WS_BANNER_DEBOUNCE_MS - 1);
    expect(scheduler.getVisualState()).toBe("hidden");
    scheduler.update("connected");
    clock.advance(2_000);
    expect(scheduler.getVisualState()).toBe("hidden");
    expect(transitions).toEqual([]);

    // Sustained disconnect (Hub restart) -> surfaces after 400ms
    scheduler.update("reconnecting");
    clock.advance(WS_BANNER_DEBOUNCE_MS);
    expect(scheduler.getVisualState()).toBe("reconnecting");

    // Transition to closed while visible -> updates immediately without second debounce
    scheduler.update("closed");
    expect(scheduler.getVisualState()).toBe("disconnected");

    // Back online -> flashes "recovered" for 1500ms then auto-collapses to "hidden"
    scheduler.update("connected");
    expect(scheduler.getVisualState()).toBe("recovered");
    clock.advance(WS_BANNER_RECOVERED_MS - 1);
    expect(scheduler.getVisualState()).toBe("recovered");
    clock.advance(1);
    expect(scheduler.getVisualState()).toBe("hidden");

    expect(transitions).toEqual([
      "reconnecting",
      "disconnected",
      "recovered",
      "hidden",
    ]);

    // Dispose cleans up active timers and ignores further updates
    scheduler.update("reconnecting");
    expect(clock.pendingCount()).toBe(1);
    scheduler.dispose();
    expect(clock.pendingCount()).toBe(0);
    scheduler.update("closed");
    expect(scheduler.getVisualState()).toBe("hidden");
  });

  it("2) hubWs.reconnectNow() bypasses backoff timer, reopens socket immediately, and fires onReconnect", () => {
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;

    // No subscribers -> returns false
    expect(hubWs.reconnectNow()).toBe(false);

    const states: HubWsConnectionState[] = [];
    let reconnectCallbacks = 0;

    const handle = hubWs.subscribeWorkspace("ws-default", {
      onEvent: () => {},
      onConnectionChange: (s) => states.push(s),
      onReconnect: () => {
        reconnectCallbacks += 1;
      },
      baseRetryMs: 60_000,
      maxRetryMs: 60_000,
      random: () => 0.5,
    });

    expect(MockWebSocket.instances).toHaveLength(1);
    MockWebSocket.instances[0]!.triggerOpen();
    expect(hubWs.getState()).toBe("connected");

    // Simulate Hub restart close (1006) -> enters reconnecting with 60s backoff
    MockWebSocket.instances[0]!.triggerClose(1006);
    expect(hubWs.getState()).toBe("reconnecting");
    expect(MockWebSocket.instances).toHaveLength(1);

    // Manual "立即重试" cancels backoff and opens new WS immediately
    expect(hubWs.reconnectNow()).toBe(true);
    expect(MockWebSocket.instances).toHaveLength(2);
    MockWebSocket.instances[1]!.triggerOpen();
    expect(hubWs.getState()).toBe("connected");
    expect(reconnectCallbacks).toBe(1);
    expect(states).toContain("reconnecting");

    // Terminal 4401 auth failure halts reconnectNow
    MockWebSocket.instances[1]!.triggerClose(4401);
    expect(hubWs.getState()).toBe("closed");
    expect(hubWs.reconnectNow()).toBe(false);
    expect(MockWebSocket.instances).toHaveLength(2);

    handle.close();
  });

  it("3) countBotAdvancedCustomizations counts non-default model, permission/approval overrides & explicit MCP bindings", () => {
    expect(
      countBotAdvancedCustomizations({
        framework: "antigravity",
        frameworkConfig: defaultFrameworkConfig("antigravity"),
        mcpServerIds: [],
      }),
    ).toBe(0);

    expect(
      countBotAdvancedCustomizations({
        framework: "codex",
        frameworkConfig: defaultFrameworkConfig("codex"),
        mcpServerIds: [],
      }),
    ).toBe(0);

    expect(
      countBotAdvancedCustomizations({
        framework: "antigravity",
        frameworkConfig: {
          workingDir: "~/代码",
          model: "gemini-4-neon-high",
          skipPermissions: true,
        },
        mcpServerIds: ["mcp-linear"],
      }),
    ).toBe(3);

    expect(
      countBotAdvancedCustomizations({
        framework: "codex",
        frameworkConfig: {
          workingDir: "~/代码",
          approvalMode: "auto",
        },
        mcpServerIds: [],
      }),
    ).toBe(1);

    // Edge bot ignores local skipPermissions flag, still counts model & explicit MCP
    expect(
      countBotAdvancedCustomizations({
        framework: "antigravity",
        frameworkConfig: {
          workingDir: "D:\\work",
          model: "claude-sonnet-5-5",
          skipPermissions: true,
        },
        mcpServerIds: ["mcp-1"],
        isEdge: true,
      }),
    ).toBe(2);

    // Custom framework ignores model, counts explicit MCP only
    expect(
      countBotAdvancedCustomizations({
        framework: "custom",
        frameworkConfig: { endpointOrCommand: "/bin/agent", model: "ignored" },
        mcpServerIds: ["mcp-1"],
      }),
    ).toBe(1);
  });

  it("4) countMcpAdvancedCustomizations counts HTTP/STDIO non-default advanced fields accurately", () => {
    // Default HTTP -> 0
    expect(
      countMcpAdvancedCustomizations({
        transport: "http",
        mountMode: "selected",
        scope: "global",
        timeoutMsText: String(DEFAULT_MCP_TIMEOUT_MS),
        readOnlyToolsInput: "",
      }),
    ).toBe(0);

    // Customized HTTP (saved header + workspace scope + all mount + custom timeout + readonly tools) -> 5
    expect(
      countMcpAdvancedCustomizations({
        transport: "http",
        mountMode: "all",
        scope: "workspace",
        timeoutMsText: "45000",
        readOnlyToolsInput: "list_issues, get_issue",
        existingHeaderKeys: ["Authorization"],
      }),
    ).toBe(5);

    // Marking the only saved header key as cleared brings headers count back to 0
    expect(
      countMcpAdvancedCustomizations({
        transport: "http",
        mountMode: "selected",
        scope: "global",
        timeoutMsText: "30000",
        readOnlyToolsInput: "",
        existingHeaderKeys: ["Authorization"],
        clearedHeaderKeys: ["Authorization"],
      }),
    ).toBe(0);

    // Default STDIO -> 0
    expect(
      countMcpAdvancedCustomizations({
        transport: "stdio",
        mountMode: "selected",
        scope: "global",
        timeoutMsText: "30000",
        readOnlyToolsInput: "",
      }),
    ).toBe(0);

    // Customized STDIO (args + cwd + existing env + non-default timeout) -> 4
    expect(
      countMcpAdvancedCustomizations({
        transport: "stdio",
        mountMode: "selected",
        scope: "global",
        timeoutMsText: "15000",
        readOnlyToolsInput: "",
        argsInput: "-y @modelcontextprotocol/server-github",
        cwd: "/tmp/mcp",
        existingEnvKeys: ["GITHUB_TOKEN"],
      }),
    ).toBe(4);
  });
});
