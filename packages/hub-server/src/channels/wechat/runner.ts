/**
 * Forge Hub — Per-Bot Dedicated WeChat Channel Runner & QR Login
 *
 * Unlike the legacy global singleton channels/wechat.ts, each Bot owns its own:
 *   - QR login session (`get_bot_qrcode` / `get_qrcode_status`)
 *   - Independent credentials under bots/<botId>/channels/wechat/account.json
 *   - Independent allowlist & sync_buf
 *   - Independent long-poll loop (`getUpdates` → Bot Agent → `sendText`)
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  BotChannelRunner,
  ChannelInboundCallback,
  ChannelRunnerStatus,
  ChannelVoiceSendOptions,
  ChannelVoiceSendResult,
} from "../contract.js";
import { getUpdates, sendText } from "./ilink.js";
import { downloadMediaItem, uploadAndSendMedia, type DownloadedMedia } from "./media.js";
import { MSG_TYPE_USER, type MessageItem, type WeixinMessage } from "./types.js";
import { stripMarkdown } from "./text-utils.js";
import { AppError } from "../../core/http.js";
import type { BotStore } from "../../bots/store.js";
import type { WechatBotAccount } from "../../bots/types.js";
import type { TtsService } from "../../services/tts.js";

const DEFAULT_ILINK_BASE = "https://ilinkai.weixin.qq.com";
const DEDUP_CAPACITY = 300;
const QR_SESSION_TTL_MS = 8 * 60 * 1000;

export interface WechatQrSession {
  qrSessionId: string;
  botId: string;
  qrKey: string;
  qrUrl: string;
  createdAt: number;
  expiresAt: number;
}

export interface WechatQrStatusResult {
  status: "pending" | "scanned" | "confirmed" | "expired" | "error";
  accountId?: string;
  userId?: string;
  error?: string;
}

export class WechatQrManager {
  private readonly sessions = new Map<string, WechatQrSession>();

  constructor(
    private readonly baseUrl: string = process.env.ILINK_BASE_URL || DEFAULT_ILINK_BASE,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async createQr(botId: string): Promise<WechatQrSession> {
    this.prune();
    const res = await this.fetchImpl(`${this.baseUrl}/ilink/bot/get_bot_qrcode?bot_type=3`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`获取微信二维码失败: HTTP ${res.status}`);
    const data = (await res.json()) as { qrcode?: string; qrcode_img_content?: string };
    if (!data.qrcode || !data.qrcode_img_content) {
      throw new Error("微信 iLink 未返回有效二维码");
    }

    const now = Date.now();
    const session: WechatQrSession = {
      qrSessionId: `wxqr-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      botId,
      qrKey: data.qrcode,
      qrUrl: data.qrcode_img_content,
      createdAt: now,
      expiresAt: now + QR_SESSION_TTL_MS,
    };
    this.sessions.set(session.qrSessionId, session);
    return session;
  }

  async pollStatus(
    botId: string,
    qrSessionId: string,
    onConfirmed: (account: WechatBotAccount) => Promise<void> | void,
  ): Promise<WechatQrStatusResult> {
    this.prune();
    const session = this.sessions.get(qrSessionId);
    if (!session || session.botId !== botId) {
      return { status: "expired", error: "二维码会话不存在或已过期" };
    }

    const res = await this.fetchImpl(
      `${this.baseUrl}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(session.qrKey)}`,
      { signal: AbortSignal.timeout(8_000) },
    );
    if (!res.ok) {
      return { status: "error", error: `查询扫码状态失败: HTTP ${res.status}` };
    }

    const data = (await res.json()) as {
      status?: string;
      bot_token?: string;
      baseurl?: string;
      ilink_bot_id?: string;
      ilink_user_id?: string;
    };

    if (data.status === "confirmed" && data.bot_token) {
      this.sessions.delete(qrSessionId);
      const account: WechatBotAccount = {
        token: data.bot_token,
        baseUrl: data.baseurl || this.baseUrl,
        accountId: data.ilink_bot_id || "",
        userId: data.ilink_user_id || "",
        savedAt: new Date().toISOString(),
      };
      await onConfirmed(account);
      return { status: "confirmed", accountId: account.accountId, userId: account.userId };
    }

    if (data.status === "expired") {
      this.sessions.delete(qrSessionId);
      return { status: "expired" };
    }

    if (data.status === "scaned" || data.status === "scanned") {
      return { status: "scanned" };
    }

    return { status: "pending" };
  }

  private prune(): void {
    const now = Date.now();
    for (const [id, s] of this.sessions.entries()) {
      if (s.expiresAt <= now) this.sessions.delete(id);
    }
  }
}

export type BotDownloadMediaFn = (item: MessageItem, mediaDir: string) => Promise<DownloadedMedia | null>;

export async function extractInboundContent(
  msg: WeixinMessage,
  mediaDir: string,
  downloadMedia: BotDownloadMediaFn = downloadMediaItem,
  log?: (msg: string) => void,
): Promise<string> {
  const parts: string[] = [];
  for (const item of msg.item_list ?? []) {
    if (item.text_item?.text) {
      let text = item.text_item.text;
      if (item.ref_msg?.message_item?.text_item?.text) {
        text = `[引用: ${item.ref_msg.message_item.text_item.text}]\n${text}`;
      }
      parts.push(text);
      continue;
    }

    if (item.type === 3 && item.voice_item?.text) {
      parts.push(`[语音] ${item.voice_item.text}`);
      continue;
    }

    if (item.type === 2 || item.type === 3 || item.type === 4 || item.type === 5) {
      fs.mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
      const media = await downloadMedia(item, mediaDir);
      if (media) {
        const labels: Record<DownloadedMedia["type"], string> = {
          image: "图片",
          voice: "语音",
          file: "文件",
          video: "视频",
        };
        parts.push(`[${labels[media.type]}] ${media.filePath}`);
        log?.(`📎 ${labels[media.type]}: ${media.filePath}`);
      } else {
        const typeNames: Record<number, string> = { 2: "图片", 3: "语音", 4: "文件", 5: "视频" };
        parts.push(`[${typeNames[item.type ?? 0] || "未知媒体"}] (无法下载)`);
      }
    }
  }
  return parts.join("\n").trim();
}

export interface BotWechatRunnerOptions {
  getUpdatesFn?: typeof getUpdates;
  sendTextFn?: typeof sendText;
  downloadMediaFn?: BotDownloadMediaFn;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
}

export class BotWechatRunner implements BotChannelRunner {
  readonly channelType = "wechat" as const;
  private running = false;
  private stopped = true;
  private generation = 0;
  private abortController: AbortController | null = null;
  private activeLoopPromise: Promise<void> | null = null;
  private lastError: string | undefined;
  private lastContext: { senderId: string; contextToken: string } | null = null;
  private readonly seen = new Set<string>();
  private readonly persistedSeen = new Set<string>();
  private seenHydrated = false;
  private readonly getUpdatesFn: typeof getUpdates;
  private readonly sendTextFn: typeof sendText;
  private readonly downloadMediaFn: BotDownloadMediaFn;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;

  constructor(
    readonly botId: string,
    private readonly store: BotStore,
    private readonly onInboundMessage: ChannelInboundCallback,
    private readonly log: (msg: string) => void,
    private readonly logError: (msg: string) => void,
    private readonly isLockedFn: () => boolean = () => false,
    private readonly ttsService?: TtsService,
    private readonly uploadMediaFn: typeof uploadAndSendMedia = uploadAndSendMedia,
    runnerOptions?: BotWechatRunnerOptions,
  ) {
    this.getUpdatesFn = runnerOptions?.getUpdatesFn ?? getUpdates;
    this.sendTextFn = runnerOptions?.sendTextFn ?? sendText;
    this.downloadMediaFn = runnerOptions?.downloadMediaFn ?? downloadMediaItem;
    this.backoffBaseMs = runnerOptions?.backoffBaseMs ?? 2_000;
    this.backoffMaxMs = runnerOptions?.backoffMaxMs ?? 30_000;
  }

  get status(): ChannelRunnerStatus {
    return { connected: this.running && !this.lastError, lastError: this.lastError };
  }

  async sendText(text: string, to?: string): Promise<void> {
    if (this.isLockedFn()) throw AppError.locked("Hub 当前已锁定，禁止微信出站发送");
    const account = this.store.getWechatAccount(this.botId);
    if (!account?.token || !account.baseUrl) throw new Error("当前 Bot 未绑定微信账号");
    const targetId = to?.trim() || this.lastContext?.senderId || account.userId;
    if (!targetId) throw new Error("无可用微信接收者");
    const cleaned = stripMarkdown(text).trim();
    if (!cleaned) return;
    await this.sendTextFn(account.baseUrl, account.token, targetId, cleaned, this.lastContext?.contextToken || "");
  }

  async sendFile(filePath: string, to?: string): Promise<void> {
    if (this.isLockedFn()) throw AppError.locked("Hub 当前已锁定，禁止微信出站发送文件");
    const account = this.store.getWechatAccount(this.botId);
    if (!account?.token || !account.baseUrl) throw new Error("当前 Bot 未绑定微信账号");
    const targetId = to?.trim() || this.lastContext?.senderId || account.userId;
    if (!targetId) throw new Error("无可用微信接收者");
    const mediaDir = this.store.mediaDir(this.botId);
    fs.mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
    await this.uploadMediaFn(
      account.baseUrl,
      account.token,
      targetId,
      filePath,
      this.lastContext?.contextToken || "",
      mediaDir,
    );
  }

  async sendVoice(opts: ChannelVoiceSendOptions): Promise<ChannelVoiceSendResult> {
    if (this.isLockedFn()) throw AppError.locked("Hub 当前已锁定，禁止微信出站发送语音");
    const account = this.store.getWechatAccount(this.botId);
    if (!account?.token || !account.baseUrl) throw new Error("当前 Bot 未绑定微信账号");
    const targetId = opts.to?.trim() || this.lastContext?.senderId || account.userId;
    if (!targetId) throw new Error("无可用微信接收者");
    if (!this.ttsService) {
      throw new AppError(503, "TTS_NOT_CONFIGURED", "当前微信通道未挂载 TTS 服务");
    }

    const mediaDir = this.store.mediaDir(this.botId);
    fs.mkdirSync(mediaDir, { recursive: true, mode: 0o700 });

    const synth = await this.ttsService.synthesize({
      text: opts.text,
      format: "mp3",
      voice: opts.voice,
      speechRate: opts.speechRate,
    });

    const mp3Path = path.join(
      mediaDir,
      `voice_out_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.mp3`,
    );
    await fs.promises.writeFile(mp3Path, synth.audio, { mode: 0o600 });
    try {
      await this.uploadMediaFn(
        account.baseUrl,
        account.token,
        targetId,
        mp3Path,
        this.lastContext?.contextToken || "",
        mediaDir,
      );
    } finally {
      await fs.promises.unlink(mp3Path).catch(() => {});
    }

    return {
      delivery: "audio_file",
      voice: synth.voice,
      note: "微信 iLink 协议暂不支持原生语音条，已自动以 MP3 音频附件发送",
    };
  }

  getLastContext(): { senderId: string; contextToken: string } | null {
    return this.lastContext;
  }

  seedLastContext(senderId: string, contextToken: string): void {
    if (!this.lastContext && senderId) {
      this.lastContext = { senderId, contextToken };
    }
  }

  start(): void {
    const account = this.store.getWechatAccount(this.botId);
    if (!account) return;

    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }

    const gen = ++this.generation;
    const ac = new AbortController();
    this.abortController = ac;
    this.running = true;
    this.stopped = false;
    this.lastError = undefined;
    const prevLoop = this.activeLoopPromise;
    const loopPromise = this.pollLoop(account, gen, ac, prevLoop);
    this.activeLoopPromise = loopPromise;
    void loopPromise.finally(() => {
      if (this.activeLoopPromise === loopPromise) {
        this.activeLoopPromise = null;
      }
    });
  }

  stop(): void {
    this.stopped = true;
    this.running = false;
    this.generation++;
    if (this.abortController) {
      const ac = this.abortController;
      this.abortController = null;
      ac.abort();
    }
  }

  private isCurrentGeneration(gen: number, signal: AbortSignal): boolean {
    return !this.stopped && gen === this.generation && !signal.aborted;
  }

  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0 || signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private hydratePersistedSeenIds(): void {
    if (this.seenHydrated) return;
    this.seenHydrated = true;
    const saved = this.store.getWechatSeenIds(this.botId);
    const tail = saved.length > DEDUP_CAPACITY ? saved.slice(-DEDUP_CAPACITY) : saved;
    for (const id of tail) {
      this.seen.add(id);
      this.persistedSeen.add(id);
    }
    while (this.seen.size > DEDUP_CAPACITY) {
      const first = this.seen.values().next().value;
      if (!first) break;
      this.seen.delete(first);
    }
  }

  private persistSeenId(msgId?: string): void {
    if (!msgId) return;
    if (this.persistedSeen.has(msgId)) return;
    this.persistedSeen.add(msgId);
    while (this.persistedSeen.size > DEDUP_CAPACITY) {
      const first = this.persistedSeen.values().next().value;
      if (!first) break;
      this.persistedSeen.delete(first);
    }
    try {
      this.store.saveWechatSeenIds(this.botId, [...this.persistedSeen]);
    } catch (err) {
      this.logError(`[bot:${this.botId}:wechat] 持久化已处理消息 ID 失败: ${String(err)}`);
    }
  }

  private isDuplicate(msgId?: string): boolean {
    if (!msgId) return false;
    if (this.seen.has(msgId)) return true;
    this.seen.add(msgId);
    if (this.seen.size > DEDUP_CAPACITY) {
      const first = this.seen.values().next().value;
      if (first) this.seen.delete(first);
    }
    return false;
  }

  private async pollLoop(
    account: WechatBotAccount,
    gen: number,
    ac: AbortController,
    prevLoop: Promise<void> | null = null,
  ): Promise<void> {
    if (prevLoop) {
      await prevLoop.catch(() => {});
      if (!this.isCurrentGeneration(gen, ac.signal)) return;
    }

    this.hydratePersistedSeenIds();
    let syncBuf = this.store.getWechatSyncBuf(this.botId);
    let backoffMs = this.backoffBaseMs;
    this.log(`[bot:${this.botId}:wechat] 启动独立长轮询 (account=${account.accountId || "unknown"})`);

    while (this.isCurrentGeneration(gen, ac.signal)) {
      try {
        const resp = await this.getUpdatesFn(account.baseUrl, account.token, syncBuf, ac.signal);
        if (!this.isCurrentGeneration(gen, ac.signal)) break;

        if (typeof resp.ret === "number" && resp.ret !== 0) {
          throw new Error(`getUpdates ret=${resp.ret} errmsg=${resp.errmsg ?? ""}`);
        }

        backoffMs = this.backoffBaseMs;
        this.lastError = undefined;

        const allowlist = new Set(this.store.getWechatAllowlist(this.botId));
        let batchCompleted = true;
        let batchFailed = false;
        for (const msg of resp.msgs ?? []) {
          if (!this.isCurrentGeneration(gen, ac.signal)) {
            batchCompleted = false;
            break;
          }
          if (msg.message_type !== MSG_TYPE_USER) continue;

          const senderId = msg.from_user_id ?? "";
          if (!senderId) continue;
          if (allowlist.size > 0 && !allowlist.has(senderId)) {
            this.log(`[bot:${this.botId}:wechat] 忽略未在专属白名单内的消息: ${senderId.slice(0, 12)}`);
            continue;
          }

          const msgId = msg.message_id ? String(msg.message_id) : undefined;
          if (this.isDuplicate(msgId)) continue;

          let text: string;
          try {
            text = await extractInboundContent(
              msg,
              this.store.mediaDir(this.botId),
              this.downloadMediaFn,
              (m) => this.log(`[bot:${this.botId}:wechat] ${m}`),
            );
          } catch (err) {
            if (msgId) this.seen.delete(msgId);
            batchFailed = true;
            this.logError(`[bot:${this.botId}:wechat] 解析入站消息失败: ${String(err)}`);
            continue;
          }

          if (!this.isCurrentGeneration(gen, ac.signal)) {
            if (msgId) this.seen.delete(msgId);
            batchCompleted = false;
            break;
          }
          if (!text) continue;

          const ctxToken = msg.context_token ?? "";
          this.lastContext = { senderId, contextToken: ctxToken };
          try {
            await this.onInboundMessage(senderId, text, async (replyText) => {
              if (this.isLockedFn()) throw AppError.locked("Hub 当前已锁定，禁止微信出站回复");
              const cleaned = stripMarkdown(replyText).trim();
              if (cleaned && this.isCurrentGeneration(gen, ac.signal)) {
                await this.sendTextFn(account.baseUrl, account.token, senderId, cleaned, ctxToken);
              }
            });
            this.persistSeenId(msgId);
          } catch (err) {
            if (msgId) this.seen.delete(msgId);
            batchFailed = true;
            this.logError(`[bot:${this.botId}:wechat] 处理或回复消息失败: ${String(err)}`);
          }
        }

        if (
          batchCompleted &&
          !batchFailed &&
          this.isCurrentGeneration(gen, ac.signal) &&
          resp.get_updates_buf &&
          resp.get_updates_buf !== syncBuf
        ) {
          syncBuf = resp.get_updates_buf;
          this.store.saveWechatSyncBuf(this.botId, syncBuf);
        }
      } catch (err) {
        if (!this.isCurrentGeneration(gen, ac.signal)) break;
        this.lastError = String(err);
        this.logError(`[bot:${this.botId}:wechat] 轮询异常，${backoffMs}ms 后重试: ${this.lastError}`);
        await this.sleep(backoffMs, ac.signal);
        backoffMs = Math.min(backoffMs * 2, this.backoffMaxMs);
      }
    }

    if (gen === this.generation) {
      this.running = false;
      if (this.abortController === ac) {
        this.abortController = null;
      }
    }
    this.log(`[bot:${this.botId}:wechat] 独立长轮询已停止`);
  }
}
