import { Lock } from "lucide-react";
import type { BotWsConnectionState } from "../bots/useBotsStore";

export interface HubStatusBarProps {
  workspaceName: string;
  hubVersion: string;
  hubLocked?: boolean;
  connectionState?: BotWsConnectionState;
  workingBotCount: number;
  queuedMessageCount: number;
  unreadActionCount: number;
  shortcutHint?: string;
}

/**
 * Orca-inspired 24px minimal bottom status strip styled in Apple `suzhe-ui`:
 *   - Quiet neutral `#F5F5F7` bar with 1px `#E8E8ED` hairline top border
 *   - Zero green dots for healthy state; color surfaces strictly on abnormal/active state
 */
export function HubStatusBar({
  workspaceName,
  hubVersion,
  hubLocked = false,
  connectionState,
  workingBotCount,
  queuedMessageCount,
  unreadActionCount,
  shortcutHint,
}: HubStatusBarProps) {
  return (
    <footer className="flex h-6 shrink-0 items-center justify-between gap-4 border-t border-[#E8E8ED] bg-[#F5F5F7] px-4 text-[11px] tabular-nums text-[#6E6E73]">
      <div className="flex min-w-0 items-center gap-3 overflow-hidden">
        <span className="truncate font-medium text-[#424245]">{workspaceName}</span>

        {hubLocked && (
          <span className="inline-flex shrink-0 items-center gap-1 text-[#B64400]">
            <Lock className="size-3" />
            <span>已紧急锁定</span>
          </span>
        )}

        {connectionState === "reconnecting" && (
          <span className="shrink-0 text-[#B64400]">正在重连流式通道…</span>
        )}

        {workingBotCount > 0 && (
          <span className="inline-flex shrink-0 items-center gap-1 text-[#0066CC]">
            <span className="size-1.5 rounded-full bg-[#0071E3] animate-pulse" />
            <span>{workingBotCount} 个 Agent 运行中</span>
          </span>
        )}

        {queuedMessageCount > 0 && (
          <span className="shrink-0 text-[#424245]">待发队列 {queuedMessageCount}</span>
        )}

        {unreadActionCount > 0 && (
          <span className="shrink-0 text-[#B64400]">待处理 {unreadActionCount}</span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-3 text-[#86868B]">
        {shortcutHint && <span className="hidden sm:inline">{shortcutHint}</span>}
        <span className="font-mono text-[10.5px]">v{hubVersion}</span>
      </div>
    </footer>
  );
}
