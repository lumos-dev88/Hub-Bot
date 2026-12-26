import { Suspense, lazy, useCallback, useEffect, useMemo, useState } from "react";
import {
  Check,
  FileDiff,
  FolderGit2,
  GitPullRequest,
  Layers,
  PanelRight,
  Plus,
  Server,
  Volume2,
} from "lucide-react";
import { Avatar } from "@/icons";
import { useDesktopStore } from "@/features/desktop/useDesktopStore";
import { useMcpStore } from "@/features/mcp/useMcpStore";
import type { EdgeNodeView, NodeBotView } from "@/features/nodes/api";
import {
  EMPTY_GIT_WORKTREES,
  EMPTY_INTERNAL_GIT_REPOS,
  useNodesStore,
} from "@/features/nodes/useNodesStore";
import { BotContextDrawer } from "@/features/native-chat/BotContextDrawer";
import { HubStatusBar } from "@/features/native-chat/HubStatusBar";
import { NativeChatView } from "@/features/native-chat/NativeChatView";
import { WsReconnectBanner } from "@/features/native-chat/WsReconnectBanner";
import { globalTtsPlayer } from "@/features/native-chat/useTtsPlayer";
import { hubWs } from "@/lib/hub-ws";
import { apiUpdateBot } from "./api";
import {
  BotContextMenu,
  BotInspectorModal,
  type AgentContextMenuTarget,
} from "./BotContextMenu";
import { BotSidebar } from "./BotSidebar";
import {
  DEFAULT_WORKSPACE_ID,
  formatModelLabel,
  resolveEscalationSuperior,
  type BotChannelType,
  type BotConfig,
  type BotMessageImage,
  type BotRoleTier,
  type DirectChatPolicy,
  type WorkspaceDraft,
  type WorkspaceRecord,
} from "./catalog";
import { WorkspaceModal } from "./WorkspaceSwitcher";
import {
  deriveBotsFromViews,
  deriveChannelsByBot,
  resolveSelectedBotId,
  resolveSelectedWorkspaceId,
  useBotsStore,
} from "./useBotsStore";

// Lazy-loaded L0 Views & Modals for fast initial bundle (HUB-22)
const ActionsView = lazy(() =>
  import("@/features/desktop/ActionsView").then((m) => ({ default: m.ActionsView })),
);
const MyDayView = lazy(() =>
  import("@/features/desktop/MyDayView").then((m) => ({ default: m.MyDayView })),
);
const ProjectTablesView = lazy(() =>
  import("@/features/desktop/ProjectTablesView").then((m) => ({
    default: m.ProjectTablesView,
  })),
);
const ProjectGroupView = lazy(() =>
  import("@/features/desktop/ProjectGroupView").then((m) => ({ default: m.ProjectGroupView })),
);
const EdgeNodesView = lazy(() =>
  import("@/features/nodes/EdgeNodesView").then((m) => ({ default: m.EdgeNodesView })),
);
const McpGatewayView = lazy(() =>
  import("@/features/mcp/McpGatewayView").then((m) => ({ default: m.McpGatewayView })),
);
const RemoteChangesModal = lazy(() =>
  import("@/features/nodes/RemoteChangesModal").then((m) => ({
    default: m.RemoteChangesModal,
  })),
);
const CommandPaletteModal = lazy(() =>
  import("@/features/desktop/CommandPaletteModal").then((m) => ({
    default: m.CommandPaletteModal,
  })),
);
const BlackboardModal = lazy(() =>
  import("./BlackboardModal").then((m) => ({ default: m.BlackboardModal })),
);
const FolderPickerModal = lazy(() =>
  import("./FolderPickerModal").then((m) => ({ default: m.FolderPickerModal })),
);
const TtsSettingsModal = lazy(() =>
  import("@/features/native-chat/TtsSettingsModal").then((m) => ({
    default: m.TtsSettingsModal,
  })),
);

function ViewLoadingFallback() {
  return (
    <div className="flex h-full items-center justify-center bg-[#FFFFFF] text-xs text-[#86868B]">
      加载视图中…
    </div>
  );
}

export interface BotsWorkbenchProps {
  hubVersion: string;
  hubLocked?: boolean;
  onOpenCreate: () => void;
  onOpenEdit: (bot: BotConfig, step?: 1 | 2) => void;
  onOpenBindChannel: (bot: BotConfig, type: BotChannelType) => void;
}

