/**
 * Hub-Bot Native Chat — Message Source Classification (`user` | `relay` | `notice`)
 * & Contiguous `threadTaskId` Continuity Calculation (`contract/wake-continuity-v1` P2)
 *
 * Pure module (zero React imports) for 100% deterministic unit testing and Fast Refresh safety.
 */

import type {
  BotMessage,
  BotMessageEventKind,
  BotWakeSource,
} from "../bots/catalog";

export interface ResolvedMessageEvent {
  eventKind: BotMessageEventKind;
  wakeSource?: BotWakeSource;
  sourceLabel: string;
  summary: string;
  detailText: string;
  threadTaskId?: string;
}

export interface ThreadContinuityInfo {
  threadTaskId?: string;
  inChain: boolean;
  isChainStart: boolean;
  connectsPrev: boolean;
  connectsNext: boolean;
}

function inferWakeSourceFromMeta(meta?: string, hasCollab?: boolean): BotWakeSource | undefined {
  const normalized = (meta ?? "").trim().toLowerCase();
  if (normalized === "mailbox" || normalized.startsWith("mailbox:")) return "mailbox";
  if (normalized === "peer-bot" || normalized.startsWith("peer-bot:") || hasCollab) return "peer-bot";
  if (normalized === "action-reply" || normalized.startsWith("action-reply:")) return "action-reply";
  if (normalized === "scout" || normalized.startsWith("scout:")) return "scout";
  if (normalized === "timer" || normalized.startsWith("timer:")) return "timer";
  if (normalized === "announcement" || normalized.startsWith("announcement:")) return "announcement";
  if (normalized === "handoff" || normalized.startsWith("handoff:")) return "handoff";
  if (normalized === "group" || normalized === "group-mention" || normalized.startsWith("group:")) {
    return "group-mention";
  }
  return undefined;
}

function inferWakeSourceFromTextPrefix(text: string): BotWakeSource | undefined {
  const trimmed = text.trimStart();
  if (!trimmed) return undefined;
  if (
    trimmed.startsWith("<mailbox_inbox") ||
    trimmed.startsWith("<teammate_message") ||
    trimmed.startsWith("✉ [来自 ") ||
    trimmed.startsWith("✉ [收件箱")
  ) {
    return "mailbox";
  }
  if (
    trimmed.startsWith("<workspace_announcements") ||
    trimmed.startsWith("[项目全局公告")
  ) {
    return "announcement";
  }
  if (
    trimmed.startsWith("<scout_batch_result") ||
    trimmed.startsWith("<scout_result") ||
    trimmed.startsWith("[并发代码快筛回传")
  ) {
    return "scout";
  }
  if (
    trimmed.startsWith("<scheduled_timer") ||
    trimmed.startsWith("【定时提醒") ||
    trimmed.startsWith("[定时提醒]") ||
    trimmed.startsWith("[定时唤醒")
  ) {
    return "timer";
  }
  if (
    trimmed.startsWith("<action_reply") ||
    trimmed.startsWith("【待处理回复") ||
    trimmed.startsWith("[待我处理回复")
  ) {
    return "action-reply";
  }
  if (trimmed.startsWith("⇄ 跨 Bot 协同") || trimmed.startsWith("[跨 Bot 协同")) {
    return "peer-bot";
  }
  return undefined;
}

function eventKindForWakeSource(source: BotWakeSource): BotMessageEventKind {
  switch (source) {
    case "mailbox":
    case "peer-bot":
    case "action-reply":
    case "group-mention":
      return "relay";
    case "scout":
    case "timer":
    case "announcement":
    case "handoff":
      return "notice";
  }
}

export function stripMarkdownFrontmatter(markdown: string): string {
  const trimmed = markdown.trimStart();
  if (!trimmed.startsWith("---")) return markdown;
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(trimmed);
  return match ? trimmed.slice(match[0].length).trimStart() : markdown;
}

/**
 * Formats persisted normative handoff Markdown for clean human reading in the UI:
 * strips YAML frontmatter and converts deterministic `<touched-files>` / `<open-team-tasks>`
 * XML envelopes into proper Markdown headings & bullet lists (raw copy still uses original text).
 */
