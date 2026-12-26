import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Eye,
  EyeOff,
  GitBranch,
  Loader2,
  LogOut,
  RefreshCw,
  ShieldCheck,
  Terminal,
  Wifi,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  copyTextGracefully,
  formatRedactedDiagnosticsJson,
} from "@/lib/diagnostics";
import { formatGitEngineLabel } from "@/lib/diff";
import {
  formatDateTime,
  formatUptime,
  uplinkStatusMeta,
} from "@/lib/format";
import {
  NodeApiError,
  fetchNodeDiagnostics,
  getNodeBearerToken,
  setNodeBearerToken,
  type NodeDoctorReport,
} from "@/lib/node-api";
import type { NodeInfo, UpdateNodeConfigPayload } from "@/lib/types";
import { cn } from "@/lib/utils";

export interface SettingsViewProps {
  nodeInfo: NodeInfo | null;
  onSaveConfig: (payload: UpdateNodeConfigPayload) => Promise<NodeInfo>;
  onReconnectUplink: () => Promise<void>;
  onRefresh: () => void;
  onClearLocalAuth?: () => void;
}

function CopyableMono({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      // Clipboard unavailable
    }
  };

  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <span className="truncate font-mono text-[12.5px] text-[#1D1D1F]">
        {value}
      </span>
      <button
        type="button"
        onClick={() => void handleCopy()}
        aria-label="复制"
        title="复制"
        className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-[6px] text-[#86868B] transition-colors hover:bg-[#E8E8ED] hover:text-[#1D1D1F]"
      >
        {copied ? (
          <Check className="h-3.5 w-3.5 text-[#1D7D38]" />
        ) : (
          <Copy className="h-3.5 w-3.5" />
        )}
      </button>
    </div>
  );
}

