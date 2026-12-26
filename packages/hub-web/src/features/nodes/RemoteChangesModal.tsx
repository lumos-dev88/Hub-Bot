/**
 * Hub-Bot Web — Lazy-Loaded Cross-Device Read-Only Code Changes Review Modal (HUB-26)
 *
 * Loaded via `React.lazy` from `EdgeNodesView.tsx` to keep initial bundle lean.
 * Strictly follows `hub-bot-desktop-ui` & React 19 + Zustand v5 rules:
 *   - 22px Apple Dialog, pure linear `×` close button, zero green dots, zero native `<select>`
 *   - Left: changed files list + lightweight filename filter + Git/Snapshot mode header
 *   - Right: lazy per-file diff fetch (`?path=...`), Shiki `diff` syntax highlighting + `@tanstack/react-virtual`
 *   - Bottom: one-click follow-up in remote chat + minimalist push to internal bare Git branch (`bot/*`)
 */

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Dialog as DialogPrimitive } from "radix-ui";
import type { ThemedToken } from "shiki/core";
import {
  AlertTriangle,
  Check,
  FileCode,
  FileDiff,
  GitBranch,
  Loader2,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
  Upload,
  X,
} from "lucide-react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { highlightCodeLines } from "@/features/native-chat/codeHighlight";
import {
  apiInspectRemoteBotChanges,
  type ChangedFileEntry,
  type ChangedFileStatus,
  type EdgeNodeView,
  type InspectChangesResult,
  type NodeBotView,
  type RemoteGitPushResult,
} from "./api";
import { EMPTY_INTERNAL_GIT_REPOS, useNodesStore } from "./useNodesStore";

export interface RemoteChangesModalProps {
  open: boolean;
  workspaceId: string;
  node: EdgeNodeView | null;
  botView: NodeBotView | null;
  hubLocked?: boolean;
  onClose: () => void;
  onFollowUpInChat: (
    nodeId: string,
    botId: string,
    filePath: string,
    mode: "git" | "snapshot",
  ) => void;
}

interface CachedFileDiff {
  diff: string;
  binary: boolean;
  truncated: boolean;
}

