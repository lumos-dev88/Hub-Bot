import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DingTalkBotCredentials } from "../../bots/types.js";
import { MediaSizeLimitError } from "../../core/media-guard.js";
import type { BotChannelRunner } from "../contract.js";
import {
  BotDingTalkRunner,
  DINGTALK_API_BASE,
  DINGTALK_BOT_MESSAGE_TOPIC,
  DINGTALK_OAPI_BASE,
  DINGTALK_STREAM_UA,
  type DingTalkBotMessagePayload,
  type DingTalkStreamAckFrame,
  type DingTalkStreamFrame,
  type MinimalCloseEvent,
  type MinimalMessageEvent,
  type MinimalWebSocket,
} from "./index.js";

class MockStreamWebSocket implements MinimalWebSocket {
  readyState = 0; // CONNECTING
  readonly sentFrames: string[] = [];
  closedWith: { code?: number; reason?: string } | null = null;

  private readonly openListeners: Array<(ev: unknown) => void> = [];
  private readonly messageListeners: Array<(ev: MinimalMessageEvent) => void> = [];
  private readonly closeListeners: Array<(ev: MinimalCloseEvent) => void> = [];
  private readonly errorListeners: Array<(ev: unknown) => void> = [];

  constructor(readonly url: string, autoOpen = true) {
    if (autoOpen) {
      queueMicrotask(() => this.simulateOpen());
    }
  }

  send(data: string): void {
    this.sentFrames.push(data);
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closedWith = { code, reason };
    for (const fn of this.closeListeners) {
      fn({ code, reason });
    }
  }

  addEventListener(type: "open", listener: (event: unknown) => void): void;
  addEventListener(type: "message", listener: (event: MinimalMessageEvent) => void): void;
  addEventListener(type: "close", listener: (event: MinimalCloseEvent) => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
  addEventListener(type: string, listener: (event: never) => void): void {
    if (type === "open") this.openListeners.push(listener as (ev: unknown) => void);
    else if (type === "message") this.messageListeners.push(listener as (ev: MinimalMessageEvent) => void);
    else if (type === "close") this.closeListeners.push(listener as (ev: MinimalCloseEvent) => void);
    else if (type === "error") this.errorListeners.push(listener as (ev: unknown) => void);
  }

  simulateOpen(): void {
    if (this.readyState !== 0) return;
    this.readyState = 1;
    for (const fn of this.openListeners) {
      fn({});
    }
  }

  simulateFrame(frame: DingTalkStreamFrame): void {
    const raw = JSON.stringify(frame);
    for (const fn of this.messageListeners) {
      fn({ data: raw });
    }
  }

  simulateError(message: string): void {
    for (const fn of this.errorListeners) {
      fn(new Error(message));
    }
  }

  parsedSentFrames(): DingTalkStreamAckFrame[] {
    return this.sentFrames.map((raw) => JSON.parse(raw) as DingTalkStreamAckFrame);
  }
}

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  bodyText: string;
  formData?: FormData;
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("waitFor timed out");
}

function makeCallbackFrame(
  messageId: string,
  payload: DingTalkBotMessagePayload,
): DingTalkStreamFrame {
  return {
    specVersion: "1.0",
    type: "CALLBACK",
    headers: {
      appId: "app-1",
      connectionId: "conn-1",
      contentType: "application/json",
      messageId,
      time: String(Date.now()),
      topic: DINGTALK_BOT_MESSAGE_TOPIC,
    },
    data: JSON.stringify(payload),
  };
}

