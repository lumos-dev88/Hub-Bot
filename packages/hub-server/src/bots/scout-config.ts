/**
 * Hub-Bot — Built-in Concurrent Code Scout Config Store (`<HUB_DIR>/state/scout-config.json`)
 *
 * Security & privacy invariants:
 *   - Atomic 0700 dir / 0600 file persistence
 *   - Redacted public views (`getRedactedConfig`) NEVER expose plaintext `apiKey`
 *   - Preserves existing `apiKey` on save when omitted or passed as redacted placeholder (`"***"`)
 *   - `resolveTarget` strictly enforces `localOnly`: remote providers (`localOnly === false`) are
 *     rejected with `403 FORBIDDEN` unless `workspaceId` is explicitly listed in `allowRemoteWorkspaceIds`
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AppError } from "../core/http.js";
import { createLogger } from "../core/logger.js";

export type ScoutPromptCacheMode = "none" | "anthropic";

export interface ScoutModelSpec {
  id: string;
  description?: string;
  sessionWarnTokens?: number;
  sessionMaxTokens?: number;
}

export interface ScoutProviderConfig {
  name: string;
  baseUrl: string;
  apiKey?: string;
  defaultModel: string;
  models: ScoutModelSpec[];
  maxConcurrency?: number;
  localOnly: boolean;
  promptCache?: ScoutPromptCacheMode;
  laneHeader?: string;
  extraBody?: Record<string, unknown>;
}

export interface RedactedScoutProviderConfig extends Omit<ScoutProviderConfig, "apiKey"> {
  apiKeyConfigured: boolean;
  apiKeyPreview?: string;
}

export interface ScoutConfig {
  enabled: boolean;
  defaultProvider?: string;
  maxConcurrency: number;
  maxSessions: number;
  idleTtlSeconds: number;
  defaultWaitMs: number;
  maxBatchTasks: number;
  requestTimeoutSeconds: number;
  maxSteps: number;
  maxRepeat: number;
  toolResultCap: number;
  allowRemoteWorkspaceIds: string[];
  providers: ScoutProviderConfig[];
}

export interface RedactedScoutConfig extends Omit<ScoutConfig, "providers"> {
  providers: RedactedScoutProviderConfig[];
}

export interface ResolvedScoutTarget {
  provider: ScoutProviderConfig;
  model: ScoutModelSpec;
  sessionWarnTokens: number;
  sessionMaxTokens: number;
}

export const DEFAULT_SESSION_WARN_TOKENS = 200_000;
export const DEFAULT_SESSION_MAX_TOKENS = 400_000;

export const DEFAULT_SCOUT_CONFIG: Readonly<ScoutConfig> = {
  enabled: false,
  maxConcurrency: 8,
  maxSessions: 8,
  idleTtlSeconds: 180,
  defaultWaitMs: 15_000,
  maxBatchTasks: 8,
  requestTimeoutSeconds: 60,
  maxSteps: 16,
  maxRepeat: 16,
  toolResultCap: 12_000,
  allowRemoteWorkspaceIds: [],
  providers: [],
};

const scoutLogger = createLogger({ module: "scout" });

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

function positiveIntOrDefault(val: unknown, fallback: number, min = 1, max = 10_000_000): number {
  if (typeof val === "number" && Number.isInteger(val) && val >= min && val <= max) {
    return val;
  }
  return fallback;
}

function nonNegativeIntOrDefault(val: unknown, fallback: number, max = 600_000): number {
  if (typeof val === "number" && Number.isInteger(val) && val >= 0 && val <= max) {
    return val;
  }
  return fallback;
}

export function buildApiKeyPreview(apiKey?: string): string | undefined {
  const trimmed = apiKey?.trim();
  if (!trimmed) return undefined;
  if (trimmed.length < 8) return "***";
  return `${trimmed.slice(0, 4)}***`;
}

function isRedactedPlaceholder(apiKey: string): boolean {
  const trimmed = apiKey.trim();
  return trimmed === "***" || (trimmed.length <= 12 && trimmed.endsWith("***"));
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

function isLocalHostUrl(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (host === "localhost" || host === "::1" || host.endsWith(".local")) return true;
    if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
    if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
    if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
    const m172 = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
    if (m172) {
      const octet = Number.parseInt(m172[1]!, 10);
      if (octet >= 16 && octet <= 31) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function normalizeModelSpec(raw: unknown, providerName: string, strict: boolean): ScoutModelSpec | null {
  if (!raw || typeof raw !== "object") {
    if (strict) {
      throw AppError.badRequest(`Provider「${providerName}」的 model 定义必须是对象`, "VALIDATION_ERROR", {
        field: "models",
      });
    }
    return null;
  }
  const m = raw as Partial<ScoutModelSpec>;
  const id = typeof m.id === "string" ? m.id.trim() : "";
  if (!id) {
    if (strict) {
      throw AppError.badRequest(`Provider「${providerName}」存在空的 model id`, "VALIDATION_ERROR", {
        field: "models",
      });
    }
    return null;
  }

  const warn = m.sessionWarnTokens ?? DEFAULT_SESSION_WARN_TOKENS;
  const max = m.sessionMaxTokens ?? DEFAULT_SESSION_MAX_TOKENS;
  if (
    typeof warn !== "number" ||
    !Number.isInteger(warn) ||
    warn <= 0 ||
    typeof max !== "number" ||
    !Number.isInteger(max) ||
    max <= 0 ||
    warn >= max
  ) {
    if (strict) {
      throw AppError.badRequest(
        `模型「${id}」预算配置非法：要求 0 < sessionWarnTokens < sessionMaxTokens`,
        "VALIDATION_ERROR",
        { field: "models" },
      );
    }
    return {
      id,
      ...(typeof m.description === "string" && m.description.trim() ? { description: m.description.trim() } : {}),
      sessionWarnTokens: DEFAULT_SESSION_WARN_TOKENS,
      sessionMaxTokens: DEFAULT_SESSION_MAX_TOKENS,
    };
  }

  return {
    id,
    ...(typeof m.description === "string" && m.description.trim() ? { description: m.description.trim() } : {}),
    ...(m.sessionWarnTokens !== undefined ? { sessionWarnTokens: warn } : {}),
    ...(m.sessionMaxTokens !== undefined ? { sessionMaxTokens: max } : {}),
  };
}

function normalizeProvider(
  raw: unknown,
  existingByName: Map<string, ScoutProviderConfig>,
  strict: boolean,
): ScoutProviderConfig | null {
  if (!raw || typeof raw !== "object") {
    if (strict) {
      throw AppError.badRequest("provider 项必须是对象", "VALIDATION_ERROR", { field: "providers" });
    }
    return null;
  }
  const p = raw as Partial<ScoutProviderConfig>;
  const name = typeof p.name === "string" ? p.name.trim() : "";
  if (!name) {
    if (strict) {
      throw AppError.badRequest("provider.name 不能为空", "VALIDATION_ERROR", { field: "providers" });
    }
    return null;
  }
  const baseUrl = typeof p.baseUrl === "string" ? p.baseUrl.trim().replace(/\/+$/, "") : "";
  if (!baseUrl || !isValidHttpUrl(baseUrl)) {
    if (strict) {
      throw AppError.badRequest(`Provider「${name}」的 baseUrl 必须是合法 http(s) 地址`, "VALIDATION_ERROR", {
        field: "providers",
      });
    }
    return null;
  }

  const rawModels = Array.isArray(p.models) ? p.models : [];
  const models: ScoutModelSpec[] = [];
  const seenModels = new Set<string>();
  for (const item of rawModels) {
    const spec = normalizeModelSpec(item, name, strict);
    if (!spec) continue;
    if (seenModels.has(spec.id)) {
      if (strict) {
        throw AppError.badRequest(`Provider「${name}」存在重复模型 ID: ${spec.id}`, "VALIDATION_ERROR", {
          field: "models",
        });
      }
      continue;
    }
    seenModels.add(spec.id);
    models.push(spec);
  }

  const defaultModel = typeof p.defaultModel === "string" ? p.defaultModel.trim() : "";
  if (!defaultModel) {
    if (strict) {
      throw AppError.badRequest(`Provider「${name}」缺少 defaultModel`, "VALIDATION_ERROR", {
        field: "defaultModel",
      });
    }
    return null;
  }
  if (models.length === 0) {
    models.push({ id: defaultModel });
  } else if (!models.some((m) => m.id === defaultModel)) {
    if (strict) {
      throw AppError.badRequest(
        `Provider「${name}」的 defaultModel「${defaultModel}」未包含在 models 列表中`,
        "VALIDATION_ERROR",
        { field: "defaultModel" },
      );
    }
    models.unshift({ id: defaultModel });
  }

  let maxConcurrency: number | undefined;
  if (p.maxConcurrency !== undefined) {
    if (typeof p.maxConcurrency !== "number" || !Number.isInteger(p.maxConcurrency) || p.maxConcurrency < 1) {
      if (strict) {
        throw AppError.badRequest(`Provider「${name}」的 maxConcurrency 必须是正整数`, "VALIDATION_ERROR", {
          field: "maxConcurrency",
        });
      }
    } else {
      maxConcurrency = p.maxConcurrency;
    }
  }

  const promptCache: ScoutPromptCacheMode | undefined =
    p.promptCache === "anthropic" || p.promptCache === "none" ? p.promptCache : undefined;
  if (strict && p.promptCache !== undefined && promptCache === undefined) {
    throw AppError.badRequest(
      `Provider「${name}」的 promptCache 仅支持 "none" 或 "anthropic"`,
      "VALIDATION_ERROR",
      { field: "promptCache" },
    );
  }

  const prev = existingByName.get(name);
  let resolvedApiKey: string | undefined;
  if (p.apiKey === undefined) {
    resolvedApiKey = prev?.apiKey;
  } else if (typeof p.apiKey !== "string") {
    if (strict) {
      throw AppError.badRequest(`Provider「${name}」的 apiKey 必须是字符串`, "VALIDATION_ERROR", {
        field: "apiKey",
      });
    }
    resolvedApiKey = prev?.apiKey;
  } else if (p.apiKey === "") {
    // Explicit empty string intentionally clears stored key
    resolvedApiKey = undefined;
  } else if (isRedactedPlaceholder(p.apiKey)) {
    // Preserve previous apiKey when caller sends redacted placeholder `"***"` or `"sk-a***"`
    resolvedApiKey = prev?.apiKey;
  } else {
    resolvedApiKey = p.apiKey.trim();
  }

  const laneHeader = typeof p.laneHeader === "string" && p.laneHeader.trim() ? p.laneHeader.trim() : undefined;
  const extraBody =
    p.extraBody && typeof p.extraBody === "object" && !Array.isArray(p.extraBody)
      ? { ...(p.extraBody as Record<string, unknown>) }
      : undefined;

  return {
    name,
    baseUrl,
    ...(resolvedApiKey ? { apiKey: resolvedApiKey } : {}),
    defaultModel,
    models,
    ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
    localOnly: typeof p.localOnly === "boolean" ? p.localOnly : isLocalHostUrl(baseUrl),
    ...(promptCache ? { promptCache } : {}),
    ...(laneHeader ? { laneHeader } : {}),
    ...(extraBody ? { extraBody } : {}),
  };
}

export class ScoutConfigStore {
  readonly hubDir: string;
  readonly configFile: string;

  constructor(hubDir: string) {
    this.hubDir = hubDir;
    this.configFile = path.join(this.hubDir, "state", "scout-config.json");
  }

  getConfig(): ScoutConfig {
    const raw = readJsonSafe<Partial<ScoutConfig> | null>(this.configFile, null);
    if (!raw || typeof raw !== "object") {
      return {
        ...DEFAULT_SCOUT_CONFIG,
        allowRemoteWorkspaceIds: [],
        providers: [],
      };
    }

    const providers: ScoutProviderConfig[] = [];
    const seen = new Set<string>();
    const emptyMap = new Map<string, ScoutProviderConfig>();
    if (Array.isArray(raw.providers)) {
      for (const item of raw.providers) {
        const normalized = normalizeProvider(item, emptyMap, false);
        if (!normalized || seen.has(normalized.name)) continue;
        seen.add(normalized.name);
        providers.push(normalized);
      }
    }

    const rawDefault = typeof raw.defaultProvider === "string" ? raw.defaultProvider.trim() : undefined;
    const defaultProvider =
      rawDefault && providers.some((p) => p.name === rawDefault) ? rawDefault : providers[0]?.name;

    const allowRemoteWorkspaceIds = Array.isArray(raw.allowRemoteWorkspaceIds)
      ? [...new Set(raw.allowRemoteWorkspaceIds.filter((s): s is string => typeof s === "string").map((s) => s.trim()).filter(Boolean))]
      : [];

    return {
      enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_SCOUT_CONFIG.enabled,
      ...(defaultProvider ? { defaultProvider } : {}),
      maxConcurrency: positiveIntOrDefault(raw.maxConcurrency, DEFAULT_SCOUT_CONFIG.maxConcurrency, 1, 64),
      maxSessions: positiveIntOrDefault(raw.maxSessions, DEFAULT_SCOUT_CONFIG.maxSessions, 1, 64),
      idleTtlSeconds: positiveIntOrDefault(raw.idleTtlSeconds, DEFAULT_SCOUT_CONFIG.idleTtlSeconds, 5, 86_400),
      defaultWaitMs: nonNegativeIntOrDefault(raw.defaultWaitMs, DEFAULT_SCOUT_CONFIG.defaultWaitMs, 120_000),
      maxBatchTasks: positiveIntOrDefault(raw.maxBatchTasks, DEFAULT_SCOUT_CONFIG.maxBatchTasks, 1, 32),
      requestTimeoutSeconds: positiveIntOrDefault(
        raw.requestTimeoutSeconds,
        DEFAULT_SCOUT_CONFIG.requestTimeoutSeconds,
        5,
        600,
      ),
      maxSteps: positiveIntOrDefault(raw.maxSteps, DEFAULT_SCOUT_CONFIG.maxSteps, 1, 100),
      maxRepeat: positiveIntOrDefault(raw.maxRepeat, DEFAULT_SCOUT_CONFIG.maxRepeat, 2, 100),
      toolResultCap: positiveIntOrDefault(raw.toolResultCap, DEFAULT_SCOUT_CONFIG.toolResultCap, 500, 200_000),
      allowRemoteWorkspaceIds,
      providers,
    };
  }

  getRedactedConfig(): RedactedScoutConfig {
    const cfg = this.getConfig();
    return {
      ...cfg,
      providers: cfg.providers.map((p) => {
        const { apiKey, ...rest } = p;
        const preview = buildApiKeyPreview(apiKey);
        return {
          ...rest,
          apiKeyConfigured: Boolean(apiKey),
          ...(preview ? { apiKeyPreview: preview } : {}),
        };
      }),
    };
  }

  isConfigured(): boolean {
    const cfg = this.getConfig();
    return cfg.enabled && cfg.providers.length > 0;
  }

  saveConfig(input: Partial<ScoutConfig>): ScoutConfig {
    const prev = this.getConfig();
    const existingByName = new Map(prev.providers.map((p) => [p.name, p]));

    const rawProviders = input.providers !== undefined ? input.providers : prev.providers;
    if (!Array.isArray(rawProviders)) {
      throw AppError.badRequest("providers 必须是数组", "VALIDATION_ERROR", { field: "providers" });
    }

    const providers: ScoutProviderConfig[] = [];
    const seen = new Set<string>();
    for (const item of rawProviders) {
      const normalized = normalizeProvider(item, existingByName, true)!;
      if (seen.has(normalized.name)) {
        throw AppError.badRequest(`存在重复的 Provider 名称: ${normalized.name}`, "VALIDATION_ERROR", {
          field: "providers",
        });
      }
      seen.add(normalized.name);
      providers.push(normalized);
    }

    const validateInt = (
      val: number | undefined,
      fallback: number,
      field: string,
      min: number,
      max: number,
    ): number => {
      if (val === undefined) return fallback;
      if (typeof val !== "number" || !Number.isInteger(val) || val < min || val > max) {
        throw AppError.badRequest(`字段 ${field} 必须是 ${min}..${max} 的整数`, "VALIDATION_ERROR", { field });
      }
      return val;
    };

    let defaultProvider: string | undefined;
    if (input.defaultProvider !== undefined) {
      const explicitDefault = input.defaultProvider.trim();
      if (explicitDefault) {
        if (!providers.some((p) => p.name === explicitDefault)) {
          throw AppError.badRequest(`defaultProvider「${explicitDefault}」不在 providers 列表中`, "VALIDATION_ERROR", {
            field: "defaultProvider",
          });
        }
        defaultProvider = explicitDefault;
      } else {
        defaultProvider = providers[0]?.name;
      }
    } else if (prev.defaultProvider && providers.some((p) => p.name === prev.defaultProvider)) {
      defaultProvider = prev.defaultProvider;
    } else if (providers.length > 0) {
      defaultProvider = providers[0]!.name;
    }

    const allowRemoteWorkspaceIds =
      input.allowRemoteWorkspaceIds !== undefined
        ? [
            ...new Set(
              input.allowRemoteWorkspaceIds
                .filter((s): s is string => typeof s === "string")
                .map((s) => s.trim())
                .filter(Boolean),
            ),
          ]
        : prev.allowRemoteWorkspaceIds;

    const next: ScoutConfig = {
      enabled: input.enabled !== undefined ? Boolean(input.enabled) : prev.enabled,
      ...(defaultProvider ? { defaultProvider } : {}),
      maxConcurrency: validateInt(input.maxConcurrency, prev.maxConcurrency, "maxConcurrency", 1, 64),
      maxSessions: validateInt(input.maxSessions, prev.maxSessions, "maxSessions", 1, 64),
      idleTtlSeconds: validateInt(input.idleTtlSeconds, prev.idleTtlSeconds, "idleTtlSeconds", 5, 86_400),
      defaultWaitMs: validateInt(input.defaultWaitMs, prev.defaultWaitMs, "defaultWaitMs", 0, 120_000),
      maxBatchTasks: validateInt(input.maxBatchTasks, prev.maxBatchTasks, "maxBatchTasks", 1, 32),
      requestTimeoutSeconds: validateInt(
        input.requestTimeoutSeconds,
        prev.requestTimeoutSeconds,
        "requestTimeoutSeconds",
        5,
        600,
      ),
      maxSteps: validateInt(input.maxSteps, prev.maxSteps, "maxSteps", 1, 100),
      maxRepeat: validateInt(input.maxRepeat, prev.maxRepeat, "maxRepeat", 2, 100),
      toolResultCap: validateInt(input.toolResultCap, prev.toolResultCap, "toolResultCap", 500, 200_000),
      allowRemoteWorkspaceIds,
      providers,
    };

    writeJsonAtomic(this.configFile, next, 0o600);
    scoutLogger.info("已更新并发代码快筛配置", {
      enabled: next.enabled,
      defaultProvider: next.defaultProvider,
      providerCount: next.providers.length,
      maxConcurrency: next.maxConcurrency,
      maxSessions: next.maxSessions,
    });
    return next;
  }

  resolveTarget(params: {
    provider?: string;
    model?: string;
    workspaceId: string;
  }): ResolvedScoutTarget {
    const cfg = this.getConfig();
    if (!cfg.enabled || cfg.providers.length === 0) {
      throw new AppError(400, "SCOUT_NOT_CONFIGURED", "尚未配置并启用并发代码快筛引擎 (hub-scout)");
    }

    const reqProvider = params.provider?.trim();
    const reqModel = params.model?.trim();
    let provider: ScoutProviderConfig | undefined;

    if (reqProvider) {
      provider = cfg.providers.find((p) => p.name === reqProvider);
      if (!provider) {
        throw AppError.badRequest(`未找到指定的快筛 Provider: ${reqProvider}`, "VALIDATION_ERROR", {
          field: "provider",
        });
      }
    } else if (reqModel) {
      const offering = cfg.providers.filter((p) => p.models.some((m) => m.id === reqModel));
      if (offering.length === 1) {
        provider = offering[0];
      } else if (offering.length > 1) {
        provider = offering.find((p) => p.name === cfg.defaultProvider);
        if (!provider) {
          throw AppError.badRequest(
            `多个 Provider 提供模型「${reqModel}」，请显式指定 provider`,
            "VALIDATION_ERROR",
            { field: "provider" },
          );
        }
      } else {
        throw AppError.badRequest(`未找到提供模型「${reqModel}」的 Provider`, "VALIDATION_ERROR", {
          field: "model",
        });
      }
    } else {
      provider =
        (cfg.defaultProvider ? cfg.providers.find((p) => p.name === cfg.defaultProvider) : undefined) ??
        cfg.providers[0];
    }

    if (!provider) {
      throw new AppError(400, "SCOUT_NOT_CONFIGURED", "未找到可用的快筛 Provider");
    }

    const modelId = reqModel || provider.defaultModel;
    const model = provider.models.find((m) => m.id === modelId);
    if (!model) {
      throw AppError.badRequest(
        `Provider「${provider.name}」未配置模型: ${modelId}`,
        "VALIDATION_ERROR",
        { field: "model" },
      );
    }

    if (!provider.localOnly) {
      const wsId = params.workspaceId.trim();
      if (!wsId || !cfg.allowRemoteWorkspaceIds.includes(wsId)) {
        throw AppError.forbidden("当前项目未开启公网快筛权限，仅允许使用 localOnly 本地/局域网模型");
      }
    }

    return {
      provider,
      model,
      sessionWarnTokens: model.sessionWarnTokens ?? DEFAULT_SESSION_WARN_TOKENS,
      sessionMaxTokens: model.sessionMaxTokens ?? DEFAULT_SESSION_MAX_TOKENS,
    };
  }
}
