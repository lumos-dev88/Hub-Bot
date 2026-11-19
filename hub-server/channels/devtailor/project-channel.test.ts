/**
 * Stage 4: element library over HTTP + local MCP tools, parameterized registerRoute,
 * project-channel routing between Claude instances. Random port + temp FORGE_HUB_DIR (test-setup);
 * fake instances are inserted straight into the instance map (no real WebSocket, no wechat).
 */
import { afterEach, beforeEach, describe, it } from "bun:test";
import assert from "node:assert";

import { createDevTailorPlugin } from "./plugin.js";
import type { DevTailorPlugin } from "./plugin.js";
import { openSse, rawRequest, TEST_EXTENSION_ORIGIN } from "./test-helpers.js";
import { getInstances } from "../../instance-manager.js";
import { handleDevTailorReply, handleDevTailorTool } from "../../routes/devtailor.js";
import { loadChannelState, saveChannelState } from "../../state.js";
import type { ConnectedInstance, HubAPI, InboundMessage } from "../../types.js";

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
const sseIds = new Set<string>();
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

beforeEach(async () => {
  const m = mockHub();
  pushed = m.pushed;
  plugin = createDevTailorPlugin({ port: 0 });
  await plugin.start(m.hub);
  port = plugin.server!.listeningPort;
});
afterEach(async () => {
  for (const c of sses.splice(0)) c.close();
  sseIds.clear();
  await plugin.stop();
  for (const id of addedInstances.splice(0)) getInstances().delete(id);
});

const call = (method: string, path: string, body?: unknown) =>
  rawRequest(port, { method, path, headers: { Host: `127.0.0.1:${port}`, Origin: TEST_EXTENSION_ORIGIN }, body });
const sses: Array<{ close: () => void }> = [];
const review = async (projectId?: string, clientId = "tab_a") => {
  if (!sseIds.has(clientId)) {
    sseIds.add(clientId);
    const sse = await openSse(port, clientId);
    await sse.next();
    sses.push(sse);
  }
  return call("POST", "/review", { type: "review", clientId, ...(projectId ? { projectId } : {}), payload: { pageUrl: "http://x/", userIntent: "go" } });
};
const textOf = (r: any) => JSON.parse(r.content[0].text);
const jsonReq = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("http://hub/x", { method: "POST", body: JSON.stringify(body), headers });

describe("element library over HTTP", () => {
  it("creates, lists, deletes and isolates by project (body / query / header)", async () => {
    const a = await call("POST", "/element-targets", { name: "Login", selector: "#login", projectId: "ea" });
    assert.strictEqual(a.status, 200);
    const id = a.json().target.id;
    await call("POST", "/element-targets?projectId=eb", { name: "Other", selector: "#o" });
    const viaHeader = await rawRequest(port, { path: "/element-targets", headers: { Host: `127.0.0.1:${port}`, Origin: TEST_EXTENSION_ORIGIN, "X-DevTailor-Project": "eb" } });
    assert.deepStrictEqual(viaHeader.json().targets.map((t: any) => t.name), ["Other"]);
    assert.deepStrictEqual((await call("GET", "/element-targets?projectId=ea")).json().targets.map((t: any) => t.name), ["Login"]);
    // delete in the wrong project is a no-op for the owner's library
    await call("DELETE", `/element-targets/${id}?projectId=eb`);
    assert.strictEqual((await call("GET", "/element-targets?projectId=ea")).json().targets.length, 1);
    const del = await call("DELETE", `/element-targets/${id}?projectId=ea`);
    assert.deepStrictEqual(del.json(), { ok: true, deleted: id });
    assert.strictEqual((await call("GET", "/element-targets?projectId=ea")).json().targets.length, 0);
    assert.strictEqual((await call("POST", "/element-targets", { projectId: "ea" })).status, 400);
  });

  it("is behind the guard", async () => {
    const r = await rawRequest(port, { path: "/element-targets", headers: { Host: `127.0.0.1:${port}`, Origin: "https://evil.example" } });
    assert.strictEqual(r.status, 403);
  });

  it("requests without projectId use the fallback project (the only online instance's project)", async () => {
    addInstance("forge-1", { projectId: "proj1", projectName: "one" });
    await call("POST", "/element-targets", { name: "Fallback", selector: "#f" });
    assert.deepStrictEqual((await call("GET", "/element-targets?projectId=proj1")).json().targets.map((t: any) => t.name), ["Fallback"]);
  });
});

