/**
 * Process-local handle to the running devtailor plugin. hub-server HTTP routes
 * (routes/devtailor.ts, token-authed internal API used by hub-client) use it to
 * reach the plugin without going through the generic /send path.
 */
import type { DevTailorPlugin } from "./plugin.js";

let active: DevTailorPlugin | null = null;

export function setActiveDevTailorPlugin(p: DevTailorPlugin | null): void {
  active = p;
}

export function getActiveDevTailorPlugin(): DevTailorPlugin | null {
  return active;
}
