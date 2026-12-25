import { afterEach, describe, expect, it } from "bun:test";
import { HUB_AUTH_EVENT, HubApiClientError } from "@/lib/auth-api";
import {
  apiFetchTtsSettings,
  apiSaveTtsSettings,
  apiSpeakTts,
  apiTestTts,
} from "./ttsApi";
import {
  cleanTextForClientSpeech,
  formatAudioTime,
  splitTextForStreamingSpeech,
  TtsPlayerController,
  type MinimalAudioElement,
} from "./useTtsPlayer";

class FakeAudioElement implements MinimalAudioElement {
  src = "";
  currentTime = 0;
  duration = 18;
  paused = false;
  playCalls = 0;
  pauseCalls = 0;
  private readonly listeners = new Map<string, Set<() => void>>();

  async play(): Promise<void> {
    this.playCalls += 1;
    this.paused = false;
  }

  pause(): void {
    this.pauseCalls += 1;
    this.paused = true;
  }

  addEventListener(type: string, listener: () => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn();
    }
  }
}

describe("HUB-13 — TTS API Client Contracts", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("handles GET/PUT /settings/tts and binary POST /tts/speak & /tts/test with ApiEnvelope errors and 401 auth event", async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const authEvents: Array<{ required: boolean; message?: string }> = [];
    const onAuth = (ev: Event) => {
      authEvents.push((ev as CustomEvent<{ required: boolean; message?: string }>).detail);
    };
    globalThis.addEventListener(HUB_AUTH_EVENT, onAuth);

    try {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ url, method, body });

        if (url === "/api/settings/tts" && method === "GET") {
          return Response.json({
            ok: true,
            requestId: "req-tts-1",
            data: {
              tts: {
                enabled: true,
                providerType: "dashscope",
                baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
                hasApiKey: true,
                apiKeyPreview: "sk-spd-***",
                model: "qwen-audio-3.0-tts-plus",
                voice: "longanlingxin",
                speechRate: 1,
                sampleRate: 24000,
                requestTimeoutSeconds: 45,
              },
              presets: [],
              ready: true,
              fallbackHookConfigured: false,
            },
          });
        }

        if (url === "/api/settings/tts" && method === "PUT") {
          return Response.json({
            ok: true,
            requestId: "req-tts-2",
            data: {
              tts: {
                enabled: true,
                providerType: "dashscope",
                baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
                hasApiKey: true,
                apiKeyPreview: "sk-spd-***",
                model: "qwen-audio-3.0-tts-plus",
                voice: "longanlufeng",
                speechRate: 1.2,
                sampleRate: 24000,
                requestTimeoutSeconds: 45,
              },
              presets: [],
              ready: true,
              fallbackHookConfigured: false,
            },
          });
        }

        if (url === "/api/tts/speak") {
          const text = (body as { text?: string })?.text;
          if (text === "__401__") {
            return Response.json(
              {
                ok: false,
                requestId: "req-tts-401",
                error: { code: "UNAUTHORIZED", message: "请先登录" },
              },
              { status: 401 },
            );
          }
          if (text === "__UNCONFIGURED__") {
            return Response.json(
              {
                ok: false,
                requestId: "req-tts-503",
                error: { code: "TTS_NOT_CONFIGURED", message: "尚未配置语音模型" },
              },
              { status: 503 },
            );
          }
          return new Response(new Uint8Array([0x49, 0x44, 0x33]), {
            status: 200,
            headers: {
              "Content-Type": "audio/mpeg",
              "X-TTS-Cached": "1",
              "X-TTS-Voice": "longanlingxin",
            },
          });
        }

        if (url === "/api/tts/test") {
          return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), {
            status: 200,
            headers: {
              "Content-Type": "audio/mpeg",
              "X-TTS-Cached": "0",
              "X-TTS-Voice": "longanlufeng",
            },
          });
        }

        throw new Error(`Unexpected fetch: ${method} ${url}`);
      }) as typeof fetch;

      const fetched = await apiFetchTtsSettings();
      expect(fetched.ready).toBe(true);
      expect(fetched.tts.apiKeyPreview).toBe("sk-spd-***");

      const saved = await apiSaveTtsSettings({ voice: "longanlufeng", speechRate: 1.2 });
      expect(saved.tts.voice).toBe("longanlufeng");
      expect(saved.tts.speechRate).toBe(1.2);

      const spoken = await apiSpeakTts({ text: "你好，测试朗读" });
      expect(spoken.cached).toBe(true);
      expect(spoken.voice).toBe("longanlingxin");
      expect(spoken.blob.size).toBe(3);

      const tested = await apiTestTts({ voice: "longanlufeng", speechRate: 1.1 });
      expect(tested.cached).toBe(false);
      expect(tested.voice).toBe("longanlufeng");
      expect(tested.blob.size).toBe(4);

      await expect(apiSpeakTts({ text: "__UNCONFIGURED__" })).rejects.toMatchObject({
        code: "TTS_NOT_CONFIGURED",
        status: 503,
      });

      await expect(apiSpeakTts({ text: "__401__" })).rejects.toMatchObject({
        code: "UNAUTHORIZED",
        status: 401,
      });
      expect(authEvents.some((e) => e.required === true)).toBe(true);
      expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
        "GET /api/settings/tts",
        "PUT /api/settings/tts",
        "POST /api/tts/speak",
        "POST /api/tts/test",
        "POST /api/tts/speak",
        "POST /api/tts/speak",
      ]);
    } finally {
      globalThis.removeEventListener(HUB_AUTH_EVENT, onAuth);
    }
  });
});

