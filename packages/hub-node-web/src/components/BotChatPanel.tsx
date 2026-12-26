import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronRight,
  FileDiff,
  Folder,
  GitBranch,
  Loader2,
  Pencil,
  Play,
  Plug,
  RotateCw,
  Square,
  Terminal,
} from "lucide-react";
import { BotChangesModal } from "@/components/BotChangesModal";
import { Button } from "@/components/ui/button";
import { MarkdownMessage } from "@/components/MarkdownMessage";
import {
  botStatusMeta,
  formatClockTime,
  frameworkDisplayLabel,
  hasHubTunnelMcp,
} from "@/lib/format";
import type {
  NodeBotView,
  NodeChatMessage,
  NodeChatToolCall,
  NodeWsConnectionState,
} from "@/lib/types";
import { cn } from "@/lib/utils";
import type { BotStreamState } from "@/store/useNodeStore";

function ReasoningDisclosure({
  text,
  defaultOpen = false,
  live = false,
}: {
  text: string;
  defaultOpen?: boolean;
  live?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);

  return (
    <div className="mb-2.5 overflow-hidden rounded-[12px] bg-[#F5F5F7]">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className="flex w-full cursor-pointer items-center gap-1.5 px-3 py-2 text-left text-[12px] font-medium text-[#6E6E73] transition-colors hover:text-[#1D1D1F]"
      >
        <ChevronRight
          className={cn(
            "h-3.5 w-3.5 transition-transform duration-200",
            open && "rotate-90",
          )}
        />
        <span>{live ? "正在思考…" : "思考过程"}</span>
      </button>
      <div className="island-collapse" data-open={open ? "true" : "false"}>
        <div>
          <div className="border-t border-[#E8E8ED] px-3 py-2.5 text-[12.5px] leading-[1.6] whitespace-pre-wrap text-[#6E6E73]">
            {text}
          </div>
        </div>
      </div>
    </div>
  );
}

function ToolCallStrip({ tools }: { tools: NodeChatToolCall[] }) {
  if (tools.length === 0) return null;
  return (
    <div className="mb-2.5 flex flex-wrap gap-1.5">
      {tools.map((tool) => (
        <span
          key={tool.id}
          className={cn(
            "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[12px] font-medium",
            tool.status === "running" && "bg-[#EEF5FE] text-[#0058B0]",
            tool.status === "done" && "bg-[#F5F5F7] text-[#424245]",
            tool.status === "error" && "bg-[#FFF0F1] text-[#D70015]",
          )}
        >
          {tool.status === "running" ? (
            <Loader2 className="h-3 w-3 animate-spin text-[#007AFF]" />
          ) : tool.status === "error" ? (
            <AlertCircle className="h-3 w-3 text-[#D70015]" />
          ) : (
            <Check className="h-3 w-3 text-[#1D7D38]" />
          )}
          <Terminal className="h-3 w-3 opacity-60" />
          <span className="font-mono text-[11.5px]">{tool.name}</span>
        </span>
      ))}
    </div>
  );
}

export interface BotChatPanelProps {
  botView: NodeBotView;
  messages: NodeChatMessage[];
  loadingMessages: boolean;
  stream: BotStreamState;
  wsState: NodeWsConnectionState;
  busy: boolean;
  onBack: () => void;
  onEdit: (botView: NodeBotView) => void;
  onStart: (botId: string) => void;
  onStop: (botId: string) => void;
  onRestart: (botId: string) => void;
  onSend: (text: string) => Promise<boolean>;
  onInterrupt: () => Promise<void>;
}