export function SettingsView({
  nodeInfo,
  onSaveConfig,
  onReconnectUplink,
  onRefresh,
  onClearLocalAuth,
}: SettingsViewProps) {
  const [draftNodeName, setDraftNodeName] = useState<string | null>(null);
  const [draftUplinkEnabled, setDraftUplinkEnabled] = useState<boolean | null>(
    null,
  );
  const [draftHubUrl, setDraftHubUrl] = useState<string | null>(null);
  const [nodeTokenInput, setNodeTokenInput] = useState("");
  const [clearTokenRequested, setClearTokenRequested] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [diagReport, setDiagReport] = useState<NodeDoctorReport | null>(null);
  const [diagLoading, setDiagLoading] = useState(true);
  const [diagError, setDiagError] = useState<string | null>(null);
  const [diagCopied, setDiagCopied] = useState(false);
  const [manualCopyJson, setManualCopyJson] = useState<string | null>(null);
  const diagAbortRef = useRef<AbortController | null>(null);
  const diagCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    diagAbortRef.current = controller;

    fetchNodeDiagnostics({ signal: controller.signal })
      .then((report) => {
        if (controller.signal.aborted) return;
        setDiagReport(report);
        setDiagError(null);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setDiagError(
          err instanceof NodeApiError
            ? err.message
            : err instanceof Error
              ? err.message
              : "拉取节点连通自检失败",
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setDiagLoading(false);
        }
      });

    return () => {
      controller.abort();
      if (diagCopyTimerRef.current !== null) {
        clearTimeout(diagCopyTimerRef.current);
      }
    };
  }, []);

  const handleRunDiagnostics = async () => {
    diagAbortRef.current?.abort();
    const controller = new AbortController();
    diagAbortRef.current = controller;

    setDiagLoading(true);
    setDiagError(null);
    try {
      const report = await fetchNodeDiagnostics({ signal: controller.signal });
      if (controller.signal.aborted) return;
      setDiagReport(report);
      setManualCopyJson(null);
    } catch (err) {
      if (controller.signal.aborted) return;
      setDiagError(
        err instanceof NodeApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : "拉取节点连通自检失败",
      );
    } finally {
      if (!controller.signal.aborted) {
        setDiagLoading(false);
      }
    }
  };

  const handleCopyDiagnostics = async () => {
    if (!diagReport) return;
    const redactedJson = formatRedactedDiagnosticsJson(diagReport);
    const outcome = await copyTextGracefully(redactedJson);
    if (outcome === "manual") {
      setManualCopyJson(redactedJson);
      setDiagCopied(false);
      return;
    }
    setManualCopyJson(null);
    setDiagCopied(true);
    if (diagCopyTimerRef.current !== null) {
      clearTimeout(diagCopyTimerRef.current);
    }
    diagCopyTimerRef.current = setTimeout(() => {
      setDiagCopied(false);
    }, 2000);
  };

  const nodeName = draftNodeName ?? nodeInfo?.name ?? "";
  const uplinkEnabled =
    draftUplinkEnabled ?? nodeInfo?.hubUplink.enabled ?? false;
  const hubUrl = draftHubUrl ?? nodeInfo?.hubUplink.hubUrl ?? "";

  const uplinkMeta = uplinkStatusMeta(nodeInfo?.hubUplink.status ?? "disabled");
  const hasLocalBearerToken = Boolean(getNodeBearerToken());

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const trimmedName = nodeName.trim();
    const trimmedUrl = hubUrl.trim();
    const trimmedToken = nodeTokenInput.trim();

    if (!trimmedName) {
      setFormError("节点名称不能为空。");
      return;
    }
    if (uplinkEnabled && !trimmedUrl) {
      setFormError("启用中心 Hub 上行连接时必须填写中心 Hub 地址。");
      return;
    }

    const hubUplinkPayload: NonNullable<UpdateNodeConfigPayload["hubUplink"]> = {
      enabled: uplinkEnabled,
      hubUrl: trimmedUrl,
    };

    // Strict nodeToken contract: omit when blank to preserve stored secret;
    // send null when explicitly cleared; send non-empty string when updating.
    if (clearTokenRequested) {
      hubUplinkPayload.nodeToken = null;
    } else if (trimmedToken) {
      hubUplinkPayload.nodeToken = trimmedToken;
    }

    setSaving(true);
    try {
      await onSaveConfig({
        name: trimmedName,
        hubUplink: hubUplinkPayload,
      });
      setDraftNodeName(null);
      setDraftUplinkEnabled(null);
      setDraftHubUrl(null);
      setNodeTokenInput("");
      setClearTokenRequested(false);
    } catch (err) {
      if (err instanceof NodeApiError) {
        setFormError(err.message);
      } else if (err instanceof Error) {
        setFormError(err.message);
      } else {
        setFormError("保存节点设置失败。");
      }
    } finally {
      setSaving(false);
    }
  };

  const handleReconnect = async () => {
    if (reconnecting) return;
    setReconnecting(true);
    try {
      await onReconnectUplink();
    } finally {
      setReconnecting(false);
    }
  };

  return (
    <div className="h-full overflow-y-auto bg-white">
      <div className="mx-auto w-full max-w-[820px] px-7 py-7">
        {/* Two-Tone Header */}
        <header className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-[26px] font-semibold leading-[32px] text-[#1D1D1F]">
              节点设置。
              <span className="t-soft font-normal">
                {" "}
                设备标识、中心 Hub 上行配对与本机框架环境。
              </span>
            </h1>
          </div>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              onRefresh();
              void handleRunDiagnostics();
            }}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>重新探测</span>
          </Button>
        </header>

        <form onSubmit={(e) => void handleSave(e)} className="mt-6 space-y-6">
          {formError && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-[14px] bg-[#FFF0F1] px-4 py-3 text-[13px] text-[#D70015]"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{formError}</span>
            </div>
          )}

          {/* Section 1: Node Identity & Host Metadata */}
          <section className="rounded-[18px] bg-[#F5F5F7] p-6">
            <h2 className="text-[17px] font-semibold text-[#1D1D1F]">
              节点标识与主机信息
            </h2>

            <div className="mt-4 space-y-1.5">
              <label
                htmlFor="settings-node-name"
                className="block text-[13px] font-semibold text-[#1D1D1F]"
              >
                节点名称
              </label>
              <input
                id="settings-node-name"
                type="text"
                value={nodeName}
                onChange={(e) => setDraftNodeName(e.target.value)}
                placeholder="例如：MacBook-Pro-Dev"
                className="h-10 w-full max-w-md rounded-[12px] border border-[#D2D2D7] bg-white px-3.5 text-[14px] text-[#1D1D1F] placeholder:text-[#86868B] focus:border-[#007AFF] focus:shadow-[0_0_0_1px_#007AFF] focus:outline-none"
              />
            </div>

            <dl className="mt-5 grid grid-cols-1 gap-x-6 gap-y-3 border-t border-[#E4E4EA] pt-4 sm:grid-cols-2">
              <div>
                <dt className="text-[12px] text-[#6E6E73]">节点 ID</dt>
                <dd className="mt-0.5">
                  {nodeInfo?.nodeId ? (
                    <CopyableMono value={nodeInfo.nodeId} />
                  ) : (
                    <span className="text-[12.5px] text-[#86868B]">—</span>
                  )}
                </dd>
              </div>
              <div>
                <dt className="text-[12px] text-[#6E6E73]">主机名 / 平台</dt>
                <dd className="mt-0.5 text-[13px] text-[#1D1D1F]">
                  {nodeInfo
                    ? `${nodeInfo.hostname} · ${nodeInfo.os}/${nodeInfo.arch}`
                    : "—"}
                </dd>
              </div>
              <div>
                <dt className="text-[12px] text-[#6E6E73]">本地监听地址</dt>
                <dd className="mt-0.5 font-mono text-[12.5px] text-[#1D1D1F]">
                  {nodeInfo?.listenAddr || "127.0.0.1:9910"}
                </dd>
              </div>
              <div>
                <dt className="text-[12px] text-[#6E6E73]">版本 / 运行时长</dt>
                <dd className="mt-0.5 font-mono text-[12.5px] text-[#1D1D1F] num">
                  {nodeInfo
                    ? `v${nodeInfo.version.replace(/^v/, "")} · ${formatUptime(nodeInfo.uptimeSec)}`
                    : "—"}
                </dd>
              </div>
              <div>
                <dt className="text-[12px] text-[#6E6E73]">Git 引擎（只读）</dt>
                <dd className="mt-1 flex flex-wrap items-center gap-2">
                  {nodeInfo?.gitEngine ? (
                    <>
                      <span
                        data-testid="git-engine-badge"
                        className="inline-flex items-center gap-1.5 rounded-full bg-white px-2.5 py-0.5 text-[12px] font-medium text-[#1D1D1F] shadow-[inset_0_0_0_1px_#E4E4EA]"
                      >
                        <GitBranch className="h-3.5 w-3.5 text-[#6E6E73]" />
                        <span>{formatGitEngineLabel(nodeInfo.gitEngine)}</span>
                      </span>
                      {nodeInfo.gitEngine.mode === "builtin" &&
                        !nodeInfo.gitEngine.systemAvailable && (
                          <span className="text-[11.5px] text-[#86868B]">
                            无系统 git，已自动回退
                          </span>
                        )}
                    </>
                  ) : (
                    <span className="text-[12.5px] text-[#86868B]">—</span>
                  )}
                </dd>
              </div>
              <div>
                <dt className="text-[12px] text-[#6E6E73]">数据存储目录</dt>
                <dd className="mt-0.5">
                  {nodeInfo?.dataDir ? (
                    <CopyableMono value={nodeInfo.dataDir} />
                  ) : (
                    <span className="text-[12.5px] text-[#86868B]">—</span>
                  )}
                </dd>
              </div>
            </dl>
          </section>

          {/* Section 2: Center Hub Uplink Pairing */}
          <section className="rounded-[18px] bg-[#F5F5F7] p-6">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-[17px] font-semibold text-[#1D1D1F]">
                  中心 Hub 上行连接
                </h2>
                <p className="mt-0.5 text-[13px] text-[#6E6E73]">
                  纯出站 WebSocket 注册本机节点与 Bots，未启用时完全独立运行。
                </p>
              </div>

              <span
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px] font-medium",
                  uplinkMeta.tone === "ok" && "bg-[#EAF6ED] text-[#1D7D38]",
                  uplinkMeta.tone === "warn" && "bg-[#FFF4E5] text-[#B64400]",
                  uplinkMeta.tone === "err" && "bg-[#FFF0F1] text-[#D70015]",
                  uplinkMeta.tone === "muted" && "bg-[#E8E8ED] text-[#6E6E73]",
                )}
              >
                {uplinkMeta.tone === "ok" && <Wifi className="h-3.5 w-3.5" />}
                <span>{uplinkMeta.label}</span>
              </span>
            </div>

            {nodeInfo?.hubUplink.lastError && (
              <div className="mt-3.5 flex items-start gap-2 rounded-[12px] bg-[#FFF0F1] px-3.5 py-2.5 text-[12.5px] text-[#D70015]">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span className="break-words">{nodeInfo.hubUplink.lastError}</span>
              </div>
            )}

            {nodeInfo?.hubUplink.lastConnectedAt && (
              <div className="mt-2 text-[12px] text-[#6E6E73] num">
                最近成功连接：{formatDateTime(nodeInfo.hubUplink.lastConnectedAt)}
              </div>
            )}

            <div className="mt-5 space-y-4">
              <div className="flex items-center justify-between rounded-[12px] bg-white px-4 py-3">
                <div>
                  <div className="text-[13.5px] font-medium text-[#1D1D1F]">
                    启用上行连接
                  </div>
                  <div className="text-[12px] text-[#6E6E73]">
                    开启后将自动向下方中心 Hub 发起出站长连接并保持心跳
                  </div>
                </div>
                <Switch
                  checked={uplinkEnabled}
                  onCheckedChange={setDraftUplinkEnabled}
                  aria-label="启用中心 Hub 上行连接"
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="settings-hub-url"
                  className="block text-[13px] font-semibold text-[#1D1D1F]"
                >
                  中心 Hub 地址
                </label>
                <input
                  id="settings-hub-url"
                  type="text"
                  value={hubUrl}
                  onChange={(e) => setDraftHubUrl(e.target.value)}
                  placeholder="例如：wss://hub.example.com/ws/node 或 ws://127.0.0.1:9900/ws/node"
                  className="h-10 w-full rounded-[12px] border border-[#D2D2D7] bg-white px-3.5 font-mono text-[13px] text-[#1D1D1F] placeholder:font-sans placeholder:text-[#86868B] focus:border-[#007AFF] focus:shadow-[0_0_0_1px_#007AFF] focus:outline-none"
                />
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="settings-node-token"
                    className="text-[13px] font-semibold text-[#1D1D1F]"
                  >
                    节点配对令牌（Node Token）
                  </label>
                  {nodeInfo?.hubUplink.hasNodeToken && !clearTokenRequested && (
                    <div className="flex items-center gap-2.5 text-[12px]">
                      <span className="font-mono text-[#6E6E73]">
                        已配置：{nodeInfo.hubUplink.nodeTokenPreview || "***"}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setClearTokenRequested(true);
                          setNodeTokenInput("");
                        }}
                        className="cursor-pointer font-medium text-[#D70015] hover:underline"
                      >
                        清除令牌
                      </button>
                    </div>
                  )}
                </div>

                {clearTokenRequested ? (
                  <div className="flex items-center justify-between rounded-[12px] bg-[#FFF4E5] px-3.5 py-2.5 text-[12.5px] text-[#B64400]">
                    <span>保存后将清空已保存的节点令牌。</span>
                    <button
                      type="button"
                      onClick={() => setClearTokenRequested(false)}
                      className="cursor-pointer font-medium text-[#1D1D1F] hover:underline"
                    >
                      撤销
                    </button>
                  </div>
                ) : (
                  <div className="relative">
                    <input
                      id="settings-node-token"
                      type={showToken ? "text" : "password"}
                      value={nodeTokenInput}
                      onChange={(e) => setNodeTokenInput(e.target.value)}
                      autoComplete="new-password"
                      placeholder={
                        nodeInfo?.hubUplink.hasNodeToken
                          ? "留空则保持当前已配置令牌不变"
                          : "输入中心 Hub 签发的节点令牌（可选）"
                      }
                      className="h-10 w-full rounded-[12px] border border-[#D2D2D7] bg-white pl-3.5 pr-10 font-mono text-[13px] text-[#1D1D1F] placeholder:font-sans placeholder:text-[#86868B] focus:border-[#007AFF] focus:shadow-[0_0_0_1px_#007AFF] focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => setShowToken((prev) => !prev)}
                      aria-label={showToken ? "隐藏令牌" : "显示令牌"}
                      className="absolute right-3 top-1/2 -translate-y-1/2 cursor-pointer text-[#86868B] hover:text-[#1D1D1F]"
                    >
                      {showToken ? (
                        <EyeOff className="h-4 w-4" />
                      ) : (
                        <Eye className="h-4 w-4" />
                      )}
                    </button>
                  </div>
                )}
              </div>
            </div>

            <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-[#E4E4EA] pt-4">
              <div className="flex items-center gap-2.5">
                <Button type="submit" variant="primary" disabled={saving}>
                  {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>保存并应用</span>
                </Button>
                {nodeInfo?.hubUplink.enabled && (
                  <Button
                    variant="outline"
                    disabled={reconnecting || saving}
                    onClick={() => void handleReconnect()}
                  >
                    <RefreshCw
                      className={cn("h-3.5 w-3.5", reconnecting && "animate-spin")}
                    />
                    <span>立即重连</span>
                  </Button>
                )}
              </div>
              <span className="text-[12px] text-[#86868B]">
                凭证以 0600 权限原子落盘
              </span>
            </div>
          </section>
        </form>

        {/* Section 3: Node Connectivity Self-Check & Redacted Diagnostics */}
        <section
          aria-label="节点连通自检与脱敏诊断"
          className="mt-6 rounded-[18px] bg-[#F5F5F7] p-6"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-[17px] font-semibold text-[#1D1D1F]">
                  节点连通自检与脱敏诊断
                </h2>
                {diagReport && (
                  <span
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11.5px] font-medium num",
                      diagReport.summary.status === "ok" &&
                        "bg-white text-[#424245] shadow-[inset_0_0_0_1px_#E4E4EA]",
                      diagReport.summary.status === "warn" &&
                        "bg-[#FFF4E5] text-[#B64400]",
                      diagReport.summary.status === "error" &&
                        "bg-[#FFF0F1] text-[#D70015]",
                    )}
                  >
                    {diagReport.summary.status === "ok" ? (
                      <>
                        <ShieldCheck className="h-3.5 w-3.5 text-[#007AFF]" />
                        <span>
                          {diagReport.summary.ok}/{diagReport.checks.length} 项正常
                        </span>
                      </>
                    ) : diagReport.summary.status === "warn" ? (
                      <>
                        <AlertTriangle className="h-3.5 w-3.5" />
                        <span>{diagReport.summary.warn} 项提醒</span>
                      </>
                    ) : (
                      <>
                        <AlertCircle className="h-3.5 w-3.5" />
                        <span>{diagReport.summary.error} 项异常</span>
                      </>
                    )}
                  </span>
                )}
              </div>
              <p className="mt-0.5 text-[13px] text-[#6E6E73]">
                只读核验中心上行、本地 MCP 隧道、Git 引擎与 ACP 环境，复制输出已自动脱敏。
              </p>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <Button
                variant="secondary"
                size="xs"
                disabled={diagLoading}
                onClick={() => void handleRunDiagnostics()}
              >
                <RefreshCw
                  className={cn("h-3.5 w-3.5", diagLoading && "animate-spin")}
                />
                <span>{diagLoading ? "自检中…" : "重新自检"}</span>
              </Button>
              <Button
                variant="outline"
                size="xs"
                disabled={!diagReport}
                onClick={() => void handleCopyDiagnostics()}
              >
                {diagCopied ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-[#007AFF]" />
                    <span className="text-[#007AFF]">已复制脱敏诊断</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    <span>一键复制脱敏诊断</span>
                  </>
                )}
              </Button>
            </div>
          </div>

          {diagError && (
            <div
              role="alert"
              className="mt-4 flex items-start gap-2 rounded-[12px] bg-[#FFF0F1] px-3.5 py-2.5 text-[12.5px] text-[#D70015]"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span className="break-words">{diagError}</span>
            </div>
          )}

          <div className="mt-4 divide-y divide-[#E4E4EA] overflow-hidden rounded-[14px] bg-white">
            {diagLoading && !diagReport ? (
              <div className="flex items-center justify-center gap-2 px-4 py-8 text-[13px] text-[#86868B]">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>正在执行 4 项连通自检…</span>
              </div>
            ) : !diagReport || diagReport.checks.length === 0 ? (
              <div className="px-4 py-6 text-center text-[13px] text-[#86868B]">
                暂无自检报告，请点击「重新自检」获取。
              </div>
            ) : (
              diagReport.checks.map((item) => (
                <div
                  key={item.id}
                  className="flex items-start justify-between gap-3 px-4 py-3.5"
                >
                  <div className="flex min-w-0 items-start gap-3">
                    <span
                      aria-hidden="true"
                      className={cn(
                        "mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full",
                        item.status === "ok" && "bg-[#F5F5F7] text-[#424245]",
                        item.status === "warn" && "bg-[#FFF4E5] text-[#B64400]",
                        item.status === "error" && "bg-[#FFF0F1] text-[#D70015]",
                      )}
                    >
                      {item.status === "ok" ? (
                        <Check className="h-3.5 w-3.5" strokeWidth={2.2} />
                      ) : item.status === "warn" ? (
                        <AlertTriangle className="h-3.5 w-3.5" />
                      ) : (
                        <AlertCircle className="h-3.5 w-3.5" />
                      )}
                    </span>

                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[14px] font-semibold text-[#1D1D1F]">
                          {item.label}
                        </span>
                        <span className="rounded-[6px] bg-[#F5F5F7] px-1.5 py-0.5 font-mono text-[11px] text-[#6E6E73]">
                          {item.id}
                        </span>
                      </div>
                      <p className="mt-1 text-[13px] leading-[19px] text-[#424245]">
                        {item.summary}
                      </p>
                      {item.detail && (
                        <p className="mt-0.5 break-all font-mono text-[11.5px] leading-[17px] text-[#86868B]">
                          {item.detail}
                        </p>
                      )}
                      {item.suggestion && (
                        <p className="mt-1 text-[12px] leading-[18px] text-[#0066CC]">
                          建议：{item.suggestion}
                        </p>
                      )}
                    </div>
                  </div>

                  <span
                    className={cn(
                      "shrink-0 rounded-full px-2.5 py-0.5 text-[11.5px] font-medium",
                      item.status === "ok" && "bg-[#F5F5F7] text-[#6E6E73]",
                      item.status === "warn" && "bg-[#FFF4E5] text-[#B64400]",
                      item.status === "error" && "bg-[#FFF0F1] text-[#D70015]",
                    )}
                  >
                    {item.status === "ok"
                      ? "正常"
                      : item.status === "warn"
                        ? "提醒"
                        : "异常"}
                  </span>
                </div>
              ))
            )}
          </div>

          {diagReport && (
            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[#86868B] num">
              <span>自检时间：{formatDateTime(diagReport.generatedAt)}</span>
              <span className="font-mono">
                {diagReport.name} · v{diagReport.version.replace(/^v/, "")}
              </span>
            </div>
          )}

          {manualCopyJson !== null && (
            <div className="mt-3 rounded-[12px] border border-[#E4E4EA] bg-white p-3">
              <div className="mb-1.5 flex items-center justify-between text-[12px] text-[#6E6E73]">
                <span>当前环境不支持自动写入剪贴板，请手动全选复制下方脱敏诊断 JSON：</span>
                <button
                  type="button"
                  onClick={() => setManualCopyJson(null)}
                  className="cursor-pointer font-medium text-[#0066CC] hover:underline"
                >
                  收起
                </button>
              </div>
              <textarea
                readOnly
                rows={6}
                value={manualCopyJson}
                onFocus={(e) => e.currentTarget.select()}
                aria-label="脱敏诊断 JSON"
                className="w-full resize-none rounded-[9px] bg-[#F5F5F7] p-2.5 font-mono text-[11.5px] leading-[1.5] text-[#1D1D1F] focus:outline-none"
              />
            </div>
          )}
        </section>

        {/* Section 4: Detected Local ACP Frameworks */}
        <section className="mt-6 rounded-[18px] bg-[#F5F5F7] p-6">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-[17px] font-semibold text-[#1D1D1F]">
                本机探测到的 ACP 框架
              </h2>
              <p className="mt-0.5 text-[13px] text-[#6E6E73]">
                自动扫描当前设备 PATH 中可用的标准 ACP v1 命令行代理。
              </p>
            </div>
          </div>

          <div className="mt-4 divide-y divide-[#E4E4EA] overflow-hidden rounded-[14px] bg-white">
            {(nodeInfo?.detectedFrameworks ?? []).length === 0 ? (
              <div className="px-4 py-6 text-center text-[13px] text-[#86868B]">
                暂无框架探测结果，请确认本机 hub-node 服务已启动。
              </div>
            ) : (
              nodeInfo!.detectedFrameworks.map((fw) => (
                <div
                  key={fw.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <Terminal className="h-4 w-4 shrink-0 text-[#6E6E73]" />
                      <span className="text-[14px] font-semibold text-[#1D1D1F]">
                        {fw.label}
                      </span>
                      <span className="rounded-[6px] bg-[#F5F5F7] px-1.5 py-0.5 font-mono text-[11px] text-[#6E6E73]">
                        {fw.id}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[12px] text-[#6E6E73]">
                      <span>
                        {fw.id === "custom"
                          ? "创建 Bot 时指定任意 ACP 命令"
                          : [fw.command, ...fw.args].filter(Boolean).join(" ")}
                      </span>
                      {fw.resolvedPath && (
                        <span className="truncate text-[#86868B]">
                          {fw.resolvedPath}
                        </span>
                      )}
                    </div>
                  </div>

                  {fw.id === "custom" ? (
                    <span className="inline-flex shrink-0 items-center rounded-full bg-[#EEF5FE] px-2.5 py-0.5 text-[12px] font-medium text-[#0058B0]">
                      随时可用
                    </span>
                  ) : fw.available ? (
                    <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[#EAF6ED] px-2.5 py-0.5 text-[12px] font-medium text-[#1D7D38]">
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      <span>已就绪</span>
                    </span>
                  ) : (
                    <span className="inline-flex shrink-0 items-center rounded-full bg-[#E8E8ED] px-2.5 py-0.5 text-[12px] font-medium text-[#6E6E73]">
                      未检测到
                    </span>
                  )}
                </div>
              ))
            )}
          </div>
        </section>

        {/* Optional Local API Token Logout (only rendered when bearer token is set) */}
        {hasLocalBearerToken && onClearLocalAuth && (
          <section className="mt-6 flex items-center justify-between rounded-[16px] bg-[#F5F5F7] px-5 py-4">
            <div>
              <div className="text-[13.5px] font-medium text-[#1D1D1F]">
                当前会话已附带本地 API Token
              </div>
              <div className="text-[12px] text-[#6E6E73]">
                清除后将要求重新输入访问令牌
              </div>
            </div>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setNodeBearerToken("");
                onClearLocalAuth();
              }}
            >
              <LogOut className="h-3.5 w-3.5" />
              <span>清除会话令牌</span>
            </Button>
          </section>
        )}
      </div>
    </div>
  );
}
