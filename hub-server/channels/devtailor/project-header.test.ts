/**
 * Stage 5 (task #2): the extension names its project with the `X-DevTailor-Project` header, so every
 * route resolves the project the same way (`DevTailorServer.resolveProjectId`):
 *   body.projectId > body.payload.projectId > query projectId > header X-DevTailor-Project > fallback.
 * Trusted `/health` additionally exposes the fallback project at the top level (projectId /
 * projectName) so the sidebar can show the project name and whether Claude took it over.
 *
 * Random port, temp data dir (test-setup also redirects FORGE_HUB_DIR); fake instances are inserted
 * straight into the instance map, no real WebSocket.
 */
import { afterEach, beforeEach, describe, it } from "bun:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createDevTailorPlugin } from "./plugin.js";
import type { DevTailorPlugin } from "./plugin.js";
import { openSse, rawRequest, TEST_EXTENSION_ORIGIN } from "./test-helpers.js";
import type { SseStream } from "./test-helpers.js";
import { getInstances } from "../../instance-manager.js";
import { loadChannelState, saveChannelState } from "../../state.js";
import type { ConnectedInstance, HubAPI, InboundMessage } from "../../types.js";

const PROJECT_HEADER = "X-DevTailor-Project";

function mockHub() {
  const pushed: InboundMessage[] = [];
  const hub = {
    pushMessage: (m: InboundMessage) => pushed.push(m),
    getState: (k: string) => loadChannelState("devtailor", k),
    setState: (k: string, v: unknown) => saveChannelState("devtailor", k, v),
    log: () => {}, logError: () => {}, reportReady: () => {}, reportFailed: () => {},
  } as unknown as HubAPI;
  return { hub, pushed };
}

const addedInstances: string[] = [];
function addInstance(id: string, extra: Partial<ConnectedInstance> = {}): void {
  const inst = {
    id, connectedAt: new Date().toISOString(), isChannel: true,
    ws: {} as any, send: () => 1, close: () => {}, ...extra,
  } as ConnectedInstance;
  getInstances().set(id, inst);
  addedInstances.push(id);
}

let plugin: DevTailorPlugin;
let port: number;
let pushed: InboundMessage[];
let dataDir: string;
const streams: SseStream[] = [];

