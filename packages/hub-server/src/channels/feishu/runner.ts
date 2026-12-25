/**
 * Hub-Bot — Per-Bot Feishu / Lark SDK WebSocket Channel Runner
 *
 * Strictly instance-isolated per `(botId, "feishu")`:
 *   - Zero module-level mutable state
 *   - Zero child processes (`lark-cli` / `pkill` eliminated)
 *   - In-process `@larksuiteoapi/node-sdk` Client + WSClient + EventDispatcher
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { FeishuBotCredentials } from "../../bots/types.js";
import { AppError } from "../../core/http.js";
import { ChannelHealth } from "../../core/channel-health.js";
import { assertFileWithinMediaSizeLimit } from "../../core/media-guard.js";
import {
  isNetworkError,
  SEND_RETRY_DELAY_MS,
  type BotChannelRunner,
  type ChannelReplySink,
  type ChannelRunnerStatus,
  type ChannelVoiceSendOptions,
  type ChannelVoiceSendResult,
} from "../contract.js";
import { isFeishuImageFile, parseFeishuInboundContent } from "./media.js";
import type {
  BotFeishuRunnerOptions,
  FeishuImClient,
  FeishuInboundEventHandler,
  FeishuReceiveIdType,
  FeishuSdkBundle,
} from "./types.js";

export const FEISHU_DEDUP_CAPACITY = 300;

export function resolveReceiveIdType(target: string): FeishuReceiveIdType {
  if (target.startsWith("oc_")) return "chat_id";
  if (target.startsWith("ou_")) return "open_id";
  if (target.startsWith("on_")) return "union_id";
  return "chat_id";
}

function redactSecret(message: string, secret?: string): string {
  if (!secret || secret.length < 4) return message;
  return message.split(secret).join("***");
}

export async function createDefaultFeishuSdkBundle(
  creds: FeishuBotCredentials,
): Promise<FeishuSdkBundle> {
  const Lark = await import("@larksuiteoapi/node-sdk");
  const domain = creds.domain === "lark" ? Lark.Domain.Lark : Lark.Domain.Feishu;

  const client = new Lark.Client({
    appId: creds.appId,
    appSecret: creds.appSecret,
    domain,
    loggerLevel: Lark.LoggerLevel.error,
  }) as unknown as FeishuImClient;

  const wsClient = new Lark.WSClient({
    appId: creds.appId,
    appSecret: creds.appSecret,
    domain,
    loggerLevel: Lark.LoggerLevel.error,
  });

  let closed = false;

  return {
    client,
    async startWs(onReceiveMessage: FeishuInboundEventHandler): Promise<void> {
      const eventDispatcher = new Lark.EventDispatcher({}).register({
        "im.message.receive_v1": async (data: unknown) => {
          if (closed) return;
          if (!data || typeof data !== "object") return;
          await onReceiveMessage(data as Record<string, unknown>);
        },
      });
      await wsClient.start({ eventDispatcher });
    },
    stopWs(): void {
      closed = true;
      try {
        wsClient.close?.();
      } catch {
        // best-effort close
      }
    },
  };
}

export class BotFeishuRunner implements BotChannelRunner {
  readonly botId: string;
  readonly channelType = "feishu" as const;

  private readonly opts: BotFeishuRunnerOptions;
  private readonly sendRetryDelayMs: number;
  private readonly seenMessageIds = new Set<string>();
  private readonly seenMessageQueue: string[] = [];

  private bundle: FeishuSdkBundle | null = null;
  private health: ChannelHealth | null = null;
  private runAbortController: AbortController | null = null;
  private activeSecret: string | undefined;
  private running = false;
  private generation = 0;
  private connected = false;
  private lastError: string | undefined;
  private detail: string | undefined;
  private lastTarget: string | undefined;

  constructor(opts: BotFeishuRunnerOptions) {
    this.botId = opts.botId;
    this.opts = opts;
    this.sendRetryDelayMs = opts.sendRetryDelayMs ?? SEND_RETRY_DELAY_MS;
  }

  get status(): ChannelRunnerStatus {
    const snapshot: ChannelRunnerStatus = { connected: this.connected };
    if (this.lastError !== undefined) snapshot.lastError = this.lastError;
    if (this.detail !== undefined) snapshot.detail = this.detail;
    return snapshot;
  }

  async start(): Promise<void> {
    if (this.running || this.bundle) {
      await this.stop();
    }

    const creds = this.opts.getCredentials();
    if (!creds || !creds.appId?.trim() || !creds.appSecret?.trim()) {
      this.connected = false;
      this.lastError = undefined;
      this.detail = "credentials not configured";
      this.opts.log(`[feishu:${this.botId}] 飞书凭证未配置，跳过启动`);
      return;
    }

    this.running = true;
    const gen = ++this.generation;
    this.runAbortController = new AbortController();
    this.activeSecret = creds.appSecret;

    this.health = new ChannelHealth({
      name: `feishu:${this.botId}`,
      baseRetryMs: 5_000,
      onRestart: async () => {
        if (!this.running || gen !== this.generation) return;
        this.opts.log(`[feishu:${this.botId}] 完整重启：断开 WebSocket → 重连`);
        await this.connectBundle(gen);
      },
      log: (msg) => this.opts.log(msg),
    });

    await this.connectBundle(gen);
  }

  async stop(): Promise<void> {
    this.running = false;
    this.generation++;
    this.connected = false;
    this.detail = "stopped";
    this.seenMessageIds.clear();
    this.seenMessageQueue.length = 0;

    if (this.runAbortController) {
      const ac = this.runAbortController;
      this.runAbortController = null;
      ac.abort();
    }

    const currentBundle = this.bundle;
    this.bundle = null;
    this.health = null;

    if (currentBundle) {
      try {
        await currentBundle.stopWs();
      } catch {
        // best-effort cleanup
      }
    }

    this.opts.log(`[feishu:${this.botId}] 飞书通道已停止`);
  }

  async sendText(text: string, to?: string): Promise<void> {
    if (this.opts.isLocked?.()) throw AppError.locked("Hub 当前已锁定，禁止飞书出站发送");
    const client = this.requireActiveClient();
    const target = this.resolveTarget(to);
    const receiveIdType = resolveReceiveIdType(target);

    await this.health?.onOutboundRequest();
    await this.sendImMessageWithRetry(client, {
      receiveIdType,
      target,
      msgType: "text",
      content: JSON.stringify({ text }),
    });
    this.opts.log(`[feishu:${this.botId}] → ${target.slice(0, 20)}: ${text.slice(0, 60)}`);
  }

  async sendFile(filePath: string, to?: string): Promise<void> {
    if (this.opts.isLocked?.()) throw AppError.locked("Hub 当前已锁定，禁止飞书出站发送文件");
    const client = this.requireActiveClient();
    const target = this.resolveTarget(to);
    const receiveIdType = resolveReceiveIdType(target);
    const fileName = path.basename(filePath) || "file";

    await assertFileWithinMediaSizeLimit(filePath, `Feishu 发送文件 ${fileName}`);
    await this.health?.onOutboundRequest();

    const fileData = await fs.promises.readFile(filePath);

    if (isFeishuImageFile(filePath)) {
      const uploadResp = await client.im.v1.image.create({
        data: {
          image_type: "message",
          image: Buffer.from(fileData),
        },
      });
      const imageKey = uploadResp?.image_key ?? uploadResp?.data?.image_key;
      if (!imageKey) {
        throw new Error("飞书图片上传失败：未返回 image_key");
      }

      await this.sendImMessageWithRetry(client, {
        receiveIdType,
        target,
        msgType: "image",
        content: JSON.stringify({ image_key: imageKey }),
      });
      this.opts.log(`[feishu:${this.botId}] → 图片: ${fileName}`);
      return;
    }

    const uploadResp = await client.im.v1.file.create({
      data: {
        file_type: "stream",
        file_name: fileName,
        file: Buffer.from(fileData),
      },
    });
    const fileKey = uploadResp?.file_key ?? uploadResp?.data?.file_key;
    if (!fileKey) {
      throw new Error("飞书文件上传失败：未返回 file_key");
    }

    await this.sendImMessageWithRetry(client, {
      receiveIdType,
      target,
      msgType: "file",
      content: JSON.stringify({ file_key: fileKey }),
    });
    this.opts.log(`[feishu:${this.botId}] → 文件: ${fileName}`);
  }

  async sendVoice(opts: ChannelVoiceSendOptions): Promise<ChannelVoiceSendResult> {
    if (this.opts.isLocked?.()) throw AppError.locked("Hub 当前已锁定，禁止飞书出站发送语音");
    const tts = this.opts.tts;
    if (!tts) {
      throw new AppError(503, "TTS_NOT_CONFIGURED", "当前飞书通道未挂载 TTS 服务");
    }

    const client = this.requireActiveClient();
    const target = this.resolveTarget(opts.to);
    const receiveIdType = resolveReceiveIdType(target);
    const synth = await tts.synthesize({
      text: opts.text,
      format: "mp3",
      voice: opts.voice,
      speechRate: opts.speechRate,
    });

    await this.health?.onOutboundRequest();
    await fs.promises.mkdir(this.opts.mediaDir, { recursive: true, mode: 0o700 });
    const stamp = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
    const mp3Path = path.join(this.opts.mediaDir, `voice_out_${stamp}.mp3`);
    await fs.promises.writeFile(mp3Path, synth.audio, { mode: 0o600 });

    let opusPath: string | null = null;
    try {
      let durationMs = await tts.transcoder.probeDurationMs(mp3Path);
      const transcoded = await tts.transcoder.transcodeMp3ToFeishuOpus(
        mp3Path,
        this.opts.mediaDir,
      );
      if (transcoded) {
        opusPath = transcoded.filePath;
        if (durationMs === null) {
          durationMs = await tts.transcoder.probeDurationMs(transcoded.filePath);
        }
      }

      if (transcoded && durationMs !== null) {
        const opusData = await fs.promises.readFile(transcoded.filePath);
        const uploadResp = await client.im.v1.file.create({
          data: {
            file_type: "opus",
            file_name: "voice.opus",
            duration: durationMs,
            file: Buffer.from(opusData),
          },
        });
        const fileKey = uploadResp?.file_key ?? uploadResp?.data?.file_key;
        if (!fileKey) {
          throw new Error("飞书语音上传失败：未返回 file_key");
        }

        await this.sendImMessageWithRetry(client, {
          receiveIdType,
          target,
          msgType: "audio",
          content: JSON.stringify({ file_key: fileKey }),
        });
        this.opts.log(`[feishu:${this.botId}] → 原生语音 (${durationMs}ms)`);
        return {
          delivery: "native_voice",
          durationMs,
          voice: synth.voice,
          note: `已通过飞书发送原生语音条（Opus，约 ${(durationMs / 1000).toFixed(1)} 秒）`,
        };
      }

      const uploadResp = await client.im.v1.file.create({
        data: {
          file_type: "stream",
          file_name: "voice.mp3",
          file: Buffer.from(synth.audio),
        },
      });
      const fileKey = uploadResp?.file_key ?? uploadResp?.data?.file_key;
      if (!fileKey) {
        throw new Error("飞书语音文件上传失败：未返回 file_key");
      }

      await this.sendImMessageWithRetry(client, {
        receiveIdType,
        target,
        msgType: "file",
        content: JSON.stringify({ file_key: fileKey }),
      });
      this.opts.log(`[feishu:${this.botId}] → 语音文件降级: voice.mp3`);
      return {
        delivery: "audio_file",
        ...(durationMs !== null ? { durationMs } : {}),
        voice: synth.voice,
        note: "未检测到可用 ffmpeg/ffprobe，已自动降级为 MP3 文件附件发送",
      };
    } finally {
      await fs.promises.unlink(mp3Path).catch(() => {});
      if (opusPath) {
        await fs.promises.unlink(opusPath).catch(() => {});
      }
    }
  }

  private async connectBundle(gen: number): Promise<void> {
    const creds = this.opts.getCredentials();
    if (!creds || !this.running || gen !== this.generation) return;

    this.activeSecret = creds.appSecret;
    const prevBundle = this.bundle;
    this.bundle = null;
    if (prevBundle) {
      try {
        await prevBundle.stopWs();
      } catch {
        // best-effort
      }
    }

    try {
      const factory = this.opts.sdkFactory ?? createDefaultFeishuSdkBundle;
      const nextBundle = await factory(creds);
      if (!this.running || gen !== this.generation) {
        try {
          await nextBundle.stopWs();
        } catch {
          // best-effort
        }
        return;
      }

      this.bundle = nextBundle;
      await nextBundle.startWs(async (data) => {
        if (!this.running || gen !== this.generation) return;
        this.connected = true;
        this.lastError = undefined;
        this.health?.onSuccess();
        try {
          await this.handleInboundEvent(data, nextBundle.client, gen);
        } catch (err) {
          const safeErr = redactSecret(
            err instanceof Error ? (err.stack ?? err.message) : String(err),
            this.activeSecret,
          );
          this.opts.logError(`[feishu:${this.botId}] 消息处理异常: ${safeErr}`);
        }
      });

      if (!this.running || gen !== this.generation) {
        try {
          await nextBundle.stopWs();
        } catch {
          // best-effort
        }
        return;
      }

      this.connected = true;
      this.lastError = undefined;
      this.detail = creds.domain === "lark" ? "lark-ws" : "feishu-ws";
      this.health?.onSuccess();
      this.opts.log(`[feishu:${this.botId}] 飞书 WebSocket 已连接 (${this.detail})`);
    } catch (err) {
      if (!this.running || gen !== this.generation) return;
      const safeErr = redactSecret(String(err), this.activeSecret);
      this.connected = false;
      this.lastError = safeErr;
      this.detail = "error";
      this.opts.logError(`[feishu:${this.botId}] WebSocket 连接失败: ${safeErr}`);
      await this.health?.onFailure();
    }
  }

  private recordAndCheckDuplicate(messageId: string): boolean {
    if (!messageId) return false;
    if (this.seenMessageIds.has(messageId)) return true;

    this.seenMessageIds.add(messageId);
    this.seenMessageQueue.push(messageId);
    while (this.seenMessageQueue.length > FEISHU_DEDUP_CAPACITY) {
      const evicted = this.seenMessageQueue.shift();
      if (evicted !== undefined) {
        this.seenMessageIds.delete(evicted);
      }
    }
    return false;
  }

  private isAllowedInbound(senderId: string, chatId: string, isGroup: boolean): boolean {
    const rawList = this.opts.getAllowlist() ?? [];
    const allowlist = rawList.map((item) => item.trim()).filter(Boolean);
    if (allowlist.length === 0) return true;
    if (allowlist.includes("*")) return true;

    if (isGroup) {
      return allowlist.includes(chatId) || allowlist.includes(senderId);
    }
    return allowlist.includes(senderId);
  }

  private async handleInboundEvent(
    data: Record<string, unknown>,
    client: FeishuImClient,
    gen: number,
  ): Promise<void> {
    if (!this.running || gen !== this.generation) return;

    const message = data.message as Record<string, unknown> | undefined;
    const sender = data.sender as Record<string, unknown> | undefined;
    if (!message || !sender) return;
    if (sender.sender_type === "app") return;

    const senderIdObj = sender.sender_id as Record<string, string> | undefined;
    const senderId = (
      senderIdObj?.open_id ||
      senderIdObj?.union_id ||
      senderIdObj?.user_id ||
      ""
    ).trim();
    const chatId = String(message.chat_id ?? "").trim();
    const msgType = String(message.message_type ?? "text").trim();
    const messageId = String(message.message_id ?? "").trim();
    const chatType = String(message.chat_type ?? "").trim();

    if (!senderId || !chatId) return;

    const isGroup = chatType === "group" || chatType === "topic_group";
    if (!this.isAllowedInbound(senderId, chatId, isGroup)) {
      this.opts.log(
        `[feishu:${this.botId}] 拦截非白名单消息: sender=${senderId} chat=${chatId} type=${chatType || "p2p"}`,
      );
      return;
    }

    if (this.recordAndCheckDuplicate(messageId)) return;

    const content = await parseFeishuInboundContent({
      msgType,
      rawContent: String(message.content ?? ""),
      messageId,
      client,
      mediaDir: this.opts.mediaDir,
      resolveAsr: this.opts.resolveAsr,
      log: (msg) => this.opts.log(`[feishu:${this.botId}] ${msg}`),
      logError: (msg) => this.opts.logError(`[feishu:${this.botId}] ${msg}`),
    });

    if (!this.running || gen !== this.generation) return;
    if (!content) return;

    const replyTarget = isGroup ? chatId : senderId || chatId;
    this.lastTarget = replyTarget;

    this.opts.log(
      `[feishu:${this.botId}] ← ${senderId}${isGroup ? ` @ ${chatId}` : ""}: ${content.slice(0, 80)}${content.length > 80 ? "..." : ""}`,
    );

    const replySink: ChannelReplySink = async (replyText: string) => {
      if (!replyText) return;
      await this.sendText(replyText, replyTarget);
    };

    await this.opts.onInboundMessage(senderId, content, replySink);
  }

  private requireActiveClient(): FeishuImClient {
    if (!this.running || !this.bundle?.client) {
      throw new Error(`[feishu:${this.botId}] 飞书通道未启动或已停止`);
    }
    return this.bundle.client;
  }

  private resolveTarget(to?: string): string {
    const target = (to?.trim() || this.lastTarget || "").trim();
    if (!target) {
      throw new Error(`[feishu:${this.botId}] 未指定发送目标且尚无最近会话记录`);
    }
    return target;
  }

  private sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0 || signal?.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async sendImMessageWithRetry(
    client: FeishuImClient,
    payload: {
      receiveIdType: FeishuReceiveIdType;
      target: string;
      msgType: string;
      content: string;
    },
  ): Promise<void> {
    const gen = this.generation;
    const signal = this.runAbortController?.signal;
    const request = {
      params: { receive_id_type: payload.receiveIdType },
      data: {
        receive_id: payload.target,
        msg_type: payload.msgType,
        content: payload.content,
      },
    };

    try {
      await client.im.v1.message.create(request);
    } catch (err) {
      const safeErr = redactSecret(String(err), this.activeSecret);
      if (isNetworkError(err)) {
        if (!this.running || gen !== this.generation || signal?.aborted) {
          throw new Error(`[feishu:${this.botId}] 飞书通道已停止，取消重试发送`);
        }
        this.opts.logError(
          `[feishu:${this.botId}] 发送失败（网络抖动），${this.sendRetryDelayMs}ms 后重试: ${safeErr}`,
        );
        await this.sleepWithAbort(this.sendRetryDelayMs, signal);
        if (!this.running || gen !== this.generation || signal?.aborted) {
          throw new Error(`[feishu:${this.botId}] 飞书通道已停止，取消重试发送`);
        }
        try {
          await client.im.v1.message.create(request);
          return;
        } catch (retryErr) {
          const safeRetryErr = redactSecret(String(retryErr), this.activeSecret);
          this.opts.logError(`[feishu:${this.botId}] 重试发送仍失败: ${safeRetryErr}`);
          throw new Error(safeRetryErr);
        }
      }
      this.opts.logError(`[feishu:${this.botId}] 发送失败: ${safeErr}`);
      throw new Error(safeErr);
    }
  }
}
