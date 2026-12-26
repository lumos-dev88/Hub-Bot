import { useMemo, useState } from "react";
import { Loader2, Plug, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
  effectiveSkipPermissions,
  isHubTunnelMcpUrl,
  joinCommandArgs,
  parseCommandArgs,
} from "@/lib/format";
import { NodeApiError } from "@/lib/node-api";
import type {
  CreateNodeBotPayload,
  DetectedFramework,
  FrameworkId,
  NodeBotView,
  NodeMcpHeader,
  NodeMcpServerSpec,
  UpdateNodeBotPayload,
} from "@/lib/types";

interface DraftMcpRow {
  uid: string;
  name: string;
  url: string;
  headersText: string;
}

const FALLBACK_FRAMEWORKS: DetectedFramework[] = [
  {
    id: "antigravity",
    label: "Antigravity (ACP)",
    command: "agy",
    args: ["acp"],
    available: false,
  },
  {
    id: "opencode",
    label: "OpenCode (ACP)",
    command: "opencode",
    args: ["acp"],
    available: false,
  },
  {
    id: "custom",
    label: "自定义 ACP 命令",
    command: "",
    args: [],
    available: true,
  },
];

const DEFAULT_MODEL_SENTINEL = "__default_model__";

function formatHeadersToText(headers?: NodeMcpHeader[]): string {
  if (!headers || headers.length === 0) return "";
  return headers.map((h) => `${h.name}: ${h.value}`).join("\n");
}

function parseHeadersFromText(text: string): NodeMcpHeader[] | undefined {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const parsed: NodeMcpHeader[] = [];
  for (const line of lines) {
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;
    const name = line.slice(0, colonIdx).trim();
    const value = line.slice(colonIdx + 1).trim();
    if (name && value) {
      parsed.push({ name, value });
    }
  }
  return parsed.length > 0 ? parsed : undefined;
}

export interface BotFormModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editingBot: NodeBotView | null;
  detectedFrameworks: DetectedFramework[];
  onCreate: (payload: CreateNodeBotPayload) => Promise<NodeBotView>;
  onUpdate: (botId: string, payload: UpdateNodeBotPayload) => Promise<NodeBotView>;
}

