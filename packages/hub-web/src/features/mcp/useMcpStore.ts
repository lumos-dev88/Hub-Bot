/**
 * Hub-Bot Web — Unified MCP Server Gateway Zustand Store (HUB-28)
 *
 * Strictly exposes module-level `EMPTY_*` constants so React 19 + Zustand v5
 * selectors never allocate fresh arrays/objects (`#185` prevention).
 */

import { create } from "zustand";
import {
  createMcpServer,
  deleteMcpServer,
  fetchMcpServers,
  fetchMcpServerTools,
  testMcpServer,
  updateMcpServer,
  type CreateMcpServerInput,
  type FetchMcpServerToolsResponse,
  type McpBuiltinInfo,
  type McpDiscoveredTool,
  type McpGatewayStats,
  type McpServerView,
  type TestMcpServerResponse,
  type UpdateMcpServerInput,
} from "./api";

export const DEFAULT_MCP_BUILTIN: McpBuiltinInfo = {
  id: "hub-bot",
  name: "Hub-Bot 协作中枢",
  transport: "builtin",
  enabled: true,
};

export const EMPTY_MCP_SERVERS: McpServerView[] = [];
export const EMPTY_MCP_TOOLS: McpDiscoveredTool[] = [];

export const EMPTY_MCP_STATS: McpGatewayStats = {
  total: 0,
  enabled: 0,
  connected: 0,
  totalExternalTools: 0,
  totalCalls: 0,
  totalErrors: 0,
};

export interface McpStoreState {
  builtin: McpBuiltinInfo;
  servers: McpServerView[];
  stats: McpGatewayStats;
  loading: boolean;
  testingById: Record<string, boolean>;
  loadingToolsById: Record<string, boolean>;
  lastError: string | null;
}

export interface McpStore extends McpStoreState {
  refreshServers: () => Promise<McpServerView[]>;
  createServer: (input: CreateMcpServerInput) => Promise<McpServerView>;
  updateServer: (id: string, patch: UpdateMcpServerInput) => Promise<McpServerView>;
  deleteServer: (id: string) => Promise<void>;
  toggleServerEnabled: (id: string, enabled: boolean) => Promise<McpServerView>;
  testServer: (id: string) => Promise<TestMcpServerResponse>;
  refreshServerTools: (id: string, refresh?: boolean) => Promise<FetchMcpServerToolsResponse>;
  clearError: () => void;
  reset: () => void;
}

function computeStatsFromServers(servers: readonly McpServerView[]): McpGatewayStats {
  let enabled = 0;
  let connected = 0;
  let totalExternalTools = 0;
  let totalCalls = 0;
  let totalErrors = 0;
  for (const s of servers) {
    if (s.enabled) enabled += 1;
    if (s.runtime.status === "connected") connected += 1;
    totalExternalTools += s.runtime.toolCount ?? s.runtime.tools.length;
    totalCalls += s.runtime.totalCalls ?? 0;
    totalErrors += s.runtime.totalErrors ?? 0;
  }
  return {
    total: servers.length,
    enabled,
    connected,
    totalExternalTools,
    totalCalls,
    totalErrors,
  };
}

const INITIAL_STATE: McpStoreState = {
  builtin: DEFAULT_MCP_BUILTIN,
  servers: EMPTY_MCP_SERVERS,
  stats: EMPTY_MCP_STATS,
  loading: false,
  testingById: {},
  loadingToolsById: {},
  lastError: null,
};

let refreshGen = 0;

export const useMcpStore = create<McpStore>((set, get) => ({
  ...INITIAL_STATE,

  refreshServers: async () => {
    const gen = ++refreshGen;
    set({ loading: true });
    try {
      const res = await fetchMcpServers();
      if (refreshGen !== gen) return get().servers;
      const servers = res.servers ?? EMPTY_MCP_SERVERS;
      set({
        builtin: res.builtin ?? DEFAULT_MCP_BUILTIN,
        servers,
        stats: res.stats ?? computeStatsFromServers(servers),
        loading: false,
        lastError: null,
      });
      return servers;
    } catch (err) {
      if (refreshGen !== gen) return get().servers;
      set({
        loading: false,
        lastError: err instanceof Error ? err.message : String(err),
      });
      return get().servers;
    }
  },

  createServer: async (input) => {
    const { server } = await createMcpServer(input);
    set((state) => {
      const next = [server, ...state.servers.filter((s) => s.id !== server.id)];
      return {
        servers: next,
        stats: computeStatsFromServers(next),
        lastError: null,
      };
    });
    void get().refreshServers();
    return server;
  },

  updateServer: async (id, patch) => {
    const { server } = await updateMcpServer(id, patch);
    set((state) => {
      const next = state.servers.map((s) => (s.id === id ? server : s));
      return {
        servers: next,
        stats: computeStatsFromServers(next),
        lastError: null,
      };
    });
    return server;
  },

  deleteServer: async (id) => {
    await deleteMcpServer(id);
    set((state) => {
      const next = state.servers.filter((s) => s.id !== id);
      return {
        servers: next,
        stats: computeStatsFromServers(next),
        lastError: null,
      };
    });
  },

  toggleServerEnabled: async (id, enabled) => {
    return get().updateServer(id, { enabled });
  },

  testServer: async (id) => {
    set((state) => ({
      testingById: { ...state.testingById, [id]: true },
      lastError: null,
    }));
    try {
      const res = await testMcpServer(id);
      set((state) => {
        const nextServers = state.servers.map((s) => (s.id === id ? res.server : s));
        const nextTesting = { ...state.testingById };
        delete nextTesting[id];
        return {
          servers: nextServers,
          stats: computeStatsFromServers(nextServers),
          testingById: nextTesting,
        };
      });
      return res;
    } catch (err) {
      set((state) => {
        const nextTesting = { ...state.testingById };
        delete nextTesting[id];
        return {
          testingById: nextTesting,
          lastError: err instanceof Error ? err.message : String(err),
        };
      });
      throw err;
    }
  },

  refreshServerTools: async (id, refresh = false) => {
    set((state) => ({
      loadingToolsById: { ...state.loadingToolsById, [id]: true },
    }));
    try {
      const res = await fetchMcpServerTools(id, { refresh });
      set((state) => {
        const nextServers = state.servers.map((s) =>
          s.id === id
            ? {
                ...s,
                runtime: {
                  ...s.runtime,
                  tools: res.tools,
                  toolCount: res.tools.length,
                  lastCheckedAt: res.lastCheckedAt ?? s.runtime.lastCheckedAt,
                  lastError: res.lastError,
                },
              }
            : s,
        );
        const nextLoading = { ...state.loadingToolsById };
        delete nextLoading[id];
        return {
          servers: nextServers,
          stats: computeStatsFromServers(nextServers),
          loadingToolsById: nextLoading,
        };
      });
      return res;
    } catch (err) {
      set((state) => {
        const nextLoading = { ...state.loadingToolsById };
        delete nextLoading[id];
        return {
          loadingToolsById: nextLoading,
          lastError: err instanceof Error ? err.message : String(err),
        };
      });
      throw err;
    }
  },

  clearError: () => set({ lastError: null }),

  reset: () => {
    refreshGen = 0;
    set({ ...INITIAL_STATE });
  },
}));
