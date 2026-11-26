/**
 * Display sessions + chat-style review/reply (no queue, no turn lifecycle): persistence, cancel,
 * no-instance error, SSE session fields. DevTailorServer on a random port with a
 * temp store directory; no real Hub, no wechat, no ~/.forge-hub.
 */
import { afterEach, describe, it } from "bun:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DevTailorServer, NO_INSTANCE_MESSAGE } from "./server.js";
import type { DevTailorReview, DevTailorServerOptions } from "./server.js";
import { SessionStore } from "../../devtailor-store/session-store.js";
import { hasOnlineDevTailorInstance } from "./plugin.js";
import { nextOfType, openSse, rawRequest, sleep, TEST_EXTENSION_ORIGIN } from "./test-helpers.js";
import type { SseStream } from "./test-helpers.js";

interface Harness {
  server: DevTailorServer;
  port: number;
  reviews: DevTailorReview[];
  cancels: string[];
  online: { value: boolean };
  dir: string;
  sse: (clientId: string) => Promise<SseStream>;
  call: (method: string, p: string, body?: unknown) => Promise<{ status: number; json: any }>;
  review: (clientId: string, intent?: string) => Promise<{ status: number; json: any }>;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function startServer(opts: Partial<DevTailorServerOptions> = {}, dir?: string): Promise<Harness> {
  const d = dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "devtailor-sessions-"));
  const store = new SessionStore(path.join(d, "sessions.db"));
  const reviews: DevTailorReview[] = [];
  const cancels: string[] = [];
  const online = { value: true };
  const server = new DevTailorServer({
    port: 0,
    store,
    resolveInstance: (instanceId) => online.value ? { instanceId: instanceId || "inst-test" } : null,
    onReview: (r) => { reviews.push(r); },
    onCancel: (c) => { cancels.push(c.turnId); },
    ...opts,
  });
  const port = await server.start();
  const streams: SseStream[] = [];
  cleanups.push(async () => {
    for (const s of streams) s.close();
    await server.stop();
    store.close();
  });
  const headers = { Host: `127.0.0.1:${port}`, Origin: TEST_EXTENSION_ORIGIN };
  const call = async (method: string, p: string, body?: unknown) => {
    const r = await rawRequest(port, { method, path: p, headers, body });
    return { status: r.status, json: r.text ? r.json() : null };
  };
  return {
    server, port, reviews, cancels, online, dir: d, call,
    sse: async (clientId) => {
      const s = await openSse(port, clientId);
      streams.push(s);
      await s.next(); // connected
      return s;
    },
    review: (clientId, intent = "hi") =>
      call("POST", "/review", { type: "review", clientId, payload: { pageUrl: "http://x/", userIntent: intent } }),
  };
}

