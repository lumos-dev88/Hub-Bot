import { create } from "zustand";
import { HUB_AUTH_EVENT, getAuthEventTarget } from "@/lib/auth-api";
import {
  apiActivateBotProject,
  apiAddBotProject,
  apiCancelQueuedMessage,
  apiClearQueuedMessages,
  apiCompactBotContext,
  apiCreateBot,
  apiCreateWorkspace,
  apiDeleteBot,
  apiDeleteBotProject,
  apiDeleteWorkspace,
  apiFetchBotMessages,
  apiInterruptBot,
  apiResetBotContext,
  apiResumeQueuedMessages,
  apiSendQueuedMessageNow,
  apiSetBotSelectedProjects,
  apiStartBot,
  apiStopBot,
  apiStreamBotMessage,
  apiUnbindChannel,
  apiUpdateBot,
  apiUpdateWorkspace,
  connectBotWs,
  fetchServerBots,
  type BotWsEvent,
  type BotWsHandle,
  type CompactBotContextResponse,
  type ResetBotContextResponse,
  type ServerBotChannel,
  type ServerBotMessage,
  type ServerBotView,
} from "./api";
import {
  DEFAULT_WORKSPACE_ID,
  isBotChannelType,
  type BotChannelType,
  type BotConfig,
  type BotDraft,
  type BotHandoffMode,
  type BotMessage,
  type BotMessageBlock,
  type BotMessageImage,
  type BotQueuedMessage,
  type BotQueuePauseReason,
  type DirectChatPolicy,
  type WorkspaceDraft,
  type WorkspaceRecord,
  type WorkspaceSummary,
} from "./catalog";
import {
  clearAllLedgers,
  clearBotLedger,
  markLiveWrite,
  reconcileMessagesSnapshot,
} from "./threadLedger";

export interface BotLiveToolItem {
  toolId: string;
  name: string;
  status: "running" | "done" | "error";
  summary?: string;
  durationMs?: number;
}

export interface BotStreamViewState {
  isStreaming: boolean;
  turnId?: string;
  startedAt?: number;
  stopping?: boolean;
  text: string;
  reasoning?: string;
  statusLabel?: string;
  tools: BotLiveToolItem[];
  blocks: BotMessageBlock[];
}

export interface BotQueueViewState {
  items: BotQueuedMessage[];
  pausedReason: BotQueuePauseReason | null;
}

export type BotWsConnectionState = "connecting" | "connected" | "reconnecting" | "closed";

export interface BotsDataSlice {
  workspaces: WorkspaceSummary[];
  selectedWorkspaceId: string | null;
  serverViews: ServerBotView[];
  selectedBotId: string | null;
  messagesByBot: Record<string, BotMessage[]>;
  loadingMessagesByBot: Record<string, boolean>;
  streamStateByBot: Record<string, BotStreamViewState>;
  queueByBot: Record<string, BotQueueViewState>;
  connectionStateByBot: Record<string, BotWsConnectionState>;
}

export interface BotsStore extends BotsDataSlice {
  selectWorkspace: (workspaceId: string) => void;
  createWorkspace: (draft: WorkspaceDraft) => Promise<WorkspaceRecord>;
  updateWorkspace: (workspaceId: string, patch: Partial<WorkspaceDraft>) => Promise<WorkspaceRecord>;
  deleteWorkspace: (workspaceId: string) => Promise<void>;
  selectBot: (botId: string | null) => void;
  setServerViews: (views: ServerBotView[], workspaces?: WorkspaceSummary[]) => void;
  upsertServerView: (view: ServerBotView) => void;
  applyWsEvent: (botId: string, event: BotWsEvent) => void;
  refreshBots: () => Promise<void>;
  startPolling: (intervalMs?: number) => () => void;
  connectSelectedBot: (botId: string) => () => void;
  refetchMessages: (botId: string, projectId?: string) => Promise<void>;
  saveBot: (draft: BotDraft, editingBotId?: string | null) => Promise<void>;
  deleteBot: (botId: string) => Promise<void>;
  toggleBotStatus: (botId: string) => Promise<void>;
  unbindChannel: (botId: string, channelType: BotChannelType) => Promise<void>;
  addProject: (
    botId: string,
    project: { name: string; workingDir: string; activate: boolean },
  ) => Promise<void>;
  deleteProject: (botId: string, projectId: string) => Promise<void>;
  switchProject: (botId: string, projectId: string) => Promise<void>;
  setSelectedProjects: (botId: string, selectedProjectIds: string[]) => Promise<void>;
  toggleProjectSelection: (botId: string, projectId: string) => Promise<void>;
  sendMessage: (
    botId: string,
    text: string,
    deliveryMode?: "queue" | "steer",
    directPolicy?: DirectChatPolicy,
    images?: BotMessageImage[],
  ) => void;
  interruptBot: (botId: string) => void;
  cancelQueuedMessage: (botId: string, queueId: string) => void;
  clearQueuedMessages: (botId: string) => void;
  resumeQueuedMessages: (botId: string) => void;
  sendQueuedMessageNow: (botId: string, queueId: string) => void;
  resetBotContext: (
    botId: string,
    input?: { mode?: BotHandoffMode; note?: string },
  ) => Promise<ResetBotContextResponse>;
  compactBotContext: (
    botId: string,
    input?: { instructions?: string },
  ) => Promise<CompactBotContextResponse>;
  reset: () => void;
}

