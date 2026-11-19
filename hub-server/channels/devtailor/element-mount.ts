/**
 * Thin Node req/res -> Web Request/Response adapter that mounts the element-library routes
 * (`element-routes.ts`, unchanged) on a DevTailorServer through `registerRoute`.
 *
 * projectId: the server's unified `resolveProjectId` — request body (`projectId` /
 * `payload.projectId`) > query `projectId` > header `X-DevTailor-Project` > the server's default
 * (fallback project of the project channel).
 */

import type { DevTailorRouteContext, DevTailorServer } from "./server.js";
import { handleElementTargets } from "./element-routes.js";

async function handle(server: DevTailorServer, ctx: DevTailorRouteContext, hasBody: boolean): Promise<void> {
  let bodyText: string | undefined;
  let body: unknown;
  if (hasBody) {
    try {
      body = await ctx.readJson();
      bodyText = JSON.stringify(body ?? {});
    } catch (err) {
      const status = (err as { status?: number })?.status ?? 400;
      ctx.sendJson(status, { ok: false, error: err instanceof Error && err.message ? err.message : "Invalid request body" });
      return;
    }
  }
  const projectId = server.resolveProjectId(ctx.req, ctx.url, body);
  const req = new Request(ctx.url, {
    method: ctx.req.method,
    ...(bodyText !== undefined ? { body: bodyText, headers: { "Content-Type": "application/json" } } : {}),
  });
  const res = await handleElementTargets(req, ctx.url, ctx.store, projectId);
  if (!res) {
    ctx.sendJson(404, { error: "Not found" });
    return;
  }
  ctx.sendJson(res.status, await res.json());
}

/** Mount GET/POST /element-targets and DELETE /element-targets/:id. */
export function mountElementRoutes(server: DevTailorServer): void {
  server.registerRoute("GET /element-targets", (ctx) => handle(server, ctx, false));
  server.registerRoute("POST /element-targets", (ctx) => handle(server, ctx, true));
  server.registerRoute("DELETE /element-targets/:id", (ctx) => handle(server, ctx, false));
}
