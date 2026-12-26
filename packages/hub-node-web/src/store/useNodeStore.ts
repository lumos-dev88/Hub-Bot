/**
 * Hub-Node Web — Zustand Store Coordinating REST API & Single Multiplexed WebSocket
 */

import { create } from "zustand";
import {
  NodeApiError,
  createBot,
  deleteBot,
  fetchBotMessages,
  fetchBots,
  fetchNodeInfo,
  fetchNodeLogs,
  interruptBotRest,
  reconnectHubUplink,
  restartBot,
  sendBotPromptRest,
  startBot,
  stopBot,
  updateBot,
  updateNodeConfig,
} from "@/lib/node-api";
import {
  nodeWs,
  type NodeBotSubHandle,
  type NodeSubHandle,
} from "@/lib/node-ws";
import type {
  CreateNodeBotPayload,
  MainViewId,
  NodeBotStreamEvent,
  NodeBotView,
  NodeChatMessage,
  NodeChatToolCall,
  NodeInfo,
  NodeLogEntry,
  NodeWsConnectionState,
  NodeWsGlobalEvent,
  UpdateNodeBotPayload,
  UpdateNodeConfigPayload,
} from "@/lib/types";

export interface BotStreamState {
  isStreaming: boolean;
  turnId?: string;
  text: string;
  reasoning: string;
  tools: NodeChatToolCall[];
  error: string | null;
  stopping: boolean;
  startedAt: number | null;
}

export interface ToastNotice {
  id: number;
  message: string;
  tone: "info" | "ok" | "err";
}

const MAX_LOG_ENTRIES = 1000;

export function createEmptyStreamState(): BotStreamState {
  return {
    isStreaming: false,
    text: "",
    reasoning: "",
    tools: [],
    error: null,
    stopping: false,
    startedAt: null,
  };
}

let activeNodeHandle: NodeSubHandle | null = null;
let activeBotHandle: NodeBotSubHandle | null = null;
let activeBotSubId: string | null = null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let toastSeq = 0;
const messagesFetchSeqByBot = new Map<string, number>();

function formatErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof NodeApiError) {
    return err.message || fallback;
  }
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return fallback;
}

function upsertBotInList(list: NodeBotView[], incoming: NodeBotView): NodeBotView[] {
  const index = list.findIndex((item) => item.bot.id === incoming.bot.id);
  if (index === -1) {
    return [...list, incoming];
  }
  const next = list.slice();
  next[index] = incoming;
  return next;
}

function syncNodeInfoStats(
  nodeInfo: NodeInfo | null,
  bots: NodeBotView[],
): NodeInfo | null {
  if (!nodeInfo) return null;
  const running = bots.filter((item) => item.runtime.status === "running").length;
  if (
    nodeInfo.botStats.total === bots.length &&
    nodeInfo.botStats.running === running
  ) {
    return nodeInfo;
  }
  return {
    ...nodeInfo,
    botStats: {
      total: bots.length,
      running,
    },
  };
}

function appendLogDedup(
  existing: NodeLogEntry[],
  entry: NodeLogEntry,
): NodeLogEntry[] {
  if (existing.some((item) => item.id === entry.id)) {
    return existing;
  }
  const next = [...existing, entry];
  if (next.length > MAX_LOG_ENTRIES) {
    return next.slice(next.length - MAX_LOG_ENTRIES);
  }
  return next;
}

export interface NodeStoreState {
  // Navigation
  activeView: MainViewId;
  selectedBotId: string | null;

  // Data
  nodeInfo: NodeInfo | null;
  bots: NodeBotView[];
  logs: NodeLogEntry[];
  messagesByBot: Record<string, NodeChatMessage[]>;
  messagesLoadingByBot: Record<string, boolean>;
  streamByBot: Record<string, BotStreamState>;
  busyBotIds: Record<string, boolean>;

