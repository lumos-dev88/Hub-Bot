import { useState } from "react";
import {
  AlertCircle,
  ChevronRight,
  Cpu,
  Folder,
  GitBranch,
  Pencil,
  Play,
  Plug,
  Plus,
  RefreshCw,
  RotateCw,
  Server,
  Square,
  Trash2,
} from "lucide-react";
import { BotChatPanel } from "@/components/BotChatPanel";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  botStatusMeta,
  formatUptime,
  frameworkDisplayLabel,
  hasHubTunnelMcp,
  isHubTunnelMcpUrl,
} from "@/lib/format";
import type {
  NodeBotView,
  NodeChatMessage,
  NodeInfo,
  NodeWsConnectionState,
} from "@/lib/types";
import { cn } from "@/lib/utils";
import {
  createEmptyStreamState,
  type BotStreamState,
} from "@/store/useNodeStore";

export interface BotsConsoleViewProps {
  nodeInfo: NodeInfo | null;
  bots: NodeBotView[];
  selectedBotId: string | null;
  messagesByBot: Record<string, NodeChatMessage[]>;
  messagesLoadingByBot: Record<string, boolean>;
  streamByBot: Record<string, BotStreamState>;
  botWsStateByBot: Record<string, NodeWsConnectionState>;
  busyBotIds: Record<string, boolean>;
  wsState: NodeWsConnectionState;
  onRefresh: () => void;
  onCreateBot: () => void;
  onEditBot: (botView: NodeBotView) => void;
  onDeleteBot: (botId: string) => Promise<void>;
  onStartBot: (botId: string) => void;
  onStopBot: (botId: string) => void;
  onRestartBot: (botId: string) => void;
  onOpenChat: (botId: string) => void;
  onCloseChat: () => void;
  onSendPrompt: (botId: string, text: string) => Promise<boolean>;
  onInterruptBot: (botId: string) => Promise<void>;
}

