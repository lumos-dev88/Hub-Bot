/**
 * Hub-Bot — Per-Bot DingTalk Stream Channel Types
 *
 * Protocol types for DingTalk Open Platform Enterprise Internal Bot
 * Stream Mode (WebSocket long connection, zero public IP required).
 */

import type { DingTalkBotCredentials } from "../../bots/types.js";
import type { TtsService } from "../../services/tts.js";
import type { ChannelInboundCallback } from "../contract.js";

export interface MinimalMessageEvent {
  readonly data: unknown;
}

export interface MinimalCloseEvent {
  readonly code?: number;
  readonly reason?: string;
}

/**
 * Minimal WebSocket contract compatible with standard global `WebSocket`
 * (Bun / Node 22+ / WHATWG) and lightweight in-memory test doubles.
 */
export interface MinimalWebSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: (event: unknown) => void): void;
  addEventListener(type: "message", listener: (event: MinimalMessageEvent) => void): void;
  addEventListener(type: "close", listener: (event: MinimalCloseEvent) => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
}

export interface DingTalkStreamHeaders {
  appId?: string;
  connectionId?: string;
  contentType?: string;
  messageId?: string;
  time?: string;
  topic?: string;
  [key: string]: string | undefined;
}

export interface DingTalkStreamFrame {
  specVersion?: string;
  type: "SYSTEM" | "CALLBACK" | "EVENT" | string;
  headers: DingTalkStreamHeaders;
  data: string;
}

export interface DingTalkStreamAckFrame {
  code: number;
  headers: {
    contentType: string;
    messageId: string;
  };
  message: string;
  data: string;
}

export interface DingTalkSystemPingPayload {
  opaque?: string;
}

export interface DingTalkRichTextElement {
  type?: "text" | "picture" | "at" | string;
  text?: string;
  downloadCode?: string;
  pictureDownloadCode?: string;
  atName?: string;
  userId?: string;
}

export interface DingTalkInboundMessageContent {
  downloadCode?: string;
  fileName?: string;
  recognition?: string;
  duration?: number;
  videoType?: string;
  richText?: DingTalkRichTextElement[];
  [key: string]: unknown;
}

/**
 * Payload inside `frame.data` for CALLBACK topic `/v1.0/im/bot/messages/get`.
 */
export interface DingTalkBotMessagePayload {
  msgId?: string;
  msgtype?: "text" | "richText" | "picture" | "audio" | "video" | "file" | string;
  createAt?: number;
  /** "1" = 1:1 direct chat, "2" = group chat */
  conversationType?: "1" | "2" | string;
  conversationId?: string;
  conversationTitle?: string;
  senderId?: string;
  senderNick?: string;
  senderCorpId?: string;
  senderStaffId?: string;
  chatbotUserId?: string;
  chatbotCorpId?: string;
  robotCode?: string;
  sessionWebhook?: string;
  sessionWebhookExpiredTime?: number;
  text?: {
    content?: string;
  };
  content?: DingTalkInboundMessageContent;
  /** Fallback top-level fields observed in some payload variants */
  downloadCode?: string;
  richText?: DingTalkRichTextElement[];
}

export interface DingTalkConversationContext {
  sessionWebhook?: string;
  sessionWebhookExpiredTime?: number;
  conversationType?: "1" | "2" | string;
  senderStaffId?: string;
  senderId?: string;
  conversationId?: string;
}

export type DingTalkSendTarget =
  | { kind: "group"; openConversationId: string }
  | { kind: "user"; userId: string };

export interface DingTalkGatewayTicket {
  endpoint: string;
  ticket: string;
}

export interface BotDingTalkRunnerOptions {
  botId: string;
  /** Static credentials or dynamic credential getter (e.g. from BotStore). */
  credentials?: DingTalkBotCredentials;
  getCredentials?: () => DingTalkBotCredentials | null | undefined;
  /** Isolated per-bot directory for downloaded inbound media files. */
  mediaDir: string;
  /** Returns current allowlist entries (`senderStaffId` / `senderId` / `conversationId`). Empty = allow all. */
  getAllowlist?: () => string[];
  onInboundMessage: ChannelInboundCallback;
  log?: (msg: string) => void;
  logError?: (msg: string) => void;
  /** Injectable fetch implementation for hermetic testing. */
  fetchImpl?: typeof fetch;
  /** Injectable WebSocket factory for hermetic Stream frame testing. */
  createWebSocket?: (url: string) => MinimalWebSocket;
  /** Optional Hub emergency lock predicate; blocks outbound sendText/sendFile/reply when true. */
  isLocked?: () => boolean;
  /** Optional built-in TTS engine for `sendVoice`. */
  tts?: TtsService;
  /** Override base reconnect backoff delay in ms (default 2000). */
  reconnectBaseDelayMs?: number;
  /** Override max reconnect backoff delay in ms (default 30000). */
  reconnectMaxDelayMs?: number;
  /** Minimum alive duration in ms before resetting reconnect backoff on disconnect (default 15000). */
  stableConnectionResetMs?: number;
  /** Override transient network send retry delay in ms (default SEND_RETRY_DELAY_MS = 3000). */
  sendRetryDelayMs?: number;
  /** Override clock for deterministic expiry tests. */
  now?: () => number;
}
