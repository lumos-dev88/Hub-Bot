import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  Clock,
  Copy,
  FileCode2,
  FileDiff,
  GitBranch,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  changedFileStatusMeta,
  formatByteSize,
  formatGitEngineLabel,
  parseDiffLines,
} from "@/lib/diff";
import { shouldShowDirtyBehindHint } from "@/lib/diagnostics";
import { formatDateTime } from "@/lib/format";
import { NodeApiError, fetchBotChanges } from "@/lib/node-api";
import type { ChangedFileEntry, InspectChangesResult } from "@/lib/types";
import { cn } from "@/lib/utils";

function extractErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof NodeApiError && err.message) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

function UnifiedDiffView({ diff }: { diff: string }) {
  const lines = useMemo(() => parseDiffLines(diff), [diff]);

  if (lines.length === 0) {
    return (
      <div className="flex h-full items-center justify-center p-8 text-[13px] text-[#86868B]">
        该文件暂无可展示的文本差异。
      </div>
    );
  }

  return (
    <div className="min-w-max font-mono text-[12px] leading-[1.6] num">
      {lines.map((line) => (
        <div
          key={line.index}
          className={cn(
            "flex px-3 whitespace-pre",
            line.kind === "add" && "bg-[#EAF6ED] text-[#115E29]",
            line.kind === "del" && "bg-[#FFF0F1] text-[#A8071A]",
            line.kind === "hunk" && "bg-[#EEF5FE] text-[#0058B0]",
            line.kind === "meta" && "bg-[#F5F5F7] text-[#6E6E73]",
            line.kind === "context" && "text-[#1D1D1F]",
          )}
        >
          <span className="w-10 shrink-0 pr-2 text-right text-[11px] text-[#86868B]/80 select-none">
            {line.oldLine ?? ""}
          </span>
          <span className="w-10 shrink-0 pr-3 text-right text-[11px] text-[#86868B]/80 select-none">
            {line.newLine ?? ""}
          </span>
          <span className="flex-1">{line.text}</span>
        </div>
      ))}
    </div>
  );
}

export interface BotChangesModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  botId: string;
  botName: string;
}