  // Connectivity & UI Status
  initialLoading: boolean;
  loadError: string | null;
  wsState: NodeWsConnectionState;
  botWsStateByBot: Record<string, NodeWsConnectionState>;
  authRequired: boolean;
  authError: string | null;
  toast: ToastNotice | null;

  // Actions
  setActiveView: (view: MainViewId) => void;
  setAuthState: (required: boolean, message?: string | null) => void;
  showToast: (message: string, tone?: "info" | "ok" | "err") => void;
  dismissToast: () => void;

  loadInitialData: () => Promise<void>;
  refreshNodeInfo: () => Promise<void>;
  refreshBots: () => Promise<void>;
  refreshLogs: () => Promise<void>;
  clearLocalLogs: () => void;

  connectNodeStream: () => () => void;
  openBotChat: (botId: string) => void;
  closeBotChat: () => void;
  loadBotMessages: (botId: string, silent?: boolean) => Promise<void>;

  applyNodeEvent: (event: NodeWsGlobalEvent) => void;
  applyBotEvent: (botId: string, event: NodeBotStreamEvent) => void;

  createBotAction: (payload: CreateNodeBotPayload) => Promise<NodeBotView>;
  updateBotAction: (botId: string, payload: UpdateNodeBotPayload) => Promise<NodeBotView>;
  deleteBotAction: (botId: string) => Promise<void>;
  startBotAction: (botId: string) => Promise<void>;
  stopBotAction: (botId: string) => Promise<void>;
  restartBotAction: (botId: string) => Promise<void>;

  sendPromptAction: (botId: string, text: string) => Promise<boolean>;
  interruptBotAction: (botId: string) => Promise<void>;

  saveNodeConfigAction: (payload: UpdateNodeConfigPayload) => Promise<NodeInfo>;
  reconnectUplinkAction: () => Promise<void>;

  reset: () => void;
}

function disconnectBotHandle(): void {
  if (activeBotHandle) {
    activeBotHandle.close();
    activeBotHandle = null;
  }
  activeBotSubId = null;
}

