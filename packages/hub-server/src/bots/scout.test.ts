import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AppError } from "../core/http.js";
import { ScoutConfigStore, type ScoutProviderConfig } from "./scout-config.js";
import {
  ScoutBatchTracker,
  ScoutGateRegistry,
  ScoutLeasePool,
  ScoutQueueAbortedError,
  ScoutSemaphore,
  type ScoutBatchSnapshot,
} from "./scout-pool.js";
import {
  SCOUT_OPENAI_TOOLS,
  ScoutRunner,
  buildPromptCachedPayload,
  extractUsageStats,
  probeProvider,
  resolveScoutPath,
  type ScoutFetchLike,
} from "./scout-runner.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("ScoutConfigStore — 0600 persistence, API key redaction/preservation & localOnly policy", () => {
  it("persists config with 0600 mode, redacts apiKey, preserves key on omitted/placeholder saves, and enforces localOnly", () => {
    const hubDir = makeTempDir("hub-scout-cfg-");
    const store = new ScoutConfigStore(hubDir);

    expect(store.isConfigured()).toBe(false);
    expect(() => store.resolveTarget({ workspaceId: "ws-default" })).toThrow(AppError);

    const saved = store.saveConfig({
      enabled: true,
      defaultProvider: "home",
      allowRemoteWorkspaceIds: ["ws-open"],
      providers: [
        {
          name: "home",
          baseUrl: "http://127.0.0.1:8080/v1/",
          apiKey: "sk-local-secret-99999",
          defaultModel: "deepseek-flash",
          models: [{ id: "deepseek-flash", sessionWarnTokens: 100_000, sessionMaxTokens: 200_000 }],
          maxConcurrency: 4,
          localOnly: true,
          laneHeader: "X-Scout-Lane",
        },
        {
          name: "cloud",
          baseUrl: "https://api.example.com/v1",
          apiKey: "sk-remote-secret-88888",
          defaultModel: "cloud-fast",
          models: [{ id: "cloud-fast" }],
          localOnly: false,
          promptCache: "anthropic",
        },
      ],
    });

    expect(saved.providers[0]!.baseUrl).toBe("http://127.0.0.1:8080/v1");
    expect(fs.statSync(store.configFile).mode & 0o777).toBe(0o600);
    expect(store.isConfigured()).toBe(true);

    // Redacted config NEVER leaks plaintext apiKey
    const redacted = store.getRedactedConfig();
    const redactedJson = JSON.stringify(redacted);
    expect(redactedJson).not.toContain("sk-local-secret-99999");
    expect(redactedJson).not.toContain("sk-remote-secret-88888");
    expect(redacted.providers[0]!.apiKeyConfigured).toBe(true);
    expect(redacted.providers[0]!.apiKeyPreview).toBe("sk-l***");

    // Re-saving with omitted apiKey and "***" placeholder MUST preserve existing keys
    store.saveConfig({
      enabled: true,
      providers: [
        {
          name: "home",
          baseUrl: "http://127.0.0.1:8080/v1",
          // apiKey omitted
          defaultModel: "deepseek-flash",
          models: [{ id: "deepseek-flash" }],
          localOnly: true,
        },
        {
          name: "cloud",
          baseUrl: "https://api.example.com/v1",
          apiKey: "***",
          defaultModel: "cloud-fast",
          models: [{ id: "cloud-fast" }],
          localOnly: false,
        },
      ],
    });
    const reloaded = store.getConfig();
    expect(reloaded.providers[0]!.apiKey).toBe("sk-local-secret-99999");
    expect(reloaded.providers[1]!.apiKey).toBe("sk-remote-secret-88888");

    // localOnly enforcement: ws-default allowed on home, forbidden (403) on cloud; ws-open allowed on cloud
    const localTarget = store.resolveTarget({ workspaceId: "ws-default" });
    expect(localTarget.provider.name).toBe("home");

    let remoteErr: unknown;
    try {
      store.resolveTarget({ provider: "cloud", workspaceId: "ws-default" });
    } catch (err) {
      remoteErr = err;
    }
    expect(remoteErr).toBeInstanceOf(AppError);
    expect((remoteErr as AppError).status).toBe(403);
    expect((remoteErr as AppError).code).toBe("FORBIDDEN");

    const allowedRemote = store.resolveTarget({ provider: "cloud", workspaceId: "ws-open" });
    expect(allowedRemote.provider.name).toBe("cloud");

    // Omitting localOnly on a public URL MUST fail-closed (default false -> 403 for ws-default)
    store.saveConfig({
      enabled: true,
      providers: [
        {
          name: "implicit-public",
          baseUrl: "https://api.public-llm.example/v1",
          defaultModel: "m1",
          models: [{ id: "m1" }],
        } as unknown as ScoutProviderConfig,
      ],
    });
    expect(store.getConfig().providers[0]!.localOnly).toBe(false);
    expect(() => store.resolveTarget({ provider: "implicit-public", workspaceId: "ws-default" })).toThrow(AppError);

    // Invalid warn >= max rejected
    expect(() =>
      store.saveConfig({
        enabled: true,
        providers: [
          {
            name: "bad",
            baseUrl: "http://127.0.0.1:1234/v1",
            defaultModel: "m1",
            models: [{ id: "m1", sessionWarnTokens: 300_000, sessionMaxTokens: 200_000 }],
            localOnly: true,
          },
        ],
      }),
    ).toThrow(AppError);
  });
});

