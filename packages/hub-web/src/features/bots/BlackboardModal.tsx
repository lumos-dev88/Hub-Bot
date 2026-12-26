import { useCallback, useEffect, useState } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { Lock, RefreshCw, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { apiFetchBlackboard, type BlackboardResponse } from "./api";
import type { BotConfig } from "./catalog";

export interface BlackboardModalProps {
  open: boolean;
  workspaceId?: string;
  allBots: BotConfig[];
  onClose: () => void;
}

export function BlackboardModal(props: BlackboardModalProps) {
  if (!props.open) return null;
  return <BlackboardModalBody {...props} />;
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

  const botNameById = new Map(allBots.map((b) => [b.id, b.name]));

  return (
    <DialogPrimitive.Root
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/25 backdrop-blur-sm data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content className="fixed left-1/2 top-1/2 z-50 flex max-h-[85vh] w-[min(672px,94vw)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-[22px] bg-white text-[#1D1D1F] shadow-[var(--sh-modal)] outline-none">
          <div className="flex items-center justify-between border-b border-border px-6 py-4">
            <div>
              <DialogPrimitive.Title className="text-base font-semibold tracking-normal">
                共享黑板
              </DialogPrimitive.Title>
              <DialogPrimitive.Description className="mt-0.5 text-xs text-muted-foreground">
                项目内 Agent 共享的接口契约、架构共识与目录写租约
              </DialogPrimitive.Description>
            </div>
            <div className="flex items-center gap-1">
              <Button
                variant="ghost"
                size="icon"
                onClick={() => void reloadBlackboard()}
                title="刷新共享黑板"
                aria-label="刷新共享黑板"
              >
                <RefreshCw className={`size-4 ${loading ? "animate-spin" : ""}`} />
              </Button>
              <DialogPrimitive.Close
                aria-label="关闭"
                className="p-1.5 text-muted-foreground transition-colors hover:text-foreground"
              >
                <X className="size-4" />
              </DialogPrimitive.Close>
            </div>
          </div>

          <div className="flex-1 space-y-4 overflow-y-auto p-6">
            {error && (
              <div className="rounded-xl bg-[#FFF0F1] px-4 py-3 text-xs text-[#D70015]">
                {error}
              </div>
            )}

            <div className="space-y-2 rounded-xl bg-[#F5F5F7] p-3.5">
              <div className="flex items-center gap-1.5 font-mono text-[11px] font-semibold uppercase tracking-wider text-[#6E6E73]">
                <Lock className="size-3.5" />
                <span>目录写租约 (Active Write Leases)</span>
              </div>
              {blackboard.writeLeases.length === 0 ? (
                <div className="text-xs text-[#6E6E73]">当前无活跃写锁，所有目录空闲。</div>
              ) : (
                <div className="space-y-1.5">
                  {blackboard.writeLeases.map((lease) => (
                    <div
                      key={`${lease.holderBotId}:${lease.dir}`}
                      className="flex items-center justify-between gap-2 rounded-lg bg-white px-3 py-1.5 text-xs"
                    >
                      <span className="truncate font-mono">{lease.dir}</span>
                      <span className="shrink-0 rounded-full bg-[#EEF5FE] px-2.5 py-0.5 text-[11px] text-[#0066CC]">
                        {botNameById.get(lease.holderBotId) ?? lease.holderBotId} 持有中
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {loading && blackboard.entries.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[#D2D2D7] p-6 text-center text-xs text-[#86868B]">
                正在加载共享黑板条目…
              </div>
            ) : blackboard.entries.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[#D2D2D7] p-6 text-center text-xs text-[#6E6E73]">
                暂无共享黑板条目。
              </div>
            ) : (
              <div className="space-y-2">
                {blackboard.entries.map((entry) => (
                  <div
                    key={entry.key}
                    className="space-y-1.5 rounded-xl bg-[#F5F5F7] p-3.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-xs font-semibold text-[#1D1D1F]">
                        {entry.key}
                      </span>
                      <span className="num text-[11px] text-[#6E6E73]">
                        {entry.authorBotName} ·{" "}
                        {new Date(entry.updatedAt).toLocaleTimeString("zh-CN")}
                      </span>
                    </div>
                    <div className="whitespace-pre-wrap text-xs text-[#424245]">
                      {entry.content}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
