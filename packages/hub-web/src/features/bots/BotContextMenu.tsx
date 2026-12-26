import { useState } from "react";
import {
  Check,
  Copy,
  FolderInput,
  Layers,
  Link2,
  Pause,
  Pencil,
  Play,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { ServerBotChannel } from "./api";
import {
  BOT_CHANNEL_TYPES,
  BOT_ROLE_TIERS,
  getChannelMeta,
  type BotChannelType,
  type BotConfig,
  type BotRoleTier,
  type WorkspaceSummary,
} from "./catalog";
import { getChannelIcon } from "./channelIcons";

export interface AgentContextMenuTarget {
  bot: BotConfig;
  x: number;
  y: number;
}

interface BotContextMenuProps {
  target: AgentContextMenuTarget | null;
  allBots: BotConfig[];
  workspaces?: WorkspaceSummary[];
  channels: ServerBotChannel[];
  onClose: () => void;
  onRenameOrIdentity: (bot: BotConfig) => void;
  onEditFramework: (bot: BotConfig) => void;
  onOpenChannelBind: (bot: BotConfig, type: BotChannelType) => void;
  onOpenFullDetails: (bot: BotConfig) => void;
  onMoveTierOrManager: (
    bot: BotConfig,
    patch: { tier: BotRoleTier; reportsTo?: string },
  ) => Promise<void> | void;
  onMoveToWorkspace?: (bot: BotConfig, workspaceId: string) => Promise<void> | void;
  onToggleStatus: (bot: BotConfig) => void;
  onDelete: (bot: BotConfig) => void;
}

export function BotContextMenu(props: BotContextMenuProps) {
  if (!props.target) return null;
  const { bot, x, y } = props.target;
  return <BotContextMenuBody key={`${bot.id}:${x}:${y}`} {...props} target={props.target} />;
}

function BotContextMenuBody({
  target,
  allBots,
  workspaces = [],
  channels,
  onClose,
  onRenameOrIdentity,
  onEditFramework,
  onOpenChannelBind,
  onOpenFullDetails,
  onMoveTierOrManager,
  onMoveToWorkspace,
  onToggleStatus,
  onDelete,
}: Omit<BotContextMenuProps, "target"> & { target: AgentContextMenuTarget }) {
  const [copied, setCopied] = useState(false);

  const { bot, x, y } = target;
  const managerCandidates = allBots.filter((b) => b.id !== bot.id && b.tier !== "worker");

  async function handleCopyId() {
    try {
      await navigator.clipboard?.writeText(bot.id);
    } catch {
      // ignore clipboard restriction in headless env
    }
    setCopied(true);
    setTimeout(() => {
      onClose();
    }, 350);
  }

  return (
    <DropdownMenu
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DropdownMenuTrigger asChild>
        <span
          aria-hidden="true"
          style={{ left: x, top: y }}
          className="pointer-events-none fixed size-px opacity-0"
        />
      </DropdownMenuTrigger>

      <DropdownMenuContent
        align="start"
        side="bottom"
        sideOffset={2}
        collisionPadding={8}
        aria-label={`${bot.name} 操作菜单`}
        className="w-[248px] select-none rounded-[18px] p-1.5 text-[13px]"
      >
        <div className="border-b border-[#E8E8ED] px-2.5 py-1.5">
          <div className="truncate text-xs font-semibold text-[#1D1D1F]">{bot.name}</div>
          <div className="truncate font-mono text-[10px] text-[#6E6E73]">
            {bot.tier === "leader"
              ? "L1 领导人"
              : bot.tier === "lead"
                ? "L2 负责人"
                : "L3 专职员工"}{" "}
            · 专属设置
          </div>
        </div>

        <div className="mt-1 flex flex-col gap-0.5">
          <DropdownMenuItem
            onSelect={() => {
              onClose();
              onRenameOrIdentity(bot);
            }}
            className="gap-2.5 rounded-xl px-2.5 py-2"
          >
            <Pencil className="size-3.5 text-[#6E6E73]" />
            <span>重命名与设置描述</span>
          </DropdownMenuItem>

          <DropdownMenuItem
            onSelect={() => {
              onClose();
              onEditFramework(bot);
            }}
            className="gap-2.5 rounded-xl px-2.5 py-2"
          >
            <SlidersHorizontal className="size-3.5 text-[#6E6E73]" />
            <span>模型与 Agent 框架</span>
          </DropdownMenuItem>

          <DropdownMenuSub>
            <DropdownMenuSubTrigger className="gap-2.5 rounded-xl px-2.5 py-2">
              <Link2 className="size-3.5 text-[#0071E3]" />
              <span>绑定专属渠道</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="min-w-[224px] rounded-[16px] p-1.5">
              {BOT_CHANNEL_TYPES.map((type) => {
                const meta = getChannelMeta(type);
                const srv = channels.find((c) => c.type === type);
                const configured = Boolean(srv?.configured);
                const Icon = getChannelIcon(type);
                return (
                  <DropdownMenuItem
                    key={type}
                    onSelect={() => {
                      onClose();
                      onOpenChannelBind(bot, type);
                    }}
                    className="justify-between rounded-lg px-2 py-1.5 text-xs"
                  >
                    <span className="flex items-center gap-2">
                      <Icon size={13} />
                      <span>{meta.name}</span>
                    </span>
                    <span
                      className={`font-mono text-[10px] ${
                        configured ? "text-[#1D7D38]" : "text-[#86868B]"
                      }`}
                    >
                      {configured ? "已绑 · 管理" : "去绑定"}
                    </span>
                  </DropdownMenuItem>
                );
              })}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onSelect={() => {
                  onClose();
                  onOpenFullDetails(bot);
                }}
                className="rounded-lg px-2 py-1.5 text-[11px] font-medium text-[#0066CC] focus:text-[#0066CC]"
              >
                查看完整渠道与目录详情 ›
              </DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>

          <DropdownMenuSub>
            <DropdownMenuSubTrigger className="gap-2.5 rounded-xl px-2.5 py-2">
              <FolderInput className="size-3.5 text-[#6E6E73]" />
              <span>移至部门 / 汇报上级</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="min-w-[208px] rounded-[16px] p-1.5">
              <DropdownMenuLabel className="font-mono text-[10px]">
                切换岗位层级
              </DropdownMenuLabel>
              {BOT_ROLE_TIERS.map((t) => {
                const active = bot.tier === t.id;
                return (
                  <DropdownMenuItem
                    key={t.id}
                    onSelect={() => {
                      void onMoveTierOrManager(bot, {
                        tier: t.id,
                        reportsTo: t.id === "leader" ? "" : bot.reportsTo,
                      });
                      onClose();
                    }}
                    className="justify-between rounded-lg px-2 py-1.5 text-xs"
                  >
                    <span>{t.label}</span>
                    {active && <Check className="size-3.5 text-[#0071E3]" />}
                  </DropdownMenuItem>
                );
              })}
              {bot.tier !== "leader" && managerCandidates.length > 0 && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel className="font-mono text-[10px]">
                    汇报给直属上级
                  </DropdownMenuLabel>
                  {managerCandidates.map((mgr) => {
                    const isCurrent = bot.reportsTo === mgr.id;
                    return (
                      <DropdownMenuItem
                        key={mgr.id}
                        onSelect={() => {
                          void onMoveTierOrManager(bot, {
                            tier: bot.tier,
                            reportsTo: mgr.id,
                          });
                          onClose();
                        }}
                        className="justify-between rounded-lg px-2 py-1.5 text-xs"
                      >
                        <span className="truncate">{mgr.name}</span>
                        {isCurrent && <Check className="size-3.5 text-[#0071E3]" />}
                      </DropdownMenuItem>
                    );
                  })}
                </>
              )}
            </DropdownMenuSubContent>
          </DropdownMenuSub>

          {workspaces.length > 1 && onMoveToWorkspace && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger className="gap-2.5 rounded-xl px-2.5 py-2">
                <Layers className="size-3.5 text-[#6E6E73]" />
                <span>迁移至其他项目</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="min-w-[208px] rounded-[16px] p-1.5">
                <DropdownMenuLabel className="font-mono text-[10px]">
                  选择目标隔离项目
                </DropdownMenuLabel>
                {workspaces.map((ws) => {
                  const isCurrent = bot.workspaceId === ws.workspace.id;
                  return (
                    <DropdownMenuItem
                      key={ws.workspace.id}
                      onSelect={() => {
                        if (!isCurrent) {
                          void onMoveToWorkspace(bot, ws.workspace.id);
                        }
                        onClose();
                      }}
                      className="justify-between rounded-lg px-2 py-1.5 text-xs"
                    >
                      <span className="truncate">{ws.workspace.name}</span>
                      {isCurrent && <Check className="size-3.5 text-[#0071E3]" />}
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}

          <DropdownMenuItem
            onSelect={() => {
              onClose();
              onToggleStatus(bot);
            }}
            className="gap-2.5 rounded-xl px-2.5 py-2"
          >
            {bot.status === "paused" ? (
              <>
                <Play className="size-3.5 text-[#1D7D38]" />
                <span>启动 Agent</span>
              </>
            ) : (
              <>
                <Pause className="size-3.5 text-[#B64400]" />
                <span>暂停 Agent</span>
              </>
            )}
          </DropdownMenuItem>

          <DropdownMenuItem
            onSelect={(e) => {
              e.preventDefault();
              void handleCopyId();
            }}
            className="justify-between rounded-xl px-2.5 py-2"
          >
            <span className="flex items-center gap-2.5">
              <Copy className="size-3.5 text-[#6E6E73]" />
              <span>{copied ? "已复制 ID" : "复制 Agent ID"}</span>
            </span>
            {copied && <Check className="size-3.5 text-[#1D7D38]" />}
          </DropdownMenuItem>

          <DropdownMenuSeparator />

          <DropdownMenuItem
            variant="destructive"
            onSelect={() => {
              onClose();
              onDelete(bot);
            }}
            className="gap-2.5 rounded-xl px-2.5 py-2"
          >
            <Trash2 className="size-3.5" />
            <span>删除 Agent</span>
          </DropdownMenuItem>
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
