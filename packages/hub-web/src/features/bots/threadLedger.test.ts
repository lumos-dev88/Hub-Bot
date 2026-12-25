import { beforeEach, describe, expect, test } from "bun:test";
import type { BotMessage } from "./catalog";
import {
  MAX_ENTRIES,
  addTombstone,
  clearAllLedgers,
  clearBotLedger,
  getLedgerSizes,
  getLiveWriteTime,
  isTombstoned,
  markLiveWrite,
  mergeMessageVersions,
  reconcileMessagesSnapshot,
} from "./threadLedger";

function makeMsg(overrides: Partial<BotMessage> & { id: string }): BotMessage {
  return {
    role: "bot",
    text: `msg ${overrides.id}`,
    time: "04:00",
    ...overrides,
  };
}

beforeEach(() => {
  clearAllLedgers();
});

describe("HUB-15 — ThreadLedger message reconciliation & bounded ledger", () => {
  test("1) preserves live WS messages written after requestedAt even when slow REST snapshot omits them", () => {
    const requestedAt = 10_000;
    const oldMsg = makeMsg({ id: "m-1", role: "user", text: "旧消息" });
    const liveMsg = makeMsg({ id: "m-live-2", role: "bot", text: "WS 实时落盘消息" });
    const stalePrevOnly = makeMsg({ id: "m-stale", role: "bot", text: "旧快照前已删除消息" });

    // m-stale was written BEFORE requestedAt; m-live-2 arrived AFTER requestedAt
    markLiveWrite("bot-1", "m-stale", requestedAt - 500);
    markLiveWrite("bot-1", "m-live-2", requestedAt + 200);

    const serverSnapshot = [oldMsg];
    const prevMessages = [oldMsg, stalePrevOnly, liveMsg];

    const reconciled = reconcileMessagesSnapshot("bot-1", prevMessages, serverSnapshot, requestedAt);
    expect(reconciled.map((m) => m.id)).toEqual(["m-1", "m-live-2"]);
    expect(reconciled[1]?.text).toBe("WS 实时落盘消息");
  });

  test("2) filters out tombstoned messages from both serverSnapshot and prevMessages", () => {
    const requestedAt = 20_000;
    const m1 = makeMsg({ id: "m-1", text: "保留" });
    const m2 = makeMsg({ id: "m-2", text: "已删" });

    addTombstone("bot-1", "m-2", requestedAt + 50);
    expect(isTombstoned("bot-1", "m-2")).toBe(true);
    expect(getLiveWriteTime("bot-1", "m-2")).toBeUndefined();

    const reconciled = reconcileMessagesSnapshot("bot-1", [m1, m2], [m1, m2], requestedAt);
    expect(reconciled.map((m) => m.id)).toEqual(["m-1"]);

    // Subsequent live write for same id clears tombstone
    markLiveWrite("bot-1", "m-2", requestedAt + 100);
    expect(isTombstoned("bot-1", "m-2")).toBe(false);
    const afterRevive = reconcileMessagesSnapshot("bot-1", [m1, m2], [m1], requestedAt);
    expect(afterRevive.map((m) => m.id)).toEqual(["m-1", "m-2"]);
  });

  test("3) deduplicates by id and merges overlapping versions without regressing text, blocks, or tools", () => {
    const requestedAt = 30_000;
    const richerLive = makeMsg({
      id: "m-bot-1",
      text: "完整流式回答内容，包含全部修复验证结果。",
      reasoning: "深度分析原因",
      tools: [{ toolId: "t1", name: "read_file", status: "done", durationMs: 12 }],
      blocks: [
        { type: "reasoning", text: "深度分析原因" },
        { type: "tool", toolId: "t1", name: "read_file", status: "done", durationMs: 12 },
        { type: "text", text: "完整流式回答内容，包含全部修复验证结果。" },
      ],
      turnMeta: { startedAt: 1, completedAt: 2, durationMs: 1, verdict: "completed" },
    });
    const truncatedSnapshot = makeMsg({
      id: "m-bot-1",
      text: "完整流式回答",
      meta: "dashboard",
    });

    markLiveWrite("bot-1", "m-bot-1", requestedAt + 10);

    // Even with duplicate entries in serverSnapshot, result deduplicates and preserves richer payload
    const reconciled = reconcileMessagesSnapshot(
      "bot-1",
      [richerLive],
      [truncatedSnapshot, truncatedSnapshot],
      requestedAt,
    );
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0]?.text).toBe(richerLive.text);
    expect(reconciled[0]?.blocks).toHaveLength(3);
    expect(reconciled[0]?.tools).toHaveLength(1);
    expect(reconciled[0]?.reasoning).toBe("深度分析原因");
    expect(reconciled[0]?.meta).toBe("dashboard");

    // Direct mergeMessageVersions never regresses text/blocks when server snapshot is primary
    const mergedDirect = mergeMessageVersions(richerLive, truncatedSnapshot);
    expect(mergedDirect.text).toBe(richerLive.text);
    expect(mergedDirect.blocks).toHaveLength(3);
  });

  test("4) enforces MAX_ENTRIES (1000) capacity cap and isolates clearBotLedger per bot", () => {
    for (let i = 0; i < MAX_ENTRIES + 50; i++) {
      markLiveWrite("bot-cap", `live-${i}`, 1000 + i);
      addTombstone("bot-tomb", `del-${i}`, 2000 + i);
    }

    expect(getLedgerSizes("bot-cap").liveWrites).toBe(MAX_ENTRIES);
    expect(getLiveWriteTime("bot-cap", "live-0")).toBeUndefined();
    expect(getLiveWriteTime("bot-cap", "live-49")).toBeUndefined();
    expect(getLiveWriteTime("bot-cap", `live-${MAX_ENTRIES + 49}`)).toBe(1000 + MAX_ENTRIES + 49);

    expect(getLedgerSizes("bot-tomb").tombstones).toBe(MAX_ENTRIES);
    expect(isTombstoned("bot-tomb", "del-0")).toBe(false);
    expect(isTombstoned("bot-tomb", `del-${MAX_ENTRIES + 49}`)).toBe(true);

    clearBotLedger("bot-cap");
    expect(getLedgerSizes("bot-cap")).toEqual({ liveWrites: 0, tombstones: 0 });
    expect(getLedgerSizes("bot-tomb").tombstones).toBe(MAX_ENTRIES);
  });
});
