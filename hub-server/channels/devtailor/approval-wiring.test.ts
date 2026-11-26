/**
 * Task D wiring: the permission relay + approval/question card transport, through the real
 * `DevTailorPlugin` / `DevTailorServer`.
 *
 * Harness (same shape as `project-channel.test.ts` / `review-wiring.test.ts`): a real plugin on a
 * random port, a temp data dir, fake hub-client instances in the instance map (their `send()`
 * records every event the Hub relays back) and a fake IM channel plugin that records what an IM
 * approval push would have sent.
 *
 * Covered here (end to end, through HTTP + `routes/approval.ts`):
 *  - an instance that subscribes to devtailor + an online SSE client whose last review really went
 *    to that instance -> the request becomes a sidebar card, the IM channels get absolutely nothing,
 *    and the click is relayed back to the right instance;
 *  - every other combination (unsubscribed instance, subscribed but no matching review, offline
 *    client) -> the Hub's own IM approval flow is used, unchanged (pending row + push);
 *  - the 300s timeout (injected short) resolves to deny and relays nothing;
 *  - `/cancel` cancels the project's pending cards (`approval_resolved` decision "cancelled");
 *  - the Hub log carries no `tool_name` / `input_preview` text;
 *  - with two clients, only the initiating one gets `approval_request`, the other `approval_pending`;
 *  - `/approval-decision` & `/question-answer` keep the Bridge's status codes.
 *
 * Run: bun test hub-server/channels/devtailor/approval-wiring.test.ts
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { createDevTailorPlugin } from "./plugin.js";
import type { DevTailorPlugin } from "./plugin.js";
import { openSse, rawRequest, sleep, TEST_EXTENSION_ORIGIN } from "./test-helpers.js";
import type { SseStream } from "./test-helpers.js";
import { getInstances } from "../../instance-manager.js";
import { channelPlugins } from "../../channel-registry.js";
import { setCurrentConfig } from "../../hub-state.js";
import { pendingPermissions, idLookup } from "../../approval.js";
import { LOG_FILE } from "../../config.js";
import { drainQueuedWrites } from "../../write-queue.js";
import { handlePermissionRequest } from "../../routes/approval.js";
import { saveChannelState } from "../../state.js";
import type { ConnectedInstance, HubAPI, InboundMessage } from "../../types.js";

const TOOL_NAME = "Bash";
const INPUT_PREVIEW = "npm run build --secret-flag";
const DESCRIPTION = "执行 shell 命令";

interface RelayedEvent {
  instanceId: string;
  type: string;
  channel?: string;
  content?: string;
}

let dataDir = "";
let plugin: DevTailorPlugin;
let port = 0;
let pushed: InboundMessage[] = [];
let logs: string[] = [];
let relays: RelayedEvent[] = [];
let imSends: Array<{ to: string; content: string }> = [];
const streams: SseStream[] = [];
const instanceIds: string[] = [];

function mockHub() {
  const hub = {
    pushMessage: (m: InboundMessage) => pushed.push(m),
    getState: () => undefined,
    setState: () => {},
    log: (m: string) => logs.push(m),
    logError: (m: string) => logs.push(m),
    reportReady: () => {},
    reportFailed: () => {},
  } as unknown as HubAPI;
  return hub;
}

interface InstanceOptions { channels?: string[] }

function addInstance(id: string, opts: InstanceOptions = {}): void {
  const inst = {
    id,
    connectedAt: new Date().toISOString(),
    isChannel: true,
    channels: opts.channels,
    projectName: "project-one",
    ws: {} as ConnectedInstance["ws"],
    send(event: { type: string; channel?: string; content?: string }) {
      relays.push({ instanceId: id, type: event.type, channel: event.channel, content: event.content });
      return 1;
    },
    close() {},
  } as unknown as ConnectedInstance;
  getInstances().set(id, inst);
  instanceIds.push(id);
}

beforeEach(async () => {
  pushed = [];
  logs = [];
  relays = [];
  imSends = [];
  pendingPermissions.clear();
  idLookup.clear();
  getInstances().clear();

  // Approval owner configured, so an IM push (the "unchanged behaviour" path) really goes out.
  saveChannelState("wechat", "allowlist", {
    allowed: [{ id: "owner-1", nickname: "Owner" }],
    auto_allow_next: false,
    approval_owner_id: "owner-1",
  });
  saveChannelState("wechat", "context-tokens", {});
  setCurrentConfig({
    port: 9900, host: "127.0.0.1", primary_instance: "", show_instance_tag: false,
    approval_channels: ["wechat"],
  } as never);
  // Fake IM channel: records what would have been pushed to WeChat.
  channelPlugins.set("wechat", {
    send: async (p: { to: string; content: string }) => {
      imSends.push({ to: p.to, content: p.content });
      return { success: true };
    },
  });

  addInstance("inst-1");
  addInstance("inst-im", { channels: ["wechat"] });
  dataDir = await mkdtemp(join(tmpdir(), "devtailor-approval-wiring-"));
  plugin = createDevTailorPlugin({ port: 0, dataDir });
  await plugin.start(mockHub());
  port = plugin.server!.listeningPort;
});

afterEach(async () => {
  for (const s of streams.splice(0)) s.close();
  await plugin.stop();
  for (const id of instanceIds.splice(0)) getInstances().delete(id);
  channelPlugins.delete("wechat");
  pendingPermissions.clear();
  idLookup.clear();
  await drainQueuedWrites();
  await rm(dataDir, { recursive: true, force: true });
});

const call = (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) =>
  rawRequest(port, {
    method,
    path,
    headers: { Host: `127.0.0.1:${port}`, Origin: TEST_EXTENSION_ORIGIN, ...extra },
    body,
  });

async function openClient(clientId: string): Promise<SseStream> {
  const sse = await openSse(port, clientId, { Origin: TEST_EXTENSION_ORIGIN });
  await sse.next(); // connected
  streams.push(sse);
  return sse;
}

/** Start a real review turn (its client becomes the card target; routed to `instanceId`). */
async function startTurn(clientId = "tab-a", instanceId = "inst-1"): Promise<string> {
  const r = await call("POST", "/review", {
    type: "review", clientId, instanceId, payload: { pageUrl: "http://x/", userIntent: "go" },
  });
  expect(r.status).toBe(202);
  return r.json().turnId as string;
}

