import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { BotRuntimeManager } from "../bots/manager.js";
import { BotStore } from "../bots/store.js";
import type { BotChannelRunner, ChannelVoiceSendOptions, ChannelVoiceSendResult } from "../channels/contract.js";
import { BotDingTalkRunner } from "../channels/dingtalk/runner.js";
import { BotFeishuRunner } from "../channels/feishu/runner.js";
import type { FeishuImClient } from "../channels/feishu/types.js";
import { BotWechatRunner } from "../channels/wechat/runner.js";
import { AppError } from "../core/http.js";
import { callToolForBot, listToolsForBot } from "../mcp/tool-groups.js";
import { handleSettingsRoutes } from "../routes/settings.js";
import { handleTtsRoutes } from "../routes/tts.js";
import {
  TTS_VOICE_PRESETS,
  TtsService,
  prepareTextForSpeech,
  resolveDashScopeTtsUrl,
  splitSpeechChunks,
  stripLeadingId3v2,
  type ChannelVoiceTranscoder,
} from "./tts.js";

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
      // best-effort cleanup
    }
  }
});

const MOCK_API_KEY = "sk-mock-tts-0000000000000001";

function buildDashScopeSseResponse(chunks: Buffer[]): Response {
  const lines = chunks.map(
    (buf, idx) =>
      `id:${idx + 1}\nevent:result\ndata:${JSON.stringify({
        output: { audio: { data: buf.toString("base64") } },
      })}\n`,
  );
  return new Response(lines.join("\n"), {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}

describe("TTS Engine — URL normalization, Markdown cleaning & chunking", () => {
  it("normalizes DashScope compatible-mode, bare host, and full endpoint URLs", () => {
    expect(
      resolveDashScopeTtsUrl("https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1"),
    ).toBe("https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer");

    expect(
      resolveDashScopeTtsUrl("https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/"),
    ).toBe("https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer");

    expect(
      resolveDashScopeTtsUrl("https://dashscope.aliyuncs.com"),
    ).toBe("https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer");

    expect(
      resolveDashScopeTtsUrl("https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer"),
    ).toBe("https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer");

    expect(() => resolveDashScopeTtsUrl("ftp://invalid.example.com")).toThrow(AppError);
  });

  it("cleans Markdown syntax and splits long text cleanly within 450-char chunks", () => {
    const raw = [
      "# 标题测试",
      "",
      "这是一段包含 **加粗**、`inlineCode` 和 [文档链接](https://example.com/doc) 的正文。",
      "直接网址 https://example.com/raw 也应被替换。",
      "",
      "```ts",
      "const secret = 123;",
      "```",
      "",
      "| 列1 | 列2 |",
      "| --- | :---: |",
      "| A | B |",
      "- 列表项一",
    ].join("\n");

    const cleaned = prepareTextForSpeech(raw);
    expect(cleaned).toContain("标题测试");
    expect(cleaned).toContain("加粗");
    expect(cleaned).toContain("inlineCode");
    expect(cleaned).toContain("文档链接");
    expect(cleaned).toContain("此处包含代码片段，请查看屏幕。");
    expect(cleaned).not.toContain("const secret");
    expect(cleaned).not.toContain("https://example.com");
    expect(cleaned).not.toContain("| --- |");
    expect(cleaned).not.toContain("**");
    expect(cleaned).not.toContain("# ");

    // Empty / delimiter-only text fails validation
    expect(() => splitSpeechChunks(prepareTextForSpeech("| --- | --- |\n---"))).toThrow(AppError);

    // Over 6000 chars fails validation
    expect(() => splitSpeechChunks("测".repeat(6001))).toThrow(AppError);

    // Multi-sentence long text splits into <= 450-char chunks
    const sentence = "这是一个用于测试长文自动按句切分的中文例句，长度适中。";
    const longText = sentence.repeat(30); // ~780 chars
    const chunks = splitSpeechChunks(longText);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(450);
    }
    expect(chunks.join("")).toBe(longText);
  });
});

describe("TtsService — persistence, 0600 permissions, redaction, protocols & LRU cache", () => {
  it("performs pure reads without creating tts-config.json, enforces 0600 atomic writes, preserves & clears apiKey", () => {
    const hubDir = makeTempDir("hub-tts-cfg-");
    const service = new TtsService({ hubDir });

    const initial = service.getSettingsSnapshot();
    expect(fs.existsSync(service.configPath)).toBe(false);
    expect(initial.tts.enabled).toBe(false);
    expect(initial.tts.hasApiKey).toBe(false);
    expect(initial.tts.apiKeyPreview).toBe("");
    expect(initial.presets.length).toBe(4);
    expect(TTS_VOICE_PRESETS[0]?.id).toBe("longanlingxin");

    const saved = service.saveConfig({
      enabled: true,
      apiKey: MOCK_API_KEY,
      voice: "longanlufeng",
      speechRate: 1.2,
    });
    expect(fs.existsSync(service.configPath)).toBe(true);
    const mode = fs.statSync(service.configPath).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(saved.ready).toBe(true);
    expect(saved.tts.hasApiKey).toBe(true);
    expect(saved.tts.apiKeyPreview).toBe("sk-mock***");
    expect(JSON.stringify(saved)).not.toContain(MOCK_API_KEY);

    // Omitting or passing empty apiKey preserves existing key
    const updated1 = service.saveConfig({ voice: "longanlingxi", apiKey: "" });
    expect(updated1.tts.hasApiKey).toBe(true);
    expect(updated1.tts.voice).toBe("longanlingxi");
    expect(service.getConfig().apiKey).toBe(MOCK_API_KEY);

    // Explicit clearApiKey clears stored key
    const cleared1 = service.saveConfig({ clearApiKey: true });
    expect(cleared1.tts.hasApiKey).toBe(false);
    expect(cleared1.tts.apiKeyPreview).toBe("");
    expect(service.getConfig().apiKey).toBe("");

    // "__CLEAR__" sentinel also clears stored key
    service.saveConfig({ apiKey: MOCK_API_KEY });
    expect(service.getConfig().apiKey).toBe(MOCK_API_KEY);
    const cleared2 = service.saveConfig({ apiKey: "__CLEAR__" });
    expect(cleared2.tts.hasApiKey).toBe(false);
  });

  it("synthesizes via DashScope SSE, handles SSE error frames, JSON URL fallback, OpenAI protocol & LRU cache", async () => {
    const hubDir = makeTempDir("hub-tts-proto-");
    const calls: Array<{ url: string; headers: Record<string, string>; body?: string }> = [];
    let mode: "sse" | "sse-error" | "json-url" | "openai" = "sse";

    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers: Record<string, string> = {};
      if (init?.headers) {
        new Headers(init.headers).forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
      }
      calls.push({ url, headers, body: typeof init?.body === "string" ? init.body : undefined });

      if (url === "https://cdn.mock.test/audio/out.mp3") {
        return new Response(Buffer.from("MP3_FROM_URL"), {
          status: 200,
          headers: { "Content-Type": "audio/mpeg" },
        });
      }

      if (mode === "sse") {
        return buildDashScopeSseResponse([Buffer.from("ID3-PART1-"), Buffer.from("PART2")]);
      }
      if (mode === "sse-error") {
        return new Response(
          `data:${JSON.stringify({ code: "InvalidParameter", message: "voice unsupported" })}\n\n`,
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }
      if (mode === "json-url") {
        return new Response(
          JSON.stringify({ output: { audio: { url: "https://cdn.mock.test/audio/out.mp3" } } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(Buffer.from("OPENAI_MP3_BYTES"), {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      });
    };

    const service = new TtsService({ hubDir, fetchImpl: mockFetch });

    // Unconfigured throws 503 TTS_NOT_CONFIGURED (ensure no env hook leaks)
    const prevHook = process.env.HUB_BOT_TTS_HOOK;
    const prevLegacy = process.env.FORGE_HUB_TTS_HOOK;
    delete process.env.HUB_BOT_TTS_HOOK;
    delete process.env.FORGE_HUB_TTS_HOOK;
    try {
      await expect(service.synthesize({ text: "你好" })).rejects.toMatchObject({
        status: 503,
        code: "TTS_NOT_CONFIGURED",
      });
    } finally {
      if (prevHook !== undefined) process.env.HUB_BOT_TTS_HOOK = prevHook;
      if (prevLegacy !== undefined) process.env.FORGE_HUB_TTS_HOOK = prevLegacy;
    }

    // Configure DashScope
    service.saveConfig({
      enabled: true,
      providerType: "dashscope",
      baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
      apiKey: MOCK_API_KEY,
      model: "qwen-audio-3.0-tts-plus",
      voice: "longanlingxin",
    });

    const first = await service.synthesize({ text: "你好，欢迎使用语音合成。" });
    expect(first.cached).toBe(false);
    expect(first.audio.toString("utf-8")).toBe("ID3-PART1-PART2");
    expect(calls.length).toBe(1);
    expect(calls[0]?.url).toBe(
      "https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer",
    );
    expect(calls[0]?.headers["x-dashscope-sse"]).toBe("enable");
    expect(calls[0]?.headers["authorization"]).toBe(`Bearer ${MOCK_API_KEY}`);

    // Second identical call hits LRU cache
    const second = await service.synthesize({ text: "你好，欢迎使用语音合成。" });
    expect(second.cached).toBe(true);
    expect(second.audio.toString("utf-8")).toBe("ID3-PART1-PART2");
    expect(calls.length).toBe(1);

    // skipCache bypasses cache
    const bypassed = await service.synthesize({ text: "你好，欢迎使用语音合成。", skipCache: true });
    expect(bypassed.cached).toBe(false);
    expect(calls.length).toBe(2);

    // saveConfig invalidates cache
    service.saveConfig({ speechRate: 1.1 });
    expect(service.getCacheStats().entries).toBe(0);

    // SSE error frame -> 502 TTS_UPSTREAM_ERROR
    mode = "sse-error";
    await expect(service.synthesize({ text: "触发错误帧" })).rejects.toMatchObject({
      status: 502,
      code: "TTS_UPSTREAM_ERROR",
    });

    // JSON output.audio.url fallback
    mode = "json-url";
    const fromUrl = await service.synthesize({ text: "测试 URL 回落" });
    expect(fromUrl.audio.toString("utf-8")).toBe("MP3_FROM_URL");

    // OpenAI protocol
    mode = "openai";
    service.saveConfig({
      providerType: "openai",
      baseUrl: "https://openai.mock.test/v1/",
      model: "tts-1",
      voice: "alloy",
    });
    const oai = await service.synthesize({ text: "Hello OpenAI TTS" });
    expect(oai.audio.toString("utf-8")).toBe("OPENAI_MP3_BYTES");
    const lastCall = calls[calls.length - 1]!;
    expect(lastCall.url).toBe("https://openai.mock.test/v1/audio/speech");
    expect(JSON.parse(lastCall.body!)).toEqual({
      model: "tts-1",
      input: "Hello OpenAI TTS",
      voice: "alloy",
      response_format: "mp3",
      speed: 1.1,
    });
  });
});

describe("TTS HTTP REST routes (/api/settings/tts, /api/tts/speak, /api/tts/test)", () => {
  it("handles GET/PUT settings, 423 HUB_LOCKED, POST speak (audio/mpeg + cache headers) and POST test", async () => {
    const dir = makeTempDir("hub-tts-routes-");
    let locked = false;
    const mockFetch = async (): Promise<Response> =>
      buildDashScopeSseResponse([Buffer.from("FAKE_MP3_PAYLOAD")]);

    const store = new BotStore(dir);
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => locked,
      ttsFetchImpl: mockFetch,
      log: () => {},
      logError: () => {},
    });

    // 1. GET /settings/tts (pure read)
    const getRes1 = await handleSettingsRoutes(
      new Request("http://127.0.0.1/api/settings/tts", { method: "GET" }),
      "/settings/tts",
      manager,
      "req_tts_1",
    );
    expect(getRes1?.status).toBe(200);
    const getJson1 = (await getRes1!.json()) as {
      ok: boolean;
      requestId: string;
      data: { tts: { hasApiKey: boolean }; presets: unknown[]; ready: boolean };
    };
    expect(getJson1.ok).toBe(true);
    expect(getJson1.requestId).toBe("req_tts_1");
    expect(getJson1.data.tts.hasApiKey).toBe(false);
    expect(getJson1.data.presets.length).toBe(4);
    expect(fs.existsSync(manager.tts.configPath)).toBe(false);

    // 2. PUT /settings/tts blocked when locked (423 HUB_LOCKED)
    locked = true;
    const putLocked = await handleSettingsRoutes(
      new Request("http://127.0.0.1/api/settings/tts", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true, apiKey: MOCK_API_KEY }),
      }),
      "/settings/tts",
      manager,
      "req_tts_locked",
    );
    expect(putLocked?.status).toBe(423);
    const lockedJson = (await putLocked!.json()) as { ok: boolean; error: { code: string } };
    expect(lockedJson.ok).toBe(false);
    expect(lockedJson.error.code).toBe("HUB_LOCKED");

    // 3. PUT /settings/tts succeeds when unlocked
    locked = false;
    const putOk = await handleSettingsRoutes(
      new Request("http://127.0.0.1/api/settings/tts", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true, apiKey: MOCK_API_KEY, voice: "longanlingxin" }),
      }),
      "/settings/tts",
      manager,
      "req_tts_put",
    );
    expect(putOk?.status).toBe(200);
    const putJson = (await putOk!.json()) as {
      ok: boolean;
      data: { ready: boolean; tts: { hasApiKey: boolean; apiKeyPreview: string } };
    };
    expect(putJson.data.ready).toBe(true);
    expect(putJson.data.tts.hasApiKey).toBe(true);
    expect(putJson.data.tts.apiKeyPreview).toBe("sk-mock***");

    // 4. POST /tts/speak returns audio/mpeg with cache headers
    const speak1 = await handleTtsRoutes(
      new Request("http://127.0.0.1/api/tts/speak", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "测试朗读输出" }),
      }),
      "/tts/speak",
      manager,
      "req_speak_1",
    );
    expect(speak1?.status).toBe(200);
    expect(speak1?.headers.get("Content-Type")).toBe("audio/mpeg");
    expect(speak1?.headers.get("X-Request-Id")).toBe("req_speak_1");
    expect(speak1?.headers.get("X-TTS-Cached")).toBe("0");
    expect(speak1?.headers.get("X-TTS-Voice")).toBe("longanlingxin");
    expect(Buffer.from(await speak1!.arrayBuffer()).toString("utf-8")).toBe("FAKE_MP3_PAYLOAD");

    const speak2 = await handleTtsRoutes(
      new Request("http://127.0.0.1/api/tts/speak", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "测试朗读输出" }),
      }),
      "/tts/speak",
      manager,
      "req_speak_2",
    );
    expect(speak2?.status).toBe(200);
    expect(speak2?.headers.get("X-TTS-Cached")).toBe("1");

    // 5. POST /tts/test works with empty body and skips cache
    const testRes = await handleTtsRoutes(
      new Request("http://127.0.0.1/api/tts/test", { method: "POST" }),
      "/tts/test",
      manager,
      "req_test_1",
    );
    expect(testRes?.status).toBe(200);
    expect(testRes?.headers.get("Content-Type")).toBe("audio/mpeg");
    expect(testRes?.headers.get("X-TTS-Cached")).toBe("0");
    expect(testRes?.headers.get("X-Request-Id")).toBe("req_test_1");

    // 6. POST /tts/speak with empty cleaned text returns 400 VALIDATION_ERROR
    const emptySpeak = await handleTtsRoutes(
      new Request("http://127.0.0.1/api/tts/speak", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "---" }),
      }),
      "/tts/speak",
      manager,
      "req_speak_empty",
    );
    expect(emptySpeak?.status).toBe(400);
    const emptyJson = (await emptySpeak!.json()) as { ok: boolean; error: { code: string } };
    expect(emptyJson.ok).toBe(false);
    expect(emptyJson.error.code).toBe("VALIDATION_ERROR");
  });
});

