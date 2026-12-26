import { HUB_NAME, HUB_VERSION, getHubDir, getLockState, isLocked } from "../core/config.js";
import { AppError, apiOk } from "../core/http.js";
import { queryRecentLogs, type LogLevel } from "../core/logger.js";
import { getBotManager, type BotRuntimeManager } from "../bots/manager.js";

const startedAt = new Date().toISOString();
const VALID_LOG_LEVELS = new Set<LogLevel>(["debug", "info", "warn", "error"]);

export function parseLogLevelParam(raw: string | null): LogLevel | undefined {
  if (!raw || !raw.trim()) return undefined;
  const normalized = raw.trim().toLowerCase() as LogLevel;
  if (!VALID_LOG_LEVELS.has(normalized)) {
    throw AppError.badRequest(`不支持的日志级别: ${raw}`, "VALIDATION_ERROR", { field: "level" });
  }
  return normalized;
}

export function handleHealth(requestId: string): Response {
  return apiOk(requestId, {
    name: HUB_NAME,
    version: HUB_VERSION,
    uptime: Math.round(process.uptime()),
    locked: isLocked(),
  });
}

export function handleStatus(requestId: string, manager: BotRuntimeManager = getBotManager()): Response {
  const bots = manager.listBotViews();
  return apiOk(requestId, {
    hub: {
      name: HUB_NAME,
      version: HUB_VERSION,
      pid: process.pid,
      hubDir: getHubDir(),
      uptime: Math.round(process.uptime()),
      memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
      startedAt,
      locked: isLocked(),
      lock: getLockState(),
    },
    bots: {
      total: bots.length,
      running: bots.filter((b) => b.runtime.status === "running").length,
      items: bots,
    },
  });
}

export function handleDiagnostics(requestId: string, manager: BotRuntimeManager = getBotManager()): Response {
  return apiOk(requestId, manager.getDiagnosticsSnapshot());
}

export function handleLogs(url: URL, requestId: string): Response {
  const level = parseLogLevelParam(url.searchParams.get("level"));
  const botId = url.searchParams.get("botId")?.trim() || undefined;
  const moduleName = url.searchParams.get("module")?.trim() || undefined;
  const filterReqId = url.searchParams.get("requestId")?.trim() || undefined;
  const limitRaw = Number.parseInt(url.searchParams.get("limit") ?? "100", 10);
  const limit = Number.isFinite(limitRaw) ? limitRaw : 100;

  const logs = queryRecentLogs({
    botId,
    level,
    module: moduleName,
    requestId: filterReqId,
    limit,
  });
  return apiOk(requestId, { logs });
}
