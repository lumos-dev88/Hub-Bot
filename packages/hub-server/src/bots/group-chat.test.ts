import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { AppError } from "../core/http.js";
import {
  MAX_GROUP_ALL_MENTIONS,
  MAX_GROUP_BLACKBOARD_REFS,
  MAX_GROUP_HISTORY_MESSAGES,
  MAX_GROUP_MENTIONS,
  MAX_GROUP_MESSAGE_LEN,
  MAX_GROUP_SYNC_CHARS,
  MAX_GROUP_SYNC_MESSAGES,
  WorkspaceGroupChatStore,
  extractMentionTokens,
  resolveGroupMentions,
  type GroupMessageRecord,
} from "./group-chat.js";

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
      // best-effort cleanup
    }
  }
});

describe("HUB-18 — extractMentionTokens & resolveGroupMentions", () => {
  it("extracts Chinese/English/digit/-/_ mentions at line start or after whitespace/punctuation without false-matching emails", () => {
    const text = [
      "@项目架构师 你好，请看下进度。",
      "（@hub后端）和 [@hub-web_2] 同步确认下，",
      "联系邮箱 foo@bar.com、user.name+1@sub.company.co.uk、a_@domain.org 不要误识别！",
      "重复点名 @hub后端 和超长 @" + "a".repeat(41) + " 应正确处理。",
      "末尾点名：@QA_Bot-01！",
    ].join("\n");

    expect(extractMentionTokens(text)).toEqual([
      "项目架构师",
      "hub后端",
      "hub-web_2",
      "QA_Bot-01",
    ]);

    expect(extractMentionTokens("mailto foo@bar.com and test@123.cn")).toEqual([]);
    expect(extractMentionTokens("no mentions here")).toEqual([]);
  });

  it("resolves explicit + inline mentions within same workspace, excludes self, deduplicates, and caps at 5", () => {
    const bots = [
      { id: "bot-1", name: "项目架构师", workspaceId: "ws-a" },
      { id: "bot-2", name: "hub后端", workspaceId: "ws-a" },
      { id: "bot-3", name: "hub前端", workspaceId: "ws-a" },
      { id: "bot-4", name: "AlphaBot", workspaceId: "ws-a" },
      { id: "bot-5", name: "BetaBot", workspaceId: "ws-a" },
      { id: "bot-6", name: "GammaBot", workspaceId: "ws-a" },
      { id: "bot-7", name: "DeltaBot", workspaceId: "ws-a" },
      { id: "bot-other", name: "外项目Bot", workspaceId: "ws-b" },
    ];

    const res = resolveGroupMentions({
      workspaceId: "ws-a",
      workspaceBots: bots,
      excludeBotId: "bot-2",
      explicitMentions: ["bot-1", "@hub后端", "bot-other", "alphabot"],
      text: "同步给 @hub后端 @hub前端 @BetaBot @GammaBot @DeltaBot @外项目Bot @AlphaBot",
    });

    // bot-2 excluded (self), bot-other excluded (cross-workspace), AlphaBot deduplicated, capped at 5
    expect(res.mentions).toEqual(["bot-1", "bot-4", "bot-3", "bot-5", "bot-6"]);
    expect(res.mentionNames).toEqual(["项目架构师", "AlphaBot", "hub前端", "BetaBot", "GammaBot"]);
    expect(res.mentions.length).toBe(MAX_GROUP_MENTIONS);
  });
});

