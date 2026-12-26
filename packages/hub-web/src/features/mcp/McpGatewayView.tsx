/**
 * Hub-Bot Web — Lazy-Loaded Unified MCP Gateway Management View (HUB-28)
 *
 * Strictly follows `hub-bot-desktop-ui` (Apple `suzhe-ui` light-first):
 *   - `#FFFFFF` stage + `#F5F5F7` summary strip & server cards + `#FFFFFF` inner tool list
 *   - Sole accent Apple Blue `#0071E3` capsule primary action (`rounded-full`)
 *   - ZERO green dots for healthy/connected servers; red dot `#D70015` ONLY on error
 *   - 22px Radix Dialog with pure linear `×` close button, `tabular-nums`, CJK `tracking-normal`
 */

import { useEffect, useState } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import {
  ChevronDown,
  ChevronRight,
  Globe,
  Loader2,
  Lock,
  Pencil,
  Plug,
  Plus,
  Power,
  RefreshCw,
  ShieldCheck,
  Terminal,
  Trash2,
  Wrench,
  X,
  Zap,
} from "lucide-react";
import type {
  CreateMcpServerInput,
  McpServerView,
  TestMcpServerResponse,
  UpdateMcpServerInput,
} from "./api";
import { McpServerModal } from "./McpServerModal";
import { useMcpStore } from "./useMcpStore";

export interface McpGatewayViewProps {
  workspaceId: string;
  hubLocked?: boolean;
}

function formatShortTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatEndpointSummary(server: McpServerView): string {
  if (server.transport === "http") {
    return server.url || "未配置 URL";
  }
  const parts = [server.command, ...(server.args ?? [])].filter(Boolean);
  return parts.join(" ") || "未配置命令";
}

