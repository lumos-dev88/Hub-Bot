/**
 * Thin Node req/res -> Web Request/Response adapter that mounts the element-library routes
 * (`element-routes.ts`, unchanged) on a DevTailorServer through `registerRoute`.
 *
 * projectId: request body (`projectId` / `payload.projectId`) > query `projectId` > header
 * `X-DevTailor-Project` > the server's default project (fallback rule of the project channel;
 * today's extension sends no projectId).
 */

import type { DevTailorRouteContext, DevTailorServer } from "./server.js";
import { handleElementTargets } from "./element-routes.js";

function firstString(...c: unknown[]): string {
  for (const v of c) if (typeof v === "string" && v) return v;
  return "";
}

async function handle(server: DevTailorServer, ctx: DevTailorRouteContext, hasBody: boolean): Promise<void> {
  let bodyText: string | undefined;
  let bodyProject = "";
  if (hasBody) {
    try {
      const parsed = await ctx.readJson();
      bodyText = JSON.stringify(parsed ?? {});
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const b = parsed as Record<string, unknown>;
        const payload = b.payload && typeof b.payload === "object" ? (b.payload as Record<string, unknown>) : {};
        bodyProject = firstString(b.projectId, payload.projectId);
      }
    } catch (err) {
      const status = (err as { status?: number })?.status ?? 400;
      ctx.sendJson(status, { ok: false, error: err instanceof Error && err.message ? err.message : "Invalid request body" });
      return;
    }
  }
  const header = ctx.req.headers["x-devtailor-project"];
  const projectId = firstString(bodyProject, ctx.url.searchParams.get("projectId"), Array.isArray(header) ? header[0] : header) || server.defaultProjectId();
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
