import { describe, expect, test } from "bun:test";
import type { BotConfig } from "@/features/bots/catalog";
import type { ProjectTableRowView } from "./api";
import { buildCommandPaletteItems, filterCommandPaletteItems } from "./command-palette";

function makeBot(id: string, name: string, tier: BotConfig["tier"], roleTitle?: string): BotConfig {
  return {
    id,
    name,
    description: roleTitle ?? "",
    tier,
    roleTitle,
    framework: "antigravity",
    frameworkConfig: {},
    avatarSeed: 100,
    avatarShape: "circle",
    status: "running",
    channels: [],
    projects: [],
    messages: [],
  };
}

function makeRow(overrides: Partial<ProjectTableRowView> = {}): ProjectTableRowView {
  return {
    id: "row-19",
    tableId: "roadmap",
    workspaceId: "ws-default",
    code: "HUB-19",
    title: "HUB-19 · 项目规划 UI 深度升级",
    statusId: "active",
    statusSemantic: "active",
    statusLabel: "进行中",
    cells: {},
    ownerName: "hub前端",
    blackboardRefs: ["contract/hub-19-project-tables-ui-v1"],
    comments: [],
    linkedTasksSummary: {
      total: 1,
      pending: 0,
      inProgress: 1,
      review: 0,
      completed: 0,
      blocked: 0,
    },
    createdAt: "2026-12-26T02:00:00.000Z",
    updatedAt: "2026-12-26T02:10:00.000Z",
    ...overrides,
  };
}

describe("HUB-22 — Global ⌘K Command Palette search, ranking & defaults", () => {
  const bots: BotConfig[] = [
    makeBot("bot-l1", "项目架构师", "leader", "架构总控"),
    makeBot("bot-fe", "hub前端", "worker", "桌面端研发"),
    makeBot("bot-be", "hub后端", "worker", "服务端研发"),
  ];

  const rows: ProjectTableRowView[] = [
    makeRow({
      id: "row-1",
      code: "HUB-1",
      title: "底座初始化",
      statusId: "done",
      statusSemantic: "done",
      statusLabel: "已完成",
      blackboardRefs: ["contract/base-v1"],
    }),
    makeRow({
      id: "row-19",
      code: "HUB-19",
      title: "HUB-19 · 项目规划 UI 深度升级",
      statusId: "review",
      statusSemantic: "review",
      statusLabel: "待我验收",
      blackboardRefs: ["contract/hub-19-project-tables-ui-v1"],
    }),
    makeRow({
      id: "row-22",
      code: "HUB-22",
      title: "首屏分包与全局命令面板",
      statusId: "active",
      statusSemantic: "active",
      statusLabel: "进行中",
      blackboardRefs: ["contract/hub-22-web-codesplit-radix-cmdk-v1"],
    }),
  ];

  test("1) Empty query returns default ordered groups (views -> bots -> active rows first -> blackboard)", () => {
    const items = buildCommandPaletteItems({
      workspaceName: "hub-bot",
      bots,
      tableRows: rows,
    });
    const defaults = filterCommandPaletteItems(items, "");

    expect(defaults.slice(0, 5).map((i) => i.group)).toEqual([
      "views",
      "views",
      "views",
      "views",
      "views",
    ]);
    const rowItems = defaults.filter((i) => i.group === "rows");
    // Active / review rows appear ahead of done rows, and titles are code-deduplicated
    expect(rowItems.map((r) => r.exactCode)).toEqual(["HUB-19", "HUB-22", "HUB-1"]);
    expect(rowItems[0]?.title).toBe("项目规划 UI 深度升级");

    // Blackboard refs harvested from table rows
    const bbItems = defaults.filter((i) => i.group === "blackboard");
    expect(bbItems.map((b) => b.title)).toContain("contract/hub-22-web-codesplit-radix-cmdk-v1");
  });

  test("2) Exact issue code (e.g. HUB-19 / hub-19) pins matching row to top", () => {
    const items = buildCommandPaletteItems({
      workspaceName: "hub-bot",
      bots,
      tableRows: rows,
    });

    const hitUpper = filterCommandPaletteItems(items, "HUB-19");
    expect(hitUpper[0]?.exactCode).toBe("HUB-19");
    expect(hitUpper[0]?.action).toEqual({
      type: "row",
      tableId: "roadmap",
      rowId: "row-19",
    });

    const hitLower = filterCommandPaletteItems(items, "hub-22");
    expect(hitLower[0]?.exactCode).toBe("HUB-22");
  });

  test("3) Supports Chinese, English, Bot roleTitle, and blackboard key fuzzy filtering", () => {
    const items = buildCommandPaletteItems({
      workspaceName: "hub-bot",
      bots,
      tableRows: rows,
    });

    // Chinese Bot match
    const botRes = filterCommandPaletteItems(items, "架构师");
    expect(botRes[0]?.action).toEqual({ type: "bot", botId: "bot-l1" });

    // English keyword match for view
    const viewRes = filterCommandPaletteItems(items, "kanban");
    expect(viewRes[0]?.action).toEqual({ type: "view", view: "tables" });

    // Blackboard key search
    const bbRes = filterCommandPaletteItems(items, "codesplit-radix");
    expect(bbRes.some((i) => i.group === "blackboard" && i.title.includes("hub-22"))).toBe(true);

    // Non-matching query returns empty list
    expect(filterCommandPaletteItems(items, "zzz-no-match-999")).toEqual([]);
  });

  test("4) HUB-45: Group chat entry uses 项目群聊 title and matches 部门群 / 大群 / dept keywords", () => {
    const items = buildCommandPaletteItems({
      workspaceName: "hub-bot",
      bots,
      tableRows: rows,
    });

    for (const q of ["部门群", "大群", "dept", "项目群聊"]) {
      const hits = filterCommandPaletteItems(items, q);
      expect(hits[0]?.action).toEqual({ type: "view", view: "group" });
      expect(hits[0]?.title).toBe("项目群聊");
    }
  });
});
