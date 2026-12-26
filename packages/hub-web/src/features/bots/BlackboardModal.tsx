import { useCallback, useEffect, useState } from "react";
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

        <DialogBody className="flex flex-col gap-4">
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

          {loading && blackboard.entries.length === 0 ? (
            <Empty className="py-6">
              <EmptyDescription>正在加载共享黑板条目…</EmptyDescription>
            </Empty>
          ) : blackboard.entries.length === 0 ? (
            <Empty className="py-6">
              <EmptyDescription>暂无共享黑板条目。</EmptyDescription>
            </Empty>
          ) : (
            <div className="flex flex-col gap-2">
              {blackboard.entries.map((entry) => (
                <div
                  key={entry.key}
                  className="flex flex-col gap-1.5 rounded-xl bg-[#F5F5F7] p-3.5"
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
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
