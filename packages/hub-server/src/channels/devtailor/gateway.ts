/**
 * Per-Bot DevTailor Pairing Gateway.
 *
 * Replaces the legacy IM-disguised `ChannelPlugin` wrapper with a clean,
 * dependency-inverted lifecycle manager around `DevTailorServer`, `SessionStore`,
 * the global element library (`/element-targets`), global design specs (`/design-docs`),
 * and the browser tool runner (`createBrowserTools`).
 */

import path from "node:path";

import { resolveDevTailorPort, resolveHubDir } from "../../core/env.js";
import { SessionStore } from "./store/session-store.js";
import { DevTailorServer } from "./server.js";
import type { DevTailorServerOptions } from "./server.js";
import { createBrowserTools } from "./browser-tools.js";
import { mountElementRoutes } from "./element-mount.js";
import { mountDesignDocs } from "./design-docs-mount.js";
import type { DesignDocs } from "./design-docs.js";

export interface DevTailorGatewayOptions {
  dataDir?: string; // 默认 path.join(resolveHubDir(), "devtailor")
  port?: number;    // 默认 resolveDevTailorPort()
  host?: string;    // 默认 process.env.DEVTAILOR_HOST || "0.0.0.0"
  allowLan?: boolean;
  isLocked?: () => boolean;
  exchangePairCode: NonNullable<DevTailorServerOptions["exchangePairCode"]>;
  verifyBotToken: NonNullable<DevTailorServerOptions["verifyBotToken"]>;
  getBotHistory: NonNullable<DevTailorServerOptions["getBotHistory"]>;
  onBotReview: NonNullable<DevTailorServerOptions["onBotReview"]>;
  log?: (msg: string) => void;
  activeClientGraceMs?: number;
  browserActionTimeoutMs?: number;
}

export interface DevTailorGatewayStartResult {
  started: boolean;
  port: number;
  skippedReason?: string;
}

let activeGateway: DevTailorGateway | null = null;

export function getActiveDevTailorGateway(): DevTailorGateway | null {
  return activeGateway;
}

export function setActiveDevTailorGateway(gateway: DevTailorGateway | null): void {
  activeGateway = gateway;
}

export class DevTailorGateway {
  private _server: DevTailorServer | null = null;
  private _designDocs: DesignDocs | null = null;
  private _store: SessionStore | null = null;

  constructor(private readonly options: DevTailorGatewayOptions) {}

  get server(): DevTailorServer | null {
    return this._server;
  }

  get designDocs(): DesignDocs | null {
    return this._designDocs;
  }

  async start(): Promise<DevTailorGatewayStartResult> {
    if (this._server) {
      return { started: true, port: this._server.listeningPort };
    }

    const log = this.options.log ?? (() => {});
    const dataDir = this.options.dataDir ?? path.join(resolveHubDir(), "devtailor");
    const port = this.options.port ?? resolveDevTailorPort();
    const host = this.options.host ?? (process.env.DEVTAILOR_HOST?.trim() || "0.0.0.0");
    const allowLan = this.options.allowLan ?? (host !== "127.0.0.1");

    const store = new SessionStore(path.join(dataDir, "sessions.db"), { log });
    const s = new DevTailorServer({
      store,
      port,
      host,
      allowLan,
      exchangePairCode: (code, deviceLabel) => {
        if (this.options.isLocked?.()) return null;
        return this.options.exchangePairCode(code, deviceLabel);
      },
      verifyBotToken: this.options.verifyBotToken,
      getBotHistory: this.options.getBotHistory,
      onBotReview: async (review) => {
        if (this.options.isLocked?.()) {
          throw new Error("Hub 处于紧急锁定状态，拒绝处理 DevTailor 请求");
        }
        await this.options.onBotReview(review);
      },
      imagesDir: path.join(dataDir, "images"),
      activeClientGraceMs: this.options.activeClientGraceMs,
      browserActionTimeoutMs: this.options.browserActionTimeoutMs,
      log,
    });

    mountElementRoutes(s);
    const docs = mountDesignDocs(s, { dataDir, store: s.store, log });
    s.setDesignDocs(docs);

    try {
      const boundPort = await s.start();
      this._store = store;
      this._server = s;
      this._designDocs = docs;
      setActiveDevTailorGateway(this);
      log(`listening on ${host}:${boundPort}${allowLan ? " (LAN enabled)" : ""}`);
      return { started: true, port: boundPort };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      s.setDesignDocs(null);
      try {
        await s.stop();
      } catch {
        /* ignore */
      }
      try {
        store.close();
      } catch {
        /* ignore */
      }
      if (code === "EADDRINUSE") {
        const skippedReason = `端口 ${port} 已被占用（可能有独立 Bridge 在运行），devtailor 网关跳过启动`;
        log(skippedReason);
        return { started: false, port, skippedReason };
      }
      throw err;
    }
  }

  async stop(): Promise<void> {
    const s = this._server;
    const store = this._store;
    this._server = null;
    this._designDocs = null;
    this._store = null;
    if (activeGateway === this) {
      activeGateway = null;
    }
    if (s) {
      s.setDesignDocs(null);
      await s.stop();
    }
    store?.close();
    this.options.log?.("stopped");
  }

  browserTools(): ReturnType<typeof createBrowserTools> {
    return createBrowserTools({
      run: (action, params) => {
        if (this.options.isLocked?.()) {
          return Promise.resolve({
            requestId: "",
            ok: false,
            error: {
              code: "HUB_LOCKED",
              message: "Hub 处于紧急锁定状态，已拒绝执行 DevTailor 浏览器操作",
            },
          });
        }
        if (!this._server) {
          return Promise.resolve({
            requestId: "",
            ok: false,
            error: {
              code: "NO_ACTIVE_TAB",
              message: "devtailor gateway not running",
            },
          });
        }
        return this._server.runBrowserAction(action, params);
      },
    });
  }
}

export function createDevTailorGateway(options: DevTailorGatewayOptions): DevTailorGateway {
  return new DevTailorGateway(options);
}
