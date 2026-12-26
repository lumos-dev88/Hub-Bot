import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BotRuntimeManager } from "../../bots/manager.js";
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

  it("commits syncBuf immediately upon manager enqueue so a mid-turn restart does NOT replay the WeChat message, and keeps polling mid-turn", async () => {
    store.saveWechatSyncBuf(botId, "buf-0");

    const receivedBufs: string[] = [];
    let allowSecondMessage = false;
    let resolvePendingPoll: () => void = () => {};

    const ilinkServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { get_updates_buf?: string };
        const buf = body.get_updates_buf ?? "";
        receivedBufs.push(buf);

        if (buf === "buf-0") {
          return Response.json({
            ret: 0,
            get_updates_buf: "buf-1",
            msgs: [
              {
                message_id: "wx-approve-1",
                message_type: MSG_TYPE_USER,
                from_user_id: "wx-user-1",
                context_token: "ctx-approve-1",
                item_list: [{ type: 1, text_item: { text: "可以的" } }],
              },
            ],
          });
        }

        if (buf === "buf-1") {
          if (!allowSecondMessage) {
            await new Promise<void>((resolve) => {
              resolvePendingPoll = resolve;
              req.signal.addEventListener("abort", () => resolve(), { once: true });
            });
            if (req.signal.aborted) {
              return new Response(null, { status: 499 });
            }
          }
          if (allowSecondMessage) {
            return Response.json({
              ret: 0,
              get_updates_buf: "buf-2",
              msgs: [
                {
                  message_id: "wx-followup-2",
                  message_type: MSG_TYPE_USER,
                  from_user_id: "wx-user-1",
                  context_token: "ctx-followup-2",
                  item_list: [{ type: 1, text_item: { text: "顺便看看端口" } }],
                },
              ],
            });
          }
        }

        await new Promise<void>((resolve) => {
          req.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return new Response(null, { status: 499 });
      },
    });

    const receivedPrompts: string[] = [];
    let releaseFirstTurn!: () => void;
    let firstTurnEntered = false;

    const makeManager = () =>
      new BotRuntimeManager({
        store: new BotStore(tmpDir),
        sendWechatText: async () => {},
        createAdapter: () => ({
          framework: "custom",
          start: async () => {},
          stop: async () => {},
          interrupt: async () => {},
          health: () => ({ ok: true, status: "running", sessionId: "sess-wx" }),
          sendPrompt: async (input) => {
            receivedPrompts.push(input.text);
            if (!firstTurnEntered) {
              firstTurnEntered = true;
              await new Promise<void>((resolve) => {
                releaseFirstTurn = resolve;
              });
            }
            return { finalText: "收到", sessionId: "sess-wx" };
          },
        }),
        log: () => {},
        logError: () => {},
      });

    // Update bot account to point to our real local mock iLink HTTP server
    store.saveWechatAccount(botId, {
      token: "wx-token-test",
      baseUrl: `http://127.0.0.1:${ilinkServer.port}`,
      accountId: "wx-acc-1",
      userId: "wx-user-1",
      savedAt: "2026-12-25T00:00:00.000Z",
    });

    const manager1 = makeManager();
    let manager2: BotRuntimeManager | null = null;
    try {
      await manager1.startBot(botId);

      // Wait for first message "可以的" to enter adapter.sendPrompt (still mid-turn!)
      await waitFor(() => firstTurnEntered);

      // Even while turn #1 is STILL running, syncBuf MUST already have advanced to buf-1!
      await waitFor(() => store.getWechatSyncBuf(botId) === "buf-1");
      expect(store.getWechatSyncBuf(botId)).toBe("buf-1");

      // And mid-turn polling must stay responsive: second message arrives & commits buf-2 while turn #1 is still blocked!
      allowSecondMessage = true;
      resolvePendingPoll();
      await waitFor(() => store.getWechatSyncBuf(botId) === "buf-2");
      expect(store.getWechatSyncBuf(botId)).toBe("buf-2");
      expect(store.getWechatSeenIds(botId)).toContain("wx-approve-1");
      expect(store.getWechatSeenIds(botId)).toContain("wx-followup-2");

      // Simulate Hub restart mid-turn (like restart_hub killing turn #1 before it finishes)
      await manager1.stopAll();
      releaseFirstTurn();

      // Boot fresh manager2 on the same tmpDir -> polls with buf-2, MUST NOT replay "可以的"
      manager2 = makeManager();
      await manager2.startBot(botId);
      await waitFor(() => receivedBufs.includes("buf-2"));
      await new Promise((r) => setTimeout(r, 80));

      const approveCount = receivedPrompts.filter((p) => p.includes("可以的")).length;
      expect(approveCount).toBe(1);
    } finally {
      await manager1.stopAll().catch(() => {});
      if (manager2) await manager2.stopAll().catch(() => {});
      ilinkServer.stop(true);
    }
  });

  it("persists processed WeChat message_ids across runner restarts to deduplicate stale-cursor replays while retrying failed items", async () => {
    store.saveWechatSyncBuf(botId, "buf-0");

    const delivered: string[] = [];
    let failSecond = true;

    const batchResp: GetUpdatesResp = {
      ret: 0,
      get_updates_buf: "buf-1",
      msgs: [
        {
          message_id: "persist-msg-1",
          message_type: MSG_TYPE_USER,
          from_user_id: "wx-user-1",
          context_token: "ctx-1",
          item_list: [{ type: 1, text_item: { text: "第一条已处理" } }],
        },
        {
          message_id: "persist-msg-2",
          message_type: MSG_TYPE_USER,
          from_user_id: "wx-user-1",
          context_token: "ctx-2",
          item_list: [{ type: 1, text_item: { text: "第二条首次失败" } }],
        },
      ],
    };

    // Runner 1: msg-1 succeeds, msg-2 throws -> syncBuf stays at buf-0, but msg-1 IS persisted in seen-ids.json
    let r1Polls = 0;
    const runner1 = new BotWechatRunner(
      botId,
      store,
      async (_sender, text) => {
        if (text.includes("第二条") && failSecond) {
          throw new Error("transient failure on msg 2");
        }
        delivered.push(text);
      },
      () => {},
      () => {},
      () => false,
      undefined,
      undefined,
      {
        backoffBaseMs: 10,
        getUpdatesFn: async (_b, _t, _s, signal) => {
          r1Polls += 1;
          if (r1Polls === 1) return batchResp;
          return await new Promise<GetUpdatesResp>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        },
      },
    );
    activeRunners.push(runner1);

    runner1.start();
    await waitFor(() => r1Polls >= 2);
    runner1.stop();

    expect(delivered).toEqual(["第一条已处理"]);
    // syncBuf did NOT advance because msg-2 failed
    expect(store.getWechatSyncBuf(botId)).toBe("buf-0");

    // Simulate full process restart: brand new BotWechatRunner instance on the same store!
    // iLink replays the exact same stale batch [msg-1, msg-2]
    failSecond = false;
    let r2Polls = 0;
    const runner2 = new BotWechatRunner(
      botId,
      store,
      async (_sender, text) => {
        delivered.push(text);
      },
      () => {},
      () => {},
      () => false,
      undefined,
      undefined,
      {
        backoffBaseMs: 10,
        getUpdatesFn: async (_b, _t, _s, signal) => {
          r2Polls += 1;
          if (r2Polls === 1) return batchResp;
          return await new Promise<GetUpdatesResp>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        },
      },
    );
    activeRunners.push(runner2);

    runner2.start();
    await waitFor(() => store.getWechatSyncBuf(botId) === "buf-1");
    runner2.stop();

    // msg-1 MUST NOT be replayed across restart; msg-2 MUST be delivered on retry!
    expect(delivered).toEqual(["第一条已处理", "第二条首次失败"]);
  });
});