describe("HUB-18 — WorkspaceGroupChatStore persistence, self-healing, truncation & validation", () => {
  it("performs pure reads with zero side effects (no dirs/files created) and rejects path traversal", () => {
    const hubDir = makeTempDir("hub-group-pure-");
    const store = new WorkspaceGroupChatStore({ hubDir });

    expect(store.getLatestSeq("ws-empty")).toBe(0);
    expect(store.getBotCursor("ws-empty", "bot-1")).toBe(0);
    expect(store.listMessages("ws-empty")).toEqual({
      workspaceId: "ws-empty",
      channelId: "global",
      latestSeq: 0,
      messages: [],
    });
    expect(store.peekUnreadForBot("ws-empty", "bot-1")).toEqual({
      messages: [],
      latestSeq: 0,
      totalUnread: 0,
      omittedCount: 0,
    });
    expect(
      store.listCursorStatuses("ws-empty", [
        { id: "bot-1", name: "架构师", tier: "leader", enabled: true },
      ]),
    ).toEqual([
      {
        botId: "bot-1",
        botName: "架构师",
        tier: "leader",
        enabled: true,
        lastReadSeq: 0,
        unreadCount: 0,
        synced: true,
      },
    ]);

    // Pure reads MUST NOT create `<hubDir>/state`
    expect(fs.existsSync(path.join(hubDir, "state"))).toBe(false);

    // Path traversal & invalid workspaceId rejection
    for (const badId of ["", "../etc", "ws/sub", "ws\\sub", "..", "a".repeat(65), "ws with space"]) {
      expect(() => store.listMessages(badId)).toThrow(AppError);
      expect(() =>
        store.appendMessage(badId, {
          senderType: "human",
          senderId: "human",
          senderName: "老板",
          text: "hello",
        }),
      ).toThrow(AppError);
      expect(() => store.purgeWorkspace(badId)).toThrow(AppError);
    }
  });

  it("enforces monotonic seq, 0600 permissions, validation guards, and self-heals after corrupt group-state.json", () => {
    const hubDir = makeTempDir("hub-group-heal-");
    let clockMs = Date.parse("2026-12-25T10:00:00.000Z");
    const store = new WorkspaceGroupChatStore({
      hubDir,
      now: () => new Date(clockMs),
      hasWorkspace: (ws) => ws === "ws-main",
    });

    // Unknown workspace rejected with 404 WORKSPACE_NOT_FOUND
    expect(() =>
      store.appendMessage("ws-unknown", {
        senderType: "human",
        senderId: "human",
        senderName: "老板",
        text: "hello",
      }),
    ).toThrow(AppError);

    // Validation caps
    expect(() =>
      store.appendMessage("ws-main", {
        senderType: "human",
        senderId: "human",
        senderName: "老板",
        text: "   ",
      }),
    ).toThrow(AppError);
    expect(() =>
      store.appendMessage("ws-main", {
        senderType: "human",
        senderId: "human",
        senderName: "老板",
        text: "x".repeat(MAX_GROUP_MESSAGE_LEN + 1),
      }),
    ).toThrow(AppError);
    expect(() =>
      store.appendMessage("ws-main", {
        senderType: "human",
        senderId: "human",
        senderName: "老板",
        text: "too many refs",
        blackboardRefs: Array.from({ length: MAX_GROUP_BLACKBOARD_REFS + 1 }, (_, i) => `k/${i}`),
      }),
    ).toThrow(AppError);

    const m1 = store.appendMessage("ws-main", {
      senderType: "human",
      senderId: "human",
      senderName: "老板",
      senderTier: "human",
      kind: "decision",
      text: "启动 HUB-18",
      blackboardRefs: ["contract/hub-18-v1"],
    });
    clockMs += 1000;
    const m2 = store.appendMessage("ws-main", {
      senderType: "bot",
      senderId: "bot-backend",
      senderName: "hub后端",
      senderTier: "worker",
      kind: "update",
      text: "存储引擎已开始开发",
    });

    expect(m1.seq).toBe(1);
    expect(m2.seq).toBe(2);
    expect(m1.id.startsWith("grp-")).toBe(true);
    // Bot self-message automatically advances its own cursor
    expect(store.getBotCursor("ws-main", "bot-backend")).toBe(2);

    // Check 0600 permissions on both files
    const msgMode = fs.statSync(store.messagesFilePath("ws-main")).mode & 0o777;
    const stateMode = fs.statSync(store.stateFilePath("ws-main")).mode & 0o777;
    expect(msgMode).toBe(0o600);
    expect(stateMode).toBe(0o600);

    // Corrupt group-state.json -> quarantine & self-heal nextSeq from JSONL max seq (2 -> 3)
    const statePath = store.stateFilePath("ws-main");
    fs.writeFileSync(statePath, "{broken-json", "utf-8");

    clockMs += 1000;
    const m3 = store.appendMessage("ws-main", {
      senderType: "human",
      senderId: "human",
      senderName: "老板",
      text: "验证损坏自愈序号不倒退",
    });
    expect(m3.seq).toBe(3);

    const wsDir = path.dirname(statePath);
    const quarantined = fs
      .readdirSync(wsDir)
      .filter((name) => name.startsWith("group-state.json.corrupt."));
    expect(quarantined.length).toBeGreaterThanOrEqual(1);

    // listMessages supports sinceSeq and limit
    const since1 = store.listMessages("ws-main", { sinceSeq: 1, limit: 10 });
    expect(since1.latestSeq).toBe(3);
    expect(since1.messages.map((m) => m.seq)).toEqual([2, 3]);
  });

  it("atomically truncates group-messages.jsonl to MAX_GROUP_HISTORY_MESSAGES (2000) while preserving latest seq", () => {
    const hubDir = makeTempDir("hub-group-cap-");
    const store = new WorkspaceGroupChatStore({ hubDir });
    const msgPath = store.messagesFilePath("ws-cap");
    const statePath = store.stateFilePath("ws-cap");
    fs.mkdirSync(path.dirname(msgPath), { recursive: true, mode: 0o700 });

    const lines: string[] = [];
    for (let seq = 1; seq <= MAX_GROUP_HISTORY_MESSAGES; seq++) {
      const rec: GroupMessageRecord = {
        id: `grp-seed-${seq}`,
        seq,
        workspaceId: "ws-cap",
        channelId: "global",
        senderType: "human",
        senderId: "human",
        senderName: "老板",
        kind: "update",
        text: `历史消息 #${seq}`,
        mentions: [],
        mentionNames: [],
        hopCount: 1,
        ts: new Date(Date.parse("2026-12-25T00:00:00.000Z") + seq * 1000).toISOString(),
      };
      lines.push(JSON.stringify(rec));
    }
    fs.writeFileSync(msgPath, `${lines.join("\n")}\n`, { encoding: "utf-8", mode: 0o600 });
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        version: 1,
        nextSeq: MAX_GROUP_HISTORY_MESSAGES + 1,
        cursors: {},
        updatedAt: "2026-12-25T01:00:00.000Z",
      }),
      { encoding: "utf-8", mode: 0o600 },
    );

    const m2001 = store.appendMessage("ws-cap", {
      senderType: "human",
      senderId: "human",
      senderName: "老板",
      text: "第 2001 条消息",
    });
    const m2002 = store.appendMessage("ws-cap", {
      senderType: "human",
      senderId: "human",
      senderName: "老板",
      text: "第 2002 条消息",
    });

    expect(m2001.seq).toBe(2001);
    expect(m2002.seq).toBe(2002);

    const persistedLines = fs
      .readFileSync(msgPath, "utf-8")
      .split("\n")
      .filter((l) => l.trim().length > 0);
    expect(persistedLines.length).toBe(MAX_GROUP_HISTORY_MESSAGES);
    const firstKept = JSON.parse(persistedLines[0]!) as GroupMessageRecord;
    const lastKept = JSON.parse(persistedLines[persistedLines.length - 1]!) as GroupMessageRecord;
    expect(firstKept.seq).toBe(3);
    expect(lastKept.seq).toBe(2002);
  });
});

