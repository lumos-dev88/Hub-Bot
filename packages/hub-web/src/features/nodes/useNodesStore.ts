/**
 * Hub-Bot Web — Edge Nodes & Cross-Device Remote Bot Store (HUB-25)
 *
 * Manages:
 *   - Edge nodes list (`nodes`), online count, pairing & revocation
 *   - Remote Bot CRUD & lifecycle (start / stop / restart / delete)
 *   - Remote Node logs viewer state
 *   - Single-WS multiplexed streaming chat (`sub_node_bot`) with zero-disconnect remote Bot switching
 */

import { create } from "zustand";
import type { ServerBotView } from "@/features/bots/api";
import { useBotsStore } from "@/features/bots/useBotsStore";
import {
  apiAdoptRemoteBot,
  apiCleanupGitWorktree,
  apiCreateInternalGitRepo,
  apiCreateRemoteBot,
  apiDeleteRemoteBot,
  apiFetchEdgeNodes,
  apiFetchInternalGitRepos,
  apiFetchRemoteBotMessages,
  apiFetchRemoteNodeLogs,
  apiInterruptRemoteBot,
  apiListGitWorktrees,
  apiPairEdgeNode,
  apiPushRemoteBotGitBranch,
  apiRestartRemoteBot,
  apiRevokeEdgeNode,
  apiSendRemoteBotPrompt,
  apiStartRemoteBot,
  apiStopRemoteBot,
  apiSyncRemoteBotGit,
  apiUpdateRemoteBot,
  connectRemoteNodeBotWs,
  type AdoptRemoteBotInput,
  type CleanupGitWorktreeResult,
  type CreateInternalGitRepoInput,
  type CreateRemoteBotInput,
  type EdgeNodeView,
  type FetchRemoteLogsParams,
  type GitWorktreeView,
  type HubWsNodeBotSubscriptionHandle,
  type InternalGitRepoInfo,
  type NodeBotStreamEvent,
  type NodeBotView,
  type NodeChatMessage,
  type NodeChatToolItem,
  type NodeLogEntry,
  type PairEdgeNodeResult,
  type RemoteGitPushInput,
  type RemoteGitPushResult,
  type RemoteGitSyncInput,
  type RemoteGitSyncResult,
  type UpdateRemoteBotInput,
} from "./api";

export type RemoteConnectionState =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "closed";

export interface RemoteBotStreamState {
  isStreaming: boolean;
  stopping: boolean;
  turnId?: string;
  text: string;
  reasoning: string;
  tools: NodeChatToolItem[];
  error?: string;
}

export interface RemoteBotTarget {
  nodeId: string;
  botId: string;
}

export function remoteBotKey(nodeId: string, botId: string): string {
  return `${nodeId}::${botId}`;
}

export const EMPTY_REMOTE_MESSAGES: NodeChatMessage[] = [];
export const EMPTY_NODE_LOGS: NodeLogEntry[] = [];
export const EMPTY_INTERNAL_GIT_REPOS: InternalGitRepoInfo[] = [];
export const EMPTY_GIT_WORKTREES: GitWorktreeView[] = [];

export const EMPTY_REMOTE_STREAM: RemoteBotStreamState = {
  isStreaming: false,
  stopping: false,
  text: "",
  reasoning: "",
  tools: [],
};

export interface NodesStoreState {
  nodes: EdgeNodeView[];
  expectedEdgeVersion: string | null;
  loadingNodes: boolean;
  selectedNodeId: string | null;
  activeRemoteBot: RemoteBotTarget | null;
  connectionState: RemoteConnectionState;
  messagesByKey: Record<string, NodeChatMessage[]>;
  loadingMessagesByKey: Record<string, boolean>;
  streamByKey: Record<string, RemoteBotStreamState>;
  chatDraftByKey: Record<string, string>;
  draftFocusSeq: number;
  logsByNode: Record<string, NodeLogEntry[]>;
  loadingLogsByNode: Record<string, boolean>;
  gitReposByWorkspace: Record<string, InternalGitRepoInfo[]>;
  loadingGitRepos: boolean;
  worktreesByWorkspace: Record<string, GitWorktreeView[]>;
  loadingWorktrees: boolean;
  lastError: string | null;
}

