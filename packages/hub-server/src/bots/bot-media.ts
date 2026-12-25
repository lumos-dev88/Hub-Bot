/**
 * Hub-Bot — Secure Per-Bot Chat Image Storage & Validation (`bot-media.ts`)
 *
 * Persists uploaded chat images under `<HUB_DIR>/bots/<botId>/media/` with `0700`/`0600`
 * permissions, strict magic-byte sniffing (PNG / JPEG / WebP / GIF only, SVG explicitly
 * forbidden), 8 MB byte cap, and symlink-safe realpath containment checks.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AppError } from "../core/http.js";
import { createLogger } from "../core/logger.js";
import { assertRealPathInsideDir, formatMediaSize } from "../core/media-guard.js";
import type { BotMessageImage, PromptImageInput, SupportedImageMimeType } from "./types.js";

const mediaLogger = createLogger({ module: "bot-media" });

export const MAX_CHAT_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_IMAGES_PER_MESSAGE = 4;

export const DEFAULT_BOT_MEDIA_MAX_AGE_MS = 30 * 24 * 3600 * 1000;
export const DEFAULT_BOT_MEDIA_MAX_TOTAL_BYTES = 256 * 1024 * 1024;
export const DEFAULT_BOT_MEDIA_ORPHAN_TMP_MAX_AGE_MS = 60 * 60 * 1000;

const MEDIA_GC_THROTTLE_WINDOW_MS = 10 * 60 * 1000;
const MEDIA_GC_THROTTLE_SAVE_COUNT = 10;
const MEDIA_GC_THROTTLE_MAX_DIRS = 256;

interface MediaGcThrottleState {
  lastPruneAt: number;
  savesSincePrune: number;
}

const mediaGcThrottleMap = new Map<string, MediaGcThrottleState>();

export interface PruneBotMediaDirOptions {
  maxAgeMs?: number;
  maxTotalBytes?: number;
  orphanTmpMaxAgeMs?: number;
  nowMs?: number;
}

export interface PruneBotMediaDirResult {
  removedFiles: number;
  removedTmpFiles: number;
  freedBytes: number;
}

function isOrphanTempFileName(fileName: string): boolean {
  return fileName.includes(".tmp.") || fileName.endsWith(".tmp");
}

function maybeScheduleBotMediaPrune(mediaDir: string): void {
  const key = path.resolve(mediaDir);
  const now = Date.now();
  const existing = mediaGcThrottleMap.get(key);
  if (existing) {
    mediaGcThrottleMap.delete(key);
    existing.savesSincePrune += 1;
    const shouldPrune =
      now - existing.lastPruneAt >= MEDIA_GC_THROTTLE_WINDOW_MS ||
      existing.savesSincePrune >= MEDIA_GC_THROTTLE_SAVE_COUNT;
    if (shouldPrune) {
      existing.lastPruneAt = now;
      existing.savesSincePrune = 0;
      mediaGcThrottleMap.set(key, existing);
      void pruneBotMediaDir(mediaDir).catch(() => {});
    } else {
      mediaGcThrottleMap.set(key, existing);
    }
    return;
  }

  while (mediaGcThrottleMap.size >= MEDIA_GC_THROTTLE_MAX_DIRS) {
    const oldestKey = mediaGcThrottleMap.keys().next().value;
    if (oldestKey === undefined) break;
    mediaGcThrottleMap.delete(oldestKey);
  }
  mediaGcThrottleMap.set(key, { lastPruneAt: now, savesSincePrune: 0 });
  void pruneBotMediaDir(mediaDir).catch(() => {});
}

/**
 * Garbage-collect expired media files, oversize media backlog, and orphaned `.tmp` files
 * inside `mediaDir`. Pure read-only when `mediaDir` does not exist; never deletes symlinks,
 * subdirectories, or unrelated regular files.
 */
