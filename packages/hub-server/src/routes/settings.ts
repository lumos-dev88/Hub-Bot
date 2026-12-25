/**
 * Hub-Bot — Global Settings HTTP Routes (`/api/settings/quiet-hours`, `/api/settings/scout`, `/api/settings/tts`)
 */

import {
  AppError,
  apiError,
  apiErrorFromUnknown,
  apiOk,
  resolveRequestId,
} from "../core/http.js";
import {
  nullishToUndefined,
  parseBodyWithSchema,
  requiredTrimmedString,
  z,
} from "../core/schema.js";
import { getBotManager, type BotRuntimeManager } from "../bots/manager.js";

const PutQuietHoursBodySchema = z.object({
  enabled: z.boolean({ error: "字段 enabled 必须是布尔值" }),
  startHour: z
    .number({ error: "字段 startHour 必须是 0..23 的整数" })
    .int("字段 startHour 必须是 0..23 的整数")
    .min(0, "字段 startHour 不能小于 0")
    .max(23, "字段 startHour 不能大于 23"),
  endHour: z
    .number({ error: "字段 endHour 必须是 0..23 的整数" })
    .int("字段 endHour 必须是 0..23 的整数")
    .min(0, "字段 endHour 不能小于 0")
    .max(23, "字段 endHour 不能大于 23"),
  timezoneOffsetMinutes: nullishToUndefined(
    z
      .number({ error: "字段 timezoneOffsetMinutes 必须是整数分钟偏移量" })
      .int("字段 timezoneOffsetMinutes 必须是整数")
      .min(-720, "timezoneOffsetMinutes 不能小于 -720")
      .max(840, "timezoneOffsetMinutes 不能大于 840"),
  ),
});

const ScoutModelSpecBodySchema = z.object({
  id: requiredTrimmedString("模型 ID"),
  description: nullishToUndefined(z.string({ error: "字段 description 必须是字符串" })),
  sessionWarnTokens: nullishToUndefined(
    z.number({ error: "sessionWarnTokens 必须是正整数" }).int().positive("sessionWarnTokens 必须是正整数"),
  ),
  sessionMaxTokens: nullishToUndefined(
    z.number({ error: "sessionMaxTokens 必须是正整数" }).int().positive("sessionMaxTokens 必须是正整数"),
  ),
});

const ScoutProviderBodySchema = z.object({
  name: requiredTrimmedString("Provider 名称"),
  baseUrl: requiredTrimmedString("Provider baseUrl"),
  apiKey: z.string({ error: "字段 apiKey 必须是字符串" }).optional(),
  defaultModel: requiredTrimmedString("Provider defaultModel"),
  models: z.array(ScoutModelSpecBodySchema, { error: "字段 models 必须是数组" }),
  maxConcurrency: nullishToUndefined(
    z.number({ error: "maxConcurrency 必须是正整数" }).int().min(1, "maxConcurrency 最小为 1"),
  ),
  localOnly: z.boolean({ error: "字段 localOnly 必须是布尔值" }),
  promptCache: nullishToUndefined(
    z.enum(["none", "anthropic"] as const, { error: "promptCache 仅支持 none 或 anthropic" }),
  ),
  laneHeader: nullishToUndefined(z.string({ error: "字段 laneHeader 必须是字符串" })),
  extraBody: nullishToUndefined(z.record(z.string(), z.unknown(), { error: "extraBody 必须是对象" })),
});

const PutScoutConfigBodySchema = z.object({
  enabled: nullishToUndefined(z.boolean({ error: "字段 enabled 必须是布尔值" })),
  defaultProvider: nullishToUndefined(z.string({ error: "字段 defaultProvider 必须是字符串" })),
  maxConcurrency: nullishToUndefined(z.number().int().min(1).max(64)),
  maxSessions: nullishToUndefined(z.number().int().min(1).max(64)),
  idleTtlSeconds: nullishToUndefined(z.number().int().min(5).max(86_400)),
  defaultWaitMs: nullishToUndefined(z.number().int().min(0).max(120_000)),
  maxBatchTasks: nullishToUndefined(z.number().int().min(1).max(32)),
  requestTimeoutSeconds: nullishToUndefined(z.number().int().min(5).max(600)),
  maxSteps: nullishToUndefined(z.number().int().min(1).max(100)),
  maxRepeat: nullishToUndefined(z.number().int().min(2).max(100)),
  toolResultCap: nullishToUndefined(z.number().int().min(500).max(200_000)),
  allowRemoteWorkspaceIds: nullishToUndefined(
    z.array(z.string({ error: "allowRemoteWorkspaceIds 元素必须是字符串" })),
  ),
  providers: nullishToUndefined(z.array(ScoutProviderBodySchema, { error: "providers 必须是数组" })),
});