export interface NodesStore extends NodesStoreState {
  refreshNodes: () => Promise<EdgeNodeView[]>;
  selectNode: (nodeId: string | null) => void;
  pairNode: (label?: string) => Promise<PairEdgeNodeResult>;
  revokeNode: (nodeKey: string) => Promise<void>;

  createRemoteBot: (nodeKey: string, input: CreateRemoteBotInput) => Promise<NodeBotView>;
  updateRemoteBot: (
    nodeKey: string,
    botId: string,
    patch: UpdateRemoteBotInput,
  ) => Promise<NodeBotView>;
  deleteRemoteBot: (nodeKey: string, botId: string) => Promise<void>;
  startRemoteBot: (nodeKey: string, botId: string) => Promise<NodeBotView>;
  stopRemoteBot: (nodeKey: string, botId: string) => Promise<NodeBotView>;
  restartRemoteBot: (nodeKey: string, botId: string) => Promise<NodeBotView>;
  adoptRemoteBot: (
    nodeKey: string,
    remoteBotId: string,
    input: AdoptRemoteBotInput,
  ) => Promise<ServerBotView>;

  fetchNodeLogs: (nodeKey: string, params?: FetchRemoteLogsParams) => Promise<NodeLogEntry[]>;

  refreshInternalGitRepos: (workspaceId: string) => Promise<InternalGitRepoInfo[]>;
  createInternalGitRepo: (input: CreateInternalGitRepoInput) => Promise<InternalGitRepoInfo>;
  refreshGitWorktrees: (workspaceId: string) => Promise<GitWorktreeView[]>;
  cleanupGitWorktree: (
    workspaceId: string,
    taskId: string,
    force?: boolean,
  ) => Promise<CleanupGitWorktreeResult>;
  syncRemoteBotGit: (
    nodeKey: string,
    botId: string,
    input: RemoteGitSyncInput,
  ) => Promise<RemoteGitSyncResult>;
  pushRemoteBotGitBranch: (
    nodeKey: string,
    botId: string,
    input: RemoteGitPushInput,
  ) => Promise<RemoteGitPushResult>;

  openRemoteBotChat: (nodeId: string, botId: string) => void;
  openRemoteBotChatWithDraft: (nodeId: string, botId: string, draftText: string) => void;
  setRemoteChatDraft: (nodeId: string, botId: string, text: string) => void;
  closeRemoteBotChat: () => void;
  fetchRemoteMessages: (nodeId: string, botId: string, limit?: number) => Promise<void>;
  connectRemoteBot: (nodeId: string, botId: string) => () => void;
  sendRemotePrompt: (nodeId: string, botId: string, text: string) => Promise<void>;
  interruptRemoteBot: (nodeId: string, botId: string) => Promise<void>;
  applyRemoteStreamEvent: (nodeId: string, botId: string, event: NodeBotStreamEvent) => void;
  clearError: () => void;
  reset: () => void;
}

const INITIAL_STATE: NodesStoreState = {
  nodes: [],
  expectedEdgeVersion: null,
  loadingNodes: false,
  selectedNodeId: null,
  activeRemoteBot: null,
  connectionState: "idle",
  messagesByKey: {},
  loadingMessagesByKey: {},
  streamByKey: {},
  chatDraftByKey: {},
  draftFocusSeq: 0,
  logsByNode: {},
  loadingLogsByNode: {},
  gitReposByWorkspace: {},
  loadingGitRepos: false,
  worktreesByWorkspace: {},
  loadingWorktrees: false,
  lastError: null,
};

interface ActiveRemoteWsSlot {
  nodeId: string;
  botId: string;
  handle: HubWsNodeBotSubscriptionHandle;
  cleanup: () => void;
}

let activeRemoteWs: ActiveRemoteWsSlot | null = null;
let nodesRefreshGen = 0;
let nextDraftSeq = 0;
const messagesFetchGen = new Map<string, number>();

