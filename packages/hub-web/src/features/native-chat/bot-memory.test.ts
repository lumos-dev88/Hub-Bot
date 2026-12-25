import { afterEach, describe, expect, it } from "bun:test";
import {
  apiAddBotMemoryFact,
  apiAppendBotMemoryJournal,
  apiDeleteBotMemoryFact,
  apiFetchBotMemory,
  apiReviveBotMemoryFact,
  apiRunBotMemorySleep,
  apiUndoBotMemoryHistory,
  apiUpdateBotMemoryFact,
  apiUpdateBotSoul,
  classifyBotMemoryStrength,
  formatBotMemoryArchiveReason,
  formatBotMemoryHistoryKind,
  formatBotMemorySleepReport,
  sortBotMemoryActiveFacts,
  type BotMemoryFactView,
  type BotMemorySleepReport,
  type BotMemorySnapshot,
} from "../bots/api";

function makeFact(overrides: Partial<BotMemoryFactView> & { id: string }): BotMemoryFactView {
  return {
    text: `Fact ${overrides.id}`,
    pinned: false,
    strength: 0.9,
    halfLifeDays: 14,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-25T08:00:00.000Z",
    lastRecalledAt: "2026-12-25T08:00:00.000Z",
    recallCount: 2,
    status: "active",
    source: "user",
    effectiveStrength: 0.85,
    daysSinceRecall: 1,
    ...overrides,
  };
}

function makeSnapshot(botId = "bot-fe"): BotMemorySnapshot {
  return {
    botId,
    soul: "结论先行，严格遵守 Apple 亮色设计规范。",
    maxActiveFacts: 120,
    fadeThreshold: 0.35,
    activeFacts: [makeFact({ id: "mem-1", text: "使用 Bun 工作区", pinned: true, effectiveStrength: 1 })],
    archivedFacts: [],
    recentJournals: [{ date: "2026-12-25", entries: ["- [10:00] (user) 完成记忆面板"], lineCount: 1 }],
    history: [],
    sleep: {
      quietHoursEnabled: true,
      inQuietHours: false,
      llmAvailable: true,
    },
    stats: {
      activeCount: 1,
      pinnedCount: 1,
      fadingSoonCount: 0,
      archivedCount: 0,
      todayJournalCount: 1,
    },
  };
}

