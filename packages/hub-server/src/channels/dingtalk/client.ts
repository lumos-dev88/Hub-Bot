/**
 * Hub-Bot — DingTalk Open Platform HTTP & Media Client
 *
 * Encapsulates:
 *   - OAuth2 accessToken acquisition + in-memory cache (5-minute early refresh)
 *   - Stream gateway ticket acquisition (`/v1.0/gateway/connections/open`)
 *   - Inbound robot message file download (`/v1.0/robot/messageFiles/download` + media limit guard)
 *   - SessionWebhook markdown replies
 *   - Proactive OpenAPI group & 1:1 messages (`groupMessages/send`, `oToMessages/batchSend`)
 *   - Outbound OAPI media upload (`oapi.dingtalk.com/media/upload`)
 */

import fs from "node:fs";
import path from "node:path";
import type { DingTalkBotCredentials } from "../../bots/types.js";
import {
  assertFileWithinMediaSizeLimit,
  assertRealPathInsideDir,
  sanitizeMediaFileName,
  writeResponseToFileWithMediaLimit,
} from "../../core/media-guard.js";
import { isNetworkError, SEND_RETRY_DELAY_MS } from "../contract.js";
import type { DingTalkGatewayTicket, DingTalkSendTarget } from "./types.js";

export const DINGTALK_API_BASE = "https://api.dingtalk.com";
export const DINGTALK_OAPI_BASE = "https://oapi.dingtalk.com";
export const DINGTALK_BOT_MESSAGE_TOPIC = "/v1.0/im/bot/messages/get";
export const DINGTALK_STREAM_UA = "hub-bot/0.3.0";

const TOKEN_REFRESH_AHEAD_MS = 5 * 60 * 1000;
const HTTP_TIMEOUT_MS = 15_000;
const MEDIA_TIMEOUT_MS = 60_000;

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".json": "application/json",
  ".zip": "application/zip",
  ".mp4": "video/mp4",
  ".mp3": "audio/mpeg",
  ".amr": "audio/amr",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
};

function inferExtFromContentType(contentType: string | null, fallbackExt: string): string {
  const normalized = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  switch (normalized) {
    case "image/png":
      return ".png";
    case "image/jpeg":
    case "image/jpg":
      return ".jpg";
    case "image/gif":
      return ".gif";
    case "image/webp":
      return ".webp";
    case "image/bmp":
      return ".bmp";
    case "audio/amr":
      return ".amr";
    case "audio/mpeg":
      return ".mp3";
    case "audio/ogg":
      return ".ogg";
    case "audio/wav":
    case "audio/x-wav":
      return ".wav";
    case "video/mp4":
      return ".mp4";
    case "application/pdf":
      return ".pdf";
    default:
      return fallbackExt;
  }
}

