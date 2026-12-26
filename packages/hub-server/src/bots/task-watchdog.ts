/**
 * Hub-Bot — Swarm Task Interruption Classifier, Bounded Auto-Resume & Alert Formatter (`task-watchdog`)
 *
 * Pure deterministic helpers for detecting and reporting stalled / interrupted delegated tasks:
 *   1. Soft upstream error text (e.g. "⚠ There was a network issue connecting to the server, please try again.")
 *   2. Hard adapter exceptions (RPC timeout, unexpected exit, transient 5xx/429 vs non-retryable auth/quota)
 *   3. Silent exits (mailbox assign turn ended without updating task to terminal state, replying, or delegating)
 *   4. Post-restart orphaned idle tasks & long-running stalled turns (checked via `timers` maintenance tick)
 */

import type { SwarmTaskRecord, TaskInterruptionReason } from "./types.js";

export const DEFAULT_TASK_AUTO_RETRY_MAX = 1;
export const DEFAULT_TASK_AUTO_RETRY_DELAY_MS = 5_000;
export const DEFAULT_TASK_ALERT_COOLDOWN_MS = 10 * 60 * 1000;
export const DEFAULT_TASK_ORPHAN_GRACE_MS = 2 * 60 * 1000;
export const DEFAULT_TASK_STALL_THRESHOLD_MS = 15 * 60 * 1000;

export interface TaskWatchdogOptions {
  maxAutoRetries?: number;
  retryDelayMs?: number;
  alertCooldownMs?: number;
  orphanGraceMs?: number;
  stallThresholdMs?: number;
}

export interface ResolvedTaskWatchdogConfig {
  maxAutoRetries: number;
  retryDelayMs: number;
  alertCooldownMs: number;
  orphanGraceMs: number;
  stallThresholdMs: number;
}

export function resolveTaskWatchdogConfig(opts?: TaskWatchdogOptions): ResolvedTaskWatchdogConfig {
  return {
    maxAutoRetries: Math.max(0, opts?.maxAutoRetries ?? DEFAULT_TASK_AUTO_RETRY_MAX),
    retryDelayMs: Math.max(0, opts?.retryDelayMs ?? DEFAULT_TASK_AUTO_RETRY_DELAY_MS),
    alertCooldownMs: Math.max(0, opts?.alertCooldownMs ?? DEFAULT_TASK_ALERT_COOLDOWN_MS),
    orphanGraceMs: Math.max(0, opts?.orphanGraceMs ?? DEFAULT_TASK_ORPHAN_GRACE_MS),
    stallThresholdMs: Math.max(0, opts?.stallThresholdMs ?? DEFAULT_TASK_STALL_THRESHOLD_MS),
  };
}

const NON_RETRYABLE_ERROR_RE =
  /(?:insufficient[_\s-]?quota|quota\s+exceeded|credit\s+balance|billing|unauthorized|invalid[_\s-]?api[_\s-]?key|authentication\s+failed|permission\s+denied|forbidden|\b401\b|\b403\b|ENOENT|stopped\s+during\s+startup|not\s+configured|failed\s+to\s+construct\s+executor|unknown\s+model(?:\s+key|\s+id)?|model\s+not\s+found|invalid\s+model|额度耗尽|余额不足|鉴权失败|未授权|模型不存在|未知模型)/i;

const RETRYABLE_TRANSIENT_RE =
  /(?:network\s+issue|connecting\s+to\s+the\s+server|please\s+try\s+again|timed?\s*out|timeout|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|ENOTFOUND|socket\s+hang\s+up|fetch\s+failed|stream\s+disconnected|connection\s+(?:closed|reset|lost|aborted)|unexpected\s+EOF|streamGenerateContent.*EOF|\bEOF\b|overloaded|service\s+unavailable|bad\s+gateway|gateway\s+timeout|rate[_\s-]?limit|too\s+many\s+requests|internal\s+server\s+error|\b429\b|\b502\b|\b503\b|\b504\b|process\s+exited|网络(?:异常|中断|超时|错误)|连接(?:中断|失败|超时)|请重试)/i;

/**
 * Stricter signatures used when inspecting normal assistant reply text (`classifyUpstreamErrorText`)
 * so ordinary Chinese status summaries mentioning `403`, `401`, or `timeout` never false-trigger.
 */
const UPSTREAM_NON_RETRYABLE_BANNER_RE =
  /(?:insufficient[_\s-]?quota|quota\s+exceeded|credit\s+balance|billing\s+(?:error|disabled|required)|invalid[_\s-]?api[_\s-]?key|authentication\s+failed|permission\s+denied|\b401\s+unauthorized\b|\b403\s+forbidden\b|\b(?:http|status|error)\s*[:：]?\s*(?:401|403)\b|\bunauthorized\b|\bforbidden\b|\bENOENT\b|stopped\s+during\s+startup|not\s+configured|failed\s+to\s+construct\s+executor|unknown\s+model(?:\s+key|\s+id)?|model\s+not\s+found|invalid\s+model|额度耗尽|余额不足|鉴权失败|未授权|模型不存在|未知模型)/i;

