/**
 * Hub-Bot Web — Edge Nodes Federation Control Console (HUB-25)
 *
 * Strictly follows `hub-bot-desktop-ui` (Apple `suzhe-ui` light-first):
 *   - `#FFFFFF` stage + `#F5F5F7` node cards + `#FFFFFF` elevated bot rows inside cards
 *   - Sole accent Apple Blue `#0071E3` (pills rounded-full)
 *   - ZERO green dots for healthy/online nodes or bots; red dot `#D70015` ONLY on error
 *   - ZERO native `<select>` (Radix Select everywhere); pure linear `×` modal close buttons
 */

import { Suspense, lazy, useEffect, useMemo, useState, type FormEvent } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import {
  AlertTriangle,
  Check,
  Copy,
  Cpu,
  FileDiff,
  FileText,
  Folder,
  GitBranch,
  MessageSquare,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Server,
  ShieldCheck,
  Square,
  Trash2,
  Unlink,
  UserCheck,
  UserPlus,
  X,
} from "lucide-react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  DEFAULT_WORKSPACE_ID,
  type BotRoleTier,
  type WorkspaceSummary,
} from "@/features/bots/catalog";
import type { ServerBotView } from "@/features/bots/api";
import { useBotsStore } from "@/features/bots/useBotsStore";
import { useDesktopStore } from "@/features/desktop/useDesktopStore";
import {
  buildEdgeNodeUpgradeGuide,
  type AdoptRemoteBotInput,
  type CreateRemoteBotInput,
  type EdgeNodeAdoptedBinding,
  type EdgeNodeView,
  type NodeBotView,
  type NodeLogLevel,
  type UpdateRemoteBotInput,
} from "./api";
import { PairNodeModal } from "./PairNodeModal";
import { RemoteBotChatPanel } from "./RemoteBotChatPanel";
import { RemoteBotModal } from "./RemoteBotModal";
import { useNodesStore } from "./useNodesStore";

const RemoteChangesModal = lazy(() =>
  import("./RemoteChangesModal").then((m) => ({ default: m.RemoteChangesModal })),
);
const SystemDoctorModal = lazy(() =>
  import("./SystemDoctorModal").then((m) => ({ default: m.SystemDoctorModal })),
);

export interface EdgeNodesViewProps {
  hubLocked?: boolean;
  onOpenEmployeeChat?: (centerBotId: string, workspaceId: string) => void;
}

const LOG_LEVEL_ALL = "__all__";
const LOG_BOT_ALL = "__all__";
const ADOPT_NO_SUPERIOR = "__none__";

function formatTierShortLabel(tier: BotRoleTier): string {
  if (tier === "leader") return "L1 领导人";
  if (tier === "lead") return "L2 负责人";
  return "L3 员工";
}

