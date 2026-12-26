/**
 * Hub-Bot Web — Pure Search, Grouping & Ranking Helpers for Global ⌘K Command Palette (HUB-22)
 */

import type { BotConfig } from "@/features/bots/catalog";
import type { ProjectTableRowView } from "./api";
import { formatRowDisplayTitle } from "./table-helpers";
import type { DesktopView } from "./useDesktopStore";

export type CommandPaletteGroup = "views" | "bots" | "rows" | "blackboard";

export const COMMAND_PALETTE_GROUP_LABELS: Record<CommandPaletteGroup, string> = {
  views: "工作台视图",
  bots: "同项目团队成员",
  rows: "项目需求行",
  blackboard: "共享黑板文档",
};

export type CommandPaletteAction =
  | { type: "view"; view: Exclude<DesktopView, "chat"> }
  | { type: "blackboard"; key?: string }
  | { type: "bot"; botId: string }
  | { type: "row"; tableId: string; rowId: string };

export interface CommandPaletteItem {
  id: string;
  group: CommandPaletteGroup;
  title: string;
  subtitle?: string;
  badge?: string;
  exactCode?: string;
  statusSemantic?: ProjectTableRowView["statusSemantic"];
  keywords: string[];
  action: CommandPaletteAction;
}

export interface BuildCommandPaletteInput {
  workspaceName: string;
  bots: readonly BotConfig[];
  tableRows: readonly ProjectTableRowView[];
  blackboardKeys?: readonly string[];
}

export function buildCommandPaletteItems(
  input: BuildCommandPaletteInput,
): CommandPaletteItem[] {
  const items: CommandPaletteItem[] = [
    {
      id: "view:actions",
      group: "views",
      title: "待我处理",
      subtitle: "审批、拍板与团队知会收件箱",
      keywords: ["actions", "inbox", "待办", "审批", "拍板", "邮件"],
      action: { type: "view", view: "actions" },
    },
    {
      id: "view:my-day",
      group: "views",
      title: "我的一天",
      subtitle: "今日待办、自动四象限与定时提醒",
      keywords: ["my-day", "today", "todo", "quadrant", "四象限", "提醒"],
      action: { type: "view", view: "my-day" },
    },
    {
      id: "view:tables",
      group: "views",
      title: "项目规划",
      subtitle: `${input.workspaceName} · 多维表格与状态看板`,
      keywords: ["tables", "roadmap", "board", "kanban", "需求", "表格", "看板"],
      action: { type: "view", view: "tables" },
    },
    {
      id: "view:group",
      group: "views",
      title: "项目群聊",
      subtitle: `# ${input.workspaceName} · 项目大群与 L1 部门群`,
      keywords: [
        "group",
        "sync",
        "chat",
        "dept",
        "群聊",
        "大群",
        "部门群",
        "项目同步群",
        "讨论",
        "圆桌",
        "全员",
      ],
      action: { type: "view", view: "group" },
    },
    {
      id: "view:nodes",
      group: "views",
      title: "边缘设备",
      subtitle: "跨设备多 Bot 控制端、节点配对与远程流式对话",
      keywords: ["nodes", "edge", "remote", "device", "hub-node", "边缘", "设备", "节点", "配对", "远程"],
      action: { type: "view", view: "nodes" },
    },
    {
      id: "view:mcp",
      group: "views",
      title: "MCP 网关",
      subtitle: "统一纳管内置与外部 HTTP/Stdio MCP Server 与员工授权",
      keywords: ["mcp", "gateway", "tools", "server", "plugin", "stdio", "网关", "工具", "插件"],
      action: { type: "view", view: "mcp" },
    },
    {
      id: "view:blackboard",
      group: "views",
      title: "共享黑板 & 蜂群邮箱",
      subtitle: "查看项目契约、写锁租约与蜂群任务",
      keywords: ["blackboard", "mailbox", "tasks", "黑板", "契约", "邮箱"],
      action: { type: "blackboard" },
    },
  ];

  for (const bot of input.bots) {
    const tierBadge =
      bot.tier === "leader" ? "L1" : bot.tier === "lead" ? "L2" : "L3";
    items.push({
      id: `bot:${bot.id}`,
      group: "bots",
      title: bot.name,
      subtitle: bot.roleTitle || bot.description || (bot.tier === "leader" ? "全局统筹" : "专职成员"),
      badge: tierBadge,
      keywords: [
        bot.id,
        bot.name,
        tierBadge,
        bot.tier,
        bot.roleTitle ?? "",
        bot.description ?? "",
      ].filter(Boolean),
      action: { type: "bot", botId: bot.id },
    });
  }

  const blackboardSet = new Set<string>(
    (input.blackboardKeys ?? []).map((k) => k.trim()).filter(Boolean),
  );

  for (const row of input.tableRows) {
    const displayTitle = formatRowDisplayTitle(row.code, row.title);
    for (const refKey of row.blackboardRefs ?? []) {
      const cleaned = refKey.trim();
      if (cleaned) blackboardSet.add(cleaned);
    }
    items.push({
      id: `row:${row.tableId}:${row.id}`,
      group: "rows",
      title: displayTitle,
      subtitle: row.ownerName ? `${row.code} · ${row.ownerName}` : row.code,
      badge: row.statusLabel,
      exactCode: row.code,
      statusSemantic: row.statusSemantic,
      keywords: [
        row.code,
        row.title,
        displayTitle,
        row.statusLabel,
        row.ownerName ?? "",
        ...(row.blackboardRefs ?? []),
      ].filter(Boolean),
      action: { type: "row", tableId: row.tableId, rowId: row.id },
    });
  }

  for (const key of blackboardSet) {
    items.push({
      id: `bb:${key}`,
      group: "blackboard",
      title: key,
      subtitle: "在共享黑板中查看契约文档",
      keywords: [key, "blackboard", "黑板", "契约"],
      action: { type: "blackboard", key },
    });
  }

  return items;
}

