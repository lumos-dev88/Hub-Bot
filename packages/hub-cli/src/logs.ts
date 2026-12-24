/**
 * Hub-Bot CLI — Structured Logs Query (`hub-bot logs`)
 *
 * Online-first strategy:
 *   1. Requests `GET /api/logs?botId=&level=&module=&limit=` against the running Hub server.
 *   2. If the Hub server is offline/unreachable, transparently falls back to tailing
 *      local `<HUB_DIR>/hub.log` JSONL records and applies identical filter semantics.
 */

import fs from "node:fs";
import path from "node:path";
import { parseApiEnvelope, fetchWithTimeout, type FetchLike } from "./doctor.js";
import { readApiToken, resolveHubDirInfo, resolveHubUrl } from "./env.js";

export type CliLogLevel = "debug" | "info" | "warn" | "error";

export const LOG_LEVEL_RANK: Record<CliLogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export function isValidLogLevel(raw: string): raw is CliLogLevel {
  return raw === "debug" || raw === "info" || raw === "warn" || raw === "error";
}

export interface CliLogRecord {
  ts: string;
  level: CliLogLevel;
  module: string;
  msg: string;
  requestId?: string;
  botId?: string;
  projectId?: string;
  channel?: string;
  turnId?: string;
  durationMs?: number;
  status?: number;
  [key: string]: unknown;
}

export interface LogFilterOptions {
  botId?: string;
  level?: CliLogLevel;
  module?: string;
  limit?: number;
}

export type LogsApiParseResult =
  | {
      kind: "ok";
      logs: CliLogRecord[];
      requestId?: string;
    }
  | {
      kind: "error";
      error: string;
    };

export function parseLogsApiResponse(status: number, body: string): LogsApiParseResult {
  const envRes = parseApiEnvelope<{ logs?: unknown }>(status, body);

  if (envRes.kind === "api_error") {
    return { kind: "error", error: envRes.formatted };
  }

  if (status === 401 || status === 403) {
    return {
      kind: "error",
      error: "鉴权失败 (HTTP 401)：请确认 api-token 或环境变量 HUB_BOT_API_TOKEN 正确",
    };
  }

  if (envRes.kind === "invalid") {
    return { kind: "error", error: envRes.reason };
  }

  const data = envRes.data;
  if (!data || typeof data !== "object" || !Array.isArray(data.logs)) {
    return { kind: "error", error: "missing data.logs array in /api/logs response" };
  }

  return {
    kind: "ok",
    logs: data.logs as CliLogRecord[],
    ...(envRes.requestId ? { requestId: envRes.requestId } : {}),
  };
}

export function filterLogRecords(
  records: CliLogRecord[],
  filter: LogFilterOptions = {},
): CliLogRecord[] {
  const cap = Math.min(Math.max(1, filter.limit ?? 100), 500);
  const minRank = filter.level ? LOG_LEVEL_RANK[filter.level] ?? 0 : 0;

  const matched = records.filter((rec) => {
    if (minRank > 0) {
      const recRank = LOG_LEVEL_RANK[rec.level] ?? 0;
      if (recRank < minRank) return false;
    }
    if (filter.botId && rec.botId !== filter.botId) return false;
    if (filter.module && rec.module !== filter.module) return false;
    return true;
  });

  return matched.slice(-cap);
}

const LOCAL_TAIL_WINDOW = 2000;

export function readLocalHubLogs(
  hubDir: string,
  filter: LogFilterOptions = {},
): { exists: boolean; logFilePath: string; logs: CliLogRecord[] } {
  const logFilePath = path.join(hubDir, "hub.log");
  if (!fs.existsSync(logFilePath)) {
    return { exists: false, logFilePath, logs: [] };
  }

  let rawContent = "";
  try {
    rawContent = fs.readFileSync(logFilePath, "utf-8");
  } catch {
    return { exists: false, logFilePath, logs: [] };
  }

  const tailLines = rawContent.split("\n").filter(Boolean).slice(-LOCAL_TAIL_WINDOW);
  const parsed: CliLogRecord[] = [];
  for (const line of tailLines) {
    try {
      const obj = JSON.parse(line) as Partial<CliLogRecord>;
      if (
        obj &&
        typeof obj === "object" &&
        typeof obj.ts === "string" &&
        typeof obj.msg === "string"
      ) {
        const level: CliLogLevel =
          typeof obj.level === "string" && isValidLogLevel(obj.level) ? obj.level : "info";
        const moduleName =
          typeof obj.module === "string" && obj.module.trim() ? obj.module.trim() : "hub";
        parsed.push({
          ...(obj as Record<string, unknown>),
          ts: obj.ts,
          level,
          module: moduleName,
          msg: obj.msg,
        });
      }
    } catch {
      // Ignore legacy plain-text or partial lines
    }
  }

  return {
    exists: true,
    logFilePath,
    logs: filterLogRecords(parsed, filter),
  };
}

