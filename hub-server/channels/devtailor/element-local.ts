/**
 * Local (no taken-over tab) handlers for the three element-library MCP tools
 * (get_element_targets / save_element_target / delete_element_target), ported from
 * Bridge `ws-server.ts#handleLocalBrowserAction`. The store is the single source of truth and
 * everything is scoped to `projectId`.
 */

import { randomUUID } from "node:crypto";

import type { StoredElementTarget } from "../../devtailor-store/types.js";
import type { BrowserActionName, BrowserActionResult } from "./browser-action-types.js";
import { publicElementTarget } from "./element-routes.js";
import type { ElementTargetStore } from "./element-routes.js";

const LOCAL_ELEMENT_ACTIONS: ReadonlySet<string> = new Set(["get_element_targets", "save_element_target", "delete_element_target"]);

export function isLocalElementAction(action: string): boolean {
  return LOCAL_ELEMENT_ACTIONS.has(action);
}

/** `callerRequestId`: correlation id owned by the caller (hub-server tool_status events), else `local_<uuid>`. */
export function runLocalElementAction(
  store: ElementTargetStore,
  action: BrowserActionName,
  params: Record<string, unknown>,
  projectId: string,
  callerRequestId?: string,
): BrowserActionResult {
  const requestId = callerRequestId || `local_${randomUUID()}`;
  const fail = (code: string, message: string): BrowserActionResult => ({ requestId, ok: false, error: { code, message } });
  try {
    switch (action) {
      case "get_element_targets": {
        const targets = [...store.listElementTargets(projectId)]
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .map((t) => publicElementTarget(t));
        return { requestId, ok: true, result: { targets } };
      }
      case "save_element_target": {
        const name = String(params.name || "").trim();
        if (!name) return fail("INVALID_PARAMS", "Missing element target name");
        const selector = String(params.selector || "");
        const xpath = String(params.xpath || "");
        const locatorRecipes = Array.isArray(params.locatorRecipes) ? params.locatorRecipes : [];
        if (!selector && !xpath && locatorRecipes.length === 0) {
          return fail("INVALID_PARAMS", "Missing locator: selector, xpath, or locatorRecipes required");
        }
        const now = Date.now();
        const id = String(params.id || params.targetId || `target_${randomUUID()}`);
        const previous = store.listElementTargets(projectId).find((t) => t.id === id);
        const target: StoredElementTarget = {
          id,
          name,
          description: String(params.description || ""),
          pagePattern: String(params.pagePattern || ""),
          pageUrl: String(params.pageUrl || ""),
          projectId,
          payload: { ...params, id, targetId: id, name },
          createdAt: previous?.createdAt || now,
          updatedAt: now,
        };
        store.saveElementTarget(target, projectId);
        return { requestId, ok: true, result: { target: publicElementTarget(target) } };
      }
      case "delete_element_target": {
        const targetId = String(params.targetId || "").trim();
        const targetName = String(params.targetName || "").trim().toLowerCase();
        if (!targetId && !targetName) return fail("INVALID_PARAMS", "Missing targetId or targetName");
        const all = store.listElementTargets(projectId);
        let deletedId = targetId;
        if (!targetId) deletedId = all.find((t) => String(t.name || "").trim().toLowerCase() === targetName)?.id ?? "";
        if (!deletedId || !all.some((t) => t.id === deletedId)) {
          return fail("NOT_FOUND", `Element target not found: ${targetId || targetName}`);
        }
        store.deleteElementTarget(deletedId, projectId);
        return { requestId, ok: true, result: { deleted: deletedId } };
      }
      default:
        return fail("UNEXPECTED_ACTION", `Unexpected local action: ${action}`);
    }
  } catch (err) {
    return fail("LOCAL_ACTION_ERROR", err instanceof Error && err.message ? err.message : "Local action failed");
  }
}
