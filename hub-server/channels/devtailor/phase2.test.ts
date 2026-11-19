/**
 * Phase 2: fixed-sender allowlist, inbound meta, reply tool semantics, browser tool chain
 * (hub-client route -> plugin -> SSE -> result), NO_ACTIVE_TAB. Random port + temp FORGE_HUB_DIR
 * (test-setup.ts); no wechat, no real Hub.
 */
import { afterEach, beforeEach, describe, it } from "bun:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";

import { createDevTailorPlugin, ensureDevTailorAllowlist, DEVTAILOR_SENDER_ID, CANCEL_CONTENT } from "./plugin.js";
import type { DevTailorPlugin } from "./plugin.js";
import { segmentSeparator } from "./server.js";
import { nextOfType, openSse, rawRequest, sleep, TEST_EXTENSION_ORIGIN } from "./test-helpers.js";
import type { SseStream } from "./test-helpers.js";
import { handleDevTailorReply, handleDevTailorTool, handleDevTailorTools } from "../../routes/devtailor.js";
import { getHubDir } from "../../config.js";
import { loadChannelState, saveChannelState, readAllowlist, isAllowedSender } from "../../state.js";
import { getAuthSenderId, isAuthorizedSenderMatch } from "../../message-auth.js";
import { route } from "../../router.js";
import { saveDataImage } from "./images.js";
import type { HubAPI, InboundMessage } from "../../types.js";

function realStateHub() {
  const pushed: InboundMessage[] = [];
  const hub = {
    pushMessage: (m: InboundMessage) => pushed.push(m),
    getState: (k: string) => loadChannelState("devtailor", k),
    setState: (k: string, v: unknown) => saveChannelState("devtailor", k, v),
    log: () => {},
    logError: () => {},
    reportReady: () => {},
    reportFailed: () => {},
  } as unknown as HubAPI;
  return { hub, pushed };
}

const jsonReq = (body: unknown) => new Request("http://hub/x", { method: "POST", body: JSON.stringify(body) });
const textOf = (r: any) => r.content[0].text as string;

describe("devtailor allowlist (fixed sender)", () => {
  it("writes the fixed sender into the channel allowlist once, preserving existing entries", () => {
    saveChannelState("devtailor", "allowlist", { allowed: [{ id: "keep", nickname: "K" }], auto_allow_next: false, approval_owner_id: "keep" });
    const { hub } = realStateHub();
    ensureDevTailorAllowlist(hub);
    ensureDevTailorAllowlist(hub);
    const al = readAllowlist("devtailor");
    assert.ok(al.ok);
    if (al.ok) {
      assert.deepStrictEqual(al.allowlist.allowed.map((e) => e.id), ["keep", DEVTAILOR_SENDER_ID]);
      assert.strictEqual(al.allowlist.approval_owner_id, "keep");
    }
    fs.rmSync(path.join(getHubDir(), "state", "devtailor"), { recursive: true, force: true });
  });

  it("review is not blocked by hub's allowlist check and keeps meta; @text does not break routing", async () => {
    const { hub, pushed } = realStateHub();
    const plugin = createDevTailorPlugin({ port: 0, hasOnlineInstance: () => true });
    await plugin.start(hub); // creates the allowlist
    const port = plugin.server!.listeningPort;
    try {
      const sse = await openSse(port, "tab_a");
      await sse.next();
      const res = await rawRequest(port, {
        method: "POST", path: "/review",
        headers: { Host: `127.0.0.1:${port}`, Origin: TEST_EXTENSION_ORIGIN },
        body: { type: "review", clientId: "tab_a", payload: { pageUrl: "http://x/", userIntent: "ask @someone about it" } },
      });
      assert.strictEqual(res.status, 202);
      const m = pushed[0];
      // Same check hub.ts#validateAuthorizedSender performs.
      const al = readAllowlist(m.channel);
      assert.ok(al.ok);
      if (al.ok) assert.ok(al.allowlist.allowed.some((e) => isAuthorizedSenderMatch(m.channel, getAuthSenderId(m), e.id)));
      assert.ok(isAllowedSender("devtailor", m.fromId));
      // The four base keys stay; review-content meta (has_images / image_count / …) rides along.
      assert.deepStrictEqual(
        { kind: m.raw.kind, turn_id: m.raw.turn_id, page_url: m.raw.page_url, client_id: m.raw.client_id },
        { kind: "review", turn_id: res.json().turnId, page_url: "http://x/", client_id: "tab_a" },
      );
      assert.strictEqual(m.raw.has_images, "false");
      const inst = new Map([["i1", { tag: "x" } as any]]);
      const routed = route(m, inst, {} as any);
      assert.strictEqual(routed.failure, undefined);
      assert.deepStrictEqual(routed.targets, ["i1"]);
      sse.close();
    } finally {
      await plugin.stop();
      fs.rmSync(path.join(getHubDir(), "state", "devtailor"), { recursive: true, force: true });
    }
  });
});

