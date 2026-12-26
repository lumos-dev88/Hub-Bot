/**
 * Hub-Bot Web — Create / Edit Remote Bot on an Edge Node Modal (HUB-25)
 *
 * Strictly uses Radix Select (zero native `<select>`) populated from the
 * target edge node's `detectedFrameworks`, following Apple `suzhe-ui` style.
 */

import { useMemo, useState, type FormEvent } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { Plus, Trash2, X } from "lucide-react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  DEFAULT_NODE_FRAMEWORKS,
  type CreateRemoteBotInput,
  type DetectedFramework,
  type EdgeNodeView,
  type NodeBotView,
  type NodeFrameworkId,
  type NodeMcpServerSpec,
  type UpdateRemoteBotInput,
} from "./api";

export interface RemoteBotModalProps {
  open: boolean;
  node: EdgeNodeView | null;
  initialBot?: NodeBotView | null;
  onClose: () => void;
  onSave: (
    input: CreateRemoteBotInput | UpdateRemoteBotInput,
    editingBotId?: string,
  ) => Promise<void>;
}

export function RemoteBotModal(props: RemoteBotModalProps) {
  if (!props.open || !props.node) return null;
  const formKey = `${props.node.id}-${props.initialBot?.bot.id ?? "new"}`;
  return (
    <RemoteBotModalBody
      key={formKey}
      node={props.node}
      initialBot={props.initialBot ?? null}
      onClose={props.onClose}
      onSave={props.onSave}
    />
  );
}

function resolveFrameworkOptions(detected: DetectedFramework[]): DetectedFramework[] {
  if (detected.length === 0) return DEFAULT_NODE_FRAMEWORKS;
  const byId = new Map<NodeFrameworkId, DetectedFramework>();
  for (const fw of detected) {
    byId.set(fw.id, fw);
  }
  if (!byId.has("custom")) {
    byId.set("custom", DEFAULT_NODE_FRAMEWORKS[2]!);
  }
  return Array.from(byId.values());
}

function pickInitialFramework(
  initialBot: NodeBotView | null,
  options: DetectedFramework[],
): NodeFrameworkId {
  if (initialBot) return initialBot.bot.framework;
  const firstAvailable = options.find((o) => o.available && o.id !== "custom");
  if (firstAvailable) return firstAvailable.id;
  return options[0]?.id ?? "antigravity";
}

