/**
 * Hub-Node Web — Global Singleton Multiplexed WebSocket Client (`contract/hub-node-v1`)
 *
 * Strictly maintains at most ONE WebSocket (`/ws`) connection for the entire page (zero SSE):
 *   - Node-wide events (`sub_node` / `unsub_node` -> `node_event` frames: `node_updated` | `bot_updated` | `log_entry`)
 *   - Active Bot realtime debug stream (`sub_bot` / `unsub_bot` -> `bot_event` frames + `send` / `interrupt`)
 *
 * Guarantees:
 *   - Switching Bots sends `sub_bot` on the existing open WebSocket (zero disconnect / zero re-handshake)
 *   - Drops stale in-flight `bot_event` frames whose `botId` does not match the active bot subscription
 *   - Single 25s ping heartbeat & single exponential backoff + ±25% jitter reconnect loop
 *   - Automatically re-subscribes `sub_node` and active `sub_bot` on reconnect and notifies `onReconnect`
 *   - Halts reconnect on terminal auth close codes (4001/4401) and auto-heals on `NODE_AUTH_EVENT(false)`
 */

import {
  NODE_AUTH_EVENT,
  computeBackoffWithJitter,
  emitNodeAuthState,
  getNodeAuthEventTarget,
  getNodeBearerToken,
  isNodeAuthRequired,
} from "./node-api";
import type {
  NodeBotStreamEvent,
  NodeWsConnectionState,
  NodeWsGlobalEvent,
} from "./types";

export interface NodeSubOptions {
  onEvent: (event: NodeWsGlobalEvent) => void;
  onConnectionChange?: (state: NodeWsConnectionState) => void;
  onReconnect?: () => void;
  onHandshake?: (info: { nodeId: string; ts: string }) => void;
  onAuthError?: () => void;
  baseRetryMs?: number;
  maxRetryMs?: number;
  random?: () => number;
}

export interface NodeBotSubOptions {
  onEvent: (event: NodeBotStreamEvent) => void;
  onConnectionChange?: (state: NodeWsConnectionState) => void;
  onReconnect?: () => void;
  onAuthError?: () => void;
  baseRetryMs?: number;
  maxRetryMs?: number;
  random?: () => number;
}

export interface NodeSubHandle {
  close: () => void;
}

export interface NodeBotSubHandle {
  send: (text: string) => boolean;
  interrupt: () => boolean;
  close: () => void;
}

interface NodeSubSlot {
  options: NodeSubOptions;
  closed: boolean;
}

interface BotSubSlot {
  botId: string;
  options: NodeBotSubOptions;
  closed: boolean;
}

const AUTH_WS_CLOSE_CODES = new Set([4001, 4401]);
const TERMINAL_WS_CLOSE_CODES = new Set([4001, 4004, 4401, 4404]);
const DEFAULT_PING_INTERVAL_MS = 25_000;
const DEFAULT_BASE_RETRY_MS = 1_000;
const DEFAULT_MAX_RETRY_MS = 15_000;

export function buildNodeWsUrl(): string {
  const isHttps = typeof window !== "undefined" && window.location.protocol === "https:";
  const isFile = typeof window !== "undefined" && window.location.protocol === "file:";
  const protocol = isHttps ? "wss:" : "ws:";
  const host =
    typeof window === "undefined" || isFile || !window.location.host
      ? "127.0.0.1:9910"
      : window.location.host;
  const token = getNodeBearerToken();
  if (token) {
    const params = new URLSearchParams({ token });
    return `${protocol}//${host}/ws?${params.toString()}`;
  }
  return `${protocol}//${host}/ws`;
}

class NodeMultiplexWsClient {
  private socket: WebSocket | null = null;
  private state: NodeWsConnectionState = "idle";
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectAttempt = 0;
  private haltedOnAuth = false;

  private nodeSub: NodeSubSlot | null = null;
  private botSub: BotSubSlot | null = null;

  private idleCheckScheduled = false;
  private pendingUnsubNode = false;
  private pendingUnsubBotId: string | null = null;

  private authListenerAttached = false;

  private readonly handleAuthEvent = (ev: Event) => {
    const detail = (ev as CustomEvent<{ required?: boolean }>).detail;
    if (
      detail?.required === false &&
      (this.haltedOnAuth || this.state === "closed") &&
      (this.nodeSub || this.botSub)
    ) {
      this.haltedOnAuth = false;
      this.reconnectAttempt = 0;
      this.openSocket();
      this.nodeSub?.options.onReconnect?.();
      this.botSub?.options.onReconnect?.();
    }
  };

  private ensureAuthListener(): void {
    if (this.authListenerAttached) return;
    const target = getNodeAuthEventTarget();
    if (!target) return;
    target.addEventListener(NODE_AUTH_EVENT, this.handleAuthEvent);
    this.authListenerAttached = true;
  }

