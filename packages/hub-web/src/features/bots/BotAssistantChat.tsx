import { useCallback, useMemo } from "react";
import {
  AssistantRuntimeProvider,
  CompositeAttachmentAdapter,
  SimpleImageAttachmentAdapter,
  SimpleTextAttachmentAdapter,
  useExternalStoreRuntime,
  type AppendMessage,
  type ThreadMessageLike,
} from "@assistant-ui/react";
import { ArrowRightLeft, FolderGit2, Plus, X } from "lucide-react";
import { Thread } from "@/components/assistant-ui/elements/thread.aui";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { BotMessage, BotMessageToolCall, BotProject } from "./catalog";
import type {
  BotLiveToolItem,
  BotStreamViewState,
  BotWsConnectionState,
} from "./useBotsStore";

export type { BotLiveToolItem, BotStreamViewState, BotWsConnectionState } from "./useBotsStore";

interface Props {
  botName: string;
  messages: BotMessage[];
  projects?: BotProject[];
  selectedProjectIds?: string[];
  isLoading?: boolean;
  isDisabled?: boolean;
  activeStream?: BotStreamViewState;
  connectionState?: BotWsConnectionState;
  onSend: (text: string) => void;
  onInterrupt: () => void;
  onRefetch?: () => Promise<void> | void;
  onToggleProject?: (projectId: string) => void;
  onClearProjects?: () => void;
  onOpenAddFolder?: () => void;
  onOpenBlackboard?: () => void;
}

const attachmentAdapter = new CompositeAttachmentAdapter([
  new SimpleTextAttachmentAdapter(),
  new SimpleImageAttachmentAdapter(),
]);

const DEFAULT_SUGGESTIONS = [
  { title: "检查当前作用域", label: "确认模型与已选文件夹", prompt: "介绍一下你当前的模型、连续会话状态和允许编辑的文件夹范围" },
  { title: "团队组织与任务看板", label: "查看三层团队与待办任务", prompt: "调用 get_org_chart 查看当前三层团队组织架构、汇报关系与任务看板状态" },
];

function toToolCallPart(tool: BotMessageToolCall | BotLiveToolItem) {
  const args: Record<string, string | number> = {};
  if (tool.summary) args.text = tool.summary;
  if (tool.durationMs !== undefined) args.durationMs = tool.durationMs;
  const isRunning = tool.status === "running";
  return {
    type: "tool-call" as const,
    toolCallId: tool.toolId,
    toolName: /send_channel_reply/i.test(tool.name) ? "send_channel_reply" : tool.name,
    args,
    argsText: JSON.stringify(args),
    ...(isRunning
      ? {}
      : {
          result:
            tool.status === "error"
              ? { ok: false, error: tool.summary ?? "tool failed" }
              : {
                  ok: true,
                  ...(tool.summary ? { delivered: tool.summary } : {}),
                  ...(tool.durationMs !== undefined ? { durationMs: tool.durationMs } : {}),
                },
          isError: tool.status === "error",
        }),
  };
}

function extractAppendText(message: AppendMessage): string {
  const chunks: string[] = [];
  for (const part of message.content) {
    if (part.type === "text" && part.text.trim()) {
      chunks.push(part.text.trim());
    }
  }
  for (const attachment of message.attachments ?? []) {
    const attTexts = (attachment.content ?? [])
      .filter((p) => p.type === "text")
      .map((p) => p.text.trim())
      .filter(Boolean);
    if (attTexts.length > 0) {
      chunks.push(`[附件: ${attachment.name}]\n${attTexts.join("\n")}`);
    } else if (attachment.name) {
      chunks.push(`[附件: ${attachment.name} (${attachment.type})]`);
    }
  }
  return chunks.join("\n\n").trim();
}