function RemoteBotModalBody({
  node,
  initialBot,
  onClose,
  onSave,
}: {
  node: EdgeNodeView;
  initialBot: NodeBotView | null;
  onClose: () => void;
  onSave: RemoteBotModalProps["onSave"];
}) {
  const frameworkOptions = useMemo(
    () => resolveFrameworkOptions(node.detectedFrameworks ?? []),
    [node.detectedFrameworks],
  );

  const [name, setName] = useState(() => initialBot?.bot.name ?? "");
  const [description, setDescription] = useState(() => initialBot?.bot.description ?? "");
  const [framework, setFramework] = useState<NodeFrameworkId>(() =>
    pickInitialFramework(initialBot, frameworkOptions),
  );
  const [workingDir, setWorkingDir] = useState(() => initialBot?.bot.workingDir ?? "");
  const [command, setCommand] = useState(() => initialBot?.bot.command ?? "");
  const [argsText, setArgsText] = useState(() => (initialBot?.bot.args ?? []).join(" "));
  const [model, setModel] = useState(() => initialBot?.bot.model ?? "");
  const [enabled, setEnabled] = useState(() => initialBot?.bot.enabled ?? true);
  const [mcpServers, setMcpServers] = useState<NodeMcpServerSpec[]>(() =>
    initialBot?.bot.mcpServers ? [...initialBot.bot.mcpServers] : [],
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedFwMeta = frameworkOptions.find((f) => f.id === framework);

  function handleAddMcp() {
    setMcpServers((prev) => [...prev, { name: "", url: "" }]);
  }

  function handleUpdateMcp(index: number, patch: Partial<NodeMcpServerSpec>) {
    setMcpServers((prev) =>
      prev.map((item, idx) => (idx === index ? { ...item, ...patch } : item)),
    );
  }

  function handleRemoveMcp(index: number) {
    setMcpServers((prev) => prev.filter((_, idx) => idx !== index));
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (submitting) return;

    const trimmedName = name.trim();
    const trimmedDir = workingDir.trim();
    const trimmedCommand = command.trim();

    if (!trimmedName) {
      setError("请输入远程 Bot 名称");
      return;
    }
    if (!trimmedDir) {
      setError("请输入目标设备上的工作目录绝对路径");
      return;
    }
    if (framework === "custom" && !trimmedCommand) {
      setError("自定义 ACP 框架必须填写可执行命令");
      return;
    }

    const parsedArgs = argsText
      .trim()
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);

    const cleanedMcp = mcpServers
      .map((m) => ({ name: m.name.trim(), url: m.url.trim() }))
      .filter((m) => m.name && m.url);

    const isEdit = Boolean(initialBot);
    const payload: CreateRemoteBotInput = {
      name: trimmedName,
      description: description.trim(),
      framework,
      workingDir: trimmedDir,
      enabled,
      ...(isEdit || trimmedCommand ? { command: trimmedCommand } : {}),
      ...(isEdit || parsedArgs.length > 0 ? { args: parsedArgs } : {}),
      ...(isEdit || model.trim() ? { model: model.trim() } : {}),
      ...(isEdit || cleanedMcp.length > 0 ? { mcpServers: cleanedMcp } : {}),
    };

    setSubmitting(true);
    setError(null);
    try {
      await onSave(payload, initialBot?.bot.id);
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
        <DialogPrimitive.Content className="fixed left-1/2 top-1/2 z-50 flex max-h-[86vh] w-[min(560px,92vw)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-[22px] border border-[#E8E8ED] bg-[#FFFFFF] text-[#1D1D1F] tracking-normal shadow-[var(--sh-modal)] outline-none">
          {/* Header */}
          <div className="flex shrink-0 items-start justify-between gap-4 border-b border-[#EBEBF0] px-6 py-5">
            <div>
              <DialogPrimitive.Title className="text-[17px] font-semibold text-[#1D1D1F]">
                {initialBot ? `编辑远程 Bot · ${initialBot.bot.name}` : `在「${node.name}」新建远程 Bot`}
              </DialogPrimitive.Title>
              <DialogPrimitive.Description className="mt-1 text-xs text-[#6E6E73]">
                Bot 进程与对话上下文完全自治运行在目标边缘设备上，中心仅下发配置与转发实时流。
              </DialogPrimitive.Description>
            </div>
            <button
              type="button"
              aria-label="关闭弹窗"
              onClick={onClose}
              className="p-1 text-[#86868B] transition-colors hover:text-[#1D1D1F]"
            >
              <X className="size-4" />
            </button>
          </div>

          <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-5">
              {/* Name + Description */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <label
                    htmlFor="remote-bot-name"
                    className="block text-xs font-medium text-[#1D1D1F]"
                  >
                    名称 <span className="text-[#D70015]">*</span>
                  </label>
                  <input
                    id="remote-bot-name"
                    autoFocus
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="例如：边缘构建助手"
                    className="h-9 w-full rounded-[10px] border border-transparent bg-[#F5F5F7] px-3 text-[13px] text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:border-[#0071E3] focus:bg-white focus:shadow-[0_0_0_1px_#0071E3]"
                  />
                </div>
                <div className="space-y-1.5">
                  <label
                    htmlFor="remote-bot-desc"
                    className="block text-xs font-medium text-[#1D1D1F]"
                  >
                    职责说明（可选）
                  </label>
                  <input
                    id="remote-bot-desc"
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder="例如：负责本地打包与巡检"
                    className="h-9 w-full rounded-[10px] border border-transparent bg-[#F5F5F7] px-3 text-[13px] text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:border-[#0071E3] focus:bg-white focus:shadow-[0_0_0_1px_#0071E3]"
                  />
                </div>
              </div>

              {/* Framework Select (Radix, populated from node.detectedFrameworks) */}
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-[#1D1D1F]">
                  ACP 运行框架（来自设备探测）
                </label>
                <Select
                  value={framework}
                  onValueChange={(val) => setFramework(val as NodeFrameworkId)}
                >
                  <SelectTrigger
                    aria-label="选择远程 Bot 框架"
                    className="h-9 w-full rounded-[10px] text-[13px]"
                  >
                    <SelectValue placeholder="选择框架" />
                  </SelectTrigger>
                  <SelectContent>
                    {frameworkOptions.map((fw) => (
                      <SelectItem key={fw.id} value={fw.id}>
                        {fw.label}
                        {fw.id !== "custom"
                          ? fw.available
                            ? " · 已就绪"
                            : " · 未探测到"
                          : ""}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {selectedFwMeta && selectedFwMeta.id !== "custom" && (
                  <div className="font-mono text-[11px] text-[#86868B]">
                    {selectedFwMeta.available && selectedFwMeta.resolvedPath
                      ? `已探测路径：${selectedFwMeta.resolvedPath}`
                      : `默认命令：${selectedFwMeta.command} ${selectedFwMeta.args.join(" ")}`.trim()}
                  </div>
                )}
              </div>

              {/* Working Directory */}
              <div className="space-y-1.5">
                <label
                  htmlFor="remote-bot-dir"
                  className="block text-xs font-medium text-[#1D1D1F]"
                >
                  目标设备工作目录（绝对路径） <span className="text-[#D70015]">*</span>
                </label>
                <input
                  id="remote-bot-dir"
                  value={workingDir}
                  onChange={(e) => setWorkingDir(e.target.value)}
                  placeholder="/Users/dev/project 或 /workspace/app"
                  className="h-9 w-full rounded-[10px] border border-transparent bg-[#F5F5F7] px-3 font-mono text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:border-[#0071E3] focus:bg-white focus:shadow-[0_0_0_1px_#0071E3]"
                />
              </div>

              {/* Custom Command / Override & Args */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <label
                    htmlFor="remote-bot-cmd"
                    className="block text-xs font-medium text-[#1D1D1F]"
                  >
                    {framework === "custom" ? "可执行命令 *" : "覆盖命令（可选）"}
                  </label>
                  <input
                    id="remote-bot-cmd"
                    value={command}
                    onChange={(e) => setCommand(e.target.value)}
                    placeholder={
                      framework === "custom"
                        ? "/usr/local/bin/my-acp-agent"
                        : "留空使用框架默认命令"
                    }
                    className="h-9 w-full rounded-[10px] border border-transparent bg-[#F5F5F7] px-3 font-mono text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:border-[#0071E3] focus:bg-white focus:shadow-[0_0_0_1px_#0071E3]"
                  />
                </div>
                <div className="space-y-1.5">
                  <label
                    htmlFor="remote-bot-args"
                    className="block text-xs font-medium text-[#1D1D1F]"
                  >
                    启动参数（空格分隔，可选）
                  </label>
                  <input
                    id="remote-bot-args"
                    value={argsText}
                    onChange={(e) => setArgsText(e.target.value)}
                    placeholder="例如：acp --stdio"
                    className="h-9 w-full rounded-[10px] border border-transparent bg-[#F5F5F7] px-3 font-mono text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:border-[#0071E3] focus:bg-white focus:shadow-[0_0_0_1px_#0071E3]"
                  />
                </div>
              </div>

              {/* Model & Enabled Toggle */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <label
                    htmlFor="remote-bot-model"
                    className="block text-xs font-medium text-[#1D1D1F]"
                  >
                    模型 ID（可选）
                  </label>
                  <input
                    id="remote-bot-model"
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                    placeholder="留空跟随节点默认模型"
                    className="h-9 w-full rounded-[10px] border border-transparent bg-[#F5F5F7] px-3 font-mono text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:border-[#0071E3] focus:bg-white focus:shadow-[0_0_0_1px_#0071E3]"
                  />
                </div>
                <div className="flex items-end pb-1">
                  <label className="inline-flex cursor-pointer items-center gap-2.5 text-xs text-[#1D1D1F]">
                    <input
                      type="checkbox"
                      checked={enabled}
                      onChange={(e) => setEnabled(e.target.checked)}
                      className="size-4 rounded accent-[#0071E3]"
                    />
                    <span>保存后启用（自动随节点启动）</span>
                  </label>
                </div>
              </div>

              {/* Optional Local MCP Servers */}
              <div className="space-y-2 border-t border-[#EBEBF0] pt-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-[#1D1D1F]">
                    设备本地 MCP 服务（可选）
                  </span>
                  <button
                    type="button"
                    onClick={handleAddMcp}
                    className="inline-flex items-center gap-1 rounded-full bg-[#F5F5F7] px-2.5 py-1 text-[11px] font-medium text-[#0066CC] transition-colors hover:bg-[#E8E8ED]"
                  >
                    <Plus className="size-3" />
                    <span>添加 MCP</span>
                  </button>
                </div>
                {mcpServers.length > 0 && (
                  <div className="space-y-2">
                    {mcpServers.map((mcp, idx) => (
                      <div key={idx} className="flex items-center gap-2">
                        <input
                          value={mcp.name}
                          onChange={(e) => handleUpdateMcp(idx, { name: e.target.value })}
                          placeholder="名称"
                          className="h-8 w-32 shrink-0 rounded-[9px] bg-[#F5F5F7] px-2.5 text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:bg-white focus:ring-1 focus:ring-[#0071E3]"
                        />
                        <input
                          value={mcp.url}
                          onChange={(e) => handleUpdateMcp(idx, { url: e.target.value })}
                          placeholder="http://127.0.0.1:8080/mcp"
                          className="h-8 min-w-0 flex-1 rounded-[9px] bg-[#F5F5F7] px-2.5 font-mono text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:bg-white focus:ring-1 focus:ring-[#0071E3]"
                        />
                        <button
                          type="button"
                          aria-label="移除 MCP"
                          onClick={() => handleRemoveMcp(idx)}
                          className="p-1.5 text-[#86868B] hover:text-[#D70015]"
                        >
                          <Trash2 className="size-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {error && (
                <div className="rounded-[12px] bg-[#FFF1F0] px-3.5 py-2.5 text-xs text-[#D70015]">
                  {error}
                </div>
              )}
            </div>

            <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[#EBEBF0] px-6 py-4">
              <button
                type="button"
                onClick={onClose}
                className="h-9 rounded-full bg-[#E8E8ED] px-4 text-xs font-medium text-[#1D1D1F] transition-colors hover:bg-[#DCDCE2]"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="h-9 rounded-full bg-[#0071E3] px-5 text-xs font-medium text-white transition-colors hover:bg-[#0077ED] disabled:opacity-50"
              >
                {submitting ? "保存中…" : initialBot ? "保存修改" : "创建远程 Bot"}
              </button>
            </div>
          </form>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