describe("HUB-11 — Bot memory presentation helpers", () => {
  it("classifies pinned, strong, and fading strength tiers with clamped percentages and Apple colors", () => {
    expect(classifyBotMemoryStrength({ pinned: true, effectiveStrength: 0.1 })).toEqual({
      tier: "pinned",
      percent: 100,
      barColor: "#0071E3",
      label: "永久",
    });

    expect(classifyBotMemoryStrength({ pinned: false, effectiveStrength: 0.78 })).toEqual({
      tier: "strong",
      percent: 78,
      barColor: "#0071E3",
      label: "78%",
    });

    expect(classifyBotMemoryStrength({ pinned: false, effectiveStrength: 0.5 })).toEqual({
      tier: "strong",
      percent: 50,
      barColor: "#0071E3",
      label: "50%",
    });

    expect(classifyBotMemoryStrength({ pinned: false, effectiveStrength: 0.42 })).toEqual({
      tier: "fading",
      percent: 42,
      barColor: "#D97706",
      label: "42%",
    });

    expect(classifyBotMemoryStrength({ pinned: false, effectiveStrength: -0.2 })).toEqual({
      tier: "fading",
      percent: 0,
      barColor: "#D97706",
      label: "0%",
    });

    expect(classifyBotMemoryStrength({ pinned: false, effectiveStrength: 1.5 })).toEqual({
      tier: "strong",
      percent: 100,
      barColor: "#0071E3",
      label: "100%",
    });
  });

  it("maps archive reasons and history kinds to concise Chinese labels", () => {
    expect(formatBotMemoryArchiveReason("decayed")).toBe("自然淡忘");
    expect(formatBotMemoryArchiveReason("superseded")).toBe("已被替代");
    expect(formatBotMemoryArchiveReason("cap_evicted")).toBe("空间淘汰");
    expect(formatBotMemoryArchiveReason("forgotten")).toBe("手动遗忘");
    expect(formatBotMemoryArchiveReason("merged")).toBe("合并归档");
    expect(formatBotMemoryArchiveReason(undefined)).toBe("已归档");

    expect(formatBotMemoryHistoryKind("sleep_consolidated")).toBe("睡眠整理");
    expect(formatBotMemoryHistoryKind("fact_revived")).toBe("复活记忆");
    expect(formatBotMemoryHistoryKind("soul_updated")).toBe("更新人格");
  });

  it("formats sleep consolidation reports across llm_and_decay, decay_only, lossCap, and skipped modes", () => {
    const baseReport: BotMemorySleepReport = {
      botId: "bot-fe",
      ranAt: "2026-12-25T15:00:00.000Z",
      mode: "llm_and_decay",
      promotedCount: 2,
      mergedCount: 1,
      supersededCount: 0,
      decayedCount: 3,
      evictedCount: 0,
      lossCapTriggered: false,
      summary: "",
    };

    const llmFormatted = formatBotMemorySleepReport(baseReport);
    expect(llmFormatted.headline).toBe("睡眠整理完成");
    expect(llmFormatted.tone).toBe("blue");
    expect(llmFormatted.detail).toBe("提炼 2 · 合并 1 · 淡忘 3");

    const lossCapFormatted = formatBotMemorySleepReport({
      ...baseReport,
      mode: "decay_only",
      lossCapTriggered: true,
      fallbackReason: "私密项目禁用远程模型",
    });
    expect(lossCapFormatted.headline).toBe("衰减整理完成");
    expect(lossCapFormatted.tone).toBe("amber");
    expect(lossCapFormatted.detail).toContain("触发 25% 安全保护");
    expect(lossCapFormatted.detail).toContain("私密项目禁用远程模型");

    const skippedFormatted = formatBotMemorySleepReport({
      ...baseReport,
      mode: "skipped",
      skippedReason: "no_changes",
    });
    expect(skippedFormatted.headline).toBe("无需整理");
    expect(skippedFormatted.tone).toBe("neutral");
    expect(skippedFormatted.detail).toContain("暂无新增日记");
  });

  it("sorts active facts with pinned items first, then effectiveStrength descending", () => {
    const list = [
      makeFact({ id: "f-low", pinned: false, effectiveStrength: 0.4 }),
      makeFact({ id: "f-high", pinned: false, effectiveStrength: 0.92 }),
      makeFact({ id: "f-pin-old", pinned: true, effectiveStrength: 1, updatedAt: "2026-12-20T00:00:00.000Z" }),
      makeFact({ id: "f-pin-new", pinned: true, effectiveStrength: 1, updatedAt: "2026-12-25T00:00:00.000Z" }),
    ];
    expect(sortBotMemoryActiveFacts(list).map((f) => f.id)).toEqual([
      "f-pin-new",
      "f-pin-old",
      "f-high",
      "f-low",
    ]);
  });
});

