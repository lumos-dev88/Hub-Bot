import { useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Hash,
  Inbox,
  LayoutList,
  MoreHorizontal,
  Plug,
  Plus,
  Search,
  Server,
  Sun,
  X,
} from "lucide-react";
import { Avatar } from "@/icons";
import type { DesktopSidebarCounts, DesktopView } from "@/features/desktop/useDesktopStore";
import {
  buildOrgSidebarTree,
  getFrameworkMeta,
  type BotConfig,
  type WorkspaceRecord,
  type WorkspaceSummary,
} from "./catalog";
import { getChannelIcon } from "./channelIcons";
import type { BotStreamViewState } from "./useBotsStore";
import { WorkspaceSwitcher } from "./WorkspaceSwitcher";

interface Props {
  workspaces: WorkspaceSummary[];
  selectedWorkspaceId: string;
  bots: BotConfig[];
  selectedBotId: string | null;
  activeView: DesktopView;
  desktopCounts: DesktopSidebarCounts;
  streamStateByBot?: Record<string, BotStreamViewState>;
  pendingActionsByBot?: Record<string, number>;
  hubVersion: string;
  hubLocked?: boolean;
  onSelectWorkspace: (workspaceId: string) => void;
  onOpenCreateWorkspace: () => void;
  onOpenEditWorkspace: (workspace: WorkspaceRecord) => void;
  onDeleteWorkspace: (workspace: WorkspaceRecord) => void;
  onSelectView: (view: DesktopView) => void;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onOpenContextMenu: (bot: BotConfig, x: number, y: number) => void;
  onOpenCommandPalette?: () => void;
}