export async function pruneBotMediaDir(
  mediaDir: string,
  opts?: PruneBotMediaDirOptions,
): Promise<PruneBotMediaDirResult> {
  const maxAgeMs =
    typeof opts?.maxAgeMs === "number" && Number.isFinite(opts.maxAgeMs)
      ? Math.max(0, opts.maxAgeMs)
      : DEFAULT_BOT_MEDIA_MAX_AGE_MS;
  const maxTotalBytes =
    typeof opts?.maxTotalBytes === "number" && Number.isFinite(opts.maxTotalBytes)
      ? Math.max(0, opts.maxTotalBytes)
      : DEFAULT_BOT_MEDIA_MAX_TOTAL_BYTES;
  const orphanTmpMaxAgeMs =
    typeof opts?.orphanTmpMaxAgeMs === "number" && Number.isFinite(opts.orphanTmpMaxAgeMs)
      ? Math.max(0, opts.orphanTmpMaxAgeMs)
      : DEFAULT_BOT_MEDIA_ORPHAN_TMP_MAX_AGE_MS;
  const nowMs =
    typeof opts?.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();

  let entries: string[];
  try {
    entries = await fs.promises.readdir(mediaDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { removedFiles: 0, removedTmpFiles: 0, freedBytes: 0 };
    }
    throw err;
  }

  let removedFiles = 0;
  let removedTmpFiles = 0;
  let freedBytes = 0;
  let totalMediaBytes = 0;

  const remainingMedia: Array<{ name: string; fullPath: string; mtimeMs: number; size: number }> = [];

  for (const name of entries) {
    const fullPath = path.join(mediaDir, name);
    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(fullPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") continue;
      mediaLogger.warn("媒体 GC 读取文件元信息失败，已跳过", { fullPath, err });
      continue;
    }

    // Never touch symlinks, directories, or special files
    if (stat.isSymbolicLink() || stat.isDirectory() || !stat.isFile()) {
      continue;
    }

    const ageMs = nowMs - stat.mtimeMs;

    if (isOrphanTempFileName(name)) {
      if (ageMs > orphanTmpMaxAgeMs) {
        try {
          await fs.promises.unlink(fullPath);
          removedTmpFiles += 1;
          freedBytes += stat.size;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code !== "ENOENT") {
            mediaLogger.warn("媒体 GC 清理孤儿临时文件失败", { fullPath, err });
          }
        }
      }
      continue;
    }

    if (!isValidBotMediaFileName(name)) {
      continue;
    }

    if (ageMs > maxAgeMs) {
      try {
        await fs.promises.unlink(fullPath);
        removedFiles += 1;
        freedBytes += stat.size;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT") {
          mediaLogger.warn("媒体 GC 清理超期媒体文件失败", { fullPath, err });
        }
      }
      continue;
    }

    totalMediaBytes += stat.size;
    remainingMedia.push({ name, fullPath, mtimeMs: stat.mtimeMs, size: stat.size });
  }

  if (totalMediaBytes > maxTotalBytes) {
    remainingMedia.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
    for (const item of remainingMedia) {
      if (totalMediaBytes <= maxTotalBytes) break;
      try {
        await fs.promises.unlink(item.fullPath);
        removedFiles += 1;
        freedBytes += item.size;
        totalMediaBytes -= item.size;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT") {
          totalMediaBytes -= item.size;
        } else {
          mediaLogger.warn("媒体 GC 裁剪超额媒体文件失败", { fullPath: item.fullPath, err });
        }
      }
    }
  }

  if (removedFiles > 0 || removedTmpFiles > 0) {
    mediaLogger.info("已清理 Bot 媒体目录过期或超限文件", {
      mediaDir,
      removedFiles,
      removedTmpFiles,
      freedBytes,
    });
  }

  return { removedFiles, removedTmpFiles, freedBytes };
}

export const SUPPORTED_IMAGE_MIME_TYPES: readonly SupportedImageMimeType[] = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

export const SAFE_BOT_MEDIA_FILE_NAME_RE = /^[a-zA-Z0-9._-]+\.(png|jpg|jpeg|webp|gif)$/i;
const CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/g;

const MIME_TO_EXT: Record<SupportedImageMimeType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

/**
 * Strictly sniff PNG / JPEG / WebP / GIF from binary magic bytes.
 * Never trusts file extensions or client-declared MIME headers.
 */
export function detectImageMimeFromMagicBytes(buf: Uint8Array): SupportedImageMimeType | null {
  if (!buf || buf.byteLength < 3) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.byteLength >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }

  // GIF: GIF87a or GIF89a
  if (
    buf.byteLength >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return "image/gif";
  }

  // WebP: RIFF <4 bytes size> WEBP
  if (
    buf.byteLength >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return "image/webp";
  }

  return null;
}

export function isValidBotMediaFileName(fileName: string): boolean {
  if (!fileName || fileName.length > 128) return false;
  if (
    fileName.includes("/") ||
    fileName.includes("\\") ||
    fileName.includes("..") ||
    fileName.includes("\0") ||
    fileName.startsWith(".")
  ) {
    return false;
  }
  return SAFE_BOT_MEDIA_FILE_NAME_RE.test(fileName);
}

