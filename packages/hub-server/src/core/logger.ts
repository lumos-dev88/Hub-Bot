/**
 * Hub-Bot — Structured Logger with Level Filtering, Context Binding & Ring Buffer
 *
 * Output specification:
 *   1. Disk (`<HUB_DIR>/hub.log`, 1MB × 3 rotation, 0600): strict JSON Lines (`LogRecord`),
 *      every string value redacted through `redactSensitive`.
 *   2. Console (`process.stderr`): concise human-readable line (or JSON when
 *      `HUB_BOT_LOG_FORMAT=json`), filtered by `HUB_BOT_LOG_LEVEL` / `LOG_LEVEL`.
 *   3. In-memory ring buffer (500 entries) + disk tail query (`queryRecentLogs`)
 *      for `/api/logs` and `/api/bots/:botId/logs`.
 */

import fs from "node:fs";
import { resolveHubDir } from "./env.js";
import { enqueueAppend } from "./write-queue.js";
import path from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface LogContext {
  module?: string;
  requestId?: string;
  botId?: string;
  projectId?: string;
  channel?: string;
  turnId?: string;
  [key: string]: unknown;
}

export interface LogRecord extends LogContext {
  ts: string;
  level: LogLevel;
  module: string;
  msg: string;
}

export interface Logger {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
  child(bindings: LogContext): Logger;
}

export function redactSensitiveText(s: string, maxLen = 500): string {
  return s
    .replace(/\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/g, "<REDACTED_TOKEN>")
    .replace(/Bearer\s+[A-Za-z0-9_.\-]+/gi, "Bearer <REDACTED>")
    .replace(
      /"(token|api_key|apikey|secret|clientSecret|appSecret|password|authorization|access_token|bot_token)"\s*:\s*"[^"]*"/gi,
      '"$1":"<REDACTED>"',
    )
    .replace(/\b(sk|pk|dtk)[-_][A-Za-z0-9_\-]{16,}\b/g, "<REDACTED_KEY>")
    .slice(0, maxLen);
}

function sanitizeMetaValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactSensitiveText(value, 500);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactSensitiveText(value.message, 500),
    };
  }
  if (depth > 3) return "[Object]";
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeMetaValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      if (/secret|password|token|authorization|apikey|api_key/i.test(k) && typeof v === "string") {
        out[k] = "<REDACTED>";
      } else {
        out[k] = sanitizeMetaValue(v, depth + 1);
      }
    }
    return out;
  }
  return redactSensitiveText(String(value), 300);
}

export function resolveLogLevel(env: NodeJS.ProcessEnv = process.env): LogLevel {
  const raw = (env.HUB_BOT_LOG_LEVEL || env.LOG_LEVEL || "info").trim().toLowerCase();
  if (raw === "debug" || raw === "info" || raw === "warn" || raw === "error") {
    return raw;
  }
  return "info";
}

// ── Ring Buffer & Disk Rotation ─────────────────────────────────────────────

const RING_CAPACITY = 500;
const recentRecords: LogRecord[] = [];

const LOG_MAX_SIZE = 1024 * 1024; // 1MB
const LOG_KEEP = 3;
let knownLogSize: number | null = null;
let knownLogPath: string | null = null;

function getLogFilePath(): string {
  return path.join(resolveHubDir(), "hub.log");
}

async function getKnownLogSize(logFile: string): Promise<number> {
  if (knownLogSize != null && knownLogPath === logFile) return knownLogSize;
  knownLogPath = logFile;
  try {
    knownLogSize = (await fs.promises.stat(logFile)).size;
  } catch {
    knownLogSize = 0;
  }
  return knownLogSize;
}

async function rotateIfNeeded(logFile: string, incomingBytes: number): Promise<void> {
  const currentSize = await getKnownLogSize(logFile);
  if (currentSize + incomingBytes < LOG_MAX_SIZE) return;
  try {
    for (let i = LOG_KEEP; i >= 1; i--) {
      const from = i === 1 ? logFile : `${logFile}.${i - 1}`;
      const to = `${logFile}.${i}`;
      if (i === LOG_KEEP) {
        await fs.promises.rm(to, { force: true });
      }
      try {
        await fs.promises.rename(from, to);
      } catch (err) {
        if (!String(err).includes("ENOENT")) throw err;
      }
    }
    knownLogSize = 0;
  } catch (err) {
    process.stderr.write(`[hub] ERROR: log rotation failed: ${String(err)}\n`);
  }
}

