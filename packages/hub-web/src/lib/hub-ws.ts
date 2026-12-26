/**
 * Hub-Bot Web — Global Singleton Multiplexed WebSocket Client (`contract/hub-23-multiplex-ws-v1` + `contract/hub-node-federation-v1`)
 *
 * Maintains at most ONE full-duplex `WebSocket` (`/ws`) per browser tab, multiplexing:
 *   - Workspace global events (`sub_workspace` / `unsub_workspace` -> `workspace_event` frames)
 *   - Active Local Bot realtime chat stream (`sub_bot` / `unsub_bot` + uplink commands with `botId`)
 *   - Active Edge Node Remote Bot realtime stream (`sub_node_bot` / `unsub_node_bot` / `node_bot_send` / `node_bot_interrupt` -> `node_bot_event`)
 *
 * Key guarantees:
 *   - Switching Local or Remote Bots sends `sub_bot` / `sub_node_bot` over the existing open socket (zero disconnect/reconnect)
 *   - Drops stale in-flight frames whose `botId` or `(nodeId, botId)` does not match the active subscription
 *   - Single 25s ping heartbeat, single exponential backoff + ±25% jitter reconnect loop
 *   - Single terminal `4001/4401` auth halt + `HUB_AUTH_EVENT` (`required: false`) auto self-heal
 *   - Automatically re-sends active `sub_workspace` + `sub_bot` + `sub_node_bot` on reconnect and triggers `onReconnect`
 */

import {
  HUB_AUTH_EVENT,
  computeBackoffWithJitter,
  emitAuthState,
  getAuthEventTarget,
  getDashboardBearerToken,
  isAuthRequired,
} from "./auth-api";
import type { BotWsEvent } from "@/features/bots/api";
import type { HubGlobalEvent } from "@/features/desktop/api";

export type HubWsConnectionState =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "closed";

export interface HubWsWorkspaceSubscriptionOptions {
  onEvent: (event: HubGlobalEvent) => void;
  onConnectionChange?: (state: HubWsConnectionState) => void;
  onReconnect?: () => void;
  onAuthError?: () => void;
  baseRetryMs?: number;
  maxRetryMs?: number;
  random?: () => number;
}

export interface HubWsBotSubscriptionOptions {
  onEvent: (event: BotWsEvent) => void;
  onConnectionChange?: (state: "connecting" | "connected" | "reconnecting" | "closed") => void;
  onReconnect?: () => void;
  onSeqGap?: (expectedSeq: number, receivedSeq: number) => void;
  onAuthError?: () => void;
  baseRetryMs?: number;
  maxRetryMs?: number;
  random?: () => number;
}

export interface NodeBotStreamEvent {
  type:
    | "connected"
    | "turn_start"
    | "delta"
    | "reasoning_delta"
    | "tool_start"
    | "tool_end"
    | "turn_end"
    | "error";
  turnId?: string;
  text?: string;
  toolId?: string;
  toolName?: string;
  ok?: boolean;
  message?: string;
  status?: string;
  activeTurns?: number;
  ts?: string;
}

export interface HubWsNodeBotSubscriptionOptions {
  onEvent: (event: NodeBotStreamEvent) => void;
  onConnectionChange?: (state: "connecting" | "connected" | "reconnecting" | "closed") => void;
  onReconnect?: () => void;
  onAuthError?: () => void;
  baseRetryMs?: number;
  maxRetryMs?: number;
  random?: () => number;
}

export interface HubWsNodeBotSubscriptionHandle {
  sendPrompt: (text: string) => boolean;
  interrupt: () => boolean;
  close: () => void;
}

export interface HubWsWorkspaceHandle {
  close: () => void;
}

export interface HubWsBotSubscriptionHandle {
  transmit: (payload: Record<string, unknown>) => boolean;
  close: () => void;
}

interface WorkspaceSubSlot {
  workspaceId?: string;
  options: HubWsWorkspaceSubscriptionOptions;
  closed: boolean;
}

