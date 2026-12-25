import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  ArrowUp,
  ArrowUpRight,
  FolderGit2,
  Plus,
  Slash,
  Square,
  UserRound,
  X,
  Zap,
} from "lucide-react";
import type { BotConfig, BotProject, DirectChatPolicy } from "../bots/catalog";

interface SlashCommandOption {
  cmd: string;
  label: string;
  hint: string;
}

const SLASH_COMMANDS: SlashCommandOption[] = [
  { cmd: "/dirs", label: "/dirs", hint: "查看当前 Bot 聚焦目录与权限范围" },
  { cmd: "/status", label: "/status", hint: "汇报当前项目进度与阻塞点" },
  { cmd: "/compact", label: "/compact", hint: "精简并总结当前上下文记忆" },
  { cmd: "/clear", label: "/clear", hint: "整理本阶段结论并准备新任务" },
];

export interface NativeComposerProps {
  botId?: string;
  botName: string;
  superiorName?: string;
  modelLabel?: string;
  isDisabled?: boolean;
  isStreaming: boolean;
  isStopping?: boolean;
  projects: BotProject[];
  selectedProjectIds: string[];
  teammates?: BotConfig[];
  onSend: (
    text: string,
    deliveryMode?: "queue" | "steer",
    directPolicy?: DirectChatPolicy,
  ) => void;
  onInterrupt: () => void;
  onToggleProject?: (projectId: string) => void;
  onClearProjects?: () => void;
  onOpenAddFolder?: () => void;
}

interface AutocompleteState {
  mode: "mention" | "slash";
  query: string;
  triggerIndex: number;
}

function detectAutocomplete(value: string, cursor: number): AutocompleteState | null {
  const before = value.slice(0, cursor);
  if (before.startsWith("/") && !before.includes(" ") && !before.includes("\n")) {
    return { mode: "slash", query: before.slice(1).toLowerCase(), triggerIndex: 0 };
  }
  const match = /(?:^|[\s\n])@([^\s@]{0,32})$/.exec(before);
  if (match) {
    const query = (match[1] ?? "").toLowerCase();
    const triggerIndex = before.lastIndexOf("@");
    return { mode: "mention", query, triggerIndex };
  }
  return null;
}

/**
 * Orca-aligned floating composer styled natively in Apple `suzhe-ui` tokens:
 *   - `#F5F5F7` soft inset card on `#FFFFFF` stage (zero drop shadow, 2px `#0071E3` focus ring)
 *   - `@` folder/teammate autocomplete + `/` command menu
 *   - Smart Send / Queue / Steer (`⌘↵`) / Stop controls
 */
