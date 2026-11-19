/**
 * Element-target routes — bun:test coverage for `handleElementTargets`.
 *
 * The store is the real `SessionStore` on `:memory:`, so these tests exercise
 * the same SQL that production uses (project scoping included). Only the HTTP
 * surface is substituted with Web `Request`/`URL` objects.
 *
 * Run: bun test hub-server/channels/devtailor/element-routes.test.ts
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { SessionStore } from '../../devtailor-store/session-store.js';
import { handleElementTargets } from './element-routes.js';

const BASE = 'http://127.0.0.1:34781';
const PROJECT_A = 'project-a';
const PROJECT_B = 'project-b';

let store: SessionStore;

beforeEach(() => {
  store = new SessionStore(':memory:');
});

afterEach(() => {
  store.close();
});

function request(
  method: string,
  path: string,
  body?: unknown,
): { req: Request; url: URL } {
  const url = new URL(`${BASE}${path}`);
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
    init.headers = { 'Content-Type': 'application/json' };
  }
  return { req: new Request(url, init), url };
}

async function call(
  method: string,
  path: string,
  body?: unknown,
  projectId = PROJECT_A,
): Promise<{ status: number; json: any } | null> {
  const { req, url } = request(method, path, body);
  const res = await handleElementTargets(req, url, store, projectId);
  if (res === null) return null;
  return { status: res.status, json: await res.json() };
}

const SAMPLE_TARGET = {
  name: '登录按钮',
  selector: '#login',
  pagePattern: '/login',
  pageUrl: 'http://example.com/login',
  description: '主登录按钮',
};

describe('handleElementTargets', () => {
  it('saves, lists and deletes an element target', async () => {
    const saved = await call('POST', '/element-targets', { ...SAMPLE_TARGET, id: 'target_login' });
    expect(saved).not.toBeNull();
    expect(saved!.status).toBe(200);
    expect(saved!.json.ok).toBe(true);

    const target = saved!.json.target;
    expect(target.id).toBe('target_login');
    expect(target.targetId).toBe('target_login'); // alias kept from the original payload shape
    expect(target.name).toBe('登录按钮');
    expect(target.selector).toBe('#login'); // payload fields are flattened onto the wire object
    expect(target.description).toBe('主登录按钮');
    expect(target.pagePattern).toBe('/login');
    expect(target.pageUrl).toBe('http://example.com/login');
    expect(typeof target.createdAt).toBe('string');
    expect(Number.isNaN(Date.parse(target.createdAt))).toBe(false);
    expect(Number.isNaN(Date.parse(target.updatedAt))).toBe(false);

    const listed = await call('GET', '/element-targets');
    expect(listed!.status).toBe(200);
    expect(listed!.json.ok).toBe(true);
    expect(listed!.json.targets).toHaveLength(1);
    expect(listed!.json.targets[0].id).toBe('target_login');

    const deleted = await call('DELETE', '/element-targets/target_login');
    expect(deleted!.status).toBe(200);
    expect(deleted!.json).toEqual({ ok: true, deleted: 'target_login' });

    const afterDelete = await call('GET', '/element-targets');
    expect(afterDelete!.json.targets).toEqual([]);
  });

  it('keeps createdAt on update and bumps updatedAt', async () => {
    const first = await call('POST', '/element-targets', { ...SAMPLE_TARGET, id: 'target_edit' });
    await Bun.sleep(5);
    const second = await call('POST', '/element-targets', {
      ...SAMPLE_TARGET,
      id: 'target_edit',
      name: '登录按钮 v2',
    });

    expect(second!.status).toBe(200);
    expect(second!.json.target.name).toBe('登录按钮 v2');
    expect(second!.json.target.createdAt).toBe(first!.json.target.createdAt);
    expect(Date.parse(second!.json.target.updatedAt)).toBeGreaterThanOrEqual(
      Date.parse(first!.json.target.updatedAt),
    );
    expect((await call('GET', '/element-targets'))!.json.targets).toHaveLength(1);
  });

  it('lists every target of the project even when page urls differ', async () => {
    await call('POST', '/element-targets', { ...SAMPLE_TARGET, id: 'a1', pageUrl: 'http://example.com/a' });
    await call('POST', '/element-targets', { ...SAMPLE_TARGET, id: 'a2', pageUrl: 'http://example.com/b' });

    const listed = await call('GET', '/element-targets?pageUrl=http://example.com/a');
    expect(listed!.json.targets.map((t: any) => t.id).sort()).toEqual(['a1', 'a2']);
  });

  it('isolates element targets per project in both directions', async () => {
    await call('POST', '/element-targets', { ...SAMPLE_TARGET, id: 'a1' }, PROJECT_A);
    await call('POST', '/element-targets', { ...SAMPLE_TARGET, id: 'b1' }, PROJECT_B);

    const listA = await call('GET', '/element-targets', undefined, PROJECT_A);
    const listB = await call('GET', '/element-targets', undefined, PROJECT_B);
    expect(listA!.json.targets.map((t: any) => t.id)).toEqual(['a1']);
    expect(listB!.json.targets.map((t: any) => t.id)).toEqual(['b1']);

    // Deleting in project B must not touch project A's library.
    expect((await call('DELETE', '/element-targets/a1', undefined, PROJECT_B))!.json.deleted).toBe('a1');
    expect((await call('GET', '/element-targets', undefined, PROJECT_A))!.json.targets).toHaveLength(1);
    expect((await call('GET', '/element-targets', undefined, PROJECT_B))!.json.targets).toHaveLength(1);
  });

  it('rejects invalid bodies with 400', async () => {
    const missingName = await call('POST', '/element-targets', { selector: '#x' });
    expect(missingName!.status).toBe(400);
    expect(missingName!.json).toEqual({ ok: false, error: 'Missing element target name' });

    const blankName = await call('POST', '/element-targets', { name: '   ', selector: '#x' });
    expect(blankName!.status).toBe(400);
    expect(blankName!.json.error).toBe('Missing element target name');

    const missingLocator = await call('POST', '/element-targets', { name: 'no locator' });
    expect(missingLocator!.status).toBe(400);
    expect(missingLocator!.json).toEqual({
      ok: false,
      error: 'Missing locator: selector, xpath, or locatorRecipes required',
    });

    const malformed = await call('POST', '/element-targets', '{ not json');
    expect(malformed!.status).toBe(400);
    expect(malformed!.json.ok).toBe(false);
    expect(malformed!.json.error).toBe('Invalid JSON');

    // A non-object JSON body is treated as an empty body, like the original.
    const arrayBody = await call('POST', '/element-targets', [1, 2, 3]);
    expect(arrayBody!.status).toBe(400);
    expect(arrayBody!.json.error).toBe('Missing element target name');

    // Nothing above may have been persisted.
    expect((await call('GET', '/element-targets'))!.json.targets).toEqual([]);
  });

  it('accepts xpath-only and locatorRecipes-only payloads', async () => {
    const byXpath = await call('POST', '/element-targets', { id: 'x1', name: 'xpath target', xpath: '//div' });
    expect(byXpath!.status).toBe(200);

    const byRecipes = await call('POST', '/element-targets', {
      id: 'r1',
      name: 'recipe target',
      locatorRecipes: [{ kind: 'role', role: 'button' }],
    });
    expect(byRecipes!.status).toBe(200);
    expect(byRecipes!.json.target.locatorRecipes).toHaveLength(1);
  });

  it('generates an id when the body has none', async () => {
    const saved = await call('POST', '/element-targets', SAMPLE_TARGET);
    expect(saved!.status).toBe(200);
    expect(saved!.json.target.id).toMatch(/^target_/);
    expect(saved!.json.target.targetId).toBe(saved!.json.target.id);
  });

  it('decodes the id of DELETE and reports missing ids', async () => {
    await call('POST', '/element-targets', { ...SAMPLE_TARGET, id: 'target with space' });

    const deleted = await call('DELETE', `/element-targets/${encodeURIComponent('target with space')}`);
    expect(deleted!.status).toBe(200);
    expect(deleted!.json).toEqual({ ok: true, deleted: 'target with space' });

    const missing = await call('DELETE', '/element-targets/does_not_exist');
    expect(missing!.status).toBe(200);
    expect(missing!.json).toEqual({ ok: true, deleted: 'does_not_exist' });
  });

  it('returns null for paths and methods it does not own', async () => {
    expect(await call('GET', '/health')).toBeNull();
    expect(await call('POST', '/review')).toBeNull();
    expect(await call('GET', '/element-targets-extra')).toBeNull();
    expect(await call('GET', '/sessions')).toBeNull();

    // Same path, unsupported method → falls through to the caller's 404.
    expect(await call('PUT', '/element-targets')).toBeNull();
    expect(await call('GET', '/element-targets/target_login')).toBeNull();
    expect(await call('POST', '/element-targets/target_login')).toBeNull();
    expect(await call('DELETE', '/element-targets')).toBeNull();

    // /element-targets/ (trailing slash, empty id) is ours and reports the missing id.
    const emptyId = await call('DELETE', '/element-targets/');
    expect(emptyId!.status).toBe(400);
    expect(emptyId!.json).toEqual({ ok: false, error: 'Missing element target id' });
  });
});