export function McpGatewayView({
  workspaceId,
  hubLocked = false,
}: McpGatewayViewProps) {
  const builtin = useMcpStore((s) => s.builtin);
  const servers = useMcpStore((s) => s.servers);
  const stats = useMcpStore((s) => s.stats);
  const loading = useMcpStore((s) => s.loading);
  const testingById = useMcpStore((s) => s.testingById);
  const loadingToolsById = useMcpStore((s) => s.loadingToolsById);
  const lastError = useMcpStore((s) => s.lastError);

  const refreshServers = useMcpStore((s) => s.refreshServers);
  const createServer = useMcpStore((s) => s.createServer);
  const updateServer = useMcpStore((s) => s.updateServer);
  const deleteServer = useMcpStore((s) => s.deleteServer);
  const toggleServerEnabled = useMcpStore((s) => s.toggleServerEnabled);
  const testServer = useMcpStore((s) => s.testServer);
  const refreshServerTools = useMcpStore((s) => s.refreshServerTools);
  const clearError = useMcpStore((s) => s.clearError);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingServer, setEditingServer] = useState<McpServerView | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<McpServerView | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [expandedToolsById, setExpandedToolsById] = useState<Record<string, boolean>>({});
  const [testFeedbackById, setTestFeedbackById] = useState<
    Record<string, { ok: boolean; latencyMs: number; toolCount: number; error?: string }>
  >({});

  useEffect(() => {
    void refreshServers();
  }, [refreshServers]);

  async function handleSaveServer(
    payload: CreateMcpServerInput | UpdateMcpServerInput,
    editingId?: string,
  ) {
    if (editingId) {
      await updateServer(editingId, payload as UpdateMcpServerInput);
    } else {
      await createServer(payload as CreateMcpServerInput);
    }
  }

  async function handleTestServer(server: McpServerView) {
    try {
      const res: TestMcpServerResponse = await testServer(server.id);
      setTestFeedbackById((prev) => ({
        ...prev,
        [server.id]: {
          ok: res.ok,
          latencyMs: res.latencyMs,
          toolCount: res.tools.length,
          error: res.error,
        },
      }));
      if (res.ok && res.tools.length > 0) {
        setExpandedToolsById((prev) => ({ ...prev, [server.id]: true }));
      }
    } catch {
      // Error surfaced via store lastError
    }
  }

  async function handleToggleEnabled(server: McpServerView) {
    if (togglingId) return;
    setTogglingId(server.id);
    try {
      await toggleServerEnabled(server.id, !server.enabled);
    } finally {
      setTogglingId((prev) => (prev === server.id ? null : prev));
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget || deleteBusy) return;
    setDeleteBusy(true);
    try {
      await deleteServer(deleteTarget.id);
      setDeleteTarget(null);
    } finally {
      setDeleteBusy(false);
    }
  }

  function handleToggleTools(server: McpServerView) {
    const nextOpen = !expandedToolsById[server.id];
    setExpandedToolsById((prev) => ({ ...prev, [server.id]: nextOpen }));
    if (nextOpen && server.enabled && server.runtime.tools.length === 0) {
      void refreshServerTools(server.id, false).catch(() => {});
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-[#FFFFFF] text-[#1D1D1F] tracking-normal">
      {/* 48px Apple Translucent Header */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-4 border-b border-[#E8E8ED] bg-white/95 px-6 backdrop-blur-xl">
        <div className="flex min-w-0 items-baseline gap-2.5">
          <h1 className="text-[15px] font-semibold text-[#1D1D1F]">MCP 网关</h1>
          <span className="hidden truncate text-[13px] text-[#6E6E73] sm:inline">
            统一纳管内置与外部 MCP · 本机与边缘员工共用单一网关
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            title="刷新 MCP 网关状态"
            onClick={() => void refreshServers()}
            className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[#F5F5F7] px-3 text-xs font-medium text-[#424245] transition-colors hover:bg-[#E8E8ED] hover:text-[#1D1D1F]"
          >
            <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
            <span>刷新</span>
          </button>
          <button
            type="button"
            disabled={hubLocked}
            title={hubLocked ? "Hub 已锁定，暂不可新增 MCP Server" : "注册外部 HTTP 或 Stdio MCP Server"}
            onClick={() => {
              setEditingServer(null);
              setModalOpen(true);
            }}
            className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[#0071E3] px-3.5 text-xs font-medium text-white transition-colors hover:bg-[#0077ED] disabled:opacity-45"
          >
            <Plus className="size-3.5" />
            <span>添加 MCP Server</span>
          </button>
        </div>
      </header>

      {/* Inline Error Banner */}
      {lastError && (
        <div className="flex items-center justify-between gap-3 border-b border-[#EBEBF0] bg-[#FFF1F0] px-6 py-2 text-xs text-[#D70015]">
          <span className="truncate">{lastError}</span>
          <button
            type="button"
            aria-label="忽略错误提示"
            onClick={clearError}
            className="p-0.5 text-[#D70015] hover:opacity-75"
          >
            <X className="size-3.5" />
          </button>
        </div>
      )}

      {/* Scrollable Body */}
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto max-w-4xl space-y-5">
          {/* Quiet Summary Strip (#F5F5F7, tabular-nums, zero green dots) */}
          <section
            aria-label="MCP 网关运行摘要"
            className="flex flex-wrap items-center justify-between gap-4 rounded-[14px] bg-[#F5F5F7] px-4 py-3"
          >
            <div className="flex items-center gap-3">
              <div className="grid size-9 shrink-0 place-items-center rounded-xl bg-white text-[#0071E3] shadow-[var(--sh-card)]">
                <ShieldCheck className="size-4" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-[13px] font-semibold text-[#1D1D1F]">
                    {builtin.name}
                  </span>
                  <span className="rounded-full bg-[#EEF5FE] px-2 py-0.5 text-[10.5px] font-medium text-[#0066CC]">
                    内置常驻
                  </span>
                </div>
                <div className="mt-0.5 text-[11.5px] text-[#6E6E73]">
                  邮箱、黑板、同步群、规划表与跨设备审查统一经 `/mcp/bots/:botId` 聚合下发
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-4 text-xs">
              <div className="text-right">
                <div className="text-[10.5px] text-[#86868B]">外部服务</div>
                <div className="num font-semibold text-[#1D1D1F]">
                  {stats.enabled} / {stats.total}
                </div>
              </div>
              <div className="h-6 w-px bg-[#E8E8ED]" />
              <div className="text-right">
                <div className="text-[10.5px] text-[#86868B]">可用外部工具</div>
                <div className="num font-semibold text-[#1D1D1F]">
                  {stats.totalExternalTools}
                </div>
              </div>
              <div className="h-6 w-px bg-[#E8E8ED]" />
              <div className="text-right">
                <div className="text-[10.5px] text-[#86868B]">累计调用</div>
                <div className="num font-semibold text-[#1D1D1F]">
                  {stats.totalCalls}
                  {stats.totalErrors > 0 && (
                    <span className="ml-1 text-[11px] font-medium text-[#D70015]">
                      ({stats.totalErrors} 错)
                    </span>
                  )}
                </div>
              </div>
            </div>
          </section>

          {/* External Registered MCP Servers List */}
          {servers.length === 0 ? (
            <div className="mx-auto flex max-w-md flex-col items-center justify-center py-16 text-center">
              <div className="mb-3 grid size-12 place-items-center rounded-2xl bg-[#F5F5F7] text-[#6E6E73]">
                <Plug className="size-6" />
              </div>
              <div className="text-[15px] font-semibold text-[#1D1D1F]">
                尚未注册外部 MCP Server
              </div>
              <p className="mt-1.5 text-xs leading-relaxed text-[#6E6E73]">
                在中心统一配置一次外部 HTTP 或 Stdio MCP 服务（如 Linear、GitHub、数据库查询），即可安全授权给本机与任意边缘员工使用。
              </p>
              <button
                type="button"
                disabled={hubLocked}
                onClick={() => {
                  setEditingServer(null);
                  setModalOpen(true);
                }}
                className="mt-4 inline-flex h-9 items-center gap-1.5 rounded-full bg-[#0071E3] px-4 text-xs font-medium text-white transition-colors hover:bg-[#0077ED] disabled:opacity-45"
              >
                <Plus className="size-3.5" />
                <span>添加第一个 MCP Server</span>
              </button>
            </div>
          ) : (
            <div className="space-y-3">
              {servers.map((server) => {
                const isTesting = Boolean(testingById[server.id]);
                const isLoadingTools = Boolean(loadingToolsById[server.id]);
                const isExpanded = Boolean(expandedToolsById[server.id]);
                const isError = server.runtime.status === "error";
                const testFeedback = testFeedbackById[server.id];
                const readOnlySet = new Set(server.readOnlyTools ?? []);

                return (
                  <article
                    key={server.id}
                    className={`rounded-[16px] bg-[#F5F5F7] p-4 transition-opacity ${
                      server.enabled ? "" : "opacity-75"
                    }`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-[14px] font-semibold text-[#1D1D1F]">
                            {server.name}
                          </span>
                          <span className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-0.5 font-mono text-[10.5px] font-medium text-[#424245]">
                            {server.transport === "http" ? (
                              <Globe className="size-2.5 text-[#6E6E73]" />
                            ) : (
                              <Terminal className="size-2.5 text-[#6E6E73]" />
                            )}
                            <span>{server.transport.toUpperCase()}</span>
                          </span>
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
                              server.mountMode === "all"
                                ? "bg-[#EEF5FE] text-[#0066CC]"
                                : "bg-white text-[#6E6E73]"
                            }`}
                          >
                            {server.mountMode === "all" ? "全员自动挂载" : "按员工授权"}
                          </span>
                          {server.scope === "workspace" && (
                            <span className="rounded-full bg-white px-2 py-0.5 text-[10.5px] text-[#6E6E73]">
                              项目专属
                            </span>
                          )}
                          {!server.enabled && (
                            <span className="rounded-full bg-[#E8E8ED] px-2 py-0.5 text-[10.5px] font-medium text-[#6E6E73]">
                              已停用
                            </span>
                          )}
                          {isError && server.enabled && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-[#FFF1F0] px-2 py-0.5 text-[10.5px] font-medium text-[#D70015]">
                              <span className="size-1.5 rounded-full bg-[#D70015]" />
                              <span>连接异常</span>
                            </span>
                          )}
                          {server.hasSecrets && (
                            <span
                              title="凭证已脱敏保存在中心 0600 文件中"
                              className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-0.5 text-[10.5px] text-[#6E6E73]"
                            >
                              <Lock className="size-2.5" />
                              <span className="num">
                                {server.transport === "http"
                                  ? `${server.headerKeys.length} 个密钥头`
                                  : `${server.envKeys.length} 个环境变量`}
                              </span>
                            </span>
                          )}
                        </div>

                        {server.description && (
                          <div className="mt-1 text-xs text-[#6E6E73]">{server.description}</div>
                        )}

                        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-[#6E6E73]">
                          <span className="max-w-[380px] truncate font-mono text-[#424245]">
                            {formatEndpointSummary(server)}
                          </span>
                          <span className="font-mono text-[#86868B]">
                            前缀 mcp__{server.slug}__
                          </span>
                          <span className="num text-[#86868B]">
                            工具 {server.runtime.toolCount}
                          </span>
                          {server.runtime.lastLatencyMs !== undefined && (
                            <span className="num text-[#86868B]">
                              耗时 {server.runtime.lastLatencyMs} ms
                            </span>
                          )}
                          {server.runtime.totalCalls > 0 && (
                            <span className="num text-[#86868B]">
                              调用 {server.runtime.totalCalls} 次
                            </span>
                          )}
                          {server.runtime.pid ? (
                            <span className="num font-mono text-[#86868B]">
                              PID {server.runtime.pid}
                            </span>
                          ) : null}
                        </div>

                        {server.runtime.lastError && (
                          <div className="mt-2 rounded-[10px] bg-[#FFF1F0] px-3 py-1.5 text-xs text-[#D70015] break-all">
                            {server.runtime.lastError}
                          </div>
                        )}

                        {testFeedback && (
                          <div
                            className={`mt-2 inline-flex items-center gap-2 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                              testFeedback.ok
                                ? "bg-[#EEF5FE] text-[#0066CC]"
                                : "bg-[#FFF1F0] text-[#D70015]"
                            }`}
                          >
                            <span className="num">
                              {testFeedback.ok
                                ? `探活成功 · 发现 ${testFeedback.toolCount} 个工具 · ${testFeedback.latencyMs} ms`
                                : `探活失败 · ${testFeedback.error || "连接异常"} (${testFeedback.latencyMs} ms)`}
                            </span>
                          </div>
                        )}
                      </div>

                      {/* Server Row Controls */}
                      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          disabled={isTesting || !server.enabled}
                          title={server.enabled ? "实时执行 initialize + tools/list 探活" : "请先启用此服务"}
                          onClick={() => void handleTestServer(server)}
                          className="inline-flex h-7 items-center gap-1 rounded-full bg-white px-2.5 text-[11.5px] font-medium text-[#0066CC] shadow-[var(--sh-card)] transition-colors hover:bg-[#EEF5FE] disabled:opacity-45"
                        >
                          {isTesting ? (
                            <Loader2 className="size-3 animate-spin" />
                          ) : (
                            <Zap className="size-3" />
                          )}
                          <span>{isTesting ? "测试中" : "测试连接"}</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => handleToggleTools(server)}
                          className="inline-flex h-7 items-center gap-1 rounded-full bg-white px-2.5 text-[11.5px] font-medium text-[#424245] shadow-[var(--sh-card)] transition-colors hover:text-[#1D1D1F]"
                        >
                          {isExpanded ? (
                            <ChevronDown className="size-3" />
                          ) : (
                            <ChevronRight className="size-3" />
                          )}
                          <Wrench className="size-3 text-[#6E6E73]" />
                          <span className="num">工具 ({server.runtime.toolCount})</span>
                        </button>

                        <button
                          type="button"
                          disabled={hubLocked}
                          title="编辑配置"
                          aria-label={`编辑 ${server.name}`}
                          onClick={() => {
                            setEditingServer(server);
                            setModalOpen(true);
                          }}
                          className="grid size-7 place-items-center rounded-full bg-white text-[#424245] shadow-[var(--sh-card)] transition-colors hover:text-[#1D1D1F] disabled:opacity-45"
                        >
                          <Pencil className="size-3" />
                        </button>

                        <button
                          type="button"
                          disabled={hubLocked || togglingId === server.id}
                          title={server.enabled ? "停用服务" : "启用服务"}
                          aria-label={server.enabled ? `停用 ${server.name}` : `启用 ${server.name}`}
                          onClick={() => void handleToggleEnabled(server)}
                          className={`grid size-7 place-items-center rounded-full bg-white shadow-[var(--sh-card)] transition-colors disabled:opacity-45 ${
                            server.enabled
                              ? "text-[#0066CC] hover:bg-[#EEF5FE]"
                              : "text-[#86868B] hover:text-[#1D1D1F]"
                          }`}
                        >
                          <Power className="size-3" />
                        </button>

                        <button
                          type="button"
                          disabled={hubLocked}
                          title="删除 MCP Server"
                          aria-label={`删除 ${server.name}`}
                          onClick={() => setDeleteTarget(server)}
                          className="grid size-7 place-items-center rounded-full bg-white text-[#6E6E73] shadow-[var(--sh-card)] transition-colors hover:bg-[#FFF1F0] hover:text-[#D70015] disabled:opacity-45"
                        >
                          <Trash2 className="size-3" />
                        </button>
                      </div>
                    </div>

                    {/* Expanded Tool Catalog (White Card on #F5F5F7 Surface) */}
                    {isExpanded && (
                      <div className="mt-3 rounded-[12px] bg-[#FFFFFF] p-3 shadow-[var(--sh-card)]">
                        <div className="mb-2 flex items-center justify-between gap-2">
                          <span className="text-[11.5px] font-medium text-[#424245]">
                            已发现工具清单（自动命名空间防冲突）
                          </span>
                          <div className="flex items-center gap-2">
                            {server.runtime.lastCheckedAt && (
                              <span className="num text-[10.5px] text-[#86868B]">
                                检于 {formatShortTime(server.runtime.lastCheckedAt)}
                              </span>
                            )}
                            {server.enabled && (
                              <button
                                type="button"
                                disabled={isLoadingTools}
                                onClick={() =>
                                  void refreshServerTools(server.id, true).catch(() => {})
                                }
                                className="inline-flex items-center gap-1 rounded-full bg-[#F5F5F7] px-2 py-0.5 text-[10.5px] font-medium text-[#0066CC] hover:bg-[#EEF5FE] disabled:opacity-45"
                              >
                                <RefreshCw
                                  className={`size-2.5 ${isLoadingTools ? "animate-spin" : ""}`}
                                />
                                <span>重新拉取</span>
                              </button>
                            )}
                          </div>
                        </div>

                        {isLoadingTools && server.runtime.tools.length === 0 ? (
                          <div className="py-4 text-center text-xs text-[#86868B]">
                            正在拉取工具清单…
                          </div>
                        ) : server.runtime.tools.length === 0 ? (
                          <div className="py-4 text-center text-xs text-[#86868B]">
                            暂无缓存工具，点击右上角「测试连接」发现工具清单。
                          </div>
                        ) : (
                          <div className="max-h-60 space-y-1.5 overflow-y-auto">
                            {server.runtime.tools.map((tool) => {
                              const isReadOnlyAllowed =
                                readOnlySet.has(tool.name) ||
                                readOnlySet.has(tool.namespacedName);
                              return (
                                <div
                                  key={tool.namespacedName}
                                  className="flex flex-wrap items-baseline justify-between gap-2 rounded-[9px] bg-[#F5F5F7] px-3 py-1.5"
                                >
                                  <div className="min-w-0 flex-1">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <span className="font-mono text-[11.5px] font-medium text-[#1D1D1F]">
                                        {tool.namespacedName}
                                      </span>
                                      {isReadOnlyAllowed && (
                                        <span className="rounded-full bg-[#EEF5FE] px-1.5 py-0.2 text-[10px] font-medium text-[#0066CC]">
                                          锁定放行
                                        </span>
                                      )}
                                    </div>
                                    {tool.description && (
                                      <div className="mt-0.5 text-[11px] text-[#6E6E73]">
                                        {tool.description}
                                      </div>
                                    )}
                                  </div>
                                  <span className="font-mono text-[10.5px] text-[#86868B]">
                                    {tool.name}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Create / Edit Modal */}
      <McpServerModal
        open={modalOpen}
        workspaceId={workspaceId}
        initialServer={editingServer}
        onClose={() => {
          setModalOpen(false);
          setEditingServer(null);
        }}
        onSave={handleSaveServer}
      />

      {/* Delete Confirmation Dialog (22px Apple Dialog, pure linear ×) */}
      <DialogPrimitive.Root
        open={Boolean(deleteTarget)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setDeleteTarget(null);
        }}
      >
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/25 backdrop-blur-sm" />
          <DialogPrimitive.Content className="fixed left-1/2 top-1/2 z-50 w-[min(420px,92vw)] -translate-x-1/2 -translate-y-1/2 rounded-[22px] border border-[#E8E8ED] bg-[#FFFFFF] p-6 text-[#1D1D1F] tracking-normal shadow-[var(--sh-modal)] outline-none">
            <div className="flex items-start justify-between gap-3">
              <DialogPrimitive.Title className="text-[16px] font-semibold text-[#1D1D1F]">
                确认删除「{deleteTarget?.name}」？
              </DialogPrimitive.Title>
              <button
                type="button"
                aria-label="关闭确认弹窗"
                onClick={() => setDeleteTarget(null)}
                className="p-0.5 text-[#86868B] hover:text-[#1D1D1F]"
              >
                <X className="size-4" />
              </button>
            </div>
            <DialogPrimitive.Description className="mt-2 text-xs leading-relaxed text-[#6E6E73]">
              将立即停止对应的本地子进程（如有）、清除保存的脱敏密钥，并自动解除全部员工的授权引用。
            </DialogPrimitive.Description>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                className="h-9 rounded-full bg-[#E8E8ED] px-4 text-xs font-medium text-[#1D1D1F] hover:bg-[#DCDCE2]"
              >
                取消
              </button>
              <button
                type="button"
                disabled={deleteBusy}
                onClick={() => void handleConfirmDelete()}
                className="h-9 rounded-full bg-[#D70015] px-4 text-xs font-medium text-white hover:bg-[#B80012] disabled:opacity-50"
              >
                {deleteBusy ? "删除中…" : "确认删除"}
              </button>
            </div>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
    </div>
  );
}