describe("HUB-11 — Bot memory REST API client contracts (9 endpoints)", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("constructs exact URLs, methods, query params, bodies and unwraps ApiEnvelope across all 9 memory endpoints", async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const snap = makeSnapshot("bot/fe 1");
    const sampleFact = snap.activeFacts[0]!;
    const sampleReport: BotMemorySleepReport = {
      botId: "bot/fe 1",
      ranAt: "2026-12-25T15:30:00.000Z",
      mode: "llm_and_decay",
      promotedCount: 1,
      mergedCount: 0,
      supersededCount: 0,
      decayedCount: 1,
      evictedCount: 0,
      lossCapTriggered: false,
      summary: "提炼 1 条，淡忘 1 条",
    };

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

      if (url.endsWith("/memory") && method === "GET") {
        return Response.json({ ok: true, requestId: "r1", data: snap });
      }
      if (url.endsWith("/memory/soul") && method === "PUT") {
        return Response.json({ ok: true, requestId: "r2", data: { snapshot: snap } });
      }
      if (url.endsWith("/memory/facts") && method === "POST") {
        return Response.json({
          ok: true,
          requestId: "r3",
          data: { fact: sampleFact, deduplicated: false, snapshot: snap },
        });
      }
      if (url.includes("/memory/facts/") && method === "PATCH") {
        return Response.json({
          ok: true,
          requestId: "r4",
          data: { fact: sampleFact, snapshot: snap },
        });
      }
      if (url.includes("/memory/facts/") && method === "DELETE") {
        return Response.json({ ok: true, requestId: "r5", data: { snapshot: snap } });
      }
      if (url.endsWith("/revive") && method === "POST") {
        return Response.json({
          ok: true,
          requestId: "r6",
          data: { fact: sampleFact, snapshot: snap },
        });
      }
      if (url.endsWith("/memory/journal") && method === "POST") {
        return Response.json({
          ok: true,
          requestId: "r7",
          data: { date: "2026-12-25", entry: "完成开发", snapshot: snap },
        });
      }
      if (url.endsWith("/memory/sleep") && method === "POST") {
        return Response.json({
          ok: true,
          requestId: "r8",
          data: { report: sampleReport, snapshot: snap },
        });
      }
      if (url.endsWith("/undo") && method === "POST") {
        return Response.json({
          ok: true,
          requestId: "r9",
          data: { undoneId: "hist-1", snapshot: snap },
        });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    }) as typeof fetch;

    const botId = "bot/fe 1";
    const encBot = encodeURIComponent(botId);

    const fetched = await apiFetchBotMemory(botId);
    expect(fetched.botId).toBe(botId);

    await apiUpdateBotSoul(botId, "新原则");
    const added = await apiAddBotMemoryFact(botId, { text: "偏好中文回复", pinned: true });
    expect(added.deduplicated).toBe(false);
    await apiUpdateBotMemoryFact(botId, "mem-1", { pinned: false });
    await apiDeleteBotMemoryFact(botId, "mem-1");
    await apiDeleteBotMemoryFact(botId, "mem-1", { permanent: true });
    await apiReviveBotMemoryFact(botId, "mem-1");
    const journaled = await apiAppendBotMemoryJournal(botId, "完成开发");
    expect(journaled.date).toBe("2026-12-25");
    const slept = await apiRunBotMemorySleep(botId);
    expect(slept.report.promotedCount).toBe(1);
    const undone = await apiUndoBotMemoryHistory(botId, "hist-1");
    expect(undone.undoneId).toBe("hist-1");

    expect(calls).toEqual([
      { url: `/api/bots/${encBot}/memory`, method: "GET", body: undefined },
      { url: `/api/bots/${encBot}/memory/soul`, method: "PUT", body: { soul: "新原则" } },
      {
        url: `/api/bots/${encBot}/memory/facts`,
        method: "POST",
        body: { text: "偏好中文回复", pinned: true },
      },
      {
        url: `/api/bots/${encBot}/memory/facts/mem-1`,
        method: "PATCH",
        body: { pinned: false },
      },
      { url: `/api/bots/${encBot}/memory/facts/mem-1`, method: "DELETE", body: undefined },
      {
        url: `/api/bots/${encBot}/memory/facts/mem-1?permanent=true`,
        method: "DELETE",
        body: undefined,
      },
      { url: `/api/bots/${encBot}/memory/facts/mem-1/revive`, method: "POST", body: undefined },
      {
        url: `/api/bots/${encBot}/memory/journal`,
        method: "POST",
        body: { entry: "完成开发" },
      },
      { url: `/api/bots/${encBot}/memory/sleep`, method: "POST", body: { force: true } },
      { url: `/api/bots/${encBot}/memory/history/hist-1/undo`, method: "POST", body: undefined },
    ]);
  });
});