describe("HUB-13 — Global Single-Instance TtsPlayerController & formatAudioTime", () => {
  it("formats durations cleanly", () => {
    expect(formatAudioTime(0)).toBe("0:00");
    expect(formatAudioTime(-5)).toBe("0:00");
    expect(formatAudioTime(Number.NaN)).toBe("0:00");
    expect(formatAudioTime(4.9)).toBe("0:04");
    expect(formatAudioTime(65)).toBe("1:05");
  });

  it("enforces single-instance mutual exclusion, aborts in-flight synthesis on switch, evicts LRU object URLs, and surfaces TTS_NOT_CONFIGURED", async () => {
    const createdAudios: FakeAudioElement[] = [];
    const revokedUrls: string[] = [];
    const abortedSignals: boolean[] = [];
    let urlCounter = 0;
    let speakCalls = 0;
    let releaseDeferred: (() => void) | null = null;

    const player = new TtsPlayerController({
      maxCacheEntries: 2,
      createAudio: () => {
        const a = new FakeAudioElement();
        createdAudios.push(a);
        return a;
      },
      createObjectUrl: () => `blob:tts-${++urlCounter}`,
      revokeObjectUrl: (url) => {
        revokedUrls.push(url);
      },
      speakFn: async ({ text, signal }) => {
        speakCalls += 1;
        if (text === "SLOW") {
          await new Promise<void>((resolve, reject) => {
            signal?.addEventListener("abort", () => {
              abortedSignals.push(true);
              reject(new Error("aborted"));
            });
            releaseDeferred = resolve;
          });
        }
        if (text === "UNCONFIGURED") {
          throw new HubApiClientError({
            status: 503,
            code: "TTS_NOT_CONFIGURED",
            message: "请先配置语音模型",
          });
        }
        return {
          blob: new Blob([text], { type: "audio/mpeg" }),
          cached: false,
          voice: "longanlingxin",
        };
      },
    });

    // 1. Start playing msg-1
    await player.toggleSpeak("msg-1", "第一段回复");
    expect(player.getSnapshot().status).toBe("playing");
    expect(player.getSnapshot().activeMessageId).toBe("msg-1");
    expect(speakCalls).toBe(1);

    // 2. Timeupdate updates currentTime & duration
    createdAudios[0]!.currentTime = 5;
    createdAudios[0]!.emit("timeupdate");
    expect(player.getSnapshot().currentTime).toBe(5);
    expect(player.getSnapshot().duration).toBe(18);

    // 3. Switching to msg-2 stops msg-1 immediately
    await player.toggleSpeak("msg-2", "第二段回复");
    expect(createdAudios[0]!.pauseCalls).toBe(1);
    expect(player.getSnapshot().activeMessageId).toBe("msg-2");
    expect(player.getSnapshot().status).toBe("playing");

    // 4. Re-clicking msg-2 stops playback
    await player.toggleSpeak("msg-2", "第二段回复");
    expect(player.getSnapshot().status).toBe("idle");
    expect(player.getSnapshot().activeMessageId).toBeNull();

    // 5. Re-playing msg-1 hits client LRU cache without extra network call
    await player.toggleSpeak("msg-1", "第一段回复");
    expect(speakCalls).toBe(2);
    expect(player.getSnapshot().activeMessageId).toBe("msg-1");

    // 6. Adding msg-3 evicts least-recently-used (msg-2) and revokes its blob URL
    await player.toggleSpeak("msg-3", "第三段回复");
    expect(player.cacheSize).toBe(2);
    expect(revokedUrls).toEqual(["blob:tts-2"]);

    // 7. In-flight slow synthesis is aborted when switching to another message
    const slowPromise = player.toggleSpeak("msg-slow", "SLOW");
    expect(player.getSnapshot().status).toBe("loading");
    await player.toggleSpeak("msg-1", "第一段回复");
    await slowPromise;
    expect(abortedSignals).toEqual([true]);
    expect(player.getSnapshot().activeMessageId).toBe("msg-1");
    expect(player.getSnapshot().status).toBe("playing");
    void releaseDeferred;

    // 8. Ended event resets cleanly to idle
    createdAudios.at(-1)!.emit("ended");
    expect(player.getSnapshot().status).toBe("idle");

    // 9. Unconfigured error surfaces errorCode for one-click settings jump
    await player.toggleSpeak("msg-err", "UNCONFIGURED");
    expect(player.getSnapshot().status).toBe("error");
    expect(player.getSnapshot().errorCode).toBe("TTS_NOT_CONFIGURED");

    // 10. clearCache revokes all remaining blob URLs (msg-3 is older than recently touched msg-1)
    player.clearCache();
    expect(player.cacheSize).toBe(0);
    expect(revokedUrls).toEqual(["blob:tts-2", "blob:tts-3", "blob:tts-1"]);
  });

  it("streams long replies by splitting a short first segment, prefetching segment 2 during playback, and advancing seamlessly on ended", async () => {
    const cleaned = cleanTextForClientSpeech(
      "查看 [tts.ts](file:///Users/demo/packages/hub-server/src/services/tts.ts) 与 `prepareTextForSpeech`。",
    );
    expect(cleaned).toBe("查看 tts.ts 与 prepareTextForSpeech。");

    // Never split inside filenames/decimals and drop noisy task IDs, file lists & CLI commands
    const noisyDev =
      "已完成 HUB-13（任务单 task-my38n63o-be5d68）。\n错误码：http.ts、tts.ts — GET/PUT /api/settings/tts、POST /api/tts/speak。\nbun test packages/hub-server：421 pass / 0 fail（2848 expects）";
    const devSegs = splitTextForStreamingSpeech(noisyDev, 70, 160);
    expect(devSegs.join(" ")).not.toContain("task-my38n63o");
    expect(devSegs.join(" ")).not.toContain("http.ts");
    expect(devSegs.join(" ")).toContain("421 项通过，0 项失败");
    expect(splitTextForStreamingSpeech("升级 v0.3.0 和 tts.ts 体验。", 70, 160)).toEqual([
      "升级 v0.3.0 和 tts.ts 体验。",
    ]);

    const longReply = [
      "第一句话尽量短，确保两秒内开声。",
      "第二句详细展开后端语音合成的并发与滑动空闲超时策略，保证长回复不再卡在四十五秒。",
      "第三句介绍前端分段预取队列机制，在播放当前短句的同时静默拉取下一段音频并在播完后无缝衔接。",
    ].join("");
    const segs = splitTextForStreamingSpeech(longReply, 35, 65);
    expect(segs.length).toBeGreaterThanOrEqual(3);
    expect(segs[0]!.length).toBeLessThanOrEqual(35);

    const fetchedTexts: string[] = [];
    const createdAudios: FakeAudioElement[] = [];
    let urlSeq = 0;

    const player = new TtsPlayerController({
      firstSegmentMaxLen: 35,
      nextSegmentMaxLen: 65,
      createAudio: () => {
        const a = new FakeAudioElement();
        createdAudios.push(a);
        return a;
      },
      createObjectUrl: () => `blob:stream-${++urlSeq}`,
      revokeObjectUrl: () => {},
      speakFn: async ({ text }) => {
        fetchedTexts.push(text);
        return {
          blob: new Blob([text], { type: "audio/mpeg" }),
          cached: false,
          voice: "longanlingxin",
        };
      },
    });

    await player.toggleSpeak("msg-long", longReply);
    // Segment 1 is already playing AND segment 2 has been prefetched in background
    expect(player.getSnapshot().status).toBe("playing");
    expect(player.getSnapshot().segmentIndex).toBe(0);
    expect(player.getSnapshot().segmentCount).toBe(segs.length);
    expect(fetchedTexts).toEqual([segs[0]!, segs[1]!]);

    // When segment 1 ends, segment 2 starts playing immediately and segment 3 prefetches
    createdAudios[0]!.emit("ended");
    await new Promise((r) => setTimeout(r, 10));
    expect(player.getSnapshot().status).toBe("playing");
    expect(player.getSnapshot().segmentIndex).toBe(1);
    expect(fetchedTexts[2]).toBe(segs[2]);

    // Finish remaining segments -> returns cleanly to idle
    for (let i = 1; i < segs.length; i++) {
      createdAudios.at(-1)!.emit("ended");
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(player.getSnapshot().status).toBe("idle");
    expect(player.getSnapshot().activeMessageId).toBeNull();
  });
});