function upsertBotInNodes(
  nodes: EdgeNodeView[],
  nodeKey: string,
  botView: NodeBotView,
): EdgeNodeView[] {
  return nodes.map((node) => {
    if (node.id !== nodeKey && node.pairingId !== nodeKey && node.nodeId !== nodeKey) {
      return node;
    }
    const exists = node.bots.some((b) => b.bot.id === botView.bot.id);
    const nextBots = exists
      ? node.bots.map((b) => (b.bot.id === botView.bot.id ? botView : b))
      : [...node.bots, botView];
    return { ...node, bots: nextBots };
  });
}

function removeBotInNodes(
  nodes: EdgeNodeView[],
  nodeKey: string,
  botId: string,
): EdgeNodeView[] {
  return nodes.map((node) => {
    if (node.id !== nodeKey && node.pairingId !== nodeKey && node.nodeId !== nodeKey) {
      return node;
    }
    return { ...node, bots: node.bots.filter((b) => b.bot.id !== botId) };
  });
}

export function reduceRemoteStreamEvent(
  prev: RemoteBotStreamState,
  event: NodeBotStreamEvent,
): { nextStream: RemoteBotStreamState; finalizedMessage?: NodeChatMessage } {
  switch (event.type) {
    case "connected":
      return { nextStream: prev };

    case "turn_start":
      return {
        nextStream: {
          isStreaming: true,
          stopping: false,
          turnId: event.turnId,
          text: "",
          reasoning: "",
          tools: [],
          error: undefined,
        },
      };

    case "reasoning_delta":
      return {
        nextStream: {
          ...prev,
          isStreaming: true,
          reasoning: prev.reasoning + (event.text ?? ""),
        },
      };

    case "delta":
      return {
        nextStream: {
          ...prev,
          isStreaming: true,
          text: prev.text + (event.text ?? ""),
        },
      };

    case "tool_start": {
      const toolId = event.toolId || `tool-${prev.tools.length + 1}`;
      const toolName = event.toolName || "tool";
      const exists = prev.tools.some((t) => t.id === toolId);
      const nextTools: NodeChatToolItem[] = exists
        ? prev.tools.map((t) =>
            t.id === toolId ? { ...t, name: toolName, status: "running" } : t,
          )
        : [...prev.tools, { id: toolId, name: toolName, status: "running" }];
      return {
        nextStream: {
          ...prev,
          isStreaming: true,
          tools: nextTools,
        },
      };
    }

    case "tool_end": {
      const toolId = event.toolId;
      const nextStatus: NodeChatToolItem["status"] = event.ok === false ? "error" : "done";
      const nextTools: NodeChatToolItem[] = prev.tools.map((t) =>
        toolId && t.id === toolId
          ? { ...t, status: nextStatus }
          : !toolId && t.name === event.toolName && t.status === "running"
            ? { ...t, status: nextStatus }
            : t,
      );
      return {
        nextStream: {
          ...prev,
          tools: nextTools,
        },
      };
    }

    case "turn_end": {
      const resolvedStatus: "done" | "interrupted" | "error" =
        event.status === "interrupted"
          ? "interrupted"
          : event.status === "error" || event.ok === false
            ? prev.stopping
              ? "interrupted"
              : "error"
            : prev.stopping
              ? "interrupted"
              : "done";
      const finalText = prev.text || event.text || "";
      const hasContent =
        finalText.trim().length > 0 ||
        prev.reasoning.trim().length > 0 ||
        prev.tools.length > 0;
      const finalizedMessage: NodeChatMessage | undefined = hasContent
        ? {
            id: event.turnId ? `turn-${event.turnId}` : `turn-${Date.now()}`,
            botId: "",
            role: "bot",
            text: finalText,
            ...(prev.reasoning ? { reasoning: prev.reasoning } : {}),
            ...(prev.tools.length > 0 ? { tools: prev.tools } : {}),
            status: resolvedStatus,
            ts: event.ts ?? new Date().toISOString(),
          }
        : undefined;
      return {
        nextStream: {
          ...EMPTY_REMOTE_STREAM,
          error: resolvedStatus === "error" ? (event.message ?? prev.error) : undefined,
        },
        finalizedMessage,
      };
    }

    case "error":
      return {
        nextStream: {
          ...prev,
          isStreaming: false,
          stopping: false,
          error: event.message || "远程 Bot 执行出错",
        },
      };

    default:
      return { nextStream: prev };
  }
}