export function buildBotMediaUrl(botId: string, fileName: string): string {
  return `/api/bots/${encodeURIComponent(botId)}/media/${encodeURIComponent(fileName)}`;
}

export function sanitizeImageDisplayName(originalName?: string): string | undefined {
  if (typeof originalName !== "string") return undefined;
  const base = path.basename(originalName.replace(/\\/g, "/")).replace(CONTROL_CHAR_RE, "").trim();
  if (!base || base === "." || base === "..") return undefined;
  return base.slice(0, 120);
}

export function stripImageFilePaths(images: PromptImageInput[]): BotMessageImage[] {
  return images.map(({ id, fileName, mimeType, sizeBytes, name, url }) => ({
    id,
    fileName,
    mimeType,
    sizeBytes,
    ...(name ? { name } : {}),
    url,
  }));
}

export function parseImageDataUrl(dataUrl: string): { bytes: Uint8Array; declaredMime: string } {
  const trimmed = dataUrl.trim();
  if (!trimmed.startsWith("data:")) {
    throw AppError.badRequest("dataUrl 必须以 data:image/...;base64, 开头", "VALIDATION_ERROR", {
      field: "dataUrl",
    });
  }
  const commaIdx = trimmed.indexOf(",");
  if (commaIdx <= 5) {
    throw AppError.badRequest("dataUrl 格式无效", "VALIDATION_ERROR", { field: "dataUrl" });
  }
  const header = trimmed.slice(5, commaIdx).trim();
  const headerParts = header.split(";").map((p) => p.trim().toLowerCase()).filter(Boolean);
  const declaredMime = headerParts[0] ?? "";
  const isBase64 = headerParts.includes("base64");

  if (!declaredMime || !isBase64) {
    throw AppError.badRequest("dataUrl 必须使用 base64 编码的合法图片格式", "VALIDATION_ERROR", {
      field: "dataUrl",
    });
  }
  if (declaredMime.includes("svg")) {
    throw AppError.badRequest("出于安全考虑，不支持 SVG 图片（仅支持 PNG / JPEG / WebP / GIF）", "VALIDATION_ERROR", {
      field: "dataUrl",
    });
  }

  const rawPayload = trimmed.slice(commaIdx + 1).replace(/\s+/g, "");
  if (!rawPayload) {
    throw AppError.badRequest("图片内容不能为空", "VALIDATION_ERROR", { field: "dataUrl" });
  }
  // Pre-check upper bound before decoding to avoid unbounded memory allocation
  const maxBase64Chars = Math.ceil((MAX_CHAT_IMAGE_BYTES * 4) / 3) + 16;
  if (rawPayload.length > maxBase64Chars) {
    throw AppError.badRequest(`图片大小超过上限 ${formatMediaSize(MAX_CHAT_IMAGE_BYTES)}`, "VALIDATION_ERROR", {
      field: "dataUrl",
    });
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(rawPayload) || rawPayload.length % 4 === 1) {
    throw AppError.badRequest("dataUrl 中的 Base64 数据不合法", "VALIDATION_ERROR", {
      field: "dataUrl",
    });
  }

  const decoded = Buffer.from(rawPayload, "base64");
  if (decoded.byteLength === 0) {
    throw AppError.badRequest("图片内容不能为空", "VALIDATION_ERROR", { field: "dataUrl" });
  }
  return {
    bytes: new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength),
    declaredMime,
  };
}

export interface SaveBotUploadedImageInput {
  bytes: Uint8Array;
  originalName?: string;
  declaredMime?: string;
}