/** POST /permission-request for `instance`. */
const permissionRequestFor = (instance: string, requestId = "abcde") =>
  handlePermissionRequest(new Request("http://127.0.0.1:9900/permission-request", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      request_id: requestId,
      tool_name: TOOL_NAME,
      description: DESCRIPTION,
      input_preview: INPUT_PREVIEW,
      instance,
    }),
  }));

const permissionRequest = (requestId = "abcde") => permissionRequestFor("inst-1", requestId);

/** Wait until `predicate` returns a value (SSE frames arrive asynchronously). */
async function waitFor<T>(predicate: () => T | undefined, what: string, timeoutMs = 3000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const v = predicate();
    if (v !== undefined) return v;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(15);
  }
}

function collect(sse: SseStream): Array<Record<string, any>> {
  const seen: Array<Record<string, any>> = [];
  sse.onMessage((m) => seen.push(m));
  return seen;
}

describe("permission relay — division rule", () => {
  it("in-flight turn + SSE client: sidebar card only, IM untouched, verdict relayed to the instance", async () => {
    const sse = await openClient("tab-a");
    const seen = collect(sse);
    await startTurn("tab-a");

    const pendingResponse = permissionRequest("abcde");
    const card = await waitFor(() => seen.find((m) => m.type === "approval_request"), "approval_request");

    // Bridge event contract, unchanged (no invented fields / options).
    expect(typeof card.approvalId).toBe("string");
    expect(card.approvalId.startsWith("approval_")).toBe(true);
    expect(card.toolCallId).toBe("abcde");
    expect(card.toolName).toBe(TOOL_NAME);
    expect(card.action).toBe(DESCRIPTION);
    expect(card.risk).toBe("medium");
    expect(card.detail).toBe(INPUT_PREVIEW);
    expect(card.sessionId === undefined || typeof card.sessionId === "string").toBe(true);
    expect((card as Record<string, unknown>).options).toBeUndefined();

    // Nothing reached an IM channel and no pending row / chat message was created.
    expect(imSends).toEqual([]);
    expect(pendingPermissions.size).toBe(0);
    expect(idLookup.size).toBe(0);
    // The only Hub message is the review notification of the turn itself (no approval message).
    expect(pushed.filter((m) => (m.raw as Record<string, unknown>)?.kind !== "review")).toEqual([]);

    // Click "allow" -> relayed to inst-1 (the hub-client instance of the project).
    const decided = await call("POST", "/approval-decision", { approvalId: card.approvalId, decision: "approved" });
    expect(decided.status).toBe(200);
    expect(decided.json()).toEqual({ ok: true });

    const response = await pendingResponse;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, pushed: ["devtailor"], failed: [] });
    await waitFor(() => relays.find((r) => r.type === "permission_response"), "permission_response");
    expect(relays).toHaveLength(1);
    expect(relays[0].instanceId).toBe("inst-1");
    expect(JSON.parse(relays[0].content!)).toEqual({ request_id: "abcde", behavior: "allow" });

    // `approval_resolved` reached the UI as well.
    const resolved = await waitFor(() => seen.find((m) => m.type === "approval_resolved"), "approval_resolved");
    expect(resolved.decision).toBe("approved");
  });

  it("a rejection relays deny", async () => {
    const sse = await openClient("tab-a");
    const seen = collect(sse);
    await startTurn("tab-a");
    const pendingResponse = permissionRequest("vwxyz");
    const card = await waitFor(() => seen.find((m) => m.type === "approval_request"), "approval_request");
    expect((await call("POST", "/approval-decision", { approvalId: card.approvalId, decision: "rejected" })).status).toBe(200);
    await pendingResponse;
    await waitFor(() => relays.find((r) => r.type === "permission_response"), "permission_response");
    expect(JSON.parse(relays[0].content!)).toEqual({ request_id: "vwxyz", behavior: "deny" });
  });

  it("a review delivered to another instance does not divert this instance's request", async () => {
    // inst-im is subscribed to wechat only; even with an online sidebar client it keeps IM approval.
    const sse = await openClient("tab-im");
    const seen = collect(sse);
    await startTurn("tab-im", "inst-1");

    const response = await permissionRequestFor("inst-im", "abcde");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, pushed: ["wechat"], failed: [] });
    expect(imSends).toHaveLength(1);
    expect(pendingPermissions.size).toBe(1);
    expect(seen.filter((m) => m.type === "approval_request")).toEqual([]);
    expect(relays).toEqual([]);
  });

  it("a subscribed instance whose sidebar never received its reviews keeps the IM flow", async () => {
    // Online client exists, but its latest review went to inst-1 while the request comes from
    // inst-im (subscribed to devtailor as well): no matching delivery -> IM.
    addInstance("inst-im-dt");
    const sse = await openClient("tab-x");
    await startTurn("tab-x", "inst-1");
    expect(plugin.server!.canApproveInSidebar("inst-im-dt")).toBe(false);

    const response = await permissionRequestFor("inst-im-dt", "abcde");
    expect(await response.json()).toEqual({ success: true, pushed: ["wechat"], failed: [] });
    expect(pendingPermissions.size).toBe(1);
    expect(relays).toEqual([]);
  });

  it("an SSE client whose latest review really reached the instance gets the sidebar card", async () => {
    const sse = await openClient("tab-a");
    const seen = collect(sse);
    await startTurn("tab-a");

    const pendingResponse = permissionRequest("abcde");
    const card = await waitFor(() => seen.find((m) => m.type === "approval_request"), "approval_request");
    expect((await call("POST", "/approval-decision", { approvalId: card.approvalId, decision: "approved" })).status).toBe(200);
    expect(await (await pendingResponse).json()).toEqual({ success: true, pushed: ["devtailor"], failed: [] });
    expect(pendingPermissions.size).toBe(0);
    expect(imSends).toEqual([]);
  });

  it("without an online SSE client the original IM flow runs unchanged even after a review", async () => {
    // The review was sent by a client that then disconnects: nobody left to receive the card.
    const sse = await openClient("tab-a");
    await startTurn("tab-a");
    sse.close();
    await waitFor(() => (plugin.server!.hasClient("tab-a") ? undefined : true), "client gone");
    expect(plugin.server!.canApproveInSidebar("inst-1")).toBe(false);

    const response = await permissionRequest("abcde");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, pushed: ["wechat"], failed: [] });
    expect(pendingPermissions.size).toBe(1);
    expect(imSends).toHaveLength(1);
    expect(imSends[0].to).toBe("owner-1");
    expect(imSends[0].content).toContain(`Claude wants to run ${TOOL_NAME}`);
    expect(relays).toEqual([]);
  });
});

