import React, { useState } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { X } from "lucide-react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Avatar, IconCheck } from "@/icons";
import {
  AGENT_FRAMEWORKS,
  AVATAR_SHAPES,
  BOT_ROLE_TIERS,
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
  defaultWorkingDir?: string;
  initialStep?: 1 | 2;
  onClose: () => void;
  onSave: (draft: BotDraft) => void;
}

const EMPTY_SELECT_SENTINEL = "__empty__";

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

function BotModalContent({
  initialBot,
  allBots = [],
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
  const [error, setError] = useState("");

  function handleFrameworkSelect(next: AgentFrameworkId) {
    setFramework(next);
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
      <div>
        <label style={labelStyle}>
          模型选择
          {framework === "antigravity" && initialBot?.currentModelId && !currentModelValue && (
            <span style={{ marginLeft: 6, fontWeight: 400, color: "var(--text-3)" }}>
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
          <input
            value={frameworkConfig.model ?? ""}
            onChange={(e) => setFrameworkConfig((prev) => ({ ...prev, model: e.target.value }))}
            placeholder="输入完整模型 ID，例如 gemini-4-neon-high / claude-sonnet-4-6"
            style={{ ...inputStyle, marginTop: 8, fontFamily: "var(--mono)" }}
          />
        )}
        <div style={{ marginTop: 5, fontSize: 11, color: "var(--text-3)" }}>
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
    onSave({
      name: name.trim(),
      description: description.trim(),
      tier,
      roleTitle: roleTitle.trim() || undefined,
      reportsTo: tier === "leader" ? "" : reportsTo.trim(),
      framework,
      frameworkConfig,
      avatarSeed,
      avatarShape,
    });
    onClose();
  }

  return (
    <DialogPrimitive.Root
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/30 backdrop-blur-sm data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content
          style={{
            width: "min(640px, 94vw)",
            maxHeight: "88vh",
            display: "flex",
            flexDirection: "column",
            borderRadius: 22,
            background: "var(--bg)",
            boxShadow: "var(--sh-modal)",
            overflow: "hidden",
          }}
          className="fixed left-1/2 top-1/2 z-50 -translate-x-1/2 -translate-y-1/2 outline-none"
        >
          <div
            style={{
              padding: "18px 22px 14px",
              borderBottom: "1px solid var(--border-soft)",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <div>
              <DialogPrimitive.Title
                style={{ fontSize: 16, fontWeight: 600, color: "var(--text-0)" }}
              >
                {initialBot ? `编辑 Bot · ${initialBot.name}` : "创建新 Bot"}
              </DialogPrimitive.Title>
              <DialogPrimitive.Description
                style={{ fontSize: 12, color: "var(--text-3)", marginTop: 2 }}
              >
                定义 Bot 身份与 Agent 框架；创建完成后在详情页绑定专属微信 / 钉钉 / 飞书 / DevTailor 渠道
              </DialogPrimitive.Description>
            </div>
            <DialogPrimitive.Close
              aria-label="关闭"
              className="p-1 text-[#86868B] transition-colors hover:text-[#1D1D1F]"
            >
              <X className="size-4" />
            </DialogPrimitive.Close>
          </div>

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(2, 1fr)",
            gap: 8,
            padding: "12px 22px",
            borderBottom: "1px solid var(--border-subtle)",
            background: "var(--bg-2)",
          }}
        >
          {STEPS.map((s) => {
            const active = step === s.id;
            const completed = step > s.id;
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => setStep(s.id)}
                style={{
                  padding: "8px 10px",
                  borderRadius: 9,
                  fontSize: 12,
                  fontWeight: active ? 600 : 500,
                  textAlign: "left",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  color: active ? "var(--text-0)" : completed ? "var(--indigo-soft)" : "var(--text-3)",
                  background: active ? "var(--indigo-bg)" : "transparent",
                  border: active ? "1px solid var(--indigo-border)" : "1px solid var(--border-soft)",
                }}
              >
                <span>{s.label}</span>
                {completed && <IconCheck size={12} />}
              </button>
            );
          })}
        </div>

        <div style={{ padding: "20px 22px", overflowY: "auto", flex: 1 }}>
          {error && (
            <div
              style={{
                marginBottom: 14,
                padding: "9px 12px",
                borderRadius: 9,
                background: "rgba(248,113,113,0.12)",
                border: "1px solid rgba(248,113,113,0.3)",
                color: "var(--red)",
                fontSize: 12,
              }}
            >
              {error}
            </div>
          )}

          {step === 1 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
                <Avatar ai={{ seed: avatarSeed, shape: avatarShape, name: name || "Bot" }} size={56} ring />
                <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {PRESET_SEEDS.map((seed) => (
                      <button
                        key={seed}
                        type="button"
                        onClick={() => setAvatarSeed(seed)}
                        style={{
                          width: 22,
                          height: 22,
                          borderRadius: "50%",
                          background: `linear-gradient(135deg, hsl(${seed} 70% 58%) 0%, hsl(${(seed + 40) % 360} 65% 42%) 100%)`,
                          border: avatarSeed === seed ? "2px solid var(--blue)" : "1px solid rgba(0,0,0,0.12)",
                          boxShadow: avatarSeed === seed ? "0 0 0 2px #ffffff inset" : "none",
                        }}
                      />
                    ))}
                  </div>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {AVATAR_SHAPES.map((shape) => (
                      <button
                        key={shape}
                        type="button"
                        onClick={() => setAvatarShape(shape)}
                        style={{
                          padding: "3px 8px",
                          borderRadius: 6,
                          fontSize: 11,
                          fontFamily: "var(--mono)",
                          color: avatarShape === shape ? "var(--text-0)" : "var(--text-3)",
                          background: avatarShape === shape ? "var(--info-bg)" : "var(--bg-2)",
                          border:
                            avatarShape === shape
                              ? "1px solid var(--indigo-border)"
                              : "1px solid var(--border-soft)",
                        }}
                      >
                        {shape}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div>
                <label style={labelStyle}>Bot 名称 *</label>
                <input
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    if (error) setError("");
                  }}
                  placeholder="例如：总架构领导人 / 前端负责人 / 测试回归员工"
                  style={inputStyle}
                  autoFocus
                />
              </div>

              <div>
                <label style={labelStyle}>三层蜂群层级（组织角色）</label>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 8 }}>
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
                        style={{
                          padding: "9px 10px",
                          borderRadius: 10,
                          textAlign: "left",
                          background: active ? "var(--info-bg)" : "var(--bg-2)",
                          border: active ? "1px solid var(--indigo-border)" : "1px solid var(--border-soft)",
                          display: "flex",
                          flexDirection: "column",
                          gap: 3,
                        }}
                      >
                        <span style={{ fontSize: 12, fontWeight: 600, color: "var(--text-0)" }}>
                          {opt.label}
                        </span>
                        <span style={{ fontSize: 10.5, color: "var(--text-3)", lineHeight: 1.4 }}>
                          {opt.hint}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: tier === "leader" ? "1fr" : "1fr 1fr", gap: 10 }}>
                <div>
                  <label style={labelStyle}>岗位头衔（可选）</label>
                  <input
                    value={roleTitle}
                    onChange={(e) => setRoleTitle(e.target.value)}
                    placeholder="如：全局总控 / 前端技术负责人 / UI 自动化员工"
                    style={inputStyle}
                  />
                </div>
                {tier !== "leader" && (
                  <div>
                    <label style={labelStyle}>直属汇报上级（可选）</label>
                    <Select
                      value={reportsTo || EMPTY_SELECT_SENTINEL}
                      onValueChange={(val) =>
                        setReportsTo(val === EMPTY_SELECT_SENTINEL ? "" : val)
                      }
                    >
                      <SelectTrigger
                        aria-label="直属汇报上级"
                        className="h-[38px] w-full rounded-[9px] border border-[#D2D2D7] bg-white px-3 text-[13px] hover:bg-white"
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

              <div>
                <label style={labelStyle}>角色职责说明（可选）</label>
                <textarea
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="一句话描述这个 Bot 负责什么任务或对应哪个项目"
                  rows={3}
                  style={{ ...inputStyle, resize: "vertical", minHeight: 74 }}
                />
              </div>
            </div>
          )}

          {step === 2 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(2, 1fr)", gap: 10 }}>
                {AGENT_FRAMEWORKS.map((fw) => {
                  const selected = framework === fw.id;
                  return (
                    <button
                      key={fw.id}
                      type="button"
                      onClick={() => handleFrameworkSelect(fw.id)}
                      style={{
                        padding: "13px 14px",
                        borderRadius: 12,
                        textAlign: "left",
                        background: selected ? "var(--info-bg)" : "var(--bg-2)",
                        border: selected ? "1px solid var(--indigo-border)" : "1px solid var(--border-soft)",
                        display: "flex",
                        flexDirection: "column",
                        gap: 6,
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                        <span style={{ fontSize: 13.5, fontWeight: 600, color: "var(--text-0)" }}>
                          {fw.name}
                        </span>
                        <span
                          style={{
                            fontSize: 10,
                            fontFamily: "var(--mono)",
                            padding: "2px 6px",
                            borderRadius: 5,
                            color: fw.accent,
                            background: "var(--bg)",
                            border: "1px solid var(--border-soft)",
                          }}
                        >
                          {fw.badge}
                        </span>
                      </div>
                      <span style={{ fontSize: 11.5, color: "var(--text-3)", lineHeight: 1.5 }}>
                        {fw.tagline}
                      </span>
                    </button>
                  );
                })}
              </div>

              <div
                style={{
                  padding: 14,
                  borderRadius: 12,
                  background: "var(--bg-2)",
                  border: "1px solid var(--border-soft)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 12,
                }}
              >
                <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-1)" }}>框架参数配置</div>

                {(framework === "antigravity" || framework === "claude-code") && (
                  <>
                    {renderModelField()}
                    <div>
                      <label style={labelStyle}>
                        项目工作目录{framework === "antigravity" ? "（传给 `agy acp`）" : ""}
                      </label>
                      <input
                        value={frameworkConfig.workingDir ?? ""}
                        onChange={(e) =>
                          setFrameworkConfig((prev) => ({ ...prev, workingDir: e.target.value }))
                        }
                        placeholder="~/代码（留空默认主目录）"
                        style={{ ...inputStyle, fontFamily: "var(--mono)" }}
                      />
                    </div>
                    <label
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 10,
                        padding: "9px 11px",
                        borderRadius: 9,
                        background: "var(--bg-1)",
                        border: "1px solid var(--border)",
                        cursor: "pointer",
                        fontSize: 12.5,
                        color: "var(--text-1)",
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={Boolean(frameworkConfig.skipPermissions)}
                        onChange={(e) =>
                          setFrameworkConfig((prev) => ({ ...prev, skipPermissions: e.target.checked }))
                        }
                      />
                      <span>
                        自动允许工具调用（启动参数加 <code>--dangerously-skip-permissions</code>）
                      </span>
                    </label>
                  </>
                )}

                {framework === "codex" && (
                  <>
                    {renderModelField()}
                    <div>
                      <label style={labelStyle}>项目工作目录</label>
                      <input
                        value={frameworkConfig.workingDir ?? ""}
                        onChange={(e) =>
                          setFrameworkConfig((prev) => ({ ...prev, workingDir: e.target.value }))
                        }
                        placeholder="~/代码/project"
                        style={{ ...inputStyle, fontFamily: "var(--mono)" }}
                      />
                    </div>
                    <div>
                      <label style={labelStyle}>审批策略</label>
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
                          className="h-[38px] w-full rounded-[9px] border border-[#D2D2D7] bg-white px-3 text-[13px] hover:bg-white"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="ask">高风险操作需确认</SelectItem>
                          <SelectItem value="auto">沙箱内自动执行</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </>
                )}

                {framework === "custom" && (
                  <>
                    <div>
                      <label style={labelStyle}>ACP 启动命令或 Webhook 地址</label>
                      <input
                        value={frameworkConfig.endpointOrCommand ?? ""}
                        onChange={(e) =>
                          setFrameworkConfig((prev) => ({
                            ...prev,
                            endpointOrCommand: e.target.value,
                          }))
                        }
                        placeholder="http://127.0.0.1:8080/hook 或 bun run my-agent.ts"
                        style={{ ...inputStyle, fontFamily: "var(--mono)" }}
                      />
                    </div>
                    <div>
                      <label style={labelStyle}>工作目录（可选）</label>
                      <input
                        value={frameworkConfig.workingDir ?? ""}
                        onChange={(e) =>
                          setFrameworkConfig((prev) => ({ ...prev, workingDir: e.target.value }))
                        }
                        placeholder="~/代码"
                        style={{ ...inputStyle, fontFamily: "var(--mono)" }}
                      />
                    </div>
                  </>
                )}
              </div>
            </div>
          )}
        </div>

        <div
          style={{
            padding: "14px 22px",
            borderTop: "1px solid var(--border-soft)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <button
            type="button"
            onClick={step === 1 ? onClose : () => setStep(1)}
            className="hoverable"
            style={{
              padding: "7px 14px",
              borderRadius: 8,
              fontSize: 12.5,
              color: "var(--text-2)",
              border: "1px solid var(--border-soft)",
            }}
          >
            {step === 1 ? "取消" : "上一步"}
          </button>

          <div style={{ display: "flex", gap: 8 }}>
            {step === 1 ? (
              <button
                type="button"
                onClick={() => {
                  if (!name.trim()) {
                    setError("请先填写 Bot 名称");
                    return;
                  }
                  setStep(2);
                }}
                style={{
                  padding: "7px 16px",
                  borderRadius: 8,
                  fontSize: 12.5,
                  fontWeight: 500,
                  color: "white",
                  background: "var(--indigo)",
                }}
              >
                下一步
              </button>
            ) : (
              <button
                type="button"
                onClick={handleSubmit}
                style={{
                  padding: "7px 18px",
                  borderRadius: 980,
                  fontSize: 12.5,
                  fontWeight: 600,
                  color: "white",
                  background: "var(--blue)",
                }}
              >
                {initialBot ? "保存修改" : "完成创建"}
              </button>
            )}
          </div>
        </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

const labelStyle: React.CSSProperties = {
  display: "block",
  fontSize: 11.5,
  color: "var(--text-2)",
  marginBottom: 6,
  fontWeight: 500,
};

const inputStyle: React.CSSProperties = {
  width: "100%",
  padding: "9px 11px",
  borderRadius: 9,
  background: "var(--bg-1)",
  border: "1px solid var(--border)",
  color: "var(--text-0)",
  fontSize: 13,
  outline: "none",
};
