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
import { Thread } from "@/components/assistant-ui/elements/thread.aui";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { BotMessage, BotMessageToolCall } from "@/bot_store";

export interface BotLiveToolItem {
  toolId: string;
  name: string;
  status: "running" | "done" | "error";
  summary?: string;
  durationMs?: number;
}

export interface BotStreamViewState {
  isStreaming: boolean;
  text: string;
  reasoning?: string;
  statusLabel?: string;
  tools: BotLiveToolItem[];
}

export type BotWsConnectionState = "connecting" | "connected" | "reconnecting" | "closed";

interface Props {
  botName: string;
  messages: BotMessage[];
  isLoading?: boolean;
  isDisabled?: boolean;
  activeStream?: BotStreamViewState;
  connectionState?: BotWsConnectionState;
  onSend: (text: string) => void;
  onInterrupt: () => void;
  onRefetch?: () => Promise<void> | void;
}

const attachmentAdapter = new CompositeAttachmentAdapter([
  new SimpleTextAttachmentAdapter(),
  new SimpleImageAttachmentAdapter(),
]);

const DEFAULT_SUGGESTIONS = [
  { title: "检查当前状态", label: "确认模型与工作目录", prompt: "介绍一下你当前的模型和工作目录" },
  { title: "测试工具调用", label: "验证实时工具流折叠展示", prompt: "检查当前目录的文件列表并简要总结" },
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
  isLoading = false,
  isDisabled = false,
  activeStream,
  onSend,
  onInterrupt,
  onRefetch,
}: Props) {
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
              该 Bot 当前已暂停，请先在配置页启动后再发送消息。
            </div>
          )}
          {activeStream?.isStreaming && activeStream.statusLabel && (
            <div
              role="status"
              className="flex items-center justify-center gap-2 border-b border-border bg-muted/30 px-4 py-1.5 text-xs text-muted-foreground"
            >
              <span className="size-1.5 rounded-full bg-emerald-400 animate-pulse" />
              <span>{activeStream.statusLabel}</span>
            </div>
          )}
          <div className="min-h-0 flex-1 overflow-hidden">
            <Thread />
          </div>
        </div>
      </AssistantRuntimeProvider>
    </TooltipProvider>
  );
}