describe("permission relay — cards", () => {
  it("returns null (and relays nothing) when no SSE client is connected", async () => {
    // Migrated from the Bridge's `permission relay: WSServer.requestChannelPermission`
    // "returns null when no browser client is connected (terminal dialog takes over)".
    const verdict = await plugin.server!.requestPermission({
      requestId: "abcde", toolName: TOOL_NAME, description: DESCRIPTION, inputPreview: "ls", instanceId: "inst-1",
    });
    expect(verdict).toBeNull();
    expect(plugin.server!.canApproveInSidebar("inst-1")).toBe(false);
    expect(imSends).toEqual([]);
    expect(relays).toEqual([]);
  });

  it("returns null (no verdict) when the server stops while the card is pending", async () => {
    // Migrated from "returns null (no verdict) when the bridge stops while the card is pending".
    const sse = await openClient("tab-a");
    const seen = collect(sse);
    await startTurn("tab-a");

    const pending = plugin.server!.requestPermission({
      requestId: "abcde", toolName: TOOL_NAME, description: DESCRIPTION, inputPreview: "/p/a.txt", instanceId: "inst-1",
    });
    await waitFor(() => seen.find((m) => m.type === "approval_request"), "approval_request");
    await plugin.stop();
    sse.close();
    expect(await pending).toBeNull();
    expect(relays).toEqual([]);
    // afterEach stops the plugin again (idempotent).
    plugin = createDevTailorPlugin({ port: 0, dataDir });
    await plugin.start(mockHub());
    port = plugin.server!.listeningPort;
  });

  it("the 300s timeout (injected short) denies and relays nothing", async () => {
    await plugin.stop();
    dataDir = await mkdtemp(join(tmpdir(), "devtailor-approval-timeout-"));
    plugin = createDevTailorPlugin({ port: 0, dataDir, approvalTimeoutMs: 120 });
    await plugin.start(mockHub());
    port = plugin.server!.listeningPort;

    const sse = await openClient("tab-a");
    const seen = collect(sse);
    await startTurn("tab-a");

    const response = await permissionRequest("abcde");
    expect(await response.json()).toEqual({ success: true, pushed: ["devtailor"], failed: [] });
    // Timeout = no verdict: the terminal dialog stays in charge, nothing is relayed.
    expect(relays).toEqual([]);
    expect(imSends).toEqual([]);

    const resolved = await waitFor(
      () => seen.find((m) => m.type === "approval_resolved" && m.approvalId),
      "approval_resolved",
    );
    expect(resolved.decision).toBe("rejected");
    expect(resolved.reason).toBe("timeout");
  });

  it("/cancel cancels the turn's pending approval card", async () => {
    const sse = await openClient("tab-a");
    const seen = collect(sse);
    await startTurn("tab-a");

    const pendingResponse = permissionRequest("abcde");
    const card = await waitFor(() => seen.find((m) => m.type === "approval_request"), "approval_request");

    const cancel = await call("POST", "/cancel", { clientId: "tab-a" });
    expect(cancel.status).toBe(200);

    const resolved = await waitFor(
      () => seen.find((m) => m.type === "approval_resolved" && m.approvalId === card.approvalId),
      "approval_resolved cancelled",
    );
    expect(resolved.decision).toBe("cancelled");
    expect(resolved.reason).toBe("cancelled");

    // The relayed result is "cancelled", not a deny: nothing reaches the instance.
    expect(await (await pendingResponse).json()).toEqual({ success: true, pushed: ["devtailor"], failed: [] });
    await sleep(50);
    expect(relays).toEqual([]);

    // A late click on the cancelled card is refused (409), like the Bridge.
    const late = await call("POST", "/approval-decision", { approvalId: card.approvalId, decision: "approved" });
    expect(late.status).toBe(409);
    expect(late.json()).toEqual({ ok: false });
  });

  it("replying (even with final) does not cancel a pending card: there is no turn end any more", async () => {
    const sse = await openClient("tab-a");
    const seen = collect(sse);
    const turnId = await startTurn("tab-a");
    const pendingResponse = permissionRequest("abcde");
    const card = await waitFor(() => seen.find((m) => m.type === "approval_request"), "approval_request");

    expect(plugin.server!.reply(turnId, "done", true)).toBe(true);
    await sleep(80);
    expect(seen.filter((m) => m.type === "approval_resolved")).toEqual([]);
    expect((await call("POST", "/approval-decision", { approvalId: card.approvalId, decision: "approved" })).status).toBe(200);
    await pendingResponse;
    await waitFor(() => relays.find((r) => r.type === "permission_response"), "permission_response");
    expect(JSON.parse(relays[0].content!)).toEqual({ request_id: "abcde", behavior: "allow" });
  });

  it("with two clients only the initiating one gets approval_request, the other approval_pending", async () => {
    const a = await openClient("tab-a");
    const seenA = collect(a);
    const b = await openClient("tab-b");
    const seenB = collect(b);
    await startTurn("tab-a");

    const pendingResponse = permissionRequest("abcde");
    const card = await waitFor(() => seenA.find((m) => m.type === "approval_request"), "approval_request on tab-a");
    const pending = await waitFor(() => seenB.find((m) => m.type === "approval_pending"), "approval_pending on tab-b");

    // Contracts of the Bridge, unchanged.
    expect(pending).toEqual({
      type: "approval_pending", approvalId: card.approvalId, toolName: TOOL_NAME, targetClientId: "tab-a",
    });
    expect(seenB.filter((m) => m.type === "approval_request")).toEqual([]);

    await call("POST", "/approval-decision", { approvalId: card.approvalId, decision: "approved" });
    await pendingResponse;
    await waitFor(() => seenB.find((m) => m.type === "approval_resolved"), "approval_resolved on tab-b");
  });

  it("legacy project headers do not hide global pending/resolved card state", async () => {
    const a = await openClient("tab-a");
    const seenA = collect(a);
    // A tab of a different project, connected to the same server.
    const other = await openSse(port, "tab-other", { Origin: TEST_EXTENSION_ORIGIN });
    await other.next();
    streams.push(other);
    const seenOther = collect(other);
    await startTurn("tab-a");

    const pendingResponse = permissionRequest("abcde");
    const card = await waitFor(() => seenA.find((m) => m.type === "approval_request"), "approval_request");
    await call("POST", "/approval-decision", { approvalId: card.approvalId, decision: "approved" });
    await pendingResponse;
    await waitFor(() => seenOther.find((m) => m.type === "approval_pending"), "global approval_pending");
    await waitFor(() => seenOther.find((m) => m.type === "approval_resolved"), "global approval_resolved");
    expect(seenOther.some((m) => m.type === "approval_request")).toBe(false);
  });

  it("/activate re-sends the cards still awaiting an answer (Bridge resendPending)", async () => {
    const a = await openClient("tab-a");
    const seenA = collect(a);
    await startTurn("tab-a");
    const pendingResponse = permissionRequest("abcde");
    const card = await waitFor(() => seenA.find((m) => m.type === "approval_request"), "approval_request");

    // A second tab joins and is activated: it gets the pending card again.
    const b = await openClient("tab-b");
    const seenB = collect(b);
    expect((await call("POST", "/activate", { clientId: "tab-b" })).status).toBe(200);
    const resent = await waitFor(() => seenB.find((m) => m.type === "approval_request"), "resent approval_request");
    expect(resent.approvalId).toBe(card.approvalId);
    expect(resent.toolName).toBe(TOOL_NAME);

    await call("POST", "/approval-decision", { approvalId: card.approvalId, decision: "approved" });
    await pendingResponse;
  });

  it("no approval card is written to chat history / pushed to the Hub", async () => {
    const sse = await openClient("tab-a");
    const seen = collect(sse);
    await startTurn("tab-a");
    const pushedBefore = pushed.length;

    const pendingResponse = permissionRequest("abcde");
    const card = await waitFor(() => seen.find((m) => m.type === "approval_request"), "approval_request");
    await call("POST", "/approval-decision", { approvalId: card.approvalId, decision: "approved" });
    await pendingResponse;

    expect(pushed.slice(pushedBefore).filter((m) => (m.raw as Record<string, unknown>)?.kind !== "review")).toEqual([]);
    // No dashboard / homeland approval state either.
    expect(pendingPermissions.size).toBe(0);
  });

  it("the Hub log never contains tool_name / description / input_preview", async () => {
    const stderr: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as unknown as { write: (chunk: unknown) => boolean }).write = (chunk: unknown) => {
      stderr.push(String(chunk));
      return true;
    };
    const logBefore = await readFile(LOG_FILE, "utf8").catch(() => "");
    try {
      const sse = await openClient("tab-a");
      const seen = collect(sse);
      await startTurn("tab-a");
      stderr.length = 0; // only the permission relay of this test
      logs.length = 0;
      const pendingResponse = permissionRequest("abcde");
      const card = await waitFor(() => seen.find((m) => m.type === "approval_request"), "approval_request");
      await call("POST", "/approval-decision", { approvalId: card.approvalId, decision: "approved" });
      await pendingResponse;
    } finally {
      (process.stderr as unknown as { write: typeof originalWrite }).write = originalWrite;
    }
    await drainQueuedWrites();
    const logFile = await readFile(LOG_FILE, "utf8").catch(() => "");
    // Same lines on stderr and in hub.log: only what this relay appended counts.
    for (const text of [stderr.join("") + logs.join("\n"), logFile.slice(logBefore.length)]) {
      expect(text.length).toBeGreaterThan(0);
      expect(text.includes(`tool=${TOOL_NAME}`)).toBe(false);
      expect(text.includes(DESCRIPTION)).toBe(false);
      expect(text.includes(INPUT_PREVIEW)).toBe(false);
      expect(text.includes("npm run build")).toBe(false);
    }
    // Only ids, state and elapsed time are logged for a card.
    const logged = stderr.join("") + logs.join("\n");
    expect(logged.includes("abcde")).toBe(true);
    expect(logged.includes("[approval] approval_")).toBe(true);
  });
});