export const useNodesStore = create<NodesStore>((set, get) => ({
  ...INITIAL_STATE,

  refreshNodes: async () => {
    const gen = ++nodesRefreshGen;
    set({ loadingNodes: true });
    try {
      const res = await apiFetchEdgeNodes();
      if (nodesRefreshGen !== gen) return get().nodes;
      const nodes = res.nodes ?? [];
      const expectedEdgeVersion = res.expectedEdgeVersion ?? null;
      set((state) => {
        const selectedStillExists =
          state.selectedNodeId && nodes.some((n) => n.id === state.selectedNodeId);
        const activeTarget = state.activeRemoteBot;
        const activeStillValid =
          activeTarget &&
          nodes.some(
            (n) =>
              n.id === activeTarget.nodeId &&
              n.bots.some((b) => b.bot.id === activeTarget.botId),
          );
        return {
          nodes,
          expectedEdgeVersion,
          loadingNodes: false,
          selectedNodeId: selectedStillExists ? state.selectedNodeId : (nodes[0]?.id ?? null),
          activeRemoteBot: activeStillValid ? activeTarget : state.activeRemoteBot,
        };
      });
      return nodes;
    } catch (err) {
      if (nodesRefreshGen !== gen) return get().nodes;
      set({
        loadingNodes: false,
        lastError: err instanceof Error ? err.message : String(err),
      });
      return get().nodes;
    }
  },

  selectNode: (nodeId) => set({ selectedNodeId: nodeId }),

  pairNode: async (label) => {
    const result = await apiPairEdgeNode(label ? { label } : undefined);
    set((state) => {
      const exists = state.nodes.some((n) => n.id === result.node.id);
      return {
        nodes: exists
          ? state.nodes.map((n) => (n.id === result.node.id ? result.node : n))
          : [result.node, ...state.nodes],
        selectedNodeId: result.node.id,
        lastError: null,
      };
    });
    void get().refreshNodes();
    return result;
  },

  revokeNode: async (nodeKey) => {
    await apiRevokeEdgeNode(nodeKey);
    if (
      activeRemoteWs &&
      (activeRemoteWs.nodeId === nodeKey ||
        get().nodes.some(
          (n) =>
            (n.id === nodeKey || n.pairingId === nodeKey || n.nodeId === nodeKey) &&
            n.id === activeRemoteWs?.nodeId,
        ))
    ) {
      activeRemoteWs.cleanup();
    }
    set((state) => {
      const remaining = state.nodes.filter(
        (n) => n.id !== nodeKey && n.pairingId !== nodeKey && n.nodeId !== nodeKey,
      );
      const activeGone =
        state.activeRemoteBot &&
        !remaining.some((n) => n.id === state.activeRemoteBot?.nodeId);
      return {
        nodes: remaining,
        selectedNodeId:
          state.selectedNodeId && remaining.some((n) => n.id === state.selectedNodeId)
            ? state.selectedNodeId
            : (remaining[0]?.id ?? null),
        activeRemoteBot: activeGone ? null : state.activeRemoteBot,
        lastError: null,
      };
    });
    void get().refreshNodes();
  },

  createRemoteBot: async (nodeKey, input) => {
    const created = await apiCreateRemoteBot(nodeKey, input);
    set((state) => ({
      nodes: upsertBotInNodes(state.nodes, nodeKey, created),
      lastError: null,
    }));
    void get().refreshNodes();
    return created;
  },

  updateRemoteBot: async (nodeKey, botId, patch) => {
    const updated = await apiUpdateRemoteBot(nodeKey, botId, patch);
    set((state) => ({
      nodes: upsertBotInNodes(state.nodes, nodeKey, updated),
      lastError: null,
    }));
    void get().refreshNodes();
    return updated;
  },

  deleteRemoteBot: async (nodeKey, botId) => {
    await apiDeleteRemoteBot(nodeKey, botId);
    if (
      activeRemoteWs &&
      activeRemoteWs.nodeId === nodeKey &&
      activeRemoteWs.botId === botId
    ) {
      activeRemoteWs.cleanup();
    }
    set((state) => ({
      nodes: removeBotInNodes(state.nodes, nodeKey, botId),
      activeRemoteBot:
        state.activeRemoteBot?.nodeId === nodeKey &&
        state.activeRemoteBot?.botId === botId
          ? null
          : state.activeRemoteBot,
      lastError: null,
    }));
    void get().refreshNodes();
  },

  startRemoteBot: async (nodeKey, botId) => {
    const updated = await apiStartRemoteBot(nodeKey, botId);
    set((state) => ({
      nodes: upsertBotInNodes(state.nodes, nodeKey, updated),
      lastError: null,
    }));
    return updated;
  },

  stopRemoteBot: async (nodeKey, botId) => {
    const updated = await apiStopRemoteBot(nodeKey, botId);
    set((state) => ({
      nodes: upsertBotInNodes(state.nodes, nodeKey, updated),
      lastError: null,
    }));
    return updated;
  },

  restartRemoteBot: async (nodeKey, botId) => {
    const updated = await apiRestartRemoteBot(nodeKey, botId);
    set((state) => ({
      nodes: upsertBotInNodes(state.nodes, nodeKey, updated),
      lastError: null,
    }));
    return updated;
  },

  adoptRemoteBot: async (nodeKey, remoteBotId, input) => {
    const { bot } = await apiAdoptRemoteBot(nodeKey, remoteBotId, input);
    useBotsStore.getState().upsertServerView(bot);
    await Promise.all([
      get().refreshNodes(),
      useBotsStore.getState().refreshBots(),
    ]);
    return bot;
  },

  fetchNodeLogs: async (nodeKey, params) => {
    set((state) => ({
      loadingLogsByNode: { ...state.loadingLogsByNode, [nodeKey]: true },
    }));
    try {
      const res = await apiFetchRemoteNodeLogs(nodeKey, params);
      const entries = res.entries ?? [];
      set((state) => ({
        logsByNode: { ...state.logsByNode, [nodeKey]: entries },
        loadingLogsByNode: { ...state.loadingLogsByNode, [nodeKey]: false },
      }));
      return entries;
    } catch (err) {
      set((state) => ({
        loadingLogsByNode: { ...state.loadingLogsByNode, [nodeKey]: false },
        lastError: err instanceof Error ? err.message : String(err),
      }));
      return get().logsByNode[nodeKey] ?? [];
    }
  },

  openRemoteBotChat: (nodeId, botId) =>
    set({ selectedNodeId: nodeId, activeRemoteBot: { nodeId, botId } }),

  openRemoteBotChatWithDraft: (nodeId, botId, draftText) => {
    const key = remoteBotKey(nodeId, botId);
    nextDraftSeq += 1;
    set((state) => ({
      selectedNodeId: nodeId,
      activeRemoteBot: { nodeId, botId },
      chatDraftByKey: {
        ...state.chatDraftByKey,
        [key]: draftText,
      },
      draftFocusSeq: nextDraftSeq,
    }));
  },

  setRemoteChatDraft: (nodeId, botId, text) => {
    const key = remoteBotKey(nodeId, botId);
    set((state) => ({
      chatDraftByKey: {
        ...state.chatDraftByKey,
        [key]: text,
      },
    }));
  },

  refreshInternalGitRepos: async (workspaceId) => {
    const ws = workspaceId || "ws-default";
    set({ loadingGitRepos: true });
    try {
      const res = await apiFetchInternalGitRepos(ws);
      const repos = res.repos ?? [];
      set((state) => ({
        loadingGitRepos: false,
        gitReposByWorkspace: { ...state.gitReposByWorkspace, [ws]: repos },
      }));
      return repos;
    } catch (err) {
      set({
        loadingGitRepos: false,
        lastError: err instanceof Error ? err.message : String(err),
      });
      return get().gitReposByWorkspace[ws] ?? EMPTY_INTERNAL_GIT_REPOS;
    }
  },

  createInternalGitRepo: async (input) => {
    const ws = input.workspaceId || "ws-default";
    const { repo } = await apiCreateInternalGitRepo({ ...input, workspaceId: ws });
    set((state) => {
      const existing = state.gitReposByWorkspace[ws] ?? EMPTY_INTERNAL_GIT_REPOS;
      const next = [repo, ...existing.filter((r) => r.name !== repo.name)];
      return {
        gitReposByWorkspace: { ...state.gitReposByWorkspace, [ws]: next },
        lastError: null,
      };
    });
    return repo;
  },

  refreshGitWorktrees: async (workspaceId) => {
    const ws = workspaceId || "ws-default";
    set({ loadingWorktrees: true });
    try {
      const res = await apiListGitWorktrees(ws);
      const worktrees = res.worktrees ?? [];
      set((state) => ({
        loadingWorktrees: false,
        worktreesByWorkspace: { ...state.worktreesByWorkspace, [ws]: worktrees },
      }));
      return worktrees;
    } catch {
      set({ loadingWorktrees: false });
      return get().worktreesByWorkspace[ws] ?? EMPTY_GIT_WORKTREES;
    }
  },

  cleanupGitWorktree: async (workspaceId, taskId, force = false) => {
    const ws = workspaceId || "ws-default";
    const res = await apiCleanupGitWorktree(taskId, force);
    set((state) => {
      const prev = state.worktreesByWorkspace[ws] ?? EMPTY_GIT_WORKTREES;
      const next = prev.map((wt) =>
        wt.taskId === taskId
          ? { ...wt, status: "cleaned" as const, exists: false, dirtyCount: 0, aheadCount: 0 }
          : wt,
      );
      return {
        worktreesByWorkspace: { ...state.worktreesByWorkspace, [ws]: next },
      };
    });
    void get().refreshGitWorktrees(ws);
    return res;
  },

  syncRemoteBotGit: async (nodeKey, botId, input) => {
    const res = await apiSyncRemoteBotGit(nodeKey, botId, input);
    void get().refreshNodes();
    return res;
  },

  pushRemoteBotGitBranch: async (nodeKey, botId, input) => {
    const res = await apiPushRemoteBotGitBranch(nodeKey, botId, input);
    void get().refreshNodes();
    return res;
  },

  closeRemoteBotChat: () => {
    if (activeRemoteWs) {
      activeRemoteWs.cleanup();
    }
    set({ activeRemoteBot: null, connectionState: "idle" });
  },

  fetchRemoteMessages: async (nodeId, botId, limit = 100) => {
    const key = remoteBotKey(nodeId, botId);
    const gen = (messagesFetchGen.get(key) ?? 0) + 1;
    messagesFetchGen.set(key, gen);
    set((state) => ({
      loadingMessagesByKey: { ...state.loadingMessagesByKey, [key]: true },
    }));
    try {
      const res = await apiFetchRemoteBotMessages(nodeId, botId, limit);
      if (messagesFetchGen.get(key) !== gen) return;
      set((state) => ({
        messagesByKey: { ...state.messagesByKey, [key]: res.messages ?? [] },
        loadingMessagesByKey: { ...state.loadingMessagesByKey, [key]: false },
      }));
    } catch (err) {
      if (messagesFetchGen.get(key) !== gen) return;
      set((state) => ({
        loadingMessagesByKey: { ...state.loadingMessagesByKey, [key]: false },
        lastError: err instanceof Error ? err.message : String(err),
      }));
    }
  },

  connectRemoteBot: (nodeId, botId) => {
    if (activeRemoteWs) {
      const prevCleanup = activeRemoteWs.cleanup;
      activeRemoteWs = null;
      prevCleanup();
    }

    let disposed = false;
    void get().fetchRemoteMessages(nodeId, botId);

    const handle = connectRemoteNodeBotWs(nodeId, botId, {
      onConnectionChange: (connState) => {
        if (!disposed) {
          set({ connectionState: connState });
        }
      },
      onReconnect: () => {
        if (!disposed) {
          void get().fetchRemoteMessages(nodeId, botId);
          void get().refreshNodes();
        }
      },
      onEvent: (event) => {
        if (disposed) return;
        get().applyRemoteStreamEvent(nodeId, botId, event);
      },
    });

    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      handle.close();
      if (activeRemoteWs?.cleanup === cleanup) {
        activeRemoteWs = null;
        set({ connectionState: "closed" });
      }
    };

    activeRemoteWs = { nodeId, botId, handle, cleanup };
    return cleanup;
  },

  sendRemotePrompt: async (nodeId, botId, rawText) => {
    const text = rawText.trim();
    if (!text) return;
    const key = remoteBotKey(nodeId, botId);
    const optimistic: NodeChatMessage = {
      id: `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      botId,
      role: "user",
      text,
      status: "done",
      ts: new Date().toISOString(),
    };

    set((state) => ({
      messagesByKey: {
        ...state.messagesByKey,
        [key]: [...(state.messagesByKey[key] ?? []), optimistic],
      },
      streamByKey: {
        ...state.streamByKey,
        [key]: {
          ...EMPTY_REMOTE_STREAM,
          isStreaming: true,
        },
      },
      lastError: null,
    }));

    const sentOverWs =
      activeRemoteWs &&
      activeRemoteWs.nodeId === nodeId &&
      activeRemoteWs.botId === botId
        ? activeRemoteWs.handle.sendPrompt(text)
        : false;

    if (!sentOverWs) {
      try {
        await apiSendRemoteBotPrompt(nodeId, botId, text);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        set((state) => ({
          streamByKey: {
            ...state.streamByKey,
            [key]: {
              ...(state.streamByKey[key] ?? EMPTY_REMOTE_STREAM),
              isStreaming: false,
              error: message,
            },
          },
          lastError: message,
        }));
      }
    }
  },

  interruptRemoteBot: async (nodeId, botId) => {
    const key = remoteBotKey(nodeId, botId);
    set((state) => ({
      streamByKey: {
        ...state.streamByKey,
        [key]: {
          ...(state.streamByKey[key] ?? EMPTY_REMOTE_STREAM),
          stopping: true,
        },
      },
    }));

    const sentOverWs =
      activeRemoteWs &&
      activeRemoteWs.nodeId === nodeId &&
      activeRemoteWs.botId === botId
        ? activeRemoteWs.handle.interrupt()
        : false;

    if (!sentOverWs) {
      try {
        await apiInterruptRemoteBot(nodeId, botId);
      } catch (err) {
        set({ lastError: err instanceof Error ? err.message : String(err) });
      }
    }
  },

  applyRemoteStreamEvent: (nodeId, botId, event) => {
    const key = remoteBotKey(nodeId, botId);
    set((state) => {
      const prevStream = state.streamByKey[key] ?? EMPTY_REMOTE_STREAM;
      const { nextStream, finalizedMessage } = reduceRemoteStreamEvent(prevStream, event);
      const prevMessages = state.messagesByKey[key] ?? [];
      const nextMessages = finalizedMessage
        ? [...prevMessages, { ...finalizedMessage, botId }]
        : prevMessages;
      return {
        streamByKey: { ...state.streamByKey, [key]: nextStream },
        messagesByKey: finalizedMessage
          ? { ...state.messagesByKey, [key]: nextMessages }
          : state.messagesByKey,
      };
    });

    if (event.type === "turn_end") {
      // Sync authoritative persisted transcript from remote node after turn finishes
      void get().fetchRemoteMessages(nodeId, botId);
    }
  },

  clearError: () => set({ lastError: null }),

  reset: () => {
    if (activeRemoteWs) {
      const prevCleanup = activeRemoteWs.cleanup;
      activeRemoteWs = null;
      prevCleanup();
    }
    nodesRefreshGen = 0;
    nextDraftSeq = 0;
    messagesFetchGen.clear();
    set({ ...INITIAL_STATE });
  },
}));