interface BotSubSlot {
  botId: string;
  options: HubWsBotSubscriptionOptions;
  lastSeq: number | null;
  closed: boolean;
}

interface NodeBotSubSlot {
  nodeId: string;
  botId: string;
  options: HubWsNodeBotSubscriptionOptions;
  closed: boolean;
}

const TERMINAL_WS_CLOSE_CODES = new Set([4001, 4004, 4401, 4404]);
const AUTH_WS_CLOSE_CODES = new Set([4001, 4401]);
const DEFAULT_PING_INTERVAL_MS = 25_000;
const DEFAULT_BASE_RETRY_MS = 1_000;
const DEFAULT_MAX_RETRY_MS = 15_000;

function buildHubWsUrl(): string {
  const isHttps = typeof window !== "undefined" && window.location.protocol === "https:";
  const isFile = typeof window !== "undefined" && window.location.protocol === "file:";
  const protocol = isHttps ? "wss:" : "ws:";
  const host =
    typeof window === "undefined" || isFile || !window.location.host
      ? "localhost:9900"
      : window.location.host;
  const token = getDashboardBearerToken();
  if (token) {
    const params = new URLSearchParams({ token });
    return `${protocol}//${host}/ws?${params.toString()}`;
  }
  return `${protocol}//${host}/ws`;
}

class HubMultiplexWsClient {
  private socket: WebSocket | null = null;
  private state: HubWsConnectionState = "idle";
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectAttempt = 0;
  private haltedOnAuth = false;

  private workspaceSub: WorkspaceSubSlot | null = null;
  private botSub: BotSubSlot | null = null;
  private nodeBotSub: NodeBotSubSlot | null = null;

  private idleCheckScheduled = false;
  private pendingUnsubWorkspace = false;
  private pendingUnsubBotId: string | null = null;
  private pendingUnsubNodeBot: { nodeId: string; botId: string } | null = null;

  private hasActiveSubscriber(): boolean {
    return Boolean(this.workspaceSub || this.botSub || this.nodeBotSub);
  }

  private authListenerAttached = false;
  private readonly handleAuthEvent = (ev: Event) => {
    const detail = (ev as CustomEvent<{ required?: boolean }>).detail;
    if (
      detail?.required === false &&
      (this.haltedOnAuth || this.state === "closed") &&
      this.hasActiveSubscriber()
    ) {
      this.haltedOnAuth = false;
      this.reconnectAttempt = 0;
      this.openSocket();
      this.workspaceSub?.options.onReconnect?.();
      this.botSub?.options.onReconnect?.();
      this.nodeBotSub?.options.onReconnect?.();
    }
  };

  private ensureAuthListener(): void {
    if (this.authListenerAttached) return;
    const target = getAuthEventTarget();
    if (!target) return;
    target.addEventListener(HUB_AUTH_EVENT, this.handleAuthEvent);
    this.authListenerAttached = true;
  }

