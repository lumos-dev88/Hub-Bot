import { useMemo, useState } from "react";
import { ChevronDown } from "lucide-react";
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
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { Avatar, IconCheck } from "@/icons";
import type { McpServerView } from "@/features/mcp/api";
import {
  DEFAULT_NODE_FRAMEWORKS,
  type DetectedFramework,
  type EdgeNodeView,
} from "@/features/nodes/api";
import {
  AGENT_FRAMEWORKS,
  AVATAR_SHAPES,
  BOT_ROLE_TIERS,
  countBotAdvancedCustomizations,
  defaultFrameworkConfig,
  getModelOptionsForBot,
  type AgentFrameworkId,
  type BotConfig,
  type BotDraft,
  type BotFrameworkConfig,
  type BotRoleTier,
} from "./catalog";

interface BotModalProps {
  open: boolean;
  initialBot?: BotConfig | null;
  allBots?: BotConfig[];
  edgeNodes?: EdgeNodeView[];
  mcpServers?: McpServerView[];
  workspaceId?: string;
  defaultWorkingDir?: string;
  initialStep?: 1 | 2;
  onClose: () => void;
  onSave: (draft: BotDraft) => void;
}

const EMPTY_SELECT_SENTINEL = "__empty__";
const LOCAL_HOST_SENTINEL = "__local__";
const EMPTY_EDGE_NODES: EdgeNodeView[] = [];
const EMPTY_MCP_SERVERS_LIST: McpServerView[] = [];

const PRESET_SEEDS = [162, 42, 215, 285, 340, 125];

const STEPS: { id: 1 | 2; label: string }[] = [
  { id: 1, label: "1. 基本信息" },
  { id: 2, label: "2. Agent 框架与参数" },
];

export function BotModal(props: BotModalProps) {
  if (!props.open) return null;
  const clampedStep: 1 | 2 = props.initialStep === 2 ? 2 : 1;
  const formKey = `${props.initialBot?.id ?? "new"}-${clampedStep}`;
  return <BotModalContent key={formKey} {...props} initialStep={clampedStep} />;
}

function resolveEdgeFrameworks(node: EdgeNodeView): DetectedFramework[] {
  const detected = node.detectedFrameworks ?? [];
  if (detected.length === 0) return DEFAULT_NODE_FRAMEWORKS;
  const map = new Map<DetectedFramework["id"], DetectedFramework>();
  for (const fw of detected) {
    map.set(fw.id, fw);
  }
  if (!map.has("custom")) {
    map.set("custom", DEFAULT_NODE_FRAMEWORKS[2]!);
  }
  return Array.from(map.values());
}