export function isImageFilePath(filePath: string): boolean {
  return IMAGE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

export function extractMarkdownTitle(text: string, fallback = "回复"): string {
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.replace(/^[#>*\-\s`]+/, "").trim())
    .find(Boolean);
  if (!firstLine) return fallback;
  return firstLine.slice(0, 32);
}

export function buildStreamWebSocketUrl(ticketInfo: DingTalkGatewayTicket): string {
  const sep = ticketInfo.endpoint.includes("?") ? "&" : "?";
  return `${ticketInfo.endpoint}${sep}ticket=${encodeURIComponent(ticketInfo.ticket)}`;
}

export interface DingTalkApiClientOptions {
  credentials: DingTalkBotCredentials;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sendRetryDelayMs?: number;
}

export class DingTalkApiClient {
  private readonly creds: DingTalkBotCredentials;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly sendRetryDelayMs: number;

  private cachedToken: { accessToken: string; expiresAt: number } | null = null;
  private inflightToken: Promise<string> | null = null;

  constructor(options: DingTalkApiClientOptions) {
    this.creds = options.credentials;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    this.sendRetryDelayMs = options.sendRetryDelayMs ?? SEND_RETRY_DELAY_MS;
  }

  get robotCode(): string {
    return this.creds.robotCode?.trim() || this.creds.clientId;
  }

  matchesCredentials(creds: DingTalkBotCredentials): boolean {
    return (
      this.creds.clientId === creds.clientId &&
      this.creds.clientSecret === creds.clientSecret &&
      (this.creds.robotCode ?? "") === (creds.robotCode ?? "")
    );
  }

  /**
   * Obtain OAuth2 accessToken with in-memory caching (refreshes 5 minutes before expiry).
   */
  async getAccessToken(forceRefresh = false): Promise<string> {
    const now = this.now();
    if (!forceRefresh && this.cachedToken && now < this.cachedToken.expiresAt) {
      return this.cachedToken.accessToken;
    }
    if (!forceRefresh && this.inflightToken) {
      return this.inflightToken;
    }

    const promise = this.fetchAccessToken();
    this.inflightToken = promise;
    try {
      return await promise;
    } finally {
      if (this.inflightToken === promise) {
        this.inflightToken = null;
      }
    }
  }

  private async fetchAccessToken(): Promise<string> {
    const res = await this.fetchImpl(`${DINGTALK_API_BASE}/v1.0/oauth2/accessToken`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        appKey: this.creds.clientId,
        appSecret: this.creds.clientSecret,
      }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`获取钉钉 accessToken 失败: HTTP ${res.status} ${body}`.trim());
    }

    const data = (await res.json()) as {
      accessToken?: string;
      expireIn?: number;
      code?: string;
      message?: string;
    };
    if (!data.accessToken) {
      throw new Error(`钉钉未返回有效 accessToken: ${data.code ?? ""} ${data.message ?? ""}`.trim());
    }

    const expireInSec = typeof data.expireIn === "number" && data.expireIn > 0 ? data.expireIn : 7200;
    const ttlMs = Math.max(expireInSec * 1000 - TOKEN_REFRESH_AHEAD_MS, 0);
    this.cachedToken = {
      accessToken: data.accessToken,
      expiresAt: this.now() + ttlMs,
    };
    return data.accessToken;
  }

  /**
   * Register a Stream connection ticket with DingTalk Gateway.
   */
  async openStreamConnection(signal?: AbortSignal): Promise<DingTalkGatewayTicket> {
    if (signal?.aborted) {
      const reason = signal.reason;
      if (reason instanceof Error) throw reason;
      const err = new Error(typeof reason === "string" && reason ? reason : "The operation was aborted");
      err.name = "AbortError";
      throw err;
    }
    const timeoutSignal = AbortSignal.timeout(HTTP_TIMEOUT_MS);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const res = await this.fetchImpl(`${DINGTALK_API_BASE}/v1.0/gateway/connections/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        clientId: this.creds.clientId,
        clientSecret: this.creds.clientSecret,
        subscriptions: [{ type: "CALLBACK", topic: DINGTALK_BOT_MESSAGE_TOPIC }],
        ua: DINGTALK_STREAM_UA,
      }),
      signal: combinedSignal,
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`注册钉钉 Stream 连接失败: HTTP ${res.status} ${body}`.trim());
    }

    const data = (await res.json()) as {
      endpoint?: string;
      ticket?: string;
      code?: string;
      message?: string;
    };
    if (!data.endpoint || !data.ticket) {
      throw new Error(
        `钉钉 Stream 网关未返回有效 endpoint/ticket: ${data.code ?? ""} ${data.message ?? ""}`.trim(),
      );
    }

    return { endpoint: data.endpoint, ticket: data.ticket };
  }

  /**
   * Resolve a robot inbound `downloadCode` to a temporary download URL and stream it
   * safely into `mediaDir` with size and realpath containment guards.
   */
  async downloadMessageFile(opts: {
    downloadCode: string;
    mediaDir: string;
    kind: "picture" | "audio" | "video" | "file";
    fileName?: string;
  }): Promise<string> {
    const token = await this.getAccessToken();
    const metaRes = await this.fetchImpl(`${DINGTALK_API_BASE}/v1.0/robot/messageFiles/download`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-acs-dingtalk-access-token": token,
      },
      body: JSON.stringify({
        downloadCode: opts.downloadCode,
        robotCode: this.robotCode,
      }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });

    if (!metaRes.ok) {
      const body = await metaRes.text().catch(() => "");
      throw new Error(`获取钉钉媒体下载链接失败: HTTP ${metaRes.status} ${body}`.trim());
    }

    const meta = (await metaRes.json()) as { downloadUrl?: string; code?: string; message?: string };
    if (!meta.downloadUrl) {
      throw new Error(`钉钉未返回媒体 downloadUrl: ${meta.code ?? ""} ${meta.message ?? ""}`.trim());
    }

    const fileRes = await this.fetchImpl(meta.downloadUrl, {
      method: "GET",
      signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS),
    });
    if (!fileRes.ok) {
      throw new Error(`下载钉钉媒体文件失败: HTTP ${fileRes.status}`);
    }

    await fs.promises.mkdir(opts.mediaDir, { recursive: true, mode: 0o700 });

    const defaultExtByKind: Record<typeof opts.kind, string> = {
      picture: ".jpg",
      audio: ".amr",
      video: ".mp4",
      file: ".bin",
    };
    const rawSuggested = opts.fileName?.trim();
    const baseName =
      rawSuggested && path.extname(rawSuggested)
        ? rawSuggested
        : `${rawSuggested || opts.kind}${inferExtFromContentType(
            fileRes.headers.get("content-type"),
            defaultExtByKind[opts.kind],
          )}`;

    const safeFileName = sanitizeMediaFileName(baseName, this.now());
    const targetPath = path.join(opts.mediaDir, safeFileName);

    await writeResponseToFileWithMediaLimit(fileRes, targetPath, `钉钉${opts.kind}媒体`);
    try {
      await assertRealPathInsideDir(opts.mediaDir, targetPath);
    } catch (err) {
      await fs.promises.unlink(targetPath).catch(() => {});
      throw err;
    }

    return targetPath;
  }

  /**
   * Reply directly via an active `sessionWebhook`.
   */
  async replyViaSessionWebhook(
    sessionWebhook: string,
    replyText: string,
    title = "回复",
  ): Promise<void> {
    await this.withTransientRetry(async () => {
      const res = await this.fetchImpl(sessionWebhook, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          msgtype: "markdown",
          markdown: {
            title,
            text: replyText,
          },
        }),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });

      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`钉钉 sessionWebhook 发送失败: HTTP ${res.status} ${body}`.trim());
      }

      const textBody = await res.text().catch(() => "");
      if (textBody) {
        try {
          const parsed = JSON.parse(textBody) as { errcode?: number; errmsg?: string };
          if (typeof parsed.errcode === "number" && parsed.errcode !== 0) {
            throw new Error(
              `钉钉 sessionWebhook 返回错误: errcode=${parsed.errcode} errmsg=${parsed.errmsg ?? ""}`.trim(),
            );
          }
        } catch (err) {
          if (err instanceof Error && err.message.startsWith("钉钉 sessionWebhook")) {
            throw err;
          }
        }
      }
    });
  }

  /**
   * Proactively send a robot message to a group (`openConversationId`) or 1:1 user (`staffId`).
   */
  async sendProactiveMessage(
    target: DingTalkSendTarget,
    msgKey: "sampleMarkdown" | "sampleImageMsg" | "sampleFile" | "sampleAudio",
    msgParam: Record<string, unknown>,
  ): Promise<void> {
    await this.withTransientRetry(async () => {
      const token = await this.getAccessToken();
      const url =
        target.kind === "group"
          ? `${DINGTALK_API_BASE}/v1.0/robot/groupMessages/send`
          : `${DINGTALK_API_BASE}/v1.0/robot/oToMessages/batchSend`;

      const payload =
        target.kind === "group"
          ? {
              robotCode: this.robotCode,
              openConversationId: target.openConversationId,
              msgKey,
              msgParam: JSON.stringify(msgParam),
            }
          : {
              robotCode: this.robotCode,
              userIds: [target.userId],
              msgKey,
              msgParam: JSON.stringify(msgParam),
            };

      const res = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-acs-dingtalk-access-token": token,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });

      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`钉钉主动消息发送失败 (${msgKey}): HTTP ${res.status} ${body}`.trim());
      }
    });
  }

  async sendProactiveMarkdown(
    target: DingTalkSendTarget,
    text: string,
    title = extractMarkdownTitle(text),
  ): Promise<void> {
    await this.sendProactiveMessage(target, "sampleMarkdown", { title, text });
  }

  /**
   * Upload a local media file to DingTalk OAPI (`/media/upload`) and return `media_id`.
   */
  async uploadMedia(filePath: string, type: "image" | "file" | "voice"): Promise<string> {
    const fileName = path.basename(filePath);
    await assertFileWithinMediaSizeLimit(filePath, fileName);

    const fileBuffer = await fs.promises.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const mimeType =
      MIME_BY_EXT[ext] ??
      (type === "image" ? "image/png" : type === "voice" ? "audio/amr" : "application/octet-stream");

    return this.withTransientRetry(async () => {
      const token = await this.getAccessToken();
      const form = new FormData();
      form.append("media", new Blob([fileBuffer], { type: mimeType }), fileName);

      const url = `${DINGTALK_OAPI_BASE}/media/upload?access_token=${encodeURIComponent(
        token,
      )}&type=${encodeURIComponent(type)}`;

      const res = await this.fetchImpl(url, {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS),
      });

      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`上传钉钉媒体失败: HTTP ${res.status} ${body}`.trim());
      }

      const data = (await res.json()) as {
        errcode?: number;
        errmsg?: string;
        media_id?: string;
      };

      if (typeof data.errcode === "number" && data.errcode !== 0) {
        throw new Error(`上传钉钉媒体失败: errcode=${data.errcode} errmsg=${data.errmsg ?? ""}`.trim());
      }
      if (!data.media_id) {
        throw new Error("上传钉钉媒体失败: 响应缺少 media_id");
      }

      return data.media_id;
    });
  }

  private async withTransientRetry<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (!isNetworkError(err)) throw err;
      if (this.sendRetryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.sendRetryDelayMs));
      }
      return fn();
    }
  }
}
