/**
 * Hub-Bot — Per-Bot Feishu / Lark Channel Types
 */

import type { FeishuBotCredentials } from "../../bots/types.js";
import type { TtsService } from "../../services/tts.js";
import type { ChannelInboundCallback } from "../contract.js";

export type FeishuReceiveIdType = "chat_id" | "open_id" | "union_id";

export interface FeishuMediaResourceResponse {
  writeFile: (filePath: string) => Promise<unknown>;
}

export interface FeishuImageUploadResult {
  image_key?: string;
  data?: {
    image_key?: string;
  };
}

export interface FeishuFileUploadResult {
  file_key?: string;
  data?: {
    file_key?: string;
  };
}

export interface FeishuImClient {
  im: {
    v1: {
      message: {
        create: (payload: {
          params: { receive_id_type: FeishuReceiveIdType };
          data: {
            receive_id: string;
            msg_type: string;
            content: string;
            uuid?: string;
          };
        }) => Promise<unknown>;
      };
      image: {
        create: (payload: {
          data: {
            image_type: "message" | "avatar";
            image: Buffer;
          };
        }) => Promise<FeishuImageUploadResult | null>;
      };
      file: {
        create: (payload: {
          data: {
            file_type: "opus" | "mp4" | "pdf" | "doc" | "xls" | "ppt" | "stream";
            file_name: string;
            duration?: number;
            file: Buffer;
          };
        }) => Promise<FeishuFileUploadResult | null>;
      };
      messageResource: {
        get: (payload: {
          params: { type: "image" | "file" };
          path: { message_id: string; file_key: string };
        }) => Promise<FeishuMediaResourceResponse>;
      };
    };
  };
}

export type FeishuInboundEventHandler = (data: Record<string, unknown>) => Promise<void> | void;

export interface FeishuSdkBundle {
  client: FeishuImClient;
  startWs: (onReceiveMessage: FeishuInboundEventHandler) => Promise<void>;
  stopWs: () => Promise<void> | void;
}

export type FeishuSdkFactory = (
  creds: FeishuBotCredentials,
) => Promise<FeishuSdkBundle> | FeishuSdkBundle;

export interface BotFeishuRunnerOptions {
  botId: string;
  getCredentials: () => FeishuBotCredentials | null;
  getAllowlist: () => string[];
  mediaDir: string;
  onInboundMessage: ChannelInboundCallback;
  log: (msg: string) => void;
  logError: (msg: string) => void;
  resolveAsr?: (audioPath: string) => Promise<string | null>;
  sdkFactory?: FeishuSdkFactory;
  /** Optional override for transient network retry delay (defaults to SEND_RETRY_DELAY_MS). */
  sendRetryDelayMs?: number;
  /** Optional Hub emergency lock predicate; blocks outbound sendText/sendFile when true. */
  isLocked?: () => boolean;
  /** Optional built-in TTS engine for `sendVoice`. */
  tts?: TtsService;
}
