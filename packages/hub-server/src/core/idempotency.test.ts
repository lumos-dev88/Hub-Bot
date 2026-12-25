import { describe, expect, it } from "bun:test";
import {
  HttpIdempotencyCache,
  IDEMPOTENCY_KEY_HEADER,
  IDEMPOTENT_REPLAY_HEADER,
  buildIdempotencyCacheKey,
  validateIdempotencyKey,
} from "./idempotency.js";

describe("validateIdempotencyKey & buildIdempotencyCacheKey", () => {
  it("accepts valid 8..128 keys and rejects malformed or out-of-range keys", () => {
    expect(IDEMPOTENCY_KEY_HEADER).toBe("X-Idempotency-Key");
    expect(IDEMPOTENT_REPLAY_HEADER).toBe("X-Idempotent-Replay");

    expect(validateIdempotencyKey("12345678")).toBe("12345678");
    expect(validateIdempotencyKey("  ws_create:2026-12-25.v1  ")).toBe("ws_create:2026-12-25.v1");
    expect(validateIdempotencyKey("a".repeat(128))).toBe("a".repeat(128));

    expect(validateIdempotencyKey(null)).toBeNull();
    expect(validateIdempotencyKey(undefined)).toBeNull();
    expect(validateIdempotencyKey("")).toBeNull();
    expect(validateIdempotencyKey("short77")).toBeNull();
    expect(validateIdempotencyKey("a".repeat(129))).toBeNull();
    expect(validateIdempotencyKey("invalid space key")).toBeNull();
    expect(validateIdempotencyKey("bad/slash/key")).toBeNull();
    expect(validateIdempotencyKey("中文非法键名123")).toBeNull();

    expect(buildIdempotencyCacheKey("post", "/workspaces", "req-key-01")).toBe("POST:/workspaces:req-key-01");
  });
});

