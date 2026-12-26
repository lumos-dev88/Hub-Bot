import type { GitEngineInfo } from "@/features/nodes/api";

export type AgentFrameworkId =
  | "antigravity"
  | "claude-code"
  | "codex"
  | "opencode"
  | "custom";

export type BotExecutionHost =
  | { kind: "local" }
  | {
      kind: "edge";
      nodeId: string;
      remoteBotId: string;
      nodeLabel?: string;
    };

export interface BotEdgeHostRuntimeView {
  nodeId: string;
  nodeName: string;
  remoteBotId: string;
  online: boolean;
  os?: string;
  arch?: string;
  gitEngine?: GitEngineInfo;
  gitBranch?: string;
  gitDirtyCount?: number;
}

export type BotChannelType = "wechat" | "dingtalk" | "feishu" | "devtailor";

export type BotRoleTier = "leader" | "lead" | "worker";

export type MailboxMessageKind = "assign" | "report" | "ask" | "notice" | "proposal";

export type DirectChatPolicy = "report_first" | "direct_execute";

export type SupportedImageMimeType =
  | "image/png"
  | "image/jpeg"
  | "image/webp"
  | "image/gif";

export const SUPPORTED_IMAGE_MIME_TYPES: readonly SupportedImageMimeType[] = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

export const MAX_CHAT_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_IMAGES_PER_MESSAGE = 4;

export interface BotMessageImage {
  id: string;
  fileName: string;
  mimeType: SupportedImageMimeType;
  sizeBytes: number;
  name?: string;
  url: string;
}

export interface BotMessageImageInputRef {
  fileName: string;
  name?: string;
}

export type ChatImageValidationResult =
  | { ok: true; mimeType: SupportedImageMimeType }
  | { ok: false; error: string };

const EXT_TO_IMAGE_MIME: Record<string, SupportedImageMimeType> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

export function validateChatImageFile(
  file: { type?: string; size: number; name?: string },
  currentCount = 0,
): ChatImageValidationResult {
  if (currentCount >= MAX_IMAGES_PER_MESSAGE) {
    return { ok: false, error: `单条消息最多附带 ${MAX_IMAGES_PER_MESSAGE} 张图片` };
  }
  const declaredMime = (file.type ?? "").trim().toLowerCase();
  const ext = (file.name ?? "").trim().split(".").pop()?.toLowerCase() ?? "";
  if (declaredMime === "image/svg+xml" || (!declaredMime && ext === "svg")) {
    return { ok: false, error: "不支持 SVG 图片，仅支持 PNG、JPEG、WebP 或 GIF" };
  }
  const resolvedMime = declaredMime || EXT_TO_IMAGE_MIME[ext] || "";
  if (!(SUPPORTED_IMAGE_MIME_TYPES as readonly string[]).includes(resolvedMime)) {
    return { ok: false, error: "仅支持 PNG、JPEG、WebP 或 GIF 格式图片" };
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return { ok: false, error: "图片文件为空，无法上传" };
  }
  if (file.size > MAX_CHAT_IMAGE_BYTES) {
    return {
      ok: false,
      error: `单张图片不能超过 ${Math.round(MAX_CHAT_IMAGE_BYTES / (1024 * 1024))} MB`,
    };
  }
  return { ok: true, mimeType: resolvedMime as SupportedImageMimeType };
}

export function toBotMessageImageRefs(
  images?: ReadonlyArray<BotMessageImage | BotMessageImageInputRef>,
): BotMessageImageInputRef[] {
  if (!images || images.length === 0) return [];
  const refs: BotMessageImageInputRef[] = [];
  for (const img of images) {
    const fileName = img.fileName?.trim();
    if (!fileName) continue;
    refs.push(img.name ? { fileName, name: img.name } : { fileName });
  }
  return refs;
}

export type SwarmTaskStatus = "pending" | "in_progress" | "review" | "completed" | "blocked";

export const DEFAULT_WORKSPACE_ID = "ws-default";

