/**
 * Hub-Bot — Built-in TTS (Text-to-Speech) Engine & Legacy Hook Service
 *
 * Capabilities:
 *   - Persistent `<HUB_DIR>/tts-config.json` (0600 atomic write, pure read zero-create)
 *   - DashScope SpeechSynthesizer (SSE base64 chunk concatenation + JSON/URL fallback)
 *   - OpenAI-compatible `/audio/speech` protocol
 *   - Markdown speech cleaning (`prepareTextForSpeech`) & sentence-aware chunking (`splitSpeechChunks`)
 *   - Bounded LRU audio cache (40 entries / 32MB total, invalidated on saveConfig)
 *   - Backward-compatible fallback to legacy `HUB_BOT_TTS_HOOK` / `FORGE_HUB_TTS_HOOK`
 *   - Channel voice transcoding helpers (ffmpeg / ffprobe for DingTalk AMR/OGG & Feishu Opus)
 */

import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { writeJsonAtomicSafe } from "../core/atomic-store.js";
import { getHubDir, logError, resolveFfmpeg } from "../core/config.js";
import { AppError } from "../core/http.js";
import { createLogger, redactSensitiveText } from "../core/logger.js";
import {
  assertBufferWithinMediaSizeLimit,
  responseToBufferWithMediaLimit,
} from "../core/media-guard.js";
import { execFileText } from "../core/process-utils.js";

const ttsLogger = createLogger({ module: "tts" });

export type TtsProviderType = "dashscope" | "openai";
export type TtsAudioFormat = "mp3" | "wav" | "opus";

export interface TtsVoicePreset {
  id: string;
  name: string;
  description: string;
  gender: "female" | "male";
  recommended?: boolean;
}

export interface TtsConfig {
  enabled: boolean;
  providerType: TtsProviderType;
  baseUrl: string;
  apiKey: string;
  model: string;
  voice: string;
  speechRate: number;
  sampleRate: number;
  requestTimeoutSeconds: number;
}

export interface RedactedTtsConfig {
  enabled: boolean;
  providerType: TtsProviderType;
  baseUrl: string;
  hasApiKey: boolean;
  apiKeyPreview: string;
  model: string;
  voice: string;
  speechRate: number;
  sampleRate: number;
  requestTimeoutSeconds: number;
}

export interface TtsConfigPatch {
  enabled?: boolean;
  providerType?: TtsProviderType;
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  model?: string;
  voice?: string;
  speechRate?: number;
  sampleRate?: number;
  requestTimeoutSeconds?: number;
}

export interface TtsSettingsSnapshot {
  tts: RedactedTtsConfig;
  presets: readonly TtsVoicePreset[];
  ready: boolean;
  fallbackHookConfigured: boolean;
}

export interface TtsSynthesizeOptions {
  text: string;
  voice?: string;
  speechRate?: number;
  format?: TtsAudioFormat;
  skipCache?: boolean;
  signal?: AbortSignal;
}

export interface TtsSynthesizeResult {
  audio: Buffer;
  contentType: string;
  format: TtsAudioFormat;
  voice: string;
  cached: boolean;
  chunks: number;
  provider: TtsProviderType | "hook";
}

export interface ChannelVoiceTranscoder {
  probeDurationMs(filePath: string): Promise<number | null>;
  transcodeMp3ToDingTalkVoice(mp3Path: string, outDir: string): Promise<{ filePath: string; format: "amr" | "ogg" } | null>;
  transcodeMp3ToFeishuOpus(mp3Path: string, outDir: string): Promise<{ filePath: string } | null>;
}

export const TTS_VOICE_PRESETS: readonly TtsVoicePreset[] = [
  {
    id: "longanlingxin",
    name: "龙安灵心",
    description: "知心温暖女声 · 适合日常回复与技术讲解",
    gender: "female",
    recommended: true,
  },
  {
    id: "longanlufeng",
    name: "龙安鲁风",
    description: "明亮开朗男声 · 清晰干练",
    gender: "male",
    recommended: false,
  },
  {
    id: "longanhuan_v3.6",
    name: "龙安欢",
    description: "欢脱元气女声 · 轻快活泼",
    gender: "female",
    recommended: false,
  },
  {
    id: "longanlingxi",
    name: "龙安灵希",
    description: "甜美轻柔女声",
    gender: "female",
    recommended: false,
  },
] as const;

export const DEFAULT_TTS_CONFIG: Readonly<TtsConfig> = {
  enabled: false,
  providerType: "dashscope",
  baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
  apiKey: "",
  model: "qwen-audio-3.0-tts-plus",
  voice: "longanlingxin",
  speechRate: 1.0,
  sampleRate: 24000,
  requestTimeoutSeconds: 45,
};

export const TTS_MAX_TEXT_LENGTH = 6000;
export const TTS_CHUNK_MAX_LENGTH = 200;
const TTS_CONCURRENCY = 2;
const DEFAULT_TTS_MAX_UPSTREAM_CONCURRENCY = 4;
const TTS_IDLE_TIMEOUT_MS = 30_000;
const TTS_MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const TTS_LRU_MAX_ENTRIES = 40;
const TTS_LRU_MAX_BYTES = 32 * 1024 * 1024;
const DASHSCOPE_TTS_PATH = "/api/v1/services/audio/tts/SpeechSynthesizer";

export type TtsFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

// ── Legacy Hook Helpers (kept for backward compatibility) ──────────────────

export function resolveTtsHookPath(): string {
  return process.env.HUB_BOT_TTS_HOOK?.trim() || process.env.FORGE_HUB_TTS_HOOK?.trim() || "";
}

let cachedFfprobe: string | null | undefined;

export function resolveFfprobe(): string | null {
  const fromEnv = process.env.HUB_BOT_FFPROBE_PATH?.trim() || process.env.FORGE_FFPROBE_PATH?.trim();
  if (fromEnv) return fromEnv;
  if (cachedFfprobe !== undefined) return cachedFfprobe;

  const ffmpegPath = resolveFfmpeg();
  if (ffmpegPath) {
    const sibling = path.join(path.dirname(ffmpegPath), path.basename(ffmpegPath).replace(/ffmpeg/i, "ffprobe"));
    if (sibling !== ffmpegPath && fs.existsSync(sibling)) {
      cachedFfprobe = sibling;
      return cachedFfprobe;
    }
  }
  try {
    cachedFfprobe = execFileSync("/usr/bin/which", ["ffprobe"], { encoding: "utf-8" }).trim() || null;
  } catch {
    cachedFfprobe = null;
  }
  return cachedFfprobe;
}