export function BotChatPanel({
  botView,
  messages,
  loadingMessages,
  stream,
  wsState,
  busy,
  onBack,
  onEdit,
  onStart,
  onStop,
  onRestart,
  onSend,
  onInterrupt,
}: BotChatPanelProps) {
  const { bot, runtime } = botView;
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [changesOpenForBotId, setChangesOpenForBotId] = useState<string | null>(
    null,
  );
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const changesOpen = changesOpenForBotId === bot.id;

  const isRunning = runtime.status === "running";
  const isStopped = runtime.status === "stopped";
  const isError = runtime.status === "error";
  const statusInfo = botStatusMeta(runtime.status);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom < 180) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages.length, stream.text, stream.reasoning, stream.tools.length, stream.isStreaming]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [bot.id]);

  const adjustTextareaHeight = (el: HTMLTextAreaElement) => {
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  };

  const handleSend = async () => {
    const trimmed = draft.trim();
    if (!trimmed || sending || stream.isStreaming) return;
    setSending(true);
    setDraft("");
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
    try {
      await onSend(trimmed);
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void handleSend();
    }
  };

  const activeModel = runtime.currentModelId || bot.model;
  const hasTunnelMcp = hasHubTunnelMcp(bot.mcpServers);

  return (
    <div className="flex h-full min-h-0 flex-col bg-white">
      {/* Sticky Translucent Apple Header (48px) */}
      <header className="flex h-[52px] shrink-0 items-center justify-between gap-3 border-b border-[#E8E8ED] bg-white/88 px-5 backdrop-blur-xl">
        <div className="flex min-w-0 items-center gap-3">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex cursor-pointer items-center gap-1 rounded-[9px] px-2 py-1 text-[13px] font-medium text-[#6E6E73] transition-colors hover:bg-[#F5F5F7] hover:text-[#1D1D1F]"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>全部 Bots</span>
          </button>

          <span className="h-4 w-px bg-[#E8E8ED]" aria-hidden="true" />

          <div className="flex min-w-0 items-center gap-2">
            <h1 className="truncate text-[15px] font-semibold text-[#1D1D1F]">
              {bot.name}
            </h1>
            <span className="shrink-0 rounded-full bg-[#F5F5F7] px-2 py-0.5 text-[11.5px] font-medium text-[#6E6E73]">
              {frameworkDisplayLabel(bot.framework)}
            </span>
            {activeModel && (
              <span className="hidden shrink-0 rounded-full bg-[#F5F5F7] px-2 py-0.5 font-mono text-[11px] text-[#6E6E73] lg:inline-flex">
                {activeModel}
              </span>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {stream.isStreaming && (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--live-bg)] px-2.5 py-1 text-[12px] font-medium text-[var(--live-ink)]">
              <span className="h-1.5 w-1.5 rounded-full bg-[#007AFF] live-dot" />
              <span>{stream.stopping ? "正在停止…" : "执行中"}</span>
            </span>
          )}

          {wsState === "reconnecting" && (
            <span className="inline-flex items-center gap-1 rounded-full bg-[#FFF4E5] px-2.5 py-1 text-[12px] font-medium text-[#B64400]">
              重连中…
            </span>
          )}

          <Button
            variant="secondary"
            size="xs"
            onClick={() => setChangesOpenForBotId(bot.id)}
            title="按需查看本机工作区只读变更"
          >
            <FileDiff className="h-3.5 w-3.5" />
            <span>变更</span>
            {typeof runtime.gitDirtyCount === "number" &&
              runtime.gitDirtyCount > 0 && (
                <span className="rounded-full bg-[#FFF4E5] px-1.5 text-[11px] font-semibold text-[#B64400] num">
                  {runtime.gitDirtyCount}
                </span>
              )}
          </Button>

          {!isRunning ? (
            <Button
              variant="secondary"
              size="xs"
              disabled={busy}
              onClick={() => onStart(bot.id)}
            >
              <Play className="h-3 w-3" />
              <span>启动</span>
            </Button>
          ) : (
            <>
              <Button
                variant="ghost"
                size="icon"
                disabled={busy}
                title="重启 Bot"
                aria-label="重启 Bot"
                onClick={() => onRestart(bot.id)}
              >
                <RotateCw className={cn("h-3.5 w-3.5", busy && "animate-spin")} />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                disabled={busy}
                title="停止 Bot"
                aria-label="停止 Bot"
                onClick={() => onStop(bot.id)}
              >
                <Square className="h-3.5 w-3.5" />
              </Button>
            </>
          )}

          <Button
            variant="ghost"
            size="icon"
            title="编辑 Bot 配置"
            aria-label="编辑 Bot 配置"
            onClick={() => onEdit(botView)}
          >
            <Pencil className="h-3.5 w-3.5" />
          </Button>
        </div>
      </header>

      {/* Subtle Working Directory Bar */}
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[#F2F2F6] bg-[#FAFAFC] px-5 py-1.5 text-[12px] text-[#6E6E73]">
        <div className="flex min-w-0 items-center gap-1.5">
          <Folder className="h-3.5 w-3.5 shrink-0 text-[#86868B]" />
          <span className="truncate font-mono">{bot.workingDir}</span>
        </div>
        <div className="flex shrink-0 items-center gap-3 num">
          {hasTunnelMcp && (
            <span
              title="已通过 /ws/node 隧道安全代理至中心 Hub，本机零明文令牌"
              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[#EFEFF4] px-2 py-0.5 text-[11px] font-medium text-[#424245]"
            >
              <Plug className="h-3 w-3 text-[#6E6E73]" />
              <span>Hub MCP · 经隧道代理</span>
            </span>
          )}
          {runtime.gitBranch && (
            <span className="inline-flex items-center gap-1 font-mono text-[11.5px] text-[#6E6E73]">
              <GitBranch className="h-3 w-3 text-[#86868B]" />
              <span>{runtime.gitBranch}</span>
            </span>
          )}
          {runtime.pid ? (
            <span className="font-mono text-[11.5px] text-[#86868B]">
              PID {runtime.pid}
            </span>
          ) : null}
          {!isRunning && (
            <span
              className={cn(
                "text-[11.5px] font-medium",
                statusInfo.tone === "err" && "text-[#D70015]",
                statusInfo.tone === "warn" && "text-[#B64400]",
                statusInfo.tone === "muted" && "text-[#6E6E73]",
              )}
            >
              {statusInfo.label}
            </span>
          )}
        </div>
      </div>

      {/* Centered 740px Chat Stage */}
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-5 py-6">
        <div className="mx-auto flex w-full max-w-[740px] flex-col gap-5">
          {(isStopped || isError) && (
            <div
              className={cn(
                "flex items-center justify-between gap-3 rounded-[14px] px-4 py-3 text-[13px]",
                isError
                  ? "bg-[#FFF0F1] text-[#D70015]"
                  : "bg-[#F5F5F7] text-[#424245]",
              )}
            >
              <div className="min-w-0">
                <span className="font-medium">
                  {isError ? "Bot 进程异常：" : "当前 Bot 处于停止状态，"}
                </span>
                <span>
                  {isError
                    ? runtime.lastError || "请检查启动命令与工作目录。"
                    : "启动后即可在本机流式调试对话。"}
                </span>
              </div>
              <Button
                variant="primary"
                size="xs"
                disabled={busy}
                onClick={() => onStart(bot.id)}
              >
                <Play className="h-3 w-3" />
                <span>立即启动</span>
              </Button>
            </div>
          )}

          {loadingMessages && messages.length === 0 ? (
            <div className="flex items-center justify-center gap-2 py-16 text-[13.5px] text-[#86868B]">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>正在载入对话历史…</span>
            </div>
          ) : messages.length === 0 && !stream.isStreaming ? (
            <div className="py-14 text-center">
              <h2 className="text-[22px] font-semibold text-[#1D1D1F]">
                {bot.name}。
                <span className="t-soft font-normal">
                  {" "}
                  本机独立会话已就绪。
                </span>
              </h2>
              <p className="mt-2 text-[13.5px] text-[#6E6E73]">
                {bot.description ||
                  `通过单条 /ws 多路复用通道实时推流，切换其他 Bot 无需断开连接。`}
              </p>
            </div>
          ) : (
            messages.map((msg) => {
              if (msg.role === "system") {
                return (
                  <div
                    key={msg.id}
                    className="py-1 text-center text-[12px] text-[#86868B]"
                  >
                    {msg.text}
                  </div>
                );
              }

              if (msg.role === "user") {
                return (
                  <div key={msg.id} className="flex flex-col items-end gap-1">
                    <div className="max-w-[82%] rounded-[18px] bg-[#F5F5F7] px-4 py-2.5 text-[14.5px] leading-[1.58] whitespace-pre-wrap text-[#1D1D1F]">
                      {msg.text}
                    </div>
                    <span className="pr-1 font-mono text-[11px] text-[#86868B] num">
                      {formatClockTime(msg.ts)}
                    </span>
                  </div>
                );
              }

              return (
                <div key={msg.id} className="flex flex-col items-start">
                  {msg.reasoning && <ReasoningDisclosure text={msg.reasoning} />}
                  {msg.tools && msg.tools.length > 0 && (
                    <ToolCallStrip tools={msg.tools} />
                  )}
                  {msg.text && <MarkdownMessage content={msg.text} />}
                  <div className="mt-1.5 flex items-center gap-2 text-[11px] text-[#86868B] num">
                    <span className="font-mono">{formatClockTime(msg.ts)}</span>
                    {msg.status === "interrupted" && (
                      <span className="text-[#B64400]">已手动中断</span>
                    )}
                    {msg.status === "error" && (
                      <span className="text-[#D70015]">回合异常结束</span>
                    )}
                  </div>
                </div>
              );
            })
          )}

          {/* Live Streaming Turn (Dynamic Island in-place growth) */}
          {stream.isStreaming && (
            <div className="flex flex-col items-start">
              {stream.reasoning && (
                <ReasoningDisclosure
                  text={stream.reasoning}
                  defaultOpen
                  live
                />
              )}
              {stream.tools.length > 0 && <ToolCallStrip tools={stream.tools} />}
              {stream.text ? (
                <MarkdownMessage content={stream.text} />
              ) : (
                <div className="inline-flex items-center gap-2 rounded-full bg-[var(--live-bg)] px-3 py-1.5 text-[12.5px] font-medium text-[var(--live-ink)]">
                  <span className="h-1.5 w-1.5 rounded-full bg-[#007AFF] live-dot" />
                  <span>等待 Bot 输出…</span>
                </div>
              )}
            </div>
          )}

          {stream.error && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-[14px] bg-[#FFF0F1] px-4 py-3 text-[13px] text-[#D70015]"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span className="min-w-0 break-words">{stream.error}</span>
            </div>
          )}
        </div>
      </div>

      {/* Bottom Centered Composer (#F5F5F7 on #FFFFFF, no shadow, crisp 2px blue focus border) */}
      <div className="shrink-0 bg-white px-5 pb-4 pt-2">
        <div className="mx-auto w-full max-w-[740px]">
          <div className="rounded-[18px] border-2 border-transparent bg-[#F5F5F7] px-4 pb-2.5 pt-3 transition-colors focus-within:border-[#007AFF]">
            <textarea
              ref={textareaRef}
              rows={1}
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                adjustTextareaHeight(e.target);
              }}
              onKeyDown={handleKeyDown}
              placeholder={`向 ${bot.name} 发送本地调试指令…`}
              aria-label={`向 ${bot.name} 发送消息`}
              className="max-h-40 min-h-[26px] w-full resize-none bg-transparent text-[14.5px] leading-[1.55] text-[#1D1D1F] placeholder:text-[#86868B] focus:outline-none"
            />
            <div className="mt-2 flex items-center justify-between gap-2">
              <span className="text-[11.5px] text-[#86868B]">
                Enter 发送 · Shift+Enter 换行
              </span>
              {stream.isStreaming ? (
                <Button
                  variant="destructiveSoft"
                  size="xs"
                  disabled={stream.stopping}
                  onClick={() => void onInterrupt()}
                >
                  <Square className="h-3 w-3 fill-current" />
                  <span>{stream.stopping ? "中断中…" : "停止生成"}</span>
                </Button>
              ) : (
                <button
                  type="button"
                  disabled={!draft.trim() || sending}
                  onClick={() => void handleSend()}
                  aria-label="发送消息"
                  className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-[#007AFF] text-white transition-all hover:bg-[#0071E3] active:scale-95 disabled:pointer-events-none disabled:opacity-35"
                >
                  {sending ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <ArrowUp className="h-4 w-4" strokeWidth={2.25} />
                  )}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
      <BotChangesModal
        open={changesOpen}
        onOpenChange={(next) => setChangesOpenForBotId(next ? bot.id : null)}
        botId={bot.id}
        botName={bot.name}
      />
    </div>
  );
}