describe("BotDingTalkRunner (Stream Mode)", () => {
  let tempDir: string;
  let mediaDir: string;
  const activeRunners: BotDingTalkRunner[] = [];

  const creds: DingTalkBotCredentials = {
    clientId: "ding_app_key_001",
    clientSecret: "ding_app_secret_001",
    robotCode: "ding_robot_code_001",
    savedAt: "2026-12-24T00:00:00.000Z",
  };

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-dingtalk-test-"));
    mediaDir = path.join(tempDir, "media");
  });

  afterEach(() => {
    for (const r of activeRunners.splice(0)) {
      r.stop();
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("1) exchanges gateway ticket, connects WebSocket, and caches OAuth token with 5-minute early refresh", async () => {
    const requests: RecordedRequest[] = [];
    const sockets: MockStreamWebSocket[] = [];
    let currentTime = 1_700_000_000_000;
    let tokenCounter = 0;

    const fetchMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      const bodyText = typeof init?.body === "string" ? init.body : "";
      requests.push({ url, method: init?.method ?? "GET", headers, bodyText });

      if (url === `${DINGTALK_API_BASE}/v1.0/gateway/connections/open`) {
        return Response.json({
          endpoint: "wss://wss-open-connection.dingtalk.com:443/connect",
          ticket: "ticket_abc+123==",
        });
      }

      if (url === `${DINGTALK_API_BASE}/v1.0/oauth2/accessToken`) {
        tokenCounter += 1;
        return Response.json({
          accessToken: `tok_${tokenCounter}`,
          expireIn: 7200, // 2h -> refreshes at 7200 - 300 = 6900s
        });
      }

      if (url === `${DINGTALK_API_BASE}/v1.0/robot/oToMessages/batchSend`) {
        return Response.json({ processQueryKey: "qk_1" });
      }

      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const runner = new BotDingTalkRunner({
      botId: "bot-alpha",
      credentials: creds,
      mediaDir,
      fetchImpl: fetchMock,
      createWebSocket: (url) => {
        const ws = new MockStreamWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onInboundMessage: async () => {},
      now: () => currentTime,
      reconnectBaseDelayMs: 10,
      sendRetryDelayMs: 0,
    });
    activeRunners.push(runner);

    expect(runner.channelType).toBe("dingtalk");
    expect(runner.status.connected).toBe(false);

    runner.start();
    await waitFor(() => runner.status.connected && sockets.length === 1);

    expect(sockets[0]!.url).toBe(
      "wss://wss-open-connection.dingtalk.com:443/connect?ticket=ticket_abc%2B123%3D%3D",
    );

    const openReq = requests.find((r) => r.url.endsWith("/v1.0/gateway/connections/open"));
    expect(openReq).toBeDefined();
    expect(JSON.parse(openReq!.bodyText)).toEqual({
      clientId: creds.clientId,
      clientSecret: creds.clientSecret,
      subscriptions: [{ type: "CALLBACK", topic: DINGTALK_BOT_MESSAGE_TOPIC }],
      ua: DINGTALK_STREAM_UA,
    });

    // Proactive 1:1 send triggers OAuth token fetch #1
    await runner.sendText("Hello 1", "staff_001");
    // Within cache window (e.g. +6000s < 6900s) -> reuses tok_1
    currentTime += 6000 * 1000;
    await runner.sendText("Hello 2", "staff_001");
    expect(tokenCounter).toBe(1);

    // Advance into the 5-minute early refresh window (+950s => 6950s >= 6900s) -> refreshes to tok_2
    currentTime += 950 * 1000;
    await runner.sendText("Hello 3", "staff_001");
    expect(tokenCounter).toBe(2);

    const otoReqs = requests.filter((r) => r.url.endsWith("/v1.0/robot/oToMessages/batchSend"));
    expect(otoReqs).toHaveLength(3);
    expect(otoReqs[0]!.headers["x-acs-dingtalk-access-token"]).toBe("tok_1");
    expect(otoReqs[1]!.headers["x-acs-dingtalk-access-token"]).toBe("tok_1");
    expect(otoReqs[2]!.headers["x-acs-dingtalk-access-token"]).toBe("tok_2");
  });

  it("2) handles SYSTEM ping echo and SYSTEM disconnect by closing socket and re-fetching ticket", async () => {
    let ticketSeq = 0;
    const sockets: MockStreamWebSocket[] = [];

    const fetchMock = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${DINGTALK_API_BASE}/v1.0/gateway/connections/open`) {
        ticketSeq += 1;
        return Response.json({
          endpoint: "wss://stream.dingtalk.test/connect",
          ticket: `t_${ticketSeq}`,
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const runner = new BotDingTalkRunner({
      botId: "bot-ping",
      credentials: creds,
      mediaDir,
      fetchImpl: fetchMock,
      createWebSocket: (url) => {
        const ws = new MockStreamWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onInboundMessage: async () => {},
      reconnectBaseDelayMs: 15,
      reconnectMaxDelayMs: 60,
    });
    activeRunners.push(runner);

    runner.start();
    await waitFor(() => runner.status.connected && sockets.length === 1);

    const ws1 = sockets[0]!;
    const pingData = JSON.stringify({ opaque: "ping-opaque-9981" });
    ws1.simulateFrame({
      specVersion: "1.0",
      type: "SYSTEM",
      headers: {
        topic: "ping",
        messageId: "sys_msg_ping_1",
        contentType: "application/json",
      },
      data: pingData,
    });

    expect(ws1.parsedSentFrames()).toEqual([
      {
        code: 200,
        headers: {
          contentType: "application/json",
          messageId: "sys_msg_ping_1",
        },
        message: "OK",
        data: pingData,
      },
    ]);

    // Simulate DingTalk server graceful rotation disconnect
    ws1.simulateFrame({
      specVersion: "1.0",
      type: "SYSTEM",
      headers: {
        topic: "disconnect",
        messageId: "sys_msg_disc_1",
      },
      data: JSON.stringify({ reason: "gateway_rotation" }),
    });

    expect(ws1.closedWith?.code).toBe(1000);

    // Runner must obtain a fresh ticket t_2 and reconnect
    await waitFor(() => sockets.length >= 2 && runner.status.connected);
    expect(ticketSeq).toBe(2);
    expect(sockets[1]!.url).toBe("wss://stream.dingtalk.test/connect?ticket=t_2");
  });

  it("3) immediately ACKs CALLBACK frames, deduplicates msgId (ring capacity 300), and enforces dynamic allowlist", async () => {
    const sockets: MockStreamWebSocket[] = [];
    const received: Array<{ senderId: string; text: string }> = [];
    let allowlist: string[] = ["staff_allowed", "cid_allowed_group"];

    // Make onInboundMessage slow so we can verify ACK was sent BEFORE agent finishes
    let releaseInboundGate!: () => void;
    const inboundGate = new Promise<void>((resolve) => {
      releaseInboundGate = resolve;
    });

    const fetchMock = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${DINGTALK_API_BASE}/v1.0/gateway/connections/open`) {
        return Response.json({
          endpoint: "wss://stream.dingtalk.test/connect",
          ticket: "ticket_ack",
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const runner = new BotDingTalkRunner({
      botId: "bot-guard",
      credentials: creds,
      mediaDir,
      getAllowlist: () => allowlist,
      fetchImpl: fetchMock,
      createWebSocket: (url) => {
        const ws = new MockStreamWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onInboundMessage: async (senderId, text) => {
        await inboundGate;
        received.push({ senderId, text });
      },
      reconnectBaseDelayMs: 10,
    });
    activeRunners.push(runner);

    runner.start();
    await waitFor(() => runner.status.connected && sockets.length === 1);
    const ws = sockets[0]!;

    // 1. Send allowed message -> Stream ACK must be emitted synchronously before inboundGate resolves!
    ws.simulateFrame(
      makeCallbackFrame("cb_frame_1", {
        msgId: "msg_001",
        msgtype: "text",
        conversationType: "1",
        conversationId: "cid_private_1",
        senderId: "$:LWCP_v1:$enc1",
        senderStaffId: "staff_allowed",
        text: { content: "  first message  " },
      }),
    );

    expect(ws.parsedSentFrames()).toEqual([
      {
        code: 200,
        headers: { contentType: "application/json", messageId: "cb_frame_1" },
        message: "OK",
        data: JSON.stringify({ response: null }),
      },
    ]);
    expect(received).toHaveLength(0); // still waiting on inboundGate

    // 2. Duplicate msg_001 (still ACKed at transport layer, but ignored by dedup)
    ws.simulateFrame(
      makeCallbackFrame("cb_frame_dup", {
        msgId: "msg_001",
        msgtype: "text",
        conversationType: "1",
        conversationId: "cid_private_1",
        senderStaffId: "staff_allowed",
        text: { content: "duplicate push" },
      }),
    );
    expect(ws.parsedSentFrames()).toHaveLength(2);

    // 3. Unauthorized user/conversation -> ACKed, blocked by allowlist
    ws.simulateFrame(
      makeCallbackFrame("cb_frame_blocked", {
        msgId: "msg_blocked",
        msgtype: "text",
        conversationType: "1",
        conversationId: "cid_stranger",
        senderId: "$:LWCP_v1:$stranger",
        senderStaffId: "staff_stranger",
        text: { content: "should be blocked" },
      }),
    );

    // 4. Stranger speaking inside an allowlisted group conversationId -> allowed!
    ws.simulateFrame(
      makeCallbackFrame("cb_frame_group_ok", {
        msgId: "msg_group_ok",
        msgtype: "text",
        conversationType: "2",
        conversationId: "cid_allowed_group",
        senderId: "$:LWCP_v1:$member",
        senderStaffId: "staff_member_9",
        text: { content: "hello from allowed group" },
      }),
    );

    // 5. Empty allowlist => allow all (dedicated bot semantics)
    allowlist = [];
    ws.simulateFrame(
      makeCallbackFrame("cb_frame_open", {
        msgId: "msg_open_all",
        msgtype: "text",
        conversationType: "1",
        conversationId: "cid_any",
        senderId: "$:LWCP_v1:$anyone",
        senderStaffId: "staff_anyone",
        text: { content: "allowlist empty pass" },
      }),
    );

    releaseInboundGate();
    await waitFor(() => received.length === 3);

    expect(received).toEqual([
      { senderId: "staff_allowed", text: "first message" },
      { senderId: "staff_member_9", text: "hello from allowed group" },
      { senderId: "staff_anyone", text: "allowlist empty pass" },
    ]);

    // 6. Verify ring dedup eviction after 300 newer unique msgIds
    for (let i = 0; i < 300; i++) {
      ws.simulateFrame(
        makeCallbackFrame(`cb_fill_${i}`, {
          msgId: `msg_fill_${i}`,
          msgtype: "text",
          senderStaffId: "staff_anyone",
          text: { content: `fill ${i}` },
        }),
      );
    }
    await waitFor(() => received.length === 303);

    // msg_001 was inserted more than 300 messages ago, so it was evicted and can be processed again
    ws.simulateFrame(
      makeCallbackFrame("cb_evicted_replay", {
        msgId: "msg_001",
        msgtype: "text",
        senderStaffId: "staff_anyone",
        text: { content: "replayed after 300 capacity" },
      }),
    );
    await waitFor(() => received.length === 304);
    expect(received[303]).toEqual({
      senderId: "staff_anyone",
      text: "replayed after 300 capacity",
    });
  });

  it("4) extracts text, richText, picture, audio (with recognition), and file downloads, and replies via sessionWebhook with OpenAPI fallback", async () => {
    const sockets: MockStreamWebSocket[] = [];
    const requests: RecordedRequest[] = [];
    const inboundEvents: Array<{ sender: string; content: string }> = [];
    let currentTime = 1_700_000_000_000;
    let failWebhook = false;

    const fetchMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      const bodyText = typeof init?.body === "string" ? init.body : "";
      requests.push({ url, method: init?.method ?? "GET", headers, bodyText });

      if (url === `${DINGTALK_API_BASE}/v1.0/gateway/connections/open`) {
        return Response.json({ endpoint: "wss://stream.dingtalk.test/connect", ticket: "tk" });
      }
      if (url === `${DINGTALK_API_BASE}/v1.0/oauth2/accessToken`) {
        return Response.json({ accessToken: "ding_access_tok", expireIn: 7200 });
      }
      if (url === `${DINGTALK_API_BASE}/v1.0/robot/messageFiles/download`) {
        const parsed = JSON.parse(bodyText) as { downloadCode: string; robotCode: string };
        expect(headers["x-acs-dingtalk-access-token"]).toBe("ding_access_tok");
        expect(parsed.robotCode).toBe(creds.robotCode!);
        return Response.json({
          downloadUrl: `https://download.dingtalk.test/blob/${parsed.downloadCode}`,
        });
      }
      if (url.startsWith("https://download.dingtalk.test/blob/")) {
        const code = url.split("/").pop()!;
        const contentType = code.startsWith("pic") ? "image/png" : "application/pdf";
        return new Response(new Uint8Array([1, 2, 3, 4, 5]), {
          status: 200,
          headers: { "content-type": contentType },
        });
      }
      if (url.startsWith("https://oapi.dingtalk.com/robot/sendBySession")) {
        if (failWebhook) {
          return new Response("webhook expired", { status: 500 });
        }
        return Response.json({ errcode: 0, errmsg: "ok" });
      }
      if (url === `${DINGTALK_API_BASE}/v1.0/robot/groupMessages/send`) {
        return Response.json({ processQueryKey: "grp_qk" });
      }
      if (url === `${DINGTALK_API_BASE}/v1.0/robot/oToMessages/batchSend`) {
        return Response.json({ processQueryKey: "oto_qk" });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const runner = new BotDingTalkRunner({
      botId: "bot-media",
      credentials: creds,
      mediaDir,
      fetchImpl: fetchMock,
      createWebSocket: (url) => {
        const ws = new MockStreamWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onInboundMessage: async (sender, content, replySink) => {
        inboundEvents.push({ sender, content });
        await replySink(`收到: ${content.split("\n")[0]}`);
      },
      now: () => currentTime,
      reconnectBaseDelayMs: 10,
      sendRetryDelayMs: 0,
    });
    activeRunners.push(runner);

    runner.start();
    await waitFor(() => runner.status.connected && sockets.length === 1);
    const ws = sockets[0]!;

    // A) richText with text + embedded image + active sessionWebhook
    ws.simulateFrame(
      makeCallbackFrame("cb_rt", {
        msgId: "m_rt",
        msgtype: "richText",
        conversationType: "2",
        conversationId: "cid_team_group_1",
        senderStaffId: "staff_alice",
        sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=valid1",
        sessionWebhookExpiredTime: currentTime + 60_000,
        content: {
          richText: [
            { text: "请看报错截图" },
            { downloadCode: "pic_rt_01", type: "picture" },
            { text: "帮忙定位" },
          ],
        },
      }),
    );

    await waitFor(() => inboundEvents.length === 1);
    const rtLines = inboundEvents[0]!.content.split("\n");
    expect(rtLines[0]).toBe("请看报错截图");
    expect(rtLines[1]).toMatch(/^\[图片\] .+pic_rt_01|picture\.png$/);
    expect(rtLines[2]).toBe("帮忙定位");
    const downloadedRtPic = rtLines[1]!.replace("[图片] ", "");
    expect(fs.existsSync(downloadedRtPic)).toBe(true);
    expect(fs.readFileSync(downloadedRtPic).byteLength).toBe(5);

    // Verify replySink used sessionWebhook markdown format
    const webhookReq = requests.find((r) => r.url.includes("sendBySession?session=valid1"));
    expect(webhookReq).toBeDefined();
    expect(JSON.parse(webhookReq!.bodyText)).toEqual({
      msgtype: "markdown",
      markdown: { title: "回复", text: "收到: 请看报错截图" },
    });

    // B) audio message with voice recognition + audio file download + EXPIRED sessionWebhook -> falls back to groupMessages/send!
    ws.simulateFrame(
      makeCallbackFrame("cb_audio", {
        msgId: "m_audio",
        msgtype: "audio",
        conversationType: "2",
        conversationId: "cid_team_group_1",
        senderStaffId: "staff_alice",
        sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=expired",
        sessionWebhookExpiredTime: currentTime - 1_000, // already expired
        content: {
          downloadCode: "aud_01",
          recognition: "帮我查看构建状态",
        },
      }),
    );

    await waitFor(() => inboundEvents.length === 2);
    expect(inboundEvents[1]!.content).toContain("[语音] 帮我查看构建状态");
    expect(inboundEvents[1]!.content).toContain("[文件] ");

    const groupFallbackReq = requests.find((r) => r.url.endsWith("/v1.0/robot/groupMessages/send"));
    expect(groupFallbackReq).toBeDefined();
    expect(JSON.parse(groupFallbackReq!.bodyText)).toEqual({
      robotCode: creds.robotCode,
      openConversationId: "cid_team_group_1",
      msgKey: "sampleMarkdown",
      msgParam: JSON.stringify({ title: "回复", text: "收到: [语音] 帮我查看构建状态" }),
    });

    // C) file message in 1:1 chat where sessionWebhook returns HTTP 500 -> falls back to oToMessages/batchSend
    failWebhook = true;
    ws.simulateFrame(
      makeCallbackFrame("cb_file", {
        msgId: "m_file",
        msgtype: "file",
        conversationType: "1",
        conversationId: "cid_dm_bob",
        senderStaffId: "staff_bob",
        sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=broken",
        sessionWebhookExpiredTime: currentTime + 60_000,
        content: {
          downloadCode: "file_01",
          fileName: "../evil/report.pdf",
        },
      }),
    );

    await waitFor(() => inboundEvents.length === 3);
    expect(inboundEvents[2]!.sender).toBe("staff_bob");
    const savedPdfPath = inboundEvents[2]!.content.replace("[文件] ", "");
    // Ensure path traversal in fileName was sanitized inside mediaDir
    expect(path.dirname(savedPdfPath)).toBe(mediaDir);
    expect(path.basename(savedPdfPath)).toContain("report.pdf");

    const otoFallbackReq = requests.find((r) => r.url.endsWith("/v1.0/robot/oToMessages/batchSend"));
    expect(otoFallbackReq).toBeDefined();
    expect(JSON.parse(otoFallbackReq!.bodyText)).toEqual({
      robotCode: creds.robotCode,
      userIds: ["staff_bob"],
      msgKey: "sampleMarkdown",
      msgParam: JSON.stringify({ title: "回复", text: `收到: ${inboundEvents[2]!.content}` }),
    });
  });

  it("5) supports proactive sendText and sendFile (local image, local document, HTTP image URL, and media size limit guard)", async () => {
    const requests: RecordedRequest[] = [];

    const fetchMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      const isForm = init?.body instanceof FormData;
      const bodyText = typeof init?.body === "string" ? init.body : "";
      requests.push({
        url,
        method: init?.method ?? "GET",
        headers,
        bodyText,
        formData: isForm ? (init?.body as FormData) : undefined,
      });

      if (url === `${DINGTALK_API_BASE}/v1.0/oauth2/accessToken`) {
        return Response.json({ accessToken: "proactive_tok", expireIn: 7200 });
      }
      if (url.startsWith(`${DINGTALK_OAPI_BASE}/media/upload`)) {
        const parsedUrl = new URL(url);
        const type = parsedUrl.searchParams.get("type");
        return Response.json({
          errcode: 0,
          errmsg: "ok",
          media_id: type === "image" ? "@lADP_img_media_001" : "@lADP_file_media_002",
        });
      }
      if (
        url === `${DINGTALK_API_BASE}/v1.0/robot/groupMessages/send` ||
        url === `${DINGTALK_API_BASE}/v1.0/robot/oToMessages/batchSend`
      ) {
        return Response.json({ processQueryKey: "ok_qk" });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const runner = new BotDingTalkRunner({
      botId: "bot-proactive",
      credentials: {
        clientId: "ding_cli_only",
        clientSecret: "ding_sec_only",
        savedAt: "2026-12-24T00:00:00.000Z",
      },
      mediaDir,
      fetchImpl: fetchMock,
      onInboundMessage: async () => {},
      sendRetryDelayMs: 0,
    });
    activeRunners.push(runner);

    // Seed lastContext to a 1:1 user without active sessionWebhook
    runner.seedLastContext({
      conversationType: "1",
      senderStaffId: "staff_default_target",
      conversationId: "cid_dm_1",
    });

    // 1. sendText to explicit `cid...` group
    await runner.sendText("# 部署通知\n生产部署完成", "cid_prod_group_88");
    const grpTextReq = requests.find((r) => r.url.endsWith("/v1.0/robot/groupMessages/send"));
    expect(grpTextReq).toBeDefined();
    expect(JSON.parse(grpTextReq!.bodyText)).toEqual({
      robotCode: "ding_cli_only", // falls back to clientId when robotCode omitted
      openConversationId: "cid_prod_group_88",
      msgKey: "sampleMarkdown",
      msgParam: JSON.stringify({
        title: "部署通知",
        text: "# 部署通知\n生产部署完成",
      }),
    });

    // 2. sendFile with local PNG image -> uploads type=image + sends sampleImageMsg to default lastContext user
    const imgPath = path.join(tempDir, "chart.png");
    fs.writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await runner.sendFile(imgPath);

    const imgUploadReq = requests.find((r) => r.url.includes("/media/upload") && r.url.includes("type=image"));
    expect(imgUploadReq).toBeDefined();
    expect(imgUploadReq!.url).toBe(
      `${DINGTALK_OAPI_BASE}/media/upload?access_token=proactive_tok&type=image`,
    );
    expect(imgUploadReq!.formData?.get("media")).toBeInstanceOf(Blob);

    const otoReqs = requests.filter((r) => r.url.endsWith("/v1.0/robot/oToMessages/batchSend"));
    expect(otoReqs).toHaveLength(1);
    expect(JSON.parse(otoReqs[0]!.bodyText)).toEqual({
      robotCode: "ding_cli_only",
      userIds: ["staff_default_target"],
      msgKey: "sampleImageMsg",
      msgParam: JSON.stringify({ photoURL: "@lADP_img_media_001" }),
    });

    // 3. sendFile with local PDF document to `oc_group_2` -> uploads type=file + sends sampleFile
    const pdfPath = path.join(tempDir, "summary.pdf");
    fs.writeFileSync(pdfPath, "PDF-DATA");
    await runner.sendFile(pdfPath, "oc_group_2");

    const fileUploadReq = requests.find((r) => r.url.includes("/media/upload") && r.url.includes("type=file"));
    expect(fileUploadReq).toBeDefined();

    const grpReqs = requests.filter((r) => r.url.endsWith("/v1.0/robot/groupMessages/send"));
    expect(grpReqs).toHaveLength(2);
    expect(JSON.parse(grpReqs[1]!.bodyText)).toEqual({
      robotCode: "ding_cli_only",
      openConversationId: "oc_group_2",
      msgKey: "sampleFile",
      msgParam: JSON.stringify({
        mediaId: "@lADP_file_media_002",
        fileName: "summary.pdf",
        fileType: "pdf",
      }),
    });

    // 4. sendFile with remote https:// image URL -> sends sampleImageMsg directly without /media/upload
    const uploadCountBefore = requests.filter((r) => r.url.includes("/media/upload")).length;
    await runner.sendFile("https://cdn.example.com/preview.webp", "staff_reviewer");
    const uploadCountAfter = requests.filter((r) => r.url.includes("/media/upload")).length;
    expect(uploadCountAfter).toBe(uploadCountBefore);

    const urlImgReq = requests[requests.length - 1]!;
    expect(JSON.parse(urlImgReq.bodyText)).toEqual({
      robotCode: "ding_cli_only",
      userIds: ["staff_reviewer"],
      msgKey: "sampleImageMsg",
      msgParam: JSON.stringify({ photoURL: "https://cdn.example.com/preview.webp" }),
    });

    // 5. sendFile rejects oversized local files (> 50MB) via assertFileWithinMediaSizeLimit
    const hugePath = path.join(tempDir, "oversized.bin");
    const fd = fs.openSync(hugePath, "w");
    fs.ftruncateSync(fd, 51 * 1024 * 1024);
    fs.closeSync(fd);

    await expect(runner.sendFile(hugePath, "staff_reviewer")).rejects.toBeInstanceOf(
      MediaSizeLimitError,
    );
  });

  it("6) recovers from transient gateway open error via backoff, supports picture/video inbound & webhook-first sendText, and satisfies BotChannelRunner", async () => {
    let openAttempts = 0;
    const sockets: MockStreamWebSocket[] = [];
    const requests: RecordedRequest[] = [];
    const inboundContents: string[] = [];

    const fetchMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      const bodyText = typeof init?.body === "string" ? init.body : "";
      requests.push({ url, method: init?.method ?? "GET", headers, bodyText });

      if (url === `${DINGTALK_API_BASE}/v1.0/gateway/connections/open`) {
        openAttempts += 1;
        if (openAttempts === 1) {
          return new Response("gateway busy", { status: 503 });
        }
        return Response.json({
          endpoint: "wss://stream.dingtalk.test/connect",
          ticket: "recovered_ticket",
        });
      }
      if (url === `${DINGTALK_API_BASE}/v1.0/oauth2/accessToken`) {
        return Response.json({ accessToken: "tok_6", expireIn: 7200 });
      }
      if (url === `${DINGTALK_API_BASE}/v1.0/robot/messageFiles/download`) {
        const { downloadCode } = JSON.parse(bodyText) as { downloadCode: string };
        return Response.json({ downloadUrl: `https://download.dingtalk.test/${downloadCode}` });
      }
      if (url.startsWith("https://download.dingtalk.test/")) {
        const isPic = url.endsWith("pic_direct");
        return new Response(new Uint8Array([9, 8, 7]), {
          status: 200,
          headers: { "content-type": isPic ? "image/jpeg" : "video/mp4" },
        });
      }
      if (url === "https://oapi.dingtalk.com/robot/sendBySession?session=proactive_wh") {
        return Response.json({ errcode: 0, errmsg: "ok" });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const runner = new BotDingTalkRunner({
      botId: "bot-recover",
      getCredentials: () => creds,
      mediaDir,
      fetchImpl: fetchMock,
      createWebSocket: (url) => {
        const ws = new MockStreamWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onInboundMessage: async (_sender, text) => {
        inboundContents.push(text);
      },
      reconnectBaseDelayMs: 15,
      reconnectMaxDelayMs: 50,
      sendRetryDelayMs: 0,
    });
    activeRunners.push(runner);

    // Compile-time contract checks
    const contractRef: BotChannelRunner = runner;
    const stdWsFactory: (url: string) => MinimalWebSocket = (u) => new WebSocket(u);
    expect(contractRef.botId).toBe("bot-recover");
    expect(typeof stdWsFactory).toBe("function");

    runner.start();
    await waitFor(() => openAttempts >= 2 && runner.status.connected);
    expect(runner.status.lastError).toBeUndefined();

    const ws = sockets[0]!;
    ws.simulateFrame(
      makeCallbackFrame("cb_pic", {
        msgId: "m_pic_1",
        msgtype: "picture",
        conversationType: "1",
        senderStaffId: "staff_pic_user",
        sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=proactive_wh",
        sessionWebhookExpiredTime: Date.now() + 60_000,
        content: { downloadCode: "pic_direct" },
      }),
    );
    await waitFor(() => inboundContents.length === 1);

    ws.simulateFrame(
      makeCallbackFrame("cb_vid", {
        msgId: "m_vid_1",
        msgtype: "video",
        conversationType: "1",
        senderStaffId: "staff_pic_user",
        sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=proactive_wh",
        sessionWebhookExpiredTime: Date.now() + 60_000,
        content: { downloadCode: "vid_direct", videoType: "mp4" },
      }),
    );

    await waitFor(() => inboundContents.length === 2);
    expect(inboundContents[0]).toMatch(/^\[图片\] .+\.jpg$/);
    expect(inboundContents[1]).toMatch(/^\[文件\] .+\.mp4$/);

    // Proactive sendText without `to` reuses active sessionWebhook
    await runner.sendText("主动推送测试");
    const whReq = requests.find(
      (r) => r.url === "https://oapi.dingtalk.com/robot/sendBySession?session=proactive_wh",
    );
    expect(whReq).toBeDefined();
    expect(JSON.parse(whReq!.bodyText)).toEqual({
      msgtype: "markdown",
      markdown: { title: "回复", text: "主动推送测试" },
    });

    runner.stop();
    expect(runner.status.connected).toBe(false);
  });

  it("7) preserves exponential backoff on short-lived disconnects and resets backoff only after stableConnectionResetMs", async () => {
    const openTimestamps: number[] = [];
    const sockets: MockStreamWebSocket[] = [];
    let fakeNow = 1_700_000_000_000;

    const fetchMock = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${DINGTALK_API_BASE}/v1.0/gateway/connections/open`) {
        openTimestamps.push(Date.now());
        return Response.json({
          endpoint: "wss://stream.dingtalk.test/connect",
          ticket: `tk_${openTimestamps.length}`,
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const runner = new BotDingTalkRunner({
      botId: "bot-backoff",
      credentials: creds,
      mediaDir,
      fetchImpl: fetchMock,
      createWebSocket: (url) => {
        const ws = new MockStreamWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onInboundMessage: async () => {},
      now: () => fakeNow,
      reconnectBaseDelayMs: 30,
      reconnectMaxDelayMs: 240,
      stableConnectionResetMs: 15_000,
    });
    activeRunners.push(runner);

    runner.start();

    // Attempt 1 -> short-lived (alive 1_000ms < 15_000ms) -> backoff stays at 30ms, then doubles to 60ms
    await waitFor(() => sockets.length === 1 && runner.status.connected);
    fakeNow += 1_000;
    sockets[0]!.close(1006, "flap-1");

    // Attempt 2 -> short-lived (alive 1_000ms < 15_000ms) -> sleeps 60ms, then doubles to 120ms
    await waitFor(() => sockets.length === 2 && runner.status.connected);
    const gap1to2 = openTimestamps[1]! - openTimestamps[0]!;
    fakeNow += 1_000;
    sockets[1]!.close(1006, "flap-2");

    // Attempt 3 -> short-lived (alive 1_000ms < 15_000ms) -> sleeps 120ms, then doubles to 240ms
    await waitFor(() => sockets.length === 3 && runner.status.connected);
    const gap2to3 = openTimestamps[2]! - openTimestamps[1]!;
    expect(gap2to3).toBeGreaterThanOrEqual(45);
    expect(gap2to3).toBeGreaterThan(gap1to2);

    // Attempt 3 stays stably alive for 20_000ms (>= 15_000ms) -> resets backoff back to 30ms!
    fakeNow += 20_000;
    sockets[2]!.close(1000, "stable-rotation");

    await waitFor(() => sockets.length === 4 && runner.status.connected);
    const gap3to4 = openTimestamps[3]! - openTimestamps[2]!;
    // Must be reset back to ~30ms (far less than 120ms that exponential growth would have waited)
    expect(gap3to4).toBeLessThan(95);

    runner.stop();
  });

  it("8) stop() aborts in-flight gateway ticket fetch via AbortSignal and never opens a stale WebSocket", async () => {
    let observedSignal: AbortSignal | undefined;
    let wsCreatedCount = 0;

    const fetchMock = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      observedSignal = init?.signal ?? undefined;
      return await new Promise<Response>((_resolve, reject) => {
        if (observedSignal?.aborted) {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
          return;
        }
        observedSignal?.addEventListener(
          "abort",
          () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          },
          { once: true },
        );
      });
    }) as unknown as typeof fetch;

    const runner = new BotDingTalkRunner({
      botId: "bot-stop-abort",
      credentials: creds,
      mediaDir,
      fetchImpl: fetchMock,
      createWebSocket: (url) => {
        wsCreatedCount += 1;
        return new MockStreamWebSocket(url);
      },
      onInboundMessage: async () => {},
      reconnectBaseDelayMs: 5_000,
    });
    activeRunners.push(runner);

    runner.start();
    await waitFor(() => observedSignal !== undefined);
    expect(observedSignal!.aborted).toBe(false);

    runner.stop();
    expect(observedSignal!.aborted).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(wsCreatedCount).toBe(0);
    expect(runner.status.connected).toBe(false);
  });
});
