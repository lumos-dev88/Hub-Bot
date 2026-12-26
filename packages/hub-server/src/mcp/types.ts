/**
 * Hub-Bot — Shared MCP Tool Group Types, Constants & Helpers
 *
 * Leaf module imported by all domain tool group files (`mcp/groups/*.ts`)
 * and re-exported by `mcp/tool-groups.ts` to guarantee zero circular dependencies.
 */

import type { sendTtsAsMp3File, uploadAndSendMedia } from "../channels/wechat/media.js";
import type { HubRestartRequest, HubRestartResponse } from "../bots/hub-restart.js";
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

export type BotToolGroupId =
  | "hub-core"
  | "hub-collab"
  | "hub-swarm"
  | "hub-schedule"
  | "hub-inbox"
  | "hub-todos"
  | "hub-tables"
  | "hub-memory"
  | "hub-scout"
  | "hub-nodes"
  | "channel-voice"
  | BotChannelType;

export interface BotToolGroup {
  id: BotToolGroupId;
  label: string;
  alwaysEnabled?: boolean;
  channelType?: BotChannelType;
  isEnabled?: (ctx: BotToolContext) => boolean;
  /**
   * Optional hidden backward-compatible tool names still routed via `callTool`
   * (omitted from `tools/list` to shrink per-turn prompt schema while preserving
   * unified `[423 HUB_LOCKED]` guard and legacy call compatibility).
   */
  hiddenCompatToolNames?: readonly string[];
  listTools: (ctx: BotToolContext) => BotMcpToolDefinition[];
  callTool: (
    ctx: BotToolContext,
    name: string,
    args: Record<string, unknown>,
  ) => Promise<BotMcpToolCallResult | null>;
}

/**
 * Explicit read-only MCP tool allowlist that stays available while Hub is locked.
 * Any tool outside this set (except conditional read-only `check_mailbox({ markAsRead: false })`
 * and safe resource cleanup `scout_release`) is uniformly blocked with `[423 HUB_LOCKED]`
 * at the `callToolForBot` entrypoint.
 */
export const READ_ONLY_MCP_TOOLS: ReadonlySet<string> = new Set([
  "get_chat_history",
  "get_org_chart",
  "list_team_tasks",
  "blackboard_read",
  "read_group_messages",
  "list_action_items",
  "list_todos",
  "list_reminders",
  "list_tables",
  "query_rows",
  "get_row",
  "scout_status",
  "scout_result",
  "node_inspect_changes",
  "node_read_file",
  "node_grep_files",
  "git_review_branch",
  "memory_search",
  "wait_mailbox",
  "list_devices",
  "get_page_snapshot",
  "find_elements",
  "get_console_logs",
  "get_console_message",
  "get_element_targets",
  "take_visible_screenshot",
]);

export const MCP_LOCKED_ERROR_TEXT =
  "操作失败: [423 HUB_LOCKED] Hub 已锁定（当前处于紧急锁定状态，禁止执行写入或外发操作）";

export function cleanDirList(dirs?: string[]): string[] | undefined {
  if (!dirs) return undefined;
  const filtered = dirs.map((d) => d.trim()).filter(Boolean);
  return filtered.length > 0 ? filtered : undefined;
}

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

export function hasAnyBoundChannelForBot(
  manager: BotRuntimeManager,
  botId: string,
): boolean {
  return (
    isChannelBoundForBot(manager, botId, "wechat") ||
    isChannelBoundForBot(manager, botId, "dingtalk") ||
    isChannelBoundForBot(manager, botId, "feishu") ||
    isChannelBoundForBot(manager, botId, "devtailor")
  );
}