const EMPTY_FILES: ChangedFileEntry[] = [];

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
  if (!props.open || !props.node || !props.botView) return null;
  const modalKey = `${props.node.id}-${props.botView.bot.id}`;
  return (
    <RemoteChangesModalBody
      key={modalKey}
      workspaceId={props.workspaceId}
      node={props.node}
      botView={props.botView}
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
  hubLocked = false,
  onClose,
  onFollowUpInChat,
}: {
  workspaceId: string;
  node: EdgeNodeView;
  botView: NodeBotView;
  hubLocked?: boolean;
  onClose: () => void;
  onFollowUpInChat: RemoteChangesModalProps["onFollowUpInChat"];
}) {
  const wsId = workspaceId || "ws-default";
  const repos = useNodesStore((s) => s.gitReposByWorkspace[wsId] ?? EMPTY_INTERNAL_GIT_REPOS);
  const loadingGitRepos = useNodesStore((s) => s.loadingGitRepos);
  const refreshInternalGitRepos = useNodesStore((s) => s.refreshInternalGitRepos);
  const createInternalGitRepo = useNodesStore((s) => s.createInternalGitRepo);
  const pushRemoteBotGitBranch = useNodesStore((s) => s.pushRemoteBotGitBranch);

  const [changes, setChanges] = useState<InspectChangesResult | null>(null);
  const [loadingList, setLoadingList] = useState(true);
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

  const listGenRef = useRef(0);
  const diffGenRef = useRef(0);

  const loadChangesList = useCallback(
    async (refreshBaseline = false) => {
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
    [node.id, botView.bot.id],
  );

  useEffect(() => {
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
    void refreshInternalGitRepos(wsId);
    return () => {
      cancelled = true;
    };
  }, [node.id, botView.bot.id, refreshInternalGitRepos, wsId]);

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

  async function handleSelectFile(entry: ChangedFileEntry) {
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
    if (!selectedRepo || pushing || hubLocked || !node.online) return;
    setPushing(true);
    setPushError(null);
    setPushResult(null);
    try {
      const res = await pushRemoteBotGitBranch(node.id, botView.bot.id, {
        repoUrl: selectedRepo.clonePath,
        branch: `bot/${botView.bot.id}`,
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

  const allFiles = changes?.files ?? EMPTY_FILES;
  const filteredFiles = useMemo(() => {
    const q = fileQuery.trim().toLowerCase();
    if (!q) return allFiles;
    return allFiles.filter((f) => f.path.toLowerCase().includes(q));
  }, [allFiles, fileQuery]);

  const selectedEntry = useMemo(
    () => (selectedPath ? allFiles.find((f) => f.path === selectedPath) ?? null : null),
    [allFiles, selectedPath],
  );
  const activeDiff = selectedPath ? diffByPath[selectedPath] ?? null : null;
  const targetBranch = `bot/${botView.bot.id}`;
  const canPush = Boolean(selectedRepo && node.online && !hubLocked && !pushing);

  return (
    <DialogPrimitive.Root
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/25 backdrop-blur-sm data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content className="fixed left-1/2 top-1/2 z-50 flex h-[min(78vh,740px)] w-[min(1040px,94vw)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-[22px] border border-[#E8E8ED] bg-[#FFFFFF] text-[#1D1D1F] tracking-normal shadow-[var(--sh-modal)] outline-none">
          {/* Header */}
          <div className="flex shrink-0 items-start justify-between gap-4 border-b border-[#EBEBF0] px-6 py-4">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-baseline gap-2">
                <DialogPrimitive.Title className="inline-flex items-center gap-2 text-[16px] font-semibold text-[#1D1D1F]">
                  <FileDiff className="size-4 text-[#0071E3]" />
                  <span>远程变更审查</span>
                </DialogPrimitive.Title>
                <span className="truncate text-xs text-[#6E6E73]">
                  {node.name} / {botView.bot.name}
                </span>
              </div>

              <DialogPrimitive.Description asChild>
                <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11.5px] text-[#6E6E73]">
                  {changes ? (
                    <>
                      {changes.mode === "git" ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-[#EEF5FE] px-2.5 py-0.5 font-mono text-[11px] font-medium text-[#0066CC]">
                          <GitBranch className="size-3" />
                          <span>{changes.branch || "HEAD"}</span>
                        </span>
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
                  )}
                </div>
              </DialogPrimitive.Description>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                title="重新扫描变更列表"
                aria-label="刷新变更列表"
                disabled={loadingList}
                onClick={() => void loadChangesList(false)}
                className="grid size-8 place-items-center rounded-full bg-[#F5F5F7] text-[#6E6E73] transition-colors hover:bg-[#E8E8ED] hover:text-[#1D1D1F] disabled:opacity-45"
              >
                <RefreshCw className={`size-3.5 ${loadingList ? "animate-spin" : ""}`} />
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

          {/* Main Split Body */}
          <div className="flex min-h-0 flex-1 overflow-hidden">
            {/* Left File List */}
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

              <div className="min-h-0 flex-1 overflow-y-auto p-2 space-y-1">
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
                        onClick={() => void handleSelectFile(entry)}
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

            {/* Right Lazy Per-File Diff Viewer */}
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
                  {/* Selected File Action Subheader */}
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
                  </div>

                  {/* Truncated Warning */}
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

          {/* Bottom Action Bar — Push to Internal Git Branch (`bot/*`) */}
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
                        : `将远程变更推送至内部 Git 分支 ${targetBranch}`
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

            {/* Inline Create Internal Bare Repo Form */}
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

            {/* Push Feedback */}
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
              </div>
            )}

            {pushError && (
              <div className="mt-2 rounded-[10px] bg-[#FFF1F0] px-3 py-1.5 text-[11.5px] text-[#D70015]">
                {pushError}
              </div>
            )}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
