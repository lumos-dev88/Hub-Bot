import { useMemo, useState } from "react";
import {
  Check,
  FolderGit2,
  Inbox,
  LayoutList,
  Plus,
  Send,
  Settings2,
  Trash2,
  Unlink,
  X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Empty, EmptyDescription, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useDesktopStore } from "@/features/desktop/useDesktopStore";
import type { ServerBotChannel } from "../bots/api";
import {
  CHANNEL_CATALOG,
  formatModelLabel,
  getFrameworkMeta,
  type BotChannelType,
  type BotConfig,
} from "../bots/catalog";
import { getChannelIcon } from "../bots/channelIcons";
import { BotMemoryTab } from "./BotMemoryTab";

export type BotContextDrawerTab = "needs-you" | "roadmap" | "memory" | "context";

export interface BotContextDrawerProps {
  workspaceId: string;
  bot: BotConfig;
  channels: ServerBotChannel[];
  requestedTab?: { tab: BotContextDrawerTab; seq: number } | null;
  onClose: () => void;
  onToggleProject: (projectId: string) => void;
  onDeleteProject?: (projectId: string) => void;
  onSetSelectedProjects?: (ids: string[]) => void;
  onOpenAddFolder: () => void;
  onOpenBindChannel: (type: BotChannelType) => void;
  onUnbindChannel?: (type: BotChannelType) => void;
  onOpenEdit: () => void;
  onNavigateToActions: () => void;
  onNavigateToTableRow: (tableId: string, rowId: string) => void;
}

/**
 * Orca-inspired collapsible right context panel styled strictly in Apple `suzhe-ui` tokens:
 *   - `#F5F5F7` panel surface with 1px `#E8E8ED` hairline seam (no outer card gap)
 *   - White cards (`#FFFFFF` + `--sh-card`) on gray surface
 *   - Inline Needs-You quick replies, linked Roadmap rows, and Directories/Channels controls
 */
