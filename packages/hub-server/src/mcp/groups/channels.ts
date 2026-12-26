/**
 * Hub-Bot — External Channel & Browser MCP Tool Groups
 * (`devtailor`, `wechat`, `dingtalk`, `feishu`, `channel-voice`)
 */

import fs from "node:fs";
import path from "node:path";
import { isLocked } from "../../core/config.js";
import { validateOutboundLocalFilePath } from "../../core/media-guard.js";
import { defineZodMcpTool, requiredTrimmedString, z } from "../../core/schema.js";
import { uploadAndSendMedia } from "../../channels/wechat/media.js";
import type { BrowserToolsProvider } from "../../bots/manager.js";
import {
  MCP_LOCKED_ERROR_TEXT,
  READ_ONLY_MCP_TOOLS,
  isChannelBoundForBot,
  type BotMcpToolCallResult,
  type BotMcpToolDefinition,
  type BotToolContext,
  type BotToolGroup,
} from "../types.js";

const WECHAT_SEND_FILE_ZOD = defineZodMcpTool({
  name: "wechat_send_file",
  description:
    "通过当前 Bot 绑定的微信账号向用户发送图片或文件（如网页截图、报告文件等）。本地路径须位于 Hub sendable 目录、DevTailor 截图目录或本 Bot 媒体目录下；也支持 http/https URL。",
  schema: z.object({
    path: requiredTrimmedString("path").describe("本地文件路径（sendable / devtailor images / bot media 下）或 http(s) URL"),
  }),
});

const WECHAT_SEND_VOICE_ZOD = defineZodMcpTool({
  name: "wechat_send_voice",
  description: "通过当前 Bot 绑定的微信账号发送语音消息（优先使用 Hub 内置 TTS 引擎合成 MP3，未配置时回退旧 TTS Hook）。",
  schema: z.object({
    text: requiredTrimmedString("text").describe("要合成为语音的中文/英文文本"),
    voice: z.string().optional().describe("可选：覆盖默认音色（如 longanlingxin / longanlufeng）"),
    speechRate: z
      .number()
      .finite()
      .min(0.5, "speechRate 不能小于 0.5")
      .max(2.0, "speechRate 不能大于 2.0")
      .optional()
      .describe("可选：语速倍率（0.5..2.0）"),
  }),
});

const SEND_CHANNEL_VOICE_ZOD = defineZodMcpTool({
  name: "send_channel_voice",
  description:
    "通过当前 Bot 已绑定的外部渠道（微信 / 钉钉 / 飞书）合成并发送语音消息。channel 默认 auto（优先当前/最近活跃外部渠道，否则按 wechat→dingtalk→feishu 顺序选择）；钉钉（≤58 秒）与飞书在可用 ffmpeg 时发原生语音条，微信或无 ffmpeg 时自动降级 MP3 音频附件。",
  schema: z.object({
    text: requiredTrimmedString("text")
      .refine((s) => s.length <= 2000, "text 长度不能超过 2000 字符")
      .describe("要合成为语音的文本内容（1..2000 字符）"),
    channel: z
      .enum(["auto", "wechat", "dingtalk", "feishu"] as const)
      .optional()
      .describe("目标外部渠道（默认 auto 自动路由）"),
    to: z.string().optional().describe("可选：指定接收人或群会话 ID，省略则发给最近一次交互会话"),
    voice: z.string().optional().describe("可选：覆盖默认音色 ID"),
    speechRate: z
      .number()
      .finite()
      .min(0.5, "speechRate 不能小于 0.5")
      .max(2.0, "speechRate 不能大于 2.0")
      .optional()
      .describe("可选：语速倍率（0.5..2.0）"),
  }),
});

const DINGTALK_SEND_FILE_ZOD = defineZodMcpTool({
  name: "dingtalk_send_file",
  description:
    "通过当前 Bot 绑定的钉钉机器人向当前或指定会话发送图片或文件。本地路径须位于 Hub sendable 目录、DevTailor 截图目录或本 Bot 媒体目录下。",
  schema: z.object({
    path: requiredTrimmedString("path").describe("本地文件路径或 http(s) 图片 URL"),
    to: z.string().optional().describe("可选：目标会话 ID 或用户 staffId，省略则发给最近一次交互会话"),
  }),
});

const FEISHU_SEND_FILE_ZOD = defineZodMcpTool({
  name: "feishu_send_file",
  description:
    "通过当前 Bot 绑定的飞书应用向当前或指定会话发送图片或文件。本地路径须位于 Hub sendable 目录、DevTailor 截图目录或本 Bot 媒体目录下。",
  schema: z.object({
    path: requiredTrimmedString("path").describe("本地文件路径"),
    to: z.string().optional().describe("可选：飞书 chat_id (oc_*) 或 open_id (ou_*)，省略则发给最近一次交互会话"),
  }),
});