export function formatHandoffMarkdownForDisplay(markdown: string): string {
  const body = stripMarkdownFrontmatter(markdown);
  return body
    .replace(
      /<touched-files>\s*([\s\S]*?)\s*<\/touched-files>/g,
      (_m, inner: string) => `\n\n### 涉及文件（宿主提取）\n\n${inner.trim()}\n`,
    )
    .replace(
      /<open-team-tasks>\s*([\s\S]*?)\s*<\/open-team-tasks>/g,
      (_m, inner: string) => `\n\n### 未完成团队任务（宿主提取）\n\n${inner.trim()}\n`,
    )
    .trim();
}

export function isHandoffMessage(message: BotMessage): boolean {
  if (message.wakeSource === "handoff") return true;
  const meta = (message.meta ?? "").trim().toLowerCase();
  if (meta === "handoff" || meta === "handoff:clean" || meta.startsWith("handoff:")) {
    return true;
  }
  return Boolean(message.sourceMeta?.handoffId || message.sourceMeta?.handoffMode);
}

export function isCleanHandoffMessage(message: BotMessage): boolean {
  const meta = (message.meta ?? "").trim().toLowerCase();
  return meta === "handoff:clean" || message.sourceMeta?.handoffMode === "clean";
}

function extractXmlAttr(text: string, attrName: string): string | undefined {
  const re = new RegExp(`${attrName}="([^"]+)"`);
  const match = re.exec(text);
  return match?.[1]?.trim() || undefined;
}

function extractFirstMeaningfulLine(text: string): string {
  const lines = text.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    // Skip pure XML wrapper tags & system envelope lines
    if (/^<\/?[a-zA-Z0-9_-]+(\s+[^>]*)?\/?>$/.test(line)) continue;
    if (line.startsWith("【当前引导工作目录】") || line.startsWith("【项目全局公告")) continue;
    return line;
  }
  return text.replace(/\s+/g, " ").trim();
}

function extractLegacySenderFromText(text: string): string | undefined {
  const match = /^(?:✉\s*)?\[(?:来自|跨 Bot 协同\s*·\s*来自)\s+([^\]]+)\]/.exec(text.trimStart());
  return match?.[1]?.trim() || undefined;
}

function extractTaskIdFromText(text: string): string | undefined {
  return extractXmlAttr(text, "task_id") ?? /\b(task-[a-z0-9-]+)\b/i.exec(text)?.[1];
}

function stripLegacyEventPrefix(line: string): string {
  return line
    .replace(/^✉\s*\[来自\s+[^\]]+\]\s*/, "")
    .replace(/^✉\s*\[收件箱[^\]]*\]\s*/, "")
    .replace(/^\[(?:任务派单\s+task-[a-z0-9-]+|跨 Bot 协同[^\]]*|待我处理回复[^\]]*|定时唤醒[^\]]*|项目全局公告[^\]]*|并发代码快筛回传[^\]]*)\]\s*/i, "")
    .trim();
}

export function formatEventSourceLabel(
  eventKind: BotMessageEventKind,
  wakeSource: BotWakeSource | undefined,
  message: BotMessage,
): string {
  const meta = message.sourceMeta;
  const fromBotName =
    meta?.fromBotName?.trim() ||
    message.collab?.peerBotName?.trim() ||
    extractXmlAttr(message.text, "from") ||
    extractLegacySenderFromText(message.text);

  switch (wakeSource) {
    case "mailbox": {
      const base = fromBotName ? `队友来信 · ${fromBotName}` : "队友来信";
      return meta?.count && meta.count > 1 ? `${base} (${meta.count})` : base;
    }
    case "peer-bot":
      return fromBotName ? `跨 Bot 协同 · ${fromBotName}` : "跨 Bot 协同";
    case "action-reply":
      return "待处理回复";
    case "scout":
      return meta?.count && meta.count > 0 ? `快筛完成 · ${meta.count} 路` : "快筛完成";
    case "timer":
      return "定时唤醒";
    case "announcement":
      return "项目公告";
    case "handoff":
      return "会话交接";
    case "group-mention":
      return "群聊点名";
    default:
      return eventKind === "relay" ? "协作转达" : eventKind === "notice" ? "系统通知" : "用户消息";
  }
}

