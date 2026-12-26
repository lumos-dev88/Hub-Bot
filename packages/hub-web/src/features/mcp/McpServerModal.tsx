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
import { ChevronDown, Lock, X } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  Dialog,
  DialogBody,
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
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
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
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogContent
        closeLabel="关闭弹窗"
        closeDisabled={submitting}
        className="max-h-[88vh] w-[min(580px,92vw)]"
      >
        <DialogHeader className="py-5 pr-12">
          <DialogTitle className="text-[17px]">
            {initialServer ? `编辑 MCP Server · ${initialServer.name}` : "添加外部 MCP Server"}
          </DialogTitle>
          <DialogDescription>
            凭证仅保存在中心 Hub 本地加密权限目录，永不回显明文、永不下发至边缘设备。
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
          <DialogBody className="py-5">
            {/* Transport Segmented Control via Radix Tabs */}
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-medium text-[#1D1D1F]">传输协议</label>
              <Tabs
                value={transport}
                onValueChange={(v) => {
                  setTransport(v as McpTransportType);
                  setError(null);
                }}
                className="gap-0"
              >
                <TabsList className="grid w-full grid-cols-2">
                  <TabsTrigger value="http" className="h-8">
                    HTTP (Streamable HTTP)
                  </TabsTrigger>
                  <TabsTrigger value="stdio" className="h-8">
                    STDIO (中心本地子进程)
                  </TabsTrigger>
                </TabsList>
              </Tabs>
            </div>

            {/* Name & Description */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="mcp-server-name"
                  className="text-xs font-medium text-[#1D1D1F]"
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
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="mcp-server-desc"
                  className="text-xs font-medium text-[#1D1D1F]"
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
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="mcp-http-url"
                  className="text-xs font-medium text-[#1D1D1F]"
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
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="mcp-stdio-cmd"
                  className="text-xs font-medium text-[#1D1D1F]"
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

            {/* HUB-33: Default-Collapsed Advanced Settings Disclosure via Radix Collapsible */}
            <Collapsible
              open={advancedOpen}
              onOpenChange={setAdvancedOpen}
              className="overflow-hidden rounded-[14px] border border-[#E8E8ED] bg-[#F5F5F7]"
            >
              <CollapsibleTrigger asChild>
                <button
                  type="button"
                  className="flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-[#EBEBF0]/70"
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
                      <Badge variant="info" className="num text-[11px]">
                        已自定义 · {advancedCustomCount} 项
                      </Badge>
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
              </CollapsibleTrigger>

              <CollapsibleContent>
                <div className="flex flex-col gap-4 border-t border-[#E8E8ED] p-4">
                  {transport === "http" ? (
                    <>
                      {existingHeaderKeys.length > 0 && (
                        <div className="flex flex-col gap-1.5">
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
                                  className={`inline-flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-0.5 font-mono text-[11px] transition-colors ${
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

                      <div className="flex flex-col gap-1.5">
                        <label
                          htmlFor="mcp-http-headers"
                          className="text-xs font-medium text-[#1D1D1F]"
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
                        <div className="flex flex-col gap-1.5">
                          <label
                            htmlFor="mcp-stdio-args"
                            className="text-xs font-medium text-[#1D1D1F]"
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
                        <div className="flex flex-col gap-1.5">
                          <label
                            htmlFor="mcp-stdio-cwd"
                            className="text-xs font-medium text-[#1D1D1F]"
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
                        <div className="flex flex-col gap-1.5">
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
                                  className={`inline-flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-0.5 font-mono text-[11px] transition-colors ${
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

                      <div className="flex flex-col gap-1.5">
                        <label
                          htmlFor="mcp-stdio-env"
                          className="text-xs font-medium text-[#1D1D1F]"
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
                    <div className="flex flex-col gap-1.5">
                      <label className="text-xs font-medium text-[#1D1D1F]">挂载策略</label>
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

                    <div className="flex flex-col gap-1.5">
                      <label className="text-xs font-medium text-[#1D1D1F]">可见范围</label>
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

                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor="mcp-timeout-ms"
                        className="text-xs font-medium text-[#1D1D1F]"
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
                  <div className="flex flex-col gap-1.5">
                    <label
                      htmlFor="mcp-readonly-tools"
                      className="text-xs font-medium text-[#1D1D1F]"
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
              </CollapsibleContent>
            </Collapsible>

            {error && (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
          </DialogBody>

          <DialogFooter className="py-4">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={onClose}
              className="h-9 rounded-full bg-[#E8E8ED] px-4 hover:bg-[#DCDCE2]"
            >
              取消
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={submitting}
              className="h-9 rounded-full px-5"
            >
              {submitting ? "保存中…" : initialServer ? "保存修改" : "添加服务"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