export function BotAssistantChat({
  messages,
  projects = [],
  selectedProjectIds = [],
  isLoading = false,
  isDisabled = false,
  activeStream,
  onSend,
  onInterrupt,
  onRefetch,
  onToggleProject,
  onClearProjects,
  onOpenAddFolder,
  onOpenBlackboard,
}: Props) {
  const selectedSet = useMemo(() => new Set(selectedProjectIds), [selectedProjectIds]);

  const threadMessages = useMemo<ThreadMessageLike[]>(() => {
    const mapped = messages.map((message): ThreadMessageLike => {
      const isAssistant = message.role === "bot";
      const isError = isAssistant && message.meta === "error";
      const isLegacyChannelSend =
        isAssistant && !message.tools?.length && Boolean(message.meta?.startsWith("channel_send"));

      const tools: BotMessageToolCall[] = isLegacyChannelSend
        ? [{ toolId: `legacy-${message.id}`, name: "send_channel_reply", status: "done", summary: message.text }]
        : (message.tools ?? []);

      const formatUserMessage = (): string => {
        const parts: string[] = [];
        if (message.collab) {
          const modeLabel = message.collab.mode === "consult" ? "只读咨询" : "委托修改";
          parts.push(`⇄ 跨 Bot 协同（来自 ${message.collab.peerBotName} · ${modeLabel}）`);
        }
        if (message.text.trim()) parts.push(message.text.trim());
        const ctx = message.context;
        if (ctx) {
          if (ctx.marks && ctx.marks.length > 0) {
            const markLines = ctx.marks.map((mk) => {
              const target = mk.desc || mk.selector;
              return mk.annotation ? `#${mk.index} [${target}] ${mk.annotation}` : `#${mk.index} [${target}]`;
            });
            parts.push(markLines.join("\n"));
          }
          if (ctx.references && ctx.references.length > 0) {
            const refLines = ctx.references.map((rf) => {
              const target = rf.title || rf.selector || rf.url || "参考元素";
              return rf.note ? `参考 [${target}] ${rf.note}` : `参考 [${target}]`;
            });
            parts.push(refLines.join("\n"));
          }
          if (ctx.imageCount && ctx.imageCount > 0) {
            parts.push(`[附带 ${ctx.imageCount} 张图片]`);
          }
          if (ctx.pageUrl) {
            parts.push(`页面：${ctx.pageUrl}`);
          }
        }
        return parts.join("\n");
      };

      const bodyText = isAssistant ? (isLegacyChannelSend ? "" : message.text) : formatUserMessage();
      const content = [
        ...(isAssistant && message.reasoning ? [{ type: "reasoning" as const, text: message.reasoning }] : []),
        ...tools.map(toToolCallPart),
        ...(bodyText ? [{ type: "text" as const, text: bodyText }] : []),
      ];

      return {
        id: message.id,
        role: isAssistant ? "assistant" : "user",
        createdAt: message.ts ? new Date(message.ts) : new Date(),
        ...(isAssistant
          ? {
              status: isError
                ? ({ type: "incomplete", reason: "error", error: message.text } as const)
                : ({ type: "complete", reason: "stop" } as const),
            }
          : {}),
        content: content.length > 0 ? content : [{ type: "text" as const, text: "" }],
      };
    });

    if (activeStream?.isStreaming) {
      const streamParts = [
        ...(activeStream.reasoning ? [{ type: "reasoning" as const, text: activeStream.reasoning }] : []),
        ...activeStream.tools.map(toToolCallPart),
        ...(activeStream.text ? [{ type: "text" as const, text: activeStream.text }] : []),
      ];
      mapped.push({
        id: "active-stream",
        role: "assistant",
        status: { type: "running" },
        content: streamParts.length > 0 ? streamParts : [{ type: "text" as const, text: "" }],
      });
    }

    return mapped;
  }, [messages, activeStream]);

  const handleReload = useCallback(
    async (parentId: string | null) => {
      const parentUser = parentId
        ? messages.find((m) => m.id === parentId && m.role === "user")
        : [...messages].reverse().find((m) => m.role === "user");
      const text = parentUser?.text?.trim();
      if (text) onSend(text);
    },
    [messages, onSend],
  );

  const handleEdit = useCallback(
    async (message: AppendMessage) => {
      const text = extractAppendText(message);
      if (text) onSend(text);
    },
    [onSend],
  );

  const runtime = useExternalStoreRuntime({
    messages: threadMessages,
    convertMessage: (message) => message,
    isLoading,
    isDisabled,
    isRunning: Boolean(activeStream?.isStreaming),
    suggestions: DEFAULT_SUGGESTIONS,
    adapters: {
      attachments: attachmentAdapter,
    },
    onNew: async (message) => {
      const text = extractAppendText(message);
      if (text) onSend(text);
    },
    onEdit: handleEdit,
    onReload: handleReload,
    onCancel: async () => onInterrupt(),
    onRefetchThread: async () => {
      await onRefetch?.();
    },
  });

  return (
    <TooltipProvider>
      <AssistantRuntimeProvider runtime={runtime}>
        <div className="relative flex h-full min-h-0 flex-col bg-background text-foreground">
          {isDisabled && (
            <div className="border-b border-border bg-muted/40 px-4 py-2 text-center text-xs text-muted-foreground">
              该 Agent 当前已暂停，请右键侧栏节点（或点击右上角头像）启动后再发送消息。
            </div>
          )}
          {activeStream?.isStreaming && activeStream.statusLabel && (
            <div
              role="status"
              className="flex items-center justify-center gap-2 border-b border-border bg-muted/30 px-4 py-1.5 text-xs text-muted-foreground"
            >
              <span className="size-1.5 rounded-full bg-sky-400 animate-pulse" />
              <span>{activeStream.statusLabel}</span>
            </div>
          )}
          <div className="min-h-0 flex-1 overflow-hidden">
            <Thread />
          </div>
          {(projects.length > 0 || onOpenAddFolder) && (
            <div className="border-t border-border/60 bg-muted/20 px-4 py-2">
              <div className="mx-auto flex max-w-3xl flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] font-medium text-muted-foreground">作用目录</span>
                  {projects.map((p) => {
                    const checked = selectedSet.has(p.id);
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => onToggleProject?.(p.id)}
                        title={p.workingDir || "~/"}
                        className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-mono text-[11px] transition-colors ${
                          checked
                            ? "bg-background text-foreground shadow-sm ring-1 ring-sky-500/40"
                            : "bg-muted/60 text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        <FolderGit2 className={`size-3 ${checked ? "text-sky-400" : "opacity-50"}`} />
                        <span>{p.name}</span>
                        {checked && <X className="size-2.5 opacity-60" />}
                      </button>
                    );
                  })}
                  {onOpenAddFolder && (
                    <button
                      type="button"
                      onClick={onOpenAddFolder}
                      className="inline-flex items-center gap-0.5 rounded-full bg-muted/60 px-2.5 py-0.5 text-[11px] text-sky-400 transition-colors hover:bg-muted"
                    >
                      <Plus className="size-3" />
                      <span>选择文件夹</span>
                    </button>
                  )}
                  {selectedProjectIds.length > 0 && onClearProjects && (
                    <button
                      type="button"
                      onClick={onClearProjects}
                      className="px-1.5 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
                    >
                      清空 (全局)
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-3 text-[11px] text-muted-foreground">
                  <span>
                    {selectedProjectIds.length === 0
                      ? "全局工作区访问 · 会话记忆连续"
                      : `已引导聚焦 ${selectedProjectIds.length} 个目录 · 记忆连续`}
                  </span>
                  {onOpenBlackboard && (
                    <button
                      type="button"
                      onClick={onOpenBlackboard}
                      className="inline-flex items-center gap-1 text-sky-400 hover:underline"
                    >
                      <ArrowRightLeft className="size-3" />
                      <span>蜂群邮箱 &amp; 黑板</span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </AssistantRuntimeProvider>
    </TooltipProvider>
  );
}
