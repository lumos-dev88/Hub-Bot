/**
 * Browser tools for the DevTailor channel, shaped so hub-client can later
 * register them as MCP tools (name / description / inputSchema + a handler
 * returning MCP-style content). This module is transport-free: it only needs a
 * `run(action, params)` function (BrowserActionRouter#run).
 *
 * Not yet ported: MCP `image` content extraction + saving screenshots to disk
 * (Bridge `mcp-browser-tools.ts#extractImages`). Data-URL images are replaced
 * by a short note so a screenshot can never flood the text channel.
 */

import type { BrowserActionName, BrowserActionResult } from "./browser-action-types.js";
import { createBrowserToolDefinitions, isBrowserToolName } from "./browser-tool-definitions.js";

export const NO_ACTIVE_TAB_HINT = "请先在浏览器扩展里点击“接管”当前页面";

export type BrowserToolRunner = (
  action: BrowserActionName,
  params: Record<string, unknown>,
) => Promise<BrowserActionResult>;

export interface BrowserToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface BrowserToolCallResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

export function listBrowserTools(): BrowserToolDescriptor[] {
  return createBrowserToolDefinitions().map((def) => ({
    name: def.name,
    description: def.description,
    inputSchema: def.parameters,
  }));
}

function text(payload: unknown, isError = false): BrowserToolCallResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }], ...(isError ? { isError: true } : {}) };
}

function stripImages(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    return value.startsWith("data:image/") ? "[image omitted: image transport not migrated yet]" : value;
  }
  if (depth > 20 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => stripImages(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = stripImages(v, depth + 1);
  return out;
}

export function createBrowserTools(options: { run: BrowserToolRunner; onActivity?: () => void }) {
  const { run, onActivity } = options;

  async function call(name: string, args: unknown): Promise<BrowserToolCallResult> {
    if (!isBrowserToolName(name)) return text({ ok: false, error: { code: "UNKNOWN_TOOL", message: `Unknown browser tool: ${name}` } }, true);
    onActivity?.();
    const params = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
    let result: BrowserActionResult;
    try {
      result = await run(name, params);
    } catch (err) {
      return text({ ok: false, error: { code: "ACTION_FAILED", message: err instanceof Error ? err.message : String(err) } }, true);
    }
    onActivity?.();
    if (!result.ok) {
      const error = result.error
        ? { ...result.error, ...(result.error.code === "NO_ACTIVE_TAB" ? { hint: NO_ACTIVE_TAB_HINT } : {}) }
        : { code: "ACTION_FAILED", message: "Browser action failed" };
      return text({ ok: false, error }, true);
    }
    return text({ ok: true, result: stripImages(result.result) });
  }

  return { list: listBrowserTools, call };
}
