/** Global DevTailor instance selection. Project metadata is display-only. */
import { getInstances } from "../../instance-manager.js";
import { filterBySubscription } from "../../resolve.js";
import { isLocked } from "../../config.js";

export interface DevTailorInstance { instanceId: string; name: string; lastActiveAt: number }
export interface ResolvedInstance { instanceId: string }

function subscribed() {
  if (isLocked()) return [];
  const instances = getInstances();
  return filterBySubscription([...instances.keys()], "devtailor", false)
    .map(id => instances.get(id)!)
    .filter(Boolean);
}

function stamp(i: { lastActiveAt?: number; connectedAt: string }): number {
  return i.lastActiveAt ?? (Date.parse(i.connectedAt) || 0);
}

export function listDevTailorInstances(): DevTailorInstance[] {
  const all = subscribed().sort((a, b) => stamp(b) - stamp(a));
  const counts = new Map<string, number>();
  for (const i of all) {
    const base = i.projectName || i.id;
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  return all.map(i => {
    const base = i.projectName || i.id;
    const suffix = i.tag ? ` @${i.tag}` : ` ${i.id.slice(-6)}`;
    return { instanceId: i.id, name: (counts.get(base) ?? 0) > 1 ? `${base}${suffix}` : base, lastActiveAt: stamp(i) };
  });
}

export function resolveDevTailorInstance(instanceId?: string): ResolvedInstance | null {
  const all = listDevTailorInstances();
  const found = instanceId ? all.find(i => i.instanceId === instanceId) : all[0];
  return found ? { instanceId: found.instanceId } : null;
}
