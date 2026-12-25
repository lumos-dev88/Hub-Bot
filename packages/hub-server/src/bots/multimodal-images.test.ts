import { afterEach, describe, expect, it } from "bun:test";
import type { ServerWebSocket } from "bun";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpAdapter } from "../adapters/acp-adapter.js";
import { ClaudeAdapter } from "../adapters/claude-adapter.js";
import { CodexAdapter } from "../adapters/codex-adapter.js";
import { AppError } from "../core/http.js";
import { handleBotRoutes, handleBotWsMessage } from "../routes/bots.js";
import {
  MAX_CHAT_IMAGE_BYTES,
  detectImageMimeFromMagicBytes,
  resolveBotMediaFile,
  saveBotUploadedImage,
} from "./bot-media.js";
import { BotRuntimeManager } from "./manager.js";
import { BotStore } from "./store.js";
import type {
  AdapterStartContext,
  BotMessageImage,
  BotStreamEvent,
  PromptInput,
  WsBotSocketData,
} from "./types.js";

// Valid minimal magic-byte payloads
const SAMPLE_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const SAMPLE_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const SAMPLE_GIF89A = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00]);
const SAMPLE_GIF87A = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x37, 0x61, 0x01, 0x00, 0x01, 0x00]);
const SAMPLE_WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);
const SAMPLE_SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeExecutableBunMock(dir: string, name: string, jsBody: string): string {
  const jsPath = path.join(dir, `${name}.mjs`);
  const shPath = path.join(dir, name);
  fs.writeFileSync(jsPath, jsBody, { encoding: "utf8" });
  const script = `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`;
  fs.writeFileSync(shPath, script, { encoding: "utf8", mode: 0o755 });
  fs.chmodSync(shPath, 0o755);
  return shPath;
}