  private detachAuthListener(): void {
    if (!this.authListenerAttached) return;
    const target = getNodeAuthEventTarget();
    target?.removeEventListener(NODE_AUTH_EVENT, this.handleAuthEvent);
    this.authListenerAttached = false;
  }

  private clearTimers(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private sendRaw(payload: object): boolean {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.socket.send(JSON.stringify(payload));
    return true;
  }

  private sendSubNode(): void {
    this.sendRaw({ type: "sub_node" });
  }

  private sendSubBot(botId: string): void {
    this.sendRaw({ type: "sub_bot", botId });
  }

  private resolveRetryConfig(): {
    baseRetryMs: number;
    maxRetryMs: number;
    random: () => number;
  } {
    const baseRetryMs = Math.max(
      10,
      this.botSub?.options.baseRetryMs ??
        this.nodeSub?.options.baseRetryMs ??
        DEFAULT_BASE_RETRY_MS,
    );
    const maxRetryMs = Math.max(
      baseRetryMs,
      this.botSub?.options.maxRetryMs ??
        this.nodeSub?.options.maxRetryMs ??
        DEFAULT_MAX_RETRY_MS,
    );
    const random =
      this.botSub?.options.random ?? this.nodeSub?.options.random ?? Math.random;
    return { baseRetryMs, maxRetryMs, random };
  }

  private setState(next: NodeWsConnectionState): void {
    this.state = next;
    if (this.nodeSub && !this.nodeSub.closed) {
      this.nodeSub.options.onConnectionChange?.(next);
    }
    if (this.botSub && !this.botSub.closed) {
      this.botSub.options.onConnectionChange?.(next);
    }
  }

  private stopAsTerminal(isAuthFailure: boolean): void {
    this.clearTimers();
    this.socket = null;
    this.haltedOnAuth = isAuthFailure;
    this.setState("closed");
    if (isAuthFailure) {
      emitNodeAuthState(true, "本地节点鉴权失败，请重新输入访问令牌");
      this.nodeSub?.options.onAuthError?.();
      this.botSub?.options.onAuthError?.();
    }
  }

  private closeSocketForIdle(): void {
    this.clearTimers();
    this.detachAuthListener();
    const current = this.socket;
    this.socket = null;
    this.state = "idle";
    this.reconnectAttempt = 0;
    this.haltedOnAuth = false;
    this.pendingUnsubNode = false;
    this.pendingUnsubBotId = null;
    current?.close();
  }

  private scheduleIdleCheck(): void {
    if (this.idleCheckScheduled) return;
    this.idleCheckScheduled = true;
    queueMicrotask(() => {
      this.idleCheckScheduled = false;
      if (!this.nodeSub && !this.botSub) {
        this.closeSocketForIdle();
        return;
      }
      if (this.pendingUnsubNode && !this.nodeSub) {
        this.pendingUnsubNode = false;
        this.sendRaw({ type: "unsub_node" });
      }
      if (this.pendingUnsubBotId && !this.botSub) {
        const botId = this.pendingUnsubBotId;
        this.pendingUnsubBotId = null;
        this.sendRaw({ type: "unsub_bot", botId });
      }
    });
  }

  private openSocket(): void {
    if (typeof WebSocket === "undefined") return;
    if (!this.nodeSub && !this.botSub) return;

    if (isNodeAuthRequired()) {
      this.stopAsTerminal(true);
      return;
    }

    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    this.ensureAuthListener();
    this.setState(this.reconnectAttempt > 0 ? "reconnecting" : "connecting");

    const currentSocket = new WebSocket(buildNodeWsUrl());
    this.socket = currentSocket;

    currentSocket.onopen = () => {
      if (this.socket !== currentSocket) return;
      if (!this.nodeSub && !this.botSub) {
        this.closeSocketForIdle();
        return;
      }

      const wasReconnect = this.reconnectAttempt > 0;
      this.reconnectAttempt = 0;
      this.haltedOnAuth = false;
      this.pendingUnsubNode = false;
      this.pendingUnsubBotId = null;

      if (this.nodeSub && !this.nodeSub.closed) {
        this.sendSubNode();
      }
      if (this.botSub && !this.botSub.closed) {
        this.sendSubBot(this.botSub.botId);
      }

      this.setState("connected");

      if (wasReconnect) {
        this.nodeSub?.options.onReconnect?.();
        this.botSub?.options.onReconnect?.();
      }

      if (this.pingTimer !== null) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        this.sendRaw({ type: "ping" });
      }, DEFAULT_PING_INTERVAL_MS);
    };

    currentSocket.onmessage = (message) => {
      if (this.socket !== currentSocket) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(message.data));
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;

      const frame = parsed as Record<string, unknown>;
      const type = frame.type;

      if (type === "pong") {
        return;
      }

      if (type === "ws_connected") {
        const nodeId = typeof frame.nodeId === "string" ? frame.nodeId : "";
        const ts = typeof frame.ts === "string" ? frame.ts : "";
        if (this.nodeSub && !this.nodeSub.closed) {
          this.nodeSub.options.onHandshake?.({ nodeId, ts });
        }
        return;
      }