describe("devtailor display sessions", () => {
  it("creates, lists, reuses empty, deletes globally; /sessions/load stays 410", async () => {
    const h = await startServer();
    await h.sse("tab_a");
    const first = (await h.call("POST", "/new-session", { clientId: "tab_a" })).json;
    assert.strictEqual(first.ok, true);
    assert.strictEqual(first.reused, false); // nothing yet: a new one is created
    assert.strictEqual((await h.call("POST", "/new-session", { clientId: "tab_a" })).json.sessionId, first.sessionId); // empty one is reused
    const other = (await h.call("POST", "/new-session", { clientId: "tab_a" })).json;
    assert.strictEqual(other.sessionId, first.sessionId);

    await h.review("tab_a", "hello world");
    h.server.handleReply({ text: "ok" });
    const third = (await h.call("POST", "/new-session", { clientId: "tab_a" })).json;
    assert.strictEqual(third.reused, false);
    assert.notStrictEqual(third.sessionId, first.sessionId);

    const list = (await h.call("GET", "/sessions")).json;
    assert.strictEqual(list.supported, true);
    assert.strictEqual(list.activeSessionId, third.sessionId);
    assert.deepStrictEqual(list.sessions.map((s: any) => s.sessionId).sort(), [first.sessionId, third.sessionId].sort());
    const withMsgs = list.sessions.find((s: any) => s.sessionId === first.sessionId);
    assert.strictEqual(withMsgs.title, "hello world");
    assert.strictEqual(withMsgs.messageCount, 2);
    assert.deepStrictEqual((await h.call("GET", "/sessions")).json.sessions.map((s: any) => s.sessionId).sort(), [first.sessionId, third.sessionId].sort());

    assert.strictEqual((await h.call("POST", "/sessions/load", { sessionId: first.sessionId })).status, 410);
    assert.strictEqual((await h.call("POST", "/sessions/delete", {})).status, 400);

    const del = (await h.call("POST", "/sessions/delete", { clientId: "tab_a", sessionId: third.sessionId })).json;
    assert.strictEqual(del.deleted, third.sessionId);
    assert.strictEqual(del.activeSessionId, first.sessionId);
    const del2 = (await h.call("POST", "/sessions/delete", { clientId: "tab_a", sessionId: first.sessionId })).json;
    assert.ok(del2.activeSessionId && del2.activeSessionId !== first.sessionId); // a fresh one replaces it
    const active = (await h.call("GET", "/sessions/active?clientId=tab_a")).json;
    assert.deepStrictEqual(active.messages, []);
  });

  it("persists /review (user + assistant) and restores after a restart", async () => {
    const h = await startServer();
    const sse = await h.sse("tab_a");
    const r = await h.review("tab_a", "persist me");
    assert.strictEqual(r.status, 202);
    assert.deepStrictEqual(Object.keys(r.json).sort(), ["ok", "referencesAccepted", "sessionId", "turnId"]);
    const dm = await nextOfType(sse, "display_message");
    assert.strictEqual(dm.displayMessage.content, "persist me");
    assert.strictEqual(dm.displayMessage.role, "user");
    h.server.handleReply({ text: "part one" });
    h.server.handleReply({ text: "part two", final: true });
    await h.server.stop();

    const h2 = await startServer({}, h.dir);
    const active = (await h2.call("GET", "/sessions/active?clientId=tab_a")).json;
    assert.strictEqual(active.activeSessionId, r.json.sessionId);
    assert.deepStrictEqual(active.messages.map((m: any) => [m.role, m.content]), [
      ["user", "persist me"],
      ["assistant", "part one"],
      ["assistant", "part two"],
    ]);
    assert.strictEqual("isProcessing" in active, false);
  });

  it("does not serialize reviews: every /review is 202 and pushed at once, with no queue fields", async () => {
    const h = await startServer();
    const sse = await h.sse("tab_a");
    const rs = [await h.review("tab_a", "first"), await h.review("tab_a", "second"), await h.review("tab_a", "third")];
    for (const r of rs) {
      assert.strictEqual(r.status, 202);
      assert.deepStrictEqual(Object.keys(r.json).sort(), ["ok", "referencesAccepted", "sessionId", "turnId"]);
    }
    assert.deepStrictEqual(h.reviews.map((r) => r.turnId), rs.map((r) => r.json.turnId));
    assert.strictEqual(new Set(rs.map((r) => r.json.turnId)).size, 3);
    const dms: any[] = [];
    while (dms.length < 3) dms.push(await nextOfType(sse, "display_message"));
    assert.deepStrictEqual(dms.map((d) => d.displayMessage.content), ["first", "second", "third"]);
  });

  it("acknowledges the references it accepted, so the extension can clear exactly those", async () => {
    const h = await startServer();
    const sse = await h.sse("tab_a");
    const ref = { id: "r1", url: "https://example.com/a", selector: ".card", note: "照这个", styles: {}, html: "<div/>" };
    const sent = await h.call("POST", "/review", {
      type: "review", clientId: "tab_a",
      payload: { pageUrl: "http://x/", references: [ref, { ...ref, id: "r2" }] },
    });
    assert.strictEqual(sent.status, 202);
    assert.strictEqual(sent.json.referencesAccepted, 2);
    assert.ok(h.reviews[0].content.includes("## Reference Elements (2 total)"));
    const dm = await nextOfType(sse, "display_message");
    assert.strictEqual(dm.displayMessage.content, "发送 2 个参考");

    // A malformed entry is not acknowledged: the extension keeps it pending instead of losing it.
    const partial = await h.call("POST", "/review", {
      type: "review", clientId: "tab_a", payload: { pageUrl: "http://x/", references: [ref, {}] },
    });
    assert.strictEqual(partial.json.referencesAccepted, 1);
    const none = await h.review("tab_a", "just text");
    assert.strictEqual(none.json.referencesAccepted, 0);
  });

  it("each reply is an independent assistant message routed by turn_id (explicit, or the latest review)", async () => {
    const h = await startServer();
    const sse = await h.sse("tab_a");
    const a = await h.review("tab_a", "first");
    const b = await h.review("tab_a", "second");
    assert.strictEqual(h.server.handleReply({ turnId: a.json.turnId, text: "to A" }).ok, true);
    assert.strictEqual(h.server.handleReply({ text: "to latest", final: true }).turnId, b.json.turnId);
    const s1 = await nextOfType(sse, "stream");
    const s2 = await nextOfType(sse, "stream");
    assert.deepStrictEqual([s1.turnId, s1.delta, s1.appendAssistantDelta], [a.json.turnId, "to A", true]);
    assert.deepStrictEqual([s2.turnId, s2.delta], [b.json.turnId, "to latest"]);
    assert.notStrictEqual(s1.displayMessage.id, s2.displayMessage.id);
    const active = (await h.call("GET", "/sessions/active?clientId=tab_a")).json;
    assert.deepStrictEqual(active.messages.map((m: any) => [m.role, m.content]), [
      ["user", "first"], ["user", "second"], ["assistant", "to A"], ["assistant", "to latest"],
    ]);
    // Errors are explicit: unknown turn_id, or nothing to reply to.
    assert.strictEqual(h.server.handleReply({ turnId: "000000000000", text: "x" }).ok, false);
    const empty = await startServer();
    assert.strictEqual(empty.server.handleReply({ text: "x" }).ok, false);
  });

  it("reviewTargets is bounded: very old turn_ids fall out", async () => {
    const h = await startServer();
    await h.sse("tab_a");
    const first = await h.review("tab_a", "old");
    for (let i = 0; i < 205; i++) await h.review("tab_a", `n${i}`);
    assert.strictEqual(h.server.handleReply({ turnId: first.json.turnId, text: "x" }).ok, false);
    assert.strictEqual(h.server.handleReply({ text: "x" }).ok, true);
  });

  it("a failing onReview reports an error to the sidebar", async () => {
    const h = await startServer({ onReview: () => { throw new Error("boom"); } });
    const sse = await h.sse("tab_a");
    const r = await h.review("tab_a");
    assert.strictEqual(r.status, 202);
    const ev = await nextOfType(sse, "error");
    assert.strictEqual(ev.message, "Hub failed to accept the review");
  });

  it("cancel: cancels the project's pending cards, tool_status canceled, pushes cancel; nothing to cancel -> canceled:false", async () => {
    const h = await startServer();
    const sse = await h.sse("tab_a");
    const a = await h.review("tab_a", "one");
    await h.review("tab_a", "two"); // both stay pushed; cancel is not queue management
    const pending = h.server.requestPermission({ requestId: "abcde", toolName: "Bash", description: "d", inputPreview: "p" });
    const res = (await h.call("POST", "/cancel", { clientId: "tab_a" })).json;
    assert.deepStrictEqual(res, { ok: true, canceled: true });
    assert.strictEqual(await pending, null, "pending card resolved cancelled, no verdict relayed");
    assert.strictEqual(h.cancels.length, 1);
    assert.strictEqual(h.cancels[0], h.reviews[1].turnId);
    const ts = await nextOfType(sse, "tool_status");
    assert.strictEqual(ts.toolStatus, "canceled");
    assert.strictEqual(h.reviews.length, 2);
    // Still chat: a reply and a new review work after a cancel.
    assert.strictEqual(h.server.handleReply({ turnId: a.json.turnId, text: "late but fine" }).ok, true);
    assert.strictEqual((await h.review("tab_a", "three")).status, 202);
    assert.strictEqual(h.reviews.length, 3);
    assert.deepStrictEqual(
      (await h.call("POST", "/cancel", { clientId: "tab_zz" })).json,
      { ok: true, canceled: false, reason: "nothing_to_cancel" },
    );
    assert.strictEqual(h.cancels.length, 1);
  });

  it("answers /review immediately with a structured error when no Claude instance is online", async () => {
    const h = await startServer();
    const sse = await h.sse("tab_a");
    h.online.value = false;
    const r = await h.review("tab_a");
    assert.strictEqual(r.status, 503);
    assert.deepStrictEqual([r.json.ok, r.json.error, r.json.message], [false, "no_claude_instance", NO_INSTANCE_MESSAGE]);
    const ev = await nextOfType(sse, "error");
    assert.strictEqual(ev.message, NO_INSTANCE_MESSAGE);
    assert.strictEqual(h.reviews.length, 0);
    assert.strictEqual(h.server.latestTurnFor(), null);
    assert.strictEqual(hasOnlineDevTailorInstance(), false); // real default: no instances in a bare test process
  });

  it("every runtime SSE event carries sessionId and activeSessionId (no processing fields)", async () => {
    const h = await startServer();
    const sse = await h.sse("tab_a");
    const events: any[] = [];
    sse.onMessage((m) => events.push(m));
    const a = await h.review("tab_a", "events");
    h.server.handleReply({ text: "x" });
    await h.call("POST", "/cancel", { clientId: "tab_a" });
    await sleep(30);
    const types = new Set(events.map((e) => e.type));
    for (const t of ["display_message", "stream", "tool_status"]) assert.ok(types.has(t), `missing ${t}`);
    for (const t of ["done", "queue_status"]) assert.ok(!types.has(t), `unexpected ${t}`);
    for (const e of events) {
      assert.strictEqual(e.sessionId, a.json.sessionId, e.type);
      assert.strictEqual(e.activeSessionId, a.json.sessionId, e.type);
      assert.ok(!("isProcessing" in e) && !("processingSessionId" in e), e.type);
    }
  });

  it("/health (trusted) exposes activeSessionId without processing fields; untrusted stays minimal", async () => {
    const h = await startServer();
    await h.sse("tab_a");
    const r = await h.review("tab_a");
    const health = (await h.call("GET", "/health?clientId=tab_a")).json;
    assert.strictEqual(health.activeSessionId, r.json.sessionId);
    assert.ok(!("isProcessing" in health) && !("processingSessionId" in health));
    const bare = await rawRequest(h.port, { path: "/health", headers: { Host: `127.0.0.1:${h.port}` } });
    assert.deepStrictEqual(Object.keys(bare.json()).sort(), ["ok", "protocolVersion"]);
  });

  it("registerRoute lets other groups plug in behind the guard", async () => {
    const h = await startServer();
    h.server.registerRoute("GET /ping-ext", ({ sendJson, store }) => sendJson(200, { ok: true, hasStore: !!store }));
    assert.deepStrictEqual((await h.call("GET", "/ping-ext")).json, { ok: true, hasStore: true });
    const denied = await rawRequest(h.port, { path: "/ping-ext", headers: { Host: `127.0.0.1:${h.port}`, Origin: "https://evil.example" } });
    assert.strictEqual(denied.status, 403);
  });
});
