/**
 * Hub-Bot Web — Center System Doctor Modal (HUB-35)
 *
 * Strictly follows `hub-bot-desktop-ui` Apple Light-First guidelines:
 *   - 22px Apple Dialog + pure linear `×` close button (no circle/border)
 *   - Zero green dots for healthy checks (neutral Apple Blue / crisp Check icon)
 *   - Displays 8 deterministic Hub doctor checks from `GET /api/doctor`
 *   - Supports safe one-click repair via `POST /api/doctor/fix` (disabled on `hubLocked`)
 */

import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Check,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Wrench,
  XCircle,
} from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  fetchHubDoctor,
  runHubDoctorFix,
  type DoctorCheckStatus,
  type HubDoctorFixAction,
  type HubDoctorReport,
} from "./api";

export interface SystemDoctorModalProps {
  open: boolean;
  hubLocked?: boolean;
  onClose: () => void;
  onFixed?: () => void;
}

function statusPillMeta(status: DoctorCheckStatus): {
  label: string;
  variant: "info" | "warning" | "destructive";
} {
  switch (status) {
    case "error":
      return { label: "异常", variant: "destructive" };
    case "warn":
      return { label: "需关注", variant: "warning" };
    default:
      return { label: "正常", variant: "info" };
  }
}

function formatDoctorTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function SystemDoctorModal({
  open,
  hubLocked = false,
  onClose,
  onFixed,
}: SystemDoctorModalProps) {
  if (!open) return null;
  return (
    <SystemDoctorModalContent
      hubLocked={hubLocked}
      onClose={onClose}
      onFixed={onFixed}
    />
  );
}