export function extractEventSummary(message: BotMessage, wakeSource?: BotWakeSource): string {
  const meta = message.sourceMeta;
  if (meta?.summary?.trim()) return meta.summary.trim();
  if (meta?.subject?.trim()) return meta.subject.trim();
  if (meta?.timerTitle?.trim()) return meta.timerTitle.trim();
  if (message.collab?.goal?.trim()) return message.collab.goal.trim();

  if (wakeSource === "handoff") {
    if (isCleanHandoffMessage(message)) {
      return "上下文已空白重置";
    }
    const body = stripMarkdownFrontmatter(message.text);
    const lines = body.split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      if (line.startsWith(">") || line.startsWith("#")) continue;
      return line.replace(/^[-*]\s+/, "").slice(0, 120);
    }
    return "规范交接文档已生成";
  }

  if (wakeSource === "mailbox") {
    const xmlSummary = extractXmlAttr(message.text, "summary");
    if (xmlSummary) return xmlSummary;
  }
  if (wakeSource === "scout" && meta?.batchId) {
    return `批次 ${meta.batchId}`;
  }

  const line = extractFirstMeaningfulLine(message.text);
  const cleaned = stripLegacyEventPrefix(line);
  return cleaned || line || "查看详情";
}

/**
 * Resolves `eventKind` (`user` | `relay` | `notice`) and display metadata for a
 * transcript message, preferring explicit backend fields and gracefully falling
 * back to legacy JSONL `meta` / prefix inference so historical turns never render
 * as fake human chat bubbles.
 */
export function resolveMessageEvent(message: BotMessage): ResolvedMessageEvent {
  const metaSource = inferWakeSourceFromMeta(message.meta, Boolean(message.collab));
  const prefixSource = !message.eventKind && !metaSource
    ? inferWakeSourceFromTextPrefix(message.text)
    : undefined;
  const wakeSource = message.wakeSource ?? metaSource ?? prefixSource;

  const eventKind: BotMessageEventKind =
    message.eventKind ??
    (wakeSource === "handoff"
      ? "notice"
      : message.role === "user" && wakeSource
        ? eventKindForWakeSource(wakeSource)
        : "user");

  const threadTaskId =
    message.threadTaskId?.trim() ||
    (wakeSource === "mailbox" ? extractTaskIdFromText(message.text) : undefined);

  const sourceLabel = formatEventSourceLabel(eventKind, wakeSource, message);
  const summary = extractEventSummary(message, wakeSource);

  return {
    eventKind,
    ...(wakeSource ? { wakeSource } : {}),
    sourceLabel,
    summary,
    detailText: message.text,
    ...(threadTaskId ? { threadTaskId } : {}),
  };
}

/**
 * Computes contiguous `threadTaskId` continuity flags for each transcript row.
 * Adjacent messages sharing the same non-empty `threadTaskId` form a visual
 * continuous collaboration chain (`connectsPrev` / `connectsNext`).
 */
export function computeThreadContinuity(messages: BotMessage[]): ThreadContinuityInfo[] {
  const resolvedTaskIds = messages.map((msg) => {
    const explicit = msg.threadTaskId?.trim();
    if (explicit) return explicit;
    if (msg.role === "user") {
      const ev = resolveMessageEvent(msg);
      return ev.threadTaskId;
    }
    return undefined;
  });

  return resolvedTaskIds.map((taskId, idx) => {
    if (!taskId) {
      return {
        inChain: false,
        isChainStart: false,
        connectsPrev: false,
        connectsNext: false,
      };
    }
    const prevTaskId = idx > 0 ? resolvedTaskIds[idx - 1] : undefined;
    const nextTaskId = idx < resolvedTaskIds.length - 1 ? resolvedTaskIds[idx + 1] : undefined;
    const connectsPrev = prevTaskId === taskId;
    const connectsNext = nextTaskId === taskId;
    const inChain = connectsPrev || connectsNext;

    return {
      threadTaskId: taskId,
      inChain,
      isChainStart: inChain && !connectsPrev,
      connectsPrev,
      connectsNext,
    };
  });
}
