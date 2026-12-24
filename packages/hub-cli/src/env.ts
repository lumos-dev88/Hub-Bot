/**
 * Hub-Bot CLI — Environment & Data Directory Resolution
 *
 * Aligned with `@hub-bot/server` (`packages/hub-server/src/core/env.ts`):
 * - Canonical data dir: `HUB_BOT_DIR` -> `~/.hub-bot`
 * - Seamless fallback: if `HUB_BOT_DIR` is unset and `~/.hub-bot` does not exist,
 *   falls back to `FORGE_HUB_DIR` or an existing `~/.forge-hub`.
 * - Default port: `HUB_BOT_PORT` -> `9900`
 * - Default URL: `HUB_BOT_URL` -> `http://127.0.0.1:9900`
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const HUB_NAME = "hub-bot";
export const HUB_VERSION = "0.3.0";
export const DEFAULT_HUB_HOST = "127.0.0.1";
export const DEFAULT_HUB_PORT = 9900;
export const DEFAULT_DEVTAILOR_PORT = 34781;

export type HubDirSource =
  | "override"
  | "HUB_BOT_DIR"
  | "FORGE_HUB_DIR"
  | "canonical"
  | "legacy-fallback";

export interface HubDirResolution {
  hubDir: string;
  canonicalDir: string;
  legacyDir: string;
  isLegacyFallback: boolean;
  source: HubDirSource;
}

export function resolveHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.HOME?.trim();
  if (fromEnv) return fromEnv;
  return os.homedir();
}

export function resolveHubDirInfo(
  override?: string,
  env: NodeJS.ProcessEnv = process.env,
): HubDirResolution {
  const home = resolveHomeDir(env);
  const canonicalDir = path.join(home, ".hub-bot");
  const legacyDir = path.join(home, ".forge-hub");

  if (override?.trim()) {
    const resolved = path.resolve(override.trim());
    return {
      hubDir: resolved,
      canonicalDir,
      legacyDir,
      isLegacyFallback: resolved === legacyDir,
      source: "override",
    };
  }

  const explicitNew = env.HUB_BOT_DIR?.trim();
  if (explicitNew) {
    return {
      hubDir: path.resolve(explicitNew),
      canonicalDir,
      legacyDir,
      isLegacyFallback: false,
      source: "HUB_BOT_DIR",
    };
  }

  const explicitLegacy = env.FORGE_HUB_DIR?.trim();
  if (explicitLegacy) {
    return {
      hubDir: path.resolve(explicitLegacy),
      canonicalDir,
      legacyDir,
      isLegacyFallback: true,
      source: "FORGE_HUB_DIR",
    };
  }

  if (fs.existsSync(canonicalDir)) {
    return {
      hubDir: canonicalDir,
      canonicalDir,
      legacyDir,
      isLegacyFallback: false,
      source: "canonical",
    };
  }

  if (fs.existsSync(legacyDir)) {
    return {
      hubDir: legacyDir,
      canonicalDir,
      legacyDir,
      isLegacyFallback: true,
      source: "legacy-fallback",
    };
  }

  return {
    hubDir: canonicalDir,
    canonicalDir,
    legacyDir,
    isLegacyFallback: false,
    source: "canonical",
  };
}

export function resolveHubDir(
  override?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return resolveHubDirInfo(override, env).hubDir;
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

export function resolveHubUrl(
  override?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw =
    override?.trim() ||
    env.HUB_BOT_URL?.trim() ||
    env.FORGE_HUB_URL?.trim();
  if (raw) {
    return raw.replace(/\/+$/, "");
  }
  const host = resolveHubHost(env);
  const port = resolveHubPort(env);
  return `http://${host}:${port}`;
}

export function readApiToken(
  hubDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromEnv = env.HUB_BOT_API_TOKEN?.trim() || env.HUB_API_TOKEN?.trim();
  if (fromEnv) return fromEnv;

  const dir = hubDir ?? resolveHubDir(undefined, env);
  const tokenFile = path.join(dir, "api-token");
  try {
    if (fs.existsSync(tokenFile) && fs.lstatSync(tokenFile).isFile()) {
      return fs.readFileSync(tokenFile, "utf-8").trim();
    }
  } catch {
    // best-effort token read
  }
  return "";
}

/**
 * Atomically writes or updates `<hubDir>/api-token` with `0o600` permissions,
 * unlinking any pre-planted symlink rather than writing through it.
 */
export function syncApiTokenFileAt(params: {
  hubDir: string;
  apiTokenFile?: string;
  token?: string;
  generateIfMissing?: boolean;
  log?: (msg: string) => void;
}): string {
  const { hubDir } = params;
  const apiTokenFile = params.apiTokenFile ?? path.join(hubDir, "api-token");
  const writeLog = params.log ?? (() => {});

  fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(hubDir, 0o700);
  } catch {
    // best-effort on non-POSIX
  }

  let nextToken = params.token?.trim() ?? "";

  if (!nextToken) {
    try {
      const lst = fs.lstatSync(apiTokenFile);
      if (lst.isFile()) {
        const existing = fs.readFileSync(apiTokenFile, "utf-8").trim();
        if (existing) {
          try {
            fs.chmodSync(apiTokenFile, 0o600);
          } catch {
            // ignore
          }
          writeLog(`✓ API token 已存在（沿用）: ${apiTokenFile}`);
          return existing;
        }
      }
    } catch (err) {
      if ((err as { code?: string })?.code !== "ENOENT") throw err;
    }

    if (!params.generateIfMissing) {
      return "";
    }
    nextToken = crypto.randomBytes(32).toString("hex");
  }

  try {
    const lst = fs.lstatSync(apiTokenFile);
    if (lst.isSymbolicLink()) {
      fs.unlinkSync(apiTokenFile);
    } else if (!lst.isFile()) {
      throw new Error(`${apiTokenFile} 已存在但不是普通文件`);
    }
  } catch (err) {
    if ((err as { code?: string })?.code !== "ENOENT") throw err;
  }

  const tmp = path.join(hubDir, `.api-token.tmp.${process.pid}.${crypto.randomUUID()}`);
  try {
    fs.writeFileSync(tmp, nextToken, { encoding: "utf-8", mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, apiTokenFile);
    fs.chmodSync(apiTokenFile, 0o600);
    writeLog(`✓ API token 已写入 ${apiTokenFile} (chmod 0600)`);
    return nextToken;
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}