  private detachAuthListener(): void {
    if (!this.authListenerAttached) return;
    const target = getAuthEventTarget();
    target?.removeEventListener(HUB_AUTH_EVENT, this.handleAuthEvent);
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

  private sendSubWorkspace(slot: WorkspaceSubSlot): void {
    this.sendRaw({
      type: "sub_workspace",
      ...(slot.workspaceId ? { workspaceId: slot.workspaceId } : {}),
    });
  }

  private sendSubBot(slot: BotSubSlot): void {
    slot.lastSeq = null;
    this.sendRaw({
      type: "sub_bot",
      botId: slot.botId,
    });
  }

  private sendSubNodeBot(slot: NodeBotSubSlot): void {
    this.sendRaw({
      type: "sub_node_bot",
      nodeId: slot.nodeId,
      botId: slot.botId,
    });
  }

  private resolveRetryConfig(): {
    baseRetryMs: number;
    maxRetryMs: number;
    random: () => number;
  } {
    const baseRetryMs = Math.max(
      10,
      this.nodeBotSub?.options.baseRetryMs ??
        this.botSub?.options.baseRetryMs ??
        this.workspaceSub?.options.baseRetryMs ??
        DEFAULT_BASE_RETRY_MS,
    );
    const maxRetryMs = Math.max(
      baseRetryMs,
      this.nodeBotSub?.options.maxRetryMs ??
        this.botSub?.options.maxRetryMs ??
        this.workspaceSub?.options.maxRetryMs ??
        DEFAULT_MAX_RETRY_MS,
    );
    const random =
      this.nodeBotSub?.options.random ??
      this.botSub?.options.random ??
      this.workspaceSub?.options.random ??
      Math.random;
    return { baseRetryMs, maxRetryMs, random };
  }

  private setState(next: HubWsConnectionState): void {
    this.state = next;
    if (this.workspaceSub && !this.workspaceSub.closed) {
      this.workspaceSub.options.onConnectionChange?.(next);
    }
    if (this.botSub && !this.botSub.closed && next !== "idle") {
      this.botSub.options.onConnectionChange?.(next);
    }
    if (this.nodeBotSub && !this.nodeBotSub.closed && next !== "idle") {
      this.nodeBotSub.options.onConnectionChange?.(next);
    }
  }

  private stopAsTerminal(isAuthFailure: boolean): void {
    this.clearTimers();
    this.socket = null;
    this.haltedOnAuth = isAuthFailure;
    this.setState("closed");
    if (isAuthFailure) {
      emitAuthState(true, "会话已过期，请重新登录");
      this.workspaceSub?.options.onAuthError?.();
      this.botSub?.options.onAuthError?.();
      this.nodeBotSub?.options.onAuthError?.();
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
    this.pendingUnsubWorkspace = false;
    this.pendingUnsubBotId = null;
    this.pendingUnsubNodeBot = null;
    current?.close();
  }

  private scheduleIdleCheck(): void {
    if (this.idleCheckScheduled) return;
    this.idleCheckScheduled = true;
    queueMicrotask(() => {
      this.idleCheckScheduled = false;
      if (!this.hasActiveSubscriber()) {
        this.closeSocketForIdle();
        return;
      }
      if (this.pendingUnsubWorkspace && !this.workspaceSub) {
        this.pendingUnsubWorkspace = false;
        this.sendRaw({ type: "unsub_workspace" });
      }
      if (this.pendingUnsubBotId && !this.botSub) {
        const botId = this.pendingUnsubBotId;
        this.pendingUnsubBotId = null;
        this.sendRaw({ type: "unsub_bot", botId });
      }
      if (this.pendingUnsubNodeBot && !this.nodeBotSub) {
        const target = this.pendingUnsubNodeBot;
        this.pendingUnsubNodeBot = null;
        this.sendRaw({
          type: "unsub_node_bot",
          nodeId: target.nodeId,
          botId: target.botId,
        });
      }
    });
  }

  private openSocket(): void {
    if (typeof WebSocket === "undefined") return;
    if (!this.hasActiveSubscriber()) return;

    if (isAuthRequired()) {
      this.stopAsTerminal(true);
      return;
    }

    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    this.ensureAuthListener();
    this.setState(this.reconnectAttempt > 0 ? "reconnecting" : "connecting");

    const currentSocket = new WebSocket(buildHubWsUrl());
    this.socket = currentSocket;

    currentSocket.onopen = () => {
      if (this.socket !== currentSocket) return;
      if (!this.hasActiveSubscriber()) {
        this.closeSocketForIdle();
        return;
      }

      const wasReconnect = this.reconnectAttempt > 0;
      this.reconnectAttempt = 0;
      this.haltedOnAuth = false;
      this.pendingUnsubWorkspace = false;
      this.pendingUnsubBotId = null;
      this.pendingUnsubNodeBot = null;

      if (this.workspaceSub && !this.workspaceSub.closed) {
        this.sendSubWorkspace(this.workspaceSub);
      }
      if (this.botSub && !this.botSub.closed) {
        this.sendSubBot(this.botSub);
      }
      if (this.nodeBotSub && !this.nodeBotSub.closed) {
        this.sendSubNodeBot(this.nodeBotSub);
      }

      this.setState("connected");

      if (wasReconnect) {
        this.workspaceSub?.options.onReconnect?.();
        this.botSub?.options.onReconnect?.();
        this.nodeBotSub?.options.onReconnect?.();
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
      if (type === "pong" || type === "ws_connected") {
        return;
      }

      if (type === "workspace_event") {
        const inner = frame.event;
        if (
          inner &&
          typeof inner === "object" &&
          !Array.isArray(inner) &&
          typeof (inner as { type?: unknown }).type === "string"
        ) {
          if (this.workspaceSub && !this.workspaceSub.closed) {
            this.workspaceSub.options.onEvent(inner as HubGlobalEvent);
          }
        }
        return;
      }

      if (type === "node_bot_event") {
        const activeNodeBot = this.nodeBotSub;
        if (!activeNodeBot || activeNodeBot.closed) return;
        const frameNodeId = typeof frame.nodeId === "string" ? frame.nodeId : "";
        const frameBotId = typeof frame.botId === "string" ? frame.botId : "";
        // Drop stale in-flight frames from a previously subscribed remote node/bot
        if (frameNodeId !== activeNodeBot.nodeId || frameBotId !== activeNodeBot.botId) {
          return;
        }
        const inner = frame.event;
        if (
          inner &&
          typeof inner === "object" &&
          !Array.isArray(inner) &&
          typeof (inner as { type?: unknown }).type === "string"
        ) {
          activeNodeBot.options.onEvent(inner as NodeBotStreamEvent);
        }
        return;
      }

      const activeBot = this.botSub;
      if (!activeBot || activeBot.closed) return;

      const botEvent = parsed as BotWsEvent;
      // Drop stale in-flight frames from a previously subscribed bot
      if ("botId" in botEvent && typeof botEvent.botId === "string" && botEvent.botId) {
        if (botEvent.botId !== activeBot.botId) {
          return;
        }
      }

      if (
        botEvent.type !== "pong" &&
        "seq" in botEvent &&
        typeof botEvent.seq === "number" &&
        Number.isFinite(botEvent.seq)
      ) {
        if (activeBot.lastSeq !== null && botEvent.seq > activeBot.lastSeq + 1) {
          activeBot.options.onSeqGap?.(activeBot.lastSeq + 1, botEvent.seq);
        }
        if (activeBot.lastSeq === null || botEvent.seq > activeBot.lastSeq) {
          activeBot.lastSeq = botEvent.seq;
        }
      }

      activeBot.options.onEvent(botEvent);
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

      if (!this.hasActiveSubscriber()) {
        this.state = "idle";
        return;
      }

      const closeCode = typeof ev?.code === "number" ? ev.code : 0;
      if (TERMINAL_WS_CLOSE_CODES.has(closeCode)) {
        this.stopAsTerminal(AUTH_WS_CLOSE_CODES.has(closeCode));
        return;
      }

      if (isAuthRequired()) {
        this.stopAsTerminal(true);
        return;
      }

      this.reconnectAttempt += 1;
      this.setState("reconnecting");
      const { baseRetryMs, maxRetryMs, random } = this.resolveRetryConfig();
      const delay = computeBackoffWithJitter(baseRetryMs, maxRetryMs, this.reconnectAttempt, random);
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.openSocket();
      }, delay);
    };
  }

  subscribeWorkspace(
    workspaceId: string | undefined,
    options: HubWsWorkspaceSubscriptionOptions,
  ): HubWsWorkspaceHandle {
    this.pendingUnsubWorkspace = false;
    if (this.workspaceSub && !this.workspaceSub.closed) {
      this.workspaceSub.closed = true;
      this.workspaceSub.options.onConnectionChange?.("closed");
    }

    const slot: WorkspaceSubSlot = {
      workspaceId: workspaceId?.trim() || undefined,
      options,
      closed: false,
    };
    this.workspaceSub = slot;
    this.ensureAuthListener();

    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.sendSubWorkspace(slot);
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
        if (this.workspaceSub === slot) {
          this.workspaceSub = null;
          this.pendingUnsubWorkspace = true;
          this.scheduleIdleCheck();
        }
      },
    };
  }

  subscribeBot(
    botId: string,
    options: HubWsBotSubscriptionOptions,
  ): HubWsBotSubscriptionHandle {
    this.pendingUnsubBotId = null;
    if (this.botSub && !this.botSub.closed) {
      this.botSub.closed = true;
      this.botSub.options.onConnectionChange?.("closed");
    }

    const slot: BotSubSlot = {
      botId,
      options,
      lastSeq: null,
      closed: false,
    };
    this.botSub = slot;
    this.ensureAuthListener();

    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.sendSubBot(slot);
      slot.options.onConnectionChange?.("connected");
    } else if (!this.socket && this.reconnectTimer === null) {
      this.openSocket();
    } else if (this.state !== "idle") {
      slot.options.onConnectionChange?.(this.state);
    }

    return {
      transmit: (payload) => {
        if (slot.closed || this.botSub !== slot) return false;
        return this.sendRaw({ ...payload, botId: slot.botId });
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

  subscribeNodeBot(
    nodeId: string,
    botId: string,
    options: HubWsNodeBotSubscriptionOptions,
  ): HubWsNodeBotSubscriptionHandle {
    this.pendingUnsubNodeBot = null;
    if (this.nodeBotSub && !this.nodeBotSub.closed) {
      this.nodeBotSub.closed = true;
      this.nodeBotSub.options.onConnectionChange?.("closed");
    }

    const slot: NodeBotSubSlot = {
      nodeId,
      botId,
      options,
      closed: false,
    };
    this.nodeBotSub = slot;
    this.ensureAuthListener();

    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.sendSubNodeBot(slot);
      slot.options.onConnectionChange?.("connected");
    } else if (!this.socket && this.reconnectTimer === null) {
      this.openSocket();
    } else if (this.state !== "idle") {
      slot.options.onConnectionChange?.(this.state);
    }

    return {
      sendPrompt: (text: string) => {
        if (slot.closed || this.nodeBotSub !== slot) return false;
        return this.sendRaw({
          type: "node_bot_send",
          nodeId: slot.nodeId,
          botId: slot.botId,
          text,
        });
      },
      interrupt: () => {
        if (slot.closed || this.nodeBotSub !== slot) return false;
        return this.sendRaw({
          type: "node_bot_interrupt",
          nodeId: slot.nodeId,
          botId: slot.botId,
        });
      },
      close: () => {
        if (slot.closed) return;
        slot.closed = true;
        slot.options.onConnectionChange?.("closed");
        if (this.nodeBotSub === slot) {
          this.nodeBotSub = null;
          this.pendingUnsubNodeBot = { nodeId: slot.nodeId, botId: slot.botId };
          this.scheduleIdleCheck();
        }
      },
    };
  }

  getState(): HubWsConnectionState {
    return this.state;
  }

  /**
   * Immediately cancels any pending exponential backoff timer and opens a fresh
   * WebSocket connection when at least one subscriber is active.
   */
  reconnectNow(): boolean {
    if (!this.hasActiveSubscriber() || isAuthRequired()) {
      return false;
    }
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      return true;
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.socket) {
      const stale = this.socket;
      this.socket = null;
      stale.close();
    }
    this.haltedOnAuth = false;
    this.reconnectAttempt = Math.max(1, this.reconnectAttempt);
    this.openSocket();
    return true;
  }

  resetForTests(): void {
    this.workspaceSub = null;
    this.botSub = null;
    this.nodeBotSub = null;
    this.closeSocketForIdle();
  }
}

export const hubWs = new HubMultiplexWsClient();

export function resetHubWsForTests(): void {
  hubWs.resetForTests();
}
