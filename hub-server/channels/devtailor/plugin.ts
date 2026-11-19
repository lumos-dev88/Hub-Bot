/**
 * DevTailor channel plugin factory. The Hub loader only imports top-level
 * `channels/*.ts`, so `channels/devtailor.ts` re-exports `createDevTailorPlugin()`
 * as the default export; the implementation lives in this directory.
 */

import path from "node:path";
import { ChannelStartSkipError } from "../../types.js";
import { getHubDir, isLocked } from "../../config.js";
import { getInstances, touchInstance } from "../../instance-manager.js";
import { sendPermissionVerdict } from "../../approval.js";
import { filterBySubscription } from "../../resolve.js";
import { SessionStore } from "../../devtailor-store/session-store.js";
import type { AllowEntry, Allowlist, ChannelPlugin, HubAPI, InboundMessage, SendParams, SendResult } from "../../types.js";
import { DEFAULT_DEVTAILOR_PORT, DevTailorServer } from "./server.js";
import type { DevTailorServerOptions } from "./server.js";
import { createBrowserTools } from "./browser-tools.js";
import { setActiveDevTailorPlugin } from "./runtime.js";
import { fallbackDevTailorProject, listDevTailorProjects, resolveDevTailorInstance } from "./projects.js";
import type { ResolvedInstance } from "./projects.js";
import { mountElementRoutes } from "./element-mount.js";
import { mountDesignDocs } from "./design-docs-mount.js";
import type { DesignDocs } from "./design-docs.js";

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

/**
 * Hub InboundMessage of a review / cancel. `raw` is what hub-client turns into channel meta:
 * its four base keys (kind / turn_id / page_url / client_id) plus, for a review, every key of
 * `review-content.ts`'s meta (has_images / image_count / image_paths) verbatim.
 */
function inbound(
  kind: "review" | "cancel",
  turnId: string,
  clientId: string,
  pageUrl: string,
  content: string,
  targetInstanceId?: string,
  meta?: Record<string, string>,
): InboundMessage {
  // The four base keys are written last so they always describe this message (meta.page_url is
  // truncated to 500 chars; raw keeps the full one like before).
  const raw: Record<string, unknown> = {
    ...(kind === "review" ? meta ?? {} : {}),
    kind,
    turn_id: turnId,
    page_url: pageUrl,
    client_id: clientId,
  };
  return {
    ...(targetInstanceId ? { targetInstanceId } : {}),
    channel: "devtailor",
    from: DEVTAILOR_SENDER_NICKNAME,
    fromId: DEVTAILOR_SENDER_ID,
    content,
    raw,
  };
}

/** Is any Claude instance online and subscribed to devtailor (and the Hub not locked)? */
export function hasOnlineDevTailorInstance(projectId?: string): boolean {
  if (isLocked()) return false;
  if (projectId) return resolveDevTailorInstance(projectId) !== null;
  return filterBySubscription([...getInstances().keys()], "devtailor", false).length > 0;
}

export interface DevTailorPluginOptions {
  port?: number;
  /** Directory of sessions.db; default <FORGE_HUB_DIR>/devtailor. */
  dataDir?: string;
  hasOnlineInstance?: (projectId?: string) => boolean;
  /** Test hook: how a project maps to a Claude instance. Default: projects.ts rules. */
  resolveInstance?: (projectId?: string) => ResolvedInstance | null;
  replyTimeoutMs?: number;
  noticeDelayMs?: number;
  activeClientGraceMs?: number;
  browserActionTimeoutMs?: number;
  /** Sidebar approval card timeout (no decision -> deny). Default 300_000 (the Bridge constant). */
  approvalTimeoutMs?: number;
  /** Sidebar question card timeout (no answer -> dismissed). Default 300_000. */
  questionTimeoutMs?: number;
}

export interface DevTailorPlugin extends ChannelPlugin {
  /** Underlying server (null before start / after stop). For hub-client tool wiring and tests. */
  readonly server: DevTailorServer | null;
  /** Design-spec library mounted on the server (null before start / after stop). */
  readonly designDocs: DesignDocs | null;
  /** Browser tools bound to the router; hub-client can expose these as MCP tools later. */
  browserTools(opts?: { projectId?: string }): ReturnType<typeof createBrowserTools>;
}