describe("devtailor reply / cancel / tools", () => {
  let plugin: DevTailorPlugin;
  let port: number;
  let pushed: InboundMessage[];
  let sse: SseStream;

  const review = async (clientId: string, intent = "hi") => {
    const res = await rawRequest(port, {
      method: "POST", path: "/review",
      headers: { Host: `127.0.0.1:${port}`, Origin: TEST_EXTENSION_ORIGIN },
      body: { type: "review", clientId, payload: { pageUrl: "http://x/", userIntent: intent } },
    });
    assert.strictEqual(res.status, 202);
    return res.json().turnId as string;
  };
  const reply = async (body: unknown) => (await (await handleDevTailorReply(jsonReq(body))).json()) as any;

  beforeEach(async () => {
    pushed = [];
    const hub = { pushMessage: (m: InboundMessage) => pushed.push(m), getState: () => null, setState: () => {}, log: () => {}, logError: () => {}, reportReady: () => {}, reportFailed: () => {} } as unknown as HubAPI;
    plugin = createDevTailorPlugin({ port: 0, hasOnlineInstance: () => true, activeClientGraceMs: 50, browserActionTimeoutMs: 1000 });
    await plugin.start(hub);
    port = plugin.server!.listeningPort;
    sse = await openSse(port, "tab_r");
    await sse.next();
  });
  afterEach(async () => {
    sse.close();
    await plugin.stop();
  });

  it("segmentSeparator keeps a blank line between segments", () => {
    assert.strictEqual(segmentSeparator(null), "");
    assert.strictEqual(segmentSeparator("a"), "\n\n");
    assert.strictEqual(segmentSeparator("a\n"), "\n");
    assert.strictEqual(segmentSeparator("a\n\n"), "");
  });

  it("multi-segment reply, final ends the turn once, later replies are errors", async () => {
    const t = await review("tab_r");
    assert.ok(!(await reply({ turn_id: t, text: "one" })).isError);
    assert.ok(!(await reply({ text: "two" })).isError); // default = latest in-flight turn
    const s1 = await nextOfType(sse, "stream");
    const s2 = await nextOfType(sse, "stream");
    assert.deepStrictEqual([s1.delta, s2.delta], ["one", "\n\ntwo"]);
    const fin = await reply({ turn_id: t, text: "", final: true });
    assert.ok(!fin.isError);
    const done = await nextOfType(sse, "done");
    assert.deepStrictEqual([done.type, done.reason, done.turnId], ["done", "end_turn", t]);
    const again = await reply({ turn_id: t, text: "late" });
    assert.strictEqual(again.isError, true);
    assert.match(textOf(again), /not active/);
    assert.strictEqual((await reply({ text: "x" })).isError, true); // no in-flight turn
    assert.strictEqual((await reply({ turn_id: "nope", text: "x", final: true })).isError, true);
    assert.strictEqual((await reply({})).isError, true); // neither text nor final
    assert.strictEqual((await reply("not-an-object" as any)).isError, true);
  });

  it("pushes kind=cancel on /cancel and the turn then rejects replies", async () => {
    const t = await review("tab_r");
    const res = await rawRequest(port, {
      method: "POST", path: "/cancel",
      headers: { Host: `127.0.0.1:${port}`, Origin: TEST_EXTENSION_ORIGIN },
      body: { clientId: "tab_r" },
    });
    assert.deepStrictEqual(res.json(), { ok: true, canceled: true });
    const c = pushed[pushed.length - 1];
    assert.deepStrictEqual(c.raw, { kind: "cancel", turn_id: t, page_url: "", client_id: "tab_r" });
    assert.strictEqual(c.content, CANCEL_CONTENT);
    assert.strictEqual(c.fromId, DEVTAILOR_SENDER_ID);
    const evs: any[] = [await nextOfType(sse, "tool_status"), await nextOfType(sse, "done")];
    assert.deepStrictEqual(evs.map((e) => e.type), ["tool_status", "done"]);
    assert.strictEqual(evs[1].reason, "cancelled");
    assert.strictEqual((await reply({ turn_id: t, text: "x" })).isError, true);
    const again = await rawRequest(port, {
      method: "POST", path: "/cancel",
      headers: { Host: `127.0.0.1:${port}`, Origin: TEST_EXTENSION_ORIGIN },
      body: { clientId: "tab_r" },
    });
    assert.deepStrictEqual(again.json(), { ok: true, canceled: false, reason: "not_running" });
    assert.strictEqual(pushed.length, 2); // no extra cancel notification
  });

  it("hub_reply path (plugin.send) accepts the fixed sender id", async () => {
    await review("tab_r");
    assert.deepStrictEqual(await plugin.send({ to: DEVTAILOR_SENDER_ID, content: "a", type: "text" }), { success: true });
    assert.strictEqual(plugin.isNativeId!(DEVTAILOR_SENDER_ID), true);
  });

  it("lists tools and runs a browser tool end to end through the SSE client", async () => {
    const list = (await handleDevTailorTools().json()) as any;
    assert.strictEqual(list.tools.length, 19);
    await rawRequest(port, {
      method: "POST", path: "/activate",
      headers: { Host: `127.0.0.1:${port}`, Origin: TEST_EXTENSION_ORIGIN },
      body: { clientId: "tab_r" },
    });
    await sse.next(); // active_client
    const pending = handleDevTailorTool(jsonReq({ name: "take_visible_screenshot", arguments: {} }));
    let ev = await sse.next();
    while (ev.type !== "browser_action") ev = await sse.next();
    assert.strictEqual(ev.action, "take_visible_screenshot");
    const png = "data:image/png;base64," + Buffer.from("fakepng").toString("base64");
    await rawRequest(port, {
      method: "POST", path: "/browser-action-result",
      headers: { Host: `127.0.0.1:${port}`, Origin: TEST_EXTENSION_ORIGIN },
      body: { requestId: ev.requestId, ok: true, result: { image: png } },
    });
    const out = (await (await pending).json()) as any;
    assert.ok(!out.isError);
    const body = JSON.parse(textOf(out));
    assert.strictEqual(body.ok, true);
    const m = /saved to (\S+)\]/.exec(body.result.image);
    assert.ok(m, body.result.image);
    assert.ok(m![1].startsWith(path.join(fs.realpathSync(getHubDir()), "devtailor", "images") + path.sep));
    assert.match(path.basename(m![1]), /^[A-Za-z0-9_-]+\.png$/);
    assert.strictEqual(fs.readFileSync(m![1], "utf8"), "fakepng");
  });

  it("returns NO_ACTIVE_TAB with a hint when no tab is taken over; bad input never throws", async () => {
    const out = (await (await handleDevTailorTool(jsonReq({ name: "reload_page", arguments: {} }))).json()) as any;
    assert.strictEqual(out.isError, true);
    const err = JSON.parse(textOf(out)).error;
    assert.strictEqual(err.code, "NO_ACTIVE_TAB");
    assert.ok(err.hint);
    const bad = (await (await handleDevTailorTool(jsonReq({ name: "nope" }))).json()) as any;
    assert.strictEqual(bad.isError, true);
    assert.strictEqual((await handleDevTailorTool(jsonReq({}))).status, 400);
  });

  it("routes report channel-not-running after stop", async () => {
    await plugin.stop();
    const out = (await (await handleDevTailorTool(jsonReq({ name: "reload_page" }))).json()) as any;
    assert.strictEqual(out.isError, true);
    assert.match(textOf(out), /not running/);
    assert.strictEqual(((await (await handleDevTailorReply(jsonReq({ text: "x" }))).json()) as any).isError, true);
  });
});