describe("Three-channel sendVoice (WeChat / DingTalk / Feishu) & MCP send_channel_voice", () => {
  it("WeChat sendVoice synthesizes MP3, uploads attachment, and cleans up temp file even on error", async () => {
    const dir = makeTempDir("hub-tts-wx-");
    const store = new BotStore(dir);
    const bot = store.createBot({ name: "微信语音测试", framework: "antigravity" });
    store.saveWechatAccount(bot.id, {
      token: "wx-tok",
      baseUrl: "https://ilink.mock.test",
      accountId: "acc-1",
      userId: "u-wx-1",
      savedAt: new Date().toISOString(),
    });

    const tts = new TtsService({
      hubDir: dir,
      fetchImpl: async () => buildDashScopeSseResponse([Buffer.from("WX_MP3")]),
    });
    tts.saveConfig({ enabled: true, apiKey: MOCK_API_KEY });

    const uploadedPaths: string[] = [];
    const runner = new BotWechatRunner(
      bot.id,
      store,
      async () => {},
      () => {},
      () => {},
      () => false,
      tts,
      async (_baseUrl, _token, _to, filePath) => {
        uploadedPaths.push(filePath);
        expect(fs.existsSync(filePath)).toBe(true);
      },
    );

    const res = await runner.sendVoice({ text: "微信测试播报", voice: "longanlufeng" });
    expect(res.delivery).toBe("audio_file");
    expect(res.voice).toBe("longanlufeng");
    expect(uploadedPaths.length).toBe(1);
    // Temp file must be removed in finally
    expect(fs.existsSync(uploadedPaths[0]!)).toBe(false);
  });

  it("DingTalk sendVoice sends native sampleAudio when <=58s with transcoder, and degrades to sampleFile when >58s or no ffmpeg", async () => {
    const dir = makeTempDir("hub-tts-dt-");
    const mediaDir = path.join(dir, "media");
    let mockDurationMs: number | null = 4200;
    let mockTranscodeEnabled = true;

    const transcoder: ChannelVoiceTranscoder = {
      async probeDurationMs() {
        return mockDurationMs;
      },
      async transcodeMp3ToDingTalkVoice(_mp3, outDir) {
        if (!mockTranscodeEnabled) return null;
        const amrPath = path.join(outDir, `mock_${Date.now()}.amr`);
        fs.writeFileSync(amrPath, Buffer.from("AMR_DATA"));
        return { filePath: amrPath, format: "amr" };
      },
      async transcodeMp3ToFeishuOpus() {
        return null;
      },
    };

    const tts = new TtsService({
      hubDir: dir,
      fetchImpl: async () => buildDashScopeSseResponse([Buffer.from("DT_MP3")]),
      transcoder,
    });
    tts.saveConfig({ enabled: true, apiKey: MOCK_API_KEY });

    const apiCalls: Array<{ url: string; body?: string }> = [];
    const dtFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      apiCalls.push({ url, body: typeof init?.body === "string" ? init.body : undefined });
      if (url.includes("/oauth2/accessToken")) {
        return new Response(JSON.stringify({ accessToken: "dt-tok", expireIn: 7200 }), { status: 200 });
      }
      if (url.includes("/media/upload")) {
        return new Response(JSON.stringify({ errcode: 0, media_id: "media-dt-123" }), { status: 200 });
      }
      return new Response(JSON.stringify({ processQueryKey: "ok" }), { status: 200 });
    }) as typeof fetch;

    const runner = new BotDingTalkRunner({
      botId: "bot-dt",
      credentials: { clientId: "cid", clientSecret: "csec", savedAt: new Date().toISOString() },
      mediaDir,
      onInboundMessage: async () => {},
      fetchImpl: dtFetch,
      tts,
      log: () => {},
      logError: () => {},
    });

    // Case 1: Native voice (<= 58s)
    const nativeRes = await runner.sendVoice({ text: "钉钉原生语音测试", to: "user:staff-1" });
    expect(nativeRes.delivery).toBe("native_voice");
    expect(nativeRes.durationMs).toBe(4200);
    expect(apiCalls.some((c) => c.url.includes("type=voice"))).toBe(true);
    const sendCall1 = apiCalls.find((c) => c.url.includes("/oToMessages/batchSend"));
    expect(sendCall1?.body).toContain("sampleAudio");
    expect(sendCall1?.body).toContain("4200");

    // Case 2: Over 58s -> degrades to sampleFile MP3
    apiCalls.length = 0;
    mockDurationMs = 65_000;
    const longRes = await runner.sendVoice({ text: "超过58秒降级测试", to: "user:staff-1" });
    expect(longRes.delivery).toBe("audio_file");
    expect(apiCalls.some((c) => c.url.includes("type=file"))).toBe(true);
    const sendCall2 = apiCalls.find((c) => c.url.includes("/oToMessages/batchSend"));
    expect(sendCall2?.body).toContain("sampleFile");

    // Case 3: No ffmpeg/ffprobe -> degrades to sampleFile MP3
    apiCalls.length = 0;
    mockDurationMs = null;
    mockTranscodeEnabled = false;
    const noFfmpegRes = await runner.sendVoice({ text: "无 ffmpeg 降级测试", to: "user:staff-1" });
    expect(noFfmpegRes.delivery).toBe("audio_file");
    expect(apiCalls.some((c) => c.url.includes("type=file"))).toBe(true);
  });

  it("Feishu sendVoice sends native opus audio when transcoder is available, and degrades to stream file otherwise", async () => {
    const dir = makeTempDir("hub-tts-fs-");
    const mediaDir = path.join(dir, "media");
    let allowTranscode = true;

    const transcoder: ChannelVoiceTranscoder = {
      async probeDurationMs() {
        return allowTranscode ? 3600 : null;
      },
      async transcodeMp3ToDingTalkVoice() {
        return null;
      },
      async transcodeMp3ToFeishuOpus(_mp3, outDir) {
        if (!allowTranscode) return null;
        const opusPath = path.join(outDir, `mock_${Date.now()}.opus`);
        fs.writeFileSync(opusPath, Buffer.from("OPUS_DATA"));
        return { filePath: opusPath };
      },
    };

    const tts = new TtsService({
      hubDir: dir,
      fetchImpl: async () => buildDashScopeSseResponse([Buffer.from("FS_MP3")]),
      transcoder,
    });
    tts.saveConfig({ enabled: true, apiKey: MOCK_API_KEY });

    const uploaded: Array<{ file_type: string; file_name: string; duration?: number }> = [];
    const sentMsgs: Array<{ msg_type: string; content: string }> = [];

    const mockClient: FeishuImClient = {
      im: {
        v1: {
          message: {
            create: async (payload) => {
              sentMsgs.push({ msg_type: payload.data.msg_type, content: payload.data.content });
              return { code: 0 };
            },
          },
          image: { create: async () => ({ image_key: "img-1" }) },
          file: {
            create: async (payload) => {
              uploaded.push({
                file_type: payload.data.file_type,
                file_name: payload.data.file_name,
                duration: payload.data.duration,
              });
              return { file_key: `fk-${uploaded.length}` };
            },
          },
          messageResource: { get: async () => ({ writeFile: async () => {} }) },
        },
      },
    };

    const runner = new BotFeishuRunner({
      botId: "bot-fs",
      getCredentials: () => ({ appId: "app-1", appSecret: "sec-1", savedAt: new Date().toISOString() }),
      getAllowlist: () => [],
      mediaDir,
      onInboundMessage: async () => {},
      log: () => {},
      logError: () => {},
      tts,
      sdkFactory: () => ({
        client: mockClient,
        startWs: async () => {},
        stopWs: () => {},
      }),
    });
    await runner.start();

    // Case 1: Native Opus voice bar
    const nativeRes = await runner.sendVoice({ text: "飞书原生语音条", to: "oc_chat_1" });
    expect(nativeRes.delivery).toBe("native_voice");
    expect(nativeRes.durationMs).toBe(3600);
    expect(uploaded[0]).toEqual({ file_type: "opus", file_name: "voice.opus", duration: 3600 });
    expect(sentMsgs[0]).toEqual({
      msg_type: "audio",
      content: JSON.stringify({ file_key: "fk-1" }),
    });

    // Case 2: No ffmpeg -> stream mp3 file fallback
    allowTranscode = false;
    const fallbackRes = await runner.sendVoice({ text: "飞书文件降级", to: "oc_chat_1" });
    expect(fallbackRes.delivery).toBe("audio_file");
    expect(uploaded[1]).toEqual({ file_type: "stream", file_name: "voice.mp3", duration: undefined });
    expect(sentMsgs[1]).toEqual({
      msg_type: "file",
      content: JSON.stringify({ file_key: "fk-2" }),
    });

    await runner.stop();
  });

  it("mounts send_channel_voice only when an external channel is bound, routes auto priority, upgrades wechat_send_voice, and enforces HUB_LOCKED", async () => {
    const dir = makeTempDir("hub-tts-mcp-");
    const store = new BotStore(dir);
    let locked = false;

    const voiceCalls: Array<{ channel: string; opts: ChannelVoiceSendOptions }> = [];
    const makeStubRunner = (
      botId: string,
      channelType: "wechat" | "dingtalk" | "feishu",
      connected: boolean,
    ): BotChannelRunner => ({
      botId,
      channelType,
      status: { connected },
      start: () => {},
      stop: () => {},
      sendVoice: async (opts: ChannelVoiceSendOptions): Promise<ChannelVoiceSendResult> => {
        voiceCalls.push({ channel: channelType, opts });
        return {
          delivery: channelType === "wechat" ? "audio_file" : "native_voice",
          ...(channelType !== "wechat" ? { durationMs: 2500 } : {}),
          voice: opts.voice ?? "longanlingxin",
          note: `${channelType} ok`,
        };
      },
    });

    const manager = new BotRuntimeManager({
      store,
      createAdapter: () => null,
      isHubLocked: () => locked,
      runnerFactories: {
        createWechatRunner: (id) =>
          ({
            ...makeStubRunner(id, "wechat", true),
            getLastContext: () => null,
          }) as unknown as BotWechatRunner,
        createDingTalkRunner: (id) => makeStubRunner(id, "dingtalk", true),
        createFeishuRunner: (id) => makeStubRunner(id, "feishu", true),
      },
      log: () => {},
      logError: () => {},
    });

    const bot = store.createBot({ name: "多渠道语音Bot", framework: "antigravity" });
    const baseCtx = {
      botId: bot.id,
      manager,
      restartHandler: () => ({ accepted: false, message: "noop" }),
      isHubLocked: () => locked,
    };

    // Unbound: send_channel_voice MUST NOT be mounted
    expect(listToolsForBot(baseCtx).some((t) => t.name === "send_channel_voice")).toBe(false);

    // Bind DingTalk + WeChat and start bot runners
    store.saveDingTalkCredentials(bot.id, { clientId: "dt-id", clientSecret: "dt-sec" });
    store.saveWechatAccount(bot.id, {
      token: "wx-tok",
      baseUrl: "https://ilink.mock.test",
      accountId: "wx-acc",
      userId: "wx-u1",
      savedAt: new Date().toISOString(),
    });

    expect(listToolsForBot(baseCtx).some((t) => t.name === "send_channel_voice")).toBe(true);

    // Start channels by starting Bot (mock adapter null via custom framework without command or directly start runners)
    await manager.startBot(bot.id);

    // Auto priority defaults to wechat -> dingtalk -> feishu
    const autoRes = await callToolForBot(baseCtx, "send_channel_voice", {
      text: "自动选择渠道语音",
      voice: "longanlingxin",
    });
    expect(autoRes?.isError).toBeUndefined();
    const parsedAuto = JSON.parse(autoRes!.content[0]!.text!) as { channel: string; delivery: string };
    expect(parsedAuto.channel).toBe("wechat");
    expect(parsedAuto.delivery).toBe("audio_file");

    // Explicit dingtalk channel
    const dtRes = await callToolForBot(baseCtx, "send_channel_voice", {
      text: "指定钉钉渠道语音",
      channel: "dingtalk",
      speechRate: 1.25,
    });
    expect(dtRes?.isError).toBeUndefined();
    const parsedDt = JSON.parse(dtRes!.content[0]!.text!) as { channel: string; delivery: string; durationMs?: number };
    expect(parsedDt.channel).toBe("dingtalk");
    expect(parsedDt.delivery).toBe("native_voice");
    expect(parsedDt.durationMs).toBe(2500);

    // Upgraded wechat_send_voice without ctx.sendWechatVoice delegates to manager.sendChannelVoice
    const wxToolRes = await callToolForBot(baseCtx, "wechat_send_voice", {
      text: "兼容升级微信语音",
      voice: "longanlufeng",
      speechRate: 0.9,
    });
    expect(wxToolRes?.isError).toBeUndefined();
    expect(wxToolRes?.content[0]?.text).toContain("longanlufeng");
    expect(voiceCalls[voiceCalls.length - 1]).toEqual({
      channel: "wechat",
      opts: { text: "兼容升级微信语音", to: undefined, voice: "longanlufeng", speechRate: 0.9 },
    });

    // Hub locked blocks both manager.sendChannelVoice (423) and MCP send_channel_voice
    locked = true;
    await expect(
      manager.sendChannelVoice(bot.id, { text: "锁定拦截测试" }),
    ).rejects.toMatchObject({ status: 423, code: "HUB_LOCKED" });

    const lockedToolRes = await callToolForBot(baseCtx, "send_channel_voice", { text: "锁定拦截测试" });
    expect(lockedToolRes?.isError).toBe(true);
    expect(lockedToolRes?.content[0]?.text).toContain("Hub 已锁定");

    await manager.stopAll();
  });

  it("cleans file:// links, strips subsequent MP3 ID3v2 headers on concurrent chunk concat, and retries transient 5xx once", async () => {
    const cleaned = prepareTextForSpeech(
      "请查看 [tts.ts](file:///Users/demo/packages/hub-server/src/services/tts.ts#L10) 和 file:///tmp/a.log。",
    );
    expect(cleaned).toBe("请查看 tts.ts 和链接。");

    // Engineering status reports strip noisy task IDs, file enumerations, CLI flags & API paths idempotently
    const devReport = [
      "已完成 HUB-13 后端（任务单 task-my38n63o-be5d68）并提交 review。",
      "核心交付（仅修改 packages/hub-server/）",
      "错误码与 REST API：http.ts、settings.ts、tts.ts — GET/PUT /api/settings/tts（带 423 HUB_LOCKED 校验）、POST /api/tts/speak。",
      "隔离单测：tts.test.ts",
      "tsc -p packages/hub-server/tsconfig.json --noEmit：0 错误",
      "bun test packages/hub-server：421 pass / 0 fail（2848 expects）",
      "变更文件 console.log 扫描：0 处。",
    ].join("\n");
    const spoken = prepareTextForSpeech(devReport);
    expect(spoken).not.toContain("task-my38n63o-be5d68");
    expect(spoken).not.toContain("packages/hub-server");
    expect(spoken).not.toContain("http.ts");
    expect(spoken).not.toContain("tts.test.ts");
    expect(spoken).not.toContain("--noEmit");
    expect(spoken).not.toContain("2848 expects");
    expect(spoken).not.toContain("console.log");
    expect(spoken).toContain("类型检查：0 错误");
    expect(spoken).toContain("单元测试：421 项通过，0 项失败");
    expect(spoken).toContain("调试日志扫描：0 处");
    // Must be strictly idempotent across client + server double-clean
    expect(prepareTextForSpeech(spoken)).toBe(spoken);

    // Build synthetic MP3 frame with a 10+4=14 byte ID3v2 header ("ID3", ver 3.0, flags 0, size 4)
    const id3Chunk1 = Buffer.concat([
      Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 0x01, 0x02, 0x03, 0x04]),
      Buffer.from("FRAME_A"),
    ]);
    const id3Chunk2 = Buffer.concat([
      Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 0x05, 0x06, 0x07, 0x08]),
      Buffer.from("FRAME_B"),
    ]);
    expect(stripLeadingId3v2(id3Chunk2).toString("utf8")).toBe("FRAME_B");

    const dir = makeTempDir("hub-tts-retry-");
    let calls = 0;
    let failedOnce = false;
    const tts = new TtsService({
      hubDir: dir,
      fetchImpl: async (_url, init) => {
        calls += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as { input?: { text?: string } };
        const txt = body.input?.text ?? "";
        // Simulate transient 502 on first chunk attempt -> must auto-retry once and succeed
        if (txt.includes("第一段") && !failedOnce) {
          failedOnce = true;
          return new Response("gateway hiccup", { status: 502 });
        }
        const payload = txt.includes("第一段") ? id3Chunk1 : id3Chunk2;
        const sse = `id:1\nevent:result\ndata:${JSON.stringify({ output: { audio: { data: payload.toString("base64") } } })}\n\n`;
        return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      },
    });
    tts.saveConfig({ enabled: true, apiKey: "test-key-retry" });

    // 2 paragraphs each 160 chars (>200 total -> cleanly splits into 2 chunks)
    const text = `${"第一段测试文本。".repeat(20)}\n${"第二段测试文本。".repeat(20)}`;
    const res = await tts.synthesize({ text, format: "mp3" });
    expect(res.chunks).toBe(2);
    expect(calls).toBe(3); // 1 fail + 1 retry + 1 second chunk
    // Result keeps ID3 header on first chunk, strips ID3 header on second chunk, preserves order!
    expect(res.audio.equals(Buffer.concat([id3Chunk1, Buffer.from("FRAME_B")]))).toBe(true);
  });
});

