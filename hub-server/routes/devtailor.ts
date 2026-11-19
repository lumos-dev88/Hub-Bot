/**
 * Internal, token-authed API used by hub-client (same 9900 port, no new listener):
 *   GET  /devtailor/tools  -> browser tool descriptors (source of truth for hub-client's tool list)
 *   POST /devtailor/tool   -> run one browser tool ({name, arguments}) via the devtailor plugin
 *   POST /devtailor/reply  -> reply tool ({turn_id?, text?, final?})
 * Tool calls do not depend on the turn's origin (browser or wechat). Responses are MCP-shaped
 * ({content:[{type:"text",text}], isError?}) so hub-client can return them unchanged.
 */

import { isLocked } from "../config.js";
import { touchInstance } from "../instance-manager.js";
import { getActiveDevTailorPlugin } from "../channels/devtailor/runtime.js";
import { listBrowserTools } from "../channels/devtailor/browser-tools.js";

function errorResult(message: string, status = 200): Response {
  return Response.json({ content: [{ type: "text", text: message }], isError: true }, { status });
}

export function handleDevTailorTools(): Response {
  return Response.json({ tools: listBrowserTools() });
}

async function readBody(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const body = await req.json();
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Caller identity from hub-client: body.projectId + X-Hub-Instance header (marks the instance as recently active). */
function callerProject(req: Request, body: Record<string, unknown>): string {
  touchInstance(req.headers.get("x-hub-instance"));
  return typeof body.projectId === "string" ? body.projectId : "";
}

export async function handleDevTailorTool(req: Request): Promise<Response> {
  if (isLocked()) return errorResult("Hub 已锁定，浏览器工具不可用");
  const plugin = getActiveDevTailorPlugin();
  if (!plugin) return errorResult("devtailor channel not running");
  const body = await readBody(req);
  if (!body || typeof body.name !== "string") return errorResult("missing tool name", 400);
  const result = await plugin.browserTools({ projectId: callerProject(req, body) }).call(body.name, body.arguments);
  return Response.json(result);
}

export async function handleDevTailorReply(req: Request): Promise<Response> {
  if (isLocked()) return errorResult("Hub 已锁定");
  const plugin = getActiveDevTailorPlugin();
  const server = plugin?.server;
  if (!server) return errorResult("devtailor channel not running");
  const body = await readBody(req);
  if (!body) return errorResult("invalid request body", 400);
  const turnId = typeof body.turn_id === "string" ? body.turn_id : undefined;
  const text = typeof body.text === "string" ? body.text : undefined;
  const final = typeof body.final === "boolean" ? body.final : undefined;
  const r = server.handleReply({ turnId, text, final, projectId: callerProject(req, body) });
  if (!r.ok) return errorResult(r.error);
  return Response.json({ content: [{ type: "text", text: final === true ? `done (turn ${r.turnId})` : `sent (turn ${r.turnId})` }] });
}
