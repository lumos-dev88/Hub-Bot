/**
 * Hub-Bot — Multi-Bot Core Domain Types
 *
 * Each Bot is an isolated unit:
 *   1 identity + Multi-Project workspaces + 1 Agent Framework adapter +
 *   N dedicated per-Bot channel instances (WeChat / DingTalk / Feishu / DevTailor).
 */

import type { GitEngineInfo } from "../nodes/types.js";

export type AgentFrameworkId = "antigravity" | "claude-code" | "codex" | "opencode" | "custom";

export type BotExecutionHost =
  | { kind: "local" }
  | {
      kind: "edge";
      /** 中心 Hub 规范化配对 ID (`pairingId`)，设备重连不漂移 */
      nodeId: string;
      /** 边缘 hub-node 上的远端 Bot ID (`nbot-...`) */
      remoteBotId: string;
      /** 离线展示兜底名称 */
      nodeLabel?: string;
    };

export interface BotEdgeHostRuntimeView {
  nodeId: string;
  nodeName: string;
  remoteBotId: string;
  online: boolean;
  reconnecting?: boolean;
  os?: string;
  arch?: string;
  gitEngine?: GitEngineInfo;
  gitBranch?: string;
  gitDirtyCount?: number;
}

export type BotChannelType = "wechat" | "dingtalk" | "feishu" | "devtailor";

export const DEFAULT_WORKSPACE_ID = "ws-default";

export interface WorkspaceGitSyncConfig {
  mode: "internal" | "external";
  repoName?: string;
  repoUrl?: string;
  defaultBranch?: string;
}

