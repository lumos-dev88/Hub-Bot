/**
 * Hub-Bot — Per-Bot MCP Tool Groups Registry Facade
 *
 * Composes domain-modular tool packs under `./groups/`:
 *   - `groups/core.ts`: `hub-core`, `hub-collab`
 *   - `groups/swarm.ts`: `hub-swarm`
 *   - `groups/productivity.ts`: `hub-schedule`, `hub-inbox`, `hub-todos`
 *   - `groups/workspace-data.ts`: `hub-tables`, `hub-memory`, `hub-scout`
 *   - `groups/channels.ts`: `devtailor`, `wechat`, `dingtalk`, `feishu`, `channel-voice`
 *
 * Enforces the unified `[423 HUB_LOCKED]` write guard at `callToolForBot` and
 * re-exports every legacy symbol for 100% backward compatibility.
 */

import { isLocked } from "../core/config.js";
import {
  MCP_LOCKED_ERROR_TEXT,
  READ_ONLY_MCP_TOOLS,
  isChannelBoundForBot,
  type BotMcpToolCallResult,
  type BotMcpToolDefinition,
  type BotToolContext,
  type BotToolGroup,
  type BotToolGroupId,
} from "./types.js";
import { HUB_COLLAB_GROUP, HUB_CORE_GROUP } from "./groups/core.js";
import { HUB_SWARM_MAILBOX_GROUP } from "./groups/swarm.js";
import { HUB_INBOX_GROUP, HUB_SCHEDULE_GROUP, HUB_TODOS_GROUP } from "./groups/productivity.js";
import { HUB_MEMORY_GROUP, HUB_SCOUT_GROUP, HUB_TABLES_GROUP } from "./groups/workspace-data.js";
import { HUB_NODES_REVIEW_GROUP } from "./groups/nodes.js";
import {
  CHANNEL_VOICE_GROUP,
  DEVTAILOR_GROUP,
  DINGTALK_GROUP,
  FEISHU_GROUP,
  WECHAT_GROUP,
} from "./groups/channels.js";

// ── Backward-Compatible Re-exports ──────────────────────────────────────────
export {
  MCP_LOCKED_ERROR_TEXT, READ_ONLY_MCP_TOOLS, hasAnyBoundChannelForBot, isChannelBoundForBot,
  type BotMcpToolCallResult, type BotMcpToolDefinition, type BotToolContext, type BotToolGroup, type BotToolGroupId,
} from "./types.js";
export {
  BLACKBOARD_READ_TOOL, BLACKBOARD_WRITE_TOOL, GET_CHAT_HISTORY_TOOL,
  POST_GROUP_MESSAGE_TOOL, READ_GROUP_MESSAGES_TOOL, RESPOND_RESTART_REQUEST_TOOL,
  SEND_CHANNEL_REPLY_TOOL,
} from "./groups/core.js";
export {
  ASSIGN_TEAM_ROLE_TOOL, CHECK_MAILBOX_TOOL, CREATE_TEAM_TASK_TOOL, GET_ORG_CHART_TOOL,
  LIST_TEAM_TASKS_TOOL, PUBLISH_ANNOUNCEMENT_TOOL, RECRUIT_AGENT_TOOL, SEND_MESSAGE_TOOL,
  UPDATE_TASK_STATUS_TOOL, WAIT_MAILBOX_TOOL,
} from "./groups/swarm.js";
export {
  DINGTALK_SEND_FILE_TOOL, FEISHU_SEND_FILE_TOOL, SEND_CHANNEL_VOICE_TOOL,
  WECHAT_SEND_FILE_TOOL, WECHAT_SEND_VOICE_TOOL,
} from "./groups/channels.js";
export {
  CANCEL_REMINDER_TOOL, CREATE_TODO_TOOL, LIST_ACTION_ITEMS_TOOL, LIST_REMINDERS_TOOL,
  LIST_TODOS_TOOL, PUSH_ACTION_ITEM_TOOL, SCHEDULE_REMINDER_TOOL, UPDATE_TODO_TOOL,
} from "./groups/productivity.js";
export {
  COMMENT_ROW_TOOL, DEFINE_TABLE_SCHEMA_TOOL, GET_ROW_TOOL, LIST_TABLES_TOOL, QUERY_ROWS_TOOL,
  SCOUT_RELEASE_TOOL, SCOUT_RESULT_TOOL, SCOUT_RUN_TOOL, SCOUT_STATUS_TOOL, UPSERT_ROW_TOOL,
} from "./groups/workspace-data.js";
export {
  GIT_MERGE_BRANCH_TOOL, GIT_REVIEW_BRANCH_TOOL,
  NODE_GREP_FILES_TOOL, NODE_INSPECT_CHANGES_TOOL, NODE_READ_FILE_TOOL,
  PUSH_WORKSPACE_BRANCH_TOOL, SYNC_WORKSPACE_REPO_TOOL,
} from "./groups/nodes.js";

// ── Unified Lock Policy & Tool Group Registry ───────────────────────────────

function isMcpToolAllowedWhileLocked(name: string, args: Record<string, unknown>): boolean {
  if (READ_ONLY_MCP_TOOLS.has(name)) return true;
  if (name === "check_mailbox") return args.markAsRead === false;
  // Safe resource cleanup: releasing scout leases or cancelling active batches never writes or triggers outbound work.
  if (name === "scout_release") return true;
  return false;
}

export const BOT_TOOL_GROUPS: readonly BotToolGroup[] = [
  HUB_CORE_GROUP,
  HUB_COLLAB_GROUP,
  HUB_SWARM_MAILBOX_GROUP,
  HUB_SCHEDULE_GROUP,
  HUB_INBOX_GROUP,
  HUB_TODOS_GROUP,
  HUB_TABLES_GROUP,
  HUB_MEMORY_GROUP,
  HUB_SCOUT_GROUP,
  HUB_NODES_REVIEW_GROUP,
  DEVTAILOR_GROUP,
  WECHAT_GROUP,
  DINGTALK_GROUP,
  FEISHU_GROUP,
  CHANNEL_VOICE_GROUP,
];

export function isToolGroupEnabledForBot(ctx: BotToolContext, group: BotToolGroup): boolean {
  if (group.alwaysEnabled) return true;
  if (group.isEnabled) return group.isEnabled(ctx);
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
  const activeGroups = resolveActiveToolGroups(ctx);
  const isKnownActiveTool = activeGroups.some(
    (group) =>
      group.listTools(ctx).some((tool) => tool.name === name) ||
      (group.hiddenCompatToolNames?.includes(name) ?? false),
  );

  if (isKnownActiveTool) {
    const lockedCheck = ctx.isHubLocked ?? isLocked;
    if (lockedCheck() && !isMcpToolAllowedWhileLocked(name, args)) {
      return {
        isError: true,
        content: [{ type: "text", text: MCP_LOCKED_ERROR_TEXT }],
      };
    }
  }

  for (const group of activeGroups) {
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
    const groupActive = isToolGroupEnabledForBot(ctx, group);
    const toolCount = groupActive ? group.listTools(ctx).length : 0;
    return {
      id: group.id,
      label: group.label,
      enabled: groupActive && toolCount > 0,
      toolCount,
    };
  });
}
