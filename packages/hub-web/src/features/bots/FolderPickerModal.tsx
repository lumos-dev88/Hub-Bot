import { useEffect, useState } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { ArrowUp, Check, Folder, FolderGit2, Home, Loader2, X } from "lucide-react";
import { apiBrowseDirs, type BrowseDirEntry } from "./api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

interface FolderPickerModalProps {
  open: boolean;
  initialPath?: string;
  onClose: () => void;
  onConfirm: (project: { name: string; workingDir: string; activate: boolean }) => Promise<void> | void;
}

const QUICK_ROOTS = [
  { label: "主目录 (~)", path: "~" },
  { label: "~/代码", path: "~/代码" },
  { label: "~/Documents", path: "~/Documents" },
];

function basenameOf(p: string): string {
  const cleaned = p.replace(/\/+$/, "");
  const parts = cleaned.split("/");
  return parts[parts.length - 1] || cleaned || "新项目";
}

export function FolderPickerModal(props: FolderPickerModalProps) {
  if (!props.open) return null;
  return <FolderPickerModalBody {...props} />;
}

function FolderPickerModalBody({ initialPath, onClose, onConfirm }: FolderPickerModalProps) {
  const [currentPath, setCurrentPath] = useState(initialPath || "~/代码");
  const [parentPath, setParentPath] = useState<string | null>(null);
  const [dirs, setDirs] = useState<BrowseDirEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [projectName, setProjectName] = useState("");
  const [nameEdited, setNameEdited] = useState(false);

  async function loadDir(target?: string) {
    setLoading(true);
    setError("");
    try {
      const res = await apiBrowseDirs(target);
      setCurrentPath(res.currentPath);
      setParentPath(res.parentPath);
      setDirs(res.dirs);
      if (!nameEdited) {
        setProjectName(basenameOf(res.currentPath));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    let active = true;
    void apiBrowseDirs(initialPath || "~/代码")
      .then((res) => {
        if (!active) return;
        setCurrentPath(res.currentPath);
        setParentPath(res.parentPath);
        setDirs(res.dirs);
        setProjectName(basenameOf(res.currentPath));
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [initialPath]);

  async function handleConfirm(activate: boolean) {
    if (!currentPath.trim()) {
      setError("请先选择一个项目目录");
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      await onConfirm({
        name: projectName.trim() || basenameOf(currentPath),
        workingDir: currentPath.trim(),
        activate,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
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
        <DialogPrimitive.Content className="fixed left-1/2 top-1/2 z-50 flex max-h-[82vh] w-[min(512px,94vw)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-[22px] bg-white text-[#1D1D1F] shadow-[var(--sh-modal)] outline-none">
          <div className="flex items-center justify-between border-b border-[#E8E8ED] px-6 py-4">
            <div>
              <DialogPrimitive.Title className="text-sm font-semibold tracking-normal">
                添加项目目录
              </DialogPrimitive.Title>
              <DialogPrimitive.Description className="mt-0.5 text-xs text-[#6E6E73]">
                点击文件夹浏览选择，无需手写路径
              </DialogPrimitive.Description>
            </div>
            <DialogPrimitive.Close
              aria-label="关闭"
              className="p-1 text-[#86868B] transition-colors hover:text-[#1D1D1F]"
            >
              <X className="size-4" />
            </DialogPrimitive.Close>
          </div>

          <div className="flex flex-wrap items-center gap-2 border-b border-border bg-muted/20 px-6 py-2">
          {QUICK_ROOTS.map((r) => (
            <button
              key={r.path}
              type="button"
              onClick={() => void loadDir(r.path)}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-background/60 px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <Home className="size-3" />
              {r.label}
            </button>
          ))}
          {parentPath && (
            <button
              type="button"
              onClick={() => void loadDir(parentPath)}
              className="ml-auto inline-flex items-center gap-1 rounded-md border border-border bg-background/60 px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <ArrowUp className="size-3" />
              上一级
            </button>
          )}
        </div>

        <div className="truncate border-b border-border px-6 py-2 font-mono text-xs text-muted-foreground">
          当前位置：{currentPath}
        </div>

        {error && (
          <div className="mx-6 mt-3 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {error}
          </div>
        )}

        <div className="min-h-[220px] flex-1 overflow-y-auto px-4 py-2">
          {loading ? (
            <div className="flex h-40 items-center justify-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              正在读取目录…
            </div>
          ) : dirs.length === 0 ? (
            <div className="flex h-40 items-center justify-center text-xs text-muted-foreground">
              当前目录下无可见子文件夹，可直接选定当前目录
            </div>
          ) : (
            <div className="space-y-1">
              {dirs.map((d) => (
                <div
                  key={d.path}
                  className="flex items-center gap-2 rounded-lg border border-transparent px-2.5 py-2 text-xs transition-colors hover:border-border hover:bg-accent/50"
                >
                  <button
                    type="button"
                    onClick={() => void loadDir(d.path)}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    {d.isGitRepo ? (
                      <FolderGit2 className="size-4 shrink-0 text-[#0071E3]" />
                    ) : (
                      <Folder className="size-4 shrink-0 text-[#86868B]" />
                    )}
                    <span className="truncate font-medium text-[#1D1D1F]">{d.name}</span>
                    {d.isGitRepo && (
                      <span className="rounded bg-[#EEF5FE] px-1.5 py-0.5 font-mono text-[10px] text-[#0066CC]">
                        git
                      </span>
                    )}
                  </button>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 px-2 text-[11px]"
                    disabled={submitting}
                    onClick={() => {
                      setCurrentPath(d.path);
                      setProjectName(d.name);
                      setNameEdited(true);
                    }}
                  >
                    <Check className="size-3" />
                    选中
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="space-y-3 border-t border-border bg-muted/20 px-6 py-4">
          <div className="flex items-center gap-2">
            <span className="shrink-0 text-xs text-muted-foreground">项目名称</span>
            <Input
              value={projectName}
              onChange={(e) => {
                setProjectName(e.target.value);
                setNameEdited(true);
              }}
              placeholder="默认取文件夹名"
              className="h-8 text-xs"
            />
          </div>
          <div className="flex items-center justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={onClose} disabled={submitting}>
              取消
            </Button>
            <Button variant="outline" size="sm" onClick={() => void handleConfirm(false)} disabled={submitting}>
              仅添加到列表
            </Button>
            <Button size="sm" onClick={() => void handleConfirm(true)} disabled={submitting}>
              添加并立即切换
            </Button>
          </div>
        </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