export const WECHAT_SEND_FILE_TOOL: BotMcpToolDefinition = WECHAT_SEND_FILE_ZOD.definition;
export const WECHAT_SEND_VOICE_TOOL: BotMcpToolDefinition = WECHAT_SEND_VOICE_ZOD.definition;
export const SEND_CHANNEL_VOICE_TOOL: BotMcpToolDefinition = SEND_CHANNEL_VOICE_ZOD.definition;
export const DINGTALK_SEND_FILE_TOOL: BotMcpToolDefinition = DINGTALK_SEND_FILE_ZOD.definition;
export const FEISHU_SEND_FILE_TOOL: BotMcpToolDefinition = FEISHU_SEND_FILE_ZOD.definition;

function resolveBrowserTools(ctx: BotToolContext): BrowserToolsProvider | null {
  if (ctx.browserTools !== undefined) return ctx.browserTools;
  return ctx.manager.getDevTailorBrowserTools();
}

export const DEVTAILOR_GROUP: BotToolGroup = {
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
    if (lockedCheck() && !READ_ONLY_MCP_TOOLS.has(name)) {
      return {
        isError: true,
        content: [{ type: "text", text: MCP_LOCKED_ERROR_TEXT }],
      };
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

export const WECHAT_GROUP: BotToolGroup = {
  id: "wechat",
  label: "微信渠道工具",
  channelType: "wechat",
  // `send_channel_voice` (from CHANNEL_VOICE_GROUP) supersedes `wechat_send_voice` in tools/list;
  // keep `wechat_send_voice` routable & lock-guarded for backward compatibility.
  hiddenCompatToolNames: ["wechat_send_voice"],
  listTools: () => [WECHAT_SEND_FILE_TOOL],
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
      const parsed = WECHAT_SEND_FILE_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      const rawPath = parsed.data.path;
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

    const parsed = WECHAT_SEND_VOICE_ZOD.parseArgs(args);
    if (!parsed.ok) return parsed.error;
    try {
      if (ctx.sendWechatVoice) {
        await ctx.sendWechatVoice(
          target.baseUrl,
          target.token,
          target.toUserId,
          parsed.data.text,
          target.contextToken,
          mediaDir,
        );
        return { content: [{ type: "text", text: "已通过微信发送语音消息" }] };
      }
      const res = await ctx.manager.sendChannelVoice(ctx.botId, {
        channel: "wechat",
        text: parsed.data.text,
        voice: parsed.data.voice?.trim() || undefined,
        speechRate: parsed.data.speechRate,
      });
      return {
        content: [
          {
            type: "text",
            text: `已通过微信发送语音消息（音色: ${res.voice}，投递方式: ${res.delivery}）`,
          },
        ],
      };
    } catch (err) {
      return { isError: true, content: [{ type: "text", text: `微信发送语音失败: ${String(err)}` }] };
    }
  },
};

export const CHANNEL_VOICE_GROUP: BotToolGroup = {
  id: "channel-voice",
  label: "三方渠道语音工具",
  isEnabled: (ctx) =>
    isChannelBoundForBot(ctx.manager, ctx.botId, "wechat") ||
    isChannelBoundForBot(ctx.manager, ctx.botId, "dingtalk") ||
    isChannelBoundForBot(ctx.manager, ctx.botId, "feishu"),
  listTools: () => [SEND_CHANNEL_VOICE_TOOL],
  async callTool(ctx, name, args) {
    if (name !== "send_channel_voice") return null;

    const lockedCheck = ctx.isHubLocked ?? isLocked;
    if (lockedCheck()) {
      return { isError: true, content: [{ type: "text", text: "Hub 已锁定，禁止向外发送渠道语音" }] };
    }

    const parsed = SEND_CHANNEL_VOICE_ZOD.parseArgs(args);
    if (!parsed.ok) return parsed.error;

    try {
      const res = await ctx.manager.sendChannelVoice(ctx.botId, {
        text: parsed.data.text,
        channel: parsed.data.channel ?? "auto",
        to: parsed.data.to?.trim() || undefined,
        voice: parsed.data.voice?.trim() || undefined,
        speechRate: parsed.data.speechRate,
      });
      return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { isError: true, content: [{ type: "text", text: `渠道语音发送失败: ${msg}` }] };
    }
  },
};

export const DINGTALK_GROUP: BotToolGroup = {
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

    const parsed = DINGTALK_SEND_FILE_ZOD.parseArgs(args);
    if (!parsed.ok) return parsed.error;
    const rawPath = parsed.data.path;
    const to = parsed.data.to?.trim() || undefined;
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

export const FEISHU_GROUP: BotToolGroup = {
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

    const parsed = FEISHU_SEND_FILE_ZOD.parseArgs(args);
    if (!parsed.ok) return parsed.error;
    const rawPath = parsed.data.path;
    const to = parsed.data.to?.trim() || undefined;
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
