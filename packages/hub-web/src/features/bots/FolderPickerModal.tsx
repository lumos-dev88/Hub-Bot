import { useEffect, useState } from "react";
import { ArrowUp, Check, Folder, FolderGit2, Home, Loader2 } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Empty, EmptyDescription } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { apiBrowseDirs, type BrowseDirEntry } from "./api";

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
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogContent
        closeDisabled={submitting}
        className="max-h-[82vh] w-[min(512px,94vw)]"
      >
        <DialogHeader className="pr-12">
          <DialogTitle className="text-sm">添加项目目录</DialogTitle>
          <DialogDescription>
            点击文件夹浏览选择，无需手写路径
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-center gap-2 border-b border-[#E8E8ED] bg-[#F5F5F7]/60 px-6 py-2">
          {QUICK_ROOTS.map((r) => (
            <button
              key={r.path}
              type="button"
              onClick={() => void loadDir(r.path)}
              className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-[#E8E8ED] bg-white px-2 py-1 text-xs text-[#6E6E73] transition-colors hover:bg-[#F5F5F7] hover:text-[#1D1D1F]"
            >
              <Home className="size-3" />
              {r.label}
            </button>
          ))}
          {parentPath && (
            <button
              type="button"
              onClick={() => void loadDir(parentPath)}
              className="ml-auto inline-flex cursor-pointer items-center gap-1 rounded-md border border-[#E8E8ED] bg-white px-2 py-1 text-xs text-[#6E6E73] transition-colors hover:bg-[#F5F5F7] hover:text-[#1D1D1F]"
            >
              <ArrowUp className="size-3" />
              上一级
            </button>
          )}
        </div>

        <div className="truncate border-b border-[#E8E8ED] px-6 py-2 font-mono text-xs text-[#6E6E73]">
          当前位置：{currentPath}
        </div>

        {error && (
          <div className="px-6 pt-3">
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          </div>
        )}

        <div className="min-h-[220px] flex-1 overflow-y-auto px-4 py-2">
          {loading ? (
            <div className="flex h-40 items-center justify-center gap-2 text-xs text-[#6E6E73]">
              <Loader2 className="size-4 animate-spin" />
              正在读取目录…
            </div>
          ) : dirs.length === 0 ? (
            <Empty className="my-4 border-none py-8">
              <EmptyDescription>
                当前目录下无可见子文件夹，可直接选定当前目录
              </EmptyDescription>
            </Empty>
          ) : (
            <div className="flex flex-col gap-1">
              {dirs.map((d) => (
                <div
                  key={d.path}
                  className="flex items-center gap-2 rounded-lg border border-transparent px-2.5 py-2 text-xs transition-colors hover:border-[#E8E8ED] hover:bg-[#F5F5F7]"
                >
                  <button
                    type="button"
                    onClick={() => void loadDir(d.path)}
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
                  >
                    {d.isGitRepo ? (
                      <FolderGit2 className="size-4 shrink-0 text-[#0071E3]" />
                    ) : (
                      <Folder className="size-4 shrink-0 text-[#86868B]" />
                    )}
                    <span className="truncate font-medium text-[#1D1D1F]">{d.name}</span>
                    {d.isGitRepo && (
                      <Badge variant="info" className="rounded px-1.5 py-0 font-mono text-[10px]">
                        git
                      </Badge>
                    )}
                  </button>
                  <Button
                    variant="outline"
                    size="xs"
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

        <DialogFooter className="flex-col items-stretch gap-3 bg-[#F5F5F7]/50 sm:flex-col">
          <div className="flex items-center gap-2">
            <span className="shrink-0 text-xs text-[#6E6E73]">项目名称</span>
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
            <Button
              variant="outline"
              size="sm"
              onClick={() => void handleConfirm(false)}
              disabled={submitting}
            >
              仅添加到列表
            </Button>
            <Button
              size="sm"
              className="rounded-full"
              onClick={() => void handleConfirm(true)}
              disabled={submitting}
            >
              添加并立即切换
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