const EMPTY_STREAM: BotStreamViewState = {
  isStreaming: false,
  text: "",
  reasoning: "",
  tools: [],
  blocks: [],
};

const EMPTY_QUEUE: BotQueueViewState = {
  items: [],
  pausedReason: null,
};

function appendLiveTextBlock(blocks: BotMessageBlock[], text: string): BotMessageBlock[] {
  if (!text) return blocks;
  const last = blocks.at(-1);
  if (last && last.type === "text") {
    return [...blocks.slice(0, -1), { type: "text", text: last.text + text }];
  }
  return [...blocks, { type: "text", text }];
}

function appendLiveReasoningBlock(blocks: BotMessageBlock[], text: string): BotMessageBlock[] {
  if (!text) return blocks;
  const last = blocks.at(-1);
  if (last && last.type === "reasoning" && last.completedAt === undefined) {
    return [...blocks.slice(0, -1), { ...last, text: last.text + text }];
  }
  return [...blocks, { type: "reasoning", text, startedAt: Date.now() }];
}

function upsertLiveToolBlock(
  blocks: BotMessageBlock[],
  tool: {
    toolId: string;
    name: string;
    status: "running" | "done" | "error";
    summary?: string;
    durationMs?: number;
  },
): BotMessageBlock[] {
  const idx = blocks.findIndex((b) => b.type === "tool" && b.toolId === tool.toolId);
  if (idx >= 0) {
    return blocks.map((b, i) => {
      if (i !== idx || b.type !== "tool") return b;
      return {
        ...b,
        name: tool.name || b.name,
        status: tool.status,
        summary: tool.summary ?? b.summary,
        durationMs: tool.durationMs ?? b.durationMs,
      };
    });
  }
  return [
    ...blocks,
    {
      type: "tool",
      toolId: tool.toolId,
      name: tool.name,
      status: tool.status,
      ...(tool.summary !== undefined ? { summary: tool.summary } : {}),
      ...(tool.durationMs !== undefined ? { durationMs: tool.durationMs } : {}),
    },
  ];
}

// ── Pure Transformation & Reducer Helpers (testable without DOM) ────────────

export function mapServerMessage(m: ServerBotMessage): BotMessage {
  return {
    id: m.id,
    role: m.role,
    text: m.text,
    ...(m.images && m.images.length > 0 ? { images: m.images } : {}),
    ...(m.context ? { context: m.context } : {}),
    ...(m.reasoning ? { reasoning: m.reasoning } : {}),
    time: new Date(m.ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }),
    ts: m.ts,
    meta: m.meta || m.channel,
    ...(m.tools && m.tools.length > 0 ? { tools: m.tools } : {}),
    ...(m.blocks && m.blocks.length > 0 ? { blocks: m.blocks } : {}),
    ...(m.turnMeta ? { turnMeta: m.turnMeta } : {}),
    ...(m.scopedDirs && m.scopedDirs.length > 0 ? { scopedDirs: m.scopedDirs } : {}),
    ...(m.collab ? { collab: m.collab } : {}),
    ...(m.eventKind ? { eventKind: m.eventKind } : {}),
    ...(m.wakeSource ? { wakeSource: m.wakeSource } : {}),
    ...(m.threadTaskId ? { threadTaskId: m.threadTaskId } : {}),
    ...(m.sourceMeta ? { sourceMeta: m.sourceMeta } : {}),
  };
}

export function mapServerMessages(list: ServerBotMessage[]): BotMessage[] {
  return list.map(mapServerMessage);
}

export function upsertMessageInList(list: BotMessage[], incoming: BotMessage): BotMessage[] {
  const index = list.findIndex((item) => item.id === incoming.id);
  return index < 0 ? [...list, incoming] : list.map((item, i) => (i === index ? incoming : item));
}

const SELECTED_WS_STORAGE_KEY = "hub-bot:selected-workspace";

function readStoredWorkspaceId(): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(SELECTED_WS_STORAGE_KEY)?.trim();
    return raw || null;
  } catch {
    return null;
  }
}

function writeStoredWorkspaceId(workspaceId: string): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(SELECTED_WS_STORAGE_KEY, workspaceId);
    }
  } catch {
    // ignore storage quota / test env
  }
}

export function resolveSelectedWorkspaceId(
  selectedWorkspaceId: string | null,
  workspaces: WorkspaceSummary[],
  serverViews: ServerBotView[] = [],
): string {
  if (workspaces.length > 0) {
    if (selectedWorkspaceId && workspaces.some((w) => w.workspace.id === selectedWorkspaceId)) {
      return selectedWorkspaceId;
    }
    return workspaces[0]!.workspace.id;
  }
  const wsIds = Array.from(
    new Set(serverViews.map((v) => v.bot.workspaceId || DEFAULT_WORKSPACE_ID)),
  );
  if (selectedWorkspaceId && wsIds.includes(selectedWorkspaceId)) {
    return selectedWorkspaceId;
  }
  return wsIds[0] ?? DEFAULT_WORKSPACE_ID;
}

