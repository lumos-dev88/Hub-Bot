import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BotRuntimeManager } from "./manager.js";
import { BotStore } from "./store.js";
import { computeQuietHoursEndIso, isInQuietHours } from "./quiet-hours.js";
import type { ActionItemRecord, HubGlobalEvent, QuietHoursConfig } from "./types.js";
import { handleSettingsRoutes } from "../routes/settings.js";
import { callToolForBot } from "../mcp/tool-groups.js";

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

describe("Quiet Hours (DND) — window math, REST settings, Timer deferral & urgent break-glass", () => {
  it("evaluates overnight (23->8) and same-day (13->15) quiet windows deterministically with UTC+8 offset", () => {
    const overnight: QuietHoursConfig = {
      enabled: true,
      startHour: 23,
      endHour: 8,
      timezoneOffsetMinutes: 480,
    };

    // 2026-12-25 22:59 UTC+8 = 14:59Z -> NOT quiet
    expect(isInQuietHours(overnight, new Date("2026-12-25T14:59:00.000Z"))).toBe(false);
    // 2026-12-25 23:30 UTC+8 = 15:30Z -> quiet, ends 2026-12-26 08:00 UTC+8 = 2026-12-26T00:00:00.000Z
    const lateNight = new Date("2026-12-25T15:30:00.000Z");
    expect(isInQuietHours(overnight, lateNight)).toBe(true);
    expect(computeQuietHoursEndIso(overnight, lateNight)).toBe("2026-12-26T00:00:00.000Z");

    // 2026-12-26 01:15 UTC+8 = 2026-12-25T17:15:00.000Z -> quiet, ends 2026-12-26T00:00:00.000Z
    const earlyMorning = new Date("2026-12-25T17:15:00.000Z");
    expect(isInQuietHours(overnight, earlyMorning)).toBe(true);
    expect(computeQuietHoursEndIso(overnight, earlyMorning)).toBe("2026-12-26T00:00:00.000Z");

    // 2026-12-26 08:00 UTC+8 = 2026-12-26T00:00:00.000Z -> NOT quiet
    expect(isInQuietHours(overnight, new Date("2026-12-26T00:00:00.000Z"))).toBe(false);

    // Same-day nap window 13 -> 15 UTC+8
    const sameDay: QuietHoursConfig = {
      enabled: true,
      startHour: 13,
      endHour: 15,
      timezoneOffsetMinutes: 480,
    };
    const nap = new Date("2026-12-25T05:30:00.000Z"); // 13:30 UTC+8
    expect(isInQuietHours(sameDay, nap)).toBe(true);
    expect(computeQuietHoursEndIso(sameDay, nap)).toBe("2026-12-25T07:00:00.000Z"); // 15:00 UTC+8
    expect(isInQuietHours(sameDay, new Date("2026-12-25T07:00:00.000Z"))).toBe(false);

    // Disabled -> never quiet
    expect(isInQuietHours({ ...overnight, enabled: false }, lateNight)).toBe(false);
  });

  it("handles GET/PUT /api/settings/quiet-hours with 0600 persistence and Zod v4 validation", async () => {
    const dir = makeTempDir("hub-qh-rest-");
    const store = new BotStore(dir);
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      log: () => {},
      logError: () => {},
    });

    try {
      // GET default
      const getRes = await handleSettingsRoutes(
        new Request("http://127.0.0.1/api/settings/quiet-hours", { method: "GET" }),
        "/settings/quiet-hours",
        manager,
        "req_qh_get",
      );
      expect(getRes!.status).toBe(200);
      expect(getRes!.headers.get("X-Request-Id")).toBe("req_qh_get");
      const getData = (await getRes!.json()) as { ok: true; data: { quietHours: QuietHoursConfig } };
      expect(getData.data.quietHours).toEqual({
        enabled: false,
        startHour: 23,
        endHour: 8,
        timezoneOffsetMinutes: 480,
      });

      // PUT invalid startHour -> 400 VALIDATION_ERROR
      const badRes = await handleSettingsRoutes(
        new Request("http://127.0.0.1/api/settings/quiet-hours", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: true, startHour: 25, endHour: 8 }),
        }),
        "/settings/quiet-hours",
        manager,
        "req_qh_bad",
      );
      expect(badRes!.status).toBe(400);
      expect(((await badRes!.json()) as { error: { code: string } }).error.code).toBe("VALIDATION_ERROR");

      // PUT valid -> persists with 0600 mode
      const putRes = await handleSettingsRoutes(
        new Request("http://127.0.0.1/api/settings/quiet-hours", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: true, startHour: 22, endHour: 7, timezoneOffsetMinutes: 480 }),
        }),
        "/settings/quiet-hours",
        manager,
        "req_qh_put",
      );
      expect(putRes!.status).toBe(200);
      expect(fs.existsSync(manager.quietHours.configFile)).toBe(true);
      expect(fs.statSync(manager.quietHours.configFile).mode & 0o777).toBe(0o600);
      expect(manager.quietHours.getConfig()).toEqual({
        enabled: true,
        startHour: 22,
        endHour: 7,
        timezoneOffsetMinutes: 480,
      });
    } finally {
      await manager.stopAll();
    }
  });

  it("defers non-urgent notify_user timers during quiet hours while breaking glass for urgent=true and keeping wake_bot running", async () => {
    const dir = makeTempDir("hub-qh-timers-");
    const store = new BotStore(dir);
    const ws = store.resolveWorkspaceOrThrow();

    // 2026-12-25 23:30 UTC+8 = 15:30Z (inside 23 -> 8 quiet window)
    let currentTime = new Date("2026-12-25T15:30:00.000Z");
    const wechatSent: string[] = [];
    const wokeBots: string[] = [];
    const timerEvents: HubGlobalEvent[] = [];

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      timerOptions: { now: () => currentTime },
      sendWechatText: async (_base, _tok, _to, text) => {
        wechatSent.push(text);
      },
      createAdapter: (bot) => ({
        framework: "custom",
        start: async () => {},
        stop: async () => {},
        interrupt: async () => {},
        health: () => ({ ok: true, status: "running", sessionId: `sid-${bot.id}` }),
        sendPrompt: async () => {
          wokeBots.push(bot.id);
          return { finalText: "ok" };
        },
      }),
      log: () => {},
      logError: () => {},
    });

    const unsub = manager.subscribeGlobalEvents((ev) => {
      if (ev.type === "timer_updated") timerEvents.push(ev);
    });

    try {
      manager.quietHours.saveConfig({ enabled: true, startHour: 23, endHour: 8, timezoneOffsetMinutes: 480 });
      const leader = store.createBot({ workspaceId: ws.id, name: "L1总控", tier: "leader", framework: "custom" });
      store.saveWechatAccount(leader.id, {
        token: "wx-tok-qh",
        baseUrl: "https://ilink.test",
        accountId: "acc-qh",
        userId: "boss-qh",
        savedAt: currentTime.toISOString(),
      });

      const normalTimer = manager.timers.createTimer({
        title: "普通夜间提醒",
        kind: "notify_user",
        scope: "personal",
        targetBotId: leader.id,
        fireAt: "2026-12-25T15:25:00.000Z",
      });
      const urgentTimer = manager.timers.createTimer({
        title: "生产告警破窗",
        kind: "notify_user",
        scope: "workspace",
        workspaceId: ws.id,
        targetBotId: leader.id,
        fireAt: "2026-12-25T15:25:00.000Z",
        urgent: true,
      });
      const wakeTimer = manager.timers.createTimer({
        title: "夜间后台巡检",
        kind: "wake_bot",
        scope: "workspace",
        workspaceId: ws.id,
        targetBotId: leader.id,
        fireAt: "2026-12-25T15:25:00.000Z",
      });

      const r1 = await manager.timers.tick();
      expect(r1.deferred).toBe(1);
      expect(r1.fired).toBe(2); // urgentTimer + wakeTimer
      expect(wechatSent).toEqual(["⏰ 定时提醒：生产告警破窗"]);
      expect(wokeBots).toEqual([leader.id]);

      const deferredRec = manager.timers.getTimer(normalTimer.id)!;
      expect(deferredRec.status).toBe("scheduled");
      expect(deferredRec.fireAt).toBe("2026-12-26T00:00:00.000Z"); // 08:00 UTC+8
      expect(
        timerEvents.some((e) => e.type === "timer_updated" && e.timerId === normalTimer.id && e.reason === "deferred"),
      ).toBe(true);
      expect(manager.timers.getTimer(urgentTimer.id)?.status).toBe("completed");
      expect(manager.timers.getTimer(wakeTimer.id)?.status).toBe("completed");

      // Advance clock to 08:00 UTC+8 (2026-12-26T00:00:00.000Z) -> deferred timer now fires!
      currentTime = new Date("2026-12-26T00:00:00.000Z");
      const r2 = await manager.timers.tick();
      expect(r2.fired).toBe(1);
      expect(r2.deferred).toBe(0);
      expect(wechatSent).toEqual(["⏰ 定时提醒：生产告警破窗", "⏰ 定时提醒：普通夜间提醒"]);
      expect(manager.timers.getTimer(normalTimer.id)?.status).toBe("completed");
    } finally {
      unsub();
      await manager.stopAll();
    }
  });

  it("defers non-urgent push_action_item WeChat push during quiet hours and breaks glass on urgent=true", async () => {
    const dir = makeTempDir("hub-qh-action-");
    const store = new BotStore(dir);
    const ws = store.resolveWorkspaceOrThrow();
    const currentTime = new Date("2026-12-25T15:45:00.000Z"); // 23:45 UTC+8
    const wechatSent: string[] = [];

    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      timerOptions: { now: () => currentTime },
      sendWechatText: async (_base, _tok, _to, text) => {
        wechatSent.push(text);
      },
      log: () => {},
      logError: () => {},
    });

    try {
      manager.quietHours.saveConfig({ enabled: true, startHour: 23, endHour: 8, timezoneOffsetMinutes: 480 });
      const leader = store.createBot({ workspaceId: ws.id, name: "L1总控", tier: "leader", framework: "custom" });
      store.saveWechatAccount(leader.id, {
        token: "wx-tok-act",
        baseUrl: "https://ilink.test",
        accountId: "acc-act",
        userId: "boss-act",
        savedAt: currentTime.toISOString(),
      });

      const ctx = {
        botId: leader.id,
        manager,
        restartHandler: () => ({ accepted: false, message: "noop" }),
        isHubLocked: () => false,
      };

      // 1. Non-urgent push_action_item(notifyWechat: true) -> persisted, WeChat deferred
      const resNormal = await callToolForBot(ctx, "push_action_item", {
        category: "review",
        subject: "非紧急夜间审阅",
        body: "明早看即可",
        notifyWechat: true,
      });
      expect(resNormal?.isError).toBeUndefined();
      const dataNormal = JSON.parse(resNormal!.content[0]!.text!) as {
        pushed: boolean;
        item: ActionItemRecord;
        wechatNotified: boolean;
        wechatDeferredQuietHours?: boolean;
      };
      expect(dataNormal.pushed).toBe(true);
      expect(dataNormal.wechatNotified).toBe(false);
      expect(dataNormal.wechatDeferredQuietHours).toBe(true);
      expect(wechatSent).toHaveLength(0);
      expect(manager.actions.getAction(dataNormal.item.id, ws.id).subject).toBe("非紧急夜间审阅");

      // 2. Urgent push_action_item(notifyWechat: true, urgent: true) -> breaks glass & pushes immediately
      const resUrgent = await callToolForBot(ctx, "push_action_item", {
        category: "decision",
        subject: "线上故障需立即拍板",
        body: "请确认是否回滚",
        notifyWechat: true,
        urgent: true,
      });
      expect(resUrgent?.isError).toBeUndefined();
      const dataUrgent = JSON.parse(resUrgent!.content[0]!.text!) as {
        pushed: boolean;
        wechatNotified: boolean;
      };
      expect(dataUrgent.pushed).toBe(true);
      expect(dataUrgent.wechatNotified).toBe(true);
      expect(wechatSent).toHaveLength(1);
      expect(wechatSent[0]).toContain("线上故障需立即拍板");
    } finally {
      await manager.stopAll();
    }
  });
});
