/**
 * Hub-Bot — TTS Synthesis & Test HTTP Routes (`/api/tts/speak`, `/api/tts/test`)
 */

import {
  AppError,
  apiError,
  apiErrorFromUnknown,
  resolveRequestId,
} from "../core/http.js";
import { createLogger, redactSensitiveText } from "../core/logger.js";
import {
  nullishToUndefined,
  parseBodyWithSchema,
  requiredTrimmedString,
  validateWithSchema,
  z,
} from "../core/schema.js";
import { getBotManager, type BotRuntimeManager } from "../bots/manager.js";
import { TTS_MAX_TEXT_LENGTH } from "../services/tts.js";

const ttsRouteLogger = createLogger({ module: "tts" });

const DEFAULT_TEST_TEXT = "你好，语音朗读已配置就绪。";

const SpeakBodySchema = z.object({
  text: requiredTrimmedString("text").refine(
    (s) => s.length <= TTS_MAX_TEXT_LENGTH,
    `text 长度不能超过 ${TTS_MAX_TEXT_LENGTH} 字符`,
  ),
  voice: nullishToUndefined(z.string({ error: "字段 voice 必须是字符串" })),
  speechRate: nullishToUndefined(
    z
      .number({ error: "字段 speechRate 必须是 0.5..2.0 的数字" })
      .finite("字段 speechRate 必须是有限数字")
      .min(0.5, "speechRate 不能小于 0.5")
      .max(2.0, "speechRate 不能大于 2.0"),
  ),
});

const TestTtsBodySchema = z.object({
  text: nullishToUndefined(
    z
      .string({ error: "字段 text 必须是字符串" })
      .max(TTS_MAX_TEXT_LENGTH, `text 长度不能超过 ${TTS_MAX_TEXT_LENGTH} 字符`),
  ),
  voice: nullishToUndefined(z.string({ error: "字段 voice 必须是字符串" })),
  speechRate: nullishToUndefined(
    z
      .number({ error: "字段 speechRate 必须是 0.5..2.0 的数字" })
      .finite("字段 speechRate 必须是有限数字")
      .min(0.5, "speechRate 不能小于 0.5")
      .max(2.0, "speechRate 不能大于 2.0"),
  ),
});

export async function handleTtsRoutes(
  req: Request,
  routePath: string,
  manager: BotRuntimeManager = getBotManager(),
  requestId: string = resolveRequestId(req),
): Promise<Response | null> {
  if (routePath !== "/tts" && !routePath.startsWith("/tts/")) {
    return null;
  }

  try {
    if (routePath === "/tts/speak" && req.method === "POST") {
      const body = await parseBodyWithSchema(req, SpeakBodySchema);
      const result = await manager.tts.synthesize({
        text: body.text,
        voice: body.voice?.trim() || undefined,
        speechRate: body.speechRate,
        format: "mp3",
        skipCache: false,
        signal: req.signal,
      });

      return new Response(new Uint8Array(result.audio), {
        status: 200,
        headers: {
          "Content-Type": "audio/mpeg",
          "Content-Length": String(result.audio.length),
          "Cache-Control": "private, max-age=3600",
          "X-Request-Id": requestId,
          "X-TTS-Cached": result.cached ? "1" : "0",
          "X-TTS-Voice": result.voice,
        },
      });
    }

    if (routePath === "/tts/test" && req.method === "POST") {
      const rawText = await req.text();
      let rawObj: Record<string, unknown> = {};
      if (rawText.trim().length > 0) {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawText);
        } catch {
          throw AppError.badRequest("请求体必须是合法 JSON 对象", "INVALID_JSON");
        }
        if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
          throw AppError.badRequest("请求体必须是 JSON 对象", "INVALID_JSON");
        }
        rawObj = parsedJson as Record<string, unknown>;
      }
      const body = validateWithSchema(TestTtsBodySchema, rawObj);
      const text = body.text?.trim() || DEFAULT_TEST_TEXT;
      const result = await manager.tts.synthesize({
        text,
        voice: body.voice?.trim() || undefined,
        speechRate: body.speechRate,
        format: "mp3",
        skipCache: true,
        signal: req.signal,
      });

      return new Response(new Uint8Array(result.audio), {
        status: 200,
        headers: {
          "Content-Type": "audio/mpeg",
          "Content-Length": String(result.audio.length),
          "Cache-Control": "no-store",
          "X-Request-Id": requestId,
          "X-TTS-Cached": "0",
          "X-TTS-Voice": result.voice,
        },
      });
    }

    return apiError(requestId, 404, "ROUTE_NOT_FOUND", `未找到路由: ${req.method} ${routePath}`);
  } catch (err) {
    const code = err instanceof AppError ? err.code : "INTERNAL_ERROR";
    const status = err instanceof AppError ? err.status : 500;
    ttsRouteLogger.warn("TTS 路由请求失败", {
      requestId,
      path: routePath,
      status,
      code,
      err: redactSensitiveText(err instanceof Error ? err.message : String(err), 240),
    });
    return apiErrorFromUnknown(requestId, err);
  }
}
