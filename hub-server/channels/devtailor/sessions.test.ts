/**
 * Phase 3: display sessions + turn lifecycle (serial queue, persistence, cancel, timeouts,
 * no-instance error, SSE session/processing fields). DevTailorServer on a random port with a
 * temp store directory; no real Hub, no wechat, no ~/.forge-hub.
 */
import { afterEach, describe, it } from "bun:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DevTailorServer, NO_INSTANCE_MESSAGE, REPLY_TIMEOUT_MESSAGE, WAIT_NOTICE_TEXT } from "./server.js";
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
  review: (clientId: string, intent?: string, projectId?: string) => Promise<{ status: number; json: any }>;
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
    hasOnlineInstance: () => online.value,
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
    review: (clientId, intent = "hi", projectId) =>
      call("POST", "/review", { type: "review", clientId, projectId, payload: { pageUrl: "http://x/", userIntent: intent } }),
  };
}

describe("devtailor display sessions", () => {
  it("creates, lists, reuses empty, deletes and scopes by project; /sessions/load stays 410", async () => {
    const h = await startServer();
    await h.sse("tab_a");
    const first = (await h.call("POST", "/new-session", { clientId: "tab_a" })).json;
    assert.strictEqual(first.ok, true);
    assert.strictEqual(first.reused, false); // nothing yet: a new one is created
    assert.strictEqual((await h.call("POST", "/new-session", { clientId: "tab_a" })).json.sessionId, first.sessionId); // empty one is reused
    const other = (await h.call("POST", "/new-session", { clientId: "tab_a", projectId: "p2" })).json;
    assert.notStrictEqual(other.sessionId, first.sessionId);

    await h.review("tab_a", "hello world");
    const second = (await h.call("POST", "/new-session", { clientId: "tab_a" }));
    assert.strictEqual(second.status, 409); // a request is running
    h.server.handleReply({ text: "ok", final: true });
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
    assert.deepStrictEqual((await h.call("GET", "/sessions?projectId=p2")).json.sessions.map((s: any) => s.sessionId), [other.sessionId]);

    assert.strictEqual((await h.call("POST", "/sessions/load", { sessionId: first.sessionId })).status, 410);
    assert.strictEqual((await h.call("POST", "/sessions/delete", { clientId: "tab_a", sessionId: other.sessionId })).status, 404); // other project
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
    assert.deepStrictEqual([r.json.queued, r.json.queueDepth, r.json.isProcessing], [false, 1, false]);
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
      ["assistant", "part one\n\npart two"],
    ]);
    assert.strictEqual(active.isProcessing, false);
  });

  it("serializes reviews per client: queued flag, one notification at a time, one done per turn", async () => {
    const h = await startServer();
    const sse = await h.sse("tab_a");
    const a = await h.review("tab_a", "first");
    const b = await h.review("tab_a", "second");
    assert.deepStrictEqual([a.json.queued, b.json.queued, b.json.queueDepth, b.json.isProcessing], [false, true, 1, true]);
    assert.strictEqual(h.reviews.length, 1);
    assert.strictEqual(h.reviews[0].turnId, a.json.turnId);

    h.server.handleReply({ turnId: a.json.turnId, text: "A", final: true });
    assert.strictEqual(h.reviews.length, 2);
    assert.strictEqual(h.reviews[1].turnId, b.json.turnId);
    h.server.handleReply({ turnId: b.json.turnId, text: "B" });
    h.server.handleReply({ turnId: b.json.turnId, final: true });

    const dones: any[] = [];
    while (dones.length < 2) dones.push(await nextOfType(sse, "done"));
    assert.deepStrictEqual(dones.map((d) => d.turnId), [a.json.turnId, b.json.turnId]);
    assert.strictEqual(h.server.latestTurnFor(), null);
    assert.strictEqual((h.server.handleReply({ turnId: b.json.turnId, final: true })).ok, false);
  });

  it("another client is not blocked by a busy client", async () => {
    const h = await startServer();
    await h.sse("tab_a");
    await h.sse("tab_b");
    await h.review("tab_a");
    await h.review("tab_b");
    assert.strictEqual(h.reviews.length, 2);
  });

  it("cancel: tool_status canceled + done(cancelled), clears queue, drops late replies, frees the slot, pushes cancel", async () => {
    const h = await startServer();
    const sse = await h.sse("tab_a");
    const a = await h.review("tab_a", "one");
    await h.review("tab_a", "two");
    const res = (await h.call("POST", "/cancel", { clientId: "tab_a" })).json;
    assert.deepStrictEqual(res, { ok: true, canceled: true });
    assert.deepStrictEqual(h.cancels, [a.json.turnId]);
    const ts = await nextOfType(sse, "tool_status");
    assert.strictEqual(ts.toolStatus, "canceled");
    const done = await nextOfType(sse, "done");
    assert.deepStrictEqual([done.reason, done.turnId, done.isProcessing], ["cancelled", a.json.turnId, false]);
    assert.strictEqual(h.server.handleReply({ turnId: a.json.turnId, text: "late" }).ok, false);
    assert.strictEqual(h.reviews.length, 1); // queued "two" was dropped, not started
    const next = await h.review("tab_a", "three");
    assert.strictEqual(next.json.queued, false);
    assert.strictEqual(h.reviews.length, 2);
    assert.deepStrictEqual((await h.call("POST", "/cancel", { clientId: "tab_zz" })).json, { ok: true, canceled: false, reason: "not_running" });
  });

  it("times out without final: error, turn ends, queue moves on, late reply rejected", async () => {
    const h = await startServer({ replyTimeoutMs: 80 });
    const sse = await h.sse("tab_a");
    const a = await h.review("tab_a", "slow");
    const b = await h.review("tab_a", "next");
    const err = await nextOfType(sse, "error");
    assert.strictEqual(err.message, REPLY_TIMEOUT_MESSAGE);
    assert.strictEqual(err.turnId, a.json.turnId);
    assert.strictEqual(h.server.handleReply({ turnId: a.json.turnId, text: "late" }).ok, false);
    assert.strictEqual(h.reviews.length, 2);
    assert.strictEqual(h.reviews[1].turnId, b.json.turnId);
  });

  it("reply and browser tool calls refresh the timeout of in-flight turns", async () => {
    const h = await startServer({ replyTimeoutMs: 150 });
    const sse = await h.sse("tab_a");
    const errors: any[] = [];
    sse.onMessage((m) => { if (m.type === "error") errors.push(m); });
    const a = await h.review("tab_a");
    for (let i = 0; i < 3; i++) {
      await sleep(70);
      if (i % 2 === 0) h.server.handleReply({ text: `r${i}` });
      else void h.server.runBrowserAction("get_active_tab" as any, {}).catch(() => {});
    }
    assert.deepStrictEqual(errors, []); // 210ms elapsed > 150ms, kept alive by activity
    assert.ok(h.server.latestTurnFor() === a.json.turnId);
    await sleep(250);
    assert.strictEqual(errors.length, 1);
  });

  it("sends the 30s wait hint once as a transient stream (not persisted)", async () => {
    const h = await startServer({ noticeDelayMs: 60 });
    const sse = await h.sse("tab_a");
    const a = await h.review("tab_a");
    const notice = await nextOfType(sse, "stream");
    assert.strictEqual(notice.delta, WAIT_NOTICE_TEXT);
    assert.strictEqual(notice.appendAssistantDelta, undefined);
    assert.strictEqual(notice.displayMessage, undefined);
    const active = (await h.call("GET", "/sessions/active?clientId=tab_a")).json;
    assert.deepStrictEqual(active.messages.map((m: any) => m.role), ["user"]);
    h.server.handleReply({ turnId: a.json.turnId, final: true });
    const streams: any[] = [];
    sse.onMessage((m) => { if (m.type === "stream") streams.push(m); });
    await h.review("tab_a", "again");
    await sleep(150);
    assert.deepStrictEqual(streams, []); // once per process

    const h2 = await startServer({ noticeDelayMs: 60 });
    const sse2 = await h2.sse("tab_a");
    const got: any[] = [];
    sse2.onMessage((m) => { if (m.type === "stream") got.push(m); });
    await h2.review("tab_a");
    await sleep(20);
    h2.server.handleReply({ text: "alive" }); // activity before the delay cancels the hint
    await sleep(120);
    assert.deepStrictEqual(got.map((m) => m.delta), ["alive"]);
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

  it("every runtime SSE event carries sessionId, activeSessionId, isProcessing, processingSessionId", async () => {
    const h = await startServer();
    const sse = await h.sse("tab_a");
    const events: any[] = [];
    sse.onMessage((m) => events.push(m));
    const a = await h.review("tab_a", "events");
    h.server.handleReply({ text: "x" });
    h.server.handleReply({ final: true });
    await h.review("tab_a", "second");
    await h.call("POST", "/cancel", { clientId: "tab_a" });
    await sleep(30);
    const types = new Set(events.map((e) => e.type));
    for (const t of ["queue_status", "display_message", "stream", "done", "tool_status"]) assert.ok(types.has(t), `missing ${t}`);
    for (const e of events) {
      assert.strictEqual(e.sessionId, a.json.sessionId, e.type);
      assert.strictEqual(e.activeSessionId, a.json.sessionId, e.type);
      assert.strictEqual(typeof e.isProcessing, "boolean", e.type);
      assert.ok("processingSessionId" in e, e.type);
    }
    const stream = events.find((e) => e.type === "stream");
    assert.strictEqual(stream.isProcessing, true);
    assert.strictEqual(stream.processingSessionId, a.json.sessionId);
    assert.strictEqual(events.filter((e) => e.type === "done" && e.reason === "end_turn").length, 1);
  });

  it("/health (trusted) exposes activeSessionId / isProcessing / processingSessionId; untrusted stays minimal", async () => {
    const h = await startServer();
    await h.sse("tab_a");
    const r = await h.review("tab_a");
    const health = (await h.call("GET", "/health?clientId=tab_a")).json;
    assert.deepStrictEqual([health.activeSessionId, health.isProcessing, health.processingSessionId], [r.json.sessionId, true, r.json.sessionId]);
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
