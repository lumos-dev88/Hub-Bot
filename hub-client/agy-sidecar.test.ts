import { describe, expect, it } from "bun:test";
import os from "node:os";
import path from "node:path";
import {
  AgySidecarSupervisor,
  formatInboundPrompt,
  makeInstanceId,
  selectConversations,
  type AgyConversation,
  type SidecarConfig,
} from "./agy-sidecar.js";

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(20);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe("selectConversations", () => {
  const baseConvs: AgyConversation[] = [
    {
      id: "conv-old-pinned",
      annotations: { title: "Pinned Old", pinned: true, tags: ["ui"] },
      state: { updateTime: "2026-12-18T10:00:00Z" },
    },
    {
      id: "conv-new",
      annotations: { title: "Newest Active" },
      state: { updateTime: "2026-12-20T12:00:00Z" },
    },
    {
      id: "conv-archived",
      annotations: { title: "Archived One", archived: true, pinned: true },
      state: { updateTime: "2026-12-20T13:00:00Z" },
    },
    {
      id: "conv-child",
      metadata: { parentConversationId: "conv-new" },
      annotations: { title: "Subagent Child" },
      state: { updateTime: "2026-12-20T14:00:00Z" },
    },
    {
      id: "conv-summary-only",
      state: { summary: "Fallback Summary Title", updateTime: "2026-12-19T12:00:00Z" },
    },
  ];

  it("prioritizes pinned conversations, sorts by updateTime desc, and filters archived/child", () => {
    const selected = selectConversations(baseConvs, { maxConversations: 5 });
    expect(selected.map((c) => c.id)).toEqual(["conv-old-pinned", "conv-new", "conv-summary-only"]);
    expect(selected[0].displayName).toBe("[AGY] 📌 Pinned Old");
    expect(selected[1].displayName).toBe("[AGY] Newest Active");
    expect(selected[2].displayName).toBe("[AGY] Fallback Summary Title");
  });

  it("respects maxConversations, pinnedOnly, and requiredTag", () => {
    expect(selectConversations(baseConvs, { maxConversations: 2 }).map((c) => c.id)).toEqual([
      "conv-old-pinned",
      "conv-new",
    ]);
    expect(selectConversations(baseConvs, { maxConversations: 5, pinnedOnly: true }).map((c) => c.id)).toEqual([
      "conv-old-pinned",
    ]);
    expect(selectConversations(baseConvs, { maxConversations: 5, requiredTag: "ui" }).map((c) => c.id)).toEqual([
      "conv-old-pinned",
    ]);
  });
});

describe("formatInboundPrompt", () => {
  it("formats devtailor review preserving multiline content and reply instructions", () => {
    const prompt = formatInboundPrompt({
      type: "message",
      channel: "devtailor",
      from: "DevTailor",
      fromId: "devtailor-local",
      content: "## Current Page\nhttps://example.com\n\n## User Intent\n把按钮改蓝一点",
      raw: {
        kind: "review",
        turn_id: "abcdef123456",
        page_url: "https://example.com/dashboard",
        client_id: "tab-42",
      },
    });

    expect(prompt).not.toBeNull();
    expect(prompt!).toContain("turn_id: abcdef123456");
    expect(prompt!).toContain("page_url: https://example.com/dashboard");
    expect(prompt!).toContain("## Current Page\nhttps://example.com");
    expect(prompt!).toContain('reply 工具回复用户（turn_id="abcdef123456"');
  });

  it("returns null for devtailor cancel and non-message events", () => {
    expect(
      formatInboundPrompt({
        type: "message",
        channel: "devtailor",
        content: "cancel",
        raw: { kind: "cancel", turn_id: "abcdef123456" },
      }),
    ).toBeNull();

    expect(formatInboundPrompt({ type: "connected" })).toBeNull();
    expect(formatInboundPrompt({ type: "history", channel: "wechat" })).toBeNull();
  });

  it("formats non-devtailor channel messages with hub_reply instructions", () => {
    const prompt = formatInboundPrompt({
      type: "message",
      channel: "wechat",
      from: "Alice",
      fromId: "wx-user-1",
      content: "帮我看下线上日志",
    });

    expect(prompt).not.toBeNull();
    expect(prompt!).toContain("[Forge Hub · wechat]");
    expect(prompt!).toContain('hub_reply(channel="wechat", to="wx-user-1"');
  });
});

