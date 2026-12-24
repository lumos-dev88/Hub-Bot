import { useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  FolderGit2,
  Layers,
  Mail,
  Pencil,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { FolderPickerModal } from "./FolderPickerModal";
import type { WorkspaceDraft, WorkspaceRecord, WorkspaceSummary } from "./catalog";

interface WorkspaceSwitcherProps {
  workspaces: WorkspaceSummary[];
  selectedWorkspaceId: string;
  onSelectWorkspace: (workspaceId: string) => void;
  onOpenCreateWorkspace: () => void;
  onOpenEditWorkspace: (workspace: WorkspaceRecord) => void;
  onDeleteWorkspace: (workspace: WorkspaceRecord) => void;
}

export function WorkspaceSwitcher({
  workspaces,
  selectedWorkspaceId,
  onSelectWorkspace,
  onOpenCreateWorkspace,
  onOpenEditWorkspace,
  onDeleteWorkspace,
}: WorkspaceSwitcherProps) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const activeSummary =
    workspaces.find((w) => w.workspace.id === selectedWorkspaceId) ?? workspaces[0];
  const activeName = activeSummary?.workspace.name ?? "默认项目";
  const otherUnreadMails = workspaces
    .filter((w) => w.workspace.id !== (activeSummary?.workspace.id ?? selectedWorkspaceId))
    .reduce((sum, w) => sum + (w.unreadMailCount ?? 0), 0);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div ref={containerRef} className="relative px-3 pt-3 pb-1">
      <button
        type="button"
        aria-label="切换当前隔离项目"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="flex h-9 w-full items-center justify-between gap-2 rounded-xl border border-white/[.08] bg-white/[.05] px-3 text-left transition-colors hover:bg-white/[.09]"
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className="grid size-5 shrink-0 place-items-center rounded-md bg-sky-500/15 text-sky-300">
            <Layers className="size-3.5" />
          </span>
          <span className="truncate text-[13px] font-semibold text-[var(--text-0)]">
            {activeName}
          </span>
          {activeSummary && (
            <span className="shrink-0 font-mono text-[10px] text-[var(--text-4)]">
              {activeSummary.botCount}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {otherUnreadMails > 0 && (
            <span
              title={`其他后台项目有 ${otherUnreadMails} 封未读协同邮件`}
              className="inline-flex items-center gap-0.5 rounded-full bg-sky-500/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-sky-300"
            >
              <Mail className="size-2.5" />
              {otherUnreadMails}
            </span>
          )}
          <ChevronDown
            className={`size-3.5 text-[var(--text-3)] transition-transform ${
              open ? "rotate-180" : ""
            }`}
          />
        </div>
      </button>

      {open && (
        <div
          role="menu"
          aria-label="项目单切列表"
          className="absolute left-3 right-3 top-[48px] z-40 rounded-2xl border border-white/[.10] bg-[#16171f]/95 p-1.5 shadow-2xl backdrop-blur-xl"
        >
          <div className="px-2.5 py-1 font-mono text-[10px] font-semibold tracking-wider text-[var(--text-4)]">
            顶层项目单切 · 上下文完全隔离
          </div>

          <div className="max-h-64 space-y-0.5 overflow-y-auto py-0.5">
            {workspaces.map((item) => {
              const isSelected = item.workspace.id === activeSummary?.workspace.id;
              const canDelete = workspaces.length > 1 && item.botCount === 0;
              return (
                <div
                  key={item.workspace.id}
                  className={`group flex items-center gap-1 rounded-xl px-2 py-1.5 transition-colors ${
                    isSelected ? "bg-white/[.09]" : "hover:bg-white/[.05]"
                  }`}
                >
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      onSelectWorkspace(item.workspace.id);
                      setOpen(false);
                    }}
                    className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-xs font-medium text-[var(--text-0)]">
                          {item.workspace.name}
                        </span>
                        {item.unreadMailCount > 0 && (
                          <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-sky-500/20 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-sky-300">
                            <Mail className="size-2.5" />
                            {item.unreadMailCount}
                          </span>
                        )}
                      </div>
                      <div className="truncate font-mono text-[10px] text-[var(--text-4)]">
                        {item.botCount} 个 Agent
                        {item.workspace.rootDir ? ` · ${item.workspace.rootDir}` : ""}
                      </div>
                    </div>
                    {isSelected && <Check className="size-3.5 shrink-0 text-sky-400" />}
                  </button>

                  <button
                    type="button"
                    aria-label={`编辑项目 ${item.workspace.name}`}
                    title="重命名或设置项目默认目录"
                    onClick={(e) => {
                      e.stopPropagation();
                      setOpen(false);
                      onOpenEditWorkspace(item.workspace);
                    }}
                    className="shrink-0 rounded-lg p-1 text-[var(--text-3)] opacity-0 transition-opacity hover:bg-white/[.09] hover:text-[var(--text-0)] focus:opacity-100 group-hover:opacity-100"
                  >
                    <Pencil className="size-3" />
                  </button>

                  {canDelete && (
                    <button
                      type="button"
                      aria-label={`删除空项目 ${item.workspace.name}`}
                      title="删除该空项目"
                      onClick={(e) => {
                        e.stopPropagation();
                        setOpen(false);
                        onDeleteWorkspace(item.workspace);
                      }}
                      className="shrink-0 rounded-lg p-1 text-red-400/80 opacity-0 transition-opacity hover:bg-red-500/15 hover:text-red-300 focus:opacity-100 group-hover:opacity-100"
                    >
                      <Trash2 className="size-3" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          <div className="mt-1 border-t border-white/[.07] pt-1">
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onOpenCreateWorkspace();
              }}
              className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-sky-300 transition-colors hover:bg-white/[.06]"
            >
              <Plus className="size-3.5" />
              <span>新建隔离项目</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

interface WorkspaceModalProps {
  open: boolean;
  initialWorkspace?: WorkspaceRecord | null;
  onClose: () => void;
  onSave: (draft: WorkspaceDraft, editingId?: string) => Promise<void> | void;
}

export function WorkspaceModal(props: WorkspaceModalProps) {
  if (!props.open) return null;
  const key = props.initialWorkspace?.id ?? "new-workspace";
  return <WorkspaceModalBody key={key} {...props} />;
}

function WorkspaceModalBody({
  initialWorkspace,
  onClose,
  onSave,
}: WorkspaceModalProps) {
  const [name, setName] = useState(initialWorkspace?.name ?? "");
  const [description, setDescription] = useState(initialWorkspace?.description ?? "");
  const [rootDir, setRootDir] = useState(initialWorkspace?.rootDir ?? "");
  const [folderPickerOpen, setFolderPickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !folderPickerOpen) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, folderPickerOpen]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("请输入项目名称（例如 ops-server 或 hub-bot）");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await onSave(
        {
          name: trimmedName,
          description: description.trim(),
          rootDir: rootDir.trim() || undefined,
        },
        initialWorkspace?.id,
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={initialWorkspace ? "编辑隔离项目" : "新建隔离项目"}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="w-full max-w-[440px] rounded-[22px] border border-white/[.10] bg-[#14151c] p-6 shadow-2xl"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[var(--text-0)]">
              {initialWorkspace ? "编辑隔离项目" : "新建隔离项目"}
            </h2>
            <p className="mt-1 text-xs text-[var(--text-3)]">
              每个项目拥有独立的三层团队、会话记忆、信箱与任务看板，跨项目零上下文污染。
            </p>
          </div>
          {/* Pure linear close button without background circle (suzhe-ui rule) */}
          <button
            type="button"
            aria-label="关闭项目弹窗"
            onClick={onClose}
            className="p-1 text-[var(--text-3)] transition-colors hover:text-[var(--text-0)]"
          >
            <X className="size-4" />
          </button>
        </div>

        <div className="mt-4 space-y-3.5">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-[var(--text-2)]">
              项目名称
            </label>
            <Input
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：ops-server、hub-bot"
            />
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-[var(--text-2)]">
              默认工作根目录（可选，新建 Agent 时自动带入）
            </label>
            <div className="flex items-center gap-2">
              <Input
                value={rootDir}
                onChange={(e) => setRootDir(e.target.value)}
                placeholder="~/代码/my-project"
                className="font-mono text-xs"
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setFolderPickerOpen(true)}
                className="shrink-0 gap-1"
              >
                <FolderGit2 className="size-3.5" />
                浏览
              </Button>
            </div>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-[var(--text-2)]">
              项目备注（可选）
            </label>
            <Input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="简短说明项目职责范围"
            />
          </div>

          {error && <div className="text-xs text-red-400">{error}</div>}
        </div>

        <div className="mt-6 flex items-center justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            取消
          </Button>
          <Button
            type="submit"
            size="sm"
            disabled={busy}
            className="rounded-full bg-[#0071e3] px-4 text-white hover:bg-[#0077ed]"
          >
            {busy ? "保存中…" : initialWorkspace ? "保存修改" : "创建并切换至此项目"}
          </Button>
        </div>
      </form>

      <FolderPickerModal
        open={folderPickerOpen}
        initialPath={rootDir || "~/代码"}
        onClose={() => setFolderPickerOpen(false)}
        onConfirm={(proj) => {
          setRootDir(proj.workingDir);
          if (!name.trim() && proj.name) {
            setName(proj.name);
          }
          setFolderPickerOpen(false);
        }}
      />
    </div>
  );
}
