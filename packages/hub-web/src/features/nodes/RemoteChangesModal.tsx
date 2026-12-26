/**
 * Hub-Bot Web — Lazy-Loaded Cross-Device Code Review & Branch PR Modal (HUB-26 + HUB-31)
 *
 * Loaded via `React.lazy` from `EdgeNodesView.tsx` & `BotsWorkbench.tsx`.
 * Strictly follows `hub-bot-desktop-ui` & React 19 + Zustand v5 rules:
 *   - 22px Apple Dialog, pure linear `×` close button, zero green dots, zero native `<select>`
 *   - 2-state Apple segmented toggle via Radix `Tabs`: 「工作区改动」 / 「分支审查 (PR)」
 *   - Reuses `RemoteChangesDiffSplit` (lazy per-file diff + Shiki + `@tanstack/react-virtual`)
 *   - Secondary destructive confirmations use sibling `<ConfirmDialog variant="destructive">`
 */

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  FileCode,
  FileDiff,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  Loader2,
  Plus,
  RefreshCw,
  Upload,
  X,
} from "lucide-react";
import { HubApiClientError } from "@/lib/auth-api";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ConfirmDialog } from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  apiDeleteInternalGitBranch,
  apiFetchInternalGitDiff,
  apiInspectRemoteBotChanges,
  apiListInternalGitBranches,
  apiMergeInternalGitBranch,
  extractHeadMismatchDetails,
  extractMergeConflictFiles,
  normalizeBranchFileStatus,
  shouldShowDirtyBehindBranchHint,
  type ChangedFileEntry,
  type EdgeNodeView,
  type GitWorktreeView,
  type HeadMismatchDetails,
  type InspectChangesResult,
  type InternalGitBranchDiffResult,
  type InternalGitBranchEntry,
  type InternalGitMergeStrategy,
  type MergeInternalGitBranchResult,
  type NodeBotView,
  type RemoteGitPushResult,
} from "./api";
import {
  RemoteChangesDiffSplit,
  type CachedFileDiff,
} from "./RemoteChangesDiffSidebar";
import { RemoteChangesPrMergeBar } from "./RemoteChangesPrMergeBar";
import { RemoteChangesWorktreesStrip } from "./RemoteChangesWorktreesStrip";
import {
  EMPTY_GIT_WORKTREES,
  EMPTY_INTERNAL_GIT_REPOS,
  useNodesStore,
} from "./useNodesStore";

export interface RemoteChangesModalProps {
  open: boolean;
  workspaceId: string;
  node?: EdgeNodeView | null;
  botView?: NodeBotView | null;
  initialTab?: "changes" | "pr";
  initialBranch?: string;
  hubLocked?: boolean;
  onClose: () => void;
  onFollowUpInChat?: (
    nodeId: string,
    botId: string,
    filePath: string,
    mode: "git" | "snapshot",
  ) => void;
}

type ReviewModalTab = "workspace" | "branch-pr";

const EMPTY_FILES: ChangedFileEntry[] = [];
const EMPTY_BRANCHES: InternalGitBranchEntry[] = [];

