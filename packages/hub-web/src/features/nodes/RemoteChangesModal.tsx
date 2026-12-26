/**
 * Hub-Bot Web — Lazy-Loaded Cross-Device Code Review & Branch PR Modal (HUB-26 + HUB-31)
 *
 * Loaded via `React.lazy` from `EdgeNodesView.tsx` & `BotsWorkbench.tsx`.
 * Strictly follows `hub-bot-desktop-ui` & React 19 + Zustand v5 rules:
 *   - 22px Apple Dialog, pure linear `×` close button, zero green dots, zero native `<select>`
 *   - 2-state Apple segmented toggle: 「工作区改动」 / 「分支审查 (PR)」
 *   - Reuses lazy per-file diff fetching + Shiki `diff` highlighting + `@tanstack/react-virtual`
 *   - Branch PR view supports merge (`merge`/`squash`/`ff-only`), delete `bot/*` branch with confirm,
 *     and 409 `MERGE_CONFLICT` conflict-file listing with one-click chat follow-up.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Dialog as DialogPrimitive } from "radix-ui";
import type { ThemedToken } from "shiki/core";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  FileCode,
  FileDiff,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  Loader2,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { HubApiClientError } from "@/lib/auth-api";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { highlightCodeLines } from "@/features/native-chat/codeHighlight";
import {
  apiDeleteInternalGitBranch,
  apiFetchInternalGitDiff,
  apiInspectRemoteBotChanges,
  apiListInternalGitBranches,
  apiMergeInternalGitBranch,
  extractHeadMismatchDetails,
  extractMergeConflictFiles,
  formatWorktreeStatusMeta,
  normalizeBranchFileStatus,
  shouldShowDirtyBehindBranchHint,
  type ChangedFileEntry,
  type ChangedFileStatus,
  type EdgeNodeView,
  type GitWorktreeView,
  type HeadMismatchDetails,
  type InspectChangesResult,
  type InternalGitBranchDiffResult,
  type InternalGitBranchEntry,
  type InternalGitMergeStrategy,
  type LocalWorkspaceSyncStatus,
  type MergeInternalGitBranchResult,
  type NodeBotView,
  type RemoteGitPushResult,
} from "./api";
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

interface CachedFileDiff {
  diff: string;
  binary: boolean;
  truncated: boolean;
}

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

function formatBytes(bytes?: number): string {
  if (bytes === undefined || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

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

function statusMeta(status: ChangedFileStatus): {
  short: string;
  label: string;
  className: string;
} {
  switch (status) {
    case "added":
      return { short: "A", label: "新增", className: "bg-[#EEF5FE] text-[#0066CC]" };
    case "untracked":
      return { short: "U", label: "未跟踪", className: "bg-[#EEF5FE] text-[#0066CC]" };
    case "deleted":
      return { short: "D", label: "删除", className: "bg-[#FFF1F0] text-[#D70015]" };
    case "renamed":
      return { short: "R", label: "重命名", className: "bg-[#FFF4E5] text-[#B64400]" };
    default:
      return { short: "M", label: "修改", className: "bg-[#FFF4E5] text-[#B64400]" };
  }
}

function splitPathParts(filePath: string): { base: string; dir: string } {
  const idx = filePath.lastIndexOf("/");
  if (idx < 0) return { base: filePath, dir: "" };
  return { base: filePath.slice(idx + 1), dir: filePath.slice(0, idx) };
}

function classifyDiffLine(line: string): "add" | "del" | "hunk" | "meta" | "context" {
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git")) {
    return "meta";
  }
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "context";
}

function VirtualizedDiffViewer({ diffText }: { diffText: string }) {
  const parentRef = useRef<HTMLDivElement>(null);
  const [tokenState, setTokenState] = useState<{
    key: string;
    lines: ThemedToken[][];
  } | null>(null);

  const lines = useMemo(() => (diffText ? diffText.split("\n") : []), [diffText]);
  const tokens = tokenState?.key === diffText ? tokenState.lines : null;

  useEffect(() => {
    if (!diffText) return;
    let cancelled = false;
    void highlightCodeLines(diffText, "diff").then((highlighted) => {
      if (!cancelled && highlighted) {
        setTokenState({ key: diffText, lines: highlighted });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [diffText]);

  // eslint-disable-next-line react-hooks/incompatible-library
  const rowVirtualizer = useVirtualizer({
    count: lines.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 22,
    overscan: 24,
  });

  if (lines.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center text-xs text-[#86868B]">
        该文件无文本差异可展示。
      </div>
    );
  }

  return (
    <div
      ref={parentRef}
      className="min-h-0 flex-1 overflow-auto bg-[#FFFFFF] font-mono text-[12px] leading-[22px]"
    >
      <div
        style={{
          height: `${rowVirtualizer.getTotalSize()}px`,
          width: "100%",
          position: "relative",
        }}
      >
        {rowVirtualizer.getVirtualItems().map((virtualRow) => {
          const lineText = lines[virtualRow.index] ?? "";
          const kind = classifyDiffLine(lineText);
          const rowTokens = tokens?.[virtualRow.index];
          const rowBg =
            kind === "add"
              ? "bg-[#ECFDF3]"
              : kind === "del"
                ? "bg-[#FFF1F0]"
                : kind === "hunk"
                  ? "bg-[#EEF5FE]"
                  : kind === "meta"
                    ? "bg-[#F5F5F7]"
                    : "bg-white";
          const fallbackColor =
            kind === "add"
              ? "text-[#146C2E]"
              : kind === "del"
                ? "text-[#B3261E]"
                : kind === "hunk"
                  ? "text-[#0066CC]"
                  : kind === "meta"
                    ? "text-[#6E6E73]"
                    : "text-[#1D1D1F]";

          return (
            <div
              key={virtualRow.key}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: "100%",
                height: `${virtualRow.size}px`,
                transform: `translateY(${virtualRow.start}px)`,
              }}
              className={`flex items-center px-3 whitespace-pre ${rowBg}`}
            >
              <span className="num mr-3 w-10 shrink-0 select-none text-right text-[11px] text-[#86868B]">
                {virtualRow.index + 1}
              </span>
              <span className={`min-w-0 flex-1 ${rowTokens ? "" : fallbackColor}`}>
                {rowTokens && rowTokens.length > 0
                  ? rowTokens.map((tok, i) => (
                      <span key={i} style={{ color: tok.color }}>
                        {tok.content}
                      </span>
                    ))
                  : lineText || " "}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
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
    taskId: string;
    branch: string;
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

  // Fetch branches when PR tab is active and repo changes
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

  // Fetch branch diff summary (metadata + changed file list, no path)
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

  // Async effect to load branches when entering PR tab or switching repo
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

  // Async effect to load branch diff file list when active PR branch changes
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

  async function handleSelectPrFile(filePath: string) {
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
          err instanceof Error ? err.message : `分支 ${effectivePrBranch} 合入 ${prDefaultBranch} 存在冲突`,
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
          taskId: wt.taskId,
          branch: wt.branch,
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
    () => (selectedPrFilePath ? prFiles.find((f) => f.path === selectedPrFilePath) ?? null : null),
    [prFiles, selectedPrFilePath],
  );
  const activePrDiff = selectedPrFilePath ? prDiffByPath[selectedPrFilePath] ?? null : null;

  const targetBranch = botView ? `bot/${botView.bot.id}` : effectivePrBranch || "bot/*";
  const canPush = Boolean(selectedRepo && node?.online && botView && !hubLocked && !pushing);
  const canMerge = Boolean(
    effectiveRepoName && effectivePrBranch && !hubLocked && !merging && !deletingBranch,
  );
  const isRefreshingActive =
    activeTab === "workspace"
      ? loadingList
      : loadingPrBranches || loadingPrSummary || loadingWorktrees || refreshingMismatch;

  return (
    <DialogPrimitive.Root
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/25 backdrop-blur-sm data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content className="fixed left-1/2 top-1/2 z-50 flex h-[min(82vh,780px)] w-[min(1060px,94vw)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-[22px] border border-[#E8E8ED] bg-[#FFFFFF] text-[#1D1D1F] tracking-normal shadow-[var(--sh-modal)] outline-none">
          {/* Header */}
          <div className="flex shrink-0 items-start justify-between gap-4 border-b border-[#EBEBF0] px-6 py-4">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-3">
                <div className="flex items-baseline gap-2">
                  <DialogPrimitive.Title className="inline-flex items-center gap-2 text-[16px] font-semibold text-[#1D1D1F]">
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
                  </DialogPrimitive.Title>
                  {hasRemoteTarget && node && botView && (
                    <span className="truncate text-xs text-[#6E6E73]">
                      {node.name} / {botView.bot.name}
                    </span>
                  )}
                </div>

                {/* Lightweight 2-State Apple Segmented Control (only when remote edge bot attached) */}
                {hasRemoteTarget && (
                  <div
                    role="tablist"
                    aria-label="审查视图切换"
                    className="inline-flex rounded-[10px] bg-[#E8E8ED] p-0.5"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeTab === "workspace"}
                      onClick={() => setActiveTab("workspace")}
                      className={`h-7 rounded-[8px] px-3 text-xs font-medium transition-all ${
                        activeTab === "workspace"
                          ? "bg-white text-[#1D1D1F] shadow-[var(--sh-card)]"
                          : "text-[#6E6E73] hover:text-[#1D1D1F]"
                      }`}
                    >
                      工作区改动
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeTab === "branch-pr"}
                      onClick={() => switchToPrTab()}
                      className={`inline-flex h-7 items-center gap-1 rounded-[8px] px-3 text-xs font-medium transition-all ${
                        activeTab === "branch-pr"
                          ? "bg-white text-[#1D1D1F] shadow-[var(--sh-card)]"
                          : "text-[#6E6E73] hover:text-[#1D1D1F]"
                      }`}
                    >
                      <GitMerge className="size-3" />
                      <span>分支审查 (PR)</span>
                    </button>
                  </div>
                )}
              </div>

              <DialogPrimitive.Description asChild>
                <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11.5px] text-[#6E6E73]">
                  {activeTab === "workspace" && hasRemoteTarget && node && botView ? (
                    changes ? (
                      <>
                        {changes.mode === "git" ? (
                          <>
                            <span className="inline-flex items-center gap-1 rounded-full bg-[#EEF5FE] px-2.5 py-0.5 font-mono text-[11px] font-medium text-[#0066CC]">
                              <GitBranch className="size-3" />
                              <span>{changes.branch || "HEAD"}</span>
                            </span>
                            {(changes.behindCount ?? 0) > 0 && (
                              <span className="num rounded-full bg-[#F5F5F7] px-2.5 py-0.5 text-[11px] font-medium text-[#424245]">
                                落后远端 {changes.behindCount} 个提交
                              </span>
                            )}
                          </>
                        ) : (
                          <>
                            <span className="inline-flex items-center gap-1 rounded-full bg-[#FFF4E5] px-2.5 py-0.5 text-[11px] font-medium text-[#B64400]">
                              <span>非 Git 目录快照 · 基准 {formatShortTime(changes.baseTime)}</span>
                            </span>
                            <button
                              type="button"
                              disabled={loadingList}
                              onClick={() => void loadChangesList(true)}
                              className="inline-flex h-6 items-center gap-1 rounded-full bg-[#F5F5F7] px-2.5 text-[11px] font-medium text-[#0066CC] transition-colors hover:bg-[#E8E8ED] disabled:opacity-50"
                            >
                              <RefreshCw className={`size-3 ${loadingList ? "animate-spin" : ""}`} />
                              <span>刷新基准</span>
                            </button>
                          </>
                        )}

                        <span className="rounded-full bg-[#F5F5F7] px-2 py-0.5 text-[11px] text-[#6E6E73]">
                          Git: {changes.gitEngine.mode === "system" ? "系统" : "内置"}
                        </span>

                        <span className="num text-[11px] text-[#86868B]">
                          共 {changes.totalFiles} 个变更文件
                          {changes.skippedCount ? ` · 已跳过 ${changes.skippedCount} 项敏感/忽略` : ""}
                        </span>
                      </>
                    ) : (
                      <span>按需只读拉取目标设备工作区改动，单文件点击后才请求 Diff。</span>
                    )
                  ) : (
                    <span>
                      在中心内部裸仓审阅 <code className="font-mono">bot/*</code> 分支提交与差异，确认无误后串行合入主分支。
                    </span>
                  )}
                </div>
              </DialogPrimitive.Description>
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
                className="grid size-8 place-items-center rounded-full bg-[#F5F5F7] text-[#6E6E73] transition-colors hover:bg-[#E8E8ED] hover:text-[#1D1D1F] disabled:opacity-45"
              >
                <RefreshCw className={`size-3.5 ${isRefreshingActive ? "animate-spin" : ""}`} />
              </button>
              <button
                type="button"
                aria-label="关闭变更审查弹窗"
                onClick={onClose}
                className="p-1 text-[#86868B] transition-colors hover:text-[#1D1D1F]"
              >
                <X className="size-4" />
              </button>
            </div>
          </div>

          {activeTab === "workspace" && hasRemoteTarget && node && botView ? (
            <>
              {/* HUB-35: Dirty working tree + behind main gentle branch guidance */}
              {shouldShowDirtyBehindBranchHint(changes) && (
                <div
                  role="status"
                  className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[#F2DFC2] bg-[#FFF8EB] px-6 py-2 text-xs text-[#B64400]"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <AlertTriangle className="size-3.5 shrink-0" />
                    <span>
                      当前工作区存在未提交改动且落后主干{" "}
                      <span className="num font-semibold">{changes?.behindCount}</span> 个提交 — 同步将自动保护本地文件；建议切换或推送至{" "}
                      <code className="rounded bg-[#FFF1D6] px-1 py-0.5 font-mono text-[11px]">
                        {targetBranch}
                      </code>{" "}
                      分支继续开发。
                    </span>
                  </div>
                  {repos.length > 0 && (
                    <button
                      type="button"
                      onClick={() => switchToPrTab(targetBranch)}
                      className="shrink-0 rounded-full border border-[#E6CDA6] bg-white px-2.5 py-0.5 text-[11px] font-medium text-[#B64400] transition-colors hover:bg-[#FFF2D9]"
                    >
                      查看分支审查
                    </button>
                  )}
                </div>
              )}

              {/* Workspace Tab Main Split Body */}
              <div className="flex min-h-0 flex-1 overflow-hidden">
                <aside className="flex w-[280px] shrink-0 flex-col border-r border-[#EBEBF0] bg-[#F5F5F7]">
                  <div className="border-b border-[#EBEBF0] p-3">
                    <div className="relative">
                      <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-[#86868B]" />
                      <input
                        value={fileQuery}
                        onChange={(e) => setFileQuery(e.target.value)}
                        placeholder="过滤变更文件…"
                        aria-label="过滤变更文件路径"
                        className="h-8 w-full rounded-full bg-[#FFFFFF] pl-8 pr-7 text-xs text-[#1D1D1F] placeholder:text-[#86868B] shadow-[var(--sh-card)] outline-none focus:ring-2 focus:ring-[#0071E3]"
                      />
                      {fileQuery && (
                        <button
                          type="button"
                          aria-label="清空文件过滤"
                          onClick={() => setFileQuery("")}
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#86868B] hover:text-[#1D1D1F]"
                        >
                          <X className="size-3" />
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
                    {loadingList ? (
                      <div className="flex items-center justify-center gap-2 py-12 text-xs text-[#86868B]">
                        <Loader2 className="size-3.5 animate-spin" />
                        <span>正在扫描远程变更…</span>
                      </div>
                    ) : listError ? (
                      <div className="rounded-[12px] bg-[#FFF1F0] p-3 text-xs text-[#D70015]">
                        {listError}
                      </div>
                    ) : filteredFiles.length === 0 ? (
                      <div className="px-3 py-12 text-center text-xs text-[#86868B]">
                        {allFiles.length === 0 ? "当前工作区暂无变更文件。" : "无匹配文件路径。"}
                      </div>
                    ) : (
                      filteredFiles.map((entry) => {
                        const active = selectedPath === entry.path;
                        const meta = statusMeta(entry.status);
                        const { base, dir } = splitPathParts(entry.path);
                        return (
                          <button
                            key={entry.path}
                            type="button"
                            onClick={() => void handleSelectWorkspaceFile(entry)}
                            className={`flex w-full items-start gap-2 rounded-[11px] px-2.5 py-2 text-left transition-all ${
                              active
                                ? "bg-[#FFFFFF] text-[#1D1D1F] shadow-[var(--sh-card)]"
                                : "text-[#1D1D1F] hover:bg-black/[.04]"
                            }`}
                          >
                            <span
                              title={meta.label}
                              className={`mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-md font-mono text-[10.5px] font-semibold ${meta.className}`}
                            >
                              {meta.short}
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="truncate font-mono text-[12px] font-medium text-[#1D1D1F]">
                                {base}
                              </div>
                              {dir && (
                                <div className="truncate font-mono text-[10.5px] text-[#86868B]">
                                  {dir}
                                </div>
                              )}
                              <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-[#86868B]">
                                {entry.binary && (
                                  <span className="rounded bg-[#E8E8ED] px-1 text-[#6E6E73]">
                                    二进制
                                  </span>
                                )}
                                {entry.sizeBytes !== undefined && (
                                  <span className="num">{formatBytes(entry.sizeBytes)}</span>
                                )}
                              </div>
                            </div>
                          </button>
                        );
                      })
                    )}
                  </div>
                </aside>

                <section className="flex min-w-0 flex-1 flex-col bg-[#FFFFFF]">
                  {!selectedPath ? (
                    <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
                      <div className="mb-2.5 grid size-10 place-items-center rounded-2xl bg-[#F5F5F7] text-[#6E6E73]">
                        <FileCode className="size-5" />
                      </div>
                      <div className="text-[13.5px] font-medium text-[#1D1D1F]">
                        {allFiles.length > 0 ? "选择左侧文件按需加载 Diff" : "工作区干净，暂无改动"}
                      </div>
                      <p className="mt-1 max-w-xs text-xs text-[#86868B]">
                        仅在点击具体文件时才通过只读通道拉取该文件差异，保护公网带宽与浏览器帧率。
                      </p>
                    </div>
                  ) : (
                    <>
                      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[#EBEBF0] px-4 py-2.5">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="truncate font-mono text-xs font-medium text-[#1D1D1F]">
                            {selectedPath}
                          </span>
                          {selectedEntry && (
                            <span
                              className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${statusMeta(selectedEntry.status).className}`}
                            >
                              {statusMeta(selectedEntry.status).label}
                            </span>
                          )}
                        </div>

                        {onFollowUpInChat && (
                          <button
                            type="button"
                            onClick={() => {
                              onFollowUpInChat(
                                node.id,
                                botView.bot.id,
                                selectedPath,
                                changes?.mode ?? "git",
                              );
                              onClose();
                            }}
                            className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-[#EEF5FE] px-3 text-[11.5px] font-medium text-[#0066CC] transition-colors hover:bg-[#DCEBFC]"
                          >
                            <MessageSquare className="size-3" />
                            <span>带路径回聊追问</span>
                          </button>
                        )}
                      </div>

                      {activeDiff?.truncated && (
                        <div className="flex shrink-0 items-center gap-2 border-b border-[#EBEBF0] bg-[#FFF4E5] px-4 py-1.5 text-[11.5px] text-[#B64400]">
                          <AlertTriangle className="size-3.5 shrink-0" />
                          <span>Diff 内容超过 256 KB 上限，已截断展示前部片段。</span>
                        </div>
                      )}

                      {loadingDiffPath === selectedPath ? (
                        <div className="flex flex-1 items-center justify-center gap-2 text-xs text-[#86868B]">
                          <Loader2 className="size-4 animate-spin" />
                          <span>正在按需拉取单文件 Diff…</span>
                        </div>
                      ) : diffError ? (
                        <div className="m-4 rounded-[12px] bg-[#FFF1F0] px-4 py-3 text-xs text-[#D70015]">
                          {diffError}
                        </div>
                      ) : activeDiff?.binary ? (
                        <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
                          <AlertTriangle className="mb-2 size-5 text-[#B64400]" />
                          <div className="text-[13px] font-medium text-[#1D1D1F]">
                            二进制文件不支持文本 Diff 预览
                          </div>
                          <p className="mt-1 text-xs text-[#86868B]">
                            可通过「带路径回聊追问」向远程 Bot 确认该文件改动详情。
                          </p>
                        </div>
                      ) : (
                        <VirtualizedDiffViewer diffText={activeDiff?.diff ?? ""} />
                      )}
                    </>
                  )}
                </section>
              </div>

              {/* Workspace Tab Bottom Bar — Push to Internal Git Branch */}
              <div className="shrink-0 border-t border-[#EBEBF0] bg-[#F5F5F7]/80 px-6 py-3">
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
                      className="inline-flex h-8 items-center gap-1 rounded-full bg-white px-2.5 text-[11.5px] font-medium text-[#0066CC] shadow-[var(--sh-card)] transition-colors hover:bg-[#EEF5FE] disabled:opacity-45"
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

                  <button
                    type="button"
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
                    className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-[#0071E3] px-4 text-xs font-medium text-white transition-colors hover:bg-[#0077ED] disabled:opacity-45"
                  >
                    {pushing ? (
                      <Loader2 className="size-3.5 animate-spin" />
                    ) : (
                      <Upload className="size-3.5" />
                    )}
                    <span>{pushing ? "推送中…" : "推内部 Git 分支"}</span>
                  </button>
                </div>

                {creatingRepoOpen && (
                  <form
                    onSubmit={handleCreateRepo}
                    className="mt-2.5 flex flex-wrap items-center gap-2 rounded-[12px] bg-white px-3 py-2 shadow-[var(--sh-card)]"
                  >
                    <span className="text-[11.5px] font-medium text-[#424245]">新内部仓名称</span>
                    <input
                      autoFocus
                      value={newRepoName}
                      onChange={(e) => setNewRepoName(e.target.value)}
                      placeholder="例如：demo-service（字母数字._-）"
                      className="h-7 min-w-[180px] flex-1 rounded-lg bg-[#F5F5F7] px-2.5 font-mono text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:bg-white focus:ring-1 focus:ring-[#0071E3]"
                    />
                    <button
                      type="submit"
                      disabled={!newRepoName.trim() || creatingRepoBusy}
                      className="h-7 rounded-full bg-[#0071E3] px-3 text-[11.5px] font-medium text-white hover:bg-[#0077ED] disabled:opacity-45"
                    >
                      {creatingRepoBusy ? "创建中…" : "创建"}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setCreatingRepoOpen(false);
                        setNewRepoName("");
                      }}
                      className="h-7 rounded-full bg-[#E8E8ED] px-3 text-[11.5px] font-medium text-[#424245] hover:bg-[#DCDCE2]"
                    >
                      取消
                    </button>
                  </form>
                )}

                {pushResult && (
                  <div className="mt-2 flex flex-wrap items-center gap-2 text-[11.5px] text-[#0066CC]">
                    <Check className="size-3.5 shrink-0" />
                    <span className="font-mono">
                      已推送 {pushResult.branch} ({pushResult.commitHash.slice(0, 7)})
                    </span>
                    <span className="num text-[#6E6E73]">
                      · {pushResult.filesCommitted} 个文件 · 引擎{" "}
                      {pushResult.engine === "system" ? "系统" : "内置"}
                    </span>
                    {pushResult.skippedFiles && pushResult.skippedFiles.length > 0 && (
                      <span className="rounded-full bg-[#FFF4E5] px-2 py-0.5 text-[11px] text-[#B64400]">
                        已拦截跳过 {pushResult.skippedFiles.length} 个敏感/超大文件
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => switchToPrTab(pushResult.branch)}
                      className="ml-auto inline-flex items-center gap-1 rounded-full bg-[#EEF5FE] px-2.5 py-0.5 text-[11px] font-medium text-[#0066CC] hover:bg-[#DCEBFC]"
                    >
                      <GitMerge className="size-3" />
                      <span>前往分支审查 (PR)</span>
                    </button>
                  </div>
                )}

                {pushError && (
                  <div className="mt-2 rounded-[10px] bg-[#FFF1F0] px-3 py-1.5 text-[11.5px] text-[#D70015]">
                    {pushError}
                  </div>
                )}
              </div>
            </>
          ) : (
            <>
              {/* Branch PR Tab Top Selector & Ahead/Behind + Commits Strip */}
              <div className="shrink-0 border-b border-[#EBEBF0] bg-[#F5F5F7]/70 px-6 py-2.5">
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
                    <span className="inline-flex items-center gap-1 rounded-full bg-white px-2.5 py-1 font-mono text-[11px] text-[#424245]">
                      <span>→ {prDefaultBranch}</span>
                    </span>
                  )}

                  {reviewedHeadSha && (
                    <span
                      title={`当前已审阅头指针 SHA: ${reviewedHeadSha}`}
                      className="num inline-flex items-center rounded-full bg-white px-2 py-0.5 font-mono text-[11px] text-[#0066CC] shadow-[var(--sh-card)]"
                    >
                      @{reviewedHeadSha.slice(0, 7)}
                    </span>
                  )}

                  {prSummary && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="num rounded-full bg-[#EEF5FE] px-2 py-0.5 text-[11px] font-medium text-[#0066CC]">
                        领先 +{prSummary.aheadCount ?? 0}
                      </span>
                      {(prSummary.behindCount ?? 0) > 0 && (
                        <span className="num rounded-full bg-[#E8E8ED] px-2 py-0.5 text-[11px] font-medium text-[#424245]">
                          落后 -{prSummary.behindCount}
                        </span>
                      )}
                      {prSummary.commits && prSummary.commits.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setCommitsExpanded((v) => !v)}
                          className="inline-flex items-center gap-1 rounded-full bg-white px-2.5 py-0.5 text-[11px] font-medium text-[#424245] shadow-[var(--sh-card)] hover:text-[#1D1D1F]"
                        >
                          {commitsExpanded ? (
                            <ChevronDown className="size-3" />
                          ) : (
                            <ChevronRight className="size-3" />
                          )}
                          <GitCommitHorizontal className="size-3 text-[#6E6E73]" />
                          <span className="num">最近 {prSummary.commits.length} 条提交</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {prBranchError && (
                  <div className="mt-2 rounded-[10px] bg-[#FFF1F0] px-3 py-1.5 text-xs text-[#D70015]">
                    {prBranchError}
                  </div>
                )}

                {/* Collapsible Compact Commits Summary */}
                {commitsExpanded && prSummary?.commits && prSummary.commits.length > 0 && (
                  <div className="mt-2 max-h-28 space-y-1 overflow-y-auto rounded-[10px] bg-white p-2 shadow-[var(--sh-card)]">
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
                )}

                {/* HUB-39: Compact Isolated Worktrees Management Strip (zero footprint when empty) */}
                {visibleWorktrees.length > 0 && (
                  <div className="mt-2.5 rounded-[12px] border border-[#E8E8ED] bg-white/95 px-3 py-2 shadow-[var(--sh-card)]">
                    <button
                      type="button"
                      aria-expanded={worktreesExpanded}
                      onClick={() => setWorktreesExpanded((v) => !v)}
                      className="flex w-full items-center justify-between gap-2 text-left"
                    >
                      <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[#1D1D1F]">
                        {worktreesExpanded ? (
                          <ChevronDown className="size-3.5 text-[#6E6E73]" />
                        ) : (
                          <ChevronRight className="size-3.5 text-[#6E6E73]" />
                        )}
                        <FolderGit2 className="size-3.5 text-[#0071E3]" />
                        <span>隔离 Worktrees</span>
                        <span className="num rounded-full bg-[#F5F5F7] px-2 py-0.5 text-[10.5px] font-medium text-[#6E6E73]">
                          {visibleWorktrees.filter((w) => w.status === "active").length} 活跃 /{" "}
                          {visibleWorktrees.length} 条
                        </span>
                      </div>
                      <span className="text-[11px] text-[#86868B]">
                        {worktreesExpanded ? "收起" : "展开管理"}
                      </span>
                    </button>

                    {worktreesExpanded && (
                      <div className="mt-2 max-h-36 space-y-1.5 overflow-y-auto border-t border-[#EBEBF0] pt-2">
                        {worktreeActionError && (
                          <div className="rounded-lg bg-[#FFF1F0] px-2.5 py-1.5 text-[11px] text-[#D70015]">
                            {worktreeActionError}
                          </div>
                        )}
                        {visibleWorktrees.map((wt) => {
                          const badge = formatWorktreeStatusMeta(wt.status);
                          const isCleaning = cleaningTaskId === wt.taskId;
                          const confirmingForce = forceCleanupConfirm?.taskId === wt.taskId;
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
                                  <span className="text-[11px] text-[#6E6E73]">
                                    {wt.assigneeBotName}
                                  </span>
                                  <span
                                    className={`inline-flex items-center gap-1 rounded-full px-2 py-0.2 text-[10px] font-medium ${badge.className}`}
                                  >
                                    <span className={`size-1.5 rounded-full ${badge.dotClassName}`} />
                                    <span>{badge.label}</span>
                                  </span>
                                  {wt.dirtyCount > 0 && (
                                    <span className="num rounded-full bg-[#FFF4E5] px-2 py-0.2 text-[10px] font-medium text-[#B64400]">
                                      脏文件 {wt.dirtyCount}
                                    </span>
                                  )}
                                  {wt.aheadCount > 0 && (
                                    <span className="num rounded-full bg-[#EEF5FE] px-2 py-0.2 text-[10px] font-medium text-[#0066CC]">
                                      领先 +{wt.aheadCount}
                                    </span>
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
                                    onClick={() => handleInspectWorktreeDiff(wt)}
                                    className="inline-flex h-6 items-center gap-1 rounded-full bg-white px-2.5 text-[11px] font-medium text-[#0066CC] shadow-[var(--sh-card)] transition-colors hover:bg-[#EEF5FE]"
                                  >
                                    <span>看 Diff</span>
                                  </button>
                                  <button
                                    type="button"
                                    disabled={hubLocked || isCleaning}
                                    title={
                                      hubLocked
                                        ? "Hub 已锁定，暂不可清理"
                                        : "安全清理该隔离工作树（脏改动或忙碌时自动拦截）"
                                    }
                                    onClick={() => void handleCleanupWorktree(wt, false)}
                                    className="inline-flex h-6 items-center gap-1 rounded-full bg-white px-2.5 text-[11px] font-medium text-[#6E6E73] shadow-[var(--sh-card)] transition-colors hover:bg-[#FFF1F0] hover:text-[#D70015] disabled:opacity-45"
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

                              {confirmingForce && forceCleanupConfirm && (
                                <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[#FFF8EB] px-2.5 py-1.5 text-[11px] text-[#B64400]">
                                  <span className="min-w-0 flex-1">
                                    包含未提交/未推送改动：{forceCleanupConfirm.reason}
                                  </span>
                                  <div className="flex shrink-0 items-center gap-1.5">
                                    <button
                                      type="button"
                                      onClick={() => setForceCleanupConfirm(null)}
                                      className="h-6 rounded-full bg-white px-2.5 text-[11px] font-medium text-[#424245] hover:bg-[#E8E8ED]"
                                    >
                                      取消
                                    </button>
                                    <button
                                      type="button"
                                      disabled={isCleaning || hubLocked}
                                      onClick={() => void handleCleanupWorktree(wt, true)}
                                      className="h-6 rounded-full bg-[#D70015] px-2.5 text-[11px] font-medium text-white hover:bg-[#B80012] disabled:opacity-45"
                                    >
                                      强制清理
                                    </button>
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Branch PR Tab Main Split Body */}
              <div className="flex min-h-0 flex-1 overflow-hidden">
                <aside className="flex w-[280px] shrink-0 flex-col border-r border-[#EBEBF0] bg-[#F5F5F7]">
                  <div className="border-b border-[#EBEBF0] p-3">
                    <div className="relative">
                      <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-[#86868B]" />
                      <input
                        value={prFileQuery}
                        onChange={(e) => setPrFileQuery(e.target.value)}
                        placeholder="过滤分支变更文件…"
                        aria-label="过滤分支变更文件路径"
                        className="h-8 w-full rounded-full bg-[#FFFFFF] pl-8 pr-7 text-xs text-[#1D1D1F] placeholder:text-[#86868B] shadow-[var(--sh-card)] outline-none focus:ring-2 focus:ring-[#0071E3]"
                      />
                      {prFileQuery && (
                        <button
                          type="button"
                          aria-label="清空分支文件过滤"
                          onClick={() => setPrFileQuery("")}
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#86868B] hover:text-[#1D1D1F]"
                        >
                          <X className="size-3" />
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
                    {loadingPrSummary ? (
                      <div className="flex items-center justify-center gap-2 py-12 text-xs text-[#86868B]">
                        <Loader2 className="size-3.5 animate-spin" />
                        <span>正在加载分支文件列表…</span>
                      </div>
                    ) : prSummaryError ? (
                      <div className="rounded-[12px] bg-[#FFF1F0] p-3 text-xs text-[#D70015]">
                        {prSummaryError}
                      </div>
                    ) : !effectivePrBranch ? (
                      <div className="px-3 py-12 text-center text-xs text-[#86868B]">
                        当前内部仓库暂无待审 `bot/*` 分支；可先在「工作区改动」推送。
                      </div>
                    ) : filteredPrFiles.length === 0 ? (
                      <div className="px-3 py-12 text-center text-xs text-[#86868B]">
                        {prFiles.length === 0
                          ? `与 ${prDefaultBranch} 相比暂无文件差异。`
                          : "无匹配文件路径。"}
                      </div>
                    ) : (
                      filteredPrFiles.map((entry) => {
                        const active = selectedPrFilePath === entry.path;
                        const meta = statusMeta(entry.status);
                        const { base, dir } = splitPathParts(entry.path);
                        return (
                          <button
                            key={entry.path}
                            type="button"
                            onClick={() => void handleSelectPrFile(entry.path)}
                            className={`flex w-full items-start gap-2 rounded-[11px] px-2.5 py-2 text-left transition-all ${
                              active
                                ? "bg-[#FFFFFF] text-[#1D1D1F] shadow-[var(--sh-card)]"
                                : "text-[#1D1D1F] hover:bg-black/[.04]"
                            }`}
                          >
                            <span
                              title={meta.label}
                              className={`mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-md font-mono text-[10.5px] font-semibold ${meta.className}`}
                            >
                              {meta.short}
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="truncate font-mono text-[12px] font-medium text-[#1D1D1F]">
                                {base}
                              </div>
                              {dir && (
                                <div className="truncate font-mono text-[10.5px] text-[#86868B]">
                                  {dir}
                                </div>
                              )}
                            </div>
                          </button>
                        );
                      })
                    )}
                  </div>
                </aside>

                <section className="flex min-w-0 flex-1 flex-col bg-[#FFFFFF]">
                  {!selectedPrFilePath ? (
                    <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
                      <div className="mb-2.5 grid size-10 place-items-center rounded-2xl bg-[#F5F5F7] text-[#6E6E73]">
                        <GitMerge className="size-5" />
                      </div>
                      <div className="text-[13.5px] font-medium text-[#1D1D1F]">
                        {prFiles.length > 0
                          ? "点击左侧分支变更文件按需加载 Diff"
                          : "暂无分支差异可审查"}
                      </div>
                      <p className="mt-1 max-w-xs text-xs text-[#86868B]">
                        逐文件按需拉取 {prDefaultBranch}...{effectivePrBranch || "bot/*"} 差异，审毕后在底部一键合入。
                      </p>
                    </div>
                  ) : (
                    <>
                      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[#EBEBF0] px-4 py-2.5">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="truncate font-mono text-xs font-medium text-[#1D1D1F]">
                            {selectedPrFilePath}
                          </span>
                          {selectedPrEntry && (
                            <span
                              className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${statusMeta(selectedPrEntry.status).className}`}
                            >
                              {statusMeta(selectedPrEntry.status).label}
                            </span>
                          )}
                        </div>

                        {hasRemoteTarget && node && botView && onFollowUpInChat && (
                          <button
                            type="button"
                            onClick={() => {
                              onFollowUpInChat(
                                node.id,
                                botView.bot.id,
                                selectedPrFilePath,
                                "git",
                              );
                              onClose();
                            }}
                            className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-[#EEF5FE] px-3 text-[11.5px] font-medium text-[#0066CC] transition-colors hover:bg-[#DCEBFC]"
                          >
                            <MessageSquare className="size-3" />
                            <span>带路径回聊追问</span>
                          </button>
                        )}
                      </div>

                      {activePrDiff?.truncated && (
                        <div className="flex shrink-0 items-center gap-2 border-b border-[#EBEBF0] bg-[#FFF4E5] px-4 py-1.5 text-[11.5px] text-[#B64400]">
                          <AlertTriangle className="size-3.5 shrink-0" />
                          <span>Diff 内容超过 256 KB 上限，已截断展示前部片段。</span>
                        </div>
                      )}

                      {loadingPrDiffPath === selectedPrFilePath ? (
                        <div className="flex flex-1 items-center justify-center gap-2 text-xs text-[#86868B]">
                          <Loader2 className="size-4 animate-spin" />
                          <span>正在按需拉取分支单文件 Diff…</span>
                        </div>
                      ) : prDiffError ? (
                        <div className="m-4 rounded-[12px] bg-[#FFF1F0] px-4 py-3 text-xs text-[#D70015]">
                          {prDiffError}
                        </div>
                      ) : (
                        <VirtualizedDiffViewer diffText={activePrDiff?.diff ?? ""} />
                      )}
                    </>
                  )}
                </section>
              </div>

              {/* Branch PR Tab Bottom Bar — Serial Merge & Delete Branch */}
              <div className="shrink-0 border-t border-[#EBEBF0] bg-[#F5F5F7]/80 px-6 py-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-3">
                    <div className="flex items-center gap-1.5">
                      <span className="text-[11.5px] font-medium text-[#424245]">合并策略</span>
                      <Select
                        value={mergeStrategy}
                        onValueChange={(v) => setMergeStrategy(v as InternalGitMergeStrategy)}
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
                        onCheckedChange={(checked) => setDeleteAfterMerge(checked === true)}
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
                      onClick={() => setDeleteBranchConfirmOpen(true)}
                      className="inline-flex h-8 items-center gap-1 rounded-full bg-white px-3 text-xs font-medium text-[#6E6E73] shadow-[var(--sh-card)] transition-colors hover:bg-[#FFF1F0] hover:text-[#D70015] disabled:opacity-45"
                    >
                      <Trash2 className="size-3.5" />
                      <span>删除分支</span>
                    </button>

                    <button
                      type="button"
                      disabled={!canMerge}
                      title={
                        hubLocked
                          ? "Hub 已锁定，禁止合入"
                          : !effectivePrBranch
                            ? "请选择待审 bot/* 分支"
                            : `串行合入 ${effectivePrBranch} 至 ${prDefaultBranch}${reviewedHeadSha ? ` (expectedHeadSha=${reviewedHeadSha.slice(0, 7)})` : ""}`
                      }
                      onClick={() => void handleMergeBranch()}
                      className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[#0071E3] px-4 text-xs font-medium text-white transition-colors hover:bg-[#0077ED] disabled:opacity-45"
                    >
                      {merging ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : (
                        <GitMerge className="size-3.5" />
                      )}
                      <span>{merging ? "合入中…" : `合入 ${prDefaultBranch}`}</span>
                    </button>
                  </div>
                </div>

                {/* Merge Success Banner */}
                {mergeResult && (
                  <div className="mt-2.5 space-y-1 rounded-[10px] bg-[#EEF5FE] px-3 py-2 text-[11.5px] text-[#0066CC]">
                    <div className="flex flex-wrap items-center gap-2">
                      <Check className="size-3.5 shrink-0" />
                      <span className="font-mono font-medium">
                        已合入 {mergeResult.targetBranch} ({mergeResult.mergedCommit.slice(0, 7)})
                      </span>
                      <span className="text-[#424245]">
                        · {formatLocalSyncNote(mergeResult.localSyncStatus, mergeResult.localSyncMessage)}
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
                    </div>
                    {mergeResult.worktreeCleanupWarnings &&
                      mergeResult.worktreeCleanupWarnings.length > 0 && (
                        <div className="rounded-lg bg-[#FFF8EB] px-2.5 py-1 text-[11px] text-[#B64400]">
                          以下隔离工作树已安全保留（未强删）：
                          {mergeResult.worktreeCleanupWarnings
                            .map((w) => `${w.taskId}: ${w.reason}`)
                            .join("；")}
                        </div>
                      )}
                  </div>
                )}

                {/* 409 HEAD_MISMATCH Anti-Drift Gate Alert (HUB-39) */}
                {headMismatch && (
                  <div
                    role="alert"
                    className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-[12px] border border-[#F2DFC2] bg-[#FFF8EB] px-3.5 py-2.5 text-xs text-[#B64400]"
                  >
                    <div className="flex min-w-0 items-center gap-2">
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
                    </div>
                    <button
                      type="button"
                      disabled={refreshingMismatch}
                      onClick={() => void handleRefreshAfterHeadMismatch()}
                      className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-[#0071E3] px-3 text-[11.5px] font-medium text-white transition-colors hover:bg-[#0077ED] disabled:opacity-45"
                    >
                      <RefreshCw
                        className={`size-3 ${refreshingMismatch ? "animate-spin" : ""}`}
                      />
                      <span>{refreshingMismatch ? "刷新中…" : "刷新最新 Diff"}</span>
                    </button>
                  </div>
                )}

                {/* 409 MERGE_CONFLICT Inline Alert with One-Click Chat Notification */}
                {conflictFiles !== null && (
                  <div className="mt-2.5 rounded-[12px] bg-[#FFF1F0] px-3.5 py-2.5 text-xs text-[#D70015]">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 font-medium">
                        <AlertTriangle className="size-3.5 shrink-0" />
                        <span>
                          合入冲突（409 MERGE_CONFLICT），裸仓未受影响
                          {conflictFiles.length > 0 ? ` · ${conflictFiles.length} 个冲突文件` : ""}
                        </span>
                      </div>
                      {hasRemoteTarget && node && botView && onFollowUpInChat && (
                        <button
                          type="button"
                          onClick={() => {
                            const targetDesc =
                              conflictFiles.length > 0
                                ? `${conflictFiles.join(", ")}（${effectivePrBranch} 合入 ${prDefaultBranch} 冲突，请先同步最新 ${prDefaultBranch} 解冲突后重推）`
                                : `${effectivePrBranch} 合入 ${prDefaultBranch} 存在冲突，请先同步最新 ${prDefaultBranch} 解冲突后重推`;
                            onFollowUpInChat(node.id, botView.bot.id, targetDesc, "git");
                            onClose();
                          }}
                          className="inline-flex h-7 items-center gap-1 rounded-full bg-white px-3 text-[11.5px] font-medium text-[#0066CC] shadow-[var(--sh-card)] hover:bg-[#EEF5FE]"
                        >
                          <MessageSquare className="size-3" />
                          <span>在对话中通知员工解冲突</span>
                        </button>
                      )}
                    </div>
                    {conflictFiles.length > 0 && (
                      <div className="mt-2 flex flex-wrap gap-1.5">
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
                  </div>
                )}

                {mergeError && conflictFiles === null && !headMismatch && (
                  <div className="mt-2 rounded-[10px] bg-[#FFF1F0] px-3 py-1.5 text-[11.5px] text-[#D70015]">
                    {mergeError}
                  </div>
                )}
              </div>
            </>
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>

      {/* Delete Bot Branch Secondary Confirmation Dialog */}
      <DialogPrimitive.Root
        open={deleteBranchConfirmOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setDeleteBranchConfirmOpen(false);
        }}
      >
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fixed inset-0 z-[60] bg-black/25 backdrop-blur-sm" />
          <DialogPrimitive.Content className="fixed left-1/2 top-1/2 z-[60] w-[min(420px,92vw)] -translate-x-1/2 -translate-y-1/2 rounded-[22px] border border-[#E8E8ED] bg-[#FFFFFF] p-6 text-[#1D1D1F] tracking-normal shadow-[var(--sh-modal)] outline-none">
            <div className="flex items-start justify-between gap-3">
              <DialogPrimitive.Title className="text-[16px] font-semibold text-[#1D1D1F]">
                确认删除分支「{effectivePrBranch}」？
              </DialogPrimitive.Title>
              <button
                type="button"
                aria-label="关闭删除确认"
                onClick={() => setDeleteBranchConfirmOpen(false)}
                className="p-0.5 text-[#86868B] hover:text-[#1D1D1F]"
              >
                <X className="size-4" />
              </button>
            </div>
            <DialogPrimitive.Description className="mt-2 text-xs leading-relaxed text-[#6E6E73]">
              将从中心内部裸仓「{effectiveRepoName}」删除该 <code className="font-mono">bot/*</code> 分支，不会删除边缘设备本地工作区文件。
            </DialogPrimitive.Description>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleteBranchConfirmOpen(false)}
                className="h-9 rounded-full bg-[#E8E8ED] px-4 text-xs font-medium text-[#1D1D1F] hover:bg-[#DCDCE2]"
              >
                取消
              </button>
              <button
                type="button"
                disabled={deletingBranch}
                onClick={() => void handleConfirmDeleteBranch()}
                className="h-9 rounded-full bg-[#D70015] px-4 text-xs font-medium text-white hover:bg-[#B80012] disabled:opacity-50"
              >
                {deletingBranch ? "删除中…" : "确认删除分支"}
              </button>
            </div>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
    </DialogPrimitive.Root>
  );
}