describe("card routes — Bridge status codes", () => {
  it("/approval-decision: 400 without a valid body, 409 for an unknown id", async () => {
    const noId = await call("POST", "/approval-decision", { decision: "approved" });
    expect(noId.status).toBe(400);
    expect(noId.json()).toEqual({ ok: false, error: "Missing approvalId or decision" });

    const badDecision = await call("POST", "/approval-decision", { approvalId: "approval_x", decision: "maybe" });
    expect(badDecision.status).toBe(400);

    const unknown = await call("POST", "/approval-decision", { approvalId: "approval_nope", decision: "approved" });
    expect(unknown.status).toBe(409);
    expect(unknown.json()).toEqual({ ok: false });
  });

  it("/question-answer: 400 without questionId, 409 for an unknown id, 200 for the first answer", async () => {
    expect((await call("POST", "/question-answer", { answers: {} })).status).toBe(400);
    expect((await call("POST", "/question-answer", { questionId: "question_nope", answers: {} })).status).toBe(409);

    const sse = await openClient("tab-a");
    const seen = collect(sse);
    await startTurn("tab-a");
    const pending = plugin.server!.requestQuestion({
      toolCallId: "tc-1",
      instanceId: "inst-1",
      questions: [{ question: "Which framework?", options: [{ label: "React" }, { label: "Vue" }] }],
    });
    const card = await waitFor(() => seen.find((m) => m.type === "question_request"), "question_request");
    const first = await call("POST", "/question-answer", {
      questionId: card.questionId, answers: { "Which framework?": "React" },
    });
    expect(first.status).toBe(200);
    expect(first.json()).toEqual({ ok: true });
    expect(await pending).toEqual({ "Which framework?": "React" });

    const second = await call("POST", "/question-answer", { questionId: card.questionId, answers: { "Which framework?": "Vue" } });
    expect(second.status).toBe(409);
    const resolved = await waitFor(() => seen.find((m) => m.type === "question_resolved"), "question_resolved");
    expect(resolved.answered).toBe(true);
  });
});
