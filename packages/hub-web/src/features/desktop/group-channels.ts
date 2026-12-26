/**
 * Hub-Bot Web — Pure helpers for HUB-45 two-tier group channels (`# 项目大群` + `# 部门群`).
 */

import type { BotConfig } from "@/features/bots/catalog";
import {
  GLOBAL_GROUP_CHANNEL_ID,
  normalizeGroupChannelId,
  type GroupBotCursorStatus,
  type GroupChannelSummary,
} from "./api";

const MAX_ORG_DEPTH = 16;

/**
 * Resolves the owning L1 (`tier === "leader"`) bot id for a workspace bot by walking
 * `reportsTo` upward with cycle protection (matches server `resolveDepartmentLeaderId`).
 */
export function resolveBotDepartmentLeaderId(
  bots: readonly BotConfig[],
  botId: string,
): string | null {
  const botById = new Map(bots.map((b) => [b.id, b]));
  let current = botById.get(botId);
  if (!current) return null;

  const visited = new Set<string>();
  for (let depth = 0; depth < MAX_ORG_DEPTH && current; depth += 1) {
    if (visited.has(current.id)) return null;
    visited.add(current.id);
    if (current.tier === "leader") {
      return current.id;
    }
    const parentId = current.reportsTo?.trim();
    if (!parentId) return null;
    current = botById.get(parentId);
  }
  return null;
}

/**
 * Builds the ordered list of group channels for the switcher bar.
 * Uses backend `channels` when available; gracefully derives `# 项目大群` + L1 `# 部门群`
 * from workspace `bots` before the first fetch resolves.
 */
export function deriveGroupChannels(
  backendChannels: readonly GroupChannelSummary[],
  bots: readonly BotConfig[],
  globalLatestSeq = 0,
): GroupChannelSummary[] {
  if (backendChannels.length > 0) {
    return [...backendChannels];
  }

  const channels: GroupChannelSummary[] = [
    {
      id: GLOBAL_GROUP_CHANNEL_ID,
      scope: "global",
      name: "项目大群",
      description: "项目级里程碑、通告与跨部门协作",
      memberCount: bots.length,
      latestSeq: globalLatestSeq,
      activeTopicCount: 0,
    },
  ];

  const leaders = bots
    .filter((b) => b.tier === "leader")
    .sort((a, b) => {
      const aEnabled = a.enabled !== false && a.status !== "paused" ? 1 : 0;
      const bEnabled = b.enabled !== false && b.status !== "paused" ? 1 : 0;
      return bEnabled - aEnabled;
    });

  for (const leader of leaders) {
    const memberCount = bots.filter(
      (b) => b.id === leader.id || resolveBotDepartmentLeaderId(bots, b.id) === leader.id,
    ).length;
    channels.push({
      id: `dept:${leader.id}`,
      scope: "department",
      name: `${leader.name} · 部门群`,
      description: `${leader.name} 部门内同步与执行协同（跨部门只读）`,
      leaderBotId: leader.id,
      leaderName: leader.name,
      memberCount,
      latestSeq: 0,
      activeTopicCount: 0,
    });
  }

  return channels;
}

/**
 * Resolves the active channel summary from the channel list, always falling back to `# 项目大群`.
 */
export function resolveActiveGroupChannel(
  channels: readonly GroupChannelSummary[],
  activeChannelId: string,
): GroupChannelSummary {
  const normalized = normalizeGroupChannelId(activeChannelId);
  const hit = channels.find((ch) => ch.id === normalized);
  if (hit) return hit;
  return (
    channels[0] ?? {
      id: GLOBAL_GROUP_CHANNEL_ID,
      scope: "global",
      name: "项目大群",
      description: "项目级里程碑、通告与跨部门协作",
      memberCount: 0,
      latestSeq: 0,
      activeTopicCount: 0,
    }
  );
}

/**
 * Returns bots eligible for `@` mention in the currently selected channel.
 * - Global channel: all workspace bots.
 * - Department channel: strictly members of that department (preferring authoritative
 *   `groupMembers` from backend, falling back to local reporting-tree derivation).
 */
export function getChannelScopedBots(
  activeChannel: GroupChannelSummary,
  bots: readonly BotConfig[],
  groupMembers: readonly GroupBotCursorStatus[],
): BotConfig[] {
  if (activeChannel.scope === "global") {
    return [...bots];
  }

  const botById = new Map(bots.map((b) => [b.id, b]));
  if (groupMembers.length > 0) {
    const matched: BotConfig[] = [];
    for (const member of groupMembers) {
      const bot = botById.get(member.botId);
      if (bot) matched.push(bot);
    }
    if (matched.length > 0) {
      return matched;
    }
  }

  const leaderId =
    activeChannel.leaderBotId ??
    (activeChannel.id.startsWith("dept:") ? activeChannel.id.slice("dept:".length) : undefined);
  if (!leaderId) return [];

  return bots.filter(
    (b) => b.id === leaderId || resolveBotDepartmentLeaderId(bots, b.id) === leaderId,
  );
}
