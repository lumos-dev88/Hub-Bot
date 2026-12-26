import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BotRuntimeManager } from "../bots/manager.js";
import { BotStore } from "../bots/store.js";
import { startHttpServer } from "../http-server.js";
import {
  READ_ONLY_MCP_TOOLS,
  callToolForBot,
  listToolsForBot,
} from "../mcp/tool-groups.js";
import { closeAllBotWebSockets } from "../routes/bots.js";
import { EdgeNodeRegistry } from "./registry.js";
import { hashEdgeNodeToken } from "./store.js";
import type { EdgeNodeRpcMethod, NodeBotView } from "./types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
}

afterEach(() => {
  closeAllBotWebSockets();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("HUB-25 — Edge Node Federation Gateway (/ws/node, SHA-256 pairing, 12 RPCs & single-WS remote bot proxy)", () => {
  it("persists SHA-256 tokenHash (0600, zero plaintext), rejects master API_TOKEN on /ws/node, allows /ws/node while locked, replaces stale sockets, and revokes cleanly", async () => {
    const hubDir = makeTempDir("hub-h25-auth-");
    let locked = false;
    const store = new BotStore(hubDir);
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => locked,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      log: () => {},
      logError: () => {},
    });

    const savedHubDir = process.env.HUB_BOT_DIR;
    const savedApiToken = process.env.HUB_API_TOKEN;
    const adminToken = "hub-admin-master-token-99999";
    process.env.HUB_BOT_DIR = hubDir;
    process.env.HUB_API_TOKEN = adminToken;

    const srv = startHttpServer({ port: 0, host: "127.0.0.1" }, manager);
    const httpBase = `http://127.0.0.1:${srv.port}`;
    const wsBase = `ws://127.0.0.1:${srv.port}`;

    let edgeWs1: WebSocket | null = null;
    let edgeWs2: WebSocket | null = null;

    try {
      // 1. Pure read before any pairing creates ZERO files/dirs
      const emptyListRes = await fetch(`${httpBase}/api/nodes`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(emptyListRes.status).toBe(200);
      expect(emptyListRes.headers.get("X-Request-Id")).toBeTruthy();
      expect(fs.existsSync(manager.edgeNodes.store.filePath)).toBe(false);

      // 2. Pair new edge node via POST /api/nodes/pair
      const pairRes = await fetch(`${httpBase}/api/nodes/pair`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ label: "MacBook-Pro-M4" }),
      });
      expect(pairRes.status).toBe(201);
      const pairJson = (await pairRes.json()) as {
        ok: boolean;
        data: { node: { id: string; pairingId: string; tokenPreview: string; online: boolean }; nodeToken: string; wsPath: string };
      };
      expect(pairJson.ok).toBe(true);
      expect(pairJson.data.wsPath).toBe("/ws/node");
      expect(pairJson.data.nodeToken.startsWith("hn_")).toBe(true);
      expect(pairJson.data.nodeToken.length).toBeGreaterThanOrEqual(27);
      expect(pairJson.data.node.tokenPreview).toBe("hn_***");
      expect(pairJson.data.node.online).toBe(false);

      const { pairingId } = pairJson.data.node;
      const { nodeToken } = pairJson.data;

      // Verify state/nodes.json is 0600 and contains ONLY SHA-256 hash, NEVER plaintext nodeToken
      const diskPath = manager.edgeNodes.store.filePath;
      expect(fs.statSync(diskPath).mode & 0o777).toBe(0o600);
      const rawDisk = fs.readFileSync(diskPath, "utf-8");
      expect(rawDisk).not.toContain(nodeToken);
      expect(rawDisk).toContain(hashEdgeNodeToken(nodeToken));

      // 3. /ws/node MUST reject admin master API_TOKEN and invalid tokens with 401
      const masterTry = await fetch(`${httpBase}/ws/node`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(masterTry.status).toBe(401);

      const badTry = await fetch(`${httpBase}/ws/node?token=hn_invalid_token_1234567890`);
      expect(badTry.status).toBe(401);

      // 4. /ws/node allows valid nodeToken even when Hub is locked (read-only connection establishment)
      locked = true;
      const ws1Frames: Array<Record<string, unknown>> = [];
      let ws1Closed: { code: number; reason: string } | undefined;
      edgeWs1 = new WebSocket(`${wsBase}/ws/node?token=${encodeURIComponent(nodeToken)}`);
      edgeWs1.onmessage = (ev) => ws1Frames.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
      edgeWs1.onclose = (ev) => {
        ws1Closed = { code: ev.code, reason: ev.reason };
      };

      await waitFor(() => ws1Frames.some((f) => f.type === "hub_welcome"));
      expect(ws1Frames[0]).toMatchObject({ type: "hub_welcome", pairingId });
      expect(manager.edgeNodes.getOnlineNodeCount()).toBe(1);

      // While locked: mutating POST /api/nodes/pair & DELETE /api/nodes/:key MUST return 423 HUB_LOCKED,
      // while GET /api/nodes remains readable (200)
      const lockedPair = await fetch(`${httpBase}/api/nodes/pair`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ label: "blocked" }),
      });
      expect(lockedPair.status).toBe(423);
      expect(((await lockedPair.json()) as { error: { code: string } }).error.code).toBe("HUB_LOCKED");

      const lockedGet = await fetch(`${httpBase}/api/nodes`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(lockedGet.status).toBe(200);
      locked = false;

      // 5. Duplicate connection on same pairingId (using Authorization: Bearer header) replaces stale ws1 cleanly
      const ws2Frames: Array<Record<string, unknown>> = [];
      let ws2Closed: { code: number; reason: string } | undefined;
      edgeWs2 = new WebSocket(`${wsBase}/ws/node`, {
        headers: { Authorization: `Bearer ${nodeToken}` },
      } as unknown as string[]);
      edgeWs2.onmessage = (ev) => ws2Frames.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
      edgeWs2.onclose = (ev) => {
        ws2Closed = { code: ev.code, reason: ev.reason };
      };

      await waitFor(() => ws2Frames.some((f) => f.type === "hub_welcome") && ws1Closed !== undefined);
      expect(ws1Closed?.reason).toBe("replaced_by_new_connection");
      expect(manager.edgeNodes.getOnlineNodeCount()).toBe(1);

      // Send node_hello binding real nodeId
      edgeWs2.send(
        JSON.stringify({
          type: "node_hello",
          nodeId: "node-mac-m4",
          name: "MacBook-Dev",
          hostname: "macbook.local",
          os: "darwin",
          arch: "arm64",
          version: "0.1.0-dev",
          bots: [],
          detectedFrameworks: [
            {
              id: "antigravity",
              label: "Antigravity (ACP)",
              command: "agy",
              args: ["acp"],
              available: true,
              resolvedPath: "/usr/local/bin/agy",
            },
          ],
          ts: new Date().toISOString(),
        }),
      );
      await waitFor(() => manager.edgeNodes.getNodeView("node-mac-m4")?.name === "MacBook-Dev");

      // 6. Revoke via self-reported nodeId -> disconnects ws2 with 1008 and blocks reconnect with 401
      const delRes = await fetch(`${httpBase}/api/nodes/node-mac-m4`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(delRes.status).toBe(200);
      expect(await delRes.json()).toMatchObject({ ok: true, data: { deleted: true, id: pairingId } });

      await waitFor(() => ws2Closed !== undefined);
      expect(ws2Closed?.reason).toBe("pairing_revoked");
      expect(manager.edgeNodes.getOnlineNodeCount()).toBe(0);

      const postRevokeTry = await fetch(`${httpBase}/ws/node?token=${encodeURIComponent(nodeToken)}`);
      expect(postRevokeTry.status).toBe(401);
    } finally {
      try {
        edgeWs1?.close();
      } catch {}
      try {
        edgeWs2?.close();
      } catch {}
      srv.stop(true);
      await manager.stopAll();
      if (savedHubDir === undefined) delete process.env.HUB_BOT_DIR;
      else process.env.HUB_BOT_DIR = savedHubDir;
      if (savedApiToken === undefined) delete process.env.HUB_API_TOKEN;
      else process.env.HUB_API_TOKEN = savedApiToken;
    }
  });

  it("proxies all 12 RPC methods, handles node_event updates, offline 503, RPC timeout 504, and single-WS browser sub_node_bot ref-counted streaming + disconnect cleanup", async () => {
    const hubDir = makeTempDir("hub-h25-e2e-");
    const store = new BotStore(hubDir);
    const wsDefault = store.resolveWorkspaceOrThrow();
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      log: () => {},
      logError: () => {},
    });

    const savedHubDir = process.env.HUB_BOT_DIR;
    const savedApiToken = process.env.HUB_API_TOKEN;
    const adminToken = "hub-admin-e2e-token-12345";
    process.env.HUB_BOT_DIR = hubDir;
    process.env.HUB_API_TOKEN = adminToken;

    const srv = startHttpServer({ port: 0, host: "127.0.0.1" }, manager);
    const httpBase = `http://127.0.0.1:${srv.port}`;
    const wsBase = `ws://127.0.0.1:${srv.port}`;

    let edgeWs: WebSocket | null = null;
    let browserWs1: WebSocket | null = null;
    let browserWs2: WebSocket | null = null;

    try {
      const { node, nodeToken } = manager.edgeNodes.pairNode("Linux-Runner");
      const pairingId = node.pairingId;

      // Offline node proxy MUST return 503 NODE_OFFLINE
      const offlineRes = await fetch(`${httpBase}/api/nodes/${pairingId}/logs`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(offlineRes.status).toBe(503);
      expect(((await offlineRes.json()) as { error: { code: string } }).error.code).toBe("NODE_OFFLINE");

      // Connect mock hub-node edge client (strictly matching Go contract/hub-node-v1 nested { bot, runtime })
      const edgeReceived: Array<Record<string, unknown>> = [];
      const nowStr = new Date().toISOString();
      const edgeBots: NodeBotView[] = [
        {
          bot: {
            id: "nbot-1",
            name: "Edge-Claude",
            description: "edge worker",
            framework: "antigravity",
            workingDir: "/tmp/edge-1",
            enabled: true,
            createdAt: nowStr,
            updatedAt: nowStr,
          },
          runtime: {
            status: "running",
            activeTurns: 0,
            updatedAt: nowStr,
          },
        },
      ];
      let failStartOnce = false;

      edgeWs = new WebSocket(`${wsBase}/ws/node?token=${encodeURIComponent(nodeToken)}`);
      edgeWs.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
        edgeReceived.push(msg);

        if (msg.type === "hub_welcome") {
          edgeWs!.send(
            JSON.stringify({
              type: "node_hello",
              nodeId: "node-linux-01",
              name: "Linux-Dev-Box",
              hostname: "linux-box",
              os: "linux",
              arch: "amd64",
              version: "0.1.0",
              bots: edgeBots,
              detectedFrameworks: [
                {
                  id: "antigravity",
                  label: "Antigravity (ACP)",
                  command: "agy",
                  args: ["acp"],
                  available: true,
                },
              ],
              ts: new Date().toISOString(),
            }),
          );
          return;
        }

        if (msg.type === "rpc_request") {
          const reqId = String(msg.reqId);
          const method = String(msg.method) as EdgeNodeRpcMethod;
          const params = (msg.params ?? {}) as Record<string, unknown>;

          if (method === "start_bot" && failStartOnce) {
            failStartOnce = false;
            edgeWs!.send(
              JSON.stringify({
                type: "rpc_response",
                reqId,
                ok: false,
                error: { code: "BOT_START_FAILED", message: "binary not found" },
              }),
            );
            return;
          }

          let data: unknown;
          switch (method) {
            case "get_info":
              data = { nodeId: "node-linux-01", name: "Linux-Dev-Box", version: "0.1.0" };
              break;
            case "list_bots":
              data = { bots: edgeBots };
              break;
            case "create_bot": {
              const created: NodeBotView = {
                bot: {
                  id: "nbot-2",
                  name: String(params.name),
                  description: "",
                  framework: String(params.framework),
                  workingDir: String(params.workingDir ?? "/tmp/edge-2"),
                  enabled: true,
                  createdAt: nowStr,
                  updatedAt: nowStr,
                },
                runtime: {
                  status: "stopped",
                  activeTurns: 0,
                  updatedAt: nowStr,
                },
              };
              edgeBots.push(created);
              data = created;
              break;
            }
            case "update_bot": {
              const target = edgeBots.find((b) => b.bot.id === params.botId)!;
              target.bot.name = String(params.name ?? target.bot.name);
              data = target;
              break;
            }
            case "start_bot":
            case "restart_bot": {
              const target = edgeBots.find((b) => b.bot.id === params.botId)!;
              target.runtime.status = "running";
              data = target;
              break;
            }
            case "stop_bot": {
              const target = edgeBots.find((b) => b.bot.id === params.botId)!;
              target.runtime.status = "stopped";
              data = target;
              break;
            }
            case "delete_bot": {
              const idx = edgeBots.findIndex((b) => b.bot.id === params.botId);
              if (idx >= 0) edgeBots.splice(idx, 1);
              data = { deleted: true, id: params.botId };
              break;
            }
            case "interrupt_bot":
              data = { interrupted: true };
              break;
            case "get_messages":
              data = { botId: params.botId, messages: [{ id: "m1", role: "user", text: "hi" }] };
              break;
            case "send_prompt":
              data = { turnId: "turn-edge-1", botId: params.botId, accepted: true };
              break;
            case "get_logs":
              data = { entries: [{ ts: "2026-12-26T00:00:00Z", level: "info", msg: "edge ok" }] };
              break;
          }

          edgeWs!.send(JSON.stringify({ type: "rpc_response", reqId, ok: true, data }));
        }
      };

      await waitFor(() => manager.edgeNodes.getNodeView("node-linux-01")?.online === true);

      // Edge ping -> Hub pong
      edgeWs.send(JSON.stringify({ type: "ping" }));
      await waitFor(() => edgeReceived.some((m) => m.type === "pong"));

      // Connect Browser WS 1 (single multiplexed /ws) and subscribe workspace + remote bot
      const b1Frames: Array<Record<string, unknown>> = [];
      browserWs1 = new WebSocket(`${wsBase}/ws?token=${encodeURIComponent(adminToken)}`);
      browserWs1.onmessage = (ev) => b1Frames.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
      await waitFor(() => b1Frames.some((f) => f.type === "ws_connected"));

      browserWs1.send(JSON.stringify({ type: "sub_workspace", workspaceId: wsDefault.id }));
      await waitFor(() => b1Frames.some((f) => f.type === "workspace_event"));

      // Test all 12 RPC methods (direct + REST endpoints)
      const infoRes = await manager.edgeNodes.callRpc("node-linux-01", "get_info", {});
      expect(infoRes).toMatchObject({ nodeId: "node-linux-01" });
      const listRes = await manager.edgeNodes.callRpc("node-linux-01", "list_bots", {});
      expect((listRes as { bots: NodeBotView[] }).bots).toHaveLength(1);

      const authHeaders = {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      };

      // create_bot (201)
      const createRes = await fetch(`${httpBase}/api/nodes/node-linux-01/bots`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ name: "Edge-Codex", framework: "custom", workingDir: "/tmp/edge-2" }),
      });
      expect(createRes.status).toBe(201);
      expect(((await createRes.json()) as { data: NodeBotView }).data.bot.id).toBe("nbot-2");

      // update_bot (200)
      const patchRes = await fetch(`${httpBase}/api/nodes/${pairingId}/bots/nbot-2`, {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ name: "Edge-Codex-Renamed" }),
      });
      expect(patchRes.status).toBe(200);
      expect(((await patchRes.json()) as { data: NodeBotView }).data.bot.name).toBe("Edge-Codex-Renamed");

      // Remote BOT_START_FAILED -> 502 BOT_START_FAILED
      failStartOnce = true;
      const failStartRes = await fetch(`${httpBase}/api/nodes/${pairingId}/bots/nbot-2/start`, {
        method: "POST",
        headers: authHeaders,
      });
      expect(failStartRes.status).toBe(502);
      expect(((await failStartRes.json()) as { error: { code: string } }).error.code).toBe("BOT_START_FAILED");

      // start / stop / restart / interrupt / messages / prompt (202) / logs
      expect(
        (await fetch(`${httpBase}/api/nodes/${pairingId}/bots/nbot-2/start`, { method: "POST", headers: authHeaders }))
          .status,
      ).toBe(200);
      expect(
        (await fetch(`${httpBase}/api/nodes/${pairingId}/bots/nbot-2/stop`, { method: "POST", headers: authHeaders }))
          .status,
      ).toBe(200);
      expect(
        (await fetch(`${httpBase}/api/nodes/${pairingId}/bots/nbot-2/restart`, { method: "POST", headers: authHeaders }))
          .status,
      ).toBe(200);
      expect(
        (
          await fetch(`${httpBase}/api/nodes/${pairingId}/bots/nbot-2/interrupt`, {
            method: "POST",
            headers: authHeaders,
          })
        ).status,
      ).toBe(200);

      const msgsRes = await fetch(`${httpBase}/api/nodes/${pairingId}/bots/nbot-1/messages?limit=50`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(msgsRes.status).toBe(200);
      expect(((await msgsRes.json()) as { data: { messages: unknown[] } }).data.messages).toHaveLength(1);

      const promptRes = await fetch(`${httpBase}/api/nodes/${pairingId}/bots/nbot-1/prompt`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ text: "hello remote" }),
      });
      expect(promptRes.status).toBe(202);
      expect(((await promptRes.json()) as { data: { accepted: boolean } }).data.accepted).toBe(true);

      const logsRes = await fetch(`${httpBase}/api/nodes/${pairingId}/logs?limit=20&level=info`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(logsRes.status).toBe(200);
      expect(((await logsRes.json()) as { data: { entries: unknown[] } }).data.entries).toHaveLength(1);

      // Edge node emits node_event(bot_updated) -> Browser 1 receives workspace_event(edge_node_updated)
      edgeWs.send(
        JSON.stringify({
          type: "node_event",
          event: {
            type: "bot_updated",
            ts: new Date().toISOString(),
            botId: "nbot-1",
            bot: {
              bot: {
                id: "nbot-1",
                name: "Edge-Claude-Live",
                description: "edge worker",
                framework: "antigravity",
                workingDir: "/tmp/edge-1",
                enabled: true,
                createdAt: nowStr,
                updatedAt: nowStr,
              },
              runtime: {
                status: "running",
                activeTurns: 1,
                updatedAt: nowStr,
              },
            },
          },
        }),
      );
      await waitFor(() =>
        b1Frames.some(
          (f) =>
            f.type === "workspace_event" &&
            (f.event as { type?: string; reason?: string })?.type === "edge_node_updated" &&
            (f.event as { reason?: string })?.reason === "bots_updated",
        ),
      );
      expect(manager.edgeNodes.getNodeView(pairingId)?.bots[0]?.bot.name).toBe("Edge-Claude-Live");
      expect(manager.edgeNodes.getNodeView(pairingId)?.bots[0]?.runtime.activeTurns).toBe(1);

      // Reference-counted sub_node_bot across TWO browsers on the same remote bot
      browserWs1.send(JSON.stringify({ type: "sub_node_bot", nodeId: "node-linux-01", botId: "nbot-1" }));
      await waitFor(
        () =>
          b1Frames.some(
            (f) =>
              f.type === "node_bot_event" &&
              f.nodeId === pairingId &&
              f.botId === "nbot-1" &&
              (f.event as { type?: string; status?: string; activeTurns?: number })?.type === "connected" &&
              (f.event as { status?: string })?.status === "running" &&
              (f.event as { activeTurns?: number })?.activeTurns === 1,
          ) && edgeReceived.filter((m) => m.type === "sub_bot" && m.botId === "nbot-1").length === 1,
      );

      const b2Frames: Array<Record<string, unknown>> = [];
      browserWs2 = new WebSocket(`${wsBase}/ws?token=${encodeURIComponent(adminToken)}`);
      browserWs2.onmessage = (ev) => b2Frames.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
      await waitFor(() => b2Frames.some((f) => f.type === "ws_connected"));

      browserWs2.send(JSON.stringify({ type: "sub_node_bot", nodeId: pairingId, botId: "nbot-1" }));
      await waitFor(() =>
        b2Frames.some((f) => f.type === "node_bot_event" && f.botId === "nbot-1"),
      );
      // Refcount went 1 -> 2, so edge MUST still have received only ONE sub_bot for nbot-1!
      expect(edgeReceived.filter((m) => m.type === "sub_bot" && m.botId === "nbot-1")).toHaveLength(1);

      // Edge pushes bot_event(delta) -> BOTH browsers receive node_bot_event
      edgeWs.send(
        JSON.stringify({
          type: "bot_event",
          botId: "nbot-1",
          event: { type: "delta", text: "remote chunk 1", ts: new Date().toISOString() },
        }),
      );
      await waitFor(
        () =>
          b1Frames.some((f) => f.type === "node_bot_event" && (f.event as { text?: string })?.text === "remote chunk 1") &&
          b2Frames.some((f) => f.type === "node_bot_event" && (f.event as { text?: string })?.text === "remote chunk 1"),
      );

      // Browser 1 switches sub_node_bot to nbot-2 (zero disconnect!) and sends node_bot_send + node_bot_interrupt
      browserWs1.send(JSON.stringify({ type: "sub_node_bot", nodeId: pairingId, botId: "nbot-2" }));
      await waitFor(() => edgeReceived.some((m) => m.type === "sub_bot" && m.botId === "nbot-2"));
      // nbot-1 still has browserWs2 subscribed (refcount 1), so NO unsub_bot(nbot-1) yet
      expect(edgeReceived.some((m) => m.type === "unsub_bot" && m.botId === "nbot-1")).toBe(false);

      browserWs1.send(
        JSON.stringify({ type: "node_bot_send", nodeId: pairingId, botId: "nbot-2", text: "ws prompt to nbot-2" }),
      );
      browserWs1.send(JSON.stringify({ type: "node_bot_interrupt", nodeId: pairingId, botId: "nbot-2" }));
      await waitFor(
        () =>
          edgeReceived.some(
            (m) => m.type === "rpc_request" && m.method === "send_prompt" && (m.params as { botId?: string })?.botId === "nbot-2",
          ) &&
          edgeReceived.some(
            (m) => m.type === "rpc_request" && m.method === "interrupt_bot" && (m.params as { botId?: string })?.botId === "nbot-2",
          ),
      );

      // Delete nbot-2 via REST
      const delBotRes = await fetch(`${httpBase}/api/nodes/${pairingId}/bots/nbot-2`, {
        method: "DELETE",
        headers: authHeaders,
      });
      expect(delBotRes.status).toBe(200);

      // Disconnect browserWs2 -> refcount for nbot-1 drops 1 -> 0 -> edge receives unsub_bot(nbot-1)
      browserWs2.close();
      await waitFor(() => edgeReceived.some((m) => m.type === "unsub_bot" && m.botId === "nbot-1"));
      expect(manager.edgeNodes.getNodeBotSubscriberCount(pairingId, "nbot-1")).toBe(0);

      // Disconnect browserWs1 -> refcount for nbot-2 drops 1 -> 0 -> edge receives unsub_bot(nbot-2)
      browserWs1.close();
      await waitFor(() => edgeReceived.some((m) => m.type === "unsub_bot" && m.botId === "nbot-2"));
      expect(manager.edgeNodes.getNodeBotSubscriberCount(pairingId, "nbot-2")).toBe(0);
    } finally {
      try {
        browserWs1?.close();
      } catch {}
      try {
        browserWs2?.close();
      } catch {}
      try {
        edgeWs?.close();
      } catch {}
      srv.stop(true);
      await manager.stopAll();
      if (savedHubDir === undefined) delete process.env.HUB_BOT_DIR;
      else process.env.HUB_BOT_DIR = savedHubDir;
      if (savedApiToken === undefined) delete process.env.HUB_API_TOKEN;
      else process.env.HUB_API_TOKEN = savedApiToken;
    }
  });

  it("rejects timed-out RPC calls with 504 NODE_RPC_TIMEOUT", async () => {
    const hubDir = makeTempDir("hub-h25-timeout-");
    const registry = new EdgeNodeRegistry({
      hubDir,
      defaultRpcTimeoutMs: 60,
      startRpcTimeoutMs: 80,
    });
    const { node } = registry.pairNode("Slow-Node");

    const mockEdgeSocket = {
      data: { kind: "edge_node" as const, pairingId: node.pairingId },
      send: () => 1, // swallows rpc_request without responding
      close: () => {},
    };

    try {
      registry.handleNodeWsOpen(mockEdgeSocket);
      let caught: unknown;
      try {
        await registry.callRpc(node.pairingId, "get_info", {});
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as { status?: number; code?: string }).status).toBe(504);
      expect((caught as { status?: number; code?: string }).code).toBe("NODE_RPC_TIMEOUT");
    } finally {
      registry.stop();
    }
  });

  it("persists gitEngine from node_hello, proxies HUB-26 inspect/git REST endpoints with lock rules, and conditionally enables read-only HUB_NODES_REVIEW_GROUP MCP tools", async () => {
    const hubDir = makeTempDir("hub-h26-nodes-review-");
    let locked = false;
    const store = new BotStore(hubDir);
    const leaderBot = store.createBot({ name: "架构师", framework: "custom", tier: "leader", enabled: true });
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => locked,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      log: () => {},
      logError: () => {},
    });

    const savedHubDir = process.env.HUB_BOT_DIR;
    const savedApiToken = process.env.HUB_API_TOKEN;
    const adminToken = "hub26-nodes-review-token-xyz";
    process.env.HUB_BOT_DIR = hubDir;
    process.env.HUB_API_TOKEN = adminToken;

    const srv = startHttpServer({ port: 0, host: "127.0.0.1" }, manager);
    const httpBase = `http://127.0.0.1:${srv.port}`;
    const wsBase = `ws://127.0.0.1:${srv.port}`;

    let edgeWs: WebSocket | null = null;

    try {
      const mcpCtx = {
        botId: leaderBot.id,
        manager,
        isHubLocked: () => locked,
        restartHandler: () => ({ accepted: false, message: "disabled" }),
      };

      // 1. Before any paired edge node exists, HUB_NODES_REVIEW_GROUP MUST NOT be mounted!
      const toolsBeforePair = listToolsForBot(mcpCtx).map((t) => t.name);
      expect(toolsBeforePair).not.toContain("node_inspect_changes");
      expect(toolsBeforePair).not.toContain("node_read_file");
      expect(toolsBeforePair).not.toContain("node_grep_files");
      expect(READ_ONLY_MCP_TOOLS.has("node_inspect_changes")).toBe(true);
      expect(READ_ONLY_MCP_TOOLS.has("node_read_file")).toBe(true);
      expect(READ_ONLY_MCP_TOOLS.has("node_grep_files")).toBe(true);

      // 2. Pair edge node -> HUB_NODES_REVIEW_GROUP automatically appears in tools/list
      const { node, nodeToken } = manager.edgeNodes.pairNode("Win-Edge-Box");
      const pairingId = node.pairingId;

      const toolsAfterPair = listToolsForBot(mcpCtx).map((t) => t.name);
      expect(toolsAfterPair).toContain("node_inspect_changes");
      expect(toolsAfterPair).toContain("node_read_file");
      expect(toolsAfterPair).toContain("node_grep_files");

      // 3. Mock edge connects and reports gitEngine in node_hello + handles 6 new RPCs
      edgeWs = new WebSocket(`${wsBase}/ws/node?token=${encodeURIComponent(nodeToken)}`);
      edgeWs.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
        if (msg.type === "hub_welcome") {
          edgeWs!.send(
            JSON.stringify({
              type: "node_hello",
              nodeId: "node-win-01",
              name: "Windows-Builder",
              hostname: "win-box",
              os: "windows",
              arch: "amd64",
              version: "0.2.0",
              gitEngine: { mode: "builtin", systemAvailable: false, version: "go-git/v5" },
              bots: [{ id: "nbot-win-1", name: "WinBot", framework: "codex", status: "running" }],
              detectedFrameworks: [{ framework: "codex", available: true }],
              ts: new Date().toISOString(),
            }),
          );
          return;
        }
        if (msg.type === "rpc_request") {
          const reqId = String(msg.reqId);
          const method = String(msg.method);
          const params = (msg.params ?? {}) as Record<string, unknown>;
          let data: unknown;
          switch (method) {
            case "inspect_changes":
              data = {
                botId: params.botId,
                workingDir: "C:\\work\\app",
                mode: "snapshot",
                gitEngine: { mode: "builtin", systemAvailable: false, version: "go-git/v5" },
                baseTime: "2026-12-26T06:00:00.000Z",
                files: [{ path: "src/app.ts", status: "modified" }],
                totalFiles: 1,
                ...(params.path ? { selectedPath: params.path, diff: "--- a/src/app.ts\n+++ b/src/app.ts\n+ok" } : {}),
              };
              break;
            case "list_files":
              data = {
                botId: params.botId,
                root: ".",
                entries: [{ path: "src/app.ts", name: "app.ts", isDir: false, sizeBytes: 42 }],
                truncated: false,
              };
              break;
            case "read_file":
              data = {
                botId: params.botId,
                path: params.path,
                content: "const token = 'sk-secret-key-999999999999';\nexport const ok = true;\n",
                totalLines: 2,
                startLine: 1,
                endLine: 2,
                truncated: false,
                binary: false,
              };
              break;
            case "grep_files":
              data = {
                botId: params.botId,
                query: params.query,
                matches: [{ path: "src/app.ts", line: 2, text: "export const ok = true;" }],
                truncated: false,
              };
              break;
            case "git_sync":
              data = {
                botId: params.botId,
                engine: "builtin",
                remoteName: params.remoteName ?? "hub-internal",
                branch: params.branch ?? "main",
                synced: true,
              };
              break;
            case "git_push_branch":
              data = {
                botId: params.botId,
                engine: "builtin",
                remoteName: params.remoteName ?? "hub-internal",
                branch: params.branch ?? `bot/${String(params.botId)}`,
                commitHash: "1234567890abcdef1234567890abcdef12345678",
                pushed: true,
                filesCommitted: 1,
              };
              break;
          }
          edgeWs!.send(JSON.stringify({ type: "rpc_response", reqId, ok: true, data }));
        }
      };

      await waitFor(() => manager.edgeNodes.getNodeView("node-win-01")?.gitEngine?.mode === "builtin");
      expect(manager.edgeNodes.getNodeView(pairingId)?.gitEngine).toEqual({
        mode: "builtin",
        systemAvailable: false,
        version: "go-git/v5",
      });

      // 4. While Hub is LOCKED: 4 read-only REST proxies & 3 MCP review tools MUST stay allowed,
      //    while git/sync & git/push MUST return 423 HUB_LOCKED!
      locked = true;
      const auth = { Authorization: `Bearer ${adminToken}` };
      const authJson = { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" };

      expect(
        (await fetch(`${httpBase}/api/nodes/node-win-01/bots/nbot-win-1/changes?path=src/app.ts`, { headers: auth }))
          .status,
      ).toBe(200);
      expect(
        (await fetch(`${httpBase}/api/nodes/node-win-01/bots/nbot-win-1/files?maxDepth=2`, { headers: auth })).status,
      ).toBe(200);
      expect(
        (await fetch(`${httpBase}/api/nodes/node-win-01/bots/nbot-win-1/file?path=src/app.ts`, { headers: auth }))
          .status,
      ).toBe(200);
      expect(
        (await fetch(`${httpBase}/api/nodes/node-win-01/bots/nbot-win-1/grep?query=ok`, { headers: auth })).status,
      ).toBe(200);

      // Mutating git/sync & git/push blocked with 423 while locked
      expect(
        (
          await fetch(`${httpBase}/api/nodes/node-win-01/bots/nbot-win-1/git/sync`, {
            method: "POST",
            headers: authJson,
            body: JSON.stringify({ repoUrl: "/git/ws-default/demo.git" }),
          })
        ).status,
      ).toBe(423);
      expect(
        (
          await fetch(`${httpBase}/api/nodes/node-win-01/bots/nbot-win-1/git/push`, {
            method: "POST",
            headers: authJson,
            body: JSON.stringify({ repoUrl: "/git/ws-default/demo.git" }),
          })
        ).status,
      ).toBe(423);

      // All 3 MCP read-only review tools stay executable while locked AND redact secrets!
      const mcpChanges = await callToolForBot(mcpCtx, "node_inspect_changes", {
        nodeKey: "node-win-01",
        botId: "nbot-win-1",
      });
      expect(mcpChanges?.isError).toBeUndefined();
      expect(mcpChanges?.content[0]?.text).toContain("src/app.ts");

      const mcpRead = await callToolForBot(mcpCtx, "node_read_file", {
        nodeKey: "node-win-01",
        botId: "nbot-win-1",
        path: "src/app.ts",
      });
      expect(mcpRead?.isError).toBeUndefined();
      expect(mcpRead?.content[0]?.text).not.toContain("sk-secret-key-999999999999");
      expect(mcpRead?.content[0]?.text).toContain("export const ok = true;");

      const mcpGrep = await callToolForBot(mcpCtx, "node_grep_files", {
        nodeKey: "node-win-01",
        botId: "nbot-win-1",
        query: "ok",
      });
      expect(mcpGrep?.isError).toBeUndefined();
      expect(mcpGrep?.content[0]?.text).toContain("src/app.ts");

      // 5. Unlock -> git/sync & git/push succeed
      locked = false;
      const syncRes = await fetch(`${httpBase}/api/nodes/node-win-01/bots/nbot-win-1/git/sync`, {
        method: "POST",
        headers: authJson,
        body: JSON.stringify({ repoUrl: "/git/ws-default/demo.git", branch: "main" }),
      });
      expect(syncRes.status).toBe(200);
      expect(((await syncRes.json()) as { data: { synced: boolean } }).data.synced).toBe(true);

      const pushRes = await fetch(`${httpBase}/api/nodes/node-win-01/bots/nbot-win-1/git/push`, {
        method: "POST",
        headers: authJson,
        body: JSON.stringify({ repoUrl: "/git/ws-default/demo.git", branch: "bot/nbot-win-1" }),
      });
      expect(pushRes.status).toBe(200);
      expect(((await pushRes.json()) as { data: { pushed: boolean } }).data.pushed).toBe(true);

      // 6. Disconnect -> persisted gitEngine survives in GET /api/nodes even while offline!
      edgeWs.close();
      await waitFor(() => manager.edgeNodes.getNodeView(pairingId)?.online === false);
      expect(manager.edgeNodes.getNodeView(pairingId)?.gitEngine).toEqual({
        mode: "builtin",
        systemAvailable: false,
        version: "go-git/v5",
      });
    } finally {
      try {
        edgeWs?.close();
      } catch {}
      srv.stop(true);
      await manager.stopAll();
      if (savedHubDir === undefined) delete process.env.HUB_BOT_DIR;
      else process.env.HUB_BOT_DIR = savedHubDir;
      if (savedApiToken === undefined) delete process.env.HUB_API_TOKEN;
      else process.env.HUB_API_TOKEN = savedApiToken;
    }
  });
});