export async function synthesizeToOgg(text: string): Promise<string | null> {
  const hook = resolveTtsHookPath();
  if (!hook) {
    logError("TTS 未配置：设置 HUB_BOT_TTS_HOOK 指向你的 TTS 脚本");
    return null;
  }
  const ffmpeg = resolveFfmpeg();
  if (!ffmpeg) {
    logError("找不到 ffmpeg：请安装 ffmpeg 或设置 HUB_BOT_FFMPEG_PATH");
    return null;
  }

  let tmpDir: string;
  try {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "hub-tts-"));
    await fs.promises.chmod(tmpDir, 0o700);
  } catch (err) {
    logError(`TTS 临时目录创建失败: ${String(err)}`);
    return null;
  }
  const mp3 = path.join(tmpDir, "v.mp3");
  const ogg = path.join(tmpDir, "v.ogg");

  try {
    await execFileText("/bin/bash", [hook, text, mp3], { timeout: 15_000 });
    try {
      await fs.promises.access(mp3, fs.constants.F_OK);
    } catch {
      logError(`TTS hook 返回成功但 mp3 文件未生成: ${hook}`);
      try {
        await fs.promises.rm(tmpDir, { recursive: true, force: true });
      } catch {
        // cleanup
      }
      return null;
    }
    await execFileText(ffmpeg, ["-y", "-i", mp3, "-c:a", "libopus", "-b:a", "64k", ogg], { timeout: 10_000 });
    try {
      await fs.promises.unlink(mp3);
    } catch {
      // cleanup
    }
    try {
      await fs.promises.access(ogg, fs.constants.F_OK);
    } catch {
      logError(`ffmpeg 退出成功但 ogg 未生成: ffmpeg=${ffmpeg}`);
      try {
        await fs.promises.rm(tmpDir, { recursive: true, force: true });
      } catch {
        // cleanup
      }
      return null;
    }
    return ogg;
  } catch (err) {
    logError(`TTS 合成失败 (hook=${hook}): ${String(err)}`);
    try {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    } catch {
      // cleanup
    }
    return null;
  }
}

export const defaultChannelVoiceTranscoder: ChannelVoiceTranscoder = {
  async probeDurationMs(filePath: string): Promise<number | null> {
    const ffprobe = resolveFfprobe();
    if (!ffprobe) return null;
    try {
      const stdout = await execFileText(
        ffprobe,
        [
          "-v",
          "error",
          "-show_entries",
          "format=duration",
          "-of",
          "default=noprint_wrappers=1:nokey=1",
          filePath,
        ],
        { timeout: 10_000 },
      );
      const sec = Number.parseFloat(stdout.trim());
      if (!Number.isFinite(sec) || sec <= 0) return null;
      return Math.max(100, Math.round(sec * 1000));
    } catch {
      return null;
    }
  },

  async transcodeMp3ToDingTalkVoice(
    mp3Path: string,
    outDir: string,
  ): Promise<{ filePath: string; format: "amr" | "ogg" } | null> {
    const ffmpeg = resolveFfmpeg();
    if (!ffmpeg) return null;
    const stamp = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;

    // Primary: AMR-NB (8000Hz mono, DingTalk native voice bar preferred)
    const amrPath = path.join(outDir, `voice_${stamp}.amr`);
    for (const codec of ["libopencore_amrnb", "amr_nb"]) {
      try {
        await execFileText(
          ffmpeg,
          ["-y", "-i", mp3Path, "-ar", "8000", "-ac", "1", "-c:a", codec, "-b:a", "12.2k", amrPath],
          { timeout: 20_000 },
        );
        const stat = await fs.promises.stat(amrPath);
        if (stat.size > 0) {
          return { filePath: amrPath, format: "amr" };
        }
      } catch {
        await fs.promises.unlink(amrPath).catch(() => {});
      }
    }

    // Fallback: OGG Opus
    const oggPath = path.join(outDir, `voice_${stamp}.ogg`);
    try {
      await execFileText(
        ffmpeg,
        ["-y", "-i", mp3Path, "-c:a", "libopus", "-b:a", "32k", "-f", "ogg", oggPath],
        { timeout: 20_000 },
      );
      const stat = await fs.promises.stat(oggPath);
      if (stat.size > 0) {
        return { filePath: oggPath, format: "ogg" };
      }
    } catch {
      await fs.promises.unlink(oggPath).catch(() => {});
    }
    return null;
  },

  async transcodeMp3ToFeishuOpus(
    mp3Path: string,
    outDir: string,
  ): Promise<{ filePath: string } | null> {
    const ffmpeg = resolveFfmpeg();
    if (!ffmpeg) return null;
    const stamp = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
    const opusPath = path.join(outDir, `voice_${stamp}.opus`);
    try {
      await execFileText(
        ffmpeg,
        ["-y", "-i", mp3Path, "-c:a", "libopus", "-b:a", "48k", "-f", "ogg", opusPath],
        { timeout: 20_000 },
      );
      const stat = await fs.promises.stat(opusPath);
      if (stat.size > 0) {
        return { filePath: opusPath };
      }
    } catch {
      await fs.promises.unlink(opusPath).catch(() => {});
    }
    return null;
  },
};

// ── Text Cleaning, Chunking & Endpoint Normalization ───────────────────────

export function maskTtsApiKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 6) return "***";
  const prefixLen = trimmed.length >= 10 ? 7 : 4;
  return `${trimmed.slice(0, prefixLen)}***`;
}

