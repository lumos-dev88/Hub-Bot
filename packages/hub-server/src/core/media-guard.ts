/**
 * Hub-Bot — Unified Media Security & File Containment Guard
 *
 * Consolidates filename sanitization, symlink-safe realpath containment checks,
 * inbound/outbound media byte-size limits, and outbound local file allowlist checks.
 */

import fs from "node:fs";
import path from "node:path";

export const DEFAULT_MEDIA_MAX_BYTES = 50 * 1024 * 1024;
const CONTROL_OR_SEPARATOR_RE = /[\x00-\x1F\x7F/\\]/g;

export class MediaSizeLimitError extends Error {
  constructor(
    readonly label: string,
    readonly actualBytes: number,
    readonly maxBytes = DEFAULT_MEDIA_MAX_BYTES,
  ) {
    super(`${label} 超过媒体大小上限 ${formatMediaSize(maxBytes)}（当前 ${formatMediaSize(actualBytes)}）`);
    this.name = "MediaSizeLimitError";
  }
}

export function formatMediaSize(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    const mb = bytes / (1024 * 1024);
    return `${Number.isInteger(mb) ? mb : mb.toFixed(1)}MB`;
  }
  if (bytes >= 1024) return `${Math.ceil(bytes / 1024)}KB`;
  return `${bytes}B`;
}

export function sanitizeMediaFileName(input: string | undefined, now = Date.now()): string {
  const rawBase = path.basename(input?.trim() || "file");
  const cleaned = rawBase
    .replace(CONTROL_OR_SEPARATOR_RE, "_")
    .replace(/^\.+$/, "file")
    .trim();
  return `${now}-${cleaned || "file"}`;
}

export async function assertRealPathInsideDir(parentDir: string, filePath: string): Promise<void> {
  const [realParent, realFile] = await Promise.all([
    fs.promises.realpath(parentDir),
    fs.promises.realpath(filePath),
  ]);
  const relative = path.relative(realParent, realFile);
  if (relative.startsWith("..") || path.isAbsolute(relative) || relative === "") {
    throw new Error(`media file escaped ${parentDir}: ${filePath}`);
  }
}

function contentLengthBytes(headers: Headers): number | null {
  const raw = headers.get("content-length");
  if (!raw) return null;
  const bytes = Number(raw);
  if (!Number.isFinite(bytes) || bytes < 0) return null;
  return bytes;
}

export function assertContentLengthWithinMediaLimit(
  headers: Headers,
  label: string,
  maxBytes = DEFAULT_MEDIA_MAX_BYTES,
): void {
  const bytes = contentLengthBytes(headers);
  if (bytes !== null && bytes > maxBytes) {
    throw new MediaSizeLimitError(label, bytes, maxBytes);
  }
}

export function assertBufferWithinMediaSizeLimit(
  buffer: Buffer | Uint8Array,
  label: string,
  maxBytes = DEFAULT_MEDIA_MAX_BYTES,
): void {
  if (buffer.byteLength > maxBytes) {
    throw new MediaSizeLimitError(label, buffer.byteLength, maxBytes);
  }
}

export async function assertFileWithinMediaSizeLimit(
  filePath: string,
  label: string,
  maxBytes = DEFAULT_MEDIA_MAX_BYTES,
): Promise<void> {
  const stat = await fs.promises.stat(filePath);
  if (stat.size > maxBytes) {
    throw new MediaSizeLimitError(label, stat.size, maxBytes);
  }
}

export async function responseToBufferWithMediaLimit(
  response: Response,
  label: string,
  maxBytes = DEFAULT_MEDIA_MAX_BYTES,
): Promise<Buffer> {
  assertContentLengthWithinMediaLimit(response.headers, label, maxBytes);

  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    assertBufferWithinMediaSizeLimit(buffer, label, maxBytes);
    return buffer;
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* already closed */ }
      throw new MediaSizeLimitError(label, total, maxBytes);
    }
    chunks.push(Buffer.from(value));
  }

  return Buffer.concat(chunks, total);
}

export async function writeResponseToFileWithMediaLimit(
  response: Response,
  filePath: string,
  label: string,
  maxBytes = DEFAULT_MEDIA_MAX_BYTES,
): Promise<number> {
  assertContentLengthWithinMediaLimit(response.headers, label, maxBytes);

  let completed = false;
  const handle = await fs.promises.open(filePath, "w", 0o600);
  try {
    if (!response.body) {
      const buffer = Buffer.from(await response.arrayBuffer());
      assertBufferWithinMediaSizeLimit(buffer, label, maxBytes);
      await handle.write(buffer);
      completed = true;
      return buffer.byteLength;
    }

    const reader = response.body.getReader();
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* already closed */ }
        throw new MediaSizeLimitError(label, total, maxBytes);
      }
      await handle.write(value);
    }
    completed = true;
    return total;
  } finally {
    await handle.close();
    if (!completed) {
      await fs.promises.unlink(filePath).catch(() => {});
    }
  }
}

export function validateOutboundLocalFilePath(
  filePath: string,
  hubDir: string,
  botMediaDir: string,
): { ok: true; realPath: string } | { ok: false; error: string } {
  const allowedRoots = [
    path.join(hubDir, "sendable"),
    path.join(hubDir, "devtailor", "images"),
    botMediaDir,
  ];
  for (const root of allowedRoots) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  }
  let realPath: string;
  try {
    realPath = fs.realpathSync(filePath);
  } catch (err) {
    return { ok: false, error: `文件不存在或无法访问: ${String(err)}` };
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(realPath);
  } catch (err) {
    return { ok: false, error: `无法读取文件信息: ${String(err)}` };
  }
  if (!stat.isFile()) {
    return { ok: false, error: "path 必须指向具体文件，不能是目录" };
  }
  const allowed = allowedRoots.some((root) => {
    try {
      const realRoot = fs.realpathSync(root);
      return realPath.startsWith(realRoot + path.sep);
    } catch {
      return false;
    }
  });
  if (!allowed) {
    return {
      ok: false,
      error: `安全拦截：本地文件必须位于 ${path.join(hubDir, "sendable")}/、${path.join(hubDir, "devtailor", "images")}/ 或 ${botMediaDir}/ 目录下（http/https URL 除外）`,
    };
  }
  return { ok: true, realPath };
}