export function BotsWorkbench({
  hubVersion,
  hubLocked = false,
  onOpenCreate,
  onOpenEdit,
  onOpenBindChannel,
}: BotsWorkbenchProps) {
  const [quickPickerOpen, setQuickPickerOpen] = useState(false);
  const [blackboardOpen, setBlackboardOpen] = useState(false);
  const [ttsSettingsOpen, setTtsSettingsOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [contextDrawerOpen, setContextDrawerOpen] = useState(false);
  const [contextMenu, setContextMenu] = useState<AgentContextMenuTarget | null>(null);
  const [inspectorBotId, setInspectorBotId] = useState<string | null>(null);
  const [workspaceModalOpen, setWorkspaceModalOpen] = useState(false);
  const [editingWorkspace, setEditingWorkspace] = useState<WorkspaceRecord | null>(null);
  const [edgeChangesOpen, setEdgeChangesOpen] = useState(false);
  const [workspacePrOpen, setWorkspacePrOpen] = useState(false);
  const [composerInject, setComposerInject] = useState<{
    botId: string;
    id: number;
    text: string;
  } | null>(null);
  const edgeNodes = useNodesStore((s) => s.nodes);

  const workspaces = useBotsStore((s) => s.workspaces);
  const selectedWorkspaceId = useBotsStore((s) => s.selectedWorkspaceId);
  const serverViews = useBotsStore((s) => s.serverViews);
  const selectedBotId = useBotsStore((s) => s.selectedBotId);
  const messagesByBot = useBotsStore((s) => s.messagesByBot);
  const loadingMessagesByBot = useBotsStore((s) => s.loadingMessagesByBot);
  const streamStateByBot = useBotsStore((s) => s.streamStateByBot);
  const queueByBot = useBotsStore((s) => s.queueByBot);
  const connectionStateByBot = useBotsStore((s) => s.connectionStateByBot);

  const selectWorkspace = useBotsStore((s) => s.selectWorkspace);
  const createWorkspace = useBotsStore((s) => s.createWorkspace);
  const updateWorkspace = useBotsStore((s) => s.updateWorkspace);
  const deleteWorkspace = useBotsStore((s) => s.deleteWorkspace);
  const selectBot = useBotsStore((s) => s.selectBot);
  const upsertServerView = useBotsStore((s) => s.upsertServerView);
  const deleteBot = useBotsStore((s) => s.deleteBot);
  const toggleBotStatus = useBotsStore((s) => s.toggleBotStatus);
  const unbindChannel = useBotsStore((s) => s.unbindChannel);
  const sendMessage = useBotsStore((s) => s.sendMessage);
  const interruptBot = useBotsStore((s) => s.interruptBot);
  const resetBotContext = useBotsStore((s) => s.resetBotContext);
  const compactBotContext = useBotsStore((s) => s.compactBotContext);
  const refetchMessages = useBotsStore((s) => s.refetchMessages);
  const refreshBots = useBotsStore((s) => s.refreshBots);
  const addProject = useBotsStore((s) => s.addProject);
  const deleteProject = useBotsStore((s) => s.deleteProject);
  const setSelectedProjects = useBotsStore((s) => s.setSelectedProjects);
  const toggleProjectSelection = useBotsStore((s) => s.toggleProjectSelection);

  const activeView = useDesktopStore((s) => s.activeView);
  const setActiveView = useDesktopStore((s) => s.setActiveView);
  const desktopCounts = useDesktopStore((s) => s.counts);
  const eventsConnectionState = useDesktopStore((s) => s.eventsConnectionState);
  const selectedTableRows = useDesktopStore((s) => s.selectedTableRows);

  // Global ⌘K / Ctrl+K shortcut for Command Palette (ignores IME composition)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCommandPaletteOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  const actionsPreview = useDesktopStore((s) => s.actionsPreview);
  const selectTable = useDesktopStore((s) => s.selectTable);
  const openTableRowDetail = useDesktopStore((s) => s.openTableRowDetail);
  const openActionDetail = useDesktopStore((s) => s.openActionDetail);
  const connectWorkspaceEvents = useDesktopStore((s) => s.connectWorkspaceEvents);

  const effectiveWorkspaceId = useMemo(
    () => resolveSelectedWorkspaceId(selectedWorkspaceId, workspaces, serverViews),
    [selectedWorkspaceId, workspaces, serverViews],
  );
  const activeWorkspace = useMemo(
    () => workspaces.find((w) => w.workspace.id === effectiveWorkspaceId)?.workspace ?? null,
    [workspaces, effectiveWorkspaceId],
  );
  const allBots = useMemo(
    () => deriveBotsFromViews(serverViews, messagesByBot),
    [serverViews, messagesByBot],
  );
  const bots = useMemo(
    () => allBots.filter((item) => (item.workspaceId || DEFAULT_WORKSPACE_ID) === effectiveWorkspaceId),
    [allBots, effectiveWorkspaceId],
  );
  const channelsByBot = useMemo(() => deriveChannelsByBot(serverViews), [serverViews]);
  const effectiveBotId = useMemo(
    () => resolveSelectedBotId(selectedBotId, serverViews, effectiveWorkspaceId),
    [selectedBotId, serverViews, effectiveWorkspaceId],
  );

  // Stop any active chat TTS when leaving chat view
  useEffect(() => {
    if (activeView !== "chat") {
      globalTtsPlayer.stop();
    }
  }, [activeView]);

  // Connect workspace-scoped global events over shared singleton `/ws` (`sub_workspace`)
  useEffect(
    () =>
      connectWorkspaceEvents(effectiveWorkspaceId, {
        onWorkspaceUpdated: () => void refreshBots(),
      }),
    [effectiveWorkspaceId, connectWorkspaceEvents, refreshBots],
  );

  // Initial edge nodes & MCP gateway fetch so L0 sidebar badges display live counts
  useEffect(() => {
    void useNodesStore.getState().refreshNodes();
    void useMcpStore.getState().refreshServers();
  }, []);

  // Refresh workspace internal Git repos & isolated worktrees for top-bar 「分支 PR」 trigger (HUB-39)
  useEffect(() => {
    void useNodesStore.getState().refreshInternalGitRepos(effectiveWorkspaceId);
    void useNodesStore.getState().refreshGitWorktrees(effectiveWorkspaceId);
  }, [effectiveWorkspaceId]);

  const workspaceGitRepos = useNodesStore(
    (s) => s.gitReposByWorkspace[effectiveWorkspaceId] ?? EMPTY_INTERNAL_GIT_REPOS,
  );
  const workspaceWorktrees = useNodesStore(
    (s) => s.worktreesByWorkspace[effectiveWorkspaceId] ?? EMPTY_GIT_WORKTREES,
  );
  const activeWorktreeCount = useMemo(
    () => workspaceWorktrees.filter((w) => w.status === "active").length,
    [workspaceWorktrees],
  );
  const workspaceBotBranchCount = useMemo(
    () =>
      workspaceGitRepos.reduce(
        (sum, repo) =>
          sum + repo.branches.filter((b) => b.startsWith("bot/")).length,
        0,
      ),
    [workspaceGitRepos],
  );
  const showWorkspacePrTrigger =
    workspaceGitRepos.length > 0 || activeWorktreeCount > 0;
  const workspacePrBadgeCount = Math.max(
    activeWorktreeCount,
    workspaceBotBranchCount,
  );

  const bot = bots.find((item) => item.id === effectiveBotId) ?? bots[0] ?? null;
  const inspectorBot = useMemo(
    () => (inspectorBotId ? allBots.find((b) => b.id === inspectorBotId) ?? null : null),
    [allBots, inspectorBotId],
  );
  const totalUnreadMails = useMemo(
    () => bots.reduce((sum, item) => sum + (item.unreadMailCount ?? 0), 0),
    [bots],
  );
  const pendingActionsByBot = useMemo(() => {
    const map: Record<string, number> = {};
    for (const item of actionsPreview) {
      if (item.archivedAt || !item.fromBotId) continue;
      map[item.fromBotId] = (map[item.fromBotId] ?? 0) + 1;
    }
    return map;
  }, [actionsPreview]);
  const workingBotCount = useMemo(
    () => bots.filter((b) => Boolean(streamStateByBot[b.id]?.isStreaming)).length,
    [bots, streamStateByBot],
  );
  const totalQueuedMessages = useMemo(
    () =>
      bots.reduce(
        (sum, b) => sum + (queueByBot[b.id]?.items.length ?? b.queuedCount ?? 0),
        0,
      ),
    [bots, queueByBot],
  );
  const currentBotPendingActions = bot ? (pendingActionsByBot[bot.id] ?? 0) : 0;
  const activeBotModelLabel = useMemo(() => {
    if (!bot) return "";
    return formatModelLabel(
      bot.framework,
      bot.frameworkConfig.model || bot.currentModelId,
      bot.availableModels,
    );
  }, [bot]);

  const projects = bot?.projects ?? [];
  const selectedProjectIds = useMemo(
    () => bot?.selectedProjectIds ?? [],
    [bot?.selectedProjectIds],
  );
  const selectedSet = useMemo(() => new Set(selectedProjectIds), [selectedProjectIds]);

  const botSubtitle = useMemo(() => {
    if (!bot) return "";
    if (bot.roleTitle?.trim()) return bot.roleTitle.trim();
    const model = formatModelLabel(
      bot.framework,
      bot.frameworkConfig.model || bot.currentModelId,
      bot.availableModels,
    );
    return model;
  }, [bot]);

  const escalationSuperior = useMemo(
    () => (bot ? resolveEscalationSuperior(bot, allBots) : null),
    [bot, allBots],
  );
  const activeBotId = bot?.id ?? null;

  // Resolve edge node & remote bot view when active employee runs on an edge device (HUB-27)
  const activeEdgeChangesTarget = useMemo((): {
    node: EdgeNodeView;
    botView: NodeBotView;
  } | null => {
    if (!bot) return null;
    const edgeNodeId =
      bot.edgeHost?.nodeId ||
      (bot.executionHost?.kind === "edge" ? bot.executionHost.nodeId : null);
    const remoteBotId =
      bot.edgeHost?.remoteBotId ||
      (bot.executionHost?.kind === "edge" ? bot.executionHost.remoteBotId : null);
    if (!edgeNodeId || !remoteBotId) return null;

    const liveNode = edgeNodes.find(
      (n) => n.id === edgeNodeId || n.pairingId === edgeNodeId || n.nodeId === edgeNodeId,
    );
    const liveBotView = liveNode?.bots.find((b) => b.bot.id === remoteBotId);

    const node: EdgeNodeView = liveNode ?? {
      id: edgeNodeId,
      pairingId: edgeNodeId,
      label: bot.edgeHost?.nodeName || "边缘设备",
      name: bot.edgeHost?.nodeName || "边缘设备",
      online: Boolean(bot.edgeHost?.online),
      os: bot.edgeHost?.os,
      arch: bot.edgeHost?.arch,
      tokenPreview: "hn_***",
      bots: [],
      detectedFrameworks: [],
      gitEngine: bot.edgeHost?.gitEngine,
      createdAt: bot.createdAt,
    };

    const botView: NodeBotView = liveBotView ?? {
      bot: {
        id: remoteBotId,
        name: bot.name,
        description: bot.description,
        framework:
          bot.framework === "opencode" || bot.framework === "custom"
            ? bot.framework
            : "antigravity",
        workingDir: bot.frameworkConfig.workingDir || "",
        model: bot.frameworkConfig.model,
        enabled: bot.enabled !== false,
        createdAt: bot.createdAt,
        updatedAt: bot.updatedAt,
      },
      runtime: {
        status: bot.status === "running" ? "running" : bot.status === "error" ? "error" : "stopped",
        activeTurns: 0,
        gitBranch: bot.edgeHost?.gitBranch,
        gitDirtyCount: bot.edgeHost?.gitDirtyCount,
        updatedAt: bot.updatedAt,
      },
    };
    return { node, botView };
  }, [bot, edgeNodes]);

  const handleSendToBot = useCallback(
    (
      text: string,
      mode?: "queue" | "steer",
      directPolicy?: DirectChatPolicy,
      images?: BotMessageImage[],
    ) => {
      if (!activeBotId) return;
      sendMessage(activeBotId, text, mode, directPolicy, images);
    },
    [activeBotId, sendMessage],
  );

  async function handleMoveTierOrManager(
    targetBot: BotConfig,
    patch: { tier: BotRoleTier; reportsTo?: string },
  ) {
    const updated = await apiUpdateBot(targetBot.id, {
      tier: patch.tier,
      reportsTo: patch.tier === "leader" ? "" : patch.reportsTo ?? "",
    });
    upsertServerView(updated);
    await refreshBots();
  }

  async function handleMoveToWorkspace(targetBot: BotConfig, nextWorkspaceId: string) {
    const updated = await apiUpdateBot(targetBot.id, {
      workspaceId: nextWorkspaceId,
      reportsTo: "",
    });
    upsertServerView(updated);
    await refreshBots();
  }

  async function handleSaveWorkspace(draft: WorkspaceDraft, editingId?: string) {
    if (editingId) {
      await updateWorkspace(editingId, draft);
    } else {
      await createWorkspace(draft);
    }
  }

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-[#FFFFFF]">
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <BotSidebar
          workspaces={workspaces}
          selectedWorkspaceId={effectiveWorkspaceId}
          bots={bots}
          selectedBotId={bot?.id ?? null}
          activeView={activeView}
          desktopCounts={desktopCounts}
          streamStateByBot={streamStateByBot}
          pendingActionsByBot={pendingActionsByBot}
          hubVersion={hubVersion}
          hubLocked={hubLocked}
        onSelectWorkspace={selectWorkspace}
        onOpenCreateWorkspace={() => {
          setEditingWorkspace(null);
          setWorkspaceModalOpen(true);
        }}
        onOpenEditWorkspace={(ws) => {
          setEditingWorkspace(ws);
          setWorkspaceModalOpen(true);
        }}
        onDeleteWorkspace={(ws) => void deleteWorkspace(ws.id)}
        onSelectView={setActiveView}
        onSelect={(id) => {
          selectBot(id);
          setActiveView("chat");
        }}
        onCreate={onOpenCreate}
        onOpenContextMenu={(targetBot, x, y) => setContextMenu({ bot: targetBot, x, y })}
        onOpenCommandPalette={() => setCommandPaletteOpen(true)}
      />

      <main className="flex min-w-0 flex-1 flex-col bg-[#FFFFFF]">
        <WsReconnectBanner
          connectionState={eventsConnectionState}
          onRetry={() => {
            hubWs.reconnectNow();
          }}
        />
        {activeView === "actions" ? (
          <Suspense fallback={<ViewLoadingFallback />}>
            <ActionsView
              workspaceId={effectiveWorkspaceId}
              workspaceName={activeWorkspace?.name ?? "当前项目"}
              onNavigateToTable={(tableId) => {
                void selectTable(effectiveWorkspaceId, tableId);
                setActiveView("tables");
              }}
            />
          </Suspense>
        ) : activeView === "my-day" ? (
          <Suspense fallback={<ViewLoadingFallback />}>
            <MyDayView
              workspaceId={effectiveWorkspaceId}
              workspaceName={activeWorkspace?.name ?? "当前项目"}
              onOpenAction={(actionId) => {
                void openActionDetail(effectiveWorkspaceId, actionId);
              }}
              onNavigateToBot={(botId) => {
                selectBot(botId);
                setActiveView("chat");
              }}
            />
          </Suspense>
        ) : activeView === "tables" ? (
          <Suspense fallback={<ViewLoadingFallback />}>
            <ProjectTablesView
              workspaceId={effectiveWorkspaceId}
              workspaceName={activeWorkspace?.name ?? "当前项目"}
              onNavigateToBot={(botId) => {
                selectBot(botId);
                setActiveView("chat");
              }}
              onOpenBlackboard={() => setBlackboardOpen(true)}
            />
          </Suspense>
        ) : activeView === "group" ? (
          <Suspense fallback={<ViewLoadingFallback />}>
            <ProjectGroupView
              workspaceId={effectiveWorkspaceId}
              workspaceName={activeWorkspace?.name ?? "当前项目"}
              bots={bots}
              hubLocked={hubLocked}
              onOpenBlackboard={() => setBlackboardOpen(true)}
              onOpenTtsSettings={() => setTtsSettingsOpen(true)}
              onNavigateToBot={(botId) => {
                selectBot(botId);
                setActiveView("chat");
              }}
            />
          </Suspense>
        ) : activeView === "nodes" ? (
          <Suspense fallback={<ViewLoadingFallback />}>
            <EdgeNodesView
              hubLocked={hubLocked}
              onOpenEmployeeChat={(centerBotId, workspaceId) => {
                if (workspaceId && workspaceId !== effectiveWorkspaceId) {
                  selectWorkspace(workspaceId);
                }
                selectBot(centerBotId);
                setActiveView("chat");
              }}
            />
          </Suspense>
        ) : activeView === "mcp" ? (
          <Suspense fallback={<ViewLoadingFallback />}>
            <McpGatewayView workspaceId={effectiveWorkspaceId} hubLocked={hubLocked} />
          </Suspense>
        ) : !bot ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
            <div className="text-[15px] font-semibold text-[#1D1D1F]">
              项目「{activeWorkspace?.name ?? "当前项目"}」暂无 Agent
            </div>
            <div className="max-w-sm text-xs leading-relaxed text-[#6E6E73]">
              该项目空间与其他项目完全隔离，会话记忆、信箱与规划表互不串线。
            </div>
            <button
              type="button"
              onClick={onOpenCreate}
              className="mt-1 rounded-full bg-[#0071E3] px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-[#0077ED]"
            >
              + 在此项目创建第一个 Agent
            </button>
          </div>
        ) : (
          <>
            {/* 48px Apple Translucent Glass Top Bar */}
            <header className="flex h-12 shrink-0 items-center gap-3 border-b border-[#E8E8ED] bg-white/95 px-6 backdrop-blur-xl">
              <div className="flex min-w-0 items-baseline gap-2">
                <span className="truncate text-[15px] font-semibold text-[#1D1D1F]">
                  {bot.name}
                </span>
                {botSubtitle && (
                  <span className="hidden truncate text-[13px] text-[#6E6E73] sm:inline">
                    {botSubtitle}
                  </span>
                )}
                {(bot.edgeHost || bot.executionHost?.kind === "edge") && (
                  <span
                    title={
                      bot.edgeHost?.online === false
                        ? "当前边缘设备离线"
                        : `运行于边缘设备 ${bot.edgeHost?.nodeName ?? ""}`
                    }
                    className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                      bot.edgeHost?.online === false
                        ? "bg-[#E8E8ED] text-[#6E6E73]"
                        : "bg-[#F5F5F7] text-[#424245]"
                    }`}
                  >
                    <Server className="size-3 text-[#6E6E73]" />
                    <span className="max-w-[110px] truncate">
                      {bot.edgeHost?.nodeName ||
                        (bot.executionHost?.kind === "edge"
                          ? bot.executionHost.nodeLabel || "边缘设备"
                          : "边缘设备")}
                    </span>
                    {bot.edgeHost?.online === false && <span>· 离线</span>}
                  </span>
                )}
              </div>

              {!activeEdgeChangesTarget && (
                <div
                  className="flex min-w-0 items-center gap-1.5 overflow-x-auto py-1"
                  aria-label="当前引导文件夹多选栏"
                >
                  {projects.map((p) => {
                    const checked = selectedSet.has(p.id);
                    return (
                      <button
                        key={p.id}
                        type="button"
                        title={`${checked ? "已聚焦目录" : "点击勾选聚焦"}: ${p.workingDir || "~/"}`}
                        onClick={() => void toggleProjectSelection(bot.id, p.id)}
                        className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-0.5 font-mono text-[11px] transition-colors ${
                          checked
                            ? "bg-[#EEF5FE] text-[#0066CC]"
                            : "bg-[#F5F5F7] text-[#6E6E73] hover:text-[#1D1D1F]"
                        }`}
                      >
                        {checked ? (
                          <Check className="size-3 text-[#0071E3]" />
                        ) : (
                          <FolderGit2 className="size-3 opacity-60" />
                        )}
                        <span className="max-w-[120px] truncate">{p.name}</span>
                      </button>
                    );
                  })}
                  {selectedProjectIds.length === 0 && (
                    <span className="shrink-0 rounded-full bg-[#F5F5F7] px-2.5 py-0.5 text-[11px] text-[#6E6E73]">
                      全局访问
                    </span>
                  )}
                  <button
                    type="button"
                    title="添加引导文件夹"
                    onClick={() => setQuickPickerOpen(true)}
                    className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-[#F5F5F7] px-2 py-0.5 text-[11px] text-[#0066CC] transition-colors hover:bg-[#E8E8ED]"
                  >
                    <Plus className="size-3" />
                    <span>文件夹</span>
                  </button>
                </div>
              )}

              <div className="flex-1" />

              {activeEdgeChangesTarget && (
                <button
                  type="button"
                  disabled={!activeEdgeChangesTarget.node.online}
                  title={
                    activeEdgeChangesTarget.node.online
                      ? "只读审查边缘设备工作区变更并推送内部 Git 分支"
                      : "边缘设备离线，暂不可拉取远程变更"
                  }
                  onClick={() => setEdgeChangesOpen(true)}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-[#F5F5F7] px-3 text-xs font-medium text-[#424245] transition-colors hover:bg-[#E8E8ED] hover:text-[#1D1D1F] disabled:opacity-45"
                >
                  <FileDiff className="size-3.5 text-[#6E6E73]" />
                  <span>变更</span>
                </button>
              )}

              {showWorkspacePrTrigger && (
                <button
                  type="button"
                  title="审阅本项目内部 Git 分支 PR 与管理隔离工作树"
                  aria-label="打开分支 PR 与隔离工作树管理"
                  onClick={() => setWorkspacePrOpen(true)}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-[#F5F5F7] px-3 text-xs font-medium text-[#424245] transition-colors hover:bg-[#E8E8ED] hover:text-[#1D1D1F]"
                >
                  <GitPullRequest className="size-3.5 text-[#0071E3]" />
                  <span>分支 PR</span>
                  {workspacePrBadgeCount > 0 && (
                    <span className="num rounded-full bg-[#EEF5FE] px-1.5 py-0.2 text-[10px] font-semibold text-[#0071E3]">
                      {workspacePrBadgeCount}
                    </span>
                  )}
                </button>
              )}

              {/* Voice / TTS Settings Quick Trigger */}
              <button
                type="button"
                title="语音朗读与模型设置"
                aria-label="打开语音朗读与模型设置"
                onClick={() => setTtsSettingsOpen(true)}
                className="inline-flex size-8 items-center justify-center rounded-full bg-[#F5F5F7] text-[#6E6E73] transition-colors hover:bg-[#E8E8ED] hover:text-[#1D1D1F]"
              >
                <Volume2 className="size-3.5" />
              </button>

              {/* Blackboard & Swarm Inbox Quick Trigger */}
              <button
                type="button"
                title="共享黑板、公告与蜂群邮箱"
                aria-label="打开共享黑板与蜂群邮箱"
                onClick={() => setBlackboardOpen(true)}
                className="relative inline-flex h-8 items-center gap-1.5 rounded-full bg-[#F5F5F7] px-3 text-xs font-medium text-[#424245] transition-colors hover:bg-[#E8E8ED] hover:text-[#1D1D1F]"
              >
                <Layers className="size-3.5 text-[#6E6E73]" />
                <span>黑板</span>
                {(totalUnreadMails > 0 || desktopCounts.announcementCount > 0) && (
                  <span className="num rounded-full bg-[#EEF5FE] px-1.5 py-0.2 text-[10px] font-semibold text-[#0071E3]">
                    {totalUnreadMails > 0 ? totalUnreadMails : desktopCounts.announcementCount}
                  </span>
                )}
              </button>

              {/* Right Context Drawer Toggle (Needs You / Roadmap / Context) */}
              <button
                type="button"
                title={contextDrawerOpen ? "收起右侧上下文面板" : "展开右侧上下文面板（待处理 / 规划 / 详情）"}
                aria-label="切换右侧上下文面板"
                aria-pressed={contextDrawerOpen}
                onClick={() => setContextDrawerOpen((v) => !v)}
                className={`relative inline-flex h-8 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium transition-colors ${
                  contextDrawerOpen
                    ? "bg-[#EEF5FE] text-[#0066CC]"
                    : "bg-[#F5F5F7] text-[#424245] hover:bg-[#E8E8ED] hover:text-[#1D1D1F]"
                }`}
              >
                <PanelRight className="size-3.5" />
                {currentBotPendingActions > 0 && (
                  <span className="num rounded-full bg-[#FFF4E5] px-1.5 py-0.2 text-[10px] font-semibold text-[#B64400]">
                    {currentBotPendingActions}
                  </span>
                )}
              </button>

              {/* Top-Right Per-Agent Avatar Trigger (Opens THIS Agent's Menu) */}
              <button
                type="button"
                aria-label={`${bot.name} 专属设置菜单`}
                title={`点击配置「${bot.name}」的专属渠道、框架或部门`}
                onClick={(e) => {
                  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                  setContextMenu({ bot, x: rect.right - 248, y: rect.bottom + 6 });
                }}
                className="rounded-full p-0.5 transition-transform hover:scale-105"
              >
                <Avatar
                  ai={{ seed: bot.avatarSeed, shape: bot.avatarShape, name: bot.name }}
                  size={28}
                />
              </button>
            </header>

            {bot.edgeHost?.online === false && (
              <div
                role="status"
                className="flex shrink-0 items-center justify-between gap-3 border-b border-[#EBEBF0] bg-[#FFF4E5] px-6 py-2 text-xs text-[#B64400]"
              >
                <span>
                  边缘设备「{bot.edgeHost.nodeName}」当前离线 — 派单与私信已自动排队，设备重连后将自动唤醒执行。
                </span>
              </div>
            )}

            <div className="flex min-h-0 flex-1 overflow-hidden">
              <div className="min-w-0 flex-1">
                <NativeChatView
                  botId={bot.id}
                  botName={bot.name}
                  botRoleSubtitle={botSubtitle}
                  superiorName={escalationSuperior?.name}
                  modelLabel={activeBotModelLabel}
                  contextUsage={bot.contextUsage}
                  supportsCompact={bot.supportsCompact}
                  messages={bot.messages}
                  projects={projects}
                  selectedProjectIds={selectedProjectIds}
                  teammates={bots.filter((item) => item.id !== bot.id)}
                  isLoading={!(bot.id in messagesByBot) || Boolean(loadingMessagesByBot[bot.id])}
                  isDisabled={bot.status !== "running"}
                  onSend={handleSendToBot}
                  onResetContext={(input) => resetBotContext(bot.id, input)}
                  onCompactContext={(input) => compactBotContext(bot.id, input)}
                  onInterrupt={() => interruptBot(bot.id)}
                  onToggleProject={(projectId) => void toggleProjectSelection(bot.id, projectId)}
                  onClearProjects={() => void setSelectedProjects(bot.id, [])}
                  onOpenAddFolder={() => setQuickPickerOpen(true)}
                  onOpenTtsSettings={() => setTtsSettingsOpen(true)}
                  injectedDraft={
                    composerInject && composerInject.botId === bot.id
                      ? { id: composerInject.id, text: composerInject.text }
                      : null
                  }
                />
              </div>

              {contextDrawerOpen && (
                <BotContextDrawer
                  workspaceId={effectiveWorkspaceId}
                  bot={bot}
                  channels={channelsByBot[bot.id] ?? []}
                  onClose={() => setContextDrawerOpen(false)}
                  onToggleProject={(projectId) => void toggleProjectSelection(bot.id, projectId)}
                  onOpenAddFolder={() => setQuickPickerOpen(true)}
                  onOpenBindChannel={(type) => onOpenBindChannel(bot, type)}
                  onOpenEdit={() => onOpenEdit(bot, 2)}
                  onNavigateToActions={() => setActiveView("actions")}
                  onNavigateToTableRow={(tableId, rowId) => {
                    void selectTable(effectiveWorkspaceId, tableId);
                    void openTableRowDetail(effectiveWorkspaceId, tableId, rowId);
                    setActiveView("tables");
                  }}
                />
              )}
            </div>

            {quickPickerOpen && (
              <Suspense fallback={null}>
                <FolderPickerModal
                  open={quickPickerOpen}
                  initialPath={bot.frameworkConfig.workingDir || "~/代码"}
                  onClose={() => setQuickPickerOpen(false)}
                  onConfirm={(proj) => addProject(bot.id, proj)}
                />
              </Suspense>
            )}

            {edgeChangesOpen && activeEdgeChangesTarget && (
              <Suspense fallback={null}>
                <RemoteChangesModal
                  open
                  workspaceId={effectiveWorkspaceId}
                  node={activeEdgeChangesTarget.node}
                  botView={activeEdgeChangesTarget.botView}
                  hubLocked={hubLocked}
                  onClose={() => setEdgeChangesOpen(false)}
                  onFollowUpInChat={(_nodeId, _remoteBotId, filePath) => {
                    setComposerInject({
                      botId: bot.id,
                      id: Date.now(),
                      text: `请说明 \`${filePath}\` 的变更原因与影响范围：`,
                    });
                  }}
                />
              </Suspense>
            )}
          </>
        )}
      </main>
      </div>

      <HubStatusBar
        workspaceName={activeWorkspace?.name ?? "默认项目"}
        hubVersion={hubVersion}
        hubLocked={hubLocked}
        connectionState={bot ? connectionStateByBot[bot.id] : undefined}
        workingBotCount={workingBotCount}
        queuedMessageCount={totalQueuedMessages}
        unreadActionCount={desktopCounts.unreadActionCount}
        shortcutHint={activeView === "chat" ? "Enter 发送/排队 · ⌘Enter 插队" : undefined}
      />

      {commandPaletteOpen && (
        <Suspense fallback={null}>
          <CommandPaletteModal
            open={commandPaletteOpen}
            workspaceName={activeWorkspace?.name ?? "当前项目"}
            bots={bots}
            tableRows={selectedTableRows}
            onClose={() => setCommandPaletteOpen(false)}
            onExecute={(action) => {
              if (action.type === "view") {
                setActiveView(action.view);
              } else if (action.type === "bot") {
                selectBot(action.botId);
                setActiveView("chat");
              } else if (action.type === "row") {
                void selectTable(effectiveWorkspaceId, action.tableId);
                void openTableRowDetail(effectiveWorkspaceId, action.tableId, action.rowId);
                setActiveView("tables");
              } else if (action.type === "blackboard") {
                setBlackboardOpen(true);
              }
            }}
          />
        </Suspense>
      )}

      {workspacePrOpen && (
        <Suspense fallback={null}>
          <RemoteChangesModal
            open={workspacePrOpen}
            workspaceId={effectiveWorkspaceId}
            initialTab="pr"
            hubLocked={hubLocked}
            onClose={() => setWorkspacePrOpen(false)}
          />
        </Suspense>
      )}

      {ttsSettingsOpen && (
        <Suspense fallback={null}>
          <TtsSettingsModal
            open={ttsSettingsOpen}
            onClose={() => setTtsSettingsOpen(false)}
          />
        </Suspense>
      )}

      {blackboardOpen && (
        <Suspense fallback={null}>
          <BlackboardModal
            open={blackboardOpen}
            workspaceId={effectiveWorkspaceId}
            currentBot={bot}
            allBots={bots}
            onClose={() => setBlackboardOpen(false)}
            onAfterCollab={async () => {
              await refreshBots();
              if (bot) {
                await refetchMessages(bot.id);
              }
            }}
          />
        </Suspense>
      )}

      <WorkspaceModal
        open={workspaceModalOpen}
        initialWorkspace={editingWorkspace}
        onClose={() => setWorkspaceModalOpen(false)}
        onSave={handleSaveWorkspace}
      />

      <BotContextMenu
        target={contextMenu}
        allBots={bots}
        workspaces={workspaces}
        channels={contextMenu ? (channelsByBot[contextMenu.bot.id] ?? []) : []}
        onClose={() => setContextMenu(null)}
        onRenameOrIdentity={(targetBot) => onOpenEdit(targetBot, 1)}
        onEditFramework={(targetBot) => onOpenEdit(targetBot, 2)}
        onOpenChannelBind={(targetBot, type) => onOpenBindChannel(targetBot, type)}
        onOpenFullDetails={(targetBot) => setInspectorBotId(targetBot.id)}
        onMoveTierOrManager={handleMoveTierOrManager}
        onMoveToWorkspace={handleMoveToWorkspace}
        onToggleStatus={(targetBot) => void toggleBotStatus(targetBot.id)}
        onDelete={(targetBot) => void deleteBot(targetBot.id)}
      />

      <BotInspectorModal
        open={Boolean(inspectorBot)}
        bot={inspectorBot}
        channels={inspectorBot ? (channelsByBot[inspectorBot.id] ?? []) : []}
        onClose={() => setInspectorBotId(null)}
        onEdit={() => {
          if (inspectorBot) {
            setInspectorBotId(null);
            onOpenEdit(inspectorBot, 1);
          }
        }}
        onDelete={() => {
          if (inspectorBot) void deleteBot(inspectorBot.id);
        }}
        onToggleStatus={() => {
          if (inspectorBot) void toggleBotStatus(inspectorBot.id);
        }}
        onBind={(type) => {
          if (inspectorBot) onOpenBindChannel(inspectorBot, type);
        }}
        onUnbind={(type) => {
          if (inspectorBot) void unbindChannel(inspectorBot.id, type);
        }}
        onAddProject={(proj) =>
          inspectorBot ? addProject(inspectorBot.id, proj) : Promise.resolve()
        }
        onDeleteProject={(projectId) =>
          inspectorBot ? deleteProject(inspectorBot.id, projectId) : Promise.resolve()
        }
        onToggleProject={(projectId) =>
          inspectorBot ? toggleProjectSelection(inspectorBot.id, projectId) : Promise.resolve()
        }
        onSetSelectedProjects={(ids) =>
          inspectorBot ? setSelectedProjects(inspectorBot.id, ids) : Promise.resolve()
        }
      />
    </div>
  );
}
