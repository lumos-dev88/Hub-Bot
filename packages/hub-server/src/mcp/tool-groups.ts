/**
 * Hub-Bot — Per-Bot MCP Tool Groups Registry
 *
 * Dynamically mounts cohesive tool packs per Bot based on bound channels:
 *   - `hub-core` (always mounted): `send_channel_reply`, `restart_hub`, `get_chat_history`
 *   - `devtailor` (mounted when Bot has >= 1 paired DevTailor device): all 19 browser tools
 *   - `wechat` (mounted when Bot has a bound WeChat account): `wechat_send_file`, `wechat_send_voice`
 *   - `dingtalk` (mounted when Bot has bound DingTalk credentials): `dingtalk_send_file`
 *   - `feishu` (mounted when Bot has bound Feishu credentials): `feishu_send_file`
 */

import fs from "node:fs";
import path from "node:path";
import { isLocked } from "../core/config.js";
import { validateOutboundLocalFilePath } from "../core/media-guard.js";
import { sendTtsAsMp3File, uploadAndSendMedia } from "../channels/wechat/media.js";
import { RESTART_HUB_TOOL, type HubRestartRequest, type HubRestartResponse } from "../bots/hub-restart.js";
import type { BotRuntimeManager, BrowserToolsProvider } from "../bots/manager.js";
import type { BotChannelType } from "../bots/types.js";

export interface BotMcpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface BotMcpToolCallResult {
  isError?: boolean;
  content: Array<{ type: string; text?: string; [key: string]: unknown }>;
}

export interface BotToolContext {
  botId: string;
  manager: BotRuntimeManager;
  restartHandler: (req: HubRestartRequest) => HubRestartResponse;
  browserTools?: BrowserToolsProvider | null;
  sendWechatFile?: typeof uploadAndSendMedia;
  sendWechatVoice?: typeof sendTtsAsMp3File;
  isHubLocked?: () => boolean;
}

export type BotToolGroupId = "hub-core" | BotChannelType;

export interface BotToolGroup {
  id: BotToolGroupId;
  label: string;
  alwaysEnabled?: boolean;
  channelType?: BotChannelType;
  listTools: (ctx: BotToolContext) => BotMcpToolDefinition[];
  callTool: (
    ctx: BotToolContext,
    name: string,
    args: Record<string, unknown>,
  ) => Promise<BotMcpToolCallResult | null>;
}

export const SEND_CHANNEL_REPLY_TOOL: BotMcpToolDefinition = {
  name: "send_channel_reply",
  description:
    "向当前会话来源的外部通道（如 DevTailor 浏览器侧边栏、微信、钉钉、飞书）发送一条简短的人话消息（如中途进度或最终结论，尽量简洁）。不要把原始终端输出、长日志、整段代码或长表格直接塞进外部通道；完整细节留在主输出即可。",
  inputSchema: {
    type: "object",
    properties: {
      text: {
        type: "string",
        description: "要发给用户的简洁回复正文",
      },
    },
    required: ["text"],
  },
};

export const GET_CHAT_HISTORY_TOOL: BotMcpToolDefinition = {
  name: "get_chat_history",
  description:
    "主动拉取当前 Bot 最近 N 条本地聊天历史（只读，不向外部发消息），用于新会话或上下文压缩后快速回溯用户此前说过什么。",
  inputSchema: {
    type: "object",
    properties: {
      limit: {
        type: "number",
        description: "拉取条数，默认 30，最大 200",
      },
      channel: {
        type: "string",
        description: "可选：按渠道过滤（如 wechat、dingtalk、feishu、devtailor、dashboard）",
      },
    },
  },
};

export const WECHAT_SEND_FILE_TOOL: BotMcpToolDefinition = {
  name: "wechat_send_file",
  description:
    "通过当前 Bot 绑定的微信账号向用户发送图片或文件（如网页截图、报告文件等）。本地路径须位于 Hub sendable 目录、DevTailor 截图目录或本 Bot 媒体目录下；也支持 http/https URL。",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "本地文件路径（sendable / devtailor images / bot media 下）或 http(s) URL",
      },
    },
    required: ["path"],
  },
};

export const WECHAT_SEND_VOICE_TOOL: BotMcpToolDefinition = {
  name: "wechat_send_voice",
  description:
    "通过当前 Bot 绑定的微信账号发送语音消息（依赖 Hub TTS Hook 合成音频后作为附件发出）。",
  inputSchema: {
    type: "object",
    properties: {
      text: {
        type: "string",
        description: "要合成为语音的中文/英文文本",
      },
    },
    required: ["text"],
  },
};

