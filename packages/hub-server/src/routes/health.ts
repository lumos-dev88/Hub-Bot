import { HUB_NAME, HUB_VERSION, getHubDir, getLockState, isLocked } from "../core/config.js";
import { AppError, apiError, apiErrorFromUnknown, apiOk } from "../core/http.js";
import { queryRecentLogs, type LogLevel } from "../core/logger.js";
import { nullishToUndefined, parseBodyWithSchema, requiredTrimmedString, z } from "../core/schema.js";
import {
  requestHubRestart,
  type HubRestartRequest,
  type HubRestartResponse,
} from "../bots/hub-restart.js";
import { getBotManager, type BotRuntimeManager } from "../bots/manager.js";

const startedAt = new Date().toISOString();
const VALID_LOG_LEVELS = new Set<LogLevel>(["debug", "info", "warn", "error"]);
let hubShuttingDown = false;

export function markHubShuttingDown(): void {
  hubShuttingDown = true;
}

export function resetHubShuttingDownForTest(): void {
  hubShuttingDown = false;
}

const L0RestartBodySchema = z.object({
  confirm: z.boolean({ error: "字段 confirm 必须是布尔值" }),
  reason: requiredTrimmedString("重启原因 reason"),
  sync: nullishToUndefined(z.boolean({ error: "字段 sync 必须是布尔值" })),
  sourceDir: nullishToUndefined(z.string({ error: "字段 sourceDir 必须是字符串" })),
  resumePrompt: nullishToUndefined(z.string({ error: "字段 resumePrompt 必须是字符串" })),
  autoResume: nullishToUndefined(z.boolean({ error: "字段 autoResume 必须是布尔值" })),
});

const CancelRestartRequestBodySchema = z.object({
  reason: nullishToUndefined(z.string({ error: "字段 reason 必须是字符串" })),
});

export function parseLogLevelParam(raw: string | null): LogLevel | undefined {
  if (!raw || !raw.trim()) return undefined;
  const normalized = raw.trim().toLowerCase() as LogLevel;
  if (!VALID_LOG_LEVELS.has(normalized)) {
    throw AppError.badRequest(`不支持的日志级别: ${raw}`, "VALIDATION_ERROR", { field: "level" });
  }
  return normalized;
}

export function handleHealth(requestId: string): Response {
  if (hubShuttingDown) {
    return apiError(requestId, 503, "SERVICE_UNAVAILABLE", "Hub 正在优雅停机中");
  }
  return apiOk(requestId, {
    name: HUB_NAME,
    version: HUB_VERSION,
    pid: process.pid,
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

export function handleListRestartRequests(
  url: URL,
  requestId: string,
  manager: BotRuntimeManager = getBotManager(),
): Response {
  const workspaceId = url.searchParams.get("workspaceId")?.trim() || undefined;
  const requests = manager.restartCoordinator.listRequests(workspaceId);
  return apiOk(requestId, { requests });
}

export async function handleCancelRestartRequest(
  req: Request,
  restartRequestId: string,
  requestId: string,
  manager: BotRuntimeManager = getBotManager(),
): Promise<Response> {
  try {
    if (manager.isHubLocked()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止取消重启申请");
    }
    let reason: string | undefined;
    const rawText = await req.text();
    if (rawText.trim()) {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawText);
      } catch {
        throw new AppError(400, "INVALID_JSON", "请求体不是合法的 JSON");
      }
      const checked = CancelRestartRequestBodySchema.safeParse(parsedJson);
      if (!checked.success) {
        throw AppError.badRequest(
          checked.error.issues[0]?.message || "取消参数不合法",
          "VALIDATION_ERROR",
        );
      }
      reason = checked.data.reason?.trim() || undefined;
    }
    const request = manager.restartCoordinator.cancelRequest(restartRequestId, reason);
    return apiOk(requestId, { request });
  } catch (err) {
    return apiErrorFromUnknown(requestId, err);
  }
}

export async function handleSystemEmergencyRestart(
  req: Request,
  requestId: string,
  manager: BotRuntimeManager = getBotManager(),
  restartHandler: (input: HubRestartRequest) => HubRestartResponse = requestHubRestart,
): Promise<Response> {
  try {
    if (manager.isHubLocked()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，请先解除锁定后再执行重启");
    }
    const body = await parseBodyWithSchema(req, L0RestartBodySchema);
    if (body.confirm !== true) {
      return apiError(
        requestId,
        400,
        "VALIDATION_ERROR",
        "必须显式传入 confirm: true 才能执行 L0 紧急重启",
      );
    }

    // L0 emergency bypass: ignores peer L1 approvals and active busy bots gates
    const result = restartHandler({
      confirm: true,
      reason: body.reason,
      sync: body.sync === true,
      sourceDir: body.sourceDir,
      resumePrompt: body.resumePrompt,
      autoResume: body.autoResume,
    });

    if (!result.accepted) {
      return apiError(requestId, 409, "CONFLICT", result.message);
    }

    const cancelledPendingCount = manager.restartCoordinator.cancelAllPending(
      "已由 L0 管理员直接执行重启",
    );
    return apiOk(requestId, {
      ...result,
      cancelledPendingCount,
    });
  } catch (err) {
    return apiErrorFromUnknown(requestId, err);
  }
}