export function resolveSelectedBotId(
  selectedBotId: string | null,
  serverViews: ServerBotView[],
  workspaceId?: string | null,
): string | null {
  const pool = workspaceId
    ? serverViews.filter((v) => (v.bot.workspaceId || DEFAULT_WORKSPACE_ID) === workspaceId)
    : serverViews;
  if (selectedBotId && pool.some((v) => v.bot.id === selectedBotId)) {
    return selectedBotId;
  }
  return pool[0]?.bot.id ?? null;
}

export function deriveChannelsByBot(
  serverViews: ServerBotView[],
): Record<string, ServerBotChannel[]> {
  const map: Record<string, ServerBotChannel[]> = {};
  for (const view of serverViews) {
    map[view.bot.id] = view.channels.filter((c) => isBotChannelType(c.type));
  }
  return map;
}

export function deriveBotsFromViews(
  serverViews: ServerBotView[],
  messagesByBot: Record<string, BotMessage[]>,
): BotConfig[] {
  return serverViews.map((v) => ({
    id: v.bot.id,
    workspaceId: v.bot.workspaceId || DEFAULT_WORKSPACE_ID,
    name: v.bot.name,
    description: v.bot.description,
    tier: v.bot.tier ?? "worker",
    ...(v.bot.roleTitle ? { roleTitle: v.bot.roleTitle } : {}),
    ...(v.bot.reportsTo ? { reportsTo: v.bot.reportsTo } : {}),
    framework: v.bot.framework,
    frameworkConfig: v.bot.frameworkConfig,
    channels: v.channels
      .filter((c) => c.configured && isBotChannelType(c.type))
      .map((c) => c.type),
    status: !v.bot.enabled ? "paused" : v.runtime.status === "error" ? "error" : "running",
    enabled: v.bot.enabled,
    ...(v.runtime.lastError ? { lastError: v.runtime.lastError } : {}),
    avatarSeed: v.bot.avatarSeed,
    avatarShape: v.bot.avatarShape,
    createdAt: v.bot.createdAt,
    updatedAt: v.bot.updatedAt,
    currentModelId: v.runtime.currentModelId,
    availableModels: v.runtime.availableModels,
    projects: v.projects,
    selectedProjectIds:
      v.selectedProjectIds ??
      (v.activeProjectId ? [v.activeProjectId] : v.projects?.[0] ? [v.projects[0].id] : []),
    selectedDirs: v.selectedDirs,
    lockedWriteDirs: v.runtime.lockedWriteDirs,
    unreadMailCount: v.runtime.unreadMailCount ?? 0,
    queuedCount: v.runtime.queuedCount ?? 0,
    activeProjectId: v.activeProjectId,
    ...(v.runtime.contextUsage ? { contextUsage: v.runtime.contextUsage } : {}),
    ...(v.runtime.supportsCompact !== undefined
      ? { supportsCompact: v.runtime.supportsCompact }
      : {}),
    messages: messagesByBot[v.bot.id] ?? [],
  }));
}