function isSubsequence(needle: string, haystack: string): boolean {
  if (!needle) return true;
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi += 1) {
    if (haystack[hi] === needle[ni]) ni += 1;
  }
  return ni === needle.length;
}

function scoreItem(item: CommandPaletteItem, q: string): number {
  const codeLower = item.exactCode?.trim().toLowerCase() ?? "";
  if (codeLower) {
    if (codeLower === q) return 1000;
    if (codeLower.startsWith(q)) return 760;
    if (codeLower.includes(q)) return 620;
  }

  const titleLower = item.title.toLowerCase();
  if (titleLower === q) return 700;
  if (titleLower.startsWith(q)) return 520;
  if (titleLower.includes(q)) return 380;

  const subLower = (item.subtitle ?? "").toLowerCase();
  if (subLower.includes(q)) return 240;

  for (const kw of item.keywords) {
    const kwLower = kw.toLowerCase();
    if (kwLower === q) return 580;
    if (kwLower.startsWith(q)) return 320;
    if (kwLower.includes(q)) return 220;
  }

  const combined = `${codeLower} ${titleLower} ${subLower} ${item.keywords.join(" ").toLowerCase()}`;
  if (q.length >= 2 && isSubsequence(q, combined)) {
    return 100;
  }
  return 0;
}

export function filterCommandPaletteItems(
  items: readonly CommandPaletteItem[],
  rawQuery: string,
): CommandPaletteItem[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) {
    const views = items.filter((i) => i.group === "views");
    const bots = items.filter((i) => i.group === "bots").slice(0, 6);
    const allRows = items.filter((i) => i.group === "rows");
    const activeRows = allRows.filter((i) => i.statusSemantic !== "done");
    const doneRows = allRows.filter((i) => i.statusSemantic === "done");
    const rows = [...activeRows, ...doneRows].slice(0, 6);
    const blackboard = items.filter((i) => i.group === "blackboard").slice(0, 4);
    return [...views, ...bots, ...rows, ...blackboard];
  }

  const scored: Array<{ item: CommandPaletteItem; score: number; index: number }> = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const score = scoreItem(item, q);
    if (score > 0) {
      scored.push({ item, score, index: i });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.index - b.index;
  });

  return scored.slice(0, 24).map((entry) => entry.item);
}
