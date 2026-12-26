import { useCallback, useEffect, useMemo, useState } from "react";
import { Lock, RefreshCw, X } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Empty, EmptyDescription } from "@/components/ui/empty";
import { apiFetchBlackboard, type BlackboardResponse } from "./api";
import {
  buildBlackboardFilterTabs,
  filterBlackboardEntries,
  resolveBlackboardEntryOwner,
  type BlackboardFilterId,
} from "./blackboard-filters";
import type { BotConfig } from "./catalog";

export interface BlackboardModalProps {
  open: boolean;
  workspaceId?: string;
  allBots: BotConfig[];
  onClose: () => void;
}

export function BlackboardModal(props: BlackboardModalProps) {
  if (!props.open) return null;
  return <BlackboardModalBody key={props.workspaceId ?? "__default__"} {...props} />;
}

export interface BlackboardPanelBodyProps {
  blackboard: BlackboardResponse;
  allBots: BotConfig[];
  loading: boolean;
  error: string;
  activeFilter: BlackboardFilterId;
  onFilterChange: (filterId: BlackboardFilterId) => void;
}

export function BlackboardPanelBody({
  blackboard,
  allBots,
  loading,
  error,
  activeFilter,
  onFilterChange,
}: BlackboardPanelBodyProps) {
  const botNameById = useMemo(
    () => new Map(allBots.map((b) => [b.id, b.name])),
    [allBots],
  );

  const filterTabs = useMemo(
    () => buildBlackboardFilterTabs(blackboard.entries, allBots),
    [blackboard.entries, allBots],
  );

  const effectiveFilter: BlackboardFilterId = filterTabs.some((t) => t.id === activeFilter)
    ? activeFilter
    : "all";

  const activeTab = filterTabs.find((t) => t.id === effectiveFilter) ?? filterTabs[0];

  const filteredEntries = useMemo(
    () => filterBlackboardEntries(blackboard.entries, effectiveFilter),
    [blackboard.entries, effectiveFilter],
  );

  return (
    <div className="flex flex-col gap-4">
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <div className="flex flex-col gap-2 rounded-xl bg-[#F5F5F7] p-3.5">
        <div className="flex items-center gap-1.5 font-mono text-[11px] font-semibold uppercase tracking-wider text-[#6E6E73]">
          <Lock className="size-3.5" />
          <span>目录写租约 (Active Write Leases)</span>
        </div>
        {blackboard.writeLeases.length === 0 ? (
          <div className="text-xs text-[#6E6E73]">当前无活跃写锁，所有目录空闲。</div>
        ) : (
          <div className="flex flex-col gap-1.5">
            {blackboard.writeLeases.map((lease) => (
              <div
                key={`${lease.holderBotId}:${lease.dir}`}
                className="flex items-center justify-between gap-2 rounded-lg bg-white px-3 py-1.5 text-xs"
              >
                <span className="truncate font-mono">{lease.dir}</span>
                <Badge variant="info" className="shrink-0">
                  {botNameById.get(lease.holderBotId) ?? lease.holderBotId} 持有中
                </Badge>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* HUB-46 Apple suzhe-ui Department Filter Bar */}
      <div
        role="tablist"
        aria-label="黑板部门筛选"
        className="flex flex-wrap items-center gap-1 rounded-xl bg-[#F5F5F7] p-1"
      >
        {filterTabs.map((tab) => {
          const selected = effectiveFilter === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => onFilterChange(tab.id)}
              className={`inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full px-3 text-xs transition-all ${
                selected
                  ? "bg-white font-semibold text-[#1D1D1F] shadow-[var(--sh-card)]"
                  : "font-medium text-[#6E6E73] hover:bg-black/[.04] hover:text-[#1D1D1F]"
              }`}
            >
              <span className="max-w-[140px] truncate">{tab.label}</span>
              <span
                className={`tabular-nums text-[11px] font-normal ${
                  selected ? "text-[#6E6E73]" : "text-[#86868B]"
                }`}
              >
                ({tab.count})
              </span>
            </button>
          );
        })}
      </div>

      {loading && blackboard.entries.length === 0 ? (
        <Empty className="py-6">
          <EmptyDescription>正在加载共享黑板条目…</EmptyDescription>
        </Empty>
      ) : blackboard.entries.length === 0 ? (
        <Empty className="py-6">
          <EmptyDescription>暂无共享黑板条目。</EmptyDescription>
        </Empty>
      ) : filteredEntries.length === 0 ? (
        <Empty className="py-6">
          <EmptyDescription>
            {effectiveFilter === "public"
              ? "当前筛选「公共」下暂无黑板条目。"
              : `当前筛选「${activeTab?.label ?? "该部门"}」下暂无黑板条目。`}
          </EmptyDescription>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onFilterChange("all")}
          >
            查看全部条目
          </Button>
        </Empty>
      ) : (
        <div className="flex flex-col gap-2">
          {filteredEntries.map((entry) => {
            const owner = resolveBlackboardEntryOwner(entry, botNameById);
            return (
              <div
                key={entry.key}
                className="flex flex-col gap-1.5 rounded-xl bg-[#F5F5F7] p-3.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate font-mono text-xs font-semibold text-[#1D1D1F]">
                      {entry.key}
                    </span>
                    {owner ? (
                      <Badge variant="info" className="shrink-0">
                        归属 · {owner.ownerLeaderName}
                      </Badge>
                    ) : (
                      <Badge
                        variant="secondary"
                        className="shrink-0 bg-white text-[#6E6E73]"
                      >
                        公共
                      </Badge>
                    )}
                  </div>
                  <span className="num shrink-0 text-[11px] text-[#6E6E73]">
                    {entry.authorBotName} ·{" "}
                    {new Date(entry.updatedAt).toLocaleTimeString("zh-CN")}
                  </span>
                </div>
                <div className="whitespace-pre-wrap text-xs text-[#424245]">
                  {entry.content}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function BlackboardModalBody({
  workspaceId,
  allBots,
  onClose,
}: BlackboardModalProps) {
  const [blackboard, setBlackboard] = useState<BlackboardResponse>({
    entries: [],
    writeLeases: [],
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [activeFilter, setActiveFilter] = useState<BlackboardFilterId>("all");

  const reloadBlackboard = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const bb = await apiFetchBlackboard(workspaceId);
      setBlackboard(bb);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [workspaceId]);

  useEffect(() => {
    let active = true;
    void apiFetchBlackboard(workspaceId)
      .then((bb) => {
        if (!active) return;
        setBlackboard(bb);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [workspaceId]);

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="max-h-[85vh] w-[min(672px,94vw)]"
      >
        <DialogHeader className="flex-row items-center justify-between gap-3">
          <div className="flex flex-col gap-0.5">
            <DialogTitle>共享黑板</DialogTitle>
            <DialogDescription>
              项目内 Agent 共享的接口契约、架构共识与目录写租约
            </DialogDescription>
          </div>
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => void reloadBlackboard()}
              title="刷新共享黑板"
              aria-label="刷新共享黑板"
            >
              <RefreshCw className={`size-4 ${loading ? "animate-spin" : ""}`} />
            </Button>
            <DialogClose
              aria-label="关闭"
              className="inline-flex size-8 cursor-pointer items-center justify-center rounded-lg text-[#86868B] transition-colors hover:bg-[#F5F5F7] hover:text-[#1D1D1F]"
            >
              <X className="size-4" />
            </DialogClose>
          </div>
        </DialogHeader>

        <DialogBody>
          <BlackboardPanelBody
            blackboard={blackboard}
            allBots={allBots}
            loading={loading}
            error={error}
            activeFilter={activeFilter}
            onFilterChange={setActiveFilter}
          />
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
