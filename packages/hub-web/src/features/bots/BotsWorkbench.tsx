import { useEffect, useMemo, useState } from "react";
import { Check, FolderGit2, Layers, Plus } from "lucide-react";
import { Avatar } from "@/icons";
import { ActionsView } from "@/features/desktop/ActionsView";
import { MyDayView } from "@/features/desktop/MyDayView";
import { ProjectTablesView } from "@/features/desktop/ProjectTablesView";
import { useDesktopStore } from "@/features/desktop/useDesktopStore";
import { apiUpdateBot } from "./api";
import { BlackboardModal } from "./BlackboardModal";
import { BotAssistantChat } from "./BotAssistantChat";
import {
  BotContextMenu,
  BotInspectorModal,
  type AgentContextMenuTarget,
} from "./BotContextMenu";
import { BotSidebar } from "./BotSidebar";
import {
  DEFAULT_WORKSPACE_ID,
  formatModelLabel,
  type BotChannelType,
  type BotConfig,
  type BotRoleTier,
  type WorkspaceDraft,
  type WorkspaceRecord,
} from "./catalog";
import { FolderPickerModal } from "./FolderPickerModal";
import { WorkspaceModal } from "./WorkspaceSwitcher";
import {
  deriveBotsFromViews,
  deriveChannelsByBot,
  resolveSelectedBotId,
  resolveSelectedWorkspaceId,
  useBotsStore,
} from "./useBotsStore";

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
  const [contextMenu, setContextMenu] = useState<AgentContextMenuTarget | null>(null);
  const [inspectorBotId, setInspectorBotId] = useState<string | null>(null);
  const [workspaceModalOpen, setWorkspaceModalOpen] = useState(false);
  const [editingWorkspace, setEditingWorkspace] = useState<WorkspaceRecord | null>(null);

  const workspaces = useBotsStore((s) => s.workspaces);
  const selectedWorkspaceId = useBotsStore((s) => s.selectedWorkspaceId);
  const serverViews = useBotsStore((s) => s.serverViews);
  const selectedBotId = useBotsStore((s) => s.selectedBotId);
  const messagesByBot = useBotsStore((s) => s.messagesByBot);
  const loadingMessagesByBot = useBotsStore((s) => s.loadingMessagesByBot);
  const streamStateByBot = useBotsStore((s) => s.streamStateByBot);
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
  const refetchMessages = useBotsStore((s) => s.refetchMessages);
  const refreshBots = useBotsStore((s) => s.refreshBots);
  const addProject = useBotsStore((s) => s.addProject);
  const deleteProject = useBotsStore((s) => s.deleteProject);
  const setSelectedProjects = useBotsStore((s) => s.setSelectedProjects);
  const toggleProjectSelection = useBotsStore((s) => s.toggleProjectSelection);

  const activeView = useDesktopStore((s) => s.activeView);
  const setActiveView = useDesktopStore((s) => s.setActiveView);
  const desktopCounts = useDesktopStore((s) => s.counts);
  const selectTable = useDesktopStore((s) => s.selectTable);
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

  // Connect workspace-scoped global SSE (`GET /api/events?workspaceId=<id>`)
  useEffect(
    () =>
      connectWorkspaceEvents(effectiveWorkspaceId, {
        onWorkspaceUpdated: () => void refreshBots(),
      }),
    [effectiveWorkspaceId, connectWorkspaceEvents, refreshBots],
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
    <div className="flex h-full w-full overflow-hidden bg-[#FFFFFF]">
      <BotSidebar
        workspaces={workspaces}
        selectedWorkspaceId={effectiveWorkspaceId}
        bots={bots}
        selectedBotId={bot?.id ?? null}
        activeView={activeView}
        desktopCounts={desktopCounts}
        streamStateByBot={streamStateByBot}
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
      />

      <main className="flex min-w-0 flex-1 flex-col bg-[#FFFFFF]">
        {activeView === "actions" ? (
          <ActionsView
            workspaceId={effectiveWorkspaceId}
            workspaceName={activeWorkspace?.name ?? "当前项目"}
            onNavigateToTable={(tableId) => {
              void selectTable(effectiveWorkspaceId, tableId);
              setActiveView("tables");
            }}
          />
        ) : activeView === "my-day" ? (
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
        ) : activeView === "tables" ? (
          <ProjectTablesView
            workspaceId={effectiveWorkspaceId}
            workspaceName={activeWorkspace?.name ?? "当前项目"}
            onNavigateToBot={(botId) => {
              selectBot(botId);
              setActiveView("chat");
            }}
            onOpenBlackboard={() => setBlackboardOpen(true)}
          />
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
              </div>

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

              <div className="flex-1" />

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

            <div className="min-h-0 flex-1">
              <BotAssistantChat
                botName={bot.name}
                botRoleSubtitle={botSubtitle}
                messages={bot.messages}
                projects={projects}
                selectedProjectIds={selectedProjectIds}
                isLoading={!(bot.id in messagesByBot) || Boolean(loadingMessagesByBot[bot.id])}
                isDisabled={bot.status !== "running"}
                activeStream={streamStateByBot[bot.id]}
                connectionState={connectionStateByBot[bot.id]}
                onSend={(text) => sendMessage(bot.id, text)}
                onInterrupt={() => interruptBot(bot.id)}
                onRefetch={() => refetchMessages(bot.id)}
                onToggleProject={(projectId) => void toggleProjectSelection(bot.id, projectId)}
                onClearProjects={() => void setSelectedProjects(bot.id, [])}
                onOpenAddFolder={() => setQuickPickerOpen(true)}
                onOpenBlackboard={() => setBlackboardOpen(true)}
              />
            </div>

            <FolderPickerModal
              open={quickPickerOpen}
              initialPath={bot.frameworkConfig.workingDir || "~/代码"}
              onClose={() => setQuickPickerOpen(false)}
              onConfirm={(proj) => addProject(bot.id, proj)}
            />
          </>
        )}
      </main>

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