const UPSTREAM_RETRYABLE_BANNER_RE =
  /(?:there\s+was\s+a\s+network\s+issue|network\s+issue\s+connecting|connecting\s+to\s+the\s+server|please\s+try\s+again|\btimed\s*out\b|\b(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|ENOTFOUND)\b|socket\s+hang\s+up|fetch\s+failed|stream\s+disconnected|connection\s+(?:closed|reset|lost|aborted)|unexpected\s+EOF|streamGenerateContent[^\n]*\bEOF\b|API\s+error\b[^\n]*(?:\bEOF\b|timed?\s*out|timeout|\b(?:429|502|503|504)\b)|service\s+unavailable|bad\s+gateway|gateway\s+timeout|rate[_\s-]?limit(?:ed|\s+exceeded)?|too\s+many\s+requests|internal\s+server\s+error|\boverloaded\b|\b(?:http|status|error)\s*[:：]?\s*(?:429|502|503|504)\b|\b(?:429|502|503|504)\s+(?:too\s+many|bad\s+gateway|service\s+unavailable|gateway\s+timeout)|process\s+exited|网络(?:异常|中断|超时|错误)|连接(?:中断|失败|超时)|请求超时|服务暂时不可用|请稍后重试|请重试)/i;

const WARNING_BANNER_PREFIX_RE = /^(?:⚠|⚠️|❌|error:|failed:|fatal:)/i;
const STRICT_TRAILING_WARNING_PREFIX_RE = /^(?:⚠|⚠️|❌)\s*/;
const BENIGN_WARNING_LINE_RE =
  /^(?:⚠|⚠️|❌)\s*(?:注意|提示|提醒|警告|说明|摘要|巡检|结论|总结|风险|建议|待办|阻塞|失败用例|未通过|BUG-\d+|TC-\d+|RUN-\d+|HUB-\d+)(?:[\s:：—–-]|$)/i;

export interface UpstreamErrorTextCheck {
  isError: boolean;
  retryable: boolean;
  summary: string;
}

/**
 * Detects standalone upstream error banners returned as normal assistant text
 * (e.g. Antigravity ACP returning "⚠ There was a network issue connecting to the server, please try again."),
 * as well as mid-turn trailing standalone warning lines appended after earlier progress text.
 *
 * Evaluation order:
 *   1. Multi-line trailing strict `⚠`/`⚠️`/`❌` adapter error banner (any total length, classified
 *      strictly on the trailing line itself so earlier prose mentioning `403` never downgrades a
 *      trailing transient network disconnect).
 *   2. Short warning/error-prefixed standalone banner (`<= 360` chars and `<= 4` lines), excluding
 *      ordinary QA/summary note headers (`⚠️ 注意/巡检摘要/BUG-x`).
 *   3. Short unprefixed standalone upstream error text (`<= 220` chars and `<= 3` lines) matching
 *      strict HTTP/adapter error signatures so ordinary Chinese replies mentioning `403`/`timeout`
 *      never false-trigger.
 */