export interface WorkspaceRecord {
  id: string;
  name: string;
  description: string;
  rootDir?: string;
  gitSync?: WorkspaceGitSyncConfig;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceDraftInput {
  name: string;
  description?: string;
  rootDir?: string;
  gitSync?: WorkspaceGitSyncConfig | null;
}

export interface WorkspaceSummary {
  workspace: WorkspaceRecord;
  botCount: number;
  runningBotCount: number;
  unreadMailCount: number;
  unreadActionCount: number;
  openTodoCount: number;
  scheduledTimerCount: number;
}

/**
 * Three-Tier Hierarchical Swarm Role:
 *   - `leader` (L1 领导人): Global orchestrator; can dynamically recruit/assign `lead` & `worker` bots
 *   - `lead`   (L2 负责人): Domain lead; decomposes goals, assigns tasks to team `worker`s, reports to `leader`
 *   - `worker` (L3 员工):   Specialist staff; executes scoped/global work and reports via async mailbox
 */
export type BotRoleTier = "leader" | "lead" | "worker";

export type MailboxMessageKind = "assign" | "report" | "ask" | "notice" | "proposal";

export type MailboxDeliveryMode = "wakeup" | "passive";

export type DirectChatPolicy = "report_first" | "direct_execute";

export interface EscalationChainNode {
  botId: string;
  name: string;
  tier: BotRoleTier;
}

export interface EscalationTargetView {
  superiorBotId: string;
  superiorBotName: string;
  superiorTier: BotRoleTier;
  chain: EscalationChainNode[];
}

export interface BotMailboxMessage {
  id: string;
  ts: string;
  fromBotId: string;
  fromBotName: string;
  fromTier: BotRoleTier | "human";
  toBotId: string;
  toBotName: string;
  kind: MailboxMessageKind;
  deliveryMode?: MailboxDeliveryMode;
  subject: string;
  body: string;
  taskId?: string;
  guidedDirs?: string[];
  hopCount: number;
  status: "unread" | "read";
  readAt?: string;
}

export type SwarmTaskStatus = "pending" | "in_progress" | "review" | "completed" | "blocked";

export type TimerScope = "personal" | "workspace";

export type TimerKind = "notify_user" | "wake_bot";

export type TimerRepeatRule = "none" | "daily" | "weekdays" | "weekly";

export type TimerStatus = "scheduled" | "firing" | "completed" | "cancelled" | "expired" | "failed";

export interface ScheduledTimerRecord {
  id: string;
  scope: TimerScope;
  workspaceId?: string;
  creatorBotId: string;
  kind: TimerKind;
  title: string;
  message: string;
  targetBotId?: string;
  fireAt: string;
  repeatRule: TimerRepeatRule;
  status: TimerStatus;
  urgent?: boolean;
  lastFiredAt?: string;
  lastError?: string;
  linkedTodoId?: string;
  createdAt: string;
  updatedAt: string;
}

export type ActionItemCategory = "decision" | "review" | "notice";

export type ActionItemStatus = "unread" | "read" | "archived";

export type ActionItemReplyChannel = "desktop" | "wechat" | "bot";

export interface ActionItemReply {
  id: string;
  ts: string;
  from: "human" | "bot";
  botId?: string;
  botName?: string;
  text: string;
  channel: ActionItemReplyChannel;
}

export interface ActionItemRecord {
  id: string;
  workspaceId: string;
  category: ActionItemCategory;
  status: ActionItemStatus;
  starred: boolean;
  snoozedUntil?: string;
  fromBotId: string;
  fromBotName: string;
  fromTier: BotRoleTier | "human";
  subject: string;
  body: string;
  taskId?: string;
  tableRef?: TableRowRef;
  quickReplies?: string[];
  replies: ActionItemReply[];
  createdAt: string;
  updatedAt: string;
  readAt?: string;
  archivedAt?: string;
}

export interface ActionQueueCounts {
  all: number;
  unread: number;
  decision: number;
  review: number;
  notice: number;
  archived: number;
  starred: number;
  snoozed: number;
}

export type TodoScope = "personal" | "workspace";

export type TodoStatus = "open" | "done";

export type TodoSource = "desktop" | "wechat" | "bot" | "system";

export type TodoQuadrant = "q1_do_now" | "q2_schedule" | "q3_delegated" | "q4_later";

export interface TodoStep {
  id: string;
  title: string;
  done: boolean;
}

export interface TodoItemRecord {
  id: string;
  scope: TodoScope;
  workspaceId?: string;
  title: string;
  notes?: string;
  steps: TodoStep[];
  status: TodoStatus;
  myDayDate?: string;
  starred: boolean;
  dueAt?: string;
  remindAt?: string;
  repeatRule: TimerRepeatRule;
  urgent: boolean;
  important: boolean;
  source: TodoSource;
  linkedBotId?: string;
  linkedTaskId?: string;
  timerId?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface QuadrantAggregatedItem {
  quadrant: TodoQuadrant;
  itemType: "todo" | "action" | "task";
  id: string;
  title: string;
  scope: TodoScope;
  workspaceId?: string;
  todo?: TodoItemRecord;
  action?: ActionItemRecord;
  task?: SwarmTaskRecord;
}

export interface QuietHoursConfig {
  enabled: boolean;
  startHour: number;
  endHour: number;
  timezoneOffsetMinutes: number;
}

export type HubGlobalEvent =
  | { type: "connected"; ts: string; workspaceId?: string }
  | {
      type: "action_updated";
      ts: string;
      workspaceId: string;
      actionId?: string;
      reason: "pushed" | "updated" | "replied" | "deleted" | "snooze_resurfaced";
    }
  | {
      type: "todo_updated";
      ts: string;
      scope: TodoScope;
      workspaceId?: string;
      todoId?: string;
      reason: "created" | "updated" | "deleted";
    }
  | {
      type: "timer_updated";
      ts: string;
      scope: TimerScope;
      workspaceId?: string;
      timerId?: string;
      reason: "created" | "updated" | "fired" | "cancelled" | "deleted" | "deferred";
    }
  | {
      type: "workspace_updated";
      ts: string;
      workspaceId: string;
      reason: "created" | "updated" | "deleted";
    }
  | {
      type: "table_updated";
      ts: string;
      workspaceId: string;
      tableId: string;
      rowId?: string;
      reason:
        | "schema_updated"
        | "table_deleted"
        | "row_created"
        | "row_updated"
        | "row_commented"
        | "row_deleted";
    }
  | {
      type: "group_message_created";
      ts: string;
      workspaceId: string;
      channelId: string;
      messageId: string;
      seq: number;
      senderName: string;
      mentions: string[];
    }
  | {
      type: "group_topic_updated";
      ts: string;
      workspaceId: string;
      channelId: string;
      topicId: string;
      status: GroupDiscussionStatus;
      round: number;
    }
  | {
      type: "edge_node_updated";
      ts: string;
      nodeId: string;
      reason: "paired" | "revoked" | "connected" | "disconnected" | "bots_updated" | "info_updated";
    }
  | {
      type: "mcp_servers_updated";
      ts: string;
      serverId?: string;
      reason: "created" | "updated" | "deleted" | "tested";
    };

export interface TableRowRef {
  tableId: string;
  rowId: string;
  code: string;
}

export type ProjectStatusSemantic = "todo" | "active" | "review" | "done";

export type ProjectOptionTone = "neutral" | "blue" | "orange" | "red";

export type ProjectColumnType =
  | "single_select"
  | "multi_select"
  | "text"
  | "number"
  | "date"
  | "url_or_ref";

export interface ProjectStatusOption {
  id: string;
  label: string;
  semantic: ProjectStatusSemantic;
  tone?: ProjectOptionTone;
}

export interface ProjectColumnOption {
  id: string;
  label: string;
  tone?: ProjectOptionTone;
}

export interface ProjectTableColumn {
  key: string;
  label: string;
  type: ProjectColumnType;
  options?: ProjectColumnOption[];
  required?: boolean;
  width?: number;
}

export interface ProjectTableSchema {
  id: string;
  workspaceId: string;
  name: string;
  description?: string;
  codePrefix: string;
  nextSeq: number;
  schemaVersion: number;
  statusOptions: ProjectStatusOption[];
  columns: ProjectTableColumn[];
  defaultGroupBy?: string;
  ownerLeaderBotId?: string;
  ownerLeaderName?: string;
  createdByBotId: string;
  createdByName: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectRowComment {
  id: string;
  authorBotId: string;
  authorName: string;
  text: string;
  createdAt: string;
}

export interface ProjectRowExternalRef {
  provider: string;
  id: string;
  url?: string;
}

export interface ProjectTableRow {
  id: string;
  tableId: string;
  workspaceId: string;
  code: string;
  title: string;
  description?: string;
  statusId: string;
  cells: Record<string, string | string[] | number>;
  ownerBotId?: string;
  ownerName?: string;
  blackboardRefs?: string[];
  externalRef?: ProjectRowExternalRef;
  comments: ProjectRowComment[];
  createdAt: string;
  updatedAt: string;
}

export interface LinkedTasksRollup {
  total: number;
  pending: number;
  inProgress: number;
  review: number;
  completed: number;
  blocked: number;
}

export interface ProjectTableRowView extends ProjectTableRow {
  statusSemantic: ProjectStatusSemantic;
  statusLabel: string;
  linkedTasksSummary: LinkedTasksRollup;
}

export type TaskInterruptionReason =
  | "adapter_error"
  | "upstream_error_text"
  | "silent_exit"
  | "bot_paused"
  | "orphaned_idle"
  | "turn_stalled";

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
  workspaceId: string;
  title: string;
  description: string;
  acceptance?: string;
  tableRef?: TableRowRef;
  status: SwarmTaskStatus;
  creatorBotId: string;
  creatorBotName: string;
  assigneeBotId: string;
  assigneeBotName: string;
  parentTaskId?: string;
  blockedBy?: string[];
  guidedDirs?: string[];
  worktree?: SwarmTaskWorktreeRecord;
  resultSummary?: string;
  wakeHopsUsed: number;
  autoRetryCount?: number;
  lastFailureReason?: TaskInterruptionReason;
  lastFailureMessage?: string;
  lastAlertedAt?: string;
  lastAlertReason?: TaskInterruptionReason;
  createdAt: string;
  updatedAt: string;
}

export interface BotFrameworkConfig {
  model?: string;
  workingDir?: string;
  skipPermissions?: boolean;
  approvalMode?: "ask" | "auto";
  endpointOrCommand?: string;
}

export interface BotModelOption {
  modelId: string;
  name: string;
}

export interface BotProjectRecord {
  id: string;
  name: string;
  workingDir: string;
  /** @deprecated Legacy per-project session handle; unified per-Bot session lives in `<botId>/session.json`. */
  sessionId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface BotWorkspaceState {
  projects: BotProjectRecord[];
  /** Multi-select folder IDs authorized for editing in the current scope (0..N). */
  selectedProjectIds: string[];
  /** Primary folder ID for backward compatibility (`selectedProjectIds[0] ?? projects[0]?.id ?? "default"`). */
  activeProjectId: string;
}

export interface BotBlackboardEntry {
  workspaceId: string;
  key: string;
  title: string;
  content: string;
  authorBotId: string;
  authorBotName: string;
  scopedDirs?: string[];
  updatedAt: string;
  /** Optional owning L1 department leader Bot ID; omitted/undefined means public entry. */
  ownerLeaderBotId?: string;
  /** Optional owning L1 department leader display name (refreshed dynamically on read). */
  ownerLeaderName?: string;
  /** True when L0 explicitly cleared ownership back to public, preventing author-based lazy backfill. */
  ownerCleared?: boolean;
}

export type WorkspaceAnnouncementScope = "global" | "dept";

export interface WorkspaceAnnouncementRecord {
  key: string;
  workspaceId: string;
  title: string;
  body: string;
  pinnedForNewBots: boolean;
  blackboardRefs?: string[];
  createdByBotId: string;
  createdByName: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
  readBy: Record<string, number>;
  /** Announcement visibility scope: "global" (default / legacy) or "dept" (L1 department scoped). */
  scope?: WorkspaceAnnouncementScope;
  /** Required when scope === "dept": owning L1 leader Bot ID. */
  ownerLeaderBotId?: string;
  /** Optional owning L1 leader display name. */
  ownerLeaderName?: string;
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

export interface BotRecord {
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
  mcpServerIds?: string[];
  enabled: boolean;
  avatarSeed: number;
  avatarShape: string;
  createdAt: string;
  updatedAt: string;
}

export interface DevTailorDeviceSummary {
  tokenId: string;
  label: string;
  pairedAt: string;
  lastUsedAt?: string;
}

export interface BotChannelSummary {
  type: BotChannelType;
  configured: boolean;
  connected: boolean;
  status: "online" | "offline" | "unconfigured" | "error";
  summary: string;
  lastError?: string;
  allowlist?: string[];
  pairedDevices?: DevTailorDeviceSummary[];
}

export interface BotRuntimeView {
  bot: BotRecord;
  runtime: {
    status: "running" | "stopped" | "starting" | "error";
    sessionId?: string;
    lastError?: string;
    activeTurns: number;
    currentModelId?: string;
    availableModels?: BotModelOption[];
    promptCapabilities?: AcpPromptCapabilities;
    contextUsage?: BotContextUsage;
    supportsCompact?: boolean;
    lockedWriteDirs?: string[];
    unreadMailCount?: number;
    queuedCount?: number;
    edgeHost?: BotEdgeHostRuntimeView;
  };
  projects: BotProjectRecord[];
  selectedProjectIds: string[];
  selectedDirs: string[];
  activeProjectId: string;
  channels: BotChannelSummary[];
}

export interface BotDraftInput {
  workspaceId?: string;
  name: string;
  description?: string;
  tier?: BotRoleTier;
  roleTitle?: string;
  reportsTo?: string;
  framework: AgentFrameworkId;
  frameworkConfig?: BotFrameworkConfig;
  executionHost?: BotExecutionHost;
  mcpServerIds?: string[];
  nodeKey?: string;
  command?: string;
  args?: string[];
  model?: string;
  avatarSeed?: number;
  avatarShape?: string;
  enabled?: boolean;
}

// ── Agent Adapter Contract ──────────────────────────────────────────────────

export interface AcpHttpMcpServer {
  type: "http";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export interface AdapterStartContext {
  botId: string;
  workingDir: string;
  config: BotFrameworkConfig;
  resumeSessionId?: string;
  mcpServers?: AcpHttpMcpServer[];
  log: (msg: string) => void;
  logError: (msg: string) => void;
}

export type SupportedImageMimeType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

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

export interface PromptImageInput extends BotMessageImage {
  filePath: string;
}

export interface AcpPromptCapabilities {
  image?: boolean;
  audio?: boolean;
  embeddedContext?: boolean;
}

export interface BotContextUsage {
  usedTokens: number;
  windowTokens?: number;
  percentage?: number;
  updatedAt: string;
}

export type BotHandoffMode = "handoff" | "clean";

export type BotHandoffGeneratorMode = "llm" | "deterministic_fallback" | "clean";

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

export interface AdapterHealth {
  ok: boolean;
  status: "running" | "stopped" | "starting" | "error";
  sessionId?: string;
  lastError?: string;
  currentModelId?: string;
  availableModels?: BotModelOption[];
  promptCapabilities?: AcpPromptCapabilities;
  contextUsage?: BotContextUsage;
  supportsCompact?: boolean;
}

export interface PromptInput {
  text: string;
  sender?: string;
  channel?: string;
  primaryWorkingDir?: string;
  editableDirs?: string[];
  readOnlyScope?: boolean;
  images?: PromptImageInput[];
}

export interface PromptResult {
  finalText: string;
  sessionId?: string;
  stopReason?: string;
}

export type NormalizedAgentEvent =
  | { type: "delta"; text: string }
  | { type: "reasoning_delta"; text: string }
  | { type: "tool_start"; toolId: string; name: string }
  | { type: "tool_end"; toolId: string; ok: boolean; durationMs?: number }
  | { type: "approval_request"; requestId: string; toolName: string; summary: string }
  | {
      type: "context_compacted";
      source: "claude_boundary" | "codex_compaction" | "acp_compact" | "acp_usage_cliff";
      summary?: string;
    }
  | {
      type: "status_hint";
      phase: "compacting_suspected";
      message: string;
      usedTokens?: number;
      windowTokens?: number;
    }
  | { type: "context_usage"; usedTokens: number; windowTokens?: number }
  | { type: "done"; finalText: string; sessionId?: string }
  | { type: "error"; code: string; message: string };

export interface BotAgentAdapter {
  readonly framework: AgentFrameworkId;
  start(ctx: AdapterStartContext): Promise<void>;
  stop(): Promise<void>;
  health(): AdapterHealth;
  sendPrompt(input: PromptInput, onEvent?: (ev: NormalizedAgentEvent) => void): Promise<PromptResult>;
  interrupt(): Promise<void>;
  setModel?(modelId: string): Promise<void>;
  switchSession?(opts: { cwd: string; resumeSessionId?: string; model?: string }): Promise<{ sessionId?: string }>;
  resetSession?: () => Promise<void>;
  compactSession?: (
    instructions?: string,
    onEvent?: (ev: NormalizedAgentEvent) => void,
  ) => Promise<{ ok: boolean; reply?: string; unsupportedReason?: string }>;
}

// ── Per-Bot Channel Credential & Pairing Records ────────────────────────────

export interface DevTailorTokenRecord {
  tokenId: string;
  tokenHash: string;
  label: string;
  pairedAt: string;
  lastUsedAt?: string;
}

export interface WechatBotAccount {
  token: string;
  baseUrl: string;
  accountId: string;
  userId: string;
  savedAt: string;
}

export interface DingTalkBotCredentials {
  clientId: string;
  clientSecret: string;
  robotCode?: string;
  savedAt: string;
}

export interface FeishuBotCredentials {
  appId: string;
  appSecret: string;
  domain?: "feishu" | "lark";
  savedAt: string;
}

// ── Bionic Layered Bot Memory Types (HUB-11) ────────────────────────────────

export type BotMemoryFactStatus = "active" | "archived";

export type BotMemoryFactSource = "user" | "bot" | "sleep" | "revived";

export type BotMemoryArchiveReason =
  | "decayed"
  | "superseded"
  | "cap_evicted"
  | "forgotten"
  | "merged";

export type BotMemoryHistoryKind =
  | "soul_updated"
  | "fact_added"
  | "fact_updated"
  | "fact_archived"
  | "fact_revived"
  | "journal_appended"
  | "sleep_consolidated"
  | "undo";

export type BotMemoryActor = "user" | "bot" | "sleep";

export interface BotMemoryFact {
  id: string;
  text: string;
  pinned: boolean;
  strength: number;
  halfLifeDays: number;
  createdAt: string;
  updatedAt: string;
  lastRecalledAt: string;
  recallCount: number;
  status: BotMemoryFactStatus;
  source: BotMemoryFactSource;
  archivedAt?: string;
  archivedReason?: BotMemoryArchiveReason;
  supersededBy?: string;
}

export interface BotMemoryFactView extends BotMemoryFact {
  effectiveStrength: number;
  daysSinceRecall: number;
}

export interface BotMemoryRejectedEntry {
  norm: string;
  textPreview: string;
  rejectedAt: string;
}

export interface BotMemoryStateFile {
  version: 1;
  facts: BotMemoryFact[];
  rejectedEntries?: BotMemoryRejectedEntry[];
  lastSleepAt?: string;
  lastSleepDate?: string;
  lastSleepSummary?: string;
  lastJournalDigest?: string;
}

export interface BotMemoryJournalDay {
  date: string;
  entries: string[];
  lineCount: number;
}

export interface BotMemorySleepMetaSnapshot {
  lastSleepAt?: string;
  lastSleepDate?: string;
  lastSleepSummary?: string;
  lastJournalDigest?: string;
}

export interface BotMemoryHistorySnapshot {
  soul?: string;
  facts?: BotMemoryFact[];
  rejectedEntries?: BotMemoryRejectedEntry[];
  sleepMeta?: BotMemorySleepMetaSnapshot;
}

export interface BotMemoryHistoryEntry {
  id: string;
  ts: string;
  kind: BotMemoryHistoryKind;
  actor: BotMemoryActor;
  summary: string;
  snapshotBefore?: BotMemoryHistorySnapshot;
  undoneAt?: string;
}

export interface BotMemoryHistoryView {
  id: string;
  ts: string;
  kind: BotMemoryHistoryKind;
  actor: BotMemoryActor;
  summary: string;
  canUndo: boolean;
  undoneAt?: string;
}

export interface BotMemorySnapshot {
  botId: string;
  soul: string;
  maxActiveFacts: number;
  fadeThreshold: number;
  activeFacts: BotMemoryFactView[];
  archivedFacts: BotMemoryFactView[];
  recentJournals: BotMemoryJournalDay[];
  history: BotMemoryHistoryView[];
  sleep: {
    lastSleepAt?: string;
    lastSleepDate?: string;
    lastSleepSummary?: string;
    quietHoursEnabled: boolean;
    inQuietHours: boolean;
    llmAvailable: boolean;
  };
  stats: {
    activeCount: number;
    pinnedCount: number;
    fadingSoonCount: number;
    archivedCount: number;
    todayJournalCount: number;
  };
}

export interface BotMemorySleepReport {
  botId: string;
  ranAt: string;
  mode: "llm_and_decay" | "decay_only" | "skipped";
  skippedReason?: "no_changes" | "already_slept_today" | "hub_locked" | "busy";
  promotedCount: number;
  mergedCount: number;
  supersededCount: number;
  decayedCount: number;
  evictedCount: number;
  lossCapTriggered: boolean;
  rejectedBlockedCount?: number;
  unsafeBlockedCount?: number;
  summary: string;
  modelUsed?: string;
  fallbackReason?: string;
}

// ── Per-Bot Messages & Stream Events ────────────────────────────────────────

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

export interface BotQueuedMessageRecord {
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

export interface BotMessageSourceMeta {
  fromBotId?: string;
  fromBotName?: string;
  subject?: string;
  count?: number;
  batchId?: string;
  timerTitle?: string;
  actionId?: string;
  handoffId?: string;
  handoffMode?: BotHandoffMode;
  generatorMode?: BotHandoffGeneratorMode;
}

export interface BotMessageRecord {
  id: string;
  ts: string;
  role: "user" | "bot";
  channel: string;
  sender: string;
  text: string;
  images?: BotMessageImage[];
  eventKind?: BotMessageEventKind;
  wakeSource?: BotWakeSource;
  threadTaskId?: string;
  sourceMeta?: BotMessageSourceMeta;
  context?: BotMessageContext;
  reasoning?: string;
  meta?: string;
  tools?: BotMessageToolCall[];
  blocks?: BotMessageBlock[];
  turnMeta?: BotTurnMeta;
  scopedDirs?: string[];
  collab?: BotCollabSummary;
}

export interface BotLiveToolState {
  toolId: string;
  name: string;
  status: "running" | "done" | "error";
  summary?: string;
  durationMs?: number;
}

export interface BotActiveTurnSnapshot {
  turnId?: string;
  startedAt?: number;
  channel: string;
  text: string;
  reasoning?: string;
  tools: BotLiveToolState[];
  blocks?: BotMessageBlock[];
  internal?: boolean;
  statusLabel?: string;
  stopping?: boolean;
}

export type BotStreamEvent =
  | {
      type: "connected";
      botId: string;
      activeTurn: BotActiveTurnSnapshot | null;
      queuedMessages?: BotQueuedMessageRecord[];
      queuePausedReason?: BotQueuePauseReason | null;
      seq?: number;
    }
  | {
      type: "turn_start";
      botId: string;
      channel: string;
      turnId?: string;
      startedAt?: number;
      userMessage?: BotMessageRecord;
      internal?: boolean;
      statusLabel?: string;
      seq?: number;
    }
  | { type: "delta"; botId: string; text: string; seq?: number }
  | { type: "reasoning_delta"; botId: string; text: string; seq?: number }
  | { type: "tool_start"; botId: string; toolId: string; name: string; seq?: number }
  | { type: "tool_update"; botId: string; toolId: string; name: string; summary: string; seq?: number }
  | {
      type: "tool_end";
      botId: string;
      toolId: string;
      name: string;
      ok: boolean;
      summary?: string;
      durationMs?: number;
      seq?: number;
    }
  | {
      type: "turn_status";
      botId: string;
      turnId?: string;
      statusLabel?: string;
      seq?: number;
    }
  | { type: "turn_stopping"; botId: string; turnId?: string; seq?: number }
  | { type: "turn_end"; botId: string; botMessage: BotMessageRecord; seq?: number }
  | {
      type: "queue_updated";
      botId: string;
      items: BotQueuedMessageRecord[];
      pausedReason: BotQueuePauseReason | null;
      seq?: number;
    }
  | {
      type: "project_switched";
      botId: string;
      activeProjectId: string;
      selectedProjectIds: string[];
      projects: BotProjectRecord[];
      seq?: number;
    }
  | { type: "mailbox_updated"; botId: string; unreadMailCount: number; seq?: number }
  | { type: "memory_updated"; botId: string; seq?: number }
  | { type: "context_usage"; botId: string; usage: BotContextUsage | null; seq?: number }
  | { type: "context_reset"; botId: string; message: BotMessageRecord; handoff?: BotHandoffSummary; seq?: number }
  | { type: "error"; botId: string; code: string; message: string; seq?: number }
  | { type: "pong" };

export interface HubServerConfig {
  port: number;
  host: string;
  devtailorPort?: number;
  devtailorHost?: string;
}

export type RestartRequestStatus =
  | "pending"
  | "ready"
  | "executed"
  | "rejected"
  | "cancelled"
  | "expired";

export interface RestartRequestBusyBotSnapshot {
  botId: string;
  botName: string;
  activeTurns: number;
  statusLabel?: string;
}

export interface RestartRequestRecord {
  id: string;
  workspaceId: string;
  requesterBotId: string;
  requesterBotName: string;
  reason: string;
  sync: boolean;
  sourceDir?: string;
  resumePrompt?: string;
  autoResume?: boolean;
  originChannel?: string;
  requiredApproverBotIds: string[];
  approvedByBotIds: string[];
  rejectedBy?: { botId: string; botName: string; reason: string; at: string };
  waitingBusyBots: RestartRequestBusyBotSnapshot[];
  drainNotified: boolean;
  approvalsNotified: boolean;
  status: RestartRequestStatus;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface WsBotSocketData {
  kind?: "browser" | "edge_node";
  botId: string;
  workspaceId?: string;
  pairingId?: string;
  nodeBotKey?: { nodeId: string; botId: string };
  unsubscribeBot?: () => void;
  unsubscribeWorkspace?: () => void;
  unsubscribeNodeBot?: () => void;
}

import type { GroupDiscussionStatus } from "./group-chat.js";

export {
  GLOBAL_GROUP_CHANNEL_ID,
  type GroupBotCursorStatus,
  type GroupChannelScope,
  type GroupChannelSummary,
  type GroupDiscussionStatus,
  type GroupDiscussionTopic,
  type GroupMessageKind,
  type GroupMessageRecord,
  type GroupMessageSenderType,
  type WorkspaceGroupStateFile,
} from "./group-chat.js";