export const useNodeStore = create<NodeStoreState>((set, get) => ({
  activeView: "bots",
  selectedBotId: null,

  nodeInfo: null,
  bots: [],
  logs: [],
  messagesByBot: {},
  messagesLoadingByBot: {},
  streamByBot: {},
  busyBotIds: {},

  initialLoading: true,
  loadError: null,
  wsState: "idle",
  botWsStateByBot: {},
  authRequired: false,
  authError: null,
  toast: null,

  setActiveView: (view) => {
    set({ activeView: view });
  },

  setAuthState: (required, message = null) => {
    set({ authRequired: required, authError: required ? message : null });
  },

  showToast: (message, tone = "info") => {
    if (toastTimer !== null) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    toastSeq += 1;
    const id = toastSeq;
    set({ toast: { id, message, tone } });
    toastTimer = setTimeout(() => {
      toastTimer = null;
      if (get().toast?.id === id) {
        set({ toast: null });
      }
    }, 2800);
  },

  dismissToast: () => {
    if (toastTimer !== null) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    set({ toast: null });
  },

  loadInitialData: async () => {
    set({ initialLoading: true, loadError: null });
    try {
      const [info, bots, logs] = await Promise.all([
        fetchNodeInfo(),
        fetchBots(),
        fetchNodeLogs({ limit: 200 }),
      ]);
      set({
        nodeInfo: syncNodeInfoStats(info, bots),
        bots,
        logs: logs.slice(-MAX_LOG_ENTRIES),
        initialLoading: false,
        loadError: null,
        authRequired: false,
        authError: null,
      });
    } catch (err) {
      if (err instanceof NodeApiError && (err.status === 401 || err.code === "UNAUTHORIZED")) {
        set({
          initialLoading: false,
          authRequired: true,
          authError: err.message,
        });
        return;
      }
      set({
        initialLoading: false,
        loadError: formatErrorMessage(err, "无法连接本机 hub-node 服务（127.0.0.1:9910）"),
      });
    }
  },

  refreshNodeInfo: async () => {
    try {
      const info = await fetchNodeInfo();
      set((state) => ({
        nodeInfo: syncNodeInfoStats(info, state.bots),
        loadError: null,
      }));
    } catch {
      // Non-fatal background refresh failure
    }
  },

  refreshBots: async () => {
    try {
      const bots = await fetchBots();
      set((state) => ({
        bots,
        nodeInfo: syncNodeInfoStats(state.nodeInfo, bots),
      }));
    } catch {
      // Non-fatal background refresh failure
    }
  },

  refreshLogs: async () => {
    try {
      const entries = await fetchNodeLogs({ limit: 300 });
      set({ logs: entries.slice(-MAX_LOG_ENTRIES) });
    } catch (err) {
      get().showToast(formatErrorMessage(err, "拉取日志失败"), "err");
    }
  },

  clearLocalLogs: () => {
    set({ logs: [] });
  },

  connectNodeStream: () => {
    if (activeNodeHandle) {
      activeNodeHandle.close();
      activeNodeHandle = null;
    }

    const handle = nodeWs.subscribeNode({
      onEvent: (event) => {
        get().applyNodeEvent(event);
      },
      onConnectionChange: (wsState) => {
        set({ wsState });
      },
      onReconnect: () => {
        void get().refreshNodeInfo();
        void get().refreshBots();
        void get().refreshLogs();
      },
      onAuthError: () => {
        set({ authRequired: true });
      },
    });
    activeNodeHandle = handle;

    return () => {
      if (activeNodeHandle === handle) {
        activeNodeHandle = null;
      }
      handle.close();
    };
  },

  openBotChat: (botId) => {
    set({ activeView: "bots", selectedBotId: botId });

    // Load history immediately (non-blocking)
    void get().loadBotMessages(botId);

    // Zero-disconnect bot switch over the single shared /ws connection
    if (activeBotSubId === botId && activeBotHandle) {
      return;
    }

    const prevHandle = activeBotHandle;
    const nextHandle = nodeWs.subscribeBot(botId, {
      onEvent: (event) => {
        get().applyBotEvent(botId, event);
      },
      onConnectionChange: (connState) => {
        set((state) => ({
          botWsStateByBot: {
            ...state.botWsStateByBot,
            [botId]: connState,
          },
        }));
      },
      onReconnect: () => {
        void get().loadBotMessages(botId, true);
      },
      onAuthError: () => {
        set({ authRequired: true });
      },
    });
    activeBotHandle = nextHandle;
    activeBotSubId = botId;
    prevHandle?.close();
  },

  closeBotChat: () => {
    disconnectBotHandle();
    set({ selectedBotId: null });
  },

  loadBotMessages: async (botId, silent = false) => {
    const seq = (messagesFetchSeqByBot.get(botId) ?? 0) + 1;
    messagesFetchSeqByBot.set(botId, seq);

    if (!silent) {
      set((state) => ({
        messagesLoadingByBot: { ...state.messagesLoadingByBot, [botId]: true },
      }));
    }

    try {
      const result = await fetchBotMessages(botId, 100);
      if (messagesFetchSeqByBot.get(botId) !== seq) {
        return;
      }
      set((state) => ({
        messagesByBot: {
          ...state.messagesByBot,
          [botId]: result.messages,
        },
        messagesLoadingByBot: {
          ...state.messagesLoadingByBot,
          [botId]: false,
        },
      }));
    } catch (err) {
      if (messagesFetchSeqByBot.get(botId) !== seq) {
        return;
      }
      set((state) => ({
        messagesLoadingByBot: {
          ...state.messagesLoadingByBot,
          [botId]: false,
        },
      }));
      if (!silent) {
        get().showToast(formatErrorMessage(err, "加载对话记录失败"), "err");
      }
    }
  },

  applyNodeEvent: (event) => {
    if (event.type === "log_entry" && event.log) {
      const incoming = event.log;
      set((state) => ({
        logs: appendLogDedup(state.logs, incoming),
      }));
      return;
    }

    if (event.type === "bot_updated") {
      if (event.bot) {
        const updatedBot = event.bot;
        set((state) => {
          const nextBots = upsertBotInList(state.bots, updatedBot);
          return {
            bots: nextBots,
            nodeInfo: syncNodeInfoStats(state.nodeInfo, nextBots),
          };
        });
      } else {
        void get().refreshBots();
      }
      return;
    }

    if (event.type === "node_updated") {
      void get().refreshNodeInfo();
      if (event.botId) {
        void get().refreshBots();
      }
    }
  },

  applyBotEvent: (botId, event) => {
    if (event.type === "connected") {
      set((state) => {
        const nextStatus =
          event.status === "stopped" ||
          event.status === "starting" ||
          event.status === "running" ||
          event.status === "error"
            ? event.status
            : undefined;
        const nextBots = state.bots.map((item) => {
          if (item.bot.id !== botId) return item;
          return {
            ...item,
            runtime: {
              ...item.runtime,
              ...(nextStatus ? { status: nextStatus } : {}),
              ...(typeof event.activeTurns === "number"
                ? { activeTurns: event.activeTurns }
                : {}),
            },
          };
        });
        const existingStream = state.streamByBot[botId] ?? createEmptyStreamState();
        const shouldMarkStreaming =
          typeof event.activeTurns === "number" && event.activeTurns > 0;
        return {
          bots: nextBots,
          nodeInfo: syncNodeInfoStats(state.nodeInfo, nextBots),
          streamByBot: shouldMarkStreaming
            ? {
                ...state.streamByBot,
                [botId]: {
                  ...existingStream,
                  isStreaming: true,
                  startedAt: existingStream.startedAt ?? Date.now(),
                },
              }
            : state.streamByBot,
        };
      });
      return;
    }

    if (event.type === "turn_start") {
      set((state) => ({
        streamByBot: {
          ...state.streamByBot,
          [botId]: {
            isStreaming: true,
            turnId: event.turnId,
            text: "",
            reasoning: "",
            tools: [],
            error: null,
            stopping: false,
            startedAt: Date.now(),
          },
        },
      }));
      return;
    }

    if (event.type === "delta") {
      const chunk = event.text ?? "";
      set((state) => {
        const current = state.streamByBot[botId] ?? createEmptyStreamState();
        return {
          streamByBot: {
            ...state.streamByBot,
            [botId]: {
              ...current,
              isStreaming: true,
              turnId: event.turnId ?? current.turnId,
              text: current.text + chunk,
              error: null,
              startedAt: current.startedAt ?? Date.now(),
            },
          },
        };
      });
      return;
    }

    if (event.type === "reasoning_delta") {
      const chunk = event.text ?? "";
      set((state) => {
        const current = state.streamByBot[botId] ?? createEmptyStreamState();
        return {
          streamByBot: {
            ...state.streamByBot,
            [botId]: {
              ...current,
              isStreaming: true,
              turnId: event.turnId ?? current.turnId,
              reasoning: current.reasoning + chunk,
              error: null,
              startedAt: current.startedAt ?? Date.now(),
            },
          },
        };
      });
      return;
    }

    if (event.type === "tool_start") {
      const toolId = event.toolId || `tool-${Date.now()}`;
      const toolName = event.toolName || "tool";
      set((state) => {
        const current = state.streamByBot[botId] ?? createEmptyStreamState();
        const existingIdx = current.tools.findIndex((t) => t.id === toolId);
        const nextTools: NodeChatToolCall[] =
          existingIdx === -1
            ? [...current.tools, { id: toolId, name: toolName, status: "running" }]
            : current.tools.map((t, i) =>
                i === existingIdx ? { ...t, name: toolName, status: "running" } : t,
              );
        return {
          streamByBot: {
            ...state.streamByBot,
            [botId]: {
              ...current,
              isStreaming: true,
              turnId: event.turnId ?? current.turnId,
              tools: nextTools,
              startedAt: current.startedAt ?? Date.now(),
            },
          },
        };
      });
      return;
    }

    if (event.type === "tool_end") {
      const targetId = event.toolId;
      const targetName = event.toolName;
      const nextStatus: NodeChatToolCall["status"] =
        event.ok === false ? "error" : "done";
      set((state) => {
        const current = state.streamByBot[botId] ?? createEmptyStreamState();
        let matched = false;
        const nextTools = current.tools.map((tool) => {
          if (
            !matched &&
            ((targetId && tool.id === targetId) ||
              (!targetId && targetName && tool.name === targetName && tool.status === "running"))
          ) {
            matched = true;
            return { ...tool, status: nextStatus };
          }
          return tool;
        });
        if (!matched && (targetId || targetName)) {
          nextTools.push({
            id: targetId || `tool-${Date.now()}`,
            name: targetName || "tool",
            status: nextStatus,
          });
        }
        return {
          streamByBot: {
            ...state.streamByBot,
            [botId]: {
              ...current,
              tools: nextTools,
            },
          },
        };
      });
      return;
    }

    if (event.type === "turn_end") {
      set((state) => {
        const current = state.streamByBot[botId] ?? createEmptyStreamState();
        const finalText = current.text || event.text || "";
        const finalReasoning = current.reasoning || undefined;
        const finalTools = current.tools.length > 0 ? current.tools : undefined;
        const existingMsgs = state.messagesByBot[botId] ?? [];

        const resolvedStatus: "done" | "interrupted" | "error" =
          event.status === "interrupted"
            ? "interrupted"
            : event.status === "error" || event.ok === false
              ? current.stopping
                ? "interrupted"
                : "error"
              : "done";

        let nextMsgs = existingMsgs;
        if (finalText || finalReasoning || finalTools) {
          const msgId = event.turnId
            ? `turn-${event.turnId}`
            : `opt-bot-${Date.now()}`;
          const finalMsg: NodeChatMessage = {
            id: msgId,
            botId,
            role: "bot",
            text: finalText,
            ...(finalReasoning ? { reasoning: finalReasoning } : {}),
            ...(finalTools ? { tools: finalTools } : {}),
            status: resolvedStatus,
            ts: event.ts ?? new Date().toISOString(),
          };
          if (!existingMsgs.some((m) => m.id === msgId)) {
            nextMsgs = [...existingMsgs, finalMsg];
          }
        }

        const preservedError =
          resolvedStatus === "error"
            ? event.message ?? current.error
            : null;

        return {
          messagesByBot: {
            ...state.messagesByBot,
            [botId]: nextMsgs,
          },
          streamByBot: {
            ...state.streamByBot,
            [botId]: {
              ...createEmptyStreamState(),
              error: preservedError,
            },
          },
        };
      });
      void get().loadBotMessages(botId, true);
      return;
    }

    if (event.type === "error") {
      set((state) => {
        const current = state.streamByBot[botId] ?? createEmptyStreamState();
        return {
          streamByBot: {
            ...state.streamByBot,
            [botId]: {
              ...current,
              isStreaming: false,
              stopping: false,
              error: event.message || "Bot 执行异常",
            },
          },
        };
      });
    }
  },

  createBotAction: async (payload) => {
    const created = await createBot(payload);
    set((state) => {
      const nextBots = upsertBotInList(state.bots, created);
      return {
        bots: nextBots,
        nodeInfo: syncNodeInfoStats(state.nodeInfo, nextBots),
      };
    });
    get().showToast(`已创建 Bot「${created.bot.name}」`, "ok");
    return created;
  },

  updateBotAction: async (botId, payload) => {
    const updated = await updateBot(botId, payload);
    set((state) => {
      const nextBots = upsertBotInList(state.bots, updated);
      return {
        bots: nextBots,
        nodeInfo: syncNodeInfoStats(state.nodeInfo, nextBots),
      };
    });
    get().showToast(`已更新 Bot「${updated.bot.name}」`, "ok");
    return updated;
  },

  deleteBotAction: async (botId) => {
    const targetName =
      get().bots.find((item) => item.bot.id === botId)?.bot.name ?? botId;
    set((state) => ({
      busyBotIds: { ...state.busyBotIds, [botId]: true },
    }));
    try {
      await deleteBot(botId);
      if (get().selectedBotId === botId) {
        disconnectBotHandle();
      }
      set((state) => {
        const nextBots = state.bots.filter((item) => item.bot.id !== botId);
        const nextBusy = { ...state.busyBotIds };
        delete nextBusy[botId];
        const nextMsgs = { ...state.messagesByBot };
        delete nextMsgs[botId];
        const nextStream = { ...state.streamByBot };
        delete nextStream[botId];
        return {
          bots: nextBots,
          nodeInfo: syncNodeInfoStats(state.nodeInfo, nextBots),
          selectedBotId: state.selectedBotId === botId ? null : state.selectedBotId,
          busyBotIds: nextBusy,
          messagesByBot: nextMsgs,
          streamByBot: nextStream,
        };
      });
      get().showToast(`已删除 Bot「${targetName}」`, "ok");
    } catch (err) {
      set((state) => {
        const nextBusy = { ...state.busyBotIds };
        delete nextBusy[botId];
        return { busyBotIds: nextBusy };
      });
      get().showToast(formatErrorMessage(err, "删除 Bot 失败"), "err");
      throw err;
    }
  },

  startBotAction: async (botId) => {
    set((state) => ({
      busyBotIds: { ...state.busyBotIds, [botId]: true },
    }));
    try {
      const updated = await startBot(botId);
      set((state) => {
        const nextBots = upsertBotInList(state.bots, updated);
        const nextBusy = { ...state.busyBotIds };
        delete nextBusy[botId];
        return {
          bots: nextBots,
          nodeInfo: syncNodeInfoStats(state.nodeInfo, nextBots),
          busyBotIds: nextBusy,
        };
      });
      get().showToast(`已启动「${updated.bot.name}」`, "ok");
    } catch (err) {
      set((state) => {
        const nextBusy = { ...state.busyBotIds };
        delete nextBusy[botId];
        return { busyBotIds: nextBusy };
      });
      get().showToast(formatErrorMessage(err, "启动 Bot 失败"), "err");
    }
  },

  stopBotAction: async (botId) => {
    set((state) => ({
      busyBotIds: { ...state.busyBotIds, [botId]: true },
    }));
    try {
      const updated = await stopBot(botId);
      set((state) => {
        const nextBots = upsertBotInList(state.bots, updated);
        const nextBusy = { ...state.busyBotIds };
        delete nextBusy[botId];
        return {
          bots: nextBots,
          nodeInfo: syncNodeInfoStats(state.nodeInfo, nextBots),
          busyBotIds: nextBusy,
        };
      });
      get().showToast(`已停止「${updated.bot.name}」`, "info");
    } catch (err) {
      set((state) => {
        const nextBusy = { ...state.busyBotIds };
        delete nextBusy[botId];
        return { busyBotIds: nextBusy };
      });
      get().showToast(formatErrorMessage(err, "停止 Bot 失败"), "err");
    }
  },

  restartBotAction: async (botId) => {
    set((state) => ({
      busyBotIds: { ...state.busyBotIds, [botId]: true },
    }));
    try {
      const updated = await restartBot(botId);
      set((state) => {
        const nextBots = upsertBotInList(state.bots, updated);
        const nextBusy = { ...state.busyBotIds };
        delete nextBusy[botId];
        return {
          bots: nextBots,
          nodeInfo: syncNodeInfoStats(state.nodeInfo, nextBots),
          busyBotIds: nextBusy,
        };
      });
      get().showToast(`已重启「${updated.bot.name}」`, "ok");
    } catch (err) {
      set((state) => {
        const nextBusy = { ...state.busyBotIds };
        delete nextBusy[botId];
        return { busyBotIds: nextBusy };
      });
      get().showToast(formatErrorMessage(err, "重启 Bot 失败"), "err");
    }
  },

  sendPromptAction: async (botId, rawText) => {
    const text = rawText.trim();
    if (!text) return false;

    const optimisticMsg: NodeChatMessage = {
      id: `opt-user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      botId,
      role: "user",
      text,
      ts: new Date().toISOString(),
    };

    set((state) => ({
      messagesByBot: {
        ...state.messagesByBot,
        [botId]: [...(state.messagesByBot[botId] ?? []), optimisticMsg],
      },
      streamByBot: {
        ...state.streamByBot,
        [botId]: {
          ...createEmptyStreamState(),
          isStreaming: true,
          startedAt: Date.now(),
        },
      },
    }));

    const sentOverWs =
      activeBotSubId === botId && activeBotHandle
        ? activeBotHandle.send(text)
        : false;

    if (sentOverWs) {
      return true;
    }

    try {
      await sendBotPromptRest(botId, text);
      return true;
    } catch (err) {
      const message = formatErrorMessage(err, "发送消息失败");
      set((state) => ({
        streamByBot: {
          ...state.streamByBot,
          [botId]: {
            ...createEmptyStreamState(),
            error: message,
          },
        },
      }));
      get().showToast(message, "err");
      return false;
    }
  },

  interruptBotAction: async (botId) => {
    set((state) => {
      const current = state.streamByBot[botId] ?? createEmptyStreamState();
      return {
        streamByBot: {
          ...state.streamByBot,
          [botId]: {
            ...current,
            stopping: true,
          },
        },
      };
    });

    const sentOverWs =
      activeBotSubId === botId && activeBotHandle
        ? activeBotHandle.interrupt()
        : false;

    if (sentOverWs) {
      return;
    }

    try {
      await interruptBotRest(botId);
    } catch (err) {
      get().showToast(formatErrorMessage(err, "中断请求失败"), "err");
    }
  },

  saveNodeConfigAction: async (payload) => {
    const updated = await updateNodeConfig(payload);
    set((state) => ({
      nodeInfo: syncNodeInfoStats(updated, state.bots),
    }));
    get().showToast("节点配置已保存并生效", "ok");
    return updated;
  },

  reconnectUplinkAction: async () => {
    try {
      const result = await reconnectHubUplink();
      set((state) =>
        state.nodeInfo
          ? {
              nodeInfo: {
                ...state.nodeInfo,
                hubUplink: {
                  ...state.nodeInfo.hubUplink,
                  status: result.status,
                },
              },
            }
          : state,
      );
      get().showToast("已触发中心 Hub 上行重连", "info");
    } catch (err) {
      get().showToast(formatErrorMessage(err, "触发重连失败"), "err");
    }
  },

  reset: () => {
    disconnectBotHandle();
    if (activeNodeHandle) {
      activeNodeHandle.close();
      activeNodeHandle = null;
    }
    if (toastTimer !== null) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    messagesFetchSeqByBot.clear();
    set({
      activeView: "bots",
      selectedBotId: null,
      nodeInfo: null,
      bots: [],
      logs: [],
      messagesByBot: {},
      messagesLoadingByBot: {},
      streamByBot: {},
      busyBotIds: {},
      initialLoading: true,
      loadError: null,
      wsState: "idle",
      botWsStateByBot: {},
      authRequired: false,
      authError: null,
      toast: null,
    });
  },
}));
