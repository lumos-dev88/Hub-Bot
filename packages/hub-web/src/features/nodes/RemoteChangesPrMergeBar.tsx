import {
  AlertTriangle,
  Check,
  GitMerge,
  Loader2,
  MessageSquare,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type {
  HeadMismatchDetails,
  InternalGitMergeStrategy,
  LocalWorkspaceSyncStatus,
  MergeInternalGitBranchResult,
} from "./api";

function formatLocalSyncNote(status: LocalWorkspaceSyncStatus, message?: string): string {
  switch (status) {
    case "synced":
      return "已快进同步至本地主仓";
    case "skipped_dirty":
      return message || "本地主仓存在未提交改动，已跳过自动回写";
    case "skipped_branch_mismatch":
      return message || "本地主仓未切在目标分支，已跳过自动回写";
    default:
      return "仅更新中心内部裸仓";
  }
}

export interface RemoteChangesPrMergeBarProps {
  effectivePrBranch: string;
  prDefaultBranch: string;
  reviewedHeadSha: string;
  mergeStrategy: InternalGitMergeStrategy;
  onMergeStrategyChange: (strategy: InternalGitMergeStrategy) => void;
  deleteAfterMerge: boolean;
  onDeleteAfterMergeChange: (next: boolean) => void;
  merging: boolean;
  deletingBranch: boolean;
  hubLocked: boolean;
  canMerge: boolean;
  branchAlreadyMerged?: boolean;
  onOpenDeleteBranchConfirm: () => void;
  onMergeBranch: () => void;
  mergeResult: MergeInternalGitBranchResult | null;
  headMismatch: HeadMismatchDetails | null;
  refreshingMismatch: boolean;
  onRefreshAfterHeadMismatch: () => void;
  conflictFiles: string[] | null;
  mergeError: string | null;
  onNotifyConflictInChat?: (conflictDesc: string) => void;
}

export function RemoteChangesPrMergeBar({
  effectivePrBranch,
  prDefaultBranch,
  reviewedHeadSha,
  mergeStrategy,
  onMergeStrategyChange,
  deleteAfterMerge,
  onDeleteAfterMergeChange,
  merging,
  deletingBranch,
  hubLocked,
  canMerge,
  branchAlreadyMerged = false,
  onOpenDeleteBranchConfirm,
  onMergeBranch,
  mergeResult,
  headMismatch,
  refreshingMismatch,
  onRefreshAfterHeadMismatch,
  conflictFiles,
  mergeError,
  onNotifyConflictInChat,
}: RemoteChangesPrMergeBarProps) {
  return (
    <div className="flex shrink-0 flex-col gap-2.5 border-t border-[#EBEBF0] bg-[#F5F5F7]/80 px-6 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1.5">
            <span className="text-[11.5px] font-medium text-[#424245]">合并策略</span>
            <Select
              value={mergeStrategy}
              onValueChange={(v) => onMergeStrategyChange(v as InternalGitMergeStrategy)}
              disabled={merging || hubLocked}
            >
              <SelectTrigger
                aria-label="选择合并策略"
                className="h-8 w-40 bg-[#FFFFFF] text-xs"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="merge">标准合并 (merge)</SelectItem>
                <SelectItem value="squash">压缩合并 (squash)</SelectItem>
                <SelectItem value="ff-only">快进合并 (ff-only)</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[#424245]">
            <Checkbox
              checked={deleteAfterMerge}
              disabled={merging || hubLocked}
              onCheckedChange={(checked) => onDeleteAfterMergeChange(checked === true)}
            />
            <span>合入后删除分支</span>
          </label>
        </div>

        <div className="flex items-center gap-2">
          {reviewedHeadSha && effectivePrBranch && (
            <span
              title={`合入时将通过 expectedHeadSha 校验头指针 ${reviewedHeadSha}`}
              className="num hidden rounded-full bg-white px-2.5 py-1 font-mono text-[11px] text-[#6E6E73] sm:inline-flex"
            >
              已审阅 @{reviewedHeadSha.slice(0, 7)}
            </span>
          )}

          <button
            type="button"
            disabled={!effectivePrBranch || hubLocked || merging || deletingBranch}
            onClick={onOpenDeleteBranchConfirm}
            className={`inline-flex h-8 cursor-pointer items-center gap-1 rounded-full px-3 text-xs font-medium shadow-[var(--sh-card)] transition-colors disabled:opacity-45 ${
              branchAlreadyMerged
                ? "bg-[#FFF1F0] text-[#D70015] hover:bg-[#FFE4E2]"
                : "bg-white text-[#6E6E73] hover:bg-[#FFF1F0] hover:text-[#D70015]"
            }`}
          >
            <Trash2 className="size-3.5" />
            <span>{branchAlreadyMerged ? "清理已合入分支" : "删除分支"}</span>
          </button>

          <Button
            type="button"
            size="sm"
            disabled={!canMerge}
            title={
              hubLocked
                ? "Hub 已锁定，禁止合入"
                : !effectivePrBranch
                  ? "请选择待审 bot/* 分支"
                  : branchAlreadyMerged
                    ? `该分支相对 ${prDefaultBranch} 无新增提交，已合入，可直接清理分支`
                    : `串行合入 ${effectivePrBranch} 至 ${prDefaultBranch}${reviewedHeadSha ? ` (expectedHeadSha=${reviewedHeadSha.slice(0, 7)})` : ""}`
            }
            onClick={onMergeBranch}
            className="h-8 rounded-full px-4"
          >
            {merging ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <GitMerge className="size-3.5" />
            )}
            <span>{merging ? "合入中…" : `合入 ${prDefaultBranch}`}</span>
          </Button>
        </div>
      </div>

      {/* Merge Success Banner */}
      {mergeResult && (
        <Alert variant="info" className="flex flex-col gap-1 px-3 py-2 text-[11.5px]">
          <AlertDescription className="flex flex-wrap items-center gap-2 text-[11.5px]">
            <Check className="size-3.5 shrink-0" />
            <span className="font-mono font-medium">
              已合入 {mergeResult.targetBranch} ({mergeResult.mergedCommit.slice(0, 7)})
            </span>
            <span className="text-[#424245]">
              ·{" "}
              {formatLocalSyncNote(
                mergeResult.localSyncStatus,
                mergeResult.localSyncMessage,
              )}
            </span>
            {mergeResult.deletedSourceBranch && (
              <span className="text-[#6E6E73]">
                · 已清理分支 {mergeResult.sourceBranch}
              </span>
            )}
            {mergeResult.cleanedWorktreeTaskIds &&
              mergeResult.cleanedWorktreeTaskIds.length > 0 && (
                <span className="num text-[#0066CC]">
                  · 已自动清理 {mergeResult.cleanedWorktreeTaskIds.length} 个隔离工作树
                </span>
              )}
          </AlertDescription>
          {mergeResult.worktreeCleanupWarnings &&
            mergeResult.worktreeCleanupWarnings.length > 0 && (
              <div className="rounded-lg bg-[#FFF8EB] px-2.5 py-1 text-[11px] text-[#B64400]">
                以下隔离工作树已安全保留（未强删）：
                {mergeResult.worktreeCleanupWarnings
                  .map((w) => `${w.taskId}: ${w.reason}`)
                  .join("；")}
              </div>
            )}
        </Alert>
      )}

      {/* 409 HEAD_MISMATCH Anti-Drift Gate Alert (HUB-39) */}
      {headMismatch && (
        <Alert
          variant="warning"
          className="flex flex-wrap items-center justify-between gap-2 border border-[#F2DFC2] bg-[#FFF8EB]"
        >
          <AlertDescription className="flex min-w-0 items-center gap-2">
            <AlertTriangle className="size-4 shrink-0" />
            <span>
              分支{" "}
              <code className="font-mono font-semibold">
                {headMismatch.sourceBranch || effectivePrBranch}
              </code>{" "}
              有新提交推送，已拦截防漂移合入（审阅版本{" "}
              <code className="num font-mono font-semibold">
                @{(headMismatch.expectedHeadSha || reviewedHeadSha).slice(0, 7)}
              </code>{" "}
              → 最新版本{" "}
              <code className="num font-mono font-semibold">
                @{headMismatch.actualHeadSha.slice(0, 7)}
              </code>
              ）。
            </span>
          </AlertDescription>
          <Button
            type="button"
            size="xs"
            disabled={refreshingMismatch}
            onClick={onRefreshAfterHeadMismatch}
            className="shrink-0 rounded-full px-3"
          >
            <RefreshCw
              className={`size-3 ${refreshingMismatch ? "animate-spin" : ""}`}
            />
            <span>{refreshingMismatch ? "刷新中…" : "刷新最新 Diff"}</span>
          </Button>
        </Alert>
      )}

      {/* 409 MERGE_CONFLICT Inline Alert with One-Click Chat Notification */}
      {conflictFiles !== null && (
        <Alert variant="destructive" className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-medium">
              <AlertTriangle className="size-3.5 shrink-0" />
              <span>
                合入冲突（409 MERGE_CONFLICT），裸仓未受影响
                {conflictFiles.length > 0 ? ` · ${conflictFiles.length} 个冲突文件` : ""}
              </span>
            </div>
            {onNotifyConflictInChat && (
              <button
                type="button"
                onClick={() => {
                  const targetDesc =
                    conflictFiles.length > 0
                      ? `${conflictFiles.join(", ")}（${effectivePrBranch} 合入 ${prDefaultBranch} 冲突，请先同步最新 ${prDefaultBranch} 解冲突后重推）`
                      : `${effectivePrBranch} 合入 ${prDefaultBranch} 存在冲突，请先同步最新 ${prDefaultBranch} 解冲突后重推`;
                  onNotifyConflictInChat(targetDesc);
                }}
                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full bg-white px-3 text-[11.5px] font-medium text-[#0066CC] shadow-[var(--sh-card)] hover:bg-[#EEF5FE]"
              >
                <MessageSquare className="size-3" />
                <span>在对话中通知员工解冲突</span>
              </button>
            )}
          </div>
          {conflictFiles.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {conflictFiles.map((f) => (
                <span
                  key={f}
                  className="rounded-md bg-white/90 px-2 py-0.5 font-mono text-[11px] text-[#B3261E]"
                >
                  {f}
                </span>
              ))}
            </div>
          )}
        </Alert>
      )}

      {mergeError && conflictFiles === null && !headMismatch && (
        <Alert variant="destructive" className="px-3 py-1.5 text-[11.5px]">
          <AlertDescription className="text-[11.5px]">{mergeError}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}