export function BotChangesModal({
  open,
  onOpenChange,
  botId,
  botName,
}: BotChangesModalProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="h-[min(78vh,680px)] w-[min(920px,calc(100vw-32px))] p-6">
        <DialogHeader className="mb-3 shrink-0">
          <DialogTitle className="text-[20px] leading-[26px]">
            工作区变更 · {botName}
          </DialogTitle>
          <DialogDescription>
            按需只读查看本地目录变更，点击文件后拉取单文件差异（不经 WebSocket 推送）。
          </DialogDescription>
        </DialogHeader>

        {open ? <BotChangesModalBody key={botId} botId={botId} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function BotChangesModalBody({ botId }: { botId: string }) {
  const [summary, setSummary] = useState<InspectChangesResult | null>(null);
  const [loadingList, setLoadingList] = useState(true);
  const [refreshingBaseline, setRefreshingBaseline] = useState(false);
  const [listError, setListError] = useState<string | null>(null);

  const [filterText, setFilterText] = useState("");
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [fileResult, setFileResult] = useState<InspectChangesResult | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);

  const listAbortRef = useRef<AbortController | null>(null);
  const diffAbortRef = useRef<AbortController | null>(null);
  const diffCacheRef = useRef<Map<string, InspectChangesResult>>(new Map());

  useEffect(() => {
    const controller = new AbortController();
    listAbortRef.current = controller;

    fetchBotChanges(botId, { signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted) return;
        setSummary(data);
        setListError(null);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setListError(extractErrorMessage(err, "获取变更列表失败"));
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoadingList(false);
        }
      });

    return () => {
      controller.abort();
      diffAbortRef.current?.abort();
    };
  }, [botId]);

  const loadList = async (opts: { refreshBaseline?: boolean } = {}) => {
    listAbortRef.current?.abort();
    diffAbortRef.current?.abort();
    diffCacheRef.current.clear();

    const controller = new AbortController();
    listAbortRef.current = controller;

    setListError(null);
    if (opts.refreshBaseline) {
      setRefreshingBaseline(true);
    } else {
      setLoadingList(true);
    }

    try {
      const data = await fetchBotChanges(botId, {
        refreshBaseline: opts.refreshBaseline,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      setSummary(data);
      setSelectedPath(null);
      setFileResult(null);
      setDiffError(null);
    } catch (err) {
      if (controller.signal.aborted) return;
      setListError(
        extractErrorMessage(
          err,
          opts.refreshBaseline ? "刷新目录快照基准失败" : "获取变更列表失败",
        ),
      );
    } finally {
      if (!controller.signal.aborted) {
        setLoadingList(false);
        setRefreshingBaseline(false);
      }
    }
  };

  const handleSelectFile = async (entry: ChangedFileEntry) => {
    setSelectedPath(entry.path);
    setDiffError(null);
    setCopiedPath(false);

    const cached = diffCacheRef.current.get(entry.path);
    if (cached) {
      setFileResult(cached);
      setLoadingDiff(false);
      return;
    }

    diffAbortRef.current?.abort();
    const controller = new AbortController();
    diffAbortRef.current = controller;
    setFileResult(null);
    setLoadingDiff(true);

    try {
      const data = await fetchBotChanges(botId, {
        path: entry.path,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      diffCacheRef.current.set(entry.path, data);
      setFileResult(data);
    } catch (err) {
      if (controller.signal.aborted) return;
      setDiffError(extractErrorMessage(err, "拉取单文件差异失败"));
    } finally {
      if (!controller.signal.aborted) {
        setLoadingDiff(false);
      }
    }
  };

  const handleCopyPath = async () => {
    if (!selectedPath) return;
    try {
      await navigator.clipboard.writeText(selectedPath);
      setCopiedPath(true);
      setTimeout(() => setCopiedPath(false), 1400);
    } catch {
      // Clipboard unavailable
    }
  };

  const filteredFiles = useMemo(() => {
    const files = summary?.files ?? [];
    const q = filterText.trim().toLowerCase();
    if (!q) return files;
    return files.filter((item) => item.path.toLowerCase().includes(q));
  }, [summary, filterText]);

  const selectedEntry = useMemo(
    () =>
      selectedPath
        ? (summary?.files ?? []).find((item) => item.path === selectedPath) ?? null
        : null,
    [summary, selectedPath],
  );

  const isBinary = Boolean(fileResult?.binary || selectedEntry?.binary);
  const isSnapshot = summary?.mode === "snapshot";
  const showDirtyBehindHint = shouldShowDirtyBehindHint(summary);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      {/* Mode & Controls Strip */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-[12px] bg-[#F5F5F7] px-3.5 py-2 text-[12px] text-[#6E6E73]">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {summary ? (
            <>
              <span className="inline-flex items-center gap-1 rounded-full bg-white px-2.5 py-0.5 font-medium text-[#1D1D1F] shadow-[inset_0_0_0_1px_#E4E4EA]">
                {isSnapshot ? (
                  <>
                    <Clock className="h-3 w-3 text-[#6E6E73]" />
                    <span>目录快照</span>
                  </>
                ) : (
                  <>
                    <GitBranch className="h-3 w-3 text-[#6E6E73]" />
                    <span className="font-mono">{summary.branch || "Git"}</span>
                  </>
                )}
              </span>

              {summary.mode === "git" && (summary.behindCount ?? 0) > 0 && (
                <span
                  title={
                    summary.trackingRemote
                      ? `相对远端 ${summary.trackingRemote} 落后 ${summary.behindCount} 个提交`
                      : `落后远端 ${summary.behindCount} 个提交`
                  }
                  className="inline-flex items-center rounded-full bg-[#FFF4E5] px-2.5 py-0.5 text-[11.5px] font-medium text-[#B64400] num"
                >
                  落后远端 {summary.behindCount} 个提交
                </span>
              )}

              <span className="text-[#86868B]">
                {formatGitEngineLabel(summary.gitEngine)}
              </span>

              {isSnapshot && summary.baseTime && (
                <span className="font-mono text-[11.5px] text-[#6E6E73] num">
                  基准：{formatDateTime(summary.baseTime)}
                </span>
              )}

              <span className="text-[#86868B] num">
                共 {summary.totalFiles} 处变更
              </span>
            </>
          ) : (
            <span>正在扫描工作区变更…</span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {isSnapshot && (
            <Button
              variant="outline"
              size="xs"
              disabled={loadingList || refreshingBaseline}
              onClick={() => void loadList({ refreshBaseline: true })}
            >
              <RotateCcw
                className={cn("h-3 w-3", refreshingBaseline && "animate-spin")}
              />
              <span>{refreshingBaseline ? "重置中…" : "刷新基准"}</span>
            </Button>
          )}
          <Button
            variant="secondary"
            size="xs"
            disabled={loadingList || refreshingBaseline}
            onClick={() => void loadList()}
          >
            <RefreshCw className={cn("h-3 w-3", loadingList && "animate-spin")} />
            <span>刷新</span>
          </Button>
        </div>
      </div>

      {showDirtyBehindHint && summary && (
        <div
          role="note"
          className="flex shrink-0 items-center gap-2 rounded-[12px] bg-[#FFF4E5] px-3.5 py-2 text-[12px] leading-[18px] text-[#B64400]"
        >
          <GitBranch className="h-3.5 w-3.5 shrink-0" />
          <span>
            工作区有未提交改动（落后远端{" "}
            <strong className="font-semibold num">{summary.behindCount}</strong>{" "}
            个提交），同步将自动保护本地文件；建议切换{" "}
            <code className="rounded bg-white/75 px-1 py-0.2 font-mono text-[11.5px] text-[#8A3B00]">
              bot/*
            </code>{" "}
            分支继续开发。
          </span>
        </div>
      )}

      {listError && (
        <div
          role="alert"
          className="flex shrink-0 items-start gap-2 rounded-[12px] bg-[#FFF0F1] px-3.5 py-2.5 text-[12.5px] text-[#D70015]"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span className="min-w-0 break-words">{listError}</span>
        </div>
      )}

      {/* Split Pane: Left Changed Files + Right On-Demand Diff */}
      <div className="flex min-h-0 flex-1 gap-3 overflow-hidden">
        {/* Left Pane: Changed File List */}
        <div className="flex w-[268px] shrink-0 flex-col rounded-[14px] bg-[#F5F5F7] p-2.5">
          {(summary?.files.length ?? 0) > 0 && (
            <div className="relative mb-2 shrink-0">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#86868B]" />
              <input
                type="text"
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                placeholder="筛选文件路径…"
                aria-label="筛选变更文件路径"
                className="h-8 w-full rounded-[9px] border border-transparent bg-white pl-8 pr-7 text-[12px] text-[#1D1D1F] placeholder:text-[#86868B] focus:border-[#007AFF] focus:outline-none"
              />
              {filterText && (
                <button
                  type="button"
                  aria-label="清除路径筛选"
                  onClick={() => setFilterText("")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 cursor-pointer text-[#86868B] hover:text-[#1D1D1F]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          )}

          <div className="min-h-0 flex-1 space-y-1 overflow-y-auto pr-0.5">
            {loadingList && !summary ? (
              <div className="flex items-center justify-center gap-2 py-12 text-[12.5px] text-[#86868B]">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>扫描中…</span>
              </div>
            ) : filteredFiles.length === 0 ? (
              <div className="px-2 py-10 text-center text-[12.5px] text-[#86868B]">
                {(summary?.files.length ?? 0) === 0
                  ? "工作区干净，暂无未提交改动。"
                  : "没有匹配的文件路径。"}
              </div>
            ) : (
              filteredFiles.map((entry) => {
                const isSelected = selectedPath === entry.path;
                const badge = changedFileStatusMeta(entry.status);
                const sizeLabel = formatByteSize(entry.sizeBytes);

                return (
                  <button
                    key={entry.path}
                    type="button"
                    onClick={() => void handleSelectFile(entry)}
                    title={entry.path}
                    className={cn(
                      "flex w-full cursor-pointer items-center justify-between gap-2 rounded-[10px] px-2.5 py-2 text-left transition-all",
                      isSelected
                        ? "bg-white text-[#1D1D1F] shadow-[var(--sh-card)]"
                        : "text-[#424245] hover:bg-[#EBEBF0]/80 hover:text-[#1D1D1F]",
                    )}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        title={badge.label}
                        className={cn(
                          "inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[6px] font-mono text-[11px] font-semibold",
                          badge.tone === "add" && "bg-[#EAF6ED] text-[#1D7D38]",
                          badge.tone === "mod" && "bg-[#EEF5FE] text-[#0058B0]",
                          badge.tone === "del" && "bg-[#FFF0F1] text-[#D70015]",
                          badge.tone === "warn" && "bg-[#FFF4E5] text-[#B64400]",
                        )}
                      >
                        {badge.code}
                      </span>
                      <span className="truncate font-mono text-[12px]">
                        {entry.path}
                      </span>
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      {entry.binary ? (
                        <span className="rounded bg-[#E8E8ED] px-1.5 py-0.5 text-[10px] text-[#6E6E73]">
                          BIN
                        </span>
                      ) : sizeLabel ? (
                        <span className="font-mono text-[10.5px] text-[#86868B] num">
                          {sizeLabel}
                        </span>
                      ) : null}
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {summary &&
            (Boolean(summary.skippedCount && summary.skippedCount > 0) ||
              summary.truncated) && (
              <div className="mt-2 shrink-0 border-t border-[#E4E4EA] pt-2 text-[11px] leading-[16px] text-[#86868B] num">
                {summary.skippedCount && summary.skippedCount > 0 ? (
                  <div>已跳过 {summary.skippedCount} 个敏感/忽略文件</div>
                ) : null}
                {summary.truncated && !selectedPath ? (
                  <div className="text-[#B64400]">文件列表已达上限并截断</div>
                ) : null}
              </div>
            )}
        </div>

        {/* Right Pane: On-Demand Single-File Diff Viewer */}
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-[14px] border border-[#E8E8ED] bg-white">
          {selectedPath ? (
            <>
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[#E8E8ED] bg-[#FAFAFC] px-3.5 py-2">
                <div className="flex min-w-0 items-center gap-2">
                  <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[#86868B]" />
                  <span
                    className="truncate font-mono text-[12px] font-medium text-[#1D1D1F]"
                    title={selectedPath}
                  >
                    {selectedPath}
                  </span>
                  {selectedEntry && (
                    <span className="shrink-0 rounded-full bg-[#EFEFF4] px-2 py-0.5 text-[11px] text-[#6E6E73]">
                      {changedFileStatusMeta(selectedEntry.status).label}
                    </span>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => void handleCopyPath()}
                  aria-label="复制文件路径"
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[7px] px-2 py-1 text-[11.5px] text-[#6E6E73] transition-colors hover:bg-[#EBEBF0] hover:text-[#1D1D1F]"
                >
                  {copiedPath ? (
                    <>
                      <Check className="h-3 w-3 text-[#1D7D38]" />
                      <span className="text-[#1D7D38]">已复制</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" />
                      <span>复制路径</span>
                    </>
                  )}
                </button>
              </div>

              {fileResult?.truncated && !isBinary && (
                <div className="flex shrink-0 items-center gap-2 border-b border-[#F6DFB8] bg-[#FFF4E5] px-3.5 py-2 text-[12px] text-[#B64400]">
                  <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                  <span>差异体积超过 256 KB 上限，已截断展示前段内容。</span>
                </div>
              )}

              <div className="min-h-0 flex-1 overflow-auto py-2">
                {loadingDiff ? (
                  <div className="flex h-full items-center justify-center gap-2 text-[13px] text-[#86868B]">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>正在按需拉取单文件差异…</span>
                  </div>
                ) : diffError ? (
                  <div className="p-4">
                    <div
                      role="alert"
                      className="flex items-start gap-2 rounded-[12px] bg-[#FFF0F1] px-3.5 py-3 text-[12.5px] text-[#D70015]"
                    >
                      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                      <span className="break-words">{diffError}</span>
                    </div>
                  </div>
                ) : isBinary ? (
                  <div className="flex h-full flex-col items-center justify-center gap-1.5 px-6 text-center">
                    <FileDiff className="h-6 w-6 text-[#86868B]" strokeWidth={1.6} />
                    <div className="text-[13.5px] font-medium text-[#1D1D1F]">
                      二进制文件
                    </div>
                    <p className="text-[12.5px] text-[#6E6E73]">
                      为保持边缘控制端轻量化，二进制文件不展示文本差异。
                    </p>
                  </div>
                ) : (
                  <UnifiedDiffView diff={fileResult?.diff ?? ""} />
                )}
              </div>
            </>
          ) : (
            <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
              <FileDiff className="h-6 w-6 text-[#86868B]" strokeWidth={1.6} />
              <div className="text-[13.5px] font-medium text-[#1D1D1F]">
                {(summary?.files.length ?? 0) > 0
                  ? "选择左侧文件查看差异"
                  : "工作区暂无待审查改动"}
              </div>
              <p className="max-w-xs text-[12.5px] text-[#6E6E73]">
                {(summary?.files.length ?? 0) > 0
                  ? "仅在点击具体文件时通过本机 REST 拉取单文件 diff。"
                  : isSnapshot
                    ? "当前目录无 .git，基于目录快照对比；可点击「刷新基准」重设起点。"
                    : "当前分支工作区干净，改动文件后点击刷新即可查看。"}
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