describe("ScoutSemaphore & ScoutGateRegistry — Provider-before-Global, AbortSignal & reconfiguration", () => {
  it("acquires ProviderGate before GlobalGate so slow providers never starve global slots, and supports AbortSignal cancellation", async () => {
    const registry = new ScoutGateRegistry(2, { slow: 1 });

    let releaseSlow1!: () => void;
    const slow1Started = new Promise<void>((resolve) => {
      void registry.run("slow", async () => {
        resolve();
        await new Promise<void>((r) => {
          releaseSlow1 = r;
        });
      });
    });
    await slow1Started;

    // Queue a second task on `slow` (max=1): it blocks on ProviderGate, NOT holding the 2nd Global slot!
    let slow2Finished = false;
    const slow2Promise = registry.run("slow", async () => {
      slow2Finished = true;
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(registry.stats().providers.slow).toEqual({ max: 1, running: 1, queued: 1, free: 0 });
    expect(registry.stats().global).toEqual({ max: 2, running: 1, queued: 0, free: 1 });

    // Fast provider immediately acquires the free 2nd global slot without being starved by slow2!
    const fastVal = await registry.run("fast", async () => "fast-ok");
    expect(fastVal).toBe("fast-ok");
    expect(slow2Finished).toBe(false);

    // Queue a 3rd task on `slow` with AbortSignal and abort while queued
    const ac = new AbortController();
    const slow3Promise = registry.run("slow", async () => "never", ac.signal);
    await new Promise((r) => setTimeout(r, 5));
    expect(registry.stats().providers.slow!.queued).toBe(2);
    ac.abort();

    let abortErr: unknown;
    try {
      await slow3Promise;
    } catch (err) {
      abortErr = err;
    }
    expect(abortErr).toBeInstanceOf(ScoutQueueAbortedError);
    expect(registry.stats().providers.slow!.queued).toBe(1);

    // Release slow1 -> slow2 runs and completes cleanly
    releaseSlow1();
    await slow2Promise;
    expect(slow2Finished).toBe(true);
    expect(registry.stats().global).toEqual({ max: 2, running: 0, queued: 0, free: 2 });

    // Direct ScoutSemaphore reconfiguration drains waiters when max increases
    const sem = new ScoutSemaphore(1);
    const relA = await sem.acquire();
    let acquiredB = false;
    const pB = sem.acquire().then((rel) => {
      acquiredB = true;
      rel();
    });
    expect(acquiredB).toBe(false);
    sem.setMax(2);
    await pB;
    expect(acquiredB).toBe(true);
    relA();
  });
});

describe("ScoutLeasePool — ownership, Idle TTL, LRU eviction without interrupting busy, LEASE_EVICTED & cleanup", () => {
  it("enforces owner/workspace isolation, LRU evicts held_idle only, tracks LEASE_EVICTED, and sweeps Idle TTL", () => {
    const workDir = makeTempDir("hub-scout-lease-work-");
    let nowMs = 1_000_000;
    const pool = new ScoutLeasePool({
      maxSessions: 2,
      defaultIdleTtlMs: 60_000,
      sweeperIntervalMs: 0, // deterministic manual sweep
      now: () => nowMs,
    });

    try {
      const l1 = pool.createLease({
        ownerBotId: "bot-1",
        workspaceId: "ws-a",
        workingDir: workDir,
        provider: "home",
        model: "m1",
        warnTokens: 100,
        maxTokens: 200,
      });
      const l2 = pool.createLease({
        ownerBotId: "bot-1",
        workspaceId: "ws-a",
        workingDir: workDir,
        provider: "home",
        model: "m1",
        warnTokens: 100,
        maxTokens: 200,
      });
      expect(l1.laneId).toBe("lane-1");
      expect(l2.laneId).toBe("lane-2");

      // All 2 slots are busy -> creating l3 MUST NOT interrupt busy leases (throws 409 CONFLICT)
      expect(() =>
        pool.createLease({
          ownerBotId: "bot-1",
          workspaceId: "ws-a",
          workingDir: workDir,
          provider: "home",
          model: "m1",
          warnTokens: 100,
          maxTokens: 200,
        }),
      ).toThrow(AppError);

      // Mark l1 idle at t=1_001_000, keep l2 busy
      nowMs = 1_001_000;
      pool.markIdle(l1.leaseId, { lastPrompt: 50, incrementTaskCount: true });

      // Non-owner Bot cannot acquire l1 -> 403 FORBIDDEN
      let ownerErr: unknown;
      try {
        pool.acquireExistingLease({
          leaseId: l1.leaseId,
          callerBotId: "bot-2",
          workspaceId: "ws-a",
          workingDir: workDir,
          provider: "home",
          model: "m1",
        });
      } catch (err) {
        ownerErr = err;
      }
      expect((ownerErr as AppError).status).toBe(403);

      // Creating l3 now LRU-evicts held_idle l1 (never touches busy l2) and reuses lane-1!
      nowMs = 1_002_000;
      const l3 = pool.createLease({
        ownerBotId: "bot-2",
        workspaceId: "ws-a",
        workingDir: workDir,
        provider: "home",
        model: "m1",
        warnTokens: 100,
        maxTokens: 200,
      });
      expect(l3.laneId).toBe("lane-1");

      // Re-acquiring evicted l1 MUST throw 409 LEASE_EVICTED (never silently cold-start)
      let evictedErr: unknown;
      try {
        pool.acquireExistingLease({
          leaseId: l1.leaseId,
          callerBotId: "bot-1",
          workspaceId: "ws-a",
          workingDir: workDir,
          provider: "home",
          model: "m1",
        });
      } catch (err) {
        evictedErr = err;
      }
      expect(evictedErr).toBeInstanceOf(AppError);
      expect((evictedErr as AppError).status).toBe(409);
      expect((evictedErr as AppError).code).toBe("LEASE_EVICTED");

      // Over-budget lease evicted on acquire
      pool.markIdle(l2.leaseId, { lastPrompt: 200 });
      let overErr: unknown;
      try {
        pool.acquireExistingLease({
          leaseId: l2.leaseId,
          callerBotId: "bot-1",
          workspaceId: "ws-a",
          workingDir: workDir,
          provider: "home",
          model: "m1",
        });
      } catch (err) {
        overErr = err;
      }
      expect((overErr as AppError).code).toBe("LEASE_EVICTED");
      expect(pool.getEvictionInfo(l2.leaseId)?.reason).toBe("over_budget");

      // Idle TTL sweep evicts l3 after 60s idle
      pool.markIdle(l3.leaseId, { lastPrompt: 30 });
      nowMs += 61_000;
      expect(pool.sweepExpired()).toBe(1);
      expect(pool.getEvictionInfo(l3.leaseId)?.reason).toBe("ttl");

      // releaseByBot & releaseByWorkspace
      const l4 = pool.createLease({
        ownerBotId: "bot-stop",
        workspaceId: "ws-del",
        workingDir: workDir,
        provider: "home",
        model: "m1",
        warnTokens: 100,
        maxTokens: 200,
      });
      expect(pool.releaseByBot("bot-stop")).toBe(1);
      expect(pool.getEvictionInfo(l4.leaseId)?.reason).toBe("bot_stopped");
    } finally {
      pool.stop();
    }
  });
});

describe("ScoutBatchTracker — waitMs fast path, detached coalescing & cancel wake suppression", () => {
  it("handles sync waitMs fast path, detached 300ms per-Bot coalescing, and cancel suppression", async () => {
    const callbacks: Array<{ botId: string; batchIds: string[] }> = [];
    const tracker = new ScoutBatchTracker({
      coalesceWindowMs: 40,
      onBatchesReady: (botId, batches: ScoutBatchSnapshot[]) => {
        callbacks.push({ botId, batchIds: batches.map((b) => b.batchId) });
      },
    });

    try {
      // 1. Fast path: settles within waitMs -> delivered synchronously, NO duplicate background wake
      const fast = tracker.createBatch({ ownerBotId: "bot-1", workspaceId: "ws-a", total: 1 });
      setTimeout(() => {
        tracker.recordItemResult(fast.batchId, 0, { status: "ok", summary: "fast-done" });
      }, 10);
      const fastSnap = await tracker.waitBatch(fast.batchId, 500);
      expect(fastSnap.status).toBe("completed");
      expect(fastSnap.detached).toBe(false);
      expect(fastSnap.delivered).toBe(true);

      // 2. Two detached batches finishing close together coalesce into ONE callback!
      const b1 = tracker.createBatch({ ownerBotId: "bot-1", workspaceId: "ws-a", total: 1 });
      const b2 = tracker.createBatch({ ownerBotId: "bot-1", workspaceId: "ws-a", total: 1 });
      const snap1 = await tracker.waitBatch(b1.batchId, 0);
      const snap2 = await tracker.waitBatch(b2.batchId, 0);
      expect(snap1.detached).toBe(true);
      expect(snap2.detached).toBe(true);

      tracker.recordItemResult(b1.batchId, 0, { status: "ok", summary: "r1" });
      tracker.recordItemResult(b2.batchId, 0, { status: "ok", summary: "r2" });

      await new Promise((r) => setTimeout(r, 80));
      expect(callbacks).toHaveLength(1);
      expect(callbacks[0]!.botId).toBe("bot-1");
      expect(callbacks[0]!.batchIds.sort()).toEqual([b1.batchId, b2.batchId].sort());

      // 3. Cancelled detached batch aborts controller and suppresses callback
      const b3 = tracker.createBatch({ ownerBotId: "bot-2", workspaceId: "ws-a", total: 2 });
      await tracker.waitBatch(b3.batchId, 0);
      tracker.cancelBatch(b3.batchId, "bot-2", "ws-a");
      expect(b3.controller.signal.aborted).toBe(true);
      tracker.recordItemResult(b3.batchId, 0, { status: "ok", summary: "late" });
      tracker.recordItemResult(b3.batchId, 1, { status: "ok", summary: "late" });

      await new Promise((r) => setTimeout(r, 80));
      expect(callbacks.some((c) => c.botId === "bot-2")).toBe(false);
      expect(tracker.getBatch(b3.batchId, "bot-2", "ws-a").status).toBe("cancelled");

      // 4. cancelByWorkspace suppresses a completed batch still inside the 300ms coalesce window
      const b4 = tracker.createBatch({ ownerBotId: "bot-3", workspaceId: "ws-del", total: 1 });
      await tracker.waitBatch(b4.batchId, 0);
      tracker.recordItemResult(b4.batchId, 0, { status: "ok", summary: "coalescing" });
      tracker.cancelByWorkspace("ws-del");
      await new Promise((r) => setTimeout(r, 80));
      expect(callbacks.some((c) => c.botId === "bot-3")).toBe(false);
    } finally {
      tracker.stop();
    }
  });
});

describe("ScoutRunner & Sandbox — realpath symlink defense, 4 read tools, promptCache, reasoning_content, retry & repeat hard-stop", () => {
  it("blocks symlink escapes and forbiddenRoots (<HUB_DIR>) in resolveScoutPath", () => {
    const repoDir = makeTempDir("hub-scout-repo-");
    const outsideDir = makeTempDir("hub-scout-outside-");
    const hubDir = makeTempDir("hub-scout-hubdir-");

    fs.writeFileSync(path.join(repoDir, "ok.ts"), "export const ok = 1;\n");
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "top-secret");
    fs.writeFileSync(path.join(hubDir, "api-token"), "hub-secret");

    // Plant real symlinks inside repoDir pointing outside and to hubDir
    fs.symlinkSync(path.join(outsideDir, "secret.txt"), path.join(repoDir, "link-outside.txt"));
    fs.symlinkSync(path.join(hubDir, "api-token"), path.join(repoDir, "link-hub-token"));

    expect(resolveScoutPath([repoDir], "ok.ts", [hubDir])).toBe(fs.realpathSync(path.join(repoDir, "ok.ts")));
    // Absolute un-realpathed path inside allowedRoots (e.g. macOS /var/folders -> /private/var/folders) MUST succeed
    expect(resolveScoutPath([repoDir], path.join(repoDir, "ok.ts"), [hubDir])).toBe(
      fs.realpathSync(path.join(repoDir, "ok.ts")),
    );

    // `..` traversal blocked
    expect(() => resolveScoutPath([repoDir], "../outside.txt", [hubDir])).toThrow(AppError);
    // Symlink escape blocked
    expect(() => resolveScoutPath([repoDir], "link-outside.txt", [hubDir])).toThrow(AppError);
    // Forbidden hubDir blocked directly and via symlink
    expect(() => resolveScoutPath([repoDir, hubDir], path.join(hubDir, "api-token"), [hubDir])).toThrow(AppError);
    expect(() => resolveScoutPath([repoDir], "link-hub-token", [hubDir])).toThrow(AppError);
  });

  it("executes all 4 read tools (with rg & pure-JS fallback), preserves reasoning_content, injects 4 Anthropic cache breakpoints, extracts 6 cached aliases, retries 5xx, and hard-stops repeats", async () => {
    const repoDir = makeTempDir("hub-scout-run-");
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, "src", "auth.ts"),
      "line1\nexport function verifyToken(tok: string) {\n  return tok.startsWith('ok');\n}\n",
    );
    fs.writeFileSync(path.join(repoDir, "node_modules", "pkg", "ignored.ts"), "verifyToken ignored\n");

    const provider: ScoutProviderConfig = {
      name: "home",
      baseUrl: "http://127.0.0.1:9999/v1",
      apiKey: "sk-test-secret-key",
      defaultModel: "deepseek-v4",
      models: [{ id: "deepseek-v4" }],
      localOnly: true,
      promptCache: "anthropic",
      laneHeader: "X-Lane-Id",
    };

    // Verify 6 cached token aliases
    expect(extractUsageStats({ prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 40 } }).cachedTokens).toBe(40);
    expect(extractUsageStats({ input_tokens: 100, cache_read_input_tokens: 41 }).cachedTokens).toBe(41);
    expect(extractUsageStats({ prompt_tokens: 100, cached_tokens: 42 }).cachedTokens).toBe(42);
    expect(extractUsageStats({ prompt_tokens: 100, prompt_cache_hit_tokens: 43 }).cachedTokens).toBe(43);
    expect(extractUsageStats({ input_tokens: 100, input_tokens_details: { cached_tokens: 44 } }).cachedTokens).toBe(44);
    expect(extractUsageStats({ prompt_tokens: 100, prompt_tokens_details: { cache_read_tokens: 45 } }).cachedTokens).toBe(45);

    // Verify Anthropic 4-breakpoint copy injection never mutates original messages
    const origMsgs = [
      { role: "system" as const, content: "sys" },
      { role: "user" as const, content: "u1" },
      { role: "assistant" as const, content: "a1" },
      { role: "user" as const, content: "u2" },
    ];
    const cachedCopy = buildPromptCachedPayload(origMsgs, SCOUT_OPENAI_TOOLS, "anthropic");
    expect(typeof origMsgs[0]!.content).toBe("string"); // unmutated!
    const cacheMarks = JSON.stringify(cachedCopy).match(/"cache_control":\{"type":"ephemeral"\}/g) ?? [];
    expect(cacheMarks.length).toBe(4);

    // Full multi-turn tool loop with: retry on 503 -> parallel 4 read tools -> reasoning_content preserved -> finish
    let callIdx = 0;
    const capturedBodies: Array<Record<string, unknown>> = [];
    const capturedHeaders: Array<Record<string, string>> = [];

    const mockFetch: ScoutFetchLike = async (_url, init) => {
      callIdx++;
      capturedHeaders.push((init?.headers ?? {}) as Record<string, string>);
      capturedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);

      // Attempt 1 fails with transient 503 -> runner retries automatically
      if (callIdx === 1) {
        return new Response("upstream overloaded", { status: 503 });
      }
      // Attempt 2 (turn 1) calls list_tree, find_files, grep_code, read_slice in parallel with reasoning_content
      if (callIdx === 2) {
        return Response.json({
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                reasoning_content: "先并行定位 auth.ts 和 verifyToken",
                tool_calls: [
                  { id: "c1", type: "function", function: { name: "list_tree", arguments: "{}" } },
                  { id: "c2", type: "function", function: { name: "find_files", arguments: JSON.stringify({ pattern: "*.ts" }) } },
                  { id: "c3", type: "function", function: { name: "grep_code", arguments: JSON.stringify({ pattern: "verifyToken" }) } },
                  { id: "c4", type: "function", function: { name: "read_slice", arguments: JSON.stringify({ path: "src/auth.ts", start_line: 1, end_line: 4 }) } },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 500, completion_tokens: 80, prompt_cache_hit_tokens: 200 },
        });
      }
      // Attempt 3 (turn 2) calls finish
      return Response.json({
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "c5",
                  type: "function",
                  function: {
                    name: "finish",
                    arguments: JSON.stringify({ summary: "定位到 verifyToken 位于 src/auth.ts:L2" }),
                  },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 900, completion_tokens: 40, prompt_cache_hit_tokens: 450 },
      });
    };

    // Test with pure-JS grep fallback enabled as well
    const runner = new ScoutRunner({ fetchImpl: mockFetch, retryBaseDelayMs: 5, disableRg: true });
    const result = await runner.runTask({
      prompt: "找到 verifyToken 定义",
      provider,
      modelId: "deepseek-v4",
      laneId: "lane-3",
      allowedRoots: [repoDir],
    });

    expect(result.stoppedReason).toBe("finish");
    expect(result.summary).toContain("src/auth.ts:L2");
    expect(result.steps).toBe(2);
    expect(result.promptTokens).toBe(900);
    expect(result.cachedTokens).toBe(450);

    // Check lane propagation (`user` + custom `X-Lane-Id` header)
    expect(capturedHeaders[1]?.["X-Lane-Id"]).toBe("lane-3");
    expect(capturedBodies[1]?.user).toBe("lane-3");

    // Check turn 2 request preserved `reasoning_content` AND included real L<n>: tool outputs (ignoring node_modules)
    const turn2Msgs = capturedBodies[2]!.messages as Array<Record<string, unknown>>;
    const assistantInTurn2 = turn2Msgs.find((m) => m.role === "assistant");
    expect(assistantInTurn2?.reasoning_content).toBe("先并行定位 auth.ts 和 verifyToken");
    const toolOutputs = turn2Msgs
      .filter((m) => m.role === "tool")
      .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
    expect(toolOutputs.some((t) => t.includes("src/auth.ts:L2: export function verifyToken"))).toBe(true);
    expect(toolOutputs.some((t) => t.includes("L2: export function verifyToken"))).toBe(true);
    expect(toolOutputs.every((t) => !t.includes("ignored.ts"))).toBe(true);

    // Also test rg primary path directly via a quick 1-turn run
    let rgStep = 0;
    const rgRunner = new ScoutRunner({
      retryBaseDelayMs: 5,
      disableRg: false,
      fetchImpl: async () => {
        rgStep++;
        if (rgStep === 1) {
          return Response.json({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    { id: "rg1", type: "function", function: { name: "grep_code", arguments: JSON.stringify({ pattern: "verifyToken" }) } },
                  ],
                },
              },
            ],
          });
        }
        return Response.json({
          choices: [{ message: { role: "assistant", content: "ok" } }],
        });
      },
    });
    const rgRes = await rgRunner.runTask({
      prompt: "rg test",
      provider: { ...provider, promptCache: "none" },
      modelId: "deepseek-v4",
      laneId: "lane-1",
      allowedRoots: [repoDir],
    });
    expect(rgRes.messages.some((m) => m.role === "tool" && (m.content ?? "").includes("L2:"))).toBe(true);

    // Consecutive repeat detection: 3rd reminder + maxRepeat=4 hard stop
    let repCalls = 0;
    const repRunner = new ScoutRunner({
      retryBaseDelayMs: 5,
      fetchImpl: async () => {
        repCalls++;
        return Response.json({
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  { id: `r-${repCalls}`, type: "function", function: { name: "list_tree", arguments: "{}" } },
                ],
              },
            },
          ],
        });
      },
    });
    const repRes = await repRunner.runTask({
      prompt: "loop forever",
      provider: { ...provider, promptCache: "none" },
      modelId: "deepseek-v4",
      laneId: "lane-2",
      allowedRoots: [repoDir],
      maxRepeat: 4,
      maxSteps: 10,
    });
    expect(repRes.stoppedReason).toBe("max_repeat");
    expect(repRes.steps).toBe(4);
    expect(repRes.messages.some((m) => m.role === "tool" && (m.content ?? "").includes("系统提醒"))).toBe(true);

    // probeProvider returns modelIds without exposing apiKey
    const probeOk = await probeProvider(provider, 2000, async (url, init) => {
      expect(String(url)).toBe("http://127.0.0.1:9999/v1/models");
      expect(((init?.headers ?? {}) as Record<string, string>).Authorization).toBe("Bearer sk-test-secret-key");
      return Response.json({ data: [{ id: "deepseek-v4" }] });
    });
    expect(probeOk.ok).toBe(true);
    expect(probeOk.modelIds).toEqual(["deepseek-v4"]);
  });
});
