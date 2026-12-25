/**
 * Hub-Bot — Per-Bot Dedicated DingTalk Stream Channel Runner
 *
 * Implements `BotChannelRunner` over DingTalk Open Platform Enterprise Internal
 * Robot Stream Mode (WebSocket long connection — no public IP / webhook port required).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AppError } from "../../core/http.js";
import type { DingTalkBotCredentials } from "../../bots/types.js";
import type {
  BotChannelRunner,
  ChannelRunnerStatus,
  ChannelVoiceSendOptions,
  ChannelVoiceSendResult,
} from "../contract.js";
import { SEND_RETRY_DELAY_MS } from "../contract.js";
import {
  buildStreamWebSocketUrl,
  DINGTALK_BOT_MESSAGE_TOPIC,
  DingTalkApiClient,
  isImageFilePath,
} from "./client.js";
import type {
  BotDingTalkRunnerOptions,
  DingTalkBotMessagePayload,
  DingTalkConversationContext,
  DingTalkSendTarget,
  DingTalkStreamAckFrame,
  DingTalkStreamFrame,
  DingTalkSystemPingPayload,
  MinimalWebSocket,
} from "./types.js";

const DEDUP_CAPACITY = 300;
const DEFAULT_RECONNECT_BASE_MS = 2_000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const DEFAULT_STABLE_CONNECTION_RESET_MS = 15_000;
const WS_OPEN_STATE = 1;

function decodeWsData(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  if (ArrayBuffer.isView(raw)) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf8");
  }
  return String(raw ?? "");
}

export function resolveDingTalkSendTarget(
  to: string | undefined,
  lastContext: DingTalkConversationContext | null,
): DingTalkSendTarget {
  const trimmed = to?.trim();
  if (trimmed) {
    if (trimmed.startsWith("group:") || trimmed.startsWith("chat:")) {
      const id = trimmed.slice(trimmed.indexOf(":") + 1).trim();
      if (!id) throw new Error("钉钉群会话 ID 不能为空");
      return { kind: "group", openConversationId: id };
    }
    if (trimmed.startsWith("user:") || trimmed.startsWith("staff:")) {
      const id = trimmed.slice(trimmed.indexOf(":") + 1).trim();
      if (!id) throw new Error("钉钉用户 staffId 不能为空");
      return { kind: "user", userId: id };
    }
    if (
      trimmed.startsWith("cid") ||
      trimmed.startsWith("oc") ||
      (lastContext?.conversationType === "2" && lastContext.conversationId === trimmed)
    ) {
      return { kind: "group", openConversationId: trimmed };
    }
    return { kind: "user", userId: trimmed };
  }

  if (!lastContext) {
    throw new Error("暂无可用的钉钉最近会话上下文，请先在钉钉发送消息或显式指定 to 参数");
  }

  if (lastContext.conversationType === "2" && lastContext.conversationId) {
    return { kind: "group", openConversationId: lastContext.conversationId };
  }
  if (lastContext.senderStaffId) {
    return { kind: "user", userId: lastContext.senderStaffId };
  }
  if (
    lastContext.conversationId &&
    (lastContext.conversationId.startsWith("cid") || lastContext.conversationId.startsWith("oc"))
  ) {
    return { kind: "group", openConversationId: lastContext.conversationId };
  }
  if (lastContext.senderId) {
    return { kind: "user", userId: lastContext.senderId };
  }

  throw new Error("钉钉会话上下文缺少有效的群 conversationId 或用户 senderStaffId");
}

export async function extractDingTalkInboundContent(
  payload: DingTalkBotMessagePayload,
  mediaDir: string,
  client: DingTalkApiClient,
  log?: (msg: string) => void,
  logError?: (msg: string) => void,
): Promise<string> {
  const msgType = payload.msgtype ?? "text";

  if (msgType === "text") {
    return (payload.text?.content ?? "").trim();
  }

  if (msgType === "richText") {
    const elements = payload.content?.richText ?? payload.richText ?? [];
    const parts: string[] = [];
    for (const el of elements) {
      if (typeof el.text === "string" && el.text.trim()) {
        parts.push(el.text.trim());
      }
      const dlCode = el.downloadCode ?? el.pictureDownloadCode;
      if (dlCode) {
        try {
          const savedPath = await client.downloadMessageFile({
            downloadCode: dlCode,
            mediaDir,
            kind: "picture",
          });
          parts.push(`[图片] ${savedPath}`);
          log?.(`📎 富文本图片: ${savedPath}`);
        } catch (err) {
          logError?.(`下载富文本图片失败: ${String(err)}`);
          parts.push("[图片] (无法下载)");
        }
      }
    }
    return parts.join("\n").trim();
  }

  if (msgType === "picture" || msgType === "audio" || msgType === "video" || msgType === "file") {
    const parts: string[] = [];

    if (msgType === "audio") {
      const recognition = payload.content?.recognition?.trim();
      if (recognition) {
        parts.push(`[语音] ${recognition}`);
      }
    }

    const downloadCode = payload.content?.downloadCode ?? payload.downloadCode;
    if (downloadCode) {
      const label = msgType === "picture" ? "图片" : "文件";
      try {
        const savedPath = await client.downloadMessageFile({
          downloadCode,
          mediaDir,
          kind: msgType,
          fileName: payload.content?.fileName,
        });
        parts.push(`[${label}] ${savedPath}`);
        log?.(`📎 ${label}: ${savedPath}`);
      } catch (err) {
        logError?.(`下载钉钉${label}失败: ${String(err)}`);
        parts.push(`[${label}] (无法下载)`);
      }
    }

    return parts.join("\n").trim();
  }

  // Fallback if unknown msgtype still carries text
  if (payload.text?.content?.trim()) {
    return payload.text.content.trim();
  }

  return "";
}

export class BotDingTalkRunner implements BotChannelRunner {
  readonly botId: string;
  readonly channelType = "dingtalk" as const;

  private readonly options: BotDingTalkRunnerOptions;
  private readonly getAllowlist: () => string[];
  private readonly log: (msg: string) => void;
  private readonly logError: (msg: string) => void;
  private readonly fetchImpl: typeof fetch;
  private readonly createWebSocket: (url: string) => MinimalWebSocket;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly stableConnectionResetMs: number;
  private readonly sendRetryDelayMs: number;
  private readonly now: () => number;

  private client: DingTalkApiClient | null = null;
  private activeWs: MinimalWebSocket | null = null;
  private wsConnected = false;
  private loopRunning = false;
  private stopped = true;
  private generation = 0;
  private connectAbortController: AbortController | null = null;
  private lastError: string | undefined;
  private lastContext: DingTalkConversationContext | null = null;
  private readonly seenMsgIds = new Set<string>();
  private wakeSleep: (() => void) | null = null;

  constructor(options: BotDingTalkRunnerOptions) {
    this.botId = options.botId;
    this.options = options;
    this.getAllowlist = options.getAllowlist ?? (() => []);
    this.log = options.log ?? (() => {});
    this.logError = options.logError ?? (() => {});
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.createWebSocket = options.createWebSocket ?? ((url) => new WebSocket(url));
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.stableConnectionResetMs =
      options.stableConnectionResetMs ?? DEFAULT_STABLE_CONNECTION_RESET_MS;
    this.sendRetryDelayMs = options.sendRetryDelayMs ?? SEND_RETRY_DELAY_MS;
    this.now = options.now ?? Date.now;
  }

  get status(): ChannelRunnerStatus {
    return {
      connected: !this.stopped && this.wsConnected,
      lastError: this.lastError,
      detail: this.wsConnected ? "stream_connected" : this.stopped ? "stopped" : "connecting",
    };
  }

  getLastContext(): DingTalkConversationContext | null {
    return this.lastContext;
  }

  seedLastContext(ctx: DingTalkConversationContext): void {
    if (!this.lastContext) {
      this.lastContext = { ...ctx };
    }
  }

  start(): void {
    if (this.loopRunning && !this.stopped) return;
    const creds = this.resolveCredentials();
    if (!creds || !creds.clientId.trim() || !creds.clientSecret.trim()) {
      return;
    }

    if (this.connectAbortController) {
      this.connectAbortController.abort();
      this.connectAbortController = null;
    }

    const gen = ++this.generation;
    const ac = new AbortController();
    this.connectAbortController = ac;
    this.stopped = false;
    this.lastError = undefined;
    this.loopRunning = true;
    void this.connectionLoop(gen, ac);
  }

  stop(): void {
    this.stopped = true;
    this.generation++;
    this.wsConnected = false;
    if (this.connectAbortController) {
      const ac = this.connectAbortController;
      this.connectAbortController = null;
      ac.abort();
    }
    if (this.wakeSleep) {
      const wake = this.wakeSleep;
      this.wakeSleep = null;
      wake();
    }
    if (this.activeWs) {
      const ws = this.activeWs;
      this.activeWs = null;
      try {
        ws.close(1000, "runner_stopped");
      } catch {
        /* ignore close errors */
      }
    }
  }

  async sendText(text: string, to?: string): Promise<void> {
    if (this.options.isLocked?.()) throw AppError.locked("Hub 当前已锁定，禁止钉钉出站发送");
    const trimmed = text.trim();
    if (!trimmed) return;

    const client = this.ensureClient();
    if (!to?.trim() && this.isSessionWebhookValid(this.lastContext)) {
      try {
        await client.replyViaSessionWebhook(this.lastContext!.sessionWebhook!, trimmed);
        return;
      } catch (err) {
        this.logError(
          `[bot:${this.botId}:dingtalk] sessionWebhook 发送失败，回退主动消息 OpenAPI: ${String(err)}`,
        );
      }
    }

    const target = resolveDingTalkSendTarget(to, this.lastContext);
    await client.sendProactiveMarkdown(target, trimmed);
  }

  async sendFile(filePath: string, to?: string): Promise<void> {
    if (this.options.isLocked?.()) throw AppError.locked("Hub 当前已锁定，禁止钉钉出站发送文件");
    const trimmedPath = filePath.trim();
    if (!trimmedPath) {
      throw new Error("钉钉 sendFile 的 filePath 不能为空");
    }

    const client = this.ensureClient();
    const target = resolveDingTalkSendTarget(to, this.lastContext);

    if (/^https?:\/\//i.test(trimmedPath)) {
      await client.sendProactiveMessage(target, "sampleImageMsg", {
        photoURL: trimmedPath,
      });
      return;
    }

    const stat = await fs.promises.stat(trimmedPath);
    if (!stat.isFile()) {
      throw new Error(`钉钉 sendFile 路径不是有效文件: ${trimmedPath}`);
    }

    const isImage = isImageFilePath(trimmedPath);
    const mediaId = await client.uploadMedia(trimmedPath, isImage ? "image" : "file");

    if (isImage) {
      await client.sendProactiveMessage(target, "sampleImageMsg", {
        photoURL: mediaId,
      });
    } else {
      const fileName = path.basename(trimmedPath);
      const fileType = path.extname(trimmedPath).replace(/^\./, "").toLowerCase() || "bin";
      await client.sendProactiveMessage(target, "sampleFile", {
        mediaId,
        fileName,
        fileType,
      });
    }
  }

  async sendVoice(opts: ChannelVoiceSendOptions): Promise<ChannelVoiceSendResult> {
    if (this.options.isLocked?.()) throw AppError.locked("Hub 当前已锁定，禁止钉钉出站发送语音");
    const tts = this.options.tts;
    if (!tts) {
      throw new AppError(503, "TTS_NOT_CONFIGURED", "当前钉钉通道未挂载 TTS 服务");
    }

    const client = this.ensureClient();
    const target = resolveDingTalkSendTarget(opts.to, this.lastContext);
    const synth = await tts.synthesize({
      text: opts.text,
      format: "mp3",
      voice: opts.voice,
      speechRate: opts.speechRate,
    });

    await fs.promises.mkdir(this.options.mediaDir, { recursive: true, mode: 0o700 });
    const stamp = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
    const mp3Path = path.join(this.options.mediaDir, `voice_out_${stamp}.mp3`);
    await fs.promises.writeFile(mp3Path, synth.audio, { mode: 0o600 });

    let transcodedPath: string | null = null;
    try {
      const durationMs = await tts.transcoder.probeDurationMs(mp3Path);
      if (durationMs !== null && durationMs <= 58_000) {
        const transcoded = await tts.transcoder.transcodeMp3ToDingTalkVoice(
          mp3Path,
          this.options.mediaDir,
        );
        if (transcoded) {
          transcodedPath = transcoded.filePath;
          const mediaId = await client.uploadMedia(transcoded.filePath, "voice");
          await client.sendProactiveMessage(target, "sampleAudio", {
            mediaId,
            duration: String(durationMs),
          });
          return {
            delivery: "native_voice",
            durationMs,
            voice: synth.voice,
            note: `已通过钉钉发送原生语音条（${transcoded.format.toUpperCase()}，约 ${(durationMs / 1000).toFixed(1)} 秒）`,
          };
        }
      }

      const mediaId = await client.uploadMedia(mp3Path, "file");
      await client.sendProactiveMessage(target, "sampleFile", {
        mediaId,
        fileName: "voice.mp3",
        fileType: "mp3",
      });
      return {
        delivery: "audio_file",
        ...(durationMs !== null ? { durationMs } : {}),
        voice: synth.voice,
        note:
          durationMs !== null && durationMs > 58_000
            ? "语音时长超过钉钉 58 秒原生语音上限，已自动降级为 MP3 文件附件发送"
            : "未检测到可用 ffmpeg/ffprobe，已自动降级为 MP3 文件附件发送",
      };
    } finally {
      await fs.promises.unlink(mp3Path).catch(() => {});
      if (transcodedPath) {
        await fs.promises.unlink(transcodedPath).catch(() => {});
      }
    }
  }

  private resolveCredentials(): DingTalkBotCredentials | null {
    const creds = this.options.getCredentials ? this.options.getCredentials() : this.options.credentials;
    return creds ?? null;
  }

  private ensureClient(): DingTalkApiClient {
    const creds = this.resolveCredentials();
    if (!creds || !creds.clientId.trim() || !creds.clientSecret.trim()) {
      throw new Error("未配置钉钉机器人凭证 (clientId / clientSecret)");
    }
    if (!this.client || !this.client.matchesCredentials(creds)) {
      this.client = new DingTalkApiClient({
        credentials: creds,
        fetchImpl: this.fetchImpl,
        now: this.now,
        sendRetryDelayMs: this.sendRetryDelayMs,
      });
    }
    return this.client;
  }

  private isSessionWebhookValid(
    ctx: DingTalkConversationContext | null | undefined,
  ): ctx is DingTalkConversationContext & { sessionWebhook: string } {
    if (!ctx?.sessionWebhook) return false;
    if (
      typeof ctx.sessionWebhookExpiredTime === "number" &&
      ctx.sessionWebhookExpiredTime > 0 &&
      this.now() >= ctx.sessionWebhookExpiredTime
    ) {
      return false;
    }
    return true;
  }

  private isDuplicate(msgId?: string): boolean {
    if (!msgId) return false;
    if (this.seenMsgIds.has(msgId)) return true;
    this.seenMsgIds.add(msgId);
    if (this.seenMsgIds.size > DEDUP_CAPACITY) {
      const oldest = this.seenMsgIds.values().next().value;
      if (oldest !== undefined) this.seenMsgIds.delete(oldest);
    }
    return false;
  }

  private isCurrentGeneration(gen: number, signal: AbortSignal): boolean {
    return !this.stopped && gen === this.generation && !signal.aborted;
  }

  private async connectionLoop(gen: number, ac: AbortController): Promise<void> {
    let backoffMs = this.reconnectBaseDelayMs;
    this.log(`[bot:${this.botId}:dingtalk] 启动钉钉 Stream 长连接`);

    while (this.isCurrentGeneration(gen, ac.signal)) {
      try {
        const client = this.ensureClient();
        const ticket = await client.openStreamConnection(ac.signal);
        if (!this.isCurrentGeneration(gen, ac.signal)) break;

        const wsUrl = buildStreamWebSocketUrl(ticket);
        const session = await this.runWebSocketSession(wsUrl, client, gen, ac.signal);
        if (!this.isCurrentGeneration(gen, ac.signal)) break;

        if (session.opened && session.aliveMs >= this.stableConnectionResetMs) {
          backoffMs = this.reconnectBaseDelayMs;
        }
      } catch (err) {
        if (!this.isCurrentGeneration(gen, ac.signal)) break;
        this.wsConnected = false;
        this.lastError = err instanceof Error ? err.message : String(err);
        this.logError(
          `[bot:${this.botId}:dingtalk] Stream 连接异常，${backoffMs}ms 后重连: ${this.lastError}`,
        );
      }

      if (!this.isCurrentGeneration(gen, ac.signal)) break;
      await this.sleep(backoffMs, ac.signal);
      backoffMs = Math.min(backoffMs * 2, this.reconnectMaxDelayMs);
    }

    if (gen === this.generation) {
      this.wsConnected = false;
      this.loopRunning = false;
      if (this.connectAbortController === ac) {
        this.connectAbortController = null;
      }
    }
    this.log(`[bot:${this.botId}:dingtalk] 钉钉 Stream 长连接已停止`);
  }

  private runWebSocketSession(
    wsUrl: string,
    client: DingTalkApiClient,
    gen: number,
    signal: AbortSignal,
  ): Promise<{ opened: boolean; aliveMs: number }> {
    if (!this.isCurrentGeneration(gen, signal)) {
      return Promise.resolve({ opened: false, aliveMs: 0 });
    }

    return new Promise<{ opened: boolean; aliveMs: number }>((resolve, reject) => {
      let settled = false;
      let opened = false;
      let openedAt: number | null = null;
      const ws = this.createWebSocket(wsUrl);

      if (!this.isCurrentGeneration(gen, signal)) {
        try {
          ws.close(1000, "runner_stopped");
        } catch {
          /* ignore close errors */
        }
        resolve({ opened: false, aliveMs: 0 });
        return;
      }

      this.activeWs = ws;

      const onAbort = () => {
        try {
          ws.close(1000, "runner_stopped");
        } catch {
          /* ignore close errors */
        }
        finish();
      };

      const finish = (err?: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        if (this.activeWs === ws) {
          this.activeWs = null;
        }
        if (gen === this.generation) {
          this.wsConnected = false;
        }
        const aliveMs = opened && openedAt !== null ? Math.max(0, this.now() - openedAt) : 0;
        if (err !== undefined && !opened && !signal.aborted) {
          reject(err instanceof Error ? err : new Error(String(err)));
        } else {
          resolve({ opened, aliveMs });
        }
      };

      signal.addEventListener("abort", onAbort, { once: true });

      const markOpen = () => {
        if (!this.isCurrentGeneration(gen, signal)) {
          try {
            ws.close(1000, "runner_stopped");
          } catch {
            /* ignore close errors */
          }
          finish();
          return;
        }
        if (opened) return;
        opened = true;
        openedAt = this.now();
        this.wsConnected = true;
        this.lastError = undefined;
        this.log(`[bot:${this.botId}:dingtalk] Stream WebSocket 已连接`);
      };

      ws.addEventListener("open", () => {
        markOpen();
      });

      ws.addEventListener("message", (event) => {
        if (!this.isCurrentGeneration(gen, signal)) return;
        const rawText = decodeWsData(event.data);
        this.handleStreamFrameRaw(ws, rawText, client, () => {
          // Server requested graceful disconnect -> close active socket & resolve loop for re-ticket
          try {
            ws.close(1000, "server_disconnect");
          } catch {
            /* ignore */
          }
          finish();
        });
      });

      ws.addEventListener("error", (event) => {
        const errMsg =
          event instanceof Error
            ? event.message
            : typeof (event as { message?: unknown })?.message === "string"
              ? (event as { message: string }).message
              : "WebSocket error";
        if (gen === this.generation) {
          this.lastError = errMsg;
        }
        if (!opened) {
          finish(new Error(errMsg));
        }
      });

      ws.addEventListener("close", (event) => {
        if (this.isCurrentGeneration(gen, signal)) {
          this.log(
            `[bot:${this.botId}:dingtalk] Stream WebSocket 已断开 (code=${event?.code ?? 0})`,
          );
        }
        finish();
      });

      if (ws.readyState === WS_OPEN_STATE) {
        markOpen();
      }
    });
  }

  private handleStreamFrameRaw(
    ws: MinimalWebSocket,
    rawText: string,
    client: DingTalkApiClient,
    onDisconnectRequested: () => void,
  ): void {
    let frame: DingTalkStreamFrame;
    try {
      frame = JSON.parse(rawText) as DingTalkStreamFrame;
    } catch (err) {
      this.logError(`[bot:${this.botId}:dingtalk] 无法解析 Stream 帧 JSON: ${String(err)}`);
      return;
    }

    const topic = frame.headers?.topic ?? "";
    const messageId = frame.headers?.messageId ?? "";

    if (frame.type === "SYSTEM") {
      if (topic === "ping") {
        let echoData = frame.data ?? "{}";
        try {
          const parsed = JSON.parse(frame.data) as DingTalkSystemPingPayload;
          if (parsed && typeof parsed === "object") {
            echoData = frame.data;
          }
        } catch {
          /* keep raw frame.data */
        }

        const pong: DingTalkStreamAckFrame = {
          code: 200,
          headers: {
            contentType: "application/json",
            messageId,
          },
          message: "OK",
          data: echoData,
        };
        this.safeSendFrame(ws, pong);
        return;
      }

      if (topic === "disconnect") {
        this.log(`[bot:${this.botId}:dingtalk] 收到钉钉服务端 disconnect 通知，准备重新换取 ticket 重连`);
        onDisconnectRequested();
        return;
      }
      return;
    }

    if (frame.type === "CALLBACK") {
      // Immediately send Stream ACK frame first to prevent DingTalk server timeout & re-delivery
      const ack: DingTalkStreamAckFrame = {
        code: 200,
        headers: {
          contentType: "application/json",
          messageId,
        },
        message: "OK",
        data: JSON.stringify({ response: null }),
      };
      this.safeSendFrame(ws, ack);

      if (topic !== DINGTALK_BOT_MESSAGE_TOPIC) {
        return;
      }

      let payload: DingTalkBotMessagePayload;
      try {
        payload = JSON.parse(frame.data) as DingTalkBotMessagePayload;
      } catch (err) {
        this.logError(`[bot:${this.botId}:dingtalk] 无法解析机器人消息 data: ${String(err)}`);
        return;
      }

      // Synchronous dedup & allowlist checks before spawning async media/agent handling
      if (this.isDuplicate(payload.msgId)) {
        return;
      }

      if (!this.isAllowedByAllowlist(payload)) {
        return;
      }

      const sender = (payload.senderStaffId || payload.senderId || "").trim();
      if (!sender) {
        return;
      }

      const msgContext: DingTalkConversationContext = {
        sessionWebhook: payload.sessionWebhook,
        sessionWebhookExpiredTime: payload.sessionWebhookExpiredTime,
        conversationType: payload.conversationType,
        senderStaffId: payload.senderStaffId,
        senderId: payload.senderId,
        conversationId: payload.conversationId,
      };
      this.lastContext = msgContext;

      void this.processBotMessage(sender, payload, msgContext, client);
    }
  }

  private safeSendFrame(ws: MinimalWebSocket, frame: DingTalkStreamAckFrame): void {
    try {
      ws.send(JSON.stringify(frame));
    } catch (err) {
      this.logError(`[bot:${this.botId}:dingtalk] 回发 Stream 帧失败: ${String(err)}`);
    }
  }

  private isAllowedByAllowlist(payload: DingTalkBotMessagePayload): boolean {
    const entries = this.getAllowlist()
      .map((item) => item.trim())
      .filter(Boolean);
    if (entries.length === 0) return true;

    const allowSet = new Set(entries);
    const candidates = [payload.senderStaffId, payload.senderId, payload.conversationId].filter(
      (v): v is string => Boolean(v && v.trim()),
    );
    const hit = candidates.some((id) => allowSet.has(id.trim()));
    if (!hit) {
      this.log(
        `[bot:${this.botId}:dingtalk] 忽略未命中白名单的消息: staffId=${payload.senderStaffId ?? "-"} senderId=${payload.senderId ?? "-"} conv=${payload.conversationId ?? "-"}`,
      );
      return false;
    }
    return true;
  }

  private async processBotMessage(
    sender: string,
    payload: DingTalkBotMessagePayload,
    msgContext: DingTalkConversationContext,
    client: DingTalkApiClient,
  ): Promise<void> {
    try {
      const content = await extractDingTalkInboundContent(
        payload,
        this.options.mediaDir,
        client,
        (m) => this.log(`[bot:${this.botId}:dingtalk] ${m}`),
        (m) => this.logError(`[bot:${this.botId}:dingtalk] ${m}`),
      );
      if (!content || this.stopped) return;

      await this.options.onInboundMessage(sender, content, async (replyText) => {
        const cleaned = replyText.trim();
        if (!cleaned || this.stopped) return;
        await this.replyWithContext(cleaned, msgContext);
      });
    } catch (err) {
      this.logError(`[bot:${this.botId}:dingtalk] 处理或回复入站消息失败: ${String(err)}`);
    }
  }

  private async replyWithContext(
    replyText: string,
    ctx: DingTalkConversationContext,
  ): Promise<void> {
    if (this.options.isLocked?.()) throw AppError.locked("Hub 当前已锁定，禁止钉钉出站回复");
    const client = this.ensureClient();
    if (this.isSessionWebhookValid(ctx)) {
      try {
        await client.replyViaSessionWebhook(ctx.sessionWebhook, replyText, "回复");
        return;
      } catch (err) {
        this.logError(
          `[bot:${this.botId}:dingtalk] sessionWebhook 回复失败，回退主动消息 OpenAPI: ${String(err)}`,
        );
      }
    }

    const target = resolveDingTalkSendTarget(undefined, ctx);
    await client.sendProactiveMarkdown(target, replyText, "回复");
  }

  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0 || this.stopped || signal?.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        if (this.wakeSleep === done) {
          this.wakeSleep = null;
        }
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wakeSleep = done;
      signal?.addEventListener("abort", done, { once: true });
    });
  }
}
