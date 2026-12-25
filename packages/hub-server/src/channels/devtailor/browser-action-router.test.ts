/**
 * Browser Action Router — Unit Tests
 *
 * Tests the BrowserActionRouter in isolation using a mock sendToClient.
 *
 * Run: npx tsx --test test/browser-action-router.test.ts
 */

import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { BrowserActionRouter, LocalActionHandler } from './browser-action-router.js';
import { BrowserActionResult, BrowserActionEvent } from './browser-action-types.js';

function makeRouter(opts: {
  sendToClient?: (clientId: string, event: BrowserActionEvent) => boolean;
  timeoutMs?: number;
  localHandler?: LocalActionHandler;
  log?: (msg: string) => void;
} = {}) {
  const sendToClient = opts.sendToClient ?? (() => true);
  const router = new BrowserActionRouter(sendToClient, opts.timeoutMs ?? 15000, opts.log);
  if (opts.localHandler) router.setLocalHandler(opts.localHandler);
  return router;
}

describe('BrowserActionRouter', () => {
  // 1) No activeClientId → NO_ACTIVE_TAB
  it('run() returns NO_ACTIVE_TAB when there is no activeClientId', async () => {
    const router = makeRouter();
    const result = await router.run('take_visible_screenshot');
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, 'NO_ACTIVE_TAB');
  });

  // 2) sendToClient returns false → NO_ACTIVE_TAB
  it('run() returns NO_ACTIVE_TAB when sendToClient returns false', async () => {
    const router = makeRouter({ sendToClient: () => false });
    router.activate('client-1');
    const result = await router.run('take_visible_screenshot');
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, 'NO_ACTIVE_TAB');
  });

  // 3) Normal run + receiveResult closed loop
  it('run() resolves when receiveResult() is called with the matching requestId', async () => {
    let capturedEvent: BrowserActionEvent | undefined;
    const router = makeRouter({
      sendToClient: (_cid, event) => {
        capturedEvent = event;
        return true;
      },
    });
    router.activate('client-1');

    const promise = router.run('get_page_snapshot');

    // Simulate extension response
    assert.ok(capturedEvent, 'sendToClient should have been called');
    const fakeResult: BrowserActionResult = {
      requestId: capturedEvent.requestId,
      ok: true,
      result: { html: '<p>hello</p>' },
    };
    const received = router.receiveResult(fakeResult);
    assert.equal(received, true);

    const result = await promise;
    assert.equal(result.ok, true);
    assert.deepEqual(result.result, { html: '<p>hello</p>' });
  });

  // 4) receiveResult with non-existent requestId returns false and emits warn
  it('receiveResult() returns false for unknown requestId and logs a warning', () => {
    const warnings: string[] = [];
    const router = makeRouter({ log: m => warnings.push(m) });
    router.activate('client-1');

    try {
      const received = router.receiveResult({
        requestId: 'nonexistent-id',
        ok: true,
      });
      assert.equal(received, false);
      assert.equal(warnings.length, 1, 'should emit exactly one warning');
      assert.ok(warnings[0].includes('nonexistent-id'), 'warning should include the requestId');
      assert.ok(warnings[0].includes('unknown/late'), 'warning should mention unknown/late');
    } finally {
      // logger is injected; nothing to restore
    }
  });

  // 4b) receiveResult with expired (already-resolved) requestId also returns false + warn
  it('receiveResult() returns false for late/expired requestId and logs a warning', async () => {
    let capturedEvent: BrowserActionEvent | undefined;
    const warnings: string[] = [];
    const router = makeRouter({
      sendToClient: (_cid, event) => {
        capturedEvent = event;
        return true;
      },
      log: m => warnings.push(m),
    });
    router.activate('client-1');

    const promise = router.run('get_page_snapshot');
    assert.ok(capturedEvent);
    // First receive succeeds
    const received1 = router.receiveResult({ requestId: capturedEvent.requestId, ok: true, result: {} });
    assert.equal(received1, true);
    await promise;

    // Second receive for the same requestId is late
    try {
      const received2 = router.receiveResult({ requestId: capturedEvent.requestId, ok: true, result: {} });
      assert.equal(received2, false);
      assert.equal(warnings.length, 1);
      assert.ok(warnings[0].includes('late'), 'should flag as late');
    } finally {
      // logger is injected; nothing to restore
    }
  });

  // 5) stop() resolves pending promises with ACTION_FAILED
  it('stop() resolves all pending promises with ACTION_FAILED', async () => {
    let sendCount = 0;
    const router = makeRouter({
      sendToClient: () => {
        sendCount++;
        return true;
      },
      timeoutMs: 60000, // long timeout so it won't fire naturally
    });
    router.activate('client-1');

    const p1 = router.run('take_visible_screenshot');
    const p2 = router.run('reload_page');

    assert.equal(sendCount, 2);

    router.stop();

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok, false);
    assert.equal(r1.error?.code, 'ACTION_FAILED');
    assert.equal(r2.ok, false);
    assert.equal(r2.error?.code, 'ACTION_FAILED');
  });

  // 6) Local actions go through localHandler, no SSE sent
  it('local actions use localHandler and skip sendToClient', async () => {
    let sseSent = false;
    const localResults: string[] = [];
    const localHandler: LocalActionHandler = async (action, _params) => {
      localResults.push(action);
      return { requestId: '', ok: true, result: { local: true } };
    };
    const router = makeRouter({
      sendToClient: () => {
        sseSent = true;
        return true;
      },
      localHandler,
    });
    router.activate('client-1');

    const result = await router.run('get_element_targets', { sel: '#foo' });
    assert.equal(result.ok, true);
    assert.deepEqual(result.result, { local: true });
    assert.equal(sseSent, false, 'sendToClient should not be called for local actions');
    assert.deepEqual(localResults, ['get_element_targets']);
  });

  // 7) activate / deactivate state transitions
  it('activate sets activeClientId; deactivate clears it for the same client', async () => {
    const router = makeRouter();
    assert.equal(router.activeClientId, null);

    router.activate('client-A');
    assert.equal(router.activeClientId, 'client-A');

    // Deactivate a different client should be a no-op
    router.deactivate('client-B');
    assert.equal(router.activeClientId, 'client-A');

    // Deactivate the correct client
    router.deactivate('client-A');
    assert.equal(router.activeClientId, null);

    // Now run should fail with NO_ACTIVE_TAB
    const result = await router.run('take_visible_screenshot');
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, 'NO_ACTIVE_TAB');
  });

  // 8) Short timeout → ACTION_TIMEOUT
  it('run() resolves with ACTION_TIMEOUT when timeout expires', async () => {
    const router = makeRouter({
      sendToClient: () => true,
      timeoutMs: 50, // very short
    });
    router.activate('client-1');

    const result = await router.run('take_visible_screenshot');
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, 'ACTION_TIMEOUT');
  });

  // 9) Duplicate in-flight requestId → DUPLICATE_REQUEST_ID without clobbering original entry
  it('run() returns DUPLICATE_REQUEST_ID for in-flight duplicate requestId and preserves original pending request', async () => {
    const sentEvents: BrowserActionEvent[] = [];
    const router = makeRouter({
      sendToClient: (_cid, event) => {
        sentEvents.push(event);
        return true;
      },
      timeoutMs: 15000,
    });
    router.activate('client-1');

    const p1 = router.run('get_page_snapshot', {}, 'req-dup-1');
    const dupResult = await router.run('reload_page', {}, 'req-dup-1');

    assert.equal(dupResult.ok, false);
    assert.equal(dupResult.requestId, 'req-dup-1');
    assert.equal(dupResult.error?.code, 'DUPLICATE_REQUEST_ID');
    assert.equal(sentEvents.length, 1, 'duplicate requestId must not dispatch a second event');

    // Original in-flight request must still resolve normally when its response arrives
    const delivered = router.receiveResult({
      requestId: 'req-dup-1',
      ok: true,
      result: { preserved: true },
    });
    assert.equal(delivered, true);

    const r1 = await p1;
    assert.equal(r1.ok, true);
    assert.deepEqual(r1.result, { preserved: true });
  });

  // 10) Stale timeout callback must not delete a newer pending entry with the same requestId
  it('stale timeout callback does not delete a newer pending entry sharing the same requestId', async () => {
    const capturedCallbacks: Array<() => void> = [];
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;

    (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
      fn: (...args: unknown[]) => void,
    ) => {
      capturedCallbacks.push(() => fn());
      return capturedCallbacks.length as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    (globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = (() => {}) as typeof clearTimeout;

    try {
      const router = makeRouter({
        sendToClient: () => true,
        timeoutMs: 1000,
      });
      router.activate('client-1');

      // 1. Start and finish first request with requestId "req-reused"
      const p1 = router.run('get_page_snapshot', {}, 'req-reused');
      assert.equal(capturedCallbacks.length, 1);
      const staleTimeoutCb = capturedCallbacks[0]!;

      assert.equal(
        router.receiveResult({ requestId: 'req-reused', ok: true, result: { round: 1 } }),
        true,
      );
      const r1 = await p1;
      assert.equal(r1.ok, true);
      assert.deepEqual(r1.result, { round: 1 });

      // 2. Start a second request reusing the same requestId
      const p2 = router.run('get_page_snapshot', {}, 'req-reused');
      assert.equal(capturedCallbacks.length, 2);

      // 3. Simulate stale timer callback from request #1 firing late
      staleTimeoutCb();

      // 4. Request #2 must still be registered and resolve normally
      const delivered2 = router.receiveResult({
        requestId: 'req-reused',
        ok: true,
        result: { round: 2 },
      });
      assert.equal(delivered2, true);

      const r2 = await p2;
      assert.equal(r2.ok, true);
      assert.deepEqual(r2.result, { round: 2 });
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });
});
