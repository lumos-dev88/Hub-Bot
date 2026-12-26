import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from "react";
import {
  AlertCircle,
  ArrowUp,
  ArrowUpRight,
  ChevronDown,
  FileText,
  FolderGit2,
  ImagePlus,
  Loader2,
  Plus,
  RotateCcw,
  Slash,
  Square,
  UserRound,
  X,
  Zap,
} from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  Popover,
  PopoverAnchor,
  PopoverClose,
  PopoverContent,
} from "@/components/ui/popover";
import { uploadBotImage } from "../bots/api";
import {
  MAX_IMAGES_PER_MESSAGE,
  formatContextUsageBadge,
  validateChatImageFile,
  type BotConfig,
  type BotContextUsage,
  type BotHandoffMode,
  type BotMessageImage,
  type BotProject,
  type DirectChatPolicy,
} from "../bots/catalog";

interface SlashCommandOption {
  cmd: string;
  label: string;
  hint: string;
}

const SLASH_COMMANDS: SlashCommandOption[] = [
  { cmd: "/new", label: "/new", hint: "生成规范交接文档并新开上下文" },
  { cmd: "/new --clean", label: "/new --clean", hint: "纯空白重置上下文，仅保留长期记忆" },
  { cmd: "/compact", label: "/compact", hint: "调用底层框架压缩当前上下文" },
  { cmd: "/dirs", label: "/dirs", hint: "查看当前 Bot 聚焦目录与权限范围" },
  { cmd: "/status", label: "/status", hint: "汇报当前项目进度与阻塞点" },
];

export interface NativeComposerProps {
  botId?: string;
  botName: string;
  superiorName?: string;
  modelLabel?: string;
  contextUsage?: BotContextUsage;
  supportsCompact?: boolean;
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
    images?: BotMessageImage[],
  ) => void;
  onUploadImage?: (file: File) => Promise<BotMessageImage>;
  onResetContext?: (input: { mode: BotHandoffMode; note?: string }) => Promise<unknown>;
  onCompactContext?: (input?: {
    instructions?: string;
  }) => Promise<{ compacted: boolean; reply?: string; unsupportedReason?: string } | void>;
  onInterrupt: () => void;
  onToggleProject?: (projectId: string) => void;
  onClearProjects?: () => void;
  onOpenAddFolder?: () => void;
  injectedDraft?: { id: number; text: string } | null;
}