function formatShortTime(iso?: string): string {
  if (!iso) return "刚刚";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function RemoteChangesModal(props: RemoteChangesModalProps) {
  if (!props.open) return null;
  const hasRemoteTarget = Boolean(props.node && props.botView);
  const resolvedInitialTab: ReviewModalTab =
    !hasRemoteTarget || props.initialTab === "pr" ? "branch-pr" : "workspace";
  const modalKey = hasRemoteTarget
    ? `${props.node!.id}-${props.botView!.bot.id}-${resolvedInitialTab}-${props.initialBranch ?? ""}`
    : `ws-${props.workspaceId || "ws-default"}-pr-${props.initialBranch ?? ""}`;
  return (
    <RemoteChangesModalBody
      key={modalKey}
      workspaceId={props.workspaceId}
      node={props.node ?? null}
      botView={props.botView ?? null}
      initialTab={resolvedInitialTab}
      initialBranch={props.initialBranch}
      hubLocked={props.hubLocked}
      onClose={props.onClose}
      onFollowUpInChat={props.onFollowUpInChat}
    />
  );
}

function RemoteChangesModalBody({
  workspaceId,
  node,
  botView,
  initialTab,
  initialBranch,
  hubLocked = false,
  onClose,
  onFollowUpInChat,
}: {
  workspaceId: string;
  node: EdgeNodeView | null;
  botView: NodeBotView | null;
  initialTab: ReviewModalTab;
  initialBranch?: string;
  hubLocked?: boolean;
  onClose: () => void;
  onFollowUpInChat?: RemoteChangesModalProps["onFollowUpInChat"];
}) {
  const wsId = workspaceId || "ws-default";
  const hasRemoteTarget = Boolean(node && botView);
  const repos = useNodesStore((s) => s.gitReposByWorkspace[wsId] ?? EMPTY_INTERNAL_GIT_REPOS);
  const loadingGitRepos = useNodesStore((s) => s.loadingGitRepos);
  const worktrees = useNodesStore((s) => s.worktreesByWorkspace[wsId] ?? EMPTY_GIT_WORKTREES);
  const loadingWorktrees = useNodesStore((s) => s.loadingWorktrees);
  const refreshInternalGitRepos = useNodesStore((s) => s.refreshInternalGitRepos);
  const refreshGitWorktrees = useNodesStore((s) => s.refreshGitWorktrees);
  const cleanupGitWorktree = useNodesStore((s) => s.cleanupGitWorktree);
  const createInternalGitRepo = useNodesStore((s) => s.createInternalGitRepo);
  const pushRemoteBotGitBranch = useNodesStore((s) => s.pushRemoteBotGitBranch);

  const [activeTab, setActiveTab] = useState<ReviewModalTab>(initialTab);

  // ── Tab 1: Workspace Changes State ──────────────────────────────────────
  const [changes, setChanges] = useState<InspectChangesResult | null>(null);
  const [loadingList, setLoadingList] = useState(hasRemoteTarget);
  const [listError, setListError] = useState<string | null>(null);
  const [fileQuery, setFileQuery] = useState("");

  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [diffByPath, setDiffByPath] = useState<Record<string, CachedFileDiff>>({});
  const [loadingDiffPath, setLoadingDiffPath] = useState<string | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);

  // Minimalist Internal Git Push bar state
  const [selectedRepoName, setSelectedRepoName] = useState<string>("");
  const [creatingRepoOpen, setCreatingRepoOpen] = useState(false);
  const [newRepoName, setNewRepoName] = useState("");
  const [creatingRepoBusy, setCreatingRepoBusy] = useState(false);
  const [commitMessage, setCommitMessage] = useState("");
  const [pushing, setPushing] = useState(false);
  const [pushResult, setPushResult] = useState<RemoteGitPushResult | null>(null);
  const [pushError, setPushError] = useState<string | null>(null);

  // ── Tab 2: Branch Review (PR) & Serial Merge State (HUB-31 + HUB-39) ───
  const [prBranches, setPrBranches] = useState<InternalGitBranchEntry[]>(EMPTY_BRANCHES);
  const [prDefaultBranch, setPrDefaultBranch] = useState("main");
  const [loadingPrBranches, setLoadingPrBranches] = useState(false);
  const [prBranchError, setPrBranchError] = useState<string | null>(null);
  const [selectedPrBranchName, setSelectedPrBranchName] = useState(initialBranch ?? "");

  const [prSummary, setPrSummary] = useState<InternalGitBranchDiffResult | null>(null);
  const [loadingPrSummary, setLoadingPrSummary] = useState(false);
  const [prSummaryError, setPrSummaryError] = useState<string | null>(null);
  const [prFileQuery, setPrFileQuery] = useState("");
  const [commitsExpanded, setCommitsExpanded] = useState(false);
  const [worktreesExpanded, setWorktreesExpanded] = useState(true);

  const [selectedPrFilePath, setSelectedPrFilePath] = useState<string | null>(null);
  const [prDiffByPath, setPrDiffByPath] = useState<Record<string, CachedFileDiff>>({});
  const [loadingPrDiffPath, setLoadingPrDiffPath] = useState<string | null>(null);
  const [prDiffError, setPrDiffError] = useState<string | null>(null);

  const [mergeStrategy, setMergeStrategy] = useState<InternalGitMergeStrategy>("merge");
  const [deleteAfterMerge, setDeleteAfterMerge] = useState(true);
  const [merging, setMerging] = useState(false);
  const [mergeResult, setMergeResult] = useState<MergeInternalGitBranchResult | null>(null);
  const [mergeError, setMergeError] = useState<string | null>(null);
  const [conflictFiles, setConflictFiles] = useState<string[] | null>(null);
  const [headMismatch, setHeadMismatch] = useState<HeadMismatchDetails | null>(null);
  const [refreshingMismatch, setRefreshingMismatch] = useState(false);

  const [deleteBranchConfirmOpen, setDeleteBranchConfirmOpen] = useState(false);
  const [deletingBranch, setDeletingBranch] = useState(false);

  // Isolated Worktree cleanup states (HUB-39)
  const [cleaningTaskId, setCleaningTaskId] = useState<string | null>(null);
  const [forceCleanupConfirm, setForceCleanupConfirm] = useState<{
    worktree: GitWorktreeView;
    reason: string;
  } | null>(null);
  const [worktreeActionError, setWorktreeActionError] = useState<string | null>(null);

  const listGenRef = useRef(0);
  const diffGenRef = useRef(0);
  const prBranchesGenRef = useRef(0);
  const prSummaryGenRef = useRef(0);
  const prDiffGenRef = useRef(0);

  const loadChangesList = useCallback(
    async (refreshBaseline = false) => {
      if (!node || !botView) return;
      const gen = ++listGenRef.current;
      setLoadingList(true);
      setListError(null);
      setDiffByPath({});
      setDiffError(null);
      try {
        const res = await apiInspectRemoteBotChanges(node.id, botView.bot.id, {
          refreshBaseline,
        });
        if (listGenRef.current !== gen) return;
        setChanges(res);
        setSelectedPath((prev) =>
          prev && res.files.some((f) => f.path === prev) ? prev : null,
        );
      } catch (err) {
        if (listGenRef.current !== gen) return;
        setListError(err instanceof Error ? err.message : String(err));
      } finally {
        if (listGenRef.current === gen) {
          setLoadingList(false);
        }
      }
    },
    [node, botView],
  );

  useEffect(() => {
    void refreshInternalGitRepos(wsId);
    void refreshGitWorktrees(wsId);
    if (!node || !botView) return;
    const gen = ++listGenRef.current;
    let cancelled = false;
    void apiInspectRemoteBotChanges(node.id, botView.bot.id)
      .then((res) => {
        if (cancelled || listGenRef.current !== gen) return;
        setChanges(res);
        setListError(null);
      })
      .catch((err) => {
        if (cancelled || listGenRef.current !== gen) return;
        setListError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled && listGenRef.current === gen) {
          setLoadingList(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [node, botView, refreshInternalGitRepos, refreshGitWorktrees, wsId]);

  const effectiveRepoName = useMemo(() => {
    if (selectedRepoName && repos.some((r) => r.name === selectedRepoName)) {
      return selectedRepoName;
    }
    return repos[0]?.name ?? "";
  }, [selectedRepoName, repos]);

  const selectedRepo = useMemo(
    () => repos.find((r) => r.name === effectiveRepoName) ?? null,
    [repos, effectiveRepoName],
  );

  const botPrBranches = useMemo(
    () => prBranches.filter((b) => b.isBotBranch || b.name.startsWith("bot/")),
    [prBranches],
  );

  const effectivePrBranch = useMemo(() => {
    if (selectedPrBranchName && botPrBranches.some((b) => b.name === selectedPrBranchName)) {
      return selectedPrBranchName;
    }
    if (botView) {
      const ownBranch = `bot/${botView.bot.id}`;
      if (botPrBranches.some((b) => b.name === ownBranch)) {
        return ownBranch;
      }
    }
    return botPrBranches[0]?.name ?? "";
  }, [selectedPrBranchName, botPrBranches, botView]);

  const selectedPrBranchEntry = useMemo(
    () => botPrBranches.find((b) => b.name === effectivePrBranch) ?? null,
    [botPrBranches, effectivePrBranch],
  );

  const reviewedHeadSha = prSummary?.headCommit || selectedPrBranchEntry?.commit || "";

  const visibleWorktrees = useMemo<GitWorktreeView[]>(() => {
    const active: GitWorktreeView[] = [];
    const merged: GitWorktreeView[] = [];
    for (const wt of worktrees) {
      if (wt.status === "active") active.push(wt);
      else if (wt.status === "merged") merged.push(wt);
    }
    return [...active, ...merged];
  }, [worktrees]);

  const fetchPrBranchesForRepo = useCallback(
    async (repoName: string) => {
      if (!repoName) {
        setPrBranches(EMPTY_BRANCHES);
        setPrSummary(null);
        return;
      }
      const gen = ++prBranchesGenRef.current;
      setLoadingPrBranches(true);
      setPrBranchError(null);
      try {
        const res = await apiListInternalGitBranches(wsId, repoName);
        if (prBranchesGenRef.current !== gen) return;
        setPrDefaultBranch(res.defaultBranch || "main");
        setPrBranches(res.branches ?? EMPTY_BRANCHES);
      } catch (err) {
        if (prBranchesGenRef.current !== gen) return;
        setPrBranchError(err instanceof Error ? err.message : String(err));
        setPrBranches(EMPTY_BRANCHES);
      } finally {
        if (prBranchesGenRef.current === gen) {
          setLoadingPrBranches(false);
        }
      }
    },
    [wsId],
  );

  const fetchPrSummaryForBranch = useCallback(
    async (repoName: string, base: string, head: string) => {
      if (!repoName || !head) {
        setPrSummary(null);
        return;
      }
      const gen = ++prSummaryGenRef.current;
      setLoadingPrSummary(true);
      setPrSummaryError(null);
      setPrDiffByPath({});
      setPrDiffError(null);
      setSelectedPrFilePath(null);
      try {
        const res = await apiFetchInternalGitDiff(wsId, repoName, base, head);
        if (prSummaryGenRef.current !== gen) return;
        setPrSummary(res);
      } catch (err) {
        if (prSummaryGenRef.current !== gen) return;
        setPrSummaryError(err instanceof Error ? err.message : String(err));
        setPrSummary(null);
      } finally {
        if (prSummaryGenRef.current === gen) {
          setLoadingPrSummary(false);
        }
      }
    },
    [wsId],
  );

  useEffect(() => {
    if (activeTab !== "branch-pr" || !effectiveRepoName) return;
    const gen = ++prBranchesGenRef.current;
    let cancelled = false;
    void apiListInternalGitBranches(wsId, effectiveRepoName)
      .then((res) => {
        if (cancelled || prBranchesGenRef.current !== gen) return;
        setPrDefaultBranch(res.defaultBranch || "main");
        setPrBranches(res.branches ?? EMPTY_BRANCHES);
        setPrBranchError(null);
      })
      .catch((err) => {
        if (cancelled || prBranchesGenRef.current !== gen) return;
        setPrBranchError(err instanceof Error ? err.message : String(err));
        setPrBranches(EMPTY_BRANCHES);
      })
      .finally(() => {
        if (!cancelled && prBranchesGenRef.current === gen) {
          setLoadingPrBranches(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeTab, effectiveRepoName, wsId]);

  useEffect(() => {
    if (activeTab !== "branch-pr" || !effectiveRepoName || !effectivePrBranch) return;
    const gen = ++prSummaryGenRef.current;
    let cancelled = false;
    void apiFetchInternalGitDiff(wsId, effectiveRepoName, prDefaultBranch, effectivePrBranch)
      .then((res) => {
        if (cancelled || prSummaryGenRef.current !== gen) return;
        setPrSummary(res);
        setPrSummaryError(null);
        setPrDiffByPath({});
        setSelectedPrFilePath(null);
      })
      .catch((err) => {
        if (cancelled || prSummaryGenRef.current !== gen) return;
        setPrSummaryError(err instanceof Error ? err.message : String(err));
        setPrSummary(null);
      })
      .finally(() => {
        if (!cancelled && prSummaryGenRef.current === gen) {
          setLoadingPrSummary(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeTab, effectiveRepoName, prDefaultBranch, effectivePrBranch, wsId]);

  async function handleSelectWorkspaceFile(entry: ChangedFileEntry) {
    if (!node || !botView) return;
    setSelectedPath(entry.path);
    setDiffError(null);
    if (diffByPath[entry.path]) return;

    const gen = ++diffGenRef.current;
    setLoadingDiffPath(entry.path);
    try {
      const res = await apiInspectRemoteBotChanges(node.id, botView.bot.id, {
        path: entry.path,
      });
      if (diffGenRef.current !== gen) return;
      setDiffByPath((prev) => ({
        ...prev,
        [entry.path]: {
          diff: res.diff ?? "",
          binary: Boolean(res.binary || entry.binary),
          truncated: Boolean(res.truncated),
        },
      }));
    } catch (err) {
      if (diffGenRef.current !== gen) return;
      setDiffError(err instanceof Error ? err.message : String(err));
    } finally {
      if (diffGenRef.current === gen) {
        setLoadingDiffPath(null);
      }
    }
  }

  async function handleSelectPrFile(entry: ChangedFileEntry) {
    const filePath = entry.path;
    if (!effectiveRepoName || !effectivePrBranch) return;
    setSelectedPrFilePath(filePath);
    setPrDiffError(null);
    if (prDiffByPath[filePath]) return;

    const gen = ++prDiffGenRef.current;
    setLoadingPrDiffPath(filePath);
    try {
      const res = await apiFetchInternalGitDiff(
        wsId,
        effectiveRepoName,
        prDefaultBranch,
        effectivePrBranch,
        filePath,
      );
      if (prDiffGenRef.current !== gen) return;
      setPrDiffByPath((prev) => ({
        ...prev,
        [filePath]: {
          diff: res.diff ?? "",
          binary: false,
          truncated: Boolean(res.truncated),
        },
      }));
    } catch (err) {
      if (prDiffGenRef.current !== gen) return;
      setPrDiffError(err instanceof Error ? err.message : String(err));
    } finally {
      if (prDiffGenRef.current === gen) {
        setLoadingPrDiffPath(null);
      }
    }
  }

  async function handleCreateRepo(e: FormEvent) {
    e.preventDefault();
    const cleaned = newRepoName.trim();
    if (!cleaned || creatingRepoBusy) return;
    setCreatingRepoBusy(true);
    setPushError(null);
    try {
      const created = await createInternalGitRepo({ workspaceId: wsId, name: cleaned });
      setSelectedRepoName(created.name);
      setNewRepoName("");
      setCreatingRepoOpen(false);
    } catch (err) {
      setPushError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingRepoBusy(false);
    }
  }

  async function handlePushBranch() {
    if (!node || !botView || !selectedRepo || pushing || hubLocked || !node.online) return;
    setPushing(true);
    setPushError(null);
    setPushResult(null);
    try {
      const res = await pushRemoteBotGitBranch(node.id, botView.bot.id, {
        repoUrl: selectedRepo.clonePath,
        branch: `bot/${botView.bot.id}`,
        remoteName: "hub-internal",
        commitMessage: commitMessage.trim() || undefined,
      });
      setPushResult(res);
      setCommitMessage("");
      void loadChangesList(false);
      void refreshInternalGitRepos(wsId);
    } catch (err) {
      setPushError(err instanceof Error ? err.message : String(err));
    } finally {
      setPushing(false);
    }
  }

  async function handleMergeBranch() {
    if (!effectiveRepoName || !effectivePrBranch || merging || hubLocked) return;
    setMerging(true);
    setMergeError(null);
    setMergeResult(null);
    setConflictFiles(null);
    setHeadMismatch(null);
    try {
      const res = await apiMergeInternalGitBranch(wsId, effectiveRepoName, {
        sourceBranch: effectivePrBranch,
        targetBranch: prDefaultBranch,
        strategy: mergeStrategy,
        deleteSourceBranch: deleteAfterMerge,
        syncToLocalWorkspace: true,
        ...(reviewedHeadSha ? { expectedHeadSha: reviewedHeadSha } : {}),
      });
      setMergeResult(res);
      await Promise.all([
        fetchPrBranchesForRepo(effectiveRepoName),
        refreshInternalGitRepos(wsId),
        refreshGitWorktrees(wsId),
      ]);
      if (res.deletedSourceBranch) {
        setPrSummary(null);
        setSelectedPrFilePath(null);
        setPrDiffByPath({});
      } else {
        void fetchPrSummaryForBranch(effectiveRepoName, prDefaultBranch, effectivePrBranch);
      }
    } catch (err) {
      const mismatch = extractHeadMismatchDetails(err);
      if (mismatch) {
        setHeadMismatch(mismatch);
        setMergeError(null);
        return;
      }
      const conflicts = extractMergeConflictFiles(err);
      if (conflicts !== null) {
        setConflictFiles(conflicts);
        setMergeError(
          err instanceof Error
            ? err.message
            : `分支 ${effectivePrBranch} 合入 ${prDefaultBranch} 存在冲突`,
        );
      } else {
        setMergeError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setMerging(false);
    }
  }

  async function handleRefreshAfterHeadMismatch() {
    if (!effectiveRepoName || !effectivePrBranch || refreshingMismatch) return;
    setRefreshingMismatch(true);
    setHeadMismatch(null);
    setMergeError(null);
    setConflictFiles(null);
    try {
      await Promise.all([
        fetchPrBranchesForRepo(effectiveRepoName),
        fetchPrSummaryForBranch(effectiveRepoName, prDefaultBranch, effectivePrBranch),
        refreshGitWorktrees(wsId),
      ]);
    } finally {
      setRefreshingMismatch(false);
    }
  }

  async function handleCleanupWorktree(wt: GitWorktreeView, force = false) {
    if (hubLocked || cleaningTaskId) return;
    setCleaningTaskId(wt.taskId);
    setWorktreeActionError(null);
    if (force) {
      setForceCleanupConfirm(null);
    }
    try {
      await cleanupGitWorktree(wsId, wt.taskId, force);
      if (effectiveRepoName) {
        void fetchPrBranchesForRepo(effectiveRepoName);
      }
      void refreshInternalGitRepos(wsId);
    } catch (err) {
      if (!force && err instanceof HubApiClientError && err.status === 409) {
        setForceCleanupConfirm({
          worktree: wt,
          reason: err.message,
        });
      } else {
        setWorktreeActionError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setCleaningTaskId(null);
    }
  }

  function handleInspectWorktreeDiff(wt: GitWorktreeView) {
    setMergeResult(null);
    setMergeError(null);
    setConflictFiles(null);
    setHeadMismatch(null);
    if (wt.repoName && repos.some((r) => r.name === wt.repoName)) {
      setSelectedRepoName(wt.repoName);
    }
    setSelectedPrBranchName(wt.branch);
    setActiveTab("branch-pr");
  }

  async function handleConfirmDeleteBranch() {
    if (!effectiveRepoName || !effectivePrBranch || deletingBranch || hubLocked) return;
    setDeletingBranch(true);
    setMergeError(null);
    setConflictFiles(null);
    setHeadMismatch(null);
    try {
      await apiDeleteInternalGitBranch(wsId, effectiveRepoName, effectivePrBranch);
      setDeleteBranchConfirmOpen(false);
      setSelectedPrBranchName("");
      setPrSummary(null);
      setSelectedPrFilePath(null);
      setPrDiffByPath({});
      await Promise.all([
        fetchPrBranchesForRepo(effectiveRepoName),
        refreshInternalGitRepos(wsId),
        refreshGitWorktrees(wsId),
      ]);
    } catch (err) {
      setMergeError(err instanceof Error ? err.message : String(err));
      setDeleteBranchConfirmOpen(false);
    } finally {
      setDeletingBranch(false);
    }
  }

  function switchToPrTab(preferredBranch?: string) {
    setMergeResult(null);
    setMergeError(null);
    setConflictFiles(null);
    setHeadMismatch(null);
    if (preferredBranch) {
      setSelectedPrBranchName(preferredBranch);
    }
    if (effectiveRepoName) {
      setLoadingPrBranches(true);
    }
    setActiveTab("branch-pr");
  }

  const allFiles = changes?.files ?? EMPTY_FILES;
  const filteredFiles = useMemo(() => {
    const q = fileQuery.trim().toLowerCase();
    if (!q) return allFiles;
    return allFiles.filter((f) => f.path.toLowerCase().includes(q));
  }, [allFiles, fileQuery]);

  const prFiles = useMemo<ChangedFileEntry[]>(() => {
    const raw = prSummary?.files ?? [];
    return raw.map((f) => ({
      path: f.path,
      status: normalizeBranchFileStatus(f.status),
    }));
  }, [prSummary?.files]);

  const filteredPrFiles = useMemo(() => {
    const q = prFileQuery.trim().toLowerCase();
    if (!q) return prFiles;
    return prFiles.filter((f) => f.path.toLowerCase().includes(q));
  }, [prFiles, prFileQuery]);

  const selectedEntry = useMemo(
    () => (selectedPath ? allFiles.find((f) => f.path === selectedPath) ?? null : null),
    [allFiles, selectedPath],
  );
  const activeDiff = selectedPath ? diffByPath[selectedPath] ?? null : null;

  const selectedPrEntry = useMemo(
    () =>
      selectedPrFilePath ? prFiles.find((f) => f.path === selectedPrFilePath) ?? null : null,
    [prFiles, selectedPrFilePath],
  );
  const activePrDiff = selectedPrFilePath ? prDiffByPath[selectedPrFilePath] ?? null : null;

  const targetBranch = botView ? `bot/${botView.bot.id}` : effectivePrBranch || "bot/*";
  const canPush = Boolean(selectedRepo && node?.online && botView && !hubLocked && !pushing);
  const isBranchAlreadyMerged = Boolean(
    effectivePrBranch &&
      prSummary &&
      (prSummary.aheadCount ?? 0) === 0 &&
      (prSummary.files?.length ?? 0) === 0,
  );
  const canMerge = Boolean(
    effectiveRepoName &&
      effectivePrBranch &&
      !isBranchAlreadyMerged &&
      !hubLocked &&
      !merging &&
      !deletingBranch,
  );
  const isRefreshingActive =
    activeTab === "workspace"
      ? loadingList
      : loadingPrBranches || loadingPrSummary || loadingWorktrees || refreshingMismatch;

  const secondaryConfirmOpen = deleteBranchConfirmOpen || Boolean(forceCleanupConfirm);

  return (
    <>
      <Dialog
        open
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !secondaryConfirmOpen) onClose();
        }}
      >
        <DialogContent
          showCloseButton={false}
          onEscapeKeyDown={(e) => {
            if (secondaryConfirmOpen) e.preventDefault();
          }}
          onInteractOutside={(e) => {
            if (secondaryConfirmOpen) e.preventDefault();
          }}
          className="h-[min(82vh,780px)] max-h-[86vh] w-[min(1060px,94vw)]"
        >
          {/* Header */}
          <DialogHeader className="flex-row items-start justify-between gap-4">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-3">
                <div className="flex items-baseline gap-2">
                  <DialogTitle className="inline-flex items-center gap-2 text-[16px]">
                    {hasRemoteTarget ? (
                      <>
                        <FileDiff className="size-4 text-[#0071E3]" />
                        <span>远程变更审查</span>
                      </>
                    ) : (
                      <>
                        <GitMerge className="size-4 text-[#0071E3]" />
                        <span>分支审查 (PR) 与隔离工作树</span>
                      </>
                    )}
                  </DialogTitle>
                  {hasRemoteTarget && node && botView && (
                    <span className="truncate text-xs text-[#6E6E73]">
                      {node.name} / {botView.bot.name}
                    </span>
                  )}
                </div>

                {/* 2-State Apple Segmented Control via Radix Tabs */}
                {hasRemoteTarget && (
                  <Tabs
                    value={activeTab}
                    onValueChange={(next) => {
                      if (next === "branch-pr") {
                        switchToPrTab();
                      } else {
                        setActiveTab("workspace");
                      }
                    }}
                    className="gap-0"
                  >
                    <TabsList aria-label="审查视图切换">
                      <TabsTrigger value="workspace" className="h-7 px-3">
                        工作区改动
                      </TabsTrigger>
                      <TabsTrigger value="branch-pr" className="h-7 gap-1 px-3">
                        <GitMerge className="size-3" />
                        <span>分支审查 (PR)</span>
                      </TabsTrigger>
                    </TabsList>
                  </Tabs>
                )}
              </div>

              <DialogDescription asChild>
                <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11.5px] text-[#6E6E73]">
                  {activeTab === "workspace" && hasRemoteTarget && node && botView ? (
                    changes ? (
                      <>
                        {changes.mode === "git" ? (
                          <>
                            <Badge variant="info" className="gap-1 font-mono text-[11px]">
                              <GitBranch className="size-3" />
                              <span>{changes.branch || "HEAD"}</span>
                            </Badge>
                            {(changes.behindCount ?? 0) > 0 && (
                              <Badge variant="secondary" className="num text-[11px]">
                                落后远端 {changes.behindCount} 个提交
                              </Badge>
                            )}
                          </>
                        ) : (
                          <>
                            <Badge variant="warning" className="text-[11px]">
                              非 Git 目录快照 · 基准 {formatShortTime(changes.baseTime)}
                            </Badge>
                            <button
                              type="button"
                              disabled={loadingList}
                              onClick={() => void loadChangesList(true)}
                              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-full bg-[#F5F5F7] px-2.5 text-[11px] font-medium text-[#0066CC] transition-colors hover:bg-[#E8E8ED] disabled:opacity-50"
                            >
                              <RefreshCw className={`size-3 ${loadingList ? "animate-spin" : ""}`} />
                              <span>刷新基准</span>
                            </button>
                          </>
                        )}

                        <Badge variant="secondary" className="text-[11px]">
                          Git: {changes.gitEngine.mode === "system" ? "系统" : "内置"}
                        </Badge>

                        <span className="num text-[11px] text-[#86868B]">
                          共 {changes.totalFiles} 个变更文件
                          {changes.skippedCount
                            ? ` · 已跳过 ${changes.skippedCount} 项敏感/忽略`
                            : ""}
                        </span>
                      </>
                    ) : (
                      <span>按需只读拉取目标设备工作区改动，单文件点击后才请求 Diff。</span>
                    )
                  ) : (
                    <span>
                      在中心内部裸仓审阅 <code className="font-mono">bot/*</code>{" "}
                      分支提交与差异，确认无误后串行合入主分支。
                    </span>
                  )}
                </div>
              </DialogDescription>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                title={activeTab === "workspace" ? "重新扫描变更列表" : "刷新分支与差异"}
                aria-label="刷新当前审查视图"
                disabled={isRefreshingActive}
                onClick={() => {
                  if (activeTab === "workspace") {
                    void loadChangesList(false);
                  } else {
                    void refreshInternalGitRepos(wsId);
                    void refreshGitWorktrees(wsId);
                    if (effectiveRepoName) {
                      void fetchPrBranchesForRepo(effectiveRepoName);
                      if (effectivePrBranch) {
                        void fetchPrSummaryForBranch(
                          effectiveRepoName,
                          prDefaultBranch,
                          effectivePrBranch,
                        );
                      }
                    }
                  }
                }}
                className="grid size-8 cursor-pointer place-items-center rounded-full bg-[#F5F5F7] text-[#6E6E73] transition-colors hover:bg-[#E8E8ED] hover:text-[#1D1D1F] disabled:opacity-45"
              >
                <RefreshCw className={`size-3.5 ${isRefreshingActive ? "animate-spin" : ""}`} />
              </button>
              <DialogClose
                aria-label="关闭变更审查弹窗"
                className="cursor-pointer p-1 text-[#86868B] transition-colors hover:text-[#1D1D1F]"
              >
                <X className="size-4 stroke-[1.75]" />
              </DialogClose>
            </div>
          </DialogHeader>

          {activeTab === "workspace" && hasRemoteTarget && node && botView ? (
            <>
              {/* HUB-35: Dirty working tree + behind main gentle branch guidance */}
              {shouldShowDirtyBehindBranchHint(changes) && (
                <Alert
                  variant="warning"
                  role="status"
                  className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-none border-x-0 border-t-0 border-b border-[#F2DFC2] bg-[#FFF8EB] px-6 py-2"
                >
                  <AlertDescription className="flex min-w-0 items-center gap-2">
                    <AlertTriangle className="size-3.5 shrink-0" />
                    <span>
                      当前工作区存在未提交改动且落后主干{" "}
                      <span className="num font-semibold">{changes?.behindCount}</span>{" "}
                      个提交 — 同步将自动保护本地文件；建议切换或推送至{" "}
                      <code className="rounded bg-[#FFF1D6] px-1 py-0.5 font-mono text-[11px]">
                        {targetBranch}
                      </code>{" "}
                      分支继续开发。
                    </span>
                  </AlertDescription>
                  {repos.length > 0 && (
                    <button
                      type="button"
                      onClick={() => switchToPrTab(targetBranch)}
                      className="shrink-0 cursor-pointer rounded-full border border-[#E6CDA6] bg-white px-2.5 py-0.5 text-[11px] font-medium text-[#B64400] transition-colors hover:bg-[#FFF2D9]"
                    >
                      查看分支审查
                    </button>
                  )}
                </Alert>
              )}

              {/* Workspace Tab Main Split Body */}
              <RemoteChangesDiffSplit
                files={filteredFiles}
                loadingList={loadingList}
                loadingListText="正在扫描远程变更…"
                listError={listError}
                emptyListMessage={
                  allFiles.length === 0 ? "当前工作区暂无变更文件。" : "无匹配文件路径。"
                }
                searchQuery={fileQuery}
                onSearchQueryChange={setFileQuery}
                searchPlaceholder="过滤变更文件…"
                searchAriaLabel="过滤变更文件路径"
                clearAriaLabel="清空文件过滤"
                selectedPath={selectedPath}
                selectedEntry={selectedEntry}
                onSelectFile={(entry) => void handleSelectWorkspaceFile(entry)}
                activeDiff={activeDiff}
                loadingDiffPath={loadingDiffPath}
                loadingDiffText="正在按需拉取单文件 Diff…"
                diffError={diffError}
                emptyDiffIcon={<FileCode className="size-5 text-[#6E6E73]" />}
                emptyDiffTitle={
                  allFiles.length > 0 ? "选择左侧文件按需加载 Diff" : "工作区干净，暂无改动"
                }
                emptyDiffDescription="仅在点击具体文件时才通过只读通道拉取该文件差异，保护公网带宽与浏览器帧率。"
                onFollowUpPath={
                  onFollowUpInChat
                    ? (filePath) => {
                        onFollowUpInChat(
                          node.id,
                          botView.bot.id,
                          filePath,
                          changes?.mode ?? "git",
                        );
                        onClose();
                      }
                    : undefined
                }
                showBinaryMeta
              />

              {/* Workspace Tab Bottom Bar — Push to Internal Git Branch */}
              <div className="flex shrink-0 flex-col gap-2 border-t border-[#EBEBF0] bg-[#F5F5F7]/80 px-6 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[11.5px] font-medium text-[#424245]">内部裸仓</span>
                    {repos.length > 0 ? (
                      <Select
                        value={effectiveRepoName}
                        onValueChange={setSelectedRepoName}
                        disabled={loadingGitRepos || pushing}
                      >
                        <SelectTrigger
                          aria-label="选择内部 Git 仓库"
                          className="h-8 w-40 bg-[#FFFFFF] text-xs"
                        >
                          <SelectValue placeholder="选择内部仓库" />
                        </SelectTrigger>
                        <SelectContent>
                          {repos.map((r) => (
                            <SelectItem key={r.name} value={r.name}>
                              {r.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    ) : (
                      <span className="rounded-lg bg-white px-2.5 py-1.5 text-[11.5px] text-[#86868B]">
                        {loadingGitRepos ? "加载仓库…" : "暂无内部仓"}
                      </span>
                    )}

                    <button
                      type="button"
                      disabled={hubLocked || creatingRepoBusy}
                      onClick={() => setCreatingRepoOpen((v) => !v)}
                      className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-full bg-white px-2.5 text-[11.5px] font-medium text-[#0066CC] shadow-[var(--sh-card)] transition-colors hover:bg-[#EEF5FE] disabled:opacity-45"
                    >
                      <Plus className="size-3" />
                      <span>新建内部仓</span>
                    </button>
                  </div>

                  <input
                    value={commitMessage}
                    onChange={(e) => setCommitMessage(e.target.value)}
                    disabled={hubLocked || !node.online || pushing}
                    placeholder={`提交说明（可选 · 推送至 ${targetBranch}）`}
                    className="h-8 min-w-[180px] flex-1 rounded-full bg-[#FFFFFF] px-3.5 text-xs text-[#1D1D1F] placeholder:text-[#86868B] shadow-[var(--sh-card)] outline-none focus:ring-2 focus:ring-[#0071E3] disabled:opacity-50"
                  />

                  <Button
                    type="button"
                    size="sm"
                    disabled={!canPush}
                    title={
                      hubLocked
                        ? "Hub 已锁定，禁止推送"
                        : !node.online
                          ? "边缘设备离线"
                          : !selectedRepo
                            ? "请先新建或选择一个内部仓库"
                            : `将远程变更推送至内部 Git 分支 ${targetBranch}（远端 hub-internal）`
                    }
                    onClick={() => void handlePushBranch()}
                    className="h-8 shrink-0 rounded-full px-4"
                  >
                    {pushing ? (
                      <Loader2 className="size-3.5 animate-spin" />
                    ) : (
                      <Upload className="size-3.5" />
                    )}
                    <span>{pushing ? "推送中…" : "推内部 Git 分支"}</span>
                  </Button>
                </div>

                {creatingRepoOpen && (
                  <form
                    onSubmit={handleCreateRepo}
                    className="flex flex-wrap items-center gap-2 rounded-[12px] bg-white px-3 py-2 shadow-[var(--sh-card)]"
                  >
                    <span className="text-[11.5px] font-medium text-[#424245]">新内部仓名称</span>
                    <input
                      autoFocus
                      value={newRepoName}
                      onChange={(e) => setNewRepoName(e.target.value)}
                      placeholder="例如：demo-service（字母数字._-）"
                      className="h-7 min-w-[180px] flex-1 rounded-lg bg-[#F5F5F7] px-2.5 font-mono text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:bg-white focus:ring-1 focus:ring-[#0071E3]"
                    />
                    <Button
                      type="submit"
                      size="xs"
                      disabled={!newRepoName.trim() || creatingRepoBusy}
                      className="rounded-full px-3"
                    >
                      {creatingRepoBusy ? "创建中…" : "创建"}
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      onClick={() => {
                        setCreatingRepoOpen(false);
                        setNewRepoName("");
                      }}
                      className="rounded-full bg-[#E8E8ED] px-3 hover:bg-[#DCDCE2]"
                    >
                      取消
                    </Button>
                  </form>
                )}

                {pushResult && (
                  <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[#0066CC]">
                    <Check className="size-3.5 shrink-0" />
                    <span className="font-mono">
                      已推送 {pushResult.branch} ({pushResult.commitHash.slice(0, 7)})
                    </span>
                    <span className="num text-[#6E6E73]">
                      · {pushResult.filesCommitted} 个文件 · 引擎{" "}
                      {pushResult.engine === "system" ? "系统" : "内置"}
                    </span>
                    {pushResult.skippedFiles && pushResult.skippedFiles.length > 0 && (
                      <Badge variant="warning" className="text-[11px]">
                        已拦截跳过 {pushResult.skippedFiles.length} 个敏感/超大文件
                      </Badge>
                    )}
                    <button
                      type="button"
                      onClick={() => switchToPrTab(pushResult.branch)}
                      className="ml-auto inline-flex cursor-pointer items-center gap-1 rounded-full bg-[#EEF5FE] px-2.5 py-0.5 text-[11px] font-medium text-[#0066CC] hover:bg-[#DCEBFC]"
                    >
                      <GitMerge className="size-3" />
                      <span>前往分支审查 (PR)</span>
                    </button>
                  </div>
                )}

                {pushError && (
                  <Alert variant="destructive" className="px-3 py-1.5 text-[11.5px]">
                    <AlertDescription className="text-[11.5px]">{pushError}</AlertDescription>
                  </Alert>
                )}
              </div>
            </>
          ) : (
            <>
              {/* Branch PR Tab Top Selector & Ahead/Behind + Commits Strip */}
              <Collapsible
                open={commitsExpanded}
                onOpenChange={setCommitsExpanded}
                className="shrink-0 border-b border-[#EBEBF0] bg-[#F5F5F7]/70 px-6 py-2.5"
              >
                <div className="flex flex-wrap items-center gap-2.5">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[11.5px] font-medium text-[#424245]">内部仓库</span>
                    {repos.length > 0 ? (
                      <Select
                        value={effectiveRepoName}
                        onValueChange={(nextRepo) => {
                          setSelectedRepoName(nextRepo);
                          setSelectedPrBranchName("");
                          setMergeResult(null);
                          setMergeError(null);
                          setConflictFiles(null);
                          setLoadingPrBranches(true);
                        }}
                        disabled={loadingGitRepos || merging}
                      >
                        <SelectTrigger
                          aria-label="选择审阅仓库"
                          className="h-8 w-40 bg-[#FFFFFF] text-xs"
                        >
                          <SelectValue placeholder="选择内部仓库" />
                        </SelectTrigger>
                        <SelectContent>
                          {repos.map((r) => (
                            <SelectItem key={r.name} value={r.name}>
                              {r.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    ) : (
                      <span className="rounded-lg bg-white px-2.5 py-1.5 text-[11.5px] text-[#86868B]">
                        暂无内部仓库
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5">
                    <span className="text-[11.5px] font-medium text-[#424245]">待审分支</span>
                    {botPrBranches.length > 0 ? (
                      <Select
                        value={effectivePrBranch}
                        onValueChange={(nextBranch) => {
                          setSelectedPrBranchName(nextBranch);
                          setMergeResult(null);
                          setMergeError(null);
                          setConflictFiles(null);
                          setLoadingPrSummary(true);
                        }}
                        disabled={loadingPrBranches || merging}
                      >
                        <SelectTrigger
                          aria-label="选择待审 bot 分支"
                          className="h-8 w-52 bg-[#FFFFFF] font-mono text-xs"
                        >
                          <SelectValue placeholder="选择 bot/* 分支" />
                        </SelectTrigger>
                        <SelectContent>
                          {botPrBranches.map((b) => (
                            <SelectItem key={b.name} value={b.name}>
                              {b.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    ) : (
                      <span className="rounded-lg bg-white px-2.5 py-1.5 text-[11.5px] text-[#86868B]">
                        {loadingPrBranches ? "加载分支…" : "暂无待审 bot/* 分支"}
                      </span>
                    )}
                  </div>

                  {effectivePrBranch && (
                    <Badge variant="outline" className="bg-white font-mono text-[11px]">
                      → {prDefaultBranch}
                    </Badge>
                  )}

                  {reviewedHeadSha && (
                    <Badge
                      variant="info"
                      title={`当前已审阅头指针 SHA: ${reviewedHeadSha}`}
                      className="num bg-white font-mono text-[11px] shadow-[var(--sh-card)]"
                    >
                      @{reviewedHeadSha.slice(0, 7)}
                    </Badge>
                  )}

                  {prSummary && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {isBranchAlreadyMerged ? (
                        <Badge
                          variant="secondary"
                          title={`该分支相对 ${prDefaultBranch} 无新增提交与文件差异，可直接删除清理`}
                          className="bg-[#EAF7EE] text-[11px] font-medium text-[#1D7D38]"
                        >
                          已合入 · 可清理
                        </Badge>
                      ) : (
                        <Badge variant="info" className="num text-[11px]">
                          领先 +{prSummary.aheadCount ?? 0}
                        </Badge>
                      )}
                      {(prSummary.behindCount ?? 0) > 0 && (
                        <Badge variant="secondary" className="num text-[11px]">
                          落后 -{prSummary.behindCount}
                        </Badge>
                      )}
                      {prSummary.commits && prSummary.commits.length > 0 && (
                        <CollapsibleTrigger asChild>
                          <button
                            type="button"
                            className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-white px-2.5 py-0.5 text-[11px] font-medium text-[#424245] shadow-[var(--sh-card)] hover:text-[#1D1D1F]"
                          >
                            {commitsExpanded ? (
                              <ChevronDown className="size-3" />
                            ) : (
                              <ChevronRight className="size-3" />
                            )}
                            <GitCommitHorizontal className="size-3 text-[#6E6E73]" />
                            <span className="num">
                              最近 {prSummary.commits.length} 条提交
                            </span>
                          </button>
                        </CollapsibleTrigger>
                      )}
                    </div>
                  )}
                </div>

                {prBranchError && (
                  <Alert variant="destructive" className="mt-2 px-3 py-1.5">
                    <AlertDescription>{prBranchError}</AlertDescription>
                  </Alert>
                )}

                {prSummary?.commits && prSummary.commits.length > 0 && (
                  <CollapsibleContent>
                    <div className="mt-2 flex max-h-28 flex-col gap-1 overflow-y-auto rounded-[10px] bg-white p-2 shadow-[var(--sh-card)]">
                      {prSummary.commits.map((c) => (
                        <div
                          key={c.hash}
                          className="flex items-center justify-between gap-2 text-[11.5px]"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <span className="num shrink-0 font-mono text-[11px] text-[#0066CC]">
                              {c.shortHash}
                            </span>
                            <span className="truncate text-[#1D1D1F]">{c.subject}</span>
                          </div>
                          <span className="num shrink-0 text-[10.5px] text-[#86868B]">
                            {c.author} · {formatShortTime(c.date)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </CollapsibleContent>
                )}

                <RemoteChangesWorktreesStrip
                  worktrees={visibleWorktrees}
                  expanded={worktreesExpanded}
                  onExpandedChange={setWorktreesExpanded}
                  effectivePrBranch={effectivePrBranch}
                  cleaningTaskId={cleaningTaskId}
                  hubLocked={hubLocked}
                  actionError={worktreeActionError}
                  onInspectDiff={handleInspectWorktreeDiff}
                  onRequestCleanup={(wt) => void handleCleanupWorktree(wt, false)}
                />
              </Collapsible>

              {/* Branch PR Tab Main Split Body */}
              <RemoteChangesDiffSplit
                files={filteredPrFiles}
                loadingList={loadingPrSummary}
                loadingListText="正在加载分支文件列表…"
                listError={prSummaryError}
                emptyListMessage={
                  !effectivePrBranch
                    ? "当前内部仓库暂无待审 bot/* 分支；可先在「工作区改动」推送。"
                    : prFiles.length === 0
                      ? `与 ${prDefaultBranch} 相比暂无文件差异。`
                      : "无匹配文件路径。"
                }
                searchQuery={prFileQuery}
                onSearchQueryChange={setPrFileQuery}
                searchPlaceholder="过滤分支变更文件…"
                searchAriaLabel="过滤分支变更文件路径"
                clearAriaLabel="清空分支文件过滤"
                selectedPath={selectedPrFilePath}
                selectedEntry={selectedPrEntry}
                onSelectFile={(entry) => void handleSelectPrFile(entry)}
                activeDiff={activePrDiff}
                loadingDiffPath={loadingPrDiffPath}
                loadingDiffText="正在按需拉取分支单文件 Diff…"
                diffError={prDiffError}
                emptyDiffIcon={<GitMerge className="size-5 text-[#6E6E73]" />}
                emptyDiffTitle={
                  prFiles.length > 0
                    ? "点击左侧分支变更文件按需加载 Diff"
                    : "暂无分支差异可审查"
                }
                emptyDiffDescription={`逐文件按需拉取 ${prDefaultBranch}...${effectivePrBranch || "bot/*"} 差异，审毕后在底部一键合入。`}
                onFollowUpPath={
                  hasRemoteTarget && node && botView && onFollowUpInChat
                    ? (filePath) => {
                        onFollowUpInChat(node.id, botView.bot.id, filePath, "git");
                        onClose();
                      }
                    : undefined
                }
              />

              {/* Branch PR Tab Bottom Bar — Serial Merge & Delete Branch */}
              <RemoteChangesPrMergeBar
                effectivePrBranch={effectivePrBranch}
                prDefaultBranch={prDefaultBranch}
                reviewedHeadSha={reviewedHeadSha}
                mergeStrategy={mergeStrategy}
                onMergeStrategyChange={setMergeStrategy}
                deleteAfterMerge={deleteAfterMerge}
                onDeleteAfterMergeChange={setDeleteAfterMerge}
                merging={merging}
                deletingBranch={deletingBranch}
                hubLocked={hubLocked}
                canMerge={canMerge}
                branchAlreadyMerged={isBranchAlreadyMerged}
                onOpenDeleteBranchConfirm={() => setDeleteBranchConfirmOpen(true)}
                onMergeBranch={() => void handleMergeBranch()}
                mergeResult={mergeResult}
                headMismatch={headMismatch}
                refreshingMismatch={refreshingMismatch}
                onRefreshAfterHeadMismatch={() => void handleRefreshAfterHeadMismatch()}
                conflictFiles={conflictFiles}
                mergeError={mergeError}
                onNotifyConflictInChat={
                  hasRemoteTarget && node && botView && onFollowUpInChat
                    ? (conflictDesc) => {
                        onFollowUpInChat(node.id, botView.bot.id, conflictDesc, "git");
                        onClose();
                      }
                    : undefined
                }
              />
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* Sibling Destructive ConfirmDialog: Delete Bot Branch */}
      <ConfirmDialog
        open={deleteBranchConfirmOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setDeleteBranchConfirmOpen(false);
        }}
        title={`确认删除分支「${effectivePrBranch}」？`}
        description={
          <>
            将从中心内部裸仓「{effectiveRepoName}」删除该{" "}
            <code className="font-mono">bot/*</code> 分支，不会删除边缘设备本地工作区文件。
          </>
        }
        confirmLabel={deletingBranch ? "删除中…" : "确认删除分支"}
        variant="destructive"
        busy={deletingBranch}
        onConfirm={handleConfirmDeleteBranch}
      />

      {/* Sibling Destructive ConfirmDialog: Force Cleanup Dirty Worktree */}
      <ConfirmDialog
        open={Boolean(forceCleanupConfirm)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setForceCleanupConfirm(null);
        }}
        title={`强制清理工作树「${forceCleanupConfirm?.worktree.branch ?? ""}」？`}
        description={`检测到未提交或未推送改动：${forceCleanupConfirm?.reason ?? ""}。强制清理将删除该隔离工作树目录，此操作不可恢复。`}
        confirmLabel={cleaningTaskId ? "清理中…" : "确认强制清理"}
        variant="destructive"
        busy={Boolean(cleaningTaskId)}
        onConfirm={async () => {
          if (forceCleanupConfirm) {
            await handleCleanupWorktree(forceCleanupConfirm.worktree, true);
          }
        }}
      />
    </>
  );
}