export interface QueryHubLogsOptions extends LogFilterOptions {
  dirOverride?: string;
  urlOverride?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

export type QueryHubLogsResult =
  | {
      ok: true;
      source: "online" | "offline-file";
      logs: CliLogRecord[];
      requestId?: string;
      logFilePath?: string;
    }
  | {
      ok: false;
      status?: number;
      error: string;
    };

export async function queryHubLogs(opts: QueryHubLogsOptions = {}): Promise<QueryHubLogsResult> {
  const env = opts.env ?? process.env;
  const dirInfo = resolveHubDirInfo(opts.dirOverride, env);
  const baseUrl = resolveHubUrl(opts.urlOverride, env);
  const token = readApiToken(dirInfo.hubDir, env);

  const filter: LogFilterOptions = {
    botId: opts.botId,
    level: opts.level,
    module: opts.module,
    limit: opts.limit,
  };

  const params = new URLSearchParams();
  if (filter.botId) params.set("botId", filter.botId);
  if (filter.level) params.set("level", filter.level);
  if (filter.module) params.set("module", filter.module);
  if (filter.limit !== undefined) params.set("limit", String(filter.limit));
  const qs = params.toString();
  const url = `${baseUrl}/api/logs${qs ? `?${qs}` : ""}`;

  try {
    const res = await fetchWithTimeout(url, {
      token,
      timeoutMs: opts.timeoutMs ?? 2500,
      fetchImpl: opts.fetchImpl,
    });
    const parsed = parseLogsApiResponse(res.status, res.body);
    if (parsed.kind === "ok") {
      return {
        ok: true,
        source: "online",
        logs: parsed.logs,
        requestId: parsed.requestId,
      };
    }
    return {
      ok: false,
      status: res.status,
      error: parsed.error,
    };
  } catch (err) {
    // Hub server is unreachable/offline -> fallback to local <HUB_DIR>/hub.log JSONL
    const local = readLocalHubLogs(dirInfo.hubDir, filter);
    if (local.exists) {
      return {
        ok: true,
        source: "offline-file",
        logs: local.logs,
        logFilePath: local.logFilePath,
      };
    }
    return {
      ok: false,
      error: `Hub 未在线 (${baseUrl}: ${err instanceof Error ? err.message : String(err)})，且本地日志文件不存在 (${local.logFilePath})`,
    };
  }
}

export function formatLogRecordLine(record: CliLogRecord): string {
  const rawTs = typeof record.ts === "string" ? record.ts : "";
  const time = rawTs.length >= 19 ? rawTs.slice(0, 19).replace("T", " ") : rawTs || "-";
  const lvl = String(record.level ?? "info").toUpperCase().padEnd(5, " ");
  const mod = typeof record.module === "string" && record.module ? record.module : "hub";

  const ctxParts: string[] = [];
  if (typeof record.botId === "string" && record.botId) ctxParts.push(`bot=${record.botId}`);
  if (typeof record.projectId === "string" && record.projectId) {
    ctxParts.push(`proj=${record.projectId}`);
  }
  if (typeof record.channel === "string" && record.channel) ctxParts.push(`ch=${record.channel}`);
  if (typeof record.turnId === "string" && record.turnId) ctxParts.push(`turn=${record.turnId}`);
  if (typeof record.requestId === "string" && record.requestId) {
    ctxParts.push(`req=${record.requestId}`);
  }
  if (typeof record.status === "number") ctxParts.push(`status=${record.status}`);
  if (typeof record.durationMs === "number") ctxParts.push(`${record.durationMs}ms`);

  const ctxStr = ctxParts.length > 0 ? ` (${ctxParts.join(" ")})` : "";
  return `[${time}] ${lvl} [${mod}]${ctxStr} ${record.msg ?? ""}`;
}

export function formatLogsOutput(
  records: CliLogRecord[],
  opts: { json?: boolean } = {},
): string {
  if (opts.json) {
    return records.map((r) => JSON.stringify(r)).join("\n");
  }
  if (records.length === 0) {
    return "(暂无匹配的日志记录)";
  }
  return records.map(formatLogRecordLine).join("\n");
}
