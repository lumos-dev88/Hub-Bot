import { useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronRight,
  Copy,
  FolderInput,
  Layers,
  Link2,
  Pause,
  Pencil,
  Play,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import type { ServerBotChannel } from "./api";
import { BotConfigPanel } from "./BotConfigPanel";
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
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [subPanel, setSubPanel] = useState<"none" | "channels" | "dept" | "workspace">("none");
  const [copied, setCopied] = useState(false);

  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const pos = {
    left: Math.max(8, Math.min(target.x, vw - 260)),
    top: Math.max(8, Math.min(target.y, vh - 360)),
  };

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const handlePointer = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKey);
    window.addEventListener("mousedown", handlePointer);
    return () => {
      window.removeEventListener("keydown", handleKey);
      window.removeEventListener("mousedown", handlePointer);
    };
  }, [onClose]);

  const { bot } = target;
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
    <div
      ref={menuRef}
      role="menu"
      aria-label={`${bot.name} 操作菜单`}
      style={{ left: pos.left, top: pos.top }}
      className="fixed z-50 w-[248px] select-none rounded-2xl border border-white/[.10] bg-[#16161d]/95 p-1.5 text-[13px] text-[var(--text-0)] shadow-[0_18px_48px_rgba(0,0,0,0.58)] backdrop-blur-xl"
    >
      <div className="border-b border-white/[.06] px-2.5 py-1.5">
        <div className="truncate text-xs font-semibold text-[var(--text-0)]">{bot.name}</div>
        <div className="truncate font-mono text-[10px] text-[var(--text-3)]">
          {bot.tier === "leader" ? "L1 领导人" : bot.tier === "lead" ? "L2 负责人" : "L3 专职员工"} · 专属设置
        </div>
      </div>

      <div className="mt-1 space-y-0.5">
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onClose();
            onRenameOrIdentity(bot);
          }}
          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-white/[.07]"
        >
          <Pencil className="size-3.5 text-[var(--text-2)]" />
          <span>重命名与设置描述</span>
        </button>

        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onClose();
            onEditFramework(bot);
          }}
          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-white/[.07]"
        >
          <SlidersHorizontal className="size-3.5 text-[var(--text-2)]" />
          <span>模型与 Agent 框架</span>
        </button>

        <button
          type="button"
          role="menuitem"
          onClick={() => setSubPanel((p) => (p === "channels" ? "none" : "channels"))}
          className="flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-white/[.07]"
        >
          <span className="flex items-center gap-2.5">
            <Link2 className="size-3.5 text-sky-400" />
            <span>绑定专属渠道</span>
          </span>
          <ChevronRight
            className={`size-3.5 text-[var(--text-3)] transition-transform ${
              subPanel === "channels" ? "rotate-90" : ""
            }`}
          />
        </button>

        {subPanel === "channels" && (
          <div className="mx-1 my-1 space-y-0.5 rounded-xl border border-white/[.06] bg-black/30 p-1">
            {BOT_CHANNEL_TYPES.map((type) => {
              const meta = getChannelMeta(type);
              const srv = channels.find((c) => c.type === type);
              const configured = Boolean(srv?.configured);
              const Icon = getChannelIcon(type);
              return (
                <button
                  key={type}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onClose();
                    onOpenChannelBind(bot, type);
                  }}
                  className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-xs transition-colors hover:bg-white/[.07]"
                >
                  <span className="flex items-center gap-2">
                    <Icon size={13} />
                    <span>{meta.name}</span>
                  </span>
                  <span
                    className={`font-mono text-[10px] ${
                      configured ? "text-emerald-300" : "text-[var(--text-4)]"
                    }`}
                  >
                    {configured ? "已绑 · 管理" : "去绑定"}
                  </span>
                </button>
              );
            })}
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onClose();
                onOpenFullDetails(bot);
              }}
              className="mt-0.5 w-full rounded-lg px-2 py-1 text-left text-[11px] text-sky-300 transition-colors hover:bg-white/[.06]"
            >
              查看完整渠道与目录详情 ›
            </button>
          </div>
        )}

        <button
          type="button"
          role="menuitem"
          onClick={() => setSubPanel((p) => (p === "dept" ? "none" : "dept"))}
          className="flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-white/[.07]"
        >
          <span className="flex items-center gap-2.5">
            <FolderInput className="size-3.5 text-[var(--text-2)]" />
            <span>移至部门 / 汇报上级</span>
          </span>
          <ChevronRight
            className={`size-3.5 text-[var(--text-3)] transition-transform ${
              subPanel === "dept" ? "rotate-90" : ""
            }`}
          />
        </button>

        {subPanel === "dept" && (
          <div className="mx-1 my-1 space-y-1 rounded-xl border border-white/[.06] bg-black/30 p-1.5">
            <div className="px-1.5 font-mono text-[10px] text-[var(--text-4)]">切换岗位层级</div>
            {BOT_ROLE_TIERS.map((t) => {
              const active = bot.tier === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    void onMoveTierOrManager(bot, {
                      tier: t.id,
                      reportsTo: t.id === "leader" ? "" : bot.reportsTo,
                    });
                    onClose();
                  }}
                  className="flex w-full items-center justify-between rounded-lg px-2 py-1 text-xs transition-colors hover:bg-white/[.07]"
                >
                  <span>{t.label}</span>
                  {active && <Check className="size-3.5 text-sky-400" />}
                </button>
              );
            })}
            {bot.tier !== "leader" && managerCandidates.length > 0 && (
              <>
                <div className="mt-1 border-t border-white/[.06] px-1.5 pt-1 font-mono text-[10px] text-[var(--text-4)]">
                  汇报给直属上级
                </div>
                {managerCandidates.map((mgr) => {
                  const isCurrent = bot.reportsTo === mgr.id;
                  return (
                    <button
                      key={mgr.id}
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        void onMoveTierOrManager(bot, {
                          tier: bot.tier,
                          reportsTo: mgr.id,
                        });
                        onClose();
                      }}
                      className="flex w-full items-center justify-between rounded-lg px-2 py-1 text-xs transition-colors hover:bg-white/[.07]"
                    >
                      <span className="truncate">{mgr.name}</span>
                      {isCurrent && <Check className="size-3.5 text-sky-400" />}
                    </button>
                  );
                })}
              </>
            )}
          </div>
        )}

        {workspaces.length > 1 && onMoveToWorkspace && (
          <>
            <button
              type="button"
              role="menuitem"
              onClick={() => setSubPanel((p) => (p === "workspace" ? "none" : "workspace"))}
              className="flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-white/[.07]"
            >
              <span className="flex items-center gap-2.5">
                <Layers className="size-3.5 text-[var(--text-2)]" />
                <span>迁移至其他项目</span>
              </span>
              <ChevronRight
                className={`size-3.5 text-[var(--text-3)] transition-transform ${
                  subPanel === "workspace" ? "rotate-90" : ""
                }`}
              />
            </button>

            {subPanel === "workspace" && (
              <div className="mx-1 my-1 space-y-1 rounded-xl border border-white/[.06] bg-black/30 p-1.5">
                <div className="px-1.5 font-mono text-[10px] text-[var(--text-4)]">
                  选择目标隔离项目
                </div>
                {workspaces.map((ws) => {
                  const isCurrent = bot.workspaceId === ws.workspace.id;
                  return (
                    <button
                      key={ws.workspace.id}
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        if (!isCurrent) {
                          void onMoveToWorkspace(bot, ws.workspace.id);
                        }
                        onClose();
                      }}
                      className="flex w-full items-center justify-between rounded-lg px-2 py-1 text-xs transition-colors hover:bg-white/[.07]"
                    >
                      <span className="truncate">{ws.workspace.name}</span>
                      {isCurrent && <Check className="size-3.5 text-sky-400" />}
                    </button>
                  );
                })}
              </div>
            )}
          </>
        )}

        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onClose();
            onToggleStatus(bot);
          }}
          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-white/[.07]"
        >
          {bot.status === "paused" ? (
            <>
              <Play className="size-3.5 text-emerald-400" />
              <span>启动 Agent</span>
            </>
          ) : (
            <>
              <Pause className="size-3.5 text-amber-300" />
              <span>暂停 Agent</span>
            </>
          )}
        </button>

        <button
          type="button"
          role="menuitem"
          onClick={() => void handleCopyId()}
          className="flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-white/[.07]"
        >
          <span className="flex items-center gap-2.5">
            <Copy className="size-3.5 text-[var(--text-2)]" />
            <span>{copied ? "已复制 ID" : "复制 Agent ID"}</span>
          </span>
          {copied && <Check className="size-3.5 text-emerald-400" />}
        </button>

        <div className="my-1 h-px bg-white/[.06]" />

        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onClose();
            onDelete(bot);
          }}
          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-red-400 transition-colors hover:bg-red-500/12"
        >
          <Trash2 className="size-3.5" />
          <span>删除 Agent</span>
        </button>
      </div>
    </div>
  );
}