describe("HUB-18 — Cursor sync, peekUnreadForBot, buildSyncPromptBlock & purgeWorkspace", () => {
  it("handles monotonic advanceBotCursor, incremental peekUnreadForBot, botCreatedAt cutoff, and >15 capping", () => {
    const hubDir = makeTempDir("hub-group-sync-");
    let clockMs = Date.parse("2026-12-25T12:00:00.000Z");
    const store = new WorkspaceGroupChatStore({
      hubDir,
      now: () => new Date(clockMs),
    });

    // Post 20 messages: #1..#18 by human, #19 by bot-a, #20 by human
    for (let i = 1; i <= 20; i++) {
      clockMs += 10_000;
      const isBotA = i === 19;
      store.appendMessage("ws-sync", {
        senderType: isBotA ? "bot" : "human",
        senderId: isBotA ? "bot-a" : "human",
        senderName: isBotA ? "BotA" : "老板",
        text: `第 ${i} 条进展同步`,
        ...(i === 20 ? { blackboardRefs: ["contract/hub-18-v1"] } : {}),
      });
    }

    // bot-a posted #19 -> cursor auto-advanced to 19 -> only #20 unread
    expect(store.getBotCursor("ws-sync", "bot-a")).toBe(19);
    const unreadA = store.peekUnreadForBot("ws-sync", "bot-a");
    expect(unreadA.totalUnread).toBe(1);
    expect(unreadA.omittedCount).toBe(0);
    expect(unreadA.messages.map((m) => m.seq)).toEqual([20]);
    // Pure read: cursor did not move
    expect(store.getBotCursor("ws-sync", "bot-a")).toBe(19);

    // advanceBotCursor is strictly monotonic (never regresses)
    expect(store.advanceBotCursor("ws-sync", "bot-a", 10)).toBe(19);
    expect(store.advanceBotCursor("ws-sync", "bot-a", 20)).toBe(20);
    expect(store.peekUnreadForBot("ws-sync", "bot-a").totalUnread).toBe(0);

    // bot-b has no cursor and no botCreatedAt -> 20 unread messages, capped to latest 15 with omittedCount=5
    const unreadB = store.peekUnreadForBot("ws-sync", "bot-b");
    expect(unreadB.totalUnread).toBe(20);
    expect(unreadB.messages.length).toBe(MAX_GROUP_SYNC_MESSAGES);
    expect(unreadB.omittedCount).toBe(5);
    expect(unreadB.messages[0]?.seq).toBe(6);
    expect(unreadB.messages[unreadB.messages.length - 1]?.seq).toBe(20);

    // Newcomer bot-new created right before #18 (at 12:00:00 + 180s) -> only sees #18, #19, #20
    const newcomerCreatedAt = new Date(Date.parse("2026-12-25T12:00:00.000Z") + 18 * 10_000).toISOString();
    const unreadNew = store.peekUnreadForBot("ws-sync", "bot-new", {
      botCreatedAt: newcomerCreatedAt,
    });
    expect(unreadNew.totalUnread).toBe(3);
    expect(unreadNew.omittedCount).toBe(0);
    expect(unreadNew.messages.map((m) => m.seq)).toEqual([18, 19, 20]);

    // listCursorStatuses reports accurate counts & synced flags
    const statuses = store.listCursorStatuses("ws-sync", [
      { id: "bot-a", name: "BotA", tier: "leader", enabled: true },
      { id: "bot-b", name: "BotB", tier: "worker", enabled: true },
      { id: "bot-new", name: "BotNew", tier: "worker", enabled: true, createdAt: newcomerCreatedAt },
    ]);
    expect(statuses).toEqual([
      {
        botId: "bot-a",
        botName: "BotA",
        tier: "leader",
        enabled: true,
        lastReadSeq: 20,
        unreadCount: 0,
        synced: true,
      },
      {
        botId: "bot-b",
        botName: "BotB",
        tier: "worker",
        enabled: true,
        lastReadSeq: 0,
        unreadCount: 20,
        synced: false,
      },
      {
        botId: "bot-new",
        botName: "BotNew",
        tier: "worker",
        enabled: true,
        lastReadSeq: 0,
        unreadCount: 3,
        synced: false,
      },
    ]);
  });

  it("builds <project_group_sync> prompt block with hard 2000-char cap and purges workspace cleanly", () => {
    const hubDir = makeTempDir("hub-group-prompt-");
    const store = new WorkspaceGroupChatStore({ hubDir });

    expect(
      store.buildSyncPromptBlock("默认项目", { messages: [], latestSeq: 0, omittedCount: 0 }),
    ).toBe("");

    // Append 15 long messages (each 400 chars) + blackboardRefs
    const msgs: GroupMessageRecord[] = [];
    for (let i = 1; i <= 15; i++) {
      msgs.push(
        store.appendMessage("ws-prompt", {
          senderType: "human",
          senderId: "human",
          senderName: "老板",
          kind: i === 15 ? "decision" : "update",
          text: `同步内容${i}：` + "细节描述".repeat(95),
          blackboardRefs: i === 15 ? ["contract/hub-18-v1", "contract/hub-15-v1"] : undefined,
        }),
      );
    }

    const block = store.buildSyncPromptBlock("默认项目 \"A\"", {
      messages: msgs,
      latestSeq: 15,
      omittedCount: 3,
    });

    expect(block.length).toBeLessThanOrEqual(MAX_GROUP_SYNC_CHARS);
    expect(block.startsWith("<project_group_sync ")).toBe(true);
    expect(block.endsWith("</project_group_sync>")).toBe(true);
    expect(block).toContain("黑板: contract/hub-18-v1, contract/hub-15-v1");
    expect(block).toContain("未展开，按需调 read_group_messages 查看");
    expect(block).toContain("[#15 ");

    // Even a single 2000-char message never exceeds maxChars
    const hugeMsg = store.appendMessage("ws-prompt", {
      senderType: "human",
      senderId: "human",
      senderName: "老板",
      text: "超".repeat(MAX_GROUP_MESSAGE_LEN),
    });
    const singleBlock = store.buildSyncPromptBlock(
      "默认项目",
      { messages: [hugeMsg], latestSeq: hugeMsg.seq, omittedCount: 0 },
      { maxChars: 300 },
    );
    expect(singleBlock.length).toBeLessThanOrEqual(300);
    expect(singleBlock.startsWith("<project_group_sync ")).toBe(true);
    expect(singleBlock.endsWith("</project_group_sync>")).toBe(true);

    // Create a corrupt sibling file and verify purgeWorkspace removes all group files cleanly
    const corruptSibling = `${store.stateFilePath("ws-prompt")}.corrupt.12345`;
    fs.writeFileSync(corruptSibling, "corrupt", "utf-8");

    store.purgeWorkspace("ws-prompt");
    expect(fs.existsSync(store.messagesFilePath("ws-prompt"))).toBe(false);
    expect(fs.existsSync(store.stateFilePath("ws-prompt"))).toBe(false);
    expect(fs.existsSync(corruptSibling)).toBe(false);
    expect(store.getLatestSeq("ws-prompt")).toBe(0);

    // Idempotent purge on already-clean workspace
    expect(() => store.purgeWorkspace("ws-prompt")).not.toThrow();
  });
});