export function classifyUpstreamErrorText(finalText: string): UpstreamErrorTextCheck {
  const trimmed = (finalText ?? "").trim();
  if (!trimmed) {
    return { isError: false, retryable: false, summary: "" };
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  // 1. Mid-turn adapter disconnects often append a standalone `⚠`/`❌` error line after progress text.
  if (lines.length >= 2) {
    const trailingLine = lines[lines.length - 1]!;
    if (
      trailingLine.length <= 260 &&
      STRICT_TRAILING_WARNING_PREFIX_RE.test(trailingLine) &&
      !BENIGN_WARNING_LINE_RE.test(trailingLine)
    ) {
      const summary = trailingLine.replace(/\s+/g, " ").slice(0, 240);
      if (UPSTREAM_NON_RETRYABLE_BANNER_RE.test(trailingLine)) {
        return { isError: true, retryable: false, summary };
      }
      if (UPSTREAM_RETRYABLE_BANNER_RE.test(trailingLine)) {
        return { isError: true, retryable: true, summary };
      }
    }
  }

  // 2. Standalone error/warning-prefixed banner (bounded length & line count, excluding QA notes).
  const startsWithWarning = WARNING_BANNER_PREFIX_RE.test(trimmed);
  if (startsWithWarning) {
    if (
      trimmed.length <= 360 &&
      lines.length <= 4 &&
      !BENIGN_WARNING_LINE_RE.test(lines[0] ?? trimmed)
    ) {
      const singleLine = trimmed.replace(/\s+/g, " ").slice(0, 240);
      if (UPSTREAM_NON_RETRYABLE_BANNER_RE.test(trimmed)) {
        return { isError: true, retryable: false, summary: singleLine };
      }
      if (UPSTREAM_RETRYABLE_BANNER_RE.test(trimmed)) {
        return { isError: true, retryable: true, summary: singleLine };
      }
    }
    return { isError: false, retryable: false, summary: "" };
  }

  // 3. Unprefixed short standalone upstream error text (strict error signatures only).
  if (trimmed.length <= 220 && lines.length <= 3) {
    const singleLine = trimmed.replace(/\s+/g, " ").slice(0, 240);
    if (UPSTREAM_NON_RETRYABLE_BANNER_RE.test(trimmed)) {
      return { isError: true, retryable: false, summary: singleLine };
    }
    if (UPSTREAM_RETRYABLE_BANNER_RE.test(trimmed)) {
      return { isError: true, retryable: true, summary: singleLine };
    }
  }

  return { isError: false, retryable: false, summary: "" };
}

export function isRetryableAdapterError(errText: string): boolean {
  const text = (errText ?? "").trim();
  if (!text) return false;
  if (NON_RETRYABLE_ERROR_RE.test(text)) return false;
  return RETRYABLE_TRANSIENT_RE.test(text);
}

export function shouldSuppressWatchdogAlert(
  task: Pick<SwarmTaskRecord, "lastAlertedAt" | "lastAlertReason">,
  reason: TaskInterruptionReason,
  nowMs: number,
  cooldownMs: number,
): boolean {
  if (!task.lastAlertedAt || task.lastAlertReason !== reason) return false;
  const lastMs = Date.parse(task.lastAlertedAt);
  if (Number.isNaN(lastMs)) return false;
  return nowMs - lastMs < cooldownMs;
}

export function describeInterruptionReason(reason: TaskInterruptionReason): string {
  switch (reason) {
    case "adapter_error":
      return "适配器异常/超时中断";
    case "upstream_error_text":
      return "上游服务返回错误文本中断";
    case "silent_exit":
      return "静默结束回合（未更新终态且未回信）";
    case "bot_paused":
      return "执行人 Bot 已暂停或离线";
    case "orphaned_idle":
      return "任务悬空无人运行（可能因重启/中断遗留）";
    case "turn_stalled":
      return "执行回合长时间无工具或流式进展";
  }
}

export function buildTaskAutoRetryPrompt(params: {
  task: SwarmTaskRecord;
  reason: TaskInterruptionReason;
  detail: string;
  attempt: number;
  maxRetries: number;
}): string {
  const { task, reason, detail, attempt, maxRetries } = params;
  return [
    `[系统自动续跑 ${attempt}/${maxRetries}] 你上一轮执行任务「${task.title}」（${task.id}）时发生瞬时异常并中断。`,
    `- 中断原因: ${describeInterruptionReason(reason)}（${detail || "无附加详情"}）`,
    `- 当前任务状态: ${task.status}`,
    "",
    "续跑要求（务必遵守）：",
    "1. 先检查磁盘、git status / diff 或画布上已留下的进度，**直接在已有产出上续做，严禁推倒重来或回滚已完成部分**；",
    "2. 若确认全部工作已经完成，只需补做最终校验并收尾；",
    "3. 完成后务必调用 `update_task_status` 更新任务状态（`review` / `completed` / `blocked`），并调用 `send_message` 向派单方汇报结果。",
  ].join("\n");
}

export function buildTaskInterruptionAlertBody(params: {
  task: SwarmTaskRecord;
  reason: TaskInterruptionReason;
  detail: string;
  durationMs?: number;
  toolCount?: number;
  autoRetryCount: number;
  maxAutoRetries: number;
}): string {
  const { task, reason, detail, durationMs, toolCount, autoRetryCount, maxAutoRetries } = params;
  const lines = [
    `执行人「${task.assigneeBotName}」（${task.assigneeBotId}）负责的任务「${task.title}」（${task.id}）发生中断或未正常闭环：`,
    `- 归因类型: ${describeInterruptionReason(reason)} (${reason})`,
    `- 任务当前状态: ${task.status}`,
    `- 已自动续跑次数: ${autoRetryCount}/${maxAutoRetries}`,
    ...(durationMs !== undefined ? [`- 本轮已运行耗时: ${Math.round(durationMs / 1000)}s`] : []),
    ...(toolCount !== undefined ? [`- 本轮已执行工具数: ${toolCount}`] : []),
    ...(detail ? [`- 最后状态/错误摘要: ${detail.slice(0, 320)}`] : []),
    "",
    "建议处置：先检查目标工作区/画布的残留进度（不要直接推倒重来），确认后可续派原员工、改派其他成员，或介入接手收尾。",
  ];
  return lines.join("\n");
}
