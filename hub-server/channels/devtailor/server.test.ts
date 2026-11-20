/** SSE connect, /activate, /review inbound, browser-action round trip, reply path, grace release. */
import { describe, it, beforeAll, afterAll } from "bun:test";
import assert from "node:assert";
import { DevTailorServer } from "./server.js";
import type { DevTailorReview } from "./server.js";
import { rawRequest, openSse, sleep, TEST_EXTENSION_ORIGIN } from "./test-helpers.js";
import { createBrowserTools } from "./browser-tools.js";

describe("devtailor server", () => {
  let port = 0;
  let server: DevTailorServer;
  const reviews: DevTailorReview[] = [];
  const headers = () => ({ Host: `127.0.0.1:${port}`, Origin: TEST_EXTENSION_ORIGIN });
  const post = (path: string, body: unknown) => rawRequest(port, { method: "POST", path, headers: headers(), body });

  beforeAll(async () => {
    server = new DevTailorServer({ port: 0, activeClientGraceMs: 80, browserActionTimeoutMs: 2000, onReview: (r) => reviews.push(r) });
    port = await server.start();
  });
  afterAll(async () => { await server.stop(); });

  it("SSE connects with a connected event and /activate requires a live stream", async () => {
    assert.strictEqual((await post("/activate", { clientId: "ghost" })).status, 409);
    const sse = await openSse(port, "tab_1");
    const first = await sse.next();
    assert.strictEqual(first.type, "connected");
    assert.strictEqual(first.isActiveClient, false);
    const res = await post("/activate", { clientId: "tab_1" });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.json().activeClientId, "tab_1");
    assert.strictEqual((await sse.next()).type, "active_client");
    sse.close();
  });

  it("/review is accepted, forwarded to the Hub, and each reply() is one independent stream message (no done)", async () => {
    const sse = await openSse(port, "tab_r");
    await sse.next(); // connected
    assert.strictEqual((await post("/review", { type: "review", clientId: "tab_r" })).status, 400);
    assert.strictEqual((await post("/review", { type: "review", clientId: "nope", payload: {} })).status, 409);

    const res = await post("/review", {
      type: "review",
      clientId: "tab_r",
      payload: { pageUrl: "http://localhost:3000/x", userIntent: "make it blue", items: [{ selector: "#a", annotation: "btn" }] },
    });
    assert.strictEqual(res.status, 202);
    const { turnId } = res.json();
    assert.match(turnId, /^[0-9a-f]{12}$/);
    assert.strictEqual(reviews.length, 1);
    assert.strictEqual(reviews[0].turnId, turnId);
    assert.strictEqual(reviews[0].clientId, "tab_r");
    assert.strictEqual(reviews[0].pageUrl, "http://localhost:3000/x");
    assert.ok(reviews[0].content.includes("make it blue") && reviews[0].content.includes("#a"));

    assert.strictEqual(server.latestTurnFor("tab_r"), turnId);
    assert.strictEqual(server.reply(turnId, "hello", false), true);
    const a = await nextOf(sse, "stream");
    assert.deepStrictEqual(pick(a, ["type", "delta", "turnId", "appendAssistantDelta"]), { type: "stream", delta: "hello", turnId, appendAssistantDelta: true });
    assert.strictEqual(server.reply(turnId, "again", true), true, "final is ignored; the turn_id stays a routing label");
    const b = await nextOf(sse, "stream");
    assert.strictEqual(b.delta, "again");
    assert.notStrictEqual(a.displayMessage.id, b.displayMessage.id, "each reply is its own assistant message");
    assert.strictEqual(server.reply("ffffffffffff", "x"), false, "unknown turn_id is an error");
    assert.strictEqual(server.handleReply({ turnId: "ffffffffffff", text: "x" }).ok, false);
    sse.close();
  });

  it("round-trips a browser action over SSE and /browser-action-result", async () => {
    const sse = await openSse(port, "tab_b");
    await sse.next();
    await post("/activate", { clientId: "tab_b" });
    await sse.next(); // active_client
    const tools = createBrowserTools({ run: (a, p) => server.runBrowserAction(a, p) });
    const pending = tools.call("get_page_snapshot", {});
    const ev = await nextOf(sse, "browser_action");
    assert.strictEqual(ev.type, "browser_action");
    assert.strictEqual(ev.action, "get_page_snapshot");
    assert.strictEqual((await post("/browser-action-result", { requestId: "browser_unknown", ok: true })).status, 404);
    assert.strictEqual((await post("/browser-action-result", { requestId: ev.requestId, ok: true, result: { title: "T" } })).status, 200);
    const out = await pending;
    assert.ok(!out.isError);
    assert.deepStrictEqual(JSON.parse(out.content[0].text), { ok: true, result: { title: "T" } });
    sse.close();
    await sleep(300); // grace (80ms) elapsed -> released
  });

  it("releases the active tab after the SSE grace period, then NO_ACTIVE_TAB with hint", async () => {
    const sse = await openSse(port, "tab_g");
    await sse.next();
    await post("/activate", { clientId: "tab_g" });
    assert.strictEqual(server.router.activeClientId, "tab_g");
    sse.close();
    await sleep(20);
    assert.strictEqual(server.router.activeClientId, "tab_g", "still held during grace");
    await sleep(250);
    assert.strictEqual(server.router.activeClientId, null);
    const out = await createBrowserTools({ run: (a, p) => server.runBrowserAction(a, p) }).call("reload_page", {});
    assert.strictEqual(out.isError, true);
    const body = JSON.parse(out.content[0].text);
    assert.strictEqual(body.error.code, "NO_ACTIVE_TAB");
    assert.ok(body.error.hint);
  });

  it("a reconnect within grace keeps ownership", async () => {
    const a = await openSse(port, "tab_k");
    await a.next();
    await post("/activate", { clientId: "tab_k" });
    a.close();
    await sleep(20);
    const b = await openSse(port, "tab_k");
    await b.next();
    await sleep(250);
    assert.strictEqual(server.router.activeClientId, "tab_k");
    b.close();
    await sleep(250);
  });

  it("unknown routes 404 only after the guard; /browser-action-result rejects bad bodies", async () => {
    assert.strictEqual((await rawRequest(port, { path: "/nope", headers: headers() })).status, 404);
    assert.strictEqual((await post("/browser-action-result", {})).status, 400);
    assert.strictEqual((await rawRequest(port, { method: "POST", path: "/activate", headers: headers(), body: "{not json" })).status, 400);
  });
});

/** Next SSE event of a type (active_client broadcasts from other tests may interleave). */
async function nextOf(sse: { next: () => Promise<Record<string, any>> }, type: string) {
  for (;;) { const m = await sse.next(); if (m.type === type) return m; }
}

function pick(o: Record<string, any>, keys: string[]) {
  return Object.fromEntries(keys.map((k) => [k, o[k]]));
}