export const DINGTALK_SEND_FILE_TOOL: BotMcpToolDefinition = {
  name: "dingtalk_send_file",
  description:
    "通过当前 Bot 绑定的钉钉机器人向当前或指定会话发送图片或文件。本地路径须位于 Hub sendable 目录、DevTailor 截图目录或本 Bot 媒体目录下。",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "本地文件路径或 http(s) 图片 URL",
      },
      to: {
        type: "string",
        description: "可选：目标会话 ID 或用户 staffId，省略则发给最近一次交互会话",
      },
    },
    required: ["path"],
  },
};

export const FEISHU_SEND_FILE_TOOL: BotMcpToolDefinition = {
  name: "feishu_send_file",
  description:
    "通过当前 Bot 绑定的飞书应用向当前或指定会话发送图片或文件。本地路径须位于 Hub sendable 目录、DevTailor 截图目录或本 Bot 媒体目录下。",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "本地文件路径",
      },
      to: {
        type: "string",
        description: "可选：飞书 chat_id (oc_*) 或 open_id (ou_*)，省略则发给最近一次交互会话",
      },
    },
    required: ["path"],
  },
};

export function isChannelBoundForBot(
  manager: BotRuntimeManager,
  botId: string,
  channelType: BotChannelType,
): boolean {
  switch (channelType) {
    case "devtailor":
      return manager.store.listDevTailorDevices(botId).length > 0;
    case "wechat":
      return Boolean(manager.store.getWechatAccount(botId));
    case "dingtalk":
      return Boolean(manager.store.getDingTalkCredentials(botId));
    case "feishu":
      return Boolean(manager.store.getFeishuCredentials(botId));
    default:
      return false;
  }
}

const HUB_CORE_GROUP: BotToolGroup = {
  id: "hub-core",
  label: "Hub 核心工具",
  alwaysEnabled: true,
  listTools: () => [SEND_CHANNEL_REPLY_TOOL, RESTART_HUB_TOOL, GET_CHAT_HISTORY_TOOL],
  async callTool(ctx, name, args) {
    if (name === "send_channel_reply") {
      const text = typeof args.text === "string" ? args.text.trim() : "";
      if (!text) {
        return {
          isError: true,
          content: [{ type: "text", text: "text 不能为空" }],
        };
      }
      try {
        const outcome = await ctx.manager.deliverToolReply(ctx.botId, text);
        return { content: [{ type: "text", text: outcome.note }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `发送失败: ${String(err)}` }],
        };
      }
    }

    if (name === "restart_hub") {
      const result = ctx.restartHandler({
        confirm: args.confirm === true,
        reason: typeof args.reason === "string" ? args.reason : "",
        sync: args.sync === true,
        sourceDir: typeof args.sourceDir === "string" ? args.sourceDir : undefined,
        botId: ctx.botId,
        originChannel: ctx.manager.getActiveTurnChannel(ctx.botId),
        resumePrompt: typeof args.resumePrompt === "string" ? args.resumePrompt : undefined,
        autoResume: typeof args.autoResume === "boolean" ? args.autoResume : undefined,
        ...(ctx.manager.hasActiveTurn(ctx.botId) ? { delayMs: 3_000 } : {}),
        notifyWechat: ctx.manager.getWechatNotifyTarget(ctx.botId),
      });
      if (result.accepted) {
        ctx.manager.markRestartRequested(ctx.botId);
      }
      return {
        ...(result.accepted ? {} : { isError: true }),
        content: [{ type: "text", text: result.message }],
      };
    }

    if (name === "get_chat_history") {
      const rawLimit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.floor(args.limit) : 30;
      const limit = Math.max(1, Math.min(200, rawLimit));
      const channelFilter = typeof args.channel === "string" ? args.channel.trim().toLowerCase() : "";
      const all = ctx.manager.store.listMessages(ctx.botId, 200);
      const filtered = channelFilter
        ? all.filter((m) => (m.channel || "").toLowerCase() === channelFilter)
        : all;
      const slice = filtered.slice(-limit);
      if (slice.length === 0) {
        return {
          content: [{ type: "text", text: channelFilter ? `渠道 ${channelFilter} 暂无历史消息` : "当前 Bot 暂无历史消息" }],
        };
      }
      const lines = slice.map((m) => {
        const ts = m.ts ? m.ts.slice(0, 19).replace("T", " ") : "";
        const body = (m.text || "").replace(/\s+/g, " ").trim().slice(0, 300);
        return `[${ts}] [${m.channel}] ${m.role}(${m.sender}): ${body || "(无正文)"}`;
      });
      return { content: [{ type: "text", text: lines.join("\n") }] };
    }

    return null;
  },
};