export function BotSidebar({
  workspaces,
  selectedWorkspaceId,
  bots,
  selectedBotId,
  activeView,
  desktopCounts,
  streamStateByBot = {},
  pendingActionsByBot = {},
  hubVersion,
  hubLocked = false,
  onSelectWorkspace,
  onOpenCreateWorkspace,
  onOpenEditWorkspace,
  onDeleteWorkspace,
  onSelectView,
  onSelect,
  onCreate,
  onOpenContextMenu,
  onOpenCommandPalette,
}: Props) {
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [collapsedLeads, setCollapsedLeads] = useState<Record<string, boolean>>({});
  const botNameById = useMemo(() => new Map(bots.map((b) => [b.id, b.name])), [bots]);

  const isSearching = query.trim().length > 0;
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q
      ? bots.filter((bot) =>
          `${bot.name} ${bot.roleTitle ?? ""} ${bot.description} ${getFrameworkMeta(bot.framework).name}`
            .toLowerCase()
            .includes(q),
        )
      : bots;
  }, [bots, query]);

  const tree = useMemo(() => buildOrgSidebarTree(filtered), [filtered]);

  function toggleLeadCollapse(leadId: string) {
    setCollapsedLeads((prev) => ({ ...prev, [leadId]: !prev[leadId] }));
  }

  const l0NavItems: Array<{
    id: Exclude<DesktopView, "chat">;
    label: string;
    count: number;
    icon: typeof Inbox;
  }> = [
    { id: "actions", label: "待我处理", count: desktopCounts.unreadActionCount, icon: Inbox },
    { id: "my-day", label: "我的一天", count: desktopCounts.openTodoCount, icon: Sun },
    { id: "tables", label: "项目规划", count: desktopCounts.activeTableRowCount, icon: LayoutList },
    { id: "group", label: "项目群聊", count: desktopCounts.groupUnreadCount, icon: Hash },
    { id: "nodes", label: "边缘设备", count: desktopCounts.onlineNodeCount, icon: Server },
    { id: "mcp", label: "MCP 网关", count: desktopCounts.enabledMcpCount, icon: Plug },
  ];

  function renderAgentNode(
    bot: BotConfig,
    opts?: {
      compact?: boolean;
      memberCount?: number;
      collapsible?: boolean;
      collapsed?: boolean;
      onToggleCollapse?: () => void;
    },
  ) {
    const selected = activeView === "chat" && bot.id === selectedBotId;
    const liveStream = streamStateByBot[bot.id];
    const isRunningTurn = Boolean(liveStream?.isStreaming);
    const runningTool = liveStream?.tools.findLast((t) => t.status === "running");
    const pendingActionCount = pendingActionsByBot[bot.id] ?? 0;
    const queuedCount = bot.queuedCount ?? 0;
    const isError = bot.status === "error";
    const isPaused = bot.status === "paused";
    const isEdgeBot = Boolean(bot.edgeHost || bot.executionHost?.kind === "edge");
    const edgeNodeName =
      bot.edgeHost?.nodeName ||
      (bot.executionHost?.kind === "edge"
        ? bot.executionHost.nodeLabel || "边缘设备"
        : "");
    const isEdgeOffline = Boolean(isEdgeBot && bot.edgeHost && !bot.edgeHost.online);
    const managerName = bot.reportsTo ? botNameById.get(bot.reportsTo) : undefined;
    const defaultRole =
      bot.tier === "leader" ? "全局统筹" : bot.tier === "lead" ? "部门负责人" : "专职员工";

    const liveActivityLine = isRunningTurn
      ? liveStream?.stopping
        ? "正在停止…"
        : runningTool
          ? `调用 ${runningTool.name}`
          : liveStream?.reasoning && !liveStream?.text
            ? "思考中…"
            : liveStream?.text
              ? "输出回复中…"
              : liveStream?.statusLabel || "等待响应…"
      : null;

    const subtitleParts: string[] = [];
    if (opts?.memberCount !== undefined && opts.memberCount > 0) {
      subtitleParts.push(`带队 ${opts.memberCount}`);
    }
    if (bot.roleTitle) {
      subtitleParts.push(bot.roleTitle);
    } else if (bot.description?.trim()) {
      subtitleParts.push(bot.description.trim());
    } else {
      subtitleParts.push(defaultRole);
    }
    if (bot.tier === "worker" && !opts?.compact && managerName) {
      subtitleParts.push(managerName);
    }

    return (
      <div
        key={bot.id}
        role="button"
        tabIndex={0}
        onClick={() => onSelect(bot.id)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onSelect(bot.id);
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          onOpenContextMenu(bot, e.clientX, e.clientY);
        }}
        className={`group relative flex w-full cursor-pointer items-center gap-3 rounded-xl px-3 ${
          opts?.compact ? "py-1.5" : "py-2"
        } text-left transition-all ${
          selected
            ? "bg-white text-[#1D1D1F] shadow-[var(--sh-card)]"
            : "text-[#1D1D1F] hover:bg-black/[.04]"
        }`}
      >
        {opts?.collapsible && (
          <button
            type="button"
            aria-label={opts.collapsed ? `展开 ${bot.name} 部门` : `折叠 ${bot.name} 部门`}
            onClick={(e) => {
              e.stopPropagation();
              opts.onToggleCollapse?.();
            }}
            className="-ml-1.5 grid size-5 shrink-0 place-items-center rounded-md text-[#86868B] transition-colors hover:bg-black/[.06] hover:text-[#1D1D1F]"
          >
            {opts.collapsed ? (
              <ChevronRight className="size-3.5" />
            ) : (
              <ChevronDown className="size-3.5" />
            )}
          </button>
        )}

        <div className="relative shrink-0">
          <Avatar
            ai={{ seed: bot.avatarSeed, shape: bot.avatarShape, name: bot.name }}
            size={opts?.compact ? 24 : 28}
          />
          {/* Zero green dots for healthy bots; red dot ONLY on error */}
          {isError && (
            <span
              title={bot.lastError || "启动异常"}
              className="absolute -right-0.5 -top-0.5 size-2 rounded-full bg-[#D70015] ring-2 ring-[#F5F5F7]"
            />
          )}
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span
              className={`truncate font-medium leading-snug ${
                opts?.compact ? "text-[12.5px]" : "text-[13px]"
              } ${isPaused ? "text-[#86868B]" : "text-[#1D1D1F]"}`}
            >
              {bot.name}
            </span>

            {/* Active turn breathing light-blue capsule */}
            {isRunningTurn && (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[#0071E3]/10 px-1.5 py-0.5 text-[10px] font-medium text-[#0071E3]">
                <span className="size-1.5 rounded-full bg-[#0071E3] animate-pulse" />
                运行中
              </span>
            )}

            {pendingActionCount > 0 && (
              <span
                title={`${pendingActionCount} 项待你处理`}
                className="num shrink-0 rounded-full bg-[#FFF4E5] px-1.5 py-0.5 text-[10px] font-medium text-[#B64400]"
              >
                {pendingActionCount}
              </span>
            )}

            {queuedCount > 0 && (
              <span
                title={`${queuedCount} 条消息排队中`}
                className="num shrink-0 rounded-full bg-[#E8E8ED] px-1.5 py-0.5 text-[10px] font-medium text-[#424245]"
              >
                +{queuedCount}
              </span>
            )}

            {isPaused && !isRunningTurn && (
              <span className="shrink-0 text-[10px] text-[#86868B]">暂停</span>
            )}

            {isEdgeBot && (
              <span
                title={
                  isEdgeOffline
                    ? `边缘设备「${edgeNodeName}」当前离线，消息与派单将排队等待重连`
                    : `运行于边缘设备「${edgeNodeName}」`
                }
                className={`inline-flex max-w-[82px] shrink-0 items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                  isEdgeOffline
                    ? "bg-[#E8E8ED] text-[#6E6E73]"
                    : "bg-black/[.05] text-[#6E6E73]"
                }`}
              >
                <Server className="size-2.5 shrink-0" />
                <span className="truncate">{isEdgeOffline ? "离线" : edgeNodeName}</span>
              </span>
            )}
          </div>

          <div className="mt-0.5 flex items-center gap-1.5">
            <span
              className={`truncate text-[11px] leading-tight ${
                liveActivityLine ? "text-[#0066CC]" : "text-[#6E6E73]"
              }`}
            >
              {liveActivityLine ?? subtitleParts.join(" · ")}
            </span>
            {bot.channels.length > 0 && (
              <span className="flex shrink-0 items-center gap-1 text-[#86868B]">
                {bot.channels.slice(0, 3).map((channel) => {
                  const Icon = getChannelIcon(channel);
                  return <Icon key={channel} size={10} />;
                })}
              </span>
            )}
          </div>
        </div>

        <button
          type="button"
          aria-label={`${bot.name} 更多操作`}
          title="编辑 Agent、移至部门或绑定专属渠道（也可直接右键）"
          onClick={(e) => {
            e.stopPropagation();
            const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
            onOpenContextMenu(bot, rect.right + 4, rect.top);
          }}
          className="shrink-0 rounded-lg p-1 text-[#86868B] opacity-0 transition-opacity hover:bg-black/[.06] hover:text-[#1D1D1F] focus:opacity-100 group-hover:opacity-100"
        >
          <MoreHorizontal className="size-3.5" />
        </button>
      </div>
    );
  }

  return (
    <aside className="flex h-full w-[252px] shrink-0 flex-col border-r border-[#E8E8ED] bg-[#F5F5F7] px-3 py-4">
      {/* Compact Brand Bar (x=24px left rail, x=228px right rail) */}
      <div className="flex items-center justify-between px-3 pb-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-[13px] font-semibold text-[#1D1D1F]">Hub-Bot</span>
          <span className="num font-mono text-[10px] text-[#86868B]">v{hubVersion}</span>
          {hubLocked && (
            <span
              title="Hub 已紧急锁定"
              className="rounded-full bg-[#FFF4E5] px-1.5 py-0.5 text-[10px] font-medium text-[#B64400]"
            >
              已锁定
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            title={onOpenCommandPalette ? "快速搜索与跳转 (⌘K)" : "搜索成员"}
            aria-label={onOpenCommandPalette ? "打开命令面板 (⌘K)" : "搜索岗位或成员"}
            onClick={() => {
              if (onOpenCommandPalette) {
                onOpenCommandPalette();
                return;
              }
              setSearchOpen((prev) => {
                if (prev) setQuery("");
                return !prev;
              });
            }}
            className={`grid size-7 place-items-center rounded-full transition-colors ${
              searchOpen || isSearching
                ? "bg-white text-[#1D1D1F] shadow-[var(--sh-card)]"
                : "text-[#6E6E73] hover:bg-black/[.05] hover:text-[#1D1D1F]"
            }`}
          >
            <Search className="size-3.5" />
          </button>
          <button
            type="button"
            title="创建新 Agent"
            aria-label="创建新 Agent"
            onClick={onCreate}
            className="grid size-7 place-items-center rounded-full text-[#6E6E73] transition-colors hover:bg-black/[.05] hover:text-[#1D1D1F]"
          >
            <Plus className="size-4" />
          </button>
        </div>
      </div>

      {/* Optional Inline Search Input */}
      {(searchOpen || isSearching) && (
        <div className="mb-3 px-0.5">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-[#86868B]" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索岗位或成员"
              className="h-8 w-full rounded-full bg-white pl-8 pr-7 text-xs text-[#1D1D1F] placeholder:text-[#86868B] shadow-[var(--sh-card)] outline-none focus:ring-2 focus:ring-[#0071E3]"
            />
            {query && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => setQuery("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-[#86868B] hover:text-[#1D1D1F]"
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Top L0 Views Nav (3 items: 待我处理 / 我的一天 / 项目规划) */}
      <nav aria-label="L0 全局视图" className="space-y-1">
        {l0NavItems.map((item) => {
          const Icon = item.icon;
          const active = activeView === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectView(item.id)}
              className={`flex h-9 w-full items-center justify-between rounded-xl px-3 text-left text-[13px] transition-all ${
                active
                  ? "bg-white font-semibold text-[#1D1D1F] shadow-[var(--sh-card)]"
                  : "font-medium text-[#424245] hover:bg-black/[.04] hover:text-[#1D1D1F]"
              }`}
            >
              <span className="flex items-center gap-3">
                <span className="grid w-6 shrink-0 place-items-center">
                  <Icon
                    className={`size-4 ${active ? "text-[#0071E3]" : "text-[#6E6E73]"}`}
                  />
                </span>
                <span>{item.label}</span>
              </span>
              {item.count > 0 && (
                <span
                  className={`num text-xs font-medium ${
                    active ? "text-[#0071E3]" : "text-[#86868B]"
                  }`}
                >
                  {item.count}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      {/* Proximity Divider separating L0 views from Project Org Tree */}
      <div className="my-4 h-px bg-[#E8E8ED]" />

      {/* Three-Tier Indented Reporting Tree */}
      <div className="flex-1 space-y-4 overflow-y-auto">
        {tree.leaders.length > 0 && (
          <div className="space-y-1">
            <div className="px-3 text-[11px] font-semibold text-[#86868B]">
              L1 · 领导人
            </div>
            {tree.leaders.map((leader) => renderAgentNode(leader))}
          </div>
        )}

        {tree.departments.length > 0 && (
          <div className="space-y-1.5">
            <div className="px-3 text-[11px] font-semibold text-[#86868B]">
              L2 / L3 · 专职团队
            </div>
            {tree.departments.map(({ lead, members }) => {
              const isCollapsed = !isSearching && Boolean(collapsedLeads[lead.id]);
              return (
                <div key={lead.id} className="space-y-1">
                  {renderAgentNode(lead, {
                    memberCount: members.length,
                    collapsible: members.length > 0,
                    collapsed: isCollapsed,
                    onToggleCollapse: () => toggleLeadCollapse(lead.id),
                  })}
                  {!isCollapsed && members.length > 0 && (
                    <div
                      aria-label={`${lead.name} 直属团队`}
                      className="ml-4 space-y-0.5 border-l-[1.5px] border-[#D2D2D7] pl-2.5"
                    >
                      {members.map((worker) => renderAgentNode(worker, { compact: true }))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {tree.unassignedWorkers.length > 0 && (
          <div className="space-y-1">
            <div className="px-3 text-[11px] font-semibold text-[#86868B]">
              {tree.departments.length > 0
                ? "L3 · 直属专职员工"
                : tree.leaders.length > 0
                  ? "L3 · 专职员工"
                  : "项目成员"}
            </div>
            {tree.unassignedWorkers.map((worker) => renderAgentNode(worker))}
          </div>
        )}
      </div>

      {/* Bottom-Left Fixed Workspace Single-Switch Card (Bottom margin 16px via aside py-4) */}
      <div className="mt-3 border-t border-[#E8E8ED]">
        <WorkspaceSwitcher
          workspaces={workspaces}
          selectedWorkspaceId={selectedWorkspaceId}
          onSelectWorkspace={onSelectWorkspace}
          onOpenCreateWorkspace={onOpenCreateWorkspace}
          onOpenEditWorkspace={onOpenEditWorkspace}
          onDeleteWorkspace={onDeleteWorkspace}
        />
      </div>
    </aside>
  );
}
