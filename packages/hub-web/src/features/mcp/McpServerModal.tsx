/**
 * Hub-Bot Web — Create / Edit External MCP Server Modal (HUB-28)
 *
 * Strictly follows `hub-bot-desktop-ui`:
 *   - 22px Apple Dialog + pure linear `×` close button (no circle/border)
 *   - Zero native `<select>` (Radix Select everywhere)
 *   - Write-only secret handling: in edit mode shows only redacted `headerKeys` / `envKeys`
 *     with per-key removal toggle; NEVER echoes plaintext secret values.
 */

import { useMemo, useState, type FormEvent } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { ChevronDown, Lock, X } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  DEFAULT_MCP_TIMEOUT_MS,
  countMcpAdvancedCustomizations,
  parseEnvLines,
  parseHeaderLines,
  parseReadOnlyToolsInput,
  type CreateMcpServerInput,
  type McpMountMode,
  type McpServerScope,
  type McpServerView,
  type McpTransportType,
  type UpdateMcpServerInput,
} from "./api";

export interface McpServerModalProps {
  open: boolean;
  workspaceId: string;
  initialServer?: McpServerView | null;
  onClose: () => void;
  onSave: (
    payload: CreateMcpServerInput | UpdateMcpServerInput,
    editingId?: string,
  ) => Promise<void>;
}

export function McpServerModal(props: McpServerModalProps) {
  if (!props.open) return null;
  const formKey = props.initialServer?.id ?? "new";
  return (
    <McpServerModalBody
      key={formKey}
      workspaceId={props.workspaceId}
      initialServer={props.initialServer ?? null}
      onClose={props.onClose}
      onSave={props.onSave}
    />
  );
}