export interface WorkspaceRecord {
  id: string;
  name: string;
  description: string;
  rootDir?: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceSummary {
  workspace: WorkspaceRecord;
  botCount: number;
  runningBotCount: number;
  unreadMailCount: number;
  unreadActionCount?: number;
  openTodoCount?: number;
  scheduledTimerCount?: number;
}

export interface WorkspaceDraft {
  name: string;
  description?: string;
  rootDir?: string;
}

export const BOT_ROLE_TIERS: Array<{ id: BotRoleTier; label: string; shortLabel: string; hint: string }> = [
  {
    id: "leader",
    label: "L1 · 领导人 (Leader)",
    shortLabel: "领导人",
    hint: "全局统筹规划，可按实际需求动态建立负责人与分派员工",
  },
  {
    id: "lead",
    label: "L2 · 负责人 (Lead)",
    shortLabel: "负责人",
    hint: "领域主管，负责任务拆解、调度本组员工与阶段汇报",
  },
  {
    id: "worker",
    label: "L3 · 专职员工 (Worker)",
    shortLabel: "员工",
    hint: "独立岗位执行具体开发与测试，通过异步邮箱汇报",
  },
];

export interface BotMailboxMessage {
  id: string;
  ts: string;
  fromBotId: string;
  fromBotName: string;
  fromTier: BotRoleTier | "human";
  toBotId: string;
  toBotName: string;
  kind: MailboxMessageKind;
  subject: string;
  body: string;
  taskId?: string;
  guidedDirs?: string[];
  hopCount: number;
  status: "unread" | "read";
  readAt?: string;
}

export type SwarmTaskIsolationMode = "shared" | "worktree";
export type SwarmTaskWorktreeStatus = "active" | "merged" | "cleaned";

export interface SwarmTaskWorktreeRecord {
  mode: "worktree";
  repoRoot: string;
  repoName: string;
  worktreePath: string;
  branch: string;
  baseBranch: string;
  baseCommit: string;
  status: SwarmTaskWorktreeStatus;
  pushedCommit?: string;
  pushedAt?: string;
  mergedCommit?: string;
  cleanedAt?: string;
  createdAt: string;
}

export interface SwarmTaskRecord {
  id: string;
  workspaceId?: string;
  title: string;
  description: string;
  acceptance?: string;
  status: SwarmTaskStatus;
  creatorBotId: string;
  creatorBotName: string;
  assigneeBotId: string;
  assigneeBotName: string;
  parentTaskId?: string;
  guidedDirs?: string[];
  worktree?: SwarmTaskWorktreeRecord;
  resultSummary?: string;
  wakeHopsUsed: number;
  createdAt: string;
  updatedAt: string;
}

export const BOT_CHANNEL_TYPES: readonly BotChannelType[] = [
  "wechat",
  "dingtalk",
  "feishu",
  "devtailor",
] as const;

export function isBotChannelType(value: unknown): value is BotChannelType {
  return typeof value === "string" && (BOT_CHANNEL_TYPES as readonly string[]).includes(value);
}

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
    id: "opencode",
    name: "OpenCode",
    tagline: "通过 opencode acp 接入 OpenCode Agent 会话",
    badge: "OC",
    accent: "#06b6d4",
  },
  {
    id: "custom",
    name: "自定义 Agent",
    tagline: "通过本地 ACP 命令或 Webhook 接入任意自建 Agent 框架",
    badge: "EXT",
    accent: "#a78bfa",
  },
];

export interface ChannelOption {
  id: BotChannelType;
  name: string;
  description: string;
}

export const CHANNEL_CATALOG: ChannelOption[] = [
  { id: "wechat", name: "微信", description: "独立微信扫码收发消息、文件与媒体" },
  { id: "dingtalk", name: "钉钉", description: "钉钉 Stream 模式应用机器人单聊与群聊" },
  { id: "feishu", name: "飞书", description: "飞书 / Lark WebSocket 长连接机器人" },
  { id: "devtailor", name: "DevTailor", description: "Chrome 扩展局域网配对、页面标注与截图" },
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
  opencode: [],
  custom: [],
};

export interface BotFrameworkConfig {
  model?: string;
  workingDir?: string;
  skipPermissions?: boolean;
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

export interface BotCollabSummary {
  direction: "outbound" | "inbound";
  peerBotId: string;
  peerBotName: string;
  mode: "consult" | "delegate_edit";
  goal: string;
  scopedDirs: string[];
  status: "done" | "error";
  durationMs?: number;
}

export interface BotBlackboardEntry {
  workspaceId?: string;
  key: string;
  title: string;
  content: string;
  authorBotId: string;
  authorBotName: string;
  ownerLeaderBotId?: string;
  ownerLeaderName?: string;
  ownerCleared?: boolean;
  scopedDirs?: string[];
  updatedAt: string;
}

export type BotTurnVerdict = "completed" | "interrupted" | "failed";

export interface BotTurnMeta {
  startedAt: number;
  completedAt: number;
  durationMs: number;
  verdict: BotTurnVerdict;
}

export type BotMessageBlock =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string; startedAt?: number; completedAt?: number }
  | {
      type: "tool";
      toolId: string;
      name: string;
      status: "running" | "done" | "error";
      summary?: string;
      durationMs?: number;
    };

