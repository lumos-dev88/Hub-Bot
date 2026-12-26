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

export interface InternalGitDiffResult {
  workspaceId: string;
  name: string;
  base: string;
  head: string;
  files: InternalGitDiffFile[];
  diff: string;
  truncated: boolean;
}

export interface GitReceivePackRefUpdate {
  oldOid: string;
  newOid: string;
  refName: string;
}
