import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownToLine,
  Eraser,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { formatClockTime } from "@/lib/format";
import type { NodeBotView, NodeLogEntry, NodeLogLevel } from "@/lib/types";
import { cn } from "@/lib/utils";

type FilterLevel = "all" | NodeLogLevel;

const ALL_BOTS_SENTINEL = "__all__";
const NODE_SYSTEM_SENTINEL = "__node_system__";

const LEVEL_OPTIONS: ReadonlyArray<{ value: FilterLevel; label: string }> = [
  { value: "all", label: "全部" },
  { value: "debug", label: "DEBUG" },
  { value: "info", label: "INFO" },
  { value: "warn", label: "WARN" },
  { value: "error", label: "ERROR" },
];

export interface LogsViewProps {
  logs: NodeLogEntry[];
  bots: NodeBotView[];
  onRefresh: () => Promise<void>;
  onClearLocal: () => void;
}

export function LogsView({
  logs,
  bots,
  onRefresh,
  onClearLocal,
}: LogsViewProps) {
  const [levelFilter, setLevelFilter] = useState<FilterLevel>("all");
  const [botFilter, setBotFilter] = useState<string>(ALL_BOTS_SENTINEL);
  const [query, setQuery] = useState("");
  const [followTail, setFollowTail] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const listRef = useRef<HTMLDivElement | null>(null);

  const botNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of bots) {
      map.set(item.bot.id, item.bot.name);
    }
    return map;
  }, [bots]);

  const counts = useMemo(() => {
    const tally: Record<FilterLevel, number> = {
      all: logs.length,
      debug: 0,
      info: 0,
      warn: 0,
      error: 0,
    };
    for (const entry of logs) {
      if (
        entry.level === "debug" ||
        entry.level === "info" ||
        entry.level === "warn" ||
        entry.level === "error"
      ) {
        tally[entry.level] += 1;
      }
    }
    return tally;
  }, [logs]);

  const normalizedQuery = query.trim().toLowerCase();

  const filteredLogs = useMemo(() => {
    return logs.filter((entry) => {
      if (levelFilter !== "all" && entry.level !== levelFilter) {
        return false;
      }
      if (botFilter === NODE_SYSTEM_SENTINEL) {
        if (entry.botId) return false;
      } else if (botFilter !== ALL_BOTS_SENTINEL) {
        if (entry.botId !== botFilter) return false;
      }
      if (!normalizedQuery) return true;
      const botName = entry.botId ? botNameMap.get(entry.botId) ?? "" : "";
      const haystack = `${entry.ts} ${entry.level} ${entry.module} ${entry.botId ?? ""} ${botName} ${entry.message}`.toLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [logs, levelFilter, botFilter, normalizedQuery, botNameMap]);

  useEffect(() => {
    if (!followTail) return;
    const el = listRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [filteredLogs.length, followTail]);

  const isFiltered =
    levelFilter !== "all" ||
    botFilter !== ALL_BOTS_SENTINEL ||
    normalizedQuery.length > 0;

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  };

  const handleResetFilters = () => {
    setLevelFilter("all");
    setBotFilter(ALL_BOTS_SENTINEL);
    setQuery("");
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-white">
      <div className="mx-auto flex h-full min-h-0 w-full max-w-[1100px] flex-col px-7 py-7">
        {/* Two-Tone Page Header */}
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-[26px] font-semibold leading-[32px] text-[#1D1D1F]">
              实时日志。
              <span className="t-soft font-normal">
                {" "}
                本机守护进程与所有 Bot 运行事件流。
              </span>
            </h1>
          </div>

          <div className="flex items-center gap-2">
            <Button
              variant={followTail ? "primary" : "secondary"}
              size="sm"
              onClick={() => setFollowTail((prev) => !prev)}
            >
              <ArrowDownToLine className="h-3.5 w-3.5" />
              <span>{followTail ? "跟随最新" : "已暂停滚动"}</span>
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
            >
              <RefreshCw
                className={cn("h-3.5 w-3.5", refreshing && "animate-spin")}
              />
              <span>刷新</span>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={logs.length === 0}
              onClick={onClearLocal}
            >
              <Eraser className="h-3.5 w-3.5" />
              <span>清屏</span>
            </Button>
          </div>
        </header>

        {/* Unified Filter Bar */}
        <div className="mt-5 flex shrink-0 flex-wrap items-center gap-2.5 rounded-[14px] bg-[#F5F5F7] p-2.5">
          {/* Segmented Level Filter */}
          <div
            role="tablist"
            aria-label="日志级别过滤"
            className="inline-flex items-center rounded-[10px] bg-[#E8E8ED] p-0.5"
          >
            {LEVEL_OPTIONS.map((opt) => {
              const active = levelFilter === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setLevelFilter(opt.value)}
                  className={cn(
                    "inline-flex cursor-pointer items-center gap-1 rounded-[8px] px-2.5 py-1 text-[12px] font-medium transition-all",
                    active
                      ? "bg-white text-[#1D1D1F] shadow-[0_1px_2px_rgba(0,0,0,0.08)]"
                      : "text-[#6E6E73] hover:text-[#1D1D1F]",
                  )}
                >
                  <span>{opt.label}</span>
                  <span
                    className={cn(
                      "text-[11px] num",
                      opt.value === "error" && counts.error > 0
                        ? "text-[#D70015]"
                        : "text-[#86868B]",
                    )}
                  >
                    {counts[opt.value]}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Bot Filter (Radix Select — zero native <select>) */}
          <div className="w-[180px]">
            <Select value={botFilter} onValueChange={setBotFilter}>
              <SelectTrigger
                aria-label="按 Bot 过滤日志"
                className="h-8 rounded-[10px] border-transparent bg-white text-[12.5px] shadow-[0_1px_2px_rgba(0,0,0,0.04)]"
              >
                <SelectValue placeholder="全部来源" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL_BOTS_SENTINEL}>全部来源</SelectItem>
                <SelectItem value={NODE_SYSTEM_SENTINEL}>仅节点系统</SelectItem>
                {bots.map((item) => (
                  <SelectItem key={item.bot.id} value={item.bot.id}>
                    {item.bot.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/* Keyword Search */}
          <div className="relative min-w-[200px] flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#86868B]" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索模块、消息或 Bot…"
              aria-label="搜索日志关键词"
              className="h-8 w-full rounded-[10px] border border-transparent bg-white pl-8 pr-8 text-[12.5px] text-[#1D1D1F] shadow-[0_1px_2px_rgba(0,0,0,0.04)] placeholder:text-[#86868B] focus:border-[#007AFF] focus:outline-none"
            />
            {query && (
              <button
                type="button"
                aria-label="清除搜索"
                onClick={() => setQuery("")}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 cursor-pointer text-[#86868B] hover:text-[#1D1D1F]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          {isFiltered && (
            <button
              type="button"
              onClick={handleResetFilters}
              className="cursor-pointer px-1.5 text-[12px] font-medium text-[#0066CC] hover:underline"
            >
              重置筛选
            </button>
          )}
        </div>

        {/* Monospace Stream List */}
        <div
          ref={listRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            const atBottom =
              el.scrollHeight - el.scrollTop - el.clientHeight < 36;
            if (!atBottom && followTail) {
              setFollowTail(false);
            }
          }}
          className="mt-4 min-h-0 flex-1 overflow-y-auto rounded-[16px] border border-[#E8E8ED] bg-[#FAFAFC] p-3 font-mono text-[12px]"
        >
          {filteredLogs.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center py-16 text-center font-sans">
              <p className="text-[14px] font-medium text-[#6E6E73]">
                {logs.length === 0
                  ? "暂无日志记录"
                  : "当前筛选条件下没有匹配的日志"}
              </p>
              {isFiltered && (
                <button
                  type="button"
                  onClick={handleResetFilters}
                  className="mt-2 cursor-pointer text-[13px] font-medium text-[#0066CC] hover:underline"
                >
                  显示全部日志
                </button>
              )}
            </div>
          ) : (
            <div className="divide-y divide-[#EFEFF4]">
              {filteredLogs.map((entry) => {
                const botName = entry.botId
                  ? botNameMap.get(entry.botId) ?? entry.botId
                  : null;
                return (
                  <div
                    key={entry.id}
                    className={cn(
                      "flex items-start gap-2.5 px-2 py-1.5 leading-[1.55]",
                      entry.level === "error" && "bg-[#FFF0F1]/65",
                      entry.level === "warn" && "bg-[#FFF4E5]/45",
                    )}
                  >
                    <span className="w-[82px] shrink-0 text-[#86868B] num">
                      {formatClockTime(entry.ts, true)}
                    </span>

                    <span
                      className={cn(
                        "w-[46px] shrink-0 text-center text-[11px] font-semibold uppercase",
                        entry.level === "error" && "text-[#D70015]",
                        entry.level === "warn" && "text-[#B64400]",
                        entry.level === "info" && "text-[#0066CC]",
                        entry.level === "debug" && "text-[#86868B]",
                      )}
                    >
                      {entry.level}
                    </span>

                    <span className="max-w-[132px] shrink-0 truncate rounded-[6px] bg-[#EFEFF4] px-1.5 py-0.2 text-[11px] text-[#424245]">
                      {entry.module || "node"}
                    </span>

                    {botName && entry.botId && (
                      <button
                        type="button"
                        onClick={() => setBotFilter(entry.botId!)}
                        title={`仅看 ${botName} 的日志`}
                        className="max-w-[130px] shrink-0 cursor-pointer truncate rounded-[6px] bg-[#EEF5FE] px-1.5 py-0.2 font-sans text-[11px] font-medium text-[#0058B0] hover:bg-[#DCEBFE]"
                      >
                        {botName}
                      </button>
                    )}

                    <span className="min-w-0 flex-1 break-words whitespace-pre-wrap text-[#1D1D1F]">
                      {entry.message}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Subtle Footer Tally */}
        <div className="mt-2.5 flex shrink-0 items-center justify-between text-[12px] text-[#86868B] num">
          <span>
            显示 {filteredLogs.length} / {logs.length} 条日志（实时通过 /ws 追加）
          </span>
          <span>保留最近 1000 条</span>
        </div>
      </div>
    </div>
  );
}
