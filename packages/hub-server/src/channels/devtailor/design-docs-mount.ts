/**
 * `/design-docs` routes on a DevTailorServer, ported from the Bridge
 * `ws-server.ts#handleDesignDocs` (~line 227) and mounted through
 * `registerRoute` exactly like `element-mount.ts` does for the element library.
 *
 * Wire contract (unchanged from the Bridge):
 *   GET  /design-docs         → 200 { ok, docs, enabledPaths }
 *   POST /design-docs         → 200 { ok, doc, docs }
 *   POST /design-docs/toggle  → 200 { ok, doc, docs }
 *   POST /design-docs/delete  → 200 { ok, deleted, docs }
 *   errors                    → 400 / 404 / 409 / 413 / 503 { ok:false, code, error }
 *   body parse failure        → 400 { ok:false, code:"invalid_body", error:<reason> }
 *   unexpected failure        → 500 { ok:false, code:"design_doc_error", error:"Design docs operation failed" }
 *
 * Legacy `projectId` (body `projectId` / `payload.projectId`, query, header
 * `X-DevTailor-Project`) is accepted and ignored: there is one global library.
 *
 * Registered routes run after the guard, so these endpoints are only reachable
 * for requests carrying a valid extension Origin / client header.
 */

import type { DevTailorRouteContext, DevTailorServer } from "./server.js";
import { DesignDocs, DesignDocsError } from "./design-docs.js";

/** Body cap for these routes, same default as the server's own `readJson`. */
const MAX_BODY_BYTES = 12 * 1024 * 1024;

export interface DesignDocsMountOptions {
  /** Root data directory; files land in `<dataDir>/design/_/<uuid>.md`. */
  dataDir: string;
  /** Settings store holding the `design_docs` metadata key (the session store). */
  store: DevTailorRouteContext["store"];
  /** Injected logger (hub.log). Defaults to the route context's own `ctx.log`. */
  log?: (msg: string) => void;
}

/** Maps a thrown error to the Bridge's JSON error body (Bridge: `BridgeError` → 500 fallback). */
function sendError(ctx: DevTailorRouteContext, log: (msg: string) => void, err: unknown): void {
  if (err instanceof DesignDocsError) {
    ctx.sendJson(err.status, { ok: false, code: err.code, error: err.message, ...err.extra });
    return;
  }
  // Bridge: `logError('[DesignDocs] route error: ...')` — here the hub log.
  log(`[DesignDocs] route error: ${(err as Error)?.message || String(err)}`);
  ctx.sendJson(500, { ok: false, code: "design_doc_error", error: "Design docs operation failed" });
}

/** Runs a handler and answers 200 with its result, or with the mapped error. */
function sendResult(ctx: DevTailorRouteContext, log: (msg: string) => void, run: () => unknown): void {
  let body: unknown;
  try {
    body = run();
  } catch (err) {
    sendError(ctx, log, err);
    return;
  }
  ctx.sendJson(200, body);
}

/** Body → `{ ok: true }`; a non-object body is read as `{}` (Bridge behaviour). */
async function readBody(ctx: DevTailorRouteContext): Promise<Record<string, unknown>> {
  let value: unknown;
  try {
    value = await ctx.readJson(MAX_BODY_BYTES);
  } catch (err) {
    // Bridge: `throw new BridgeError(400, 'invalid_body', err?.message || 'Invalid request body')`.
    const message = err instanceof Error && err.message ? err.message : "Invalid request body";
    throw new DesignDocsError(400, "invalid_body", message);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

/**
 * Mounts GET/POST `/design-docs` and POST `/design-docs/toggle|delete`.
 *
 * Returns the mounted `DesignDocs` instance: the prompt builder asks it for
 * `getEnabledDesignDocPaths()`.
 */
export function mountDesignDocs(server: DevTailorServer, opts: DesignDocsMountOptions): DesignDocs {
  // Storage and route events go to the injected logger. Without one, the
  // server's own logger is used (`ctx.log` is hub.log); it can only be read off
  // a request context, so it is bound on the first request.
  let bound: ((msg: string) => void) | null = opts.log ?? null;
  const log = (msg: string) => bound?.(msg);
  const docs = new DesignDocs({ dataDir: opts.dataDir, store: opts.store, log });
  const logWith = (ctx: DevTailorRouteContext) => {
    bound ??= ctx.log;
    return log;
  };

  /** Shared POST plumbing: parse (invalid_body on failure), run, answer. */
  async function post(
    ctx: DevTailorRouteContext,
    action: (body: Record<string, unknown>) => unknown,
  ): Promise<void> {
    let body: Record<string, unknown>;
    try {
      body = await readBody(ctx);
    } catch (err) {
      sendError(ctx, logWith(ctx), err);
      return;
    }
    sendResult(ctx, logWith(ctx), () => action(body));
  }

  server.registerRoute("GET /design-docs", (ctx) => {
    sendResult(ctx, logWith(ctx), () => ({
      ok: true,
      docs: docs.list(),
      enabledPaths: docs.enabledPaths(),
    }));
  });

  server.registerRoute("POST /design-docs", (ctx) =>
    post(ctx, (body) => ({
      ok: true,
      doc: docs.add(body.name, body.content),
      docs: docs.list(),
    })),
  );

  server.registerRoute("POST /design-docs/toggle", (ctx) =>
    post(ctx, (body) => ({
      ok: true,
      doc: docs.toggle(body.id, body.enabled),
      docs: docs.list(),
    })),
  );

  server.registerRoute("POST /design-docs/delete", (ctx) =>
    post(ctx, (body) => {
      docs.remove(body.id);
      return { ok: true, deleted: body.id, docs: docs.list() };
    }),
  );

  return docs;
}