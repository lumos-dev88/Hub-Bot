/** Plugin wiring with a mock HubAPI (no real Hub, no wechat, no ~/.forge-hub). */
import { describe, it } from "bun:test";
import assert from "node:assert";
import net from "node:net";
import { createDevTailorPlugin } from "./plugin.js";
import { ChannelStartSkipError } from "../../types.js";
import type { HubAPI, InboundMessage } from "../../types.js";
import { nextOfType, rawRequest, openSse, TEST_EXTENSION_ORIGIN } from "./test-helpers.js";

function mockHub() {
  const pushed: InboundMessage[] = [];
  const logs: string[] = [];
  let ready = 0;
  const hub = {
    pushMessage: (m: InboundMessage) => pushed.push(m),
    getState: () => null,
    setState: () => {},
    log: (m: string) => logs.push(m),
    logError: (m: string) => logs.push(`ERR ${m}`),
    reportReady: () => { ready++; },
    reportFailed: () => {},
  } as unknown as HubAPI;
  return { hub, pushed, logs, ready: () => ready };
}

describe("devtailor plugin", () => {
  it("pushes /review as an InboundMessage and replies through send()", async () => {
    const { hub, pushed, ready } = mockHub();
    const plugin = createDevTailorPlugin({ port: 0, resolveInstance: () => ({ instanceId: "inst-test" }) });
    await plugin.start(hub);
    assert.strictEqual(ready(), 1);
    const port = plugin.server!.listeningPort;
    try {
      const sse = await openSse(port, "tab_p");
      await sse.next();
      const res = await rawRequest(port, {
        method: "POST", path: "/review",
        headers: { Host: `127.0.0.1:${port}`, Origin: TEST_EXTENSION_ORIGIN },
        body: { type: "review", clientId: "tab_p", payload: { pageUrl: "http://x/", userIntent: "hi" } },
      });
      assert.strictEqual(res.status, 202);
      assert.strictEqual(pushed.length, 1);
      const m = pushed[0];
      assert.strictEqual(m.channel, "devtailor");
      assert.strictEqual(m.fromId, "devtailor-local");
      assert.deepStrictEqual(
        { kind: m.raw.kind, turn_id: m.raw.turn_id, page_url: m.raw.page_url, client_id: m.raw.client_id },
        { kind: "review", turn_id: res.json().turnId, page_url: "http://x/", client_id: "tab_p" },
      );
      // review-content meta keys ride along (screenshots / design spec wiring).
      assert.strictEqual(m.raw.has_images, "false");
      assert.strictEqual(m.raw.image_count, "0");
      assert.strictEqual(plugin.isNativeId!("tab_p"), true);

      const sent = await plugin.send({ to: "tab_p", content: "answer", type: "text" });
      assert.deepStrictEqual(sent, { success: true });
      assert.strictEqual((await nextOfType(sse, "stream", "done")).type, "stream");
      // No lifecycle: a second reply is another independent message, never an error.
      assert.deepStrictEqual(await plugin.send({ to: "tab_p", content: "more", type: "text" }), { success: true });
      assert.strictEqual((await nextOfType(sse, "stream", "done")).delta, "more");
      assert.strictEqual((await plugin.send({ to: "nobody", content: "x", type: "text" })).success, false);
      assert.strictEqual((await plugin.send({ to: "tab_p", content: "x", type: "file" })).success, false);
      sse.close();
    } finally {
      await plugin.stop();
    }
    assert.strictEqual(plugin.server, null);
  });

  it("skips (does not throw fatal, does not kill the holder) when the port is taken", async () => {
    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", r));
    const port = (blocker.address() as net.AddressInfo).port;
    try {
      const plugin = createDevTailorPlugin({ port });
      await assert.rejects(() => plugin.start(mockHub().hub), (e) => e instanceof ChannelStartSkipError);
    } finally {
      blocker.close();
    }
  });
});
