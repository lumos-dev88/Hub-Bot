/**
 * Hub-Bot — Bot Management HTTP & WebSocket Routes
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ServerWebSocket } from "bun";
import { resolveDevTailorPort } from "../core/env.js";
import { getBotManager, type BotRuntimeManager } from "../bots/manager.js";
import type { BotChannelType, BotDraftInput, WsBotSocketData } from "../bots/types.js";

const VALID_CHANNEL_TYPES = new Set<BotChannelType>(["wechat", "dingtalk", "feishu", "devtailor"]);

function browseDirectories(rawPath?: string | null): {
  currentPath: string;
  parentPath: string | null;
  dirs: Array<{ name: string; path: string; isGitRepo: boolean }>;
} {
  const home = os.homedir();
  const trimmed = (rawPath ?? "").trim();
  const expanded =
    !trimmed || trimmed === "~"
      ? home
      : trimmed.startsWith("~/")
        ? path.join(home, trimmed.slice(2))
        : path.resolve(trimmed);
  const currentPath = fs.existsSync(expanded) && fs.statSync(expanded).isDirectory() ? expanded : home;
  const parsedParent = path.dirname(currentPath);
  const parentPath = parsedParent && parsedParent !== currentPath ? parsedParent : null;

  const dirs: Array<{ name: string; path: string; isGitRepo: boolean }> = [];
  try {
    for (const entry of fs.readdirSync(currentPath, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".")) continue;
      if (entry.name === "node_modules" || entry.name === "Library" || entry.name === "Applications") continue;
      const full = path.join(currentPath, entry.name);
      let isGitRepo = false;
      try {
        isGitRepo = fs.existsSync(path.join(full, ".git"));
      } catch {
        // ignore
      }
      dirs.push({ name: entry.name, path: full, isGitRepo });
    }
  } catch {
    // permission denied -> return empty list cleanly
  }

  dirs.sort((a, b) => {
    if (a.isGitRepo !== b.isGitRepo) return a.isGitRepo ? -1 : 1;
    return a.name.localeCompare(b.name, "zh-CN");
  });

  return { currentPath, parentPath, dirs };
}

export async function handleBotRoutes(
  req: Request,
  routePath: string,
  manager: BotRuntimeManager = getBotManager(),
): Promise<Response | null> {
  if (routePath !== "/bots" && !routePath.startsWith("/bots/")) {
    return null;
  }

  try {
    // GET /bots
    if (req.method === "GET" && routePath === "/bots") {
      return Response.json({ success: true, bots: manager.listBotViews() });
    }

    // POST /bots
    if (req.method === "POST" && routePath === "/bots") {
      const body = (await req.json()) as BotDraftInput;
      const view = await manager.createBot(body);
      return Response.json({ success: true, bot: view }, { status: 201 });
    }

    // GET /bots/fs/browse?path=<dir>
    if (req.method === "GET" && routePath === "/bots/fs/browse") {
      const url = new URL(req.url);
      const listing = browseDirectories(url.searchParams.get("path"));
      return Response.json({ success: true, ...listing });
    }

    const segments = routePath.split("/").filter(Boolean); // ["bots", botId, ...]
    const botId = segments[1];
    if (!botId) return Response.json({ success: false, error: "missing botId" }, { status: 400 });

    // GET /bots/:botId
    if (req.method === "GET" && segments.length === 2) {
      const view = manager.getBotView(botId);
      if (!view) return Response.json({ success: false, error: "bot_not_found" }, { status: 404 });
      return Response.json({ success: true, bot: view });
    }

    // PATCH /bots/:botId
    if (req.method === "PATCH" && segments.length === 2) {
      const patch = (await req.json()) as Partial<BotDraftInput>;
      const view = await manager.updateBot(botId, patch);
      return Response.json({ success: true, bot: view });
    }

    // DELETE /bots/:botId
    if (req.method === "DELETE" && segments.length === 2) {
      const deleted = await manager.deleteBot(botId);
      if (!deleted) return Response.json({ success: false, error: "bot_not_found" }, { status: 404 });
      return Response.json({ success: true });
    }

    // POST /bots/:botId/start | stop
    if (req.method === "POST" && segments.length === 3 && segments[2] === "start") {
      const view = await manager.startBot(botId);
      return Response.json({ success: true, bot: view });
    }
    if (req.method === "POST" && segments.length === 3 && segments[2] === "stop") {
      const view = await manager.stopBot(botId, true);
      if (!view) return Response.json({ success: false, error: "bot_not_found" }, { status: 404 });
      return Response.json({ success: true, bot: view });
    }

    // GET /bots/:botId/messages
    if (req.method === "GET" && segments.length === 3 && segments[2] === "messages") {
      if (!manager.getBotView(botId)) {
        return Response.json({ success: false, error: "bot_not_found" }, { status: 404 });
      }
      const url = new URL(req.url);
      const limit = Number.parseInt(url.searchParams.get("limit") ?? "200", 10);
      const projectId = url.searchParams.get("projectId") || undefined;
      const messages = manager.store.listMessages(botId, Number.isFinite(limit) ? limit : 200, projectId);
      return Response.json({ success: true, messages });
    }

    // Per-Bot Multi-Project routes: /bots/:botId/projects...
    if (segments[2] === "projects") {
      if (!manager.getBotView(botId)) {
        return Response.json({ success: false, error: "bot_not_found" }, { status: 404 });
      }
      if (req.method === "GET" && segments.length === 3) {
        const state = manager.store.getProjectsState(botId);
        return Response.json({ success: true, ...state });
      }
      if (req.method === "POST" && segments.length === 3) {
        const body = (await req.json()) as { name?: string; workingDir?: string; activate?: boolean };
        const view = await manager.addProject(botId, {
          name: body.name,
          workingDir: body.workingDir ?? "",
          activate: body.activate === true,
        });
        return Response.json({ success: true, bot: view }, { status: 201 });
      }
      const projectId = segments[3];
      if (!projectId) return Response.json({ success: false, error: "missing projectId" }, { status: 400 });
      if (req.method === "PATCH" && segments.length === 4) {
        const body = (await req.json()) as { name?: string; workingDir?: string };
        const view = await manager.updateProject(botId, projectId, body);
        return Response.json({ success: true, bot: view });
      }
      if (req.method === "DELETE" && segments.length === 4) {
        const view = await manager.deleteProject(botId, projectId);
        return Response.json({ success: true, bot: view });
      }
      if (req.method === "POST" && segments.length === 5 && segments[4] === "activate") {
        const view = await manager.switchProject(botId, projectId);
        return Response.json({ success: true, bot: view });
      }
    }

    // POST /bots/:botId/interrupt
    if (req.method === "POST" && segments.length === 3 && segments[2] === "interrupt") {
      const interrupted = await manager.interruptBot(botId);
      return Response.json({ success: true, interrupted });
    }

    // POST /bots/:botId/chat/stream (SSE streaming for Web console)
    if (req.method === "POST" && segments.length === 4 && segments[2] === "chat" && segments[3] === "stream") {
      const body = (await req.json()) as { text?: string };
      const text = (body.text ?? "").trim();
      if (!text) return Response.json({ success: false, error: "消息内容不能为空" }, { status: 400 });
      if (!manager.getBotView(botId)) {
        return Response.json({ success: false, error: "bot_not_found" }, { status: 404 });
      }

      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let closed = false;
          const send = (payload: Record<string, unknown>) => {
            if (closed) return;
            try {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
            } catch {
              closed = true;
            }
          };
          const close = () => {
            if (closed) return;
            closed = true;
            try {
              controller.close();
            } catch {
              // already closed
            }
          };

          send({ type: "start", botId });
          void manager
            .dispatchPrompt(botId, text, "dashboard", "dashboard-user", (ev) => {
              send(ev as unknown as Record<string, unknown>);
            })
            .then(() => {
              close();
            })
            .catch((err) => {
              send({ type: "error", code: "BOT_ERROR", message: err instanceof Error ? err.message : String(err) });
              close();
            });
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        },
      });
    }

    // POST /bots/:botId/test-message
    if (req.method === "POST" && segments.length === 3 && segments[2] === "test-message") {
      const body = (await req.json()) as { text?: string };
      const text = (body.text ?? "").trim();
      if (!text) return Response.json({ success: false, error: "消息内容不能为空" }, { status: 400 });
      const res = await manager.dispatchPrompt(botId, text, "dashboard", "dashboard-user");
      return Response.json({
        success: true,
        reply: res.finalText,
        sessionId: res.sessionId,
        stopReason: res.stopReason,
      });
    }

    // Channel sub-routes: /bots/:botId/channels/:type/...
    if (segments[2] === "channels" && segments[3]) {
      const channelType = segments[3] as BotChannelType;
      if (!VALID_CHANNEL_TYPES.has(channelType)) {
        return Response.json({ success: false, error: `不支持的渠道类型: ${segments[3]}` }, { status: 400 });
      }

      // POST /bots/:botId/channels/wechat/qr
      if (req.method === "POST" && channelType === "wechat" && segments[4] === "qr" && segments.length === 5) {
        const session = await manager.startWechatQr(botId);
        return Response.json({
          success: true,
          qrSessionId: session.qrSessionId,
          qrUrl: session.qrUrl,
          expiresAt: session.expiresAt,
        });
      }

      // GET /bots/:botId/channels/wechat/qr/:qrSessionId
      if (req.method === "GET" && channelType === "wechat" && segments[4] === "qr" && segments[5]) {
        const result = await manager.pollWechatQr(botId, segments[5]);
        return Response.json({ success: true, ...result, bot: manager.getBotView(botId) });
      }

      // POST /bots/:botId/channels/devtailor/pair-code
      if (req.method === "POST" && channelType === "devtailor" && segments[4] === "pair-code") {
        const port = resolveDevTailorPort();
        const entry = manager.generateDevTailorPairCode(botId, port);
        return Response.json({
          success: true,
          code: entry.code,
          connectCode: entry.connectCode,
          host: entry.host,
          port: entry.port,
          expiresAt: entry.expiresAt,
        });
      }

      // DELETE /bots/:botId/channels/devtailor/tokens/:tokenId
      if (req.method === "DELETE" && channelType === "devtailor" && segments[4] === "tokens" && segments[5]) {
        const revoked = manager.store.revokeDevTailorToken(botId, segments[5]);
        if (!revoked) return Response.json({ success: false, error: "token_not_found" }, { status: 404 });
        return Response.json({ success: true, bot: manager.getBotView(botId) });
      }

      // POST /bots/:botId/channels/dingtalk/bind
      if (req.method === "POST" && channelType === "dingtalk" && segments[4] === "bind") {
        const body = (await req.json()) as {
          clientId?: string;
          clientSecret?: string;
          robotCode?: string;
          allowlist?: string[];
        };
        const view = await manager.bindDingTalkChannel(botId, {
          clientId: body.clientId ?? "",
          clientSecret: body.clientSecret ?? "",
          robotCode: body.robotCode,
          allowlist: body.allowlist,
        });
        return Response.json({ success: true, bot: view });
      }

      // POST /bots/:botId/channels/feishu/bind
      if (req.method === "POST" && channelType === "feishu" && segments[4] === "bind") {
        const body = (await req.json()) as {
          appId?: string;
          appSecret?: string;
          domain?: "feishu" | "lark";
          allowlist?: string[];
        };
        const view = await manager.bindFeishuChannel(botId, {
          appId: body.appId ?? "",
          appSecret: body.appSecret ?? "",
          domain: body.domain,
          allowlist: body.allowlist,
        });
        return Response.json({ success: true, bot: view });
      }

      // PUT /bots/:botId/channels/:type/allowlist
      if (
        req.method === "PUT" &&
        (channelType === "wechat" || channelType === "dingtalk" || channelType === "feishu") &&
        segments[4] === "allowlist"
      ) {
        const body = (await req.json()) as { allowlist?: string[] };
        const view = manager.updateChannelAllowlist(botId, channelType, Array.isArray(body.allowlist) ? body.allowlist : []);
        return Response.json({ success: true, bot: view });
      }

      // DELETE /bots/:botId/channels/:type
      if (req.method === "DELETE" && segments.length === 4) {
        const view = await manager.unbindChannel(botId, channelType);
        return Response.json({ success: true, bot: view });
      }
    }

    return Response.json({ success: false, error: "not_found" }, { status: 404 });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const status = message.includes("不存在") ? 404 : 400;
    return Response.json({ success: false, error: message }, { status });
  }
}

// ── Per-Bot WebSocket Handlers (`/ws?bot=<botId>`) ──────────────────────────

function sendWsJson(ws: ServerWebSocket<WsBotSocketData>, payload: unknown): void {
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // socket already closed
  }
}

export function handleBotWsOpen(
  ws: ServerWebSocket<WsBotSocketData>,
  manager: BotRuntimeManager = getBotManager(),
): void {
  const botId = ws.data.botId;
  if (!botId) {
    ws.close(1008, "missing botId");
    return;
  }
  sendWsJson(ws, {
    type: "connected",
    botId,
    activeTurn: manager.getActiveTurnSnapshot(botId),
  });
  ws.data.unsubscribeBot = manager.subscribeEvents(botId, (ev) => {
    sendWsJson(ws, ev);
  });
}

export function handleBotWsMessage(
  ws: ServerWebSocket<WsBotSocketData>,
  rawMsg: string | Buffer,
  manager: BotRuntimeManager = getBotManager(),
): void {
  const botId = ws.data.botId;
  if (!botId) return;
  let parsed: { type?: string; text?: string };
  try {
    const text = typeof rawMsg === "string" ? rawMsg : rawMsg.toString("utf-8");
    parsed = JSON.parse(text) as { type?: string; text?: string };
  } catch {
    sendWsJson(ws, { type: "error", botId, code: "INVALID_JSON", message: "无法解析 WebSocket 消息" });
    return;
  }

  if (parsed.type === "ping") {
    sendWsJson(ws, { type: "pong" });
    return;
  }
  if (parsed.type === "interrupt") {
    void manager.interruptBot(botId).catch(() => {});
    return;
  }
  if (parsed.type === "send") {
    const text = (parsed.text ?? "").trim();
    if (!text) {
      sendWsJson(ws, { type: "error", botId, code: "EMPTY_MESSAGE", message: "消息内容不能为空" });
      return;
    }
    void manager.dispatchPrompt(botId, text, "dashboard", "dashboard-user").catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("当前已暂停") || msg.includes("不存在")) {
        sendWsJson(ws, { type: "error", botId, code: "BOT_ERROR", message: msg });
      }
    });
  }
}

export function handleBotWsClose(ws: ServerWebSocket<WsBotSocketData>): void {
  ws.data.unsubscribeBot?.();
  ws.data.unsubscribeBot = undefined;
}
