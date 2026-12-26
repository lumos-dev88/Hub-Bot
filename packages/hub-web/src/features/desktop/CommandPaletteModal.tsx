/**
 * Hub-Bot Web — Global Apple Frosted ⌘K Command Palette (HUB-22)
 *
 * Strictly follows `hub-bot-desktop-ui`:
 *   - Radix `Dialog` floating frosted glass overlay (`bg-white/95 backdrop-blur-xl rounded-[18px]`)
 *   - Instant fuzzy search across L0 Views, Workspace Bots, Project Table Rows, and Blackboard Docs
 *   - Full keyboard navigation (`↑`/`↓` wrap, `Enter` execute & close, `Esc` close), zero green dots
 */

import { useMemo, useState, type KeyboardEvent } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import {
  FileText,
  Hash,
  Inbox,
  Layers,
  LayoutList,
  Plug,
  Search,
  Server,
  Sun,
  UserRound,
  X,
} from "lucide-react";
import type { BotConfig } from "@/features/bots/catalog";
import { Avatar } from "@/icons";
import type { ProjectTableRowView } from "./api";
import {
  COMMAND_PALETTE_GROUP_LABELS,
  buildCommandPaletteItems,
  filterCommandPaletteItems,
  type CommandPaletteAction,
  type CommandPaletteGroup,
  type CommandPaletteItem,
} from "./command-palette";

export interface CommandPaletteModalProps {
  open: boolean;
  workspaceName: string;
  bots: BotConfig[];
  tableRows: ProjectTableRowView[];
  blackboardKeys?: string[];
  onClose: () => void;
  onExecute: (action: CommandPaletteAction) => void;
}

export function CommandPaletteModal(props: CommandPaletteModalProps) {
  if (!props.open) return null;
  return <CommandPaletteModalBody {...props} />;
}