export function createDevTailorPlugin(opts: DevTailorPluginOptions = {}): DevTailorPlugin {
  let server: DevTailorServer | null = null;
  let hubRef: HubAPI | null = null;
  let store: SessionStore | null = null;
  let designDocs: DesignDocs | null = null;

  const plugin: DevTailorPlugin = {
    name: "devtailor",
    displayName: "DevTailor",
    aliases: ["dt"],
    capabilities: ["text"],
    get server() {
      return server;
    },
    get designDocs() {
      return designDocs;
    },

    async start(hub: HubAPI): Promise<void> {
      hubRef = hub;
      ensureDevTailorAllowlist(hub);
      const dataDir = opts.dataDir ?? path.join(getHubDir(), "devtailor");
      store = new SessionStore(path.join(dataDir, "sessions.db"), { log: (m) => hub.log(m) });
      const resolveInstance = opts.resolveInstance ?? resolveDevTailorInstance;
      // Strict routing (no instance for the project -> the review is not accepted) unless a test overrides hasOnlineInstance.
      const strict = !opts.hasOnlineInstance;
      const target = (projectId: string): string | undefined => {
        const r = resolveInstance(projectId || undefined);
        if (!r && strict) throw new Error("no_claude_instance");
        if (r) touchInstance(r.instanceId);
        return r?.instanceId;
      };
      const serverOpts: DevTailorServerOptions = {
        store,
        hasOnlineInstance: opts.hasOnlineInstance ?? ((projectId) => !isLocked() && resolveInstance(projectId || undefined) !== null),
        listProjects: listDevTailorProjects,
        fallbackProject: () => fallbackDevTailorProject(resolveInstance),
        // Kept explicit: the fallback project follows the injected resolver in tests.
        defaultProjectId: () => resolveInstance(undefined)?.projectId ?? "",
        replyTimeoutMs: opts.replyTimeoutMs,
        noticeDelayMs: opts.noticeDelayMs,
        port: opts.port ?? (Number(process.env.DEVTAILOR_PORT) || DEFAULT_DEVTAILOR_PORT),
        activeClientGraceMs: opts.activeClientGraceMs,
        browserActionTimeoutMs: opts.browserActionTimeoutMs,
        approvalTimeoutMs: opts.approvalTimeoutMs,
        questionTimeoutMs: opts.questionTimeoutMs,
        // Reviews: screenshots land in <dataDir>/images (same convention as the image store).
        imagesDir: path.join(dataDir, "images"),
        log: (m) => hub.log(m),
        onReview: (review) => {
          hub.pushMessage(inbound("review", review.turnId, review.clientId, review.pageUrl, review.content, target(review.projectId), review.meta));
        },
        onCancel: ({ turnId, clientId, projectId }) => {
          hub.pushMessage(inbound("cancel", turnId, clientId, "", CANCEL_CONTENT, target(projectId)));
        },
        // Sidebar approval verdict -> the hub-client instance of that project (the same
        // `permission_response` relay the IM approval uses; see hub-server/approval.ts).
        onPermissionVerdict: ({ requestId, behavior, projectId }) => {
          const instanceId = resolveInstance(projectId || undefined)?.instanceId;
          if (!instanceId) {
            hub.log(`[approval] ${requestId} ${behavior} dropped: no instance for project ${projectId || "-"}`);
            return;
          }
          const delivery = sendPermissionVerdict(instanceId, requestId, behavior, {
            channel: "devtailor",
            from: DEVTAILOR_SENDER_NICKNAME,
            fromId: DEVTAILOR_SENDER_ID,
          });
          if (!delivery.ok) {
            hub.log(`[approval] ${requestId} ${behavior} not delivered (${delivery.reason})`);
          }
        },
      };
      const s = new DevTailorServer(serverOpts);
      mountElementRoutes(s);
      // Design specs (DESIGN.md): files in <dataDir>/design/<project>/<uuid>.md, metadata in the
      // session store. Mounted right where the element routes are; the returned instance feeds
      // the /review prompt (`server.designDocPaths`). Its lifetime is the plugin's.
      const docs = mountDesignDocs(s, { dataDir, store: s.store, log: (m) => hub.log(m) });
      designDocs = docs;
      s.setDesignDocs(docs);
      try {
        const port = await s.start();
        server = s;
        setActiveDevTailorPlugin(plugin);
        hub.log(`listening on 127.0.0.1:${port}`);
        hub.reportReady();
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        designDocs = null;
        s.setDesignDocs(null);
        if (code === "EADDRINUSE") {
          // Never kill whoever holds the port (could be a standalone Bridge).
          store?.close();
          store = null;
          throw new ChannelStartSkipError(`端口 ${serverOpts.port} 已被占用（可能有独立 Bridge 在运行），devtailor 通道跳过`);
        }
        store?.close();
        store = null;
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
      if (s) {
        s.setDesignDocs(null);
        await s.stop();
      }
      designDocs = null;
      store?.close();
      store = null;
      hubRef?.log("stopped");
    },

    isNativeId(to: string): boolean {
      return to === DEVTAILOR_SENDER_ID || !!server?.hasClient(to);
    },

    browserTools(toolOpts) {
      return createBrowserTools({
        run: (action, params) => {
          if (!server) return Promise.resolve({ requestId: "", ok: false, error: { code: "NO_ACTIVE_TAB", message: "devtailor channel not running" } });
          return server.runBrowserAction(action, params, toolOpts?.projectId ?? "");
        },
      });
    },
  };
  return plugin;
}
