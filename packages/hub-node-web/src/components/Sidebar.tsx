import {
  Bot,
  Cpu,
  Plus,
  ScrollText,
  SlidersHorizontal,
  Wifi,
  WifiOff,
} from "lucide-react";
import {
  formatUptime,
  frameworkDisplayLabel,
  uplinkStatusMeta,
} from "@/lib/format";
import type {
  MainViewId,
  NodeBotView,
  NodeInfo,
  NodeWsConnectionState,
} from "@/lib/types";
import { cn } from "@/lib/utils";
import type { BotStreamState } from "@/store/useNodeStore";

export interface SidebarProps {
  nodeInfo: NodeInfo | null;
  bots: NodeBotView[];
  activeView: MainViewId;
  selectedBotId: string | null;
  wsState: NodeWsConnectionState;
  errorLogCount: number;
  streamByBot: Record<string, BotStreamState>;
  onSelectView: (view: MainViewId) => void;
  onSelectBot: (botId: string) => void;
  onCreateBot: () => void;
}

export function Sidebar({
  nodeInfo,
  bots,
  activeView,
  selectedBotId,
  wsState,
  errorLogCount,
  streamByBot,
  onSelectView,
  onSelectBot,
  onCreateBot,
}: SidebarProps) {
  const runningCount =
    nodeInfo?.botStats.running ??
    bots.filter((item) => item.runtime.status === "running").length;
  const totalCount = nodeInfo?.botStats.total ?? bots.length;
  const uplinkMeta = uplinkStatusMeta(nodeInfo?.hubUplink.status ?? "disabled");

  const isWsDegraded = wsState === "reconnecting" || wsState === "closed";

  const navItems: ReadonlyArray<{
    id: MainViewId;
    label: string;
    icon: typeof Cpu;
    badge?: string | number;
    badgeTone?: "muted" | "err";
  }> = [
    {
      id: "bots",
      label: "概览与 Bots",
      icon: Cpu,
      badge: totalCount,
      badgeTone: "muted",
    },
    {
      id: "logs",
      label: "实时日志",
      icon: ScrollText,
      badge: errorLogCount > 0 ? errorLogCount : undefined,
      badgeTone: "err",
    },
    {
      id: "settings",
      label: "节点设置",
      icon: SlidersHorizontal,
    },
  ];

  return (
    <aside
      aria-label="设备控制导航"
      className="flex h-full w-[252px] shrink-0 flex-col bg-[#F5F5F7] px-3 py-4 select-none"
    >
      {/* Node Status Card (white card on #F5F5F7 with soft shadow) */}
      <div className="mb-4 rounded-[14px] bg-white p-3.5 shadow-[var(--sh-card)]">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="truncate text-[14px] font-semibold leading-[19px] text-[#1D1D1F]">
              {nodeInfo?.name || "Hub-Node"}
            </div>
            <div className="mt-0.5 truncate text-[12px] text-[#6E6E73]">
              {nodeInfo
                ? `${nodeInfo.hostname} · ${nodeInfo.os}/${nodeInfo.arch}`
                : "正在连接本机守护进程…"}
            </div>
          </div>

          {isWsDegraded ? (
            <span
              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[#FFF4E5] px-2 py-0.5 text-[11px] font-medium text-[#B64400]"
              title="本地控制通道重连中"
            >
              <WifiOff className="h-3 w-3" />
              <span>{wsState === "reconnecting" ? "重连" : "离线"}</span>
            </span>
          ) : (
            <span className="shrink-0 font-mono text-[11px] text-[#86868B] num">
              {nodeInfo?.version ? `v${nodeInfo.version.replace(/^v/, "")}` : "—"}
            </span>
          )}
        </div>

        <div className="mt-3 flex items-center justify-between border-t border-[#F0F0F4] pt-2.5">
          <span className="text-[12px] text-[#6E6E73] num">
            运行中{" "}
            <strong className="font-semibold text-[#1D1D1F]">
              {runningCount}
            </strong>
            <span className="text-[#86868B]"> / {totalCount}</span>
          </span>

          <button
            type="button"
            onClick={() => onSelectView("settings")}
            title={uplinkMeta.label}
            className={cn(
              "inline-flex cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium transition-opacity hover:opacity-80",
              uplinkMeta.tone === "ok" && "bg-[#EAF6ED] text-[#1D7D38]",
              uplinkMeta.tone === "warn" && "bg-[#FFF4E5] text-[#B64400]",
              uplinkMeta.tone === "err" && "bg-[#FFF0F1] text-[#D70015]",
              uplinkMeta.tone === "muted" && "bg-[#F5F5F7] text-[#6E6E73]",
            )}
          >
            {uplinkMeta.tone === "ok" && <Wifi className="h-3 w-3" />}
            {uplinkMeta.tone === "err" && (
              <span className="h-1.5 w-1.5 rounded-full bg-[#D70015]" />
            )}
            {uplinkMeta.tone === "warn" && (
              <span className="h-1.5 w-1.5 rounded-full bg-[#B64400]" />
            )}
            <span>{uplinkMeta.shortLabel}</span>
          </button>
        </div>
      </div>

      {/* Primary Navigation */}
      <nav aria-label="主视图切换" className="space-y-1">
        {navItems.map((item) => {
          const Icon = item.icon;
          const isActive =
            activeView === item.id &&
            !(item.id === "bots" && selectedBotId !== null);
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectView(item.id)}
              aria-current={isActive ? "page" : undefined}
              className={cn(
                "flex w-full cursor-pointer items-center justify-between rounded-[11px] px-3 py-2 text-[13.5px] font-medium transition-all duration-150",
                isActive
                  ? "bg-white text-[#1D1D1F] shadow-[var(--sh-card)]"
                  : "text-[#424245] hover:bg-[#EBEBF0]/80 hover:text-[#1D1D1F]",
              )}
            >
              <span className="flex items-center gap-2.5">
                <Icon
                  className={cn(
                    "h-4 w-4",
                    isActive ? "text-[#007AFF]" : "text-[#6E6E73]",
                  )}
                  strokeWidth={1.85}
                />
                <span>{item.label}</span>
              </span>
              {item.badge !== undefined && (
                <span
                  className={cn(
                    "rounded-full px-1.5 py-0.5 text-[11px] font-medium num",
                    item.badgeTone === "err"
                      ? "bg-[#FFF0F1] text-[#D70015]"
                      : "text-[#86868B]",
                  )}
                >
                  {item.badge}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      {/* Local Bots Quick Switcher */}
      <div className="mt-5 flex min-h-0 flex-1 flex-col">
        <div className="mb-1.5 flex items-center justify-between px-3">
          <span className="text-[11.5px] font-semibold text-[#86868B]">
            本机 Bots
          </span>
          <button
            type="button"
            onClick={onCreateBot}
            aria-label="新建本机 Bot"
            title="新建本机 Bot"
            className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[7px] text-[#6E6E73] transition-colors hover:bg-[#E8E8ED] hover:text-[#1D1D1F]"
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={2.2} />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-1 overflow-y-auto pr-0.5">
          {bots.length === 0 ? (
            <div className="px-3 py-4 text-[12.5px] leading-[18px] text-[#86868B]">
              尚无本机 Bot，点击右上角「+」创建。
            </div>
          ) : (
            bots.map((item) => {
              const isSelected =
                activeView === "bots" && selectedBotId === item.bot.id;
              const stream = streamByBot[item.bot.id];
              const isStreaming =
                Boolean(stream?.isStreaming) || item.runtime.activeTurns > 0;
              const status = item.runtime.status;

              return (
                <button
                  key={item.bot.id}
                  type="button"
                  onClick={() => onSelectBot(item.bot.id)}
                  aria-current={isSelected ? "page" : undefined}
                  className={cn(
                    "group flex w-full cursor-pointer items-center justify-between gap-2 rounded-[11px] px-3 py-2 text-left transition-all duration-150",
                    isSelected
                      ? "bg-white text-[#1D1D1F] shadow-[var(--sh-card)]"
                      : "text-[#424245] hover:bg-[#EBEBF0]/80 hover:text-[#1D1D1F]",
                  )}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Bot
                      className={cn(
                        "h-4 w-4 shrink-0",
                        isSelected
                          ? "text-[#007AFF]"
                          : status === "error"
                            ? "text-[#D70015]"
                            : "text-[#86868B]",
                      )}
                      strokeWidth={1.85}
                    />
                    <div className="min-w-0">
                      <div className="truncate text-[13px] font-medium leading-[17px]">
                        {item.bot.name}
                      </div>
                      <div className="truncate text-[11px] leading-[15px] text-[#86868B]">
                        {frameworkDisplayLabel(item.bot.framework)}
                      </div>
                    </div>
                  </div>

                  {/* Zero-noise status rule: quiet when idle/running; mark ONLY active turn, error, starting, or stopped */}
                  <div className="shrink-0">
                    {isStreaming ? (
                      <span
                        className="inline-flex h-2 w-2 rounded-full bg-[#007AFF] live-dot"
                        title="正在执行对话回合"
                      />
                    ) : status === "error" ? (
                      <span
                        className="inline-flex h-2 w-2 rounded-full bg-[#D70015]"
                        title={item.runtime.lastError || "运行异常"}
                      />
                    ) : status === "starting" ? (
                      <span
                        className="inline-flex h-2 w-2 rounded-full bg-[#B64400]"
                        title="启动中"
                      />
                    ) : status === "stopped" ? (
                      <span className="text-[11px] text-[#86868B]">已停止</span>
                    ) : null}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* Footer Meta */}
      <div className="mt-3 flex items-center justify-between border-t border-[#E8E8ED] px-2 pt-3 text-[11.5px] text-[#86868B]">
        <span className="truncate font-mono">
          {nodeInfo?.listenAddr || "127.0.0.1:9910"}
        </span>
        <span className="shrink-0 font-mono num">
          {formatUptime(nodeInfo?.uptimeSec)}
        </span>
      </div>
    </aside>
  );
}