export function resolveDashScopeTtsUrl(baseUrl: string): string {
  const raw = baseUrl.trim();
  if (!raw) {
    throw AppError.badRequest("TTS baseUrl 不能为空", "VALIDATION_ERROR", { field: "baseUrl" });
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw AppError.badRequest(`TTS baseUrl 不是合法 URL: ${raw}`, "VALIDATION_ERROR", { field: "baseUrl" });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw AppError.badRequest("TTS baseUrl 仅支持 http 或 https 协议", "VALIDATION_ERROR", { field: "baseUrl" });
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  if (cleanPath.endsWith(DASHSCOPE_TTS_PATH)) {
    return `${parsed.origin}${cleanPath}`;
  }
  if (cleanPath.endsWith("/compatible-mode/v1")) {
    const prefix = cleanPath.slice(0, -"/compatible-mode/v1".length);
    return `${parsed.origin}${prefix}${DASHSCOPE_TTS_PATH}`;
  }
  if (cleanPath.endsWith("/compatible-mode")) {
    const prefix = cleanPath.slice(0, -"/compatible-mode".length);
    return `${parsed.origin}${prefix}${DASHSCOPE_TTS_PATH}`;
  }
  if (!cleanPath || cleanPath === "/v1") {
    return `${parsed.origin}${DASHSCOPE_TTS_PATH}`;
  }
  return `${parsed.origin}${DASHSCOPE_TTS_PATH}`;
}

export function resolveOpenAiTtsUrl(baseUrl: string): string {
  const raw = baseUrl.trim();
  if (!raw) {
    throw AppError.badRequest("TTS baseUrl 不能为空", "VALIDATION_ERROR", { field: "baseUrl" });
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw AppError.badRequest(`TTS baseUrl 不是合法 URL: ${raw}`, "VALIDATION_ERROR", { field: "baseUrl" });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw AppError.badRequest("TTS baseUrl 仅支持 http 或 https 协议", "VALIDATION_ERROR", { field: "baseUrl" });
  }
  const cleanBase = raw.replace(/\/+$/, "");
  if (cleanBase.endsWith("/audio/speech")) {
    return cleanBase;
  }
  return `${cleanBase}/audio/speech`;
}

export function prepareTextForSpeech(rawText: string): string {
  let text = String(rawText ?? "").replace(/\r\n/g, "\n");

  // 1. Replace fenced code blocks (closed or trailing unclosed)
  text = text.replace(/```[\s\S]*?```/g, "\n此处包含代码片段，请查看屏幕。\n");
  text = text.replace(/```[\s\S]*$/g, "\n此处包含代码片段，请查看屏幕。\n");

  // 2. Unwrap inline code backticks
  text = text.replace(/`([^`\n]+)`/g, "$1");

  // 3. Markdown images & links -> keep readable text (covers http/https/file/conversation/relative/anchor)
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  text = text.replace(/\[([^\]]+)\]\((?:https?:\/\/|file:\/\/|conversation:\/\/|\/|#)[^)]*\)/gi, "$1");

  // 4. Bare URLs & file URLs -> "链接" (never swallow trailing CJK punctuation)
  text = text.replace(/(?:https?|file):\/\/[^\s<>()[\]"'）】》，。！？；、]+/gi, "链接");

  // 5. Dev verification commands & test summary -> natural spoken Chinese
  text = text.replace(/\b(?:\.\/[^\s]*\/)?tsc\b[^\n：:]*?(?=[：:\n]|$)/gi, "类型检查");
  text = text.replace(/\bbun\s+run\s+typecheck\b/gi, "类型检查");
  text = text.replace(/\bbun\s+test\b[^\n：:]*?(?=[：:\n]|$)/gi, "单元测试");
  text = text.replace(/\bbun\s+run\s+lint(?::\w+)?\b/gi, "代码规范检查");
  text = text.replace(/\bbun\s+run\s+(?:--filter\s+\S+\s+)?build\b/gi, "项目构建");
  text = text.replace(/\b(\d+)\s+pass\s*\/\s*(\d+)\s+fail\b/gi, "$1 项通过，$2 项失败");
  text = text.replace(/[（(]\s*\d+\s+expect(?:s|\(\)\s*calls?)?\s*[)）]/gi, "");
  text = text.replace(/\bconsole\.(?:log|warn|error|debug)\b/gi, "调试日志");

  // 6. Strip machine IDs, commit hashes, line anchors & pure-ID/path parentheticals
  const idPattern =
    /\b(?:task|mail|row|bot|ws|rst|sb|ho|msg|action|todo|timer)-[a-z0-9]{4,}(?:-[a-z0-9]+)*\b|\breq_[a-z0-9_]+\b|\bjob=[a-z0-9-]+\b|\bcommit\s+[0-9a-f]{7,40}\b|#L\d+(?:-L\d+)?/gi;
  const dirPathPattern =
    /(?:~\/|(?:packages|src|apps|server|web|cli)\/|(?:\/[a-zA-Z0-9_.-]+){2,})[a-zA-Z0-9_./-]*/g;

  text = text.replace(/[（(][^（）()]{0,120}[)）]/g, (match) => {
    const inner = match.slice(1, -1).trim();
    const stripped = inner
      .replace(idPattern, "")
      .replace(dirPathPattern, "")
      .replace(/^(?:任务单|任务|单号|仅修改|仅限修改|仅限|路径|目录|文件|详见|见|如)\s*[：:]?\s*/g, "")
      .replace(/[·,，、\s]+/g, "")
      .trim();
    if (!stripped) return "";
    // Drop pure short technical format/permission parens like (AMR/OGG) or (0700/0600)
    if (/^(?:[A-Z0-9/_.-]{2,12}(?:\s*\/\s*[A-Z0-9/_.-]{2,12})*)$/.test(inner)) {
      return "";
    }
    const cleanedInner = inner
      .replace(idPattern, "")
      .replace(dirPathPattern, "")
      .replace(/\b([45]\d\d)\s+[A-Z][A-Z0-9_]{2,}\b/g, "$1")
      .replace(/[·,，、\s]+$/g, "")
      .replace(/^[·,，、\s]+/g, "")
      .trim();
    return cleanedInner ? `（${cleanedInner}）` : "";
  });
  text = text.replace(idPattern, "");

  const codeFileToken =
    /(?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+\.(?:tsx?|jsx?|mjs|cjs|json|s?css|md|go|py|rs|sh|ya?ml|toml|sql|html)\b/;
  const httpRouteToken =
    /(?:\b(?:GET|POST|PUT|PATCH|DELETE)(?:\s*\/\s*(?:GET|POST|PUT|PATCH|DELETE))*\s+)?\/(?:api|mcp|v\d)\/[a-zA-Z0-9_./:*-]+/;

  // 7. Process line-oriented Markdown & noisy dev enumerations
  const lines = text.split("\n").map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return "";
    if (/^([-*_])\1{2,}$/.test(trimmed)) return "";
    if (/^\|?[\s:-]+\|[\s|:-]*$/.test(trimmed)) return "";

    let cleaned = line;
    cleaned = cleaned.replace(/^\s*#{1,6}\s+/, "");
    cleaned = cleaned.replace(/^\s*(?:>\s?)+/, "");
    cleaned = cleaned.replace(/^\s*[-*+•]\s+(?:\[[ xX]\]\s+)?/, "");
    cleaned = cleaned.replace(/^\s*\d+[.)]\s+/, "");
    if (cleaned.includes("|")) {
      cleaned = cleaned
        .replace(/^\s*\|/, "")
        .replace(/\|\s*$/, "")
        .replace(/\s*\|\s*/g, "，");
    }

    // Drop code file lists right before dash ("http.ts、settings.ts — ")
    cleaned = cleaned.replace(
      new RegExp(
        `([：:]\\s*)(?:${codeFileToken.source})(?:\\s*[、,，与和&]\\s*${codeFileToken.source})*\\s*(?:—|--|–)\\s*`,
        "gi",
      ),
      "$1",
    );
    // Drop trailing filename-only value ("隔离单测：tts.test.ts" -> "隔离单测")
    cleaned = cleaned.replace(
      new RegExp(
        `([：:]\\s*)(?:${codeFileToken.source})(?:\\s*[、,，与和&]\\s*${codeFileToken.source})*\\s*$`,
        "gi",
      ),
      "",
    );
    // Replace remaining multi-file comma lists (2+ filenames) with concise phrase
    cleaned = cleaned.replace(
      new RegExp(`(?:${codeFileToken.source})(?:\\s*[、,，与和&]\\s*${codeFileToken.source})+`, "gi"),
      "相关文件",
    );

    // Collapse HTTP API endpoint lists (preserving trailing parentheticals like "（带 423 校验）")
    cleaned = cleaned.replace(
      new RegExp(
        `(?:${httpRouteToken.source})(?:\\s*[（(][^（）()]{1,40}[)）])?(?:\\s*[、,，与和]\\s*(?:${httpRouteToken.source})(?:\\s*[（(][^（）()]{1,40}[)）])?)+`,
        "gi",
      ),
      (m) => {
        const paren = m.match(/[（(][^（）()]{1,40}[)）]/);
        return paren ? `多条服务端接口${paren[0]}` : "多条服务端接口";
      },
    );
    cleaned = cleaned.replace(new RegExp(httpRouteToken.source, "gi"), "对应接口");
    cleaned = cleaned.replace(/\s+\/[a-z][a-z0-9_-]*(?:\/[a-z0-9_:-]+)+/gi, " 接口");

    // Strip remaining directory paths, octal modes, verbose HTTP enum suffixes & env constants
    cleaned = cleaned.replace(dirPathPattern, "");
    cleaned = cleaned.replace(/\b0[67]00(?:\s*\/\s*0[67]00)?\s*/g, "");
    cleaned = cleaned.replace(/\b([45]\d\d)\s+[A-Z][A-Z0-9_]{2,}\b/g, "$1");
    cleaned = cleaned.replace(/旧\s*\b[A-Z0-9]+(?:_[A-Z0-9]+){2,}\b/g, "旧版配置");
    cleaned = cleaned.replace(/\b[A-Z0-9]+(?:_[A-Z0-9]+){2,}\b/g, "环境变量");
    // Drop dotted object.method references like manager.sendChannelVoice (preserve filenames/decimals)
    cleaned = cleaned.replace(/\b([a-z][a-zA-Z0-9]*)\.([a-z][a-zA-Z0-9_]{3,})\b/g, "");
    // Soften snake_case identifiers into spaced tokens
    cleaned = cleaned.replace(/\b([a-z]+(?:_[a-z0-9]+)+)\b/g, (m) => m.replace(/_/g, " "));

    // Spoken symbols & emphasis markers
    cleaned = cleaned.replace(/(?:≤|<=)\s*(\d+)\s*s\b/gi, "$1 秒以内");
    cleaned = cleaned.replace(/(?:≥|>=)\s*(\d+)\s*s\b/gi, "$1 秒以上");
    cleaned = cleaned.replace(/(?:≤|<=)\s*(\d+)/g, "不超过 $1");
    cleaned = cleaned.replace(/(?:≥|>=)\s*(\d+)/g, "不少于 $1");
    cleaned = cleaned.replace(/\s*(?:→|->|=>)\s*/g, "到");
    cleaned = cleaned.replace(/\s*(?:—|--)\s*/g, "，");
    cleaned = cleaned.replace(/([\u4e00-\u9fa5A-Za-z0-9])\s*\/\s*([\u4e00-\u9fa5])/g, "$1、$2");
    cleaned = cleaned.replace(/(\d+\s*[\u4e00-\u9fa5]+)\s*\/\s*(\d+\s*[A-Za-z]+)/g, "$1、$2");
    cleaned = cleaned.replace(/\b([A-Za-z]+)\s*\+\s*([A-Za-z]+)\b/g, "$1 和 $2");
    cleaned = cleaned.replace(/\b([A-Za-z]+)\s*\/\s*([A-Za-z]+)\b/g, "$1 和 $2");

    cleaned = cleaned.replace(/\*\*([^*]+)\*\*/g, "$1");
    cleaned = cleaned.replace(/__([^_]+)__/g, "$1");
    cleaned = cleaned.replace(/~~([^~]+)~~/g, "$1");
    cleaned = cleaned.replace(/(^|[\s（(【「“])\*([^*\n]+)\*(?=[\s.,!?;:，。！？；：）)】」”]|$)/g, "$1$2");
    cleaned = cleaned.replace(/(^|[\s（(【「“])_([^_\n]+)_(?=[\s.,!?;:，。！？；：）)】」”]|$)/g, "$1$2");

    // Tidy duplicate punctuation & stray spaces
    cleaned = cleaned
      .replace(/[：:]\s*[，,。]/g, "，")
      .replace(/（\s*）/g, "")
      .replace(/\(\s*\)/g, "")
      .replace(/[，,]{2,}/g, "，")
      .replace(/[、]{2,}/g, "、")
      .replace(/[ \t]{2,}/g, " ")
      .replace(/\s+([，。！？；、：])/g, "$1")
      .replace(/([，。！？；、：])\s+/g, "$1")
      .replace(/([（(])\s+/g, "$1")
      .replace(/\s+([)）])/g, "$1")
      .replace(/([\u4e00-\u9fa5])\s+([\u4e00-\u9fa5])/g, "$1$2")
      .trim();

    return cleaned;
  });

  const nonEmptyLines = lines.filter((line) => line.length > 0);
  if (nonEmptyLines.length <= 1) {
    return nonEmptyLines[0] ?? "";
  }
  // Add natural pause punctuation only at non-final lines that lack terminal punctuation
  return nonEmptyLines
    .map((line, idx) =>
      idx < nonEmptyLines.length - 1 && !/[。！？；.!?;：:，,]$/.test(line)
        ? `${line}。`
        : line,
    )
    .join("\n")
    .trim();
}

function splitLongSegment(segment: string, maxChunkLen: number): string[] {
  const trimmed = segment.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChunkLen) return [trimmed];

  // English `.` only ends a sentence when followed by whitespace or end-of-line (never inside tts.ts or 0.5)
  const sentenceParts =
    trimmed.match(/(?:[^。！？；!?;….\n]|\.(?!\s|$))+[。！？；!?;….]*["'”’）)]*/g) ?? [trimmed];
  const packed: string[] = [];
  let current = "";

  const flush = () => {
    if (current.trim()) {
      packed.push(current.trim());
      current = "";
    }
  };

  const pushOversized = (piece: string) => {
    // Try secondary clause punctuation (comma/colon)
    const clauses = piece.match(/[^，,、：:]+[，,、：:]*/g) ?? [piece];
    let buf = "";
    for (const clause of clauses) {
      const c = clause.trim();
      if (!c) continue;
      if (c.length > maxChunkLen) {
        if (buf) {
          packed.push(buf.trim());
          buf = "";
        }
        for (let i = 0; i < c.length; i += maxChunkLen) {
          const slice = c.slice(i, i + maxChunkLen).trim();
          if (slice) packed.push(slice);
        }
        continue;
      }
      if (buf && buf.length + c.length > maxChunkLen) {
        packed.push(buf.trim());
        buf = c;
      } else {
        buf = buf ? `${buf}${c}` : c;
      }
    }
    if (buf.trim()) packed.push(buf.trim());
  };

  for (const rawPart of sentenceParts) {
    const part = rawPart.trim();
    if (!part) continue;
    if (part.length > maxChunkLen) {
      flush();
      pushOversized(part);
      continue;
    }
    if (current && current.length + part.length > maxChunkLen) {
      flush();
      current = part;
    } else {
      current = current ? `${current}${part}` : part;
    }
  }
  flush();
  return packed;
}

export function splitSpeechChunks(
  cleanedText: string,
  maxChunkLen: number = TTS_CHUNK_MAX_LENGTH,
  maxTotalLen: number = TTS_MAX_TEXT_LENGTH,
): string[] {
  const normalized = cleanedText.trim();
  if (!normalized) {
    throw AppError.badRequest("文本清洗后无可朗读内容", "VALIDATION_ERROR", { field: "text" });
  }
  if (normalized.length > maxTotalLen) {
    throw AppError.badRequest(
      `朗读文本长度超出上限（${normalized.length} > ${maxTotalLen} 字符）`,
      "VALIDATION_ERROR",
      { field: "text", maxLength: maxTotalLen },
    );
  }
  if (normalized.length <= maxChunkLen) {
    return [normalized];
  }

  const paragraphs = normalized.split(/\n+/).map((p) => p.trim()).filter(Boolean);
  const chunks: string[] = [];
  let current = "";

  const flush = () => {
    if (current.trim()) {
      chunks.push(current.trim());
      current = "";
    }
  };

  for (const para of paragraphs) {
    if (para.length > maxChunkLen) {
      flush();
      chunks.push(...splitLongSegment(para, maxChunkLen));
      continue;
    }
    const candidate = current ? `${current}\n${para}` : para;
    if (candidate.length > maxChunkLen) {
      flush();
      current = para;
    } else {
      current = candidate;
    }
  }
  flush();

  return chunks;
}

function contentTypeForFormat(format: TtsAudioFormat): string {
  switch (format) {
    case "wav":
      return "audio/wav";
    case "opus":
      return "audio/ogg";
    case "mp3":
    default:
      return "audio/mpeg";
  }
}

/**
 * Strip leading ID3v2 tag header from subsequent MP3 chunks before concatenation so
 * browsers and decoders see a single clean MP3 stream without mid-stream ID3 frames.
 */
export function stripLeadingId3v2(buf: Buffer): Buffer {
  if (buf.length < 10) return buf;
  if (buf[0] !== 0x49 || buf[1] !== 0x44 || buf[2] !== 0x33) return buf; // "ID3"
  const flags = buf[5]!;
  const tagSize =
    ((buf[6]! & 0x7f) << 21) |
    ((buf[7]! & 0x7f) << 14) |
    ((buf[8]! & 0x7f) << 7) |
    (buf[9]! & 0x7f);
  const footerSize = (flags & 0x10) !== 0 ? 10 : 0;
  const totalHeader = 10 + tagSize + footerSize;
  if (totalHeader >= buf.length) return buf;
  return buf.subarray(totalHeader);
}

function concatAudioBuffers(buffers: Buffer[], format: TtsAudioFormat): Buffer {
  if (buffers.length === 1) return buffers[0]!;
  if (format !== "mp3") return Buffer.concat(buffers);
  const normalized = buffers.map((b, idx) => (idx === 0 ? b : stripLeadingId3v2(b)));
  return Buffer.concat(normalized);
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function normalizeStoredConfig(raw: unknown): TtsConfig {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_TTS_CONFIG };
  }
  const obj = raw as Record<string, unknown>;
  const providerType: TtsProviderType = obj.providerType === "openai" ? "openai" : "dashscope";
  const baseUrl =
    typeof obj.baseUrl === "string" && obj.baseUrl.trim()
      ? obj.baseUrl.trim()
      : DEFAULT_TTS_CONFIG.baseUrl;
  const apiKey = typeof obj.apiKey === "string" ? obj.apiKey.trim() : "";
  const model =
    typeof obj.model === "string" && obj.model.trim()
      ? obj.model.trim()
      : DEFAULT_TTS_CONFIG.model;
  const voice =
    typeof obj.voice === "string" && obj.voice.trim()
      ? obj.voice.trim()
      : DEFAULT_TTS_CONFIG.voice;

  return {
    enabled: Boolean(obj.enabled),
    providerType,
    baseUrl,
    apiKey,
    model,
    voice,
    speechRate: Math.round(clampNumber(obj.speechRate, 0.5, 2.0, DEFAULT_TTS_CONFIG.speechRate) * 100) / 100,
    sampleRate: Math.round(clampNumber(obj.sampleRate, 8000, 48000, DEFAULT_TTS_CONFIG.sampleRate)),
    requestTimeoutSeconds: Math.round(
      clampNumber(obj.requestTimeoutSeconds, 5, 120, DEFAULT_TTS_CONFIG.requestTimeoutSeconds),
    ),
  };
}

// ── TtsService ──────────────────────────────────────────────────────────────

interface CacheEntry {
  audio: Buffer;
  contentType: string;
  format: TtsAudioFormat;
  voice: string;
  chunks: number;
  provider: TtsProviderType | "hook";
}

interface UpstreamSemaphoreWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
  cleanup?: () => void;
}

class TtsUpstreamSemaphore {
  private readonly maxConcurrency: number;
  private activeCount = 0;
  private readonly waiters: UpstreamSemaphoreWaiter[] = [];

  constructor(maxConcurrency: number) {
    this.maxConcurrency = Math.max(1, Math.floor(maxConcurrency));
  }

  private async acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new AppError(502, "TTS_UPSTREAM_ERROR", "语音合成请求已取消");
    }
    if (this.activeCount < this.maxConcurrency) {
      this.activeCount += 1;
      return;
    }

    return await new Promise<void>((resolve, reject) => {
      const waiter: UpstreamSemaphoreWaiter = { resolve, reject };
      const onAbort = () => {
        const idx = this.waiters.indexOf(waiter);
        if (idx !== -1) {
          this.waiters.splice(idx, 1);
          waiter.cleanup?.();
          reject(new AppError(502, "TTS_UPSTREAM_ERROR", "语音合成请求已取消"));
        }
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanup = () => {
          signal.removeEventListener("abort", onAbort);
        };
      }

      this.waiters.push(waiter);
    });
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) {
      next.cleanup?.();
      next.resolve();
      return;
    }
    if (this.activeCount > 0) {
      this.activeCount -= 1;
    }
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.acquire(signal);
    try {
      if (signal?.aborted) {
        throw new AppError(502, "TTS_UPSTREAM_ERROR", "语音合成请求已取消");
      }
      return await fn();
    } finally {
      this.release();
    }
  }
}

export interface TtsCacheStats {
  entries: number;
  maxEntries: number;
  totalBytes: number;
  maxBytes: number;
  hits: number;
  misses: number;
  hitRate: number;
}

export interface TtsServiceOptions {
  hubDir?: string;
  fetchImpl?: TtsFetchLike;
  transcoder?: ChannelVoiceTranscoder;
  maxUpstreamConcurrency?: number;
}

export class TtsService {
  readonly hubDir: string;
  readonly configPath: string;
  readonly transcoder: ChannelVoiceTranscoder;
  private readonly fetchImpl: TtsFetchLike;
  private readonly upstreamSemaphore: TtsUpstreamSemaphore;
  private readonly cache = new Map<string, CacheEntry>();
  private cacheTotalBytes = 0;
  private cacheHits = 0;
  private cacheMisses = 0;

  constructor(opts?: TtsServiceOptions) {
    this.hubDir = opts?.hubDir ?? getHubDir();
    this.configPath = path.join(this.hubDir, "tts-config.json");
    this.fetchImpl = opts?.fetchImpl ?? globalThis.fetch;
    this.transcoder = opts?.transcoder ?? defaultChannelVoiceTranscoder;
    const rawMaxConcurrency = opts?.maxUpstreamConcurrency;
    const maxUpstreamConcurrency =
      typeof rawMaxConcurrency === "number" && Number.isFinite(rawMaxConcurrency)
        ? Math.max(1, Math.floor(rawMaxConcurrency))
        : DEFAULT_TTS_MAX_UPSTREAM_CONCURRENCY;
    this.upstreamSemaphore = new TtsUpstreamSemaphore(maxUpstreamConcurrency);
  }

  /**
   * Pure read: returns current config from disk or defaults without creating any files.
   */
  getConfig(): TtsConfig {
    if (!fs.existsSync(this.configPath)) {
      return { ...DEFAULT_TTS_CONFIG };
    }
    try {
      const raw = fs.readFileSync(this.configPath, "utf-8");
      return normalizeStoredConfig(JSON.parse(raw));
    } catch (err) {
      ttsLogger.warn("读取 tts-config.json 失败，回退默认配置", {
        configPath: this.configPath,
        err: String(err),
      });
      return { ...DEFAULT_TTS_CONFIG };
    }
  }

  getRedactedConfig(): RedactedTtsConfig {
    const cfg = this.getConfig();
    return {
      enabled: cfg.enabled,
      providerType: cfg.providerType,
      baseUrl: cfg.baseUrl,
      hasApiKey: cfg.apiKey.trim().length > 0,
      apiKeyPreview: maskTtsApiKey(cfg.apiKey),
      model: cfg.model,
      voice: cfg.voice,
      speechRate: cfg.speechRate,
      sampleRate: cfg.sampleRate,
      requestTimeoutSeconds: cfg.requestTimeoutSeconds,
    };
  }

  isBuiltinReady(cfg: TtsConfig = this.getConfig()): boolean {
    return (
      cfg.enabled &&
      cfg.apiKey.trim().length > 0 &&
      cfg.baseUrl.trim().length > 0 &&
      cfg.model.trim().length > 0
    );
  }

  isFallbackHookConfigured(): boolean {
    return resolveTtsHookPath().length > 0;
  }

  isReady(): boolean {
    return this.isBuiltinReady() || this.isFallbackHookConfigured();
  }

  getSettingsSnapshot(): TtsSettingsSnapshot {
    const cfg = this.getConfig();
    const fallbackHookConfigured = this.isFallbackHookConfigured();
    return {
      tts: {
        enabled: cfg.enabled,
        providerType: cfg.providerType,
        baseUrl: cfg.baseUrl,
        hasApiKey: cfg.apiKey.trim().length > 0,
        apiKeyPreview: maskTtsApiKey(cfg.apiKey),
        model: cfg.model,
        voice: cfg.voice,
        speechRate: cfg.speechRate,
        sampleRate: cfg.sampleRate,
        requestTimeoutSeconds: cfg.requestTimeoutSeconds,
      },
      presets: TTS_VOICE_PRESETS,
      ready: this.isBuiltinReady(cfg) || fallbackHookConfigured,
      fallbackHookConfigured,
    };
  }

  /**
   * Atomically persist `<HUB_DIR>/tts-config.json` with 0600 permissions and clear LRU cache.
   */
  saveConfig(patch: TtsConfigPatch): TtsSettingsSnapshot {
    const current = this.getConfig();

    const nextProviderType: TtsProviderType =
      patch.providerType === "openai" || patch.providerType === "dashscope"
        ? patch.providerType
        : current.providerType;

    const nextBaseUrl =
      typeof patch.baseUrl === "string" && patch.baseUrl.trim()
        ? patch.baseUrl.trim()
        : current.baseUrl;

    // Validate baseUrl format
    if (nextProviderType === "dashscope") {
      resolveDashScopeTtsUrl(nextBaseUrl);
    } else {
      resolveOpenAiTtsUrl(nextBaseUrl);
    }

    let nextApiKey = current.apiKey;
    if (patch.clearApiKey === true || patch.apiKey === "__CLEAR__") {
      nextApiKey = "";
    } else if (typeof patch.apiKey === "string" && patch.apiKey.trim().length > 0) {
      nextApiKey = patch.apiKey.trim();
    }

    const nextConfig: TtsConfig = {
      enabled: typeof patch.enabled === "boolean" ? patch.enabled : current.enabled,
      providerType: nextProviderType,
      baseUrl: nextBaseUrl,
      apiKey: nextApiKey,
      model:
        typeof patch.model === "string" && patch.model.trim()
          ? patch.model.trim()
          : current.model,
      voice:
        typeof patch.voice === "string" && patch.voice.trim()
          ? patch.voice.trim()
          : current.voice,
      speechRate:
        typeof patch.speechRate === "number"
          ? Math.round(clampNumber(patch.speechRate, 0.5, 2.0, current.speechRate) * 100) / 100
          : current.speechRate,
      sampleRate:
        typeof patch.sampleRate === "number"
          ? Math.round(clampNumber(patch.sampleRate, 8000, 48000, current.sampleRate))
          : current.sampleRate,
      requestTimeoutSeconds:
        typeof patch.requestTimeoutSeconds === "number"
          ? Math.round(clampNumber(patch.requestTimeoutSeconds, 5, 120, current.requestTimeoutSeconds))
          : current.requestTimeoutSeconds,
    };

    writeJsonAtomicSafe(this.configPath, nextConfig, {
      dirMode: 0o700,
      fileMode: 0o600,
      logger: ttsLogger,
    });

    this.clearCache();
    ttsLogger.info("TTS 配置已更新", {
      enabled: nextConfig.enabled,
      providerType: nextConfig.providerType,
      model: nextConfig.model,
      voice: nextConfig.voice,
      hasApiKey: nextConfig.apiKey.length > 0,
    });

    return this.getSettingsSnapshot();
  }

  clearCache(): void {
    this.cache.clear();
    this.cacheTotalBytes = 0;
  }

  getCacheStats(): TtsCacheStats {
    const total = this.cacheHits + this.cacheMisses;
    const hitRate = total === 0 ? 0 : Math.round((this.cacheHits / total) * 1000) / 1000;
    return {
      entries: this.cache.size,
      maxEntries: TTS_LRU_MAX_ENTRIES,
      totalBytes: this.cacheTotalBytes,
      maxBytes: TTS_LRU_MAX_BYTES,
      hits: this.cacheHits,
      misses: this.cacheMisses,
      hitRate,
    };
  }

  async synthesize(opts: TtsSynthesizeOptions): Promise<TtsSynthesizeResult> {
    const rawText = String(opts.text ?? "");
    if (rawText.length > TTS_MAX_TEXT_LENGTH * 2) {
      throw AppError.badRequest(
        `原始文本过长（超过 ${TTS_MAX_TEXT_LENGTH * 2} 字符）`,
        "VALIDATION_ERROR",
        { field: "text" },
      );
    }

    const cleanedText = prepareTextForSpeech(rawText);
    const chunks = splitSpeechChunks(cleanedText, TTS_CHUNK_MAX_LENGTH, TTS_MAX_TEXT_LENGTH);

    const cfg = this.getConfig();
    const format: TtsAudioFormat = opts.format ?? "mp3";
    const voice = opts.voice?.trim() || cfg.voice || DEFAULT_TTS_CONFIG.voice;
    const speechRate =
      typeof opts.speechRate === "number" && Number.isFinite(opts.speechRate)
        ? Math.round(clampNumber(opts.speechRate, 0.5, 2.0, cfg.speechRate) * 100) / 100
        : cfg.speechRate;

    const builtinReady = this.isBuiltinReady(cfg);
    const hookPath = resolveTtsHookPath();

    if (!builtinReady && !hookPath) {
      throw new AppError(
        503,
        "TTS_NOT_CONFIGURED",
        "语音合成尚未启用或未配置 API Key，请先在语音设置中完成配置",
      );
    }

    const cacheKey = builtinReady
      ? this.computeCacheKey({
          providerType: cfg.providerType,
          baseUrl: cfg.baseUrl,
          model: cfg.model,
          voice,
          speechRate,
          format,
          cleanedText,
        })
      : this.computeCacheKey({
          providerType: "hook",
          baseUrl: hookPath,
          model: "hook",
          voice,
          speechRate,
          format,
          cleanedText,
        });

    if (!opts.skipCache) {
      const hit = this.getFromCache(cacheKey);
      if (hit) {
        this.cacheHits += 1;
        return {
          audio: hit.audio,
          contentType: hit.contentType,
          format: hit.format,
          voice: hit.voice,
          cached: true,
          chunks: hit.chunks,
          provider: hit.provider,
        };
      }
      this.cacheMisses += 1;
    }

    let audio: Buffer;
    let provider: TtsProviderType | "hook";

    if (builtinReady) {
      provider = cfg.providerType;
      const results = new Array<Buffer>(chunks.length);
      let nextIdx = 0;
      let totalSize = 0;

      const synthesizeOne = async (chunk: string): Promise<Buffer> => {
        let lastErr: unknown;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (opts.signal?.aborted) {
            throw new AppError(502, "TTS_UPSTREAM_ERROR", "语音合成请求已取消");
          }
          try {
            return cfg.providerType === "dashscope"
              ? await this.synthesizeDashScopeChunk(cfg, {
                  text: chunk,
                  voice,
                  speechRate,
                  format,
                  signal: opts.signal,
                })
              : await this.synthesizeOpenAiChunk(cfg, {
                  text: chunk,
                  voice,
                  speechRate,
                  format,
                  signal: opts.signal,
                });
          } catch (err) {
            lastErr = err;
            if (opts.signal?.aborted || attempt >= 1) throw err;
            // Retry once on transient upstream 5xx / timeout errors
            const isRetryable =
              err instanceof AppError &&
              err.code === "TTS_UPSTREAM_ERROR" &&
              !/HTTP 4\d\d/.test(err.message);
            if (!isRetryable) throw err;
          }
        }
        throw lastErr;
      };

      const workerCount = Math.min(TTS_CONCURRENCY, chunks.length);
      const workers = Array.from({ length: workerCount }, async () => {
        while (true) {
          const idx = nextIdx++;
          if (idx >= chunks.length) return;
          const chunkAudio = await synthesizeOne(chunks[idx]!);
          totalSize += chunkAudio.length;
          if (totalSize > TTS_MAX_AUDIO_BYTES) {
            throw new AppError(502, "TTS_UPSTREAM_ERROR", "合成音频体积超过 25MB 安全上限");
          }
          results[idx] = chunkAudio;
        }
      });

      await Promise.all(workers);
      audio = concatAudioBuffers(results, format);
    } else {
      if (format !== "mp3") {
        throw new AppError(
          503,
          "TTS_NOT_CONFIGURED",
          "旧版 TTS Hook 仅支持 MP3 输出，请启用内置语音合成配置",
        );
      }
      provider = "hook";
      audio = await this.synthesizeViaLegacyHook(hookPath, cleanedText);
    }

    assertBufferWithinMediaSizeLimit(audio, "TTS 合成音频");
    if (audio.length === 0) {
      throw new AppError(502, "TTS_UPSTREAM_ERROR", "上游语音合成返回空音频数据");
    }

    const contentType = contentTypeForFormat(format);
    const entry: CacheEntry = {
      audio,
      contentType,
      format,
      voice,
      chunks: chunks.length,
      provider,
    };

    if (!opts.skipCache) {
      this.putIntoCache(cacheKey, entry);
    }

    return {
      audio,
      contentType,
      format,
      voice,
      cached: false,
      chunks: chunks.length,
      provider,
    };
  }

  private computeCacheKey(parts: {
    providerType: string;
    baseUrl: string;
    model: string;
    voice: string;
    speechRate: number;
    format: string;
    cleanedText: string;
  }): string {
    return crypto
      .createHash("sha256")
      .update(
        [
          parts.providerType,
          parts.baseUrl,
          parts.model,
          parts.voice,
          String(parts.speechRate),
          parts.format,
          parts.cleanedText,
        ].join("|"),
      )
      .digest("hex");
  }

  private getFromCache(key: string): CacheEntry | null {
    const found = this.cache.get(key);
    if (!found) return null;
    // Refresh recency (move to tail)
    this.cache.delete(key);
    this.cache.set(key, found);
    return found;
  }

  private putIntoCache(key: string, entry: CacheEntry): void {
    const size = entry.audio.length;
    if (size > TTS_LRU_MAX_BYTES) return;

    const existing = this.cache.get(key);
    if (existing) {
      this.cacheTotalBytes -= existing.audio.length;
      this.cache.delete(key);
    }

    while (
      this.cache.size >= TTS_LRU_MAX_ENTRIES ||
      this.cacheTotalBytes + size > TTS_LRU_MAX_BYTES
    ) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.cache.get(oldestKey);
      this.cache.delete(oldestKey);
      if (oldest) {
        this.cacheTotalBytes -= oldest.audio.length;
      }
    }

    this.cache.set(key, entry);
    this.cacheTotalBytes += size;
  }

  private createTimeoutSignal(
    timeoutSeconds: number,
    external?: AbortSignal,
    opts?: { slidingIdleMs?: number },
  ): {
    signal: AbortSignal;
    touch: () => void;
    cleanup: () => void;
  } {
    const controller = new AbortController();
    const totalMs = Math.max(5, timeoutSeconds) * 1000;
    const idleMs = opts?.slidingIdleMs ? Math.min(opts.slidingIdleMs, totalMs) : totalMs;
    const hardCapMs = opts?.slidingIdleMs ? Math.max(totalMs, 120_000) : totalMs;

    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const armIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        controller.abort(new Error(`TTS 上游响应空闲超时 (${Math.round(idleMs / 1000)}s)`));
      }, idleMs);
      if (typeof idleTimer.unref === "function") idleTimer.unref();
    };
    armIdle();

    const hardTimer = setTimeout(() => {
      controller.abort(new Error(`TTS 上游请求总时长超时 (${Math.round(hardCapMs / 1000)}s)`));
    }, hardCapMs);
    if (typeof hardTimer.unref === "function") hardTimer.unref();

    const onExternalAbort = () => {
      controller.abort(external?.reason ?? new Error("TTS 请求已取消"));
    };
    if (external) {
      if (external.aborted) {
        onExternalAbort();
      } else {
        external.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    return {
      signal: controller.signal,
      touch: () => {
        if (!controller.signal.aborted) {
          armIdle();
        }
      },
      cleanup: () => {
        if (idleTimer) clearTimeout(idleTimer);
        clearTimeout(hardTimer);
        if (external) {
          external.removeEventListener("abort", onExternalAbort);
        }
      },
    };
  }

  private async readResponseTextWithActivity(res: Response, touch: () => void): Promise<string> {
    if (!res.body || typeof res.body.getReader !== "function") {
      const txt = await res.text();
      touch();
      return txt;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let out = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          touch();
          out += decoder.decode(value, { stream: true });
        }
      }
      out += decoder.decode();
      return out;
    } finally {
      reader.releaseLock();
    }
  }

  private async synthesizeDashScopeChunk(
    cfg: TtsConfig,
    req: {
      text: string;
      voice: string;
      speechRate: number;
      format: TtsAudioFormat;
      signal?: AbortSignal;
    },
  ): Promise<Buffer> {
    return await this.upstreamSemaphore.run(async () => {
      const endpoint = resolveDashScopeTtsUrl(cfg.baseUrl);
      const { signal, touch, cleanup } = this.createTimeoutSignal(
        cfg.requestTimeoutSeconds,
        req.signal,
        { slidingIdleMs: TTS_IDLE_TIMEOUT_MS },
      );

      try {
        const res = await this.fetchImpl(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${cfg.apiKey}`,
            "Content-Type": "application/json",
            "X-DashScope-SSE": "enable",
          },
          body: JSON.stringify({
            model: cfg.model,
            input: {
              text: req.text,
              voice: req.voice,
              format: req.format,
              sample_rate: cfg.sampleRate,
              speech_rate: req.speechRate,
            },
          }),
          signal,
        });

        touch();

        if (!res.ok) {
          const errText = redactSensitiveText(await res.text().catch(() => ""), 280);
          throw new AppError(
            502,
            "TTS_UPSTREAM_ERROR",
            `DashScope 语音合成失败 (HTTP ${res.status})${errText ? `: ${errText}` : ""}`,
          );
        }

        const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
        if (contentType.startsWith("audio/") || contentType.includes("application/octet-stream")) {
          const audio = await responseToBufferWithMediaLimit(res, "DashScope TTS 音频");
          if (audio.length === 0) {
            throw new AppError(502, "TTS_UPSTREAM_ERROR", "DashScope 返回空音频流");
          }
          return audio;
        }

        const rawBody = await this.readResponseTextWithActivity(res, touch);
        if (contentType.includes("text/event-stream") || /^\s*(?:id:|event:|data:)/m.test(rawBody)) {
          return await this.parseDashScopeSse(rawBody, cfg.requestTimeoutSeconds, req.signal);
        }

        return await this.parseDashScopeJson(rawBody, cfg.requestTimeoutSeconds, req.signal);
      } catch (err) {
        if (err instanceof AppError) throw err;
        throw new AppError(
          502,
          "TTS_UPSTREAM_ERROR",
          `DashScope 语音合成上游异常: ${redactSensitiveText(String(err), 240)}`,
        );
      } finally {
        cleanup();
      }
    }, req.signal);
  }

  private async parseDashScopeSse(
    rawBody: string,
    timeoutSeconds: number,
    externalSignal?: AbortSignal,
  ): Promise<Buffer> {
    const audioChunks: Buffer[] = [];
    let totalBytes = 0;
    let fallbackUrl: string | null = null;

    const lines = rawBody.replace(/\r\n/g, "\n").split("\n");
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const payloadText = line.slice(5).trim();
      if (!payloadText || payloadText === "[DONE]") continue;

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(payloadText) as Record<string, unknown>;
      } catch {
        continue;
      }

      const errCode = parsed.code;
      const errMsg = typeof parsed.message === "string" ? parsed.message.trim() : "";
      const hasErrorCode =
        (typeof errCode === "string" && errCode.trim() !== "" && errCode.trim() !== "200" && errCode.trim() !== "0") ||
        (typeof errCode === "number" && errCode !== 200 && errCode !== 0);

      if (hasErrorCode) {
        throw new AppError(
          502,
          "TTS_UPSTREAM_ERROR",
          `DashScope SSE 错误 (${String(errCode)}): ${redactSensitiveText(errMsg || "未知上游错误", 240)}`,
        );
      }

      const output = parsed.output as Record<string, unknown> | undefined;
      const audio = output?.audio as Record<string, unknown> | undefined;
      if (typeof audio?.data === "string" && audio.data.length > 0) {
        const decoded = Buffer.from(audio.data, "base64");
        totalBytes += decoded.length;
        if (totalBytes > TTS_MAX_AUDIO_BYTES) {
          throw new AppError(502, "TTS_UPSTREAM_ERROR", "DashScope 音频流超过 25MB 安全上限");
        }
        audioChunks.push(decoded);
      }
      if (typeof audio?.url === "string" && audio.url.trim()) {
        fallbackUrl = audio.url.trim();
      }
    }

    if (audioChunks.length > 0) {
      return audioChunks.length === 1 ? audioChunks[0]! : Buffer.concat(audioChunks);
    }
    if (fallbackUrl) {
      return await this.fetchAudioUrlWithGuard(fallbackUrl, timeoutSeconds, externalSignal);
    }

    throw new AppError(502, "TTS_UPSTREAM_ERROR", "DashScope SSE 流未返回有效音频数据");
  }

  private async parseDashScopeJson(
    rawBody: string,
    timeoutSeconds: number,
    externalSignal?: AbortSignal,
  ): Promise<Buffer> {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      throw new AppError(502, "TTS_UPSTREAM_ERROR", "DashScope 返回非法的 JSON 响应");
    }

    const errCode = parsed.code;
    const errMsg = typeof parsed.message === "string" ? parsed.message.trim() : "";
    const hasErrorCode =
      (typeof errCode === "string" && errCode.trim() !== "" && errCode.trim() !== "200" && errCode.trim() !== "0") ||
      (typeof errCode === "number" && errCode !== 200 && errCode !== 0);

    if (hasErrorCode) {
      throw new AppError(
        502,
        "TTS_UPSTREAM_ERROR",
        `DashScope 语音合成报错 (${String(errCode)}): ${redactSensitiveText(errMsg || "未知上游错误", 240)}`,
      );
    }

    const output = parsed.output as Record<string, unknown> | undefined;
    const audio = output?.audio as Record<string, unknown> | undefined;

    if (typeof audio?.data === "string" && audio.data.length > 0) {
      const decoded = Buffer.from(audio.data, "base64");
      assertBufferWithinMediaSizeLimit(decoded, "DashScope 音频");
      if (decoded.length > 0) return decoded;
    }

    if (typeof audio?.url === "string" && audio.url.trim()) {
      return await this.fetchAudioUrlWithGuard(audio.url.trim(), timeoutSeconds, externalSignal);
    }

    throw new AppError(502, "TTS_UPSTREAM_ERROR", "DashScope 响应中缺少 output.audio 数据或链接");
  }

  private async fetchAudioUrlWithGuard(
    audioUrl: string,
    timeoutSeconds: number,
    externalSignal?: AbortSignal,
  ): Promise<Buffer> {
    let parsed: URL;
    try {
      parsed = new URL(audioUrl);
    } catch {
      throw new AppError(502, "TTS_UPSTREAM_ERROR", "DashScope 返回非法的音频下载地址");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new AppError(502, "TTS_UPSTREAM_ERROR", "DashScope 音频下载地址协议不受支持");
    }

    const { signal, cleanup } = this.createTimeoutSignal(timeoutSeconds, externalSignal);
    try {
      const res = await this.fetchImpl(audioUrl, { method: "GET", signal });
      if (!res.ok) {
        throw new AppError(502, "TTS_UPSTREAM_ERROR", `下载 DashScope 音频失败 (HTTP ${res.status})`);
      }
      const buf = await responseToBufferWithMediaLimit(res, "DashScope 音频下载");
      if (buf.length === 0) {
        throw new AppError(502, "TTS_UPSTREAM_ERROR", "下载的 DashScope 音频为空");
      }
      return buf;
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(
        502,
        "TTS_UPSTREAM_ERROR",
        `下载 DashScope 音频异常: ${redactSensitiveText(String(err), 200)}`,
      );
    } finally {
      cleanup();
    }
  }

  private async synthesizeOpenAiChunk(
    cfg: TtsConfig,
    req: {
      text: string;
      voice: string;
      speechRate: number;
      format: TtsAudioFormat;
      signal?: AbortSignal;
    },
  ): Promise<Buffer> {
    return await this.upstreamSemaphore.run(async () => {
      const endpoint = resolveOpenAiTtsUrl(cfg.baseUrl);
      const { signal, cleanup } = this.createTimeoutSignal(cfg.requestTimeoutSeconds, req.signal);

      try {
        const res = await this.fetchImpl(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${cfg.apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: cfg.model,
            input: req.text,
            voice: req.voice,
            response_format: req.format,
            speed: req.speechRate,
          }),
          signal,
        });

        if (!res.ok) {
          const errText = redactSensitiveText(await res.text().catch(() => ""), 280);
          throw new AppError(
            502,
            "TTS_UPSTREAM_ERROR",
            `OpenAI TTS 合成失败 (HTTP ${res.status})${errText ? `: ${errText}` : ""}`,
          );
        }

        const audio = await responseToBufferWithMediaLimit(res, "OpenAI TTS 音频");
        if (audio.length === 0) {
          throw new AppError(502, "TTS_UPSTREAM_ERROR", "OpenAI TTS 返回空音频流");
        }
        return audio;
      } catch (err) {
        if (err instanceof AppError) throw err;
        throw new AppError(
          502,
          "TTS_UPSTREAM_ERROR",
          `OpenAI TTS 上游异常: ${redactSensitiveText(String(err), 240)}`,
        );
      } finally {
        cleanup();
      }
    }, req.signal);
  }

  private async synthesizeViaLegacyHook(hookPath: string, text: string): Promise<Buffer> {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "hub-tts-hook-"));
    try {
      await fs.promises.chmod(tmpDir, 0o700).catch(() => {});
      const mp3Path = path.join(tmpDir, "out.mp3");
      await execFileText("/bin/bash", [hookPath, text, mp3Path], { timeout: 30_000 });
      const buf = await fs.promises.readFile(mp3Path);
      if (buf.length === 0) {
        throw new AppError(502, "TTS_UPSTREAM_ERROR", "TTS Hook 生成了空音频文件");
      }
      return buf;
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(
        502,
        "TTS_UPSTREAM_ERROR",
        `TTS Hook 执行失败: ${redactSensitiveText(String(err), 240)}`,
      );
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