export type BotQueuePauseReason = "interrupted" | "failed";

export interface BotQueuedMessage {
  id: string;
  text: string;
  channel: string;
  sender: string;
  deliveryMode: "queue" | "steer";
  directPolicy?: DirectChatPolicy;
  images?: BotMessageImage[];
  queuedAt: string;
}

export type BotMessageEventKind = "user" | "relay" | "notice";

export type BotWakeSource =
  | "mailbox"
  | "scout"
  | "timer"
  | "action-reply"
  | "announcement"
  | "peer-bot"
  | "handoff"
  | "group-mention";

export type BotHandoffMode = "handoff" | "clean";

export type BotHandoffGeneratorMode = "llm" | "deterministic_fallback" | "clean";

export interface BotContextUsage {
  usedTokens: number;
  windowTokens?: number;
  percentage?: number;
  updatedAt: string;
}

export interface BotHandoffSummary {
  id: string;
  botId: string;
  workspaceId: string;
  mode: BotHandoffMode;
  generatorMode: BotHandoffGeneratorMode;
  summary: string;
  note?: string;
  focusedDirs: string[];
  touchedFiles: string[];
  openTaskIds: string[];
  messageCountSummarized: number;
  modelUsed?: string;
  fallbackReason?: string;
  createdAt: string;
  consumedAt?: string;
}

export interface BotHandoffRecord extends BotHandoffSummary {
  markdown: string;
}

export interface BotContextUsageBadge {
  percentage?: number;
  label: string;
  isHigh: boolean;
  tooltip: string;
}

export function formatCompactTokenCount(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens));
  if (safe >= 1_000_000) {
    const val = (safe / 1_000_000).toFixed(1).replace(/\.0$/, "");
    return `${val}M`;
  }
  if (safe >= 100_000) {
    return `${Math.round(safe / 1_000)}k`;
  }
  if (safe >= 1_000) {
    const val = (safe / 1_000).toFixed(1).replace(/\.0$/, "");
    return `${val}k`;
  }
  return String(safe);
}

export function formatContextUsageBadge(
  usage?: BotContextUsage | null,
  opts?: { supportsCompact?: boolean },
): BotContextUsageBadge | null {
  if (!usage) return null;

  const hasValidUsed = Number.isFinite(usage.usedTokens) && usage.usedTokens >= 0;
  const roundedUsed = hasValidUsed ? Math.round(usage.usedTokens) : 0;
  const used = roundedUsed.toLocaleString("en-US");
  const hasWindow =
    usage.windowTokens !== undefined &&
    Number.isFinite(usage.windowTokens) &&
    usage.windowTokens > 0;
  const windowStr = hasWindow
    ? Math.round(usage.windowTokens!).toLocaleString("en-US")
    : null;

  if (usage.percentage !== undefined && Number.isFinite(usage.percentage)) {
    const percentage = Math.max(0, Math.min(100, Math.round(usage.percentage)));
    const isHigh = percentage >= 80;
    const actionHint = isHigh
      ? opts?.supportsCompact
        ? "建议点击「新开上下文」或执行 /compact"
        : "建议点击「新开上下文」生成规范交接文档"
      : "点击可新开上下文";
    const detail = windowStr ? `${used} / ${windowStr} tokens` : `${used} tokens`;
    const tooltip = isHigh
      ? `上下文已达 ${percentage}%（${detail}）· ${actionHint}`
      : `上下文占用 ${percentage}% · ${detail}（${actionHint}）`;

    return {
      percentage,
      label: `${percentage}%`,
      isHigh,
      tooltip,
    };
  }

  // Graceful token-count fallback when a CLI (e.g. Codex exec --json) omits context_window
  if (roundedUsed > 0) {
    return {
      label: formatCompactTokenCount(roundedUsed),
      isHigh: false,
      tooltip: `最近单轮输入 ${used} tokens（当前框架未上报窗口上限 · 点击可新开上下文）`,
    };
  }

  return null;
}