beforeEach(async () => {
  const m = mockHub();
  pushed = m.pushed;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "devtailor-header-"));
  plugin = createDevTailorPlugin({ port: 0, dataDir });
  await plugin.start(m.hub);
  port = plugin.server!.listeningPort;
});
afterEach(async () => {
  for (const s of streams.splice(0)) s.close();
  await plugin.stop();
  for (const id of addedInstances.splice(0)) getInstances().delete(id);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** Extension-shaped request; `project` becomes the `X-DevTailor-Project` header when given. */
const call = (
  method: string,
  urlPath: string,
  body?: unknown,
  project?: string,
): Promise<{ status: number; json: () => any }> =>
  rawRequest(port, {
    method,
    path: urlPath,
    headers: {
      Host: `127.0.0.1:${port}`,
      Origin: TEST_EXTENSION_ORIGIN,
      ...(project ? { [PROJECT_HEADER]: project } : {}),
    },
    body,
  });

async function sse(clientId: string, project?: string): Promise<SseStream> {
  const s = await openSse(port, clientId, {
    Origin: TEST_EXTENSION_ORIGIN,
    ...(project ? { [PROJECT_HEADER]: project } : {}),
  } as Record<string, string>);
  streams.push(s);
  await s.next(); // connected
  return s;
}

const health = () => call("GET", "/health");

describe("X-DevTailor-Project header", () => {
  beforeEach(() => {
    addInstance("forge-A", { projectId: "projA", projectName: "alpha" });
    addInstance("forge-B", { projectId: "projB", projectName: "beta" });
  });

  it("scopes /new-session, /sessions and /review to the header's project", async () => {
    await sse("tab_h");

    const a = (await call("POST", "/new-session", { clientId: "tab_h" }, "projA")).json();
    const b = (await call("POST", "/new-session", { clientId: "tab_h" }, "projB")).json();
    assert.strictEqual(a.ok, true);
    assert.strictEqual(b.ok, true);
    assert.notStrictEqual(a.sessionId, b.sessionId);

    const listA = (await call("GET", "/sessions", undefined, "projA")).json();
    const listB = (await call("GET", "/sessions", undefined, "projB")).json();
    assert.deepStrictEqual(listA.sessions.map((s: any) => s.sessionId), [a.sessionId]);
    assert.deepStrictEqual(listB.sessions.map((s: any) => s.sessionId), [b.sessionId]);
    assert.strictEqual(listA.activeSessionId, a.sessionId);
    assert.strictEqual((await call("GET", "/sessions/active?clientId=tab_h", undefined, "projA")).json().activeSessionId, a.sessionId);
    assert.strictEqual((await call("GET", "/sessions/active?clientId=tab_h", undefined, "projB")).json().activeSessionId, b.sessionId);

    // /review is routed (and stored) by the header's project (one SSE client per tab).
    await sse("tab_h2");
    const ra = await call("POST", "/review", { type: "review", clientId: "tab_h", payload: { pageUrl: "http://x/", userIntent: "for A" } }, "projA");
    assert.strictEqual(ra.status, 202);
    assert.strictEqual(pushed[0].targetInstanceId, "forge-A");
    assert.strictEqual(pushed[0].raw.client_id, "tab_h");
    const rb = await call("POST", "/review", { type: "review", clientId: "tab_h2", payload: { pageUrl: "http://x/", userIntent: "for B" } }, "projB");
    assert.strictEqual(rb.status, 202);
    assert.strictEqual(pushed[1].targetInstanceId, "forge-B");
    assert.notStrictEqual(ra.json().sessionId, rb.json().sessionId);
    assert.strictEqual(ra.json().sessionId, a.sessionId);
    assert.strictEqual(rb.json().sessionId, b.sessionId);
  });

  it("/events accepts the header too: `connected` carries that project's active session", async () => {
    const a = (await call("POST", "/new-session", { clientId: "tab_e", projectId: "projA" })).json();
    (await call("POST", "/new-session", { clientId: "tab_e", projectId: "projB" })).json();
    const stream = await openSse(port, "tab_e", { Origin: TEST_EXTENSION_ORIGIN, [PROJECT_HEADER]: "projA" } as Record<string, string>);
    streams.push(stream);
    const connected = await stream.next();
    assert.strictEqual(connected.type, "connected");
    assert.strictEqual(connected.activeSessionId, a.sessionId);
  });

  it("body (and payload) beat the header; query beats the header as well", async () => {
    await sse("tab_b");
    // body.projectId wins over the header
    const viaBody = (await call("POST", "/new-session", { clientId: "tab_b", projectId: "projB" }, "projA")).json();
    assert.deepStrictEqual((await call("GET", "/sessions", undefined, "projB")).json().sessions.map((s: any) => s.sessionId), [viaBody.sessionId]);
    // /sessions creates an empty session for a project it has none for, so compare ids, not emptiness
    const otherProject = (await call("GET", "/sessions", undefined, "projA")).json();
    assert.ok(!otherProject.sessions.some((s: any) => s.sessionId === viaBody.sessionId));
    assert.notStrictEqual(otherProject.activeSessionId, viaBody.sessionId);

    // payload.projectId also wins over the header
    const viaPayload = await call(
      "POST",
      "/review",
      { type: "review", clientId: "tab_b", payload: { pageUrl: "http://x/", userIntent: "p", projectId: "projA" } },
      "projB",
    );
    assert.strictEqual(viaPayload.status, 202);
    assert.strictEqual(pushed[0].targetInstanceId, "forge-A");

    // query beats the header on a GET route (no "running" lock any more: /new-session always works)
    await call("POST", "/new-session", { clientId: "tab_b" }, "projA");
    const queried = (await call("GET", "/sessions?projectId=projA", undefined, "projB")).json();
    assert.strictEqual(queried.sessions.length, 2);
    assert.ok(queried.sessions.every((x: any) => x.sessionId !== viaBody.sessionId));
  });

  it("without the header a request uses the fallback project", async () => {
    // only one project is online now -> that instance's project is the fallback
    getInstances().delete("forge-B");
    await sse("tab_f");
    const created = (await call("POST", "/new-session", { clientId: "tab_f" })).json();
    assert.strictEqual(created.ok, true);
    assert.deepStrictEqual((await call("GET", "/sessions?projectId=projA")).json().sessions.map((s: any) => s.sessionId), [created.sessionId]);
    const healthBody = (await health()).json();
    assert.strictEqual(healthBody.projectId, "projA");
    assert.strictEqual(created.sessionId, (await call("GET", "/sessions/active?clientId=tab_f")).json().activeSessionId);
  });

  it("keeps X-DevTailor-Project in the CORS allow-headers of extension responses", async () => {
    const r = await rawRequest(port, {
      method: "OPTIONS",
      path: "/review",
      headers: { Host: `127.0.0.1:${port}`, Origin: TEST_EXTENSION_ORIGIN, "Access-Control-Request-Method": "POST" },
    });
    assert.strictEqual(r.status, 204);
    const allowed = String(r.headers["access-control-allow-headers"] || "");
    assert.ok(/x-devtailor-project/i.test(allowed), `allow-headers: ${allowed}`);
    assert.ok(/x-devtailor-client/i.test(allowed), `allow-headers: ${allowed}`);
  });
});

describe("/health top-level project", () => {
  it("trusted /health carries projectId/projectName; untrusted carries only ok/protocolVersion", async () => {
    const before = (await health()).json();
    assert.deepStrictEqual([before.projectId, before.projectName, before.projects], ["", "", []]);

    addInstance("forge-A", { projectId: "projA", projectName: "alpha" });
    const trusted = (await health()).json();
    assert.strictEqual(trusted.projectId, "projA");
    assert.strictEqual(trusted.projectName, "alpha");
    assert.deepStrictEqual(trusted.projects, [{ projectId: "projA", projectName: "alpha" }]);

    // no Origin and no client header: liveness only, no project fields at all
    const bare = await rawRequest(port, { path: "/health", headers: { Host: `127.0.0.1:${port}` } });
    assert.deepStrictEqual(Object.keys(bare.json()).sort(), ["ok", "protocolVersion"]);
    // a foreign page Origin is not trusted either
    const foreign = await rawRequest(port, { path: "/health", headers: { Host: `127.0.0.1:${port}`, Origin: "https://evil.example" } });
    assert.deepStrictEqual(Object.keys(foreign.json()).sort(), ["ok", "protocolVersion"]);
  });

  it("two instances: /health reports the most recently active project and lists both", async () => {
    addInstance("forge-A", { projectId: "projA", projectName: "alpha", lastActiveAt: 1000 });
    addInstance("forge-B", { projectId: "projB", projectName: "beta", lastActiveAt: Date.now() + 5000 });
    const body = (await health()).json();
    assert.deepStrictEqual([body.projectId, body.projectName], ["projB", "beta"]);
    assert.deepStrictEqual(
      body.projects.slice().sort((x: any, y: any) => x.projectId.localeCompare(y.projectId)),
      [{ projectId: "projA", projectName: "alpha" }, { projectId: "projB", projectName: "beta" }],
    );

    // the other instance becomes the most recently active one
    getInstances().get("forge-A")!.lastActiveAt = Date.now() + 9000;
    const again = (await health()).json();
    assert.deepStrictEqual([again.projectId, again.projectName], ["projA", "alpha"]);
    assert.strictEqual(again.projects.length, 2);
  });
});
