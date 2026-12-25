#!/usr/bin/env bun
/**
 * Hub-Bot — Multi-Bot AI Agent Runtime & Per-Bot Channel Orchestrator
 */

import fs from "node:fs";
import path from "node:path";
import type { HubServerConfig } from "./bots/types.js";
import {
  HUB_VERSION,
  ensureDirs,
  getConfigFile,
  getHubDir,
  isLocked,
  loadLockState,
  log,
  logError,
  readPreviousPid,
  removePid,
  writePid,
} from "./core/config.js";
import { resolveDevTailorPort, resolveHubHost, resolveHubPort } from "./core/env.js";
import { drainQueuedWrites } from "./core/write-queue.js";
import { startHttpServer } from "./http-server.js";
import { closeAllBotWebSockets } from "./routes/bots.js";
import { closeAllEventStreams } from "./routes/events.js";
import { getBotManager } from "./bots/manager.js";

function loadServerConfig(): HubServerConfig {
  const defaults: HubServerConfig = {
    port: resolveHubPort(),
    host: resolveHubHost(),
    devtailorPort: resolveDevTailorPort(),
    devtailorHost: process.env.DEVTAILOR_HOST?.trim() || "0.0.0.0",
  };
  const configFile = getConfigFile();
  try {
    if (fs.existsSync(configFile)) {
      const parsed = JSON.parse(fs.readFileSync(configFile, "utf-8")) as Partial<HubServerConfig> | null;
      if (parsed && typeof parsed === "object") {
        return {
          port:
            typeof parsed.port === "number" && Number.isInteger(parsed.port) && parsed.port > 0 && parsed.port <= 65535
              ? parsed.port
              : defaults.port,
          host: typeof parsed.host === "string" && parsed.host.trim() ? parsed.host.trim() : defaults.host,
          devtailorPort:
            typeof parsed.devtailorPort === "number" && Number.isInteger(parsed.devtailorPort)
              ? parsed.devtailorPort
              : defaults.devtailorPort,
          devtailorHost:
            typeof parsed.devtailorHost === "string" && parsed.devtailorHost.trim()
              ? parsed.devtailorHost.trim()
              : defaults.devtailorHost,
        };
      }
    }
  } catch (err) {
    logError(`读取配置失败: ${String(err)}`);
  }
  return defaults;
}

async function main() {
  ensureDirs();
  loadLockState();
  const prevPid = readPreviousPid();
  writePid();

  log("────────────────────────────────────────");
  log(`Hub-Bot v${HUB_VERSION} · PID ${process.pid} · DIR ${getHubDir()}${prevPid ? ` · 上次 PID ${prevPid}` : ""}`);
  log("────────────────────────────────────────");

  const config = loadServerConfig();
  const configFile = getConfigFile();
  if (!fs.existsSync(configFile)) {
    fs.writeFileSync(configFile, JSON.stringify({ port: config.port, host: config.host }, null, 2), "utf-8");
    log("生成默认 hub-config.json");
  }

  const manager = getBotManager();
  const httpServer = startHttpServer(config, manager);

  // Start DevTailor LAN pairing gateway (shared local port multiplexed by botToken)
  await manager
    .startDevTailorGateway({
      dataDir: path.join(getHubDir(), "devtailor"),
      port: config.devtailorPort,
      host: config.devtailorHost,
    })
    .catch((err) => {
      logError(`DevTailor 网关启动异常: ${String(err)}`);
    });

  // Start persistent scheduled timers & wake loop
  manager.timers.start();

  // Start enabled multi-bot runtimes in background
  void manager.startEnabledBots().catch((err) => {
    logError(`启动已启用 Bot 失败: ${String(err)}`);
  });

  log(`Hub-Bot 已启动 ✦ (${manager.listBotViews().length} 个已配置 Bot)${isLocked() ? " 🔒 已锁定" : ""}`);

  let shutdownPromise: Promise<void> | null = null;
  function shutdown(signal: string): Promise<void> {
    if (shutdownPromise) {
      log(`收到重复停机信号 ${signal}，正在等待首次停机流程完成...`);
      return shutdownPromise;
    }
    shutdownPromise = (async () => {
      const uptime = Math.round(process.uptime());
      log("────────────────────────────────────────");
      log(`收到 ${signal}，正常关闭（运行 ${uptime}s）`);
      log("────────────────────────────────────────");
      const hardExitTimer = setTimeout(() => {
        logError("优雅停机超时 (12s)，强制退出");
        removePid();
        process.exit(1);
      }, 12_000);
      hardExitTimer.unref?.();
      try {
        const closedSse = closeAllEventStreams();
        const closedWs = closeAllBotWebSockets();
        if (closedSse > 0 || closedWs > 0) {
          log(`已主动关闭活跃实时流连接 (SSE=${closedSse}, WS=${closedWs})`);
        }
        await manager.stopAll();
        httpServer.stop();
      } catch (err) {
        logError(`停机清理异常: ${String(err)}`);
      } finally {
        clearTimeout(hardExitTimer);
        removePid();
        await drainQueuedWrites().catch(() => {});
      }
      process.exit(0);
    })();
    return shutdownPromise;
  }

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  process.on("uncaughtException", (err) => {
    logError(`🚨 uncaughtException（不退出）: ${err?.stack ?? String(err)}`);
  });
  process.on("unhandledRejection", (reason) => {
    const detail = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
    logError(`🚨 unhandledRejection（不退出）: ${detail}`);
  });
}

main().catch(async (err) => {
  const msg = String(err);
  logError(`Fatal: ${msg}`);
  await drainQueuedWrites();
  if (msg.includes("EADDRINUSE") || msg.includes("address already in use") || (msg.includes("port") && msg.includes("in use"))) {
    logError("另一个 Hub-Bot 实例可能正在运行。");
    process.exit(0);
  }
  process.exit(1);
});