export function NativeComposer({
  botId,
  botName,
  superiorName,
  modelLabel,
  isDisabled = false,
  isStreaming,
  isStopping = false,
  projects,
  selectedProjectIds,
  teammates = [],
  onSend,
  onInterrupt,
  onToggleProject,
  onClearProjects,
  onOpenAddFolder,
}: NativeComposerProps) {
  const [draft, setDraft] = useState("");
  const [cursorPos, setCursorPos] = useState(0);
  const [menuIdx, setMenuIdx] = useState(0);
  const policyScopeKey = `${botId ?? botName}::${superiorName ?? ""}`;
  const [policyState, setPolicyState] = useState<{
    scopeKey: string;
    policy: DirectChatPolicy;
  }>({ scopeKey: policyScopeKey, policy: "report_first" });
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const directPolicy: DirectChatPolicy =
    policyState.scopeKey === policyScopeKey ? policyState.policy : "report_first";

  const selectedSet = useMemo(() => new Set(selectedProjectIds), [selectedProjectIds]);
  const hasDraft = draft.trim().length > 0;

  // Auto-resize textarea cleanly up to 200px
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(200, Math.max(40, el.scrollHeight))}px`;
  }, [draft]);

  const autocomplete = useMemo(
    () => detectAutocomplete(draft, cursorPos),
    [draft, cursorPos],
  );

  const menuItems = useMemo(() => {
    if (!autocomplete) return [];
    if (autocomplete.mode === "slash") {
      return SLASH_COMMANDS.filter(
        (c) =>
          !autocomplete.query ||
          c.cmd.toLowerCase().includes(autocomplete.query) ||
          c.hint.toLowerCase().includes(autocomplete.query),
      ).map((c) => ({
        key: c.cmd,
        kind: "slash" as const,
        label: c.label,
        hint: c.hint,
        insertText: `${c.cmd} `,
      }));
    }
    const q = autocomplete.query;
    const folderOptions = projects
      .filter((p) => !q || p.name.toLowerCase().includes(q) || p.workingDir.toLowerCase().includes(q))
      .slice(0, 6)
      .map((p) => ({
        key: `dir:${p.id}`,
        kind: "dir" as const,
        label: p.name,
        hint: p.workingDir,
        insertText: `@${p.workingDir || p.name} `,
      }));
    const botOptions = teammates
      .filter((b) => !q || b.name.toLowerCase().includes(q) || (b.roleTitle ?? "").toLowerCase().includes(q))
      .slice(0, 6)
      .map((b) => ({
        key: `bot:${b.id}`,
        kind: "bot" as const,
        label: b.name,
        hint: b.roleTitle || b.tier,
        insertText: `@${b.name} `,
      }));
    return [...folderOptions, ...botOptions];
  }, [autocomplete, projects, teammates]);

  const safeMenuIdx = menuItems.length > 0 ? Math.min(menuIdx, menuItems.length - 1) : 0;

  function applyAutocomplete(idx: number) {
    if (!autocomplete || !menuItems[idx]) return;
    const item = menuItems[idx]!;
    const before = draft.slice(0, autocomplete.triggerIndex);
    const after = draft.slice(cursorPos);
    const next = `${before}${item.insertText}${after}`;
    const nextCursor = before.length + item.insertText.length;
    setDraft(next);
    setCursorPos(nextCursor);
    setMenuIdx(0);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      }
    });
  }

  function submit(mode?: "queue" | "steer") {
    const trimmed = draft.trim();
    if (!trimmed || isDisabled) return;
    onSend(trimmed, mode, superiorName ? directPolicy : undefined);
    setDraft("");
    setCursorPos(0);
    setMenuIdx(0);
    if (directPolicy !== "report_first") {
      setPolicyState({ scopeKey: policyScopeKey, policy: "report_first" });
    }
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (menuItems.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMenuIdx((i) => (i + 1) % menuItems.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMenuIdx((i) => (i - 1 + menuItems.length) % menuItems.length);
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey)) {
        e.preventDefault();
        applyAutocomplete(safeMenuIdx);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setCursorPos(0);
        return;
      }
    }

    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (isStreaming && (e.metaKey || e.ctrlKey)) {
        submit("steer");
      } else {
        submit("queue");
      }
    }
  }

  return (
    <div className="relative">
      {/* `@` mention / `/` slash command floating Apple popover */}
      {menuItems.length > 0 && (
        <div
          role="listbox"
          className="absolute bottom-full left-0 z-30 mb-2 w-80 max-w-full overflow-hidden rounded-[14px] border border-[#E8E8ED] bg-white/95 p-1.5 shadow-[var(--sh-popover)] backdrop-blur-xl"
        >
          <div className="px-2 py-1 text-[10.5px] font-medium text-[#86868B]">
            {autocomplete?.mode === "slash" ? "快捷命令" : "引用目录或团队成员"}
          </div>
          {menuItems.map((item, idx) => (
            <button
              key={item.key}
              type="button"
              role="option"
              aria-selected={idx === safeMenuIdx}
              onMouseDown={(e) => {
                e.preventDefault();
                applyAutocomplete(idx);
              }}
              className={`flex w-full items-center gap-2 rounded-[9px] px-2.5 py-1.5 text-left text-[12.5px] transition-colors ${
                idx === safeMenuIdx ? "bg-[#EEF5FE] text-[#0066CC]" : "text-[#1D1D1F] hover:bg-[#F5F5F7]"
              }`}
            >
              {item.kind === "slash" ? (
                <Slash className="size-3.5 shrink-0 opacity-70" />
              ) : item.kind === "dir" ? (
                <FolderGit2 className="size-3.5 shrink-0 opacity-70" />
              ) : (
                <UserRound className="size-3.5 shrink-0 opacity-70" />
              )}
              <span className="truncate font-medium">{item.label}</span>
              <span className="ml-auto max-w-[150px] truncate text-[11px] text-[#86868B]">
                {item.hint}
              </span>
            </button>
          ))}
        </div>
      )}

      {/* Apple #F5F5F7 inset composer card (no shadow on white, crisp 2px Apple Blue focus ring) */}
      <div
        className={`rounded-[18px] bg-[#F5F5F7] px-3.5 pt-3 pb-2.5 transition-shadow ${
          isDisabled
            ? "opacity-60"
            : "focus-within:ring-2 focus-within:ring-[#0071E3]"
        }`}
      >
        <textarea
          ref={textareaRef}
          rows={1}
          disabled={isDisabled}
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            setCursorPos(e.target.selectionStart ?? e.target.value.length);
            setMenuIdx(0);
          }}
          onClick={(e) => setCursorPos(e.currentTarget.selectionStart ?? 0)}
          onKeyUp={(e) => setCursorPos(e.currentTarget.selectionStart ?? 0)}
          onKeyDown={handleKeyDown}
          placeholder={
            isStreaming
              ? `给 ${botName} 发送后续消息（Enter 排队 · ⌘Enter 立即插队）…`
              : `向 ${botName} 提问或派发任务，输入 @ 引用目录/成员，/ 查看命令…`
          }
          className="block max-h-[200px] w-full resize-none bg-transparent text-[14.5px] leading-[1.55] text-[#1D1D1F] placeholder:text-[#86868B] focus:outline-none"
        />

        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          {/* Left: focused directory pills */}
          <div className="flex min-w-0 flex-wrap items-center gap-1">
            {projects.slice(0, 4).map((p) => {
              const checked = selectedSet.has(p.id);
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => onToggleProject?.(p.id)}
                  title={p.workingDir || "~/"}
                  className={`inline-flex h-6 items-center gap-1 rounded-full px-2 font-mono text-[11px] transition-colors ${
                    checked
                      ? "bg-white text-[#0066CC] shadow-[var(--sh-card)]"
                      : "text-[#6E6E73] hover:bg-black/[.05] hover:text-[#1D1D1F]"
                  }`}
                >
                  <FolderGit2 className={`size-3 ${checked ? "text-[#0071E3]" : "opacity-60"}`} />
                  <span className="max-w-[100px] truncate">{p.name}</span>
                  {checked && <X className="size-2.5 opacity-60" />}
                </button>
              );
            })}
            {onOpenAddFolder && (
              <button
                type="button"
                onClick={onOpenAddFolder}
                className="inline-flex h-6 items-center gap-0.5 rounded-full px-2 text-[11px] text-[#0066CC] transition-colors hover:bg-black/[.05]"
              >
                <Plus className="size-3" />
                <span>目录</span>
              </button>
            )}
            {selectedProjectIds.length > 0 && onClearProjects && (
              <button
                type="button"
                onClick={onClearProjects}
                className="px-1.5 text-[11px] text-[#86868B] transition-colors hover:text-[#1D1D1F]"
              >
                全局
              </button>
            )}
          </div>

          {/* Right: direct-chat policy pill (non-L1 only) + model pill + Send / Queue / Steer / Stop */}
          <div className="flex shrink-0 items-center gap-1.5">
            {superiorName && (
              <button
                type="button"
                disabled={isDisabled}
                aria-pressed={directPolicy === "direct_execute"}
                title={
                  directPolicy === "direct_execute"
                    ? `本轮「特批直做」：授权直接修改并验证，完成后自动静默报备「${superiorName}」（发送一次后自动回弹默认）`
                    : `当前默认「报上级 · ${superiorName}」：拍板或涉及改代码时先上报「${superiorName}」统筹；点击切为本轮「特批直做」`
                }
                onClick={() =>
                  setPolicyState({
                    scopeKey: policyScopeKey,
                    policy:
                      directPolicy === "report_first" ? "direct_execute" : "report_first",
                  })
                }
                className={`inline-flex h-6 items-center gap-1 rounded-full px-2.5 text-[11px] font-medium transition-colors disabled:opacity-50 ${
                  directPolicy === "direct_execute"
                    ? "bg-[#FFF4E5] text-[#B64400] hover:bg-[#FFEAD0]"
                    : "bg-white text-[#424245] shadow-[var(--sh-card)] hover:text-[#1D1D1F]"
                }`}
              >
                {directPolicy === "direct_execute" ? (
                  <>
                    <Zap className="size-3 shrink-0" />
                    <span>特批直做</span>
                  </>
                ) : (
                  <>
                    <ArrowUpRight className="size-3 shrink-0 text-[#6E6E73]" />
                    <span className="max-w-[130px] truncate">报上级 · {superiorName}</span>
                  </>
                )}
              </button>
            )}

            {modelLabel && (
              <span className="hidden max-w-[150px] truncate rounded-full px-2 py-0.5 text-[11px] text-[#86868B] sm:inline">
                {modelLabel}
              </span>
            )}

            {isStreaming && hasDraft ? (
              <>
                <button
                  type="button"
                  disabled={isDisabled}
                  title="停止当前回合，立即发送（⌘Enter）"
                  onClick={() => submit("steer")}
                  className="inline-flex h-7 items-center gap-1 rounded-full bg-white px-2.5 text-[11.5px] font-medium text-[#0066CC] shadow-[var(--sh-card)] transition-colors hover:bg-[#EEF5FE]"
                >
                  <Zap className="size-3" />
                  <span>插队</span>
                </button>
                <button
                  type="button"
                  disabled={isDisabled}
                  title="加入待发队列（Enter），本轮结束后自动发送"
                  onClick={() => submit("queue")}
                  className="inline-flex h-7 items-center gap-1 rounded-full bg-[#0071E3] px-3 text-[11.5px] font-medium text-white transition-colors hover:bg-[#0077ED]"
                >
                  <span>排队</span>
                  <ArrowUp className="size-3" />
                </button>
                <button
                  type="button"
                  disabled={isStopping}
                  aria-label="停止当前输出"
                  title="停止本轮"
                  onClick={onInterrupt}
                  className="grid size-7 place-items-center rounded-full bg-[#1D1D1F] text-white transition-colors hover:bg-[#D70015] disabled:opacity-50"
                >
                  <Square className="size-2.5 fill-current" />
                </button>
              </>
            ) : isStreaming ? (
              <button
                type="button"
                disabled={isStopping}
                aria-label="停止当前输出"
                title="停止本轮"
                onClick={onInterrupt}
                className="grid size-8 place-items-center rounded-full bg-[#1D1D1F] text-white transition-colors hover:bg-[#D70015] disabled:opacity-50"
              >
                <Square className="size-3 fill-current" />
              </button>
            ) : (
              <button
                type="button"
                disabled={!hasDraft || isDisabled}
                aria-label="发送消息"
                title="发送（Enter）"
                onClick={() => submit("queue")}
                className="grid size-8 place-items-center rounded-full bg-[#0071E3] text-white transition-colors hover:bg-[#0077ED] disabled:bg-[#D2D2D7] disabled:text-white/80"
              >
                <ArrowUp className="size-4" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