const PutTtsConfigBodySchema = z.object({
  enabled: nullishToUndefined(z.boolean({ error: "字段 enabled 必须是布尔值" })),
  providerType: nullishToUndefined(
    z.enum(["dashscope", "openai"] as const, { error: "providerType 仅支持 dashscope 或 openai" }),
  ),
  baseUrl: nullishToUndefined(z.string({ error: "字段 baseUrl 必须是字符串" })),
  apiKey: z.string({ error: "字段 apiKey 必须是字符串" }).optional(),
  clearApiKey: nullishToUndefined(z.boolean({ error: "字段 clearApiKey 必须是布尔值" })),
  model: nullishToUndefined(z.string({ error: "字段 model 必须是字符串" })),
  voice: nullishToUndefined(z.string({ error: "字段 voice 必须是字符串" })),
  speechRate: nullishToUndefined(
    z
      .number({ error: "字段 speechRate 必须是 0.5..2.0 的数字" })
      .finite("字段 speechRate 必须是有限数字")
      .min(0.5, "speechRate 不能小于 0.5")
      .max(2.0, "speechRate 不能大于 2.0"),
  ),
  sampleRate: nullishToUndefined(
    z
      .number({ error: "字段 sampleRate 必须是 8000..48000 的整数" })
      .int("字段 sampleRate 必须是整数")
      .min(8000, "sampleRate 不能小于 8000")
      .max(48000, "sampleRate 不能大于 48000"),
  ),
  requestTimeoutSeconds: nullishToUndefined(
    z
      .number({ error: "字段 requestTimeoutSeconds 必须是 5..120 的整数" })
      .int("字段 requestTimeoutSeconds 必须是整数")
      .min(5, "requestTimeoutSeconds 不能小于 5")
      .max(120, "requestTimeoutSeconds 不能大于 120"),
  ),
});

export async function handleSettingsRoutes(
  req: Request,
  routePath: string,
  manager: BotRuntimeManager = getBotManager(),
  requestId: string = resolveRequestId(req),
): Promise<Response | null> {
  if (routePath !== "/settings" && !routePath.startsWith("/settings/")) {
    return null;
  }

  try {
    if (routePath === "/settings/quiet-hours") {
      if (req.method === "GET") {
        return apiOk(requestId, { quietHours: manager.quietHours.getConfig() });
      }
      if (req.method === "PUT") {
        const body = await parseBodyWithSchema(req, PutQuietHoursBodySchema);
        const quietHours = manager.quietHours.saveConfig(body);
        return apiOk(requestId, { quietHours });
      }
    }

    if (routePath === "/settings/scout") {
      if (req.method === "GET") {
        const url = new URL(req.url);
        const probe = url.searchParams.get("probe") === "true";
        const scout = manager.scout.getRedactedConfig();
        const status = await manager.scout.getStatus({ probe });
        return apiOk(requestId, { scout, status });
      }
      if (req.method === "PUT") {
        const body = await parseBodyWithSchema(req, PutScoutConfigBodySchema);
        const scout = manager.scout.saveConfig(body);
        const status = await manager.scout.getStatus({ probe: false });
        return apiOk(requestId, { scout, status });
      }
    }

    if (routePath === "/settings/tts") {
      if (req.method === "GET") {
        return apiOk(requestId, manager.tts.getSettingsSnapshot());
      }
      if (req.method === "PUT") {
        if (manager.isHubLocked()) {
          throw AppError.locked("Hub 当前已锁定，禁止修改语音合成配置");
        }
        const body = await parseBodyWithSchema(req, PutTtsConfigBodySchema);
        const snapshot = manager.tts.saveConfig(body);
        return apiOk(requestId, snapshot);
      }
    }

    return apiError(requestId, 404, "ROUTE_NOT_FOUND", `未找到路由: ${req.method} ${routePath}`);
  } catch (err) {
    return apiErrorFromUnknown(requestId, err);
  }
}
