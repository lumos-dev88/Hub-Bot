import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AppError } from "../core/http.js";
import {
  MAX_ACTIVE_ANNOUNCEMENTS,
  MAX_ACTIVE_PINNED_ANNOUNCEMENTS,
  MAX_ANNOUNCEMENT_BODY_LEN,
  WorkspaceAnnouncementStore,
} from "./announcements.js";
import { BotRuntimeManager } from "./manager.js";
import { BotStore } from "./store.js";
import { callToolForBot, listToolsForBot } from "../mcp/tool-groups.js";
import { handleWorkspaceRoutes } from "../routes/workspaces.js";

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

describe("WorkspaceAnnouncementStore — persistence, caps, cursor & visibility rules", () => {
  it("persists with 0600 atomic write, enforces pinned(5)/total(20)/body(1500) caps, and prevents path traversal", () => {
    const hubDir = makeTempDir("hub-ann-store-");
    let nowMs = Date.parse("2026-12-25T06:00:00.000Z");
    const annStore = new WorkspaceAnnouncementStore({
      hubDir,
      now: () => new Date(nowMs),
      hasWorkspace: (wsId) => wsId === "ws-default" || wsId === "ws-beta",
    });

    // Reject path traversal workspaceId
    expect(() =>
      annStore.upsertAnnouncement(
        "../escape",
        { key: "k1", title: "t", body: "b" },
        { botId: "human", name: "Human" },
      ),
    ).toThrow(AppError);

    // Reject body > 1500 chars
    try {
      annStore.upsertAnnouncement(
        "ws-default",
        { key: "too-long", title: "长公告", body: "a".repeat(MAX_ANNOUNCEMENT_BODY_LEN + 1) },
        { botId: "human", name: "Human" },
      );
      expect.unreachable("should reject body > 1500 chars");
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).status).toBe(400);
      expect((err as AppError).code).toBe("VALIDATION_ERROR");
    }

    // Create 5 pinned announcements -> ok
    for (let i = 1; i <= MAX_ACTIVE_PINNED_ANNOUNCEMENTS; i++) {
      const rec = annStore.upsertAnnouncement(
        "ws-default",
        {
          key: `onboarding/pin-${i}`,
          title: `常驻信 ${i}`,
          body: `内容 ${i}`,
          pinnedForNewBots: true,
          blackboardRefs: [`contract/doc-${i}`],
        },
        { botId: "bot-leader", name: "架构师" },
      );
      expect(rec.version).toBe(1);
      // Publisher Bot auto-marked read to prevent self-delivery
      expect(rec.readBy["bot-leader"]).toBe(1);
    }

    // Verify 0600 file permissions on disk
    const filePath = annStore.announcementsFilePath("ws-default");
    expect(fs.existsSync(filePath)).toBe(true);
    if (process.platform !== "win32") {
      const mode = fs.statSync(filePath).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    // 6th pinned announcement -> 409 CONFLICT
    try {
      annStore.upsertAnnouncement(
        "ws-default",
        { key: "onboarding/pin-6", title: "超出上限", body: "boom", pinnedForNewBots: true },
        { botId: "bot-leader", name: "架构师" },
      );
      expect.unreachable("should enforce 5 pinned limit");
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).status).toBe(409);
      expect((err as AppError).code).toBe("CONFLICT");
    }

    // Overwriting an existing pinned key succeeds and bumps version++
    nowMs += 60_000;
    const updated = annStore.upsertAnnouncement(
      "ws-default",
      { key: "onboarding/pin-1", title: "常驻信 1 (新版)", body: "更新后的内容", pinnedForNewBots: true },
      { botId: "bot-leader", name: "架构师" },
    );
    expect(updated.version).toBe(2);
    expect(updated.readBy["bot-leader"]).toBe(2);

    // Fill up to 20 total active announcements (15 more non-pinned)
    for (let i = 6; i <= MAX_ACTIVE_ANNOUNCEMENTS; i++) {
      annStore.upsertAnnouncement(
        "ws-default",
        { key: `broadcast-${i}`, title: `广播 ${i}`, body: `内容 ${i}`, pinnedForNewBots: false },
        { botId: "human", name: "Human" },
      );
    }

    // 21st active announcement -> 409 CONFLICT
    try {
      annStore.upsertAnnouncement(
        "ws-default",
        { key: "broadcast-21", title: "超总上限", body: "boom", pinnedForNewBots: false },
        { botId: "human", name: "Human" },
      );
      expect.unreachable("should enforce 20 active total limit");
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).status).toBe(409);
      expect((err as AppError).code).toBe("CONFLICT");
    }

    // Reload from fresh instance preserves all persisted records
    const reloaded = new WorkspaceAnnouncementStore({
      hubDir,
      now: () => new Date(nowMs),
      hasWorkspace: (wsId) => wsId === "ws-default",
    });
    expect(reloaded.listAnnouncements("ws-default")).toHaveLength(20);
    expect(reloaded.getAnnouncement("ws-default", "onboarding/pin-1")?.version).toBe(2);
  });

  it("delivers only pinnedForNewBots to newcomers, delivers non-pinned to existing Bots, and re-delivers on version++", () => {
    const hubDir = makeTempDir("hub-ann-visibility-");
    let nowMs = Date.parse("2026-12-25T06:00:00.000Z");
    const annStore = new WorkspaceAnnouncementStore({
      hubDir,
      now: () => new Date(nowMs),
      hasWorkspace: () => true,
    });

    const oldBotCreatedAt = "2026-12-25T05:50:00.000Z";
    const newBotCreatedAt = "2026-12-25T06:05:00.000Z";

    // Publish 1 pinned + 1 non-pinned + 1 expired at 06:00
    annStore.upsertAnnouncement(
      "ws-default",
      { key: "welcome", title: "新人必读", body: "欢迎加入", pinnedForNewBots: true },
      { botId: "bot-leader", name: "架构师" },
    );
    annStore.upsertAnnouncement(
      "ws-default",
      { key: "temp-notice", title: "临时停机通知", body: "今天 6 点维护", pinnedForNewBots: false },
      { botId: "bot-leader", name: "架构师" },
    );
    annStore.upsertAnnouncement(
      "ws-default",
      {
        key: "already-expired",
        title: "已过期公告",
        body: "不应出现",
        pinnedForNewBots: true,
        expiresAt: "2026-12-25T05:59:00.000Z",
      },
      { botId: "bot-leader", name: "架构师" },
    );

    // Publisher itself sees 0 unread
    expect(annStore.consumeUnreadForBot("ws-default", "bot-leader", oldBotCreatedAt)).toEqual([]);

    // Existing Bot (created at 05:50 <= 06:00) sees BOTH pinned and non-pinned (not expired)
    const oldFirst = annStore.consumeUnreadForBot("ws-default", "bot-old", oldBotCreatedAt);
    expect(oldFirst.map((a) => a.key)).toEqual(["welcome", "temp-notice"]);
    // Second consume returns [] (already read)
    expect(annStore.consumeUnreadForBot("ws-default", "bot-old", oldBotCreatedAt)).toEqual([]);

    // New Bot (created at 06:05 > 06:00) inherits ONLY pinnedForNewBots: true
    nowMs = Date.parse("2026-12-25T06:06:00.000Z");
    const newFirst = annStore.consumeUnreadForBot("ws-default", "bot-new", newBotCreatedAt);
    expect(newFirst.map((a) => a.key)).toEqual(["welcome"]);
    expect(annStore.consumeUnreadForBot("ws-default", "bot-new", newBotCreatedAt)).toEqual([]);

    // Leader updates `welcome` (v1 -> v2) and `temp-notice` (updatedAt = 06:10 >= newBotCreatedAt)
    nowMs = Date.parse("2026-12-25T06:10:00.000Z");
    annStore.upsertAnnouncement(
      "ws-default",
      { key: "welcome", title: "新人必读 v2", body: "补充新红线", pinnedForNewBots: true },
      { botId: "bot-leader", name: "架构师" },
    );
    annStore.upsertAnnouncement(
      "ws-default",
      { key: "temp-notice", title: "维护延长通知", body: "延长半小时", pinnedForNewBots: false },
      { botId: "bot-leader", name: "架构师" },
    );

    // Existing bot re-receives v2 of both
    const oldSecond = annStore.consumeUnreadForBot("ws-default", "bot-old", oldBotCreatedAt);
    expect(oldSecond.map((a) => `${a.key}:v${a.version}`)).toEqual(["welcome:v2", "temp-notice:v2"]);

    // New bot (now already on board at 06:05 <= 06:10) receives v2 of both
    const newSecond = annStore.consumeUnreadForBot("ws-default", "bot-new", newBotCreatedAt);
    expect(newSecond.map((a) => `${a.key}:v${a.version}`)).toEqual(["welcome:v2", "temp-notice:v2"]);
  });
});

