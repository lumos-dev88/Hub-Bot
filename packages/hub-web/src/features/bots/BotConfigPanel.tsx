import { useState } from "react";
import { Check, FolderGit2, Link2, Plus, Settings, SlidersHorizontal, Trash2, Unlink } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import type { ServerBotChannel } from "./api";
import {
  BOT_CHANNEL_TYPES,
  getChannelMeta,
  getFrameworkMeta,
  summarizeFrameworkConfig,
  type BotChannelType,
  type BotConfig,
} from "./catalog";
import { getChannelIcon } from "./channelIcons";
import { FolderPickerModal } from "./FolderPickerModal";

interface Props {
  bot: BotConfig;
  channels: ServerBotChannel[];
  onEdit: () => void;
  onDelete: () => void;
  onToggleStatus: () => void;
  onBind: (type: BotChannelType) => void;
  onUnbind: (type: BotChannelType) => void;
  onAddProject?: (project: {
    name: string;
    workingDir: string;
    activate: boolean;
  }) => Promise<void> | void;
  onDeleteProject?: (projectId: string) => Promise<void> | void;
  onToggleProject?: (projectId: string) => Promise<void> | void;
  onSetSelectedProjects?: (projectIds: string[]) => Promise<void> | void;
}

export function BotConfigPanel({
  bot,
  channels,
  onEdit,
  onDelete,
  onToggleStatus,
  onBind,
  onUnbind,
  onAddProject,
  onDeleteProject,
  onToggleProject,
  onSetSelectedProjects,
}: Props) {
  const fw = getFrameworkMeta(bot.framework);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [updatingScope, setUpdatingScope] = useState(false);
  const projects = bot.projects ?? [];
  const selectedIds = bot.selectedProjectIds ?? [];
  const selectedSet = new Set(selectedIds);

  async function handleToggle(projectId: string) {
    if (!onToggleProject) return;
    setUpdatingScope(true);
    try {
      await onToggleProject(projectId);
    } finally {
      setUpdatingScope(false);
    }
  }

  async function handleBulkSelect(nextIds: string[]) {
    if (!onSetSelectedProjects) return;
    setUpdatingScope(true);
    try {
      await onSetSelectedProjects(nextIds);
    } finally {
      setUpdatingScope(false);
    }
  }

  return (
    <div className="h-full overflow-y-auto p-5">
      <div className="mx-auto max-w-4xl space-y-4">
        <Card>
          <CardHeader className="flex flex-row items-center gap-3 p-4">
            <div className="grid size-11 shrink-0 place-items-center rounded-xl bg-indigo-500/10 font-mono text-xs font-bold text-indigo-300">
              {fw.badge}
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-base font-semibold">{bot.name}</div>
              <div className="mt-0.5 text-xs text-[var(--text-3)]">{bot.description}</div>
            </div>
            <Badge
              className={
                bot.status === "running"
                  ? "border-emerald-500/20 text-emerald-300"
                  : bot.status === "error"
                    ? "border-red-500/30 bg-red-500/10 text-red-300"
                    : ""
              }
            >
              {bot.status === "running" ? "运行中" : bot.status === "error" ? "启动异常" : "已暂停"}
            </Badge>
            <Button variant="outline" onClick={onToggleStatus}>
              {bot.status === "paused" ? "启动" : "暂停"}
            </Button>
            <Button variant="ghost" size="icon" onClick={onEdit} title="编辑 Bot">
              <Settings className="size-4" />
            </Button>
            <Button variant="destructive" size="icon" onClick={onDelete} title="删除 Bot">
              <Trash2 className="size-4" />
            </Button>
          </CardHeader>
          {bot.lastError && bot.status === "error" && (
            <CardContent className="pt-0 pb-4 px-4">
              <div className="rounded-lg border border-red-500/25 bg-red-500/10 px-3 py-2 font-mono text-xs text-red-300">
                启动异常：{bot.lastError}
              </div>
            </CardContent>
          )}
        </Card>

        <Card>
          <CardHeader>
            <div className="text-sm font-semibold">Agent 框架</div>
            <div className="text-xs text-[var(--text-3)]">
              {fw.name} · {fw.tagline}
            </div>
          </CardHeader>
          <CardContent className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {summarizeFrameworkConfig(bot).map((line) => (
              <div
                key={line}
                className="rounded-lg border border-white/[.05] bg-black/15 p-3 text-xs text-[var(--text-2)]"
              >
                {line}
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-3">
            <div>
              <div className="text-sm font-semibold">引导文件夹书签（多目录聚焦 · 为空即全局访问）</div>
              <div className="text-xs text-[var(--text-3)]">
                勾选引导当前开发聚焦的文件夹（支持多选，全不选则为全局访问）；增减目录绝不重开 Agent 会话，渠道支持 `/dirs 1,2` 或 `/dirs none`
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {projects.length > 0 && onSetSelectedProjects && (
                <>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={updatingScope || selectedIds.length === projects.length}
                    onClick={() => void handleBulkSelect(projects.map((p) => p.id))}
                  >
                    全选
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={updatingScope || selectedIds.length === 0}
                    onClick={() => void handleBulkSelect([])}
                  >
                    清空 (全局访问)
                  </Button>
                </>
              )}
              {onAddProject && (
                <Button variant="outline" size="sm" onClick={() => setPickerOpen(true)}>
                  <Plus className="size-3.5" />
                  添加文件夹
                </Button>
              )}
            </div>
          </CardHeader>
          <CardContent className="space-y-2">
            {projects.length === 0 ? (
              <div className="rounded-lg border border-dashed border-white/[.08] p-4 text-center text-xs text-[var(--text-3)]">
                暂无文件夹书签，点击右上角「添加文件夹」从目录列表选择
              </div>
            ) : (
              projects.map((project) => {
                const isSelected = selectedSet.has(project.id);
                return (
                  <div
                    key={project.id}
                    onClick={() => void handleToggle(project.id)}
                    role="checkbox"
                    aria-checked={isSelected}
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        void handleToggle(project.id);
                      }
                    }}
                    className={`flex cursor-pointer items-center gap-3 rounded-lg border p-3 transition-colors ${
                      isSelected
                        ? "border-sky-500/35 bg-sky-500/[.07]"
                        : "border-white/[.055] bg-white/[.018] hover:bg-white/[.035]"
                    }`}
                  >
                    <div
                      className={`grid size-5 shrink-0 place-items-center rounded border ${
                        isSelected
                          ? "border-sky-400 bg-sky-500 text-white"
                          : "border-white/20 bg-transparent"
                      }`}
                    >
                      {isSelected && <Check className="size-3.5" />}
                    </div>
                    <div className="grid size-9 shrink-0 place-items-center rounded-lg bg-white/[.05] text-[var(--text-2)]">
                      <FolderGit2 className={`size-4 ${isSelected ? "text-sky-400" : ""}`} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-xs font-semibold text-[var(--text-0)]">
                          {project.name}
                        </span>
                        {isSelected ? (
                          <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-medium text-sky-300">
                            已聚焦
                          </span>
                        ) : (
                          <span className="rounded bg-white/[.06] px-1.5 py-0.5 text-[10px] text-[var(--text-4)]">
                            未勾选
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--text-3)]">
                        {project.workingDir || "~/"}
                      </div>
                    </div>
                    <div
                      className="flex shrink-0 items-center gap-1.5"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {projects.length > 1 && onDeleteProject && (
                        <Button
                          variant="ghost"
                          size="icon"
                          title="移除文件夹书签"
                          onClick={() => void onDeleteProject(project.id)}
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <div className="text-sm font-semibold">Per-Bot 专属渠道</div>
            <div className="text-xs text-[var(--text-3)]">
              微信 / 钉钉 / 飞书 / DevTailor 独立凭据与连接状态仅属于「{bot.name}」
            </div>
          </CardHeader>
          <CardContent className="grid gap-2 sm:grid-cols-2">
            {BOT_CHANNEL_TYPES.map((type) => {
              const catalog = getChannelMeta(type);
              const server = channels.find((c) => c.type === type);
              const configured = Boolean(server?.configured);
              const connected = Boolean(server?.connected);
              const allowlistCount = server?.allowlist?.length ?? 0;
              const Icon = getChannelIcon(type);
              return (
                <div
                  key={type}
                  className="flex items-center gap-3 rounded-lg border border-white/[.055] bg-white/[.018] p-3"
                >
                  <div className="grid size-9 shrink-0 place-items-center rounded-lg bg-white/[.05] text-[var(--text-2)]">
                    <Icon size={17} />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-semibold">{catalog.name}</span>
                      {allowlistCount > 0 && (
                        <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 font-mono text-[10px] text-indigo-300">
                          白名单 {allowlistCount}
                        </span>
                      )}
                    </div>
                    <div
                      className={`truncate text-[10px] ${
                        server?.status === "error" ? "text-red-400" : "text-[var(--text-4)]"
                      }`}
                      title={server?.lastError || server?.summary || catalog.description}
                    >
                      {server?.lastError || server?.summary || (configured ? "已绑定" : catalog.description)}
                    </div>
                  </div>
                  <span
                    className={`size-1.5 shrink-0 rounded-full ${
                      server?.status === "error"
                        ? "bg-red-400"
                        : connected
                          ? "bg-emerald-400"
                          : configured
                            ? "bg-amber-400"
                            : "bg-[var(--text-4)]"
                    }`}
                  />
                  {configured ? (
                    <div className="flex shrink-0 items-center gap-1">
                      <Button variant="outline" size="sm" onClick={() => onBind(type)}>
                        {type === "devtailor" ? (
                          <>
                            <Plus className="size-3" />
                            配对 / 管理
                          </>
                        ) : (
                          <>
                            <SlidersHorizontal className="size-3" />
                            管理
                          </>
                        )}
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        title={type === "devtailor" ? "解绑全部设备" : "解绑"}
                        onClick={() => onUnbind(type)}
                      >
                        <Unlink className="size-3.5" />
                      </Button>
                    </div>
                  ) : (
                    <Button variant="outline" size="sm" onClick={() => onBind(type)}>
                      <Link2 className="size-3" />
                      绑定
                    </Button>
                  )}
                </div>
              );
            })}
          </CardContent>
        </Card>
      </div>

      {onAddProject && (
        <FolderPickerModal
          open={pickerOpen}
          initialPath={bot.frameworkConfig.workingDir || "~/代码"}
          onClose={() => setPickerOpen(false)}
          onConfirm={onAddProject}
        />
      )}
    </div>
  );
}
