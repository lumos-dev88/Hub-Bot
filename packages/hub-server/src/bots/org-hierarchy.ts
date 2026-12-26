/**
 * Hub-Bot — Organization Hierarchy Pure Helpers (Single Source of Truth)
 *
 * Strictly leaf module with ZERO imports of `manager.ts` or any coordinator.
 * Shared by `workspace-ops-coordinator.ts` (HUB-43 table ACL) and
 * `group-chat-coordinator.ts` (HUB-45 department group channels).
 */

import type { BotRecord } from "./types.js";

export interface BotHierarchyLookup {
  getBot(botId: string): BotRecord | null | undefined;
}

const MAX_HIERARCHY_DEPTH = 16;

/**
 * Resolves the department L1 leader Bot ID for `botId` within `workspaceId`:
 *   - Returns `bot.id` directly when `bot.tier === "leader"`
 *   - Walks `reportsTo` upward within the same `workspaceId` (guarded by `visited` Set
 *     against cycles and bounded at depth 16)
 *   - Returns `undefined` if orphan, cross-workspace, or cyclic
 */
export function resolveDepartmentLeaderId(
  store: BotHierarchyLookup,
  workspaceId: string,
  botId: string,
): string | undefined {
  const cleanId = botId?.trim();
  if (!cleanId) return undefined;
  const visited = new Set<string>();
  let curId: string | undefined = cleanId;
  for (let depth = 0; depth < MAX_HIERARCHY_DEPTH && curId; depth++) {
    if (visited.has(curId)) return undefined;
    visited.add(curId);
    const bot = store.getBot(curId);
    if (!bot || bot.workspaceId !== workspaceId) return undefined;
    if (bot.tier === "leader") return bot.id;
    const nextId = bot.reportsTo?.trim();
    if (!nextId) return undefined;
    curId = nextId;
  }
  return undefined;
}

/**
 * Returns all Bots in `workspaceBots` that belong to `leaderBotId`'s department
 * (the L1 leader itself plus every L2/L3 whose reporting chain leads to `leaderBotId`).
 */
export function listDepartmentMembers(
  store: BotHierarchyLookup,
  workspaceId: string,
  leaderBotId: string,
  workspaceBots: readonly BotRecord[],
): BotRecord[] {
  const cleanLeaderId = leaderBotId.trim();
  if (!cleanLeaderId) return [];
  return workspaceBots.filter(
    (b) =>
      b.workspaceId === workspaceId &&
      (b.id === cleanLeaderId || resolveDepartmentLeaderId(store, workspaceId, b.id) === cleanLeaderId),
  );
}

/**
 * Checks whether `targetBotId` is within `leaderBotId`'s governable scope:
 *   - `leaderBotId` itself
 *   - Any L2/L3 subordinate under `leaderBotId`'s reporting tree
 *   - Any unassigned Bot whose reporting chain does NOT reach any L1 leader (`resolveDepartmentLeaderId === undefined`)
 * Returns `false` ONLY when `targetBotId` belongs to another L1 department (or invalid empty IDs).
 */
export function isBotInLeaderScopeOrUnassigned(
  store: BotHierarchyLookup,
  workspaceId: string,
  leaderBotId: string,
  targetBotId: string,
): boolean {
  const cleanLeaderId = leaderBotId?.trim();
  const cleanTargetId = targetBotId?.trim();
  if (!cleanLeaderId || !cleanTargetId) return false;
  if (cleanTargetId === cleanLeaderId) return true;
  const targetDeptLeaderId = resolveDepartmentLeaderId(store, workspaceId, cleanTargetId);
  return targetDeptLeaderId === undefined || targetDeptLeaderId === cleanLeaderId;
}