interface DraftImageItem {
  localId: string;
  name: string;
  previewUrl: string;
  status: "uploading" | "uploaded" | "error";
  uploaded?: BotMessageImage;
  error?: string;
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
  contextUsage,
  supportsCompact = false,
  isDisabled = false,
  isStreaming,
  isStopping = false,
  projects,
  selectedProjectIds,
  teammates = [],
  onSend,
  onUploadImage,
  onResetContext,
  onCompactContext,
  onInterrupt,
  onToggleProject,
  onClearProjects,
  onOpenAddFolder,
  injectedDraft = null,
}: NativeComposerProps) {
  const botScopeKey = botId ?? botName;
  const injectKey = injectedDraft ? `${botScopeKey}::${injectedDraft.id}` : "";
  const [draftState, setDraftState] = useState<{
    injectKey: string;
    value: string;
  }>({ injectKey: "", value: "" });
  const draft =
    draftState.injectKey === injectKey
      ? draftState.value
      : injectedDraft
        ? injectedDraft.text
        : draftState.value;
  function setDraft(next: string) {
    setDraftState({ injectKey, value: next });
  }
  const [cursorPos, setCursorPos] = useState(0);
  const [menuIdx, setMenuIdx] = useState(0);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);

  const policyScopeKey = `${botScopeKey}::${superiorName ?? ""}`;
  const [policyState, setPolicyState] = useState<{
    scopeKey: string;
    policy: DirectChatPolicy;
  }>({ scopeKey: policyScopeKey, policy: "report_first" });
  const [imageDraftState, setImageDraftState] = useState<{
    scopeKey: string;
    items: DraftImageItem[];
  }>({ scopeKey: botScopeKey, items: [] });
  const [uploadErrorState, setUploadErrorState] = useState<{
    scopeKey: string;
    message: string | null;
  }>({ scopeKey: botScopeKey, message: null });

  // `/new` context reset & handoff popover state (scoped by botScopeKey so bot switch resets cleanly)
  const [handoffPopoverState, setHandoffPopoverState] = useState<{
    scopeKey: string;
    open: boolean;
  }>({ scopeKey: botScopeKey, open: false });
  const [handoffNoteState, setHandoffNoteState] = useState<{
    scopeKey: string;
    value: string;
  }>({ scopeKey: botScopeKey, value: "" });
  const [handoffErrorState, setHandoffErrorState] = useState<{
    scopeKey: string;
    message: string | null;
  }>({ scopeKey: botScopeKey, message: null });
  const [handoffBusyMode, setHandoffBusyMode] = useState<
    "handoff" | "clean" | "compact" | null
  >(null);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const handoffAnchorRef = useRef<HTMLDivElement>(null);
  const dragDepthRef = useRef(0);
  const activeScopeKeyRef = useRef(botScopeKey);
  const scopeUrlsRef = useRef<Map<string, Set<string>>>(new Map());

  const directPolicy: DirectChatPolicy =
    policyState.scopeKey === policyScopeKey ? policyState.policy : "report_first";
  const draftImages = useMemo(
    () => (imageDraftState.scopeKey === botScopeKey ? imageDraftState.items : []),
    [imageDraftState, botScopeKey],
  );
  const uploadError =
    uploadErrorState.scopeKey === botScopeKey ? uploadErrorState.message : null;
  const isHandoffOpen =
    handoffPopoverState.scopeKey === botScopeKey && handoffPopoverState.open;
  const handoffNote =
    handoffNoteState.scopeKey === botScopeKey ? handoffNoteState.value : "";
  const handoffError =
    handoffErrorState.scopeKey === botScopeKey ? handoffErrorState.message : null;
  const contextBadge = useMemo(
    () => formatContextUsageBadge(contextUsage, { supportsCompact }),
    [contextUsage, supportsCompact],
  );

  async function handleRunContextReset(mode: BotHandoffMode) {
    if (!onResetContext || handoffBusyMode || isDisabled || isStreaming) return;
    const scopeAtStart = botScopeKey;
    setHandoffBusyMode(mode);
    setHandoffErrorState({ scopeKey: scopeAtStart, message: null });
    try {
      await onResetContext({
        mode,
        ...(mode === "handoff" && handoffNote.trim() ? { note: handoffNote.trim() } : {}),
      });
      if (activeScopeKeyRef.current === scopeAtStart) {
        setHandoffNoteState({ scopeKey: scopeAtStart, value: "" });
        setHandoffPopoverState({ scopeKey: scopeAtStart, open: false });
      }
    } catch (err) {
      if (activeScopeKeyRef.current === scopeAtStart) {
        const msg = err instanceof Error && err.message ? err.message : "重置上下文失败";
        setHandoffErrorState({ scopeKey: scopeAtStart, message: msg });
      }
    } finally {
      setHandoffBusyMode(null);
    }
  }

  async function handleRunContextCompact() {
    if (!onCompactContext || !supportsCompact || handoffBusyMode || isDisabled || isStreaming) {
      return;
    }
    const scopeAtStart = botScopeKey;
    setHandoffBusyMode("compact");
    setHandoffErrorState({ scopeKey: scopeAtStart, message: null });
    try {
      const res = await onCompactContext(
        handoffNote.trim() ? { instructions: handoffNote.trim() } : undefined,
      );
      if (activeScopeKeyRef.current !== scopeAtStart) return;
      if (res && res.compacted === false) {
        setHandoffErrorState({
          scopeKey: scopeAtStart,
          message: res.reply || "当前框架暂不支持压缩，请使用上方「生成交接文档并开新」",
        });
        return;
      }
      setHandoffNoteState({ scopeKey: scopeAtStart, value: "" });
      setHandoffPopoverState({ scopeKey: scopeAtStart, open: false });
    } catch (err) {
      if (activeScopeKeyRef.current === scopeAtStart) {
        const msg = err instanceof Error && err.message ? err.message : "压缩上下文失败";
        setHandoffErrorState({ scopeKey: scopeAtStart, message: msg });
      }
    } finally {
      setHandoffBusyMode(null);
    }
  }

  const selectedSet = useMemo(() => new Set(selectedProjectIds), [selectedProjectIds]);
  const hasDraft = draft.trim().length > 0;
  const uploadedImages = useMemo(
    () =>
      draftImages
        .filter((item): item is DraftImageItem & { uploaded: BotMessageImage } =>
          item.status === "uploaded" && Boolean(item.uploaded),
        )
        .map((item) => item.uploaded),
    [draftImages],
  );
  const hasUploadingImages = useMemo(
    () => draftImages.some((item) => item.status === "uploading"),
    [draftImages],
  );
  const activeImageSlots = useMemo(
    () => draftImages.filter((item) => item.status !== "error").length,
    [draftImages],
  );
  const canUploadImage = Boolean((onUploadImage || botId) && !isDisabled);
  const canSend = (hasDraft || uploadedImages.length > 0) && !hasUploadingImages && !isDisabled;

  // Keep activeScopeKeyRef fresh and revoke object URLs when switching bots or unmounting
  useEffect(() => {
    activeScopeKeyRef.current = botScopeKey;
    const urlsMap = scopeUrlsRef.current;
    return () => {
      const urls = urlsMap.get(botScopeKey);
      if (urls) {
        urls.forEach((u) => URL.revokeObjectURL(u));
        urlsMap.delete(botScopeKey);
      }
    };
  }, [botScopeKey]);

  function trackPreviewUrl(scopeKey: string, previewUrl: string) {
    let set = scopeUrlsRef.current.get(scopeKey);
    if (!set) {
      set = new Set<string>();
      scopeUrlsRef.current.set(scopeKey, set);
    }
    set.add(previewUrl);
  }

  function revokePreviewUrl(scopeKey: string, previewUrl: string) {
    URL.revokeObjectURL(previewUrl);
    scopeUrlsRef.current.get(scopeKey)?.delete(previewUrl);
  }

  function removeDraftImage(localId: string) {
    setImageDraftState((prev) => {
      if (prev.scopeKey !== botScopeKey) return prev;
      const target = prev.items.find((item) => item.localId === localId);
      if (target) revokePreviewUrl(botScopeKey, target.previewUrl);
      return {
        scopeKey: botScopeKey,
        items: prev.items.filter((item) => item.localId !== localId),
      };
    });
  }

  async function addImageFiles(files: File[]) {
    if (!canUploadImage || files.length === 0) return;
    const uploader =
      onUploadImage ?? (botId ? (f: File) => uploadBotImage(botId, f) : null);
    if (!uploader) return;

    const scopeAtStart = botScopeKey;
    let slotCount = activeImageSlots;
    const accepted: Array<{ file: File; item: DraftImageItem }> = [];
    let firstError: string | null = null;

    for (const file of files) {
      const check = validateChatImageFile(file, slotCount);
      if (!check.ok) {
        if (!firstError) firstError = check.error;
        continue;
      }
      slotCount += 1;
      const previewUrl = URL.createObjectURL(file);
      trackPreviewUrl(scopeAtStart, previewUrl);
      const localId = `img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      accepted.push({
        file,
        item: {
          localId,
          name: file.name || "图片",
          previewUrl,
          status: "uploading",
        },
      });
    }

    setUploadErrorState({ scopeKey: scopeAtStart, message: firstError });
    if (accepted.length === 0) return;

    setImageDraftState((prev) => ({
      scopeKey: scopeAtStart,
      items: [
        ...(prev.scopeKey === scopeAtStart ? prev.items : []),
        ...accepted.map((entry) => entry.item),
      ],
    }));

    await Promise.all(
      accepted.map(async ({ file, item }) => {
        try {
          const uploaded = await uploader(file);
          if (activeScopeKeyRef.current !== scopeAtStart) return;
          setImageDraftState((prev) => {
            if (prev.scopeKey !== scopeAtStart) return prev;
            if (!prev.items.some((cur) => cur.localId === item.localId)) return prev;
            return {
              scopeKey: scopeAtStart,
              items: prev.items.map((cur) =>
                cur.localId === item.localId
                  ? { ...cur, status: "uploaded", uploaded, error: undefined }
                  : cur,
              ),
            };
          });
        } catch (err) {
          if (activeScopeKeyRef.current !== scopeAtStart) return;
          const msg = err instanceof Error && err.message ? err.message : "图片上传失败";
          setImageDraftState((prev) => {
            if (prev.scopeKey !== scopeAtStart) return prev;
            return {
              scopeKey: scopeAtStart,
              items: prev.items.map((cur) =>
                cur.localId === item.localId
                  ? { ...cur, status: "error", error: msg }
                  : cur,
              ),
            };
          });
          setUploadErrorState({ scopeKey: scopeAtStart, message: msg });
        }
      }),
    );
  }

  function handleFileInputChange(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (files.length > 0) {
      void addImageFiles(files);
    }
  }

  function handlePaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    if (!canUploadImage) return;
    const files: File[] = [];
    const items = e.clipboardData?.items;
    if (items && items.length > 0) {
      for (const item of Array.from(items)) {
        if (item.kind === "file" && item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
    } else if (e.clipboardData?.files) {
      for (const file of Array.from(e.clipboardData.files)) {
        if (file.type.startsWith("image/")) files.push(file);
      }
    }
    if (files.length === 0) return;
    if (!e.clipboardData?.getData("text/plain")) {
      e.preventDefault();
    }
    void addImageFiles(files);
  }

  function hasDraggedFiles(e: DragEvent<HTMLDivElement>): boolean {
    const types = e.dataTransfer?.types;
    return Boolean(types && Array.from(types).includes("Files"));
  }

  function handleDragEnter(e: DragEvent<HTMLDivElement>) {
    if (!canUploadImage || !hasDraggedFiles(e)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDraggingFiles(true);
  }

  function handleDragOver(e: DragEvent<HTMLDivElement>) {
    if (!canUploadImage || !hasDraggedFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  }

  function handleDragLeave(e: DragEvent<HTMLDivElement>) {
    if (!hasDraggedFiles(e)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDraggingFiles(false);
    }
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    if (!canUploadImage) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsDraggingFiles(false);
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length > 0) {
      void addImageFiles(files);
    }
  }

  // Focus textarea when a follow-up draft is injected (e.g. from RemoteChangesModal)
  useEffect(() => {
    if (!injectedDraft) return;
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    const len = el.value.length;
    el.setSelectionRange(len, len);
  }, [injectedDraft]);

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
    if (!canSend) return;
    const readyImages = uploadedImages.length > 0 ? uploadedImages : undefined;
    onSend(trimmed, mode, superiorName ? directPolicy : undefined, readyImages);
    setDraft("");
    setCursorPos(0);
    setMenuIdx(0);
    if (draftImages.length > 0) {
      for (const item of draftImages) {
        revokePreviewUrl(botScopeKey, item.previewUrl);
      }
      setImageDraftState({ scopeKey: botScopeKey, items: [] });
    }
    if (uploadError) {
      setUploadErrorState({ scopeKey: botScopeKey, message: null });
    }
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
        e.stopPropagation();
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
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={`rounded-[18px] border-2 px-3.5 pt-3 pb-2.5 transition-[border-color,background-color,box-shadow] ${
          isDraggingFiles
            ? "border-dashed border-[#0071E3] bg-[#EEF5FE]/40"
            : isDisabled
              ? "border-transparent bg-[#F5F5F7] opacity-60"
              : "border-transparent bg-[#F5F5F7] focus-within:ring-2 focus-within:ring-[#0071E3]"
        }`}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          multiple
          className="hidden"
          onChange={handleFileInputChange}
        />

        {/* Uploaded / uploading image thumbnail strip (56×56 rounded-10px, max 4) */}
        {(draftImages.length > 0 || uploadError) && (
          <div className="mb-2.5 flex flex-col gap-1.5">
            {draftImages.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                {draftImages.map((item) => (
                  <div
                    key={item.localId}
                    title={item.error ? `${item.name}：${item.error}` : item.name}
                    className={`group/thumb relative size-14 shrink-0 overflow-hidden rounded-[10px] border bg-white ${
                      item.status === "error"
                        ? "border-[#D70015]"
                        : "border-[#E8E8ED]"
                    }`}
                  >
                    <img
                      src={item.previewUrl}
                      alt={item.name}
                      className={`size-full object-cover ${
                        item.status === "uploading" ? "opacity-55" : ""
                      }`}
                    />
                    {item.status === "uploading" && (
                      <div className="absolute inset-0 flex items-center justify-center bg-white/55">
                        <Loader2 className="size-4 animate-spin text-[#0071E3]" />
                      </div>
                    )}
                    {item.status === "error" && (
                      <div className="absolute inset-0 flex items-center justify-center bg-[#FFF0F1]/80">
                        <AlertCircle className="size-4 text-[#D70015]" />
                      </div>
                    )}
                    <button
                      type="button"
                      aria-label={`移除图片 ${item.name}`}
                      title="移除图片"
                      onClick={() => removeDraftImage(item.localId)}
                      className="absolute top-1 right-1 grid size-4 place-items-center rounded-full bg-[#1D1D1F]/75 text-white transition-colors hover:bg-[#1D1D1F]"
                    >
                      <X className="size-2.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
            {uploadError && (
              <div className="flex items-center justify-between gap-2 text-[11.5px] text-[#D70015]">
                <span className="truncate">{uploadError}</span>
                <button
                  type="button"
                  onClick={() => setUploadErrorState({ scopeKey: botScopeKey, message: null })}
                  className="shrink-0 text-[#86868B] hover:text-[#1D1D1F]"
                  aria-label="关闭错误提示"
                >
                  <X className="size-3" />
                </button>
              </div>
            )}
          </div>
        )}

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
          onPaste={handlePaste}
          onClick={(e) => setCursorPos(e.currentTarget.selectionStart ?? 0)}
          onKeyUp={(e) => setCursorPos(e.currentTarget.selectionStart ?? 0)}
          onKeyDown={handleKeyDown}
          placeholder={
            isStreaming
              ? `给 ${botName} 发送后续消息（Enter 排队 · ⌘Enter 立即插队 · 支持粘贴/拖拽图片）…`
              : `向 ${botName} 提问或派发任务，输入 @ 引用目录/成员，/ 查看命令，或粘贴/拖拽图片…`
          }
          className="block max-h-[200px] w-full resize-none bg-transparent text-[14.5px] leading-[1.55] text-[#1D1D1F] placeholder:text-[#86868B] focus:outline-none"
        />

        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          {/* Left: image upload trigger + focused directory pills */}
          <div className="flex min-w-0 flex-wrap items-center gap-1">
            <button
              type="button"
              disabled={!canUploadImage || activeImageSlots >= MAX_IMAGES_PER_MESSAGE}
              aria-label="添加图片"
              title={
                activeImageSlots >= MAX_IMAGES_PER_MESSAGE
                  ? `单条消息最多附带 ${MAX_IMAGES_PER_MESSAGE} 张图片`
                  : "添加图片（支持粘贴或拖拽，最多 4 张，单张 ≤ 8MB）"
              }
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex size-6 shrink-0 items-center justify-center rounded-full text-[#6E6E73] transition-colors hover:bg-black/[.06] hover:text-[#1D1D1F] disabled:opacity-40"
            >
              <ImagePlus className="size-3.5" />
            </button>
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

          {/* Right: quiet superior indicator (click to toggle direct_execute) + model pill + Send / Queue / Steer / Stop */}
          <div className="flex shrink-0 items-center gap-1.5">
            {superiorName && (
              <button
                type="button"
                disabled={isDisabled}
                aria-pressed={directPolicy === "direct_execute"}
                title={
                  directPolicy === "direct_execute"
                    ? `本轮「特批直做」：直接改代码并验证，完成后自动静默报备「${superiorName}」（发送一次后自动回弹）`
                    : `上级：${superiorName}（拍板方案将自动同步给上级统筹；点击可临时切为本轮「特批直做」）`
                }
                onClick={() =>
                  setPolicyState({
                    scopeKey: policyScopeKey,
                    policy:
                      directPolicy === "report_first" ? "direct_execute" : "report_first",
                  })
                }
                className={`inline-flex h-6 items-center gap-1 rounded-full px-2 text-[11px] transition-colors disabled:opacity-50 ${
                  directPolicy === "direct_execute"
                    ? "bg-[#FFF4E5] font-medium text-[#B64400] hover:bg-[#FFEAD0]"
                    : "text-[#86868B] hover:bg-black/[.05] hover:text-[#1D1D1F]"
                }`}
              >
                {directPolicy === "direct_execute" ? (
                  <>
                    <Zap className="size-3 shrink-0" />
                    <span>特批直做</span>
                  </>
                ) : (
                  <>
                    <ArrowUpRight className="size-3 shrink-0 opacity-75" />
                    <span className="max-w-[130px] truncate">上级 · {superiorName}</span>
                  </>
                )}
              </button>
            )}

            {modelLabel && (
              <span className="hidden max-w-[150px] truncate rounded-full px-2 py-0.5 text-[11px] text-[#86868B] sm:inline">
                {modelLabel}
              </span>
            )}

            {onResetContext ? (
              <Popover
                open={isHandoffOpen}
                onOpenChange={(nextOpen) => {
                  if (handoffBusyMode) return;
                  if (nextOpen) {
                    setHandoffErrorState({ scopeKey: botScopeKey, message: null });
                  }
                  setHandoffPopoverState({ scopeKey: botScopeKey, open: nextOpen });
                }}
              >
                <PopoverAnchor asChild>
                  <div ref={handoffAnchorRef} className="flex items-center gap-1.5">
                    {contextBadge && (
                      <button
                        type="button"
                        disabled={isDisabled || isStreaming}
                        aria-expanded={isHandoffOpen}
                        aria-haspopup="dialog"
                        aria-label={contextBadge.tooltip}
                        title={contextBadge.tooltip}
                        onClick={() => {
                          if (handoffBusyMode) return;
                          setHandoffErrorState({ scopeKey: botScopeKey, message: null });
                          setHandoffPopoverState({
                            scopeKey: botScopeKey,
                            open: !isHandoffOpen,
                          });
                        }}
                        className={`inline-flex h-6 shrink-0 cursor-pointer items-center rounded-full px-2 tabular-nums text-[11px] transition-colors disabled:opacity-50 ${
                          contextBadge.isHigh
                            ? "bg-[#FFF4E5] font-medium text-[#B64400] hover:bg-[#FFEAD0]"
                            : "bg-black/[.04] text-[#6E6E73] hover:bg-black/[.08] hover:text-[#1D1D1F]"
                        }`}
                      >
                        {contextBadge.label}
                      </button>
                    )}

                    <button
                      type="button"
                      disabled={isDisabled || isStreaming}
                      aria-expanded={isHandoffOpen}
                      aria-haspopup="dialog"
                      title="新开上下文或生成规范交接文档 (/new)"
                      onClick={() => {
                        if (handoffBusyMode) return;
                        setHandoffErrorState({ scopeKey: botScopeKey, message: null });
                        setHandoffPopoverState({
                          scopeKey: botScopeKey,
                          open: !isHandoffOpen,
                        });
                      }}
                      className={`inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-full px-2 text-[11px] transition-colors disabled:opacity-40 ${
                        isHandoffOpen
                          ? "bg-white font-medium text-[#1D1D1F] shadow-[var(--sh-card)]"
                          : "text-[#6E6E73] hover:bg-black/[.05] hover:text-[#1D1D1F]"
                      }`}
                    >
                      <RotateCcw className="size-3 shrink-0" />
                      <span>新开上下文</span>
                      <ChevronDown className="size-2.5 shrink-0 opacity-65" />
                    </button>
                  </div>
                </PopoverAnchor>

                <PopoverContent
                  side="top"
                  align="end"
                  sideOffset={8}
                  aria-label="新开上下文与会话交接"
                  onEscapeKeyDown={(e) => {
                    if (handoffBusyMode) e.preventDefault();
                  }}
                  onPointerDownOutside={(e) => {
                    if (
                      handoffBusyMode ||
                      handoffAnchorRef.current?.contains(e.target as Node)
                    ) {
                      e.preventDefault();
                    }
                  }}
                  onInteractOutside={(e) => {
                    if (handoffBusyMode) e.preventDefault();
                  }}
                  className="w-[320px] max-w-[calc(100vw-3rem)] text-left tracking-normal"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[#1D1D1F]">
                      <FileText className="size-3.5 text-[#0071E3]" />
                      <span>新开上下文</span>
                    </div>
                    <PopoverClose
                      disabled={Boolean(handoffBusyMode)}
                      aria-label="关闭浮层"
                      className="cursor-pointer p-0.5 text-[#86868B] transition-colors hover:text-[#1D1D1F] disabled:opacity-40"
                    >
                      <X className="size-3.5" />
                    </PopoverClose>
                  </div>

                  {contextBadge?.isHigh && (
                    <Alert variant="warning" className="mt-2 px-2.5 py-1.5 text-[11.5px]">
                      <AlertDescription className="text-[11.5px]">
                        当前上下文已达{" "}
                        <span className="tabular-nums font-medium">{contextBadge.label}</span>
                        ，建议生成交接文档并新开上下文
                        {supportsCompact && onCompactContext ? "，或执行 /compact 压缩" : ""}。
                      </AlertDescription>
                    </Alert>
                  )}

                  <p className="mt-1.5 text-[11.5px] leading-relaxed text-[#6E6E73]">
                    生成规范交接文档并开启全新上下文，保留左侧聊天记录与长期记忆。
                  </p>

                  <input
                    type="text"
                    value={handoffNote}
                    disabled={Boolean(handoffBusyMode)}
                    onChange={(e) =>
                      setHandoffNoteState({ scopeKey: botScopeKey, value: e.target.value })
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        void handleRunContextReset("handoff");
                      }
                    }}
                    placeholder="可选：指定交接重点或下一步方向…"
                    className="mt-2.5 h-8 w-full rounded-[10px] bg-[#F5F5F7] px-2.5 text-[12px] text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:ring-2 focus:ring-[#0071E3] disabled:opacity-60"
                  />

                  {handoffError && (
                    <Alert variant="destructive" className="mt-2 px-2.5 py-1.5 text-[11.5px]">
                      <AlertDescription className="text-[11.5px]">
                        {handoffError}
                      </AlertDescription>
                    </Alert>
                  )}

                  <div className="mt-2.5 flex flex-col gap-1.5">
                    <button
                      type="button"
                      disabled={Boolean(handoffBusyMode)}
                      onClick={() => void handleRunContextReset("handoff")}
                      className="inline-flex h-8 w-full cursor-pointer items-center justify-center gap-1.5 rounded-full bg-[#0071E3] px-3 text-[12px] font-medium text-white transition-colors hover:bg-[#0077ED] disabled:opacity-60"
                    >
                      {handoffBusyMode === "handoff" && (
                        <Loader2 className="size-3.5 animate-spin" />
                      )}
                      <span>
                        {handoffBusyMode === "handoff"
                          ? "正在生成交接文档…"
                          : "生成交接文档并开新"}
                      </span>
                    </button>

                    <button
                      type="button"
                      disabled={Boolean(handoffBusyMode)}
                      onClick={() => void handleRunContextReset("clean")}
                      className="inline-flex h-8 w-full cursor-pointer items-center justify-center gap-1.5 rounded-full bg-[#F5F5F7] px-3 text-[12px] font-medium text-[#1D1D1F] transition-colors hover:bg-[#E8E8ED] disabled:opacity-60"
                    >
                      {handoffBusyMode === "clean" && (
                        <Loader2 className="size-3.5 animate-spin text-[#0071E3]" />
                      )}
                      <span>
                        {handoffBusyMode === "clean"
                          ? "正在重置…"
                          : "纯空白重置（仅留长期记忆）"}
                      </span>
                    </button>

                    {supportsCompact && onCompactContext && (
                      <button
                        type="button"
                        disabled={Boolean(handoffBusyMode)}
                        onClick={() => void handleRunContextCompact()}
                        className="inline-flex h-8 w-full cursor-pointer items-center justify-center gap-1.5 rounded-full border border-[#E8E8ED] bg-white px-3 text-[12px] font-medium text-[#424245] transition-colors hover:bg-[#F5F5F7] disabled:opacity-60"
                      >
                        {handoffBusyMode === "compact" && (
                          <Loader2 className="size-3.5 animate-spin text-[#0071E3]" />
                        )}
                        <span>
                          {handoffBusyMode === "compact"
                            ? "正在压缩上下文…"
                            : "压缩当前上下文 (/compact)"}
                        </span>
                      </button>
                    )}
                  </div>
                </PopoverContent>
              </Popover>
            ) : (
              contextBadge && (
                <span
                  title={contextBadge.tooltip}
                  className={`inline-flex h-6 shrink-0 items-center rounded-full px-2 tabular-nums text-[11px] ${
                    contextBadge.isHigh
                      ? "bg-[#FFF4E5] font-medium text-[#B64400]"
                      : "bg-black/[.04] text-[#6E6E73]"
                  }`}
                >
                  {contextBadge.label}
                </span>
              )
            )}

            {isStreaming && (hasDraft || uploadedImages.length > 0) ? (
              <>
                <button
                  type="button"
                  disabled={!canSend}
                  title={hasUploadingImages ? "图片上传中…" : "停止当前回合，立即发送（⌘Enter）"}
                  onClick={() => submit("steer")}
                  className="inline-flex h-7 items-center gap-1 rounded-full bg-white px-2.5 text-[11.5px] font-medium text-[#0066CC] shadow-[var(--sh-card)] transition-colors hover:bg-[#EEF5FE] disabled:opacity-50"
                >
                  <Zap className="size-3" />
                  <span>插队</span>
                </button>
                <button
                  type="button"
                  disabled={!canSend}
                  title={hasUploadingImages ? "图片上传中…" : "加入待发队列（Enter），本轮结束后自动发送"}
                  onClick={() => submit("queue")}
                  className="inline-flex h-7 items-center gap-1 rounded-full bg-[#0071E3] px-3 text-[11.5px] font-medium text-white transition-colors hover:bg-[#0077ED] disabled:bg-[#D2D2D7]"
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
                disabled={!canSend}
                aria-label="发送消息"
                title={hasUploadingImages ? "图片上传中…" : "发送（Enter）"}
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
