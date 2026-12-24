import { HUB_NAME, HUB_VERSION, getHubDir, getLockState, isLocked } from "../core/config.js";
import { getBotManager } from "../bots/manager.js";

const startedAt = new Date().toISOString();

export function handleHealth(): Response {
  return Response.json({
    ok: true,
    name: HUB_NAME,
    version: HUB_VERSION,
    uptime: Math.round(process.uptime()),
    locked: isLocked(),
  });
}

export function handleStatus(): Response {
  const bots = getBotManager().listBotViews();
  return Response.json({
    hub: {
      name: HUB_NAME,
      version: HUB_VERSION,
      pid: process.pid,
      hub_dir: getHubDir(),
      uptime: Math.round(process.uptime()),
      memory_mb: Math.round(process.memoryUsage().rss / 1024 / 1024),
      started_at: startedAt,
      locked: isLocked(),
      lock: getLockState(),
    },
    bots: {
      total: bots.length,
      running: bots.filter((b) => b.runtime.status === "running").length,
      items: bots,
    },
  });
}