function CommandPaletteModalBody({
  workspaceName,
  bots,
  tableRows,
  blackboardKeys,
  onClose,
  onExecute,
}: CommandPaletteModalProps) {
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);

  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);

  const allItems = useMemo(
    () =>
      buildCommandPaletteItems({
        workspaceName,
        bots,
        tableRows,
        blackboardKeys,
      }),
    [workspaceName, bots, tableRows, blackboardKeys],
  );

  const filtered = useMemo(
    () => filterCommandPaletteItems(allItems, query),
    [allItems, query],
  );

  const safeIdx = filtered.length > 0 ? Math.min(activeIdx, filtered.length - 1) : 0;

  // Group filtered items while preserving flat index for keyboard selection
  const groupedSections = useMemo(() => {
    const order: CommandPaletteGroup[] = ["views", "bots", "rows", "blackboard"];
    const hasQuery = query.trim().length > 0;
    if (hasQuery) {
      // During search, preserve relevance order so exact HUB-xx matches stay pinned at top
      return [{ group: null as CommandPaletteGroup | null, entries: filtered.map((item, idx) => ({ item, idx })) }];
    }
    const sections: Array<{
      group: CommandPaletteGroup;
      entries: Array<{ item: CommandPaletteItem; idx: number }>;
    }> = [];
    let cursor = 0;
    for (const g of order) {
      const entries: Array<{ item: CommandPaletteItem; idx: number }> = [];
      for (const item of filtered) {
        if (item.group === g) {
          entries.push({ item, idx: cursor });
          cursor += 1;
        }
      }
      if (entries.length > 0) sections.push({ group: g, entries });
    }
    return sections;
  }, [filtered, query]);

  const flatOrdered = useMemo(
    () => groupedSections.flatMap((s) => s.entries.map((e) => e.item)),
    [groupedSections],
  );

  function executeItem(item: CommandPaletteItem | undefined) {
    if (!item) return;
    onClose();
    onExecute(item.action);
  }

  function handleKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing) return;
    if (flatOrdered.length === 0) return;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIdx((i) => (i + 1) % flatOrdered.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIdx((i) => (i - 1 + flatOrdered.length) % flatOrdered.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      executeItem(flatOrdered[safeIdx]);
    }
  }

  function renderIcon(item: CommandPaletteItem) {
    if (item.action.type === "bot") {
      const bot = botById.get(item.action.botId);
      if (bot) {
        return (
          <Avatar
            ai={{ seed: bot.avatarSeed, shape: bot.avatarShape, name: bot.name }}
            size={22}
          />
        );
      }
      return <UserRound className="size-4 text-[#6E6E73]" />;
    }
    if (item.action.type === "view") {
      switch (item.action.view) {
        case "actions":
          return <Inbox className="size-4 text-[#0071E3]" />;
        case "my-day":
          return <Sun className="size-4 text-[#B64400]" />;
        case "tables":
          return <LayoutList className="size-4 text-[#0071E3]" />;
        case "group":
          return <Hash className="size-4 text-[#0071E3]" />;
        case "nodes":
          return <Server className="size-4 text-[#0071E3]" />;
        case "mcp":
          return <Plug className="size-4 text-[#0071E3]" />;
      }
    }
    if (item.action.type === "blackboard") {
      return <Layers className="size-4 text-[#6E6E73]" />;
    }
    return <FileText className="size-4 text-[#6E6E73]" />;
  }

  return (
    <DialogPrimitive.Root
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/25 backdrop-blur-sm data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content className="fixed left-1/2 top-[15vh] z-50 flex max-h-[68vh] w-[min(560px,92vw)] -translate-x-1/2 flex-col overflow-hidden rounded-[18px] border border-[#E8E8ED] bg-white/95 text-[#1D1D1F] tracking-normal shadow-[var(--sh-modal)] backdrop-blur-xl outline-none">
          <DialogPrimitive.Title className="sr-only">全局命令与快速跳转</DialogPrimitive.Title>
          <DialogPrimitive.Description className="sr-only">
            搜索并快速跳转至工作台视图、项目成员、需求行或共享黑板。
          </DialogPrimitive.Description>

          {/* Search Input Row */}
          <div className="flex h-12 shrink-0 items-center gap-3 border-b border-[#EBEBF0] px-4">
            <Search className="size-4 shrink-0 text-[#86868B]" />
            <input
              autoFocus
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActiveIdx(0);
              }}
              onKeyDown={handleKeyDown}
              placeholder={`搜索视图、成员、需求编号（如 HUB-19）或黑板…`}
              aria-label="全局搜索命令面板"
              className="flex-1 bg-transparent text-[14px] text-[#1D1D1F] placeholder:text-[#86868B] outline-none"
            />
            {query && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => {
                  setQuery("");
                  setActiveIdx(0);
                }}
                className="p-1 text-[#86868B] transition-colors hover:text-[#1D1D1F]"
              >
                <X className="size-3.5" />
              </button>
            )}
            <kbd className="rounded-md bg-[#F5F5F7] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#86868B]">
              ESC
            </kbd>
          </div>

          {/* Results List */}
          <div
            role="listbox"
            aria-label="搜索结果"
            className="min-h-0 flex-1 overflow-y-auto p-2"
          >
            {flatOrdered.length === 0 ? (
              <div className="py-10 text-center text-xs text-[#86868B]">
                未找到与「{query.trim()}」匹配的视图、成员或需求行。
              </div>
            ) : (
              groupedSections.map((section, sIdx) => (
                <div key={section.group ?? `search-${sIdx}`} className={sIdx > 0 ? "mt-2" : ""}>
                  {section.group && (
                    <div className="px-3 py-1 text-[11px] font-medium text-[#86868B]">
                      {COMMAND_PALETTE_GROUP_LABELS[section.group]}
                    </div>
                  )}
                  <div className="space-y-1">
                    {section.entries.map(({ item, idx }) => {
                      const active = idx === safeIdx;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          role="option"
                          aria-selected={active}
                          onMouseEnter={() => setActiveIdx(idx)}
                          onClick={() => executeItem(item)}
                          className={`flex w-full items-center gap-3 rounded-[11px] px-3 py-2 text-left transition-colors ${
                            active
                              ? "bg-[#EEF5FE] text-[#0066CC]"
                              : "text-[#1D1D1F] hover:bg-[#F5F5F7]"
                          }`}
                        >
                          <span className="grid size-6 shrink-0 place-items-center">
                            {renderIcon(item)}
                          </span>

                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              {item.exactCode && (
                                <span
                                  className={`num shrink-0 font-mono text-[11px] ${
                                    active ? "text-[#0066CC]" : "text-[#6E6E73]"
                                  }`}
                                >
                                  {item.exactCode}
                                </span>
                              )}
                              <span className="truncate text-[13px] font-medium">
                                {item.title}
                              </span>
                            </div>
                            {item.subtitle && (
                              <div
                                className={`mt-0.5 truncate text-[11px] ${
                                  active ? "text-[#0066CC]/80" : "text-[#86868B]"
                                }`}
                              >
                                {item.subtitle}
                              </div>
                            )}
                          </div>

                          {item.badge && (
                            <span
                              className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
                                active
                                  ? "bg-white/80 text-[#0066CC]"
                                  : "bg-[#F5F5F7] text-[#6E6E73]"
                              }`}
                            >
                              {item.badge}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))
            )}
          </div>

          {/* Minimal Footer Hint */}
          <div className="flex items-center justify-between border-t border-[#EBEBF0] bg-[#F5F5F7]/70 px-4 py-2 text-[11px] text-[#86868B]">
            <span>↑↓ 选择 · ↵ 打开 · Esc 关闭</span>
            <span className="num">
              {workspaceName} · {flatOrdered.length} 项
            </span>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