interface BotInspectorModalProps {
  open: boolean;
  bot: BotConfig | null;
  channels: ServerBotChannel[];
  onClose: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onToggleStatus: () => void;
  onBind: (type: BotChannelType) => void;
  onUnbind: (type: BotChannelType) => void;
  onAddProject: (proj: { name: string; workingDir: string; activate: boolean }) => Promise<void>;
  onDeleteProject: (projectId: string) => Promise<void>;
  onToggleProject: (projectId: string) => Promise<void>;
  onSetSelectedProjects: (ids: string[]) => Promise<void>;
}

export function BotInspectorModal({
  open,
  bot,
  channels,
  onClose,
  onEdit,
  onDelete,
  onToggleStatus,
  onBind,
  onUnbind,
  onAddProject,
  onDeleteProject,
  onToggleProject,
  onSetSelectedProjects,
}: BotInspectorModalProps) {
  if (!open || !bot) return null;
  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[86vh] w-full max-w-3xl flex-col overflow-hidden rounded-[22px] border border-border bg-card text-foreground shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-border px-6 py-4">
          <div>
            <div className="text-base font-semibold">{bot.name} · 专属配置与独立渠道</div>
            <div className="mt-0.5 text-xs text-muted-foreground">
              当前面板所有渠道凭证（微信 / 钉钉 / 飞书 / DevTailor）与引导目录仅归属「{bot.name}」单独生效。
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="p-1.5 text-muted-foreground transition-colors hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <BotConfigPanel
            bot={bot}
            channels={channels}
            onEdit={onEdit}
            onDelete={() => {
              onDelete();
              onClose();
            }}
            onToggleStatus={onToggleStatus}
            onBind={onBind}
            onUnbind={onUnbind}
            onAddProject={onAddProject}
            onDeleteProject={onDeleteProject}
            onToggleProject={onToggleProject}
            onSetSelectedProjects={onSetSelectedProjects}
          />
        </div>
      </div>
    </div>
  );
}
