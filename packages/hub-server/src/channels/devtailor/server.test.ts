/**
 * DevTailorServer — Per-Bot pairing, /ws & /events streams, /activate, /review (strict 401 on
 * missing/invalid botToken), /sessions/active (getBotHistory), browser-action round trip,
 * active-tab grace release, and multi-device isolation.
 */
import { afterAll, beforeAll, describe, it } from "bun:test";
import assert from "node:assert";

import { DevTailorServer, WS_CLOSE_REPLACED } from "./server.js";
import type { BotReviewInput } from "./server.js";
import { nextOfType, openRawWs, openSse, rawRequest, sleep, TEST_EXTENSION_ORIGIN } from "./test-helpers.js";
import { createBrowserTools } from "./browser-tools.js";

const VALID_TOKEN = "dtk_test_valid_token";
const PAIRED_BOT = {
  botId: "bot-alpha",
  tokenId: "dev-alpha01",
  label: "MacBook Chrome",
  botName: "AlphaBot",
};

describe("devtailor server (per-Bot paired mode)", () => {
  let port = 0;
  let server: DevTailorServer;
  const reviews: BotReviewInput[] = [];

  const headers = (token?: string) => ({
    Host: `127.0.0.1:${port}`,
    Origin: TEST_EXTENSION_ORIGIN,
    ...(token ? { "X-DevTailor-Token": token } : {}),
  });
  const post = (path: string, body: unknown, token?: string) =>
    rawRequest(port, { method: "POST", path, headers: headers(token), body });
  const get = (path: string, token?: string) =>
    rawRequest(port, { method: "GET", path, headers: headers(token) });

  beforeAll(async () => {
    server = new DevTailorServer({
      port: 0,
      activeClientGraceMs: 80,
      browserActionTimeoutMs: 2000,
      exchangePairCode: (code, deviceLabel) => {
        if (code !== "123456") return null;
        return {
          botId: PAIRED_BOT.botId,
          botToken: VALID_TOKEN,
          tokenId: PAIRED_BOT.tokenId,
          botName: `${PAIRED_BOT.botName}${deviceLabel ? ` (${deviceLabel})` : ""}`,
        };
      },
      verifyBotToken: (token) => (token === VALID_TOKEN ? PAIRED_BOT : null),
      getBotHistory: (botId) => ({
        botId,
        botName: PAIRED_BOT.botName,
        messages: [
          {
            id: "m-1",
            role: "user",
            type: "text",
            content: "把按钮改成蓝色",
            timestamp: 1700000000000,
          },
          {
            id: "m-2",
            role: "assistant",
            type: "text",
            content: "已修改为蓝色",
            timestamp: 1700000001000,
          },
        ],
      }),
      onBotReview: async (review) => {
        reviews.push(review);
      },
    });
    port = await server.start();
  });

  afterAll(async () => {
    await server.stop();
  });

  it("exchanges valid LAN pair codes on POST /pair and rejects missing/invalid codes", async () => {
    assert.strictEqual((await post("/pair", {})).status, 400);
    const bad = await post("/pair", { code: "000000" });
    assert.strictEqual(bad.status, 401);
    assert.strictEqual(bad.json().error, "invalid_or_expired_code");

    const ok = await post("/pair", { code: "123456", deviceLabel: "Studio Display" });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.json().ok, true);
    assert.strictEqual(ok.json().botId, PAIRED_BOT.botId);
    assert.strictEqual(ok.json().botToken, VALID_TOKEN);
  });

  it("rejects unpaired /ws, /events, and /activate with 401", async () => {
    await assert.rejects(() => openSse(port, "tab_unpaired"));
    await assert.rejects(() => openSse(port, "tab_bad", { Origin: TEST_EXTENSION_ORIGIN }, "dtk_wrong"));

    const sseNoTok = await get("/events?clientId=tab_sse");
    assert.strictEqual(sseNoTok.status, 401);
    assert.strictEqual(sseNoTok.json().code, "bot_not_paired");

    const sseBadTok = await get("/events?clientId=tab_sse", "dtk_wrong");
    assert.strictEqual(sseBadTok.status, 401);
    assert.strictEqual(sseBadTok.json().code, "bot_token_invalid");

    const actNoTok = await post("/activate", { clientId: "tab_1" });
    assert.strictEqual(actNoTok.status, 401);
    assert.strictEqual(actNoTok.json().code, "bot_not_paired");

    const actBadTok = await post("/activate", { clientId: "tab_1" }, "dtk_wrong");
    assert.strictEqual(actBadTok.status, 401);
    assert.strictEqual(actBadTok.json().code, "bot_token_invalid");
  });

  it("connects via WS (and GET /events SSE) with botToken and requires live stream for /activate", async () => {
    assert.strictEqual((await post("/activate", { clientId: "ghost" }, VALID_TOKEN)).status, 409);

    const sse = await openSse(port, "tab_1", { Origin: TEST_EXTENSION_ORIGIN }, VALID_TOKEN);
    const first = await sse.next();
    assert.strictEqual(first.type, "connected");
    assert.strictEqual(first.isActiveClient, false);
    assert.strictEqual(first.activeSessionId, `bot:${PAIRED_BOT.botId}`);
    assert.strictEqual(first.deviceId, PAIRED_BOT.tokenId);

    const res = await post("/activate", { clientId: "tab_1" }, VALID_TOKEN);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.json().activeClientId, "tab_1");
    assert.strictEqual((await nextOfType(sse, "active_client")).type, "active_client");
    sse.close();

    // Also verify GET /events SSE handshake with valid botToken (abort stream once first SSE frame arrives)
    const sseAbort = new AbortController();
    let sseStatus = 0;
    let firstChunk = "";
    try {
      const sseResp = await fetch(
        `http://127.0.0.1:${port}/events?clientId=tab_sse_ok&token=${encodeURIComponent(VALID_TOKEN)}`,
        {
          headers: headers(),
          signal: sseAbort.signal,
        },
      );
      sseStatus = sseResp.status;
      const reader = sseResp.body!.getReader();
      const decoder = new TextDecoder();
      while (!firstChunk.includes("\n\n")) {
        const { value, done } = await reader.read();
        if (done) break;
        firstChunk += decoder.decode(value, { stream: true });
      }
    } catch {
      // Fallback to in-process SSE injection when running inside a socket-restricted sandbox
      const injected = await get(`/events?clientId=tab_sse_ok&token=${encodeURIComponent(VALID_TOKEN)}`);
      sseStatus = injected.status;
      firstChunk = injected.text;
    } finally {
      sseAbort.abort();
    }
    assert.strictEqual(sseStatus, 200);
    const dataLine = firstChunk.split("\n").find((l) => l.startsWith("data: "));
    assert.ok(dataLine, "expected SSE data frame");
    const sseFrame = JSON.parse(dataLine.slice(6)) as Record<string, unknown>;
    assert.strictEqual(sseFrame.type, "connected");
    assert.strictEqual(sseFrame.activeSessionId, `bot:${PAIRED_BOT.botId}`);
  });

  it("uniformly returns 401 on /review without valid botToken, and dispatches paired /review + live replySink", async () => {
    const noTok = await post("/review", {
      type: "review",
      clientId: "tab_r",
      payload: { pageUrl: "http://localhost:3000/x", userIntent: "hi" },
    });
    assert.strictEqual(noTok.status, 401);
    assert.strictEqual(noTok.json().code, "bot_not_paired");

    const badTok = await post(
      "/review",
      {
        type: "review",
        clientId: "tab_r",
        payload: { pageUrl: "http://localhost:3000/x", userIntent: "hi" },
      },
      "dtk_bad",
    );
    assert.strictEqual(badTok.status, 401);
    assert.strictEqual(badTok.json().code, "bot_token_invalid");

    assert.strictEqual((await post("/review", { type: "review", clientId: "tab_r" }, VALID_TOKEN)).status, 400);
    assert.strictEqual(
      (await post("/review", { type: "review", clientId: "nope", payload: {} }, VALID_TOKEN)).status,
      409,
    );

    const sse = await openSse(port, "tab_r", { Origin: TEST_EXTENSION_ORIGIN }, VALID_TOKEN);
    await sse.next(); // connected

    reviews.length = 0;
    const res = await post(
      "/review",
      {
        type: "review",
        clientId: "tab_r",
        payload: {
          pageUrl: "http://localhost:3000/x",
          userIntent: "make it blue",
          items: [{ index: 1, selector: "#a", annotation: "btn" }],
        },
      },
      VALID_TOKEN,
    );
    assert.strictEqual(res.status, 202);
    const { turnId, sessionId, botId } = res.json();
    assert.match(turnId, /^[0-9a-f]{12}$/);
    assert.strictEqual(sessionId, `bot:${PAIRED_BOT.botId}`);
    assert.strictEqual(botId, PAIRED_BOT.botId);

    await sleep(20);
    assert.strictEqual(reviews.length, 1);
    const rev = reviews[0]!;
    assert.strictEqual(rev.turnId, turnId);
    assert.strictEqual(rev.botId, PAIRED_BOT.botId);
    assert.strictEqual(rev.displayText, "make it blue");
    assert.strictEqual(rev.context?.pageUrl, "http://localhost:3000/x");
    assert.strictEqual(rev.context?.marks?.[0]?.selector, "#a");
    assert.ok(rev.content.includes("MacBook Chrome (dev-alpha01)"));
    assert.ok(rev.content.includes("make it blue") && rev.content.includes("#a"));

    // Simulate Bot runtime tool status & live reply delivery over WS
    rev.onToolStatus("running:get_page_snapshot");
    const ts = await nextOfType(sse, "tool_status");
    assert.strictEqual(ts.toolStatus, "running:get_page_snapshot");
    assert.strictEqual(ts.sessionId, `bot:${PAIRED_BOT.botId}`);

    rev.replySink("已经改成蓝色了", "bot-msg-99");
    const streamEv = await nextOfType(sse, "stream");
    assert.strictEqual(streamEv.delta, "已经改成蓝色了");
    assert.strictEqual(streamEv.turnId, turnId);
    assert.strictEqual(streamEv.displayMessage.id, "bot-msg-99");
    sse.close();
  });

  it("serves GET /sessions/active from getBotHistory and answers 410 for retired standalone session/cancel routes", async () => {
    const unpaired = await get("/sessions/active");
    assert.strictEqual(unpaired.status, 200);
    assert.strictEqual(unpaired.json().source, "hub_bot");
    assert.strictEqual(unpaired.json().activeSessionId, "unpaired");
    assert.deepStrictEqual(unpaired.json().messages, []);

    const paired = await get("/sessions/active", VALID_TOKEN);
    assert.strictEqual(paired.status, 200);
    assert.strictEqual(paired.json().source, "hub_bot");
    assert.strictEqual(paired.json().activeSessionId, `bot:${PAIRED_BOT.botId}`);
    assert.strictEqual(paired.json().messages.length, 2);
    assert.strictEqual(paired.json().messages[1].content, "已修改为蓝色");

    assert.strictEqual((await post("/cancel", { clientId: "tab_1" }, VALID_TOKEN)).status, 410);
    assert.strictEqual((await post("/new-session", { clientId: "tab_1" }, VALID_TOKEN)).status, 410);
    assert.strictEqual((await get("/sessions", VALID_TOKEN)).status, 410);
    assert.strictEqual((await post("/sessions/load", { sessionId: "x" }, VALID_TOKEN)).status, 410);
    assert.strictEqual((await post("/sessions/delete", { sessionId: "x" }, VALID_TOKEN)).status, 410);
  });

  it("round-trips a browser action over WS and /browser-action-result", async () => {
    const sse = await openSse(port, "tab_b", { Origin: TEST_EXTENSION_ORIGIN }, VALID_TOKEN);
    await sse.next();
    await post("/activate", { clientId: "tab_b" }, VALID_TOKEN);
    await nextOfType(sse, "active_client");

    const tools = createBrowserTools({ run: (a, p) => server.runBrowserAction(a, p) });
    const pending = tools.call("get_page_snapshot", {});
    const ev = await nextOfType(sse, "browser_action");
    assert.strictEqual(ev.type, "browser_action");
    assert.strictEqual(ev.action, "get_page_snapshot");
    assert.strictEqual((await post("/browser-action-result", { requestId: "browser_unknown", ok: true })).status, 404);
    assert.strictEqual(
      (await post("/browser-action-result", { requestId: ev.requestId, ok: true, result: { title: "T" } })).status,
      200,
    );
    const out = await pending;
    assert.ok(!out.isError);
    assert.deepStrictEqual(JSON.parse(out.content[0].text), { ok: true, result: { title: "T" } });
    sse.close();
    await sleep(300);
  });

  it("releases the active tab after disconnect grace, and preserves ownership on quick reconnect", async () => {
    const scopedId = `${PAIRED_BOT.tokenId}:tab_g`;
    const sse = await openSse(port, "tab_g", { Origin: TEST_EXTENSION_ORIGIN }, VALID_TOKEN);
    await sse.next();
    await post("/activate", { clientId: "tab_g" }, VALID_TOKEN);
    assert.strictEqual(server.router.activeClientId, scopedId);
    sse.close();
    await sleep(20);
    assert.strictEqual(server.router.activeClientId, scopedId, "still held during grace");
    await sleep(250);
    assert.strictEqual(server.router.activeClientId, null);

    const out = await createBrowserTools({ run: (a, p) => server.runBrowserAction(a, p) }).call("reload_page", {});
    assert.strictEqual(out.isError, true);
    const body = JSON.parse(out.content[0].text);
    assert.strictEqual(body.error.code, "NO_ACTIVE_TAB");
    assert.ok(body.error.hint);

    // Reconnect within grace keeps ownership
    const scopedKeep = `${PAIRED_BOT.tokenId}:tab_k`;
    const a = await openSse(port, "tab_k", { Origin: TEST_EXTENSION_ORIGIN }, VALID_TOKEN);
    await a.next();
    await post("/activate", { clientId: "tab_k" }, VALID_TOKEN);
    a.close();
    await sleep(20);
    const b = await openSse(port, "tab_k", { Origin: TEST_EXTENSION_ORIGIN }, VALID_TOKEN);
    await b.next();
    await sleep(250);
    assert.strictEqual(server.router.activeClientId, scopedKeep);
    b.close();
    await sleep(250);
  });

  it("unknown routes 404 only after the guard; /browser-action-result rejects bad bodies", async () => {
    assert.strictEqual((await rawRequest(port, { path: "/nope", headers: headers() })).status, 404);
    assert.strictEqual((await post("/browser-action-result", {})).status, 400);
    assert.strictEqual(
      (await rawRequest(port, { method: "POST", path: "/activate", headers: headers(VALID_TOKEN), body: "{not json" }))
        .status,
      400,
    );
  });

  it("isolates multiple paired devices sharing clientId=default, closes same-device replacements with 4001, and routes by device", async () => {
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
      openRawWs(
        mPort,
        `/ws?clientId=${encodeURIComponent(rawClientId)}&token=${encodeURIComponent(token)}`,
        { Origin: TEST_EXTENSION_ORIGIN },
      );

    let mac: Awaited<ReturnType<typeof openDeviceWs>> | null = null;
    let mac2: Awaited<ReturnType<typeof openDeviceWs>> | null = null;
    let win: Awaited<ReturnType<typeof openDeviceWs>> | null = null;
    try {
      mac = await openDeviceWs("tok_mac", "default");
      const macConn = await mac.nextOf("connected");
      assert.strictEqual(macConn.deviceId, "dev-mac001");
      assert.strictEqual(macConn.tabId, "default");

      win = await openDeviceWs("tok_win", "default");
      const winConn = await win.nextOf("connected");
      assert.strictEqual(winConn.deviceId, "dev-win002");
      assert.strictEqual(winConn.tabId, "default");

      win.send(
        JSON.stringify({
          type: "tab_meta",
          url: "https://192.168.66.193:5173/node",
          viewport: { width: 2560, height: 1323, dpr: 1 },
        }),
      );
      await sleep(30);

      const tools = createBrowserTools({ run: (a, p) => multiServer.runBrowserAction(a, p) });
      const listRes = JSON.parse((await tools.call("list_devices", {})).content[0].text);
      assert.strictEqual(listRes.ok, true);
      assert.strictEqual(listRes.result.devices.length, 2);
      const winDev = listRes.result.devices.find((d: Record<string, unknown>) => d.deviceId === "dev-win002");
      assert.strictEqual(winDev.url, "https://192.168.66.193:5173/node");
      assert.deepStrictEqual(winDev.viewport, { width: 2560, height: 1323, dpr: 1 });

      const winRev = await rawRequest(mPort, {
        method: "POST",
        path: "/review",
        headers: mHeaders("tok_win"),
        body: {
          type: "review",
          clientId: "default",
          payload: { pageUrl: "https://localhost:5173/node", intent: "check win" },
        },
      });
      assert.strictEqual(winRev.status, 202);
      assert.strictEqual(multiServer.router.activeClientId, "dev-win002:default");
      assert.strictEqual(botReviews.length, 1);
      assert.ok(botReviews[0]!.content.includes("Windows Chrome (dev-win002)"));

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

      mac2 = await openDeviceWs("tok_mac", "default");
      await mac2.nextOf("connected");
      const closedInfo = await mac.closed;
      assert.strictEqual(closedInfo.code, WS_CLOSE_REPLACED);
      assert.strictEqual(closedInfo.reason, "replaced");
    } finally {
      mac?.close();
      mac2?.close();
      win?.close();
      await multiServer.stop();
    }
  });
});