describe("HttpIdempotencyCache", () => {
  it("coalesces concurrent identical keys so fn() runs once and replays status, body & safe headers", async () => {
    const cache = new HttpIdempotencyCache();
    let invocations = 0;
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const key = buildIdempotencyCacheKey("POST", "/workspaces", "idem-concurrent-01");
    const run = () =>
      cache.execute(key, async () => {
        invocations += 1;
        await gate;
        return new Response(JSON.stringify({ ok: true, createdId: `ws-${invocations}` }), {
          status: 201,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "X-Custom-Echo": "kept",
            "X-Request-Id": "req-first-only",
            "Set-Cookie": "secret=never-replay",
          },
        });
      });

    const p1 = run();
    const p2 = run();
    expect(cache.inFlightCount).toBe(1);

    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(invocations).toBe(1);
    expect(cache.inFlightCount).toBe(0);
    expect(cache.size).toBe(1);

    expect(r1.status).toBe(201);
    expect(r1.headers.get(IDEMPOTENT_REPLAY_HEADER)).toBeNull();
    expect(await r1.json()).toEqual({ ok: true, createdId: "ws-1" });

    expect(r2.status).toBe(201);
    expect(r2.headers.get(IDEMPOTENT_REPLAY_HEADER)).toBe("true");
    expect(r2.headers.get("Content-Type")).toContain("application/json");
    expect(r2.headers.get("X-Custom-Echo")).toBe("kept");
    expect(r2.headers.get("X-Request-Id")).toBeNull();
    expect(r2.headers.get("Set-Cookie")).toBeNull();
    expect(await r2.json()).toEqual({ ok: true, createdId: "ws-1" });

    // Subsequent sequential call also hits completed cache without calling fn()
    const r3 = await run();
    expect(invocations).toBe(1);
    expect(r3.status).toBe(201);
    expect(r3.headers.get(IDEMPOTENT_REPLAY_HEADER)).toBe("true");
    expect(await r3.json()).toEqual({ ok: true, createdId: "ws-1" });
  });

  it("does not cache when first request throws, and wakes concurrent waiter to retry cleanly", async () => {
    const cache = new HttpIdempotencyCache();
    let attempt = 0;
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const key = buildIdempotencyCacheKey("POST", "/workspaces", "idem-error-retry-01");
    const fn = async () => {
      attempt += 1;
      if (attempt === 1) {
        await gate;
        throw new Error("transient boom");
      }
      return Response.json({ ok: true, attempt }, { status: 200 });
    };

    const p1 = cache.execute(key, fn);
    const p2 = cache.execute(key, fn);

    releaseFirst();

    await expect(p1).rejects.toThrow("transient boom");
    const r2 = await p2;

    expect(attempt).toBe(2);
    expect(cache.inFlightCount).toBe(0);
    expect(r2.status).toBe(200);
    expect(r2.headers.get(IDEMPOTENT_REPLAY_HEADER)).toBeNull();
    expect(await r2.json()).toEqual({ ok: true, attempt: 2 });

    // Successful retry result is now cached
    const r3 = await cache.execute(key, fn);
    expect(attempt).toBe(2);
    expect(r3.headers.get(IDEMPOTENT_REPLAY_HEADER)).toBe("true");
    expect(await r3.json()).toEqual({ ok: true, attempt: 2 });
  });

  it("skips caching oversized responses (> maxBodyBytes) and streaming responses without corrupting payload or hanging waiters", async () => {
    const cache = new HttpIdempotencyCache({ maxBodyBytes: 64 });
    let calls = 0;
    const largePayload = "X".repeat(200);
    const key = buildIdempotencyCacheKey("POST", "/upload", "idem-large-body-01");

    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const fn = async () => {
      calls += 1;
      if (calls === 1) await gate;
      return new Response(largePayload, {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      });
    };

    const p1 = cache.execute(key, fn);
    const p2 = cache.execute(key, fn);
    releaseFirst();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(calls).toBe(2);
    expect(cache.size).toBe(0);
    expect(cache.inFlightCount).toBe(0);
    expect(await r1.text()).toBe(largePayload);
    expect(await r2.text()).toBe(largePayload);
    expect(r2.headers.get(IDEMPOTENT_REPLAY_HEADER)).toBeNull();

    // SSE stream response is also never cached
    let sseCalls = 0;
    const sseKey = buildIdempotencyCacheKey("POST", "/bots/b1/chat/stream", "idem-sse-stream-01");
    const sseRes = await cache.execute(sseKey, async () => {
      sseCalls += 1;
      return new Response("data: hello\n\n", {
        status: 200,
        headers: { "Content-Type": "text/event-stream; charset=utf-8" },
      });
    });
    expect(sseCalls).toBe(1);
    expect(cache.size).toBe(0);
    expect(await sseRes.text()).toBe("data: hello\n\n");
  });

  it("expires entries after ttlMs using injected clock", async () => {
    let nowMs = 1_000_000;
    const cache = new HttpIdempotencyCache({ ttlMs: 5_000, now: () => nowMs });
    let count = 0;
    const key = buildIdempotencyCacheKey("POST", "/todos", "idem-ttl-expiry-01");

    const fn = async () => {
      count += 1;
      return Response.json({ count });
    };

    const r1 = await cache.execute(key, fn);
    expect(await r1.json()).toEqual({ count: 1 });

    nowMs += 4_999;
    const r2 = await cache.execute(key, fn);
    expect(r2.headers.get(IDEMPOTENT_REPLAY_HEADER)).toBe("true");
    expect(await r2.json()).toEqual({ count: 1 });

    nowMs += 1;
    const r3 = await cache.execute(key, fn);
    expect(r3.headers.get(IDEMPOTENT_REPLAY_HEADER)).toBeNull();
    expect(await r3.json()).toEqual({ count: 2 });
    expect(count).toBe(2);
  });

  it("evicts oldest completed entries beyond maxEntries without touching in-flight entries", async () => {
    const cache = new HttpIdempotencyCache({ maxEntries: 2 });
    const seen: Record<string, number> = {};

    const exec = (suffix: string) =>
      cache.execute(`POST:/items:${suffix}`, async () => {
        seen[suffix] = (seen[suffix] ?? 0) + 1;
        return Response.json({ suffix, n: seen[suffix] });
      });

    await exec("key-0001");
    await exec("key-0002");

    // Start an in-flight entry while adding a 3rd completed entry
    let releaseInFlight!: () => void;
    const inFlightGate = new Promise<void>((resolve) => {
      releaseInFlight = resolve;
    });
    const inFlightPromise = cache.execute("POST:/items:inflight-01", async () => {
      seen["inflight-01"] = (seen["inflight-01"] ?? 0) + 1;
      await inFlightGate;
      return Response.json({ suffix: "inflight-01", n: seen["inflight-01"] });
    });

    await exec("key-0003");
    expect(cache.size).toBe(2);
    expect(cache.inFlightCount).toBe(1);

    // key-0001 was oldest completed -> evicted; key-0002 and key-0003 remain cached
    const r2Again = await exec("key-0002");
    expect(r2Again.headers.get(IDEMPOTENT_REPLAY_HEADER)).toBe("true");

    const r1Recomputed = await exec("key-0001");
    expect(r1Recomputed.headers.get(IDEMPOTENT_REPLAY_HEADER)).toBeNull();
    expect(seen["key-0001"]).toBe(2);

    // In-flight entry was never evicted and resolves normally
    const waiter = cache.execute("POST:/items:inflight-01", async () => {
      seen["inflight-01"] = (seen["inflight-01"] ?? 0) + 1;
      return Response.json({ suffix: "inflight-01", n: seen["inflight-01"] });
    });
    releaseInFlight();
    const [inflightRes1, inflightRes2] = await Promise.all([inFlightPromise, waiter]);
    expect(seen["inflight-01"]).toBe(1);
    expect(inflightRes1.headers.get(IDEMPOTENT_REPLAY_HEADER)).toBeNull();
    expect(inflightRes2.headers.get(IDEMPOTENT_REPLAY_HEADER)).toBe("true");
    expect(cache.size).toBe(2);
  });
});
