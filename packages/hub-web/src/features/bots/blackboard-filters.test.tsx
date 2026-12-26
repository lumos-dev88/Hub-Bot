import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { BotBlackboardEntry, BotConfig } from "./catalog";
import {
  buildBlackboardFilterTabs,
  filterBlackboardEntries,
  resolveBlackboardEntryOwner,
} from "./blackboard-filters";
import { BlackboardModal, BlackboardPanelBody } from "./BlackboardModal";

function makeBot(
  id: string,
  name: string,
  tier: BotConfig["tier"],
  overrides: Partial<BotConfig> = {},
): BotConfig {
  return {
    id,
    name,
    description: "",
    tier,
    framework: "antigravity",
    frameworkConfig: {},
    avatarSeed: 1,
    avatarShape: "circle",
    status: "running",
    channels: [],
    projects: [],
    messages: [],
    ...overrides,
  };
}

function makeEntry(
  key: string,
  overrides: Partial<BotBlackboardEntry> = {},
): BotBlackboardEntry {
  return {
    workspaceId: "ws-default",
    key,
    title: key,
    content: `内容 ${key}`,
    authorBotId: "bot-fe",
    authorBotName: "hub前端",
    updatedAt: "2026-12-26T15:00:00.000Z",
    ...overrides,
  };
}

describe("HUB-46 — Blackboard department filter helpers & ownership badge rendering", () => {
  const bots: BotConfig[] = [
    makeBot("bot-l1-eng", "项目架构师", "leader"),
    makeBot("bot-l1-ops", "运维负责人", "leader", { enabled: false, status: "paused" }),
    makeBot("bot-fe", "hub前端", "worker", { reportsTo: "bot-l1-eng" }),
  ];

  const entries: BotBlackboardEntry[] = [
    makeEntry("contract/hub-46-v1", {
      ownerLeaderBotId: "bot-l1-eng",
      ownerLeaderName: "项目架构师",
    }),
    makeEntry("contract/hub-45-v1", {
      ownerLeaderBotId: "bot-l1-eng",
    }),
    makeEntry("notes/public-legacy"),
    makeEntry("notes/l0-cleared", {
      ownerLeaderBotId: "bot-l1-eng",
      ownerLeaderName: "项目架构师",
      ownerCleared: true,
    }),
    makeEntry("archive/historical-dept", {
      ownerLeaderBotId: "bot-l1-removed",
      ownerLeaderName: "历史增长部",
    }),
  ];

  test("1) resolveBlackboardEntryOwner handles explicit owner, bot-map fallback, legacy public & ownerCleared", () => {
    const botNameById = new Map(bots.map((b) => [b.id, b.name]));

    expect(resolveBlackboardEntryOwner(entries[0]!, botNameById)).toEqual({
      ownerLeaderBotId: "bot-l1-eng",
      ownerLeaderName: "项目架构师",
    });

    // Missing ownerLeaderName falls back to workspace botNameById
    expect(resolveBlackboardEntryOwner(entries[1]!, botNameById)).toEqual({
      ownerLeaderBotId: "bot-l1-eng",
      ownerLeaderName: "项目架构师",
    });

    // Legacy entry with no ownerLeaderBotId is treated as public (null)
    expect(resolveBlackboardEntryOwner(entries[2]!, botNameById)).toBeNull();

    // L0 ownerCleared forces public even if stale ownerLeaderBotId exists
    expect(resolveBlackboardEntryOwner(entries[3]!, botNameById)).toBeNull();

    // Entry owned by a removed leader preserves entry.ownerLeaderName
    expect(resolveBlackboardEntryOwner(entries[4]!, botNameById)).toEqual({
      ownerLeaderBotId: "bot-l1-removed",
      ownerLeaderName: "历史增长部",
    });
  });

  test("2) buildBlackboardFilterTabs builds deduplicated tabs with exact counts and filterBlackboardEntries filters accurately", () => {
    const tabs = buildBlackboardFilterTabs(entries, bots);
    expect(tabs).toEqual([
      { id: "all", label: "全部", count: 5 },
      { id: "public", label: "公共", count: 2 },
      { id: "dept:bot-l1-eng", label: "项目架构师", count: 2, leaderBotId: "bot-l1-eng" },
      { id: "dept:bot-l1-ops", label: "运维负责人", count: 0, leaderBotId: "bot-l1-ops" },
      {
        id: "dept:bot-l1-removed",
        label: "历史增长部",
        count: 1,
        leaderBotId: "bot-l1-removed",
      },
    ]);

    expect(filterBlackboardEntries(entries, "all")).toHaveLength(5);
    expect(filterBlackboardEntries(entries, "public").map((e) => e.key)).toEqual([
      "notes/public-legacy",
      "notes/l0-cleared",
    ]);
    expect(filterBlackboardEntries(entries, "dept:bot-l1-eng").map((e) => e.key)).toEqual([
      "contract/hub-46-v1",
      "contract/hub-45-v1",
    ]);
    expect(filterBlackboardEntries(entries, "dept:bot-l1-ops")).toEqual([]);
  });

  test("3) BlackboardPanelBody SSR renders department tablist, ownership badges (归属 · XXX / 公共), and filtered empty state", () => {
    const closedHtml = renderToStaticMarkup(
      createElement(BlackboardModal, {
        open: false,
        workspaceId: "ws-default",
        allBots: bots,
        onClose: () => {},
      }),
    );
    expect(closedHtml).toBe("");

    const allHtml = renderToStaticMarkup(
      createElement(BlackboardPanelBody, {
        blackboard: { entries, writeLeases: [] },
        allBots: bots,
        loading: false,
        error: "",
        activeFilter: "all",
        onFilterChange: () => {},
      }),
    );
    expect(allHtml).toContain('role="tablist"');
    expect(allHtml).toContain('aria-label="黑板部门筛选"');
    expect(allHtml).toContain("全部");
    expect(allHtml).toContain("(5)");
    expect(allHtml).toContain("归属 · 项目架构师");
    expect(allHtml).toContain("归属 · 历史增长部");
    expect(allHtml).toContain(">公共<");

    const emptyDeptHtml = renderToStaticMarkup(
      createElement(BlackboardPanelBody, {
        blackboard: { entries, writeLeases: [] },
        allBots: bots,
        loading: false,
        error: "",
        activeFilter: "dept:bot-l1-ops",
        onFilterChange: () => {},
      }),
    );
    expect(emptyDeptHtml).toContain("当前筛选「运维负责人」下暂无黑板条目。");
    expect(emptyDeptHtml).toContain("查看全部条目");
  });
});