export function reduceBotWsEvent(
  state: BotsDataSlice,
  botId: string,
  event: BotWsEvent,
): Partial<BotsDataSlice> {
  if (event.type === "connected") {
    const turn = event.activeTurn;
    const nextQueueByBot =
      event.queuedMessages !== undefined || event.queuePausedReason !== undefined
        ? {
            ...state.queueByBot,
            [botId]: {
              items: event.queuedMessages ?? [],
              pausedReason: event.queuePausedReason ?? null,
            },
          }
        : state.queueByBot;
    return {
      queueByBot: nextQueueByBot,
      streamStateByBot: {
        ...state.streamStateByBot,
        [botId]: turn
          ? {
              isStreaming: true,
              turnId: turn.turnId,
              startedAt: turn.startedAt ?? state.streamStateByBot[botId]?.startedAt ?? Date.now(),
              stopping: Boolean(turn.stopping),
              text: turn.text,
              reasoning: turn.reasoning ?? "",
              tools: turn.tools,
              blocks:
                turn.blocks ??
                [
                  ...(turn.reasoning ? [{ type: "reasoning" as const, text: turn.reasoning }] : []),
                  ...turn.tools.map((t) => ({ type: "tool" as const, ...t })),
                  ...(turn.text ? [{ type: "text" as const, text: turn.text }] : []),
                ],
              ...(turn.statusLabel ? { statusLabel: turn.statusLabel } : {}),
            }
          : { ...EMPTY_STREAM },
      },
    };
  }

  if (event.type === "turn_start") {
    if (event.userMessage?.id) {
      markLiveWrite(botId, event.userMessage.id);
    }
    const nextMessagesByBot = event.userMessage
      ? {
          ...state.messagesByBot,
          [botId]: upsertMessageInList(
            state.messagesByBot[botId] ?? [],
            mapServerMessage(event.userMessage),
          ),
        }
      : state.messagesByBot;
    return {
      messagesByBot: nextMessagesByBot,
      streamStateByBot: {
        ...state.streamStateByBot,
        [botId]: {
          isStreaming: true,
          turnId: event.turnId,
          startedAt: event.startedAt ?? Date.now(),
          stopping: false,
          text: "",
          reasoning: "",
          tools: [],
          blocks: [],
          ...(event.statusLabel ? { statusLabel: event.statusLabel } : {}),
        },
      },
    };
  }

  if (event.type === "delta") {
    const current = state.streamStateByBot[botId] ?? { ...EMPTY_STREAM, isStreaming: true };
    return {
      streamStateByBot: {
        ...state.streamStateByBot,
        [botId]: {
          ...current,
          isStreaming: true,
          text: current.text + event.text,
          blocks: appendLiveTextBlock(current.blocks, event.text),
        },
      },
    };
  }

  if (event.type === "reasoning_delta") {
    const current = state.streamStateByBot[botId] ?? { ...EMPTY_STREAM, isStreaming: true };
    return {
      streamStateByBot: {
        ...state.streamStateByBot,
        [botId]: {
          ...current,
          isStreaming: true,
          reasoning: (current.reasoning ?? "") + event.text,
          blocks: appendLiveReasoningBlock(current.blocks, event.text),
        },
      },
    };
  }

  if (event.type === "tool_start") {
    const current = state.streamStateByBot[botId] ?? { ...EMPTY_STREAM, isStreaming: true };
    const exists = current.tools.some((tool) => tool.toolId === event.toolId);
    return {
      streamStateByBot: {
        ...state.streamStateByBot,
        [botId]: {
          ...current,
          isStreaming: true,
          tools: exists
            ? current.tools
            : [...current.tools, { toolId: event.toolId, name: event.name, status: "running" }],
          blocks: upsertLiveToolBlock(current.blocks, {
            toolId: event.toolId,
            name: event.name,
            status: "running",
          }),
        },
      },
    };
  }

  if (event.type === "tool_update") {
    const current = state.streamStateByBot[botId] ?? { ...EMPTY_STREAM, isStreaming: true };
    const exists = current.tools.some((tool) => tool.toolId === event.toolId);
    const nextTools = exists
      ? current.tools.map((tool) =>
          tool.toolId === event.toolId
            ? { ...tool, name: event.name, summary: event.summary }
            : tool,
        )
      : [
          ...current.tools,
          {
            toolId: event.toolId,
            name: event.name,
            status: "running" as const,
            summary: event.summary,
          },
        ];
    return {
      streamStateByBot: {
        ...state.streamStateByBot,
        [botId]: {
          ...current,
          isStreaming: true,
          tools: nextTools,
          blocks: upsertLiveToolBlock(current.blocks, {
            toolId: event.toolId,
            name: event.name,
            status: "running",
            summary: event.summary,
          }),
        },
      },
    };
  }

  if (event.type === "tool_end") {
    const current = state.streamStateByBot[botId] ?? { ...EMPTY_STREAM, isStreaming: true };
    const exists = current.tools.some((tool) => tool.toolId === event.toolId);
    const nextStatus: "done" | "error" = event.ok ? "done" : "error";
    const nextTools = exists
      ? current.tools.map((tool) =>
          tool.toolId === event.toolId
            ? {
                ...tool,
                name: event.name,
                status: nextStatus,
                summary: event.summary ?? tool.summary,
                durationMs: event.durationMs,
              }
            : tool,
        )
      : [
          ...current.tools,
          {
            toolId: event.toolId,
            name: event.name,
            status: nextStatus,
            summary: event.summary,
            durationMs: event.durationMs,
          },
        ];
    return {
      streamStateByBot: {
        ...state.streamStateByBot,
        [botId]: {
          ...current,
          tools: nextTools,
          blocks: upsertLiveToolBlock(current.blocks, {
            toolId: event.toolId,
            name: event.name,
            status: nextStatus,
            summary: event.summary,
            durationMs: event.durationMs,
          }),
        },
      },
    };
  }

  if (event.type === "turn_stopping") {
    const current = state.streamStateByBot[botId];
    if (!current || !current.isStreaming) return {};
    return {
      streamStateByBot: {
        ...state.streamStateByBot,
        [botId]: { ...current, stopping: true },
      },
    };
  }

  if (event.type === "queue_updated") {
    return {
      queueByBot: {
        ...state.queueByBot,
        [botId]: {
          items: event.items,
          pausedReason: event.pausedReason,
        },
      },
      serverViews: state.serverViews.map((v) =>
        v.bot.id === botId
          ? { ...v, runtime: { ...v.runtime, queuedCount: event.items.length } }
          : v,
      ),
    };
  }

  if (event.type === "turn_end") {
    if (event.botMessage?.id) {
      markLiveWrite(botId, event.botMessage.id);
    }
    return {
      messagesByBot: {
        ...state.messagesByBot,
        [botId]: upsertMessageInList(
          state.messagesByBot[botId] ?? [],
          mapServerMessage(event.botMessage),
        ),
      },
      streamStateByBot: {
        ...state.streamStateByBot,
        [botId]: { ...EMPTY_STREAM },
      },
    };
  }

  if (event.type === "project_switched") {
    return {
      serverViews: state.serverViews.map((v) =>
        v.bot.id === botId
          ? {
              ...v,
              activeProjectId: event.activeProjectId,
              selectedProjectIds:
                event.selectedProjectIds ??
                (event.activeProjectId ? [event.activeProjectId] : []),
              projects: event.projects,
            }
          : v,
      ),
    };
  }

  if (event.type === "mailbox_updated") {
    return {
      serverViews: state.serverViews.map((v) =>
        v.bot.id === botId
          ? { ...v, runtime: { ...v.runtime, unreadMailCount: event.unreadMailCount } }
          : v,
      ),
    };
  }

  if (event.type === "context_usage") {
    return {
      serverViews: state.serverViews.map((v) =>
        v.bot.id === botId
          ? {
              ...v,
              runtime: {
                ...v.runtime,
                contextUsage: event.usage ?? undefined,
              },
            }
          : v,
      ),
    };
  }

  if (event.type === "context_reset") {
    if (event.message?.id) {
      markLiveWrite(botId, event.message.id);
    }
    return {
      messagesByBot: {
        ...state.messagesByBot,
        [botId]: upsertMessageInList(
          state.messagesByBot[botId] ?? [],
          mapServerMessage(event.message),
        ),
      },
      serverViews: state.serverViews.map((v) =>
        v.bot.id === botId
          ? {
              ...v,
              runtime: {
                ...v.runtime,
                contextUsage: undefined,
              },
            }
          : v,
      ),
    };
  }

  return {};
}

