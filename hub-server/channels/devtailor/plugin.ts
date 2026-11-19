/**
 * DevTailor channel plugin factory. The Hub loader only imports top-level
 * `channels/*.ts`, so `channels/devtailor.ts` re-exports `createDevTailorPlugin()`
 * as the default export; the implementation lives in this directory.
 */

import { ChannelStartSkipError } from "../../types.js";
import type { AllowEntry, Allowlist, ChannelPlugin, HubAPI, InboundMessage, SendParams, SendResult } from "../../types.js";
import { DEFAULT_DEVTAILOR_PORT, DevTailorServer } from "./server.js";
import type { DevTailorServerOptions } from "./server.js";
import { createBrowserTools } from "./browser-tools.js";
import { setActiveDevTailorPlugin } from "./runtime.js";

/** Fixed sender id for every devtailor inbound message (real client id goes to raw.client_id). */
export const DEVTAILOR_SENDER_ID = "devtailor-local";
export const DEVTAILOR_SENDER_NICKNAME = "DevTailor";
export const CANCEL_CONTENT = "用户在浏览器里取消了上一条请求，请停止相关操作，不要继续回复。";

/**
 * Make sure the fixed sender is in this channel's own allowlist (state/devtailor/allowlist.json),
 * so Hub's unchanged allowlist check passes. Existing entries/fields are preserved; no duplicate write.
 */
export function ensureDevTailorAllowlist(hub: HubAPI): void {
  const current = hub.getState<Allowlist>("allowlist");
  const allowlist: Allowlist = current && Array.isArray(current.allowed) ? current : { allowed: [], auto_allow_next: false };
  if (allowlist.allowed.some((e: AllowEntry) => e.id === DEVTAILOR_SENDER_ID)) return;
  hub.setState("allowlist", { ...allowlist, allowed: [...allowlist.allowed, { id: DEVTAILOR_SENDER_ID, nickname: DEVTAILOR_SENDER_NICKNAME }] });
}

function inbound(kind: "review" | "cancel", turnId: string, clientId: string, pageUrl: string, content: string): InboundMessage {
  return {
    channel: "devtailor",
    from: DEVTAILOR_SENDER_NICKNAME,
    fromId: DEVTAILOR_SENDER_ID,
    content,
    raw: { kind, turn_id: turnId, page_url: pageUrl, client_id: clientId },
  };
}

export interface DevTailorPluginOptions {
  port?: number;
  activeClientGraceMs?: number;
  browserActionTimeoutMs?: number;
}

export interface DevTailorPlugin extends ChannelPlugin {
  /** Underlying server (null before start / after stop). For hub-client tool wiring and tests. */
  readonly server: DevTailorServer | null;
  /** Browser tools bound to the router; hub-client can expose these as MCP tools later. */
  browserTools(): ReturnType<typeof createBrowserTools>;
}

export function createDevTailorPlugin(opts: DevTailorPluginOptions = {}): DevTailorPlugin {
  let server: DevTailorServer | null = null;
  let hubRef: HubAPI | null = null;

  const plugin: DevTailorPlugin = {
    name: "devtailor",
    displayName: "DevTailor",
    aliases: ["dt"],
    capabilities: ["text"],
    get server() {
      return server;
    },

    async start(hub: HubAPI): Promise<void> {
      hubRef = hub;
      ensureDevTailorAllowlist(hub);
      const serverOpts: DevTailorServerOptions = {
        port: opts.port ?? (Number(process.env.DEVTAILOR_PORT) || DEFAULT_DEVTAILOR_PORT),
        activeClientGraceMs: opts.activeClientGraceMs,
        browserActionTimeoutMs: opts.browserActionTimeoutMs,
        log: (m) => hub.log(m),
        onReview: (review) => {
          hub.pushMessage(inbound("review", review.turnId, review.clientId, review.pageUrl, review.content));
        },
        onCancel: ({ turnId, clientId }) => {
          hub.pushMessage(inbound("cancel", turnId, clientId, "", CANCEL_CONTENT));
        },
      };
      const s = new DevTailorServer(serverOpts);
      try {
        const port = await s.start();
        server = s;
        setActiveDevTailorPlugin(plugin);
        hub.log(`listening on 127.0.0.1:${port}`);
        hub.reportReady();
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "EADDRINUSE") {
          // Never kill whoever holds the port (could be a standalone Bridge).
          throw new ChannelStartSkipError(`端口 ${serverOpts.port} 已被占用（可能有独立 Bridge 在运行），devtailor 通道跳过`);
        }
        throw err;
      }
    },

    /**
     * hub_reply path. `to` = sender_id (client_id). turn_id comes from raw.turn_id,
     * else the client's latest in-flight turn. `raw.final === false` keeps the turn open.
     */
    async send(params: SendParams): Promise<SendResult> {
      if (!server) return { success: false, error: "devtailor server not running" };
      if (params.type !== "text") return { success: false, error: "unsupported" };
      const rawTurn = params.raw?.turn_id;
      // `to` is the fixed sender id (or a real client id): the fixed id means "latest turn of any tab".
      const turnId = typeof rawTurn === "string" && rawTurn
        ? rawTurn
        : params.to === DEVTAILOR_SENDER_ID ? server.latestTurnFor() : server.latestTurnFor(params.to);
      if (!turnId) return { success: false, error: "no active turn for this client" };
      const final = params.raw?.final !== false;
      const ok = server.reply(turnId, params.content, final);
      return ok ? { success: true } : { success: false, error: "turn is not active or client disconnected" };
    },

    async stop(): Promise<void> {
      const s = server;
      server = null;
      setActiveDevTailorPlugin(null);
      if (s) await s.stop();
      hubRef?.log("stopped");
    },

    isNativeId(to: string): boolean {
      return to === DEVTAILOR_SENDER_ID || !!server?.hasClient(to);
    },

    browserTools() {
      return createBrowserTools({
        run: (action, params) => {
          if (!server) return Promise.resolve({ requestId: "", ok: false, error: { code: "NO_ACTIVE_TAB", message: "devtailor channel not running" } });
          return server.runBrowserAction(action, params);
        },
      });
    },
  };
  return plugin;
}
