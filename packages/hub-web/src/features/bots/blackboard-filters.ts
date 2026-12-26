/**
 * Hub-Bot Web — Pure department ownership & filter helpers for BlackboardModal (HUB-46).
 */

import type { BotBlackboardEntry, BotConfig } from "./catalog";

export type BlackboardFilterId = "all" | "public" | `dept:${string}`;

export interface BlackboardEntryOwner {
  ownerLeaderBotId: string;
  ownerLeaderName: string;
}

export interface BlackboardFilterTab {
  id: BlackboardFilterId;
  label: string;
  count: number;
  leaderBotId?: string;
}

/**
 * Resolves the effective department owner of a blackboard entry.
 * Returns `null` for public / legacy entries with no owner or explicitly cleared by L0.
 */
export function resolveBlackboardEntryOwner(
  entry: Pick<BotBlackboardEntry, "ownerLeaderBotId" | "ownerLeaderName" | "ownerCleared">,
  botNameById?: ReadonlyMap<string, string>,
): BlackboardEntryOwner | null {
  if (entry.ownerCleared) return null;
  const leaderId = entry.ownerLeaderBotId?.trim();
  if (!leaderId) return null;
  const leaderName =
    entry.ownerLeaderName?.trim() || botNameById?.get(leaderId) || leaderId;
  return {
    ownerLeaderBotId: leaderId,
    ownerLeaderName: leaderName,
  };
}

/**
 * Builds deduplicated Apple filter tabs: `全部`, `公共`, followed by workspace L1 leaders
 * and any historical/entry-referenced owner departments.
 */
export function buildBlackboardFilterTabs(
  entries: readonly BotBlackboardEntry[],
  allBots: readonly BotConfig[],
): BlackboardFilterTab[] {
  const botNameById = new Map(allBots.map((b) => [b.id, b.name]));

  let publicCount = 0;
  const countByLeader = new Map<string, number>();
  const entryLeaderNames = new Map<string, string>();

  for (const entry of entries) {
    const owner = resolveBlackboardEntryOwner(entry, botNameById);
    if (!owner) {
      publicCount += 1;
      continue;
    }
    countByLeader.set(
      owner.ownerLeaderBotId,
      (countByLeader.get(owner.ownerLeaderBotId) ?? 0) + 1,
    );
    if (!entryLeaderNames.has(owner.ownerLeaderBotId)) {
      entryLeaderNames.set(owner.ownerLeaderBotId, owner.ownerLeaderName);
    }
  }

  const tabs: BlackboardFilterTab[] = [
    { id: "all", label: "全部", count: entries.length },
    { id: "public", label: "公共", count: publicCount },
  ];

  const seenLeaderIds = new Set<string>();
  const workspaceLeaders = allBots
    .filter((b) => b.tier === "leader")
    .sort((a, b) => {
      const aEnabled = a.enabled !== false && a.status !== "paused" ? 1 : 0;
      const bEnabled = b.enabled !== false && b.status !== "paused" ? 1 : 0;
      return bEnabled - aEnabled;
    });

  for (const leader of workspaceLeaders) {
    seenLeaderIds.add(leader.id);
    tabs.push({
      id: `dept:${leader.id}`,
      label: leader.name,
      count: countByLeader.get(leader.id) ?? 0,
      leaderBotId: leader.id,
    });
  }

  for (const [leaderId, count] of countByLeader.entries()) {
    if (seenLeaderIds.has(leaderId)) continue;
    seenLeaderIds.add(leaderId);
    tabs.push({
      id: `dept:${leaderId}`,
      label: entryLeaderNames.get(leaderId) ?? botNameById.get(leaderId) ?? leaderId,
      count,
      leaderBotId: leaderId,
    });
  }

  return tabs;
}

/**
 * Filters blackboard entries by the selected department filter tab.
 */
export function filterBlackboardEntries(
  entries: readonly BotBlackboardEntry[],
  filterId: BlackboardFilterId,
): BotBlackboardEntry[] {
  if (filterId === "all") return [...entries];
  if (filterId === "public") {
    return entries.filter((entry) => resolveBlackboardEntryOwner(entry) === null);
  }
  const targetLeaderId = filterId.slice("dept:".length);
  return entries.filter(
    (entry) => resolveBlackboardEntryOwner(entry)?.ownerLeaderBotId === targetLeaderId,
  );
}
