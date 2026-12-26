/**
 * Hub-Bot Web — Edge Nodes & Cross-Device Remote Bot Store (HUB-25 + HUB-40)
 *
 * Manages:
 *   - Edge nodes list (`nodes`), expectedEdgeVersion, pairing & revocation
 *   - Remote Bot CRUD, lifecycle (start / stop / restart / delete) & center adoption
 *   - Remote Node logs viewer state
 *   - Workspace internal Git repos & isolated local worktrees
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
  apiFetchRemoteNodeLogs,
  apiListGitWorktrees,
  apiPairEdgeNode,
  apiPushRemoteBotGitBranch,
  apiRestartRemoteBot,
  apiRevokeEdgeNode,
  apiStartRemoteBot,
  apiStopRemoteBot,
  apiSyncRemoteBotGit,
  apiUpdateRemoteBot,
  type AdoptRemoteBotInput,
  type CleanupGitWorktreeResult,
  type CreateInternalGitRepoInput,
  type CreateRemoteBotInput,
  type EdgeNodeView,
  type FetchRemoteLogsParams,
  type GitWorktreeView,
  type InternalGitRepoInfo,
  type NodeBotView,
  type NodeLogEntry,
  type PairEdgeNodeResult,
  type RemoteGitPushInput,
  type RemoteGitPushResult,
  type RemoteGitSyncInput,
  type RemoteGitSyncResult,
  type UpdateRemoteBotInput,
} from "./api";

export const EMPTY_NODE_LOGS: NodeLogEntry[] = [];
export const EMPTY_INTERNAL_GIT_REPOS: InternalGitRepoInfo[] = [];
export const EMPTY_GIT_WORKTREES: GitWorktreeView[] = [];

export interface NodesStoreState {
  nodes: EdgeNodeView[];
  expectedEdgeVersion: string | null;
  loadingNodes: boolean;
  selectedNodeId: string | null;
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

  clearError: () => void;
  reset: () => void;
}

const INITIAL_STATE: NodesStoreState = {
  nodes: [],
  expectedEdgeVersion: null,
  loadingNodes: false,
  selectedNodeId: null,
  logsByNode: {},
  loadingLogsByNode: {},
  gitReposByWorkspace: {},
  loadingGitRepos: false,
  worktreesByWorkspace: {},
  loadingWorktrees: false,
  lastError: null,
};

let nodesRefreshGen = 0;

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
    return {
      ...node,
      bots: node.bots.filter((b) => b.bot.id !== botId),
    };
  });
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
        return {
          nodes,
          expectedEdgeVersion,
          loadingNodes: false,
          selectedNodeId: selectedStillExists ? state.selectedNodeId : (nodes[0]?.id ?? null),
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
    set((state) => {
      const remaining = state.nodes.filter(
        (n) => n.id !== nodeKey && n.pairingId !== nodeKey && n.nodeId !== nodeKey,
      );
      return {
        nodes: remaining,
        selectedNodeId:
          state.selectedNodeId && remaining.some((n) => n.id === state.selectedNodeId)
            ? state.selectedNodeId
            : (remaining[0]?.id ?? null),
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
    set((state) => ({
      nodes: removeBotInNodes(state.nodes, nodeKey, botId),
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

  clearError: () => set({ lastError: null }),

  reset: () => {
    nodesRefreshGen = 0;
    set({ ...INITIAL_STATE });
  },
}));
