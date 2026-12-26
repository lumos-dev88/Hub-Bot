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
import { Dialog as DialogPrimitive } from "radix-ui";
import {
  AlertTriangle,
  Check,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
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
  className: string;
} {
  switch (status) {
    case "error":
      return { label: "异常", className: "bg-[#FFF1F0] text-[#D70015]" };
    case "warn":
      return { label: "需关注", className: "bg-[#FFF4E5] text-[#B64400]" };
    default:
      return { label: "正常", className: "bg-[#EEF5FE] text-[#0066CC]" };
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
      // Merge updated summary/checks into current report and refresh full metadata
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
    <DialogPrimitive.Root
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/25 backdrop-blur-sm data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content className="fixed left-1/2 top-1/2 z-50 flex max-h-[86vh] w-[min(640px,92vw)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-[22px] border border-[#E8E8ED] bg-[#FFFFFF] text-[#1D1D1F] tracking-normal shadow-[var(--sh-modal)] outline-none">
          {/* Header */}
          <div className="flex shrink-0 items-start justify-between gap-4 border-b border-[#EBEBF0] px-6 py-4">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <DialogPrimitive.Title className="inline-flex items-center gap-2 text-[16px] font-semibold text-[#1D1D1F]">
                  <ShieldCheck className="size-4 text-[#0071E3]" />
                  <span>中心系统体检</span>
                </DialogPrimitive.Title>
                {overallMeta && (
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${overallMeta.className}`}
                  >
                    {overallMeta.label}
                  </span>
                )}
              </div>
              <DialogPrimitive.Description className="mt-1 text-xs text-[#6E6E73]">
                8 项只读健康自检（目录布局、敏感文件权限、孤儿临时文件、边缘节点与 MCP 网关状态）。
              </DialogPrimitive.Description>
            </div>
            <button
              type="button"
              aria-label="关闭系统体检弹窗"
              onClick={onClose}
              className="p-1 text-[#86868B] transition-colors hover:text-[#1D1D1F]"
            >
              <X className="size-4" />
            </button>
          </div>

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
                  <span className="rounded-full bg-[#EEF5FE] px-2 py-0.5 text-[10.5px] font-medium text-[#0066CC]">
                    可安全修复 {fixableCount} 项
                  </span>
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
          <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-6 py-4">
            {error && (
              <div className="rounded-[12px] bg-[#FFF1F0] px-3.5 py-2.5 text-xs text-[#D70015]">
                {error}
              </div>
            )}

            {fixedActions !== null && (
              <div className="rounded-[12px] bg-[#EEF5FE] px-3.5 py-2.5 text-xs text-[#0066CC]">
                {fixedActions.length > 0 ? (
                  <div>
                    <div className="font-medium">
                      已完成 {fixedActions.length} 项安全修复并刷新体检结果：
                    </div>
                    <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11px] text-[#0055B3]">
                      {fixedActions.map((item, idx) => (
                        <li key={`${item.id}-${idx}`}>{item.action}</li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  <span>未发现需要自动修复的安全项，系统状态已是最新。</span>
                )}
              </div>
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
                              <span className="rounded-full bg-white px-2 py-0.5 text-[10px] font-medium text-[#0066CC]">
                                可自动安全修复
                              </span>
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

                      <span
                        className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${pill.className}`}
                      >
                        {pill.label}
                      </span>
                    </div>
                  </div>
                );
              })
            ) : null}
          </div>

          {/* Footer */}
          <div className="flex shrink-0 items-center justify-between gap-3 border-t border-[#EBEBF0] px-6 py-3.5">
            <button
              type="button"
              disabled={loading || fixing}
              onClick={() => void loadDoctor()}
              className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[#E8E8ED] px-4 text-xs font-medium text-[#1D1D1F] transition-colors hover:bg-[#DCDCE2] disabled:opacity-45"
            >
              <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
              <span>重新体检</span>
            </button>

            <div className="flex items-center gap-2">
              {fixableCount > 0 && (
                <button
                  type="button"
                  disabled={fixing || loading || hubLocked}
                  title={
                    hubLocked
                      ? "Hub 已紧急锁定，暂不可执行自动修复"
                      : "仅执行安全修复：敏感文件 0600 权限与孤儿 .tmp 移入备份目录"
                  }
                  onClick={() => void handleFix()}
                  className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[#0071E3] px-4 text-xs font-medium text-white transition-colors hover:bg-[#0077ED] disabled:opacity-45"
                >
                  {fixing ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : (
                    <Wrench className="size-3.5" />
                  )}
                  <span>{fixing ? "修复中…" : "一键安全修复"}</span>
                </button>
              )}
              <button
                type="button"
                onClick={onClose}
                className={`h-9 rounded-full px-4 text-xs font-medium transition-colors ${
                  fixableCount > 0
                    ? "bg-[#E8E8ED] text-[#1D1D1F] hover:bg-[#DCDCE2]"
                    : "bg-[#0071E3] text-white hover:bg-[#0077ED]"
                }`}
              >
                关闭
              </button>
            </div>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
