import { ChevronDown, ChevronRight, FolderGit2, Loader2, Trash2 } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { formatWorktreeStatusMeta, type GitWorktreeView } from "./api";

export interface RemoteChangesWorktreesStripProps {
  worktrees: GitWorktreeView[];
  expanded: boolean;
  onExpandedChange: (next: boolean) => void;
  effectivePrBranch: string;
  cleaningTaskId: string | null;
  hubLocked: boolean;
  actionError: string | null;
  onInspectDiff: (wt: GitWorktreeView) => void;
  onRequestCleanup: (wt: GitWorktreeView) => void;
}

export function RemoteChangesWorktreesStrip({
  worktrees,
  expanded,
  onExpandedChange,
  effectivePrBranch,
  cleaningTaskId,
  hubLocked,
  actionError,
  onInspectDiff,
  onRequestCleanup,
}: RemoteChangesWorktreesStripProps) {
  if (worktrees.length === 0) return null;

  return (
    <Collapsible
      open={expanded}
      onOpenChange={onExpandedChange}
      className="mt-2.5 rounded-[12px] border border-[#E8E8ED] bg-white/95 px-3 py-2 shadow-[var(--sh-card)]"
    >
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex w-full cursor-pointer items-center justify-between gap-2 text-left"
        >
          <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[#1D1D1F]">
            {expanded ? (
              <ChevronDown className="size-3.5 text-[#6E6E73]" />
            ) : (
              <ChevronRight className="size-3.5 text-[#6E6E73]" />
            )}
            <FolderGit2 className="size-3.5 text-[#0071E3]" />
            <span>隔离 Worktrees</span>
            <Badge variant="secondary" className="num text-[10.5px]">
              {worktrees.filter((w) => w.status === "active").length} 活跃 /{" "}
              {worktrees.length} 条
            </Badge>
          </div>
          <span className="text-[11px] text-[#86868B]">
            {expanded ? "收起" : "展开管理"}
          </span>
        </button>
      </CollapsibleTrigger>

      <CollapsibleContent>
        <div className="mt-2 flex max-h-36 flex-col gap-1.5 overflow-y-auto border-t border-[#EBEBF0] pt-2">
          {actionError && (
            <Alert variant="destructive" className="px-2.5 py-1.5 text-[11px]">
              <AlertDescription className="text-[11px]">{actionError}</AlertDescription>
            </Alert>
          )}
          {worktrees.map((wt) => {
            const badge = formatWorktreeStatusMeta(wt.status, {
              exists: wt.exists,
              taskStatus: wt.taskStatus,
            });
            const isCleaning = cleaningTaskId === wt.taskId;
            const isCurrentBranch = wt.branch === effectivePrBranch;
            return (
              <div
                key={wt.taskId}
                className={`rounded-[10px] border px-2.5 py-1.5 transition-colors ${
                  isCurrentBranch
                    ? "border-[#0071E3]/35 bg-[#EEF5FE]/40"
                    : "border-[#EBEBF0] bg-[#F5F5F7]/65"
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="truncate font-mono text-[11.5px] font-medium text-[#1D1D1F]">
                      {wt.branch}
                    </span>
                    <span className="text-[11px] text-[#6E6E73]">{wt.assigneeBotName}</span>
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${badge.className}`}
                    >
                      <span className={`size-1.5 rounded-full ${badge.dotClassName}`} />
                      <span>{badge.label}</span>
                    </span>
                    {wt.dirtyCount > 0 && (
                      <Badge variant="warning" className="num text-[10px]">
                        脏文件 {wt.dirtyCount}
                      </Badge>
                    )}
                    {wt.aheadCount > 0 && (
                      <Badge variant="info" className="num text-[10px]">
                        领先 +{wt.aheadCount}
                      </Badge>
                    )}
                    {wt.pushedCommit && (
                      <span className="num font-mono text-[10.5px] text-[#86868B]">
                        @{wt.pushedCommit.slice(0, 7)}
                      </span>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => onInspectDiff(wt)}
                      className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-full bg-white px-2.5 text-[11px] font-medium text-[#0066CC] shadow-[var(--sh-card)] transition-colors hover:bg-[#EEF5FE]"
                    >
                      <span>看 Diff</span>
                    </button>
                    <button
                      type="button"
                      disabled={hubLocked || isCleaning}
                      title={
                        hubLocked
                          ? "Hub 已锁定，暂不可清理"
                          : !wt.exists
                            ? "目录已不存在，点击将工作树状态同步标为已清理"
                            : "安全清理该隔离工作树（脏改动或忙碌时自动拦截）"
                      }
                      onClick={() => onRequestCleanup(wt)}
                      className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-full bg-white px-2.5 text-[11px] font-medium text-[#6E6E73] shadow-[var(--sh-card)] transition-colors hover:bg-[#FFF1F0] hover:text-[#D70015] disabled:opacity-45"
                    >
                      {isCleaning ? (
                        <Loader2 className="size-3 animate-spin" />
                      ) : (
                        <Trash2 className="size-3" />
                      )}
                      <span>清理</span>
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