function resolveBrowserTools(ctx: BotToolContext): BrowserToolsProvider | null {
  if (ctx.browserTools !== undefined) return ctx.browserTools;
  return ctx.manager.getDevTailorBrowserTools();
}

const DEVTAILOR_GROUP: BotToolGroup = {
  id: "devtailor",
  label: "DevTailor 浏览器工具",
  channelType: "devtailor",
  listTools: (ctx) => {
    const browserTools = resolveBrowserTools(ctx)?.list() ?? [];
    return browserTools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema as Record<string, unknown>,
    }));
  },
  async callTool(ctx, name, args) {
    const browserTools = resolveBrowserTools(ctx);
    if (!browserTools || !browserTools.list().some((d) => d.name === name)) {
      return null;
    }
    const lockedCheck = ctx.isHubLocked ?? isLocked;
    if (lockedCheck()) {
      return { isError: true, content: [{ type: "text", text: "Hub 已锁定，浏览器工具不可用" }] };
    }
    try {
      return (await browserTools.call(name, args)) as BotMcpToolCallResult;
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: `浏览器工具调用失败: ${String(err)}` }],
      };
    }
  },
};

const WECHAT_GROUP: BotToolGroup = {
  id: "wechat",
  label: "微信渠道工具",
  channelType: "wechat",
  listTools: () => [WECHAT_SEND_FILE_TOOL, WECHAT_SEND_VOICE_TOOL],
  async callTool(ctx, name, args) {
    if (name !== "wechat_send_file" && name !== "wechat_send_voice") {
      return null;
    }

    const lockedCheck = ctx.isHubLocked ?? isLocked;
    if (lockedCheck()) {
      return { isError: true, content: [{ type: "text", text: "Hub 已锁定，禁止通过微信外发内容" }] };
    }

    const target = ctx.manager.getWechatNotifyTarget(ctx.botId);
    if (!target) {
      return { isError: true, content: [{ type: "text", text: "当前 Bot 未绑定可用的微信账号或接收者" }] };
    }

    const mediaDir = ctx.manager.store.mediaDir(ctx.botId);
    fs.mkdirSync(mediaDir, { recursive: true, mode: 0o700 });

    if (name === "wechat_send_file") {
      const rawPath = typeof args.path === "string" ? args.path.trim() : "";
      if (!rawPath) {
        return { isError: true, content: [{ type: "text", text: "path 不能为空" }] };
      }
      const isRemoteUrl = /^https?:\/\//i.test(rawPath);
      let resolvedTarget = rawPath;
      if (!isRemoteUrl) {
        const checked = validateOutboundLocalFilePath(rawPath, ctx.manager.store.hubDir, mediaDir);
        if (!checked.ok) {
          return { isError: true, content: [{ type: "text", text: checked.error }] };
        }
        resolvedTarget = checked.realPath;
      }
      try {
        const sendFile = ctx.sendWechatFile ?? uploadAndSendMedia;
        await sendFile(target.baseUrl, target.token, target.toUserId, resolvedTarget, target.contextToken, mediaDir);
        const displayName = isRemoteUrl ? rawPath : path.basename(resolvedTarget);
        return { content: [{ type: "text", text: `已通过微信发送文件: ${displayName}` }] };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: `微信发送文件失败: ${String(err)}` }] };
      }
    }

    const text = typeof args.text === "string" ? args.text.trim() : "";
    if (!text) {
      return { isError: true, content: [{ type: "text", text: "text 不能为空" }] };
    }
    try {
      const sendVoice = ctx.sendWechatVoice ?? sendTtsAsMp3File;
      await sendVoice(target.baseUrl, target.token, target.toUserId, text, target.contextToken, mediaDir);
      return { content: [{ type: "text", text: "已通过微信发送语音消息" }] };
    } catch (err) {
      return { isError: true, content: [{ type: "text", text: `微信发送语音失败: ${String(err)}` }] };
    }
  },
};

