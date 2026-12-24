/**
 * Hub-Bot — Unified Environment & Data Directory Resolution
 *
 * Canonical prefix: `HUB_BOT_*` and `~/.hub-bot`.
 * Seamless compatibility fallback: if `HUB_BOT_DIR` is unset and `~/.hub-bot` does not
 * yet exist on disk, automatically falls back to `FORGE_HUB_DIR` or an existing
 * `~/.forge-hub` directory so previously paired WeChat / Bot credentials keep working
 * without manual reconfiguration or forced QR re-login.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const HUB_NAME = "hub-bot";
export const HUB_VERSION = "0.3.0";
export const DEFAULT_HUB_HOST = "127.0.0.1";
export const DEFAULT_HUB_PORT = 9900;
export const DEFAULT_DEVTAILOR_PORT = 34781;

export function resolveHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.HOME?.trim();
  if (fromEnv) return fromEnv;
  return os.homedir();
}

export function resolveHubDir(override?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (override?.trim()) return path.resolve(override.trim());

  const explicitNew = env.HUB_BOT_DIR?.trim();
  if (explicitNew) return path.resolve(explicitNew);

  const explicitLegacy = env.FORGE_HUB_DIR?.trim();
  if (explicitLegacy) return path.resolve(explicitLegacy);

  const home = resolveHomeDir(env);
  const newDir = path.join(home, ".hub-bot");
  const legacyDir = path.join(home, ".forge-hub");

  if (fs.existsSync(newDir)) return newDir;
  if (fs.existsSync(legacyDir)) return legacyDir;
  return newDir;
}

export function resolveBotsRootDir(hubDir: string): string {
  const directBotsDir = path.join(hubDir, "bots");
  const legacyStateBotsDir = path.join(hubDir, "state", "bots");
  if (fs.existsSync(path.join(directBotsDir, "bots.json"))) return directBotsDir;
  if (fs.existsSync(path.join(legacyStateBotsDir, "bots.json"))) return legacyStateBotsDir;
  return legacyStateBotsDir;
}

export function resolveHubPort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.HUB_BOT_PORT?.trim() || env.FORGE_HUB_PORT?.trim();
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : DEFAULT_HUB_PORT;
}

export function resolveHubHost(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.HUB_BOT_HOST?.trim() || env.FORGE_HUB_HOST?.trim();
  return raw || DEFAULT_HUB_HOST;
}

export function resolveDevTailorPort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DEVTAILOR_PORT?.trim() || env.HUB_BOT_DEVTAILOR_PORT?.trim();
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : DEFAULT_DEVTAILOR_PORT;
}

export function resolveExtraPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.HUB_BOT_EXTRA_PATH?.trim() || env.FORGE_HUB_EXTRA_PATH?.trim() || "";
}