describe("local element tools (no taken-over tab)", () => {
  it("save/get/delete work without an active tab and are project-scoped", async () => {
    const t = (projectId: string) => plugin.browserTools({ projectId });
    const saved = textOf(await t("la").call("save_element_target", { name: "Btn", selector: "#b" }));
    assert.strictEqual(saved.ok, true);
    assert.strictEqual(textOf(await t("lb").call("get_element_targets", {})).result.targets.length, 0);
    assert.strictEqual(textOf(await t("la").call("get_element_targets", {})).result.targets.length, 1);
    // shared with the HTTP surface
    assert.strictEqual((await call("GET", "/element-targets?projectId=la")).json().targets.length, 1);
    const miss = await t("la").call("delete_element_target", { targetName: "nope" });
    assert.strictEqual(miss.isError, true);
    const del = textOf(await t("la").call("delete_element_target", { targetName: "BTN" }));
    assert.strictEqual(del.ok, true);
    // a browser tool still needs a tab
    const nt = await t("la").call("get_page_snapshot", {});
    assert.strictEqual(textOf(nt).error.code, "NO_ACTIVE_TAB");
  });

  it("hub route /devtailor/tool uses the caller's projectId", async () => {
    const res = await handleDevTailorTool(jsonReq({ name: "save_element_target", arguments: { name: "R", selector: "#r" }, projectId: "pz" }));
    assert.strictEqual(textOf(await res.json()).ok, true);
    assert.strictEqual((await call("GET", "/element-targets?projectId=pz")).json().targets.length, 1);
  });
});

describe("registerRoute with path parameters", () => {
  it("matches :params after the guard, exact routes win, built-ins are not overridable", async () => {
    plugin.server!.registerRoute("GET /things/:id/sub/:name", ({ params, sendJson }) => sendJson(200, params));
    plugin.server!.registerRoute("GET /things/special", ({ sendJson }) => sendJson(200, { exact: true }));
    plugin.server!.registerRoute("GET /things/:id", ({ params, sendJson }) => sendJson(200, { id: params.id }));
    assert.deepStrictEqual((await call("GET", "/things/7/sub/x")).json(), { id: "7", name: "x" });
    assert.deepStrictEqual((await call("GET", "/things/special")).json(), { exact: true });
    assert.deepStrictEqual((await call("GET", "/things/42")).json(), { id: "42" });
    assert.strictEqual((await call("POST", "/things/42")).status, 404);
    assert.strictEqual((await call("GET", "/things/")).status, 404);
    plugin.server!.registerRoute("GET /sessions/:x", ({ sendJson }) => sendJson(200, { hijacked: true }));
    assert.notDeepEqual((await call("GET", "/sessions/active")).json(), { hijacked: true });
    const denied = await rawRequest(port, { path: "/things/1", headers: { Host: `127.0.0.1:${port}`, Origin: "https://evil.example" } });
    assert.strictEqual(denied.status, 403);
  });
});

