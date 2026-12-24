export type AgentFrameworkId = "antigravity" | "claude-code" | "codex" | "custom";

export interface FrameworkMeta {
  id: AgentFrameworkId;
  name: string;
  tagline: string;
  badge: string;
  accent: string;
}

export const AGENT_FRAMEWORKS: FrameworkMeta[] = [
  {
    id: "antigravity",
    name: "Antigravity",
    tagline: "通过 agy acp 接入 Antigravity Agent 会话",
    badge: "AGY",
    accent: "#818cf8",
  },
  {
    id: "claude-code",
    name: "Claude Code",
    tagline: "终端 CLI 实例，通过 stream-json 实现流式对话与续聊",
    badge: "CC",
    accent: "#f59e0b",
  },
  {
    id: "codex",
    name: "Codex",
    tagline: "命令行编码 Agent，适合项目内自动化修改与测试任务",
    badge: "CDX",
    accent: "#34d399",
  },
  {
    id: "custom",
    name: "自定义 Agent",
    tagline: "通过本地 ACP 命令接入任意自建 Agent 框架",
    badge: "EXT",
    accent: "#a78bfa",
  },
];

export interface ChannelOption {
  id: string;
  name: string;
  description: string;
}

export const CHANNEL_CATALOG: ChannelOption[] = [
  { id: "devtailor", name: "DevTailor", description: "Chrome 扩展页面标注、截图与元素库" },
  { id: "wechat", name: "微信", description: "微信消息收发、文件与语音转发" },
  { id: "feishu", name: "飞书", description: "飞书机器人群聊与私聊消息" },
  { id: "telegram", name: "Telegram", description: "Telegram Bot 远程指令与通知" },
  { id: "imessage", name: "iMessage", description: "macOS 本机 iMessage 通道" },
  { id: "homeland", name: "Homeland", description: "Hub 内置直连调试通道" },
];

export interface BotModelOption {
  modelId: string;
  name: string;
}