export function BotContextDrawer({
  workspaceId,
  bot,
  channels,
  requestedTab = null,
  onClose,
  onToggleProject,
  onDeleteProject,
  onSetSelectedProjects,
  onOpenAddFolder,
  onOpenBindChannel,
  onUnbindChannel,
  onOpenEdit,
  onNavigateToActions,
  onNavigateToTableRow,
}: BotContextDrawerProps) {
  const [manualTab, setManualTab] = useState<{
    tab: BotContextDrawerTab;
    reqSeq: number;
  }>({ tab: "needs-you", reqSeq: 0 });
  const reqSeq = requestedTab?.seq ?? 0;
  const tab: BotContextDrawerTab =
    requestedTab && reqSeq > manualTab.reqSeq ? requestedTab.tab : manualTab.tab;
  const [replyDraftById, setReplyDraftById] = useState<Record<string, string>>({});
  const [sendingActionId, setSendingActionId] = useState<string | null>(null);

  const actionsPreview = useDesktopStore((s) => s.actionsPreview);
  const replyToActionItem = useDesktopStore((s) => s.replyToActionItem);
  const selectedTableId = useDesktopStore((s) => s.selectedTableId);
  const selectedTableRows = useDesktopStore((s) => s.selectedTableRows);

  const activeActions = useMemo(
    () => actionsPreview.filter((a) => !a.archivedAt),
    [actionsPreview],
  );
  const botActions = useMemo(
    () => activeActions.filter((a) => a.fromBotId === bot.id),
    [activeActions, bot.id],
  );
  const displayedActions = botActions.length > 0 ? botActions : activeActions.slice(0, 5);

  const botRows = useMemo(() => {
    const owned = selectedTableRows.filter((r) => r.ownerBotId === bot.id);
    return owned.length > 0
      ? owned
      : selectedTableRows.filter((r) => r.statusSemantic !== "done").slice(0, 8);
  }, [selectedTableRows, bot.id]);

  const selectedDirSet = useMemo(
    () => new Set(bot.selectedProjectIds ?? []),
    [bot.selectedProjectIds],
  );
  const channelByType = useMemo(
    () => new Map(channels.map((c) => [c.type, c])),
    [channels],
  );
  const fw = getFrameworkMeta(bot.framework);
  const modelName = formatModelLabel(
    bot.framework,
    bot.frameworkConfig.model || bot.currentModelId,
    bot.availableModels,
  );

  async function handleQuickReply(actionId: string, text: string) {
    const trimmed = text.trim();
    if (!trimmed || sendingActionId) return;
    setSendingActionId(actionId);
    try {
      await replyToActionItem(workspaceId, actionId, { text: trimmed, archive: true });
      setReplyDraftById((prev) => ({ ...prev, [actionId]: "" }));
    } finally {
      setSendingActionId(null);
    }
  }

  return (
    <aside
      aria-label={`${bot.name} 上下文面板`}
      className="flex h-full w-[336px] shrink-0 flex-col border-l border-[#E8E8ED] bg-[#F5F5F7]"
    >
      <Tabs
        value={tab}
        onValueChange={(next) =>
          setManualTab({ tab: next as BotContextDrawerTab, reqSeq })
        }
        className="flex min-h-0 flex-1 flex-col gap-0"
      >
        {/* Header + Apple segmented control */}
        <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-[#E8E8ED] px-3">
          <TabsList className="min-w-0 text-[11.5px]">
            {(
              [
                { id: "needs-you", label: "待处理", count: botActions.length },
                { id: "roadmap", label: "规划", count: botRows.length },
                { id: "memory", label: "记忆", count: 0 },
                { id: "context", label: "详情", count: 0 },
              ] as const
            ).map((item) => (
              <TabsTrigger
                key={item.id}
                value={item.id}
                className="shrink-0 gap-1 px-2 py-1 text-[11.5px]"
              >
                <span>{item.label}</span>
                {item.count > 0 && (
                  <span
                    className={`tabular-nums text-[10px] ${
                      item.id === "needs-you" ? "text-[#B64400]" : "text-[#86868B]"
                    }`}
                  >
                    {item.count}
                  </span>
                )}
              </TabsTrigger>
            ))}
          </TabsList>

          <button
            type="button"
            aria-label="收起上下文面板"
            title="收起面板"
            onClick={onClose}
            className="shrink-0 cursor-pointer p-1 text-[#86868B] transition-colors hover:text-[#1D1D1F]"
          >
            <X className="size-4" />
          </button>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          <TabsContent value="needs-you" className="mt-0 flex flex-col gap-3">
            <div className="flex items-center justify-between px-0.5 text-[11px] text-[#6E6E73]">
              <span>
                {botActions.length > 0
                  ? `${bot.name} 待你拍板 / 验收`
                  : "本项目待处理事项"}
              </span>
              <button
                type="button"
                onClick={onNavigateToActions}
                className="cursor-pointer text-[#0066CC] hover:underline"
              >
                全部 →
              </button>
            </div>

            {displayedActions.length === 0 ? (
              <Empty className="rounded-[12px] border-none bg-white px-4 py-6 shadow-[var(--sh-card)]">
                <EmptyMedia className="size-9 rounded-xl bg-[#F5F5F7]">
                  <Inbox className="size-4 text-[#86868B]" />
                </EmptyMedia>
                <EmptyTitle className="text-[12.5px]">暂无待处理项</EmptyTitle>
                <EmptyDescription className="text-[11.5px]">
                  需要你拍板或验收时会自动浮现于此。
                </EmptyDescription>
              </Empty>
            ) : (
              displayedActions.map((item) => {
                const draft = replyDraftById[item.id] ?? "";
                const busy = sendingActionId === item.id;
                const badgeLabel =
                  item.category === "decision"
                    ? "待拍板"
                    : item.category === "review"
                      ? "待验收"
                      : "知会";
                const badgeVariant =
                  item.category === "decision"
                    ? "warning"
                    : item.category === "review"
                      ? "info"
                      : "secondary";

                return (
                  <div
                    key={item.id}
                    className="rounded-[12px] bg-white p-3 shadow-[var(--sh-card)]"
                  >
                    <div className="flex items-center gap-1.5">
                      <Badge variant={badgeVariant} className="text-[10px]">
                        {badgeLabel}
                      </Badge>
                      <span className="truncate text-[11px] text-[#86868B]">
                        {item.fromBotName}
                      </span>
                    </div>
                    <p className="mt-1.5 text-[13px] font-semibold leading-snug text-[#1D1D1F]">
                      {item.subject}
                    </p>
                    {item.body && (
                      <p className="mt-1 line-clamp-3 whitespace-pre-wrap text-[12px] leading-relaxed text-[#6E6E73]">
                        {item.body}
                      </p>
                    )}

                    {/* Orca-style one-click quick reply pills */}
                    {item.quickReplies && item.quickReplies.length > 0 && (
                      <div className="mt-2.5 flex flex-wrap gap-1.5">
                        {item.quickReplies.map((reply) => (
                          <button
                            key={reply}
                            type="button"
                            disabled={busy}
                            onClick={() => void handleQuickReply(item.id, reply)}
                            className="cursor-pointer rounded-full bg-[#F5F5F7] px-2.5 py-1 text-[11.5px] font-medium text-[#1D1D1F] transition-colors hover:bg-[#0071E3] hover:text-white disabled:opacity-50"
                          >
                            {reply}
                          </button>
                        ))}
                      </div>
                    )}

                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void handleQuickReply(item.id, draft);
                      }}
                      className="mt-2 flex items-center gap-1.5"
                    >
                      <input
                        value={draft}
                        disabled={busy}
                        onChange={(e) =>
                          setReplyDraftById((prev) => ({ ...prev, [item.id]: e.target.value }))
                        }
                        placeholder="输入回复并归档…"
                        className="h-7 min-w-0 flex-1 rounded-full bg-[#F5F5F7] px-2.5 text-[11.5px] text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:ring-2 focus:ring-[#0071E3]"
                      />
                      <button
                        type="submit"
                        disabled={busy || !draft.trim()}
                        aria-label="发送回复"
                        className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-full bg-[#0071E3] text-white transition-colors hover:bg-[#0077ED] disabled:bg-[#D2D2D7]"
                      >
                        <Send className="size-3" />
                      </button>
                    </form>
                  </div>
                );
              })
            )}
          </TabsContent>

          <TabsContent value="roadmap" className="mt-0 flex flex-col gap-3">
            <div className="px-0.5 text-[11px] text-[#6E6E73]">
              关联多维规划条目（{botRows.length}）
            </div>
            {botRows.length === 0 ? (
              <Empty className="rounded-[12px] border-none bg-white px-4 py-6 shadow-[var(--sh-card)]">
                <EmptyMedia className="size-9 rounded-xl bg-[#F5F5F7]">
                  <LayoutList className="size-4 text-[#86868B]" />
                </EmptyMedia>
                <EmptyTitle className="text-[12.5px]">暂无关联条目</EmptyTitle>
                <EmptyDescription className="text-[11.5px]">
                  归属该 Agent 或由其承接子单的规划项会显示在这里。
                </EmptyDescription>
              </Empty>
            ) : (
              botRows.map((row) => (
                <button
                  key={row.id}
                  type="button"
                  onClick={() => {
                    if (selectedTableId) {
                      onNavigateToTableRow(selectedTableId, row.id);
                    }
                  }}
                  className="block w-full cursor-pointer rounded-[12px] bg-white p-3 text-left shadow-[var(--sh-card)] transition-shadow hover:shadow-[var(--sh-card-h)]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[11px] font-medium text-[#86868B]">
                      {row.code}
                    </span>
                    <div className="flex items-center gap-1.5">
                      {row.linkedTasksSummary.total > 0 && (
                        <span className="text-[11px] tabular-nums text-[#0066CC]">
                          {row.linkedTasksSummary.completed}/{row.linkedTasksSummary.total} 子单
                        </span>
                      )}
                      <Badge variant="secondary" className="px-1.5 text-[10px]">
                        {row.statusLabel}
                      </Badge>
                    </div>
                  </div>
                  <p className="mt-1 text-[13px] font-medium leading-snug text-[#1D1D1F]">
                    {row.title}
                  </p>
                </button>
              ))
            )}
          </TabsContent>

          <TabsContent value="memory" className="mt-0">
            <BotMemoryTab bot={bot} />
          </TabsContent>

          <TabsContent value="context" className="mt-0 flex flex-col gap-3">
            {/* Runtime & Model card */}
            <div className="rounded-[12px] bg-white p-3 shadow-[var(--sh-card)]">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold text-[#86868B]">运行时配置</span>
                <button
                  type="button"
                  onClick={onOpenEdit}
                  className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-[#0066CC] hover:underline"
                >
                  <Settings2 className="size-3" />
                  <span>编辑</span>
                </button>
              </div>
              <div className="mt-2 flex flex-col gap-1 text-[12px]">
                <div className="flex justify-between gap-2">
                  <span className="text-[#6E6E73]">框架</span>
                  <span className="font-medium text-[#1D1D1F]">{fw.name}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-[#6E6E73]">模型</span>
                  <span className="truncate font-mono text-[11.5px] text-[#1D1D1F]">
                    {modelName || "默认"}
                  </span>
                </div>
                {bot.frameworkConfig.workingDir && (
                  <div className="flex justify-between gap-2">
                    <span className="shrink-0 text-[#6E6E73]">默认目录</span>
                    <span className="truncate font-mono text-[11px] text-[#424245]">
                      {bot.frameworkConfig.workingDir}
                    </span>
                  </div>
                )}
              </div>
            </div>

            {/* Guided Directories */}
            <div className="rounded-[12px] bg-white p-3 shadow-[var(--sh-card)]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold text-[#86868B]">引导目录</span>
                <div className="flex items-center gap-2.5">
                  {selectedDirSet.size > 0 && onSetSelectedProjects && (
                    <button
                      type="button"
                      title="清空已勾选目录并切回全局访问"
                      onClick={() => onSetSelectedProjects([])}
                      className="cursor-pointer text-[11px] text-[#6E6E73] transition-colors hover:text-[#1D1D1F]"
                    >
                      清空
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={onOpenAddFolder}
                    className="inline-flex cursor-pointer items-center gap-0.5 text-[11px] text-[#0066CC] hover:underline"
                  >
                    <Plus className="size-3" />
                    <span>添加</span>
                  </button>
                </div>
              </div>
              <div className="mt-2 flex flex-col gap-1">
                {(bot.projects ?? []).length === 0 ? (
                  <p className="text-[11.5px] text-[#86868B]">未限定目录（默认全局访问）</p>
                ) : (
                  (bot.projects ?? []).map((p) => {
                    const checked = selectedDirSet.has(p.id);
                    const canRemoveBookmark =
                      (bot.projects ?? []).length > 1 && Boolean(onDeleteProject);
                    return (
                      <div
                        key={p.id}
                        className={`flex items-center gap-1 rounded-[8px] transition-colors ${
                          checked ? "bg-[#EEF5FE]" : "hover:bg-[#F5F5F7]"
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => onToggleProject(p.id)}
                          className={`flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-2 py-1.5 text-left text-[12px] ${
                            checked ? "text-[#0066CC]" : "text-[#424245]"
                          }`}
                        >
                          {checked ? (
                            <Check className="size-3.5 shrink-0 text-[#0071E3]" />
                          ) : (
                            <FolderGit2 className="size-3.5 shrink-0 text-[#86868B]" />
                          )}
                          <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">
                            {p.name}
                          </span>
                        </button>
                        {canRemoveBookmark && (
                          <button
                            type="button"
                            aria-label={`移除目录 ${p.name}`}
                            title={`移除书签 ${p.name}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onDeleteProject?.(p.id);
                            }}
                            className="mr-1 grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-[#86868B] transition-colors hover:bg-black/[0.06] hover:text-[#D70015]"
                          >
                            <Trash2 className="size-3" />
                          </button>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>

            {/* Bound Channels */}
            <div className="rounded-[12px] bg-white p-3 shadow-[var(--sh-card)]">
              <div className="text-[11px] font-semibold text-[#86868B]">专属渠道</div>
              <div className="mt-2 flex flex-col gap-1">
                {CHANNEL_CATALOG.map((ch) => {
                  const state = channelByType.get(ch.id);
                  const Icon = getChannelIcon(ch.id);
                  const configured = Boolean(state?.configured);
                  return (
                    <div
                      key={ch.id}
                      className="flex items-center gap-1 rounded-[8px] transition-colors hover:bg-[#F5F5F7]"
                    >
                      <button
                        type="button"
                        onClick={() => onOpenBindChannel(ch.id)}
                        className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 px-2 py-1.5 text-left text-[12px]"
                      >
                        <span className="flex items-center gap-2 text-[#1D1D1F]">
                          <Icon size={13} />
                          <span>{ch.name}</span>
                        </span>
                        <span
                          className={`text-[11px] ${
                            state?.lastError
                              ? "text-[#D70015]"
                              : configured
                                ? "text-[#0066CC]"
                                : "text-[#86868B]"
                          }`}
                        >
                          {state?.lastError ? "异常" : configured ? "已绑定" : "配置"}
                        </span>
                      </button>
                      {configured && onUnbindChannel && (
                        <button
                          type="button"
                          aria-label={`解绑 ${ch.name}`}
                          title={`解绑 ${ch.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onUnbindChannel(ch.id);
                          }}
                          className="mr-1 grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-[#86868B] transition-colors hover:bg-[#FFF0F1] hover:text-[#D70015]"
                        >
                          <Unlink className="size-3" />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </TabsContent>
        </div>
      </Tabs>
    </aside>
  );
}
