import { useState } from "react";
import { FolderGit2, Plus } from "lucide-react";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { BotChannelType, ServerBotChannel } from "@/bot_api";
import type { BotConfig } from "@/bot_store";
import { BotSidebar } from "./BotSidebar";
import { BotConfigPanel } from "./BotConfigPanel";
import { BotAssistantChat, type BotStreamViewState, type BotWsConnectionState } from "./BotAssistantChat";
import { FolderPickerModal } from "./FolderPickerModal";

export type { BotStreamViewState, BotWsConnectionState } from "./BotAssistantChat";

export interface BotsWorkbenchProps {
  bots: BotConfig[];
  selectedBotId: string | null;
  hubVersion: string;
  serverChannelsByBot: Record<string, ServerBotChannel[]>;
  loadingMessagesByBot?: Record<string, boolean>;
  streamStateByBot?: Record<string, BotStreamViewState>;
  connectionStateByBot?: Record<string, BotWsConnectionState>;
  onSelectBot: (id: string) => void;
  onOpenCreate: () => void;
  onOpenEdit: (bot: BotConfig, step?: 1 | 2 | 3) => void;
  onDeleteBot: (id: string) => void;
  onToggleStatus: (id: string) => void;
  onOpenBindChannel: (bot: BotConfig, type: BotChannelType) => void;
  onUnbindChannel: (botId: string, type: BotChannelType) => void;
  onSendTestMessage: (botId: string, text: string) => void;
  onInterruptBot?: (botId: string) => void;
  onRefetchMessages?: (botId: string) => Promise<void>;
  onAddProject?: (botId: string, project: { name: string; workingDir: string; activate: boolean }) => Promise<void>;
  onDeleteProject?: (botId: string, projectId: string) => Promise<void>;
  onSwitchProject?: (botId: string, projectId: string) => Promise<void>;
}

export function BotsWorkbench(props: BotsWorkbenchProps) {
  const [tab, setTab] = useState<"config" | "chat">("config");
  const [quickPickerOpen, setQuickPickerOpen] = useState(false);
  const bot = props.bots.find((item) => item.id === props.selectedBotId) ?? props.bots[0] ?? null;
  const projects = bot?.projects ?? [];
  const activeProjectId = bot?.activeProjectId ?? projects[0]?.id ?? "";

  return (
    <div className="flex h-full w-full overflow-hidden">
      <BotSidebar
        bots={props.bots}
        selectedBotId={bot?.id ?? null}
        hubVersion={props.hubVersion}
        onSelect={props.onSelectBot}
        onCreate={props.onOpenCreate}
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
              {projects.length > 0 && props.onSwitchProject && (
                <div className="flex items-center gap-1 rounded-lg border border-white/[.08] bg-white/[.03] px-2 py-1">
                  <FolderGit2 className="size-3.5 shrink-0 text-emerald-400" />
                  <select
                    aria-label="切换当前项目"
                    value={activeProjectId}
                    onChange={(e) => void props.onSwitchProject?.(bot.id, e.target.value)}
                    className="max-w-[180px] truncate bg-transparent text-xs text-foreground outline-none"
                  >
                    {projects.map((p) => (
                      <option key={p.id} value={p.id} className="bg-card text-foreground">
                        {p.name}
                      </option>
                    ))}
                  </select>
                  {props.onAddProject && (
                    <button
                      type="button"
                      title="添加项目"
                      onClick={() => setQuickPickerOpen(true)}
                      className="ml-0.5 rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <Plus className="size-3.5" />
                    </button>
                  )}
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
                  channels={props.serverChannelsByBot[bot.id] ?? []}
                  onEdit={() => props.onOpenEdit(bot)}
                  onDelete={() => props.onDeleteBot(bot.id)}
                  onToggleStatus={() => props.onToggleStatus(bot.id)}
                  onBind={(type) => props.onOpenBindChannel(bot, type)}
                  onUnbind={(type) => props.onUnbindChannel(bot.id, type)}
                  onAddProject={
                    props.onAddProject ? (proj) => props.onAddProject!(bot.id, proj) : undefined
                  }
                  onDeleteProject={
                    props.onDeleteProject ? (projectId) => props.onDeleteProject!(bot.id, projectId) : undefined
                  }
                  onSwitchProject={
                    props.onSwitchProject ? (projectId) => props.onSwitchProject!(bot.id, projectId) : undefined
                  }
                />
              ) : (
                <BotAssistantChat
                  botName={bot.name}
                  messages={bot.messages}
                  isLoading={Boolean(props.loadingMessagesByBot?.[bot.id])}
                  isDisabled={bot.status !== "running"}
                  activeStream={props.streamStateByBot?.[bot.id]}
                  connectionState={props.connectionStateByBot?.[bot.id]}
                  onSend={(text) => props.onSendTestMessage(bot.id, text)}
                  onInterrupt={() => props.onInterruptBot?.(bot.id)}
                  onRefetch={() => props.onRefetchMessages?.(bot.id)}
                />
              )}
            </div>
            {props.onAddProject && (
              <FolderPickerModal
                open={quickPickerOpen}
                initialPath={bot.frameworkConfig.workingDir || "~/代码"}
                onClose={() => setQuickPickerOpen(false)}
                onConfirm={(proj) => props.onAddProject!(bot.id, proj)}
              />
            )}
          </>
        )}
      </main>
    </div>
  );
}