const DINGTALK_GROUP: BotToolGroup = {
  id: "dingtalk",
  label: "钉钉渠道工具",
  channelType: "dingtalk",
  listTools: () => [DINGTALK_SEND_FILE_TOOL],
  async callTool(ctx, name, args) {
    if (name !== "dingtalk_send_file") return null;

    const lockedCheck = ctx.isHubLocked ?? isLocked;
    if (lockedCheck()) {
      return { isError: true, content: [{ type: "text", text: "Hub 已锁定，禁止通过钉钉外发内容" }] };
    }

    const rawPath = typeof args.path === "string" ? args.path.trim() : "";
    if (!rawPath) {
      return { isError: true, content: [{ type: "text", text: "path 不能为空" }] };
    }
    const to = typeof args.to === "string" && args.to.trim() ? args.to.trim() : undefined;
    const mediaDir = ctx.manager.store.mediaDir(ctx.botId);
    fs.mkdirSync(mediaDir, { recursive: true, mode: 0o700 });

    const isRemoteUrl = /^https?:\/\//i.test(rawPath);
    let resolvedTarget = rawPath;
    if (!isRemoteUrl) {
      const checked = validateOutboundLocalFilePath(rawPath, ctx.manager.store.hubDir, mediaDir);
      if (!checked.ok) {
        return { isError: true, content: [{ type: "text", text: checked.error }] };
      }
      resolvedTarget = checked.realPath;
    }

    try {
      await ctx.manager.sendChannelFile(ctx.botId, "dingtalk", resolvedTarget, to);
      const displayName = isRemoteUrl ? rawPath : path.basename(resolvedTarget);
      return { content: [{ type: "text", text: `已通过钉钉发送文件: ${displayName}` }] };
    } catch (err) {
      return { isError: true, content: [{ type: "text", text: `钉钉发送文件失败: ${String(err)}` }] };
    }
  },
};

const FEISHU_GROUP: BotToolGroup = {
  id: "feishu",
  label: "飞书渠道工具",
  channelType: "feishu",
  listTools: () => [FEISHU_SEND_FILE_TOOL],
  async callTool(ctx, name, args) {
    if (name !== "feishu_send_file") return null;

    const lockedCheck = ctx.isHubLocked ?? isLocked;
    if (lockedCheck()) {
      return { isError: true, content: [{ type: "text", text: "Hub 已锁定，禁止通过飞书外发内容" }] };
    }

    const rawPath = typeof args.path === "string" ? args.path.trim() : "";
    if (!rawPath) {
      return { isError: true, content: [{ type: "text", text: "path 不能为空" }] };
    }
    const to = typeof args.to === "string" && args.to.trim() ? args.to.trim() : undefined;
    const mediaDir = ctx.manager.store.mediaDir(ctx.botId);
    fs.mkdirSync(mediaDir, { recursive: true, mode: 0o700 });

    const checked = validateOutboundLocalFilePath(rawPath, ctx.manager.store.hubDir, mediaDir);
    if (!checked.ok) {
      return { isError: true, content: [{ type: "text", text: checked.error }] };
    }

    try {
      await ctx.manager.sendChannelFile(ctx.botId, "feishu", checked.realPath, to);
      return { content: [{ type: "text", text: `已通过飞书发送文件: ${path.basename(checked.realPath)}` }] };
    } catch (err) {
      return { isError: true, content: [{ type: "text", text: `飞书发送文件失败: ${String(err)}` }] };
    }
  },
};

export const BOT_TOOL_GROUPS: readonly BotToolGroup[] = [
  HUB_CORE_GROUP,
  DEVTAILOR_GROUP,
  WECHAT_GROUP,
  DINGTALK_GROUP,
  FEISHU_GROUP,
];

export function isToolGroupEnabledForBot(ctx: BotToolContext, group: BotToolGroup): boolean {
  if (group.alwaysEnabled) return true;
  if (!group.channelType) return false;
  return isChannelBoundForBot(ctx.manager, ctx.botId, group.channelType);
}

export function resolveActiveToolGroups(ctx: BotToolContext): BotToolGroup[] {
  return BOT_TOOL_GROUPS.filter((group) => isToolGroupEnabledForBot(ctx, group));
}

export function listToolsForBot(ctx: BotToolContext): BotMcpToolDefinition[] {
  const seen = new Set<string>();
  const tools: BotMcpToolDefinition[] = [];
  for (const group of resolveActiveToolGroups(ctx)) {
    for (const tool of group.listTools(ctx)) {
      if (seen.has(tool.name)) continue;
      seen.add(tool.name);
      tools.push(tool);
    }
  }
  return tools;
}

export async function callToolForBot(
  ctx: BotToolContext,
  name: string,
  args: Record<string, unknown>,
): Promise<BotMcpToolCallResult | null> {
  for (const group of resolveActiveToolGroups(ctx)) {
    const result = await group.callTool(ctx, name, args);
    if (result !== null) return result;
  }
  return null;
}

export function summarizeBotToolGroups(ctx: BotToolContext): Array<{
  id: BotToolGroupId;
  label: string;
  enabled: boolean;
  toolCount: number;
}> {
  return BOT_TOOL_GROUPS.map((group) => {
    const enabled = isToolGroupEnabledForBot(ctx, group);
    return {
      id: group.id,
      label: group.label,
      enabled,
      toolCount: enabled ? group.listTools(ctx).length : 0,
    };
  });
}
