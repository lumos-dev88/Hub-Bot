/**
 * Hub-Bot — Per-Bot Feishu Inbound Media & Rich Content Helpers
 *
 * Stateless functions scoped strictly to the caller-provided `mediaDir` and `client`.
 */

import fs from "node:fs";
import path from "node:path";
import {
  assertFileWithinMediaSizeLimit,
  assertRealPathInsideDir,
  sanitizeMediaFileName,
} from "../../core/media-guard.js";
import type { FeishuImClient } from "./types.js";

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

export function isFeishuImageFile(filePath: string): boolean {
  return IMAGE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

export interface DownloadFeishuMediaParams {
  client: FeishuImClient;
  mediaDir: string;
  messageId: string;
  type: "image" | "file";
  fileKey: string;
  fileName?: string;
  maxBytes?: number;
  log: (msg: string) => void;
  logError: (msg: string) => void;
}

export async function downloadFeishuMedia(params: DownloadFeishuMediaParams): Promise<string | null> {
  const { client, mediaDir, messageId, type, fileKey, fileName, maxBytes, log, logError } = params;
  if (!fileKey || !messageId) return null;

  let fullPath = "";
  try {
    await fs.promises.mkdir(mediaDir, { recursive: true });
    const defaultName = `${fileKey}.${type === "image" ? "png" : "dat"}`;
    const outputName = sanitizeMediaFileName(fileName?.trim() || defaultName);
    fullPath = path.join(mediaDir, outputName);

    const resp = await client.im.v1.messageResource.get({
      params: { type },
      path: { message_id: messageId, file_key: fileKey },
    });
    await resp.writeFile(fullPath);

    await assertRealPathInsideDir(mediaDir, fullPath);
    await assertFileWithinMediaSizeLimit(fullPath, `Feishu 媒体 ${outputName}`, maxBytes);
    log(`📎 下载媒体: ${outputName}`);
    return fullPath;
  } catch (err) {
    if (fullPath) {
      await fs.promises.unlink(fullPath).catch(() => {});
    }
    logError(`媒体下载失败: ${String(err)}`);
    return null;
  }
}

export function parseFeishuContentJson(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

interface FeishuPostBody {
  title?: string;
  content?: unknown[];
}

function extractPostBody(parsed: Record<string, unknown>): FeishuPostBody | null {
  if (Array.isArray(parsed.content)) {
    return {
      title: typeof parsed.title === "string" ? parsed.title : undefined,
      content: parsed.content,
    };
  }

  // Unwrap optional `{ post: { zh_cn: ... } }` or `{ zh_cn: { title, content } }`
  const root =
    parsed.post && typeof parsed.post === "object" && !Array.isArray(parsed.post)
      ? (parsed.post as Record<string, unknown>)
      : parsed;

  const preferredLocales = ["zh_cn", "en_us", "ja_jp"];
  for (const locale of preferredLocales) {
    const candidate = root[locale];
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      const obj = candidate as Record<string, unknown>;
      if (Array.isArray(obj.content)) {
        return {
          title: typeof obj.title === "string" ? obj.title : undefined,
          content: obj.content,
        };
      }
    }
  }

  for (const value of Object.values(root)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const obj = value as Record<string, unknown>;
      if (Array.isArray(obj.content)) {
        return {
          title: typeof obj.title === "string" ? obj.title : undefined,
          content: obj.content,
        };
      }
    }
  }

  return null;
}

export interface ParseFeishuInboundParams {
  msgType: string;
  rawContent: string;
  messageId: string;
  client: FeishuImClient;
  mediaDir: string;
  resolveAsr?: (audioPath: string) => Promise<string | null>;
  log: (msg: string) => void;
  logError: (msg: string) => void;
}

