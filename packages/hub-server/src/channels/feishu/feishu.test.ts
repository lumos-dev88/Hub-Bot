import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FeishuBotCredentials } from "../../bots/types.js";
import { MediaSizeLimitError } from "../../core/media-guard.js";
import type { ChannelReplySink } from "../contract.js";
import {
  BotFeishuRunner,
  FEISHU_DEDUP_CAPACITY,
  resolveReceiveIdType,
  type FeishuImClient,
  type FeishuInboundEventHandler,
  type FeishuReceiveIdType,
  type FeishuSdkBundle,
} from "./index.js";

interface SentMessageRecord {
  receiveIdType: FeishuReceiveIdType;
  receiveId: string;
  msgType: string;
  content: Record<string, unknown>;
}

interface UploadedImageRecord {
  imageType: "message" | "avatar";
  bytes: number;
  imageKey: string;
}

interface UploadedFileRecord {
  fileType: string;
  fileName: string;
  bytes: number;
  fileKey: string;
}

interface MockFeishuHarness {
  bundle: FeishuSdkBundle;
  sentMessages: SentMessageRecord[];
  uploadedImages: UploadedImageRecord[];
  uploadedFiles: UploadedFileRecord[];
  resourceFixtures: Map<string, Buffer | ((filePath: string) => Promise<void>)>;
  emitRaw: (event: Record<string, unknown>) => Promise<void>;
  /** Fires the captured callback directly, bypassing `stopWs` closure check to simulate a leaky socket. */
  emitLeakySocketRaw: (event: Record<string, unknown>) => Promise<void>;
  isStopped: () => boolean;
  failNextSendWith: (err: Error) => void;
}

function createMockFeishuHarness(): MockFeishuHarness {
  const sentMessages: SentMessageRecord[] = [];
  const uploadedImages: UploadedImageRecord[] = [];
  const uploadedFiles: UploadedFileRecord[] = [];
  const resourceFixtures = new Map<string, Buffer | ((filePath: string) => Promise<void>)>();

  let handler: FeishuInboundEventHandler | null = null;
  let stopped = false;
  let nextSendError: Error | null = null;
  let imgSeq = 0;
  let fileSeq = 0;

  const client: FeishuImClient = {
    im: {
      v1: {
        message: {
          async create(payload) {
            if (nextSendError) {
              const err = nextSendError;
              nextSendError = null;
              throw err;
            }
            sentMessages.push({
              receiveIdType: payload.params.receive_id_type,
              receiveId: payload.data.receive_id,
              msgType: payload.data.msg_type,
              content: JSON.parse(payload.data.content) as Record<string, unknown>,
            });
            return { code: 0 };
          },
        },
        image: {
          async create(payload) {
            const imageKey = `img_mock_${++imgSeq}`;
            uploadedImages.push({
              imageType: payload.data.image_type,
              bytes: payload.data.image.byteLength,
              imageKey,
            });
            return { image_key: imageKey };
          },
        },
        file: {
          async create(payload) {
            const fileKey = `file_mock_${++fileSeq}`;
            uploadedFiles.push({
              fileType: payload.data.file_type,
              fileName: payload.data.file_name,
              bytes: payload.data.file.byteLength,
              fileKey,
            });
            return { file_key: fileKey };
          },
        },
        messageResource: {
          async get(payload) {
            const key = `${payload.path.message_id}:${payload.path.file_key}`;
            const fixture =
              resourceFixtures.get(key) ?? resourceFixtures.get(payload.path.file_key);
            if (!fixture) {
              throw new Error(`missing resource fixture for ${key}`);
            }
            return {
              async writeFile(filePath: string) {
                if (typeof fixture === "function") {
                  await fixture(filePath);
                } else {
                  await fs.promises.writeFile(filePath, fixture);
                }
              },
            };
          },
        },
      },
    },
  };

  const bundle: FeishuSdkBundle = {
    client,
    async startWs(onReceiveMessage) {
      stopped = false;
      handler = onReceiveMessage;
    },
    stopWs() {
      stopped = true;
    },
  };

  return {
    bundle,
    sentMessages,
    uploadedImages,
    uploadedFiles,
    resourceFixtures,
    async emitRaw(event) {
      if (stopped || !handler) return;
      await handler(event);
    },
    async emitLeakySocketRaw(event) {
      if (!handler) return;
      await handler(event);
    },
    isStopped: () => stopped,
    failNextSendWith(err: Error) {
      nextSendError = err;
    },
  };
}