function BotModalContent({
  initialBot,
  allBots = [],
  edgeNodes = EMPTY_EDGE_NODES,
  mcpServers = EMPTY_MCP_SERVERS_LIST,
  workspaceId = "ws-default",
  defaultWorkingDir,
  initialStep = 1,
  onClose,
  onSave,
}: BotModalProps & { initialStep: 1 | 2 }) {
  const [step, setStep] = useState<1 | 2>(initialStep);
  const [name, setName] = useState(() => initialBot?.name ?? "");
  const [description, setDescription] = useState(() => initialBot?.description ?? "");
  const [tier, setTier] = useState<BotRoleTier>(() => initialBot?.tier ?? "worker");
  const [roleTitle, setRoleTitle] = useState(() => initialBot?.roleTitle ?? "");
  const [reportsTo, setReportsTo] = useState(() => initialBot?.reportsTo ?? "");
  const [mcpServerIds, setMcpServerIds] = useState<string[]>(() =>
    initialBot?.mcpServerIds ? [...initialBot.mcpServerIds] : [],
  );
  const [targetNodeKey, setTargetNodeKey] = useState<string>(() =>
    initialBot?.executionHost?.kind === "edge"
      ? initialBot.executionHost.nodeId
      : LOCAL_HOST_SENTINEL,
  );
  const [framework, setFramework] = useState<AgentFrameworkId>(
    () => initialBot?.framework ?? "antigravity",
  );
  const [frameworkConfig, setFrameworkConfig] = useState<BotFrameworkConfig>(() => {
    if (initialBot) {
      return {
        model: initialBot.frameworkConfig.model,
        workingDir: initialBot.frameworkConfig.workingDir,
        skipPermissions: initialBot.frameworkConfig.skipPermissions,
        approvalMode: initialBot.frameworkConfig.approvalMode,
        endpointOrCommand: initialBot.frameworkConfig.endpointOrCommand,
      };
    }
    const base = defaultFrameworkConfig("antigravity");
    return defaultWorkingDir ? { ...base, workingDir: defaultWorkingDir } : base;
  });
  const [avatarSeed, setAvatarSeed] = useState<number>(
    () => initialBot?.avatarSeed ?? PRESET_SEEDS[Math.floor(Math.random() * PRESET_SEEDS.length)],
  );
  const [avatarShape, setAvatarShape] = useState<string>(
    () => initialBot?.avatarShape ?? AVATAR_SHAPES[Math.floor(Math.random() * AVATAR_SHAPES.length)],
  );
  const [customModelMode, setCustomModelMode] = useState<boolean>(() => {
    const m = initialBot?.frameworkConfig.model?.trim();
    if (!m || !initialBot) return false;
    const opts = getModelOptionsForBot(initialBot.framework, initialBot.availableModels);
    return !opts.some((o) => o.modelId === m);
  });
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [error, setError] = useState("");

  const isEditingEdgeBot = initialBot?.executionHost?.kind === "edge";
  const selectedEdgeNode =
    !initialBot && targetNodeKey !== LOCAL_HOST_SENTINEL
      ? edgeNodes.find((n) => n.id === targetNodeKey) ?? null
      : null;
  const edgeFrameworks = selectedEdgeNode ? resolveEdgeFrameworks(selectedEdgeNode) : [];

  const visibleMcpServers = useMemo(
    () =>
      mcpServers.filter(
        (s) =>
          s.enabled &&
          (s.scope === "global" || s.workspaceId === (initialBot?.workspaceId || workspaceId)),
      ),
    [mcpServers, initialBot?.workspaceId, workspaceId],
  );

  const explicitBoundMcpIds = mcpServerIds.filter((id) =>
    visibleMcpServers.some((s) => s.id === id && s.mountMode !== "all"),
  );

  const advancedCustomCount = countBotAdvancedCustomizations({
    framework,
    frameworkConfig,
    mcpServerIds: explicitBoundMcpIds,
    isEdge: Boolean(selectedEdgeNode),
  });

  const hasAdvancedFields = framework !== "custom" || visibleMcpServers.length > 0;

  function toggleMcpServerId(serverId: string) {
    setMcpServerIds((prev) =>
      prev.includes(serverId)
        ? prev.filter((id) => id !== serverId)
        : [...prev, serverId],
    );
  }

  function handleHostChange(nextHost: string) {
    setTargetNodeKey(nextHost);
    setError("");
    if (nextHost === LOCAL_HOST_SENTINEL) {
      const nextFw: AgentFrameworkId = framework === "opencode" ? "antigravity" : framework;
      setFramework(nextFw);
      const base = defaultFrameworkConfig(nextFw);
      setFrameworkConfig(defaultWorkingDir ? { ...base, workingDir: defaultWorkingDir } : base);
      return;
    }
    const target = edgeNodes.find((n) => n.id === nextHost);
    if (!target) return;
    const fws = resolveEdgeFrameworks(target);
    const preferred = fws.find((f) => f.available && f.id !== "custom") ?? fws[0];
    const nextFw: AgentFrameworkId = preferred?.id ?? "antigravity";
    setFramework(nextFw);
    setFrameworkConfig({ workingDir: "", model: frameworkConfig.model });
    setCustomModelMode(false);
  }

  function handleFrameworkSelect(next: AgentFrameworkId) {
    setFramework(next);
    if (selectedEdgeNode) {
      setFrameworkConfig((prev) => ({
        workingDir: prev.workingDir ?? "",
        model: prev.model,
        ...(next === "custom" ? { endpointOrCommand: prev.endpointOrCommand ?? "" } : {}),
      }));
      setCustomModelMode(false);
      return;
    }
    const base = defaultFrameworkConfig(next);
    setFrameworkConfig(
      !initialBot && defaultWorkingDir && next !== "custom"
        ? { ...base, workingDir: defaultWorkingDir }
        : base,
    );
    setCustomModelMode(false);
  }

  const modelOptions = getModelOptionsForBot(
    framework,
    initialBot?.framework === framework ? initialBot.availableModels : undefined,
  );
  const currentModelValue = frameworkConfig.model?.trim() ?? "";
  const modelSelectValue = customModelMode
    ? "__custom__"
    : currentModelValue && modelOptions.some((o) => o.modelId === currentModelValue)
      ? currentModelValue
      : "";

  function renderModelField() {
    if (framework === "custom") return null;
    return (
      <div className="flex flex-col gap-1.5">
        <label className="text-[11.5px] font-medium text-[#424245]">
          模型选择
          {framework === "antigravity" && initialBot?.currentModelId && !currentModelValue && (
            <span className="ml-1.5 font-normal text-[#86868B]">
              （当前默认：
              {modelOptions.find((o) => o.modelId === initialBot.currentModelId)?.name ??
                initialBot.currentModelId}
              ）
            </span>
          )}
        </label>
        <Select
          value={modelSelectValue || EMPTY_SELECT_SENTINEL}
          onValueChange={(val) => {
            if (val === "__custom__") {
              setCustomModelMode(true);
            } else {
              setCustomModelMode(false);
              setFrameworkConfig((prev) => ({
                ...prev,
                model: val === EMPTY_SELECT_SENTINEL ? undefined : val,
              }));
            }
          }}
        >
          <SelectTrigger
            aria-label="模型选择"
            className="h-[38px] w-full rounded-[9px] border border-[#D2D2D7] bg-white px-3 text-[13px] hover:bg-white"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={EMPTY_SELECT_SENTINEL}>跟随默认模型</SelectItem>
            {modelOptions.length > 0 && <SelectSeparator />}
            {modelOptions.map((opt) => (
              <SelectItem key={opt.modelId} value={opt.modelId}>
                {opt.name}
              </SelectItem>
            ))}
            <SelectSeparator />
            <SelectItem value="__custom__">自定义模型 ID…</SelectItem>
          </SelectContent>
        </Select>
        {customModelMode && (
          <Input
            value={frameworkConfig.model ?? ""}
            onChange={(e) => setFrameworkConfig((prev) => ({ ...prev, model: e.target.value }))}
            placeholder="输入完整模型 ID，例如 gemini-4-neon-high / claude-sonnet-4-6"
            className="font-mono"
          />
        )}
        <div className="text-[11px] text-[#86868B]">
          {framework === "antigravity"
            ? "仅修改模型时支持热切换，不重启 agy 会话。"
            : "留空则使用本机 CLI 默认模型配置。"}
        </div>
      </div>
    );
  }

  function handleSubmit() {
    if (!name.trim()) {
      setError("请先填写 Bot 名称");
      setStep(1);
      return;
    }
    if (selectedEdgeNode) {
      if (!selectedEdgeNode.online) {
        setError(`边缘设备「${selectedEdgeNode.name}」当前离线，无法直接创建员工`);
        setStep(2);
        return;
      }
      if (!frameworkConfig.workingDir?.trim()) {
        setError(`请填写目标设备「${selectedEdgeNode.name}」上的工作目录绝对路径`);
        setStep(2);
        return;
      }
      if (framework === "custom" && !frameworkConfig.endpointOrCommand?.trim()) {
        setError("自定义 ACP 框架必须填写可执行命令");
        setStep(2);
        return;
      }
    }
    onSave({
      name: name.trim(),
      description: description.trim(),
      tier,
      roleTitle: roleTitle.trim() || undefined,
      reportsTo: tier === "leader" ? "" : reportsTo.trim(),
      framework,
      frameworkConfig: selectedEdgeNode
        ? {
            workingDir: frameworkConfig.workingDir?.trim(),
            ...(frameworkConfig.model?.trim() ? { model: frameworkConfig.model.trim() } : {}),
            ...(framework === "custom" && frameworkConfig.endpointOrCommand?.trim()
              ? { endpointOrCommand: frameworkConfig.endpointOrCommand.trim() }
              : {}),
          }
        : frameworkConfig,
      ...(selectedEdgeNode ? { nodeKey: selectedEdgeNode.id } : {}),
      mcpServerIds,
      avatarSeed,
      avatarShape,
    });
    onClose();
  }

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogContent className="max-h-[88vh] w-[min(640px,94vw)]">
        <DialogHeader className="pr-12">
          <DialogTitle className="text-[16px]">
            {initialBot ? `编辑 Bot · ${initialBot.name}` : "创建新 Bot"}
          </DialogTitle>
          <DialogDescription>
            定义 Bot 身份与 Agent 框架；创建完成后在详情页绑定专属微信 / 钉钉 / 飞书 / DevTailor 渠道
          </DialogDescription>
        </DialogHeader>

        {/* Stepper via Radix Tabs */}
        <div className="shrink-0 border-b border-[#EBEBF0] bg-[#F5F5F7]/70 px-6 py-2.5">
          <Tabs
            value={String(step)}
            onValueChange={(val) => setStep(val === "2" ? 2 : 1)}
            className="gap-0"
          >
            <TabsList className="grid w-full grid-cols-2">
              {STEPS.map((s) => {
                const completed = step > s.id;
                return (
                  <TabsTrigger
                    key={s.id}
                    value={String(s.id)}
                    className="justify-between px-3 py-1.5"
                  >
                    <span>{s.label}</span>
                    {completed && <IconCheck size={12} />}
                  </TabsTrigger>
                );
              })}
            </TabsList>
          </Tabs>
        </div>

        <DialogBody className="py-5">
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          {step === 1 && (
            <div className="flex flex-col gap-4">
              <div className="flex items-center gap-4">
                <Avatar
                  ai={{ seed: avatarSeed, shape: avatarShape, name: name || "Bot" }}
                  size={56}
                  ring
                />
                <div className="flex flex-1 flex-col gap-2">
                  <div className="flex flex-wrap gap-1.5">
                    {PRESET_SEEDS.map((seed) => (
                      <button
                        key={seed}
                        type="button"
                        aria-label={`选择头像配色 ${seed}`}
                        onClick={() => setAvatarSeed(seed)}
                        style={{
                          background: `linear-gradient(135deg, hsl(${seed} 70% 58%) 0%, hsl(${(seed + 40) % 360} 65% 42%) 100%)`,
                        }}
                        className={`size-[22px] cursor-pointer rounded-full transition-shadow ${
                          avatarSeed === seed
                            ? "ring-2 ring-[#0071E3] ring-offset-2"
                            : "border border-black/10"
                        }`}
                      />
                    ))}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {AVATAR_SHAPES.map((shape) => (
                      <button
                        key={shape}
                        type="button"
                        onClick={() => setAvatarShape(shape)}
                        className={`cursor-pointer rounded-md border px-2 py-0.5 font-mono text-[11px] transition-colors ${
                          avatarShape === shape
                            ? "border-[#0071E3]/40 bg-[#EEF5FE] text-[#0066CC]"
                            : "border-[#E8E8ED] bg-[#F5F5F7] text-[#6E6E73] hover:text-[#1D1D1F]"
                        }`}
                      >
                        {shape}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <label className="text-[11.5px] font-medium text-[#424245]">Bot 名称 *</label>
                <Input
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    if (error) setError("");
                  }}
                  placeholder="例如：总架构领导人 / 前端负责人 / 测试回归员工"
                  autoFocus
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <label className="text-[11.5px] font-medium text-[#424245]">
                  三层蜂群层级（组织角色）
                </label>
                <div className="grid grid-cols-3 gap-2">
                  {BOT_ROLE_TIERS.map((opt) => {
                    const active = tier === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => {
                          setTier(opt.id);
                          if (opt.id === "leader") setReportsTo("");
                        }}
                        className={`flex cursor-pointer flex-col gap-0.5 rounded-[10px] border p-2.5 text-left transition-colors ${
                          active
                            ? "border-[#0071E3] bg-[#EEF5FE]"
                            : "border-[#E8E8ED] bg-[#F5F5F7] hover:bg-[#EBEBF0]/70"
                        }`}
                      >
                        <span className="text-xs font-semibold text-[#1D1D1F]">
                          {opt.label}
                        </span>
                        <span className="text-[10.5px] leading-snug text-[#6E6E73]">
                          {opt.hint}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div
                className={`grid gap-2.5 ${tier === "leader" ? "grid-cols-1" : "grid-cols-1 sm:grid-cols-2"}`}
              >
                <div className="flex flex-col gap-1.5">
                  <label className="text-[11.5px] font-medium text-[#424245]">
                    岗位头衔（可选）
                  </label>
                  <Input
                    value={roleTitle}
                    onChange={(e) => setRoleTitle(e.target.value)}
                    placeholder="如：全局总控 / 前端技术负责人 / UI 自动化员工"
                  />
                </div>
                {tier !== "leader" && (
                  <div className="flex flex-col gap-1.5">
                    <label className="text-[11.5px] font-medium text-[#424245]">
                      直属汇报上级（可选）
                    </label>
                    <Select
                      value={reportsTo || EMPTY_SELECT_SENTINEL}
                      onValueChange={(val) =>
                        setReportsTo(val === EMPTY_SELECT_SENTINEL ? "" : val)
                      }
                    >
                      <SelectTrigger
                        aria-label="直属汇报上级"
                        className="h-9 w-full rounded-lg border border-[#D2D2D7] bg-white px-3 text-[13px] hover:bg-white"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={EMPTY_SELECT_SENTINEL}>未指定直属上级</SelectItem>
                        {allBots.some((b) => b.id !== initialBot?.id) && <SelectSeparator />}
                        {allBots
                          .filter((b) => b.id !== initialBot?.id)
                          .map((b) => (
                            <SelectItem key={b.id} value={b.id}>
                              {b.name} (
                              {b.tier === "leader"
                                ? "L1 领导人"
                                : b.tier === "lead"
                                  ? "L2 负责人"
                                  : "L3 员工"}
                              )
                            </SelectItem>
                          ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
              </div>

              <div className="flex flex-col gap-1.5">
                <label className="text-[11.5px] font-medium text-[#424245]">
                  角色职责说明（可选）
                </label>
                <Textarea
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="一句话描述这个 Bot 负责什么任务或对应哪个项目"
                  rows={3}
                />
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="flex flex-col gap-4">
              {/* Execution Host Selector (only shown when paired edge nodes exist) */}
              {!initialBot && edgeNodes.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  <label className="text-[11.5px] font-medium text-[#424245]">运行设备</label>
                  <Select value={targetNodeKey} onValueChange={handleHostChange}>
                    <SelectTrigger
                      aria-label="运行设备"
                      className="h-9 w-full rounded-lg border border-[#D2D2D7] bg-white px-3 text-[13px] hover:bg-white"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={LOCAL_HOST_SENTINEL}>本机 Hub（当前设备）</SelectItem>
                      <SelectSeparator />
                      {edgeNodes.map((node) => (
                        <SelectItem
                          key={node.id}
                          value={node.id}
                          disabled={!node.online}
                        >
                          {node.name}
                          {node.os ? ` (${node.os})` : ""}
                          {node.online ? "" : " · 离线"}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <div className="text-[11px] text-[#86868B]">
                    {selectedEdgeNode
                      ? `将在边缘设备「${selectedEdgeNode.name}」自动拉起远程 Bot 并纳入本项目编织（统一邮箱/任务/同步群）。`
                      : "默认运行在本机 Hub；也可选择任意在线边缘设备直接入编。"}
                  </div>
                </div>
              )}

              {isEditingEdgeBot && (
                <div className="rounded-[10px] border border-[#E8E8ED] bg-[#F5F5F7] px-3 py-2 text-xs text-[#6E6E73]">
                  运行设备：
                  <strong className="font-semibold text-[#1D1D1F]">
                    {initialBot?.edgeHost?.nodeName ||
                      (initialBot?.executionHost?.kind === "edge"
                        ? initialBot.executionHost.nodeLabel || initialBot.executionHost.nodeId
                        : "边缘设备")}
                  </strong>
                  {initialBot?.edgeHost && !initialBot.edgeHost.online ? "（当前离线）" : ""}
                </div>
              )}

              {selectedEdgeNode ? (
                <>
                  <div className="grid grid-cols-2 gap-2.5">
                    {edgeFrameworks.map((fw) => {
                      const selected = framework === fw.id;
                      return (
                        <button
                          key={fw.id}
                          type="button"
                          onClick={() => handleFrameworkSelect(fw.id)}
                          className={`flex cursor-pointer flex-col gap-1.5 rounded-[12px] border p-3.5 text-left transition-colors ${
                            selected
                              ? "border-[#0071E3] bg-[#EEF5FE]"
                              : "border-[#E8E8ED] bg-[#F5F5F7] hover:bg-[#EBEBF0]/70"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[13.5px] font-semibold text-[#1D1D1F]">
                              {fw.label}
                            </span>
                            {fw.id !== "custom" && (
                              <Badge
                                variant={fw.available ? "info" : "secondary"}
                                className="text-[10px]"
                              >
                                {fw.available ? "已就绪" : "未探测到"}
                              </Badge>
                            )}
                          </div>
                          <span className="break-all font-mono text-[11px] leading-snug text-[#6E6E73]">
                            {fw.resolvedPath ||
                              (fw.command
                                ? `${fw.command} ${fw.args.join(" ")}`.trim()
                                : "自定义 ACP 启动命令")}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex flex-col gap-3 rounded-[12px] border border-[#E8E8ED] bg-[#F5F5F7] p-3.5">
                    <div className="text-xs font-semibold text-[#1D1D1F]">
                      远端设备参数（{selectedEdgeNode.name}）
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <label className="text-[11.5px] font-medium text-[#424245]">
                        目标设备工作目录（绝对路径）*
                      </label>
                      <Input
                        value={frameworkConfig.workingDir ?? ""}
                        onChange={(e) => {
                          setFrameworkConfig((prev) => ({
                            ...prev,
                            workingDir: e.target.value,
                          }));
                          if (error) setError("");
                        }}
                        placeholder={
                          selectedEdgeNode.os === "windows"
                            ? "例如：C:\\Users\\dev\\workspace\\app"
                            : "例如：/Users/dev/workspace/app"
                        }
                        className="font-mono"
                      />
                    </div>
                    {framework === "custom" && (
                      <div className="flex flex-col gap-1.5">
                        <label className="text-[11.5px] font-medium text-[#424245]">
                          自定义 ACP 可执行命令 *
                        </label>
                        <Input
                          value={frameworkConfig.endpointOrCommand ?? ""}
                          onChange={(e) =>
                            setFrameworkConfig((prev) => ({
                              ...prev,
                              endpointOrCommand: e.target.value,
                            }))
                          }
                          placeholder="/usr/local/bin/my-acp-agent"
                          className="font-mono"
                        />
                      </div>
                    )}
                  </div>
                </>
              ) : (
                <>
                  <div className="grid grid-cols-2 gap-2.5">
                    {AGENT_FRAMEWORKS.filter(
                      (fw) => fw.id !== "opencode" || framework === "opencode",
                    ).map((fw) => {
                      const selected = framework === fw.id;
                      return (
                        <button
                          key={fw.id}
                          type="button"
                          onClick={() => handleFrameworkSelect(fw.id)}
                          className={`flex cursor-pointer flex-col gap-1.5 rounded-[12px] border p-3.5 text-left transition-colors ${
                            selected
                              ? "border-[#0071E3] bg-[#EEF5FE]"
                              : "border-[#E8E8ED] bg-[#F5F5F7] hover:bg-[#EBEBF0]/70"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[13.5px] font-semibold text-[#1D1D1F]">
                              {fw.name}
                            </span>
                            <Badge variant="outline" className="bg-white font-mono text-[10px]">
                              {fw.badge}
                            </Badge>
                          </div>
                          <span className="text-[11.5px] leading-relaxed text-[#6E6E73]">
                            {fw.tagline}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex flex-col gap-3 rounded-[12px] border border-[#E8E8ED] bg-[#F5F5F7] p-3.5">
                    <div className="text-xs font-semibold text-[#1D1D1F]">核心工作区配置</div>

                    {framework === "custom" ? (
                      <>
                        <div className="flex flex-col gap-1.5">
                          <label className="text-[11.5px] font-medium text-[#424245]">
                            ACP 启动命令或 Webhook 地址
                          </label>
                          <Input
                            value={frameworkConfig.endpointOrCommand ?? ""}
                            onChange={(e) =>
                              setFrameworkConfig((prev) => ({
                                ...prev,
                                endpointOrCommand: e.target.value,
                              }))
                            }
                            placeholder="http://127.0.0.1:8080/hook 或 bun run my-agent.ts"
                            className="font-mono"
                          />
                        </div>
                        <div className="flex flex-col gap-1.5">
                          <label className="text-[11.5px] font-medium text-[#424245]">
                            工作目录（可选）
                          </label>
                          <Input
                            value={frameworkConfig.workingDir ?? ""}
                            onChange={(e) =>
                              setFrameworkConfig((prev) => ({
                                ...prev,
                                workingDir: e.target.value,
                              }))
                            }
                            placeholder="~/代码"
                            className="font-mono"
                          />
                        </div>
                      </>
                    ) : (
                      <div className="flex flex-col gap-1.5">
                        <label className="text-[11.5px] font-medium text-[#424245]">
                          项目工作目录{framework === "antigravity" ? "（传给 `agy acp`）" : ""}
                        </label>
                        <Input
                          value={frameworkConfig.workingDir ?? ""}
                          onChange={(e) =>
                            setFrameworkConfig((prev) => ({
                              ...prev,
                              workingDir: e.target.value,
                            }))
                          }
                          placeholder={
                            framework === "codex"
                              ? "~/代码/project"
                              : "~/代码（留空默认主目录）"
                          }
                          className="font-mono"
                        />
                      </div>
                    )}
                  </div>
                </>
              )}

              {/* HUB-33: Default-collapsed Advanced Settings Disclosure via Radix Collapsible */}
              {hasAdvancedFields && (
                <Collapsible
                  open={advancedOpen}
                  onOpenChange={setAdvancedOpen}
                  className="overflow-hidden rounded-[12px] border border-[#E8E8ED] bg-[#F5F5F7]"
                >
                  <CollapsibleTrigger asChild>
                    <button
                      type="button"
                      className="flex w-full cursor-pointer items-center justify-between gap-3 px-3.5 py-3 text-left transition-colors hover:bg-[#EBEBF0]/60"
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-semibold tracking-normal text-[#1D1D1F]">
                          高级设置
                        </div>
                        <div className="mt-0.5 text-[11px] tracking-normal text-[#6E6E73]">
                          {selectedEdgeNode
                            ? "模型覆盖与外部 MCP Server 授权"
                            : "模型选择、工具权限策略与外部 MCP 授权"}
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
                    <div className="flex flex-col gap-3 border-t border-[#E8E8ED] px-3.5 pb-3.5 pt-3">
                      {selectedEdgeNode ? (
                        <div className="flex flex-col gap-1.5">
                          <label className="text-[11.5px] font-medium text-[#424245]">
                            模型 ID（可选）
                          </label>
                          <Input
                            value={frameworkConfig.model ?? ""}
                            onChange={(e) =>
                              setFrameworkConfig((prev) => ({ ...prev, model: e.target.value }))
                            }
                            placeholder="留空跟随目标设备默认模型"
                            className="font-mono"
                          />
                        </div>
                      ) : (
                        <>
                          {renderModelField()}

                          {(framework === "antigravity" || framework === "claude-code") && (
                            <label className="flex cursor-pointer items-center gap-2.5 rounded-[9px] border border-[#D2D2D7] bg-white px-3 py-2 text-[12.5px] text-[#1D1D1F]">
                              <Checkbox
                                checked={Boolean(frameworkConfig.skipPermissions)}
                                onCheckedChange={(checked) =>
                                  setFrameworkConfig((prev) => ({
                                    ...prev,
                                    skipPermissions: checked === true,
                                  }))
                                }
                              />
                              <span>
                                自动允许工具调用（启动参数加{" "}
                                <code className="font-mono text-xs">
                                  --dangerously-skip-permissions
                                </code>
                                ）
                              </span>
                            </label>
                          )}

                          {framework === "codex" && (
                            <div className="flex flex-col gap-1.5">
                              <label className="text-[11.5px] font-medium text-[#424245]">
                                审批策略
                              </label>
                              <Select
                                value={frameworkConfig.approvalMode ?? "ask"}
                                onValueChange={(val) =>
                                  setFrameworkConfig((prev) => ({
                                    ...prev,
                                    approvalMode: val as BotFrameworkConfig["approvalMode"],
                                  }))
                                }
                              >
                                <SelectTrigger
                                  aria-label="审批策略"
                                  className="h-9 w-full rounded-lg border border-[#D2D2D7] bg-white px-3 text-[13px] hover:bg-white"
                                >
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="ask">高风险操作需确认</SelectItem>
                                  <SelectItem value="auto">沙箱内自动执行</SelectItem>
                                </SelectContent>
                              </Select>
                            </div>
                          )}
                        </>
                      )}

                      {/* External MCP Server Authorization (shared by both local and edge employees) */}
                      {visibleMcpServers.length > 0 && (
                        <div className="flex flex-col gap-2">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-[#1D1D1F]">
                              外部 MCP Server 授权
                            </span>
                            <span className="text-[11px] text-[#86868B]">
                              经中心统一网关聚合下发，本机与边缘员工共用
                            </span>
                          </div>
                          <div className="flex flex-col gap-1.5">
                            {visibleMcpServers.map((srv) => {
                              const isAutoAll = srv.mountMode === "all";
                              const isChecked = isAutoAll || mcpServerIds.includes(srv.id);
                              return (
                                <label
                                  key={srv.id}
                                  className={`flex items-center justify-between gap-2.5 rounded-[9px] border border-[#E8E8ED] bg-white px-2.5 py-2 ${
                                    isAutoAll ? "cursor-default" : "cursor-pointer"
                                  }`}
                                >
                                  <div className="flex min-w-0 items-center gap-2">
                                    <Checkbox
                                      checked={isChecked}
                                      disabled={isAutoAll}
                                      onCheckedChange={() => {
                                        if (!isAutoAll) toggleMcpServerId(srv.id);
                                      }}
                                    />
                                    <div className="min-w-0">
                                      <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-[#1D1D1F]">
                                        <span>{srv.name}</span>
                                        <span className="font-mono text-[10px] text-[#86868B]">
                                          {srv.transport.toUpperCase()} · {srv.runtime.toolCount}{" "}
                                          工具
                                        </span>
                                      </div>
                                      {srv.description && (
                                        <div className="mt-0.5 text-[11px] text-[#6E6E73]">
                                          {srv.description}
                                        </div>
                                      )}
                                    </div>
                                  </div>
                                  {isAutoAll && (
                                    <Badge variant="info" className="shrink-0 text-[10.5px]">
                                      全员自动挂载
                                    </Badge>
                                  )}
                                </label>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  </CollapsibleContent>
                </Collapsible>
              )}
            </div>
          )}
        </DialogBody>

        <DialogFooter className="sm:justify-between">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={step === 1 ? onClose : () => setStep(1)}
            className="rounded-full px-4"
          >
            {step === 1 ? "取消" : "上一步"}
          </Button>

          <div className="flex items-center gap-2">
            {step === 1 ? (
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  if (!name.trim()) {
                    setError("请先填写 Bot 名称");
                    return;
                  }
                  setStep(2);
                }}
                className="rounded-full px-5"
              >
                下一步
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                onClick={handleSubmit}
                className="rounded-full px-5"
              >
                {initialBot ? "保存修改" : "完成创建"}
              </Button>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
