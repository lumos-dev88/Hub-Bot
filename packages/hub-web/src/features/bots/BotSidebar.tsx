import { useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Crown,
  Inbox,
  Mail,
  MoreHorizontal,
  Plus,
  Search,
} from "lucide-react";
import { Avatar } from "@/icons";
import {
  buildOrgSidebarTree,
  getFrameworkMeta,
  type BotConfig,
  type WorkspaceRecord,
  type WorkspaceSummary,
} from "./catalog";
import { getChannelIcon } from "./channelIcons";
import { WorkspaceSwitcher } from "./WorkspaceSwitcher";

interface Props {
  workspaces: WorkspaceSummary[];
  selectedWorkspaceId: string;
  bots: BotConfig[];
  selectedBotId: string | null;
  hubVersion: string;
  totalUnreadMails?: number;
  onSelectWorkspace: (workspaceId: string) => void;
  onOpenCreateWorkspace: () => void;
  onOpenEditWorkspace: (workspace: WorkspaceRecord) => void;
  onDeleteWorkspace: (workspace: WorkspaceRecord) => void;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onOpenSwarmInbox: () => void;
  onOpenContextMenu: (bot: BotConfig, x: number, y: number) => void;
}

export function BotSidebar({
  workspaces,
  selectedWorkspaceId,
  bots,
  selectedBotId,
  hubVersion,
  totalUnreadMails = 0,
  onSelectWorkspace,
  onOpenCreateWorkspace,
  onOpenEditWorkspace,
  onDeleteWorkspace,
  onSelect,
  onCreate,
  onOpenSwarmInbox,
  onOpenContextMenu,
}: Props) {
  const [query, setQuery] = useState("");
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

  function renderAgentNode(
    bot: BotConfig,
    opts?: {
      compact?: boolean;
      tierTag?: "L1" | "L2" | "L3";
      memberCount?: number;
      collapsible?: boolean;
      collapsed?: boolean;
      onToggleCollapse?: () => void;
    },
  ) {
    const selected = bot.id === selectedBotId;
    const unread = bot.unreadMailCount ?? 0;
    const managerName = bot.reportsTo ? botNameById.get(bot.reportsTo) : undefined;
    const defaultRole =
      bot.tier === "leader" ? "全局统筹" : bot.tier === "lead" ? "部门负责人" : "专职员工";
    const subtitleParts: string[] = [];
    if (opts?.memberCount !== undefined && opts.memberCount > 0) {
      subtitleParts.push(`带队 ${opts.memberCount} 人`);
    }
    if (bot.roleTitle) {
      subtitleParts.push(bot.roleTitle);
    } else if (bot.description?.trim()) {
      subtitleParts.push(bot.description.trim());
    } else {
      subtitleParts.push(defaultRole);
    }
    if (bot.tier === "worker" && !opts?.compact && managerName) {
      subtitleParts.push(`直属 ${managerName}`);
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
        className={`group relative flex w-full cursor-pointer items-center gap-2 rounded-xl border px-2.5 ${
          opts?.compact ? "py-1.5" : "py-2"
        } text-left transition-colors ${
          selected
            ? "border-indigo-500/35 bg-white/[.09] text-[var(--text-0)] shadow-sm"
            : "border-transparent hover:bg-white/[.04]"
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
            className="-ml-1 grid size-5 shrink-0 place-items-center rounded-md text-[var(--text-3)] transition-colors hover:bg-white/[.08] hover:text-[var(--text-0)]"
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
            size={opts?.compact ? 26 : 30}
          />
          {bot.tier === "leader" && (
            <span
              title="L1 领导人"
              className="absolute -bottom-0.5 -right-0.5 grid size-3.5 place-items-center rounded-full bg-amber-500 text-black ring-1 ring-[#0b0b10]"
            >
              <Crown className="size-2 fill-current" />
            </span>
          )}
          {bot.status === "error" && (
            <span className="absolute -right-0.5 -top-0.5 size-2 rounded-full bg-red-400 ring-2 ring-[#0b0b10]" />
          )}
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span
              className={`truncate font-medium text-[var(--text-0)] ${
                opts?.compact ? "text-xs" : "text-[13px]"
              }`}
            >
              {bot.name}
            </span>
            {opts?.tierTag && (
              <span
                className={`shrink-0 rounded px-1 py-0.2 font-mono text-[9px] font-semibold ${
                  opts.tierTag === "L1"
                    ? "bg-amber-500/15 text-amber-300"
                    : opts.tierTag === "L2"
                      ? "bg-sky-500/15 text-sky-300"
                      : "bg-white/[.06] text-[var(--text-3)]"
                }`}
              >
                {opts.tierTag}
              </span>
            )}
            {unread > 0 && (
              <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-sky-500/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-sky-300">
                <Mail className="size-2.5" />
                {unread}
              </span>
            )}
          </div>
          <div className="mt-0.5 flex items-center gap-1.5">
            <span className="truncate text-[10.5px] text-[var(--text-3)]">
              {subtitleParts.join(" · ")}
            </span>
            {bot.channels.length > 0 && (
              <span className="flex shrink-0 items-center gap-1 text-[var(--text-4)]">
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
          className="shrink-0 rounded-lg p-1 text-[var(--text-3)] opacity-0 transition-opacity hover:bg-white/[.08] hover:text-[var(--text-0)] focus:opacity-100 group-hover:opacity-100"
        >
          <MoreHorizontal className="size-3.5" />
        </button>
      </div>
    );
  }

  return (
    <aside className="flex h-full w-[268px] shrink-0 flex-col border-r border-white/[.06] bg-[#0b0b10]">
      {/* Top-Level Workspace Single-Switch Capsule (100% Isolated Context per Project) */}
      <WorkspaceSwitcher
        workspaces={workspaces}
        selectedWorkspaceId={selectedWorkspaceId}
        onSelectWorkspace={onSelectWorkspace}
        onOpenCreateWorkspace={onOpenCreateWorkspace}
        onOpenEditWorkspace={onOpenEditWorkspace}
        onDeleteWorkspace={onDeleteWorkspace}
      />

      {/* Top Pill Search + Quick Circular Buttons (Zero Global Mode Switch Tabs) */}
      <div className="flex items-center gap-2 px-3 pt-1.5 pb-2">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-[var(--text-4)]" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索岗位或成员"
            className="h-8 w-full rounded-full border border-white/[.06] bg-white/[.05] pl-8 pr-3 text-xs text-[var(--text-0)] placeholder:text-[var(--text-4)] outline-none transition-colors focus:border-white/[.16] focus:bg-white/[.08]"
          />
        </div>
        <button
          type="button"
          title="三层蜂群邮箱 & 任务看板"
          aria-label="打开蜂群邮箱与任务看板"
          onClick={onOpenSwarmInbox}
          className="relative grid size-8 shrink-0 place-items-center rounded-full border border-white/[.07] bg-white/[.05] text-[var(--text-2)] transition-colors hover:bg-white/[.10] hover:text-[var(--text-0)]"
        >
          <Inbox className="size-3.5" />
          {totalUnreadMails > 0 && (
            <span className="absolute -right-0.5 -top-0.5 grid min-w-[14px] place-items-center rounded-full bg-sky-500 px-1 font-mono text-[9px] font-bold text-white">
              {totalUnreadMails}
            </span>
          )}
        </button>
        <button
          type="button"
          title="创建新 Agent"
          aria-label="创建新 Agent"
          onClick={onCreate}
          className="grid size-8 shrink-0 place-items-center rounded-full border border-white/[.07] bg-white/[.05] text-[var(--text-2)] transition-colors hover:bg-white/[.10] hover:text-[var(--text-0)]"
        >
          <Plus className="size-4" />
        </button>
      </div>

      {/* Three-Tier Indented Reporting Tree */}
      <div className="flex-1 space-y-3.5 overflow-y-auto px-2.5 py-2">
        {tree.leaders.length > 0 && (
          <div className="space-y-1">
            <div className="px-2 font-mono text-[10px] font-semibold tracking-wider text-amber-300/90">
              L1 · 领导人 (LEADER)
            </div>
            {tree.leaders.map((leader) => renderAgentNode(leader, { tierTag: "L1" }))}
          </div>
        )}

        {tree.departments.length > 0 && (
          <div className="space-y-2">
            <div className="px-2 font-mono text-[10px] font-semibold tracking-wider text-sky-300/90">
              L2 / L3 · 部门与汇报树
            </div>
            {tree.departments.map(({ lead, members }) => {
              const isCollapsed = !isSearching && Boolean(collapsedLeads[lead.id]);
              return (
                <div key={lead.id} className="space-y-1">
                  {renderAgentNode(lead, {
                    tierTag: "L2",
                    memberCount: members.length,
                    collapsible: members.length > 0,
                    collapsed: isCollapsed,
                    onToggleCollapse: () => toggleLeadCollapse(lead.id),
                  })}
                  {!isCollapsed && members.length > 0 && (
                    <div
                      aria-label={`${lead.name} 直属团队`}
                      className="ml-4 space-y-1 border-l border-white/[.12] pl-2.5"
                    >
                      {members.map((worker) =>
                        renderAgentNode(worker, { compact: true, tierTag: "L3" }),
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {tree.unassignedWorkers.length > 0 && (
          <div className="space-y-1">
            <div className="px-2 font-mono text-[10px] font-semibold tracking-wider text-[var(--text-4)]">
              {tree.departments.length > 0 || tree.leaders.length > 0
                ? "L3 · 直属 / 待分配员工"
                : "AGENT BOTS"}
            </div>
            {tree.unassignedWorkers.map((worker) =>
              renderAgentNode(worker, {
                tierTag: tree.departments.length > 0 || tree.leaders.length > 0 ? "L3" : undefined,
              }),
            )}
          </div>
        )}
      </div>

      <div className="flex items-center justify-between border-t border-white/[.05] px-3.5 py-2.5 text-[11px] text-[var(--text-3)]">
        <span className="truncate">右键任意节点配专属渠道 / 调部门</span>
        <span className="shrink-0 font-mono text-[10px] text-[var(--text-4)]">v{hubVersion}</span>
      </div>
    </aside>
  );
}
