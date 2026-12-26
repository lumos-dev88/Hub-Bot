import { useCallback, useEffect, useState } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { CheckCircle2, ClipboardList, Layers, Lock, Mail, RefreshCw, Send, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  apiCreateSwarmTask,
  apiFetchBlackboard,
  apiFetchBotMailbox,
  apiFetchSwarmTasks,
  apiMarkBotMailRead,
  apiSendBotMail,
  type BlackboardResponse,
} from "./api";
import type {
  BotConfig,
  BotMailboxMessage,
  MailboxMessageKind,
  SwarmTaskRecord,
} from "./catalog";

interface BlackboardModalProps {
  open: boolean;
  workspaceId?: string;
  currentBot: BotConfig | null;
  allBots: BotConfig[];
  onClose: () => void;
  onAfterCollab?: () => Promise<void> | void;
}

export function BlackboardModal(props: BlackboardModalProps) {
  if (!props.open) return null;
  return <BlackboardModalBody {...props} />;
}

function BlackboardModalBody({
  workspaceId,
  currentBot,
  allBots,
  onClose,
  onAfterCollab,
}: BlackboardModalProps) {
  const [activeTab, setActiveTab] = useState<"mailbox" | "tasks" | "blackboard">("mailbox");
  const [blackboard, setBlackboard] = useState<BlackboardResponse>({ entries: [], writeLeases: [] });
  const [mails, setMails] = useState<BotMailboxMessage[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [tasks, setTasks] = useState<SwarmTaskRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");

  const peerBots = allBots.filter((b) => b.id !== currentBot?.id);
  const [mailTo, setMailTo] = useState(peerBots[0]?.id ?? "");
  const [mailKind, setMailKind] = useState<MailboxMessageKind>("assign");
  const [mailSubject, setMailSubject] = useState("");
  const [mailBody, setMailBody] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const [taskTitle, setTaskTitle] = useState("");
  const [taskDesc, setTaskDesc] = useState("");
  const [taskAssignee, setTaskAssignee] = useState(peerBots[0]?.id ?? currentBot?.id ?? "");

  const reloadAll = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [bb, taskRes, mailRes] = await Promise.all([
        apiFetchBlackboard(workspaceId),
        apiFetchSwarmTasks({ workspaceId }),
        currentBot
          ? apiFetchBotMailbox(currentBot.id, "all", 50)
          : Promise.resolve({ unreadCount: 0, messages: [] }),
      ]);
      setBlackboard(bb);
      setTasks(taskRes.tasks);
      setMails(mailRes.messages);
      setUnreadCount(mailRes.unreadCount);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [currentBot, workspaceId]);

  useEffect(() => {
    let active = true;
    void Promise.all([
      apiFetchBlackboard(workspaceId),
      apiFetchSwarmTasks({ workspaceId }),
      currentBot
        ? apiFetchBotMailbox(currentBot.id, "all", 50)
        : Promise.resolve({ unreadCount: 0, messages: [] }),
    ])
      .then(([bb, taskRes, mailRes]) => {
        if (!active) return;
        setBlackboard(bb);
        setTasks(taskRes.tasks);
        setMails(mailRes.messages);
        setUnreadCount(mailRes.unreadCount);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [currentBot, workspaceId]);

  async function handleSendMail() {
    if (!currentBot || !mailTo || !mailBody.trim()) return;
    setSubmitting(true);
    setError("");
    setFeedback("");
    try {
      const res = await apiSendBotMail(currentBot.id, {
        to: mailTo,
        kind: mailKind,
        subject: mailSubject.trim() || undefined,
        body: mailBody.trim(),
        guidedDirs: currentBot.selectedDirs,
      });
      setFeedback(
        res.autoWakeScheduled
          ? `已投递至「${res.message.toBotName}」收件箱并触发空闲自动唤醒 (hop=${res.message.hopCount})`
          : `已投递至「${res.message.toBotName}」收件箱 (${res.wakeSkippedReason ?? "未自动唤醒"})`,
      );
      setMailSubject("");
      setMailBody("");
      await reloadAll();
      await onAfterCollab?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleMarkAllRead() {
    if (!currentBot || unreadCount === 0) return;
    await apiMarkBotMailRead(currentBot.id);
    await reloadAll();
    await onAfterCollab?.();
  }

  async function handleCreateTask() {
    if (!taskTitle.trim() || !taskAssignee) return;
    setSubmitting(true);
    setError("");
    setFeedback("");
    try {
      const res = await apiCreateSwarmTask({
        callerBotId: "human",
        title: taskTitle.trim(),
        description: taskDesc.trim() || undefined,
        assignee: taskAssignee,
        guidedDirs: currentBot?.selectedDirs,
        notifyAssignee: true,
      });
      setFeedback(`已创建任务 ${res.task.id} 并邮件唤醒「${res.task.assigneeBotName}」`);
      setTaskTitle("");
      setTaskDesc("");
      await reloadAll();
      await onAfterCollab?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  const botNameById = new Map(allBots.map((b) => [b.id, b.name]));

  return (
    <DialogPrimitive.Root
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/25 backdrop-blur-sm data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content className="fixed left-1/2 top-1/2 z-50 flex max-h-[85vh] w-[min(672px,94vw)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-[22px] bg-white text-[#1D1D1F] shadow-[var(--sh-modal)] outline-none">
          <div className="flex items-center justify-between border-b border-border px-6 py-4">
            <div>
              <DialogPrimitive.Title className="text-base font-semibold tracking-normal">
                三层蜂群异步邮箱 & 任务看板
              </DialogPrimitive.Title>
              <DialogPrimitive.Description className="mt-0.5 text-xs text-muted-foreground">
                采用主流训练原生 `send_message` 异步收件箱 + 空闲自动唤醒（单链路 8 跳防乒乓上限）。
              </DialogPrimitive.Description>
            </div>
            <div className="flex items-center gap-1">
              <Button variant="ghost" size="icon" onClick={() => void reloadAll()} title="刷新">
                <RefreshCw className={`size-4 ${loading ? "animate-spin" : ""}`} />
              </Button>
              <DialogPrimitive.Close
                aria-label="关闭"
                className="p-1.5 text-muted-foreground transition-colors hover:text-foreground"
              >
                <X className="size-4" />
              </DialogPrimitive.Close>
            </div>
          </div>

        <div className="flex gap-1.5 border-b border-[#E8E8ED] bg-[#F5F5F7] px-6 py-2">
          <button
            type="button"
            onClick={() => setActiveTab("mailbox")}
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors ${
              activeTab === "mailbox"
                ? "bg-white text-[#1D1D1F] shadow-[var(--sh-card)]"
                : "text-[#6E6E73] hover:text-[#1D1D1F]"
            }`}
          >
            <Mail className="size-3.5" />
            <span className="num">异步邮箱 ({unreadCount} 未读)</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("tasks")}
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors ${
              activeTab === "tasks"
                ? "bg-white text-[#1D1D1F] shadow-[var(--sh-card)]"
                : "text-[#6E6E73] hover:text-[#1D1D1F]"
            }`}
          >
            <ClipboardList className="size-3.5" />
            <span className="num">蜂群任务板 ({tasks.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("blackboard")}
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors ${
              activeTab === "blackboard"
                ? "bg-white text-[#1D1D1F] shadow-[var(--sh-card)]"
                : "text-[#6E6E73] hover:text-[#1D1D1F]"
            }`}
          >
            <Layers className="size-3.5" />
            <span className="num">共享黑板 ({blackboard.entries.length})</span>
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-6">
          {error && (
            <div className="rounded-xl bg-[#FFF0F1] px-4 py-3 text-xs text-[#D70015]">
              {error}
            </div>
          )}
          {feedback && (
            <div className="rounded-xl bg-[#EEF5FE] px-4 py-3 text-xs text-[#0066CC]">
              {feedback}
            </div>
          )}

          {activeTab === "mailbox" && (
            <>
              {currentBot && peerBots.length > 0 && (
                <div className="space-y-2.5 rounded-xl bg-[#F5F5F7] p-3.5">
                  <div className="text-xs font-semibold">
                    从「{currentBot.name}」投递异步邮件（空闲自动唤醒目标岗位）
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Select value={mailTo} onValueChange={setMailTo}>
                      <SelectTrigger
                        aria-label="选择收件方 Bot"
                        className="h-8 w-auto min-w-[148px] border border-border bg-white px-2.5 text-xs hover:bg-white"
                      >
                        <SelectValue placeholder="选择收件方" />
                      </SelectTrigger>
                      <SelectContent>
                        {peerBots.map((b) => (
                          <SelectItem key={b.id} value={b.id}>
                            {b.name} (
                            {b.tier === "leader"
                              ? "L1 领导人"
                              : b.tier === "lead"
                                ? "L2 负责人"
                                : "L3 员工"}
                            )
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <Select
                      value={mailKind}
                      onValueChange={(val) => setMailKind(val as MailboxMessageKind)}
                    >
                      <SelectTrigger
                        aria-label="选择邮件类型"
                        className="h-8 w-auto min-w-[140px] border border-border bg-white px-2.5 text-xs hover:bg-white"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="assign">assign · 任务委派</SelectItem>
                        <SelectItem value="ask">ask · 请求协助</SelectItem>
                        <SelectItem value="proposal">proposal · 方案提案</SelectItem>
                        <SelectItem value="report">report · 完工汇报</SelectItem>
                        <SelectItem value="notice">notice · 通知备忘</SelectItem>
                      </SelectContent>
                    </Select>
                    <Input
                      value={mailSubject}
                      onChange={(e) => setMailSubject(e.target.value)}
                      placeholder="邮件主题（可选）"
                      className="h-8 flex-1 text-xs"
                    />
                  </div>
                  <div className="flex gap-2">
                    <Input
                      value={mailBody}
                      onChange={(e) => setMailBody(e.target.value)}
                      placeholder="输入邮件正文（目标、文件路径与验收要求）"
                      className="text-xs"
                    />
                    <Button
                      size="sm"
                      disabled={submitting || !mailBody.trim() || !mailTo}
                      onClick={() => void handleSendMail()}
                    >
                      <Send className="size-3.5" />
                      投递
                    </Button>
                  </div>
                </div>
              )}

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <div className="font-mono text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    「{currentBot?.name ?? "-"}」收件箱 ({mails.length})
                  </div>
                  {unreadCount > 0 && (
                    <button
                      type="button"
                      onClick={() => void handleMarkAllRead()}
                      className="inline-flex items-center gap-1 text-xs font-medium text-[#0066CC] hover:underline"
                    >
                      <CheckCircle2 className="size-3.5" />
                      全部标为已读
                    </button>
                  )}
                </div>
                {mails.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-[#D2D2D7] p-4 text-center text-xs text-[#6E6E73]">
                    收件箱为空。上级或同组 Agent 调用 `send_message` 后信件将落盘并自动唤醒处理。
                  </div>
                ) : (
                  <div className="space-y-2">
                    {[...mails].reverse().map((m) => (
                      <div
                        key={m.id}
                        className={`space-y-1 rounded-xl p-3.5 ${
                          m.status === "unread"
                            ? "bg-[#EEF5FE]"
                            : "bg-[#F5F5F7]"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-[11px] font-semibold text-[#0066CC]">
                            [{m.kind.toUpperCase()}] {m.fromBotName} → {m.toBotName} (hop {m.hopCount})
                          </span>
                          <span className="text-[11px] text-[#6E6E73]">
                            {m.status === "unread" ? "● 未读" : "已读"} ·{" "}
                            {new Date(m.ts).toLocaleTimeString("zh-CN")}
                          </span>
                        </div>
                        <div className="text-xs font-semibold text-[#1D1D1F]">{m.subject}</div>
                        <div className="whitespace-pre-wrap text-xs text-[#424245]">
                          {m.body}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}

          {activeTab === "tasks" && (
            <>
              {allBots.length > 0 && (
                <div className="space-y-2 rounded-xl bg-[#F5F5F7] p-3.5">
                  <div className="text-xs font-semibold">创建并派发蜂群任务（自动邮件唤醒执行人）</div>
                  <div className="flex gap-2">
                    <Select value={taskAssignee} onValueChange={setTaskAssignee}>
                      <SelectTrigger
                        aria-label="选择任务执行人"
                        className="h-8 w-auto min-w-[140px] border border-border bg-white px-2.5 text-xs hover:bg-white"
                      >
                        <SelectValue placeholder="选择执行人" />
                      </SelectTrigger>
                      <SelectContent>
                        {allBots.map((b) => (
                          <SelectItem key={b.id} value={b.id}>
                            {b.name} ({b.tier === "leader" ? "L1" : b.tier === "lead" ? "L2" : "L3"})
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <Input
                      value={taskTitle}
                      onChange={(e) => setTaskTitle(e.target.value)}
                      placeholder="任务标题"
                      className="h-8 flex-1 text-xs"
                    />
                  </div>
                  <div className="flex gap-2">
                    <Input
                      value={taskDesc}
                      onChange={(e) => setTaskDesc(e.target.value)}
                      placeholder="任务详情与验收要求（可选）"
                      className="text-xs"
                    />
                    <Button
                      size="sm"
                      disabled={submitting || !taskTitle.trim() || !taskAssignee}
                      onClick={() => void handleCreateTask()}
                    >
                      派单
                    </Button>
                  </div>
                </div>
              )}

              {tasks.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[#D2D2D7] p-4 text-center text-xs text-[#6E6E73]">
                  暂无任务。L1 领导人或 L2 负责人可通过 `create_team_task` 创建并自动唤醒员工。
                </div>
              ) : (
                <div className="space-y-2">
                  {tasks.map((t) => (
                    <div
                      key={t.id}
                      className="space-y-1.5 rounded-xl bg-[#F5F5F7] p-3.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-[#1D1D1F]">
                          {t.title}{" "}
                          <span className="font-mono text-[11px] text-[#6E6E73]">({t.id})</span>
                        </span>
                        <span className="rounded-full bg-[#EEF5FE] px-2.5 py-0.5 font-mono text-[11px] text-[#0066CC]">
                          {t.status}
                        </span>
                      </div>
                      <div className="text-[11px] text-[#6E6E73]">
                        {t.creatorBotName} → 执行人：{t.assigneeBotName} · 唤醒跳数：{t.wakeHopsUsed}
                      </div>
                      {t.description && (
                        <div className="whitespace-pre-wrap text-xs text-[#424245]">
                          {t.description}
                        </div>
                      )}
                      {t.resultSummary && (
                        <div className="rounded-lg bg-white px-3 py-2 text-xs text-[#424245] shadow-[var(--sh-card)]">
                          结论：{t.resultSummary}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          {activeTab === "blackboard" && (
            <>
              <div className="space-y-2 rounded-xl bg-[#F5F5F7] p-3.5">
                <div className="flex items-center gap-1.5 font-mono text-[11px] font-semibold uppercase tracking-wider text-[#6E6E73]">
                  <Lock className="size-3.5" />
                  <span>目录写租约 (Active Write Leases)</span>
                </div>
                {blackboard.writeLeases.length === 0 ? (
                  <div className="text-xs text-[#6E6E73]">当前无活跃写锁，所有目录空闲。</div>
                ) : (
                  <div className="space-y-1.5">
                    {blackboard.writeLeases.map((lease) => (
                      <div
                        key={`${lease.holderBotId}:${lease.dir}`}
                        className="flex items-center justify-between gap-2 rounded-lg bg-white px-3 py-1.5 text-xs"
                      >
                        <span className="truncate font-mono">{lease.dir}</span>
                        <span className="shrink-0 rounded-full bg-[#EEF5FE] px-2.5 py-0.5 text-[11px] text-[#0066CC]">
                          {botNameById.get(lease.holderBotId) ?? lease.holderBotId} 持有中
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {blackboard.entries.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[#D2D2D7] p-4 text-center text-xs text-[#6E6E73]">
                  暂无共享黑板条目。
                </div>
              ) : (
                <div className="space-y-2">
                  {blackboard.entries.map((entry) => (
                    <div
                      key={entry.key}
                      className="space-y-1.5 rounded-xl bg-[#F5F5F7] p-3.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-xs font-semibold text-[#1D1D1F]">{entry.key}</span>
                        <span className="text-[11px] text-[#6E6E73]">
                          {entry.authorBotName} · {new Date(entry.updatedAt).toLocaleTimeString("zh-CN")}
                        </span>
                      </div>
                      <div className="whitespace-pre-wrap text-xs text-[#424245]">
                        {entry.content}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
