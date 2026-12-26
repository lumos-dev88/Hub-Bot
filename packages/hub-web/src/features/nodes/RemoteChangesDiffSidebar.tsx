import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { ThemedToken } from "shiki/core";
import { AlertTriangle, Loader2, MessageSquare, Search, X } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Empty, EmptyDescription, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { highlightCodeLines } from "@/features/native-chat/codeHighlight";
import type { ChangedFileEntry, ChangedFileStatus } from "./api";

export interface CachedFileDiff {
  diff: string;
  binary: boolean;
  truncated: boolean;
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
  variant: "info" | "warning" | "destructive";
  className: string;
} {
  switch (status) {
    case "added":
      return {
        short: "A",
        label: "新增",
        variant: "info",
        className: "bg-[#EEF5FE] text-[#0066CC]",
      };
    case "untracked":
      return {
        short: "U",
        label: "未跟踪",
        variant: "info",
        className: "bg-[#EEF5FE] text-[#0066CC]",
      };
    case "deleted":
      return {
        short: "D",
        label: "删除",
        variant: "destructive",
        className: "bg-[#FFF1F0] text-[#D70015]",
      };
    case "renamed":
      return {
        short: "R",
        label: "重命名",
        variant: "warning",
        className: "bg-[#FFF4E5] text-[#B64400]",
      };
    default:
      return {
        short: "M",
        label: "修改",
        variant: "warning",
        className: "bg-[#FFF4E5] text-[#B64400]",
      };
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

export function VirtualizedDiffViewer({ diffText }: { diffText: string }) {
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
      <Empty className="flex-1 border-none">
        <EmptyDescription>该文件无文本差异可展示。</EmptyDescription>
      </Empty>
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
              className={`flex items-center whitespace-pre px-3 ${rowBg}`}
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

export interface RemoteChangesDiffSplitProps {
  files: ChangedFileEntry[];
  loadingList: boolean;
  loadingListText: string;
  listError: string | null;
  emptyListMessage: string;
  searchQuery: string;
  onSearchQueryChange: (q: string) => void;
  searchPlaceholder: string;
  searchAriaLabel: string;
  clearAriaLabel: string;
  selectedPath: string | null;
  selectedEntry: ChangedFileEntry | null;
  onSelectFile: (entry: ChangedFileEntry) => void;
  activeDiff: CachedFileDiff | null;
  loadingDiffPath: string | null;
  loadingDiffText: string;
  diffError: string | null;
  emptyDiffIcon: ReactNode;
  emptyDiffTitle: string;
  emptyDiffDescription: string;
  onFollowUpPath?: (filePath: string) => void;
  showBinaryMeta?: boolean;
}

export function RemoteChangesDiffSplit({
  files,
  loadingList,
  loadingListText,
  listError,
  emptyListMessage,
  searchQuery,
  onSearchQueryChange,
  searchPlaceholder,
  searchAriaLabel,
  clearAriaLabel,
  selectedPath,
  selectedEntry,
  onSelectFile,
  activeDiff,
  loadingDiffPath,
  loadingDiffText,
  diffError,
  emptyDiffIcon,
  emptyDiffTitle,
  emptyDiffDescription,
  onFollowUpPath,
  showBinaryMeta = false,
}: RemoteChangesDiffSplitProps) {
  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      <aside className="flex w-[280px] shrink-0 flex-col border-r border-[#EBEBF0] bg-[#F5F5F7]">
        <div className="border-b border-[#EBEBF0] p-3">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-[#86868B]" />
            <input
              value={searchQuery}
              onChange={(e) => onSearchQueryChange(e.target.value)}
              placeholder={searchPlaceholder}
              aria-label={searchAriaLabel}
              className="h-8 w-full rounded-full bg-[#FFFFFF] pl-8 pr-7 text-xs text-[#1D1D1F] placeholder:text-[#86868B] shadow-[var(--sh-card)] outline-none focus:ring-2 focus:ring-[#0071E3]"
            />
            {searchQuery && (
              <button
                type="button"
                aria-label={clearAriaLabel}
                onClick={() => onSearchQueryChange("")}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 cursor-pointer text-[#86868B] hover:text-[#1D1D1F]"
              >
                <X className="size-3" />
              </button>
            )}
          </div>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto p-2">
          {loadingList ? (
            <div className="flex items-center justify-center gap-2 py-12 text-xs text-[#86868B]">
              <Loader2 className="size-3.5 animate-spin" />
              <span>{loadingListText}</span>
            </div>
          ) : listError ? (
            <Alert variant="destructive">
              <AlertDescription>{listError}</AlertDescription>
            </Alert>
          ) : files.length === 0 ? (
            <Empty className="border-none px-3 py-12">
              <EmptyDescription>{emptyListMessage}</EmptyDescription>
            </Empty>
          ) : (
            files.map((entry) => {
              const active = selectedPath === entry.path;
              const meta = statusMeta(entry.status);
              const { base, dir } = splitPathParts(entry.path);
              return (
                <button
                  key={entry.path}
                  type="button"
                  onClick={() => onSelectFile(entry)}
                  className={`flex w-full cursor-pointer items-start gap-2 rounded-[11px] px-2.5 py-2 text-left transition-all ${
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
                    {showBinaryMeta && (entry.binary || entry.sizeBytes !== undefined) && (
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
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      <section className="flex min-w-0 flex-1 flex-col bg-[#FFFFFF]">
        {!selectedPath ? (
          <Empty className="flex-1 border-none px-6">
            <EmptyMedia className="size-10 rounded-2xl bg-[#F5F5F7]">
              {emptyDiffIcon}
            </EmptyMedia>
            <EmptyTitle className="text-[13.5px]">{emptyDiffTitle}</EmptyTitle>
            <EmptyDescription className="max-w-xs">{emptyDiffDescription}</EmptyDescription>
          </Empty>
        ) : (
          <>
            <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[#EBEBF0] px-4 py-2.5">
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate font-mono text-xs font-medium text-[#1D1D1F]">
                  {selectedPath}
                </span>
                {selectedEntry && (
                  <Badge
                    variant={statusMeta(selectedEntry.status).variant}
                    className="shrink-0 text-[10.5px]"
                  >
                    {statusMeta(selectedEntry.status).label}
                  </Badge>
                )}
              </div>

              {onFollowUpPath && (
                <button
                  type="button"
                  onClick={() => onFollowUpPath(selectedPath)}
                  className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full bg-[#EEF5FE] px-3 text-[11.5px] font-medium text-[#0066CC] transition-colors hover:bg-[#DCEBFC]"
                >
                  <MessageSquare className="size-3" />
                  <span>带路径回聊追问</span>
                </button>
              )}
            </div>

            {activeDiff?.truncated && (
              <Alert
                variant="warning"
                className="flex shrink-0 items-center gap-2 rounded-none border-x-0 border-t-0 border-b border-[#EBEBF0] px-4 py-1.5 text-[11.5px]"
              >
                <AlertTriangle className="size-3.5 shrink-0" />
                <AlertDescription className="text-[11.5px]">
                  Diff 内容超过 256 KB 上限，已截断展示前部片段。
                </AlertDescription>
              </Alert>
            )}

            {loadingDiffPath === selectedPath ? (
              <div className="flex flex-1 items-center justify-center gap-2 text-xs text-[#86868B]">
                <Loader2 className="size-4 animate-spin" />
                <span>{loadingDiffText}</span>
              </div>
            ) : diffError ? (
              <div className="m-4">
                <Alert variant="destructive">
                  <AlertDescription>{diffError}</AlertDescription>
                </Alert>
              </div>
            ) : activeDiff?.binary ? (
              <Empty className="flex-1 border-none px-6">
                <EmptyMedia className="size-10 rounded-2xl bg-[#FFF4E5]">
                  <AlertTriangle className="size-5 text-[#B64400]" />
                </EmptyMedia>
                <EmptyTitle className="text-[13px]">
                  二进制文件不支持文本 Diff 预览
                </EmptyTitle>
                <EmptyDescription>
                  可通过「带路径回聊追问」向远程 Bot 确认该文件改动详情。
                </EmptyDescription>
              </Empty>
            ) : (
              <VirtualizedDiffViewer diffText={activeDiff?.diff ?? ""} />
            )}
          </>
        )}
      </section>
    </div>
  );
}