function formatConsoleLine(record: LogRecord): string {
  if (process.env.HUB_BOT_LOG_FORMAT === "json") {
    return `${JSON.stringify(record)}\n`;
  }
  const time = record.ts.slice(0, 19).replace("T", " ");
  const lvl = record.level.toUpperCase().padEnd(5, " ");
  const ctxParts: string[] = [];
  if (record.botId) ctxParts.push(`bot=${record.botId}`);
  if (record.channel) ctxParts.push(`ch=${record.channel}`);
  if (record.turnId) ctxParts.push(`turn=${record.turnId}`);
  if (record.requestId) ctxParts.push(`req=${record.requestId}`);
  if (typeof record.status === "number") ctxParts.push(`status=${record.status}`);
  if (typeof record.durationMs === "number") ctxParts.push(`${record.durationMs}ms`);
  const ctxStr = ctxParts.length > 0 ? ` (${ctxParts.join(" ")})` : "";
  return `[${time}] ${lvl} [${record.module}]${ctxStr} ${record.msg}\n`;
}

function emitRecord(level: LogLevel, baseCtx: LogContext, msg: string, meta?: Record<string, unknown>): void {
  const minRank = LEVEL_RANK[resolveLogLevel()];
  if (LEVEL_RANK[level] < minRank) return;

  const mergedMeta = { ...baseCtx, ...(meta ?? {}) };
  const moduleName = typeof mergedMeta.module === "string" && mergedMeta.module.trim() ? mergedMeta.module.trim() : "hub";
  delete mergedMeta.module;

  const sanitizedExtra = sanitizeMetaValue(mergedMeta) as Record<string, unknown>;
  const record: LogRecord = {
    ts: new Date().toISOString(),
    level,
    module: moduleName,
    msg: redactSensitiveText(msg, 1000),
    ...sanitizedExtra,
  };

  recentRecords.push(record);
  if (recentRecords.length > RING_CAPACITY) {
    recentRecords.shift();
  }

  if (process.env.HUB_BOT_SILENT_STDERR !== "1") {
    process.stderr.write(formatConsoleLine(record));
  }

  const logFile = getLogFilePath();
  const jsonLine = `${JSON.stringify(record)}\n`;
  enqueueAppend(logFile, jsonLine, {
    fileMode: 0o600,
    beforeAppend: async (content) => rotateIfNeeded(logFile, Buffer.byteLength(content)),
    afterAppend: (bytes) => {
      knownLogSize = (knownLogSize ?? 0) + bytes;
    },
  });
}

export function createLogger(bindings: LogContext = { module: "hub" }): Logger {
  return {
    debug(msg, meta) {
      emitRecord("debug", bindings, msg, meta);
    },
    info(msg, meta) {
      emitRecord("info", bindings, msg, meta);
    },
    warn(msg, meta) {
      emitRecord("warn", bindings, msg, meta);
    },
    error(msg, meta) {
      emitRecord("error", bindings, msg, meta);
    },
    child(childBindings) {
      return createLogger({ ...bindings, ...childBindings });
    },
  };
}

export const rootLogger: Logger = createLogger({ module: "hub" });

export interface LogQueryFilter {
  botId?: string;
  level?: LogLevel;
  module?: string;
  requestId?: string;
  limit?: number;
}

export function queryRecentLogs(filter: LogQueryFilter = {}): LogRecord[] {
  const cap = Math.min(Math.max(1, filter.limit ?? 100), 500);
  const minRank = filter.level ? LEVEL_RANK[filter.level] ?? 0 : 0;

  let source: LogRecord[] = recentRecords;
  if (source.length === 0) {
    // Fallback to disk JSONL if ring buffer is empty (e.g. fresh query right after restart)
    const logFile = getLogFilePath();
    if (fs.existsSync(logFile)) {
      try {
        const lines = fs.readFileSync(logFile, "utf-8").split("\n").filter(Boolean).slice(-RING_CAPACITY);
        const parsed: LogRecord[] = [];
        for (const line of lines) {
          try {
            const obj = JSON.parse(line) as LogRecord;
            if (obj && typeof obj.ts === "string" && typeof obj.msg === "string") {
              parsed.push(obj);
            }
          } catch {
            // ignore legacy plain-text lines
          }
        }
        source = parsed;
      } catch {
        source = [];
      }
    }
  }

  const matched = source.filter((rec) => {
    if (minRank > 0 && (LEVEL_RANK[rec.level] ?? 0) < minRank) return false;
    if (filter.botId && rec.botId !== filter.botId) return false;
    if (filter.module && rec.module !== filter.module) return false;
    if (filter.requestId && rec.requestId !== filter.requestId) return false;
    return true;
  });

  return matched.slice(-cap);
}

export function clearMemoryLogsForTest(): void {
  recentRecords.length = 0;
}