describe("HUB-20 — Controlled @All & Roundtable Discussion Topic Persistence", () => {
  it("expands @全员/@all/@所有人/@everyone up to 12 for L0/L1, degrades for L2/L3, avoids email false-positives, and persists 12 mentions", () => {
    const hubDir = makeTempDir("hub-h20-all-");
    const store = new WorkspaceGroupChatStore({ hubDir });

    const bots = [
      ...Array.from({ length: 14 }, (_, i) => ({
        id: `bot-${i + 1}`,
        name: `成员${i + 1}`,
        workspaceId: "ws-1",
        enabled: i !== 13, // bot-14 paused
      })),
      { id: "bot-other", name: "跨项成员", workspaceId: "ws-2", enabled: true },
    ];

    // Authorized L0/L1 expands enabled same-workspace non-self bots up to MAX_GROUP_ALL_MENTIONS (12)
    for (const token of ["@全员", "@ALL", "@所有人", "@everyone"]) {
      const res = resolveGroupMentions({
        workspaceId: "ws-1",
        workspaceBots: bots,
        excludeBotId: "bot-1",
        allowMentionAll: true,
        text: `${token} 请快速同步进度`,
      });
      expect(res.mentionAll).toBe(true);
      expect(res.mentionAllIgnored).toBe(false);
      expect(res.mentions.length).toBe(MAX_GROUP_ALL_MENTIONS);
      expect(res.mentions).not.toContain("bot-1");
      expect(res.mentions).not.toContain("bot-14");
      expect(res.mentions).not.toContain("bot-other");
    }

    // Unauthorized L2/L3 degrades @全员 without broadcast, while still resolving explicit normal @mentions
    const degraded = resolveGroupMentions({
      workspaceId: "ws-1",
      workspaceBots: bots,
      excludeBotId: "bot-2",
      allowMentionAll: false,
      text: "@全员 顺便请 @成员3 看一下",
    });
    expect(degraded.mentionAll).toBe(false);
    expect(degraded.mentionAllIgnored).toBe(true);
    expect(degraded.mentions).toEqual(["bot-3"]);

    // Email address foo@all.com must NOT trigger @all
    const emailCheck = resolveGroupMentions({
      workspaceId: "ws-1",
      workspaceBots: bots,
      allowMentionAll: true,
      text: "请发邮件到 foo@all.com 确认",
    });
    expect(emailCheck.mentionAll).toBe(false);
    expect(emailCheck.mentionAllIgnored).toBe(false);
    expect(emailCheck.mentions).toEqual([]);

    // Persisting and reloading a mentionAll message keeps all 12 mentions intact
    const authorized = resolveGroupMentions({
      workspaceId: "ws-1",
      workspaceBots: bots,
      allowMentionAll: true,
      text: "@全员 12人广播测试",
    });
    const saved = store.appendMessage("ws-1", {
      senderType: "human",
      senderId: "human",
      senderName: "老板",
      kind: "discussion",
      text: "@全员 12人广播测试",
      mentions: authorized.mentions,
      mentionNames: authorized.mentionNames,
      mentionAll: true,
      topicId: "topic-test-1",
      round: 1,
    });
    expect(saved.mentions.length).toBe(12);
    expect(saved.mentionAll).toBe(true);
    const reloaded = store.listMessages("ws-1").messages[0]!;
    expect(reloaded.mentions.length).toBe(12);
    expect(reloaded.mentionAll).toBe(true);
    expect(reloaded.topicId).toBe("topic-test-1");
    expect(reloaded.round).toBe(1);
    expect(reloaded.kind).toBe("discussion");
  });

  it("stays backwards-compatible with legacy group-state.json without topics and handles full topic state transitions atomically", () => {
    const hubDir = makeTempDir("hub-h20-topics-");
    let clockMs = Date.parse("2026-12-26T02:00:00.000Z");
    const store = new WorkspaceGroupChatStore({
      hubDir,
      now: () => new Date(clockMs),
    });

    // Pure reads on missing dir create nothing
    expect(store.listTopics("ws-legacy")).toEqual([]);
    expect(store.listActiveAndRecentTopics("ws-legacy")).toEqual([]);
    expect(store.getTopic("ws-legacy", "topic-missing")).toBeNull();
    expect(fs.existsSync(path.join(hubDir, "state"))).toBe(false);

    // Seed legacy group-state.json WITHOUT topics field -> must read without quarantine
    const statePath = store.stateFilePath("ws-legacy");
    fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        version: 1,
        nextSeq: 5,
        cursors: { "bot-a": 4 },
        updatedAt: "2026-12-26T01:00:00.000Z",
      }),
      { encoding: "utf-8", mode: 0o600 },
    );
    expect(store.listTopics("ws-legacy")).toEqual([]);
    expect(store.getBotCursor("ws-legacy", "bot-a")).toBe(4);
    expect(
      fs.readdirSync(path.dirname(statePath)).filter((f) => f.includes(".corrupt.")),
    ).toEqual([]);

    // Create a topic and verify appendMessage & advanceBotCursor preserve stored topics
    const topic = store.createTopic("ws-legacy", {
      openingText: "@全员 讨论下一阶段多端离线同步架构方案",
      openingMessageId: "grp-1",
      openingSeq: 5,
      initiatorType: "human",
      initiatorId: "human",
      initiatorName: "老板",
      moderatorBotId: "bot-leader",
      moderatorBotName: "项目架构师",
      participantBotIds: ["bot-fe", "bot-be"],
      participantNames: ["hub前端", "hub后端"],
      deadlineAt: new Date(clockMs + 90_000).toISOString(),
    });
    expect(topic.status).toBe("open");
    expect(topic.title).toContain("讨论下一阶段多端离线同步架构方案");

    store.appendMessage("ws-legacy", {
      senderType: "bot",
      senderId: "bot-fe",
      senderName: "hub前端",
      kind: "discussion",
      topicId: topic.id,
      round: 1,
      text: "前端建议采用乐观队列",
    });
    store.advanceBotCursor("ws-legacy", "bot-a", 5);
    expect(store.getTopic("ws-legacy", topic.id)?.id).toBe(topic.id);

    // First participant response keeps topic open; second atomically flips open -> summarizing
    const r1 = store.recordTopicParticipantResponse("ws-legacy", topic.id, "bot-fe");
    expect(r1?.recorded).toBe(true);
    expect(r1?.allResponded).toBe(false);
    expect(r1?.transitionedToSummarizing).toBe(false);
    expect(r1?.topic.status).toBe("open");

    const r2 = store.recordTopicParticipantResponse("ws-legacy", topic.id, "bot-be");
    expect(r2?.recorded).toBe(true);
    expect(r2?.allResponded).toBe(true);
    expect(r2?.transitionedToSummarizing).toBe(true);
    expect(r2?.topic.status).toBe("summarizing");

    // Atomic race check: second transitionTopicToSummarizing returns transitioned=false
    const dupFlip = store.transitionTopicToSummarizing("ws-legacy", topic.id);
    expect(dupFlip?.transitioned).toBe(false);

    // Close with summary metadata & verify idempotency
    const closed1 = store.closeTopic("ws-legacy", topic.id, { messageId: "grp-sum", seq: 7 });
    expect(closed1?.changed).toBe(true);
    expect(closed1?.topic.status).toBe("closed");
    expect(closed1?.topic.summaryMessageId).toBe("grp-sum");
    expect(closed1?.topic.summarySeq).toBe(7);
    expect(store.closeTopic("ws-legacy", topic.id)?.changed).toBe(false);

    // Reopen for round 2 follow-up succeeds; round 3 rejected
    clockMs += 5_000;
    const round2 = store.reopenTopicForFollowUp("ws-legacy", topic.id, {
      participantBotIds: ["bot-fe"],
      participantNames: ["hub前端"],
      moderatorBotId: "bot-leader",
      moderatorBotName: "项目架构师",
      deadlineAt: new Date(clockMs + 90_000).toISOString(),
    });
    expect(round2.status).toBe("open");
    expect(round2.round).toBe(2);
    expect(round2.maxRounds).toBe(2);
    expect(round2.respondedBotIds).toEqual([]);

    expect(() =>
      store.reopenTopicForFollowUp("ws-legacy", topic.id, {
        participantBotIds: ["bot-fe"],
        participantNames: ["hub前端"],
        moderatorBotId: "bot-leader",
        deadlineAt: new Date(clockMs + 90_000).toISOString(),
      }),
    ).toThrow(AppError);

    // listActiveAndRecentTopics returns active topics + at most 5 recent closed topics
    for (let i = 1; i <= 7; i++) {
      clockMs += 1_000;
      const t = store.createTopic("ws-legacy", {
        openingText: `归档议题 ${i}`,
        openingMessageId: `grp-c-${i}`,
        openingSeq: 10 + i,
        initiatorType: "human",
        initiatorId: "human",
        initiatorName: "老板",
        moderatorBotId: "bot-leader",
        participantBotIds: ["bot-fe"],
        participantNames: ["hub前端"],
        deadlineAt: new Date(clockMs + 90_000).toISOString(),
      });
      store.closeTopic("ws-legacy", t.id);
    }
    const visible = store.listActiveAndRecentTopics("ws-legacy", 5);
    const activeCount = visible.filter((t) => t.status !== "closed").length;
    const closedCount = visible.filter((t) => t.status === "closed").length;
    expect(activeCount).toBe(1);
    expect(closedCount).toBe(5);
  });
});
