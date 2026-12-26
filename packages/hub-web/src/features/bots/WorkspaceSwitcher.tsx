import { Suspense, lazy, useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronsUpDown,
  FolderGit2,
  Pencil,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { WorkspaceDraft, WorkspaceRecord, WorkspaceSummary } from "./catalog";

const FolderPickerModal = lazy(() =>
  import("./FolderPickerModal").then((m) => ({ default: m.FolderPickerModal })),
);

interface WorkspaceSwitcherProps {
  workspaces: WorkspaceSummary[];
  selectedWorkspaceId: string;
  onSelectWorkspace: (workspaceId: string) => void;
  onOpenCreateWorkspace: () => void;
  onOpenEditWorkspace: (workspace: WorkspaceRecord) => void;
  onDeleteWorkspace: (workspace: WorkspaceRecord) => void;
}

function monogramOf(name: string): string {
  const clean = name.trim();
  if (!clean) return "H";
  return clean.slice(0, 1).toUpperCase();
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
  const otherAttentionCount = workspaces
    .filter((w) => w.workspace.id !== (activeSummary?.workspace.id ?? selectedWorkspaceId))
    .reduce((sum, w) => sum + (w.unreadActionCount ?? w.unreadMailCount ?? 0), 0);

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
    <div ref={containerRef} className="relative pt-3">
      {/* Upward-opening single-project switcher popover */}
      {open && (
        <div
          role="menu"
          aria-label="项目单切列表"
          className="absolute bottom-[calc(100%-4px)] left-0 right-0 z-40 rounded-[18px] border border-[#E8E8ED] bg-white/95 p-1.5 shadow-[var(--sh-popover)] backdrop-blur-xl"
        >
          <div className="px-2.5 py-1.5 text-[11px] font-medium text-[#86868B]">
            单切项目 · 上下文完全隔离
          </div>

          <div className="max-h-64 space-y-0.5 overflow-y-auto py-0.5">
            {workspaces.map((item) => {
              const isSelected = item.workspace.id === activeSummary?.workspace.id;
              const canDelete = workspaces.length > 1 && item.botCount === 0;
              const statParts: string[] = [`${item.botCount} 成员`];
              if ((item.unreadActionCount ?? 0) > 0) {
                statParts.push(`${item.unreadActionCount} 待处理`);
              }
              if ((item.openTodoCount ?? 0) > 0) {
                statParts.push(`${item.openTodoCount} 待办`);
              }
              if ((item.scheduledTimerCount ?? 0) > 0) {
                statParts.push(`${item.scheduledTimerCount} 定时`);
              }

              return (
                <div
                  key={item.workspace.id}
                  className={`group flex items-center gap-1 rounded-xl px-2 py-1.5 transition-colors ${
                    isSelected ? "bg-[#F5F5F7]" : "hover:bg-[#F5F5F7]/70"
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
                        <span className="truncate text-[13px] font-medium text-[#1D1D1F]">
                          {item.workspace.name}
                        </span>
                        {(item.unreadActionCount ?? 0) > 0 && (
                          <span className="num shrink-0 rounded-full bg-[#EEF5FE] px-1.5 py-0.5 text-[10px] font-semibold text-[#0071E3]">
                            {item.unreadActionCount}
                          </span>
                        )}
                      </div>
                      <div className="num truncate text-[11px] text-[#86868B]">
                        {statParts.join(" · ")}
                      </div>
                    </div>
                    {isSelected && <Check className="size-3.5 shrink-0 text-[#0071E3]" />}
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
                    className="shrink-0 rounded-lg p-1 text-[#86868B] opacity-0 transition-opacity hover:bg-white hover:text-[#1D1D1F] focus:opacity-100 group-hover:opacity-100"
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
                      className="shrink-0 rounded-lg p-1 text-[#D70015]/80 opacity-0 transition-opacity hover:bg-[#FFF0F1] hover:text-[#D70015] focus:opacity-100 group-hover:opacity-100"
                    >
                      <Trash2 className="size-3" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          <div className="mt-1 border-t border-[#E8E8ED] pt-1">
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onOpenCreateWorkspace();
              }}
              className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-[#0066CC] transition-colors hover:bg-[#F5F5F7]"
            >
              <Plus className="size-3.5" />
              <span>新建隔离项目</span>
            </button>
          </div>
        </div>
      )}

      {/* Fixed Bottom-Left 48px Single-Project Switcher Card */}
      <button
        type="button"
        aria-label="切换当前隔离项目"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="flex h-12 w-full items-center justify-between gap-2.5 rounded-[14px] bg-white px-3 text-left shadow-[var(--sh-card)] transition-shadow hover:shadow-[var(--sh-card-h)]"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="grid size-7 shrink-0 place-items-center rounded-[8px] bg-[#1D1D1F] text-xs font-semibold text-white">
            {monogramOf(activeName)}
          </span>
          <div className="min-w-0">
            <div className="truncate text-[13px] font-semibold leading-tight text-[#1D1D1F]">
              {activeName}
            </div>
            <div className="mt-0.5 truncate text-[11px] leading-tight text-[#86868B]">
              单项目上下文隔离
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {otherAttentionCount > 0 && (
            <span
              title={`其他项目有 ${otherAttentionCount} 项待处理`}
              className="num inline-flex items-center rounded-full bg-[#EEF5FE] px-1.5 py-0.5 text-[10px] font-semibold text-[#0071E3]"
            >
              {otherAttentionCount}
            </span>
          )}
          <ChevronsUpDown className="size-3.5 text-[#86868B]" />
        </div>
      </button>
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
      setError("请输入项目名称（例如 hub-bot 或 my-service）");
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
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-4 backdrop-blur-sm"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="w-full max-w-[440px] rounded-[22px] bg-white p-6 text-[#1D1D1F] shadow-[var(--sh-modal)]"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[#1D1D1F]">
              {initialWorkspace ? "编辑隔离项目" : "新建隔离项目"}
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-[#6E6E73]">
              每个项目拥有独立的三层团队、会话记忆、信箱与规划表，跨项目零上下文污染。
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭项目弹窗"
            onClick={onClose}
            className="p-1 text-[#86868B] transition-colors hover:text-[#1D1D1F]"
          >
            <X className="size-4" />
          </button>
        </div>

        <div className="mt-5 space-y-3.5">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-[#424245]">
              项目名称
            </label>
            <Input
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：hub-bot、mobile-app"
            />
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-[#424245]">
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
            <label className="mb-1.5 block text-xs font-medium text-[#424245]">
              项目备注（可选）
            </label>
            <Input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="简短说明项目职责范围"
            />
          </div>

          {error && <div className="text-xs text-[#D70015]">{error}</div>}
        </div>

        <div className="mt-6 flex items-center justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            取消
          </Button>
          <Button
            type="submit"
            size="sm"
            disabled={busy}
            className="rounded-full bg-[#0071E3] px-4 text-white hover:bg-[#0077ED]"
          >
            {busy ? "保存中…" : initialWorkspace ? "保存修改" : "创建并切换至此项目"}
          </Button>
        </div>
      </form>

      {folderPickerOpen && (
        <Suspense fallback={null}>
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
        </Suspense>
      )}
    </div>
  );
}