describe("AgySidecarSupervisor WebSocket integration", () => {
  it("registers active conversations, forwards reviews, updates titles, and removes unselected ones", async () => {
    const readyEvents: Array<{ instanceId: string; payload: Record<string, unknown> }> = [];
    const closedInstances: string[] = [];
    const sockets = new Map<string, { send: (data: string) => void }>();

    const server = Bun.serve<{ instanceId: string }>({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        const url = new URL(req.url);
        const instanceId = url.searchParams.get("instance") ?? "";
        if (url.pathname === "/ws" && srv.upgrade(req, { data: { instanceId } })) {
          return undefined;
        }
        return new Response("Not Found", { status: 404 });
      },
      websocket: {
        open(ws) {
          sockets.set(ws.data.instanceId, ws);
          ws.send(JSON.stringify({ type: "connected", protocol: 1 }));
        },
        message(ws, message) {
          const parsed = JSON.parse(String(message)) as Record<string, unknown>;
          if (parsed.type === "ready") {
            readyEvents.push({ instanceId: ws.data.instanceId, payload: parsed });
          }
        },
        close(ws) {
          sockets.delete(ws.data.instanceId);
          closedInstances.push(ws.data.instanceId);
        },
      },
    });

    let currentConvs: AgyConversation[] = [
      {
        id: "conv-1",
        annotations: { title: "Frontend Polish", pinned: true },
        state: { updateTime: "2026-12-20T10:00:00Z" },
      },
      {
        id: "conv-2",
        annotations: { title: "API Fix" },
        state: { updateTime: "2026-12-20T09:00:00Z" },
      },
    ];

    const sent: Array<{ conversationId: string; content: string }> = [];
    const logs: string[] = [];

    const config: SidecarConfig = {
      hubUrl: `http://127.0.0.1:${server.port}`,
      hubDir: path.join(os.tmpdir(), `agy-sidecar-test-${Date.now()}`),
      hubToken: "test-token",
      lsAddress: "127.0.0.1:1",
      csrfToken: "csrf",
      agentapiExe: "agentapi",
      channels: ["devtailor"],
      maxConversations: 5,
      pollIntervalMs: 60_000,
      pinnedOnly: false,
    };

    const supervisor = new AgySidecarSupervisor(
      config,
      async () => currentConvs,
      async (conversationId, content) => {
        sent.push({ conversationId, content });
        return { code: 0, stdout: "", stderr: "" };
      },
      (level, msg) => logs.push(`${level}:${msg}`),
    );

    try {
      await supervisor.start();
      await waitFor(() => readyEvents.length === 2);

      const inst1 = makeInstanceId("conv-1");
      const inst2 = makeInstanceId("conv-2");
      expect(readyEvents.find((e) => e.instanceId === inst1)?.payload).toMatchObject({
        type: "ready",
        isChannel: true,
        projectName: "[AGY] 📌 Frontend Polish",
        channels: ["devtailor"],
      });

      // Push a review and a cancel to conv-1
      sockets.get(inst1)!.send(
        JSON.stringify({
          type: "message",
          channel: "devtailor",
          from: "DevTailor",
          fromId: "devtailor-local",
          content: "把顶部导航栏间距调大 4px",
          raw: { kind: "review", turn_id: "112233445566", page_url: "http://localhost:3000", client_id: "c1" },
        }),
      );
      sockets.get(inst1)!.send(
        JSON.stringify({
          type: "message",
          channel: "devtailor",
          from: "DevTailor",
          fromId: "devtailor-local",
          content: "cancel",
          raw: { kind: "cancel", turn_id: "112233445566" },
        }),
      );

      await waitFor(() => sent.length === 1);
      expect(sent[0].conversationId).toBe("conv-1");
      expect(sent[0].content).toContain("把顶部导航栏间距调大 4px");
      expect(sent[0].content).toContain('turn_id="112233445566"');

      // Rename conv-1 and archive conv-2
      currentConvs = [
        {
          id: "conv-1",
          annotations: { title: "Frontend Polish v2", pinned: true },
          state: { updateTime: "2026-12-20T10:05:00Z" },
        },
        {
          id: "conv-2",
          annotations: { title: "API Fix", archived: true },
          state: { updateTime: "2026-12-20T09:00:00Z" },
        },
      ];

      await supervisor.reconcileOnce();
      await waitFor(() => closedInstances.includes(inst2) && readyEvents.length === 3);

      expect(readyEvents[2]).toMatchObject({
        instanceId: inst1,
        payload: { projectName: "[AGY] 📌 Frontend Polish v2" },
      });
      expect(supervisor.activeInstanceIds).toEqual([inst1]);
    } finally {
      supervisor.stop();
      server.stop(true);
    }
  });
});
