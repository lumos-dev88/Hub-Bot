/**
 * Hub-Bot CLI — Status Probing, Diagnostics (`doctor`), Bot Table, and Lock Control
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  readApiToken,
  resolveHomeDir,
  resolveHubDirInfo,
  resolveHubUrl,
  type HubDirResolution,
} from "./env.js";

export type BotChannelType = "wechat" | "dingtalk" | "feishu" | "devtailor";

export const SUPPORTED_CHANNELS: readonly BotChannelType[] = [
  "wechat",
  "dingtalk",
  "feishu",
  "devtailor",
];

export const CHANNEL_LABELS: Record<BotChannelType, string> = {
  wechat: "微信",
  dingtalk: "钉钉",
  feishu: "飞书",
  devtailor: "DevTailor",
};

export interface CliBotProject {
  id: string;
  name: string;
  workingDir: string;
  sessionId?: string;
}

export interface CliBotChannelSummary {
  type: BotChannelType;
  configured: boolean;
  connected: boolean;
  status: "online" | "offline" | "unconfigured" | "error";
  summary: string;
  lastError?: string;
}

export interface CliWorkspaceSummary {
  workspace: {
    id: string;
    name: string;
    description?: string;
    rootDir?: string;
  };
  botCount: number;
  runningBotCount: number;
  unreadMailCount: number;
  unreadActionCount?: number;
  openTodoCount?: number;
  scheduledTimerCount?: number;
}

export interface CliBotView {
  bot: {
    id: string;
    workspaceId?: string;
    name: string;
    description?: string;
    tier?: "leader" | "lead" | "worker";
    roleTitle?: string;
    reportsTo?: string;
    framework: string;
    frameworkConfig?: {
      model?: string;
      workingDir?: string;
    };
    enabled: boolean;
  };
  runtime: {
    status: "running" | "stopped" | "starting" | "error";
    sessionId?: string;
    lastError?: string;
    activeTurns?: number;
    currentModelId?: string;
    unreadMailCount?: number;
  };
  projects?: CliBotProject[];
  selectedProjectIds?: string[];
  selectedDirs?: string[];
  activeProjectId?: string;
  channels?: CliBotChannelSummary[];
}

export type ApiErrorCode =
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "INVALID_JSON"
  | "VALIDATION_ERROR"
  | "WORKSPACE_NOT_FOUND"
  | "BOT_NOT_FOUND"
  | "PROJECT_NOT_FOUND"
  | "TASK_NOT_FOUND"
  | "TIMER_NOT_FOUND"
  | "ACTION_NOT_FOUND"
  | "TODO_NOT_FOUND"
  | "ANNOUNCEMENT_NOT_FOUND"
  | "TABLE_NOT_FOUND"
  | "TABLE_ROW_NOT_FOUND"
  | "BLACKBOARD_ENTRY_NOT_FOUND"
  | "TOKEN_NOT_FOUND"
  | "CHANNEL_NOT_SUPPORTED"
  | "ROUTE_NOT_FOUND"
  | "CONFLICT"
  | "HUB_LOCKED"
  | "BOT_PAUSED"
  | "ADAPTER_ERROR"
  | "INTERNAL_ERROR"
  | (string & {});

export interface ApiErrorDetail {
  code: ApiErrorCode;
  message: string;
  details?: unknown;
}

export interface ApiSuccessEnvelope<T> {
  ok: true;
  data: T;
  requestId: string;
}

export interface ApiErrorEnvelope {
  ok: false;
  error: ApiErrorDetail;
  requestId: string;
}

export type ApiEnvelope<T> = ApiSuccessEnvelope<T> | ApiErrorEnvelope;

export function formatApiErrorDetail(
  error: { code?: unknown; message?: unknown },
  requestId?: unknown,
): string {
  const code =
    typeof error.code === "string" && error.code.trim()
      ? error.code.trim()
      : "UNKNOWN_ERROR";
  const message =
    typeof error.message === "string" && error.message.trim()
      ? error.message.trim()
      : "请求失败";
  const reqId =
    typeof requestId === "string" && requestId.trim() ? requestId.trim() : "";
  return reqId ? `[${code}] ${message} (requestId=${reqId})` : `[${code}] ${message}`;
}

export type ParsedEnvelopeResult<T> =
  | {
      kind: "ok";
      data: T;
      requestId: string;
    }
  | {
      kind: "api_error";
      code: string;
      message: string;
      details?: unknown;
      requestId?: string;
      formatted: string;
    }
  | {
      kind: "invalid";
      reason: string;
    };

export function parseApiEnvelope<T>(status: number, body: string): ParsedEnvelopeResult<T> {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch (err) {
    if (status !== 200) {
      return { kind: "invalid", reason: `HTTP ${status}` };
    }
    return {
      kind: "invalid",
      reason: `invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      kind: "invalid",
      reason: status !== 200 ? `HTTP ${status}` : "response is not a JSON object",
    };
  }

  const obj = raw as Record<string, unknown>;
  const requestId = typeof obj.requestId === "string" ? obj.requestId : undefined;

  if (obj.ok === false && obj.error && typeof obj.error === "object") {
    const errObj = obj.error as Record<string, unknown>;
    const code = typeof errObj.code === "string" && errObj.code ? errObj.code : "UNKNOWN_ERROR";
    const message =
      typeof errObj.message === "string" && errObj.message ? errObj.message : `HTTP ${status}`;
    return {
      kind: "api_error",
      code,
      message,
      details: errObj.details,
      requestId,
      formatted: formatApiErrorDetail({ code, message }, requestId),
    };
  }

  if (status < 200 || status >= 300) {
    return { kind: "invalid", reason: `HTTP ${status}` };
  }

  if (obj.ok === true && obj.data !== undefined && obj.data !== null) {
    return {
      kind: "ok",
      data: obj.data as T,
      requestId: requestId ?? "",
    };
  }

  return { kind: "invalid", reason: "invalid API envelope (missing ok/data)" };
}

export type HealthParseResult =
  | {
      kind: "online";
      name: string;
      version: string;
      uptime: number;
      locked: boolean;
      requestId?: string;
    }
  | {
      kind: "invalid";
      reason: string;
    };

export type BotsParseResult =
  | {
      kind: "ok";
      bots: CliBotView[];
      workspaces?: CliWorkspaceSummary[];
      requestId?: string;
    }
  | {
      kind: "unauthorized";
      reason?: string;
    }
  | {
      kind: "invalid";
      reason: string;
    };

export interface HubStatusData {
  hub: {
    name: string;
    version: string;
    pid: number;
    hubDir: string;
    uptime: number;
    memoryMb: number;
    startedAt: string;
    locked: boolean;
    lock?: unknown;
  };
  bots: {
    total: number;
    running: number;
    items: CliBotView[];
  };
}

export type StatusParseResult =
  | {
      kind: "ok";
      data: HubStatusData;
      requestId?: string;
    }
  | {
      kind: "unauthorized";
      reason?: string;
    }
  | {
      kind: "invalid";
      reason: string;
    };

function normalizeBotViews(rawBots: CliBotView[]): CliBotView[] {
  return rawBots.map((view) => ({
    ...view,
    channels: Array.isArray(view.channels)
      ? view.channels.filter((ch): ch is CliBotChannelSummary =>
          Boolean(ch && SUPPORTED_CHANNELS.includes(ch.type)),
        )
      : [],
  }));
}

export function parseHealthResponse(status: number, body: string): HealthParseResult {
  const envRes = parseApiEnvelope<{
    name?: unknown;
    version?: unknown;
    uptime?: unknown;
    locked?: unknown;
  }>(status, body);

  if (envRes.kind === "api_error") {
    return { kind: "invalid", reason: envRes.formatted };
  }
  if (envRes.kind === "invalid") {
    return { kind: "invalid", reason: envRes.reason };
  }

  const data = envRes.data;
  if (data && typeof data === "object" && typeof data.version === "string" && typeof data.uptime === "number") {
    return {
      kind: "online",
      name: typeof data.name === "string" && data.name ? data.name : "hub-bot",
      version: data.version,
      uptime: data.uptime,
      locked: data.locked === true,
      ...(envRes.requestId ? { requestId: envRes.requestId } : {}),
    };
  }
  return { kind: "invalid", reason: "missing version/uptime in /health response" };
}

export function parseBotsResponse(status: number, body: string): BotsParseResult {
  const envRes = parseApiEnvelope<{ bots?: unknown; workspaces?: unknown }>(status, body);

  if (envRes.kind === "api_error") {
    if (status === 401 || status === 403 || envRes.code === "UNAUTHORIZED") {
      return { kind: "unauthorized", reason: envRes.formatted };
    }
    return { kind: "invalid", reason: envRes.formatted };
  }

  if (status === 401 || status === 403) {
    return { kind: "unauthorized" };
  }

  if (envRes.kind === "invalid") {
    return { kind: "invalid", reason: envRes.reason };
  }

  const data = envRes.data;
  if (!data || typeof data !== "object" || !Array.isArray(data.bots)) {
    return { kind: "invalid", reason: "missing data.bots array in /api/bots response" };
  }

  return {
    kind: "ok",
    bots: normalizeBotViews(data.bots as CliBotView[]),
    ...(Array.isArray(data.workspaces)
      ? { workspaces: data.workspaces as CliWorkspaceSummary[] }
      : {}),
    ...(envRes.requestId ? { requestId: envRes.requestId } : {}),
  };
}

export function parseStatusResponse(status: number, body: string): StatusParseResult {
  const envRes = parseApiEnvelope<HubStatusData>(status, body);

  if (envRes.kind === "api_error") {
    if (status === 401 || status === 403 || envRes.code === "UNAUTHORIZED") {
      return { kind: "unauthorized", reason: envRes.formatted };
    }
    return { kind: "invalid", reason: envRes.formatted };
  }

  if (status === 401 || status === 403) {
    return { kind: "unauthorized" };
  }

  if (envRes.kind === "invalid") {
    return { kind: "invalid", reason: envRes.reason };
  }

  const data = envRes.data;
  if (
    !data ||
    typeof data !== "object" ||
    !data.hub ||
    typeof data.hub !== "object" ||
    !data.bots ||
    typeof data.bots !== "object" ||
    !Array.isArray(data.bots.items)
  ) {
    return { kind: "invalid", reason: "missing data.hub/bots in /api/status response" };
  }

  return {
    kind: "ok",
    data: {
      hub: data.hub,
      bots: {
        total: data.bots.total,
        running: data.bots.running,
        items: normalizeBotViews(data.bots.items),
      },
    },
    ...(envRes.requestId ? { requestId: envRes.requestId } : {}),
  };
}

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export async function fetchWithTimeout(
  url: string,
  opts: {
    method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    token?: string;
    body?: unknown;
    timeoutMs?: number;
    fetchImpl?: FetchLike;
  } = {},
): Promise<{ status: number; body: string }> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 2500);
  try {
    const headers: Record<string, string> = {};
    if (opts.token) {
      headers.Authorization = `Bearer ${opts.token}`;
    }
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const res = await fetchFn(url, {
      method: opts.method ?? "GET",
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: controller.signal,
    });
    return {
      status: res.status,
      body: await res.text(),
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface LocalDoctorCheck {
  name: string;
  ok: boolean;
  optional?: boolean;
  detail?: string;
  hint?: string;
}

export type CliDoctorCheckStatus = "ok" | "warn" | "error";

export interface CliDoctorCheckItem {
  id: string;
  label: string;
  status: CliDoctorCheckStatus;
  summary: string;
  detail?: string;
  fixable?: boolean;
  suggestion?: string;
}

export interface CliDoctorReport {
  generatedAt: string;
  hubDir?: string;
  version?: string;
  expectedEdgeVersion?: string | null;
  summary: {
    status: CliDoctorCheckStatus;
    ok: number;
    warn: number;
    error: number;
    fixable: number;
  };
  checks: CliDoctorCheckItem[];
}

export interface CliDoctorFixAction {
  id: string;
  action: string;
}

export type CliDoctorFixOutcome =
  | {
      ok: true;
      mode: "online";
      baseUrl: string;
      hubDir: string;
      fixed: CliDoctorFixAction[];
      report: CliDoctorReport;
      requestId?: string;
    }
  | {
      ok: true;
      mode: "offline";
      baseUrl: string;
      hubDir: string;
      fixed: CliDoctorFixAction[];
      localChecks: LocalDoctorCheck[];
    }
  | {
      ok: false;
      mode: "online" | "offline";
      baseUrl: string;
      hubDir: string;
      status?: number;
      error: string;
    };

export interface HubProbeReport {
  baseUrl: string;
  dirInfo: HubDirResolution;
  hasApiToken: boolean;
  health:
    | {
        online: true;
        name: string;
        version: string;
        uptime: number;
        locked: boolean;
      }
    | {
        online: false;
        reason: string;
      };
  botsResult: BotsParseResult | { kind: "skipped"; reason: string };
  workspaces?: CliWorkspaceSummary[];
  localChecks?: LocalDoctorCheck[];
  serverDoctor?: CliDoctorReport;
}

function whichBinary(cmd: string): string | null {
  try {
    return execFileSync("/usr/bin/which", [cmd], { encoding: "utf-8" }).trim() || null;
  } catch {
    return null;
  }
}

export function collectLocalDoctorChecks(opts: {
  dirInfo: HubDirResolution;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  whichFn?: (cmd: string) => string | null;
}): LocalDoctorCheck[] {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? os.platform();
  const which = opts.whichFn ?? whichBinary;
  const home = resolveHomeDir(env);
  const { hubDir } = opts.dirInfo;

  const checks: LocalDoctorCheck[] = [];

  const bunAvailable = Boolean(
    (process.execPath && process.execPath.includes("bun")) || which("bun"),
  );
  checks.push({
    name: "Bun 运行时",
    ok: bunAvailable,
    hint: bunAvailable ? undefined : "请安装 Bun >= 1.1.0: https://bun.sh",
  });

  const dirExists = fs.existsSync(hubDir);
  if (dirExists) {
    let modeOk = true;
    let modeOctal = "";
    try {
      const mode = fs.statSync(hubDir).mode & 0o777;
      modeOctal = `0${mode.toString(8)}`;
      modeOk = (mode & 0o077) === 0;
    } catch {
      modeOk = false;
    }
    checks.push({
      name: `数据目录权限 (${hubDir})`,
      ok: modeOk,
      detail: modeOctal || undefined,
      hint: modeOk ? undefined : `建议收紧权限: chmod 700 "${hubDir}"`,
    });
  } else {
    checks.push({
      name: `数据目录 (${hubDir})`,
      ok: false,
      hint: "尚未初始化，启动 Hub Server 或运行 hub-bot install 后自动创建",
    });
  }

  const tokenFile = path.join(hubDir, "api-token");
  if (fs.existsSync(tokenFile)) {
    let tokenModeOk = true;
    try {
      const st = fs.lstatSync(tokenFile);
      tokenModeOk = st.isFile() && (st.mode & 0o077) === 0;
    } catch {
      tokenModeOk = false;
    }
    checks.push({
      name: "API Token 文件权限",
      ok: tokenModeOk,
      detail: tokenFile,
      hint: tokenModeOk ? undefined : `建议收紧权限: chmod 600 "${tokenFile}"`,
    });
  } else {
    const hasEnvToken = Boolean(env.HUB_BOT_API_TOKEN?.trim() || env.HUB_API_TOKEN?.trim());
    checks.push({
      name: "API Token 配置",
      ok: hasEnvToken,
      optional: true,
      hint: hasEnvToken
        ? "使用环境变量 Token"
        : `未检测到 ${tokenFile}，运行 hub-bot install 可自动生成`,
    });
  }

  if (platform === "darwin") {
    const plistPath = path.join(home, "Library", "LaunchAgents", "com.hub-bot.plist");
    const exists = fs.existsSync(plistPath);
    checks.push({
      name: "macOS LaunchAgent 服务单元",
      ok: exists,
      optional: true,
      detail: plistPath,
      hint: exists ? undefined : "如需开机自启后台驻留，可运行 hub-bot install",
    });
  } else if (platform === "linux") {
    const unitPath = path.join(home, ".config", "systemd", "user", "hub-bot.service");
    const exists = fs.existsSync(unitPath);
    checks.push({
      name: "Linux systemd 用户服务单元",
      ok: exists,
      optional: true,
      detail: unitPath,
      hint: exists ? undefined : "如需后台常驻，可运行 hub-bot install",
    });
  }

  const ffmpegOk = Boolean(which("ffmpeg") || env.HUB_BOT_FFMPEG_PATH || env.FORGE_FFMPEG_PATH);
  checks.push({
    name: "ffmpeg（语音消息收发可选依赖）",
    ok: ffmpegOk,
    optional: true,
    hint: ffmpegOk ? undefined : "如需微信语音合成/转写，可安装: brew install ffmpeg",
  });

  return checks;
}

export async function probeHubStatus(opts: {
  dirOverride?: string;
  urlOverride?: string;
  env?: NodeJS.ProcessEnv;
  includeLocalChecks?: boolean;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
  platform?: NodeJS.Platform;
  whichFn?: (cmd: string) => string | null;
} = {}): Promise<HubProbeReport> {
  const env = opts.env ?? process.env;
  const dirInfo = resolveHubDirInfo(opts.dirOverride, env);
  const baseUrl = resolveHubUrl(opts.urlOverride, env);
  const token = readApiToken(dirInfo.hubDir, env);

  const localChecks = opts.includeLocalChecks
    ? collectLocalDoctorChecks({
        dirInfo,
        env,
        platform: opts.platform,
        whichFn: opts.whichFn,
      })
    : undefined;

  let health: HubProbeReport["health"];
  try {
    const res = await fetchWithTimeout(`${baseUrl}/health`, {
      timeoutMs: opts.timeoutMs ?? 2500,
      fetchImpl: opts.fetchImpl,
    });
    const parsed = parseHealthResponse(res.status, res.body);
    if (parsed.kind === "online") {
      health = {
        online: true,
        name: parsed.name,
        version: parsed.version,
        uptime: parsed.uptime,
        locked: parsed.locked,
      };
    } else {
      health = { online: false, reason: parsed.reason };
    }
  } catch (err) {
    health = {
      online: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  if (!health.online) {
    return {
      baseUrl,
      dirInfo,
      hasApiToken: Boolean(token),
      health,
      botsResult: { kind: "skipped", reason: "Hub 未在线" },
      localChecks,
    };
  }

  let botsResult: HubProbeReport["botsResult"];
  try {
    const res = await fetchWithTimeout(`${baseUrl}/api/bots`, {
      token,
      timeoutMs: opts.timeoutMs ?? 2500,
      fetchImpl: opts.fetchImpl,
    });
    botsResult = parseBotsResponse(res.status, res.body);
  } catch (err) {
    botsResult = {
      kind: "invalid",
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  // Silently probe GET /api/workspaces for per-workspace action/todo/timer summary counts.
  // Older servers or stripped mocks without /api/workspaces degrade gracefully without error.
  let workspaces: CliWorkspaceSummary[] | undefined =
    botsResult.kind === "ok" && botsResult.workspaces ? botsResult.workspaces : undefined;
  try {
    const wsRes = await fetchWithTimeout(`${baseUrl}/api/workspaces`, {
      token,
      timeoutMs: opts.timeoutMs ?? 2500,
      fetchImpl: opts.fetchImpl,
    });
    const parsedWs = parseApiEnvelope<{ workspaces?: unknown }>(wsRes.status, wsRes.body);
    if (parsedWs.kind === "ok" && parsedWs.data && Array.isArray(parsedWs.data.workspaces)) {
      workspaces = parsedWs.data.workspaces as CliWorkspaceSummary[];
    }
  } catch {
    // best-effort silent fallback
  }

  // Best-effort probe GET /api/doctor when running in doctor mode against a Hub server
  let serverDoctor: CliDoctorReport | undefined;
  if (opts.includeLocalChecks) {
    try {
      const docRes = await fetchWithTimeout(`${baseUrl}/api/doctor`, {
        token,
        timeoutMs: opts.timeoutMs ?? 2500,
        fetchImpl: opts.fetchImpl,
      });
      const parsedDoc = parseApiEnvelope<CliDoctorReport>(docRes.status, docRes.body);
      if (
        parsedDoc.kind === "ok" &&
        parsedDoc.data &&
        typeof parsedDoc.data === "object" &&
        Array.isArray(parsedDoc.data.checks) &&
        parsedDoc.data.summary
      ) {
        serverDoctor = parsedDoc.data;
      }
    } catch {
      // best-effort silent fallback
    }
  }

  return {
    baseUrl,
    dirInfo,
    hasApiToken: Boolean(token),
    health,
    botsResult,
    ...(workspaces ? { workspaces } : {}),
    localChecks,
    ...(serverDoctor ? { serverDoctor } : {}),
  };
}

export function resolveActiveProjectDir(view: CliBotView): string {
  if (Array.isArray(view.selectedProjectIds) && view.selectedProjectIds.length === 0) {
    return "(全局访问)";
  }
  if (Array.isArray(view.selectedDirs) && view.selectedDirs.length > 0) {
    return view.selectedDirs.join(", ");
  }
  const projects = view.projects ?? [];
  if (Array.isArray(view.selectedProjectIds) && view.selectedProjectIds.length > 0 && projects.length > 0) {
    const dirs = view.selectedProjectIds
      .map((id) => projects.find((p) => p.id === id)?.workingDir?.trim())
      .filter((d): d is string => Boolean(d));
    if (dirs.length > 0) return dirs.join(", ");
  }
  if (projects.length > 0) {
    const active =
      projects.find((p) => p.id === view.activeProjectId) ?? projects[0];
    if (active?.workingDir?.trim()) {
      return active.workingDir.trim();
    }
  }
  return view.bot.frameworkConfig?.workingDir?.trim() || "(未设置)";
}

export function formatBoundChannelsSummary(
  channels: CliBotChannelSummary[] | undefined,
  opts: { onlyBound?: boolean } = {},
): string {
  const byType = new Map<BotChannelType, CliBotChannelSummary>();
  for (const ch of channels ?? []) {
    if (SUPPORTED_CHANNELS.includes(ch.type)) {
      byType.set(ch.type, ch);
    }
  }

  const parts: string[] = [];
  for (const type of SUPPORTED_CHANNELS) {
    const label = CHANNEL_LABELS[type];
    const item = byType.get(type);
    const isBound = Boolean(item && (item.configured || item.connected || item.status === "online"));
    if (opts.onlyBound && !isBound) continue;

    if (!item || item.status === "unconfigured" || (!item.configured && !item.connected)) {
      parts.push(`${label}:未配置`);
    } else if (item.status === "online" || item.connected) {
      parts.push(`${label}:在线`);
    } else if (item.status === "error") {
      parts.push(`${label}:异常`);
    } else {
      parts.push(`${label}:已配置(离线)`);
    }
  }

  if (parts.length === 0) {
    return "无已绑定渠道";
  }
  return parts.join(" | ");
}

export function formatUptime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0s";
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

export function formatHubProbeReport(
  report: HubProbeReport,
  mode: "status" | "doctor" = "status",
): string {
  const lines: string[] = [];
  lines.push(mode === "doctor" ? "🩺 Hub-Bot Doctor 诊断报告" : "📡 Hub-Bot 运行状态");
  lines.push("────────────────────────────────────────────────────────");

  if (report.health.online) {
    const lockBadge = report.health.locked ? "🔒 已锁定 (出站与转发已拦截)" : "🔓 正常 (未锁定)";
    lines.push(
      `服务状态:  ✓ 在线 (${report.health.name} v${report.health.version}, 运行 ${formatUptime(report.health.uptime)})`,
    );
    lines.push(`监听地址:  ${report.baseUrl}`);
    lines.push(`锁定状态:  ${lockBadge}`);
  } else {
    lines.push(`服务状态:  ✗ 离线或无响应 (${report.baseUrl})`);
    lines.push(`失败原因:  ${report.health.reason}`);
  }

  if (report.dirInfo.isLegacyFallback) {
    lines.push(`数据目录:  ${report.dirInfo.hubDir}  ⚠️ [兼容回退模式: 读取旧 ~/.forge-hub]`);
    lines.push(
      `           提示: 运行 \`hub-bot migrate\` 可将资产非破坏性迁移至 ${report.dirInfo.canonicalDir}`,
    );
  } else {
    lines.push(`数据目录:  ${report.dirInfo.hubDir}`);
  }

  if (report.localChecks && report.localChecks.length > 0) {
    lines.push("");
    lines.push("环境自检:");
    for (const c of report.localChecks) {
      const icon = c.ok ? "✓" : c.optional ? "ℹ️" : "✗";
      const detail = c.detail ? ` [${c.detail}]` : "";
      lines.push(`  ${icon} ${c.name}${detail}`);
      if (!c.ok && c.hint) {
        lines.push(`     └─ ${c.hint}`);
      }
    }
  }

  if (report.serverDoctor && report.serverDoctor.checks.length > 0) {
    const s = report.serverDoctor.summary;
    lines.push("");
    lines.push(
      `中心体检 (${s.ok} 通过 / ${s.warn} 警告 / ${s.error} 错误${s.fixable > 0 ? ` · ${s.fixable} 项可 --fix 自动修复` : ""}):`,
    );
    for (const c of report.serverDoctor.checks) {
      const icon = c.status === "ok" ? "✓" : c.status === "warn" ? "⚠️" : "✗";
      lines.push(`  ${icon} ${c.label}: ${c.summary}`);
      if (c.detail) lines.push(`     ├─ ${c.detail}`);
      if (c.status !== "ok" && c.suggestion) lines.push(`     └─ ${c.suggestion}`);
    }
  }

  lines.push("");
  const reportWorkspaces =
    report.workspaces ?? (report.botsResult.kind === "ok" ? (report.botsResult.workspaces ?? []) : []);
  if (report.botsResult.kind === "ok") {
    const bots = report.botsResult.bots;
    const workspaces = reportWorkspaces;
    const wsNameMap = new Map(workspaces.map((w) => [w.workspace.id, w.workspace.name]));
    const showWsTag = workspaces.length > 1;
    lines.push(
      workspaces.length > 1
        ? `已配置 Bot (${bots.length} · 跨 ${workspaces.length} 个隔离项目):`
        : `已配置 Bot (${bots.length}):`,
    );
    if (bots.length === 0) {
      lines.push("  (暂无已配置的 Bot，可在 Web 控制台创建)");
    } else {
      for (const view of bots) {
        const runtimeIcon =
          view.runtime.status === "running"
            ? "● running"
            : view.runtime.status === "starting"
              ? "◐ starting"
              : view.runtime.status === "error"
                ? "✗ error"
                : "○ stopped";
        const projectDir = resolveActiveProjectDir(view);
        const channelsText = formatBoundChannelsSummary(view.channels, { onlyBound: true });
        const tierBadge = view.bot.tier ? ` (${view.bot.tier})` : "";
        const wsName = view.bot.workspaceId ? wsNameMap.get(view.bot.workspaceId) : undefined;
        const wsPrefix = showWsTag && wsName ? `[${wsName}] ` : "";
        const mailTip = view.runtime.unreadMailCount ? ` · 未读邮件:${view.runtime.unreadMailCount}` : "";
        lines.push(
          `  • ${wsPrefix}${view.bot.name}${tierBadge} (${view.bot.id}) [${view.bot.framework}] — ${runtimeIcon}${mailTip}`,
        );
        lines.push(`    项目目录: ${projectDir}`);
        lines.push(`    绑定渠道: ${channelsText}`);
        if (view.runtime.lastError) {
          lines.push(`    最近错误: ${view.runtime.lastError}`);
        }
      }
    }
  } else if (report.botsResult.kind === "unauthorized") {
    const authDetail = report.botsResult.reason ?? "HTTP 401";
    lines.push(
      `Bot 列表:  ⚠️ 未授权 (${authDetail}) — 请检查 ${path.join(report.dirInfo.hubDir, "api-token")} 或环境变量 HUB_BOT_API_TOKEN`,
    );
  } else if (report.botsResult.kind === "invalid") {
    lines.push(`Bot 列表:  ✗ 获取失败 (${report.botsResult.reason})`);
  } else {
    lines.push(`Bot 列表:  - 未探测 (${report.botsResult.reason})`);
  }

  if (report.health.online && reportWorkspaces.length > 0) {
    lines.push("");
    lines.push(`项目汇总 (${reportWorkspaces.length}):`);
    for (const item of reportWorkspaces) {
      const wsName = item.workspace?.name || item.workspace?.id || "未命名项目";
      const wsId = item.workspace?.id || "";
      const metrics: string[] = [
        `Bot:${item.runningBotCount}/${item.botCount}`,
        `未读邮件:${item.unreadMailCount}`,
      ];
      if (typeof item.unreadActionCount === "number") {
        metrics.push(`待处理:${item.unreadActionCount}`);
      }
      if (typeof item.openTodoCount === "number") {
        metrics.push(`待办:${item.openTodoCount}`);
      }
      if (typeof item.scheduledTimerCount === "number") {
        metrics.push(`定时:${item.scheduledTimerCount}`);
      }
      lines.push(`  • ${wsName}${wsId ? ` (${wsId})` : ""} — ${metrics.join(" · ")}`);
    }
  }

  return lines.join("\n");
}

function padColumn(value: string, width: number): string {
  const len = Bun.stringWidth ? Bun.stringWidth(value) : value.length;
  if (len >= width) return value;
  return value + " ".repeat(width - len);
}

export function formatBotsTable(bots: CliBotView[]): string {
  if (bots.length === 0) {
    return "暂无已配置的 Bot。打开 Hub-Bot Web 控制台 (http://127.0.0.1:9900) 创建你的第一个 Bot。";
  }

  const rows = bots.map((view) => {
    const onlineChannels = (view.channels ?? [])
      .filter((ch) => SUPPORTED_CHANNELS.includes(ch.type) && (ch.status === "online" || ch.connected))
      .map((ch) => CHANNEL_LABELS[ch.type]);
    const configuredOffline = (view.channels ?? [])
      .filter(
        (ch) =>
          SUPPORTED_CHANNELS.includes(ch.type) &&
          ch.configured &&
          ch.status !== "online" &&
          !ch.connected,
      )
      .map((ch) => `${CHANNEL_LABELS[ch.type]}(离线)`);

    const channelCell =
      [...onlineChannels, ...configuredOffline].join(", ") || "-";

    return {
      id: view.bot.id,
      name: view.bot.name,
      framework: view.bot.framework,
      status: view.bot.enabled ? view.runtime.status : `${view.runtime.status}(disabled)`,
      projectDir: resolveActiveProjectDir(view),
      channels: channelCell,
    };
  });

  const headers = {
    id: "ID",
    name: "名称",
    framework: "框架",
    status: "运行态",
    channels: "已上线/绑定渠道",
    projectDir: "当前作用目录",
  };

  const widthOf = (key: keyof typeof headers) => {
    const measure = (s: string) => (Bun.stringWidth ? Bun.stringWidth(s) : s.length);
    return Math.max(measure(headers[key]), ...rows.map((r) => measure(r[key])));
  };

  const wId = widthOf("id");
  const wName = widthOf("name");
  const wFw = widthOf("framework");
  const wStatus = widthOf("status");
  const wCh = widthOf("channels");

  const lines: string[] = [];
  lines.push(
    [
      padColumn(headers.id, wId),
      padColumn(headers.name, wName),
      padColumn(headers.framework, wFw),
      padColumn(headers.status, wStatus),
      padColumn(headers.channels, wCh),
      headers.projectDir,
    ].join("  "),
  );
  lines.push("─".repeat(wId + wName + wFw + wStatus + wCh + 26));

  for (const r of rows) {
    lines.push(
      [
        padColumn(r.id, wId),
        padColumn(r.name, wName),
        padColumn(r.framework, wFw),
        padColumn(r.status, wStatus),
        padColumn(r.channels, wCh),
        r.projectDir,
      ].join("  "),
    );
  }

  return lines.join("\n");
}

export async function setHubLockState(
  lock: boolean,
  opts: {
    dirOverride?: string;
    urlOverride?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    fetchImpl?: FetchLike;
  } = {},
): Promise<
  | { ok: true; locked: boolean }
  | { ok: false; status?: number; error: string }
> {
  const env = opts.env ?? process.env;
  const dirInfo = resolveHubDirInfo(opts.dirOverride, env);
  const baseUrl = resolveHubUrl(opts.urlOverride, env);
  const token = readApiToken(dirInfo.hubDir, env);
  const endpoint = lock ? "/api/lock" : "/api/unlock";

  try {
    const res = await fetchWithTimeout(`${baseUrl}${endpoint}`, {
      method: "POST",
      token,
      timeoutMs: opts.timeoutMs ?? 2500,
      fetchImpl: opts.fetchImpl,
    });
    const envRes = parseApiEnvelope<{ locked?: unknown }>(res.status, res.body);
    if (envRes.kind === "api_error") {
      return {
        ok: false,
        status: res.status,
        error: envRes.formatted,
      };
    }
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        status: res.status,
        error: "鉴权失败 (HTTP 401)：请确认 api-token 或环境变量 HUB_BOT_API_TOKEN 正确",
      };
    }
    if (envRes.kind === "invalid") {
      return {
        ok: false,
        status: res.status,
        error:
          res.status !== 200
            ? `HTTP ${res.status}: ${res.body.slice(0, 200)}`
            : envRes.reason,
      };
    }
    const locked =
      envRes.data && typeof envRes.data === "object" && typeof envRes.data.locked === "boolean"
        ? envRes.data.locked
        : lock;
    return { ok: true, locked };
  } catch (err) {
    return {
      ok: false,
      error: `无法连接 Hub (${baseUrl}): ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

const CLI_SENSITIVE_REL_PATHS: readonly string[] = [
  "api-token",
  "tts-config.json",
  path.join("state", "wechat", "account.json"),
  path.join("state", "nodes.json"),
  path.join("state", "mcp-servers.json"),
];

const CLI_TMP_SCAN_SKIP_DIRS = new Set([
  "backups",
  "git",
  "package",
  "node_modules",
  ".git",
  ".restart-backup",
]);

function isCliOrphanTmpName(name: string): boolean {
  return name.endsWith(".tmp") || /\.tmp\.[A-Za-z0-9._-]+$/.test(name);
}

function formatCliBackupStamp(date: Date): string {
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}-` +
    `${pad(date.getUTCMilliseconds(), 3)}`
  );
}

export function applyLocalDoctorSafeFix(
  hubDir: string,
  opts?: { platform?: NodeJS.Platform; now?: () => Date },
): CliDoctorFixAction[] {
  const platform = opts?.platform ?? os.platform();
  const nowFn = opts?.now ?? (() => new Date());
  const fixed: CliDoctorFixAction[] = [];

  if (!fs.existsSync(hubDir)) {
    return fixed;
  }

  // 1. Tighten existing sensitive files to 0600 on POSIX
  if (platform !== "win32") {
    const candidates: string[] = [...CLI_SENSITIVE_REL_PATHS];
    const botsDir = path.join(hubDir, "state", "bots");
    try {
      if (fs.existsSync(botsDir) && fs.statSync(botsDir).isDirectory()) {
        for (const entry of fs.readdirSync(botsDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
          for (const cred of ["wechat.json", "dingtalk.json", "feishu.json", "devtailor-tokens.json"]) {
            candidates.push(path.join("state", "bots", entry.name, cred));
          }
        }
      }
    } catch {
      // ignore
    }

    for (const rel of candidates) {
      const fullPath = path.join(hubDir, rel);
      try {
        const st = fs.lstatSync(fullPath);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        const mode = st.mode & 0o777;
        if (mode !== 0o600) {
          fs.chmodSync(fullPath, 0o600);
          fixed.push({
            id: "secret_permissions",
            action: `已将 ${rel.split(path.sep).join("/")} 权限从 0${mode.toString(8)} 收紧为 0600`,
          });
        }
      } catch {
        // does not exist or unreadable
      }
    }
  }

  // 2. Move orphan *.tmp files to hubDir/backups/doctor-tmp-<ts>/ (NEVER delete!)
  const orphans: Array<{ fullPath: string; relPath: string }> = [];
  const scanDir = (dir: string, depth: number, maxDepth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth === 0 && CLI_TMP_SCAN_SKIP_DIRS.has(entry.name)) continue;
        if (depth < maxDepth && entry.name !== "backups") {
          scanDir(fullPath, depth + 1, maxDepth);
        }
      } else if (entry.isFile() && isCliOrphanTmpName(entry.name)) {
        orphans.push({
          fullPath,
          relPath: path.relative(hubDir, fullPath).split(path.sep).join("/"),
        });
      }
    }
  };

  try {
    for (const entry of fs.readdirSync(hubDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile() && isCliOrphanTmpName(entry.name)) {
        orphans.push({ fullPath: path.join(hubDir, entry.name), relPath: entry.name });
      }
    }
  } catch {
    // ignore
  }
  const stateDir = path.join(hubDir, "state");
  if (fs.existsSync(stateDir)) {
    scanDir(stateDir, 1, 5);
  }
  orphans.sort((a, b) => a.relPath.localeCompare(b.relPath));

  if (orphans.length > 0) {
    const stamp = formatCliBackupStamp(nowFn());
    const backupRoot = path.join(hubDir, "backups", `doctor-tmp-${stamp}`);
    fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
    for (const orphan of orphans) {
      const dstPath = path.join(backupRoot, orphan.relPath);
      fs.mkdirSync(path.dirname(dstPath), { recursive: true, mode: 0o700 });
      try {
        fs.renameSync(orphan.fullPath, dstPath);
        const relDst = path.relative(hubDir, dstPath).split(path.sep).join("/");
        fixed.push({
          id: "temp_files",
          action: `已将孤儿临时文件 ${orphan.relPath} 备份移至 ${relDst}`,
        });
      } catch {
        // skip unmovable file
      }
    }
  }

  return fixed;
}

export async function runHubDoctorFixCli(opts: {
  dirOverride?: string;
  urlOverride?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
  platform?: NodeJS.Platform;
  whichFn?: (cmd: string) => string | null;
  now?: () => Date;
} = {}): Promise<CliDoctorFixOutcome> {
  const env = opts.env ?? process.env;
  const dirInfo = resolveHubDirInfo(opts.dirOverride, env);
  const baseUrl = resolveHubUrl(opts.urlOverride, env);
  const token = readApiToken(dirInfo.hubDir, env);

  try {
    const res = await fetchWithTimeout(`${baseUrl}/api/doctor/fix`, {
      method: "POST",
      token,
      timeoutMs: opts.timeoutMs ?? 5000,
      fetchImpl: opts.fetchImpl,
    });
    const parsed = parseApiEnvelope<{ fixed?: unknown; report?: unknown }>(res.status, res.body);
    if (parsed.kind === "api_error") {
      return {
        ok: false,
        mode: "online",
        baseUrl,
        hubDir: dirInfo.hubDir,
        status: res.status,
        error: parsed.formatted,
      };
    }
    if (parsed.kind === "invalid") {
      return {
        ok: false,
        mode: "online",
        baseUrl,
        hubDir: dirInfo.hubDir,
        status: res.status,
        error: parsed.reason,
      };
    }
    const fixed = Array.isArray(parsed.data.fixed)
      ? (parsed.data.fixed as CliDoctorFixAction[])
      : [];
    const report = parsed.data.report as CliDoctorReport;
    return {
      ok: true,
      mode: "online",
      baseUrl,
      hubDir: dirInfo.hubDir,
      fixed,
      report,
      ...(parsed.requestId ? { requestId: parsed.requestId } : {}),
    };
  } catch {
    // Hub server is offline/unreachable: execute safe local filesystem fixes only
    const fixed = applyLocalDoctorSafeFix(dirInfo.hubDir, {
      platform: opts.platform,
      now: opts.now,
    });
    const localChecks = collectLocalDoctorChecks({
      dirInfo,
      env,
      platform: opts.platform,
      whichFn: opts.whichFn,
    });
    return {
      ok: true,
      mode: "offline",
      baseUrl,
      hubDir: dirInfo.hubDir,
      fixed,
      localChecks,
    };
  }
}

export function formatDoctorFixOutcome(outcome: CliDoctorFixOutcome): string {
  const lines: string[] = [];
  lines.push("🩺 Hub-Bot Doctor 安全自动修复");
  lines.push("────────────────────────────────────────────────────────");

  if (!outcome.ok) {
    lines.push(`修复失败:  ✗ ${outcome.error}`);
    return lines.join("\n");
  }

  lines.push(
    outcome.mode === "online"
      ? `执行模式:  在线中心修复 (${outcome.baseUrl}/api/doctor/fix)`
      : `执行模式:  离线本地安全修复 (Hub 未在线，仅处理 0600 权限与 .tmp 备份)`,
  );
  lines.push(`数据目录:  ${outcome.hubDir}`);
  lines.push("");

  if (outcome.fixed.length === 0) {
    lines.push("修复项:    无需修复（未发现异常权限或残留 *.tmp 文件）");
  } else {
    lines.push(`已安全修复 (${outcome.fixed.length} 项):`);
    for (const item of outcome.fixed) {
      lines.push(`  ✓ [${item.id}] ${item.action}`);
    }
  }

  if (outcome.mode === "online" && outcome.report) {
    const s = outcome.report.summary;
    lines.push("");
    lines.push(`复检结果:  ${s.ok} 通过 / ${s.warn} 警告 / ${s.error} 错误`);
    for (const c of outcome.report.checks) {
      const icon = c.status === "ok" ? "✓" : c.status === "warn" ? "⚠️" : "✗";
      lines.push(`  ${icon} ${c.label}: ${c.summary}`);
    }
  } else if (outcome.mode === "offline") {
    lines.push("");
    lines.push("本地复检:");
    for (const c of outcome.localChecks) {
      const icon = c.ok ? "✓" : c.optional ? "ℹ️" : "✗";
      lines.push(`  ${icon} ${c.name}${c.detail ? ` [${c.detail}]` : ""}`);
    }
  }

  return lines.join("\n");
}
