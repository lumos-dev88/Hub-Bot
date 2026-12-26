/**
 * Hub-Bot Web — Cross-Device Remote Bot Streaming Chat Panel (HUB-25)
 *
 * Connects over the tab-global singleton `/ws` (`sub_node_bot`), supporting:
 *   - Zero-disconnect switching across different remote Bots & edge nodes
 *   - Collapsible reasoning, compact tool call status chips, Markdown prose rendering
 *   - `node_bot_send` & `node_bot_interrupt` with REST fallback
 */

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  AlertCircle,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Loader2,
  RefreshCw,
  Server,
  Square,
  Wrench,
  X,
} from "lucide-react";
import { StreamingMarkdown } from "@/features/native-chat/StreamingMarkdown";
import type { EdgeNodeView, NodeBotView, NodeChatMessage, NodeChatToolItem } from "./api";
import {
  EMPTY_REMOTE_STREAM,
  remoteBotKey,
  useNodesStore,
} from "./useNodesStore";

const EMPTY_MESSAGES: NodeChatMessage[] = [];

export interface RemoteBotChatPanelProps {
  node: EdgeNodeView;
  botView: NodeBotView;
  hubLocked?: boolean;
  onClose: () => void;
}

function formatClock(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}

function ToolChips({ tools }: { tools?: NodeChatToolItem[] }) {
  if (!tools || tools.length === 0) return null;
  return (
    <div className="mb-2 flex flex-wrap gap-1.5">
      {tools.map((tool) => (
        <span
          key={tool.id}
          className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[11px] ${
            tool.status === "error"
              ? "bg-[#FFF1F0] text-[#D70015]"
              : tool.status === "running"
                ? "bg-[#EEF5FE] text-[#0066CC]"
                : "bg-[#F5F5F7] text-[#6E6E73]"
          }`}
        >
          {tool.status === "running" ? (
            <Loader2 className="size-3 animate-spin" />
          ) : tool.status === "error" ? (
            <AlertCircle className="size-3" />
          ) : (
            <CheckCircle2 className="size-3 text-[#6E6E73]" />
          )}
          <Wrench className="size-2.5 opacity-70" />
          <span>{tool.name}</span>
        </span>
      ))}
    </div>
  );
}

function ReasoningBlock({ text, streaming }: { text?: string; streaming?: boolean }) {
  const [open, setOpen] = useState(false);
  if (!text?.trim()) return null;
  return (
    <div className="mb-2 rounded-[10px] bg-[#F5F5F7] px-3 py-1.5 text-xs text-[#6E6E73]">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 text-left font-medium text-[#6E6E73] hover:text-[#1D1D1F]"
      >
        {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        <span>{streaming ? "正在思考…" : "思考过程"}</span>
        <span className="num ml-auto text-[10.5px] text-[#86868B]">{text.length} 字</span>
      </button>
      {open && (
        <pre className="mt-1.5 max-h-48 overflow-y-auto whitespace-pre-wrap break-words font-sans text-[12px] leading-relaxed text-[#6E6E73]">
          {text}
        </pre>
      )}
    </div>
  );
}

function MessageItem({ msg }: { msg: NodeChatMessage }) {
  if (msg.role === "user") {
    return (
      <div className="flex flex-col items-end">
        <div className="max-w-[85%] rounded-[18px] bg-[#F5F5F7] px-4 py-2.5 text-[13.5px] leading-relaxed text-[#1D1D1F] whitespace-pre-wrap break-words">
          {msg.text}
        </div>
        {msg.ts && (
          <span className="num mt-1 px-1 text-[10.5px] text-[#86868B]">
            {formatClock(msg.ts)}
          </span>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col items-start">
      <div className="w-full text-[13.5px] leading-relaxed text-[#1D1D1F]">
        <ReasoningBlock text={msg.reasoning} />
        <ToolChips tools={msg.tools} />
        {msg.text ? (
          <StreamingMarkdown content={msg.text} streaming={false} />
        ) : (
          <span className="text-xs text-[#86868B]">
            {msg.status === "interrupted" ? "（本轮已中断）" : "（无文本输出）"}
          </span>
        )}
      </div>
      <div className="mt-1 flex items-center gap-2 text-[10.5px] text-[#86868B]">
        {msg.ts && <span className="num">{formatClock(msg.ts)}</span>}
        {msg.status === "interrupted" && <span className="text-[#B64400]">已中断</span>}
        {msg.status === "error" && <span className="text-[#D70015]">执行失败</span>}
      </div>
    </div>
  );
}

export function RemoteBotChatPanel({
  node,
  botView,
  hubLocked = false,
  onClose,
}: RemoteBotChatPanelProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const key = remoteBotKey(node.id, botView.bot.id);
  const messages = useNodesStore((s) => s.messagesByKey[key] ?? EMPTY_MESSAGES);
  const loadingMessages = useNodesStore((s) => Boolean(s.loadingMessagesByKey[key]));
  const stream = useNodesStore((s) => s.streamByKey[key] ?? EMPTY_REMOTE_STREAM);
  const draft = useNodesStore((s) => s.chatDraftByKey[key] ?? "");
  const draftFocusSeq = useNodesStore((s) => s.draftFocusSeq);
  const setRemoteChatDraft = useNodesStore((s) => s.setRemoteChatDraft);
  const connectionState = useNodesStore((s) => s.connectionState);
  const connectRemoteBot = useNodesStore((s) => s.connectRemoteBot);
  const fetchRemoteMessages = useNodesStore((s) => s.fetchRemoteMessages);
  const sendRemotePrompt = useNodesStore((s) => s.sendRemotePrompt);
  const interruptRemoteBot = useNodesStore((s) => s.interruptRemoteBot);

  useEffect(() => {
    return connectRemoteBot(node.id, botView.bot.id);
  }, [node.id, botView.bot.id, connectRemoteBot]);

  useEffect(() => {
    if (draftFocusSeq > 0) {
      textareaRef.current?.focus();
    }
  }, [draftFocusSeq]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [messages.length, stream.text, stream.reasoning, stream.tools.length]);

  const canSend =
    node.online &&
    !hubLocked &&
    botView.runtime.status !== "stopped" &&
    draft.trim().length > 0 &&
    !stream.isStreaming;

  function handleSubmit() {
    if (!canSend) return;
    const text = draft.trim();
    setRemoteChatDraft(node.id, botView.bot.id, "");
    void sendRemotePrompt(node.id, botView.bot.id, text);
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSubmit();
    }
  }

  const connLabel =
    connectionState === "connected"
      ? "实时流已连接"
      : connectionState === "reconnecting"
        ? "重连中…"
        : connectionState === "connecting"
          ? "连接中…"
          : "已断开";

  return (
    <section
      aria-label={`远程对话 · ${botView.bot.name}`}
      className="flex h-full w-full flex-col border-l border-[#E8E8ED] bg-[#FFFFFF] lg:w-[460px] xl:w-[520px] shrink-0"
    >
      {/* Header */}
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-[#EBEBF0] px-4">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-[14px] font-semibold text-[#1D1D1F]">
              {botView.bot.name}
            </span>
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[#F5F5F7] px-2 py-0.5 text-[10.5px] text-[#6E6E73]">
              <Server className="size-2.5" />
              <span className="max-w-[100px] truncate">{node.name}</span>
            </span>
          </div>
          <div className="flex items-center gap-2 text-[11px] text-[#86868B]">
            <span
              className={
                connectionState === "reconnecting"
                  ? "text-[#B64400]"
                  : connectionState === "connected"
                    ? "text-[#0066CC]"
                    : "text-[#86868B]"
              }
            >
              {connLabel}
            </span>
            <span>·</span>
            <span className="truncate font-mono">
              {botView.runtime.currentModelId || botView.bot.model || botView.bot.framework}
            </span>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            title="重新拉取历史消息"
            aria-label="刷新远程消息"
            onClick={() => void fetchRemoteMessages(node.id, botView.bot.id)}
            className="grid size-7 place-items-center rounded-full text-[#6E6E73] transition-colors hover:bg-[#F5F5F7] hover:text-[#1D1D1F]"
          >
            <RefreshCw className={`size-3.5 ${loadingMessages ? "animate-spin" : ""}`} />
          </button>
          <button
            type="button"
            aria-label="关闭远程对话面板"
            onClick={onClose}
            className="p-1 text-[#86868B] transition-colors hover:text-[#1D1D1F]"
          >
            <X className="size-4" />
          </button>
        </div>
      </div>

      {/* Offline / Stopped Notice */}
      {(!node.online || botView.runtime.status === "stopped") && (
        <div className="border-b border-[#EBEBF0] bg-[#FFF4E5] px-4 py-2 text-xs text-[#B64400]">
          {!node.online
            ? "当前边缘设备已离线，历史记录仍可查阅，重连后可继续对话。"
            : "该远程 Bot 当前已停止，请先在左侧点击「启动」后再发送指令。"}
        </div>
      )}

      {/* Transcript */}
      <div ref={scrollRef} className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
        {loadingMessages && messages.length === 0 ? (
          <div className="flex items-center justify-center py-12 text-xs text-[#86868B]">
            正在加载远程对话历史…
          </div>
        ) : messages.length === 0 && !stream.isStreaming ? (
          <div className="flex flex-col items-center justify-center py-14 text-center">
            <div className="text-[13px] font-medium text-[#1D1D1F]">
              直接向「{botView.bot.name}」发送调试指令
            </div>
            <div className="mt-1 max-w-[280px] text-xs leading-relaxed text-[#86868B]">
              指令经中心单一 `/ws` 透传至 {node.name} 本机执行，实时流式回传思考与工具进度。
            </div>
          </div>
        ) : (
          messages.map((msg) => <MessageItem key={msg.id} msg={msg} />)
        )}

        {/* Active streaming output */}
        {stream.isStreaming && (
          <div className="flex flex-col items-start">
            <div className="mb-1.5 inline-flex items-center gap-1.5 rounded-full bg-[#0071E3]/10 px-2.5 py-0.5 text-[11px] font-medium text-[#0071E3]">
              <span className="size-1.5 rounded-full bg-[#0071E3] animate-pulse" />
              <span>{stream.stopping ? "正在中断…" : "远程执行中…"}</span>
            </div>
            <div className="w-full text-[13.5px] leading-relaxed text-[#1D1D1F]">
              <ReasoningBlock text={stream.reasoning} streaming />
              <ToolChips tools={stream.tools} />
              {stream.text ? (
                <StreamingMarkdown content={stream.text} streaming />
              ) : (
                !stream.reasoning &&
                stream.tools.length === 0 && (
                  <span className="text-xs text-[#86868B]">等待边缘节点响应…</span>
                )
              )}
            </div>
          </div>
        )}

        {stream.error && (
          <div className="rounded-[12px] bg-[#FFF1F0] px-3.5 py-2.5 text-xs text-[#D70015]">
            {stream.error}
          </div>
        )}
      </div>

      {/* Composer */}
      <div className="shrink-0 border-t border-[#EBEBF0] bg-[#FFFFFF] px-4 py-3">
        <div className="rounded-[16px] border-2 border-transparent bg-[#F5F5F7] px-3 py-2 transition-colors focus-within:border-[#0071E3] focus-within:bg-white">
          <textarea
            ref={textareaRef}
            value={draft}
            onChange={(e) => setRemoteChatDraft(node.id, botView.bot.id, e.target.value)}
            onKeyDown={handleKeyDown}
            rows={2}
            disabled={!node.online || hubLocked || botView.runtime.status === "stopped"}
            placeholder={
              hubLocked
                ? "Hub 已锁定，暂不可下发指令"
                : !node.online
                  ? "边缘设备离线"
                  : `向 ${node.name} / ${botView.bot.name} 发送消息… (Enter 发送)`
            }
            className="w-full resize-none bg-transparent text-[13px] leading-relaxed text-[#1D1D1F] placeholder:text-[#86868B] outline-none disabled:cursor-not-allowed disabled:opacity-60"
          />
          <div className="mt-1.5 flex items-center justify-between">
            <span className="font-mono text-[10.5px] text-[#86868B] truncate max-w-[260px]">
              {botView.bot.workingDir}
            </span>
            <div className="flex items-center gap-1.5">
              {stream.isStreaming ? (
                <button
                  type="button"
                  onClick={() => void interruptRemoteBot(node.id, botView.bot.id)}
                  disabled={stream.stopping}
                  className="inline-flex h-7 items-center gap-1 rounded-full bg-[#FFF1F0] px-3 text-xs font-medium text-[#D70015] transition-colors hover:bg-[#FFE4E2] disabled:opacity-50"
                >
                  <Square className="size-3 fill-current" />
                  <span>{stream.stopping ? "停止中" : "中断"}</span>
                </button>
              ) : (
                <button
                  type="button"
                  aria-label="发送远程消息"
                  onClick={handleSubmit}
                  disabled={!canSend}
                  className="grid size-7 place-items-center rounded-full bg-[#0071E3] text-white transition-colors hover:bg-[#0077ED] disabled:bg-[#D2D2D7] disabled:text-white"
                >
                  <ArrowUp className="size-4" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
