/**
 * Project channel routing: which Claude instance (one per project directory) serves a project.
 * hub-client registers `projectId` (sha256(realpath(dir)).slice(0,12)) + `projectName` in its ready message.
 *
 * Rules:
 *  - request carries projectId -> instances with that projectId; none -> null (caller answers 503 no_claude_instance).
 *    Several matches (two sessions in one directory) -> the most recently active one.
 *  - no projectId -> exactly one devtailor-subscribed instance gets it; several -> the most recently active one.
 */

import { getInstances } from "../../instance-manager.js";
import { filterBySubscription } from "../../resolve.js";
import { isLocked } from "../../config.js";

export interface DevTailorProject {
  projectId: string;
  projectName: string;
}

export interface ResolvedInstance {
  instanceId: string;
  projectId: string;
}

function subscribed() {
  const instances = getInstances();
  return filterBySubscription([...instances.keys()], "devtailor", false)
    .map((id) => instances.get(id)!)
    .filter(Boolean);
}

function mostRecent<T extends { lastActiveAt?: number; connectedAt: string }>(list: T[]): T {
  const stamp = (i: T) => i.lastActiveAt ?? (Date.parse(i.connectedAt) || 0);
  return list.reduce((best, cur) => (stamp(cur) >= stamp(best) ? cur : best));
}

export function resolveDevTailorInstance(projectId?: string): ResolvedInstance | null {
  if (isLocked()) return null;
  const all = subscribed();
  const pool = projectId ? all.filter((i) => i.projectId === projectId) : all;
  if (pool.length === 0) return null;
  const inst = mostRecent(pool);
  return { instanceId: inst.id, projectId: inst.projectId ?? "" };
}

/**
 * The "fallback" project: the only devtailor-subscribed instance's project, or — when several are
 * online — the most recently active one's; `{projectId:"", projectName:""}` when none is online.
 * Same rule as `resolveDevTailorInstance(undefined)`; the name comes from the instance's ready message.
 * `resolve` lets a test (or the plugin's injected resolver) keep the fallback consistent with routing.
 */
export function fallbackDevTailorProject(
  resolve: (projectId?: string) => ResolvedInstance | null = resolveDevTailorInstance,
): DevTailorProject {
  const resolved = resolve(undefined);
  if (!resolved) return { projectId: "", projectName: "" };
  const inst = resolved.instanceId ? getInstances().get(resolved.instanceId) : undefined;
  return { projectId: resolved.projectId, projectName: inst?.projectName ?? "" };
}

/** Distinct projects of devtailor-subscribed instances (instances without a projectId are omitted). */
export function listDevTailorProjects(): DevTailorProject[] {
  const seen = new Map<string, DevTailorProject>();
  for (const i of subscribed()) {
    if (i.projectId && !seen.has(i.projectId)) seen.set(i.projectId, { projectId: i.projectId, projectName: i.projectName ?? "" });
  }
  return [...seen.values()];
}
