/**
 * Hub-Bot — Internal Lightweight Bare Git Domain Types (`contract/hub-26-internal-git-review-v1`)
 *
 * Strictly zero external npm dependencies, zero imports of `bots/manager.ts`.
 */

export interface InternalGitRepoInfo {
  workspaceId: string;
  name: string;
  clonePath: string; // "/git/<workspaceId>/<name>.git"
  defaultBranch: string;
  branches: string[];
  headCommit?: string;
  updatedAt: string;
}

export interface InternalGitBranchInfo {
  name: string;
  commit: string;
  updatedAt?: string;
  isBotBranch: boolean;
}

export interface InternalGitDiffFile {
  path: string;
  status: string;
}

export interface InternalGitCommitSummary {
  hash: string;
  shortHash: string;
  subject: string;
  author: string;
  date: string;
}

export interface InternalGitDiffResult {
  workspaceId: string;
  name: string;
  base: string;
  head: string;
  baseCommit?: string;
  headCommit?: string;
  files: InternalGitDiffFile[];
  diff: string;
  truncated: boolean;
  aheadCount: number;
  behindCount: number;
  commits: InternalGitCommitSummary[];
  selectedPath?: string;
}

export type InternalGitMergeStrategy = "merge" | "squash" | "ff-only";

export type InternalGitLocalSyncStatus =
  | "synced"
  | "skipped_dirty"
  | "skipped_branch_mismatch"
  | "not_configured";

export interface InternalGitMergeInput {
  workspaceId: string;
  name: string;
  sourceBranch: string;
  targetBranch?: string;
  expectedHeadSha?: string;
  strategy?: InternalGitMergeStrategy;
  commitMessage?: string;
  deleteSourceBranch?: boolean;
  syncBackToLocalDir?: string;
}

export interface InternalGitWorktreeCleanupWarning {
  taskId: string;
  reason: string;
}

export interface InternalGitMergeResult {
  workspaceId: string;
  name: string;
  sourceBranch: string;
  targetBranch: string;
  strategy: InternalGitMergeStrategy;
  baseCommit: string;
  sourceCommit: string;
  mergedCommit: string;
  deletedSourceBranch: boolean;
  localSyncStatus: InternalGitLocalSyncStatus;
  localSyncMessage?: string;
  cleanedWorktreeTaskIds?: string[];
  worktreeCleanupWarnings?: InternalGitWorktreeCleanupWarning[];
}

export interface GitWorktreeView {
  taskId: string;
  title: string;
  taskStatus: string;
  assigneeBotId: string;
  assigneeBotName: string;
  repoName: string;
  branch: string;
  baseBranch: string;
  baseCommit: string;
  pushedCommit?: string;
  mergedCommit?: string;
  status: "active" | "merged" | "cleaned";
  worktreePath: string;
  exists: boolean;
  dirtyCount: number;
  aheadCount: number;
  createdAt: string;
  pushedAt?: string;
  cleanedAt?: string;
}

export interface GitReceivePackRefUpdate {
  oldOid: string;
  newOid: string;
  refName: string;
}
