/**
 * Hub-Bot — Per-Bot DingTalk Stream Channel Public Exports
 */

export {
  buildStreamWebSocketUrl,
  DINGTALK_API_BASE,
  DINGTALK_BOT_MESSAGE_TOPIC,
  DINGTALK_OAPI_BASE,
  DINGTALK_STREAM_UA,
  DingTalkApiClient,
  type DingTalkApiClientOptions,
  extractMarkdownTitle,
  isImageFilePath,
} from "./client.js";

export {
  BotDingTalkRunner,
  extractDingTalkInboundContent,
  resolveDingTalkSendTarget,
} from "./runner.js";

export type {
  BotDingTalkRunnerOptions,
  DingTalkBotMessagePayload,
  DingTalkConversationContext,
  DingTalkGatewayTicket,
  DingTalkInboundMessageContent,
  DingTalkRichTextElement,
  DingTalkSendTarget,
  DingTalkStreamAckFrame,
  DingTalkStreamFrame,
  DingTalkStreamHeaders,
  DingTalkSystemPingPayload,
  MinimalCloseEvent,
  MinimalMessageEvent,
  MinimalWebSocket,
} from "./types.js";