export async function saveBotUploadedImage(
  mediaDir: string,
  botId: string,
  input: SaveBotUploadedImageInput,
): Promise<BotMessageImage> {
  const declaredLower = input.declaredMime?.trim().toLowerCase() ?? "";
  if (declaredLower.includes("svg")) {
    throw AppError.badRequest("出于安全考虑，不支持 SVG 图片（仅支持 PNG / JPEG / WebP / GIF）", "VALIDATION_ERROR", {
      field: "file",
    });
  }

  if (!input.bytes || input.bytes.byteLength === 0) {
    throw AppError.badRequest("图片内容不能为空", "VALIDATION_ERROR", { field: "file" });
  }
  if (input.bytes.byteLength > MAX_CHAT_IMAGE_BYTES) {
    throw AppError.badRequest(
      `图片大小超过上限 ${formatMediaSize(MAX_CHAT_IMAGE_BYTES)}（当前 ${formatMediaSize(input.bytes.byteLength)}）`,
      "VALIDATION_ERROR",
      { field: "file" },
    );
  }

  const mimeType = detectImageMimeFromMagicBytes(input.bytes);
  if (!mimeType) {
    throw AppError.badRequest(
      "不支持的图片格式或文件魔数校验失败（仅支持 PNG / JPEG / WebP / GIF）",
      "VALIDATION_ERROR",
      { field: "file" },
    );
  }

  await fs.promises.mkdir(mediaDir, { recursive: true, mode: 0o700 });
  try {
    await fs.promises.chmod(mediaDir, 0o700);
  } catch {
    // best-effort on non-POSIX
  }

  const id = `img-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  const ext = MIME_TO_EXT[mimeType];
  const fileName = `${id}.${ext}`;
  const filePath = path.join(mediaDir, fileName);
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(3).toString("hex")}`;

  try {
    await fs.promises.writeFile(tmpPath, input.bytes, { mode: 0o600 });
    try {
      await fs.promises.chmod(tmpPath, 0o600);
    } catch {
      // best-effort on non-POSIX
    }
    await fs.promises.rename(tmpPath, filePath);
    await assertRealPathInsideDir(mediaDir, filePath);
  } catch (err) {
    await fs.promises.unlink(tmpPath).catch(() => {});
    await fs.promises.unlink(filePath).catch(() => {});
    if (err instanceof AppError) throw err;
    throw AppError.badRequest("图片落盘校验失败", "VALIDATION_ERROR", { field: "file" });
  }

  const name = sanitizeImageDisplayName(input.originalName);
  const record: BotMessageImage = {
    id,
    fileName,
    mimeType,
    sizeBytes: input.bytes.byteLength,
    ...(name ? { name } : {}),
    url: buildBotMediaUrl(botId, fileName),
  };

  mediaLogger.info("已保存 Bot 聊天图片", {
    botId,
    fileName,
    mimeType,
    sizeBytes: record.sizeBytes,
  });

  maybeScheduleBotMediaPrune(mediaDir);

  return record;
}

export interface ResolvedBotMediaFile {
  filePath: string;
  mimeType: SupportedImageMimeType;
  sizeBytes: number;
}

export async function resolveBotMediaFile(
  mediaDir: string,
  fileName: string,
): Promise<ResolvedBotMediaFile> {
  const trimmed = typeof fileName === "string" ? fileName.trim() : "";
  if (!isValidBotMediaFileName(trimmed)) {
    throw AppError.badRequest("非法的图片文件名", "VALIDATION_ERROR", { field: "fileName" });
  }

  const candidatePath = path.join(mediaDir, trimmed);

  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(candidatePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw AppError.notFound("MEDIA_NOT_FOUND", `图片不存在: ${trimmed}`);
    }
    throw AppError.badRequest("无法访问指定图片文件", "VALIDATION_ERROR", { field: "fileName" });
  }

  try {
    await assertRealPathInsideDir(mediaDir, candidatePath);
  } catch {
    throw AppError.badRequest("图片路径越界，已安全拦截", "VALIDATION_ERROR", { field: "fileName" });
  }

  if (!stat.isFile()) {
    throw AppError.notFound("MEDIA_NOT_FOUND", `图片不存在: ${trimmed}`);
  }
  if (stat.size <= 0) {
    throw AppError.badRequest("图片文件内容为空", "VALIDATION_ERROR", { field: "fileName" });
  }
  if (stat.size > MAX_CHAT_IMAGE_BYTES) {
    throw AppError.badRequest(
      `图片大小超过上限 ${formatMediaSize(MAX_CHAT_IMAGE_BYTES)}`,
      "VALIDATION_ERROR",
      { field: "fileName" },
    );
  }

  const headerBuf = new Uint8Array(Math.min(16, stat.size));
  const handle = await fs.promises.open(candidatePath, "r");
  try {
    await handle.read(headerBuf, 0, headerBuf.byteLength, 0);
  } finally {
    await handle.close();
  }

  const mimeType = detectImageMimeFromMagicBytes(headerBuf);
  if (!mimeType) {
    throw AppError.badRequest("图片文件内容不合法（仅支持 PNG / JPEG / WebP / GIF）", "VALIDATION_ERROR", {
      field: "fileName",
    });
  }

  const realFilePath = await fs.promises.realpath(candidatePath);
  return {
    filePath: realFilePath,
    mimeType,
    sizeBytes: stat.size,
  };
}