export interface BotMessageSourceMeta {
  fromBotId?: string;
  fromBotName?: string;
  subject?: string;
  summary?: string;
  count?: number;
  batchId?: string;
  timerTitle?: string;
  actionId?: string;
  handoffId?: string;
  handoffMode?: BotHandoffMode;
  generatorMode?: BotHandoffGeneratorMode;
}

export interface BotMessage {
  id: string;
  role: "user" | "bot";
  text: string;
  images?: BotMessageImage[];
  context?: BotMessageContext;
  reasoning?: string;
  time: string;
  ts?: string;
  meta?: string;
  tools?: BotMessageToolCall[];
  blocks?: BotMessageBlock[];
  turnMeta?: BotTurnMeta;
  scopedDirs?: string[];
  collab?: BotCollabSummary;
  eventKind?: BotMessageEventKind;
  wakeSource?: BotWakeSource;
  threadTaskId?: string;
  sourceMeta?: BotMessageSourceMeta;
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
  workspaceId: string;
  name: string;
  description: string;
  tier: BotRoleTier;
  roleTitle?: string;
  reportsTo?: string;
  framework: AgentFrameworkId;
  frameworkConfig: BotFrameworkConfig;
  executionHost?: BotExecutionHost;
  edgeHost?: BotEdgeHostRuntimeView;
  mcpServerIds?: string[];
  channels: BotChannelType[];
  status: "running" | "paused" | "error";
  enabled?: boolean;
  lastError?: string;
  avatarSeed: number;
  avatarShape: string;
  createdAt: string;
  updatedAt: string;
  currentModelId?: string;
  availableModels?: BotModelOption[];
  projects?: BotProject[];
  selectedProjectIds?: string[];
  selectedDirs?: string[];
  lockedWriteDirs?: string[];
  unreadMailCount?: number;
  queuedCount?: number;
  activeProjectId?: string;
  contextUsage?: BotContextUsage;
  supportsCompact?: boolean;
  messages: BotMessage[];
}

export interface BotDraft {
  workspaceId?: string;
  name: string;
  description: string;
  tier?: BotRoleTier;
  roleTitle?: string;
  reportsTo?: string;
  framework: AgentFrameworkId;
  frameworkConfig: BotFrameworkConfig;
  executionHost?: BotExecutionHost;
  nodeKey?: string;
  mcpServerIds?: string[];
  avatarSeed: number;
  avatarShape: string;
}

export const AVATAR_SHAPES = ["flower", "orbit", "diamond", "cloud", "sun"] as const;

export function getFrameworkMeta(id: AgentFrameworkId): FrameworkMeta {
  return AGENT_FRAMEWORKS.find((f) => f.id === id) ?? AGENT_FRAMEWORKS[0];
}

export function getChannelMeta(type: BotChannelType): ChannelOption {
  return CHANNEL_CATALOG.find((c) => c.id === type) ?? CHANNEL_CATALOG[0];
}

export function defaultFrameworkConfig(framework: AgentFrameworkId): BotFrameworkConfig {
  switch (framework) {
    case "antigravity":
      return { workingDir: "~/代码", skipPermissions: false };
    case "claude-code":
      return { workingDir: "~/代码", skipPermissions: false };
    case "codex":
      return { workingDir: "~/代码", approvalMode: "ask" };
    case "opencode":
      return { workingDir: "~/代码" };
    case "custom":
      return { endpointOrCommand: "http://127.0.0.1:8080/hook" };
  }
}

/**
 * Counts how many non-default / populated advanced Step-2 settings are configured
 * for a Bot so the collapsed "高级设置" disclosure can surface an accurate badge.
 */
