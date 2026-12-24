/**
 * Forge Hub — Bot MCP Tool Groups Registry
 *
 * Organizes per-Bot MCP tools into cohesive packs ("groups") mounted automatically
 * based on channel bindings:
 *   - `hub-core` (always mounted): `send_channel_reply`, `restart_hub`, `get_chat_history`
 *   - `devtailor` (mounted when the Bot has >= 1 paired DevTailor device): all 19 browser tools
 *   - `wechat` (mounted when the Bot has a bound WeChat account): `wechat_send_file`, `wechat_send_voice`
 *   - `feishu` / `telegram`: reserved channel-scoped packs for future channel-specific tools
 *
 * Because mounting is bound to the Bot (not the current message's inbound channel),
 * a Bot paired with both WeChat and DevTailor can drive DevTailor browser tools from WeChat
 * and send screenshots back to WeChat seamlessly, while a Bot without DevTailor never
 * bloats its context with browser tools.
 */

import fs from "node:fs";
import path from "node:path";
import { isLocked } from "../config.js";
import { getActiveDevTailorPlugin } from "../channels/devtailor/runtime.js";
import { sendTtsAsMp3File, uploadAndSendMedia } from "../channels/wechat-media.js";
import { RESTART_HUB_TOOL, type HubRestartRequest, type HubRestartResponse } from "./hub-restart.js";
import type { BotRuntimeManager } from "./manager.js";
import type { BotChannelType } from "./types.js";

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
    "向当前会话来源的外部通道（如 DevTailor 浏览器侧边栏、微信、飞书、Telegram）发送一条简短的人话消息（如中途进度或最终结论，尽量简洁）。不要把原始终端输出、长日志、整段代码或长表格直接塞进外部通道；完整细节留在主输出即可。",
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
        description: "可选：按渠道过滤（如 wechat、devtailor、dashboard）",
      },
    },
  },
};

export const WECHAT_SEND_FILE_TOOL: BotMcpToolDefinition = {
  name: "wechat_send_file",
  description:
    "通过当前 Bot 绑定的微信账号向用户发送图片或文件（如 DevTailor 网页截图、报告文件等）。本地路径须位于 Hub sendable 目录、DevTailor 截图目录或本 Bot 媒体目录下；也支持 http/https URL。",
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
    case "feishu":
      return Boolean(manager.store.getChannelCredentials(botId, "feishu"));
    case "telegram":
      return Boolean(manager.store.getChannelCredentials(botId, "telegram"));
    case "imessage":
      return false;
    default:
      return false;
  }
}

function validateOutboundLocalFilePath(
  filePath: string,
  hubDir: string,
  botMediaDir: string,
): { ok: true; realPath: string } | { ok: false; error: string } {
  const allowedRoots = [
    path.join(hubDir, "sendable"),
    path.join(hubDir, "devtailor", "images"),
    botMediaDir,
  ];
  for (const root of allowedRoots) {
    fs.mkdirSync(root, { recursive: true });
  }
  let realPath: string;
  try {
    realPath = fs.realpathSync(filePath);
  } catch (err) {
    return { ok: false, error: `文件不存在或无法访问: ${String(err)}` };
  }
  const stat = fs.statSync(realPath);
  if (!stat.isFile()) {
    return { ok: false, error: "path 必须指向具体文件，不能是目录" };
  }
  const allowed = allowedRoots.some((root) => {
    try {
      const realRoot = fs.realpathSync(root);
      return realPath.startsWith(realRoot + path.sep);
    } catch {
      return false;
    }
  });
  if (!allowed) {
    return {
      ok: false,
      error: `安全拦截：本地文件必须位于 ${path.join(hubDir, "sendable")}/、${path.join(hubDir, "devtailor", "images")}/ 或 ${botMediaDir}/ 目录下（http/https URL 除外）`,
    };
  }
  return { ok: true, realPath };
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

const DEVTAILOR_GROUP: BotToolGroup = {
  id: "devtailor",
  label: "DevTailor 浏览器工具",
  channelType: "devtailor",
  listTools: () => {
    const browserTools = getActiveDevTailorPlugin()?.browserTools()?.list() ?? [];
    return browserTools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema as Record<string, unknown>,
    }));
  },
  async callTool(_ctx, name, args) {
    const browserTools = getActiveDevTailorPlugin()?.browserTools();
    if (!browserTools || !browserTools.list().some((d) => d.name === name)) {
      return null;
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

    // wechat_send_voice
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

function createReservedChannelGroup(id: BotChannelType, label: string): BotToolGroup {
  return {
    id,
    label,
    channelType: id,
    listTools: () => [],
    callTool: async () => null,
  };
}

export const BOT_TOOL_GROUPS: readonly BotToolGroup[] = [
  HUB_CORE_GROUP,
  DEVTAILOR_GROUP,
  WECHAT_GROUP,
  createReservedChannelGroup("feishu", "飞书渠道工具"),
  createReservedChannelGroup("telegram", "Telegram 渠道工具"),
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
