/**
 * Element-target HTTP routes — the `/element-targets` CRUD surface of the
 * DevTailor Bridge, ported from `_ref/ws-server.ts` (`handleElementTargets*`,
 * ~line 569 route table / ~1219 handlers) to a framework-free Web
 * `Request`/`Response` handler.
 *
 * The handler is a pure function of (request, url, store, projectId): it does
 * not own a listener, so `server.ts` (or anything else) can mount it without
 * any new lifecycle. Paths it does not own resolve to `null`, which lets the
 * caller fall through to its own 404.
 *
 * Behaviour differences vs. the Node original are only these:
 *   - the in-memory `elementTargets` Map is gone; the store is the single
 *     source of truth (the original kept both and could drift);
 *   - element targets are always scoped to `projectId`, so two projects can
 *     hold independent libraries and never see each other's targets;
 *   - GET `/element-targets` deliberately does not filter by page URL (the
 *     original did not either) so an agent can reuse targets across pages.
 *
 * Logging: nothing here writes to stdout; store errors surface as JSON.
 */

import { randomUUID } from 'node:crypto';

import type { StoredElementTarget } from '../../devtailor-store/types.js';

/** Request body cap, same as the Node original's `readJson` default. */
const MAX_BODY_BYTES = 12 * 1024 * 1024;

/** Route prefix owned by this module. */
const ELEMENT_TARGETS_PATH = '/element-targets';
const ELEMENT_TARGETS_PREFIX = '/element-targets/';

/**
 * The subset of `SessionStore` these routes need. Signatures mirror
 * `hub-server/devtailor-store/session-store.ts` exactly (`projectId` last) so a
 * `SessionStore` instance can be passed straight in — the store owns
 * persistence and the `''` → default-project fallback.
 */
export interface ElementTargetStore {
  saveElementTarget(target: StoredElementTarget, projectId?: string): void;
  deleteElementTarget(targetId: string, projectId?: string): void;
  listElementTargets(projectId?: string): StoredElementTarget[];
}

/**
 * Wire shape of a target: the free-form payload plus the canonical fields, with
 * timestamps as ISO strings — identical to the original `publicElementTarget`.
 */
export function publicElementTarget(target: StoredElementTarget): Record<string, unknown> {
  return {
    ...target.payload,
    id: target.id,
    targetId: target.id,
    name: target.name,
    description: target.description || '',
    pagePattern: target.pagePattern || '',
    pageUrl: target.pageUrl || '',
    createdAt: new Date(target.createdAt).toISOString(),
    updatedAt: new Date(target.updatedAt).toISOString(),
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** Parse the body like the original: empty body → `{}`, invalid JSON → throw. */
async function readJsonBody(req: Request): Promise<unknown> {
  const text = await req.text();
  if (text.length > MAX_BODY_BYTES) throw new Error('Request body too large');
  try {
    return JSON.parse(text || '{}');
  } catch {
    throw new Error('Invalid JSON');
  }
}

/** GET /element-targets — full library of the project, newest first. */
function handleList(store: ElementTargetStore, projectId: string): Response {
  const targets = [...store.listElementTargets(projectId)]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map(target => publicElementTarget(target));
  return json(200, { ok: true, targets });
}

/** POST /element-targets — create or update one target. */
async function handleSave(
  req: Request,
  store: ElementTargetStore,
  projectId: string,
): Promise<Response> {
  try {
    // Same tolerance as the original: anything that is not an object is read as
    // an empty body, so it fails on the `name` check rather than a type error.
    const parsed = await readJsonBody(req);
    const body =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : ({} as Record<string, unknown>);

    const name = String(body.name || '').trim();
    if (!name) return json(400, { ok: false, error: 'Missing element target name' });

    const selector = String(body.selector || '');
    const xpath = String(body.xpath || '');
    const locatorRecipes = Array.isArray(body.locatorRecipes) ? body.locatorRecipes : [];
    if (!selector && !xpath && locatorRecipes.length === 0) {
      return json(400, { ok: false, error: 'Missing locator: selector, xpath, or locatorRecipes required' });
    }

    const now = Date.now();
    const id = String(body.id || body.targetId || `target_${randomUUID()}`);
    const previous = store.listElementTargets(projectId).find(target => target.id === id);
    const target: StoredElementTarget = {
      id,
      name,
      description: String(body.description || ''),
      pagePattern: String(body.pagePattern || ''),
      pageUrl: String(body.pageUrl || ''),
      projectId,
      payload: { ...body, id, targetId: id, name },
      createdAt: previous?.createdAt || now,
      updatedAt: now,
    };
    store.saveElementTarget(target, projectId);
    return json(200, { ok: true, target: publicElementTarget(target) });
  } catch (err) {
    const message = err instanceof Error && err.message ? err.message : 'Invalid element target payload';
    return json(400, { ok: false, error: message });
  }
}

/** DELETE /element-targets/:id — idempotent (deleting a missing id is still ok). */
function handleDelete(
  store: ElementTargetStore,
  projectId: string,
  rawId: string,
): Response {
  let id: string;
  try {
    id = decodeURIComponent(rawId);
  } catch {
    return json(500, { ok: false, error: 'Delete failed' });
  }
  if (!id) return json(400, { ok: false, error: 'Missing element target id' });
  try {
    store.deleteElementTarget(id, projectId);
  } catch (err) {
    const message = err instanceof Error && err.message ? err.message : 'Delete failed';
    return json(500, { ok: false, error: message });
  }
  return json(200, { ok: true, deleted: id });
}

/**
 * Handle `/element-targets` requests for one project.
 *
 * @returns the response, or `null` when the method+path pair is not ours
 *          (the caller should keep routing / answer 404 itself).
 */
export async function handleElementTargets(
  req: Request,
  url: URL,
  store: ElementTargetStore,
  projectId: string,
): Promise<Response | null> {
  const { pathname } = url;

  if (pathname === ELEMENT_TARGETS_PATH) {
    if (req.method === 'GET') return handleList(store, projectId);
    if (req.method === 'POST') return handleSave(req, store, projectId);
    return null;
  }

  if (req.method === 'DELETE' && pathname.startsWith(ELEMENT_TARGETS_PREFIX)) {
    return handleDelete(store, projectId, pathname.slice(ELEMENT_TARGETS_PREFIX.length));
  }

  return null;
}