describe("image saving", () => {
  const dir = () => path.join(getHubDir(), "devtailor", "images-test");
  it("rejects non-image, unsupported type, oversize; accepts png/jpeg", () => {
    assert.strictEqual(saveDataImage("data:text/plain;base64,AAAA", dir()).ok, false);
    assert.strictEqual(saveDataImage("data:image/svg+xml;base64,AAAA", dir()).ok, false);
    assert.strictEqual(saveDataImage("data:image/png;base64," + "A".repeat(12 * 1024 * 1024), dir()).ok, false);
    const ok = saveDataImage("data:image/jpeg;base64," + Buffer.from("x").toString("base64"), dir());
    assert.ok(ok.ok && ok.path.startsWith(fs.realpathSync(dir())) && ok.path.endsWith(".jpg"));
    fs.rmSync(dir(), { recursive: true, force: true });
  });
});

describe("message domain isolation", () => {
  it("never writes devtailor into chat-history and never replays it", async () => {
    const { appendHistory, readRecentHistory, isHistoryIsolated } = await import("../../history.js");
    const { drainQueuedWrites } = await import("../../write-queue.js");
    assert.strictEqual(isHistoryIsolated("devtailor"), true);
    assert.strictEqual(isHistoryIsolated("wechat"), false);
    appendHistory("devtailor", "in", "DevTailor", "selector #secret outerHTML");
    appendHistory("devtailor", "out", "claude", "answer");
    await drainQueuedWrites();
    assert.ok(!fs.existsSync(path.join(getHubDir(), "state", "devtailor", "chat-history.jsonl")));
    // Even a pre-existing file is not served (hub_replay_history, /history, ready replay all use readRecentHistory).
    const dir = path.join(getHubDir(), "state", "devtailor");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "chat-history.jsonl"), JSON.stringify({ ts: new Date().toISOString(), direction: "in", from: "x", text: "leak" }) + "\n");
    assert.deepStrictEqual(await readRecentHistory("devtailor", 10), []);
    fs.rmSync(path.join(dir, "chat-history.jsonl"));
    // Other channels unaffected.
    appendHistory("wechat", "in", "u", "hello");
    await drainQueuedWrites();
    assert.strictEqual((await readRecentHistory("wechat", 10)).length, 1);
    fs.rmSync(path.join(getHubDir(), "state", "wechat"), { recursive: true, force: true });
  });
});