export function countBotAdvancedCustomizations(params: {
  framework: AgentFrameworkId;
  frameworkConfig: BotFrameworkConfig;
  mcpServerIds: readonly string[];
  isEdge?: boolean;
}): number {
  let count = 0;
  if (params.framework !== "custom" && Boolean(params.frameworkConfig.model?.trim())) {
    count += 1;
  }
  if (
    !params.isEdge &&
    (params.framework === "antigravity" || params.framework === "claude-code") &&
    Boolean(params.frameworkConfig.skipPermissions)
  ) {
    count += 1;
  }
  if (
    !params.isEdge &&
    params.framework === "codex" &&
    params.frameworkConfig.approvalMode === "auto"
  ) {
    count += 1;
  }
  if (params.mcpServerIds.length > 0) {
    count += 1;
  }
  return count;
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
        "协议：CLI (stream-json)",
        `模型：${modelLabel}`,
        `工作目录：${cfg.workingDir || "~/"}`,
        `工具权限：${cfg.skipPermissions ? "自动放行" : "按策略校验"}`,
      ];
    case "codex":
      return [
        `工作目录：${cfg.workingDir || "~/"}`,
        `模型：${modelLabel}`,
        `审批策略：${cfg.approvalMode === "auto" ? "自动放行" : "每次确认"}`,
      ];
    case "opencode":
      return [
        "协议：ACP (opencode acp)",
        `模型：${modelLabel}`,
        `工作目录：${cfg.workingDir || "~/"}`,
      ];
    case "custom":
      return [
        `接入目标：${cfg.endpointOrCommand || "未配置"}`,
        ...(cfg.workingDir ? [`工作目录：${cfg.workingDir}`] : []),
      ];
  }
}

export function parseAllowlistInput(raw: string): string[] {
  const entries = raw
    .split(/[\n,，;；]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  return Array.from(new Set(entries));
}

export function formatAllowlistInput(allowlist?: string[]): string {
  return (allowlist ?? []).join("\n");
}

export interface OrgDepartmentGroup {
  lead: BotConfig;
  members: BotConfig[];
}

export interface OrgSidebarTree {
  leaders: BotConfig[];
  departments: OrgDepartmentGroup[];
  unassignedWorkers: BotConfig[];
}

/**
 * Assembles flat BotConfig records into a 3-tier hierarchical reporting tree:
 *   1. `leaders` (L1): global orchestrators at the top
 *   2. `departments` (L2 -> L3): each L2 `lead` with its direct-report `worker`s indented underneath
 *   3. `unassignedWorkers` (L3 fallback): workers reporting directly to L1 or without an L2 lead, so zero bots are ever lost
 */
export function buildOrgSidebarTree(bots: BotConfig[]): OrgSidebarTree {
  const leaders = bots.filter((b) => b.tier === "leader");
  const leads = bots.filter((b) => b.tier === "lead");
  const leadIds = new Set(leads.map((l) => l.id));
  const workers = bots.filter((b) => (b.tier ?? "worker") === "worker");

  const membersByLeadId = new Map<string, BotConfig[]>();
  for (const lead of leads) {
    membersByLeadId.set(lead.id, []);
  }

  const unassignedWorkers: BotConfig[] = [];
  for (const worker of workers) {
    if (worker.reportsTo && leadIds.has(worker.reportsTo)) {
      membersByLeadId.get(worker.reportsTo)!.push(worker);
    } else {
      unassignedWorkers.push(worker);
    }
  }

  const departments: OrgDepartmentGroup[] = leads.map((lead) => ({
    lead,
    members: membersByLeadId.get(lead.id) ?? [],
  }));

  return {
    leaders,
    departments,
    unassignedWorkers,
  };
}

/**
 * Resolves the immediate enabled escalation superior for a non-leader Bot within
 * the same isolated workspace (strictly mirrors backend `resolveEscalationTarget`):
 *   1. L1 `leader` bots return `null` (top of org hierarchy).
 *   2. Prefer `bot.reportsTo` in the same `workspaceId` if enabled and not self.
 *   3. Fallback to the first enabled `leader` in the same `workspaceId` (not self).
 *   4. Otherwise `null`.
 */
export function resolveEscalationSuperior(
  bot: BotConfig,
  allBots: BotConfig[],
): BotConfig | null {
  if (!bot || bot.tier === "leader") return null;
  const targetWorkspaceId = bot.workspaceId || DEFAULT_WORKSPACE_ID;
  const isEnabled = (candidate: BotConfig) =>
    candidate.enabled !== false && candidate.status !== "paused";

  const sameWorkspaceEnabled = allBots.filter(
    (candidate) =>
      candidate.id !== bot.id &&
      (candidate.workspaceId || DEFAULT_WORKSPACE_ID) === targetWorkspaceId &&
      isEnabled(candidate),
  );

  if (bot.reportsTo) {
    const directManager = sameWorkspaceEnabled.find((candidate) => candidate.id === bot.reportsTo);
    if (directManager) return directManager;
  }

  const workspaceLeader = sameWorkspaceEnabled.find((candidate) => candidate.tier === "leader");
  return workspaceLeader ?? null;
}