describe("TtsService — global upstream concurrency semaphore, queue abort & atomic saveConfig cleanup", () => {
  it("caps concurrent upstream requests across 8 parallel synthesize calls to maxUpstreamConcurrency=2", async () => {
    const hubDir = makeTempDir("hub-tts-semaphore-");
    let inFlight = 0;
    let peakConcurrency = 0;
    let totalCalls = 0;

    const mockFetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      totalCalls += 1;
      inFlight += 1;
      if (inFlight > peakConcurrency) {
        peakConcurrency = inFlight;
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: { text?: string } };
      const txt = body.input?.text ?? "";
      try {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return buildDashScopeSseResponse([Buffer.from(`AUDIO:${txt}`)]);
      } finally {
        inFlight -= 1;
      }
    };

    const service = new TtsService({
      hubDir,
      fetchImpl: mockFetch,
      maxUpstreamConcurrency: 2,
    });
    service.saveConfig({ enabled: true, apiKey: MOCK_API_KEY });

    const requests = Array.from({ length: 8 }, (_, idx) =>
      service.synthesize({ text: `并发测试文本编号${idx}`, skipCache: true }),
    );
    const results = await Promise.all(requests);

    expect(totalCalls).toBe(8);
    expect(peakConcurrency).toBeLessThanOrEqual(2);
    expect(peakConcurrency).toBe(2);
    expect(inFlight).toBe(0);
    for (let idx = 0; idx < results.length; idx += 1) {
      expect(results[idx]!.audio.toString("utf-8")).toBe(`AUDIO:并发测试文本编号${idx}`);
    }
  });

  it("immediately cancels a queued request on AbortSignal without leaking slots or blocking other waiters", async () => {
    const hubDir = makeTempDir("hub-tts-abort-queue-");
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let unblockFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      unblockFirst = resolve;
    });
    const fetchedTexts: string[] = [];

    const mockFetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: { text?: string } };
      const txt = body.input?.text ?? "";
      fetchedTexts.push(txt);
      if (txt === "第一条请求") {
        releaseFirst();
        await firstGate;
      }
      return buildDashScopeSseResponse([Buffer.from(`OK:${txt}`)]);
    };

    const service = new TtsService({
      hubDir,
      fetchImpl: mockFetch,
      maxUpstreamConcurrency: 1,
    });
    service.saveConfig({ enabled: true, apiKey: MOCK_API_KEY });

    // 1. Occupy the single upstream slot
    const p1 = service.synthesize({ text: "第一条请求", skipCache: true });
    await firstEntered;

    // 2. Queue second (abortable) and third (normal) requests
    const abortCtrl = new AbortController();
    const p2 = service.synthesize({
      text: "第二条被取消请求",
      skipCache: true,
      signal: abortCtrl.signal,
    });
    const p3 = service.synthesize({ text: "第三条正常请求", skipCache: true });

    // Abort p2 while p1 is still holding the slot — p2 must reject immediately before p1 finishes
    abortCtrl.abort(new Error("user cancelled"));
    await expect(p2).rejects.toMatchObject({
      status: 502,
      code: "TTS_UPSTREAM_ERROR",
    });

    // Release p1 -> p1 and p3 must both succeed, and p2 must never have hit upstream fetch
    unblockFirst();
    const [r1, r3] = await Promise.all([p1, p3]);
    expect(r1.audio.toString("utf-8")).toBe("OK:第一条请求");
    expect(r3.audio.toString("utf-8")).toBe("OK:第三条正常请求");
    expect(fetchedTexts).toEqual(["第一条请求", "第三条正常请求"]);

    // Verify slot was cleanly released and subsequent request works
    const r4 = await service.synthesize({ text: "第四条验证槽位", skipCache: true });
    expect(r4.audio.toString("utf-8")).toBe("OK:第四条验证槽位");
  });

  it("cleans up all .tmp.* files when saveConfig fails to rename over a directory (EISDIR)", () => {
    const hubDir = makeTempDir("hub-tts-save-fail-");
    const service = new TtsService({ hubDir });

    // Pre-create tts-config.json as a directory to trigger renameSync failure (EISDIR)
    fs.mkdirSync(service.configPath, { recursive: true });

    expect(() =>
      service.saveConfig({
        enabled: true,
        apiKey: MOCK_API_KEY,
      }),
    ).toThrow();

    const entries = fs.readdirSync(hubDir);
    const tmpFiles = entries.filter((name) => name.includes(".tmp.") || name.endsWith(".tmp"));
    expect(tmpFiles).toEqual([]);
  });
});