      if (type === "node_event") {
        const inner = frame.event;
        if (
          inner &&
          typeof inner === "object" &&
          !Array.isArray(inner) &&
          typeof (inner as { type?: unknown }).type === "string"
        ) {
          if (this.nodeSub && !this.nodeSub.closed) {
            this.nodeSub.options.onEvent(inner as NodeWsGlobalEvent);
          }
        }
        return;
      }

      if (type === "bot_event") {
        const activeBot = this.botSub;
        if (!activeBot || activeBot.closed) return;

        const frameBotId = typeof frame.botId === "string" ? frame.botId : "";
        // Strictly filter out stale in-flight frames from previously subscribed bots
        if (frameBotId !== activeBot.botId) {
          return;
        }

        const inner = frame.event;
        if (
          inner &&
          typeof inner === "object" &&
          !Array.isArray(inner) &&
          typeof (inner as { type?: unknown }).type === "string"
        ) {
          activeBot.options.onEvent(inner as NodeBotStreamEvent);
        }
      }
    };

    currentSocket.onerror = () => {
      if (this.socket === currentSocket) {
        currentSocket.close();
      }
    };

    currentSocket.onclose = (ev) => {
      if (this.socket !== currentSocket) return;
      if (this.pingTimer !== null) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      this.socket = null;

      if (!this.nodeSub && !this.botSub) {
        this.state = "idle";
        return;
      }

      const closeCode = typeof ev?.code === "number" ? ev.code : 0;
      if (TERMINAL_WS_CLOSE_CODES.has(closeCode)) {
        this.stopAsTerminal(AUTH_WS_CLOSE_CODES.has(closeCode));
        return;
      }

      if (isNodeAuthRequired()) {
        this.stopAsTerminal(true);
        return;
      }

      this.reconnectAttempt += 1;
      this.setState("reconnecting");
      const { baseRetryMs, maxRetryMs, random } = this.resolveRetryConfig();
      const delay = computeBackoffWithJitter(
        baseRetryMs,
        maxRetryMs,
        this.reconnectAttempt,
        random,
      );
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.openSocket();
      }, delay);
    };
  }

  getConnectionState(): NodeWsConnectionState {
    return this.state;
  }

  subscribeNode(options: NodeSubOptions): NodeSubHandle {
    this.pendingUnsubNode = false;
    if (this.nodeSub && !this.nodeSub.closed) {
      this.nodeSub.closed = true;
      this.nodeSub.options.onConnectionChange?.("closed");
    }

    const slot: NodeSubSlot = {
      options,
      closed: false,
    };
    this.nodeSub = slot;
    this.ensureAuthListener();

    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.sendSubNode();
      slot.options.onConnectionChange?.("connected");
    } else if (!this.socket && this.reconnectTimer === null) {
      this.openSocket();
    } else if (this.state !== "idle") {
      slot.options.onConnectionChange?.(this.state);
    }

    return {
      close: () => {
        if (slot.closed) return;
        slot.closed = true;
        slot.options.onConnectionChange?.("closed");
        if (this.nodeSub === slot) {
          this.nodeSub = null;
          this.pendingUnsubNode = true;
          this.scheduleIdleCheck();
        }
      },
    };
  }

  subscribeBot(botId: string, options: NodeBotSubOptions): NodeBotSubHandle {
    this.pendingUnsubBotId = null;
    if (this.botSub && !this.botSub.closed) {
      this.botSub.closed = true;
      this.botSub.options.onConnectionChange?.("closed");
    }

    const slot: BotSubSlot = {
      botId,
      options,
      closed: false,
    };
    this.botSub = slot;
    this.ensureAuthListener();

    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.sendSubBot(slot.botId);
      slot.options.onConnectionChange?.("connected");
    } else if (!this.socket && this.reconnectTimer === null) {
      this.openSocket();
    } else if (this.state !== "idle") {
      slot.options.onConnectionChange?.(this.state);
    }

    return {
      send: (text: string) => {
        if (slot.closed || this.botSub !== slot) return false;
        return this.sendRaw({ type: "send", botId: slot.botId, text });
      },
      interrupt: () => {
        if (slot.closed || this.botSub !== slot) return false;
        return this.sendRaw({ type: "interrupt", botId: slot.botId });
      },
      close: () => {
        if (slot.closed) return;
        slot.closed = true;
        slot.options.onConnectionChange?.("closed");
        if (this.botSub === slot) {
          this.botSub = null;
          this.pendingUnsubBotId = slot.botId;
          this.scheduleIdleCheck();
        }
      },
    };
  }

  resetForTests(): void {
    this.nodeSub = null;
    this.botSub = null;
    this.closeSocketForIdle();
  }
}

export const nodeWs = new NodeMultiplexWsClient();

export function resetNodeWsForTests(): void {
  nodeWs.resetForTests();
}