describe("project channel routing", () => {
  it("delivers a review only to the instance whose projectId matches", async () => {
    addInstance("forge-A", { projectId: "projA", projectName: "a" });
    addInstance("forge-B", { projectId: "projB", projectName: "b" });
    const rb = await review("projB");
    assert.strictEqual(rb.status, 202);
    assert.strictEqual(pushed.length, 1);
    assert.strictEqual(pushed[0].targetInstanceId, "forge-B");
    // another review (queued behind first on same tab) then cancel goes to B as well
    const c = await call("POST", "/cancel", { clientId: "tab_a" });
    assert.strictEqual(c.json().canceled, true);
    assert.strictEqual(pushed[1].raw.kind, "cancel");
    assert.strictEqual(pushed[1].targetInstanceId, "forge-B");
    const ra = await review("projA", "tab_b");
    assert.strictEqual(ra.status, 202);
    assert.strictEqual(pushed[2].targetInstanceId, "forge-A");
  });

  it("answers 503 no_claude_instance when no instance serves the project", async () => {
    addInstance("forge-A", { projectId: "projA" });
    const r = await review("projZ");
    assert.strictEqual(r.status, 503);
    assert.strictEqual(r.json().error, "no_claude_instance");
    assert.strictEqual(pushed.length, 0);
  });

  it("without projectId: one instance gets it; several -> most recently active; /health lists projects", async () => {
    addInstance("forge-A", { projectId: "projA", projectName: "a", lastActiveAt: 1000 });
    assert.strictEqual((await review()).status, 202);
    assert.strictEqual(pushed[0].targetInstanceId, "forge-A");
    await call("POST", "/cancel", { clientId: "tab_a" });
    pushed.length = 0;
    addInstance("forge-B", { projectId: "projB", projectName: "b", lastActiveAt: Date.now() + 5000 });
    assert.strictEqual((await review(undefined, "tab_c")).status, 202);
    assert.strictEqual(pushed[0].targetInstanceId, "forge-B");
    getInstances().get("forge-A")!.lastActiveAt = Date.now() + 9000;
    await call("POST", "/cancel", { clientId: "tab_c" });
    pushed.length = 0;
    assert.strictEqual((await review(undefined, "tab_d")).status, 202);
    assert.strictEqual(pushed[0].targetInstanceId, "forge-A");
    const health = (await call("GET", "/health")).json();
    assert.deepStrictEqual(health.projects.sort((x: any, y: any) => x.projectId.localeCompare(y.projectId)), [
      { projectId: "projA", projectName: "a" }, { projectId: "projB", projectName: "b" },
    ]);
    const bare = await rawRequest(port, { path: "/health", headers: { Host: `127.0.0.1:${port}` } });
    assert.deepStrictEqual(Object.keys(bare.json()).sort(), ["ok", "protocolVersion"]);
  });

  it("reply is routed by the turn's project; a caller from another project cannot answer it", async () => {
    addInstance("forge-A", { projectId: "projA" });
    addInstance("forge-B", { projectId: "projB" });
    const ra = (await review("projA", "tab_a")).json();
    const rb = (await review("projB", "tab_b")).json();
    // default turn = latest turn of the caller's project (not the globally latest one)
    const def = await handleDevTailorReply(jsonReq({ text: "for A", final: true, projectId: "projA" }, { "x-hub-instance": "forge-A" }));
    assert.match((await def.json()).content[0].text, new RegExp(`turn ${ra.turnId}`));
    // B cannot answer A's (already done -> unknown) turn, nor an active turn of another project
    const rc = (await review("projA", "tab_a")).json();
    const cross = await (await handleDevTailorReply(jsonReq({ turn_id: rc.turnId, text: "x", projectId: "projB" }))).json();
    assert.strictEqual(cross.isError, true);
    const own = await (await handleDevTailorReply(jsonReq({ text: "for B", final: true, projectId: "projB" }))).json();
    assert.match(own.content[0].text, new RegExp(`turn ${rb.turnId}`));
    assert.ok(getInstances().get("forge-A")!.lastActiveAt! > 0);
  });

  it("browser tools do not cross projects: a tab taken over by another project is refused", async () => {
    addInstance("forge-A", { projectId: "projA" });
    const sse = await openSse(port, "tab_t");
    await sse.next();
    const act = await call("POST", "/activate", { clientId: "tab_t", projectId: "projA" });
    assert.strictEqual(act.status, 200);
    const refused = await plugin.browserTools({ projectId: "projB" }).call("get_page_snapshot", {});
    assert.strictEqual(textOf(refused).error.code, "PROJECT_MISMATCH");
    sse.close();
  });
});
