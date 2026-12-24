import { useMemo, useState } from "react";
import { FolderGit2, Plus } from "lucide-react";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { BotAssistantChat } from "./BotAssistantChat";
import { BotConfigPanel } from "./BotConfigPanel";
import { BotSidebar } from "./BotSidebar";
import type { BotChannelType, BotConfig } from "./catalog";
import { FolderPickerModal } from "./FolderPickerModal";
import {
  deriveBotsFromViews,
  deriveChannelsByBot,
  resolveSelectedBotId,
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
  const [tab, setTab] = useState<"config" | "chat">("config");
  const [quickPickerOpen, setQuickPickerOpen] = useState(false);

  const serverViews = useBotsStore((s) => s.serverViews);
  const selectedBotId = useBotsStore((s) => s.selectedBotId);
  const messagesByBot = useBotsStore((s) => s.messagesByBot);
  const loadingMessagesByBot = useBotsStore((s) => s.loadingMessagesByBot);
  const streamStateByBot = useBotsStore((s) => s.streamStateByBot);
  const connectionStateByBot = useBotsStore((s) => s.connectionStateByBot);

  const selectBot = useBotsStore((s) => s.selectBot);
  const deleteBot = useBotsStore((s) => s.deleteBot);
  const toggleBotStatus = useBotsStore((s) => s.toggleBotStatus);
  const unbindChannel = useBotsStore((s) => s.unbindChannel);
  const sendMessage = useBotsStore((s) => s.sendMessage);
  const interruptBot = useBotsStore((s) => s.interruptBot);
  const refetchMessages = useBotsStore((s) => s.refetchMessages);
  const addProject = useBotsStore((s) => s.addProject);
  const deleteProject = useBotsStore((s) => s.deleteProject);
  const switchProject = useBotsStore((s) => s.switchProject);

  const bots = useMemo(
    () => deriveBotsFromViews(serverViews, messagesByBot),
    [serverViews, messagesByBot],
  );
  const channelsByBot = useMemo(() => deriveChannelsByBot(serverViews), [serverViews]);
  const effectiveBotId = useMemo(
    () => resolveSelectedBotId(selectedBotId, serverViews),
    [selectedBotId, serverViews],
  );

  const bot = bots.find((item) => item.id === effectiveBotId) ?? bots[0] ?? null;
  const projects = bot?.projects ?? [];
  const activeProjectId = bot?.activeProjectId ?? projects[0]?.id ?? "";

  return (
    <div className="flex h-full w-full overflow-hidden">
      <BotSidebar
        bots={bots}
        selectedBotId={bot?.id ?? null}
        hubVersion={hubVersion}
        onSelect={selectBot}
        onCreate={onOpenCreate}
      />
      <main className="flex min-w-0 flex-1 flex-col">
        {!bot ? (
          <div className="grid h-full place-items-center text-xs text-[var(--text-4)]">
            暂无 Bot，点击左上角「+ 创建」
          </div>
        ) : (
          <>
            <div className="flex h-12 shrink-0 items-center gap-3 border-b border-white/[.05] px-4">
              <div className="min-w-0 truncate text-sm font-semibold">{bot.name}</div>
              {projects.length > 0 && (
                <div className="flex items-center gap-1 rounded-lg border border-white/[.08] bg-white/[.03] px-2 py-1">
                  <FolderGit2 className="size-3.5 shrink-0 text-emerald-400" />
                  <select
                    aria-label="切换当前项目"
                    value={activeProjectId}
                    onChange={(e) => void switchProject(bot.id, e.target.value)}
                    className="max-w-[180px] truncate bg-transparent text-xs text-foreground outline-none"
                  >
                    {projects.map((p) => (
                      <option key={p.id} value={p.id} className="bg-card text-foreground">
                        {p.name}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    title="添加项目"
                    onClick={() => setQuickPickerOpen(true)}
                    className="ml-0.5 rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <Plus className="size-3.5" />
                  </button>
                </div>
              )}
              <div className="flex-1" />
              <Tabs>
                <TabsList>
                  <TabsTrigger active={tab === "config"} onClick={() => setTab("config")}>
                    配置
                  </TabsTrigger>
                  <TabsTrigger active={tab === "chat"} onClick={() => setTab("chat")}>
                    对话
                  </TabsTrigger>
                </TabsList>
              </Tabs>
            </div>
            <div className="min-h-0 flex-1">
              {tab === "config" ? (
                <BotConfigPanel
                  bot={bot}
                  channels={channelsByBot[bot.id] ?? []}
                  onEdit={() => onOpenEdit(bot)}
                  onDelete={() => void deleteBot(bot.id)}
                  onToggleStatus={() => void toggleBotStatus(bot.id)}
                  onBind={(type) => onOpenBindChannel(bot, type)}
                  onUnbind={(type) => void unbindChannel(bot.id, type)}
                  onAddProject={(proj) => addProject(bot.id, proj)}
                  onDeleteProject={(projectId) => deleteProject(bot.id, projectId)}
                  onSwitchProject={(projectId) => switchProject(bot.id, projectId)}
                />
              ) : (
                <BotAssistantChat
                  botName={bot.name}
                  messages={bot.messages}
                  isLoading={!(bot.id in messagesByBot) || Boolean(loadingMessagesByBot[bot.id])}
                  isDisabled={bot.status !== "running"}
                  activeStream={streamStateByBot[bot.id]}
                  connectionState={connectionStateByBot[bot.id]}
                  onSend={(text) => sendMessage(bot.id, text)}
                  onInterrupt={() => interruptBot(bot.id)}
                  onRefetch={() => refetchMessages(bot.id)}
                />
              )}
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
    </div>
  );
}
