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

  it("WebSocket /ws connects with connected event, replies pong to ping, and delivers review replies", async () => {
    const { WebSocket: WsClient } = await import("ws");
    const ws = new WsClient(`ws://127.0.0.1:${port}/ws?clientId=tab_ws_1`, {
      headers: { Origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop" },
    });
    const received: Array<Record<string, unknown>> = [];
    const waitMsg = (type: string) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const hit = received.find((m) => m.type === type);
        if (hit) return resolve(hit);
        const timer = setTimeout(() => reject(new Error(`timeout waiting for WS ${type}`)), 2000);
        const onMsg = (raw: unknown) => {
          const parsed = JSON.parse(String(raw)) as Record<string, unknown>;
          if (parsed.type === type) {
            clearTimeout(timer);
            ws.off("message", onMsg);
            resolve(parsed);
          }
        };
        ws.on("message", onMsg);
      });
    ws.on("message", (raw: unknown) => {
      received.push(JSON.parse(String(raw)) as Record<string, unknown>);
    });

    try {
      const connected = await waitMsg("connected");
      assert.strictEqual(connected.tabId, "tab_ws_1");
      assert.strictEqual(server.hasClient("tab_ws_1"), true);

      ws.send(JSON.stringify({ type: "ping" }));
      const pong = await waitMsg("pong");
      assert.strictEqual(pong.type, "pong");

      const rev = await post("/review", {
        type: "review",
        clientId: "tab_ws_1",
        payload: { pageUrl: "http://localhost:3000/ws", userIntent: "WS 测试", items: [] },
      });
      assert.strictEqual(rev.status, 202);
      const { turnId } = rev.json();
      const replyRes = server.handleReply({ turnId, text: "来自 WS 的回复" });
      assert.strictEqual(replyRes.ok, true);
      const streamMsg = await waitMsg("stream");
      assert.strictEqual(streamMsg.delta, "来自 WS 的回复");
    } finally {
      ws.close();
      await sleep(50);
    }
  });

  it("isolates multiple paired devices sharing clientId=default, closes same-device replacements with 4001, and routes by device", async () => {
    const { WebSocket: WsClient } = await import("ws");
    const { WS_CLOSE_REPLACED } = await import("./server.js");
    const tokens = new Map([
      ["tok_mac", { botId: "bot-1", tokenId: "dev-mac001", label: "MacBook Chrome", botName: "OpsBot" }],
      ["tok_win", { botId: "bot-1", tokenId: "dev-win002", label: "Windows Chrome", botName: "OpsBot" }],
    ]);
    const botReviews: Array<{ clientId: string; content: string }> = [];
    const multiServer = new DevTailorServer({
      port: 0,
      activeClientGraceMs: 80,
      browserActionTimeoutMs: 2000,
      verifyBotToken: (t) => tokens.get(t) ?? null,
      onBotReview: async ({ clientId, content }) => {
        botReviews.push({ clientId, content });
      },
    });
    const mPort = await multiServer.start();
    const mHeaders = (token: string) => ({
      Host: `127.0.0.1:${mPort}`,
      Origin: TEST_EXTENSION_ORIGIN,
      "X-DevTailor-Token": token,
    });
    const openDeviceWs = (token: string, rawClientId = "default") =>
      new Promise<{
        ws: InstanceType<typeof WsClient>;
        nextOf: (type: string) => Promise<Record<string, unknown>>;
        closed: Promise<{ code: number; reason: string }>;
      }>((resolve, reject) => {
        const ws = new WsClient(
          `ws://127.0.0.1:${mPort}/ws?clientId=${encodeURIComponent(rawClientId)}&token=${encodeURIComponent(token)}`,
          { headers: { Origin: TEST_EXTENSION_ORIGIN } },
        );
        const queue: Array<Record<string, unknown>> = [];
        const waiters: Array<{ type: string; resolve: (m: Record<string, unknown>) => void }> = [];
        ws.on("message", (raw: unknown) => {
          const msg = JSON.parse(String(raw)) as Record<string, unknown>;
          if (msg.type === "ping" || msg.type === "pong") return;
          const idx = waiters.findIndex((w) => w.type === msg.type);
          if (idx >= 0) waiters.splice(idx, 1)[0]!.resolve(msg);
          else queue.push(msg);
        });
        const closed = new Promise<{ code: number; reason: string }>((res) => {
          ws.once("close", (code: number, reason: Buffer) => res({ code, reason: reason.toString("utf8") }));
        });
        ws.once("open", () => {
          resolve({
            ws,
            closed,
            nextOf: (type: string) => {
              const idx = queue.findIndex((m) => m.type === type);
              if (idx >= 0) return Promise.resolve(queue.splice(idx, 1)[0]!);
              return new Promise((res, rej) => {
                const timer = setTimeout(() => rej(new Error(`timeout waiting for ${type}`)), 2000);
                waiters.push({
                  type,
                  resolve: (m) => { clearTimeout(timer); res(m); },
                });
              });
            },
          });
        });
        ws.once("error", reject);
      });

    let mac: Awaited<ReturnType<typeof openDeviceWs>> | null = null;
    let mac2: Awaited<ReturnType<typeof openDeviceWs>> | null = null;
    let win: Awaited<ReturnType<typeof openDeviceWs>> | null = null;
    try {
      // Both Mac and Windows connect with the same raw clientId="default" — neither kicks the other
      mac = await openDeviceWs("tok_mac", "default");
      const macConn = await mac.nextOf("connected");
      assert.strictEqual(macConn.deviceId, "dev-mac001");
      assert.strictEqual(macConn.tabId, "default");

      win = await openDeviceWs("tok_win", "default");
      const winConn = await win.nextOf("connected");
      assert.strictEqual(winConn.deviceId, "dev-win002");
      assert.strictEqual(winConn.tabId, "default");

      // Both clients stay connected simultaneously and report url/viewport via tab_meta & review
      win.ws.send(JSON.stringify({
        type: "tab_meta",
        url: "https://192.168.66.193:5173/node",
        viewport: { width: 2560, height: 1323, dpr: 1 },
      }));
      await sleep(30);

      const tools = createBrowserTools({ run: (a, p) => multiServer.runBrowserAction(a, p) });
      const listRes = JSON.parse((await tools.call("list_devices", {})).content[0].text);
      assert.strictEqual(listRes.ok, true);
      assert.strictEqual(listRes.result.devices.length, 2);
      const winDev = listRes.result.devices.find((d: Record<string, unknown>) => d.deviceId === "dev-win002");
      assert.strictEqual(winDev.url, "https://192.168.66.193:5173/node");
      assert.deepStrictEqual(winDev.viewport, { width: 2560, height: 1323, dpr: 1 });

      // Review from Windows auto-activates Windows and prepends Source Device header
      const winRev = await rawRequest(mPort, {
        method: "POST",
        path: "/review",
        headers: mHeaders("tok_win"),
        body: { type: "review", clientId: "default", payload: { pageUrl: "https://localhost:5173/node", intent: "check win" } },
      });
      assert.strictEqual(winRev.status, 202);
      assert.strictEqual(multiServer.router.activeClientId, "dev-win002:default");
      assert.strictEqual(botReviews.length, 1);
      assert.ok(botReviews[0]!.content.includes("Windows Chrome (dev-win002)"));

      // Explicit device="mac" routes to Mac WITHOUT changing active device from Windows
      const macPending = tools.call("take_visible_screenshot", { device: "mac" });
      const macAction = await mac.nextOf("browser_action");
      assert.strictEqual(macAction.action, "take_visible_screenshot");
      assert.strictEqual("device" in (macAction.params as Record<string, unknown>), false);
      await rawRequest(mPort, {
        method: "POST",
        path: "/browser-action-result",
        headers: mHeaders("tok_mac"),
        body: { requestId: macAction.requestId, ok: true, result: { from: "mac" } },
      });
      const macOut = JSON.parse((await macPending).content[0].text);
      assert.deepStrictEqual(macOut, { ok: true, result: { from: "mac" } });
      assert.strictEqual(multiServer.router.activeClientId, "dev-win002:default");

      // Same device reconnecting replaces its own old socket with WS close code 4001 (replaced)
      mac2 = await openDeviceWs("tok_mac", "default");
      await mac2.nextOf("connected");
      const closedInfo = await mac.closed;
      assert.strictEqual(closedInfo.code, WS_CLOSE_REPLACED);
      assert.strictEqual(closedInfo.reason, "replaced");
    } finally {
      mac?.ws.close();
      mac2?.ws.close();
      win?.ws.close();
      await multiServer.stop();
    }
  });
});

/** Next SSE event of a type (active_client broadcasts from other tests may interleave). */
async function nextOf(sse: { next: () => Promise<Record<string, any>> }, type: string) {
  for (;;) { const m = await sse.next(); if (m.type === type) return m; }
}

function pick(o: Record<string, any>, keys: string[]) {
  return Object.fromEntries(keys.map((k) => [k, o[k]]));
}