function McpServerModalBody({
  workspaceId,
  initialServer,
  onClose,
  onSave,
}: {
  workspaceId: string;
  initialServer: McpServerView | null;
  onClose: () => void;
  onSave: McpServerModalProps["onSave"];
}) {
  const [name, setName] = useState(() => initialServer?.name ?? "");
  const [description, setDescription] = useState(() => initialServer?.description ?? "");
  const [transport, setTransport] = useState<McpTransportType>(
    () => initialServer?.transport ?? "http",
  );
  const [mountMode, setMountMode] = useState<McpMountMode>(
    () => initialServer?.mountMode ?? "selected",
  );
  const [scope, setScope] = useState<McpServerScope>(() => initialServer?.scope ?? "global");
  const [timeoutMsText, setTimeoutMsText] = useState(() =>
    String(initialServer?.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS),
  );
  const [enabled, setEnabled] = useState(() => initialServer?.enabled ?? true);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  // HTTP transport fields
  const [url, setUrl] = useState(() => initialServer?.url ?? "");
  const [headersInput, setHeadersInput] = useState("");
  const [clearedHeaderKeys, setClearedHeaderKeys] = useState<string[]>([]);

  // Stdio transport fields
  const [command, setCommand] = useState(() => initialServer?.command ?? "");
  const [argsInput, setArgsInput] = useState(() => (initialServer?.args ?? []).join(" "));
  const [cwd, setCwd] = useState(() => initialServer?.cwd ?? "");
  const [envInput, setEnvInput] = useState("");
  const [clearedEnvKeys, setClearedEnvKeys] = useState<string[]>([]);

  // Read-only whitelist during 423 HUB_LOCKED
  const [readOnlyToolsInput, setReadOnlyToolsInput] = useState(() =>
    (initialServer?.readOnlyTools ?? []).join(", "),
  );

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const existingHeaderKeys = useMemo(
    () => initialServer?.headerKeys ?? [],
    [initialServer?.headerKeys],
  );
  const existingEnvKeys = useMemo(
    () => initialServer?.envKeys ?? [],
    [initialServer?.envKeys],
  );

  const advancedCustomCount = useMemo(
    () =>
      countMcpAdvancedCustomizations({
        transport,
        mountMode,
        scope,
        timeoutMsText,
        readOnlyToolsInput,
        existingHeaderKeys,
        clearedHeaderKeys,
        headersInput,
        argsInput,
        cwd,
        existingEnvKeys,
        clearedEnvKeys,
        envInput,
      }),
    [
      transport,
      mountMode,
      scope,
      timeoutMsText,
      readOnlyToolsInput,
      existingHeaderKeys,
      clearedHeaderKeys,
      headersInput,
      argsInput,
      cwd,
      existingEnvKeys,
      clearedEnvKeys,
      envInput,
    ],
  );

  function toggleClearedHeaderKey(key: string) {
    setClearedHeaderKeys((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
    );
  }

  function toggleClearedEnvKey(key: string) {
    setClearedEnvKeys((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
    );
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (submitting) return;

    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("请填写 MCP Server 名称");
      return;
    }

    const parsedTimeout = Number(timeoutMsText.trim());
    if (!Number.isFinite(parsedTimeout) || parsedTimeout < 2_000 || parsedTimeout > 120_000) {
      setAdvancedOpen(true);
      setError("超时时间须在 2000 至 120000 毫秒之间");
      return;
    }

    const readOnlyTools = parseReadOnlyToolsInput(readOnlyToolsInput);

    if (transport === "http") {
      const trimmedUrl = url.trim();
      if (!trimmedUrl || !/^https?:\/\//i.test(trimmedUrl)) {
        setError("HTTP 传输必须填写有效的 http:// 或 https:// 端点地址");
        return;
      }
      const { headers, error: headerErr } = parseHeaderLines(headersInput);
      if (headerErr) {
        setAdvancedOpen(true);
        setError(headerErr);
        return;
      }

      const payload: CreateMcpServerInput & UpdateMcpServerInput = {
        name: trimmedName,
        description: description.trim(),
        transport: "http",
        enabled,
        scope,
        ...(scope === "workspace" ? { workspaceId: initialServer?.workspaceId ?? workspaceId } : {}),
        mountMode,
        timeoutMs: Math.round(parsedTimeout),
        url: trimmedUrl,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        ...(initialServer && clearedHeaderKeys.length > 0
          ? { clearHeaderKeys: clearedHeaderKeys }
          : {}),
        readOnlyTools,
      };

      setSubmitting(true);
      setError(null);
      try {
        await onSave(payload, initialServer?.id);
        onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSubmitting(false);
      }
      return;
    }

    // Stdio transport
    const trimmedCommand = command.trim();
    if (!trimmedCommand) {
      setError("Stdio 传输必须填写可执行命令（例如 npx / uvx / bun）");
      return;
    }
    const { env, error: envErr } = parseEnvLines(envInput);
    if (envErr) {
      setAdvancedOpen(true);
      setError(envErr);
      return;
    }

    const parsedArgs = argsInput
      .trim()
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);

    const payload: CreateMcpServerInput & UpdateMcpServerInput = {
      name: trimmedName,
      description: description.trim(),
      transport: "stdio",
      enabled,
      scope,
      ...(scope === "workspace" ? { workspaceId: initialServer?.workspaceId ?? workspaceId } : {}),
      mountMode,
      timeoutMs: Math.round(parsedTimeout),
      command: trimmedCommand,
      args: parsedArgs,
      ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(initialServer && clearedEnvKeys.length > 0 ? { clearEnvKeys: clearedEnvKeys } : {}),
      readOnlyTools,
    };

    setSubmitting(true);
    setError(null);
    try {
      await onSave(payload, initialServer?.id);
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
        <DialogPrimitive.Content className="fixed left-1/2 top-1/2 z-50 flex max-h-[88vh] w-[min(580px,92vw)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-[22px] border border-[#E8E8ED] bg-[#FFFFFF] text-[#1D1D1F] tracking-normal shadow-[var(--sh-modal)] outline-none">
          {/* Header */}
          <div className="flex shrink-0 items-start justify-between gap-4 border-b border-[#EBEBF0] px-6 py-5">
            <div>
              <DialogPrimitive.Title className="text-[17px] font-semibold text-[#1D1D1F]">
                {initialServer ? `编辑 MCP Server · ${initialServer.name}` : "添加外部 MCP Server"}
              </DialogPrimitive.Title>
              <DialogPrimitive.Description className="mt-1 text-xs text-[#6E6E73]">
                凭证仅保存在中心 Hub 本地加密权限目录，永不回显明文、永不下发至边缘设备。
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
              {/* Transport Segmented Control */}
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-[#1D1D1F]">传输协议</label>
                <div className="inline-grid w-full grid-cols-2 rounded-[10px] bg-[#E8E8ED] p-0.5">
                  {(
                    [
                      { id: "http", label: "HTTP (Streamable HTTP)" },
                      { id: "stdio", label: "STDIO (中心本地子进程)" },
                    ] as const
                  ).map((opt) => {
                    const active = transport === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => {
                          setTransport(opt.id);
                          setError(null);
                        }}
                        className={`h-8 rounded-[8px] text-xs font-medium transition-all ${
                          active
                            ? "bg-white text-[#1D1D1F] shadow-[var(--sh-card)]"
                            : "text-[#6E6E73] hover:text-[#1D1D1F]"
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Name & Description */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <label
                    htmlFor="mcp-server-name"
                    className="block text-xs font-medium text-[#1D1D1F]"
                  >
                    服务名称 <span className="text-[#D70015]">*</span>
                  </label>
                  <input
                    id="mcp-server-name"
                    autoFocus
                    value={name}
                    onChange={(e) => {
                      setName(e.target.value);
                      if (error) setError(null);
                    }}
                    maxLength={60}
                    placeholder="例如：Linear / GitHub / 数据库只读"
                    className="h-9 w-full rounded-[10px] border border-transparent bg-[#F5F5F7] px-3 text-[13px] text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:border-[#0071E3] focus:bg-white focus:shadow-[0_0_0_1px_#0071E3]"
                  />
                </div>
                <div className="space-y-1.5">
                  <label
                    htmlFor="mcp-server-desc"
                    className="block text-xs font-medium text-[#1D1D1F]"
                  >
                    简要说明（可选）
                  </label>
                  <input
                    id="mcp-server-desc"
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    maxLength={300}
                    placeholder="一句话说明提供的工具能力"
                    className="h-9 w-full rounded-[10px] border border-transparent bg-[#F5F5F7] px-3 text-[13px] text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:border-[#0071E3] focus:bg-white focus:shadow-[0_0_0_1px_#0071E3]"
                  />
                </div>
              </div>

              {/* Transport Core Entry (always visible) */}
              {transport === "http" ? (
                <div className="space-y-1.5">
                  <label
                    htmlFor="mcp-http-url"
                    className="block text-xs font-medium text-[#1D1D1F]"
                  >
                    端点 URL <span className="text-[#D70015]">*</span>
                  </label>
                  <input
                    id="mcp-http-url"
                    value={url}
                    onChange={(e) => {
                      setUrl(e.target.value);
                      if (error) setError(null);
                    }}
                    placeholder="https://mcp.example.com/v1"
                    className="h-9 w-full rounded-[10px] border border-transparent bg-[#F5F5F7] px-3 font-mono text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:border-[#0071E3] focus:bg-white focus:shadow-[0_0_0_1px_#0071E3]"
                  />
                </div>
              ) : (
                <div className="space-y-1.5">
                  <label
                    htmlFor="mcp-stdio-cmd"
                    className="block text-xs font-medium text-[#1D1D1F]"
                  >
                    启动命令 <span className="text-[#D70015]">*</span>
                  </label>
                  <input
                    id="mcp-stdio-cmd"
                    value={command}
                    onChange={(e) => {
                      setCommand(e.target.value);
                      if (error) setError(null);
                    }}
                    placeholder="例如：npx / uvx / node"
                    className="h-9 w-full rounded-[10px] border border-transparent bg-[#F5F5F7] px-3 font-mono text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:border-[#0071E3] focus:bg-white focus:shadow-[0_0_0_1px_#0071E3]"
                  />
                </div>
              )}

              {/* Enabled Toggle (core) */}
              <label className="inline-flex cursor-pointer items-center gap-2.5 text-xs text-[#1D1D1F]">
                <Checkbox
                  checked={enabled}
                  onCheckedChange={(checked) => setEnabled(checked === true)}
                />
                <span>启用此 MCP Server（保存后可被已授权员工使用）</span>
              </label>

              {/* HUB-33: Default-Collapsed Advanced Settings Disclosure */}
              <div className="overflow-hidden rounded-[14px] border border-[#E8E8ED] bg-[#F5F5F7]">
                <button
                  type="button"
                  aria-expanded={advancedOpen}
                  onClick={() => setAdvancedOpen((prev) => !prev)}
                  className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-[#EBEBF0]/70"
                >
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-[#1D1D1F]">高级设置</div>
                    <div className="mt-0.5 text-[11px] text-[#6E6E73]">
                      {transport === "http"
                        ? "自定义请求头、挂载范围、超时与锁定只读白名单"
                        : "启动参数、工作目录、环境变量、挂载范围与超时"}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {advancedCustomCount > 0 ? (
                      <span className="num rounded-full bg-[#EEF5FE] px-2 py-0.5 text-[11px] font-medium text-[#0066CC]">
                        已自定义 · {advancedCustomCount} 项
                      </span>
                    ) : (
                      <span className="text-[11px] text-[#86868B]">默认配置</span>
                    )}
                    <ChevronDown
                      className={`size-4 text-[#6E6E73] transition-transform duration-200 ${
                        advancedOpen ? "rotate-180" : ""
                      }`}
                    />
                  </div>
                </button>

                {advancedOpen && (
                  <div className="space-y-4 border-t border-[#E8E8ED] p-4">
                    {transport === "http" ? (
                      <>
                        {existingHeaderKeys.length > 0 && (
                          <div className="space-y-1.5">
                            <div className="flex items-center gap-1.5 text-[11px] font-medium text-[#424245]">
                              <Lock className="size-3 text-[#6E6E73]" />
                              <span>已保存请求头（仅显示键名，点击标记删除）</span>
                            </div>
                            <div className="flex flex-wrap gap-1.5">
                              {existingHeaderKeys.map((key) => {
                                const markedDelete = clearedHeaderKeys.includes(key);
                                return (
                                  <button
                                    key={key}
                                    type="button"
                                    onClick={() => toggleClearedHeaderKey(key)}
                                    className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-mono text-[11px] transition-colors ${
                                      markedDelete
                                        ? "bg-[#FFF1F0] text-[#D70015] line-through"
                                        : "bg-white text-[#424245] hover:bg-[#EBEBF0]"
                                    }`}
                                  >
                                    <span>{key}</span>
                                    <X className="size-3" />
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        )}

                        <div className="space-y-1.5">
                          <label
                            htmlFor="mcp-http-headers"
                            className="block text-xs font-medium text-[#1D1D1F]"
                          >
                            {initialServer
                              ? "新增或覆盖请求头（逐行 Key: Value，留空保持原值）"
                              : "请求头（可选，逐行 Key: Value）"}
                          </label>
                          <textarea
                            id="mcp-http-headers"
                            value={headersInput}
                            onChange={(e) => setHeadersInput(e.target.value)}
                            rows={3}
                            placeholder={"Authorization: Bearer sk-...\nX-Custom-Header: value"}
                            className="w-full resize-y rounded-[10px] border border-transparent bg-white px-3 py-2 font-mono text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:border-[#0071E3] focus:shadow-[0_0_0_1px_#0071E3]"
                          />
                        </div>
                      </>
                    ) : (
                      <>
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                          <div className="space-y-1.5">
                            <label
                              htmlFor="mcp-stdio-args"
                              className="block text-xs font-medium text-[#1D1D1F]"
                            >
                              启动参数（空格分隔）
                            </label>
                            <input
                              id="mcp-stdio-args"
                              value={argsInput}
                              onChange={(e) => setArgsInput(e.target.value)}
                              placeholder="-y @modelcontextprotocol/server-github"
                              className="h-9 w-full rounded-[10px] border border-transparent bg-white px-3 font-mono text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:border-[#0071E3] focus:shadow-[0_0_0_1px_#0071E3]"
                            />
                          </div>
                          <div className="space-y-1.5">
                            <label
                              htmlFor="mcp-stdio-cwd"
                              className="block text-xs font-medium text-[#1D1D1F]"
                            >
                              工作目录（可选）
                            </label>
                            <input
                              id="mcp-stdio-cwd"
                              value={cwd}
                              onChange={(e) => setCwd(e.target.value)}
                              placeholder="留空默认中心 Hub 运行目录"
                              className="h-9 w-full rounded-[10px] border border-transparent bg-white px-3 font-mono text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:border-[#0071E3] focus:shadow-[0_0_0_1px_#0071E3]"
                            />
                          </div>
                        </div>

                        {existingEnvKeys.length > 0 && (
                          <div className="space-y-1.5">
                            <div className="flex items-center gap-1.5 text-[11px] font-medium text-[#424245]">
                              <Lock className="size-3 text-[#6E6E73]" />
                              <span>已保存环境变量（仅显示键名，点击标记删除）</span>
                            </div>
                            <div className="flex flex-wrap gap-1.5">
                              {existingEnvKeys.map((key) => {
                                const markedDelete = clearedEnvKeys.includes(key);
                                return (
                                  <button
                                    key={key}
                                    type="button"
                                    onClick={() => toggleClearedEnvKey(key)}
                                    className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-mono text-[11px] transition-colors ${
                                      markedDelete
                                        ? "bg-[#FFF1F0] text-[#D70015] line-through"
                                        : "bg-white text-[#424245] hover:bg-[#EBEBF0]"
                                    }`}
                                  >
                                    <span>{key}</span>
                                    <X className="size-3" />
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        )}

                        <div className="space-y-1.5">
                          <label
                            htmlFor="mcp-stdio-env"
                            className="block text-xs font-medium text-[#1D1D1F]"
                          >
                            {initialServer
                              ? "新增或覆盖环境变量（逐行 KEY=VALUE，留空保持原值）"
                              : "环境变量（可选，逐行 KEY=VALUE）"}
                          </label>
                          <textarea
                            id="mcp-stdio-env"
                            value={envInput}
                            onChange={(e) => setEnvInput(e.target.value)}
                            rows={3}
                            placeholder={"GITHUB_PERSONAL_ACCESS_TOKEN=ghp_...\nNODE_ENV=production"}
                            className="w-full resize-y rounded-[10px] border border-transparent bg-white px-3 py-2 font-mono text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:border-[#0071E3] focus:shadow-[0_0_0_1px_#0071E3]"
                          />
                        </div>
                      </>
                    )}

                    {/* Mount Policy, Scope & Timeout */}
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                      <div className="space-y-1.5">
                        <label className="block text-xs font-medium text-[#1D1D1F]">挂载策略</label>
                        <Select
                          value={mountMode}
                          onValueChange={(v) => setMountMode(v as McpMountMode)}
                        >
                          <SelectTrigger
                            aria-label="选择挂载策略"
                            className="h-9 w-full rounded-[10px] bg-white"
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="selected">按员工授权</SelectItem>
                            <SelectItem value="all">全员自动挂载</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>

                      <div className="space-y-1.5">
                        <label className="block text-xs font-medium text-[#1D1D1F]">可见范围</label>
                        <Select
                          value={scope}
                          onValueChange={(v) => setScope(v as McpServerScope)}
                        >
                          <SelectTrigger
                            aria-label="选择可见范围"
                            className="h-9 w-full rounded-[10px] bg-white"
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="global">全局共享</SelectItem>
                            <SelectItem value="workspace">仅当前项目</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>

                      <div className="space-y-1.5">
                        <label
                          htmlFor="mcp-timeout-ms"
                          className="block text-xs font-medium text-[#1D1D1F]"
                        >
                          超时（ms）
                        </label>
                        <input
                          id="mcp-timeout-ms"
                          type="number"
                          min={2000}
                          max={120000}
                          step={1000}
                          value={timeoutMsText}
                          onChange={(e) => setTimeoutMsText(e.target.value)}
                          className="num h-9 w-full rounded-[10px] border border-transparent bg-white px-3 font-mono text-xs text-[#1D1D1F] outline-none focus:border-[#0071E3] focus:shadow-[0_0_0_1px_#0071E3]"
                        />
                      </div>
                    </div>

                    {/* Read-Only Whitelist for 423 HUB_LOCKED */}
                    <div className="space-y-1.5">
                      <label
                        htmlFor="mcp-readonly-tools"
                        className="block text-xs font-medium text-[#1D1D1F]"
                      >
                        锁定只读白名单（可选，逗号或换行分隔）
                      </label>
                      <input
                        id="mcp-readonly-tools"
                        value={readOnlyToolsInput}
                        onChange={(e) => setReadOnlyToolsInput(e.target.value)}
                        placeholder="例如：list_issues, search_docs（Hub 紧急锁定时仍放行）"
                        className="h-9 w-full rounded-[10px] border border-transparent bg-white px-3 font-mono text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:border-[#0071E3] focus:shadow-[0_0_0_1px_#0071E3]"
                      />
                    </div>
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
                {submitting ? "保存中…" : initialServer ? "保存修改" : "添加服务"}
              </button>
            </div>
          </form>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