export function BotFormModal({
  open,
  onOpenChange,
  editingBot,
  detectedFrameworks,
  onCreate,
  onUpdate,
}: BotFormModalProps) {
  const formKey = editingBot
    ? `edit-${editingBot.bot.id}-${editingBot.bot.updatedAt}`
    : "create";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[88vh]">
        <DialogHeader>
          <DialogTitle>
            {editingBot ? "编辑本机 Bot" : "新建本机 Bot"}
          </DialogTitle>
          <DialogDescription>
            为当前设备添加一个独立运行目录与 ACP 会话的自治 Bot。
          </DialogDescription>
        </DialogHeader>

        {open ? (
          <BotFormBody
            key={formKey}
            editingBot={editingBot}
            detectedFrameworks={detectedFrameworks}
            onClose={() => onOpenChange(false)}
            onCreate={onCreate}
            onUpdate={onUpdate}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

interface BotFormBodyProps {
  editingBot: NodeBotView | null;
  detectedFrameworks: DetectedFramework[];
  onClose: () => void;
  onCreate: (payload: CreateNodeBotPayload) => Promise<NodeBotView>;
  onUpdate: (botId: string, payload: UpdateNodeBotPayload) => Promise<NodeBotView>;
}

function BotFormBody({
  editingBot,
  detectedFrameworks,
  onClose,
  onCreate,
  onUpdate,
}: BotFormBodyProps) {
  const frameworks = useMemo(
    () =>
      detectedFrameworks.length > 0 ? detectedFrameworks : FALLBACK_FRAMEWORKS,
    [detectedFrameworks],
  );

  const defaultFramework = useMemo<FrameworkId>(() => {
    const firstAvailable = frameworks.find(
      (fw) => fw.id !== "custom" && fw.available,
    );
    return firstAvailable?.id ?? frameworks[0]?.id ?? "antigravity";
  }, [frameworks]);

  const [name, setName] = useState(() => editingBot?.bot.name ?? "");
  const [description, setDescription] = useState(
    () => editingBot?.bot.description ?? "",
  );
  const [framework, setFramework] = useState<FrameworkId>(
    () => editingBot?.bot.framework ?? defaultFramework,
  );
  const [command, setCommand] = useState(() => editingBot?.bot.command ?? "");
  const [argsText, setArgsText] = useState(() =>
    joinCommandArgs(editingBot?.bot.args),
  );
  const [workingDir, setWorkingDir] = useState(
    () => editingBot?.bot.workingDir ?? "",
  );
  const [model, setModel] = useState(() => editingBot?.bot.model ?? "");
  const [skipPermissions, setSkipPermissions] = useState(() =>
    effectiveSkipPermissions(editingBot?.bot.skipPermissions),
  );
  const [enabled, setEnabled] = useState(() => editingBot?.bot.enabled ?? true);
  const managedHubMcps = useMemo(
    () =>
      (editingBot?.bot.mcpServers ?? [])
        .filter((srv) => isHubTunnelMcpUrl(srv.url))
        .map((srv) => ({ name: srv.name, url: srv.url })),
    [editingBot],
  );
  const [mcpRows, setMcpRows] = useState<DraftMcpRow[]>(() =>
    (editingBot?.bot.mcpServers ?? [])
      .filter((srv) => !isHubTunnelMcpUrl(srv.url))
      .map((srv, idx) => ({
        uid: `mcp-${idx}-${srv.name}`,
        name: srv.name,
        url: srv.url,
        headersText: formatHeadersToText(srv.headers),
      })),
  );
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const selectedFwSpec = useMemo(
    () => frameworks.find((fw) => fw.id === framework),
    [frameworks, framework],
  );

  const availableModels = editingBot?.runtime.availableModels ?? [];
  const isCustomCommand = framework === "custom";

  const handleAddMcpRow = () => {
    setMcpRows((prev) => [
      ...prev,
      {
        uid: `mcp-${Date.now()}-${prev.length}`,
        name: "",
        url: "",
        headersText: "",
      },
    ]);
  };

  const handleUpdateMcpRow = (
    uid: string,
    patch: Partial<Omit<DraftMcpRow, "uid">>,
  ) => {
    setMcpRows((prev) =>
      prev.map((row) => (row.uid === uid ? { ...row, ...patch } : row)),
    );
  };

  const handleRemoveMcpRow = (uid: string) => {
    setMcpRows((prev) => prev.filter((row) => row.uid !== uid));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    const trimmedName = name.trim();
    const trimmedDir = workingDir.trim();
    const trimmedCmd = command.trim();
    const trimmedDesc = description.trim();
    const trimmedModel = model.trim();

    if (!trimmedName) {
      setErrorMsg("请填写 Bot 名称。");
      return;
    }
    if (!trimmedDir) {
      setErrorMsg("请填写本机绝对工作目录路径。");
      return;
    }
    if (isCustomCommand && !trimmedCmd) {
      setErrorMsg("选择自定义 ACP 框架时必须填写启动命令。");
      return;
    }

    const parsedMcpServers: NodeMcpServerSpec[] = [...managedHubMcps];
    for (const row of mcpRows) {
      const mName = row.name.trim();
      const mUrl = row.url.trim();
      if (!mName && !mUrl) continue;
      if (!mName || !mUrl) {
        setErrorMsg("每个本地 MCP 服务器都需同时填写名称与 URL。");
        return;
      }
      const headers = parseHeadersFromText(row.headersText);
      parsedMcpServers.push({
        name: mName,
        url: mUrl,
        ...(headers ? { headers } : {}),
      });
    }

    const parsedArgs = parseCommandArgs(argsText);

    const payload: CreateNodeBotPayload = {
      name: trimmedName,
      description: trimmedDesc,
      framework,
      ...(editingBot || trimmedCmd ? { command: trimmedCmd } : {}),
      ...(editingBot || parsedArgs.length > 0 ? { args: parsedArgs } : {}),
      workingDir: trimmedDir,
      ...(editingBot || trimmedModel ? { model: trimmedModel } : {}),
      skipPermissions,
      enabled,
      mcpServers: parsedMcpServers,
    };

    setSubmitting(true);
    try {
      if (editingBot) {
        await onUpdate(editingBot.bot.id, payload);
      } else {
        await onCreate(payload);
      }
      onClose();
    } catch (err) {
      if (err instanceof NodeApiError) {
        setErrorMsg(err.message);
      } else if (err instanceof Error) {
        setErrorMsg(err.message);
      } else {
        setErrorMsg("保存失败，请检查配置后重试。");
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      className="flex min-h-0 flex-1 flex-col"
    >
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
            {errorMsg && (
              <div
                role="alert"
                className="rounded-[12px] bg-[#FFF0F1] px-3.5 py-2.5 text-[13px] text-[#D70015]"
              >
                {errorMsg}
              </div>
            )}

            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label
                  htmlFor="bot-form-name"
                  className="block text-[13px] font-semibold text-[#1D1D1F]"
                >
                  Bot 名称 <span className="text-[#D70015]">*</span>
                </label>
                <input
                  id="bot-form-name"
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如：代码架构助手"
                  className="h-10 w-full rounded-[12px] border border-[#D2D2D7] bg-white px-3.5 text-[13.5px] text-[#1D1D1F] placeholder:text-[#86868B] focus:border-[#007AFF] focus:shadow-[0_0_0_1px_#007AFF] focus:outline-none"
                />
              </div>

              <div className="space-y-1.5">
                <label className="block text-[13px] font-semibold text-[#1D1D1F]">
                  ACP 运行框架
                </label>
                <Select
                  value={framework}
                  onValueChange={(val) => setFramework(val as FrameworkId)}
                >
                  <SelectTrigger aria-label="选择 ACP 运行框架">
                    <SelectValue placeholder="选择框架" />
                  </SelectTrigger>
                  <SelectContent>
                    {frameworks.map((fw) => (
                      <SelectItem key={fw.id} value={fw.id}>
                        <span className="inline-flex items-center gap-2">
                          <span>{fw.label}</span>
                          {fw.id !== "custom" && (
                            <span
                              className={
                                fw.available
                                  ? "text-[11px] text-[#1D7D38]"
                                  : "text-[11px] text-[#86868B]"
                              }
                            >
                              {fw.available ? "已就绪" : "未探测到"}
                            </span>
                          )}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            {selectedFwSpec && selectedFwSpec.id !== "custom" && (
              <div className="rounded-[12px] bg-[#F5F5F7] px-3.5 py-2.5 text-[12px] text-[#6E6E73]">
                <span>默认启动：</span>
                <code className="font-mono text-[#1D1D1F]">
                  {[selectedFwSpec.command, ...selectedFwSpec.args]
                    .filter(Boolean)
                    .join(" ")}
                </code>
                {selectedFwSpec.resolvedPath ? (
                  <span className="ml-2 font-mono text-[#86868B]">
                    ({selectedFwSpec.resolvedPath})
                  </span>
                ) : (
                  <span className="ml-2 text-[#B64400]">
                    当前 PATH 未探测到该命令，也可下方覆盖命令路径
                  </span>
                )}
              </div>
            )}

            {(isCustomCommand || command.trim().length > 0 || argsText.trim().length > 0) && (
              <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <label
                    htmlFor="bot-form-command"
                    className="block text-[13px] font-semibold text-[#1D1D1F]"
                  >
                    启动命令 {isCustomCommand && <span className="text-[#D70015]">*</span>}
                  </label>
                  <input
                    id="bot-form-command"
                    type="text"
                    value={command}
                    onChange={(e) => setCommand(e.target.value)}
                    placeholder={isCustomCommand ? "例如：/usr/local/bin/my-agent" : "留空使用框架默认命令"}
                    className="h-10 w-full rounded-[12px] border border-[#D2D2D7] bg-white px-3.5 font-mono text-[13px] text-[#1D1D1F] placeholder:font-sans placeholder:text-[#86868B] focus:border-[#007AFF] focus:shadow-[0_0_0_1px_#007AFF] focus:outline-none"
                  />
                </div>
                <div className="space-y-1.5">
                  <label
                    htmlFor="bot-form-args"
                    className="block text-[13px] font-semibold text-[#1D1D1F]"
                  >
                    命令行参数
                  </label>
                  <input
                    id="bot-form-args"
                    type="text"
                    value={argsText}
                    onChange={(e) => setArgsText(e.target.value)}
                    placeholder="例如：acp --verbose"
                    className="h-10 w-full rounded-[12px] border border-[#D2D2D7] bg-white px-3.5 font-mono text-[13px] text-[#1D1D1F] placeholder:font-sans placeholder:text-[#86868B] focus:border-[#007AFF] focus:shadow-[0_0_0_1px_#007AFF] focus:outline-none"
                  />
                </div>
              </div>
            )}

            <div className="space-y-1.5">
              <label
                htmlFor="bot-form-workingdir"
                className="block text-[13px] font-semibold text-[#1D1D1F]"
              >
                本机工作目录 <span className="text-[#D70015]">*</span>
              </label>
              <input
                id="bot-form-workingdir"
                type="text"
                value={workingDir}
                onChange={(e) => setWorkingDir(e.target.value)}
                placeholder="/Users/yourname/workspace/project"
                className="h-10 w-full rounded-[12px] border border-[#D2D2D7] bg-white px-3.5 font-mono text-[13px] text-[#1D1D1F] placeholder:font-sans placeholder:text-[#86868B] focus:border-[#007AFF] focus:shadow-[0_0_0_1px_#007AFF] focus:outline-none"
              />
            </div>

            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label
                  htmlFor="bot-form-desc"
                  className="block text-[13px] font-semibold text-[#1D1D1F]"
                >
                  职责简介
                </label>
                <input
                  id="bot-form-desc"
                  type="text"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="可选，一句话说明该 Bot 职责"
                  className="h-10 w-full rounded-[12px] border border-[#D2D2D7] bg-white px-3.5 text-[13.5px] text-[#1D1D1F] placeholder:text-[#86868B] focus:border-[#007AFF] focus:shadow-[0_0_0_1px_#007AFF] focus:outline-none"
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="bot-form-model"
                  className="block text-[13px] font-semibold text-[#1D1D1F]"
                >
                  指定模型（可选）
                </label>
                {availableModels.length > 0 ? (
                  <Select
                    value={model || DEFAULT_MODEL_SENTINEL}
                    onValueChange={(val) =>
                      setModel(val === DEFAULT_MODEL_SENTINEL ? "" : val)
                    }
                  >
                    <SelectTrigger aria-label="选择模型">
                      <SelectValue placeholder="默认模型" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={DEFAULT_MODEL_SENTINEL}>
                        框架默认模型
                      </SelectItem>
                      {availableModels.map((m) => (
                        <SelectItem key={m.modelId} value={m.modelId}>
                          {m.name || m.modelId}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : (
                  <input
                    id="bot-form-model"
                    type="text"
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                    placeholder="留空使用框架默认模型"
                    className="h-10 w-full rounded-[12px] border border-[#D2D2D7] bg-white px-3.5 font-mono text-[13px] text-[#1D1D1F] placeholder:font-sans placeholder:text-[#86868B] focus:border-[#007AFF] focus:shadow-[0_0_0_1px_#007AFF] focus:outline-none"
                  />
                )}
              </div>
            </div>

            <div className="space-y-2.5">
              <div className="flex items-center justify-between rounded-[12px] bg-[#F5F5F7] px-3.5 py-2.5">
                <div>
                  <div className="text-[13px] font-medium text-[#1D1D1F]">
                    启用并自动启动进程
                  </div>
                  <div className="text-[12px] text-[#6E6E73]">
                    开启后将在保存或节点重启时自动拉起该 Bot
                  </div>
                </div>
                <Switch
                  checked={enabled}
                  onCheckedChange={setEnabled}
                  aria-label="启用并自动启动进程"
                />
              </div>

              <div className="flex items-center justify-between rounded-[12px] bg-[#F5F5F7] px-3.5 py-2.5">
                <div>
                  <div className="text-[13px] font-medium text-[#1D1D1F]">
                    自动允许工具调用（skipPermissions）
                  </div>
                  <div className="text-[12px] text-[#6E6E73]">
                    默认开启，自动放行 ACP 文件与终端工具权限请求
                  </div>
                </div>
                <Switch
                  checked={skipPermissions}
                  onCheckedChange={setSkipPermissions}
                  aria-label="自动允许工具调用（skipPermissions）"
                />
              </div>
            </div>

            {/* Local MCP Server List */}
            <div className="space-y-2 pt-1">
              <div className="flex items-center justify-between">
                <span className="text-[13px] font-semibold text-[#1D1D1F]">
                  MCP 服务器（可选）
                </span>
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={handleAddMcpRow}
                  className="text-[#007AFF] hover:bg-[#EEF5FE] hover:text-[#0066CC]"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>添加本地 MCP</span>
                </Button>
              </div>

              {managedHubMcps.length > 0 && (
                <div className="space-y-2">
                  {managedHubMcps.map((srv) => (
                    <div
                      key={`${srv.name}:${srv.url}`}
                      className="flex items-center justify-between gap-3 rounded-[12px] bg-[#F5F5F7] px-3.5 py-2.5"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <Plug className="h-3.5 w-3.5 shrink-0 text-[#6E6E73]" />
                          <span className="truncate text-[13px] font-medium text-[#1D1D1F]">
                            {srv.name || "hub-bot"}
                          </span>
                          <span className="shrink-0 rounded-full bg-white px-2 py-0.5 text-[11px] font-medium text-[#424245] shadow-[inset_0_0_0_1px_#E4E4EA]">
                            Hub MCP · 经隧道代理
                          </span>
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[11.5px] text-[#6E6E73]">
                          {srv.url}
                        </div>
                      </div>
                      <span className="shrink-0 text-[11px] text-[#86868B]">
                        托管只读
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {mcpRows.length > 0 && (
                <div className="space-y-2.5">
                  {mcpRows.map((row) => (
                    <div
                      key={row.uid}
                      className="space-y-2 rounded-[12px] bg-[#F5F5F7] p-3"
                    >
                      <div className="flex items-center gap-2">
                        <input
                          type="text"
                          value={row.name}
                          onChange={(e) =>
                            handleUpdateMcpRow(row.uid, { name: e.target.value })
                          }
                          placeholder="名称（如 local-tools）"
                          className="h-9 w-36 shrink-0 rounded-[10px] border border-[#D2D2D7] bg-white px-2.5 text-[12.5px] text-[#1D1D1F] placeholder:text-[#86868B] focus:border-[#007AFF] focus:outline-none"
                        />
                        <input
                          type="text"
                          value={row.url}
                          onChange={(e) =>
                            handleUpdateMcpRow(row.uid, { url: e.target.value })
                          }
                          placeholder="http://127.0.0.1:8080/mcp"
                          className="h-9 min-w-0 flex-1 rounded-[10px] border border-[#D2D2D7] bg-white px-2.5 font-mono text-[12px] text-[#1D1D1F] placeholder:font-sans placeholder:text-[#86868B] focus:border-[#007AFF] focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => handleRemoveMcpRow(row.uid)}
                          aria-label="删除此 MCP 服务器"
                          className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-[8px] text-[#86868B] transition-colors hover:bg-[#FFF0F1] hover:text-[#D70015]"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                      <textarea
                        rows={2}
                        value={row.headersText}
                        onChange={(e) =>
                          handleUpdateMcpRow(row.uid, {
                            headersText: e.target.value,
                          })
                        }
                        placeholder="可选 HTTP 请求头，每行一条：Authorization: Bearer ..."
                        className="w-full resize-none rounded-[10px] border border-[#D2D2D7] bg-white px-2.5 py-1.5 font-mono text-[11.5px] text-[#1D1D1F] placeholder:font-sans placeholder:text-[#86868B] focus:border-[#007AFF] focus:outline-none"
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          <DialogFooter>
            <Button
              variant="secondary"
              onClick={onClose}
              disabled={submitting}
            >
              取消
            </Button>
            <Button type="submit" variant="primary" disabled={submitting}>
              {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>{editingBot ? "保存修改" : "创建 Bot"}</span>
            </Button>
          </DialogFooter>
        </form>
  );
}
