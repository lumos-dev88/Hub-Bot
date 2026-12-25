/**
 * Hub-Bot — Quiet Hours (Nighttime DND) Store & Window Calculation
 *
 * Persisted atomically with 0600 permissions at:
 *   `<HUB_DIR>/state/quiet-hours.json`
 *
 * Supports:
 *   - Overnight windows (e.g., `23 -> 8`: 23:00..07:59:59 local time)
 *   - Same-day windows (e.g., `13 -> 15`: 13:00..14:59:59 local time)
 *   - Deterministic timezone offset math (`timezoneOffsetMinutes`, default `480` = UTC+8)
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AppError } from "../core/http.js";
import { createLogger } from "../core/logger.js";
import type { QuietHoursConfig } from "./types.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export const DEFAULT_QUIET_HOURS_CONFIG: Readonly<QuietHoursConfig> = {
  enabled: false,
  startHour: 23,
  endHour: 8,
  timezoneOffsetMinutes: 480,
};

const quietHoursLogger = createLogger({ module: "quiet-hours" });

function ensureDir(dir: string, mode = 0o700): void {
  fs.mkdirSync(dir, { recursive: true, mode });
}

function writeJsonAtomic(filePath: string, data: unknown, mode = 0o600): void {
  ensureDir(path.dirname(filePath), 0o700);
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf-8", mode });
  try {
    fs.chmodSync(tmp, mode);
  } catch {
    // best-effort on non-POSIX
  }
  fs.renameSync(tmp, filePath);
}

function readJsonSafe<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf-8")) as T;
  } catch {
    return fallback;
  }
}

function isValidHour(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 23;
}

function isValidOffset(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= -720 && v <= 840;
}

/**
 * Returns true if `now` falls inside the configured `[startHour, endHour)` local quiet window.
 * Supports both overnight (`startHour > endHour`, e.g. 23 -> 8) and same-day (`startHour < endHour`, e.g. 13 -> 15).
 */
export function isInQuietHours(config: QuietHoursConfig, now: Date): boolean {
  if (!config.enabled) return false;
  if (config.startHour === config.endHour) return false;

  const offsetMs = config.timezoneOffsetMinutes * 60_000;
  const local = new Date(now.getTime() + offsetMs);
  const localHour = local.getUTCHours();

  if (config.startHour < config.endHour) {
    return localHour >= config.startHour && localHour < config.endHour;
  }
  // Overnight window (e.g., 23 -> 8)
  return localHour >= config.startHour || localHour < config.endHour;
}

/**
 * Computes the UTC ISO 8601 timestamp for the next `endHour:00:00.000` in the user's configured timezone
 * strictly after `now`.
 */
export function computeQuietHoursEndIso(config: QuietHoursConfig, now: Date): string {
  const offsetMs = config.timezoneOffsetMinutes * 60_000;
  const shiftedMs = now.getTime() + offsetMs;
  const local = new Date(shiftedMs);
  const localMidnightMs = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate(),
    0,
    0,
    0,
    0,
  );
  let candidateLocalMs = localMidnightMs + config.endHour * HOUR_MS;
  if (candidateLocalMs <= shiftedMs) {
    candidateLocalMs += DAY_MS;
  }
  return new Date(candidateLocalMs - offsetMs).toISOString();
}

export class QuietHoursStore {
  readonly hubDir: string;
  readonly configFile: string;

  constructor(hubDir: string) {
    this.hubDir = hubDir;
    this.configFile = path.join(this.hubDir, "state", "quiet-hours.json");
  }

  getConfig(): QuietHoursConfig {
    const raw = readJsonSafe<Partial<QuietHoursConfig> | null>(this.configFile, null);
    if (!raw || typeof raw !== "object") {
      return { ...DEFAULT_QUIET_HOURS_CONFIG };
    }
    return {
      enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_QUIET_HOURS_CONFIG.enabled,
      startHour: isValidHour(raw.startHour) ? raw.startHour : DEFAULT_QUIET_HOURS_CONFIG.startHour,
      endHour: isValidHour(raw.endHour) ? raw.endHour : DEFAULT_QUIET_HOURS_CONFIG.endHour,
      timezoneOffsetMinutes: isValidOffset(raw.timezoneOffsetMinutes)
        ? raw.timezoneOffsetMinutes
        : DEFAULT_QUIET_HOURS_CONFIG.timezoneOffsetMinutes,
    };
  }

  saveConfig(input: Partial<QuietHoursConfig> & { enabled: boolean; startHour: number; endHour: number }): QuietHoursConfig {
    if (!isValidHour(input.startHour)) {
      throw AppError.badRequest("startHour 必须是 0..23 的整数", "VALIDATION_ERROR", { field: "startHour" });
    }
    if (!isValidHour(input.endHour)) {
      throw AppError.badRequest("endHour 必须是 0..23 的整数", "VALIDATION_ERROR", { field: "endHour" });
    }
    const existing = this.getConfig();
    const tz =
      input.timezoneOffsetMinutes !== undefined ? input.timezoneOffsetMinutes : existing.timezoneOffsetMinutes;
    if (!isValidOffset(tz)) {
      throw AppError.badRequest("timezoneOffsetMinutes 必须是 -720..840 的整数", "VALIDATION_ERROR", {
        field: "timezoneOffsetMinutes",
      });
    }

    const next: QuietHoursConfig = {
      enabled: Boolean(input.enabled),
      startHour: input.startHour,
      endHour: input.endHour,
      timezoneOffsetMinutes: tz,
    };
    writeJsonAtomic(this.configFile, next, 0o600);
    quietHoursLogger.info("已更新夜间免打扰配置", {
      enabled: next.enabled,
      startHour: next.startHour,
      endHour: next.endHour,
      timezoneOffsetMinutes: next.timezoneOffsetMinutes,
    });
    return next;
  }
}
