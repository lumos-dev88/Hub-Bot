import { useMemo, useState } from "react";
import { Check, FolderGit2, Plus } from "lucide-react";
import { Avatar } from "@/icons";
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
  onOpenCreate: () => void;
  onOpenEdit: (bot: BotConfig, step?: 1 | 2) => void;
  onOpenBindChannel: (bot: BotConfig, type: BotChannelType) => void;
}

export function BotsWorkbench({
  hubVersion,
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
    <div className="flex h-full w-full overflow-hidden">
      <BotSidebar
        workspaces={workspaces}
        selectedWorkspaceId={effectiveWorkspaceId}
        bots={bots}
        selectedBotId={bot?.id ?? null}
        hubVersion={hubVersion}
        totalUnreadMails={totalUnreadMails}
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
        onSelect={selectBot}
        onCreate={onOpenCreate}
        onOpenSwarmInbox={() => setBlackboardOpen(true)}
        onOpenContextMenu={(targetBot, x, y) => setContextMenu({ bot: targetBot, x, y })}
      />

      <main className="flex min-w-0 flex-1 flex-col bg-background">
        {!bot ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
            <div className="text-sm font-medium text-[var(--text-1)]">
              项目「{activeWorkspace?.name ?? "当前项目"}」暂无 Agent
            </div>
            <div className="max-w-sm text-xs leading-relaxed text-[var(--text-4)]">
              该项目空间与其他项目完全隔离，会话记忆、信箱与任务看板互不串线。
            </div>
            <button
              type="button"
              onClick={onOpenCreate}
              className="mt-1 rounded-full bg-[#0071e3] px-4 py-1.5 text-xs font-medium text-white transition-colors hover:bg-[#0077ed]"
            >
              + 在此项目创建第一个 Agent
            </button>
          </div>
        ) : (
          <>
            {/* Minimal Koda-style Chat Header: Name on Left, Per-Agent Avatar Trigger on Right (NO Global Mode Switch Tabs!) */}
            <div className="flex h-12 shrink-0 items-center gap-2.5 border-b border-white/[.05] px-5">
              <div className="min-w-0 truncate text-sm font-semibold text-[var(--text-0)]">
                {bot.name}
              </div>

              <div
                className="flex min-w-0 items-center gap-1 overflow-x-auto py-1"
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
                      className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-0.5 font-mono text-[11px] transition-colors ${
                        checked
                          ? "border-sky-500/40 bg-sky-500/15 text-sky-200"
                          : "border-white/[.08] bg-white/[.03] text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {checked ? (
                        <Check className="size-3 text-sky-400" />
                      ) : (
                        <FolderGit2 className="size-3 opacity-60" />
                      )}
                      <span className="max-w-[120px] truncate">{p.name}</span>
                    </button>
                  );
                })}
                {selectedProjectIds.length === 0 && (
                  <span className="shrink-0 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-0.5 text-[11px] text-emerald-200">
                    全局访问
                  </span>
                )}
                <button
                  type="button"
                  title="添加引导文件夹"
                  onClick={() => setQuickPickerOpen(true)}
                  className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-white/[.08] bg-white/[.03] px-2 py-0.5 text-[11px] text-sky-300 transition-colors hover:bg-white/[.07]"
                >
                  <Plus className="size-3" />
                  <span>文件夹</span>
                </button>
              </div>

              <div className="flex-1" />

              {/* Top-right Per-Agent Avatar Button (Koda Benchmark Style: Click opens THIS Agent's menu) */}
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
            </div>

            <div className="min-h-0 flex-1">
              <BotAssistantChat
                botName={bot.name}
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

            <BlackboardModal
              open={blackboardOpen}
              workspaceId={effectiveWorkspaceId}
              currentBot={bot}
              allBots={bots}
              onClose={() => setBlackboardOpen(false)}
              onAfterCollab={async () => {
                await refreshBots();
                await refetchMessages(bot.id);
              }}
            />
          </>
        )}
      </main>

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