export function BotsConsoleView({
  nodeInfo,
  bots,
  selectedBotId,
  messagesByBot,
  messagesLoadingByBot,
  streamByBot,
  botWsStateByBot,
  busyBotIds,
  wsState,
  onRefresh,
  onCreateBot,
  onEditBot,
  onDeleteBot,
  onStartBot,
  onStopBot,
  onRestartBot,
  onOpenChat,
  onCloseChat,
  onSendPrompt,
  onInterruptBot,
}: BotsConsoleViewProps) {
  const [pendingDelete, setPendingDelete] = useState<NodeBotView | null>(null);
  const [deleting, setDeleting] = useState(false);

  const selectedBotView = selectedBotId
    ? bots.find((item) => item.bot.id === selectedBotId) ?? null
    : null;

  if (selectedBotView) {
    const botId = selectedBotView.bot.id;
    return (
      <BotChatPanel
        botView={selectedBotView}
        messages={messagesByBot[botId] ?? []}
        loadingMessages={Boolean(messagesLoadingByBot[botId])}
        stream={streamByBot[botId] ?? createEmptyStreamState()}
        wsState={botWsStateByBot[botId] ?? wsState}
        busy={Boolean(busyBotIds[botId])}
        onBack={onCloseChat}
        onEdit={onEditBot}
        onStart={onStartBot}
        onStop={onStopBot}
        onRestart={onRestartBot}
        onSend={(text) => onSendPrompt(botId, text)}
        onInterrupt={() => onInterruptBot(botId)}
      />
    );
  }

  const runningCount = bots.filter(
    (item) => item.runtime.status === "running",
  ).length;
  const readyFrameworkCount = (nodeInfo?.detectedFrameworks ?? []).filter(
    (fw) => fw.id !== "custom" && fw.available,
  ).length;

  const handleConfirmDelete = async () => {
    if (!pendingDelete || deleting) return;
    setDeleting(true);
    try {
      await onDeleteBot(pendingDelete.bot.id);
      setPendingDelete(null);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="h-full overflow-y-auto bg-white">
      <div className="mx-auto w-full max-w-[1040px] px-7 py-7">
        {/* Two-Tone Page Header */}
        <header className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-[26px] font-semibold leading-[32px] text-[#1D1D1F]">
              本机 Bots。
              <span className="t-soft font-normal">
                {" "}
                单设备独立并发，零断连切换调试。
              </span>
            </h1>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="secondary" size="sm" onClick={onRefresh}>
              <RefreshCw className="h-3.5 w-3.5" />
              <span>刷新</span>
            </Button>
            <Button variant="primary" size="sm" onClick={onCreateBot}>
              <Plus className="h-3.5 w-3.5" strokeWidth={2.2} />
              <span>新建 Bot</span>
            </Button>
          </div>
        </header>

        {/* Compact Single-Row Telemetry Strip (#F5F5F7 on #FFFFFF, no nested cards) */}
        <section
          aria-label="本机节点概览"
          className="mt-5 grid grid-cols-2 gap-4 rounded-[16px] bg-[#F5F5F7] px-5 py-4 sm:grid-cols-4"
        >
          <div>
            <div className="text-[12px] text-[#6E6E73]">运行中 Bots</div>
            <div className="mt-1 text-[22px] font-semibold leading-[26px] text-[#1D1D1F] num">
              {runningCount}
              <span className="ml-1 text-[14px] font-normal text-[#86868B]">
                / {bots.length}
              </span>
            </div>
          </div>

          <div>
            <div className="text-[12px] text-[#6E6E73]">已就绪 ACP 框架</div>
            <div className="mt-1 text-[22px] font-semibold leading-[26px] text-[#1D1D1F] num">
              {readyFrameworkCount}
            </div>
          </div>

          <div>
            <div className="text-[12px] text-[#6E6E73]">节点运行时长</div>
            <div className="mt-1 font-mono text-[18px] font-semibold leading-[26px] text-[#1D1D1F] num">
              {formatUptime(nodeInfo?.uptimeSec)}
            </div>
          </div>

          <div className="min-w-0">
            <div className="text-[12px] text-[#6E6E73]">节点数据目录</div>
            <div
              className="mt-1.5 truncate font-mono text-[12.5px] text-[#424245]"
              title={nodeInfo?.dataDir}
            >
              {nodeInfo?.dataDir || "~/.hub-node"}
            </div>
          </div>
        </section>

        {/* Bot Cards Grid */}
        {bots.length === 0 ? (
          <div className="mt-8 flex flex-col items-center justify-center rounded-[20px] bg-[#F5F5F7] px-6 py-16 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-full bg-white text-[#1D1D1F] shadow-[var(--sh-card)]">
              <Cpu className="h-5 w-5" strokeWidth={1.75} />
            </div>
            <h2 className="mt-4 text-[19px] font-semibold text-[#1D1D1F]">
              这台设备还没有创建 Bot
            </h2>
            <p className="mt-1.5 max-w-md text-[13.5px] leading-[21px] text-[#6E6E73]">
              可为每个项目目录创建独立 ACP Bot（支持 Antigravity、OpenCode 或任意自定义命令行）。
            </p>
            <Button
              variant="primary"
              className="mt-5"
              onClick={onCreateBot}
            >
              <Plus className="h-4 w-4" strokeWidth={2.2} />
              <span>创建第一个 Bot</span>
            </Button>
          </div>
        ) : (
          <div className="mt-6 grid grid-cols-1 gap-3.5 xl:grid-cols-2">
            {bots.map((item) => {
              const { bot, runtime } = item;
              const busy = Boolean(busyBotIds[bot.id]);
              const stream = streamByBot[bot.id];
              const isStreaming =
                Boolean(stream?.isStreaming) || runtime.activeTurns > 0;
              const isRunning = runtime.status === "running";
              const statusInfo = botStatusMeta(runtime.status);
              const hasTunnelMcp = hasHubTunnelMcp(bot.mcpServers);
              const customMcpCount = (bot.mcpServers ?? []).filter(
                (srv) => !isHubTunnelMcpUrl(srv.url),
              ).length;

              return (
                <article
                  key={bot.id}
                  className="flex flex-col justify-between rounded-[16px] bg-[#F5F5F7] p-5 transition-colors hover:bg-[#EFEFF4]"
                >
                  <div>
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <h2 className="truncate text-[16px] font-semibold text-[#1D1D1F]">
                            {bot.name}
                          </h2>
                          <span className="shrink-0 rounded-full bg-white/80 px-2 py-0.5 text-[11.5px] font-medium text-[#6E6E73]">
                            {frameworkDisplayLabel(bot.framework)}
                          </span>
                        </div>
                        {bot.description ? (
                          <p className="mt-1 line-clamp-1 text-[13px] text-[#6E6E73]">
                            {bot.description}
                          </p>
                        ) : null}
                      </div>

                      {/* Status badge */}
                      {isStreaming ? (
                        <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--live-bg)] px-2.5 py-0.5 text-[11.5px] font-medium text-[var(--live-ink)]">
                          <span className="h-1.5 w-1.5 rounded-full bg-[#007AFF] live-dot" />
                          <span>执行中</span>
                        </span>
                      ) : (
                        <span
                          className={cn(
                            "inline-flex shrink-0 items-center rounded-full px-2.5 py-0.5 text-[11.5px] font-medium",
                            statusInfo.tone === "ok" &&
                              "bg-[#EAF6ED] text-[#1D7D38]",
                            statusInfo.tone === "warn" &&
                              "bg-[#FFF4E5] text-[#B64400]",
                            statusInfo.tone === "err" &&
                              "bg-[#FFF0F1] text-[#D70015]",
                            statusInfo.tone === "muted" &&
                              "bg-[#E8E8ED] text-[#6E6E73]",
                          )}
                        >
                          {statusInfo.label}
                        </span>
                      )}
                    </div>

                    <div className="mt-3.5 space-y-1.5 text-[12.5px] text-[#424245]">
                      <div className="flex items-center gap-1.5">
                        <Folder className="h-3.5 w-3.5 shrink-0 text-[#86868B]" />
                        <span
                          className="truncate font-mono text-[12px]"
                          title={bot.workingDir}
                        >
                          {bot.workingDir}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[12px] text-[#6E6E73] num">
                        {(runtime.gitBranch ||
                          (typeof runtime.gitDirtyCount === "number" &&
                            runtime.gitDirtyCount > 0)) && (
                          <span className="inline-flex items-center gap-1.5 rounded-full bg-white/85 px-2 py-0.5 text-[11.5px] text-[#424245]">
                            <GitBranch className="h-3 w-3 shrink-0 text-[#86868B]" />
                            {runtime.gitBranch ? (
                              <span className="max-w-[140px] truncate font-mono">
                                {runtime.gitBranch}
                              </span>
                            ) : null}
                            {typeof runtime.gitDirtyCount === "number" &&
                              runtime.gitDirtyCount > 0 && (
                                <span className="font-medium text-[#B64400]">
                                  {runtime.gitBranch ? "· " : ""}
                                  {runtime.gitDirtyCount} 处改动
                                </span>
                              )}
                          </span>
                        )}
                        {(runtime.currentModelId || bot.model) && (
                          <span className="font-mono">
                            模型 {runtime.currentModelId || bot.model}
                          </span>
                        )}
                        {runtime.pid ? (
                          <span className="font-mono">PID {runtime.pid}</span>
                        ) : null}
                        {hasTunnelMcp && (
                          <span
                            title="已通过 /ws/node 隧道安全代理至中心 Hub，本机零明文令牌"
                            className="inline-flex items-center gap-1 rounded-full bg-white/85 px-2 py-0.5 text-[11.5px] font-medium text-[#424245]"
                          >
                            <Plug className="h-3 w-3 shrink-0 text-[#6E6E73]" />
                            <span>Hub MCP · 经隧道代理</span>
                          </span>
                        )}
                        {customMcpCount > 0 && (
                          <span className="inline-flex items-center gap-1">
                            <Server className="h-3 w-3 text-[#86868B]" />
                            {customMcpCount} 个 MCP
                          </span>
                        )}
                      </div>
                    </div>

                    {runtime.status === "error" && runtime.lastError && (
                      <div className="mt-3 flex items-start gap-1.5 rounded-[10px] bg-[#FFF0F1] px-3 py-2 text-[12px] text-[#D70015]">
                        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span className="line-clamp-2 break-words">
                          {runtime.lastError}
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Action Footer */}
                  <div className="mt-4 flex items-center justify-between border-t border-[#E4E4EA] pt-3.5">
                    <button
                      type="button"
                      onClick={() => onOpenChat(bot.id)}
                      className="inline-flex cursor-pointer items-center gap-0.5 text-[13.5px] font-medium text-[#0066CC] transition-opacity hover:opacity-75"
                    >
                      <span>调试对话</span>
                      <ChevronRight className="h-4 w-4" />
                    </button>

                    <div className="flex items-center gap-1">
                      {!isRunning ? (
                        <Button
                          variant="outline"
                          size="xs"
                          disabled={busy}
                          onClick={() => onStartBot(bot.id)}
                        >
                          <Play className="h-3 w-3" />
                          <span>启动</span>
                        </Button>
                      ) : (
                        <>
                          <Button
                            variant="ghost"
                            size="icon"
                            disabled={busy}
                            title="重启 Bot"
                            aria-label={`重启 ${bot.name}`}
                            onClick={() => onRestartBot(bot.id)}
                          >
                            <RotateCw
                              className={cn("h-3.5 w-3.5", busy && "animate-spin")}
                            />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            disabled={busy}
                            title="停止 Bot"
                            aria-label={`停止 ${bot.name}`}
                            onClick={() => onStopBot(bot.id)}
                          >
                            <Square className="h-3.5 w-3.5" />
                          </Button>
                        </>
                      )}

                      <Button
                        variant="ghost"
                        size="icon"
                        disabled={busy}
                        title="编辑配置"
                        aria-label={`编辑 ${bot.name}`}
                        onClick={() => onEditBot(item)}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>

                      <Button
                        variant="ghost"
                        size="icon"
                        disabled={busy}
                        title="删除 Bot"
                        aria-label={`删除 ${bot.name}`}
                        onClick={() => setPendingDelete(item)}
                        className="hover:bg-[#FFF0F1] hover:text-[#D70015]"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>

      {/* Delete Bot Confirmation Dialog */}
      <AlertDialog
        open={Boolean(pendingDelete)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !deleting) setPendingDelete(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              删除 Bot「{pendingDelete?.bot.name}」？
            </AlertDialogTitle>
            <AlertDialogDescription>
              将优雅终止该 Bot 的本机进程树，并清理其在节点数据目录下的会话与消息记录（不会删除你的项目工作目录）。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel asChild>
              <Button variant="secondary" disabled={deleting}>
                取消
              </Button>
            </AlertDialogCancel>
            <AlertDialogAction asChild>
              <Button
                variant="destructive"
                disabled={deleting}
                onClick={(e) => {
                  e.preventDefault();
                  void handleConfirmDelete();
                }}
              >
                {deleting ? "正在删除…" : "确认删除"}
              </Button>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