// ── Runtime Socket & SSE Abort Registry ─────────────────────────────────────

interface ActiveBotWsEntry {
  botId: string;
  handle: BotWsHandle;
  cleanup: () => void;
}

let activeWsRef: ActiveBotWsEntry | null = null;
const streamAbortControllers: Record<string, AbortController> = {};
const refetchGenerationByBot: Record<string, number> = {};

const INITIAL_STATE: BotsDataSlice = {
  workspaces: [],
  selectedWorkspaceId: readStoredWorkspaceId(),
  serverViews: [],
  selectedBotId: null,
  messagesByBot: {},
  loadingMessagesByBot: {},
  streamStateByBot: {},
  queueByBot: {},
  connectionStateByBot: {},
};

export const useBotsStore = create<BotsStore>((set, get) => ({
  ...INITIAL_STATE,

  selectWorkspace: (workspaceId) => {
    writeStoredWorkspaceId(workspaceId);
    set((state) => ({
      selectedWorkspaceId: workspaceId,
      selectedBotId: resolveSelectedBotId(null, state.serverViews, workspaceId),
    }));
  },

  createWorkspace: async (draft) => {
    const created = await apiCreateWorkspace(draft);
    writeStoredWorkspaceId(created.id);
    set({ selectedWorkspaceId: created.id, selectedBotId: null });
    await get().refreshBots();
    return created;
  },

  updateWorkspace: async (workspaceId, patch) => {
    const updated = await apiUpdateWorkspace(workspaceId, patch);
    await get().refreshBots();
    return updated;
  },

  deleteWorkspace: async (workspaceId) => {
    await apiDeleteWorkspace(workspaceId);
    await get().refreshBots();
    const nextWsId = resolveSelectedWorkspaceId(
      get().selectedWorkspaceId === workspaceId ? null : get().selectedWorkspaceId,
      get().workspaces,
      get().serverViews,
    );
    writeStoredWorkspaceId(nextWsId);
    set((state) => ({
      selectedWorkspaceId: nextWsId,
      selectedBotId: resolveSelectedBotId(state.selectedBotId, state.serverViews, nextWsId),
    }));
  },

  selectBot: (botId) => set({ selectedBotId: botId }),

  setServerViews: (views, workspaces) =>
    set((state) => ({
      serverViews: views,
      ...(workspaces ? { workspaces } : {}),
      selectedWorkspaceId: resolveSelectedWorkspaceId(
        state.selectedWorkspaceId,
        workspaces ?? state.workspaces,
        views,
      ),
    })),

  upsertServerView: (view) =>
    set((state) => {
      const exists = state.serverViews.some((v) => v.bot.id === view.bot.id);
      return {
        serverViews: exists
          ? state.serverViews.map((v) => (v.bot.id === view.bot.id ? view : v))
          : [...state.serverViews, view],
      };
    }),

  applyWsEvent: (botId, event) =>
    set((state) => reduceBotWsEvent(state, botId, event)),

  refreshBots: async () => {
    const res = await fetchServerBots();
    if (res.supported) {
      set((state) => ({
        serverViews: res.bots,
        workspaces: res.workspaces,
        selectedWorkspaceId: resolveSelectedWorkspaceId(
          state.selectedWorkspaceId,
          res.workspaces,
          res.bots,
        ),
      }));
    }
  },

  startPolling: (intervalMs = 8_000) => {
    let cancelled = false;
    const load = () => {
      void fetchServerBots().then((res) => {
        if (!cancelled && res.supported) {
          set((state) => ({
            serverViews: res.bots,
            workspaces: res.workspaces,
            selectedWorkspaceId: resolveSelectedWorkspaceId(
              state.selectedWorkspaceId,
              res.workspaces,
              res.bots,
            ),
          }));
        }
      });
    };
    load();
    const timer = setInterval(load, intervalMs);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  },

  refetchMessages: async (botId, projectId) => {
    const generation = (refetchGenerationByBot[botId] ?? 0) + 1;
    refetchGenerationByBot[botId] = generation;
    const requestedAt = Date.now();

    set((state) => ({
      loadingMessagesByBot: { ...state.loadingMessagesByBot, [botId]: true },
    }));
    try {
      const list = await apiFetchBotMessages(botId, 200, projectId);
      if (refetchGenerationByBot[botId] !== generation) return;
      const fetched = mapServerMessages(list);
      set((state) => ({
        messagesByBot: {
          ...state.messagesByBot,
          [botId]: reconcileMessagesSnapshot(
            botId,
            state.messagesByBot[botId] ?? [],
            fetched,
            requestedAt,
          ),
        },
      }));
    } catch {
      if (refetchGenerationByBot[botId] !== generation) return;
      set((state) => ({
        messagesByBot:
          botId in state.messagesByBot
            ? state.messagesByBot
            : { ...state.messagesByBot, [botId]: [] },
      }));
    } finally {
      if (refetchGenerationByBot[botId] === generation) {
        set((state) => ({
          loadingMessagesByBot: { ...state.loadingMessagesByBot, [botId]: false },
        }));
      }
    }
  },

  connectSelectedBot: (botId) => {
    // Force-close any previous active socket slot to prevent dual-stream & leaks
    if (activeWsRef) {
      const prevCleanup = activeWsRef.cleanup;
      activeWsRef = null;
      prevCleanup();
    }

    let cancelled = false;
    let currentHandle: BotWsHandle | null = null;
    void get().refetchMessages(botId);

    // Frame-level coalescing for high-frequency delta chunks (Orca 16ms rAF paint alignment)
    let pendingKind: "delta" | "reasoning_delta" | null = null;
    let pendingText = "";
    let rafId: number | null = null;

    const flushPending = () => {
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      rafId = null;
      if (!pendingKind || !pendingText) {
        pendingKind = null;
        pendingText = "";
        return;
      }
      const kind = pendingKind;
      const text = pendingText;
      pendingKind = null;
      pendingText = "";
      if (!cancelled) {
        get().applyWsEvent(botId, { type: kind, botId, text });
      }
    };

    const scheduleFlush = () => {
      if (rafId !== null) return;
      if (typeof requestAnimationFrame === "function") {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          flushPending();
        });
      } else {
        flushPending();
      }
    };

    const openBotSocket = () => {
      if (cancelled) return;
      currentHandle?.close();
      const handle = connectBotWs(botId, {
        onConnectionChange: (connState) => {
          if (!cancelled) {
            set((state) => ({
              connectionStateByBot: { ...state.connectionStateByBot, [botId]: connState },
            }));
          }
        },
        onReconnect: () => {
          if (!cancelled) {
            void get().refetchMessages(botId);
          }
        },
        onSeqGap: () => {
          if (!cancelled) {
            void get().refetchMessages(botId);
          }
        },
        onAuthError: () => {
          if (!cancelled) {
            set((state) => ({
              connectionStateByBot: { ...state.connectionStateByBot, [botId]: "closed" },
            }));
          }
        },
        onEvent: (event) => {
          if (cancelled) return;
          if (event.type === "delta" || event.type === "reasoning_delta") {
            if (pendingKind && pendingKind !== event.type) {
              flushPending();
            }
            pendingKind = event.type;
            pendingText += event.text;
            scheduleFlush();
            return;
          }
          flushPending();
          get().applyWsEvent(botId, event);
        },
      });
      currentHandle = handle;
      if (activeWsRef?.cleanup === cleanup) {
        activeWsRef.handle = handle;
      }
    };

    const authTarget = getAuthEventTarget();
    const onAuthState = (ev: Event) => {
      if (cancelled) return;
      const detail = (ev as CustomEvent<{ required?: boolean }>).detail;
      if (detail?.required === false && get().connectionStateByBot[botId] === "closed") {
        openBotSocket();
        void get().refetchMessages(botId);
      }
    };
    authTarget?.addEventListener(HUB_AUTH_EVENT, onAuthState);

    const cleanup = () => {
      if (cancelled) return;
      // Flush buffered deltas before flipping cancelled so no streamed chunk is silently lost
      flushPending();
      cancelled = true;
      authTarget?.removeEventListener(HUB_AUTH_EVENT, onAuthState);
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      rafId = null;
      pendingKind = null;
      pendingText = "";
      const handleToClose = currentHandle;
      currentHandle = null;
      handleToClose?.close();
      set((state) => ({
        connectionStateByBot: { ...state.connectionStateByBot, [botId]: "closed" },
      }));
      if (activeWsRef?.cleanup === cleanup) {
        activeWsRef = null;
      }
    };

    const placeholderHandle: BotWsHandle = {
      send: () => false,
      interrupt: () => false,
      cancelQueue: () => false,
      clearQueue: () => false,
      resumeQueue: () => false,
      sendQueueNow: () => false,
      close: () => {},
    };
    activeWsRef = { botId, handle: placeholderHandle, cleanup };
    openBotSocket();
    return cleanup;
  },

  saveBot: async (draft, editingBotId) => {
    if (editingBotId) {
      const updated = await apiUpdateBot(editingBotId, draft);
      get().upsertServerView(updated);
    } else {
      const state = get();
      const effectiveWsId = resolveSelectedWorkspaceId(
        state.selectedWorkspaceId,
        state.workspaces,
        state.serverViews,
      );
      const created = await apiCreateBot({
        ...draft,
        workspaceId: draft.workspaceId ?? effectiveWsId,
      });
      get().upsertServerView(created);
      set({ selectedBotId: created.bot.id });
    }
    await get().refreshBots();
  },

  deleteBot: async (botId) => {
    await apiDeleteBot(botId);
    clearBotLedger(botId);
    await get().refreshBots();
  },

  toggleBotStatus: async (botId) => {
    const target = get().serverViews.find((v) => v.bot.id === botId);
    if (!target) return;
    const updated = target.bot.enabled ? await apiStopBot(botId) : await apiStartBot(botId);
    get().upsertServerView(updated);
    await get().refreshBots();
  },

  unbindChannel: async (botId, channelType) => {
    const updated = await apiUnbindChannel(botId, channelType);
    get().upsertServerView(updated);
  },

  addProject: async (botId, project) => {
    const updated = await apiAddBotProject(botId, project);
    get().upsertServerView(updated);
  },

  deleteProject: async (botId, projectId) => {
    const updated = await apiDeleteBotProject(botId, projectId);
    get().upsertServerView(updated);
  },

  switchProject: async (botId, projectId) => {
    const updated = await apiActivateBotProject(botId, projectId);
    get().upsertServerView(updated);
  },

  setSelectedProjects: async (botId, selectedProjectIds) => {
    const updated = await apiSetBotSelectedProjects(botId, selectedProjectIds);
    get().upsertServerView(updated);
  },

  toggleProjectSelection: async (botId, projectId) => {
    const view = get().serverViews.find((v) => v.bot.id === botId);
    if (!view) return;
    const current =
      view.selectedProjectIds ??
      (view.activeProjectId ? [view.activeProjectId] : view.projects?.[0] ? [view.projects[0].id] : []);
    const next = current.includes(projectId)
      ? current.filter((id) => id !== projectId)
      : [...current, projectId];
    const updated = await apiSetBotSelectedProjects(botId, next);
    get().upsertServerView(updated);
  },

  sendMessage: (botId, text, deliveryMode, directPolicy, images) => {
    const attachedImages = images && images.length > 0 ? images : undefined;
    if (
      activeWsRef?.botId === botId &&
      activeWsRef.handle.send(text, deliveryMode, directPolicy, attachedImages)
    ) {
      return;
    }

    const now = new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
    const optimisticId = `u-${Date.now()}`;
    markLiveWrite(botId, optimisticId);
    set((state) => ({
      messagesByBot: {
        ...state.messagesByBot,
        [botId]: [
          ...(state.messagesByBot[botId] ?? []),
          {
            id: optimisticId,
            role: "user",
            text,
            ...(attachedImages ? { images: attachedImages } : {}),
            time: now,
            meta: "dashboard",
          },
        ],
      },
      streamStateByBot: {
        ...state.streamStateByBot,
        [botId]: {
          isStreaming: true,
          startedAt: Date.now(),
          text: "",
          reasoning: "",
          tools: [],
          blocks: [],
        },
      },
    }));

    const controller = new AbortController();
    streamAbortControllers[botId] = controller;

    void apiStreamBotMessage(
      botId,
      text,
      (ev) => {
        if (ev.type === "delta") {
          set((state) => {
            const cur = state.streamStateByBot[botId] ?? { ...EMPTY_STREAM, isStreaming: true };
            return {
              streamStateByBot: {
                ...state.streamStateByBot,
                [botId]: {
                  ...cur,
                  isStreaming: true,
                  text: cur.text + ev.text,
                  blocks: appendLiveTextBlock(cur.blocks, ev.text),
                },
              },
            };
          });
        } else if (ev.type === "reasoning_delta") {
          set((state) => {
            const cur = state.streamStateByBot[botId] ?? { ...EMPTY_STREAM, isStreaming: true };
            return {
              streamStateByBot: {
                ...state.streamStateByBot,
                [botId]: {
                  ...cur,
                  isStreaming: true,
                  reasoning: (cur.reasoning ?? "") + ev.text,
                  blocks: appendLiveReasoningBlock(cur.blocks, ev.text),
                },
              },
            };
          });
        } else if (ev.type === "tool_start") {
          set((state) => {
            const cur = state.streamStateByBot[botId] ?? { ...EMPTY_STREAM, isStreaming: true };
            return {
              streamStateByBot: {
                ...state.streamStateByBot,
                [botId]: {
                  ...cur,
                  tools: [...cur.tools, { toolId: ev.toolId, name: ev.name, status: "running" }],
                  blocks: upsertLiveToolBlock(cur.blocks, {
                    toolId: ev.toolId,
                    name: ev.name,
                    status: "running",
                  }),
                },
              },
            };
          });
        } else if (ev.type === "tool_end") {
          set((state) => {
            const cur = state.streamStateByBot[botId] ?? { ...EMPTY_STREAM, isStreaming: true };
            const status = ev.ok ? "done" : "error";
            return {
              streamStateByBot: {
                ...state.streamStateByBot,
                [botId]: {
                  ...cur,
                  tools: cur.tools.map((t) =>
                    t.toolId === ev.toolId ? { ...t, status } : t,
                  ),
                  blocks: upsertLiveToolBlock(cur.blocks, {
                    toolId: ev.toolId,
                    name: ev.toolId,
                    status,
                  }),
                },
              },
            };
          });
        }
      },
      controller.signal,
      directPolicy,
      attachedImages,
    )
      .catch(() => {
        // Server persists final/partial reply; refetch right below
      })
      .finally(() => {
        delete streamAbortControllers[botId];
        set((state) => ({
          streamStateByBot: {
            ...state.streamStateByBot,
            [botId]: { ...EMPTY_STREAM },
          },
        }));
        void get().refetchMessages(botId);
      });
  },

  interruptBot: (botId) => {
    streamAbortControllers[botId]?.abort();
    set((state) => {
      const cur = state.streamStateByBot[botId];
      if (!cur?.isStreaming) return {};
      return {
        streamStateByBot: {
          ...state.streamStateByBot,
          [botId]: { ...cur, stopping: true },
        },
      };
    });
    if (activeWsRef?.botId === botId && activeWsRef.handle.interrupt()) {
      return;
    }
    void apiInterruptBot(botId).catch(() => {});
  },

  cancelQueuedMessage: (botId, queueId) => {
    if (activeWsRef?.botId === botId && activeWsRef.handle.cancelQueue(queueId)) {
      return;
    }
    void apiCancelQueuedMessage(botId, queueId)
      .then((res) =>
        set((state) => ({
          queueByBot: { ...state.queueByBot, [botId]: res },
        })),
      )
      .catch(() => {});
  },

  clearQueuedMessages: (botId) => {
    if (activeWsRef?.botId === botId && activeWsRef.handle.clearQueue()) {
      return;
    }
    void apiClearQueuedMessages(botId)
      .then((res) =>
        set((state) => ({
          queueByBot: { ...state.queueByBot, [botId]: res },
        })),
      )
      .catch(() => {});
  },

  resumeQueuedMessages: (botId) => {
    if (activeWsRef?.botId === botId && activeWsRef.handle.resumeQueue()) {
      return;
    }
    void apiResumeQueuedMessages(botId)
      .then((res) =>
        set((state) => ({
          queueByBot: { ...state.queueByBot, [botId]: res },
        })),
      )
      .catch(() => {});
  },

  sendQueuedMessageNow: (botId, queueId) => {
    if (activeWsRef?.botId === botId && activeWsRef.handle.sendQueueNow(queueId)) {
      return;
    }
    void apiSendQueuedMessageNow(botId, queueId)
      .then((res) =>
        set((state) => ({
          queueByBot: { ...state.queueByBot, [botId]: res },
        })),
      )
      .catch(() => {});
  },

  resetBotContext: async (botId, input) => {
    const res = await apiResetBotContext(botId, input);
    get().upsertServerView(res.bot);
    if (res.message) {
      markLiveWrite(botId, res.message.id);
      set((state) => ({
        messagesByBot: {
          ...state.messagesByBot,
          [botId]: upsertMessageInList(
            state.messagesByBot[botId] ?? [],
            mapServerMessage(res.message),
          ),
        },
      }));
    }
    void get().refetchMessages(botId);
    return res;
  },

  compactBotContext: async (botId, input) => {
    const res = await apiCompactBotContext(botId, input);
    get().upsertServerView(res.bot);
    void get().refetchMessages(botId);
    return res;
  },

  reset: () => {
    if (activeWsRef) {
      const cleanup = activeWsRef.cleanup;
      activeWsRef = null;
      cleanup();
    }
    for (const key of Object.keys(streamAbortControllers)) {
      streamAbortControllers[key]?.abort();
      delete streamAbortControllers[key];
    }
    for (const key of Object.keys(refetchGenerationByBot)) {
      delete refetchGenerationByBot[key];
    }
    clearAllLedgers();
    set({ ...INITIAL_STATE });
  },
}));

export { EMPTY_QUEUE, EMPTY_STREAM };