async function parseFeishuPostContent(
  parsed: Record<string, unknown>,
  params: ParseFeishuInboundParams,
): Promise<string> {
  const post = extractPostBody(parsed);
  if (!post) return "";

  const lines: string[] = [];
  const title = post.title?.trim();
  if (title) {
    lines.push(title);
  }

  const paragraphs = Array.isArray(post.content) ? post.content : [];
  for (const paragraph of paragraphs) {
    if (!Array.isArray(paragraph)) continue;
    let inlineBuf = "";
    const flushInline = () => {
      const trimmed = inlineBuf.trim();
      if (trimmed) {
        lines.push(trimmed);
      }
      inlineBuf = "";
    };

    for (const rawNode of paragraph) {
      if (!rawNode || typeof rawNode !== "object") continue;
      const node = rawNode as Record<string, unknown>;
      const tag = String(node.tag ?? "");

      if (tag === "text" || tag === "md") {
        inlineBuf += String(node.text ?? "");
      } else if (tag === "a") {
        const text = String(node.text ?? "").trim();
        const href = String(node.href ?? "").trim();
        if (text && href && text !== href) {
          inlineBuf += `${text} (${href})`;
        } else {
          inlineBuf += text || href;
        }
      } else if (tag === "at") {
        const name = String(node.user_name ?? node.user_id ?? "").trim();
        if (name) {
          inlineBuf += `@${name}`;
        }
      } else if (tag === "code_block" || tag === "pre") {
        flushInline();
        const lang = String(node.language ?? "").trim();
        const code = String(node.text ?? "");
        lines.push(`\`\`\`${lang}\n${code}\n\`\`\``);
      } else if (tag === "img") {
        flushInline();
        const imageKey = String(node.image_key ?? "").trim();
        if (imageKey) {
          const filePath = params.messageId
            ? await downloadFeishuMedia({
                client: params.client,
                mediaDir: params.mediaDir,
                messageId: params.messageId,
                type: "image",
                fileKey: imageKey,
                fileName: `${imageKey}.png`,
                log: params.log,
                logError: params.logError,
              })
            : null;
          lines.push(filePath ? `[图片] ${filePath}` : `[图片: ${imageKey}]`);
        }
      } else if (tag === "media") {
        flushInline();
        const fileKey = String(node.file_key ?? "").trim();
        if (fileKey) {
          const filePath = params.messageId
            ? await downloadFeishuMedia({
                client: params.client,
                mediaDir: params.mediaDir,
                messageId: params.messageId,
                type: "file",
                fileKey,
                fileName: `${fileKey}.mp4`,
                log: params.log,
                logError: params.logError,
              })
            : null;
          lines.push(filePath ? `[媒体] ${filePath}` : `[媒体: ${fileKey}]`);
        }
      } else if (typeof node.text === "string") {
        inlineBuf += node.text;
      }
    }

    flushInline();
  }

  return lines.join("\n").trim();
}

export async function parseFeishuInboundContent(params: ParseFeishuInboundParams): Promise<string> {
  const { msgType, rawContent, messageId, client, mediaDir, resolveAsr, log, logError } = params;
  const parsed = parseFeishuContentJson(rawContent);

  if (msgType === "text") {
    return typeof parsed.text === "string" ? parsed.text : "";
  }

  if (msgType === "post") {
    return parseFeishuPostContent(parsed, params);
  }

  if (msgType === "image") {
    const imageKey = String(parsed.image_key ?? "").trim();
    if (!imageKey) return "";
    const filePath = messageId
      ? await downloadFeishuMedia({
          client,
          mediaDir,
          messageId,
          type: "image",
          fileKey: imageKey,
          fileName: `${imageKey}.png`,
          log,
          logError,
        })
      : null;
    return filePath ? `[图片] ${filePath}` : `[图片: ${imageKey}]`;
  }

  if (msgType === "file") {
    const fileKey = String(parsed.file_key ?? "").trim();
    const fileName = String(parsed.file_name ?? "").trim();
    if (!fileKey) return fileName ? `[文件: ${fileName}]` : "";
    const filePath = messageId
      ? await downloadFeishuMedia({
          client,
          mediaDir,
          messageId,
          type: "file",
          fileKey,
          fileName: fileName || `${fileKey}.dat`,
          log,
          logError,
        })
      : null;
    return filePath ? `[文件] ${filePath}` : `[文件: ${fileName || fileKey}]`;
  }

  if (msgType === "media") {
    const fileKey = String(parsed.file_key ?? "").trim();
    const fileName = String(parsed.file_name ?? "").trim();
    if (!fileKey) return fileName ? `[媒体: ${fileName}]` : "";
    const filePath = messageId
      ? await downloadFeishuMedia({
          client,
          mediaDir,
          messageId,
          type: "file",
          fileKey,
          fileName: fileName || `${fileKey}.mp4`,
          log,
          logError,
        })
      : null;
    return filePath ? `[媒体] ${filePath}` : `[媒体: ${fileName || fileKey}]`;
  }

  if (msgType === "audio") {
    const fileKey = String(parsed.file_key ?? "").trim();
    if (!fileKey || !messageId) return "[语音]";
    const filePath = await downloadFeishuMedia({
      client,
      mediaDir,
      messageId,
      type: "file",
      fileKey,
      fileName: `${fileKey}.opus`,
      log,
      logError,
    });
    if (!filePath) return "[语音]";
    if (resolveAsr) {
      try {
        const transcript = await resolveAsr(filePath);
        if (transcript && transcript.trim()) {
          return `[语音] ${transcript.trim()}`;
        }
      } catch (err) {
        logError(`ASR 转写失败: ${String(err)}`);
      }
    }
    return `[语音] ${filePath}`;
  }

  return typeof parsed.text === "string" ? parsed.text : "";
}
