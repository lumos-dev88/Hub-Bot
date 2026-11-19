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
 * projectId: request body (`projectId` / `payload.projectId`) > query `projectId` >
 * header `X-DevTailor-Project` > the server's default project — the same order
 * `element-mount.ts` uses. Documents and metadata of two projects are fully
 * separate; the project id is normalised into a folder-name segment by
 * `designProjectSegment`, so it can never escape the design directory.
 *
 * Registered routes run after the guard, so these endpoints are only reachable
 * for requests carrying a valid extension Origin / client header.
 */

import type { DevTailorRouteContext, DevTailorServer } from "./server.js";
import { DesignDocs, DesignDocsError } from "./design-docs.js";

/** Body cap for these routes, same default as the server's own `readJson`. */
const MAX_BODY_BYTES = 12 * 1024 * 1024;

export interface DesignDocsMountOptions {
  /** Root data directory; files land in `<dataDir>/design/<project>/<uuid>.md`. */
  dataDir: string;
  /** Settings store holding the `design_docs` metadata key (the session store). */
  store: DevTailorRouteContext["store"];
  /** Injected logger (hub.log). Defaults to the route context's own `ctx.log`. */
  log?: (msg: string) => void;
}

function firstString(...candidates: unknown[]): string {
  for (const v of candidates) if (typeof v === "string" && v) return v;
  return "";
}

interface ParsedBody {
  body: Record<string, unknown>;
  projectId: string;
}

/** Body → `{ body, projectId }`; a non-object body is read as `{}` (Bridge behaviour). */
async function readBody(ctx: DevTailorRouteContext): Promise<ParsedBody> {
  let value: unknown;
  try {
    value = await ctx.readJson(MAX_BODY_BYTES);
  } catch (err) {
    // Bridge: `throw new BridgeError(400, 'invalid_body', err?.message || 'Invalid request body')`.
    const message = err instanceof Error && err.message ? err.message : "Invalid request body";
    throw new DesignDocsError(400, "invalid_body", message);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { body: {}, projectId: "" };
  const body = value as Record<string, unknown>;
  const payload =
    body.payload && typeof body.payload === "object" && !Array.isArray(body.payload)
      ? (body.payload as Record<string, unknown>)
      : {};
  return { body, projectId: firstString(body.projectId, payload.projectId) };
}

/** projectId from body > query > header > the server's default project. */
function resolveProjectId(ctx: DevTailorRouteContext, fromBody: string, fallback: string): string {
  const header = ctx.req.headers["x-devtailor-project"];
  return (
    firstString(fromBody, ctx.url.searchParams.get("projectId"), Array.isArray(header) ? header[0] : header) ||
    fallback
  );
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

/**
 * Mounts GET/POST `/design-docs` and POST `/design-docs/toggle|delete`.
 *
 * Returns the mounted `DesignDocs` instance: the prompt builder asks it for
 * `getEnabledDesignDocPaths(projectId)`.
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

  /** Shared POST plumbing: parse (invalid_body on failure), resolve project, run, answer. */
  async function post(
    ctx: DevTailorRouteContext,
    action: (body: Record<string, unknown>, projectId: string) => unknown,
  ): Promise<void> {
    let parsed: ParsedBody;
    try {
      parsed = await readBody(ctx);
    } catch (err) {
      sendError(ctx, logWith(ctx), err);
      return;
    }
    const projectId = resolveProjectId(ctx, parsed.projectId, server.defaultProjectId());
    sendResult(ctx, logWith(ctx), () => action(parsed.body, projectId));
  }

  server.registerRoute("GET /design-docs", (ctx) => {
    const projectId = resolveProjectId(ctx, "", server.defaultProjectId());
    sendResult(ctx, logWith(ctx), () => ({
      ok: true,
      docs: docs.list(projectId),
      enabledPaths: docs.enabledPaths(projectId),
    }));
  });

  server.registerRoute("POST /design-docs", (ctx) =>
    post(ctx, (body, projectId) => ({
      ok: true,
      doc: docs.add(projectId, body.name, body.content),
      docs: docs.list(projectId),
    })),
  );

  server.registerRoute("POST /design-docs/toggle", (ctx) =>
    post(ctx, (body, projectId) => ({
      ok: true,
      doc: docs.toggle(projectId, body.id, body.enabled),
      docs: docs.list(projectId),
    })),
  );

  server.registerRoute("POST /design-docs/delete", (ctx) =>
    post(ctx, (body, projectId) => {
      docs.remove(projectId, body.id);
      return { ok: true, deleted: body.id, docs: docs.list(projectId) };
    }),
  );

  return docs;
}