export const FRAMEWORK_MODEL_PRESETS: Record<AgentFrameworkId, BotModelOption[]> = {
  antigravity: [
    { modelId: "gemini-4-neon-high", name: "Gemini Neon (High)" },
    { modelId: "gemini-4-neon-xhigh", name: "Gemini Neon (XHigh)" },
    { modelId: "gemini-4-neon-medium", name: "Gemini Neon (Medium)" },
    { modelId: "gemini-4-neon-low", name: "Gemini Neon (Low)" },
    { modelId: "gemini-4-carbon-high", name: "Gemini Carbon (High)" },
    { modelId: "gemini-4-carbon-medium", name: "Gemini Carbon (Medium)" },
    { modelId: "gemini-4-carbon-low", name: "Gemini Carbon (Low)" },
    { modelId: "gemini-helium-high", name: "Gemini Helium (High)" },
    { modelId: "gemini-helium-xhigh", name: "Gemini Helium (XHigh)" },
    { modelId: "gemini-helium-medium", name: "Gemini Helium (Medium)" },
    { modelId: "gemini-helium-low", name: "Gemini Helium (Low)" },
    { modelId: "gemini-4-hydrogen-high", name: "Gemini Hydrogen (High)" },
    { modelId: "gemini-4-hydrogen-xhigh", name: "Gemini Hydrogen (XHigh)" },
    { modelId: "gemini-4-hydrogen-medium", name: "Gemini Hydrogen (Medium)" },
    { modelId: "gemini-4-hydrogen-low", name: "Gemini Hydrogen (Low)" },
    { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
    { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
    { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
    { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
    { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
    { modelId: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
    { modelId: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)" },
    { modelId: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
  ],
  "claude-code": [
    { modelId: "sonnet", name: "Claude Sonnet（默认别名）" },
    { modelId: "opus", name: "Claude Opus" },
    { modelId: "haiku", name: "Claude Haiku" },
  ],
  codex: [
    { modelId: "gpt-5.4", name: "GPT-5.4" },
    { modelId: "gpt-5.3-codex", name: "GPT-5.3 Codex" },
    { modelId: "o3", name: "o3" },
  ],
  custom: [],
};

export interface BotFrameworkConfig {
  model?: string;
  workingDir?: string;
  skipPermissions?: boolean;
  ccMode?: "channel" | "tools";
  approvalMode?: "ask" | "auto";
  endpointOrCommand?: string;
}

export interface BotMessageToolCall {
  toolId: string;
  name: string;
  status: "done" | "error";
  summary?: string;
  durationMs?: number;
}

export interface BotMessageMark {
  index: number;
  selector: string;
  desc?: string;
  annotation?: string;
}

export interface BotMessageReference {
  url?: string;
  title?: string;
  selector?: string;
  note?: string;
}

export interface BotMessageContext {
  pageUrl?: string;
  marks?: BotMessageMark[];
  references?: BotMessageReference[];
  imageCount?: number;
}

export interface BotMessage {
  id: string;
  role: "user" | "bot";
  text: string;
  context?: BotMessageContext;
  reasoning?: string;
  time: string;
  ts?: string;
  meta?: string;
  tools?: BotMessageToolCall[];
}

export interface BotProject {
  id: string;
  name: string;
  workingDir: string;
  sessionId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface BotConfig {
  id: string;
  name: string;
  description: string;
  framework: AgentFrameworkId;
  frameworkConfig: BotFrameworkConfig;
  channels: string[];
  status: "running" | "paused";
  avatarSeed: number;
  avatarShape: string;
  createdAt: string;
  updatedAt: string;
  currentModelId?: string;
  availableModels?: BotModelOption[];
  projects?: BotProject[];
  activeProjectId?: string;
  messages: BotMessage[];
}

export interface BotDraft {
  name: string;
  description: string;
  framework: AgentFrameworkId;
  frameworkConfig: BotFrameworkConfig;
  channels: string[];
  avatarSeed: number;
  avatarShape: string;
}

export const AVATAR_SHAPES = ["flower", "orbit", "diamond", "cloud", "sun"] as const;

export function getFrameworkMeta(id: AgentFrameworkId): FrameworkMeta {
  return AGENT_FRAMEWORKS.find((f) => f.id === id) ?? AGENT_FRAMEWORKS[0];
}

export function defaultFrameworkConfig(framework: AgentFrameworkId): BotFrameworkConfig {
  switch (framework) {
    case "antigravity":
      return { workingDir: "~/代码/DOM-Review", skipPermissions: false };
    case "claude-code":
      return { workingDir: "~/代码/DOM-Review", ccMode: "channel" };
    case "codex":
      return { workingDir: "~/代码", approvalMode: "ask" };
    case "custom":
      return { endpointOrCommand: "http://127.0.0.1:8080/hook" };
  }
}

export function getModelOptionsForBot(
  framework: AgentFrameworkId,
  availableModels?: BotModelOption[],
): BotModelOption[] {
  if (framework === "antigravity" && availableModels && availableModels.length > 0) {
    return availableModels;
  }
  return FRAMEWORK_MODEL_PRESETS[framework] ?? [];
}

export function formatModelLabel(
  framework: AgentFrameworkId,
  modelId?: string,
  availableModels?: BotModelOption[],
): string {
  const trimmed = modelId?.trim();
  if (!trimmed) return "跟随默认";
  const options = getModelOptionsForBot(framework, availableModels);
  const hit = options.find((opt) => opt.modelId === trimmed);
  return hit ? hit.name : trimmed;
}

export function summarizeFrameworkConfig(bot: BotConfig): string[] {
  const cfg = bot.frameworkConfig;
  const effectiveModel = cfg.model?.trim() || bot.currentModelId;
  const modelLabel = formatModelLabel(bot.framework, effectiveModel, bot.availableModels);
  switch (bot.framework) {
    case "antigravity":
      return [
        "协议：ACP (agy acp)",
        `模型：${modelLabel}`,
        `工作目录：${cfg.workingDir || "~/"}`,
        `工具权限：${cfg.skipPermissions ? "自动放行" : "按策略校验"}`,
      ];
    case "claude-code":
      return [
        `工作目录：${cfg.workingDir || "~/"}`,
        `模型：${modelLabel}`,
        `接入模式：${cfg.ccMode === "tools" ? "MCP Tools" : "MCP Channel"}`,
      ];
    case "codex":
      return [
        `工作目录：${cfg.workingDir || "~/"}`,
        `模型：${modelLabel}`,
        `审批策略：${cfg.approvalMode === "auto" ? "自动放行" : "每次确认"}`,
      ];
    case "custom":
      return [`接入目标：${cfg.endpointOrCommand || "未配置"}`];
  }
}