function AdoptRemoteBotModal({
  node,
  botView,
  defaultWorkspaceId,
  workspaces,
  serverViews,
  onClose,
  onAdopt,
}: {
  node: EdgeNodeView;
  botView: NodeBotView;
  defaultWorkspaceId: string;
  workspaces: WorkspaceSummary[];
  serverViews: ServerBotView[];
  onClose: () => void;
  onAdopt: (input: AdoptRemoteBotInput) => Promise<void>;
}) {
  const initialWs =
    workspaces.find((w) => w.workspace.id === defaultWorkspaceId)?.workspace.id ??
    workspaces[0]?.workspace.id ??
    DEFAULT_WORKSPACE_ID;

  const [workspaceId, setWorkspaceId] = useState(initialWs);
  const [name, setName] = useState(botView.bot.name);
  const [tier, setTier] = useState<BotRoleTier>("worker");
  const [roleTitle, setRoleTitle] = useState("");
  const [reportsTo, setReportsTo] = useState<string>(() => {
    const firstLeader = serverViews.find(
      (v) =>
        (v.bot.workspaceId || DEFAULT_WORKSPACE_ID) === initialWs &&
        v.bot.tier === "leader",
    );
    return firstLeader?.bot.id ?? "";
  });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const candidates = useMemo(
    () =>
      serverViews.filter(
        (v) => (v.bot.workspaceId || DEFAULT_WORKSPACE_ID) === workspaceId,
      ),
    [serverViews, workspaceId],
  );

  const effectiveReportsTo =
    reportsTo && candidates.some((c) => c.bot.id === reportsTo) ? reportsTo : "";

  function handleWorkspaceChange(nextWs: string) {
    setWorkspaceId(nextWs);
    const nextLeader = serverViews.find(
      (v) =>
        (v.bot.workspaceId || DEFAULT_WORKSPACE_ID) === nextWs &&
        v.bot.tier === "leader",
    );
    setReportsTo(nextLeader?.bot.id ?? "");
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onAdopt({
        workspaceId,
        name: name.trim() || botView.bot.name,
        tier,
        roleTitle: roleTitle.trim() || undefined,
        reportsTo: effectiveReportsTo || undefined,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <DialogPrimitive.Root
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/25 backdrop-blur-sm data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content className="fixed left-1/2 top-1/2 z-50 w-[min(480px,92vw)] -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-[22px] border border-[#E8E8ED] bg-[#FFFFFF] text-[#1D1D1F] tracking-normal shadow-[var(--sh-modal)] outline-none">
          <div className="flex items-start justify-between gap-4 border-b border-[#EBEBF0] px-6 py-5">
            <div>
              <DialogPrimitive.Title className="text-[17px] font-semibold text-[#1D1D1F]">
                纳编为项目员工 · {botView.bot.name}
              </DialogPrimitive.Title>
              <DialogPrimitive.Description className="mt-1 text-xs text-[#6E6E73]">
                将「{node.name}」上的远端 Bot 纳入项目编织，自动挂载中心邮箱、任务看板与同步群。
              </DialogPrimitive.Description>
            </div>
            <button
              type="button"
              aria-label="关闭纳编弹窗"
              onClick={onClose}
              className="p-1 text-[#86868B] transition-colors hover:text-[#1D1D1F]"
            >
              <X className="size-4" />
            </button>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4 px-6 py-5">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-[#1D1D1F]">目标项目</label>
                <Select value={workspaceId} onValueChange={handleWorkspaceChange}>
                  <SelectTrigger aria-label="选择目标项目" className="h-9 w-full rounded-[10px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {workspaces.length > 0 ? (
                      workspaces.map((ws) => (
                        <SelectItem key={ws.workspace.id} value={ws.workspace.id}>
                          {ws.workspace.name}
                        </SelectItem>
                      ))
                    ) : (
                      <SelectItem value={DEFAULT_WORKSPACE_ID}>默认项目</SelectItem>
                    )}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-[#1D1D1F]">组织层级</label>
                <Select value={tier} onValueChange={(v) => setTier(v as BotRoleTier)}>
                  <SelectTrigger aria-label="选择组织层级" className="h-9 w-full rounded-[10px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="worker">L3 · 专职员工</SelectItem>
                    <SelectItem value="lead">L2 · 部门负责人</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label
                  htmlFor="adopt-bot-name"
                  className="block text-xs font-medium text-[#1D1D1F]"
                >
                  员工名称
                </label>
                <input
                  id="adopt-bot-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={botView.bot.name}
                  className="h-9 w-full rounded-[10px] border border-transparent bg-[#F5F5F7] px-3 text-[13px] text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:border-[#0071E3] focus:bg-white focus:shadow-[0_0_0_1px_#0071E3]"
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="adopt-role-title"
                  className="block text-xs font-medium text-[#1D1D1F]"
                >
                  岗位头衔（可选）
                </label>
                <input
                  id="adopt-role-title"
                  value={roleTitle}
                  onChange={(e) => setRoleTitle(e.target.value)}
                  placeholder="例如：Windows 构建研发"
                  className="h-9 w-full rounded-[10px] border border-transparent bg-[#F5F5F7] px-3 text-[13px] text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:border-[#0071E3] focus:bg-white focus:shadow-[0_0_0_1px_#0071E3]"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-[#1D1D1F]">直属汇报上级</label>
              <Select
                value={effectiveReportsTo || ADOPT_NO_SUPERIOR}
                onValueChange={(val) => setReportsTo(val === ADOPT_NO_SUPERIOR ? "" : val)}
              >
                <SelectTrigger aria-label="选择汇报上级" className="h-9 w-full rounded-[10px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ADOPT_NO_SUPERIOR}>默认汇报项目领导人</SelectItem>
                  {candidates.length > 0 && <SelectSeparator />}
                  {candidates.map((v) => (
                    <SelectItem key={v.bot.id} value={v.bot.id}>
                      {v.bot.name} ({formatTierShortLabel(v.bot.tier ?? "worker")})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {error && (
              <div className="rounded-[12px] bg-[#FFF1F0] px-3.5 py-2.5 text-xs text-[#D70015]">
                {error}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={onClose}
                className="h-9 rounded-full bg-[#E8E8ED] px-4 text-xs font-medium text-[#1D1D1F] hover:bg-[#DCDCE2]"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[#0071E3] px-5 text-xs font-medium text-white hover:bg-[#0077ED] disabled:opacity-50"
              >
                <UserPlus className="size-3.5" />
                <span>{submitting ? "纳编中…" : "确认纳编"}</span>
              </button>
            </div>
          </form>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

function formatShortTime(iso?: string): string {
  if (!iso) return "从未连接";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatBotStatusLabel(status: NodeBotView["runtime"]["status"]): {
  label: string;
  className: string;
} {
  switch (status) {
    case "running":
      return { label: "运行中", className: "bg-[#EEF5FE] text-[#0066CC]" };
    case "starting":
      return { label: "启动中", className: "bg-[#FFF4E5] text-[#B64400]" };
    case "error":
      return { label: "异常", className: "bg-[#FFF1F0] text-[#D70015]" };
    default:
      return { label: "已停止", className: "bg-[#F5F5F7] text-[#86868B]" };
  }
}

export function EdgeNodesView({
  hubLocked = false,
  onOpenEmployeeChat,
}: EdgeNodesViewProps) {
  const nodes = useNodesStore((s) => s.nodes);
  const expectedEdgeVersion = useNodesStore((s) => s.expectedEdgeVersion);
  const loadingNodes = useNodesStore((s) => s.loadingNodes);
  const activeRemoteBot = useNodesStore((s) => s.activeRemoteBot);
  const logsByNode = useNodesStore((s) => s.logsByNode);
  const loadingLogsByNode = useNodesStore((s) => s.loadingLogsByNode);
  const lastError = useNodesStore((s) => s.lastError);

  const workspaces = useBotsStore((s) => s.workspaces);
  const serverViews = useBotsStore((s) => s.serverViews);

  const refreshNodes = useNodesStore((s) => s.refreshNodes);
  const pairNode = useNodesStore((s) => s.pairNode);
  const revokeNode = useNodesStore((s) => s.revokeNode);
  const createRemoteBot = useNodesStore((s) => s.createRemoteBot);
  const updateRemoteBot = useNodesStore((s) => s.updateRemoteBot);
  const deleteRemoteBot = useNodesStore((s) => s.deleteRemoteBot);
  const startRemoteBot = useNodesStore((s) => s.startRemoteBot);
  const stopRemoteBot = useNodesStore((s) => s.stopRemoteBot);
  const restartRemoteBot = useNodesStore((s) => s.restartRemoteBot);
  const adoptRemoteBot = useNodesStore((s) => s.adoptRemoteBot);
  const fetchNodeLogs = useNodesStore((s) => s.fetchNodeLogs);
  const openRemoteBotChat = useNodesStore((s) => s.openRemoteBotChat);
  const openRemoteBotChatWithDraft = useNodesStore((s) => s.openRemoteBotChatWithDraft);
  const closeRemoteBotChat = useNodesStore((s) => s.closeRemoteBotChat);
  const clearError = useNodesStore((s) => s.clearError);
  const activeWorkspaceId = useDesktopStore((s) => s.activeWorkspaceId) || "ws-default";

  const [pairModalOpen, setPairModalOpen] = useState(false);
  const [doctorModalOpen, setDoctorModalOpen] = useState(false);
  const [expandedUpgradeNodeIds, setExpandedUpgradeNodeIds] = useState<string[]>([]);
  const [copiedUpgradeNodeId, setCopiedUpgradeNodeId] = useState<string | null>(null);
  const [botModalState, setBotModalState] = useState<{
    node: EdgeNodeView;
    editingBot: NodeBotView | null;
  } | null>(null);
  const [adoptTarget, setAdoptTarget] = useState<{
    node: EdgeNodeView;
    botView: NodeBotView;
  } | null>(null);
  const [changesModalTarget, setChangesModalTarget] = useState<{
    nodeId: string;
    botId: string;
  } | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<EdgeNodeView | null>(null);
  const [deleteBotTarget, setDeleteBotTarget] = useState<{
    node: EdgeNodeView;
    botView: NodeBotView;
  } | null>(null);
  const [logsNode, setLogsNode] = useState<EdgeNodeView | null>(null);
  const [logLevelFilter, setLogLevelFilter] = useState<string>(LOG_LEVEL_ALL);
  const [logBotFilter, setLogBotFilter] = useState<string>(LOG_BOT_ALL);
  const [logQuery, setLogQuery] = useState("");
  const [busyBotKey, setBusyBotKey] = useState<string | null>(null);
  const [busyConfirm, setBusyConfirm] = useState(false);

  useEffect(() => {
    void refreshNodes();
  }, [refreshNodes]);

  useEffect(() => {
    if (!logsNode) return;
    void fetchNodeLogs(logsNode.id, {
      limit: 200,
      level: logLevelFilter === LOG_LEVEL_ALL ? undefined : (logLevelFilter as NodeLogLevel),
      botId: logBotFilter === LOG_BOT_ALL ? undefined : logBotFilter,
    });
  }, [logsNode, logLevelFilter, logBotFilter, fetchNodeLogs]);

  const stats = useMemo(() => {
    const onlineNodes = nodes.filter((n) => n.online).length;
    const totalBots = nodes.reduce((sum, n) => sum + n.bots.length, 0);
    const runningBots = nodes.reduce(
      (sum, n) => sum + n.bots.filter((b) => b.runtime.status === "running").length,
      0,
    );
    return { onlineNodes, totalNodes: nodes.length, totalBots, runningBots };
  }, [nodes]);

  const activeChatContext = useMemo(() => {
    if (!activeRemoteBot) return null;
    const node = nodes.find((n) => n.id === activeRemoteBot.nodeId);
    if (!node) return null;
    const botView = node.bots.find((b) => b.bot.id === activeRemoteBot.botId);
    if (!botView) return null;
    return { node, botView };
  }, [activeRemoteBot, nodes]);

  const activeChangesContext = useMemo(() => {
    if (!changesModalTarget) return null;
    const node = nodes.find((n) => n.id === changesModalTarget.nodeId);
    if (!node) return null;
    const botView = node.bots.find((b) => b.bot.id === changesModalTarget.botId);
    if (!botView) return null;
    return { node, botView };
  }, [changesModalTarget, nodes]);

  const filteredLogs = useMemo(() => {
    if (!logsNode) return [];
    const entries = logsByNode[logsNode.id] ?? [];
    const q = logQuery.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((entry) =>
      `${entry.level} ${entry.module} ${entry.botId ?? ""} ${entry.message}`
        .toLowerCase()
        .includes(q),
    );
  }, [logsNode, logsByNode, logQuery]);

  async function handleBotAction(
    nodeId: string,
    botId: string,
    action: () => Promise<unknown>,
  ) {
    const key = `${nodeId}::${botId}`;
    setBusyBotKey(key);
    try {
      await action();
    } finally {
      setBusyBotKey((prev) => (prev === key ? null : prev));
    }
  }

  async function handleSaveRemoteBot(
    input: CreateRemoteBotInput | UpdateRemoteBotInput,
    editingBotId?: string,
  ) {
    if (!botModalState) return;
    if (editingBotId) {
      await updateRemoteBot(botModalState.node.id, editingBotId, input as UpdateRemoteBotInput);
    } else {
      await createRemoteBot(botModalState.node.id, input as CreateRemoteBotInput);
    }
  }

  async function handleConfirmRevoke() {
    if (!revokeTarget || busyConfirm) return;
    setBusyConfirm(true);
    try {
      await revokeNode(revokeTarget.id);
      setRevokeTarget(null);
    } finally {
      setBusyConfirm(false);
    }
  }

  async function handleConfirmDeleteBot() {
    if (!deleteBotTarget || busyConfirm) return;
    setBusyConfirm(true);
    try {
      await deleteRemoteBot(deleteBotTarget.node.id, deleteBotTarget.botView.bot.id);
      setDeleteBotTarget(null);
    } finally {
      setBusyConfirm(false);
    }
  }

  async function handleCopyUpgradeCommand(nodeId: string, command: string) {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(command);
        setCopiedUpgradeNodeId(nodeId);
        window.setTimeout(() => {
          setCopiedUpgradeNodeId((prev) => (prev === nodeId ? null : prev));
        }, 1800);
      }
    } catch {
      // Clipboard API unavailable in non-secure contexts; command text remains directly selectable
    }
  }

  function toggleUpgradeGuide(nodeId: string) {
    setExpandedUpgradeNodeIds((prev) =>
      prev.includes(nodeId) ? prev.filter((id) => id !== nodeId) : [...prev, nodeId],
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-[#FFFFFF] text-[#1D1D1F] tracking-normal">
      {/* 48px Apple Translucent Header */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-4 border-b border-[#E8E8ED] bg-white/95 px-6 backdrop-blur-xl">
        <div className="flex min-w-0 items-baseline gap-2.5">
          <h1 className="text-[15px] font-semibold text-[#1D1D1F]">边缘设备</h1>
          <span className="hidden text-[13px] text-[#6E6E73] sm:inline">
            跨设备多 Bot 联邦总台
          </span>
          <span className="num rounded-full bg-[#F5F5F7] px-2.5 py-0.5 text-[11px] font-medium text-[#6E6E73]">
            在线 {stats.onlineNodes}/{stats.totalNodes} · 运行 Bot {stats.runningBots}/{stats.totalBots}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            title="执行中心系统 8 项健康体检与安全修复"
            onClick={() => setDoctorModalOpen(true)}
            className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[#F5F5F7] px-3 text-xs font-medium text-[#424245] transition-colors hover:bg-[#E8E8ED] hover:text-[#1D1D1F]"
          >
            <ShieldCheck className="size-3.5 text-[#0071E3]" />
            <span>系统体检</span>
          </button>
          <button
            type="button"
            title="刷新边缘设备列表"
            onClick={() => void refreshNodes()}
            className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[#F5F5F7] px-3 text-xs font-medium text-[#424245] transition-colors hover:bg-[#E8E8ED] hover:text-[#1D1D1F]"
          >
            <RefreshCw className={`size-3.5 ${loadingNodes ? "animate-spin" : ""}`} />
            <span>刷新</span>
          </button>
          <button
            type="button"
            disabled={hubLocked}
            title={hubLocked ? "Hub 已锁定，暂不可配对新设备" : "生成一次性令牌配对边缘设备"}
            onClick={() => setPairModalOpen(true)}
            className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[#0071E3] px-3.5 text-xs font-medium text-white transition-colors hover:bg-[#0077ED] disabled:opacity-45"
          >
            <Plus className="size-3.5" />
            <span>配对新设备</span>
          </button>
        </div>
      </header>

      {/* Inline error banner */}
      {lastError && (
        <div className="flex items-center justify-between gap-3 border-b border-[#EBEBF0] bg-[#FFF1F0] px-6 py-2 text-xs text-[#D70015]">
          <span className="truncate">{lastError}</span>
          <button
            type="button"
            aria-label="忽略提示"
            onClick={clearError}
            className="p-0.5 text-[#D70015] hover:opacity-75"
          >
            <X className="size-3.5" />
          </button>
        </div>
      )}

      {/* Main Content + Contextual Remote Chat Split */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="min-w-0 flex-1 overflow-y-auto px-6 py-5">
          {nodes.length === 0 ? (
            <div className="mx-auto flex max-w-md flex-col items-center justify-center py-20 text-center">
              <div className="mb-3 grid size-12 place-items-center rounded-2xl bg-[#F5F5F7] text-[#6E6E73]">
                <Server className="size-6" />
              </div>
              <div className="text-[15px] font-semibold text-[#1D1D1F]">
                尚未配对边缘设备
              </div>
              <p className="mt-1.5 text-xs leading-relaxed text-[#6E6E73]">
                在任意 Mac、Linux 服务器或 Docker 容器运行 `hub-node` 并通过纯出站 WebSocket 接入后，即可在此统一管理该设备上的多个自治 Bot。
              </p>
              <button
                type="button"
                disabled={hubLocked}
                onClick={() => setPairModalOpen(true)}
                className="mt-4 inline-flex h-9 items-center gap-1.5 rounded-full bg-[#0071E3] px-4 text-xs font-medium text-white transition-colors hover:bg-[#0077ED] disabled:opacity-45"
              >
                <Plus className="size-3.5" />
                <span>配对第一台边缘设备</span>
              </button>
            </div>
          ) : (
            <div className="mx-auto max-w-4xl space-y-4">
              {nodes.map((node) => {
                const isNodeChatActive = activeChatContext?.node.id === node.id;
                const availableFrameworks = (node.detectedFrameworks ?? []).filter(
                  (f) => f.available && f.id !== "custom",
                );
                const isVersionOutdated = node.versionOutdated === true;
                const upgradeGuide = isVersionOutdated
                  ? buildEdgeNodeUpgradeGuide(node, expectedEdgeVersion)
                  : null;
                const upgradeExpanded =
                  isVersionOutdated && expandedUpgradeNodeIds.includes(node.id);

                return (
                  <article
                    key={node.id}
                    className={`rounded-[16px] bg-[#F5F5F7] p-4 transition-all ${
                      isNodeChatActive ? "ring-1 ring-[#0071E3]/40" : ""
                    }`}
                  >
                    {/* Node Card Header */}
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Server className="size-4 shrink-0 text-[#424245]" />
                          <h2 className="truncate text-[14.5px] font-semibold text-[#1D1D1F]">
                            {node.name}
                          </h2>
                          <span
                            className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                              node.online
                                ? "bg-[#EEF5FE] text-[#0066CC]"
                                : "bg-[#E8E8ED] text-[#6E6E73]"
                            }`}
                          >
                            {node.online ? "在线" : "离线"}
                          </span>
                          {isVersionOutdated && upgradeGuide && (
                            <button
                              type="button"
                              aria-expanded={upgradeExpanded}
                              title="点击展开边缘程序升级指引"
                              onClick={() => toggleUpgradeGuide(node.id)}
                              className="inline-flex items-center gap-1 rounded-full bg-[#FFF4E5] px-2.5 py-0.5 text-[11px] font-medium text-[#B64400] transition-colors hover:bg-[#FDE8CA]"
                            >
                              <AlertTriangle className="size-3 shrink-0" />
                              <span>版本落后</span>
                              <span className="num font-mono text-[10.5px] opacity-85">
                                {upgradeGuide.versionDelta}
                              </span>
                            </button>
                          )}
                          {node.gitEngine && (
                            <span
                              title={
                                node.gitEngine.mode === "system"
                                  ? `系统 Git${node.gitEngine.version ? ` (${node.gitEngine.version})` : ""}`
                                  : "内置纯 Go Git 引擎 (go-git)"
                              }
                              className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-0.5 text-[10.5px] font-medium text-[#424245]"
                            >
                              <GitBranch className="size-2.5 text-[#6E6E73]" />
                              <span>
                                Git: {node.gitEngine.mode === "system" ? "系统" : "内置"}
                              </span>
                            </span>
                          )}
                          {node.label && node.label !== node.name && (
                            <span className="text-xs text-[#6E6E73]">({node.label})</span>
                          )}
                        </div>

                        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-[#6E6E73]">
                          {node.hostname && <span className="font-mono">{node.hostname}</span>}
                          {(node.os || node.arch) && (
                            <span className="inline-flex items-center gap-1 font-mono">
                              <Cpu className="size-3 text-[#86868B]" />
                              <span>
                                {[node.os, node.arch].filter(Boolean).join("/")}
                              </span>
                            </span>
                          )}
                          {node.version && (
                            <span className="num font-mono text-[#86868B]">v{node.version}</span>
                          )}
                          <span className="font-mono text-[#86868B]">{node.tokenPreview}</span>
                          <span className="num text-[#86868B]">
                            {node.online
                              ? `接入于 ${formatShortTime(node.connectedAt)}`
                              : `最后在线 ${formatShortTime(node.lastSeenAt)}`}
                          </span>
                        </div>

                        {availableFrameworks.length > 0 && (
                          <div className="mt-2 flex flex-wrap items-center gap-1.5">
                            {availableFrameworks.map((fw) => (
                              <span
                                key={fw.id}
                                className="rounded-full bg-white px-2 py-0.5 text-[10.5px] text-[#424245]"
                              >
                                {fw.label}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>

                      {/* Node Actions */}
                      <div className="flex shrink-0 items-center gap-1.5">
                        {node.online && (
                          <>
                            <button
                              type="button"
                              disabled={hubLocked}
                              onClick={() => setBotModalState({ node, editingBot: null })}
                              className="inline-flex h-7 items-center gap-1 rounded-full bg-[#0071E3] px-3 text-[11.5px] font-medium text-white transition-colors hover:bg-[#0077ED] disabled:opacity-45"
                            >
                              <Plus className="size-3" />
                              <span>新建 Bot</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setLogLevelFilter(LOG_LEVEL_ALL);
                                setLogBotFilter(LOG_BOT_ALL);
                                setLogQuery("");
                                setLogsNode(node);
                              }}
                              className="inline-flex h-7 items-center gap-1 rounded-full bg-white px-2.5 text-[11.5px] font-medium text-[#424245] shadow-[var(--sh-card)] transition-colors hover:text-[#1D1D1F]"
                            >
                              <FileText className="size-3 text-[#6E6E73]" />
                              <span>日志</span>
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          disabled={hubLocked}
                          title="吊销配对令牌并断开设备"
                          onClick={() => setRevokeTarget(node)}
                          className="inline-flex h-7 items-center gap-1 rounded-full bg-white px-2.5 text-[11.5px] font-medium text-[#6E6E73] shadow-[var(--sh-card)] transition-colors hover:text-[#D70015] disabled:opacity-45"
                        >
                          <Unlink className="size-3" />
                          <span>吊销</span>
                        </button>
                      </div>
                    </div>

                    {/* Expandable Edge Binary Upgrade Guide (HUB-35) */}
                    {upgradeExpanded && upgradeGuide && (
                      <div className="mt-3 rounded-[12px] border border-[#F2DFC2] bg-[#FFFFFF] p-3.5 shadow-[var(--sh-card)]">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="text-xs font-semibold text-[#1D1D1F]">
                            边缘节点升级指引（{upgradeGuide.binaryName}）
                          </div>
                          <button
                            type="button"
                            onClick={() =>
                              void handleCopyUpgradeCommand(node.id, upgradeGuide.command)
                            }
                            className="inline-flex h-6 items-center gap-1 rounded-full bg-[#F5F5F7] px-2.5 text-[11px] font-medium text-[#424245] transition-colors hover:bg-[#E8E8ED] hover:text-[#1D1D1F]"
                          >
                            {copiedUpgradeNodeId === node.id ? (
                              <>
                                <Check className="size-3 text-[#0066CC]" />
                                <span className="text-[#0066CC]">已复制命令</span>
                              </>
                            ) : (
                              <>
                                <Copy className="size-3" />
                                <span>复制建议命令</span>
                              </>
                            )}
                          </button>
                        </div>
                        <p className="mt-1 text-[11.5px] leading-relaxed text-[#6E6E73]">
                          {upgradeGuide.stepsSummary}
                        </p>
                        <pre className="mt-2 overflow-x-auto rounded-[10px] bg-[#F5F5F7] p-2.5 font-mono text-[11px] leading-relaxed text-[#1D1D1F]">
                          {upgradeGuide.command}
                        </pre>
                      </div>
                    )}

                    {/* Remote Bots List (White Cards on #F5F5F7 Surface) */}
                    <div className="mt-3.5 space-y-2">
                      {node.bots.length === 0 ? (
                        <div className="rounded-[12px] bg-white/80 px-3.5 py-3 text-xs text-[#86868B]">
                          {node.online
                            ? "该设备尚未创建远程 Bot，点击右上角「新建 Bot」立即部署。"
                            : "设备离线，暂无已上报的 Bot 快照。"}
                        </div>
                      ) : (
                        node.bots.map((botView) => {
                          const { bot, runtime } = botView;
                          const adopted: EdgeNodeAdoptedBinding | undefined = (
                            node.adoptedBindings ?? []
                          ).find((b) => b.remoteBotId === bot.id);
                          const statusMeta = formatBotStatusLabel(runtime.status);
                          const isSelectedChat =
                            !adopted &&
                            activeChatContext?.node.id === node.id &&
                            activeChatContext?.botView.bot.id === bot.id;
                          const isBusy = busyBotKey === `${node.id}::${bot.id}`;
                          const isRunning = runtime.status === "running" || runtime.status === "starting";

                          return (
                            <div
                              key={bot.id}
                              className={`flex flex-wrap items-center justify-between gap-3 rounded-[12px] bg-[#FFFFFF] px-3.5 py-2.5 shadow-[var(--sh-card)] transition-all ${
                                isSelectedChat ? "ring-1 ring-[#0071E3]" : ""
                              }`}
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="truncate text-[13px] font-semibold text-[#1D1D1F]">
                                    {adopted ? adopted.name : bot.name}
                                  </span>
                                  {adopted && (
                                    <span className="inline-flex items-center gap-1 rounded-full bg-[#EEF5FE] px-2 py-0.5 text-[10.5px] font-medium text-[#0066CC]">
                                      <UserCheck className="size-2.5" />
                                      <span>
                                        已入编 · {adopted.roleTitle || formatTierShortLabel(adopted.tier)}
                                      </span>
                                    </span>
                                  )}
                                  <span
                                    className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${statusMeta.className}`}
                                  >
                                    {runtime.status === "error" && (
                                      <span className="size-1.5 rounded-full bg-[#D70015]" />
                                    )}
                                    <span>{statusMeta.label}</span>
                                  </span>
                                  <span className="rounded-full bg-[#F5F5F7] px-2 py-0.5 font-mono text-[10.5px] text-[#6E6E73]">
                                    {bot.framework}
                                  </span>
                                  {runtime.gitBranch && (
                                    <span className="inline-flex items-center gap-1 rounded-full bg-[#F5F5F7] px-2 py-0.5 font-mono text-[10.5px] text-[#6E6E73]">
                                      <GitBranch className="size-2.5" />
                                      <span>{runtime.gitBranch}</span>
                                      {runtime.gitDirtyCount ? (
                                        <span className="num font-sans font-medium text-[#B64400]">
                                          +{runtime.gitDirtyCount}
                                        </span>
                                      ) : null}
                                    </span>
                                  )}
                                  {runtime.activeTurns > 0 && (
                                    <span className="inline-flex items-center gap-1 rounded-full bg-[#0071E3]/10 px-2 py-0.5 text-[10.5px] font-medium text-[#0071E3]">
                                      <span className="size-1.5 rounded-full bg-[#0071E3] animate-pulse" />
                                      执行中
                                    </span>
                                  )}
                                  {runtime.pid ? (
                                    <span className="num font-mono text-[10.5px] text-[#86868B]">
                                      PID {runtime.pid}
                                    </span>
                                  ) : null}
                                </div>

                                <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-[#6E6E73]">
                                  <span className="inline-flex items-center gap-1 font-mono truncate max-w-[360px]">
                                    <Folder className="size-3 shrink-0 text-[#86868B]" />
                                    <span className="truncate">{bot.workingDir}</span>
                                  </span>
                                  {bot.description && (
                                    <span className="truncate text-[#86868B]">· {bot.description}</span>
                                  )}
                                </div>

                                {runtime.lastError && (
                                  <div className="mt-1 text-[11px] text-[#D70015] break-all">
                                    {runtime.lastError}
                                  </div>
                                )}
                              </div>

                              {/* Bot Row Controls */}
                              <div className="flex shrink-0 items-center gap-1">
                                {adopted ? (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      closeRemoteBotChat();
                                      onOpenEmployeeChat?.(
                                        adopted.centerBotId,
                                        adopted.workspaceId,
                                      );
                                    }}
                                    className="inline-flex h-7 items-center gap-1 rounded-full bg-[#0071E3] px-3 text-[11.5px] font-medium text-white transition-colors hover:bg-[#0077ED]"
                                  >
                                    <MessageSquare className="size-3" />
                                    <span>打开员工对话</span>
                                  </button>
                                ) : (
                                  <>
                                    <button
                                      type="button"
                                      disabled={hubLocked || !node.online}
                                      title={
                                        !node.online
                                          ? "设备离线，无法纳编"
                                          : "一键纳编为项目正式员工，融入主工作台与蜂群协作"
                                      }
                                      onClick={() => setAdoptTarget({ node, botView })}
                                      className="inline-flex h-7 items-center gap-1 rounded-full bg-[#0071E3] px-3 text-[11.5px] font-medium text-white transition-colors hover:bg-[#0077ED] disabled:opacity-45"
                                    >
                                      <UserPlus className="size-3" />
                                      <span>纳编为员工</span>
                                    </button>
                                    <button
                                      type="button"
                                      title="临时原始调试对话（未入编）"
                                      onClick={() => openRemoteBotChat(node.id, bot.id)}
                                      className={`inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium transition-colors ${
                                        isSelectedChat
                                          ? "bg-[#1D1D1F] text-white"
                                          : "bg-[#F5F5F7] text-[#424245] hover:bg-[#E8E8ED]"
                                      }`}
                                    >
                                      <MessageSquare className="size-3" />
                                      <span>调试</span>
                                    </button>
                                  </>
                                )}

                                {node.online && (
                                  <button
                                    type="button"
                                    title="查看远程变更与推送内部 Git 分支"
                                    onClick={() =>
                                      setChangesModalTarget({ nodeId: node.id, botId: bot.id })
                                    }
                                    className="inline-flex h-7 items-center gap-1 rounded-full bg-[#F5F5F7] px-2.5 text-[11.5px] font-medium text-[#424245] transition-colors hover:bg-[#E8E8ED] hover:text-[#1D1D1F]"
                                  >
                                    <FileDiff className="size-3 text-[#6E6E73]" />
                                    <span>变更</span>
                                  </button>
                                )}

                                {node.online && (
                                  <>
                                    {isRunning ? (
                                      <button
                                        type="button"
                                        disabled={hubLocked || isBusy}
                                        title="停止远程 Bot"
                                        aria-label={`停止 ${bot.name}`}
                                        onClick={() =>
                                          void handleBotAction(node.id, bot.id, () =>
                                            stopRemoteBot(node.id, bot.id),
                                          )
                                        }
                                        className="grid size-7 place-items-center rounded-full bg-[#F5F5F7] text-[#424245] transition-colors hover:bg-[#E8E8ED] hover:text-[#1D1D1F] disabled:opacity-45"
                                      >
                                        <Square className="size-3" />
                                      </button>
                                    ) : (
                                      <button
                                        type="button"
                                        disabled={hubLocked || isBusy}
                                        title="启动远程 Bot"
                                        aria-label={`启动 ${bot.name}`}
                                        onClick={() =>
                                          void handleBotAction(node.id, bot.id, () =>
                                            startRemoteBot(node.id, bot.id),
                                          )
                                        }
                                        className="grid size-7 place-items-center rounded-full bg-[#F5F5F7] text-[#0066CC] transition-colors hover:bg-[#EEF5FE] disabled:opacity-45"
                                      >
                                        <Play className="size-3" />
                                      </button>
                                    )}

                                    <button
                                      type="button"
                                      disabled={hubLocked || isBusy}
                                      title="重启远程 Bot"
                                      aria-label={`重启 ${bot.name}`}
                                      onClick={() =>
                                        void handleBotAction(node.id, bot.id, () =>
                                          restartRemoteBot(node.id, bot.id),
                                        )
                                      }
                                      className="grid size-7 place-items-center rounded-full bg-[#F5F5F7] text-[#424245] transition-colors hover:bg-[#E8E8ED] hover:text-[#1D1D1F] disabled:opacity-45"
                                    >
                                      <RotateCw className={`size-3 ${isBusy ? "animate-spin" : ""}`} />
                                    </button>

                                    <button
                                      type="button"
                                      disabled={hubLocked}
                                      title="编辑远程 Bot"
                                      aria-label={`编辑 ${bot.name}`}
                                      onClick={() => setBotModalState({ node, editingBot: botView })}
                                      className="grid size-7 place-items-center rounded-full bg-[#F5F5F7] text-[#424245] transition-colors hover:bg-[#E8E8ED] hover:text-[#1D1D1F] disabled:opacity-45"
                                    >
                                      <Pencil className="size-3" />
                                    </button>

                                    <button
                                      type="button"
                                      disabled={hubLocked}
                                      title="删除远程 Bot"
                                      aria-label={`删除 ${bot.name}`}
                                      onClick={() => setDeleteBotTarget({ node, botView })}
                                      className="grid size-7 place-items-center rounded-full bg-[#F5F5F7] text-[#6E6E73] transition-colors hover:bg-[#FFF1F0] hover:text-[#D70015] disabled:opacity-45"
                                    >
                                      <Trash2 className="size-3" />
                                    </button>
                                  </>
                                )}
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>

        {/* Contextual Remote Streaming Chat Panel */}
        {activeChatContext && (
          <RemoteBotChatPanel
            node={activeChatContext.node}
            botView={activeChatContext.botView}
            hubLocked={hubLocked}
            onClose={closeRemoteBotChat}
          />
        )}
      </div>

      {/* Pair New Edge Node Wizard Modal */}
      <PairNodeModal
        open={pairModalOpen}
        onClose={() => setPairModalOpen(false)}
        onPair={pairNode}
      />

      {/* Create / Edit Remote Bot Modal */}
      <RemoteBotModal
        open={Boolean(botModalState)}
        node={botModalState?.node ?? null}
        initialBot={botModalState?.editingBot ?? null}
        onClose={() => setBotModalState(null)}
        onSave={handleSaveRemoteBot}
      />

      {/* Lazy-Loaded Cross-Device Read-Only Code Changes Review Modal (HUB-26) */}
      {activeChangesContext && (
        <Suspense fallback={null}>
          <RemoteChangesModal
            open
            workspaceId={activeWorkspaceId}
            node={activeChangesContext.node}
            botView={activeChangesContext.botView}
            hubLocked={hubLocked}
            onClose={() => setChangesModalTarget(null)}
            onFollowUpInChat={(nodeId, botId, filePath) => {
              const adopted = (activeChangesContext.node.adoptedBindings ?? []).find(
                (b) => b.remoteBotId === botId,
              );
              if (adopted && onOpenEmployeeChat) {
                onOpenEmployeeChat(adopted.centerBotId, adopted.workspaceId);
                return;
              }
              openRemoteBotChatWithDraft(
                nodeId,
                botId,
                `请说明 \`${filePath}\` 的变更原因与影响范围：`,
              );
            }}
          />
        </Suspense>
      )}

      {/* One-Click Adopt Orphan Remote Bot as Project Employee Modal (HUB-27) */}
      {adoptTarget && (
        <AdoptRemoteBotModal
          key={`${adoptTarget.node.id}-${adoptTarget.botView.bot.id}`}
          node={adoptTarget.node}
          botView={adoptTarget.botView}
          defaultWorkspaceId={activeWorkspaceId}
          workspaces={workspaces}
          serverViews={serverViews}
          onClose={() => setAdoptTarget(null)}
          onAdopt={async (input) => {
            await adoptRemoteBot(
              adoptTarget.node.id,
              adoptTarget.botView.bot.id,
              input,
            );
          }}
        />
      )}

      {/* Remote Node Logs Modal */}
      <DialogPrimitive.Root
        open={Boolean(logsNode)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setLogsNode(null);
        }}
      >
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/25 backdrop-blur-sm" />
          <DialogPrimitive.Content className="fixed left-1/2 top-1/2 z-50 flex max-h-[82vh] w-[min(780px,94vw)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-[22px] border border-[#E8E8ED] bg-[#FFFFFF] text-[#1D1D1F] tracking-normal shadow-[var(--sh-modal)] outline-none">
            <div className="flex shrink-0 items-center justify-between gap-4 border-b border-[#EBEBF0] px-6 py-4">
              <div>
                <DialogPrimitive.Title className="text-[16px] font-semibold text-[#1D1D1F]">
                  远程节点日志 · {logsNode?.name}
                </DialogPrimitive.Title>
                <DialogPrimitive.Description className="mt-0.5 text-xs text-[#6E6E73]">
                  按需从边缘设备拉取最近 200 条运行日志，不占用常驻公网带宽。
                </DialogPrimitive.Description>
              </div>
              <button
                type="button"
                aria-label="关闭日志弹窗"
                onClick={() => setLogsNode(null)}
                className="p-1 text-[#86868B] transition-colors hover:text-[#1D1D1F]"
              >
                <X className="size-4" />
              </button>
            </div>

            {/* Filter Toolbar */}
            <div className="flex flex-wrap items-center gap-2 border-b border-[#EBEBF0] bg-[#F5F5F7]/60 px-6 py-2.5">
              <Select value={logLevelFilter} onValueChange={setLogLevelFilter}>
                <SelectTrigger aria-label="日志级别筛选" className="h-8 w-28 bg-white">
                  <SelectValue placeholder="全部级别" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={LOG_LEVEL_ALL}>全部级别</SelectItem>
                  <SelectItem value="info">info</SelectItem>
                  <SelectItem value="warn">warn</SelectItem>
                  <SelectItem value="error">error</SelectItem>
                  <SelectItem value="debug">debug</SelectItem>
                </SelectContent>
              </Select>

              <Select value={logBotFilter} onValueChange={setLogBotFilter}>
                <SelectTrigger aria-label="按 Bot 筛选日志" className="h-8 w-40 bg-white">
                  <SelectValue placeholder="全部 Bot" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={LOG_BOT_ALL}>全部 Bot</SelectItem>
                  {(logsNode?.bots ?? []).map((b) => (
                    <SelectItem key={b.bot.id} value={b.bot.id}>
                      {b.bot.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>

              <input
                value={logQuery}
                onChange={(e) => setLogQuery(e.target.value)}
                placeholder="关键词过滤…"
                className="h-8 min-w-[160px] flex-1 rounded-lg bg-white px-3 text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:ring-1 focus:ring-[#0071E3]"
              />

              <button
                type="button"
                onClick={() => {
                  if (!logsNode) return;
                  void fetchNodeLogs(logsNode.id, {
                    limit: 200,
                    level:
                      logLevelFilter === LOG_LEVEL_ALL
                        ? undefined
                        : (logLevelFilter as NodeLogLevel),
                    botId: logBotFilter === LOG_BOT_ALL ? undefined : logBotFilter,
                  });
                }}
                className="inline-flex h-8 items-center gap-1 rounded-full bg-white px-3 text-xs font-medium text-[#424245] shadow-[var(--sh-card)] hover:text-[#1D1D1F]"
              >
                <RefreshCw
                  className={`size-3.5 ${
                    logsNode && loadingLogsByNode[logsNode.id] ? "animate-spin" : ""
                  }`}
                />
                <span>刷新</span>
              </button>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto bg-[#F5F5F7] px-5 py-3 font-mono text-[11.5px]">
              {logsNode && loadingLogsByNode[logsNode.id] && filteredLogs.length === 0 ? (
                <div className="py-10 text-center font-sans text-xs text-[#86868B]">
                  正在拉取远程日志…
                </div>
              ) : filteredLogs.length === 0 ? (
                <div className="py-10 text-center font-sans text-xs text-[#86868B]">
                  暂无匹配日志记录。
                </div>
              ) : (
                <div className="space-y-1">
                  {filteredLogs.map((entry) => (
                    <div
                      key={entry.id}
                      className="flex items-start gap-2 rounded-lg bg-white px-2.5 py-1.5 leading-relaxed"
                    >
                      <span className="num shrink-0 text-[#86868B]">
                        {formatShortTime(entry.ts)}
                      </span>
                      <span
                        className={`w-11 shrink-0 uppercase font-semibold ${
                          entry.level === "error"
                            ? "text-[#D70015]"
                            : entry.level === "warn"
                              ? "text-[#B64400]"
                              : entry.level === "debug"
                                ? "text-[#86868B]"
                                : "text-[#0066CC]"
                        }`}
                      >
                        {entry.level}
                      </span>
                      <span className="shrink-0 text-[#6E6E73]">[{entry.module}]</span>
                      <span className="min-w-0 flex-1 break-all text-[#1D1D1F]">
                        {entry.message}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>

      {/* Revoke Node Confirmation Dialog */}
      <DialogPrimitive.Root
        open={Boolean(revokeTarget)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setRevokeTarget(null);
        }}
      >
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/25 backdrop-blur-sm" />
          <DialogPrimitive.Content className="fixed left-1/2 top-1/2 z-50 w-[min(420px,92vw)] -translate-x-1/2 -translate-y-1/2 rounded-[22px] border border-[#E8E8ED] bg-[#FFFFFF] p-6 text-[#1D1D1F] tracking-normal shadow-[var(--sh-modal)] outline-none">
            <div className="flex items-start justify-between gap-3">
              <DialogPrimitive.Title className="text-[16px] font-semibold text-[#1D1D1F]">
                确认吊销「{revokeTarget?.name}」？
              </DialogPrimitive.Title>
              <button
                type="button"
                aria-label="关闭确认弹窗"
                onClick={() => setRevokeTarget(null)}
                className="p-0.5 text-[#86868B] hover:text-[#1D1D1F]"
              >
                <X className="size-4" />
              </button>
            </div>
            <DialogPrimitive.Description className="mt-2 text-xs leading-relaxed text-[#6E6E73]">
              吊销后中心 Hub 将立即删除该设备的配对令牌并断开在线连接，设备上的本地 Bot 数据不会被删除。
            </DialogPrimitive.Description>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRevokeTarget(null)}
                className="h-9 rounded-full bg-[#E8E8ED] px-4 text-xs font-medium text-[#1D1D1F] hover:bg-[#DCDCE2]"
              >
                取消
              </button>
              <button
                type="button"
                disabled={busyConfirm}
                onClick={() => void handleConfirmRevoke()}
                className="h-9 rounded-full bg-[#D70015] px-4 text-xs font-medium text-white hover:bg-[#B80012] disabled:opacity-50"
              >
                {busyConfirm ? "吊销中…" : "确认吊销"}
              </button>
            </div>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>

      {/* Delete Remote Bot Confirmation Dialog */}
      <DialogPrimitive.Root
        open={Boolean(deleteBotTarget)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setDeleteBotTarget(null);
        }}
      >
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/25 backdrop-blur-sm" />
          <DialogPrimitive.Content className="fixed left-1/2 top-1/2 z-50 w-[min(420px,92vw)] -translate-x-1/2 -translate-y-1/2 rounded-[22px] border border-[#E8E8ED] bg-[#FFFFFF] p-6 text-[#1D1D1F] tracking-normal shadow-[var(--sh-modal)] outline-none">
            <div className="flex items-start justify-between gap-3">
              <DialogPrimitive.Title className="text-[16px] font-semibold text-[#1D1D1F]">
                删除远程 Bot「{deleteBotTarget?.botView.bot.name}」？
              </DialogPrimitive.Title>
              <button
                type="button"
                aria-label="关闭确认弹窗"
                onClick={() => setDeleteBotTarget(null)}
                className="p-0.5 text-[#86868B] hover:text-[#1D1D1F]"
              >
                <X className="size-4" />
              </button>
            </div>
            <DialogPrimitive.Description className="mt-2 text-xs leading-relaxed text-[#6E6E73]">
              将优雅终止目标设备「{deleteBotTarget?.node.name}」上的该 Bot 进程并移除其状态目录，此操作不可恢复。
            </DialogPrimitive.Description>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleteBotTarget(null)}
                className="h-9 rounded-full bg-[#E8E8ED] px-4 text-xs font-medium text-[#1D1D1F] hover:bg-[#DCDCE2]"
              >
                取消
              </button>
              <button
                type="button"
                disabled={busyConfirm}
                onClick={() => void handleConfirmDeleteBot()}
                className="h-9 rounded-full bg-[#D70015] px-4 text-xs font-medium text-white hover:bg-[#B80012] disabled:opacity-50"
              >
                {busyConfirm ? "删除中…" : "确认删除"}
              </button>
            </div>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
      {/* Center System Doctor Modal (Lazy-loaded, HUB-35) */}
      {doctorModalOpen && (
        <Suspense fallback={null}>
          <SystemDoctorModal
            open={doctorModalOpen}
            hubLocked={hubLocked}
            onClose={() => setDoctorModalOpen(false)}
            onFixed={() => void refreshNodes()}
          />
        </Suspense>
      )}
    </div>
  );
}