function createAdapterContext(workingDir: string): AdapterStartContext {
  return {
    botId: "bot-adapter-test",
    workingDir,
    config: { workingDir },
    log: () => {},
    logError: () => {},
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("HUB-10 — Multimodal image security storage, routes, messaging & three-adapter support", () => {
  it("sniffs PNG/JPEG/WebP/GIF magic bytes and blocks SVG, spoofed extensions, >8MB files, traversal & symlink escapes", async () => {
    expect(detectImageMimeFromMagicBytes(SAMPLE_PNG)).toBe("image/png");
    expect(detectImageMimeFromMagicBytes(SAMPLE_JPEG)).toBe("image/jpeg");
    expect(detectImageMimeFromMagicBytes(SAMPLE_WEBP)).toBe("image/webp");
    expect(detectImageMimeFromMagicBytes(SAMPLE_GIF89A)).toBe("image/gif");
    expect(detectImageMimeFromMagicBytes(SAMPLE_GIF87A)).toBe("image/gif");
    expect(detectImageMimeFromMagicBytes(SAMPLE_SVG)).toBeNull();
    expect(detectImageMimeFromMagicBytes(new TextEncoder().encode("not an image"))).toBeNull();
    expect(detectImageMimeFromMagicBytes(new Uint8Array(0))).toBeNull();

    const rootDir = makeTempDir("hub-media-guard-");
    const mediaDir = path.join(rootDir, "media");

    // 1. Valid save with 0700 dir / 0600 file permissions
    const saved = await saveBotUploadedImage(mediaDir, "bot-1", {
      bytes: SAMPLE_PNG,
      originalName: "../../evil/screenshot.png",
      declaredMime: "image/png",
    });
    expect(saved.mimeType).toBe("image/png");
    expect(saved.fileName).toMatch(/^img-[a-z0-9]+-[0-9a-f]{6}\.png$/);
    expect(saved.name).toBe("screenshot.png");
    expect(saved.url).toBe(`/api/bots/bot-1/media/${saved.fileName}`);
    expect(fs.statSync(mediaDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(mediaDir, saved.fileName)).mode & 0o777).toBe(0o600);

    // 2. Reject SVG by declaredMime or content
    await expect(
      saveBotUploadedImage(mediaDir, "bot-1", {
        bytes: SAMPLE_SVG,
        originalName: "icon.svg",
        declaredMime: "image/svg+xml",
      }),
    ).rejects.toThrow(AppError);

    // 3. Reject spoofed .png extension with text payload
    await expect(
      saveBotUploadedImage(mediaDir, "bot-1", {
        bytes: new TextEncoder().encode("<html>spoof</html>"),
        originalName: "fake.png",
        declaredMime: "image/png",
      }),
    ).rejects.toThrow(AppError);

    // 4. Reject >8MB image
    const oversized = new Uint8Array(MAX_CHAT_IMAGE_BYTES + 1);
    oversized.set(SAMPLE_PNG, 0);
    await expect(
      saveBotUploadedImage(mediaDir, "bot-1", { bytes: oversized, declaredMime: "image/png" }),
    ).rejects.toThrow(AppError);

    // 5. Reject empty bytes
    await expect(
      saveBotUploadedImage(mediaDir, "bot-1", { bytes: new Uint8Array(0), declaredMime: "image/png" }),
    ).rejects.toThrow(AppError);

    // 6. Reject traversal filenames & missing file
    await expect(resolveBotMediaFile(mediaDir, "../secret.png")).rejects.toThrow(AppError);
    await expect(resolveBotMediaFile(mediaDir, "sub/a.png")).rejects.toThrow(AppError);
    await expect(resolveBotMediaFile(mediaDir, "a..b.png")).rejects.toThrow(AppError);
    await expect(resolveBotMediaFile(mediaDir, "img-missing-abcdef.png")).rejects.toMatchObject({
      status: 404,
      code: "MEDIA_NOT_FOUND",
    });

    // 7. Reject symlink inside mediaDir pointing outside mediaDir
    const outsidePng = path.join(rootDir, "outside.png");
    fs.writeFileSync(outsidePng, SAMPLE_PNG, { mode: 0o600 });
    fs.symlinkSync(outsidePng, path.join(mediaDir, "img-escape-123456.png"));
    await expect(resolveBotMediaFile(mediaDir, "img-escape-123456.png")).rejects.toMatchObject({
      status: 400,
      code: "VALIDATION_ERROR",
    });
  });

  it("handles POST /api/bots/:botId/media (multipart + JSON dataUrl) and GET with strict security headers", async () => {
    const hubDir = makeTempDir("hub-media-http-");
    const store = new BotStore(hubDir);
    const manager = new BotRuntimeManager({ store, log: () => {}, logError: () => {} });

    try {
      const bot = store.createBot({ name: "MediaBot", tier: "worker", framework: "custom" });

      // 1. Multipart upload (PNG)
      const form = new FormData();
      form.append("file", new File([SAMPLE_PNG], "ui-bug.png", { type: "image/png" }));
      const mpRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/${bot.id}/media`, {
          method: "POST",
          body: form,
        }),
        `/bots/${bot.id}/media`,
        manager,
        "req_mp_1",
      );
      expect(mpRes?.status).toBe(201);
      const mpBody = (await mpRes!.json()) as { ok: boolean; data: { image: BotMessageImage } };
      expect(mpBody.ok).toBe(true);
      expect(mpBody.data.image.mimeType).toBe("image/png");
      expect(mpBody.data.image.name).toBe("ui-bug.png");
      expect(mpBody.data.image.sizeBytes).toBe(SAMPLE_PNG.byteLength);

      // 2. JSON dataUrl upload (WebP)
      const webpDataUrl = `data:image/webp;base64,${Buffer.from(SAMPLE_WEBP).toString("base64")}`;
      const jsonRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/${bot.id}/media`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ dataUrl: webpDataUrl, name: "diagram.webp" }),
        }),
        `/bots/${bot.id}/media`,
        manager,
        "req_json_1",
      );
      expect(jsonRes?.status).toBe(201);
      const jsonBody = (await jsonRes!.json()) as { ok: boolean; data: { image: BotMessageImage } };
      expect(jsonBody.data.image.mimeType).toBe("image/webp");
      expect(jsonBody.data.image.fileName.endsWith(".webp")).toBe(true);

      // 3. Reject SVG dataUrl
      const svgRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/${bot.id}/media`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            dataUrl: `data:image/svg+xml;base64,${Buffer.from(SAMPLE_SVG).toString("base64")}`,
          }),
        }),
        `/bots/${bot.id}/media`,
        manager,
        "req_svg_1",
      );
      expect(svgRes?.status).toBe(400);

      // 4. GET media returns binary + security headers
      const getRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/${bot.id}/media/${mpBody.data.image.fileName}`, {
          method: "GET",
        }),
        `/bots/${bot.id}/media/${mpBody.data.image.fileName}`,
        manager,
        "req_get_1",
      );
      expect(getRes?.status).toBe(200);
      expect(getRes?.headers.get("Content-Type")).toBe("image/png");
      expect(getRes?.headers.get("Cache-Control")).toBe("private, max-age=86400");
      expect(getRes?.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(getRes?.headers.get("Content-Security-Policy")).toBe("default-src 'none'");
      expect(getRes?.headers.get("X-Request-Id")).toBe("req_get_1");
      const downloaded = new Uint8Array(await getRes!.arrayBuffer());
      expect(Array.from(downloaded)).toEqual(Array.from(SAMPLE_PNG));

      // 5. GET missing file -> 404 MEDIA_NOT_FOUND; encoded traversal -> 400 VALIDATION_ERROR
      const missingRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/${bot.id}/media/img-missing-000000.png`, { method: "GET" }),
        `/bots/${bot.id}/media/img-missing-000000.png`,
        manager,
        "req_get_404",
      );
      expect(missingRes?.status).toBe(404);
      const missingJson = (await missingRes!.json()) as { error: { code: string } };
      expect(missingJson.error.code).toBe("MEDIA_NOT_FOUND");

      const travRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/${bot.id}/media/..%2F..%2Fbots.json`, { method: "GET" }),
        `/bots/${bot.id}/media/..%2F..%2Fbots.json`,
        manager,
        "req_get_trav",
      );
      expect(travRes?.status).toBe(400);
    } finally {
      await manager.stopAll();
    }
  });

  it("supports pure-image & text+image across test-message, chat/stream, queue & WS, enforces max-4 and cross-Bot isolation, and stores zero base64 in JSONL", async () => {
    const hubDir = makeTempDir("hub-media-chat-");
    const store = new BotStore(hubDir);

    const receivedInputs: PromptInput[] = [];
    let blockNextTurn = false;
    const releaseTurn: { fn: (() => void) | null } = { fn: null };

    const manager = new BotRuntimeManager({
      store,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input, onEvent) => {
          receivedInputs.push(input);
          if (blockNextTurn) {
            blockNextTurn = false;
            await new Promise<void>((r) => {
              releaseTurn.fn = r;
            });
          }
          const reply = `收到 ${input.images?.length ?? 0} 张图`;
          onEvent?.({ type: "delta", text: reply });
          onEvent?.({ type: "done", finalText: reply, sessionId: `sid-${bot.id}` });
          return { finalText: reply, sessionId: `sid-${bot.id}` };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const botA = store.createBot({ name: "BotA", tier: "leader", framework: "custom" });
      const botB = store.createBot({ name: "BotB", tier: "leader", framework: "custom" });

      const imgA1 = await manager.saveBotMedia(botA.id, { bytes: SAMPLE_PNG, originalName: "a1.png" });
      const imgA2 = await manager.saveBotMedia(botA.id, { bytes: SAMPLE_JPEG, originalName: "a2.jpg" });
      const imgB1 = await manager.saveBotMedia(botB.id, { bytes: SAMPLE_GIF89A, originalName: "b1.gif" });

      const turnStartEvents: BotStreamEvent[] = [];
      const unsub = manager.subscribeEvents(botA.id, (ev) => {
        if (ev.type === "turn_start") turnStartEvents.push(ev);
      });

      // 1. Pure-image via POST /test-message: timeline keeps empty text + images, adapter gets fallback text
      const pureRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/${botA.id}/test-message`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: "", images: [{ fileName: imgA1.fileName, name: "a1.png" }] }),
        }),
        `/bots/${botA.id}/test-message`,
        manager,
        "req_pure_1",
      );
      expect(pureRes?.status).toBe(200);
      expect(receivedInputs[0]?.text).toContain("请查看附带的图片。");
      expect(receivedInputs[0]?.images?.length).toBe(1);
      expect(receivedInputs[0]?.images?.[0]?.filePath).toContain(imgA1.fileName);

      // Verify persisted message has empty text, metadata images, and ZERO base64 / filePath in JSONL
      const persisted = store.listMessages(botA.id, 10);
      expect(persisted[0]?.role).toBe("user");
      expect(persisted[0]?.text).toBe("");
      expect(persisted[0]?.images?.[0]?.fileName).toBe(imgA1.fileName);
      expect((persisted[0]?.images?.[0] as unknown as Record<string, unknown>)?.filePath).toBeUndefined();
      const rawJsonl = fs.readFileSync(path.join(store.botDir(botA.id), "messages.jsonl"), "utf8");
      expect(rawJsonl).not.toContain("base64");
      expect(rawJsonl).not.toContain("filePath");
      expect(turnStartEvents[0]?.type === "turn_start" && turnStartEvents[0].userMessage?.images?.[0]?.fileName).toBe(
        imgA1.fileName,
      );

      // 2. Validation: empty text + no images -> 400; >4 images -> 400; cross-Bot image -> 404 MEDIA_NOT_FOUND
      const emptyRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/${botA.id}/test-message`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: "   ", images: [] }),
        }),
        `/bots/${botA.id}/test-message`,
        manager,
        "req_empty",
      );
      expect(emptyRes?.status).toBe(400);

      const fiveRefs = Array.from({ length: 5 }, () => ({ fileName: imgA1.fileName }));
      const tooManyRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/${botA.id}/chat/stream`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: "看图", images: fiveRefs }),
        }),
        `/bots/${botA.id}/chat/stream`,
        manager,
        "req_5imgs",
      );
      expect(tooManyRes?.status).toBe(400);

      const crossBotRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/${botA.id}/chat/stream`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: "偷看隔壁Bot图", images: [{ fileName: imgB1.fileName }] }),
        }),
        `/bots/${botA.id}/chat/stream`,
        manager,
        "req_cross",
      );
      expect(crossBotRes?.status).toBe(404);
      const crossJson = (await crossBotRes!.json()) as { error: { code: string } };
      expect(crossJson.error.code).toBe("MEDIA_NOT_FOUND");

      // 3. Valid POST /chat/stream with text + image
      const streamRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/${botA.id}/chat/stream`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: "对比两张图", images: [{ fileName: imgA1.fileName }, { fileName: imgA2.fileName }] }),
        }),
        `/bots/${botA.id}/chat/stream`,
        manager,
        "req_stream_ok",
      );
      expect(streamRes?.status).toBe(200);
      const sseText = await streamRes!.text();
      expect(sseText).toContain("收到 2 张图");
      expect(receivedInputs[1]?.images?.length).toBe(2);

      // 4. POST /queue & WS send while busy preserve images and drain cleanly
      blockNextTurn = true;
      const blockingPromise = manager.dispatchPrompt(botA.id, "阻塞回合", "dashboard", "user");
      await new Promise((r) => setTimeout(r, 20));

      const queueRes = await handleBotRoutes(
        new Request(`http://127.0.0.1/api/bots/${botA.id}/queue`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: "", images: [{ fileName: imgA2.fileName, name: "a2.jpg" }] }),
        }),
        `/bots/${botA.id}/queue`,
        manager,
        "req_q_img",
      );
      expect(queueRes?.status).toBe(201);
      const qJson = (await queueRes!.json()) as { data: { item?: { images?: BotMessageImage[] } } };
      expect(qJson.data.item?.images?.[0]?.fileName).toBe(imgA2.fileName);

      // WS send with pure image + error checks
      const wsSent: Array<Record<string, unknown>> = [];
      const fakeWs = {
        data: { botId: botA.id },
        send: (payload: string) => wsSent.push(JSON.parse(payload) as Record<string, unknown>),
        close: () => {},
      } as unknown as ServerWebSocket<WsBotSocketData>;

      handleBotWsMessage(fakeWs, JSON.stringify({ type: "send", text: "", images: [] }), manager);
      expect(wsSent.at(-1)?.code).toBe("EMPTY_MESSAGE");

      handleBotWsMessage(fakeWs, JSON.stringify({ type: "send", text: "太多图", images: fiveRefs }), manager);
      expect(wsSent.at(-1)?.code).toBe("VALIDATION_ERROR");

      handleBotWsMessage(
        fakeWs,
        JSON.stringify({ type: "send", text: "", images: [{ fileName: imgA1.fileName }] }),
        manager,
      );
      // Wait briefly for async resolveBotMessageImages inside WS handler
      const wsDeadline = Date.now() + 1000;
      while (manager.getBotQueueState(botA.id).items.length < 2 && Date.now() < wsDeadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(manager.getBotQueueState(botA.id).items[1]?.images?.[0]?.fileName).toBe(imgA1.fileName);

      // Release blocking turn and verify both queued image turns execute
      releaseTurn.fn?.();
      await blockingPromise;
      const drainDeadline = Date.now() + 2000;
      while (receivedInputs.length < 5 && Date.now() < drainDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(receivedInputs[3]?.images?.[0]?.fileName).toBe(imgA2.fileName);
      expect(receivedInputs[4]?.images?.[0]?.fileName).toBe(imgA1.fileName);
      unsub();
    } finally {
      await manager.stopAll();
    }
  });

  it("AcpAdapter parses promptCapabilities (camelCase & snake_case) and sends native image ContentBlocks or degrades to local path when image=false", async () => {
    const tmpDir = makeTempDir("hub-acp-img-");
    const imgPath = path.join(tmpDir, "red.png");
    fs.writeFileSync(imgPath, SAMPLE_PNG, { mode: 0o600 });

    const captureTrue = path.join(tmpDir, "acp-true.json");
    const mockAcpTrue = writeExecutableBunMock(
      tmpDir,
      "mock-acp-true",
      `
      import fs from "node:fs";
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: { promptCapabilities: { image: true, audio: false, embeddedContext: true } }
            }
          }) + "\\n");
        } else if (msg.method === "session/new") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-s-1" } }) + "\\n");
        } else if (msg.method === "session/prompt") {
          fs.writeFileSync(${JSON.stringify(captureTrue)}, JSON.stringify(msg.params));
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Red" } } }
          }) + "\\n");
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
        }
      });
      `,
    );

    const adapterTrue = new AcpAdapter({
      framework: "antigravity",
      command: mockAcpTrue,
      args: () => ["acp"],
    });
    try {
      await adapterTrue.start(createAdapterContext(tmpDir));
      expect(adapterTrue.health().promptCapabilities).toEqual({
        image: true,
        audio: false,
        embeddedContext: true,
      });

      const res = await adapterTrue.sendPrompt({
        text: "请描述颜色",
        images: [
          {
            id: "img-1",
            fileName: "red.png",
            mimeType: "image/png",
            sizeBytes: SAMPLE_PNG.byteLength,
            url: "/api/bots/b1/media/red.png",
            filePath: imgPath,
          },
        ],
      });
      expect(res.finalText).toBe("Red");
      const sent = JSON.parse(fs.readFileSync(captureTrue, "utf8")) as {
        prompt: Array<{ type: string; text?: string; mimeType?: string; data?: string }>;
      };
      expect(sent.prompt.length).toBe(2);
      expect(sent.prompt[0]).toEqual({ type: "text", text: "请描述颜色" });
      expect(sent.prompt[1]?.type).toBe("image");
      expect(sent.prompt[1]?.mimeType).toBe("image/png");
      expect(sent.prompt[1]?.data).toBe(Buffer.from(SAMPLE_PNG).toString("base64"));
      expect(sent.prompt[1]?.data?.startsWith("data:")).toBe(false);
    } finally {
      await adapterTrue.stop();
    }

    // Now test snake_case prompt_capabilities.image === false fallback
    const captureFalse = path.join(tmpDir, "acp-false.json");
    const mockAcpFalse = writeExecutableBunMock(
      tmpDir,
      "mock-acp-false",
      `
      import fs from "node:fs";
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: 1,
              agent_capabilities: { prompt_capabilities: { image: false, embedded_context: true } }
            }
          }) + "\\n");
        } else if (msg.method === "session/new") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-s-2" } }) + "\\n");
        } else if (msg.method === "session/prompt") {
          fs.writeFileSync(${JSON.stringify(captureFalse)}, JSON.stringify(msg.params));
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", output: "fallback-ok" } }) + "\\n");
        }
      });
      `,
    );

    const adapterFalse = new AcpAdapter({
      framework: "antigravity",
      command: mockAcpFalse,
      args: () => ["acp"],
    });
    try {
      await adapterFalse.start(createAdapterContext(tmpDir));
      expect(adapterFalse.health().promptCapabilities).toEqual({
        image: false,
        embeddedContext: true,
      });

      await adapterFalse.sendPrompt({
        text: "看看这张图",
        images: [
          {
            id: "img-1",
            fileName: "red.png",
            mimeType: "image/png",
            sizeBytes: SAMPLE_PNG.byteLength,
            url: "/api/bots/b1/media/red.png",
            filePath: imgPath,
          },
        ],
      });
      const sent = JSON.parse(fs.readFileSync(captureFalse, "utf8")) as {
        prompt: Array<{ type: string; text?: string }>;
      };
      expect(sent.prompt.length).toBe(1);
      expect(sent.prompt[0]?.type).toBe("text");
      expect(sent.prompt[0]?.text).toContain(`[附带图片（当前 ACP 服务端未声明图片能力）：${imgPath}]`);
    } finally {
      await adapterFalse.stop();
    }
  });

  it("CodexAdapter passes -i <filePath> on both initial and resume turns (before --json and prompt), and ClaudeAdapter adds deduplicated --add-dir + Read path hints", async () => {
    const tmpDir = makeTempDir("hub-cli-adapters-img-");
    const workDir = path.join(tmpDir, "repo");
    const mediaDir = path.join(tmpDir, "media");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(mediaDir, { recursive: true });
    const img1 = path.join(mediaDir, "img-1.png");
    const img2 = path.join(mediaDir, "img-2.jpg");
    fs.writeFileSync(img1, SAMPLE_PNG, { mode: 0o600 });
    fs.writeFileSync(img2, SAMPLE_JPEG, { mode: 0o600 });

    const imageInputs = [
      {
        id: "img-1",
        fileName: "img-1.png",
        mimeType: "image/png" as const,
        sizeBytes: SAMPLE_PNG.byteLength,
        url: "/api/bots/b/media/img-1.png",
        filePath: img1,
      },
      {
        id: "img-2",
        fileName: "img-2.jpg",
        mimeType: "image/jpeg" as const,
        sizeBytes: SAMPLE_JPEG.byteLength,
        url: "/api/bots/b/media/img-2.jpg",
        filePath: img2,
      },
    ];

    // 1. CodexAdapter: initial + resume
    const codexLog = path.join(tmpDir, "codex-calls.jsonl");
    const mockCodex = writeExecutableBunMock(
      tmpDir,
      "mock-codex",
      `
      import fs from "node:fs";
      fs.appendFileSync(${JSON.stringify(codexLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
      process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "codex-thread-99" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "codex-ok" } }) + "\\n");
      `,
    );

    const codex = new CodexAdapter(mockCodex);
    await codex.start(createAdapterContext(workDir));
    await codex.sendPrompt({ text: "首轮看图", images: imageInputs });
    await codex.sendPrompt({ text: "续轮看图", images: [imageInputs[0]!] });

    const codexCalls = fs
      .readFileSync(codexLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(codexCalls.length).toBe(2);

    // Initial call
    const firstArgv = codexCalls[0]!;
    expect(firstArgv[0]).toBe("exec");
    expect(firstArgv.indexOf("-i")).toBeGreaterThan(0);
    expect(firstArgv.indexOf("-i")).toBeLessThan(firstArgv.indexOf("--json"));
    expect(firstArgv.indexOf(img1)).toBeGreaterThan(0);
    expect(firstArgv.indexOf(img2)).toBeGreaterThan(0);
    expect(firstArgv.at(-1)).toBe("首轮看图");

    // Resume call
    const secondArgv = codexCalls[1]!;
    expect(secondArgv.slice(0, 4)).toEqual(["exec", "resume", "codex-thread-99", "--all"]);
    const resumeImgFlagIdx = secondArgv.indexOf("-i");
    expect(resumeImgFlagIdx).toBeGreaterThan(3);
    expect(secondArgv[resumeImgFlagIdx + 1]).toBe(img1);
    expect(resumeImgFlagIdx).toBeLessThan(secondArgv.indexOf("--json"));
    expect(secondArgv.at(-1)).toBe("续轮看图");

    // 2. ClaudeAdapter: deduplicated --add-dir + prompt path hint
    const claudeCapture = path.join(tmpDir, "claude-argv.json");
    const mockClaude = writeExecutableBunMock(
      tmpDir,
      "mock-claude",
      `
      import fs from "node:fs";
      fs.writeFileSync(${JSON.stringify(claudeCapture)}, JSON.stringify(process.argv.slice(2)));
      process.stdout.write(JSON.stringify({ type: "system", session_id: "claude-s-1" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "result", session_id: "claude-s-1", result: "claude-ok" }) + "\\n");
      `,
    );

    const claude = new ClaudeAdapter(mockClaude);
    await claude.start(createAdapterContext(workDir));
    await claude.sendPrompt({ text: "分析这两张截图", images: imageInputs });

    const claudeArgv = JSON.parse(fs.readFileSync(claudeCapture, "utf8")) as string[];
    const addDirIndices = claudeArgv
      .map((arg, idx) => (arg === "--add-dir" ? idx : -1))
      .filter((idx) => idx >= 0);
    const addedDirs = addDirIndices.map((idx) => claudeArgv[idx + 1]);
    expect(addedDirs).toEqual([mediaDir]); // deduplicated!
    expect(addDirIndices[0]).toBeLessThan(claudeArgv.indexOf("--output-format"));
    const finalPrompt = claudeArgv.at(-1) ?? "";
    expect(finalPrompt).toContain("分析这两张截图");
    expect(finalPrompt).toContain("用户附带了 2 张图片，请使用 Read 工具查看");
    expect(finalPrompt).toContain(`- ${img1}`);
    expect(finalPrompt).toContain(`- ${img2}`);
  });
});
