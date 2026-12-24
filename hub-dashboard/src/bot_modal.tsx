import React, { useEffect, useState } from "react";
import { Avatar, IconCheck } from "./icons";
import type { DesignChannel } from "./adapter";
import {
  AGENT_FRAMEWORKS,
  AVATAR_SHAPES,
  defaultFrameworkConfig,
  getModelOptionsForBot,
  type AgentFrameworkId,
  type BotConfig,
  type BotDraft,
  type BotFrameworkConfig,
} from "./bot_store";

interface BotModalProps {
  open: boolean;
  initialBot?: BotConfig | null;
  initialStep?: 1 | 2 | 3;
  hubChannels: DesignChannel[];
  onClose: () => void;
  onSave: (draft: BotDraft) => void;
}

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
  initialStep = 1,
  onClose,
  onSave,
}: BotModalProps & { initialStep: 1 | 2 }) {
  const [step, setStep] = useState<1 | 2>(initialStep);
  const [name, setName] = useState(() => initialBot?.name ?? "");
  const [description, setDescription] = useState(() => initialBot?.description ?? "");
  const [framework, setFramework] = useState<AgentFrameworkId>(() => initialBot?.framework ?? "antigravity");
  const [frameworkConfig, setFrameworkConfig] = useState<BotFrameworkConfig>(() =>
    initialBot ? { ...initialBot.frameworkConfig } : defaultFrameworkConfig("antigravity"),
  );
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

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  function handleFrameworkSelect(next: AgentFrameworkId) {
    setFramework(next);
    setFrameworkConfig(defaultFrameworkConfig(next));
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
              （当前默认：{modelOptions.find((o) => o.modelId === initialBot.currentModelId)?.name ?? initialBot.currentModelId}）
            </span>
          )}
        </label>
        <select
          value={modelSelectValue}
          onChange={(e) => {
            const val = e.target.value;
            if (val === "__custom__") {
              setCustomModelMode(true);
            } else {
              setCustomModelMode(false);
              setFrameworkConfig((prev) => ({ ...prev, model: val || undefined }));
            }
          }}
          style={inputStyle}
        >
          <option value="">跟随默认模型</option>
          {modelOptions.map((opt) => (
            <option key={opt.modelId} value={opt.modelId}>
              {opt.name}
            </option>
          ))}
          <option value="__custom__">自定义模型 ID…</option>
        </select>
        {customModelMode && (
          <input
            value={frameworkConfig.model ?? ""}
            onChange={(e) =>
              setFrameworkConfig((prev) => ({ ...prev, model: e.target.value }))
            }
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
      framework,
      frameworkConfig,
      channels: initialBot?.channels ?? [],
      avatarSeed,
      avatarShape,
    });
    onClose();
  }

  return (
    <div
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 100,
        background: "rgba(4, 4, 8, 0.72)",
        backdropFilter: "blur(6px)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 20,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "min(640px, 100%)",
          maxHeight: "88vh",
          display: "flex",
          flexDirection: "column",
          borderRadius: 18,
          background: "linear-gradient(180deg, #14141d 0%, #0d0d14 100%)",
          border: "1px solid var(--border-strong)",
          boxShadow: "0 24px 80px rgba(0,0,0,0.55)",
          overflow: "hidden",
        }}
      >
        {/* Header */}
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
            <div style={{ fontSize: 16, fontWeight: 600, color: "var(--text-0)" }}>
              {initialBot ? `编辑 Bot · ${initialBot.name}` : "创建新 Bot"}
            </div>
            <div style={{ fontSize: 12, color: "var(--text-3)", marginTop: 2 }}>
              定义 Bot 身份与 Agent 框架；创建完成后在详情页绑定专属微信 / DevTailor 等渠道
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="hoverable"
            style={{
              width: 28,
              height: 28,
              borderRadius: 7,
              color: "var(--text-3)",
              fontSize: 16,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            ×
          </button>
        </div>

        {/* Stepper */}
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(2, 1fr)",
            gap: 8,
            padding: "12px 22px",
            borderBottom: "1px solid var(--border-subtle)",
            background: "rgba(255,255,255,0.015)",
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

        {/* Body */}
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
                          border: avatarSeed === seed ? "2px solid white" : "1px solid rgba(255,255,255,0.15)",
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
                          background: avatarShape === shape ? "var(--indigo-bg)" : "rgba(255,255,255,0.03)",
                          border: avatarShape === shape ? "1px solid var(--indigo-border)" : "1px solid var(--border-soft)",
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
                  placeholder="例如：前端 Review 助手 / 微信值班 Bot"
                  style={inputStyle}
                  autoFocus
                />
              </div>

              <div>
                <label style={labelStyle}>角色说明（可选）</label>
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
                        background: selected ? "rgba(99,102,241,0.12)" : "rgba(255,255,255,0.02)",
                        border: selected ? "1px solid var(--indigo-border)" : "1px solid var(--border-soft)",
                        display: "flex",
                        flexDirection: "column",
                        gap: 6,
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                        <span style={{ fontSize: 13.5, fontWeight: 600, color: "var(--text-0)" }}>{fw.name}</span>
                        <span
                          style={{
                            fontSize: 10,
                            fontFamily: "var(--mono)",
                            padding: "2px 6px",
                            borderRadius: 5,
                            color: fw.accent,
                            background: "rgba(255,255,255,0.05)",
                            border: "1px solid rgba(255,255,255,0.08)",
                          }}
                        >
                          {fw.badge}
                        </span>
                      </div>
                      <span style={{ fontSize: 11.5, color: "var(--text-3)", lineHeight: 1.5 }}>{fw.tagline}</span>
                    </button>
                  );
                })}
              </div>

              {/* Framework-specific config */}
              <div
                style={{
                  padding: 14,
                  borderRadius: 12,
                  background: "rgba(255,255,255,0.02)",
                  border: "1px solid var(--border-soft)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 12,
                }}
              >
                <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-1)" }}>框架参数配置</div>

                {framework === "antigravity" && (
                  <>
                    {renderModelField()}
                    <div>
                      <label style={labelStyle}>项目工作目录（传给 `agy acp`）</label>
                      <input
                        value={frameworkConfig.workingDir ?? ""}
                        onChange={(e) =>
                          setFrameworkConfig((prev) => ({ ...prev, workingDir: e.target.value }))
                        }
                        placeholder="~/代码/DOM-Review（留空默认主目录）"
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

                {framework === "claude-code" && (
                  <>
                    {renderModelField()}
                    <div>
                      <label style={labelStyle}>项目工作目录</label>
                      <input
                        value={frameworkConfig.workingDir ?? ""}
                        onChange={(e) =>
                          setFrameworkConfig((prev) => ({ ...prev, workingDir: e.target.value }))
                        }
                        placeholder="~/代码/DOM-Review"
                        style={{ ...inputStyle, fontFamily: "var(--mono)" }}
                      />
                    </div>
                    <div>
                      <label style={labelStyle}>接入模式</label>
                      <select
                        value={frameworkConfig.ccMode ?? "channel"}
                        onChange={(e) =>
                          setFrameworkConfig((prev) => ({
                            ...prev,
                            ccMode: e.target.value as BotFrameworkConfig["ccMode"],
                          }))
                        }
                        style={inputStyle}
                      >
                        <option value="channel">双向 MCP Channel（收发消息 + 远程审批）</option>
                        <option value="tools">仅工具模式（只调用出站工具）</option>
                      </select>
                    </div>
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
                      <select
                        value={frameworkConfig.approvalMode ?? "ask"}
                        onChange={(e) =>
                          setFrameworkConfig((prev) => ({
                            ...prev,
                            approvalMode: e.target.value as BotFrameworkConfig["approvalMode"],
                          }))
                        }
                        style={inputStyle}
                      >
                        <option value="ask">高风险操作需确认</option>
                        <option value="auto">沙箱内自动执行</option>
                      </select>
                    </div>
                  </>
                )}

                {framework === "custom" && (
                  <div>
                    <label style={labelStyle}>Webhook 地址或启动命令</label>
                    <input
                      value={frameworkConfig.endpointOrCommand ?? ""}
                      onChange={(e) =>
                        setFrameworkConfig((prev) => ({ ...prev, endpointOrCommand: e.target.value }))
                      }
                      placeholder="http://127.0.0.1:8080/hook 或 bun run my-agent.ts"
                      style={{ ...inputStyle, fontFamily: "var(--mono)" }}
                    />
                  </div>
                )}
              </div>
            </div>
          )}

        </div>

        {/* Footer */}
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
                  borderRadius: 8,
                  fontSize: 12.5,
                  fontWeight: 600,
                  color: "white",
                  background: "var(--indigo)",
                  boxShadow: "0 4px 16px rgba(99,102,241,0.35)",
                }}
              >
                {initialBot ? "保存修改" : "完成创建"}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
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