function makeCreds(appId: string, domain?: "feishu" | "lark"): FeishuBotCredentials {
  return {
    appId,
    appSecret: `secret-${appId}`,
    domain,
    savedAt: "2026-12-24T00:00:00.000Z",
  };
}

function makeFeishuEvent(params: {
  messageId: string;
  senderOpenId: string;
  chatId: string;
  chatType?: "p2p" | "group";
  messageType?: string;
  content: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    sender: {
      sender_type: "user",
      sender_id: {
        open_id: params.senderOpenId,
      },
    },
    message: {
      message_id: params.messageId,
      chat_id: params.chatId,
      chat_type: params.chatType ?? "p2p",
      message_type: params.messageType ?? "text",
      content: JSON.stringify(params.content),
    },
  };
}

describe("BotFeishuRunner (per-Bot isolated SDK WebSocket runner)", () => {
  let tmpRoot = "";

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hub-feishu-runner-test-"));
  });

  afterEach(() => {
    if (tmpRoot) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("1) concurrent multi-Bot runners never cross-talk on inbound, replySink, lastTarget, or mediaDir", async () => {
    const harnessA = createMockFeishuHarness();
    const harnessB = createMockFeishuHarness();
    const mediaDirA = path.join(tmpRoot, "bot-a", "media");
    const mediaDirB = path.join(tmpRoot, "bot-b", "media");

    const receivedA: Array<{ senderId: string; text: string; replySink: ChannelReplySink }> = [];
    const receivedB: Array<{ senderId: string; text: string; replySink: ChannelReplySink }> = [];
    const seenCreds: FeishuBotCredentials[] = [];

    const runnerA = new BotFeishuRunner({
      botId: "bot-a",
      getCredentials: () => makeCreds("cli_app_a", "feishu"),
      getAllowlist: () => [],
      mediaDir: mediaDirA,
      onInboundMessage: async (senderId, text, replySink) => {
        receivedA.push({ senderId, text, replySink });
      },
      log: () => {},
      logError: () => {},
      sdkFactory: (creds) => {
        seenCreds.push(creds);
        return harnessA.bundle;
      },
    });

    const runnerB = new BotFeishuRunner({
      botId: "bot-b",
      getCredentials: () => makeCreds("cli_app_b", "lark"),
      getAllowlist: () => [],
      mediaDir: mediaDirB,
      onInboundMessage: async (senderId, text, replySink) => {
        receivedB.push({ senderId, text, replySink });
      },
      log: () => {},
      logError: () => {},
      sdkFactory: (creds) => {
        seenCreds.push(creds);
        return harnessB.bundle;
      },
    });

    await Promise.all([runnerA.start(), runnerB.start()]);
    expect(runnerA.status).toEqual({ connected: true, detail: "feishu-ws" });
    expect(runnerB.status).toEqual({ connected: true, detail: "lark-ws" });
    expect(seenCreds.map((c) => c.appId)).toEqual(["cli_app_a", "cli_app_b"]);

    harnessA.resourceFixtures.set("img_a_1", Buffer.from("PNG_BOT_A"));
    harnessB.resourceFixtures.set("img_b_1", Buffer.from("PNG_BOT_B"));

    await Promise.all([
      harnessA.emitRaw(
        makeFeishuEvent({
          messageId: "om_shared_id_1",
          senderOpenId: "ou_alice",
          chatId: "oc_p2p_alice",
          chatType: "p2p",
          messageType: "image",
          content: { image_key: "img_a_1" },
        }),
      ),
      harnessB.emitRaw(
        makeFeishuEvent({
          messageId: "om_shared_id_1",
          senderOpenId: "ou_bob",
          chatId: "oc_group_team_b",
          chatType: "group",
          messageType: "image",
          content: { image_key: "img_b_1" },
        }),
      ),
    ]);

    // Notice even identical message_id across two different bots does NOT collide!
    expect(receivedA).toHaveLength(1);
    expect(receivedB).toHaveLength(1);
    expect(receivedA[0]!.senderId).toBe("ou_alice");
    expect(receivedB[0]!.senderId).toBe("ou_bob");
    expect(receivedA[0]!.text).toContain(mediaDirA);
    expect(receivedA[0]!.text).not.toContain(mediaDirB);
    expect(receivedB[0]!.text).toContain(mediaDirB);
    expect(receivedB[0]!.text).not.toContain(mediaDirA);

    // Reply via each bot's replySink and proactive sendText() without `to` (uses isolated lastTarget)
    await receivedA[0]!.replySink("reply from A");
    await receivedB[0]!.replySink("reply from B");
    await runnerA.sendText("proactive from A");
    await runnerB.sendText("proactive from B");

    expect(harnessA.sentMessages).toEqual([
      {
        receiveIdType: "open_id",
        receiveId: "ou_alice",
        msgType: "text",
        content: { text: "reply from A" },
      },
      {
        receiveIdType: "open_id",
        receiveId: "ou_alice",
        msgType: "text",
        content: { text: "proactive from A" },
      },
    ]);
    expect(harnessB.sentMessages).toEqual([
      {
        receiveIdType: "chat_id",
        receiveId: "oc_group_team_b",
        msgType: "text",
        content: { text: "reply from B" },
      },
      {
        receiveIdType: "chat_id",
        receiveId: "oc_group_team_b",
        msgType: "text",
        content: { text: "proactive from B" },
      },
    ]);

    // Stopping runnerA leaves runnerB fully operational
    await runnerA.stop();
    expect(runnerA.status.connected).toBe(false);
    expect(runnerB.status.connected).toBe(true);

    await harnessB.emitRaw(
      makeFeishuEvent({
        messageId: "om_b_2",
        senderOpenId: "ou_bob",
        chatId: "oc_group_team_b",
        chatType: "group",
        content: { text: "still alive" },
      }),
    );
    expect(receivedB).toHaveLength(2);
    expect(receivedB[1]!.text).toBe("still alive");

    await runnerB.stop();
  });

  test("2) parses text, post (rich text + embedded image_key), image, file, media, audio+ASR, dedup, and enforces mediaDir containment", async () => {
    const harness = createMockFeishuHarness();
    const mediaDir = path.join(tmpRoot, "bot-parse", "media");
    const inbound: string[] = [];

    const runner = new BotFeishuRunner({
      botId: "bot-parse",
      getCredentials: () => makeCreds("cli_parse"),
      getAllowlist: () => [],
      mediaDir,
      resolveAsr: async (audioPath) => {
        expect(audioPath.startsWith(mediaDir)).toBe(true);
        return "你好飞书语音";
      },
      onInboundMessage: async (_sender, text) => {
        inbound.push(text);
      },
      log: () => {},
      logError: () => {},
      sdkFactory: () => harness.bundle,
    });

    await runner.start();

    // 2a. text + duplicate message_id ring dedup
    const textEv = makeFeishuEvent({
      messageId: "om_text_1",
      senderOpenId: "ou_u1",
      chatId: "oc_c1",
      content: { text: "Hello Feishu" },
    });
    await harness.emitRaw(textEv);
    await harness.emitRaw(textEv); // duplicate must be dropped
    expect(inbound).toEqual(["Hello Feishu"]);

    // 2b. post (locale-wrapped rich text with title, paragraph text, link, @mention, and embedded image_key)
    harness.resourceFixtures.set("img_post_embedded", Buffer.from("POST_IMAGE_DATA"));
    await harness.emitRaw(
      makeFeishuEvent({
        messageId: "om_post_1",
        senderOpenId: "ou_u1",
        chatId: "oc_c1",
        messageType: "post",
        content: {
          zh_cn: {
            title: "线上告警排查",
            content: [
              [
                { tag: "text", text: "请协助查看 " },
                { tag: "a", text: "监控面板", href: "https://example.com/dash" },
                { tag: "text", text: " " },
                { tag: "at", user_id: "ou_oncall", user_name: "值班同学" },
              ],
              [
                { tag: "img", image_key: "img_post_embedded" },
                { tag: "text", text: "第二段说明" },
              ],
            ],
          },
        },
      }),
    );

    expect(inbound).toHaveLength(2);
    const postLines = inbound[1]!.split("\n");
    expect(postLines[0]).toBe("线上告警排查");
    expect(postLines[1]).toBe("请协助查看 监控面板 (https://example.com/dash) @值班同学");
    expect(postLines[2]).toStartWith(`[图片] ${mediaDir}${path.sep}`);
    expect(postLines[3]).toBe("第二段说明");
    const downloadedPostImg = postLines[2]!.replace("[图片] ", "");
    expect(fs.readFileSync(downloadedPostImg, "utf-8")).toBe("POST_IMAGE_DATA");

    // 2c. file with path-traversal filename attempt -> sanitized strictly inside mediaDir
    harness.resourceFixtures.set("file_report_1", Buffer.from("PDF_BYTES"));
    await harness.emitRaw(
      makeFeishuEvent({
        messageId: "om_file_1",
        senderOpenId: "ou_u1",
        chatId: "oc_c1",
        messageType: "file",
        content: { file_key: "file_report_1", file_name: "../../etc/passwd" },
      }),
    );
    expect(inbound).toHaveLength(3);
    expect(inbound[2]).toStartWith(`[文件] ${mediaDir}${path.sep}`);
    const savedFilePath = inbound[2]!.replace("[文件] ", "");
    expect(path.dirname(fs.realpathSync(savedFilePath))).toBe(fs.realpathSync(mediaDir));

    // 2d. symlink escape attempt during writeFile -> blocked by assertRealPathInsideDir & fallback tag returned
    const outsideTarget = path.join(tmpRoot, "outside-secret.txt");
    fs.writeFileSync(outsideTarget, "SECRET");
    harness.resourceFixtures.set("file_symlink_escape", async (destPath: string) => {
      await fs.promises.symlink(outsideTarget, destPath);
    });
    await harness.emitRaw(
      makeFeishuEvent({
        messageId: "om_file_escape",
        senderOpenId: "ou_u1",
        chatId: "oc_c1",
        messageType: "file",
        content: { file_key: "file_symlink_escape", file_name: "evil.txt" },
      }),
    );
    expect(inbound).toHaveLength(4);
    expect(inbound[3]).toBe("[文件: evil.txt]");
    // Outside target must remain untouched while symlink in mediaDir was unlinked
    expect(fs.readFileSync(outsideTarget, "utf-8")).toBe("SECRET");

    // 2e. media & audio + ASR
    harness.resourceFixtures.set("media_vid_1", Buffer.from("MP4_DATA"));
    harness.resourceFixtures.set("audio_voice_1", Buffer.from("OPUS_DATA"));
    await harness.emitRaw(
      makeFeishuEvent({
        messageId: "om_media_1",
        senderOpenId: "ou_u1",
        chatId: "oc_c1",
        messageType: "media",
        content: { file_key: "media_vid_1", file_name: "clip.mp4" },
      }),
    );
    await harness.emitRaw(
      makeFeishuEvent({
        messageId: "om_audio_1",
        senderOpenId: "ou_u1",
        chatId: "oc_c1",
        messageType: "audio",
        content: { file_key: "audio_voice_1" },
      }),
    );
    expect(inbound[4]).toStartWith(`[媒体] ${mediaDir}${path.sep}`);
    expect(inbound[5]).toBe("[语音] 你好飞书语音");

    // 2f. Ring buffer capacity = 300 eviction check
    for (let i = 0; i < FEISHU_DEDUP_CAPACITY; i++) {
      await harness.emitRaw(
        makeFeishuEvent({
          messageId: `om_ring_${i}`,
          senderOpenId: "ou_u1",
          chatId: "oc_c1",
          content: { text: `ring-${i}` },
        }),
      );
    }
    const countBeforeReplay = inbound.length;
    // om_text_1 was pushed > 300 messages ago so it has been evicted from ring buffer
    await harness.emitRaw(textEv);
    expect(inbound.length).toBe(countBeforeReplay + 1);

    await runner.stop();
  });

  test("3) allowlist: empty list allows all; non-empty list enforces p2p senderId and group chatId/senderId", async () => {
    const harness = createMockFeishuHarness();
    let allowlist: string[] = [];
    const inbound: Array<{ senderId: string; text: string }> = [];

    const runner = new BotFeishuRunner({
      botId: "bot-acl",
      getCredentials: () => makeCreds("cli_acl"),
      getAllowlist: () => allowlist,
      mediaDir: path.join(tmpRoot, "bot-acl", "media"),
      onInboundMessage: async (senderId, text) => {
        inbound.push({ senderId, text });
      },
      log: () => {},
      logError: () => {},
      sdkFactory: () => harness.bundle,
    });

    await runner.start();

    // Empty allowlist -> allows direct & group
    await harness.emitRaw(
      makeFeishuEvent({
        messageId: "om_acl_1",
        senderOpenId: "ou_stranger",
        chatId: "oc_p2p_stranger",
        chatType: "p2p",
        content: { text: "open-direct" },
      }),
    );
    expect(inbound.map((m) => m.text)).toEqual(["open-direct"]);

    // Non-empty allowlist: allow specific user `ou_owner` and specific group `oc_trusted_group`
    allowlist = ["ou_owner", "oc_trusted_group"];

    // Blocked p2p from unlisted user (even if p2p chatId matches a listed group id, p2p checks senderId!)
    await harness.emitRaw(
      makeFeishuEvent({
        messageId: "om_acl_2",
        senderOpenId: "ou_attacker",
        chatId: "oc_trusted_group",
        chatType: "p2p",
        content: { text: "blocked-p2p" },
      }),
    );

    // Allowed p2p from listed user `ou_owner`
    await harness.emitRaw(
      makeFeishuEvent({
        messageId: "om_acl_3",
        senderOpenId: "ou_owner",
        chatId: "oc_p2p_owner",
        chatType: "p2p",
        content: { text: "allowed-p2p" },
      }),
    );

    // Allowed group message in `oc_trusted_group` from any group member
    await harness.emitRaw(
      makeFeishuEvent({
        messageId: "om_acl_4",
        senderOpenId: "ou_colleague",
        chatId: "oc_trusted_group",
        chatType: "group",
        content: { text: "allowed-by-chat" },
      }),
    );

    // Allowed group message in unlisted group when senderId (`ou_owner`) is in allowlist
    await harness.emitRaw(
      makeFeishuEvent({
        messageId: "om_acl_5",
        senderOpenId: "ou_owner",
        chatId: "oc_other_group",
        chatType: "group",
        content: { text: "allowed-by-sender-in-group" },
      }),
    );

    // Blocked group message when neither chatId nor senderId is in allowlist
    await harness.emitRaw(
      makeFeishuEvent({
        messageId: "om_acl_6",
        senderOpenId: "ou_stranger",
        chatId: "oc_untrusted_group",
        chatType: "group",
        content: { text: "blocked-group" },
      }),
    );

    expect(inbound.map((m) => m.text)).toEqual([
      "open-direct",
      "allowed-p2p",
      "allowed-by-chat",
      "allowed-by-sender-in-group",
    ]);

    await runner.stop();
  });

  test("4) sendText/sendFile target prefix routing, network retry, image vs file upload, size limit, and stop() message shielding", async () => {
    expect(resolveReceiveIdType("oc_chat123")).toBe("chat_id");
    expect(resolveReceiveIdType("ou_open123")).toBe("open_id");
    expect(resolveReceiveIdType("on_union123")).toBe("union_id");
    expect(resolveReceiveIdType("custom_target")).toBe("chat_id");

    const harness = createMockFeishuHarness();
    const inbound: string[] = [];

    const runner = new BotFeishuRunner({
      botId: "bot-out",
      getCredentials: () => makeCreds("cli_out"),
      getAllowlist: () => [],
      mediaDir: path.join(tmpRoot, "bot-out", "media"),
      sendRetryDelayMs: 5,
      onInboundMessage: async (_sender, text) => {
        inbound.push(text);
      },
      log: () => {},
      logError: () => {},
      sdkFactory: () => harness.bundle,
    });

    await runner.start();

    // Target prefix routing + transient network error retry
    harness.failNextSendWith(new Error("read ECONNRESET"));
    await runner.sendText("hello open", "ou_user_1");
    await runner.sendText("hello chat", "oc_chat_1");
    await runner.sendText("hello union", "on_union_1");
    await runner.sendText("hello default", "misc_id");

    expect(harness.sentMessages.map((m) => [m.receiveIdType, m.receiveId, m.msgType])).toEqual([
      ["open_id", "ou_user_1", "text"],
      ["chat_id", "oc_chat_1", "text"],
      ["union_id", "on_union_1", "text"],
      ["chat_id", "misc_id", "text"],
    ]);

    // sendFile: image (.png/.webp) -> im.v1.image.create + msg_type:"image"
    const imgPath = path.join(tmpRoot, "diagram.webp");
    fs.writeFileSync(imgPath, Buffer.from("WEBP_IMAGE_CONTENT"));
    await runner.sendFile(imgPath, "ou_user_1");

    expect(harness.uploadedImages).toHaveLength(1);
    expect(harness.uploadedImages[0]!.imageType).toBe("message");
    expect(harness.sentMessages.at(-1)).toEqual({
      receiveIdType: "open_id",
      receiveId: "ou_user_1",
      msgType: "image",
      content: { image_key: "img_mock_1" },
    });

    // sendFile: ordinary file (.pdf) -> im.v1.file.create + msg_type:"file"
    const docPath = path.join(tmpRoot, "spec.pdf");
    fs.writeFileSync(docPath, Buffer.from("PDF_DOCUMENT_CONTENT"));
    await runner.sendFile(docPath, "oc_chat_1");

    expect(harness.uploadedFiles).toHaveLength(1);
    expect(harness.uploadedFiles[0]!.fileName).toBe("spec.pdf");
    expect(harness.uploadedFiles[0]!.fileType).toBe("stream");
    expect(harness.sentMessages.at(-1)).toEqual({
      receiveIdType: "chat_id",
      receiveId: "oc_chat_1",
      msgType: "file",
      content: { file_key: "file_mock_1" },
    });

    // sendFile: oversized > 50MB rejected by assertFileWithinMediaSizeLimit before upload
    const hugePath = path.join(tmpRoot, "oversized.bin");
    const fd = fs.openSync(hugePath, "w");
    fs.ftruncateSync(fd, 51 * 1024 * 1024);
    fs.closeSync(fd);
    await expect(runner.sendFile(hugePath, "oc_chat_1")).rejects.toBeInstanceOf(
      MediaSizeLimitError,
    );
    expect(harness.uploadedFiles).toHaveLength(1);

    // stop() shields against late / leaky socket messages AND blocks outbound calls
    await runner.stop();
    expect(harness.isStopped()).toBe(true);

    await harness.emitLeakySocketRaw(
      makeFeishuEvent({
        messageId: "om_after_stop",
        senderOpenId: "ou_user_1",
        chatId: "oc_chat_1",
        content: { text: "must not leak after stop" },
      }),
    );
    expect(inbound).toHaveLength(0);
    await expect(runner.sendText("after stop", "ou_user_1")).rejects.toThrow();
  });

  test("5) stop() mid-flight during async media download drops the message and never invokes onInboundMessage", async () => {
    const harness = createMockFeishuHarness();
    const inbound: string[] = [];
    let releaseDownload!: () => void;
    const downloadStarted = new Promise<void>((resolve) => {
      harness.resourceFixtures.set("img_slow", async (destPath: string) => {
        resolve();
        await new Promise<void>((cont) => {
          releaseDownload = cont;
        });
        await fs.promises.writeFile(destPath, Buffer.from("LATE_IMG"));
      });
    });

    const runner = new BotFeishuRunner({
      botId: "bot-race",
      getCredentials: () => makeCreds("cli_race"),
      getAllowlist: () => [],
      mediaDir: path.join(tmpRoot, "bot-race", "media"),
      onInboundMessage: async (_sender, text) => {
        inbound.push(text);
      },
      log: () => {},
      logError: () => {},
      sdkFactory: () => harness.bundle,
    });

    await runner.start();

    const inflight = harness.emitRaw(
      makeFeishuEvent({
        messageId: "om_inflight_1",
        senderOpenId: "ou_user_1",
        chatId: "oc_chat_1",
        messageType: "image",
        content: { image_key: "img_slow" },
      }),
    );

    await downloadStarted;
    await runner.stop();
    releaseDownload();
    await inflight;

    expect(inbound).toHaveLength(0);
  });

  test("6) non-allowlisted messages do not consume dedup slots", async () => {
    const harness = createMockFeishuHarness();
    let allowlist = ["ou_owner"];
    const inbound: string[] = [];

    const runner = new BotFeishuRunner({
      botId: "bot-acl-dedup",
      getCredentials: () => makeCreds("cli_acl_dedup"),
      getAllowlist: () => allowlist,
      mediaDir: path.join(tmpRoot, "bot-acl-dedup", "media"),
      onInboundMessage: async (_sender, text) => {
        inbound.push(text);
      },
      log: () => {},
      logError: () => {},
      sdkFactory: () => harness.bundle,
    });

    await runner.start();

    // 1. Legitimate message enters dedup cache
    const legitEvent = makeFeishuEvent({
      messageId: "om_legit_keep",
      senderOpenId: "ou_owner",
      chatId: "oc_owner",
      content: { text: "legit-once" },
    });
    await harness.emitRaw(legitEvent);
    expect(inbound).toEqual(["legit-once"]);

    // 2. Flood FEISHU_DEDUP_CAPACITY + 50 spam messages from non-allowlisted sender
    for (let i = 0; i < FEISHU_DEDUP_CAPACITY + 50; i++) {
      await harness.emitRaw(
        makeFeishuEvent({
          messageId: `om_spam_${i}`,
          senderOpenId: "ou_spammer",
          chatId: "oc_spam",
          content: { text: `spam-${i}` },
        }),
      );
    }

    // 3. Replaying legitEvent must STILL be deduplicated (spam did not evict it!)
    await harness.emitRaw(legitEvent);
    expect(inbound).toEqual(["legit-once"]);

    // 4. Previously blocked messageId was NOT stored in dedup cache; once allowlisted it passes
    allowlist = ["ou_owner", "ou_spammer"];
    await harness.emitRaw(
      makeFeishuEvent({
        messageId: "om_spam_0",
        senderOpenId: "ou_spammer",
        chatId: "oc_spam",
        content: { text: "now-allowed" },
      }),
    );
    expect(inbound).toEqual(["legit-once", "now-allowed"]);

    await runner.stop();
  });

  test("7) stop() aborts sendImMessageWithRetry backoff without ghost retry and clears dedup cache", async () => {
    const harness = createMockFeishuHarness();
    const inbound: string[] = [];

    const runner = new BotFeishuRunner({
      botId: "bot-retry-stop",
      getCredentials: () => makeCreds("cli_retry_stop"),
      getAllowlist: () => [],
      mediaDir: path.join(tmpRoot, "bot-retry-stop", "media"),
      sendRetryDelayMs: 5_000,
      onInboundMessage: async (_sender, text) => {
        inbound.push(text);
      },
      log: () => {},
      logError: () => {},
      sdkFactory: () => harness.bundle,
    });

    await runner.start();

    // Seed dedup cache with a message before stop()
    const replayEv = makeFeishuEvent({
      messageId: "om_before_stop",
      senderOpenId: "ou_u1",
      chatId: "oc_c1",
      content: { text: "first-run" },
    });
    await harness.emitRaw(replayEv);
    expect(inbound).toEqual(["first-run"]);

    // Trigger transient network failure -> enters 5s retry sleep
    harness.failNextSendWith(new Error("read ECONNRESET"));
    const startedAt = Date.now();
    const sendPromise = runner.sendText("must-not-ghost-retry", "ou_u1");

    // Yield one macrotask so initial create() fails and enters sleepWithAbort
    await new Promise((r) => setTimeout(r, 15));
    await runner.stop();

    await expect(sendPromise).rejects.toThrow("飞书通道已停止，取消重试发送");
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeLessThan(1_000);
    // Zero ghost messages delivered after stop()
    expect(harness.sentMessages).toHaveLength(0);

    // Restarting must see a cleared dedup cache (om_before_stop is accepted again)
    await runner.start();
    await harness.emitRaw(replayEv);
    expect(inbound).toEqual(["first-run", "first-run"]);

    await runner.stop();
  });
});
