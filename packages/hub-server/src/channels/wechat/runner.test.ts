import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BotStore } from "../../bots/store.js";
import { getUpdates } from "./ilink.js";
import { BotWechatRunner } from "./runner.js";
import { MSG_TYPE_USER, type GetUpdatesResp } from "./types.js";

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("waitFor timed out");
}

describe("BotWechatRunner & ilink AbortSignal hardening", () => {
  let tmpDir: string;
  let store: BotStore;
  let botId: string;
  const activeRunners: BotWechatRunner[] = [];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-wechat-runner-test-"));
    store = new BotStore(tmpDir);
    const bot = store.createBot({ name: "微信竞态测试", framework: "antigravity" });
    botId = bot.id;
    store.saveWechatAccount(botId, {
      token: "wx-token-test",
      baseUrl: "http://127.0.0.1:19999",
      accountId: "wx-acc-1",
      userId: "wx-user-1",
      savedAt: "2026-12-25T00:00:00.000Z",
    });
  });

  afterEach(() => {
    for (const runner of activeRunners.splice(0)) {
      runner.stop();
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("aborts in-flight ilink getUpdates HTTP long poll immediately when external AbortSignal aborts", async () => {
    let requestReceived = false;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        requestReceived = true;
        // Never respond — simulates a 35s long poll
        return new Promise<Response>(() => {});
      },
    });

    try {
      const ac = new AbortController();
      const startedAt = Date.now();
      const pollPromise = getUpdates(
        `http://127.0.0.1:${server.port}`,
        "wx-tok",
        "buf-0",
        ac.signal,
      );

      await waitFor(() => requestReceived);
      ac.abort();

      await expect(pollPromise).rejects.toThrow();
      const elapsed = Date.now() - startedAt;
      expect(elapsed).toBeLessThan(1_000);
    } finally {
      server.stop(true);
    }
  });

  it("prevents duplicate pollLoop on rapid stop/start and immediately aborts in-flight getUpdates & backoff sleep", async () => {
    let activePolls = 0;
    let maxConcurrentPolls = 0;
    const signals: AbortSignal[] = [];

    const mockGetUpdates = async (
      _baseUrl: string,
      _token: string,
      _syncBuf: string,
      signal?: AbortSignal,
    ): Promise<GetUpdatesResp> => {
      activePolls += 1;
      maxConcurrentPolls = Math.max(maxConcurrentPolls, activePolls);
      if (signal) signals.push(signal);

      try {
        return await new Promise<GetUpdatesResp>((_resolve, reject) => {
          if (signal?.aborted) {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
            return;
          }
          signal?.addEventListener(
            "abort",
            () => {
              const err = new Error("aborted");
              err.name = "AbortError";
              reject(err);
            },
            { once: true },
          );
        });
      } finally {
        activePolls -= 1;
      }
    };

    const runner = new BotWechatRunner(
      botId,
      store,
      async () => {},
      () => {},
      () => {},
      () => false,
      undefined,
      undefined,
      {
        getUpdatesFn: mockGetUpdates,
        backoffBaseMs: 5_000,
      },
    );
    activeRunners.push(runner);

    // Rapid start -> stop -> start -> stop -> start
    runner.start();
    await waitFor(() => signals.length === 1);
    const sig1 = signals[0]!;
    expect(sig1.aborted).toBe(false);

    runner.stop();
    expect(sig1.aborted).toBe(true);

    runner.start();
    await waitFor(() => signals.length === 2);
    const sig2 = signals[1]!;
    expect(sig2.aborted).toBe(false);

    // Rapid second restart without waiting for previous loop microtasks
    runner.stop();
    runner.start();
    await waitFor(() => signals.length === 3 && activePolls === 1);

    expect(sig2.aborted).toBe(true);
    expect(signals[2]!.aborted).toBe(false);
    expect(activePolls).toBe(1);
    expect(maxConcurrentPolls).toBe(1);
    expect(runner.status.connected).toBe(true);

    runner.stop();
    await waitFor(() => activePolls === 0);
    expect(signals[2]!.aborted).toBe(true);
    expect(runner.status.connected).toBe(false);
  });

  it("persists syncBuf only after the entire message batch completes, and does not advance on handler error or stop()", async () => {
    store.saveWechatSyncBuf(botId, "buf-initial");

    // 1. Verify syncBuf stays at buf-initial while handler is in-flight, and advances only after completion
    let releaseHandler!: () => void;
    let handlerEntered = false;
    let pollCalls = 0;

    const mockGetUpdatesSuccess = async (
      _baseUrl: string,
      _token: string,
      syncBuf: string,
      signal?: AbortSignal,
    ): Promise<GetUpdatesResp> => {
      pollCalls += 1;
      if (pollCalls === 1) {
        return {
          ret: 0,
          get_updates_buf: "buf-after-batch-1",
          msgs: [
            {
              message_id: "101",
              message_type: MSG_TYPE_USER,
              from_user_id: "wx-user-1",
              context_token: "ctx-1",
              item_list: [{ type: 1, text_item: { text: "hello batch 1" } }],
            },
          ],
        };
      }
      // Block subsequent poll until stopped
      return await new Promise<GetUpdatesResp>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    };

    const runner1 = new BotWechatRunner(
      botId,
      store,
      async () => {
        handlerEntered = true;
        await new Promise<void>((resolve) => {
          releaseHandler = resolve;
        });
      },
      () => {},
      () => {},
      () => false,
      undefined,
      undefined,
      { getUpdatesFn: mockGetUpdatesSuccess, backoffBaseMs: 10 },
    );
    activeRunners.push(runner1);

    runner1.start();
    await waitFor(() => handlerEntered);
    // Mid-batch: syncBuf must NOT have been advanced yet!
    expect(store.getWechatSyncBuf(botId)).toBe("buf-initial");

    releaseHandler();
    await waitFor(() => pollCalls >= 2);
    // Post-batch: syncBuf is now persisted
    expect(store.getWechatSyncBuf(botId)).toBe("buf-after-batch-1");
    runner1.stop();

    // 2. Verify syncBuf does NOT advance when onInboundMessage throws
    let errPollCalls = 0;
    const mockGetUpdatesErr = async (
      _baseUrl: string,
      _token: string,
      _syncBuf: string,
      signal?: AbortSignal,
    ): Promise<GetUpdatesResp> => {
      errPollCalls += 1;
      if (errPollCalls === 1) {
        return {
          ret: 0,
          get_updates_buf: "buf-should-not-commit-on-error",
          msgs: [
            {
              message_id: "202",
              message_type: MSG_TYPE_USER,
              from_user_id: "wx-user-1",
              context_token: "ctx-2",
              item_list: [{ type: 1, text_item: { text: "boom" } }],
            },
          ],
        };
      }
      return await new Promise<GetUpdatesResp>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    };

    const runner2 = new BotWechatRunner(
      botId,
      store,
      async () => {
        throw new Error("simulated processing crash");
      },
      () => {},
      () => {},
      () => false,
      undefined,
      undefined,
      { getUpdatesFn: mockGetUpdatesErr, backoffBaseMs: 10 },
    );
    activeRunners.push(runner2);

    runner2.start();
    await waitFor(() => errPollCalls >= 2);
    expect(store.getWechatSyncBuf(botId)).toBe("buf-after-batch-1");
    runner2.stop();

    // 3. Verify syncBuf does NOT advance when stop() aborts mid-batch
    let abortHandlerEntered = false;
    let releaseAbortHandler!: () => void;
    let abortPollCalls = 0;

    const mockGetUpdatesAbort = async (
      _baseUrl: string,
      _token: string,
      _syncBuf: string,
    ): Promise<GetUpdatesResp> => {
      abortPollCalls += 1;
      return {
        ret: 0,
        get_updates_buf: "buf-should-not-commit-on-stop",
        msgs: [
          {
            message_id: "303",
            message_type: MSG_TYPE_USER,
            from_user_id: "wx-user-1",
            context_token: "ctx-3",
            item_list: [{ type: 1, text_item: { text: "mid-stop" } }],
          },
        ],
      };
    };

    const runner3 = new BotWechatRunner(
      botId,
      store,
      async () => {
        abortHandlerEntered = true;
        await new Promise<void>((resolve) => {
          releaseAbortHandler = resolve;
        });
      },
      () => {},
      () => {},
      () => false,
      undefined,
      undefined,
      { getUpdatesFn: mockGetUpdatesAbort, backoffBaseMs: 10 },
    );
    activeRunners.push(runner3);

    runner3.start();
    await waitFor(() => abortHandlerEntered);
    runner3.stop();
    releaseAbortHandler();
    await new Promise((r) => setTimeout(r, 30));

    expect(abortPollCalls).toBe(1);
    expect(store.getWechatSyncBuf(botId)).toBe("buf-after-batch-1");
  });

  it("stop() aborts backoff sleep immediately after a poll error", async () => {
    let errorCalls = 0;
    const mockFailingGetUpdates = async (): Promise<GetUpdatesResp> => {
      errorCalls += 1;
      throw new Error("transient network error");
    };

    const runner = new BotWechatRunner(
      botId,
      store,
      async () => {},
      () => {},
      () => {},
      () => false,
      undefined,
      undefined,
      {
        getUpdatesFn: mockFailingGetUpdates,
        backoffBaseMs: 10_000,
      },
    );
    activeRunners.push(runner);

    const startedAt = Date.now();
    runner.start();
    await waitFor(() => errorCalls === 1 && runner.status.lastError !== undefined);

    runner.stop();
    await new Promise((r) => setTimeout(r, 30));
    expect(errorCalls).toBe(1);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(runner.status.connected).toBe(false);
  });
});
