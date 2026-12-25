/**
 * Hub-Bot — Per-Bot Channel Runner Contract
 *
 * Every external IM channel bound to a Bot (WeChat, DingTalk, Feishu) implements
 * `BotChannelRunner`. Unlike legacy global singleton plugins, runners are instantiated
 * per `(botId, channelType)` with isolated credentials, allowlists, media directories,
 * and connection lifecycles.
 */

import type { BotChannelType } from "../bots/types.js";

export const SEND_RETRY_DELAY_MS = 3_000;

export function isNetworkError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  return /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UND_ERR_SOCKET|fetch failed|network|socket hang up|aborted|timeout/i.test(
    msg,
  );
}

export interface ChannelRunnerStatus {
  connected: boolean;
  lastError?: string;
  detail?: string;
}

export type ChannelReplySink = (replyText: string, messageId?: string) => Promise<void> | void;

export type ChannelInboundCallback = (
  senderId: string,
  text: string,
  replySink: ChannelReplySink,
) => Promise<void>;

export interface ChannelVoiceSendOptions {
  text: string;
  to?: string;
  voice?: string;
  speechRate?: number;
}

export interface ChannelVoiceSendResult {
  delivery: "native_voice" | "audio_file";
  durationMs?: number;
  voice: string;
  note: string;
}

export interface BotChannelRunner {
  readonly botId: string;
  readonly channelType: Exclude<BotChannelType, "devtailor">;
  readonly status: ChannelRunnerStatus;
  start(): Promise<void> | void;
  stop(): Promise<void> | void;
  /** Proactive text send to a target (or most recent conversation target when `to` is omitted). */
  sendText?(text: string, to?: string): Promise<void>;
  /** Proactive file/image send to a target (or most recent conversation target when `to` is omitted). */
  sendFile?(filePath: string, to?: string): Promise<void>;
  /** Proactive voice synthesis and send to a target (or most recent conversation target when `to` is omitted). */
  sendVoice?(opts: ChannelVoiceSendOptions): Promise<ChannelVoiceSendResult>;
}