function SystemDoctorModalContent({
  hubLocked,
  onClose,
  onFixed,
}: {
  hubLocked: boolean;
  onClose: () => void;
  onFixed?: () => void;
}) {
  const [report, setReport] = useState<HubDoctorReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [fixing, setFixing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fixedActions, setFixedActions] = useState<HubDoctorFixAction[] | null>(null);

  const loadDoctor = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await fetchHubDoctor();
      setReport(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetchHubDoctor()
      .then((next) => {
        if (!cancelled) setReport(next);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function handleFix() {
    if (fixing || hubLocked) return;
    setFixing(true);
    setError(null);
    setFixedActions(null);
    try {
      const result = await runHubDoctorFix();
      setFixedActions(result.fixed ?? []);
      setReport((prev) =>
        prev
          ? {
              ...prev,
              generatedAt: result.report.generatedAt,
              summary: result.report.summary,
              checks: result.report.checks,
            }
          : null,
      );
      onFixed?.();
      const refreshed = await fetchHubDoctor();
      setReport(refreshed);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setFixing(false);
    }
  }

  const overallMeta = report ? statusPillMeta(report.summary.status) : null;
  const fixableCount = report?.summary.fixable ?? 0;

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogContent
        closeLabel="关闭系统体检弹窗"
        className="max-h-[86vh] w-[min(640px,92vw)]"
      >
        <DialogHeader className="pr-12">
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle className="inline-flex items-center gap-2 text-[16px]">
              <ShieldCheck className="size-4 text-[#0071E3]" />
              <span>中心系统体检</span>
            </DialogTitle>
            {overallMeta && (
              <Badge variant={overallMeta.variant} className="px-2.5 text-[11px]">
                {overallMeta.label}
              </Badge>
            )}
          </div>
          <DialogDescription>
            8 项只读健康自检（目录布局、敏感文件权限、孤儿临时文件、边缘节点与 MCP 网关状态）。
          </DialogDescription>
        </DialogHeader>

        {/* Summary Bar */}
        {report && (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[#EBEBF0] bg-[#F5F5F7] px-6 py-2.5 text-[11.5px] text-[#6E6E73]">
            <div className="num flex flex-wrap items-center gap-3">
              <span className="font-medium text-[#1D1D1F]">
                通过 {report.summary.ok}
              </span>
              {report.summary.warn > 0 && (
                <span className="font-medium text-[#B64400]">
                  警告 {report.summary.warn}
                </span>
              )}
              {report.summary.error > 0 && (
                <span className="font-medium text-[#D70015]">
                  异常 {report.summary.error}
                </span>
              )}
              {fixableCount > 0 && (
                <Badge variant="info" className="text-[10.5px]">
                  可安全修复 {fixableCount} 项
                </Badge>
              )}
            </div>
            <div className="num flex items-center gap-2 font-mono text-[11px] text-[#86868B]">
              <span>v{report.version}</span>
              {report.expectedEdgeVersion && (
                <span>· 边缘基准 {report.expectedEdgeVersion}</span>
              )}
              {report.generatedAt && (
                <span>· {formatDoctorTime(report.generatedAt)}</span>
              )}
            </div>
          </div>
        )}

        {/* Body */}
        <DialogBody className="gap-2.5">
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          {fixedActions !== null && (
            <Alert variant="info">
              <AlertDescription>
                {fixedActions.length > 0 ? (
                  <div className="flex flex-col gap-1">
                    <div className="font-medium">
                      已完成 {fixedActions.length} 项安全修复并刷新体检结果：
                    </div>
                    <ul className="flex list-disc flex-col gap-0.5 pl-4 text-[11px] text-[#0055B3]">
                      {fixedActions.map((item, idx) => (
                        <li key={`${item.id}-${idx}`}>{item.action}</li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  <span>未发现需要自动修复的安全项，系统状态已是最新。</span>
                )}
              </AlertDescription>
            </Alert>
          )}

          {loading && !report ? (
            <div className="flex items-center justify-center gap-2 py-14 text-xs text-[#86868B]">
              <Loader2 className="size-4 animate-spin text-[#0071E3]" />
              <span>正在执行 8 项中心体检…</span>
            </div>
          ) : report ? (
            report.checks.map((item) => {
              const pill = statusPillMeta(item.status);
              return (
                <div
                  key={item.id}
                  className="rounded-[14px] bg-[#F5F5F7] px-4 py-3"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 items-start gap-2.5">
                      <span className="mt-0.5 shrink-0">
                        {item.status === "error" ? (
                          <XCircle className="size-4 text-[#D70015]" />
                        ) : item.status === "warn" ? (
                          <AlertTriangle className="size-4 text-[#B64400]" />
                        ) : (
                          <Check className="size-4 text-[#0066CC]" />
                        )}
                      </span>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[13px] font-semibold text-[#1D1D1F]">
                            {item.label}
                          </span>
                          {item.fixable && item.status !== "ok" && (
                            <Badge
                              variant="info"
                              className="bg-white text-[10px]"
                            >
                              可自动安全修复
                            </Badge>
                          )}
                        </div>
                        <p className="mt-0.5 text-xs leading-relaxed text-[#424245]">
                          {item.summary}
                        </p>
                        {item.detail && (
                          <p className="mt-1 break-all font-mono text-[11px] text-[#6E6E73]">
                            {item.detail}
                          </p>
                        )}
                        {item.suggestion && (
                          <p className="mt-1 text-[11.5px] text-[#B64400]">
                            建议：{item.suggestion}
                          </p>
                        )}
                      </div>
                    </div>

                    <Badge variant={pill.variant} className="shrink-0 text-[10.5px]">
                      {pill.label}
                    </Badge>
                  </div>
                </div>
              );
            })
          ) : null}
        </DialogBody>

        {/* Footer */}
        <DialogFooter className="sm:justify-between">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={loading || fixing}
            onClick={() => void loadDoctor()}
            className="h-9 rounded-full bg-[#E8E8ED] px-4 hover:bg-[#DCDCE2]"
          >
            <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
            <span>重新体检</span>
          </Button>

          <div className="flex items-center gap-2">
            {fixableCount > 0 && (
              <Button
                type="button"
                size="sm"
                disabled={fixing || loading || hubLocked}
                title={
                  hubLocked
                    ? "Hub 已紧急锁定，暂不可执行自动修复"
                    : "仅执行安全修复：敏感文件 0600 权限与孤儿 .tmp 移入备份目录"
                }
                onClick={() => void handleFix()}
                className="h-9 rounded-full px-4"
              >
                {fixing ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <Wrench className="size-3.5" />
                )}
                <span>{fixing ? "修复中…" : "一键安全修复"}</span>
              </Button>
            )}
            <Button
              type="button"
              variant={fixableCount > 0 ? "secondary" : "default"}
              size="sm"
              onClick={onClose}
              className={`h-9 rounded-full px-4 ${
                fixableCount > 0 ? "bg-[#E8E8ED] hover:bg-[#DCDCE2]" : ""
              }`}
            >
              关闭
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
