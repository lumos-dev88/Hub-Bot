/**
 * Hub-Bot — Core Runtime Configuration, Logging, Lock & Audit
 */

import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { enqueueAppend } from "./write-queue.js";
import {
  DEFAULT_HUB_HOST,
  DEFAULT_HUB_PORT,
  HUB_NAME,
  HUB_VERSION,
  resolveHubDir,
} from "./env.js";

export { HUB_NAME, HUB_VERSION };
export const DEFAULT_PORT = DEFAULT_HUB_PORT;
export const DEFAULT_HOST = DEFAULT_HUB_HOST;

let cachedFfmpeg: string | null | undefined;

export function resolveFfmpeg(): string | null {
  const fromEnv = process.env.HUB_BOT_FFMPEG_PATH?.trim() || process.env.FORGE_FFMPEG_PATH?.trim();
  if (fromEnv) return fromEnv;
  if (cachedFfmpeg !== undefined) return cachedFfmpeg;
  try {
    cachedFfmpeg = execFileSync("/usr/bin/which", ["ffmpeg"], { encoding: "utf-8" }).trim() || null;
  } catch {
    cachedFfmpeg = null;
  }
  return cachedFfmpeg;
}

// ── Dynamic Path Accessors (test-isolation safe) ────────────────────────────

export function getHubDir(): string {
  return resolveHubDir();
}
export function getConfigFile(): string {
  return path.join(getHubDir(), "hub-config.json");
}
export function getStateDir(): string {
  return path.join(getHubDir(), "state");
}
export function getLogFile(): string {
  return path.join(getHubDir(), "hub.log");
}
export function getAuditFile(): string {
  return path.join(getHubDir(), "audit.jsonl");
}
export function getPidFile(): string {
  return path.join(getHubDir(), "hub.pid");
}
export function getLockFile(): string {
  return path.join(getHubDir(), "lock.json");
}
export function getApiTokenFile(): string {
  return path.join(getHubDir(), "api-token");
}

// ── Auth Token ──────────────────────────────────────────────────────────────

export function readAuthToken(hubDirOverride?: string): string {
  const fromEnv = process.env.HUB_API_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  const tokenFile = hubDirOverride ? path.join(hubDirOverride, "api-token") : getApiTokenFile();
  try {
    if (fs.existsSync(tokenFile)) {
      return fs.readFileSync(tokenFile, "utf-8").trim();
    }
  } catch {
    // fall through
  }
  return "";
}

// ── Ensure Directories & PID Management ─────────────────────────────────────

export function ensureDirs(): void {
  const hubDir = getHubDir();
  const stateDir = getStateDir();
  for (const dir of [hubDir, stateDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // ignore unsupported chmod
    }
  }
}

export function readPreviousPid(): number | null {
  try {
    const pidFile = getPidFile();
    if (fs.existsSync(pidFile)) {
      return Number.parseInt(fs.readFileSync(pidFile, "utf-8").trim(), 10) || null;
    }
  } catch {
    // PID file may not exist
  }
  return null;
}

export function writePid(): void {
  try {
    fs.writeFileSync(getPidFile(), String(process.pid), "utf-8");
  } catch {
    // best-effort
  }
}

export function removePid(): void {
  try {
    fs.unlinkSync(getPidFile());
  } catch {
    // best-effort
  }
}

// ── Emergency Lock Switch (Fail-Closed) ─────────────────────────────────────

export interface LockState {
  locked: boolean;
  at?: string;
  by?: string;
}

let lockState: LockState = { locked: false };

export function loadLockState(): void {
  const lockFile = getLockFile();
  if (!fs.existsSync(lockFile)) {
    lockState = { locked: false };
    return;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(lockFile, "utf-8")) as LockState;
    lockState = { locked: Boolean(parsed.locked), at: parsed.at, by: parsed.by };
  } catch (err) {
    logError(`🚨 lock.json 损坏——保守假设为已锁定直至修复: ${String(err)}`);
    lockState = { locked: true, at: new Date().toISOString(), by: "recovery (corrupted lock.json)" };
  }
}

export function isLocked(): boolean {
  return lockState.locked;
}

export function getLockState(): LockState {
  return lockState;
}

export function setLocked(by: string): void {
  lockState = { locked: true, at: new Date().toISOString(), by };
  try {
    fs.writeFileSync(getLockFile(), JSON.stringify(lockState, null, 2), { encoding: "utf-8", mode: 0o600 });
  } catch (err) {
    logError(`🚨 lock.json 写失败: ${String(err)}`);
  }
  try {
    const entry = JSON.stringify({ ts: new Date().toISOString(), action: "lock", by });
    fs.appendFileSync(getAuditFile(), `${entry}\n`, { encoding: "utf-8", mode: 0o600 });
  } catch (err) {
    logError(`🚨 audit.jsonl 写入失败（锁定已生效）: ${String(err)}`);
  }
  log(`🔒 Hub 已锁定 (by ${by})`);
}

export function setUnlocked(): void {
  try {
    const entry = JSON.stringify({ ts: new Date().toISOString(), action: "unlock" });
    fs.appendFileSync(getAuditFile(), `${entry}\n`, { encoding: "utf-8", mode: 0o600 });
  } catch (err) {
    logError(`❌ audit.jsonl 写入失败（拒绝 unlock）: ${String(err)}`);
    throw new Error(`audit 不可写，拒绝 unlock: ${String(err)}`);
  }
  lockState = { locked: false };
  try {
    fs.unlinkSync(getLockFile());
  } catch (err) {
    const msg = String(err);
    if (!msg.includes("ENOENT")) {
      logError(`lock.json 删除失败: ${msg}`);
    }
  }
  log("🔓 Hub 已解锁");
}

// ── Redaction & Logging with Rotation ───────────────────────────────────────

export function redactSensitive(s: string): string {
  return s
    .replace(/\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/g, "<REDACTED_TOKEN>")
    .replace(/Bearer\s+[A-Za-z0-9_.\-]+/gi, "Bearer <REDACTED>")
    .replace(
      /"(token|api_key|apikey|secret|clientSecret|appSecret|password|authorization|access_token)"\s*:\s*"[^"]*"/gi,
      '"$1":"<REDACTED>"',
    )
    .replace(/\b(sk|pk|dtk)[-_][A-Za-z0-9_\-]{16,}\b/g, "<REDACTED_KEY>")
    .slice(0, 300);
}

const LOG_MAX_SIZE = 1024 * 1024; // 1MB
const LOG_KEEP = 3;
let knownLogSize: number | null = null;
let knownLogPath: string | null = null;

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
    process.stderr.write(`[hub] ERROR: 日志轮转失败: ${String(err)}\n`);
  }
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function timestamp(): string {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function writeLine(line: string): void {
  process.stderr.write(line);
  const logFile = getLogFile();
  enqueueAppend(logFile, line, {
    beforeAppend: async (content) => rotateIfNeeded(logFile, Buffer.byteLength(content)),
    afterAppend: (bytes) => {
      knownLogSize = (knownLogSize ?? 0) + bytes;
    },
  });
}

export function log(msg: string): void {
  writeLine(`[${timestamp()}] [hub] ${msg}\n`);
}

export function logError(msg: string): void {
  writeLine(`[${timestamp()}] [hub] ERROR: ${msg}\n`);
}

export function appendAudit(entry: Record<string, unknown>): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...entry });
  enqueueAppend(getAuditFile(), `${line}\n`, {
    fileMode: 0o600,
    onError: (err) => {
      logError(`appendAudit 失败: ${String(err)}`);
    },
  });
}