describe("BotRuntimeManager & MCP & REST — onboarding, silent delivery, urgent wakeup, isolation", () => {
  it("injects <workspace_onboarding> once on first turn ONLY with project context, merges unread announcements silently (zero unsolicited runs), and escapes XML attrs", async () => {
    const hubDir = makeTempDir("hub-ann-mgr-");
    const repoDir = makeTempDir("hub-ann-repo-");
    const store = new BotStore(hubDir);

    const receivedPrompts: Array<{ botId: string; channel: string; text: string }> = [];
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input) => {
          receivedPrompts.push({ botId: bot.id, channel: input.channel ?? "", text: input.text });
          return { finalText: "收到", sessionId: `sid-${bot.id}` };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      // 1. Bare single Bot with no workingDir/teammates/blackboard/announcements -> raw dashboard prompt (zero regression!)
      const bareWs = manager.createWorkspace({ name: "空项目" });
      const bareBot = store.createBot({
        workspaceId: bareWs.id,
        name: "裸测 Bot",
        framework: "custom",
      });
      await manager.dispatchPrompt(bareBot.id, "你好", "dashboard", "user");
      expect(receivedPrompts[0]).toEqual({ botId: bareBot.id, channel: "dashboard", text: "你好" });

      // 2. Real workspace with blackboard + leader + pinned announcement (including quotes for XML escaping check)
      const ws = manager.createWorkspace({ name: `研发项目 "Alpha" <v1>`, rootDir: repoDir });
      const leader = store.createBot({
        workspaceId: ws.id,
        name: `架构师 "L1"`,
        tier: "leader",
        roleTitle: "主架构师",
        framework: "custom",
        frameworkConfig: { workingDir: repoDir, endpointOrCommand: "noop" },
      });
      store.upsertBlackboardEntry({
        workspaceId: ws.id,
        key: "contract/api-v1",
        title: "核心 API 契约",
        content: "统一走 ApiEnvelope",
        authorBotId: leader.id,
        authorBotName: leader.name,
      });

      const pubRes = manager.publishWorkspaceAnnouncement({
        workspaceId: ws.id,
        key: "onboarding/rules",
        title: "开发红线",
        body: "所有改动必须跑通单测并读黑板。",
        pinnedForNewBots: true,
        blackboardRefs: ["contract/api-v1"],
        callerBotId: leader.id,
      });
      expect(pubRes.wakeScheduledCount).toBe(0);

      // Recruit / create a new worker Bot -> zero unsolicited LLM calls!
      const worker = store.createBot({
        workspaceId: ws.id,
        name: "后端新人",
        tier: "worker",
        roleTitle: "后端研发",
        reportsTo: leader.id,
        framework: "custom",
        frameworkConfig: { workingDir: repoDir, endpointOrCommand: "noop" },
      });
      expect(receivedPrompts.filter((p) => p.botId === worker.id)).toHaveLength(0);

      // Turn 1: injects <workspace_onboarding> + <workspace_announcements>, without scout_run mention (scout unconfigured)
      await manager.dispatchPrompt(worker.id, "先熟悉一下项目", "dashboard", "user");
      const turn1 = receivedPrompts.filter((p) => p.botId === worker.id)[0]!;
      expect(turn1.text).toContain('<workspace_onboarding bot="后端新人"');
      expect(turn1.text).toContain('no_reply="true"');
      expect(turn1.text).toContain(`workspace="研发项目 \\"Alpha\\" <v1>"`);
      expect(turn1.text).toContain("汇报上级: 架构师");
      expect(turn1.text).toContain("contract/api-v1: 核心 API 契约");
      expect(turn1.text).not.toContain("scout_run");
      expect(turn1.text).toContain('<workspace_announcements ');
      expect(turn1.text).toContain('key="onboarding/rules"');
      expect(turn1.text).toContain('author="架构师 \\"L1\\""');
      expect(turn1.text).toContain("contract/api-v1");

      // Turn 2: neither <workspace_onboarding> nor already-read <workspace_announcements> appears!
      await manager.dispatchPrompt(worker.id, "第二轮消息", "dashboard", "user");
      const turn2 = receivedPrompts.filter((p) => p.botId === worker.id)[1]!;
      expect(turn2.text).not.toContain("<workspace_onboarding");
      expect(turn2.text).not.toContain("<workspace_announcements");
      expect(turn2.text).toContain("第二轮消息");
    } finally {
      await manager.stopAll();
    }
  });

  it("supports autoWake=true urgent broadcast without polluting mailbox.jsonl, enforces isLocked 423, and isolates workspaces on deleteWorkspace", async () => {
    const hubDir = makeTempDir("hub-ann-wake-");
    const store = new BotStore(hubDir);
    let locked = false;

    const wakePrompts: Array<{ botId: string; channel: string; text: string }> = [];
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => locked,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input) => {
          wakePrompts.push({ botId: bot.id, channel: input.channel ?? "", text: input.text });
          return { finalText: "已收到紧急公告", sessionId: `sid-${bot.id}` };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const wsA = manager.createWorkspace({ name: "项目 A" });
      const wsB = manager.createWorkspace({ name: "项目 B" });

      const leaderA = store.createBot({ workspaceId: wsA.id, name: "A-Leader", tier: "leader", framework: "custom" });
      const workerA = store.createBot({ workspaceId: wsA.id, name: "A-Worker", tier: "worker", framework: "custom" });
      const pausedA = store.createBot({
        workspaceId: wsA.id,
        name: "A-Paused",
        tier: "worker",
        framework: "custom",
        enabled: false,
      });
      const workerB = store.createBot({ workspaceId: wsB.id, name: "B-Worker", tier: "worker", framework: "custom" });

      // Publish in wsB to verify isolation
      manager.publishWorkspaceAnnouncement({
        workspaceId: wsB.id,
        key: "b-only",
        title: "项目B机密",
        body: "仅B可见",
        pinnedForNewBots: true,
        callerBotId: "human",
      });

      // Publish urgent autoWake=true in wsA -> wakes ONLY enabled workerA (excludes leaderA, pausedA, workerB)
      const res = manager.publishWorkspaceAnnouncement({
        workspaceId: wsA.id,
        key: "urgent/freeze",
        title: "紧急封板通知",
        body: "立即停止合入主干。",
        pinnedForNewBots: false,
        autoWake: true,
        callerBotId: leaderA.id,
      });
      expect(res.wakeScheduledCount).toBe(1);

      // Wait for async wakeup to complete
      const deadline = Date.now() + 2000;
      while (wakePrompts.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }

      expect(wakePrompts).toHaveLength(1);
      expect(wakePrompts[0]?.botId).toBe(workerA.id);
      expect(wakePrompts[0]?.channel).toBe("announcement");
      expect(wakePrompts[0]?.text).toContain("紧急封板通知");
      expect(wakePrompts[0]?.text).toContain('no_reply="true"');
      // Must NOT pollute mailbox.jsonl or unreadMailCount
      expect(store.countUnreadMailbox(workerA.id)).toBe(0);
      expect(store.listMailboxMessages(workerA.id, { status: "all" })).toHaveLength(0);
      expect(pausedA.enabled).toBe(false);

      // Lock Hub -> publish & delete must reject with 423 HUB_LOCKED
      locked = true;
      try {
        manager.publishWorkspaceAnnouncement({
          workspaceId: wsA.id,
          key: "blocked-key",
          title: "锁态发布",
          body: "不应成功",
          callerBotId: leaderA.id,
        });
        expect.unreachable("should block publish when locked");
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).status).toBe(423);
        expect((err as AppError).code).toBe("HUB_LOCKED");
      }
      locked = false;

      // Cascade delete wsA -> wsA announcements.json purged, wsB announcements untouched
      const wsAAnnFile = manager.announcements.announcementsFilePath(wsA.id);
      expect(fs.existsSync(wsAAnnFile)).toBe(true);
      store.deleteBot(leaderA.id);
      store.deleteBot(workerA.id);
      store.deleteBot(pausedA.id);
      expect(manager.deleteWorkspace(wsA.id)).toBe(true);
      expect(fs.existsSync(wsAAnnFile)).toBe(false);

      // wsB still intact and visible to workerB
      expect(manager.announcements.peekUnreadForBot(wsB.id, workerB.id, workerB.createdAt).map((a) => a.key)).toEqual([
        "b-only",
      ]);
    } finally {
      await manager.stopAll();
    }
  });

  it("wires MCP publish_announcement (L1 only, locked 423) & check_mailbox unreadAnnouncements, plus HTTP REST CRUD with Zod & ApiEnvelope", async () => {
    const hubDir = makeTempDir("hub-ann-mcp-rest-");
    const store = new BotStore(hubDir);
    let locked = false;

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => locked,
      log: () => {},
      logError: () => {},
    });

    try {
      const ws = manager.createWorkspace({ name: "契约测试项目" });
      const leader = store.createBot({ workspaceId: ws.id, name: "L1", tier: "leader", framework: "custom" });
      const worker = store.createBot({ workspaceId: ws.id, name: "L3", tier: "worker", framework: "custom" });

      const leaderCtx = {
        botId: leader.id,
        manager,
        restartHandler: () => ({ accepted: false, message: "noop" }),
        isHubLocked: () => locked,
      };
      const workerCtx = {
        botId: worker.id,
        manager,
        restartHandler: () => ({ accepted: false, message: "noop" }),
        isHubLocked: () => locked,
      };

      // Tool visibility
      expect(listToolsForBot(leaderCtx).map((t) => t.name)).toContain("publish_announcement");
      expect(listToolsForBot(workerCtx).map((t) => t.name)).not.toContain("publish_announcement");

      // Worker direct invocation blocked with 403 FORBIDDEN
      const forbiddenCall = await callToolForBot(workerCtx, "publish_announcement", {
        key: "hack",
        title: "越权",
        body: "测试",
      });
      expect(forbiddenCall?.isError).toBe(true);
      expect(forbiddenCall?.content[0]?.text).toContain("403 FORBIDDEN");

      // Leader publishes via MCP
      const pubCall = await callToolForBot(leaderCtx, "publish_announcement", {
        key: "onboarding/guide",
        title: "入职手册",
        body: "先看黑板契约。",
        pinnedForNewBots: true,
        blackboardRefs: ["contract/v1"],
      });
      expect(pubCall?.isError).toBeUndefined();
      const pubData = JSON.parse(pubCall!.content[0]!.text ?? "{}");
      expect(pubData.announcement.key).toBe("onboarding/guide");
      expect(pubData.wakeScheduledCount).toBe(0);

      // Worker calls check_mailbox with markAsRead=false (peek without marking read)
      const peekCall = await callToolForBot(workerCtx, "check_mailbox", { markAsRead: false });
      const peekData = JSON.parse(peekCall!.content[0]!.text ?? "{}");
      expect(peekData.unreadAnnouncements).toHaveLength(1);
      expect(peekData.unreadAnnouncements[0].key).toBe("onboarding/guide");

      // Worker calls check_mailbox with default markAsRead=true -> consumes and marks read
      const consumeCall = await callToolForBot(workerCtx, "check_mailbox", {});
      const consumeData = JSON.parse(consumeCall!.content[0]!.text ?? "{}");
      expect(consumeData.unreadAnnouncements).toHaveLength(1);

      // Next check_mailbox -> unreadAnnouncements is []
      const afterCall = await callToolForBot(workerCtx, "check_mailbox", {});
      expect(JSON.parse(afterCall!.content[0]!.text ?? "{}").unreadAnnouncements).toEqual([]);

      // Locked MCP publish -> 423 HUB_LOCKED
      locked = true;
      const lockedCall = await callToolForBot(leaderCtx, "publish_announcement", {
        key: "locked-try",
        title: "锁态",
        body: "失败",
      });
      expect(lockedCall?.isError).toBe(true);
      expect(lockedCall?.content[0]?.text).toContain("423 HUB_LOCKED");
      locked = false;

      // Leader deletes via MCP delete=true
      const delCall = await callToolForBot(leaderCtx, "publish_announcement", {
        key: "onboarding/guide",
        delete: true,
      });
      expect(delCall?.isError).toBeUndefined();
      expect(JSON.parse(delCall!.content[0]!.text ?? "{}").deleted).toBe(true);

      // REST API: PUT (slash key), GET, Zod 400, DELETE, and 404 ANNOUNCEMENT_NOT_FOUND
      const putRes = await handleWorkspaceRoutes(
        new Request(`http://127.0.0.1/api/workspaces/${ws.id}/announcements/rules/v1`, {
          method: "PUT",
          headers: { "Content-Type": "application/json", "X-Request-Id": "req_ann_put1" },
          body: JSON.stringify({
            title: "接口契约公告",
            body: "所有接口走 ApiEnvelope。",
            pinnedForNewBots: true,
            blackboardRefs: ["contract/api"],
          }),
        }),
        `/workspaces/${ws.id}/announcements/rules/v1`,
        manager,
        "req_ann_put1",
      );
      expect(putRes?.status).toBe(200);
      expect(putRes?.headers.get("X-Request-Id")).toBe("req_ann_put1");
      const putJson = (await putRes!.json()) as {
        ok: boolean;
        data: { announcement: { key: string; version: number }; wakeScheduledCount: number };
      };
      expect(putJson.ok).toBe(true);
      expect(putJson.data.announcement.key).toBe("rules/v1");
      expect(putJson.data.announcement.version).toBe(1);

      const getRes = await handleWorkspaceRoutes(
        new Request(`http://127.0.0.1/api/workspaces/${ws.id}/announcements`),
        `/workspaces/${ws.id}/announcements`,
        manager,
        "req_ann_get1",
      );
      expect(getRes?.status).toBe(200);
      const getJson = (await getRes!.json()) as {
        ok: boolean;
        data: { workspaceId: string; announcements: Array<{ key: string }> };
      };
      expect(getJson.ok).toBe(true);
      expect(getJson.data.announcements.map((a) => a.key)).toEqual(["rules/v1"]);

      // Zod validation error (empty body) -> 400 VALIDATION_ERROR
      const badRes = await handleWorkspaceRoutes(
        new Request(`http://127.0.0.1/api/workspaces/${ws.id}/announcements/bad`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: "缺正文", body: "   " }),
        }),
        `/workspaces/${ws.id}/announcements/bad`,
        manager,
        "req_ann_bad",
      );
      expect(badRes?.status).toBe(400);
      const badJson = (await badRes!.json()) as { ok: boolean; error: { code: string } };
      expect(badJson.ok).toBe(false);
      expect(badJson.error.code).toBe("VALIDATION_ERROR");

      // DELETE existing -> 200
      const delRes = await handleWorkspaceRoutes(
        new Request(`http://127.0.0.1/api/workspaces/${ws.id}/announcements/rules/v1`, { method: "DELETE" }),
        `/workspaces/${ws.id}/announcements/rules/v1`,
        manager,
        "req_ann_del1",
      );
      expect(delRes?.status).toBe(200);
      const delJson = (await delRes!.json()) as {
        ok: boolean;
        data: { deleted: boolean; workspaceId: string; key: string };
      };
      expect(delJson.data).toEqual({ deleted: true, workspaceId: ws.id, key: "rules/v1" });

      // DELETE non-existent -> 404 ANNOUNCEMENT_NOT_FOUND
      const notFoundRes = await handleWorkspaceRoutes(
        new Request(`http://127.0.0.1/api/workspaces/${ws.id}/announcements/rules/v1`, { method: "DELETE" }),
        `/workspaces/${ws.id}/announcements/rules/v1`,
        manager,
        "req_ann_404",
      );
      expect(notFoundRes?.status).toBe(404);
      const nfJson = (await notFoundRes!.json()) as { ok: boolean; error: { code: string } };
      expect(nfJson.ok).toBe(false);
      expect(nfJson.error.code).toBe("ANNOUNCEMENT_NOT_FOUND");
    } finally {
      await manager.stopAll();
    }
  });

  it("delivers autoWake=true announcements with readOnlyScope=true in parallel without blocking on active directory write leases, and keeps unread cursor on delivery failure", async () => {
    const hubDir = makeTempDir("hub-ann-lease-");
    const repoDir = makeTempDir("hub-ann-shared-repo-");
    const store = new BotStore(hubDir);

    let leaderEntered!: () => void;
    const leaderEnteredPromise = new Promise<void>((r) => {
      leaderEntered = r;
    });
    let releaseLeader!: () => void;
    const leaderGate = new Promise<void>((r) => {
      releaseLeader = r;
    });

    const received: Array<{ botId: string; channel: string; text: string }> = [];
    let workerCFailOnce = true;

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async (input) => {
          if (bot.name === "Leader-Holder") {
            leaderEntered();
            await leaderGate;
            return { finalText: "leader done", sessionId: `sid-${bot.id}` };
          }
          if (bot.name === "Worker-Flaky" && workerCFailOnce) {
            workerCFailOnce = false;
            throw new Error("simulated transient adapter error");
          }
          received.push({ botId: bot.id, channel: input.channel ?? "", text: input.text });
          return { finalText: "ack", sessionId: `sid-${bot.id}` };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    try {
      const ws = manager.createWorkspace({ name: "同仓并发广播测试", rootDir: repoDir });
      const leader = store.createBot({
        workspaceId: ws.id,
        name: "Leader-Holder",
        tier: "leader",
        framework: "custom",
        frameworkConfig: { workingDir: repoDir, endpointOrCommand: "noop" },
      });
      const workerOk = store.createBot({
        workspaceId: ws.id,
        name: "Worker-Parallel",
        tier: "worker",
        framework: "custom",
        frameworkConfig: { workingDir: repoDir, endpointOrCommand: "noop" },
      });
      const workerFlaky = store.createBot({
        workspaceId: ws.id,
        name: "Worker-Flaky",
        tier: "worker",
        framework: "custom",
        frameworkConfig: { workingDir: repoDir, endpointOrCommand: "noop" },
      });

      // Give all three overlapping guidedDirs on the SAME repoDir
      store.addProject(leader.id, { workingDir: repoDir, activate: true, replaceSelection: true });
      store.addProject(workerOk.id, { workingDir: repoDir, activate: true, replaceSelection: true });
      store.addProject(workerFlaky.id, { workingDir: repoDir, activate: true, replaceSelection: true });

      // Start Leader turn so it actively holds the directory write lease on repoDir
      const leaderTurn = manager.dispatchPrompt(leader.id, "正在持有目录写租约", "dashboard", "user");
      await leaderEnteredPromise;

      // Publish urgent broadcast while Leader STILL holds repoDir write lease
      const pub = manager.publishWorkspaceAnnouncement({
        workspaceId: ws.id,
        key: "urgent/no-lease-stall",
        title: "无阻塞紧急广播",
        body: "所有同仓成员必须立刻并行收到，不等待目录写租约。",
        pinnedForNewBots: false,
        autoWake: true,
        callerBotId: leader.id,
      });
      expect(pub.wakeScheduledCount).toBe(2);

      // Worker-Parallel MUST finish its announcement turn BEFORE Leader releases the write lease!
      const deadline = Date.now() + 800;
      while (!received.some((r) => r.botId === workerOk.id) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      const workerOkRec = received.find((r) => r.botId === workerOk.id);
      expect(workerOkRec).toBeDefined();
      expect(workerOkRec?.channel).toBe("announcement");
      expect(workerOkRec?.text).toContain('mode="read_only"');
      expect(workerOkRec?.text).toContain("无阻塞紧急广播");

      // Wait briefly for Worker-Flaky's failed attempt to settle, then verify unread cursor was NOT lost
      const failDeadline = Date.now() + 500;
      while (workerCFailOnce && Date.now() < failDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      await new Promise((r) => setTimeout(r, 40));
      expect(
        manager.announcements.peekUnreadForBot(ws.id, workerFlaky.id, workerFlaky.createdAt).map((a) => a.key),
      ).toEqual(["urgent/no-lease-stall"]);

      // Release Leader write lease
      releaseLeader();
      await leaderTurn;

      // On Worker-Flaky's next normal turn, it still receives the unread announcement
      await manager.dispatchPrompt(workerFlaky.id, "恢复后的下一轮", "dashboard", "user");
      const flakyRec = received.find((r) => r.botId === workerFlaky.id);
      expect(flakyRec?.text).toContain("无阻塞紧急广播");
      expect(manager.announcements.peekUnreadForBot(ws.id, workerFlaky.id, workerFlaky.createdAt)).toEqual([]);
    } finally {
      releaseLeader();
      await manager.stopAll();
    }
  });
});
