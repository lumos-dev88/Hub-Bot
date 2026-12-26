/**
 * Hub-Bot — Multi-Bot Runtime Manager
 *
 * Supervises each Bot's Agent Adapter + dedicated per-Bot channel runners
 * (WeChat, DingTalk, Feishu) + shared DevTailor LAN pairing gateway,
 * enforces per-Bot FIFO prompt serialization, and guarantees clean teardown on exit.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isLocked, readAuthToken } from "../core/config.js";
import { resolveHubPort } from "../core/env.js";
import { AppError } from "../core/http.js";
import { createLogger, type LogContext, type Logger } from "../core/logger.js";
import { resolveAsr } from "../services/asr.js";
import { TtsService, type ChannelVoiceTranscoder, type TtsCacheStats, type TtsFetchLike } from "../services/tts.js";
import { AcpAdapter, antigravityAcpSpec, resolveWorkingDir } from "../adapters/acp-adapter.js";
import { ClaudeAdapter } from "../adapters/claude-adapter.js";
import { CodexAdapter } from "../adapters/codex-adapter.js";
import type { BotChannelRunner, ChannelVoiceSendResult } from "../channels/contract.js";
import { chunkText, sendText } from "../channels/wechat/ilink.js";
import { sendTtsAsMp3File } from "../channels/wechat/media.js";
import { stripMarkdown } from "../channels/wechat/text-utils.js";
import {
  BotWechatRunner,
  WechatQrManager,
  type WechatQrSession,
  type WechatQrStatusResult,
} from "../channels/wechat/runner.js";
import { BotDingTalkRunner } from "../channels/dingtalk/index.js";
import { BotFeishuRunner } from "../channels/feishu/index.js";
import { consumePendingPostRestartHook, type ActiveBusyBotWarning } from "./hub-restart.js";
import { RestartCoordinator } from "./restart-coordinator.js";
import { ActionQueueStore } from "./action-queue.js";
import { WorkspaceAnnouncementStore } from "./announcements.js";
import {
  DEFAULT_DISCUSSION_GRACE_TIMEOUT_MS,
  GLOBAL_GROUP_CHANNEL_ID,
  MAX_GROUP_SYNC_CHARS,
  WorkspaceGroupChatStore,
  makeDepartmentChannelId,
} from "./group-chat.js";
import {
  isBotInLeaderScopeOrUnassigned,
  resolveDepartmentLeaderId,
} from "./org-hierarchy.js";
import { GroupChatCoordinator } from "./group-chat-coordinator.js";
import { MemoryHandoffCoordinator } from "./memory-handoff-coordinator.js";
import {
  WorkspaceOpsCoordinator,
  type PublishWorkspaceAnnouncementInput,
  type PublishWorkspaceAnnouncementResult,
} from "./workspace-ops-coordinator.js";
import {
  MAX_IMAGES_PER_MESSAGE,
  buildBotMediaUrl,
  resolveBotMediaFile,
  saveBotUploadedImage,
  stripImageFilePaths,
  type ResolvedBotMediaFile,
  type SaveBotUploadedImageInput,
} from "./bot-media.js";
import { BotMemoryStore } from "./bot-memory.js";
import { BotHandoffStore } from "./bot-handoff.js";
import { QuietHoursStore } from "./quiet-hours.js";
import { ProjectTableStore } from "./project-tables.js";
import {
  InternalGitStore,
  normalizeEdgePushBranch,
  normalizeGitRepoNameFromDir,
  resolveGitTopLevel,
} from "../git/store.js";
import type {
  GitWorktreeView,
  InternalGitRepoInfo,
  InternalGitWorktreeCleanupWarning,
} from "../git/types.js";
import {
  cleanupLocalTaskWorktree,
  createLocalTaskWorktree,
  inspectLocalWorktreeStatus,
  pushLocalTaskWorktree,
  type PushLocalTaskWorktreeResult,
} from "../git/worktree.js";
import {
  McpGatewayManager,
  type McpGatewayFetchLike,
  type McpGatewayStats,
} from "../mcp/gateway.js";
import { handleBotMcpRequest } from "../mcp/mcp-endpoint.js";
import { EdgeNodeRegistry } from "../nodes/registry.js";
import type {
  EdgeNodeAdoptedBinding,
  EdgeNodeMcpTunnelRequest,
  EdgeNodeMcpTunnelResponse,
  NodeBotView,
} from "../nodes/types.js";
import {
  RemoteEdgeAdapter,
  buildEdgeHubMcpSpec,
  mergeEdgeHubMcpServers,
  removeEdgeHubMcpServers,
} from "./remote-edge-adapter.js";
import { BotStore, type ActivePairCode } from "./store.js";
import { ScoutService, ensureSafeScoutReposDir, type ScoutTrippedModelView } from "./scout.js";
import type { ScoutBatchSnapshot } from "./scout-pool.js";
import type { ScoutFetchLike } from "./scout-runner.js";
import { BotStreamCoalescer } from "./stream-coalescer.js";
import {
  buildTaskAutoRetryPrompt,
  buildTaskInterruptionAlertBody,
  classifyUpstreamErrorText,
  describeInterruptionReason,
  isRetryableAdapterError,
  resolveTaskWatchdogConfig,
  shouldSuppressWatchdogAlert,
  type ResolvedTaskWatchdogConfig,
  type TaskWatchdogOptions,
} from "./task-watchdog.js";
import { TimerScheduler, type TimerSchedulerOptions } from "./timers.js";
import { TodoStore } from "./todos.js";
import {
  buildDirectChatOrgPolicyBlock,
  buildPassiveMailboxUpdatesBlock,
  buildWorkspaceAnnouncementsBlock,
  buildWorkspaceOnboardingBlock,
  buildWorkspaceScopeBlock,
  formatEdgeLeaseDir,
  isFileWriteToolName,
  leaseKeysOverlap,
} from "./prompt-builders.js";
import {
  appendReasoningBlock,
  appendTextBlock,
  finalizeTurnBlocks,
  upsertToolBlock,
} from "./turn-blocks.js";
import {
  DEFAULT_CRASH_RECOVERY_DELAY_MS,
  TurnRecoveryStore,
  type ConsumedCrashRecoveries,
} from "./turn-recovery.js";
export {
  buildDirectChatOrgPolicyBlock,
  buildWorkspaceAnnouncementsBlock,
  buildWorkspaceOnboardingBlock,
  buildWorkspaceScopeBlock,
  isFileWriteToolName,
};
import type {
  AcpHttpMcpServer,
  AcpPromptCapabilities,
  ActionItemRecord,
  ActionItemReply,
  AgentFrameworkId,
  BotActiveTurnSnapshot,
  BotAgentAdapter,
  BotChannelSummary,
  BotChannelType,
  BotCollabSummary,
  BotContextUsage,
  BotDraftInput,
  BotEdgeHostRuntimeView,
  BotFrameworkConfig,
  BotHandoffMode,
  BotHandoffRecord,
  BotHandoffSummary,
  BotLiveToolState,
  BotMailboxMessage,
  BotMemoryActor,
  BotMemoryFactView,
  BotMemorySleepReport,
  BotMemorySnapshot,
  BotMessageBlock,
  BotMessageContext,
  BotMessageEventKind,
  BotMessageImage,
  BotMessageImageInputRef,
  BotMessageRecord,
  BotMessageSourceMeta,
  BotMessageToolCall,
  BotModelOption,
  BotQueuedMessageRecord,
  BotQueuePauseReason,
  BotRecord,
  BotRoleTier,
  BotRuntimeView,
  BotStreamEvent,
  BotTurnMeta,
  BotTurnVerdict,
  BotWakeSource,
  DirectChatPolicy,
  EscalationChainNode,
  EscalationTargetView,
  PromptImageInput,
  HubGlobalEvent,
  LinkedTasksRollup,
  MailboxDeliveryMode,
  MailboxMessageKind,
  NormalizedAgentEvent,
  ProjectRowComment,
  ProjectStatusSemantic,
  ProjectTableRow,
  ProjectTableRowView,
  ProjectTableSchema,
  PromptResult,
  RestartRequestRecord,
  ScheduledTimerRecord,
  SwarmTaskIsolationMode,
  SwarmTaskRecord,
  SwarmTaskStatus,
  SwarmTaskWorktreeRecord,
  TableRowRef,
  TaskInterruptionReason,
  BotBlackboardEntry,
  WorkspaceAnnouncementRecord,
  WorkspaceDraftInput,
  WorkspaceRecord,
  WorkspaceSummary,
} from "./types.js";

export interface SendMailboxInput {
  fromBotId: string;
  to: string;
  kind?: MailboxMessageKind;
  deliveryMode?: MailboxDeliveryMode;
  subject?: string;
  body: string;
  taskId?: string;
  guidedDirs?: string[];
  autoWake?: boolean;
}

export interface WaitMailboxInput {
  taskIds?: string[];
  fromBots?: string[];
  timeoutMs?: number;
}

export interface WaitMailboxResult {
  timedOut: boolean;
  interrupted?: boolean;
  waitedMs: number;
  messages: Array<{
    id: string;
    ts: string;
    fromBotId: string;
    fromBotName: string;
    fromTier: string;
    kind: MailboxMessageKind;
    subject: string;
    body: string;
    taskId?: string;
    guidedDirs?: string[];
  }>;
}

export interface SendMailboxResult {
  message: BotMailboxMessage;
  autoWakeScheduled: boolean;
  wakeSkippedReason?: string;
}

export interface EscalateToSuperiorInput {
  messageId?: string;
  subject?: string;
  summary?: string;
  deliveryMode?: MailboxDeliveryMode;
}

export interface EscalateToSuperiorResult {
  mail: BotMailboxMessage;
  delivered: boolean;
  waking: boolean;
  superiorBotId: string;
  superiorBotName: string;
  superiorTier: BotRoleTier;
  chain: EscalationChainNode[];
}

export interface RecruitAgentInput {
  workspaceId?: string;
  name: string;
  tier: "lead" | "worker";
  roleTitle?: string;
  description?: string;
  reportsTo?: string;
  framework?: AgentFrameworkId;
  frameworkConfig?: BotFrameworkConfig;
  guidedDirs?: string[];
  nodeKey?: string;
  command?: string;
  args?: string[];
  model?: string;
}

export interface AdoptEdgeBotInput {
  workspaceId?: string;
  name?: string;
  tier?: BotRoleTier;
  roleTitle?: string;
  reportsTo?: string;
  description?: string;
}

export interface AssignTeamRoleInput {
  targetBotId: string;
  tier?: BotRoleTier;
  reportsTo?: string;
  roleTitle?: string;
  name?: string;
  description?: string;
  enabled?: boolean;
}

export interface CreateTeamTaskInput {
  workspaceId?: string;
  title: string;
  description?: string;
  acceptance?: string;
  tableRef?: TableRowRef;
  assignee: string;
  parentTaskId?: string;
  blockedBy?: string[];
  guidedDirs?: string[];
  notifyAssignee?: boolean;
  isolation?: SwarmTaskIsolationMode;
  branchName?: string;
  baseBranch?: string;
}

export type {
  PublishWorkspaceAnnouncementInput,
  PublishWorkspaceAnnouncementResult,
};

const DEFAULT_MAX_AUTO_WAKE_HOPS = 8;
const DEFAULT_MAX_STAFF_BOTS = 12;

export interface PeerBotCollabRequest {
  fromBotId: string;
  toBotId: string;
  mode: "consult" | "delegate_edit";
  goal: string;
  scopedDirs?: string[];
  acceptance?: string;
  callChain?: string[];
}

export interface PeerBotCollabResult {
  fromBotId: string;
  toBotId: string;
  toBotName: string;
  mode: "consult" | "delegate_edit";
  scopedDirs: string[];
  reply: string;
  durationMs: number;
}

const MAX_COLLAB_CHAIN_DEPTH = 2;

export type AdapterFactory = (bot: BotRecord) => BotAgentAdapter | null;

export interface BrowserToolDescriptor {
  name: string;
  description: string;
  inputSchema: unknown;
}

export interface BrowserToolsProvider {
  list: () => BrowserToolDescriptor[];
  call: (name: string, args: unknown) => Promise<unknown>;
}

export interface ManagedDevTailorGateway {
  stop: () => Promise<void>;
  browserTools: () => BrowserToolsProvider;
}

export interface ChannelRunnerFactories {
  createWechatRunner?: (botId: string) => BotWechatRunner;
  createDingTalkRunner?: (botId: string) => BotChannelRunner;
  createFeishuRunner?: (botId: string) => BotChannelRunner;
}

interface PendingTurnTool {
  toolId: string;
  name: string;
  startedAt: number;
  summary?: string;
}

interface ActiveChannelTurn {
  channel: string;
  botMessageId: string;
  sink?: (text: string, messageId?: string) => Promise<void> | void;
  toolReplied: boolean;
  restartRequested?: boolean;
  stopping?: boolean;
  interruptedByUser?: boolean;
  internal?: boolean;
  statusLabel?: string;
  callChain: string[];
  mailHopCount: number;
  discussionTopicId?: string;
  discussionRound?: number;
  groupChannelId?: string;
  startedAt: number;
  lastActivityAt: number;
  trackedTaskIds: Set<string>;
  sentMailRecipients: Set<string>;
  sentMailTaskIds: Set<string>;
  delegatedParentTaskIds: Set<string>;
  streamText: string;
  reasoningText: string;
  tools: BotMessageToolCall[];
  pendingTools: Map<string, PendingTurnTool>;
  blocks: BotMessageBlock[];
  activeScopeDirs?: string[];
  readOnlyScope?: boolean;
}

interface ActiveMailboxWaiter {
  id: string;
  botId: string;
  taskIdSet: Set<string> | null;
  fromBotIdSet: Set<string> | null;
  resolve: (result: { timedOut: boolean; interrupted?: boolean; messages: BotMailboxMessage[] }) => void;
  timer: ReturnType<typeof setTimeout>;
  keepaliveTimer: ReturnType<typeof setInterval>;
}

interface TurnSettlementSummary {
  outcome: "ok" | "error" | "shutdown";
  finalText: string;
  errorMessage?: string;
  durationMs: number;
  toolCount: number;
  sentMailRecipients: Set<string>;
  sentMailTaskIds: Set<string>;
  delegatedParentTaskIds: Set<string>;
}

export type ExternalVoiceChannel = "wechat" | "dingtalk" | "feishu";

export interface SendChannelVoiceOptions {
  text: string;
  channel?: "auto" | ExternalVoiceChannel;
  to?: string;
  voice?: string;
  speechRate?: number;
}

export interface SendChannelVoiceResult extends ChannelVoiceSendResult {
  channel: ExternalVoiceChannel;
}

interface ParkedAdapterMeta {
  sessionId?: string;
  currentModelId?: string;
  availableModels?: BotModelOption[];
  promptCapabilities?: AcpPromptCapabilities;
  supportsCompact?: boolean;
}

const DEFAULT_IDLE_ADAPTER_PARK_MS = 15 * 60 * 1000;

export interface DirectoryLeaseDiagnosticsSnapshot {
  active: Array<{
    dir: string;
    holderBotId: string;
    holderBotName: string;
    acquiredAt: number;
  }>;
  waiting: Array<{
    botId: string;
    botName: string;
    dirs: string[];
    blockedByBotIds: string[];
    blockedByBotNames: string[];
    waitingSince: number;
  }>;
}

export interface HubDiagnosticsSnapshot {
  ts: string;
  uptimeSeconds: number;
  locked: boolean;
  bots: Array<{
    botId: string;
    botName: string;
    workspaceId: string;
    tier: BotRoleTier;
    status: string;
    activeTurns: number;
    queueDepth: number;
    parked: boolean;
    parkCount: number;
    restartCount: number;
  }>;
  scout: {
    enabled: boolean;
    running: number;
    free: number;
    queued: number;
    maxConcurrency: number;
    trippedModels: ScoutTrippedModelView[];
  };
  tts: {
    ready: boolean;
    cache: TtsCacheStats;
  };
  groupDiscussions: {
    openCount: number;
    summarizingCount: number;
  };
  mcpGateway: McpGatewayStats;
  restartRequests: RestartRequestRecord[];
  dirLeases: DirectoryLeaseDiagnosticsSnapshot;
}

interface BotSlot {
  adapter: BotAgentAdapter | null;
  wechat: BotWechatRunner | null;
  dingtalk: BotChannelRunner | null;
  feishu: BotChannelRunner | null;
  lastExternalChannel?: ExternalVoiceChannel;
  queue: Promise<unknown>;
  activeTurns: number;
  pendingDispatches: number;
  interruptGeneration: number;
  stopGeneration: number;
  forceResetGeneration: number;
  activeTurn: ActiveChannelTurn | null;
  queuedMessages: BotQueuedMessageRecord[];
  queuePausedReason: BotQueuePauseReason | null;
  steerPending: boolean;
  drainingQueue: boolean;
  contextOpInFlight: boolean;
  lastError?: string;
  lastMemorySessionId?: string;
  lastMemoryFingerprint?: string;
  contextUsage?: BotContextUsage;
  lastActivityAt?: number;
  parkedAt?: number;
  parkingInFlight?: boolean;
  parkedMeta?: ParkedAdapterMeta;
  parkCount: number;
  restartCount: number;
  hasStartedAdapter: boolean;
  awaitingEdgeReconnect?: boolean;
}

function buildBotMcpServers(botId: string, hubDir: string): AcpHttpMcpServer[] {
  const port = resolveHubPort();
  const token = readAuthToken(hubDir);
  return [
    {
      type: "http",
      name: "hub-bot",
      url: `http://127.0.0.1:${port}/mcp/bots/${encodeURIComponent(botId)}`,
      headers: token ? [{ name: "Authorization", value: `Bearer ${token}` }] : [],
    },
  ];
}

export function defaultAdapterFactory(bot: BotRecord): BotAgentAdapter | null {
  if (bot.framework === "antigravity") {
    return new AcpAdapter(antigravityAcpSpec());
  }
  if (bot.framework === "claude-code") {
    return new ClaudeAdapter();
  }
  if (bot.framework === "codex") {
    return new CodexAdapter();
  }
  if (bot.framework === "opencode") {
    return new AcpAdapter({
      framework: "opencode",
      command: "opencode",
      args: () => ["acp"],
    });
  }
  if (bot.framework === "custom") {
    const rawCmd = bot.frameworkConfig.endpointOrCommand?.trim();
    if (rawCmd && !rawCmd.startsWith("http://") && !rawCmd.startsWith("https://")) {
      const parts = rawCmd.split(/\s+/).filter(Boolean);
      if (parts.length > 0) {
        return new AcpAdapter({
          framework: "custom",
          command: parts[0],
          args: () => parts.slice(1),
        });
      }
    }
  }
  return null;
}

export class BotRuntimeManager {
  readonly store: BotStore;
  readonly wechatQr: WechatQrManager;
  readonly quietHours: QuietHoursStore;
  readonly scout: ScoutService;
  readonly timers: TimerScheduler;
  readonly actions: ActionQueueStore;
  readonly todos: TodoStore;
  readonly announcements: WorkspaceAnnouncementStore;
  readonly groupChat: WorkspaceGroupChatStore;
  readonly tables: ProjectTableStore;
  readonly gitRepos: InternalGitStore;
  readonly mcpGateway: McpGatewayManager;
  readonly edgeNodes: EdgeNodeRegistry;
  readonly memory: BotMemoryStore;
  readonly handoffs: BotHandoffStore;
  readonly tts: TtsService;
  readonly turnRecovery: TurnRecoveryStore;
  readonly restartCoordinator: RestartCoordinator;
  private readonly slots = new Map<string, BotSlot>();
  private readonly memoryHandoffCoordinator: MemoryHandoffCoordinator;
  private readonly workspaceOpsCoordinator: WorkspaceOpsCoordinator;
  private readonly groupChatCoordinator: GroupChatCoordinator;
  private readonly eventListeners = new Map<string, Set<(ev: BotStreamEvent) => void>>();
  private readonly globalEventListeners = new Set<(ev: HubGlobalEvent) => void>();
  private readonly nowFn: () => Date;
  private readonly executedPostRestartJobs = new Set<string>();
  private readonly postRestartHandledBots = new Set<string>();
  private readonly idleAdapterParkMs: number;
  private readonly crashRecoveryDelayMs: number;
  private readonly edgeReconnectGraceMs: number;
  private readonly startedAtMs: number;
  private readonly seenConnectedEdgeNodes = new Set<string>();
  private edgeReconnectGraceTimer: ReturnType<typeof setTimeout> | null = null;
  private crashRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pendingMailboxWakes = new Set<string>();
  private readonly mailboxWaiters = new Map<string, Set<ActiveMailboxWaiter>>();
  private readonly maxConcurrentGroupWakes: number;
  private readonly discussionGraceTimeoutMs: number;
  private readonly mailboxWakePromises = new Set<Promise<void>>();
  private readonly pendingTaskRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly taskWatchdogConfig: ResolvedTaskWatchdogConfig;
  private readonly streamCoalescer: BotStreamCoalescer;
  private readonly maxAutoWakeHops: number;
  private readonly maxStaffBots: number;
  private readonly createAdapter: AdapterFactory;
  private readonly runnerFactories: ChannelRunnerFactories;
  private readonly sendWechatTextFn: typeof sendText;
  private readonly isHubLockedFn: () => boolean;
  private readonly baseLogger: Logger;
  private readonly customLog?: (msg: string) => void;
  private readonly customLogError?: (msg: string) => void;
  private devtailorGateway: ManagedDevTailorGateway | null = null;
  private customBrowserTools: BrowserToolsProvider | null = null;
  private shuttingDown = false;

  constructor(opts?: {
    store?: BotStore;
    wechatQr?: WechatQrManager;
    createAdapter?: AdapterFactory;
    runnerFactories?: ChannelRunnerFactories;
    browserTools?: BrowserToolsProvider | null;
    sendWechatText?: typeof sendText;
    isHubLocked?: () => boolean;
    timerOptions?: Partial<Pick<TimerSchedulerOptions, "tickIntervalMs" | "expiryWindowMs" | "now">>;
    taskWatchdogOptions?: TaskWatchdogOptions;
    scoutFetchImpl?: ScoutFetchLike;
    scoutCoalesceMs?: number;
    streamCoalesceMs?: number;
    scoutDisableRg?: boolean;
    scoutReposDir?: string;
    ttsFetchImpl?: TtsFetchLike;
    ttsTranscoder?: ChannelVoiceTranscoder;
    mcpGatewayFetchImpl?: McpGatewayFetchLike;
    mcpToolCacheTtlMs?: number;
    maxAutoWakeHops?: number;
    maxStaffBots?: number;
    maxConcurrentGroupWakes?: number;
    discussionGraceTimeoutMs?: number;
    idleAdapterParkMs?: number;
    crashRecoveryDelayMs?: number;
    crashRecoveryMaxAgeMs?: number;
    crashRecoveryMaxAttempts?: number;
    crashRecoveryWindowMs?: number;
    edgeReconnectGraceMs?: number;
    restartRequestTtlMs?: number;
    log?: (msg: string) => void;
    logError?: (msg: string) => void;
  }) {
    this.store = opts?.store ?? new BotStore();
    this.wechatQr = opts?.wechatQr ?? new WechatQrManager();
    this.createAdapter = opts?.createAdapter ?? ((bot) => this.createDefaultAdapter(bot));
    this.runnerFactories = opts?.runnerFactories ?? {};
    this.customBrowserTools = opts?.browserTools ?? null;
    this.sendWechatTextFn = opts?.sendWechatText ?? sendText;
    this.isHubLockedFn = opts?.isHubLocked ?? isLocked;
    this.maxAutoWakeHops = Math.max(1, opts?.maxAutoWakeHops ?? DEFAULT_MAX_AUTO_WAKE_HOPS);
    this.maxStaffBots = Math.max(2, opts?.maxStaffBots ?? DEFAULT_MAX_STAFF_BOTS);
    this.maxConcurrentGroupWakes = Math.max(1, Math.floor(opts?.maxConcurrentGroupWakes ?? 3));
    this.discussionGraceTimeoutMs = Math.max(
      20,
      Math.floor(opts?.discussionGraceTimeoutMs ?? DEFAULT_DISCUSSION_GRACE_TIMEOUT_MS),
    );
    this.idleAdapterParkMs =
      opts?.idleAdapterParkMs !== undefined ? opts.idleAdapterParkMs : DEFAULT_IDLE_ADAPTER_PARK_MS;
    this.crashRecoveryDelayMs =
      opts?.crashRecoveryDelayMs !== undefined
        ? opts.crashRecoveryDelayMs
        : DEFAULT_CRASH_RECOVERY_DELAY_MS;
    this.taskWatchdogConfig = resolveTaskWatchdogConfig(opts?.taskWatchdogOptions);
    this.streamCoalescer = new BotStreamCoalescer(
      (botId, ev) => this.emitBotEventRaw(botId, ev),
      { coalesceMs: opts?.streamCoalesceMs },
    );
    this.baseLogger = createLogger({ module: "bots" });
    this.customLog = opts?.log;
    this.customLogError = opts?.logError;
    this.nowFn = opts?.timerOptions?.now ?? (() => new Date());
    this.startedAtMs = this.nowFn().getTime();
    this.edgeReconnectGraceMs = Math.max(
      0,
      opts?.edgeReconnectGraceMs !== undefined ? opts.edgeReconnectGraceMs : 30_000,
    );
    this.quietHours = new QuietHoursStore(this.store.hubDir);
    this.memory = new BotMemoryStore({
      getMemoryDir: (botId) => this.store.memoryDir(botId),
      getTimezoneOffsetMinutes: () => this.quietHours.getConfig().timezoneOffsetMinutes,
      now: () => this.nowFn(),
      onMemoryChanged: (botId) => {
        this.emitBotEvent(botId, { type: "memory_updated", botId });
      },
    });
    this.handoffs = new BotHandoffStore({
      getHandoffsDir: (botId) => this.store.handoffsDir(botId),
      now: () => this.nowFn(),
    });
    this.tts = new TtsService({
      hubDir: this.store.hubDir,
      fetchImpl: opts?.ttsFetchImpl,
      transcoder: opts?.ttsTranscoder,
    });
    this.turnRecovery = new TurnRecoveryStore({
      hubDir: this.store.hubDir,
      maxAgeMs: opts?.crashRecoveryMaxAgeMs,
      maxCrashRecoveries: opts?.crashRecoveryMaxAttempts,
      crashLoopWindowMs: opts?.crashRecoveryWindowMs,
      now: () => this.nowFn(),
    });
    this.announcements = new WorkspaceAnnouncementStore({
      hubDir: this.store.hubDir,
      now: () => this.nowFn(),
      hasWorkspace: (workspaceId) => Boolean(this.store.getWorkspace(workspaceId)),
    });
    this.groupChat = new WorkspaceGroupChatStore({
      hubDir: this.store.hubDir,
      now: () => this.nowFn(),
      hasWorkspace: (workspaceId) => Boolean(this.store.getWorkspace(workspaceId)),
    });
    this.tables = new ProjectTableStore({
      hubDir: this.store.hubDir,
      now: () => this.nowFn(),
      hasWorkspace: (workspaceId) => Boolean(this.store.getWorkspace(workspaceId)),
      onEvent: (ev) => {
        this.emitGlobalEvent({
          type: "table_updated",
          ts: this.nowFn().toISOString(),
          workspaceId: ev.workspaceId,
          tableId: ev.tableId,
          ...(ev.rowId ? { rowId: ev.rowId } : {}),
          reason: ev.reason,
        });
      },
    });
    this.gitRepos = new InternalGitStore({
      hubDir: this.store.hubDir,
    });
    this.mcpGateway = new McpGatewayManager({
      hubDir: this.store.hubDir,
      now: () => this.nowFn(),
      hasWorkspace: (workspaceId) => Boolean(this.store.getWorkspace(workspaceId)),
      fetchImpl: opts?.mcpGatewayFetchImpl,
      toolCacheTtlMs: opts?.mcpToolCacheTtlMs,
      onEvent: (ev) => {
        this.emitGlobalEvent({
          type: "mcp_servers_updated",
          ts: this.nowFn().toISOString(),
          ...(ev.serverId ? { serverId: ev.serverId } : {}),
          reason: ev.reason,
        });
      },
    });
    this.edgeNodes = new EdgeNodeRegistry({
      hubDir: this.store.hubDir,
      now: () => this.nowFn(),
      getAdoptedBindings: (pairingId) => this.getAdoptedBindingsForNode(pairingId),
      handleMcpTunnelRequest: (req) => this.handleEdgeMcpTunnelRequest(req),
      onEvent: (ev) => {
        this.emitGlobalEvent({
          type: "edge_node_updated",
          ts: this.nowFn().toISOString(),
          nodeId: ev.nodeId,
          reason: ev.reason,
        });
        if (ev.reason === "connected") {
          this.seenConnectedEdgeNodes.add(ev.nodeId);
          void this.promotePendingEdgeBotsForNode(ev.nodeId).finally(() => {
            this.wakeEdgeBotsWithUnreadMail(ev.nodeId);
          });
        }
      },
    });
    this.scout = new ScoutService({
      hubDir: this.store.hubDir,
      scoutReposDir: opts?.scoutReposDir,
      isLocked: () => this.isHubLockedFn(),
      fetchImpl: opts?.scoutFetchImpl,
      coalesceWindowMs: opts?.scoutCoalesceMs,
      disableRg: opts?.scoutDisableRg,
      onBatchesReady: (botId, batches) => {
        this.scheduleScoutWakeup(botId, batches);
      },
    });
    this.timers = new TimerScheduler({
      hubDir: this.store.hubDir,
      ...(opts?.timerOptions ?? {}),
      now: () => this.nowFn(),
      isLocked: () => this.isHubLockedFn(),
      getQuietHours: () => this.quietHours.getConfig(),
      onTickMaintenance: () => {
        this.actions.resurfaceDueSnoozed();
        this.runTaskWatchdogSweep();
        void this.sweepIdleAdapters().catch((err) => {
          this.logErr(`空闲适配器休眠巡检异常: ${String(err)}`, { module: "bots" });
        });
        void this.triggerQuietHoursMemorySleepSweep().catch((err) => {
          this.logErr(`夜间记忆睡眠整理巡检异常: ${String(err)}`, { module: "bot-memory-sleep" });
        });
      },
      onEvent: (ev) => {
        this.emitGlobalEvent({
          type: "timer_updated",
          ts: this.nowFn().toISOString(),
          scope: ev.scope,
          ...(ev.workspaceId ? { workspaceId: ev.workspaceId } : {}),
          ...(ev.timerId ? { timerId: ev.timerId } : {}),
          reason: ev.reason,
        });
      },
      sendWechatText: async (botId, text) => {
        await this.sendProactiveWechatText(botId, text);
      },
      wakeBot: async (timer) => {
        await this.dispatchTimerWake(timer);
      },
      resolveBotInWorkspace: (idOrName, workspaceId) => this.store.findBotByIdOrName(idOrName, workspaceId),
      resolveBotGlobal: (idOrName) => this.store.findBotByIdOrName(idOrName),
      hasWorkspace: (workspaceId) => Boolean(this.store.getWorkspace(workspaceId)),
      getDefaultWorkspaceId: () => this.store.defaultWorkspaceId(),
      findWechatBot: (workspaceId) => {
        const scoped = workspaceId ? this.store.listBots(workspaceId) : this.store.listBots();
        const pickPreferred = (list: BotRecord[]): BotRecord | null =>
          list.find((b) => b.tier === "leader" && Boolean(this.getWechatNotifyTarget(b.id))) ??
          list.find((b) => Boolean(this.getWechatNotifyTarget(b.id))) ??
          null;
        return pickPreferred(scoped);
      },
    });
    this.actions = new ActionQueueStore({
      hubDir: this.store.hubDir,
      now: () => this.nowFn(),
      isLocked: () => this.isHubLockedFn(),
      hasWorkspace: (workspaceId) => Boolean(this.store.getWorkspace(workspaceId)),
      listWorkspaceIds: () => this.store.listWorkspaces().map((w) => w.id),
      getDefaultWorkspaceId: () => this.store.defaultWorkspaceId(),
      onReplyWakeBot: (item, reply) => this.workspaceOpsCoordinator.scheduleActionReplyWake(item, reply),
      onEvent: (ev) => {
        this.emitGlobalEvent({
          type: "action_updated",
          ts: this.nowFn().toISOString(),
          workspaceId: ev.workspaceId,
          ...(ev.actionId ? { actionId: ev.actionId } : {}),
          reason: ev.reason,
        });
      },
    });
    this.todos = new TodoStore({
      hubDir: this.store.hubDir,
      now: () => this.nowFn(),
      hasWorkspace: (workspaceId) => Boolean(this.store.getWorkspace(workspaceId)),
      listWorkspaceIds: () => this.store.listWorkspaces().map((w) => w.id),
      getDefaultWorkspaceId: () => this.store.defaultWorkspaceId(),
      getWorkspaceActions: (workspaceId) => this.actions.listActiveWorkspaceActions(workspaceId),
      getWorkspaceTasks: (workspaceId) => this.store.listSwarmTasks({ workspaceId }),
      createLinkedTimer: (todo, caller) =>
        this.timers.createTimer(
          {
            title: todo.title,
            message: todo.notes || todo.title,
            kind: "notify_user",
            scope: todo.scope,
            ...(todo.workspaceId ? { workspaceId: todo.workspaceId } : {}),
            fireAt: todo.remindAt!,
            repeatRule: todo.repeatRule,
            linkedTodoId: todo.id,
            creatorBotId: caller.botId,
          },
          caller,
        ),
      cancelLinkedTimer: (timerId) => {
        this.timers.cancelTimer(timerId);
      },
      onEvent: (ev) => {
        this.emitGlobalEvent({
          type: "todo_updated",
          ts: this.nowFn().toISOString(),
          scope: ev.scope,
          ...(ev.workspaceId ? { workspaceId: ev.workspaceId } : {}),
          ...(ev.todoId ? { todoId: ev.todoId } : {}),
          reason: ev.reason,
        });
      },
    });

    const trackWakePromise = (promise: Promise<void>) => {
      this.mailboxWakePromises.add(promise);
      void promise.finally(() => {
        this.mailboxWakePromises.delete(promise);
      });
    };

    this.memoryHandoffCoordinator = new MemoryHandoffCoordinator({
      store: this.store,
      memory: this.memory,
      handoffs: this.handoffs,
      quietHours: this.quietHours,
      scout: this.scout,
      now: () => this.nowFn(),
      isHubLocked: () => this.isHubLockedFn(),
      isShuttingDown: () => this.shuttingDown,
      getSlot: (botId) => this.slots.get(botId),
      getOrCreateSlot: (botId) => this.getOrCreateSlot(botId),
      createAdapter: (bot) => this.createAdapter(bot),
      startBot: (botId) => this.startBot(botId),
      getBotView: (botId) => this.getBotView(botId),
      emitBotEvent: (botId, ev) => this.emitBotEvent(botId, ev),
      scheduleQueueDrain: (botId) => this.scheduleQueueDrain(botId),
      logInfo: (msg, ctx) => this.logInfo(msg, ctx),
      logErr: (msg, ctx) => this.logErr(msg, ctx),
    });

    this.workspaceOpsCoordinator = new WorkspaceOpsCoordinator({
      store: this.store,
      tables: this.tables,
      actions: this.actions,
      announcements: this.announcements,
      isHubLocked: () => this.isHubLockedFn(),
      isShuttingDown: () => this.shuttingDown,
      getOrCreateSlotQueue: (botId) => this.getOrCreateSlot(botId).queue,
      trackWakePromise,
      sendMailboxMessage: (input) => this.sendMailboxMessage(input),
      dispatchAnnouncementPrompt: (botId, promptText, headline) =>
        this.dispatchPrompt(
          botId,
          promptText,
          "announcement",
          "system:announcement",
          undefined,
          undefined,
          {
            displayText: `[项目全局公告 · ${headline}]`,
            statusLabel: `收到项目全局公告「${headline}」…`,
            eventKind: "notice",
            wakeSource: "announcement",
            sourceMeta: { subject: headline },
            readOnlyScope: true,
          },
        ),
      dispatchActionReplyPrompt: (botId, promptText, opts) =>
        this.dispatchPrompt(botId, promptText, "action-reply", "human", undefined, undefined, opts),
      logErr: (msg, ctx) => this.logErr(msg, ctx),
    });

    this.restartCoordinator = new RestartCoordinator(
      {
        getBot: (botId) => this.store.getBot(botId) ?? undefined,
        listOnlinePeerLeaders: (workspaceId, excludeBotId) =>
          this.listOnlinePeerLeaders(workspaceId, excludeBotId),
        isPeerLeaderOnline: (botId) => this.isPeerLeaderOnline(botId),
        listActiveBusyBots: (excludeBotId) => this.listActiveBusyBots(excludeBotId),
        markRestartRequested: (botId) => this.markRestartRequested(botId),
        sendMailboxMessage: (input) => this.sendMailboxMessage(input),
        now: () => this.nowFn(),
      },
      { ttlMs: opts?.restartRequestTtlMs },
    );

    this.groupChatCoordinator = new GroupChatCoordinator({
      store: this.store,
      groupChat: this.groupChat,
      maxConcurrentGroupWakes: this.maxConcurrentGroupWakes,
      discussionGraceTimeoutMs: this.discussionGraceTimeoutMs,
      maxAutoWakeHops: this.maxAutoWakeHops,
      now: () => this.nowFn(),
      isHubLocked: () => this.isHubLockedFn(),
      isShuttingDown: () => this.shuttingDown,
      getActiveTurnMeta: (botId) => {
        const turn = this.slots.get(botId)?.activeTurn;
        if (!turn) return null;
        return {
          mailHopCount: turn.mailHopCount,
          discussionTopicId: turn.discussionTopicId,
          discussionRound: turn.discussionRound,
          groupChannelId: turn.groupChannelId,
        };
      },
      getOrCreateSlotQueue: (botId) => this.getOrCreateSlot(botId).queue,
      trackWakePromise,
      emitGlobalEvent: (ev) => this.emitGlobalEvent(ev),
      dispatchGroupPrompt: (botId, promptText, sender, opts) =>
        this.dispatchPrompt(botId, promptText, "group", sender, undefined, undefined, opts),
      logInfo: (msg, ctx) => this.logInfo(msg, ctx),
      logErr: (msg, ctx) => this.logErr(msg, ctx),
    });
  }

  now(): Date {
    return this.nowFn();
  }

  subscribeGlobalEvents(listener: (ev: HubGlobalEvent) => void): () => void {
    this.globalEventListeners.add(listener);
    return () => {
      this.globalEventListeners.delete(listener);
    };
  }

  emitGlobalEvent(ev: HubGlobalEvent): void {
    for (const listener of [...this.globalEventListeners]) {
      try {
        listener(ev);
      } catch (err) {
        this.logErr(`全局事件监听器异常: ${String(err)}`, { module: "events" });
      }
    }
  }

  getGlobalEventSubscriberCount(): number {
    return this.globalEventListeners.size;
  }

  private logInfo(msg: string, ctx?: LogContext): void {
    if (this.customLog) {
      this.customLog(msg);
      return;
    }
    this.baseLogger.info(msg, ctx);
  }

  private logErr(msg: string, ctx?: LogContext): void {
    if (this.customLogError) {
      this.customLogError(msg);
      return;
    }
    this.baseLogger.error(msg, ctx);
  }

  private getOrCreateSlot(botId: string): BotSlot {
    let slot = this.slots.get(botId);
    if (!slot) {
      slot = {
        adapter: null,
        wechat: null,
        dingtalk: null,
        feishu: null,
        queue: Promise.resolve(),
        activeTurns: 0,
        pendingDispatches: 0,
        interruptGeneration: 0,
        stopGeneration: 0,
        forceResetGeneration: 0,
        activeTurn: null,
        queuedMessages: [],
        queuePausedReason: null,
        steerPending: false,
        drainingQueue: false,
        contextOpInFlight: false,
        parkCount: 0,
        restartCount: 0,
        hasStartedAdapter: false,
      };
      this.slots.set(botId, slot);
    }
    return slot;
  }

  private isSlotBusy(slot: BotSlot): boolean {
    return (
      slot.activeTurns > 0 ||
      slot.pendingDispatches > 0 ||
      slot.drainingQueue ||
      slot.contextOpInFlight
    );
  }

  // ── DevTailor Gateway Wiring (Zero Circular Dependency) ───────────────────

  setDevTailorBrowserTools(provider: BrowserToolsProvider | null): void {
    this.customBrowserTools = provider;
  }

  getDevTailorBrowserTools(): BrowserToolsProvider | null {
    if (this.customBrowserTools) return this.customBrowserTools;
    return this.devtailorGateway?.browserTools() ?? null;
  }

  isHubLocked(): boolean {
    return this.isHubLockedFn();
  }

  async startDevTailorGateway(opts?: {
    dataDir?: string;
    port?: number;
    host?: string;
  }): Promise<{ started: boolean; port: number; skippedReason?: string }> {
    const { DevTailorGateway } = await import("../channels/devtailor/index.js");
    const gateway = new DevTailorGateway({
      dataDir: opts?.dataDir,
      port: opts?.port,
      host: opts?.host,
      isLocked: () => this.isHubLockedFn(),
      log: (m: string) => this.logInfo(m, { module: "devtailor", channel: "devtailor" }),
      exchangePairCode: (code: string, deviceLabel?: string) => {
        const exchanged = this.store.exchangeDevTailorPairCode(code, deviceLabel);
        if (!exchanged) return null;
        const bot = this.store.getBot(exchanged.botId);
        return { ...exchanged, botName: bot?.name };
      },
      verifyBotToken: (token: string) => {
        const hit = this.store.verifyDevTailorToken(token);
        if (!hit) return null;
        const bot = this.store.getBot(hit.botId);
        return { ...hit, botName: bot?.name };
      },
      getBotHistory: (botId: string, limit = 200) => {
        const bot = this.store.getBot(botId);
        const records = this.store.listMessages(botId, limit);
        const messages = records
          .map((m) => {
            const marks = m.context?.marks?.map((mk) => ({
              index: mk.index,
              selector: mk.selector,
              desc: mk.desc || mk.selector,
              comment: mk.annotation || "",
            }));
            const markCount = marks?.length ?? 0;
            const refCount = m.context?.references?.length ?? 0;
            const imgCount = m.context?.imageCount ?? 0;
            const text = (m.text || "").trim();
            const content =
              text ||
              (markCount > 0
                ? `发送 ${markCount} 个标记${refCount > 0 ? ` · 参考 ${refCount}` : ""}`
                : refCount > 0
                  ? `发送参考 ${refCount}`
                  : imgCount > 0
                    ? `发送 ${imgCount} 张图片`
                    : "");
            return {
              id: m.id,
              role: (m.role === "user" ? "user" : "assistant") as "user" | "assistant",
              type: "text" as const,
              content,
              ...(marks && marks.length > 0 ? { marks } : {}),
              ...(m.context ? { context: m.context } : {}),
              timestamp: Date.parse(m.ts) || Date.now(),
            };
          })
          .filter((m) => m.content.length > 0 || Boolean(m.marks?.length));
        return {
          botId,
          botName: bot?.name || botId,
          messages,
        };
      },
      onBotReview: async ({ botId, clientId, content, displayText, context, onToolStatus, replySink }) => {
        await this.dispatchPrompt(
          botId,
          content,
          "devtailor",
          clientId,
          (ev) => {
            if (ev.type === "tool_start") onToolStatus(ev.name ? `running:${ev.name}` : "running");
            else if (ev.type === "tool_end") onToolStatus("idle");
          },
          replySink,
          { displayText, context },
        );
      },
    });
    const res = await gateway.start();
    if (res.started) {
      this.devtailorGateway = gateway;
    }
    return res;
  }

  // ── Per-Bot Channel Runner Factories ──────────────────────────────────────

  private buildWechatRunner(botId: string): BotWechatRunner {
    if (this.runnerFactories.createWechatRunner) {
      return this.runnerFactories.createWechatRunner(botId);
    }
    return new BotWechatRunner(
      botId,
      this.store,
      async (senderId, text, replySink) => {
        if (this.isHubLockedFn()) return;
        const bot = this.store.getBot(botId);
        if (!bot || !bot.enabled) return;
        // Non-blocking enqueue: dispatchPrompt synchronously chains onto slot.queue in FIFO order,
        // so WeChat pollLoop commits seen-ids.json & sync-buf.json right away instead of holding
        // the cursor hostage across long AI turns or mid-turn restart_hub calls.
        void this.dispatchPrompt(botId, text, "wechat", senderId, undefined, replySink).catch((err) => {
          this.logErr(`处理微信入站消息失败: ${err instanceof Error ? err.message : String(err)}`, {
            module: "wechat",
            botId,
            channel: "wechat",
          });
        });
      },
      (m) => this.logInfo(m, { module: "wechat", botId, channel: "wechat" }),
      (m) => this.logErr(m, { module: "wechat", botId, channel: "wechat" }),
      () => this.isHubLockedFn(),
      this.tts,
      undefined,
      { sendTextFn: this.sendWechatTextFn },
    );
  }

  private buildDingTalkRunner(botId: string): BotChannelRunner {
    if (this.runnerFactories.createDingTalkRunner) {
      return this.runnerFactories.createDingTalkRunner(botId);
    }
    return new BotDingTalkRunner({
      botId,
      getCredentials: () => this.store.getDingTalkCredentials(botId),
      getAllowlist: () => this.store.getChannelAllowlist(botId, "dingtalk"),
      mediaDir: this.store.mediaDir(botId),
      isLocked: () => this.isHubLockedFn(),
      tts: this.tts,
      onInboundMessage: async (senderId, text, replySink) => {
        if (this.isHubLockedFn()) return;
        await this.dispatchPrompt(botId, text, "dingtalk", senderId, undefined, replySink);
      },
      log: (m) => this.logInfo(m, { module: "dingtalk", botId, channel: "dingtalk" }),
      logError: (m) => this.logErr(m, { module: "dingtalk", botId, channel: "dingtalk" }),
    });
  }

  private buildFeishuRunner(botId: string): BotChannelRunner {
    if (this.runnerFactories.createFeishuRunner) {
      return this.runnerFactories.createFeishuRunner(botId);
    }
    return new BotFeishuRunner({
      botId,
      getCredentials: () => this.store.getFeishuCredentials(botId),
      getAllowlist: () => this.store.getChannelAllowlist(botId, "feishu"),
      mediaDir: this.store.mediaDir(botId),
      isLocked: () => this.isHubLockedFn(),
      tts: this.tts,
      resolveAsr: (audioPath) => resolveAsr("feishu", audioPath),
      onInboundMessage: async (senderId, text, replySink) => {
        if (this.isHubLockedFn()) return;
        await this.dispatchPrompt(botId, text, "feishu", senderId, undefined, replySink);
      },
      log: (m) => this.logInfo(m, { module: "feishu", botId, channel: "feishu" }),
      logError: (m) => this.logErr(m, { module: "feishu", botId, channel: "feishu" }),
    });
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  private isWithinEdgeReconnectGraceWindow(): boolean {
    return (
      this.edgeReconnectGraceMs > 0 &&
      this.nowFn().getTime() - this.startedAtMs < this.edgeReconnectGraceMs
    );
  }

  private scheduleEdgeReconnectGraceExpiry(): void {
    if (this.shuttingDown || this.edgeReconnectGraceTimer || this.edgeReconnectGraceMs <= 0) return;
    const remainingMs = Math.max(
      5,
      this.edgeReconnectGraceMs - (this.nowFn().getTime() - this.startedAtMs),
    );
    this.edgeReconnectGraceTimer = setTimeout(() => {
      this.edgeReconnectGraceTimer = null;
      if (this.shuttingDown) return;
      for (const [botId, slot] of this.slots.entries()) {
        if (!slot.awaitingEdgeReconnect) continue;
        const bot = this.store.getBot(botId);
        const nodeId = bot?.executionHost?.kind === "edge" ? bot.executionHost.nodeId : undefined;
        const online = nodeId ? Boolean(this.edgeNodes.getNodeView(nodeId)?.online) : false;
        if (!online) {
          slot.awaitingEdgeReconnect = false;
          this.logInfo(`边缘节点冷启动重连宽限期已过，Bot ${botId} 当前保持离线等待上线`, {
            botId,
            ...(nodeId ? { nodeId } : {}),
          });
        }
      }
    }, remainingMs);
    this.edgeReconnectGraceTimer.unref?.();
  }

  private async promotePendingEdgeBotsForNode(nodeId: string): Promise<void> {
    if (this.shuttingDown) return;
    const bots = this.store.listEdgeBotsByNode(nodeId);
    for (const bot of bots) {
      if (!bot.enabled) continue;
      const slot = this.slots.get(bot.id);
      if (!slot?.awaitingEdgeReconnect) continue;
      slot.awaitingEdgeReconnect = false;
      slot.lastError = undefined;
      this.logInfo(`边缘节点已重连上线，正在自动恢复边缘员工 Bot ${bot.id} (${bot.name})`, {
        botId: bot.id,
        nodeId,
      });
      await this.startBot(bot.id).catch((err) => {
        this.logErr(`边缘节点重连后恢复 Bot ${bot.id} (${bot.name}) 失败: ${String(err)}`, {
          botId: bot.id,
          nodeId,
        });
      });
    }
  }

  async startEnabledBots(): Promise<void> {
    for (const bot of this.store.listBots()) {
      if (bot.enabled) {
        await this.startBot(bot.id, { coldStart: true }).catch((err) => {
          this.logErr(`启动 Bot ${bot.id} (${bot.name}) 失败: ${String(err)}`, { botId: bot.id });
        });
      }
    }
    void this.runPendingPostRestartHook().catch((err) => {
      this.logErr(`执行重启后自动续跑钩子失败: ${String(err)}`);
    });
    this.scheduleCrashRecoveryCheck();
    this.restoreOpenDiscussionTimers();
  }

  private scheduleCrashRecoveryCheck(): void {
    if (this.shuttingDown || this.crashRecoveryDelayMs < 0) return;
    if (!this.turnRecovery.hasPendingInflightTurns()) return;
    if (this.crashRecoveryTimer) {
      clearTimeout(this.crashRecoveryTimer);
      this.crashRecoveryTimer = null;
    }
    this.crashRecoveryTimer = setTimeout(() => {
      this.crashRecoveryTimer = null;
      void this.runCrashRecoverySweep().catch((err) => {
        this.logErr(`执行意外崩溃自动续跑巡检失败: ${String(err)}`, { module: "turn-recovery" });
      });
    }, this.crashRecoveryDelayMs);
    this.crashRecoveryTimer.unref?.();
  }

  async runCrashRecoverySweep(): Promise<ConsumedCrashRecoveries & { dispatched: number }> {
    if (this.shuttingDown || this.isHubLockedFn()) {
      return { toRecover: [], skipped: [], dispatched: 0 };
    }
    const result = this.turnRecovery.consumeRecoverableTurns({
      skipBotIds: this.postRestartHandledBots,
      isBotEligible: (botId) => {
        const bot = this.store.getBot(botId);
        if (!bot || !bot.enabled) return false;
        const slot = this.slots.get(botId);
        return (slot?.activeTurns ?? 0) === 0 && !slot?.contextOpInFlight;
      },
    });

    for (const skipped of result.skipped) {
      if (skipped.reason === "crash_loop_breaker") {
        this.logErr(
          `Bot ${skipped.record.botId} 在熔断窗口内连续触发崩溃恢复上限，已启动熔断停止自动续跑`,
          { module: "turn-recovery", botId: skipped.record.botId, turnId: skipped.record.turnId },
        );
        const bot = this.store.getBot(skipped.record.botId);
        if (bot) {
          const notice = this.store.appendMessage(bot.id, {
            role: "bot",
            channel: "recovery",
            sender: bot.name,
            text: "⚠ 检测到该 Bot 在短时间内连续异常中断并触发崩溃恢复熔断上限，已停止自动续跑，请人工检查后继续。",
            eventKind: "notice",
            meta: "crash-recovery-breaker",
          });
          this.emitBotEvent(bot.id, { type: "turn_end", botId: bot.id, botMessage: notice });
        }
      } else {
        this.logInfo(`跳过残留回合自动续跑 (${skipped.reason})`, {
          module: "turn-recovery",
          botId: skipped.record.botId,
          turnId: skipped.record.turnId,
        });
      }
    }

    let dispatched = 0;
    for (const record of result.toRecover) {
      const recoveryPrompt = [
        `<system_crash_recovery previous_turn_id=${JSON.stringify(record.turnId)} channel=${JSON.stringify(record.channel)} started_at=${JSON.stringify(new Date(record.startedAt).toISOString())}>`,
        `系统检测到你的上一轮任务在 Hub 进程异常退出时意外中断（未正常落盘结束）。`,
        `原请求摘要：${record.promptPreview || "(无摘要)"}`,
        ...(record.trackedTaskIds && record.trackedTaskIds.length > 0
          ? [`关联任务单：${record.trackedTaskIds.join(", ")}`]
          : []),
        `请先核查当前工作区、任务单与共享黑板的实际磁盘状态，若该任务尚未完成则继续推进并闭环；若已无需继续则简短说明现状即可。`,
        `</system_crash_recovery>`,
      ].join("\n");

      const displaySummary = record.promptPreview
        ? `[系统崩溃自动续跑] 恢复上次意外中断的回合：${record.promptPreview.slice(0, 120)}`
        : "[系统崩溃自动续跑] 恢复上次意外中断的回合";

      dispatched++;
      this.logInfo(`触发意外崩溃残留回合自动续跑`, {
        module: "turn-recovery",
        botId: record.botId,
        previousTurnId: record.turnId,
        channel: record.channel,
      });

      void this.dispatchPrompt(
        record.botId,
        recoveryPrompt,
        "recovery",
        "system:crash-recovery",
        undefined,
        undefined,
        {
          displayText: displaySummary,
          statusLabel: "检测到上次意外中断，正在自动续跑…",
          eventKind: "notice",
          trackInflight: true,
          ...(record.scopedDirs && record.scopedDirs.length > 0 ? { scopedDirsOverride: record.scopedDirs } : {}),
          ...(record.trackedTaskIds && record.trackedTaskIds.length > 0
            ? { trackedTaskIds: record.trackedTaskIds }
            : {}),
        },
      ).catch((err) => {
        this.logErr(`Bot ${record.botId} 崩溃自动续跑执行失败: ${String(err)}`, {
          module: "turn-recovery",
          botId: record.botId,
        });
      });
    }

    return { ...result, dispatched };
  }

  async runPendingPostRestartHook(opts?: {
    sendWechatText?: typeof sendText;
    maxAgeMs?: number;
    readyTimeoutMs?: number;
    retryDelayMs?: number;
  }): Promise<boolean> {
    const consumed = consumePendingPostRestartHook(this.store.hubDir, opts?.maxAgeMs);
    if (!consumed) return false;
    const { hook, lastRestart } = consumed;
    if (this.executedPostRestartJobs.has(hook.jobId)) return false;
    this.executedPostRestartJobs.add(hook.jobId);
    this.postRestartHandledBots.add(hook.botId);

    const bot = this.store.getBot(hook.botId);
    if (!bot || !bot.enabled) return false;
    if (this.isHubLockedFn()) {
      this.logInfo("Hub 处于锁定状态，跳过重启后自动续跑与外部渠道推送", { botId: hook.botId });
      return false;
    }

    const sendWx = opts?.sendWechatText ?? sendText;
    const wxTarget = hook.notifyWechat ?? this.getWechatNotifyTarget(hook.botId);
    let replySink: ((replyText: string) => Promise<void>) | undefined;
    if (hook.channel === "wechat" && wxTarget?.token && wxTarget.toUserId && wxTarget.baseUrl) {
      this.slots.get(hook.botId)?.wechat?.seedLastContext(wxTarget.toUserId, wxTarget.contextToken || "");
      replySink = async (replyText: string) => {
        if (this.isHubLockedFn()) {
          throw AppError.locked("Hub 当前已锁定，禁止重启续跑向微信推送");
        }
        const cleaned = stripMarkdown(replyText).trim();
        if (cleaned) {
          await sendWx(wxTarget.baseUrl, wxTarget.token, wxTarget.toUserId, cleaned, wxTarget.contextToken || "");
        }
      };
    }

    const readyDeadline = Date.now() + (opts?.readyTimeoutMs ?? 8_000);
    while (Date.now() < readyDeadline) {
      const slot = this.slots.get(hook.botId);
      if (slot?.adapter?.health().ok) break;
      await this.startBot(hook.botId).catch(() => {});
      if (this.slots.get(hook.botId)?.adapter?.health().ok) break;
      await new Promise((r) => setTimeout(r, 250));
    }

    const statusLine = lastRestart
      ? `重启结果：${lastRestart.status}（${lastRestart.detail}，job=${lastRestart.jobId}）`
      : `重启已完成（job=${hook.jobId}，原因：${hook.reason}）`;
    const hookPrompt = `[系统中间态钩子 · post_restart_hook]\n${statusLine}\n\n请按以下重启后续跑指令继续执行并向用户汇报结果：\n${hook.resumePrompt}`;

    const maxAttempts = 2;
    const retryDelayMs = opts?.retryDelayMs ?? 1_500;
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await this.dispatchPrompt(
          hook.botId,
          hookPrompt,
          hook.channel,
          "system:post-restart",
          undefined,
          replySink,
          { internal: true, statusLabel: "Hub 已重启，正在自动续跑…" },
        );
        return true;
      } catch (err) {
        lastErr = err;
        this.logErr(`重启后续跑钩子第 ${attempt}/${maxAttempts} 次执行异常 (bot=${hook.botId}): ${String(err)}`, {
          botId: hook.botId,
        });
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, retryDelayMs));
        }
      }
    }

    if (replySink) {
      await replySink(`Hub-Bot 已重启，但自动续跑失败：${String(lastErr)}`).catch(() => {});
    }
    return false;
  }

  async startBot(botId: string, opts?: { coldStart?: boolean }): Promise<BotRuntimeView> {
    const bot = this.store.getBot(botId);
    if (!bot) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);

    if (!bot.enabled) {
      this.store.updateBot(botId, { enabled: true });
    }

    const slot = this.getOrCreateSlot(botId);
    const wasParked = Boolean(slot.parkedAt);
    slot.lastError = undefined;
    slot.parkedAt = undefined;
    slot.parkedMeta = undefined;

    if (!slot.adapter) {
      slot.adapter = this.createAdapter(bot);
      slot.lastMemorySessionId = undefined;
      slot.lastMemoryFingerprint = undefined;
      slot.contextUsage = undefined;
    }

    // HUB-33: During Hub cold start / restart grace window, if an edge employee's node hasn't
    // completed its initial /ws/node reconnect yet, mark it as awaiting reconnect instead of
    // logging a false "Agent 启动失败" error.
    if (bot.executionHost?.kind === "edge") {
      const edgeNodeId = bot.executionHost.nodeId;
      const nodeView = this.edgeNodes.getNodeView(edgeNodeId);
      const shouldDeferReconnect =
        !nodeView?.online &&
        this.isWithinEdgeReconnectGraceWindow() &&
        (opts?.coldStart === true || !this.seenConnectedEdgeNodes.has(edgeNodeId));
      if (shouldDeferReconnect) {
        slot.awaitingEdgeReconnect = true;
        slot.lastError = undefined;
        this.scheduleEdgeReconnectGraceExpiry();
        this.logInfo(
          `Bot ${bot.id} (${bot.name}) 等待边缘节点「${nodeView?.name || bot.executionHost.nodeLabel || edgeNodeId}」重连（冷启动宽限期内）`,
          { botId: bot.id, nodeId: edgeNodeId, framework: bot.framework },
        );
      } else {
        slot.awaitingEdgeReconnect = false;
      }
    } else {
      slot.awaitingEdgeReconnect = false;
    }

    if (slot.adapter && !slot.adapter.health().ok && !slot.awaitingEdgeReconnect) {
      try {
        const savedSession = this.store.getSavedSession(bot.id);
        const selectedDirs = this.store.getSelectedDirs(bot.id);
        const baseWorkingDir =
          savedSession.baseCwd ||
          selectedDirs[0] ||
          bot.frameworkConfig.workingDir ||
          this.store.getActiveProject(bot.id).workingDir ||
          "";
        await slot.adapter.start({
          botId: bot.id,
          workingDir: baseWorkingDir,
          config: bot.frameworkConfig,
          resumeSessionId: savedSession.sessionId,
          mcpServers: buildBotMcpServers(bot.id, this.store.hubDir),
          log: (m) => this.logInfo(m, { module: "adapter", botId: bot.id, framework: bot.framework }),
          logError: (m) => this.logErr(m, { module: "adapter", botId: bot.id, framework: bot.framework }),
        });
        if (slot.hasStartedAdapter && !wasParked) {
          slot.restartCount++;
        }
        slot.hasStartedAdapter = true;
        const sid = slot.adapter.health().sessionId;
        if (sid) this.store.saveSessionId(bot.id, sid, baseWorkingDir);
        slot.lastActivityAt = this.nowFn().getTime();
        this.logInfo(`Bot Agent 已启动 (${bot.framework})`, {
          botId: bot.id,
          framework: bot.framework,
        });
      } catch (err) {
        slot.lastError = err instanceof Error ? err.message : String(err);
        this.logErr(`Bot ${bot.id} Agent 启动失败: ${slot.lastError}`, {
          botId: bot.id,
          framework: bot.framework,
        });
      }
    }

    // Start per-Bot dedicated channel runners
    if (this.store.getWechatAccount(botId)) {
      if (!slot.wechat) slot.wechat = this.buildWechatRunner(botId);
      slot.wechat.start();
    }

    if (this.store.getDingTalkCredentials(botId)) {
      if (!slot.dingtalk) slot.dingtalk = this.buildDingTalkRunner(botId);
      await Promise.resolve(slot.dingtalk.start()).catch((err) => {
        this.logErr(`Bot ${botId} 钉钉 Runner 启动失败: ${String(err)}`, { botId, channel: "dingtalk" });
      });
    }

    if (this.store.getFeishuCredentials(botId)) {
      if (!slot.feishu) slot.feishu = this.buildFeishuRunner(botId);
      await Promise.resolve(slot.feishu.start()).catch((err) => {
        this.logErr(`Bot ${botId} 飞书 Runner 启动失败: ${String(err)}`, { botId, channel: "feishu" });
      });
    }

    return this.getBotView(botId)!;
  }

  async stopBot(
    botId: string,
    persistDisabled = true,
    stopRemoteAdapter = true,
  ): Promise<BotRuntimeView | null> {
    const bot = this.store.getBot(botId);
    if (bot && persistDisabled && bot.enabled) {
      this.store.updateBot(botId, { enabled: false });
    }

    this.scout.onBotStopped(botId);
    this.abortMailboxWaitersForBot(botId);
    this.cancelPendingTaskRetriesForBot(botId);
    this.streamCoalescer.flushBot(botId);
    this.streamCoalescer.disposeBot(botId);
    this.turnRecovery.clearInflightTurn(botId);

    const slot = this.slots.get(botId);
    if (slot) {
      slot.interruptGeneration++;
      slot.stopGeneration++;
      if (slot.activeTurn) {
        slot.activeTurn.stopping = true;
        slot.activeTurn.interruptedByUser = true;
      }
      const hadQueueState = slot.queuedMessages.length > 0 || slot.queuePausedReason !== null;
      slot.queuedMessages = [];
      slot.queuePausedReason = null;
      slot.steerPending = false;
      slot.drainingQueue = false;
      slot.contextOpInFlight = false;
      if (hadQueueState) {
        this.emitQueueUpdated(botId);
      }
      slot.parkedAt = undefined;
      slot.parkedMeta = undefined;
      slot.parkingInFlight = false;
      slot.lastMemorySessionId = undefined;
      slot.lastMemoryFingerprint = undefined;
      slot.contextUsage = undefined;
      slot.wechat?.stop();
      slot.wechat = null;
      if (slot.dingtalk) {
        await Promise.resolve(slot.dingtalk.stop()).catch(() => {});
        slot.dingtalk = null;
      }
      if (slot.feishu) {
        await Promise.resolve(slot.feishu.stop()).catch(() => {});
        slot.feishu = null;
      }
      if (slot.adapter) {
        if (stopRemoteAdapter || bot?.executionHost?.kind !== "edge") {
          await slot.adapter.stop().catch((err) => {
            this.logErr(`停止 Bot ${botId} Agent 失败: ${String(err)}`, { botId });
          });
        }
        slot.adapter = null;
      }
      if (slot.activeTurns > 0 || slot.pendingDispatches > 0) {
        const prevQueue = slot.queue;
        let settled = false;
        const trackedPrev = prevQueue.then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          },
        );
        let drainTimer: ReturnType<typeof setTimeout> | null = null;
        await Promise.race([
          trackedPrev,
          new Promise<void>((resolve) => {
            drainTimer = setTimeout(resolve, 1_500);
            drainTimer.unref?.();
          }),
        ]);
        if (drainTimer) clearTimeout(drainTimer);
        if (!settled) {
          slot.forceResetGeneration++;
          slot.queue = Promise.resolve();
          slot.activeTurns = 0;
          slot.pendingDispatches = 0;
          slot.activeTurn = null;
        }
      }
      if (bot) {
        this.logInfo(`Bot 已停止`, { botId });
      }
    }

    return bot ? this.getBotView(botId) : null;
  }

  async stopAll(): Promise<void> {
    this.shuttingDown = true;
    if (this.edgeReconnectGraceTimer) {
      clearTimeout(this.edgeReconnectGraceTimer);
      this.edgeReconnectGraceTimer = null;
    }
    if (this.crashRecoveryTimer) {
      clearTimeout(this.crashRecoveryTimer);
      this.crashRecoveryTimer = null;
    }
    this.turnRecovery.clearAllInflightTurns();
    for (const botId of [...this.mailboxWaiters.keys()]) {
      this.abortMailboxWaitersForBot(botId);
    }
    this.clearAllPendingTaskRetries();
    this.groupChatCoordinator.clearAllDiscussionTimers();
    this.groupChatCoordinator.releaseAllGroupWakeWaiters();
    this.streamCoalescer.flushAll();
    this.streamCoalescer.disposeAll();
    this.timers.stop();
    this.scout.stop();
    this.edgeNodes.stop();
    await this.mcpGateway.shutdown().catch((err) => {
      this.logErr(`关闭外部 MCP 网关失败: ${String(err)}`, { module: "mcp-gateway" });
    });
    const ids = [...this.slots.keys()];
    await Promise.all(ids.map((id) => this.stopBot(id, false)));
    this.slots.clear();
    if (this.devtailorGateway) {
      await this.devtailorGateway.stop().catch(() => {});
      this.devtailorGateway = null;
    }
  }

  isBotAdapterParked(botId: string): boolean {
    const slot = this.slots.get(botId);
    return Boolean(slot?.parkedAt && !slot.adapter);
  }

  private isPersistentAcpBot(bot: BotRecord): boolean {
    if (bot.executionHost?.kind === "edge") return false;
    return bot.framework === "antigravity" || bot.framework === "custom";
  }

  /**
   * Gracefully parks idle resident ACP/Antigravity adapter subprocesses that have been
   * inactive for >= `idleAdapterParkMs`, freeing OS processes & RAM while keeping the
   * Bot enabled and transparently unparking (with saved `sessionId`) on the next turn.
   */
  async sweepIdleAdapters(): Promise<number> {
    if (this.shuttingDown || this.idleAdapterParkMs <= 0) return 0;
    const nowMs = this.nowFn().getTime();
    const candidates: string[] = [];

    for (const [botId, slot] of this.slots.entries()) {
      const bot = this.store.getBot(botId);
      if (!bot || !bot.enabled || !this.isPersistentAcpBot(bot)) continue;
      if (!slot.adapter || !slot.adapter.health().ok || slot.parkedAt || slot.parkingInFlight) continue;
      if (
        slot.activeTurns > 0 ||
        slot.pendingDispatches > 0 ||
        slot.activeTurn !== null ||
        slot.contextOpInFlight ||
        slot.drainingQueue ||
        slot.queuedMessages.length > 0
      ) {
        continue;
      }
      if (
        this.pendingMailboxWakes.has(botId) ||
        this.workspaceOpsCoordinator.hasPendingAnnouncementWake(botId) ||
        this.groupChatCoordinator.hasPendingGroupMentionWake(botId) ||
        (this.mailboxWaiters.get(botId)?.size ?? 0) > 0
      ) {
        continue;
      }
      if (slot.lastActivityAt === undefined) {
        slot.lastActivityAt = nowMs;
        continue;
      }
      if (nowMs - slot.lastActivityAt >= this.idleAdapterParkMs) {
        candidates.push(botId);
      }
    }

    let parkedCount = 0;
    for (const botId of candidates) {
      const slot = this.slots.get(botId);
      if (!slot || slot.parkingInFlight) continue;
      slot.parkingInFlight = true;

      const parkTask = async (): Promise<boolean> => {
        try {
          if (this.shuttingDown) return false;
          const bot = this.store.getBot(botId);
          if (!bot || !bot.enabled || !this.isPersistentAcpBot(bot)) return false;
          if (
            !slot.adapter ||
            !slot.adapter.health().ok ||
            slot.parkedAt ||
            slot.activeTurns > 0 ||
            slot.pendingDispatches > 0 ||
            slot.activeTurn !== null ||
            slot.contextOpInFlight ||
            slot.drainingQueue ||
            slot.queuedMessages.length > 0 ||
            this.pendingMailboxWakes.has(botId) ||
            this.workspaceOpsCoordinator.hasPendingAnnouncementWake(botId) ||
            this.groupChatCoordinator.hasPendingGroupMentionWake(botId) ||
            (this.mailboxWaiters.get(botId)?.size ?? 0) > 0
          ) {
            return false;
          }

          const checkNow = this.nowFn().getTime();
          const lastAct = slot.lastActivityAt ?? checkNow;
          if (checkNow - lastAct < this.idleAdapterParkMs) return false;

          const health = slot.adapter.health();
          if (health.sessionId) {
            const saved = this.store.getSavedSession(botId);
            const selectedDirs = this.store.getSelectedDirs(botId);
            const baseCwd =
              saved.baseCwd ||
              selectedDirs[0] ||
              bot.frameworkConfig.workingDir ||
              this.store.getActiveProject(botId).workingDir ||
              "";
            this.store.saveSessionId(botId, health.sessionId, baseCwd);
          }

          slot.parkedMeta = {
            ...(health.sessionId ? { sessionId: health.sessionId } : {}),
            ...(health.currentModelId ? { currentModelId: health.currentModelId } : {}),
            ...(health.availableModels?.length ? { availableModels: health.availableModels } : {}),
            ...(health.promptCapabilities ? { promptCapabilities: health.promptCapabilities } : {}),
            ...(health.supportsCompact !== undefined ? { supportsCompact: health.supportsCompact } : {}),
          };
          slot.parkedAt = checkNow;
          slot.parkCount++;
          slot.lastMemorySessionId = undefined;
          slot.lastMemoryFingerprint = undefined;

          const adapterToStop = slot.adapter;
          slot.adapter = null;
          await adapterToStop.stop().catch((err) => {
            this.logErr(`休眠停止 Bot ${botId} 底层适配器异常: ${String(err)}`, { botId });
          });

          this.logInfo(`空闲 ACP 适配器已休眠释放子进程`, {
            module: "bots",
            botId,
            idleMs: checkNow - lastAct,
            ...(health.sessionId ? { sessionId: health.sessionId } : {}),
          });
          return true;
        } finally {
          slot.parkingInFlight = false;
        }
      };

      const next = slot.queue.then(parkTask, parkTask);
      slot.queue = next.then(
        () => undefined,
        () => undefined,
      );
      if (await next) {
        parkedCount++;
      }
    }

    return parkedCount;
  }

  markRestartRequested(botId: string): void {
    const turn = this.slots.get(botId)?.activeTurn;
    if (turn) turn.restartRequested = true;
  }

  hasActiveTurn(botId: string): boolean {
    const slot = this.slots.get(botId);
    return (slot?.activeTurns ?? 0) + (slot?.pendingDispatches ?? 0) > 0;
  }

  listActiveBusyBots(excludeBotId?: string): ActiveBusyBotWarning[] {
    const excluded = excludeBotId?.trim();
    const result: ActiveBusyBotWarning[] = [];
    for (const [botId, slot] of this.slots.entries()) {
      if (excluded && botId === excluded) continue;
      const busyTurns = slot.activeTurns + slot.pendingDispatches;
      if (busyTurns <= 0) continue;
      const bot = this.store.getBot(botId);
      const statusLabel = slot.activeTurn?.statusLabel?.trim() || undefined;
      result.push({
        botId,
        botName: bot?.name ?? botId,
        activeTurns: busyTurns,
        ...(statusLabel ? { statusLabel } : {}),
      });
    }
    return result;
  }

  isPeerLeaderOnline(botId: string): boolean {
    const bot = this.store.getBot(botId);
    if (!bot || !bot.enabled || bot.tier !== "leader" || bot.executionHost?.kind === "edge") {
      return false;
    }
    const slot = this.slots.get(bot.id);
    const adapterHealth = slot?.adapter?.health();
    return adapterHealth?.status === "running" || Boolean(slot?.parkedAt && !slot?.lastError);
  }

  listOnlinePeerLeaders(workspaceId: string, excludeBotId: string): BotRecord[] {
    const excluded = excludeBotId.trim();
    return this.store
      .listBots(workspaceId)
      .filter((bot) => bot.id !== excluded && this.isPeerLeaderOnline(bot.id));
  }

  getDiagnosticsSnapshot(): HubDiagnosticsSnapshot {
    const allBots = this.store.listBots();
    const bots = allBots.map((bot) => {
      const slot = this.slots.get(bot.id);
      const adapterHealth = slot?.adapter?.health();
      const status = !bot.enabled
        ? "stopped"
        : adapterHealth
          ? adapterHealth.status
          : slot?.parkedAt
            ? "running"
            : slot?.lastError
              ? "error"
              : "stopped";
      return {
        botId: bot.id,
        botName: bot.name,
        workspaceId: bot.workspaceId,
        tier: bot.tier,
        status,
        activeTurns: slot?.activeTurns ?? 0,
        queueDepth: slot?.queuedMessages.length ?? 0,
        parked: Boolean(slot?.parkedAt && !slot.adapter),
        parkCount: slot?.parkCount ?? 0,
        restartCount: slot?.restartCount ?? 0,
      };
    });

    return {
      ts: this.nowFn().toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      locked: this.isHubLockedFn(),
      bots,
      scout: this.scout.getDiagnosticsSummary(),
      tts: {
        ready: this.tts.isReady(),
        cache: this.tts.getCacheStats(),
      },
      groupDiscussions: this.groupChatCoordinator.getDiscussionDiagnostics(),
      mcpGateway: this.mcpGateway.getStats(),
      restartRequests: this.restartCoordinator.listRequests(),
      dirLeases: { active: [], waiting: [] },
    };
  }

  private async handleEdgeMcpTunnelRequest(
    req: EdgeNodeMcpTunnelRequest,
  ): Promise<EdgeNodeMcpTunnelResponse> {
    const reqBodyId =
      req.body && typeof req.body === "object" && !Array.isArray(req.body)
        ? ((req.body as { id?: unknown }).id ?? null)
        : null;

    const bot = this.store.getBot(req.botId);
    const isBound =
      bot?.executionHost?.kind === "edge" && bot.executionHost.nodeId === req.pairingId;
    if (!isBound) {
      return {
        status: 403,
        body: {
          jsonrpc: "2.0",
          id: reqBodyId,
          error: {
            code: -32003,
            message: "FORBIDDEN: 边缘节点无权访问该 Bot 的 MCP 端点",
          },
        },
      };
    }

    const routePath = `/mcp/bots/${encodeURIComponent(bot.id)}`;
    const syntheticReq = new Request(`http://127.0.0.1${routePath}`, {
      method: req.method,
      headers: { "Content-Type": "application/json" },
      ...(req.method === "POST"
        ? {
            body: typeof req.body === "string" ? req.body : JSON.stringify(req.body ?? {}),
          }
        : {}),
    });

    const res = await handleBotMcpRequest(syntheticReq, routePath, this);
    if (!res) {
      return {
        status: 404,
        body: {
          jsonrpc: "2.0",
          id: reqBodyId,
          error: { code: -32004, message: "bot_not_found" },
        },
      };
    }

    if (res.status === 202 || res.status === 204) {
      return { status: res.status };
    }

    const text = await res.text();
    if (!text.trim()) {
      return { status: res.status };
    }
    try {
      return { status: res.status, body: JSON.parse(text) };
    } catch {
      return {
        status: res.status,
        body: {
          jsonrpc: "2.0",
          id: reqBodyId,
          error: { code: -32603, message: text.slice(0, 300) },
        },
      };
    }
  }

  async deleteMcpServer(serverId: string): Promise<{ deleted: true; id: string }> {
    const result = await this.mcpGateway.deleteServer(serverId);
    this.store.removeMcpServerReferences(serverId);
    return result;
  }

  async resolveWorkspaceGitSource(
    workspaceId: string,
    opts?: { repoName?: string; branch?: string },
  ): Promise<
    | {
        mode: "external";
        workspaceId: string;
        repoUrl: string;
        defaultBranch: string;
      }
    | {
        mode: "internal";
        workspaceId: string;
        repoName: string;
        clonePath: string;
        localDir?: string;
        defaultBranch?: string;
      }
  > {
    const workspace = this.store.resolveWorkspaceOrThrow(workspaceId);
    const requestedBranch = opts?.branch?.trim() || workspace.gitSync?.defaultBranch?.trim() || undefined;
    const requestedRepoName = opts?.repoName?.trim() || workspace.gitSync?.repoName?.trim() || undefined;

    // 1. Explicit external Git remote
    if (workspace.gitSync?.mode === "external" && workspace.gitSync.repoUrl?.trim()) {
      return {
        mode: "external",
        workspaceId: workspace.id,
        repoUrl: workspace.gitSync.repoUrl.trim(),
        defaultBranch: requestedBranch || "main",
      };
    }

    // 2. Explicit workspace.rootDir
    const hubReal = (() => {
      try {
        return fs.realpathSync(path.resolve(this.store.hubDir));
      } catch {
        return path.resolve(this.store.hubDir);
      }
    })();
    const isInsideHub = (dir: string): boolean => {
      let realDir: string;
      try {
        realDir = fs.realpathSync(path.resolve(dir));
      } catch {
        realDir = path.resolve(dir);
      }
      return realDir === hubReal || realDir.startsWith(`${hubReal}${path.sep}`);
    };

    const configuredRoot = workspace.rootDir?.trim();
    if (configuredRoot) {
      const absRoot = path.resolve(configuredRoot);
      const repoName = requestedRepoName || normalizeGitRepoNameFromDir(absRoot);
      return {
        mode: "internal",
        workspaceId: workspace.id,
        repoName,
        clonePath: `/git/${workspace.id}/${repoName}.git`,
        localDir: absRoot,
        ...(requestedBranch ? { defaultBranch: requestedBranch } : {}),
      };
    }

    // 3. Smart inference from local Mac bots in the same workspace (`git rev-parse --show-toplevel`)
    // Prefer active (`enabled`) local bots so stopped/archived legacy bots pointing at older repos never cause false conflicts.
    const allLocalBots = this.store
      .listBots(workspace.id)
      .filter((b) => b.executionHost?.kind !== "edge");
    const enabledLocalBots = allLocalBots.filter((b) => b.enabled !== false);
    const collectGitTopLevels = async (bots: typeof allLocalBots): Promise<Set<string>> => {
      const dirs = new Set<string>();
      for (const bot of bots) {
        for (const dir of this.store.getSelectedDirs(bot.id)) {
          if (dir.trim()) dirs.add(dir.trim());
        }
        if (bot.frameworkConfig.workingDir?.trim()) {
          dirs.add(bot.frameworkConfig.workingDir.trim());
        }
      }
      const tops = new Set<string>();
      for (const dir of dirs) {
        if (isInsideHub(dir)) continue;
        const top = await resolveGitTopLevel(dir);
        if (top && !isInsideHub(top)) {
          tops.add(top);
        }
      }
      return tops;
    };

    let gitTopLevels = await collectGitTopLevels(enabledLocalBots);
    if (gitTopLevels.size === 0 && enabledLocalBots.length < allLocalBots.length) {
      gitTopLevels = await collectGitTopLevels(allLocalBots);
    }

    if (gitTopLevels.size === 1) {
      const inferredRoot = [...gitTopLevels][0]!;
      const repoName = requestedRepoName || normalizeGitRepoNameFromDir(inferredRoot);
      return {
        mode: "internal",
        workspaceId: workspace.id,
        repoName,
        clonePath: `/git/${workspace.id}/${repoName}.git`,
        localDir: inferredRoot,
        ...(requestedBranch ? { defaultBranch: requestedBranch } : {}),
      };
    }

    if (gitTopLevels.size > 1) {
      if (requestedRepoName) {
        const existingNamed = await this.gitRepos.getRepo(workspace.id, requestedRepoName);
        if (existingNamed) {
          return {
            mode: "internal",
            workspaceId: workspace.id,
            repoName: existingNamed.name,
            clonePath: existingNamed.clonePath,
            defaultBranch: requestedBranch || existingNamed.defaultBranch,
          };
        }
      }
      const candidates = [...gitTopLevels].sort();
      throw AppError.badRequest(
        `项目「${workspace.name}」存在多个本地 Git 仓库根目录（${candidates.join("、")}），请在项目设置中明确配置 rootDir 或指定已有 repoName`,
        "VALIDATION_ERROR",
        { field: "rootDir", candidates },
      );
    }

    // 4. Fall back to existing internal bare repository in this workspace
    if (requestedRepoName) {
      const existingNamed = await this.gitRepos.getRepo(workspace.id, requestedRepoName);
      if (existingNamed) {
        return {
          mode: "internal",
          workspaceId: workspace.id,
          repoName: existingNamed.name,
          clonePath: existingNamed.clonePath,
          defaultBranch: requestedBranch || existingNamed.defaultBranch,
        };
      }
    }

    const existingRepos = await this.gitRepos.listRepos(workspace.id);
    if (existingRepos.length === 1) {
      const only = existingRepos[0]!;
      return {
        mode: "internal",
        workspaceId: workspace.id,
        repoName: only.name,
        clonePath: only.clonePath,
        defaultBranch: requestedBranch || only.defaultBranch,
      };
    }

    throw AppError.badRequest(
      `项目「${workspace.name}」未配置 rootDir，且未能从本机员工目录推断出 Git 仓库或找到唯一内部裸仓`,
      "VALIDATION_ERROR",
      { field: "workspaceId" },
    );
  }

  async syncWorkspaceInternalRepo(
    workspaceId: string,
    opts?: { repoName?: string; branch?: string; preserveAheadBare?: boolean },
  ): Promise<{
    mode: "internal" | "external";
    workspaceId: string;
    repoName?: string;
    repoUrl: string;
    branch: string;
    headCommit?: string;
    created: boolean;
    sourceMode?: "git" | "snapshot";
    repo?: InternalGitRepoInfo;
    synced: boolean;
  }> {
    const source = await this.resolveWorkspaceGitSource(workspaceId, opts);
    if (source.mode === "external") {
      return {
        mode: "external",
        workspaceId: source.workspaceId,
        repoUrl: source.repoUrl,
        branch: opts?.branch?.trim() || source.defaultBranch,
        created: false,
        synced: false,
      };
    }

    if (source.localDir) {
      const res = await this.gitRepos.ensureSyncedFromLocalDir({
        workspaceId: source.workspaceId,
        name: source.repoName,
        localDir: source.localDir,
        branch: opts?.branch?.trim() || source.defaultBranch,
        preserveAheadBare: opts?.preserveAheadBare,
      });
      this.reconcileCompletedMissingWorktrees(source.workspaceId);
      return {
        mode: "internal",
        workspaceId: source.workspaceId,
        repoName: res.repo.name,
        repoUrl: res.repo.clonePath,
        branch: res.branch,
        ...(res.headCommit ? { headCommit: res.headCommit } : {}),
        created: res.created,
        sourceMode: res.sourceMode,
        repo: res.repo,
        synced: true,
      };
    }

    const existing = await this.gitRepos.getRepo(source.workspaceId, source.repoName);
    if (!existing) {
      throw AppError.notFound("REPO_NOT_FOUND", `内部 Git 仓库不存在: ${source.workspaceId}/${source.repoName}`);
    }
    return {
      mode: "internal",
      workspaceId: source.workspaceId,
      repoName: existing.name,
      repoUrl: existing.clonePath,
      branch: opts?.branch?.trim() || source.defaultBranch || existing.defaultBranch,
      ...(existing.headCommit ? { headCommit: existing.headCommit } : {}),
      created: false,
      repo: existing,
      synced: true,
    };
  }

  // ── CRUD Wrappers & Top-Level Workspace Isolation ─────────────────────────

  listWorkspaces(): WorkspaceRecord[] {
    return this.store.listWorkspaces();
  }

  listWorkspaceSummaries(): WorkspaceSummary[] {
    const allViews = this.listBotViews();
    return this.store.listWorkspaces().map((workspace) => {
      const wsViews = allViews.filter((v) => v.bot.workspaceId === workspace.id);
      const unreadActionCount = this.actions.listActions({ workspaceId: workspace.id }).counts.unread;
      const openTodoCount = this.todos.listTodos({
        scope: "workspace",
        workspaceId: workspace.id,
        status: "open",
      }).length;
      const scheduledTimerCount = this.timers.listTimers({
        scope: "workspace",
        workspaceId: workspace.id,
        status: "scheduled",
      }).length;
      return {
        workspace,
        botCount: wsViews.length,
        runningBotCount: wsViews.filter((v) => v.runtime.status === "running").length,
        unreadMailCount: wsViews.reduce((acc, v) => acc + (v.runtime.unreadMailCount ?? 0), 0),
        unreadActionCount,
        openTodoCount,
        scheduledTimerCount,
      };
    });
  }

  createWorkspace(input: WorkspaceDraftInput): WorkspaceRecord {
    const workspace = this.store.createWorkspace(input);
    this.emitGlobalEvent({
      type: "workspace_updated",
      ts: this.nowFn().toISOString(),
      workspaceId: workspace.id,
      reason: "created",
    });
    return workspace;
  }

  updateWorkspace(workspaceId: string, patch: Partial<WorkspaceDraftInput>): WorkspaceRecord {
    const workspace = this.store.updateWorkspace(workspaceId, patch);
    this.emitGlobalEvent({
      type: "workspace_updated",
      ts: this.nowFn().toISOString(),
      workspaceId: workspace.id,
      reason: "updated",
    });
    return workspace;
  }

  deleteWorkspace(workspaceId: string): boolean {
    const deleted = this.store.deleteWorkspace(workspaceId);
    if (!deleted) return false;
    // Cascade purge ONLY workspace-scoped artifacts; personal.json & personal timers are NEVER touched.
    this.actions.purgeWorkspace(workspaceId);
    this.todos.purgeWorkspace(workspaceId);
    this.timers.purgeWorkspace(workspaceId);
    this.announcements.purgeWorkspace(workspaceId);
    this.groupChat.purgeWorkspace(workspaceId);
    this.groupChatCoordinator.clearDiscussionTimersForWorkspace(workspaceId);
    this.tables.purgeWorkspace(workspaceId);
    this.cancelPendingTaskRetriesForWorkspace(workspaceId);
    this.scout.onWorkspaceDeleted(workspaceId);
    this.emitGlobalEvent({
      type: "workspace_updated",
      ts: this.nowFn().toISOString(),
      workspaceId: workspaceId.trim(),
      reason: "deleted",
    });
    return true;
  }

  private resolveBotInWorkspaceOrThrow(idOrName: string, workspaceId: string, label = "Agent Bot"): BotRecord {
    const localHit = this.store.findBotByIdOrName(idOrName, workspaceId);
    if (localHit) return localHit;
    const exactOtherWs = this.store.getBot(idOrName.trim());
    if (exactOtherWs && exactOtherWs.workspaceId !== workspaceId) {
      throw AppError.forbidden(`禁止跨项目访问或通信：目标 ${label} 属于其他隔离项目`);
    }
    throw AppError.notFound("BOT_NOT_FOUND", `当前项目内未找到${label}: ${idOrName}`);
  }

  listBotViews(workspaceId?: string): BotRuntimeView[] {
    return this.store.listBots(workspaceId).map((bot) => this.buildView(bot));
  }

  getBotView(botId: string): BotRuntimeView | null {
    const bot = this.store.getBot(botId);
    return bot ? this.buildView(bot) : null;
  }

  private createDefaultAdapter(bot: BotRecord): BotAgentAdapter | null {
    if (bot.executionHost?.kind === "edge") {
      return new RemoteEdgeAdapter({
        botId: bot.id,
        framework: bot.framework,
        nodeId: bot.executionHost.nodeId,
        remoteBotId: bot.executionHost.remoteBotId,
        edgeNodes: this.edgeNodes,
      });
    }
    return defaultAdapterFactory(bot);
  }

  getAdoptedBindingsForNode(pairingId: string): EdgeNodeAdoptedBinding[] {
    return this.store.listEdgeBotsByNode(pairingId).flatMap((b) => {
      if (b.executionHost?.kind !== "edge") return [];
      return [
        {
          remoteBotId: b.executionHost.remoteBotId,
          centerBotId: b.id,
          workspaceId: b.workspaceId,
          name: b.name,
          tier: b.tier,
          ...(b.roleTitle ? { roleTitle: b.roleTitle } : {}),
        },
      ];
    });
  }

  private wakeEdgeBotsWithUnreadMail(nodeId: string): void {
    if (this.shuttingDown || this.isHubLockedFn()) return;
    const bots = this.store.listEdgeBotsByNode(nodeId);
    for (const bot of bots) {
      if (!bot.enabled) continue;
      if (this.store.countUnreadMailbox(bot.id) > 0) {
        this.scheduleMailboxWakeup(bot.id);
      }
    }
  }

  async createBot(input: BotDraftInput): Promise<BotRuntimeView> {
    const nodeKey = input.nodeKey?.trim();
    if (nodeKey && input.executionHost?.kind !== "edge") {
      const nodeView = this.edgeNodes.getNodeView(nodeKey);
      if (!nodeView) {
        throw AppError.notFound("NODE_NOT_FOUND", `边缘节点不存在: ${nodeKey}`);
      }
      if (!nodeView.online) {
        throw new AppError(
          503,
          "NODE_OFFLINE",
          `边缘节点「${nodeView.name || nodeView.label}」当前不在线，无法创建边缘员工`,
        );
      }
      const workingDir = input.frameworkConfig?.workingDir?.trim() || "";
      if (!workingDir) {
        throw AppError.badRequest(
          "在边缘设备上创建员工时必须指定远端工作目录 workingDir",
          "VALIDATION_ERROR",
          { field: "workingDir" },
        );
      }
      const effectiveModel = input.model?.trim() || input.frameworkConfig?.model?.trim() || undefined;
      let command = input.command?.trim() || undefined;
      let args = Array.isArray(input.args)
        ? input.args.filter((a) => typeof a === "string")
        : undefined;
      // Fallback for UI BotModal custom edge creation where command is entered in frameworkConfig.endpointOrCommand
      if (!command && input.framework === "custom" && input.frameworkConfig?.endpointOrCommand?.trim()) {
        const rawCmd = input.frameworkConfig.endpointOrCommand.trim();
        const tokens = rawCmd.match(/"([^"]+)"|'([^']+)'|(\S+)/g)?.map((t) =>
          (t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))
            ? t.slice(1, -1)
            : t,
        ) ?? [];
        if (tokens.length > 0) {
          command = tokens[0];
          if ((!args || args.length === 0) && tokens.length > 1) {
            args = tokens.slice(1);
          }
        }
      }

      const effectiveSkipPermissions = input.frameworkConfig?.skipPermissions ?? true;
      // Create center BotRecord first to obtain canonical `centerBotId` for `/mcp/bots/:id`
      const centerRecord = this.store.createBot({
        ...input,
        executionHost: undefined,
        frameworkConfig: {
          ...(input.frameworkConfig ?? {}),
          workingDir,
          skipPermissions: effectiveSkipPermissions,
          ...(effectiveModel ? { model: effectiveModel } : {}),
        },
      });

      let remoteBotId = "";
      try {
        const remoteView = await this.edgeNodes.callRpc<NodeBotView>(
          nodeView.pairingId,
          "create_bot",
          {
            name: centerRecord.name,
            description: centerRecord.description,
            framework: centerRecord.framework,
            workingDir,
            ...(command ? { command } : {}),
            ...(args && args.length > 0 ? { args } : {}),
            ...(effectiveModel ? { model: effectiveModel } : {}),
            skipPermissions: effectiveSkipPermissions,
            enabled: centerRecord.enabled,
            mcpServers: [buildEdgeHubMcpSpec(centerRecord.id)],
          },
        );
        remoteBotId =
          remoteView?.bot?.id?.trim() ||
          (typeof (remoteView as unknown as { id?: unknown })?.id === "string"
            ? ((remoteView as unknown as { id: string }).id).trim()
            : "");
        if (!remoteBotId) {
          throw new AppError(502, "ADAPTER_ERROR", "边缘节点创建 Bot 未返回有效的远端 Bot ID");
        }
      } catch (err) {
        // Roll back center record on remote failure to guarantee zero orphan records
        this.store.deleteBot(centerRecord.id);
        throw err;
      }

      const boundRecord = this.store.updateBot(centerRecord.id, {
        executionHost: {
          kind: "edge",
          nodeId: nodeView.pairingId,
          remoteBotId,
          nodeLabel: nodeView.name || nodeView.label,
        },
      });

      this.logInfo(`创建边缘设备员工: ${boundRecord.name} -> ${nodeView.name}/${remoteBotId}`, {
        botId: boundRecord.id,
        framework: boundRecord.framework,
        nodeId: nodeView.pairingId,
        remoteBotId,
      });

      this.emitGlobalEvent({
        type: "edge_node_updated",
        ts: this.nowFn().toISOString(),
        nodeId: nodeView.pairingId,
        reason: "bots_updated",
      });

      if (boundRecord.enabled) {
        await this.startBot(boundRecord.id).catch((err) => {
          this.logErr(`新建边缘员工 ${boundRecord.id} 自动启动失败: ${String(err)}`, {
            botId: boundRecord.id,
          });
        });
      }
      return this.getBotView(boundRecord.id)!;
    }

    const record = this.store.createBot(input);
    this.logInfo(`创建 Bot: ${record.name}`, { botId: record.id, framework: record.framework });
    if (record.enabled) {
      await this.startBot(record.id).catch((err) => {
        this.logErr(`新建 Bot ${record.id} 自动启动失败: ${String(err)}`, { botId: record.id });
      });
    }
    return this.getBotView(record.id)!;
  }

  async adoptEdgeBot(
    nodeKey: string,
    remoteBotIdRaw: string,
    input: AdoptEdgeBotInput = {},
  ): Promise<BotRuntimeView> {
    if (this.isHubLockedFn()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止纳编边缘节点 Bot");
    }
    const remoteBotId = remoteBotIdRaw.trim();
    if (!remoteBotId) {
      throw AppError.badRequest("remoteBotId 不能为空", "VALIDATION_ERROR", {
        field: "remoteBotId",
      });
    }

    let nodeView = this.edgeNodes.getNodeView(nodeKey);
    if (!nodeView) {
      throw AppError.notFound("NODE_NOT_FOUND", `边缘节点不存在: ${nodeKey}`);
    }
    if (!nodeView.online) {
      throw new AppError(
        503,
        "NODE_OFFLINE",
        `边缘节点「${nodeView.name || nodeView.label}」当前不在线，无法纳编`,
      );
    }

    const existing = this.store.findEdgeBotBinding(nodeView.pairingId, remoteBotId);
    if (existing) {
      throw new AppError(
        409,
        "CONFLICT",
        `远端 Bot「${remoteBotId}」已入编为中心员工「${existing.name}」`,
        { existingBotId: existing.id },
      );
    }

    let remote = nodeView.bots.find((b) => b.bot?.id === remoteBotId) ?? null;
    if (!remote) {
      await this.edgeNodes.callRpc<{ bots?: NodeBotView[] }>(nodeView.pairingId, "list_bots", {});
      nodeView = this.edgeNodes.getNodeView(nodeView.pairingId)!;
      remote = nodeView.bots.find((b) => b.bot?.id === remoteBotId) ?? null;
    }
    if (!remote) {
      throw AppError.notFound(
        "BOT_NOT_FOUND",
        `边缘节点「${nodeView.name || nodeView.label}」上未找到远端 Bot: ${remoteBotId}`,
      );
    }

    const targetWorkspace = this.store.resolveWorkspaceOrThrow(input.workspaceId);
    const tier: BotRoleTier = input.tier ?? "worker";
    let resolvedReportsTo: string | undefined;
    if (tier !== "leader") {
      if (input.reportsTo?.trim()) {
        const hit = this.store.findBotByIdOrName(input.reportsTo.trim(), targetWorkspace.id);
        if (!hit) {
          throw AppError.badRequest(
            `当前项目内未找到指定的汇报上级: ${input.reportsTo.trim()}`,
            "VALIDATION_ERROR",
            { field: "reportsTo" },
          );
        }
        resolvedReportsTo = hit.id;
      } else {
        const wsLeader = this.store
          .listBots(targetWorkspace.id)
          .find((b) => b.tier === "leader");
        if (wsLeader) resolvedReportsTo = wsLeader.id;
      }
    }

    const rawFw = remote.bot.framework;
    const framework: AgentFrameworkId =
      rawFw === "antigravity" ||
      rawFw === "claude-code" ||
      rawFw === "codex" ||
      rawFw === "opencode" ||
      rawFw === "custom"
        ? rawFw
        : "custom";

    const centerRecord = this.store.createBot({
      workspaceId: targetWorkspace.id,
      name: input.name?.trim() || remote.bot.name || remoteBotId,
      description:
        input.description !== undefined ? input.description.trim() : remote.bot.description || "",
      tier,
      roleTitle: input.roleTitle?.trim() || undefined,
      reportsTo: resolvedReportsTo,
      framework,
      frameworkConfig: {
        ...(remote.bot.workingDir ? { workingDir: remote.bot.workingDir } : {}),
        ...(remote.bot.model ? { model: remote.bot.model } : {}),
        skipPermissions:
          typeof remote.bot.skipPermissions === "boolean" ? remote.bot.skipPermissions : true,
      },
      executionHost: {
        kind: "edge",
        nodeId: nodeView.pairingId,
        remoteBotId,
        nodeLabel: nodeView.name || nodeView.label,
      },
      enabled: remote.bot.enabled !== false,
    });

    const { next: mergedMcp } = mergeEdgeHubMcpServers(remote.bot.mcpServers, centerRecord.id);
    try {
      await this.edgeNodes.callRpc(nodeView.pairingId, "update_bot", {
        botId: remoteBotId,
        mcpServers: mergedMcp,
      });
    } catch (err) {
      // Roll back center record on remote update failure
      this.store.deleteBot(centerRecord.id);
      throw err;
    }

    if (remote.runtime?.status === "running") {
      try {
        await this.edgeNodes.callRpc(nodeView.pairingId, "restart_bot", {
          botId: remoteBotId,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const slot = this.getOrCreateSlot(centerRecord.id);
        slot.lastError = `已纳编但自动重启远端 Bot 失败: ${msg}`;
        this.logErr(`纳编后自动重启远端 Bot ${remoteBotId} 失败: ${msg}`, {
          botId: centerRecord.id,
          nodeId: nodeView.pairingId,
          remoteBotId,
        });
      }
    }

    // Attach adapter instance on local slot without issuing duplicate start_bot
    const slot = this.getOrCreateSlot(centerRecord.id);
    if (!slot.adapter) {
      slot.adapter = this.createAdapter(centerRecord);
    }

    this.logInfo(`已将远端 Bot ${remoteBotId} 一键纳编为中心员工: ${centerRecord.name}`, {
      botId: centerRecord.id,
      nodeId: nodeView.pairingId,
      remoteBotId,
    });

    this.emitGlobalEvent({
      type: "edge_node_updated",
      ts: this.nowFn().toISOString(),
      nodeId: nodeView.pairingId,
      reason: "bots_updated",
    });

    return this.getBotView(centerRecord.id)!;
  }

  async updateBot(botId: string, patch: Partial<BotDraftInput>): Promise<BotRuntimeView> {
    const before = this.store.getBot(botId);
    if (!before) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    const updated = this.store.updateBot(botId, patch);

    const frameworkChanged =
      before.framework !== updated.framework ||
      JSON.stringify(before.frameworkConfig) !== JSON.stringify(updated.frameworkConfig);
    const mcpChanged =
      JSON.stringify(before.mcpServerIds ?? []) !== JSON.stringify(updated.mcpServerIds ?? []);

    const { model: beforeModel, ...beforeRest } = before.frameworkConfig;
    const { model: afterModel, ...afterRest } = updated.frameworkConfig;
    const onlyModelChanged =
      !mcpChanged &&
      before.framework === updated.framework &&
      beforeModel !== afterModel &&
      JSON.stringify(beforeRest) === JSON.stringify(afterRest);

    // Sync config changes for edge employees to the remote hub-node
    const edgeHost = updated.executionHost?.kind === "edge" ? updated.executionHost : null;
    const willHotSwapModel =
      onlyModelChanged &&
      Boolean(afterModel?.trim()) &&
      Boolean(this.slots.get(botId)?.adapter?.health().ok) &&
      Boolean(this.slots.get(botId)?.adapter?.setModel);
    if (edgeHost && !willHotSwapModel) {
      const rpcPatch: Record<string, unknown> = { botId: edgeHost.remoteBotId };
      let hasRemotePatch = false;
      if (patch.name !== undefined && before.name !== updated.name) {
        rpcPatch.name = updated.name;
        hasRemotePatch = true;
      }
      if (patch.description !== undefined && before.description !== updated.description) {
        rpcPatch.description = updated.description;
        hasRemotePatch = true;
      }
      if (before.framework !== updated.framework) {
        rpcPatch.framework = updated.framework;
        hasRemotePatch = true;
      }
      if (
        updated.frameworkConfig.workingDir !== before.frameworkConfig.workingDir &&
        updated.frameworkConfig.workingDir?.trim()
      ) {
        rpcPatch.workingDir = updated.frameworkConfig.workingDir.trim();
        hasRemotePatch = true;
      }
      if (updated.frameworkConfig.model !== before.frameworkConfig.model) {
        rpcPatch.model = updated.frameworkConfig.model?.trim() ?? "";
        hasRemotePatch = true;
      }
      if (updated.frameworkConfig.skipPermissions !== before.frameworkConfig.skipPermissions) {
        rpcPatch.skipPermissions = Boolean(updated.frameworkConfig.skipPermissions);
        hasRemotePatch = true;
      }
      if (patch.enabled !== undefined && before.enabled !== updated.enabled) {
        rpcPatch.enabled = updated.enabled;
        hasRemotePatch = true;
      }
      if (hasRemotePatch && this.edgeNodes.getNodeView(edgeHost.nodeId)?.online) {
        try {
          await this.edgeNodes.callRpc(edgeHost.nodeId, "update_bot", rpcPatch);
        } catch (err) {
          this.logErr(`同步边缘员工 ${botId} 配置至远端失败: ${String(err)}`, {
            botId,
            nodeId: edgeHost.nodeId,
            remoteBotId: edgeHost.remoteBotId,
          });
        }
      }
    }

    if ((frameworkChanged || mcpChanged) && this.slots.has(botId)) {
      const slot = this.slots.get(botId);

      if (onlyModelChanged && afterModel?.trim() && slot?.adapter?.health().ok && slot.adapter.setModel) {
        try {
          await slot.adapter.setModel(afterModel.trim());
          this.logInfo(`Bot 热切换模型至 ${afterModel.trim()}`, { botId });
          return this.getBotView(botId)!;
        } catch (err) {
          this.logErr(`Bot ${botId} 热切换模型失败，回落重启: ${String(err)}`, { botId });
        }
      }

      await this.stopBot(botId, false);
      if (updated.enabled) {
        await this.startBot(botId).catch((err) => {
          this.logErr(`重启 Bot ${botId} 失败: ${String(err)}`, { botId });
        });
      }
    } else if (mcpChanged && edgeHost && updated.enabled) {
      const nodeView = this.edgeNodes.getNodeView(edgeHost.nodeId);
      const remoteRunning = nodeView?.bots.some(
        (b) => b.bot?.id === edgeHost.remoteBotId && b.runtime?.status === "running",
      );
      if (nodeView?.online && remoteRunning) {
        await this.edgeNodes
          .callRpc(edgeHost.nodeId, "restart_bot", { botId: edgeHost.remoteBotId })
          .catch((err) => {
            this.logErr(`更新外部 MCP 绑定后重启远端 Bot ${edgeHost.remoteBotId} 失败: ${String(err)}`, {
              botId,
              nodeId: edgeHost.nodeId,
            });
          });
      }
    }
    return this.getBotView(botId)!;
  }

  async deleteBot(botId: string, opts?: { deleteRemote?: boolean }): Promise<boolean> {
    const bot = this.store.getBot(botId);
    if (!bot) return false;

    const edgeHost = bot.executionHost?.kind === "edge" ? bot.executionHost : null;
    if (edgeHost) {
      // Stop local channel runners & clean up timers/queues WITHOUT stopping remote Bot on detach
      await this.stopBot(botId, false, false);
      const { nodeId, remoteBotId } = edgeHost;

      if (opts?.deleteRemote === true) {
        try {
          await this.edgeNodes.callRpc(nodeId, "delete_bot", { botId: remoteBotId });
        } catch (err) {
          this.logErr(`级联删除远端 Bot ${remoteBotId} 失败（已继续清理中心记录）: ${String(err)}`, {
            botId,
            nodeId,
            remoteBotId,
          });
        }
      } else {
        // Default safe detach: preserve remote Bot and best-effort strip hub-bot MCP entry
        try {
          const nodeView = this.edgeNodes.getNodeView(nodeId);
          if (nodeView?.online) {
            let remote = nodeView.bots.find((b) => b.bot?.id === remoteBotId) ?? null;
            if (!remote) {
              await this.edgeNodes
                .callRpc<{ bots?: NodeBotView[] }>(nodeId, "list_bots", {})
                .catch(() => {});
              remote =
                this.edgeNodes
                  .getNodeView(nodeId)
                  ?.bots.find((b) => b.bot?.id === remoteBotId) ?? null;
            }
            if (remote) {
              const { next, changed } = removeEdgeHubMcpServers(remote.bot.mcpServers, botId);
              if (changed) {
                await this.edgeNodes.callRpc(nodeId, "update_bot", {
                  botId: remoteBotId,
                  mcpServers: next,
                });
              }
            }
          }
        } catch (err) {
          this.logErr(`摘编移除远端 Bot ${remoteBotId} 的 hub-bot MCP 失败（已忽略）: ${String(err)}`, {
            botId,
            nodeId,
            remoteBotId,
          });
        }
      }
    } else {
      await this.stopBot(botId, false);
    }

    this.slots.delete(botId);
    const deleted = this.store.deleteBot(botId);
    if (deleted && edgeHost) {
      this.emitGlobalEvent({
        type: "edge_node_updated",
        ts: this.nowFn().toISOString(),
        nodeId: edgeHost.nodeId,
        reason: "bots_updated",
      });
    }
    return deleted;
  }

  // ── Per-Bot Multi-Folder Workspace Scope (Zero Session Reset) ─────────────

  private emitWorkspaceScopeChanged(botId: string): BotRuntimeView {
    const view = this.getBotView(botId)!;
    this.emitBotEvent(botId, {
      type: "project_switched",
      botId,
      activeProjectId: view.activeProjectId,
      selectedProjectIds: view.selectedProjectIds,
      projects: view.projects,
    });
    return view;
  }

  async addProject(
    botId: string,
    input: { name?: string; workingDir: string; activate?: boolean; replaceSelection?: boolean },
  ): Promise<BotRuntimeView> {
    this.store.addProject(botId, input);
    return this.emitWorkspaceScopeChanged(botId);
  }

  async updateProject(
    botId: string,
    projectId: string,
    patch: { name?: string; workingDir?: string },
  ): Promise<BotRuntimeView> {
    this.store.updateProject(botId, projectId, patch);
    return this.emitWorkspaceScopeChanged(botId);
  }

  async deleteProject(botId: string, projectId: string): Promise<BotRuntimeView> {
    this.store.deleteProject(botId, projectId);
    return this.emitWorkspaceScopeChanged(botId);
  }

  async setSelectedProjects(botId: string, projectIds: string[]): Promise<BotRuntimeView> {
    this.store.setSelectedProjects(botId, projectIds);
    return this.emitWorkspaceScopeChanged(botId);
  }

  async switchProject(botId: string, projectId: string): Promise<BotRuntimeView> {
    this.store.setActiveProject(botId, projectId);
    return this.emitWorkspaceScopeChanged(botId);
  }

  // ── Lockless Workspace Concurrency Awareness & Peer Bot Collaboration ─────

  getLockedWriteDirs(_botId?: string): Array<{ dir: string; holderBotId: string; acquiredAt: number }> {
    return [];
  }

  private normalizeScopeDirs(botId: string, rawDirs: string[]): string[] {
    const bot = this.store.getBot(botId);
    const edgeNodeId = bot?.executionHost?.kind === "edge" ? bot.executionHost.nodeId : null;
    return [
      ...new Set(
        rawDirs
          .map((d) => (edgeNodeId ? formatEdgeLeaseDir(edgeNodeId, d) : resolveWorkingDir(d)))
          .filter(Boolean),
      ),
    ].sort();
  }

  private findConcurrentOverlappingBotNames(
    botId: string,
    workspaceId: string,
    normalizedDirs: string[],
  ): string[] {
    if (normalizedDirs.length === 0) return [];
    const seen = new Set<string>();
    const names: string[] = [];
    for (const [otherBotId, otherSlot] of this.slots.entries()) {
      if (otherBotId === botId) continue;
      const otherTurn = otherSlot.activeTurn;
      if (!otherTurn || otherTurn.readOnlyScope || !otherTurn.activeScopeDirs?.length) continue;
      const otherBot = this.store.getBot(otherBotId);
      if (!otherBot || otherBot.workspaceId !== workspaceId) continue;
      const overlaps = normalizedDirs.some((wanted) =>
        otherTurn.activeScopeDirs!.some((existing) => leaseKeysOverlap(wanted, existing)),
      );
      if (overlaps && !seen.has(otherBotId)) {
        seen.add(otherBotId);
        names.push(otherBot.name);
      }
    }
    return names;
  }

  getActiveTurnCallChain(botId: string): string[] {
    return this.slots.get(botId)?.activeTurn?.callChain ?? [botId];
  }

  async collaborateWithBot(req: PeerBotCollabRequest): Promise<PeerBotCollabResult> {
    if (this.isHubLockedFn()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止执行跨 Bot 协同任务");
    }
    const fromBot = this.store.getBot(req.fromBotId);
    if (!fromBot) throw AppError.notFound("BOT_NOT_FOUND", `发起方 Bot 不存在: ${req.fromBotId}`);
    const toBot = this.store.getBot(req.toBotId);
    if (!toBot) throw AppError.notFound("BOT_NOT_FOUND", `目标 Bot 不存在: ${req.toBotId}`);
    if (fromBot.workspaceId !== toBot.workspaceId) {
      throw AppError.forbidden("禁止跨项目协同：两个 Agent 不属于同一顶层项目");
    }
    if (fromBot.id === toBot.id) {
      throw AppError.badRequest("Bot 不能调用自身进行跨 Bot 协同", "VALIDATION_ERROR", { field: "toBotId" });
    }
    if (!toBot.enabled) {
      throw AppError.conflict("BOT_PAUSED", `目标 Bot「${toBot.name}」当前已暂停，无法接收协同请求`);
    }
    const goal = req.goal.trim();
    if (!goal) {
      throw AppError.badRequest("协同任务目标 goal 不能为空", "VALIDATION_ERROR", { field: "goal" });
    }

    const parentChain = req.callChain ?? this.getActiveTurnCallChain(fromBot.id);
    if (parentChain.includes(toBot.id)) {
      throw AppError.conflict(
        "CONFLICT",
        `检测到跨 Bot 循环同步调用 (${[...parentChain, toBot.id].join(" -> ")})，已拦截以防死锁；请改用共享黑板或直接返回结果`,
      );
    }
    if (parentChain.length > MAX_COLLAB_CHAIN_DEPTH) {
      throw AppError.conflict(
        "CONFLICT",
        `跨 Bot 同步委托深度超过上限 (max=${MAX_COLLAB_CHAIN_DEPTH})，请收敛调用链路`,
      );
    }

    const requestedDirs = (req.scopedDirs ?? []).map((d) => d.trim()).filter(Boolean);
    const effectiveScopedDirs =
      requestedDirs.length > 0
        ? requestedDirs.map((d) => resolveWorkingDir(d))
        : req.mode === "delegate_edit"
          ? this.store.getSelectedDirs(fromBot.id).map((d) => resolveWorkingDir(d))
          : this.store.getSelectedDirs(toBot.id).map((d) => resolveWorkingDir(d));

    if (req.mode === "delegate_edit" && effectiveScopedDirs.length === 0) {
      throw AppError.badRequest(
        "delegate_edit 委托编辑模式必须至少指定一个可编辑文件夹 scopedDirs",
        "VALIDATION_ERROR",
        { field: "scopedDirs" },
      );
    }

    const modeLabel = req.mode === "consult" ? "只读咨询 (consult)" : "委托编辑 (delegate_edit)";
    const scopeHint =
      effectiveScopedDirs.length > 0 ? effectiveScopedDirs.join(", ") : "(未限定特定目录，仅只读)";
    const handoffPrompt = [
      `【单沙箱跨 Bot 结构化协同请求】`,
      `- 发起方 Agent Bot：${fromBot.name} (${fromBot.id})`,
      `- 协同模式：${modeLabel}`,
      `- 关注/授权目录：${scopeHint}`,
      ...(req.acceptance?.trim() ? [`- 验收标准：${req.acceptance.trim()}`] : []),
      `- 任务目标：\n${goal}`,
      ``,
      `请直接针对上述目标给出精炼结论${req.mode === "delegate_edit" ? "及所修改的文件路径与验证结果" : "（本轮为只读咨询，严禁修改任何文件）"}，避免客套铺垫。`,
    ].join("\n");

    const startedAt = Date.now();
    const nextChain = [...parentChain, toBot.id];
    const inboundCollab: BotCollabSummary = {
      direction: "inbound",
      peerBotId: fromBot.id,
      peerBotName: fromBot.name,
      mode: req.mode,
      goal,
      scopedDirs: effectiveScopedDirs,
      status: "done",
    };

    const res = await this.dispatchPrompt(
      toBot.id,
      handoffPrompt,
      "peer-bot",
      fromBot.name,
      undefined,
      undefined,
      {
        displayText: `[跨 Bot 协同 · 来自 ${fromBot.name}] ${goal}`,
        statusLabel: `正在协同处理「${fromBot.name}」的${req.mode === "consult" ? "只读咨询" : "委托修改"}…`,
        eventKind: "relay",
        wakeSource: "peer-bot",
        sourceMeta: {
          fromBotId: fromBot.id,
          fromBotName: fromBot.name,
          subject: goal.slice(0, 120),
        },
        scopedDirsOverride: req.mode === "delegate_edit" ? effectiveScopedDirs : [],
        readOnlyScope: req.mode === "consult",
        callChain: nextChain,
        collab: inboundCollab,
      },
    );
    const durationMs = Math.max(0, Date.now() - startedAt);
    const reply = res.finalText?.trim() || "(目标 Bot 未返回文本)";

    // Attach structured summary to caller Bot's pending `collaborate_with_bot` tool card if active
    const callerTurn = this.slots.get(fromBot.id)?.activeTurn;
    if (callerTurn) {
      const shortSummary = `→ ${toBot.name} (${req.mode}): ${reply.replace(/\s+/g, " ").slice(0, 140)}`;
      for (const pending of callerTurn.pendingTools.values()) {
        if (/collaborate_with_bot/i.test(pending.name) && !pending.summary) {
          pending.summary = shortSummary;
          upsertToolBlock(
            callerTurn.blocks,
            { toolId: pending.toolId, name: pending.name, status: "running", summary: shortSummary },
            this.nowFn().getTime(),
          );
          this.emitBotEvent(fromBot.id, {
            type: "tool_update",
            botId: fromBot.id,
            toolId: pending.toolId,
            name: pending.name,
            summary: shortSummary,
          });
          break;
        }
      }
    }

    return {
      fromBotId: fromBot.id,
      toBotId: toBot.id,
      toBotName: toBot.name,
      mode: req.mode,
      scopedDirs: effectiveScopedDirs,
      reply,
      durationMs,
    };
  }

  private async tryHandleProjectSlashCommand(
    botId: string,
    text: string,
    channelReplySink?: (replyText: string) => Promise<void> | void,
  ): Promise<PromptResult | null> {
    const trimmed = text.trim();
    if (/^\/(dirs|projects|p)$/i.test(trimmed)) {
      const { selectedProjectIds, projects } = this.store.getProjectsState(botId);
      const selectedSet = new Set(selectedProjectIds);
      const lines = projects.map((p, idx) => {
        const mark = selectedSet.has(p.id) ? "✓" : "○";
        return `[${mark}] ${idx + 1}. ${p.name} (${p.workingDir || "~/"})`;
      });
      const modeTip =
        selectedProjectIds.length === 0
          ? "当前模式：全局访问（未限定特定引导目录，Agent 记忆保持连续）"
          : `当前已选 ${selectedProjectIds.length} 个引导目录（Agent 记忆连续，切换不重开会话）`;
      const reply = `${modeTip}\n${lines.join("\n")}\n用法：发 /dirs 1,2 多选引导目录，/dirs none 切回全局访问，或 /use <编号/名称> 单选。`;
      if (channelReplySink) await channelReplySink(reply);
      return { finalText: reply, stopReason: "command" };
    }

    const dirsMatch = /^\/(?:dirs|scope)\s+(.+)$/i.exec(trimmed);
    if (dirsMatch) {
      const spec = dirsMatch[1].trim();
      const { projects } = this.store.getProjectsState(botId);
      if (/^(none|off|0|clear|global)$/i.test(spec)) {
        await this.setSelectedProjects(botId, []);
        const reply = "已取消目录限定（当前为全局工作区访问），Agent 会话与记忆保持连续。";
        if (channelReplySink) await channelReplySink(reply);
        return { finalText: reply, stopReason: "command" };
      }
      if (/^all$/i.test(spec)) {
        await this.setSelectedProjects(botId, projects.map((p) => p.id));
        const names = projects.map((p) => p.name).join("、");
        const reply = `已勾选全部 ${projects.length} 个作用文件夹（${names}），Agent 会话与记忆保持连续。`;
        if (channelReplySink) await channelReplySink(reply);
        return { finalText: reply, stopReason: "command" };
      }
      const tokens = spec.split(/[\s,，]+/).map((t) => t.trim()).filter(Boolean);
      const matchedIds: string[] = [];
      const missing: string[] = [];
      for (const tok of tokens) {
        const idx = /^\d+$/.test(tok) ? Number.parseInt(tok, 10) - 1 : -1;
        const hit =
          (idx >= 0 && idx < projects.length ? projects[idx] : null) ??
          projects.find((p) => p.id === tok || p.name.toLowerCase() === tok.toLowerCase()) ??
          projects.find((p) => p.name.toLowerCase().includes(tok.toLowerCase()));
        if (!hit) {
          missing.push(tok);
        } else if (!matchedIds.includes(hit.id)) {
          matchedIds.push(hit.id);
        }
      }
      if (missing.length > 0 || matchedIds.length === 0) {
        const reply = `未找到匹配文件夹「${missing.join(", ") || spec}」，发 /dirs 查看可选列表。`;
        if (channelReplySink) await channelReplySink(reply);
        return { finalText: reply, stopReason: "command" };
      }
      const view = await this.setSelectedProjects(botId, matchedIds);
      const selectedNames = view.projects
        .filter((p) => view.selectedProjectIds.includes(p.id))
        .map((p) => `${p.name} (${p.workingDir || "~/"})`)
        .join("、");
      const reply = `已更新当前作用文件夹为：${selectedNames}（Agent 会话记忆保持连续）。`;
      if (channelReplySink) await channelReplySink(reply);
      return { finalText: reply, stopReason: "command" };
    }

    const useMatch = /^\/use\s+(.+)$/i.exec(trimmed);
    if (useMatch) {
      const query = useMatch[1].trim();
      const { projects } = this.store.getProjectsState(botId);
      const idx = /^\d+$/.test(query) ? Number.parseInt(query, 10) - 1 : -1;
      const target =
        (idx >= 0 && idx < projects.length ? projects[idx] : null) ??
        projects.find((p) => p.id === query || p.name.toLowerCase() === query.toLowerCase()) ??
        projects.find((p) => p.name.toLowerCase().includes(query.toLowerCase()));
      if (!target) {
        const reply = `未找到匹配文件夹「${query}」，发 /dirs 查看完整列表。`;
        if (channelReplySink) await channelReplySink(reply);
        return { finalText: reply, stopReason: "command" };
      }
      await this.switchProject(botId, target.id);
      const reply = `已将当前作用文件夹设为「${target.name}」（${target.workingDir || "~/"}），Agent 会话与记忆保持连续。`;
      if (channelReplySink) await channelReplySink(reply);
      return { finalText: reply, stopReason: "command" };
    }

    // HUB-12: /clear -> clean context reset
    if (/^\/clear$/i.test(trimmed)) {
      const res = await this.resetBotContext(botId, { mode: "clean", fromSlashCommand: true });
      const reply = res.message.sourceMeta?.subject || "上下文已空白重置 · 长期记忆保持连贯。";
      if (channelReplySink) await channelReplySink(reply);
      return { finalText: reply, stopReason: "command" };
    }

    // HUB-12: /new [note | --clean] -> normative handoff or clean reset
    const newMatch = /^\/new(?:\s+([\s\S]+))?$/i.exec(trimmed);
    if (newMatch) {
      const arg = (newMatch[1] ?? "").trim();
      const isClean = /^(--clean|clean)$/i.test(arg);
      const res = await this.resetBotContext(botId, {
        mode: isClean ? "clean" : "handoff",
        ...(arg && !isClean ? { note: arg } : {}),
        fromSlashCommand: true,
      });
      const reply = isClean
        ? "上下文已空白重置 · 长期记忆保持连贯。"
        : `已生成规范交接文档（${res.handoff?.id ?? ""}）并重置底层会话：${res.handoff?.summary ?? "新会话首轮将自动接力。"}`;
      if (channelReplySink) await channelReplySink(reply);
      return { finalText: reply, stopReason: "command" };
    }

    // HUB-12: /compact [instructions] -> adapter-native compaction when supported
    const compactMatch = /^\/compact(?:\s+([\s\S]+))?$/i.exec(trimmed);
    if (compactMatch) {
      const instructions = (compactMatch[1] ?? "").trim() || undefined;
      const res = await this.compactBotContext(botId, { instructions, fromSlashCommand: true });
      if (channelReplySink) await channelReplySink(res.reply);
      return { finalText: res.reply, stopReason: "command" };
    }

    return null;
  }

  // ── Three-Tier Hierarchical Swarm (Leader / Lead / Worker) & Async Mailbox ─

  getOrgChart(workspaceId?: string): {
    workspaceId?: string;
    leaders: Array<Record<string, unknown>>;
    leads: Array<Record<string, unknown>>;
    workers: Array<Record<string, unknown>>;
    tasksSummary: { total: number; pending: number; inProgress: number; review: number; completed: number; blocked: number };
  } {
    const filterWs = workspaceId?.trim() || undefined;
    const views = this.listBotViews(filterWs);
    const byId = new Map(views.map((v) => [v.bot.id, v]));
    const summarize = (v: BotRuntimeView) => ({
      botId: v.bot.id,
      workspaceId: v.bot.workspaceId,
      name: v.bot.name,
      tier: v.bot.tier,
      roleTitle: v.bot.roleTitle || (v.bot.tier === "leader" ? "全局领导人" : v.bot.tier === "lead" ? "领域负责人" : "专职员工"),
      description: v.bot.description || "",
      reportsTo: v.bot.reportsTo ?? null,
      reportsToName: v.bot.reportsTo ? byId.get(v.bot.reportsTo)?.bot.name ?? v.bot.reportsTo : null,
      directReports: views.filter((c) => c.bot.reportsTo === v.bot.id).map((c) => ({
        botId: c.bot.id,
        name: c.bot.name,
        tier: c.bot.tier,
        roleTitle: c.bot.roleTitle ?? null,
      })),
      framework: v.bot.framework,
      enabled: v.bot.enabled,
      status: v.runtime.status,
      unreadMailCount: v.runtime.unreadMailCount ?? 0,
      guidedDirs: v.selectedDirs,
      boundChannels: v.channels.filter((c) => c.configured).map((c) => c.type),
    });

    const tasks = this.store.listSwarmTasks({ workspaceId: filterWs });
    return {
      ...(filterWs ? { workspaceId: filterWs } : {}),
      leaders: views.filter((v) => v.bot.tier === "leader").map(summarize),
      leads: views.filter((v) => v.bot.tier === "lead").map(summarize),
      workers: views.filter((v) => v.bot.tier === "worker").map(summarize),
      tasksSummary: {
        total: tasks.length,
        pending: tasks.filter((t) => t.status === "pending").length,
        inProgress: tasks.filter((t) => t.status === "in_progress").length,
        review: tasks.filter((t) => t.status === "review").length,
        completed: tasks.filter((t) => t.status === "completed").length,
        blocked: tasks.filter((t) => t.status === "blocked").length,
      },
    };
  }

  async recruitAgentStaff(callerBotId: string, input: RecruitAgentInput): Promise<BotRuntimeView> {
    if (this.isHubLockedFn()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止动态创建 Agent 员工");
    }
    let leaderBot: BotRecord | null = null;
    if (callerBotId !== "human") {
      leaderBot = this.store.getBot(callerBotId);
      if (!leaderBot) throw AppError.notFound("BOT_NOT_FOUND", `发起方 Bot 不存在: ${callerBotId}`);
      if (leaderBot.tier !== "leader") {
        throw AppError.forbidden(
          `仅 L1 领导人（leader）拥有创建负责人或员工的权限（当前 Bot「${leaderBot.name}」层级为 ${leaderBot.tier}）`,
        );
      }
      if (input.workspaceId?.trim() && input.workspaceId.trim() !== leaderBot.workspaceId) {
        throw AppError.forbidden("禁止跨项目招募 Agent：领导人只能在当前所属项目内组建团队");
      }
    }

    if (input.tier !== "lead" && input.tier !== "worker") {
      throw AppError.badRequest("recruit_agent 仅允许创建 lead（负责人）或 worker（员工）", "VALIDATION_ERROR", {
        field: "tier",
      });
    }

    const targetWorkspace = this.store.resolveWorkspaceOrThrow(
      leaderBot?.workspaceId ?? input.workspaceId,
    );

    const activeCount = this.store
      .listBots(targetWorkspace.id)
      .filter((b) => b.enabled).length;
    if (activeCount >= this.maxStaffBots) {
      throw AppError.conflict(
        "CONFLICT",
        `当前项目活跃 Agent 数量已达团队上限 (${this.maxStaffBots})，请复用现有员工或先停用闲置 Bot`,
      );
    }

    let resolvedReportsTo = input.reportsTo?.trim();
    if (resolvedReportsTo) {
      const managerHit = this.store.findBotByIdOrName(resolvedReportsTo, targetWorkspace.id);
      if (!managerHit) {
        throw AppError.badRequest(`当前项目内未找到指定的汇报上级: ${resolvedReportsTo}`, "VALIDATION_ERROR", {
          field: "reportsTo",
        });
      }
      if (
        leaderBot &&
        managerHit.id !== leaderBot.id &&
        resolveDepartmentLeaderId(this.store, leaderBot.workspaceId, managerHit.id) !== leaderBot.id
      ) {
        throw AppError.forbidden("无权将新招募员工挂靠至其他 L1 部门汇报线下");
      }
      resolvedReportsTo = managerHit.id;
    } else if (leaderBot) {
      resolvedReportsTo = leaderBot.id;
    }

    const framework: AgentFrameworkId = input.framework ?? leaderBot?.framework ?? "antigravity";
    const guidedDirs = (input.guidedDirs ?? []).map((d) => d.trim()).filter(Boolean);
    const isEdgeRecruit = Boolean(input.nodeKey?.trim());
    const inheritedConfig: BotFrameworkConfig = isEdgeRecruit
      ? {
          ...(input.frameworkConfig ?? {}),
          ...(guidedDirs[0] ? { workingDir: guidedDirs[0] } : {}),
          ...(input.model?.trim() ? { model: input.model.trim() } : {}),
        }
      : {
          ...(leaderBot?.frameworkConfig ?? {}),
          ...(input.frameworkConfig ?? {}),
          ...(guidedDirs[0]
            ? { workingDir: guidedDirs[0] }
            : targetWorkspace.rootDir && !leaderBot?.frameworkConfig?.workingDir
              ? { workingDir: targetWorkspace.rootDir }
              : {}),
        };

    const created = await this.createBot({
      workspaceId: targetWorkspace.id,
      name: input.name,
      description: input.description,
      tier: input.tier,
      roleTitle:
        input.roleTitle?.trim() || (input.tier === "lead" ? "领域负责人" : "专职员工"),
      reportsTo: resolvedReportsTo,
      framework,
      frameworkConfig: inheritedConfig,
      ...(isEdgeRecruit ? { nodeKey: input.nodeKey!.trim() } : {}),
      ...(input.command?.trim() ? { command: input.command.trim() } : {}),
      ...(input.args?.length ? { args: input.args } : {}),
      ...(input.model?.trim() ? { model: input.model.trim() } : {}),
      enabled: true,
    });

    // Seed additional guided folders if multiple directories were specified
    if (guidedDirs.length > 1) {
      for (let i = 1; i < guidedDirs.length; i++) {
        await this.addProject(created.bot.id, {
          workingDir: guidedDirs[i],
          activate: true,
        });
      }
    }

    this.logInfo(`动态招募团队成员: ${created.bot.name} (${created.bot.tier})`, {
      botId: created.bot.id,
      callerBotId,
    });
    return this.getBotView(created.bot.id)!;
  }

  async assignTeamRole(callerBotId: string, input: AssignTeamRoleInput): Promise<BotRuntimeView> {
    if (this.isHubLockedFn()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止调整团队架构或汇报关系");
    }

    const hasAnyMutation =
      input.tier !== undefined ||
      input.reportsTo !== undefined ||
      input.roleTitle !== undefined ||
      input.name !== undefined ||
      input.description !== undefined ||
      input.enabled !== undefined;
    if (!hasAnyMutation) {
      throw AppError.badRequest(
        "至少提供一项待调整字段（tier / reportsTo / roleTitle / name / description / enabled）",
        "VALIDATION_ERROR",
      );
    }

    let caller: BotRecord | null = null;
    let target: BotRecord | null = null;
    if (callerBotId !== "human") {
      caller = this.store.getBot(callerBotId);
      if (!caller) throw AppError.notFound("BOT_NOT_FOUND", `发起方 Bot 不存在: ${callerBotId}`);
      if (caller.tier === "worker") {
        throw AppError.forbidden("专职员工（worker）无权调整团队架构或汇报关系");
      }
      target = this.resolveBotInWorkspaceOrThrow(input.targetBotId, caller.workspaceId, "目标 Bot");
      if (caller.tier === "lead") {
        if (target.reportsTo !== caller.id) {
          throw AppError.forbidden(`负责人「${caller.name}」仅可调整直属员工的岗位头衔或职责描述`);
        }
        if ((input.tier && input.tier !== "worker") || (input.reportsTo && input.reportsTo !== caller.id)) {
          throw AppError.forbidden("负责人（lead）不能升格他人层级或变更上级汇报线，请上报领导人（leader）");
        }
        if (input.name !== undefined || input.enabled !== undefined) {
          throw AppError.forbidden("负责人（lead）无权改名或停用/启用员工，请上报领导人（leader）");
        }
      } else if (caller.tier === "leader") {
        if (caller.id === target.id && input.enabled === false) {
          throw AppError.forbidden("领导人（leader）禁止停用自身，避免项目失控；如需停用请由管理员在控制台操作");
        }
        if (caller.id === target.id && input.tier !== undefined && input.tier !== "leader") {
          throw AppError.forbidden("领导人（leader）禁止降级自身层级，避免部门失控；如需调整请由管理员（L0）操作");
        }
        if (target.tier === "leader" && caller.id !== target.id) {
          throw AppError.forbidden("无权调整同级其他领导人（leader）的组织信息或启停状态");
        }
        if (input.tier === "leader" && target.tier !== "leader") {
          throw AppError.forbidden("领导人（leader）无权将下属提拔为同级领导人（leader），请由管理员（L0）在控制台操作");
        }
        if (!isBotInLeaderScopeOrUnassigned(this.store, caller.workspaceId, caller.id, target.id)) {
          throw AppError.forbidden("无权调整其他 L1 部门下属员工，请由管理员（L0）跨部门调岗");
        }
      }
    } else {
      target = this.store.findBotByIdOrName(input.targetBotId);
    }

    if (!target) {
      throw AppError.notFound("BOT_NOT_FOUND", `目标 Bot 不存在: ${input.targetBotId}`);
    }

    let trimmedName: string | undefined;
    if (input.name !== undefined) {
      trimmedName = input.name.trim();
      if (!trimmedName || trimmedName.length > 64) {
        throw AppError.badRequest("Bot 名称不能为空且最多 64 个字符", "VALIDATION_ERROR", {
          field: "name",
        });
      }
      const duplicate = this.store
        .listBots(target.workspaceId)
        .find((b) => b.id !== target.id && b.name.trim().toLowerCase() === trimmedName!.toLowerCase());
      if (duplicate) {
        throw AppError.conflict(
          "CONFLICT",
          `当前项目内已存在同名员工「${duplicate.name}」，请换用其他名称`,
          { field: "name", existingBotId: duplicate.id },
        );
      }
    }

    let trimmedDescription: string | undefined;
    if (input.description !== undefined) {
      trimmedDescription = input.description.trim();
      if (trimmedDescription.length > 2000) {
        throw AppError.badRequest("职责描述（description）最多 2000 个字符", "VALIDATION_ERROR", {
          field: "description",
        });
      }
    }

    let resolvedReportsTo = input.reportsTo;
    if (typeof resolvedReportsTo === "string" && resolvedReportsTo.trim()) {
      const mgr = this.store.findBotByIdOrName(resolvedReportsTo, target.workspaceId);
      if (!mgr) {
        throw AppError.badRequest(`当前项目内未找到指定的汇报上级: ${resolvedReportsTo}`, "VALIDATION_ERROR", {
          field: "reportsTo",
        });
      }
      if (
        caller &&
        caller.tier === "leader" &&
        mgr.id !== caller.id &&
        resolveDepartmentLeaderId(this.store, caller.workspaceId, mgr.id) !== caller.id
      ) {
        throw AppError.forbidden("无权将员工汇报线调整至其他 L1 部门下，请由管理员（L0）操作");
      }
      resolvedReportsTo = mgr.id;
    }

    const patch: Partial<BotDraftInput> = {
      ...(input.tier !== undefined ? { tier: input.tier } : {}),
      ...(resolvedReportsTo !== undefined ? { reportsTo: resolvedReportsTo } : {}),
      ...(input.roleTitle !== undefined ? { roleTitle: input.roleTitle } : {}),
      ...(trimmedName !== undefined ? { name: trimmedName } : {}),
      ...(trimmedDescription !== undefined ? { description: trimmedDescription } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    };

    let view = await this.updateBot(target.id, patch);

    if (input.enabled === false) {
      const hadAdapter = Boolean(this.slots.get(target.id)?.adapter);
      const stopped = await this.stopBot(target.id, false, true);
      if (!hadAdapter && target.executionHost?.kind === "edge") {
        const edgeHost = target.executionHost;
        const nodeView = this.edgeNodes.getNodeView(edgeHost.nodeId);
        const remoteRunning = nodeView?.bots.some(
          (b) => b.bot?.id === edgeHost.remoteBotId && b.runtime?.status === "running",
        );
        if (nodeView?.online && remoteRunning) {
          await this.edgeNodes
            .callRpc(edgeHost.nodeId, "stop_bot", { botId: edgeHost.remoteBotId })
            .catch((err) => {
              this.logErr(`停用边缘员工 ${target.id} 时停止远端 Bot 失败: ${String(err)}`, {
                botId: target.id,
                nodeId: edgeHost.nodeId,
                remoteBotId: edgeHost.remoteBotId,
              });
            });
        }
      }
      if (stopped) view = stopped;
    } else if (input.enabled === true) {
      const currentlyHealthy = Boolean(this.slots.get(target.id)?.adapter?.health().ok);
      if (!currentlyHealthy) {
        view = await this.startBot(target.id);
      }
    }

    if (target.executionHost?.kind === "edge") {
      this.emitGlobalEvent({
        type: "edge_node_updated",
        ts: this.nowFn().toISOString(),
        nodeId: target.executionHost.nodeId,
        reason: "bots_updated",
      });
    }

    this.logInfo(`调整团队成员配置: ${view.bot.name} (${Object.keys(patch).join(", ")})`, {
      callerBotId,
      botId: view.bot.id,
      enabled: view.bot.enabled,
      status: view.runtime.status,
      fields: Object.keys(patch),
    });

    return view;
  }

  sendMailboxMessage(input: SendMailboxInput): SendMailboxResult {
    if (this.isHubLockedFn()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止投递跨 Bot 邮件");
    }

    let fromBotName = "管理员";
    let fromTier: BotRoleTier | "human" = "human";
    let currentTurnHop = 0;
    let senderWorkspaceId: string | undefined;

    const isSystemSender =
      input.fromBotId === "human" ||
      input.fromBotId === "system:watchdog" ||
      input.fromBotId === "system:restart-coordinator";

    if (input.fromBotId === "system:watchdog") {
      fromBotName = "系统看门狗";
      fromTier = "human";
    } else if (input.fromBotId === "system:restart-coordinator") {
      fromBotName = "系统重启协调器";
      fromTier = "human";
    } else if (input.fromBotId !== "human") {
      const sender = this.store.getBot(input.fromBotId);
      if (!sender) {
        throw AppError.notFound("BOT_NOT_FOUND", `发件方 Bot 不存在: ${input.fromBotId}`);
      }
      senderWorkspaceId = sender.workspaceId;
      fromBotName = sender.name;
      fromTier = sender.tier;
      currentTurnHop = this.slots.get(sender.id)?.activeTurn?.mailHopCount ?? 0;
    }

    const recipient = senderWorkspaceId
      ? this.resolveBotInWorkspaceOrThrow(input.to, senderWorkspaceId, "收件方 Agent Bot")
      : this.store.findBotByIdOrName(input.to);
    if (!recipient) {
      throw AppError.notFound("BOT_NOT_FOUND", `未找到收件方 Agent Bot: ${input.to}`);
    }
    if (!isSystemSender && input.fromBotId === recipient.id) {
      throw AppError.badRequest("Bot 不能向自己的邮箱投递消息", "VALIDATION_ERROR", { field: "to" });
    }

    const nextHopCount = currentTurnHop + 1;
    let taskHops = 0;
    if (input.taskId?.trim()) {
      taskHops = this.store.incrementTaskWakeHops(input.taskId.trim());
    }

    const effectiveDeliveryMode: MailboxDeliveryMode =
      input.deliveryMode ?? (input.autoWake === false ? "passive" : "wakeup");

    const message = this.store.appendMailboxMessage({
      fromBotId: input.fromBotId,
      fromBotName,
      fromTier,
      toBotId: recipient.id,
      toBotName: recipient.name,
      kind: input.kind ?? "notice",
      deliveryMode: effectiveDeliveryMode,
      subject: input.subject,
      body: input.body,
      taskId: input.taskId,
      guidedDirs: input.guidedDirs,
      hopCount: nextHopCount,
    });

    // Attach concise tool card summary on sender's active turn if running
    if (!isSystemSender) {
      const senderTurn = this.slots.get(input.fromBotId)?.activeTurn;
      if (senderTurn) {
        senderTurn.sentMailRecipients.add(recipient.id);
        if (input.taskId?.trim()) {
          senderTurn.sentMailTaskIds.add(input.taskId.trim());
        }
        const shortSummary = `✉ → ${recipient.name} [${message.kind}] ${message.subject}`;
        for (const pending of senderTurn.pendingTools.values()) {
          if (/send_message/i.test(pending.name) && !pending.summary) {
            pending.summary = shortSummary;
            upsertToolBlock(
              senderTurn.blocks,
              { toolId: pending.toolId, name: pending.name, status: "running", summary: shortSummary },
              this.nowFn().getTime(),
            );
            this.emitBotEvent(input.fromBotId, {
              type: "tool_update",
              botId: input.fromBotId,
              toolId: pending.toolId,
              name: pending.name,
              summary: shortSummary,
            });
            break;
          }
        }
      }
    }

    // Invariant B: if recipient has an active matching `wait_mailbox` waiter, mark read & deliver directly
    // without scheduling any duplicate `scheduleMailboxWakeup`.
    const deliveredToWaiter = this.tryDeliverToActiveMailboxWaiter(recipient.id, message);
    if (deliveredToWaiter) {
      return {
        message: deliveredToWaiter,
        autoWakeScheduled: false,
        wakeSkippedReason: "delivered_to_active_waiter",
      };
    }

    const unreadMailCount = this.store.countUnreadMailbox(recipient.id);
    this.emitBotEvent(recipient.id, {
      type: "mailbox_updated",
      botId: recipient.id,
      unreadMailCount,
    });

    if (effectiveDeliveryMode === "passive" || input.autoWake === false) {
      return {
        message,
        autoWakeScheduled: false,
        wakeSkippedReason: effectiveDeliveryMode === "passive" ? "passive_delivery" : "auto_wake_disabled",
      };
    }
    if (!recipient.enabled) {
      return { message, autoWakeScheduled: false, wakeSkippedReason: "recipient_paused" };
    }
    if (this.shuttingDown || this.isHubLockedFn()) {
      return { message, autoWakeScheduled: false, wakeSkippedReason: "hub_shutting_down_or_locked" };
    }
    if (nextHopCount > this.maxAutoWakeHops || (taskHops > 0 && taskHops > this.maxAutoWakeHops * 2)) {
      this.logInfo(
        `邮箱投递触达防乒乓跳数预算 (hop=${nextHopCount}/${this.maxAutoWakeHops})，信件已入箱但暂停自动唤醒`,
        { botId: recipient.id },
      );
      return { message, autoWakeScheduled: false, wakeSkippedReason: "hop_budget_exceeded" };
    }

    this.scheduleMailboxWakeup(recipient.id);
    return { message, autoWakeScheduled: true };
  }

  private matchesMailboxWaiter(waiter: ActiveMailboxWaiter, msg: BotMailboxMessage): boolean {
    if (waiter.taskIdSet && (!msg.taskId || !waiter.taskIdSet.has(msg.taskId))) {
      return false;
    }
    if (waiter.fromBotIdSet && !waiter.fromBotIdSet.has(msg.fromBotId)) {
      return false;
    }
    return true;
  }

  private tryDeliverToActiveMailboxWaiter(recipientBotId: string, msg: BotMailboxMessage): BotMailboxMessage | null {
    const set = this.mailboxWaiters.get(recipientBotId);
    if (!set || set.size === 0) return null;
    for (const waiter of set) {
      if (!this.matchesMailboxWaiter(waiter, msg)) continue;
      set.delete(waiter);
      if (set.size === 0) this.mailboxWaiters.delete(recipientBotId);
      clearTimeout(waiter.timer);
      clearInterval(waiter.keepaliveTimer);
      const consumed = this.store.consumeUnreadMailbox(recipientBotId, [msg.id]);
      const delivered = consumed[0] ?? { ...msg, status: "read" as const, readAt: this.nowFn().toISOString() };
      this.emitBotEvent(recipientBotId, {
        type: "mailbox_updated",
        botId: recipientBotId,
        unreadMailCount: this.store.countUnreadMailbox(recipientBotId),
      });
      waiter.resolve({ timedOut: false, messages: [delivered] });
      return delivered;
    }
    return null;
  }

  private abortMailboxWaitersForBot(botId: string): void {
    const set = this.mailboxWaiters.get(botId);
    if (!set || set.size === 0) return;
    this.mailboxWaiters.delete(botId);
    for (const waiter of set) {
      clearTimeout(waiter.timer);
      clearInterval(waiter.keepaliveTimer);
      waiter.resolve({ timedOut: false, interrupted: true, messages: [] });
    }
  }

  async waitForMailboxMessages(
    botId: string,
    input: WaitMailboxInput = {},
    opts?: { allowShortTimeoutForTest?: boolean; keepaliveIntervalMs?: number },
  ): Promise<WaitMailboxResult> {
    const bot = this.store.getBot(botId);
    if (!bot) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    if (bot.tier === "worker") {
      throw AppError.forbidden("专职员工（worker）不允许调用 wait_mailbox，请通过 send_message 异步汇报后结束本轮");
    }

    const timeoutMs = input.timeoutMs ?? 30_000;
    const minTimeout = opts?.allowShortTimeoutForTest ? 10 : 5_000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < minTimeout || timeoutMs > 120_000) {
      throw AppError.badRequest(
        `timeoutMs 必须是 ${minTimeout}..120000 之间的整数（当前 ${String(input.timeoutMs)}）`,
        "VALIDATION_ERROR",
        { field: "timeoutMs" },
      );
    }

    const cleanedTaskIds = [...new Set((input.taskIds ?? []).map((id) => id.trim()).filter(Boolean))];
    const taskIdSet = cleanedTaskIds.length > 0 ? new Set(cleanedTaskIds) : null;

    let fromBotIdSet: Set<string> | null = null;
    const rawFromBots = (input.fromBots ?? []).map((s) => s.trim()).filter(Boolean);
    if (rawFromBots.length > 0) {
      const resolvedIds: string[] = [];
      for (const target of rawFromBots) {
        const sameWs = this.store.findBotByIdOrName(target, bot.workspaceId);
        if (!sameWs) {
          const globalHit = this.store.findBotByIdOrName(target);
          if (globalHit && globalHit.workspaceId !== bot.workspaceId) {
            throw AppError.forbidden(`禁止跨项目等待其他隔离项目的 Bot 来信: ${target}`);
          }
          throw AppError.notFound("BOT_NOT_FOUND", `当前项目内未找到目标 Bot: ${target}`);
        }
        if (sameWs.id === bot.id) {
          throw AppError.badRequest("wait_mailbox 禁止等待自身来信", "VALIDATION_ERROR", {
            field: "fromBots",
          });
        }
        resolvedIds.push(sameWs.id);
      }
      if (resolvedIds.length > 0) {
        fromBotIdSet = new Set(resolvedIds);
      }
    }

    const formatMessages = (list: BotMailboxMessage[]): WaitMailboxResult["messages"] =>
      list.map((m) => ({
        id: m.id,
        ts: m.ts,
        fromBotId: m.fromBotId,
        fromBotName: m.fromBotName,
        fromTier: m.fromTier,
        kind: m.kind,
        subject: m.subject,
        body: m.body,
        ...(m.taskId ? { taskId: m.taskId } : {}),
        ...(m.guidedDirs && m.guidedDirs.length > 0 ? { guidedDirs: m.guidedDirs } : {}),
      }));

    // Invariant B: sync check existing unread matching messages -> immediate consume & return
    const existingUnread = this.store.listMailboxMessages(botId, { status: "unread", limit: 200 });
    const matchedExisting = existingUnread.filter((m) => {
      if (taskIdSet && (!m.taskId || !taskIdSet.has(m.taskId))) return false;
      if (fromBotIdSet && !fromBotIdSet.has(m.fromBotId)) return false;
      return true;
    });
    if (matchedExisting.length > 0) {
      const consumed = this.store.consumeUnreadMailbox(
        botId,
        matchedExisting.map((m) => m.id),
      );
      this.emitBotEvent(botId, {
        type: "mailbox_updated",
        botId,
        unreadMailCount: this.store.countUnreadMailbox(botId),
      });
      const turn = this.slots.get(botId)?.activeTurn;
      if (turn) turn.lastActivityAt = this.nowFn().getTime();
      return {
        timedOut: false,
        waitedMs: 0,
        messages: formatMessages(consumed),
      };
    }

    if (this.shuttingDown) {
      return { timedOut: false, interrupted: true, waitedMs: 0, messages: [] };
    }

    const startedAt = Date.now();

    let settled: { timedOut: boolean; interrupted?: boolean; messages: BotMailboxMessage[] } = {
      timedOut: true,
      messages: [],
    };
    try {
      settled = await new Promise<{ timedOut: boolean; interrupted?: boolean; messages: BotMailboxMessage[] }>(
        (resolve) => {
          const waiterId = `wait-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
          const keepaliveMs = Math.max(20, opts?.keepaliveIntervalMs ?? 15_000);
          let done = false;

          const finish = (res: { timedOut: boolean; interrupted?: boolean; messages: BotMailboxMessage[] }) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            clearInterval(keepaliveTimer);
            const set = this.mailboxWaiters.get(botId);
            if (set) {
              set.delete(waiter);
              if (set.size === 0) this.mailboxWaiters.delete(botId);
            }
            resolve(res);
          };

          const keepaliveTimer = setInterval(() => {
            const curTurn = this.slots.get(botId)?.activeTurn;
            if (curTurn) curTurn.lastActivityAt = this.nowFn().getTime();
          }, keepaliveMs);
          keepaliveTimer.unref?.();

          const timer = setTimeout(() => {
            finish({ timedOut: true, messages: [] });
          }, timeoutMs);
          timer.unref?.();

          const waiter: ActiveMailboxWaiter = {
            id: waiterId,
            botId,
            taskIdSet,
            fromBotIdSet,
            resolve: finish,
            timer,
            keepaliveTimer,
          };

          let set = this.mailboxWaiters.get(botId);
          if (!set) {
            set = new Set();
            this.mailboxWaiters.set(botId, set);
          }
          set.add(waiter);
        },
      );
    } finally {
      const curTurn = this.slots.get(botId)?.activeTurn;
      if (curTurn) curTurn.lastActivityAt = this.nowFn().getTime();
    }

    return {
      timedOut: settled.timedOut,
      ...(settled.interrupted ? { interrupted: true } : {}),
      waitedMs: Math.max(0, Date.now() - startedAt),
      messages: formatMessages(settled.messages),
    };
  }

  private scheduleMailboxWakeup(botId: string): void {
    if (this.shuttingDown || this.pendingMailboxWakes.has(botId)) return;
    this.pendingMailboxWakes.add(botId);

    let pendingCleared = false;
    const task = (async () => {
      try {
        // Yield a microtask + wait for any currently running turn on `botId` to finish so incoming
        // mails coalesce cleanly into a single wakeup batch without deadlocking.
        await Promise.resolve();
        const slot = this.getOrCreateSlot(botId);
        await slot.queue.catch(() => {});
        this.pendingMailboxWakes.delete(botId);
        pendingCleared = true;

        if (this.shuttingDown || this.isHubLockedFn()) return;
        const bot = this.store.getBot(botId);
        if (!bot || !bot.enabled) return;

        // If this employee runs on an offline edge device, keep unread mails intact
        // so they auto-wake cleanly once the edge node reconnects.
        if (bot.executionHost?.kind === "edge") {
          const edgeView = this.edgeNodes.getNodeView(bot.executionHost.nodeId);
          if (!edgeView?.online) {
            this.logInfo(
              `边缘设备「${edgeView?.name || bot.executionHost.nodeLabel || bot.executionHost.nodeId}」当前离线，暂存未读邮件待重连后自动唤醒`,
              { botId, nodeId: bot.executionHost.nodeId },
            );
            return;
          }
        }

        // Only wake if there is at least one non-passive unread mail
        if (this.store.countUnreadWakeupMailbox(botId) === 0) return;

        const unread = this.store.consumeUnreadMailbox(botId);
        if (unread.length === 0) return;

        this.emitBotEvent(botId, {
          type: "mailbox_updated",
          botId,
          unreadMailCount: this.store.countUnreadMailbox(botId),
        });

        const maxHop = unread.reduce((acc, m) => Math.max(acc, m.hopCount || 1), 1);
        const latest = unread[unread.length - 1]!;
        const guidedFromMails = [
          ...new Set(unread.flatMap((m) => m.guidedDirs ?? []).map((d) => d.trim()).filter(Boolean)),
        ];

        const mailBlocks = unread
          .map((m) => {
            const attrs = [
              `id=${JSON.stringify(m.id)}`,
              `from=${JSON.stringify(m.fromBotName)}`,
              `from_id=${JSON.stringify(m.fromBotId)}`,
              `tier=${JSON.stringify(m.fromTier)}`,
              ...(m.subject ? [`summary=${JSON.stringify(m.subject)}`] : []),
              ...(m.taskId ? [`task_id=${JSON.stringify(m.taskId)}`] : []),
              ...(m.guidedDirs && m.guidedDirs.length > 0
                ? [`guided_dirs=${JSON.stringify(m.guidedDirs.join(", "))}`]
                : []),
            ].join(" ");
            return `<teammate_message ${attrs}>\n${m.body}\n</teammate_message>`;
          })
          .join("\n\n");

        let staleReviewHintLine = "";
        if (bot.tier === "leader" || bot.tier === "lead") {
          const incomingTaskIds = new Set(
            unread.map((m) => m.taskId?.trim()).filter((id): id is string => Boolean(id)),
          );
          const staleReviewTasks = this.store
            .listSwarmTasks({ workspaceId: bot.workspaceId })
            .filter(
              (t) =>
                t.status === "review" &&
                t.creatorBotId === bot.id &&
                !incomingTaskIds.has(t.id),
            );
          if (staleReviewTasks.length > 0) {
            const preview = staleReviewTasks
              .slice(0, 5)
              .map((t) => `${t.id} ${t.title.slice(0, 32)}`)
              .join("、");
            const moreSuffix = staleReviewTasks.length > 5 ? "…" : "";
            staleReviewHintLine = `[待结单提醒] 你派发的任务单中另有 ${staleReviewTasks.length} 条处于 review 待验收（${preview}${moreSuffix}），验收完成后请及时 update_task_status 结单。`;
          }
        }

        const wakeupPrompt = [
          `<mailbox_inbox recipient=${JSON.stringify(bot.name)} tier=${JSON.stringify(bot.tier)} count="${unread.length}">`,
          mailBlocks,
          ...(staleReviewHintLine ? [staleReviewHintLine] : []),
          `</mailbox_inbox>`,
          `（系统提示：你在本回合的普通文本输出对其他 Agent 不可见；需要与某位 Agent 沟通时请调用 send_message，无需回复时直接结束回合。）`,
        ].join("\n");

        const summaryText = latest.subject || latest.body.slice(0, 48).replace(/\s+/g, " ");
        const displaySummary =
          unread.length === 1
            ? `✉ [来自 ${latest.fromBotName}] ${summaryText}`
            : `✉ [收件箱 · ${unread.length} 条新消息] 最新来自 ${latest.fromBotName}: ${summaryText}`;

        const trackedTaskIds = [
          ...new Set(
            unread
              .filter((m) => Boolean(m.taskId?.trim()) && (m.kind === "assign" || m.kind === "ask"))
              .map((m) => m.taskId!.trim()),
          ),
        ];

        const primaryTaskId = unread.find((m) => Boolean(m.taskId?.trim()))?.taskId?.trim();

        let settled: TurnSettlementSummary | null = null;
        try {
          await this.dispatchPrompt(botId, wakeupPrompt, "mailbox", latest.fromBotName, undefined, undefined, {
            displayText: displaySummary,
            statusLabel: `正在处理来自「${latest.fromBotName}」的邮箱信件…`,
            eventKind: "relay",
            wakeSource: "mailbox",
            ...(primaryTaskId ? { threadTaskId: primaryTaskId } : {}),
            sourceMeta: {
              fromBotId: latest.fromBotId,
              fromBotName: latest.fromBotName,
              subject: latest.subject,
              count: unread.length,
            },
            mailHopCount: maxHop,
            trackedTaskIds,
            onTurnSettled: (summary) => {
              settled = summary;
            },
            ...(guidedFromMails.length > 0 ? { scopedDirsOverride: guidedFromMails } : {}),
          });
        } catch (err) {
          this.logErr(`Bot ${botId} 异步邮箱自动唤醒执行失败: ${String(err)}`, { botId });
          if (!settled) {
            settled = {
              outcome: "error",
              finalText: "",
              errorMessage: err instanceof Error ? err.message : String(err),
              durationMs: 0,
              toolCount: 0,
              sentMailRecipients: new Set(),
              sentMailTaskIds: new Set(),
              delegatedParentTaskIds: new Set(),
            };
          }
        }

        if (settled) {
          this.handleMailboxTurnClosedLoop(botId, unread, trackedTaskIds, settled);
        }
      } catch (err) {
        this.logErr(`Bot ${botId} 异步邮箱自动唤醒执行失败: ${String(err)}`, { botId });
      } finally {
        if (!pendingCleared) {
          this.pendingMailboxWakes.delete(botId);
        }
        // Only schedule follow-up wakeup for non-passive unread mails (passive mails piggyback on normal turns)
        if (!this.shuttingDown && !this.isHubLockedFn() && this.store.countUnreadWakeupMailbox(botId) > 0) {
          const bot = this.store.getBot(botId);
          const edgeOffline =
            bot?.executionHost?.kind === "edge" &&
            !this.edgeNodes.getNodeView(bot.executionHost.nodeId)?.online;
          if (bot?.enabled && !edgeOffline) {
            this.scheduleMailboxWakeup(botId);
          }
        }
      }
    })();

    this.mailboxWakePromises.add(task);
    void task.finally(() => {
      this.mailboxWakePromises.delete(task);
    });
  }

  async waitForIdleMailboxWakes(timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.mailboxWakePromises.size > 0 && Date.now() < deadline) {
      await Promise.allSettled([...this.mailboxWakePromises]);
    }
  }

  private cancelPendingTaskRetriesForBot(botId: string): void {
    for (const [taskId, timer] of [...this.pendingTaskRetryTimers.entries()]) {
      const task = this.store.getSwarmTask(taskId);
      if (!task || task.assigneeBotId === botId) {
        clearTimeout(timer);
        this.pendingTaskRetryTimers.delete(taskId);
      }
    }
  }

  private cancelPendingTaskRetriesForWorkspace(workspaceId: string): void {
    for (const [taskId, timer] of [...this.pendingTaskRetryTimers.entries()]) {
      const task = this.store.getSwarmTask(taskId);
      if (!task || task.workspaceId === workspaceId) {
        clearTimeout(timer);
        this.pendingTaskRetryTimers.delete(taskId);
      }
    }
  }

  private clearAllPendingTaskRetries(): void {
    for (const timer of this.pendingTaskRetryTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingTaskRetryTimers.clear();
  }

  private hasActiveChildTasks(task: SwarmTaskRecord): boolean {
    return this.store
      .listSwarmTasks({ workspaceId: task.workspaceId })
      .some(
        (t) =>
          t.parentTaskId === task.id &&
          (t.status === "pending" || t.status === "in_progress"),
      );
  }

  private handleMailboxTurnClosedLoop(
    botId: string,
    unread: Array<{
      fromBotId: string;
      fromBotName: string;
      kind: MailboxMessageKind;
      subject: string;
      taskId?: string;
    }>,
    trackedTaskIds: string[],
    outcome: TurnSettlementSummary,
  ): void {
    if (outcome.outcome === "shutdown" || this.shuttingDown || this.isHubLockedFn()) {
      return;
    }

    let turnFailure: { reason: TaskInterruptionReason; retryable: boolean; detail: string } | null = null;
    if (outcome.outcome === "error") {
      const msg = outcome.errorMessage || "未知适配器异常";
      turnFailure = {
        reason: "adapter_error",
        retryable: isRetryableAdapterError(msg),
        detail: msg,
      };
    } else {
      const check = classifyUpstreamErrorText(outcome.finalText);
      if (check.isError) {
        turnFailure = {
          reason: "upstream_error_text",
          retryable: check.retryable,
          detail: check.summary,
        };
      }
    }

    const alertedSenders = new Set<string>();

    // 1. Closed-loop audit on every tracked delegated SwarmTask in this turn
    for (const taskId of trackedTaskIds) {
      const task = this.store.getSwarmTask(taskId);
      if (!task || task.assigneeBotId !== botId) continue;
      if (task.status !== "pending" && task.status !== "in_progress") continue;

      if (turnFailure) {
        if (
          turnFailure.retryable &&
          this.tryScheduleTaskAutoRetry(task, turnFailure.reason, turnFailure.detail)
        ) {
          continue;
        }
        const escalated = this.escalateTaskInterruption(task, turnFailure.reason, turnFailure.detail, {
          durationMs: outcome.durationMs,
          toolCount: outcome.toolCount,
        });
        if (escalated && task.creatorBotId !== "human") {
          alertedSenders.add(task.creatorBotId);
        }
        continue;
      }

      // Clean turn: guard against legitimate non-terminal pauses (replied to creator, delegated to child, etc.)
      if (outcome.sentMailRecipients.has(task.creatorBotId)) continue;
      if (outcome.delegatedParentTaskIds.has(task.id) || this.hasActiveChildTasks(task)) continue;
      if (outcome.sentMailTaskIds.has(task.id)) continue;
      if (this.pendingMailboxWakes.has(botId) || this.store.countUnreadWakeupMailbox(botId) > 0) continue;

      const escalated = this.escalateTaskInterruption(
        task,
        "silent_exit",
        outcome.finalText || "(空回复)",
        {
          durationMs: outcome.durationMs,
          toolCount: outcome.toolCount,
        },
      );
      if (escalated && task.creatorBotId !== "human") {
        alertedSenders.add(task.creatorBotId);
      }
    }

    // 2. For taskless assign/ask mails that hit a hard/upstream error, notify sender once
    if (turnFailure) {
      const worker = this.store.getBot(botId);
      const workerName = worker?.name ?? botId;
      for (const mail of unread) {
        if (mail.taskId?.trim()) continue;
        if (mail.kind !== "assign" && mail.kind !== "ask") continue;
        if (mail.fromBotId === "human" || mail.fromBotId === "system:watchdog" || mail.fromBotId === botId) continue;
        if (alertedSenders.has(mail.fromBotId)) continue;
        const senderBot = this.store.getBot(mail.fromBotId);
        if (!senderBot || !senderBot.enabled) continue;
        alertedSenders.add(mail.fromBotId);
        try {
          this.sendMailboxMessage({
            fromBotId: "system:watchdog",
            to: senderBot.id,
            kind: "notice",
            subject: `[协作中断告警] ${workerName} 处理「${mail.subject.slice(0, 40)}」异常中断`,
            body: [
              `「${workerName}」（${botId}）处理你发送的信件「${mail.subject}」时发生异常中断：`,
              `- 归因: ${describeInterruptionReason(turnFailure.reason)} (${turnFailure.reason})`,
              `- 已运行耗时: ${Math.round(outcome.durationMs / 1000)}s · 工具数: ${outcome.toolCount}`,
              `- 错误摘要: ${turnFailure.detail.slice(0, 320)}`,
            ].join("\n"),
          });
        } catch (err) {
          this.logErr(`看门狗通知无单发件方失败: ${String(err)}`, { module: "watchdog", botId });
        }
      }
    }
  }

  private emitTableLinkedTaskUpdated(
    workspaceId: string,
    tableRef?: TableRowRef | null,
  ): void {
    if (!tableRef?.tableId || !tableRef?.rowId) return;
    this.emitGlobalEvent({
      type: "table_updated",
      ts: this.nowFn().toISOString(),
      workspaceId,
      tableId: tableRef.tableId,
      rowId: tableRef.rowId,
      reason: "row_updated",
    });
  }

  private tryScheduleTaskAutoRetry(
    task: SwarmTaskRecord,
    reason: TaskInterruptionReason,
    detail: string,
  ): boolean {
    if (this.shuttingDown || this.isHubLockedFn()) return false;
    const currentRetries = task.autoRetryCount ?? 0;
    if (currentRetries >= this.taskWatchdogConfig.maxAutoRetries) return false;
    if (this.pendingTaskRetryTimers.has(task.id)) return true;

    const assignee = this.store.getBot(task.assigneeBotId);
    if (!assignee || !assignee.enabled) return false;

    const nextAttempt = currentRetries + 1;
    const retryUpdated = this.store.updateSwarmTask(
      task.id,
      {
        autoRetryCount: nextAttempt,
        lastFailureReason: reason,
        lastFailureMessage: detail,
      },
      task.workspaceId,
    );
    this.emitTableLinkedTaskUpdated(retryUpdated.workspaceId, retryUpdated.tableRef);

    this.logInfo(
      `任务 ${task.id} 命中可重试瞬断 (${reason})，将在 ${this.taskWatchdogConfig.retryDelayMs}ms 后自动续跑 (${nextAttempt}/${this.taskWatchdogConfig.maxAutoRetries})`,
      { module: "watchdog", workspaceId: task.workspaceId, botId: task.assigneeBotId, taskId: task.id },
    );

    const timer = setTimeout(() => {
      this.pendingTaskRetryTimers.delete(task.id);
      if (this.shuttingDown || this.isHubLockedFn()) return;

      const latestTask = this.store.getSwarmTask(task.id);
      if (!latestTask || (latestTask.status !== "pending" && latestTask.status !== "in_progress")) return;
      const latestAssignee = this.store.getBot(latestTask.assigneeBotId);
      if (!latestAssignee || !latestAssignee.enabled) return;
      if ((this.slots.get(latestAssignee.id)?.activeTurns ?? 0) > 0) return;

      try {
        const retryPrompt = buildTaskAutoRetryPrompt({
          task: latestTask,
          reason,
          detail,
          attempt: nextAttempt,
          maxRetries: this.taskWatchdogConfig.maxAutoRetries,
        });
        this.sendMailboxMessage({
          fromBotId: "system:watchdog",
          to: latestAssignee.id,
          kind: "assign",
          subject: `[自动续跑 ${nextAttempt}/${this.taskWatchdogConfig.maxAutoRetries}] ${latestTask.title}`,
          body: retryPrompt,
          taskId: latestTask.id,
          guidedDirs: latestTask.guidedDirs,
        });
      } catch (err) {
        this.logErr(`任务 ${latestTask.id} 自动续跑投递失败，转为立即告警: ${String(err)}`, {
          module: "watchdog",
          workspaceId: latestTask.workspaceId,
          taskId: latestTask.id,
        });
        this.escalateTaskInterruption(latestTask, reason, detail);
      }
    }, this.taskWatchdogConfig.retryDelayMs);

    if (typeof timer.unref === "function") timer.unref();
    this.pendingTaskRetryTimers.set(task.id, timer);
    return true;
  }

  private escalateTaskInterruption(
    task: SwarmTaskRecord,
    reason: TaskInterruptionReason,
    detail: string,
    stats?: { durationMs?: number; toolCount?: number },
  ): boolean {
    if (this.shuttingDown || this.isHubLockedFn()) return false;

    const nowMs = this.nowFn().getTime();
    if (shouldSuppressWatchdogAlert(task, reason, nowMs, this.taskWatchdogConfig.alertCooldownMs)) {
      return false;
    }

    const nowIso = new Date(nowMs).toISOString();
    const updatedTask = this.store.updateSwarmTask(
      task.id,
      {
        lastFailureReason: reason,
        lastFailureMessage: detail,
        lastAlertedAt: nowIso,
        lastAlertReason: reason,
      },
      task.workspaceId,
    );
    this.emitTableLinkedTaskUpdated(updatedTask.workspaceId, updatedTask.tableRef);

    const autoRetryCount = updatedTask.autoRetryCount ?? 0;
    const alertBody = buildTaskInterruptionAlertBody({
      task: updatedTask,
      reason,
      detail,
      durationMs: stats?.durationMs,
      toolCount: stats?.toolCount,
      autoRetryCount,
      maxAutoRetries: this.taskWatchdogConfig.maxAutoRetries,
    });
    const subject = `[任务中断告警] ${updatedTask.assigneeBotName} · ${updatedTask.title}`.slice(0, 120);

    let creatorNotifiedAndWoken = false;
    let creatorBot: BotRecord | null = null;
    if (updatedTask.creatorBotId !== "human" && updatedTask.creatorBotId !== updatedTask.assigneeBotId) {
      creatorBot = this.store.getBot(updatedTask.creatorBotId);
      if (creatorBot && creatorBot.enabled) {
        try {
          const mailRes = this.sendMailboxMessage({
            fromBotId: "system:watchdog",
            to: creatorBot.id,
            kind: "notice",
            subject,
            body: alertBody,
            taskId: updatedTask.id,
          });
          creatorNotifiedAndWoken = mailRes.autoWakeScheduled;
        } catch (err) {
          this.logErr(`看门狗唤醒派单方 ${creatorBot.id} 失败: ${String(err)}`, {
            module: "watchdog",
            workspaceId: updatedTask.workspaceId,
            taskId: updatedTask.id,
          });
        }
      }
    }

    // L0 Action Queue fallback: whenever human dispatched, creator unavailable/not woken, or retry already exhausted
    const needsHumanFallback =
      updatedTask.creatorBotId === "human" ||
      !creatorNotifiedAndWoken ||
      autoRetryCount >= this.taskWatchdogConfig.maxAutoRetries;

    if (needsHumanFallback) {
      const workspaceLeader = this.store
        .listBots(updatedTask.workspaceId)
        .find((b) => b.enabled && b.tier === "leader");
      const replyTarget =
        (creatorBot && creatorBot.enabled ? creatorBot : null) ??
        workspaceLeader ??
        null;
      try {
        this.actions.pushAction({
          workspaceId: updatedTask.workspaceId,
          category: "decision",
          fromBotId: replyTarget ? replyTarget.id : "human",
          fromBotName: replyTarget ? `${replyTarget.name} · 系统看门狗` : "系统看门狗",
          fromTier: replyTarget ? replyTarget.tier : "human",
          subject,
          body: alertBody,
          taskId: updatedTask.id,
          ...(updatedTask.tableRef ? { tableRef: updatedTask.tableRef } : {}),
          quickReplies: ["续派原人", "改派其他员工", "暂缓处理"],
        });
      } catch (err) {
        this.logErr(`看门狗写入待我处理告警失败: ${String(err)}`, {
          module: "watchdog",
          workspaceId: updatedTask.workspaceId,
          taskId: updatedTask.id,
        });
      }
    }

    this.logInfo(`已触发任务中断告警 (${reason})`, {
      module: "watchdog",
      workspaceId: updatedTask.workspaceId,
      taskId: updatedTask.id,
      assigneeBotId: updatedTask.assigneeBotId,
      creatorNotifiedAndWoken,
      needsHumanFallback,
    });
    return true;
  }

  /**
   * Returns true if `botId` has at least one unread non-passive mailbox message
   * that is still within the anti-ping-pong hop budget (i.e. eligible to auto-wake).
   */
  private hasEligibleUnreadWakeupMail(botId: string): boolean {
    if (!this.store.getBot(botId)) return false;
    const unreadWakeups = this.store.listMailboxMessages(botId, {
      status: "unread",
      deliveryMode: "wakeup",
      limit: 200,
    });
    if (unreadWakeups.length === 0) return false;
    for (const msg of unreadWakeups) {
      if ((msg.hopCount || 1) > this.maxAutoWakeHops) continue;
      if (msg.taskId?.trim()) {
        const task = this.store.getSwarmTask(msg.taskId.trim());
        if (task && (task.wakeHopsUsed ?? 0) > this.maxAutoWakeHops * 2) continue;
      }
      return true;
    }
    return false;
  }

  /**
   * Periodic maintenance sweep (invoked by `timers.onTickMaintenance`) catching:
   *   0. Stranded eligible unread wakeup mails left while a Bot was paused or Hub was locked
   *   1. Long-running stalled active turns (zero streaming/tool activity >= stallThresholdMs)
   *   2. Orphaned idle tasks (including hop-budget-blocked unread mails that can no longer auto-wake)
   */
  runTaskWatchdogSweep(): number {
    if (this.shuttingDown || this.isHubLockedFn()) return 0;

    // 0. Compensate stranded eligible unread wakeup mails for enabled idle bots
    for (const bot of this.store.listBots()) {
      if (!bot.enabled) continue;
      const slot = this.slots.get(bot.id);
      if (slot && this.isSlotBusy(slot)) continue;
      if (this.pendingMailboxWakes.has(bot.id)) continue;
      if ((this.mailboxWaiters.get(bot.id)?.size ?? 0) > 0) continue;
      if (this.hasEligibleUnreadWakeupMail(bot.id)) {
        this.logInfo("检测到 Bot 存在未超跳数预算的滞留未读唤醒邮件，已自动补偿触发唤醒", {
          module: "watchdog",
          botId: bot.id,
        });
        this.scheduleMailboxWakeup(bot.id);
      }
    }

    const nowMs = this.nowFn().getTime();
    const openTasks = this.store
      .listSwarmTasks()
      .filter((t) => t.status === "pending" || t.status === "in_progress");

    let alertsEmitted = 0;
    for (const task of openTasks) {
      if (this.pendingTaskRetryTimers.has(task.id)) continue;

      const slot = this.slots.get(task.assigneeBotId);
      const activeTurn = slot?.activeTurn;

      // Case A: Assignee is actively running this task, check for prolonged silence/stall
      if (slot && slot.activeTurns > 0 && activeTurn?.trackedTaskIds.has(task.id)) {
        const silentMs = nowMs - activeTurn.lastActivityAt;
        if (silentMs >= this.taskWatchdogConfig.stallThresholdMs) {
          const alerted = this.escalateTaskInterruption(
            task,
            "turn_stalled",
            `已连续 ${Math.round(silentMs / 60_000)} 分钟无流式输出或工具调用进展`,
            {
              durationMs: nowMs - activeTurn.startedAt,
              toolCount: activeTurn.tools.length + activeTurn.pendingTools.size,
            },
          );
          if (alerted) alertsEmitted++;
        }
        continue;
      }

      // Case B: Assignee is idle (activeTurns === 0)
      if (slot && slot.activeTurns > 0) continue;
      if (this.pendingMailboxWakes.has(task.assigneeBotId)) continue;
      // Only suppress escalation if an unread wakeup mail is still eligible to auto-wake;
      // unread mails that exceeded hop budget will never auto-wake and must NOT mask stalled tasks.
      if (this.hasEligibleUnreadWakeupMail(task.assigneeBotId)) continue;
      if (this.hasActiveChildTasks(task)) continue;

      const assignee = this.store.getBot(task.assigneeBotId);
      if (!assignee || !assignee.enabled) {
        const alerted = this.escalateTaskInterruption(
          task,
          "bot_paused",
          assignee ? `执行人「${assignee.name}」当前处于暂停状态` : `执行人 Bot (${task.assigneeBotId}) 已被删除`,
        );
        if (alerted) alertsEmitted++;
        continue;
      }

      const updatedMs = Date.parse(task.updatedAt);
      if (!Number.isNaN(updatedMs) && nowMs - updatedMs >= this.taskWatchdogConfig.orphanGraceMs) {
        const hasHopBlockedUnread = this.store.countUnreadWakeupMailbox(task.assigneeBotId) > 0;
        const detail = hasHopBlockedUnread
          ? `任务已保持 ${task.status} 超过 ${Math.round((nowMs - updatedMs) / 60_000)} 分钟且执行人处于空闲（且存在因超出防乒乓跳数预算而暂停自动唤醒的未读邮件）`
          : `任务已保持 ${task.status} 超过 ${Math.round((nowMs - updatedMs) / 60_000)} 分钟且执行人处于空闲（可能因 Hub 重启或会话中断遗留）`;
        const alerted = this.escalateTaskInterruption(task, "orphaned_idle", detail);
        if (alerted) alertsEmitted++;
      }
    }

    return alertsEmitted;
  }

  createTeamTask(
    callerBotId: string,
    input: CreateTeamTaskInput,
  ): { task: SwarmTaskRecord; mailResult?: SendMailboxResult } {
    if (this.isHubLockedFn()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止派发蜂群任务");
    }

    let creatorName = "管理员";
    let callerWorkspaceId = input.workspaceId?.trim() || undefined;
    let callerBot: BotRecord | null = null;
    if (callerBotId !== "human") {
      callerBot = this.store.getBot(callerBotId);
      if (!callerBot) throw AppError.notFound("BOT_NOT_FOUND", `发起方 Bot 不存在: ${callerBotId}`);
      if (callerBot.tier === "worker") {
        throw AppError.forbidden(
          "专职员工（worker）不能向下创建派单任务，请通过 send_message 向直属负责人请求协调",
        );
      }
      callerWorkspaceId = callerBot.workspaceId;
      creatorName = callerBot.name;
    }

    const assignee = callerWorkspaceId
      ? this.resolveBotInWorkspaceOrThrow(input.assignee, callerWorkspaceId, "任务接收方 Bot")
      : this.store.findBotByIdOrName(input.assignee);
    if (!assignee) {
      throw AppError.notFound("BOT_NOT_FOUND", `未找到任务接收方 Bot: ${input.assignee}`);
    }
    if (callerBot && callerBot.tier === "lead" && assignee.id !== callerBot.id && assignee.reportsTo !== callerBot.id) {
      throw AppError.forbidden(
        `负责人「${callerBot.name}」仅可向本组直属员工派单（目标「${assignee.name}」不在你的汇报线下，请发信联系对方负责人或上报领导人）`,
      );
    }
    if (
      callerBot &&
      callerBot.tier === "leader" &&
      !isBotInLeaderScopeOrUnassigned(this.store, callerBot.workspaceId, callerBot.id, assignee.id)
    ) {
      throw AppError.forbidden(
        `目标「${assignee.name}」归属其他 L1 部门，请通过 send_message 或 # 项目大群 联系对方 L1 协作`,
      );
    }

    let validatedTableRef: TableRowRef | undefined;
    if (input.tableRef) {
      const { row } = this.tables.getRow(
        assignee.workspaceId,
        input.tableRef.tableId,
        input.tableRef.rowId,
      );
      validatedTableRef = {
        tableId: row.tableId,
        rowId: row.id,
        code: row.code,
      };
    }

    const blockedBy = [...new Set((input.blockedBy ?? []).map((id) => id.trim()).filter(Boolean))];
    const hasIncompleteDeps =
      blockedBy.length > 0 &&
      blockedBy.some((depId) => {
        const dep = this.store.getSwarmTask(depId, assignee.workspaceId);
        return !dep || dep.status !== "completed";
      });

    const guidedDirs = (input.guidedDirs ?? []).map((d) => d.trim()).filter(Boolean);
    const task = this.store.createSwarmTask({
      workspaceId: assignee.workspaceId,
      title: input.title,
      description: input.description,
      acceptance: input.acceptance,
      ...(validatedTableRef ? { tableRef: validatedTableRef } : {}),
      creatorBotId: callerBotId,
      creatorBotName: creatorName,
      assigneeBotId: assignee.id,
      assigneeBotName: assignee.name,
      parentTaskId: input.parentTaskId,
      ...(blockedBy.length > 0 ? { blockedBy } : {}),
      initialStatus: hasIncompleteDeps ? "blocked" : "pending",
      guidedDirs,
    });
    this.emitTableLinkedTaskUpdated(task.workspaceId, task.tableRef);

    if (callerBotId !== "human" && input.parentTaskId?.trim()) {
      this.slots.get(callerBotId)?.activeTurn?.delegatedParentTaskIds.add(input.parentTaskId.trim());
    }

    let mailResult: SendMailboxResult | undefined;
    if (!hasIncompleteDeps && input.notifyAssignee !== false && assignee.id !== callerBotId) {
      const bodyLines = [
        `任务单 ID: ${task.id}`,
        `任务标题: ${task.title}`,
        ...(task.description ? [`任务说明:\n${task.description}`] : []),
        ...(task.acceptance ? [`验收标准:\n${task.acceptance}`] : []),
      ];
      mailResult = this.sendMailboxMessage({
        fromBotId: callerBotId,
        to: assignee.id,
        kind: "assign",
        subject: `[任务派单 ${task.id}] ${task.title}`,
        body: bodyLines.join("\n\n"),
        taskId: task.id,
        guidedDirs,
      });
    }

    return { task, ...(mailResult ? { mailResult } : {}) };
  }

  async createTeamTaskAsync(
    callerBotId: string,
    input: CreateTeamTaskInput,
  ): Promise<{ task: SwarmTaskRecord; mailResult?: SendMailboxResult }> {
    if (input.isolation !== "worktree") {
      return this.createTeamTask(callerBotId, input);
    }

    if (this.isHubLockedFn()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止派发蜂群任务");
    }

    let creatorName = "管理员";
    let callerWorkspaceId = input.workspaceId?.trim() || undefined;
    let callerBot: BotRecord | null = null;
    if (callerBotId !== "human") {
      callerBot = this.store.getBot(callerBotId);
      if (!callerBot) throw AppError.notFound("BOT_NOT_FOUND", `发起方 Bot 不存在: ${callerBotId}`);
      if (callerBot.tier === "worker") {
        throw AppError.forbidden(
          "专职员工（worker）不能向下创建派单任务，请通过 send_message 向直属负责人请求协调",
        );
      }
      callerWorkspaceId = callerBot.workspaceId;
      creatorName = callerBot.name;
    }

    const assignee = callerWorkspaceId
      ? this.resolveBotInWorkspaceOrThrow(input.assignee, callerWorkspaceId, "任务接收方 Bot")
      : this.store.findBotByIdOrName(input.assignee);
    if (!assignee) {
      throw AppError.notFound("BOT_NOT_FOUND", `未找到任务接收方 Bot: ${input.assignee}`);
    }
    if (callerBot && callerBot.tier === "lead" && assignee.id !== callerBot.id && assignee.reportsTo !== callerBot.id) {
      throw AppError.forbidden(
        `负责人「${callerBot.name}」仅可向本组直属员工派单（目标「${assignee.name}」不在你的汇报线下，请发信联系对方负责人或上报领导人）`,
      );
    }
    if (
      callerBot &&
      callerBot.tier === "leader" &&
      !isBotInLeaderScopeOrUnassigned(this.store, callerBot.workspaceId, callerBot.id, assignee.id)
    ) {
      throw AppError.forbidden(
        `目标「${assignee.name}」归属其他 L1 部门，请通过 send_message 或 # 项目大群 联系对方 L1 协作`,
      );
    }

    let validatedTableRef: TableRowRef | undefined;
    if (input.tableRef) {
      const { row } = this.tables.getRow(
        assignee.workspaceId,
        input.tableRef.tableId,
        input.tableRef.rowId,
      );
      validatedTableRef = {
        tableId: row.tableId,
        rowId: row.id,
        code: row.code,
      };
    }

    const blockedBy = [...new Set((input.blockedBy ?? []).map((id) => id.trim()).filter(Boolean))];
    const hasIncompleteDeps =
      blockedBy.length > 0 &&
      blockedBy.some((depId) => {
        const dep = this.store.getSwarmTask(depId, assignee.workspaceId);
        return !dep || dep.status !== "completed";
      });

    const rawGuidedDirs = (input.guidedDirs ?? []).map((d) => d.trim()).filter(Boolean);
    const taskId = `task-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;

    let worktreeRecord: SwarmTaskWorktreeRecord | undefined;
    let effectiveGuidedDirs = rawGuidedDirs;
    let edgeSuggestedBranch: string | undefined;

    if (assignee.executionHost?.kind === "edge") {
      edgeSuggestedBranch = normalizeEdgePushBranch(
        input.branchName?.trim() || taskId,
        assignee.executionHost.remoteBotId,
      );
    } else {
      let localRepoCandidate: string | undefined;
      let repoName: string | undefined;
      let defaultBaseBranch = input.baseBranch?.trim() || undefined;

      try {
        const source = await this.resolveWorkspaceGitSource(assignee.workspaceId, {
          branch: defaultBaseBranch,
        });
        if (source.mode === "internal") {
          repoName = source.repoName;
          if (source.localDir) {
            localRepoCandidate = source.localDir;
          }
          if (!defaultBaseBranch && source.defaultBranch) {
            defaultBaseBranch = source.defaultBranch;
          }
        }
      } catch {
        // Fallback to assignee / guidedDirs git top-level below
      }

      if (!localRepoCandidate) {
        const fallbackDirs = [
          ...rawGuidedDirs,
          ...this.store.getSelectedDirs(assignee.id),
          ...(assignee.frameworkConfig.workingDir ? [assignee.frameworkConfig.workingDir] : []),
        ];
        for (const dir of fallbackDirs) {
          const top = await resolveGitTopLevel(dir);
          if (top) {
            localRepoCandidate = top;
            break;
          }
        }
      }

      if (!localRepoCandidate) {
        throw AppError.badRequest(
          "当前项目未定位到有效的本机 Git 仓库目录，无法以 worktree 隔离模式创建任务",
          "VALIDATION_ERROR",
          { field: "isolation" },
        );
      }

      worktreeRecord = await createLocalTaskWorktree({
        hubDir: this.store.hubDir,
        workspaceId: assignee.workspaceId,
        repoRoot: localRepoCandidate,
        repoName,
        taskId,
        assigneeBotId: assignee.id,
        branchName: input.branchName,
        baseBranch: defaultBaseBranch,
      });

      const realRepoRoot = (() => {
        try {
          return fs.realpathSync(path.resolve(worktreeRecord.repoRoot));
        } catch {
          return path.resolve(worktreeRecord.repoRoot);
        }
      })();
      const isInsideSharedRepo = (dir: string): boolean => {
        let resolved: string;
        try {
          resolved = fs.realpathSync(path.resolve(dir));
        } catch {
          resolved = path.resolve(dir);
        }
        return resolved === realRepoRoot || resolved.startsWith(`${realRepoRoot}${path.sep}`);
      };
      const nonSharedDirs = rawGuidedDirs.filter(
        (d) =>
          !isInsideSharedRepo(d) &&
          path.resolve(d) !== path.resolve(worktreeRecord!.worktreePath),
      );
      effectiveGuidedDirs = [worktreeRecord.worktreePath, ...nonSharedDirs];
    }

    let task: SwarmTaskRecord;
    try {
      task = this.store.createSwarmTask({
        id: taskId,
        workspaceId: assignee.workspaceId,
        title: input.title,
        description: input.description,
        acceptance: input.acceptance,
        ...(validatedTableRef ? { tableRef: validatedTableRef } : {}),
        creatorBotId: callerBotId,
        creatorBotName: creatorName,
        assigneeBotId: assignee.id,
        assigneeBotName: assignee.name,
        parentTaskId: input.parentTaskId,
        ...(blockedBy.length > 0 ? { blockedBy } : {}),
        initialStatus: hasIncompleteDeps ? "blocked" : "pending",
        guidedDirs: effectiveGuidedDirs,
        ...(worktreeRecord ? { worktree: worktreeRecord } : {}),
      });
    } catch (err) {
      if (worktreeRecord) {
        await cleanupLocalTaskWorktree({
          hubDir: this.store.hubDir,
          workspaceId: assignee.workspaceId,
          worktree: worktreeRecord,
          force: true,
          deleteLocalBranch: true,
        }).catch(() => {});
      }
      throw err;
    }
    this.emitTableLinkedTaskUpdated(task.workspaceId, task.tableRef);

    if (callerBotId !== "human" && input.parentTaskId?.trim()) {
      this.slots.get(callerBotId)?.activeTurn?.delegatedParentTaskIds.add(input.parentTaskId.trim());
    }

    let mailResult: SendMailboxResult | undefined;
    if (!hasIncompleteDeps && input.notifyAssignee !== false && assignee.id !== callerBotId) {
      const isolationGuidance = worktreeRecord
        ? [
            "【隔离 Worktree 开发规范】",
            `- 专属工作树路径: ${worktreeRecord.worktreePath}（严禁修改共享主仓 ${worktreeRecord.repoRoot}）`,
            `- 隔离分支: ${worktreeRecord.branch}（基线 ${worktreeRecord.baseBranch}@${worktreeRecord.baseCommit.slice(0, 8)}）`,
            `- 完工提审步骤: 在专属工作树完成验证后，调用 push_workspace_branch({ taskId: "${task.id}", commitMessage: "..." }) 推送分支至中心内部裸仓，随后调用 update_task_status({ taskId: "${task.id}", status: "review", resultSummary: "..." }) 并通过 send_message 向派单人汇报分支与验证结论。`,
          ].join("\n")
        : edgeSuggestedBranch
          ? [
              "【边缘分支隔离建议】",
              `- 建议任务分支: ${edgeSuggestedBranch}`,
              `- 同步与提审步骤: 先调用 sync_workspace_repo({ checkoutBranch: "${edgeSuggestedBranch}" }) 切出隔离分支开发，完工后调用 push_workspace_branch({ branch: "${edgeSuggestedBranch}", commitMessage: "..." }) 推送至中心内部裸仓并提审。`,
            ].join("\n")
          : "";

      const bodyLines = [
        `任务单 ID: ${task.id}`,
        `任务标题: ${task.title}`,
        ...(isolationGuidance ? [isolationGuidance] : []),
        ...(task.description ? [`任务说明:\n${task.description}`] : []),
        ...(task.acceptance ? [`验收标准:\n${task.acceptance}`] : []),
      ];
      mailResult = this.sendMailboxMessage({
        fromBotId: callerBotId,
        to: assignee.id,
        kind: "assign",
        subject: `[任务派单 ${task.id}] ${task.title}`,
        body: bodyLines.join("\n\n"),
        taskId: task.id,
        guidedDirs: effectiveGuidedDirs,
      });
    }

    return { task, ...(mailResult ? { mailResult } : {}) };
  }

  async listGitWorktrees(
    workspaceId?: string,
  ): Promise<{ workspaceId: string; worktrees: GitWorktreeView[] }> {
    const targetWsId = workspaceId?.trim() || this.store.defaultWorkspaceId();
    this.store.resolveWorkspaceOrThrow(targetWsId);
    const tasks = this.store.listSwarmTasks({ workspaceId: targetWsId });
    const withWorktree = tasks.filter((t) => Boolean(t.worktree));

    const views = await Promise.all(
      withWorktree.map(async (task): Promise<GitWorktreeView> => {
        const wt = task.worktree!;
        const status = await inspectLocalWorktreeStatus(wt);
        return {
          taskId: task.id,
          title: task.title,
          taskStatus: task.status,
          assigneeBotId: task.assigneeBotId,
          assigneeBotName: task.assigneeBotName,
          repoName: wt.repoName,
          branch: wt.branch,
          baseBranch: wt.baseBranch,
          baseCommit: wt.baseCommit,
          ...(wt.pushedCommit ? { pushedCommit: wt.pushedCommit } : {}),
          ...(wt.mergedCommit ? { mergedCommit: wt.mergedCommit } : {}),
          status: wt.status,
          worktreePath: wt.worktreePath,
          exists: status.exists,
          dirtyCount: status.dirtyCount,
          aheadCount: status.aheadCount,
          createdAt: wt.createdAt,
          ...(wt.pushedAt ? { pushedAt: wt.pushedAt } : {}),
          ...(wt.cleanedAt ? { cleanedAt: wt.cleanedAt } : {}),
        };
      }),
    );

    return { workspaceId: targetWsId, worktrees: views };
  }

  async cleanupTaskWorktree(
    taskId: string,
    opts?: { force?: boolean; deleteLocalBranch?: boolean; acceptedHeadCommit?: string },
  ): Promise<{ cleaned: true; taskId: string; branch: string; deletedLocalBranch: boolean }> {
    const task = this.store.getSwarmTask(taskId);
    if (!task) {
      throw AppError.notFound("TASK_NOT_FOUND", `蜂群任务不存在: ${taskId}`);
    }
    if (!task.worktree) {
      throw AppError.badRequest(`任务 ${task.id} 未关联本机隔离 worktree`, "VALIDATION_ERROR", {
        field: "taskId",
      });
    }

    const res = await cleanupLocalTaskWorktree({
      hubDir: this.store.hubDir,
      workspaceId: task.workspaceId,
      worktree: task.worktree,
      gitRepos: this.gitRepos,
      force: opts?.force,
      deleteLocalBranch: opts?.deleteLocalBranch,
      isBotBusy: () => this.hasActiveTurn(task.assigneeBotId),
      acceptedHeadCommit: opts?.acceptedHeadCommit,
    });

    const cleanedTask = this.store.updateSwarmTask(
      task.id,
      {
        worktree: {
          ...task.worktree,
          status: "cleaned",
          cleanedAt: new Date().toISOString(),
        },
      },
      task.workspaceId,
    );
    this.emitTableLinkedTaskUpdated(cleanedTask.workspaceId, cleanedTask.tableRef);

    return {
      cleaned: true,
      taskId: task.id,
      branch: task.worktree.branch,
      deletedLocalBranch: res.deletedLocalBranch,
    };
  }

  private reconcileCompletedMissingWorktrees(
    workspaceId: string,
    onlyTaskId?: string,
  ): SwarmTaskRecord | null {
    const tasks = onlyTaskId
      ? [this.store.getSwarmTask(onlyTaskId, workspaceId)].filter(
          (t): t is SwarmTaskRecord => Boolean(t),
        )
      : this.store.listSwarmTasks({ workspaceId });
    let lastUpdated: SwarmTaskRecord | null = null;
    for (const task of tasks) {
      if (task.status !== "completed" || task.worktree?.status !== "active") continue;
      if (fs.existsSync(task.worktree.worktreePath)) continue;
      lastUpdated = this.store.updateSwarmTask(
        task.id,
        {
          worktree: {
            ...task.worktree,
            status: "cleaned",
            cleanedAt: this.nowFn().toISOString(),
          },
        },
        task.workspaceId,
      );
      this.emitTableLinkedTaskUpdated(lastUpdated.workspaceId, lastUpdated.tableRef);
      this.logInfo(`任务已完工且隔离工作树目录已移除，已自动对账标为 cleaned`, {
        module: "git-worktree",
        taskId: task.id,
        branch: task.worktree.branch,
      });
    }
    return lastUpdated;
  }

  async reconcileWorktreesAfterMerge(input: {
    workspaceId: string;
    repoName: string;
    sourceBranch: string;
    sourceCommit: string;
    mergedCommit: string;
  }): Promise<{
    cleanedWorktreeTaskIds: string[];
    worktreeCleanupWarnings: InternalGitWorktreeCleanupWarning[];
  }> {
    const cleanedWorktreeTaskIds: string[] = [];
    const worktreeCleanupWarnings: InternalGitWorktreeCleanupWarning[] = [];

    const tasks = this.store.listSwarmTasks({ workspaceId: input.workspaceId });
    const matching = tasks.filter(
      (t) =>
        t.worktree?.status === "active" &&
        t.worktree.branch === input.sourceBranch &&
        (!t.worktree.repoName || t.worktree.repoName === input.repoName),
    );

    for (const task of matching) {
      const wt = task.worktree!;
      const mergedTask = this.store.updateSwarmTask(
        task.id,
        {
          worktree: {
            ...wt,
            status: "merged",
            mergedCommit: input.mergedCommit,
          },
        },
        task.workspaceId,
      );
      this.emitTableLinkedTaskUpdated(mergedTask.workspaceId, mergedTask.tableRef);

      try {
        await this.cleanupTaskWorktree(task.id, {
          force: false,
          deleteLocalBranch: true,
          acceptedHeadCommit: input.sourceCommit,
        });
        cleanedWorktreeTaskIds.push(task.id);
      } catch (err) {
        worktreeCleanupWarnings.push({
          taskId: task.id,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return { cleanedWorktreeTaskIds, worktreeCleanupWarnings };
  }

  async pushLocalWorktreeBranchForBot(
    botId: string,
    opts?: { taskId?: string; commitMessage?: string },
  ): Promise<PushLocalTaskWorktreeResult> {
    const self = this.store.getBot(botId);
    if (!self) {
      throw AppError.notFound("BOT_NOT_FOUND", `员工 Bot 不存在: ${botId}`);
    }

    let task: SwarmTaskRecord | null = null;
    if (opts?.taskId?.trim()) {
      task = this.store.getSwarmTask(opts.taskId.trim(), self.workspaceId);
      if (!task) {
        throw AppError.notFound("TASK_NOT_FOUND", `任务不存在: ${opts.taskId.trim()}`);
      }
      if (task.assigneeBotId !== botId) {
        throw AppError.forbidden(
          `越权操作：任务 ${task.id} 归属于「${task.assigneeBotName}」，仅执行人本人可推送该隔离 worktree`,
        );
      }
      if (!task.worktree || task.worktree.status !== "active") {
        throw AppError.badRequest(
          `任务 ${task.id} 当前不存在活跃的本机隔离 worktree（状态: ${task.worktree?.status ?? "无"}）`,
          "VALIDATION_ERROR",
          { field: "taskId" },
        );
      }
    } else {
      const candidates = this.store
        .listSwarmTasks({ workspaceId: self.workspaceId, assigneeBotId: botId })
        .filter((t) => t.worktree?.status === "active");
      if (candidates.length === 0) {
        throw AppError.forbidden(
          "当前本机员工没有活跃的隔离 worktree 任务，无法调用 push_workspace_branch",
        );
      }
      if (candidates.length > 1) {
        const listText = candidates
          .map((c) => `${c.id} (${c.worktree?.branch ?? "unknown"})`)
          .join("、");
        throw AppError.badRequest(
          `当前员工同时拥有 ${candidates.length} 个活跃隔离 worktree 任务，请显式传入 taskId：${listText}`,
          "VALIDATION_ERROR",
          { field: "taskId", candidateTaskIds: candidates.map((c) => c.id) },
        );
      }
      task = candidates[0]!;
    }

    const result = await pushLocalTaskWorktree({
      hubDir: this.store.hubDir,
      workspaceId: task.workspaceId,
      taskId: task.id,
      taskTitle: task.title,
      worktree: task.worktree!,
      gitRepos: this.gitRepos,
      commitMessage: opts?.commitMessage,
    });

    if (result.pushed && result.commitHash) {
      const pushedTask = this.store.updateSwarmTask(
        task.id,
        {
          worktree: {
            ...task.worktree!,
            pushedCommit: result.commitHash,
            pushedAt: new Date().toISOString(),
          },
        },
        task.workspaceId,
      );
      this.emitTableLinkedTaskUpdated(pushedTask.workspaceId, pushedTask.tableRef);
    }

    return result;
  }

  updateTeamTask(
    taskId: string,
    patch: {
      status?: SwarmTaskStatus;
      resultSummary?: string;
      acceptance?: string;
      blockedBy?: string[];
      guidedDirs?: string[];
    },
    workspaceId?: string,
    callerBotId?: string,
  ): SwarmTaskRecord {
    const cleanCallerId = callerBotId?.trim();
    const explicitWorkspaceId = workspaceId?.trim() || undefined;
    let effectiveWorkspaceId = explicitWorkspaceId;

    if (cleanCallerId && cleanCallerId !== "human") {
      const caller = this.store.getBot(cleanCallerId);
      if (!caller) {
        throw AppError.notFound("BOT_NOT_FOUND", `发起方 Bot 不存在: ${cleanCallerId}`);
      }
      if (explicitWorkspaceId && explicitWorkspaceId !== caller.workspaceId) {
        throw AppError.forbidden("无权跨项目修改其他工作区的任务状态");
      }
      effectiveWorkspaceId = caller.workspaceId;
      const existingTask = this.store.getSwarmTask(taskId);
      if (existingTask) {
        if (existingTask.workspaceId !== caller.workspaceId) {
          throw AppError.forbidden("无权跨项目修改其他工作区的任务状态");
        }
        const isDirectParticipant =
          existingTask.assigneeBotId === caller.id || existingTask.creatorBotId === caller.id;
        let allowed = isDirectParticipant;
        if (!allowed && caller.tier === "leader") {
          const assigneeInScope = isBotInLeaderScopeOrUnassigned(
            this.store,
            existingTask.workspaceId,
            caller.id,
            existingTask.assigneeBotId,
          );
          const creatorIsBot =
            existingTask.creatorBotId !== "human" &&
            existingTask.creatorBotId !== "system" &&
            Boolean(this.store.getBot(existingTask.creatorBotId));
          const creatorInScope =
            creatorIsBot &&
            isBotInLeaderScopeOrUnassigned(
              this.store,
              existingTask.workspaceId,
              caller.id,
              existingTask.creatorBotId,
            );
          allowed = assigneeInScope || creatorInScope;
        } else if (!allowed && caller.tier === "lead") {
          const assigneeBot = this.store.getBot(existingTask.assigneeBotId);
          allowed = Boolean(assigneeBot && assigneeBot.reportsTo === caller.id);
        }
        if (!allowed) {
          throw AppError.forbidden("无权修改其他部门的任务状态");
        }
      }
    }

    let updated = this.store.updateSwarmTask(taskId, patch, effectiveWorkspaceId);

    // Self-heal stale active worktree metadata when a completed task's directory was already removed via CLI.
    let emittedByReconcile = false;
    if (updated.status === "completed" && updated.worktree?.status === "active") {
      const reconciled = this.reconcileCompletedMissingWorktrees(updated.workspaceId, updated.id);
      if (reconciled) {
        updated = reconciled;
        emittedByReconcile = true;
      }
    }
    if (!emittedByReconcile) {
      this.emitTableLinkedTaskUpdated(updated.workspaceId, updated.tableRef);
    }

    // P1 DAG auto-unlock: when a task becomes completed, scan blocked downstream tasks in the same workspace.
    if (updated.status === "completed") {
      const wsTasks = this.store.listSwarmTasks({ workspaceId: updated.workspaceId });
      const statusById = new Map(wsTasks.map((t) => [t.id, t.status]));
      for (const candidate of wsTasks) {
        if (candidate.status !== "blocked") continue;
        if (!candidate.blockedBy || candidate.blockedBy.length === 0) continue;
        if (!candidate.blockedBy.includes(updated.id)) continue;

        const allDepsCompleted = candidate.blockedBy.every((depId) => statusById.get(depId) === "completed");
        if (!allDepsCompleted) continue;

        const unlocked = this.store.updateSwarmTask(
          candidate.id,
          { status: "pending" },
          updated.workspaceId,
        );
        statusById.set(unlocked.id, "pending");
        this.emitTableLinkedTaskUpdated(unlocked.workspaceId, unlocked.tableRef);

        if (!this.shuttingDown && !this.isHubLockedFn()) {
          try {
            const wtNotice = unlocked.worktree
              ? [
                  "【隔离 Worktree 开发规范】",
                  `- 专属工作树路径: ${unlocked.worktree.worktreePath}（严禁修改共享主仓 ${unlocked.worktree.repoRoot}）`,
                  `- 隔离分支: ${unlocked.worktree.branch}（基线 ${unlocked.worktree.baseBranch}@${unlocked.worktree.baseCommit.slice(0, 8)}）`,
                  `- 完工后请调用 push_workspace_branch({ taskId: "${unlocked.id}", commitMessage: "..." }) 推送分支并提审。`,
                ].join("\n")
              : "";
            const bodyLines = [
              `任务单 ID: ${unlocked.id}`,
              `任务标题: ${unlocked.title}`,
              `前置依赖已全部完成（触发解锁任务: ${updated.id}），请开始执行：`,
              ...(wtNotice ? [wtNotice] : []),
              ...(unlocked.description ? [`任务说明:\n${unlocked.description}`] : []),
              ...(unlocked.acceptance ? [`验收标准:\n${unlocked.acceptance}`] : []),
            ];
            this.sendMailboxMessage({
              fromBotId: unlocked.creatorBotId,
              to: unlocked.assigneeBotId,
              kind: "assign",
              subject: `[依赖就绪 · 任务派单 ${unlocked.id}] ${unlocked.title}`,
              body: bodyLines.join("\n\n"),
              taskId: unlocked.id,
              guidedDirs: unlocked.guidedDirs,
            });
          } catch (err) {
            this.logErr(`任务 ${unlocked.id} 解锁后唤醒执行人失败: ${String(err)}`, {
              botId: unlocked.assigneeBotId,
              taskId: unlocked.id,
            });
          }
        }
      }
    }

    return updated;
  }

  // ── Real-time Event Bus (WebSocket broadcast per Bot) ─────────────────────

  subscribeEvents(botId: string, listener: (ev: BotStreamEvent) => void): () => void {
    let set = this.eventListeners.get(botId);
    if (!set) {
      set = new Set();
      this.eventListeners.set(botId, set);
    }
    set.add(listener);
    return () => {
      const current = this.eventListeners.get(botId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.eventListeners.delete(botId);
    };
  }

  private emitBotEventRaw(botId: string, ev: BotStreamEvent): void {
    const set = this.eventListeners.get(botId);
    if (!set || set.size === 0) return;
    for (const listener of [...set]) {
      try {
        listener(ev);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  private emitBotEvent(botId: string, ev: BotStreamEvent): void {
    this.streamCoalescer.emit(botId, ev);
  }

  getStreamSeq(botId: string): number {
    return this.streamCoalescer.getSeq(botId);
  }

  getActiveTurnSnapshot(botId: string): BotActiveTurnSnapshot | null {
    const turn = this.slots.get(botId)?.activeTurn;
    if (!turn) return null;
    const liveTools: BotLiveToolState[] = [
      ...turn.tools.map((t) => ({ ...t })),
      ...[...turn.pendingTools.values()].map((p) => ({
        toolId: p.toolId,
        name: p.name,
        status: "running" as const,
        ...(p.summary ? { summary: p.summary } : {}),
      })),
    ];
    return {
      turnId: turn.botMessageId,
      startedAt: turn.startedAt,
      channel: turn.channel,
      text: turn.streamText,
      ...(turn.reasoningText ? { reasoning: turn.reasoningText } : {}),
      tools: liveTools,
      ...(turn.blocks.length > 0 ? { blocks: turn.blocks.map((b) => ({ ...b })) } : {}),
      ...(turn.internal ? { internal: true } : {}),
      ...(turn.statusLabel ? { statusLabel: turn.statusLabel } : {}),
      ...(turn.stopping ? { stopping: true } : {}),
    };
  }

  // ── Cross-Tier Direct Chat Escalation & Sync Protocol (HUB-9) ─────────────

  resolveEscalationTarget(botId: string): EscalationTargetView | null {
    const bot = this.store.getBot(botId);
    if (!bot || bot.tier === "leader") return null;

    const wsBots = this.store.listBots(bot.workspaceId);
    const byId = new Map(wsBots.map((b) => [b.id, b]));

    let superior: BotRecord | null = null;
    if (bot.reportsTo?.trim()) {
      const direct = byId.get(bot.reportsTo.trim());
      if (direct && direct.enabled && direct.id !== bot.id) {
        superior = direct;
      }
    }
    if (!superior) {
      superior = wsBots.find((b) => b.tier === "leader" && b.enabled && b.id !== bot.id) ?? null;
    }
    if (!superior) return null;

    const chain: EscalationChainNode[] = [];
    const visited = new Set<string>([bot.id]);
    let cur: BotRecord | undefined = superior;
    while (cur && !visited.has(cur.id)) {
      visited.add(cur.id);
      chain.push({ botId: cur.id, name: cur.name, tier: cur.tier });
      if (!cur.reportsTo?.trim()) break;
      const next = byId.get(cur.reportsTo.trim());
      if (!next || !next.enabled) break;
      cur = next;
    }

    return {
      superiorBotId: superior.id,
      superiorBotName: superior.name,
      superiorTier: superior.tier,
      chain,
    };
  }

  buildOrgMcpInstructions(botId: string): string | undefined {
    const target = this.resolveEscalationTarget(botId);
    if (!target) return undefined;
    const bot = this.store.getBot(botId);
    if (!bot) return undefined;
    const chainText = target.chain.map((n) => `${n.name}(${n.tier})`).join(" -> ");
    return (
      `【组织协作与上报契约】你是 ${bot.name}（tier=${bot.tier}${bot.roleTitle ? ` · ${bot.roleTitle}` : ""}），直属上级：${target.superiorBotName}（${target.superiorTier}，汇报链：${chainText}）。` +
      `人类直聊中请自主判断阶段：日常讨论与只读调研直接回复，不频繁打扰上级；一旦方案拍板或涉及改代码、立项与跨模块推进，自觉先调用 send_message(to=${JSON.stringify(target.superiorBotName)}, kind="proposal", deliveryMode="wakeup") 上报上级统筹；特批直接改动完成后，自觉补发 send_message(to=${JSON.stringify(target.superiorBotName)}, kind="report", deliveryMode="passive") 静默同步变更。`
    );
  }

  escalateToSuperior(botId: string, input: EscalateToSuperiorInput): EscalateToSuperiorResult {
    if (this.isHubLockedFn()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止向上级转报提案");
    }
    const bot = this.store.getBot(botId);
    if (!bot) {
      throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    }
    const target = this.resolveEscalationTarget(botId);
    if (!target) {
      throw AppError.badRequest(
        "当前 Bot 无可转报的活跃上级（L1 领导人或项目内无已启用的上级）",
        "VALIDATION_ERROR",
        { field: "botId" },
      );
    }

    const messageId = input.messageId?.trim() || "";
    const summary = input.summary?.trim() || "";
    if (!messageId && !summary) {
      throw AppError.badRequest("messageId 与 summary 至少填写一个", "VALIDATION_ERROR", {
        field: "summary",
      });
    }
    if (summary.length > 4000) {
      throw AppError.badRequest("summary 长度不能超过 4000 字符", "VALIDATION_ERROR", {
        field: "summary",
      });
    }
    if (input.subject !== undefined && input.subject.trim().length > 120) {
      throw AppError.badRequest("subject 长度不能超过 120 字符", "VALIDATION_ERROR", {
        field: "subject",
      });
    }

    let referencedText = "";
    if (messageId) {
      const recent = this.store.listMessages(botId, 200);
      const hit = recent.find((m) => m.id === messageId);
      if (!hit) {
        throw AppError.badRequest(`未在最近 200 条记录中找到指定 messageId: ${messageId}`, "VALIDATION_ERROR", {
          field: "messageId",
        });
      }
      referencedText = (hit.text ?? "").trim();
    }

    const firstLineSource = summary || referencedText || "直聊方案转报";
    const derivedSubject =
      input.subject?.trim() ||
      `[直聊转报 · ${bot.name}] ${firstLineSource.split("\n")[0]!.replace(/\s+/g, " ").trim()}`.slice(0, 120);

    const bodyParts = [
      `来源 Bot: ${bot.name}（${bot.id} · tier=${bot.tier}${bot.roleTitle ? ` · ${bot.roleTitle}` : ""}）`,
      ...(summary ? [`补充说明:\n${summary}`] : []),
      ...(referencedText ? [`引用直聊内容（messageId=${messageId}）:\n${referencedText}`] : []),
    ];
    const body = bodyParts.join("\n\n").slice(0, 4000);

    const deliveryMode: MailboxDeliveryMode = input.deliveryMode ?? "wakeup";
    const mailRes = this.sendMailboxMessage({
      fromBotId: bot.id,
      to: target.superiorBotId,
      kind: "proposal",
      deliveryMode,
      subject: derivedSubject,
      body,
      guidedDirs: this.store.getSelectedDirs(bot.id),
    });

    this.logInfo("已执行直聊确定性转报上级", {
      botId: bot.id,
      superiorBotId: target.superiorBotId,
      deliveryMode,
      waking: mailRes.autoWakeScheduled,
    });

    return {
      mail: mailRes.message,
      delivered: true,
      waking: mailRes.autoWakeScheduled,
      superiorBotId: target.superiorBotId,
      superiorBotName: target.superiorBotName,
      superiorTier: target.superiorTier,
      chain: target.chain,
    };
  }

  // ── Per-Bot Follow-up Message Queue (Orca-style queue & steer) ────────────

  getBotQueueState(botId: string): {
    items: BotQueuedMessageRecord[];
    pausedReason: BotQueuePauseReason | null;
  } {
    const slot = this.slots.get(botId);
    if (!slot) return { items: [], pausedReason: null };
    return {
      items: slot.queuedMessages.map((item) => ({ ...item })),
      pausedReason: slot.queuePausedReason,
    };
  }

  private emitQueueUpdated(botId: string): void {
    const state = this.getBotQueueState(botId);
    this.emitBotEvent(botId, {
      type: "queue_updated",
      botId,
      items: state.items,
      pausedReason: state.pausedReason,
    });
  }

  // ── Bionic Layered Bot Memory & Session Handoff / Compaction (delegated) ──

  getBotMemorySnapshot(...args: Parameters<MemoryHandoffCoordinator["getBotMemorySnapshot"]>) {
    return this.memoryHandoffCoordinator.getBotMemorySnapshot(...args);
  }
  updateBotMemorySoul(...args: Parameters<MemoryHandoffCoordinator["updateBotMemorySoul"]>) {
    return this.memoryHandoffCoordinator.updateBotMemorySoul(...args);
  }
  rememberBotMemoryFact(...args: Parameters<MemoryHandoffCoordinator["rememberBotMemoryFact"]>) {
    return this.memoryHandoffCoordinator.rememberBotMemoryFact(...args);
  }
  updateBotMemoryFact(...args: Parameters<MemoryHandoffCoordinator["updateBotMemoryFact"]>) {
    return this.memoryHandoffCoordinator.updateBotMemoryFact(...args);
  }
  deleteBotMemoryFact(...args: Parameters<MemoryHandoffCoordinator["deleteBotMemoryFact"]>) {
    return this.memoryHandoffCoordinator.deleteBotMemoryFact(...args);
  }
  reviveBotMemoryFact(...args: Parameters<MemoryHandoffCoordinator["reviveBotMemoryFact"]>) {
    return this.memoryHandoffCoordinator.reviveBotMemoryFact(...args);
  }
  appendBotMemoryJournal(...args: Parameters<MemoryHandoffCoordinator["appendBotMemoryJournal"]>) {
    return this.memoryHandoffCoordinator.appendBotMemoryJournal(...args);
  }
  searchBotMemory(...args: Parameters<MemoryHandoffCoordinator["searchBotMemory"]>) {
    return this.memoryHandoffCoordinator.searchBotMemory(...args);
  }
  forgetBotMemoryForBot(...args: Parameters<MemoryHandoffCoordinator["forgetBotMemoryForBot"]>) {
    return this.memoryHandoffCoordinator.forgetBotMemoryForBot(...args);
  }
  undoBotMemoryHistory(...args: Parameters<MemoryHandoffCoordinator["undoBotMemoryHistory"]>) {
    return this.memoryHandoffCoordinator.undoBotMemoryHistory(...args);
  }
  runBotMemorySleep(...args: Parameters<MemoryHandoffCoordinator["runBotMemorySleep"]>) {
    return this.memoryHandoffCoordinator.runBotMemorySleep(...args);
  }
  triggerQuietHoursMemorySleepSweep() {
    return this.memoryHandoffCoordinator.triggerQuietHoursMemorySleepSweep();
  }
  listBotHandoffs(...args: Parameters<MemoryHandoffCoordinator["listBotHandoffs"]>) {
    return this.memoryHandoffCoordinator.listBotHandoffs(...args);
  }
  getBotHandoff(...args: Parameters<MemoryHandoffCoordinator["getBotHandoff"]>) {
    return this.memoryHandoffCoordinator.getBotHandoff(...args);
  }
  resetBotContext(...args: Parameters<MemoryHandoffCoordinator["resetBotContext"]>) {
    return this.memoryHandoffCoordinator.resetBotContext(...args);
  }
  compactBotContext(...args: Parameters<MemoryHandoffCoordinator["compactBotContext"]>) {
    return this.memoryHandoffCoordinator.compactBotContext(...args);
  }

  // ── Per-Bot Chat Image Media (Save / Resolve / Cross-Bot Isolation) ──────

  async saveBotMedia(botId: string, input: SaveBotUploadedImageInput): Promise<BotMessageImage> {
    if (!this.store.getBot(botId)) {
      throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    }
    return saveBotUploadedImage(this.store.mediaDir(botId), botId, input);
  }

  async resolveBotMedia(botId: string, fileName: string): Promise<ResolvedBotMediaFile> {
    if (!this.store.getBot(botId)) {
      throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    }
    return resolveBotMediaFile(this.store.mediaDir(botId), fileName);
  }

  async resolveBotMessageImages(
    botId: string,
    refs?: BotMessageImageInputRef[],
  ): Promise<PromptImageInput[]> {
    if (!refs || refs.length === 0) return [];
    if (!this.store.getBot(botId)) {
      throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    }
    if (refs.length > MAX_IMAGES_PER_MESSAGE) {
      throw AppError.badRequest(`单条消息最多附带 ${MAX_IMAGES_PER_MESSAGE} 张图片`, "VALIDATION_ERROR", {
        field: "images",
      });
    }
    const mediaDir = this.store.mediaDir(botId);
    const resolvedList: PromptImageInput[] = [];
    for (const ref of refs) {
      const fileName = typeof ref?.fileName === "string" ? ref.fileName.trim() : "";
      const file = await resolveBotMediaFile(mediaDir, fileName);
      const id = path.parse(fileName).name || fileName;
      const cleanName = typeof ref.name === "string" && ref.name.trim() ? ref.name.trim().slice(0, 120) : undefined;
      resolvedList.push({
        id,
        fileName,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        ...(cleanName ? { name: cleanName } : {}),
        url: buildBotMediaUrl(botId, fileName),
        filePath: file.filePath,
      });
    }
    return resolvedList;
  }

  enqueueDashboardMessage(
    botId: string,
    text: string,
    deliveryMode: "queue" | "steer" = "queue",
    sender = "dashboard-user",
    directPolicy?: DirectChatPolicy,
    images?: BotMessageImage[],
  ): { queued: boolean; item?: BotQueuedMessageRecord } {
    const bot = this.store.getBot(botId);
    if (!bot) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    if (!bot.enabled) throw AppError.conflict("BOT_PAUSED", `Bot「${bot.name}」当前已暂停，请先启动`);
    const trimmed = text.trim();
    const validImages = images && images.length > 0 ? images : undefined;
    if (validImages && validImages.length > MAX_IMAGES_PER_MESSAGE) {
      throw AppError.badRequest(`单条消息最多附带 ${MAX_IMAGES_PER_MESSAGE} 张图片`, "VALIDATION_ERROR", {
        field: "images",
      });
    }
    if (!trimmed && !validImages) {
      throw AppError.badRequest("消息内容不能为空", "VALIDATION_ERROR", { field: "text" });
    }

    const slot = this.getOrCreateSlot(botId);
    const isBusy = this.isSlotBusy(slot);

    if (!isBusy && slot.queuedMessages.length === 0 && !slot.queuePausedReason) {
      const dispatchOpts =
        directPolicy || validImages
          ? {
              ...(directPolicy ? { directPolicy } : {}),
              ...(validImages ? { images: validImages } : {}),
            }
          : undefined;
      void this.dispatchPrompt(
        botId,
        trimmed,
        "dashboard",
        sender,
        undefined,
        undefined,
        dispatchOpts,
      ).catch(() => {});
      return { queued: false };
    }

    const item: BotQueuedMessageRecord = {
      id: `q-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
      text: trimmed,
      channel: "dashboard",
      sender,
      deliveryMode,
      ...(directPolicy ? { directPolicy } : {}),
      ...(validImages ? { images: validImages } : {}),
      queuedAt: this.nowFn().toISOString(),
    };

    if (deliveryMode === "steer") {
      slot.queuedMessages.unshift(item);
      slot.queuePausedReason = null;
      this.emitQueueUpdated(botId);
      if (isBusy) {
        slot.steerPending = true;
        void this.interruptBot(botId).catch(() => {});
      } else {
        this.scheduleQueueDrain(botId);
      }
      return { queued: true, item };
    }

    slot.queuedMessages.push(item);
    this.emitQueueUpdated(botId);
    if (!isBusy && !slot.queuePausedReason) {
      this.scheduleQueueDrain(botId);
    }
    return { queued: true, item };
  }

  cancelQueuedMessage(
    botId: string,
    queueId: string,
  ): { removed: boolean; items: BotQueuedMessageRecord[]; pausedReason: BotQueuePauseReason | null } {
    const slot = this.slots.get(botId);
    if (!slot) return { removed: false, items: [], pausedReason: null };
    const before = slot.queuedMessages.length;
    slot.queuedMessages = slot.queuedMessages.filter((item) => item.id !== queueId);
    const removed = slot.queuedMessages.length < before;
    if (slot.queuedMessages.length === 0) {
      slot.queuePausedReason = null;
      slot.steerPending = false;
    } else if (!slot.queuedMessages.some((item) => item.deliveryMode === "steer")) {
      slot.steerPending = false;
    }
    if (removed) {
      this.emitQueueUpdated(botId);
    }
    return { removed, ...this.getBotQueueState(botId) };
  }

  clearQueuedMessages(botId: string): {
    clearedCount: number;
    items: BotQueuedMessageRecord[];
    pausedReason: BotQueuePauseReason | null;
  } {
    const slot = this.slots.get(botId);
    if (!slot) return { clearedCount: 0, items: [], pausedReason: null };
    const clearedCount = slot.queuedMessages.length;
    slot.queuedMessages = [];
    slot.queuePausedReason = null;
    slot.steerPending = false;
    if (clearedCount > 0) {
      this.emitQueueUpdated(botId);
    }
    return { clearedCount, items: [], pausedReason: null };
  }

  resumeQueuedMessages(botId: string): {
    items: BotQueuedMessageRecord[];
    pausedReason: BotQueuePauseReason | null;
  } {
    if (!this.store.getBot(botId)) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    const slot = this.slots.get(botId);
    if (!slot) return { items: [], pausedReason: null };
    slot.queuePausedReason = null;
    this.emitQueueUpdated(botId);
    if (!this.isSlotBusy(slot) && slot.queuedMessages.length > 0) {
      this.scheduleQueueDrain(botId);
    }
    return this.getBotQueueState(botId);
  }

  async sendQueuedMessageNow(
    botId: string,
    queueId: string,
  ): Promise<{ dispatched: boolean; items: BotQueuedMessageRecord[]; pausedReason: BotQueuePauseReason | null }> {
    if (!this.store.getBot(botId)) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    const slot = this.slots.get(botId);
    if (!slot) return { dispatched: false, items: [], pausedReason: null };
    const idx = slot.queuedMessages.findIndex((item) => item.id === queueId);
    if (idx < 0) return { dispatched: false, ...this.getBotQueueState(botId) };

    const [target] = slot.queuedMessages.splice(idx, 1);
    if (!target) return { dispatched: false, ...this.getBotQueueState(botId) };
    target.deliveryMode = "steer";
    slot.queuedMessages.unshift(target);
    slot.queuePausedReason = null;
    this.emitQueueUpdated(botId);

    if (this.isSlotBusy(slot)) {
      slot.steerPending = true;
      await this.interruptBot(botId).catch(() => {});
    } else {
      this.scheduleQueueDrain(botId);
    }
    return { dispatched: true, ...this.getBotQueueState(botId) };
  }

  private scheduleQueueDrain(botId: string): void {
    const slot = this.slots.get(botId);
    if (!slot || this.shuttingDown) return;
    if (this.isSlotBusy(slot)) return;
    if (slot.queuePausedReason || slot.queuedMessages.length === 0) return;

    const bot = this.store.getBot(botId);
    if (!bot || !bot.enabled) return;

    const next = slot.queuedMessages.shift();
    if (!next) return;
    slot.drainingQueue = true;
    slot.steerPending = false;
    const drainStopGen = slot.stopGeneration;
    const drainInterruptGen = slot.interruptGeneration;
    this.emitQueueUpdated(botId);

    queueMicrotask(() => {
      if (
        this.shuttingDown ||
        drainStopGen !== slot.stopGeneration ||
        !this.store.getBot(botId)?.enabled
      ) {
        if (drainStopGen === slot.stopGeneration) {
          slot.drainingQueue = false;
        }
        return;
      }
      if (drainInterruptGen !== slot.interruptGeneration) {
        slot.drainingQueue = false;
        if (slot.queuedMessages.length > 0 && !slot.contextOpInFlight && !this.shuttingDown) {
          if (slot.steerPending) {
            this.scheduleQueueDrain(botId);
          } else {
            slot.queuePausedReason = "interrupted";
            this.emitQueueUpdated(botId);
          }
        }
        return;
      }
      const dispatchOpts =
        next.directPolicy || next.images?.length
          ? {
              ...(next.directPolicy ? { directPolicy: next.directPolicy } : {}),
              ...(next.images?.length ? { images: next.images } : {}),
            }
          : undefined;
      try {
        void this.dispatchPrompt(
          botId,
          next.text,
          next.channel,
          next.sender,
          undefined,
          undefined,
          dispatchOpts,
        )
          .catch(() => {})
          .finally(() => {
            if (drainStopGen !== slot.stopGeneration) return;
            slot.drainingQueue = false;
            if (
              !this.isSlotBusy(slot) &&
              slot.queuedMessages.length > 0 &&
              !slot.queuePausedReason &&
              !this.shuttingDown
            ) {
              this.scheduleQueueDrain(botId);
            }
          });
      } catch {
        if (drainStopGen === slot.stopGeneration) {
          slot.drainingQueue = false;
        }
      }
    });
  }

  getActiveTurnChannel(botId: string): string {
    return this.slots.get(botId)?.activeTurn?.channel ?? "dashboard";
  }

  // ── Prompt Dispatch (Per-Bot Serial FIFO) ─────────────────────────────────

  dispatchPrompt(
    botId: string,
    text: string,
    channel = "dashboard",
    sender = "user",
    onEvent?: (ev: NormalizedAgentEvent) => void,
    channelReplySink?: (replyText: string, messageId?: string) => Promise<void> | void,
    options?: {
      internal?: boolean;
      statusLabel?: string;
      displayText?: string;
      eventKind?: BotMessageEventKind;
      wakeSource?: BotWakeSource;
      threadTaskId?: string;
      sourceMeta?: BotMessageSourceMeta;
      context?: BotMessageContext;
      scopedDirsOverride?: string[];
      readOnlyScope?: boolean;
      directPolicy?: DirectChatPolicy;
      images?: Array<BotMessageImage | BotMessageImageInputRef | PromptImageInput>;
      callChain?: string[];
      collab?: BotCollabSummary;
      mailHopCount?: number;
      discussionTopicId?: string;
      discussionRound?: number;
      groupChannelId?: string;
      trackedTaskIds?: string[];
      trackInflight?: boolean;
      onTurnSettled?: (summary: TurnSettlementSummary) => void;
    },
  ): Promise<PromptResult> {
    const bot = this.store.getBot(botId);
    if (!bot) return Promise.reject(AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`));
    if (!bot.enabled) return Promise.reject(AppError.conflict("BOT_PAUSED", `Bot「${bot.name}」当前已暂停，请先启动`));

    const isInternal = Boolean(options?.internal);
    const statusLabel = options?.statusLabel;
    const isPeerBotChannel =
      channel === "peer-bot" ||
      channel === "mailbox" ||
      channel === "timer" ||
      channel === "action-reply" ||
      channel === "scout" ||
      channel === "announcement" ||
      channel === "group" ||
      channel === "recovery";
    const isExternalChannel = channel !== "dashboard" && !isPeerBotChannel;
    const channelEvent = isInternal ? "post_restart_hook" : "message";
    const hasImages = Boolean(options?.images && options.images.length > 0);
    const adapterUserText = text.trim() === "" && hasImages ? "请查看附带的图片。" : text;
    const channelBody = isExternalChannel
      ? `【${channel} 通道协议（Channel）】当前消息来自外部通道 ${channel}，并已挂载 send_channel_reply 工具。\n` +
        `- 硬性要求：凡是收到 <channel source="${channel}"> 标签，本轮结束前必须调用一次 send_channel_reply(text) 发送简短的人话总结（突出结论、状态或下一步），长任务中途也可按需调用汇报进度。\n` +
        `- 格式红线：严禁把原始终端输出、大段日志、整段代码或长表格整段搬进外部通道，完整细节留在主输出即可。\n\n` +
        `<channel source="${channel}" event="${channelEvent}">\n${adapterUserText}\n</channel>`
      : adapterUserText;

    const slot = this.getOrCreateSlot(botId);
    slot.pendingDispatches++;
    const dispatchInterruptGen = slot.interruptGeneration;
    const dispatchStopGen = slot.stopGeneration;
    const dispatchForceResetGen = slot.forceResetGeneration;
    let pendingReleased = false;
    const releasePendingDispatch = (): void => {
      if (pendingReleased) return;
      pendingReleased = true;
      if (dispatchForceResetGen === slot.forceResetGeneration) {
        slot.pendingDispatches = Math.max(0, slot.pendingDispatches - 1);
      }
    };

    const run = async (): Promise<PromptResult> => {
      let turnActivated = false;
      let turn: ActiveChannelTurn | null = null;
      let turnVerdict: BotTurnVerdict = "completed";

      try {
        const isPreAborted = (): boolean =>
          this.shuttingDown ||
          dispatchStopGen !== slot.stopGeneration ||
          dispatchInterruptGen !== slot.interruptGeneration ||
          !this.store.getBot(botId)?.enabled;

        if (isPreAborted()) {
          turnVerdict = "interrupted";
          throw new Error("对话轮次在启动阶段已被用户中断");
        }

        const resolvedPromptImages =
          options?.images && options.images.length > 0
            ? await this.resolveBotMessageImages(botId, options.images)
            : [];
        const publicImages =
          resolvedPromptImages.length > 0 ? stripImageFilePaths(resolvedPromptImages) : [];

        if (!isInternal && !isPeerBotChannel && text.trim()) {
          const cmdResult = await this.tryHandleProjectSlashCommand(botId, text, channelReplySink);
          if (cmdResult) {
            onEvent?.({ type: "done", finalText: cmdResult.finalText });
            return cmdResult;
          }
        }

        if (isPreAborted()) {
          turnVerdict = "interrupted";
          throw new Error("对话轮次在启动阶段已被用户中断");
        }

        const rawSelectedDirs =
          options?.scopedDirsOverride !== undefined
            ? options.scopedDirsOverride
            : this.store.getSelectedDirs(botId);
        const editableDirs =
          bot.executionHost?.kind === "edge"
            ? [...new Set(rawSelectedDirs.map((d) => d.trim()).filter(Boolean))]
            : [...new Set(rawSelectedDirs.map((d) => resolveWorkingDir(d)).filter(Boolean))];
        // Empty folder selection = full global access (NOT read-only); only explicit `options.readOnlyScope` (e.g. `consult`) restricts writes
        const readOnlyScope = Boolean(options?.readOnlyScope);
        const isSoftHintExempt = readOnlyScope || channel === "group" || channel === "scout";
        const normalizedScopeDirs = isSoftHintExempt
          ? []
          : this.normalizeScopeDirs(botId, editableDirs);
        const concurrentBotNames = isSoftHintExempt
          ? []
          : this.findConcurrentOverlappingBotNames(botId, bot.workspaceId, normalizedScopeDirs);
        const scoutHint =
          !isInternal && channel !== "scout" && channel !== "announcement"
            ? this.scout.buildPromptHint(bot.workspaceId, {
                isEdgeBot: bot.executionHost?.kind === "edge",
              })
            : undefined;
        const scopeBlock = buildWorkspaceScopeBlock(
          editableDirs,
          readOnlyScope,
          scoutHint,
          concurrentBotNames,
        );

      const isHumanDirectChat = !isInternal && !isPeerBotChannel;
      const escalationTarget = isHumanDirectChat ? this.resolveEscalationTarget(botId) : null;
      const effectiveDirectPolicy: DirectChatPolicy = options?.directPolicy ?? "report_first";
      const directChatOrgBlock = escalationTarget
        ? buildDirectChatOrgPolicyBlock({
            bot: this.store.getBot(botId) ?? bot,
            target: escalationTarget,
            policy: effectiveDirectPolicy,
          })
        : "";
      const adapterReadOnlyScope =
        readOnlyScope ||
        (isHumanDirectChat &&
          escalationTarget !== null &&
          effectiveDirectPolicy === "report_first" &&
          bot.framework === "codex");

      let memoryBlock = "";
      let pendingMemoryFingerprint: string | null = null;
      let pendingHandoffBlock = "";
      let pendingHandoffToConsume: BotHandoffRecord | null = null;
      let onboardingBlock = "";
      let announcementsBlock = "";
      let groupSyncBlock = "";
      let passiveMailboxBlock = "";
      let pendingSilentAnnouncements: { workspaceId: string; items: Array<{ key: string; version: number }> } | null =
        null;
      let pendingGroupCursorAdvances: Array<{ workspaceId: string; channelId: string; seq: number }> = [];
      if (!isInternal && channel !== "scout" && channel !== "announcement") {
        const memInjection = this.memory.buildPromptInjection(botId);
        if (!memInjection.empty) {
          const preSessionKey =
            slot.adapter?.health().sessionId ?? this.store.getSavedSessionId(botId) ?? "__active__";
          if (!slot.lastMemoryFingerprint || slot.lastMemorySessionId !== preSessionKey) {
            memoryBlock = memInjection.fullBlock;
            pendingMemoryFingerprint = memInjection.fingerprint;
          } else if (slot.lastMemoryFingerprint !== memInjection.fingerprint) {
            memoryBlock = memInjection.updatedBlock;
            pendingMemoryFingerprint = memInjection.fingerprint;
          }
        }
        const pendingHo = this.handoffs.peekPendingHandoff(botId);
        if (pendingHo) {
          pendingHandoffToConsume = pendingHo;
          pendingHandoffBlock = this.handoffs.buildPendingHandoffPromptBlock(pendingHo);
        }
        const latestBot = this.store.getBot(botId) ?? bot;
        const workspace = this.store.getWorkspace(latestBot.workspaceId);
        const botDeptLeaderId = resolveDepartmentLeaderId(
          this.store,
          latestBot.workspaceId,
          botId,
        );
        const unreadAnnouncements = this.announcements.peekUnreadForBot(
          latestBot.workspaceId,
          botId,
          latestBot.createdAt,
          botDeptLeaderId,
        );
        if (this.store.listMessages(botId, 1).length === 0) {
          const workspaceBots = this.store.listBots(latestBot.workspaceId);
          const blackboardEntries = this.store.listBlackboardEntries(latestBot.workspaceId);
          const hasProjectContext =
            editableDirs.length > 0 ||
            Boolean(latestBot.frameworkConfig?.workingDir?.trim()) ||
            Boolean(workspace?.rootDir?.trim()) ||
            Boolean(latestBot.reportsTo?.trim()) ||
            workspaceBots.some((b) => b.id !== botId) ||
            blackboardEntries.length > 0 ||
            unreadAnnouncements.length > 0;
          if (hasProjectContext) {
            const reportsToBot = latestBot.reportsTo ? this.store.getBot(latestBot.reportsTo) : null;
            onboardingBlock = buildWorkspaceOnboardingBlock({
              bot: latestBot,
              workspace,
              reportsToName: reportsToBot?.name,
              blackboardEntries: blackboardEntries.map((e) => ({ key: e.key, title: e.title })),
              scoutConfigured: Boolean(
                this.scout.buildPromptHint(latestBot.workspaceId, {
                  isEdgeBot: latestBot.executionHost?.kind === "edge",
                }),
              ),
            });
          }
        }
        if (unreadAnnouncements.length > 0) {
          announcementsBlock = buildWorkspaceAnnouncementsBlock(
            workspace?.name || latestBot.workspaceId,
            latestBot.workspaceId,
            unreadAnnouncements,
          );
          pendingSilentAnnouncements = {
            workspaceId: latestBot.workspaceId,
            items: unreadAnnouncements.map((a) => ({ key: a.key, version: a.version })),
          };
        }

        // P1 Passive piggyback: consume any unread passive mails and merge into this normal turn
        const passiveMails = this.store.consumeUnreadMailbox(botId, undefined, { deliveryMode: "passive" });
        if (passiveMails.length > 0) {
          this.emitBotEvent(botId, {
            type: "mailbox_updated",
            botId,
            unreadMailCount: this.store.countUnreadMailbox(botId),
          });
          passiveMailboxBlock = buildPassiveMailboxUpdatesBlock(passiveMails);
        }

        // HUB-18 / HUB-45 Two-Tier Group Sync listener piggyback:
        // Inject incremental unread messages ONLY from:
        //   1) `# 项目大群` (`global`)
        //   2) This Bot's OWN department channel (`dept:<ownLeaderId>`), NEVER other departments!
        if (channel !== "group") {
          const syncBlocks: string[] = [];
          const wsName = workspace?.name || latestBot.workspaceId;
          const ownDeptLeaderId = resolveDepartmentLeaderId(
            this.store,
            latestBot.workspaceId,
            botId,
          );
          const channelsToSync: Array<{ channelId: string; channelName: string }> = [
            { channelId: GLOBAL_GROUP_CHANNEL_ID, channelName: "项目大群" },
          ];
          if (ownDeptLeaderId) {
            const deptLeader = this.store.getBot(ownDeptLeaderId);
            channelsToSync.push({
              channelId: makeDepartmentChannelId(ownDeptLeaderId),
              channelName: deptLeader ? `${deptLeader.name} · 部门群` : "部门群",
            });
          }

          let remainingBudget = MAX_GROUP_SYNC_CHARS;
          for (let i = 0; i < channelsToSync.length && remainingBudget >= 120; i++) {
            const ch = channelsToSync[i]!;
            const unreadGroup = this.groupChat.peekUnreadForBot(latestBot.workspaceId, botId, {
              channelId: ch.channelId,
              botCreatedAt: latestBot.createdAt,
            });
            if (unreadGroup.messages.length === 0) continue;
            const blockBudget =
              channelsToSync.length > 1 && i === 0
                ? Math.max(400, Math.floor(remainingBudget * 0.6))
                : remainingBudget;
            const block = this.groupChat.buildSyncPromptBlock(wsName, unreadGroup, {
              maxChars: blockBudget,
              channelId: ch.channelId,
              channelName: ch.channelName,
            });
            if (block) {
              syncBlocks.push(block);
              remainingBudget = Math.max(0, remainingBudget - block.length - 2);
              pendingGroupCursorAdvances.push({
                workspaceId: latestBot.workspaceId,
                channelId: ch.channelId,
                seq: unreadGroup.latestSeq,
              });
            }
          }
          groupSyncBlock = syncBlocks.join("\n\n");
        }
      }

      const promptText = [
        scopeBlock,
        directChatOrgBlock,
        memoryBlock,
        pendingHandoffBlock,
        onboardingBlock,
        announcementsBlock,
        groupSyncBlock,
        passiveMailboxBlock,
        channelBody,
      ]
        .filter(Boolean)
        .join("\n\n");
      const callChain = options?.callChain ?? [botId];

        const turnStartedAt = this.nowFn().getTime();
        slot.lastActivityAt = turnStartedAt;
        slot.drainingQueue = false;
        slot.activeTurns++;
        turnActivated = true;
        releasePendingDispatch();
        const turnId = `m-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
        const shouldTrackInflight = !isInternal || Boolean(options?.trackInflight);
        if (shouldTrackInflight) {
          try {
            this.turnRecovery.recordInflightTurn({
              botId,
              turnId,
              channel,
              sender,
              promptPreview: options?.displayText !== undefined ? options.displayText : text,
              ...(options?.trackedTaskIds?.length ? { trackedTaskIds: options.trackedTaskIds } : {}),
              ...(editableDirs.length > 0 ? { scopedDirs: editableDirs } : {}),
              startedAt: turnStartedAt,
              ...(isInternal ? { internal: true } : {}),
            });
          } catch (recErr) {
            this.logErr(`记录在途回合状态失败（已忽略不影响主回合）: ${String(recErr)}`, {
              module: "turn-recovery",
              botId,
              turnId,
            });
          }
        }
        const activeTurn: ActiveChannelTurn = {
          channel,
          botMessageId: turnId,
          sink: channelReplySink,
          toolReplied: false,
          ...(isInternal ? { internal: true } : {}),
          ...(statusLabel ? { statusLabel } : {}),
          callChain,
          mailHopCount: options?.mailHopCount ?? 0,
          ...(options?.discussionTopicId ? { discussionTopicId: options.discussionTopicId } : {}),
          ...(options?.discussionRound !== undefined
            ? { discussionRound: options.discussionRound }
            : {}),
          ...(options?.groupChannelId ? { groupChannelId: options.groupChannelId } : {}),
          startedAt: turnStartedAt,
          lastActivityAt: turnStartedAt,
          trackedTaskIds: new Set(options?.trackedTaskIds ?? []),
          sentMailRecipients: new Set(),
          sentMailTaskIds: new Set(),
          delegatedParentTaskIds: new Set(),
          streamText: "",
          reasoningText: "",
          tools: [],
          pendingTools: new Map(),
          blocks: [],
          activeScopeDirs: normalizedScopeDirs,
          readOnlyScope: isSoftHintExempt,
        };
        turn = activeTurn;
        slot.activeTurn = activeTurn;
        if (channel === "wechat" || channel === "dingtalk" || channel === "feishu") {
          slot.lastExternalChannel = channel;
        }
        const effectiveEventKind: BotMessageEventKind | undefined =
          options?.eventKind ?? (!isPeerBotChannel ? "user" : undefined);
        const threadTaskId = options?.threadTaskId?.trim() || undefined;
        if (isInternal) {
          this.emitBotEvent(botId, {
            type: "turn_start",
            botId,
            channel,
            turnId,
            startedAt: turnStartedAt,
            internal: true,
            ...(statusLabel ? { statusLabel } : {}),
          });
        } else {
          const storedText = options?.displayText !== undefined ? options.displayText : text;
          const userMessage = this.store.appendMessage(botId, {
            role: "user",
            channel,
            sender,
            text: storedText,
            ...(publicImages.length > 0 ? { images: publicImages } : {}),
            ...(effectiveEventKind ? { eventKind: effectiveEventKind } : {}),
            ...(options?.wakeSource ? { wakeSource: options.wakeSource } : {}),
            ...(threadTaskId ? { threadTaskId } : {}),
            ...(options?.sourceMeta ? { sourceMeta: options.sourceMeta } : {}),
            ...(options?.context ? { context: options.context } : {}),
            ...(editableDirs.length > 0 ? { scopedDirs: editableDirs } : {}),
            ...(options?.collab ? { collab: options.collab } : {}),
            meta: channel,
          });
          this.emitBotEvent(botId, {
            type: "turn_start",
            botId,
            channel,
            turnId,
            startedAt: turnStartedAt,
            userMessage,
            ...(statusLabel ? { statusLabel } : {}),
          });
        }

        let compactedDuringTurn = false;
        const handleEvent = (ev: NormalizedAgentEvent): void => {
          const eventNow = this.nowFn().getTime();
          if (ev.type === "context_compacted") {
            compactedDuringTurn = true;
            slot.lastMemoryFingerprint = undefined;
            slot.lastMemorySessionId = undefined;
            slot.contextUsage = undefined;
            this.emitBotEvent(botId, { type: "context_usage", botId, usage: null });
            this.logInfo(`检测到上下文压缩边界，已清零记忆指纹防止压缩失忆`, {
              botId,
              source: ev.source,
              ...(ev.summary ? { summary: ev.summary } : {}),
            });
          } else if (ev.type === "status_hint") {
            slot.lastActivityAt = eventNow;
            activeTurn.lastActivityAt = eventNow;
            this.logInfo(ev.message, {
              botId,
              phase: ev.phase,
              ...(ev.usedTokens !== undefined ? { usedTokens: ev.usedTokens } : {}),
              ...(ev.windowTokens !== undefined ? { windowTokens: ev.windowTokens } : {}),
            });
          } else if (ev.type === "context_usage") {
            const percentage =
              ev.windowTokens && ev.windowTokens > 0
                ? Math.min(100, Math.max(0, Math.round((ev.usedTokens / ev.windowTokens) * 100)))
                : undefined;
            const usage: BotContextUsage = {
              usedTokens: ev.usedTokens,
              ...(ev.windowTokens ? { windowTokens: ev.windowTokens } : {}),
              ...(percentage !== undefined ? { percentage } : {}),
              updatedAt: this.nowFn().toISOString(),
            };
            slot.contextUsage = usage;
            this.emitBotEvent(botId, { type: "context_usage", botId, usage });
          } else if (ev.type === "delta" && ev.text) {
            slot.lastActivityAt = eventNow;
            activeTurn.lastActivityAt = eventNow;
            activeTurn.streamText += ev.text;
            appendTextBlock(activeTurn.blocks, ev.text, eventNow);
            this.emitBotEvent(botId, { type: "delta", botId, text: ev.text });
          } else if (ev.type === "reasoning_delta" && ev.text) {
            slot.lastActivityAt = eventNow;
            activeTurn.lastActivityAt = eventNow;
            activeTurn.reasoningText += ev.text;
            appendReasoningBlock(activeTurn.blocks, ev.text, eventNow);
            this.emitBotEvent(botId, { type: "reasoning_delta", botId, text: ev.text });
          } else if (ev.type === "tool_start") {
            slot.lastActivityAt = eventNow;
            activeTurn.lastActivityAt = eventNow;
            activeTurn.pendingTools.set(ev.toolId, {
              toolId: ev.toolId,
              name: ev.name,
              startedAt: Date.now(),
            });
            upsertToolBlock(
              activeTurn.blocks,
              { toolId: ev.toolId, name: ev.name, status: "running" },
              eventNow,
            );
            this.emitBotEvent(botId, { type: "tool_start", botId, toolId: ev.toolId, name: ev.name });
          } else if (ev.type === "tool_end") {
            slot.lastActivityAt = eventNow;
            activeTurn.lastActivityAt = eventNow;
            const pending = activeTurn.pendingTools.get(ev.toolId);
            activeTurn.pendingTools.delete(ev.toolId);
            const durationMs = ev.durationMs ?? (pending ? Math.max(0, Date.now() - pending.startedAt) : undefined);
            const toolName = pending?.name ?? ev.toolId;
            activeTurn.tools.push({
              toolId: ev.toolId,
              name: toolName,
              status: ev.ok ? "done" : "error",
              ...(pending?.summary ? { summary: pending.summary } : {}),
              ...(durationMs !== undefined ? { durationMs } : {}),
            });
            upsertToolBlock(
              activeTurn.blocks,
              {
                toolId: ev.toolId,
                name: toolName,
                status: ev.ok ? "done" : "error",
                ...(pending?.summary ? { summary: pending.summary } : {}),
                ...(durationMs !== undefined ? { durationMs } : {}),
              },
              eventNow,
            );
            this.emitBotEvent(botId, {
              type: "tool_end",
              botId,
              toolId: ev.toolId,
              name: toolName,
              ok: ev.ok,
              ...(pending?.summary ? { summary: pending.summary } : {}),
              ...(durationMs !== undefined ? { durationMs } : {}),
            });
          }
          onEvent?.(ev);
        };

        const flushPendingTools = (fallbackStatus: "done" | "error"): void => {
          const flushNow = this.nowFn().getTime();
          for (const pending of activeTurn.pendingTools.values()) {
            const durationMs = Math.max(0, Date.now() - pending.startedAt);
            activeTurn.tools.push({
              toolId: pending.toolId,
              name: pending.name,
              status: fallbackStatus,
              ...(pending.summary ? { summary: pending.summary } : {}),
              durationMs,
            });
            upsertToolBlock(
              activeTurn.blocks,
              {
                toolId: pending.toolId,
                name: pending.name,
                status: fallbackStatus,
                ...(pending.summary ? { summary: pending.summary } : {}),
                durationMs,
              },
              flushNow,
            );
          }
          activeTurn.pendingTools.clear();
        };

        try {
          const wasParked = Boolean(slot.parkedAt);
          if (!slot.adapter) {
            slot.adapter = this.createAdapter(bot);
          }
          if (!slot.adapter) {
            throw new AppError(502, "ADAPTER_ERROR", `框架 ${bot.framework} 的运行时适配器尚未配置可执行命令`);
          }
          slot.parkedAt = undefined;
          slot.parkedMeta = undefined;
          const savedSession = this.store.getSavedSession(bot.id);
          const primaryWorkingDir =
            savedSession.baseCwd ||
            editableDirs[0] ||
            bot.frameworkConfig.workingDir ||
            this.store.getActiveProject(bot.id).workingDir ||
            "";
          if (!slot.adapter.health().ok) {
            await slot.adapter.start({
              botId: bot.id,
              workingDir: primaryWorkingDir,
              config: bot.frameworkConfig,
              resumeSessionId: savedSession.sessionId,
              mcpServers: buildBotMcpServers(bot.id, this.store.hubDir),
              log: (m) => this.logInfo(m, { module: "adapter", botId: bot.id, framework: bot.framework }),
              logError: (m) => this.logErr(m, { module: "adapter", botId: bot.id, framework: bot.framework }),
            });
            if (slot.hasStartedAdapter && !wasParked) {
              slot.restartCount++;
            }
            slot.hasStartedAdapter = true;
            const sid = slot.adapter.health().sessionId;
            if (sid) this.store.saveSessionId(bot.id, sid, primaryWorkingDir);
            slot.lastActivityAt = this.nowFn().getTime();
            if (wasParked) {
              this.logInfo(`Bot 结束空闲休眠，已无感唤醒恢复会话`, {
                module: "bots",
                botId: bot.id,
                ...(sid ? { sessionId: sid } : {}),
              });
            }
          }
          if (activeTurn.stopping || activeTurn.interruptedByUser || this.shuttingDown) {
            throw new Error("对话轮次在启动阶段已被用户中断");
          }
          this.logInfo(`开始处理对话轮次`, {
            botId,
            channel,
            turnId,
            sender,
            internal: isInternal,
            scopeCount: editableDirs.length,
            readOnlyScope,
          });
          const res = await slot.adapter.sendPrompt(
          {
            text: promptText,
            channel,
            sender,
            primaryWorkingDir,
            editableDirs: adapterReadOnlyScope ? [] : editableDirs,
            readOnlyScope: adapterReadOnlyScope,
            ...(resolvedPromptImages.length > 0 ? { images: resolvedPromptImages } : {}),
          },
          handleEvent,
        );
        flushPendingTools("done");
        if (pendingSilentAnnouncements) {
          this.announcements.markReadForBot(
            pendingSilentAnnouncements.workspaceId,
            botId,
            pendingSilentAnnouncements.items,
          );
        }
        for (const item of pendingGroupCursorAdvances) {
          this.groupChat.advanceBotCursor(
            item.workspaceId,
            botId,
            item.seq,
            item.channelId,
          );
        }
        if (res.sessionId) this.store.saveSessionId(bot.id, res.sessionId, primaryWorkingDir);
        if (pendingHandoffToConsume) {
          this.handoffs.markConsumed(botId, pendingHandoffToConsume.id);
        }
        if (pendingMemoryFingerprint && !compactedDuringTurn) {
          slot.lastMemorySessionId =
            res.sessionId ??
            slot.adapter?.health().sessionId ??
            this.store.getSavedSessionId(bot.id) ??
            "__active__";
          slot.lastMemoryFingerprint = pendingMemoryFingerprint;
        }
        this.logInfo(`对话轮次完成`, {
          botId,
          channel,
          turnId,
          durationMs: Date.now() - turnStartedAt,
          toolCount: turn.tools.length,
        });

        const finalText = res.finalText?.trim() ? res.finalText : turn.tools.length > 0 ? "" : "(空回复)";
        const upstreamErrorCheck =
          turn.tools.length === 0 ? classifyUpstreamErrorText(finalText) : { isError: false, retryable: false, summary: "" };
        const completedAt = this.nowFn().getTime();
        const isCancelledStop = Boolean(turn.interruptedByUser) || res.stopReason === "cancelled";
        turnVerdict = isCancelledStop
          ? "interrupted"
          : upstreamErrorCheck.isError
            ? "failed"
            : "completed";
        const finalizedBlocks = finalizeTurnBlocks(
          turn.blocks,
          turnVerdict === "failed" ? "error" : "done",
          completedAt,
        );
        const turnMeta: BotTurnMeta = {
          startedAt: turnStartedAt,
          completedAt,
          durationMs: Math.max(0, completedAt - turnStartedAt),
          verdict: turnVerdict,
        };
        const botMessage = this.store.appendMessage(botId, {
          id: turn.botMessageId,
          role: "bot",
          channel,
          sender: bot.name,
          text: finalText,
          ...(threadTaskId ? { threadTaskId } : {}),
          ...(turn.reasoningText.trim() ? { reasoning: turn.reasoningText.trim() } : {}),
          meta: upstreamErrorCheck.isError ? "error" : `${bot.framework}${channel ? ` · ${channel}` : ""}`,
          ...(turn.tools.length > 0 ? { tools: turn.tools } : {}),
          ...(finalizedBlocks.length > 0 ? { blocks: finalizedBlocks } : {}),
          turnMeta,
          ...(editableDirs.length > 0 ? { scopedDirs: editableDirs } : {}),
          ...(options?.collab
            ? {
                collab: {
                  ...options.collab,
                  durationMs: Date.now() - turnStartedAt,
                },
              }
            : {}),
        });
        if (turn.sink && !turn.toolReplied && res.finalText?.trim()) {
          if (this.isHubLockedFn()) {
            this.logInfo(`Hub 当前已锁定，已拦截本轮结束向 ${channel} 渠道的兜底回复`, { botId, channel });
          } else {
            await turn.sink(res.finalText.trim(), botMessage.id);
          }
        }
        slot.lastError = upstreamErrorCheck.isError ? upstreamErrorCheck.summary : undefined;
        this.emitBotEvent(botId, { type: "turn_end", botId, botMessage });

        // HUB-9 Post-turn silent sync fallback: if a non-leader executed file-write tools during
        // a human direct chat without notifying their superior, automatically send a passive report.
        if (
          turnVerdict === "completed" &&
          isHumanDirectChat &&
          escalationTarget !== null &&
          !this.isHubLockedFn() &&
          !this.shuttingDown &&
          !turn.sentMailRecipients.has(escalationTarget.superiorBotId)
        ) {
          const writeTools = turn.tools.filter((t) => t.status === "done" && isFileWriteToolName(t.name));
          if (writeTools.length > 0) {
            try {
              const toolNames = [...new Set(writeTools.map((t) => t.name))].join(", ");
              const syncBody = [
                `来源 Bot: ${bot.name}（tier=${bot.tier}）在人类直聊回合中执行了文件写操作且未主动向你同步，系统已自动补发静默报备：`,
                `写工具调用（${writeTools.length} 次）: ${toolNames}`,
                `直聊请求摘要: ${text.replace(/\s+/g, " ").trim().slice(0, 300)}`,
                `回复结论摘要: ${finalText.replace(/\s+/g, " ").trim().slice(0, 600)}`,
              ].join("\n");
              this.sendMailboxMessage({
                fromBotId: bot.id,
                to: escalationTarget.superiorBotId,
                kind: "report",
                deliveryMode: "passive",
                subject: `[直聊变更同步] ${bot.name} 修改了工作区文件`,
                body: syncBody,
                guidedDirs: editableDirs,
              });
              this.logInfo("直聊写文件未主动同步上级，已自动补发 passive 变更报备", {
                botId: bot.id,
                superiorBotId: escalationTarget.superiorBotId,
                writeToolCount: writeTools.length,
              });
            } catch (syncErr) {
              this.logErr(`直聊写文件自动同步报备失败（已隔离不影响主回合）: ${String(syncErr)}`, {
                botId: bot.id,
                superiorBotId: escalationTarget.superiorBotId,
              });
            }
          }
        }

        options?.onTurnSettled?.({
          outcome: "ok",
          finalText,
          durationMs: Math.max(0, completedAt - turnStartedAt),
          toolCount: turn.tools.length,
          sentMailRecipients: new Set(turn.sentMailRecipients),
          sentMailTaskIds: new Set(turn.sentMailTaskIds),
          delegatedParentTaskIds: new Set(turn.delegatedParentTaskIds),
        });
        return res;
      } catch (err) {
        const errText = String(err);
        const isExpectedShutdown =
          (this.shuttingDown || Boolean(turn.restartRequested)) &&
          (this.shuttingDown || /ACP adapter stopped/i.test(errText));
        if (isExpectedShutdown) {
          flushPendingTools("done");
          const completedAt = this.nowFn().getTime();
          turnVerdict = "interrupted";
          const finalizedBlocks = finalizeTurnBlocks(turn.blocks, "done", completedAt);
          const finalText = turn.streamText.trim() || "Hub 正在重启，重启完成后会自动恢复。";
          const botMessage = this.store.appendMessage(botId, {
            role: "bot",
            channel,
            sender: bot.name,
            text: finalText,
            ...(threadTaskId ? { threadTaskId } : {}),
            ...(turn.reasoningText.trim() ? { reasoning: turn.reasoningText.trim() } : {}),
            meta: `${bot.framework}${channel ? ` · ${channel}` : ""}`,
            ...(turn.tools.length > 0 ? { tools: turn.tools } : {}),
            ...(finalizedBlocks.length > 0 ? { blocks: finalizedBlocks } : {}),
            turnMeta: {
              startedAt: turnStartedAt,
              completedAt,
              durationMs: Math.max(0, completedAt - turnStartedAt),
              verdict: "interrupted",
            },
          });
          slot.lastError = undefined;
          this.emitBotEvent(botId, { type: "turn_end", botId, botMessage });
          options?.onTurnSettled?.({
            outcome: "shutdown",
            finalText,
            durationMs: Math.max(0, completedAt - turnStartedAt),
            toolCount: turn.tools.length,
            sentMailRecipients: new Set(turn.sentMailRecipients),
            sentMailTaskIds: new Set(turn.sentMailTaskIds),
            delegatedParentTaskIds: new Set(turn.delegatedParentTaskIds),
          });
          return { finalText, sessionId: slot.adapter?.health().sessionId };
        }
        flushPendingTools("error");
        const completedAt = this.nowFn().getTime();
        const isUserInterrupted =
          Boolean(turn.interruptedByUser) || /cancelled|canceled|aborted|interrupted/i.test(errText);
        turnVerdict = isUserInterrupted ? "interrupted" : "failed";
        const finalizedBlocks = finalizeTurnBlocks(turn.blocks, "error", completedAt);
        const failureMessage = err instanceof Error ? err.message : errText;
        if (isUserInterrupted) {
          slot.lastError = undefined;
          this.logInfo(`对话轮次已中断: ${failureMessage}`, {
            botId,
            channel,
            turnId,
            durationMs: Math.max(0, completedAt - turnStartedAt),
          });
        } else {
          slot.lastError = failureMessage;
          this.logErr(`对话轮次执行失败: ${slot.lastError}`, {
            botId,
            channel,
            turnId,
            durationMs: Math.max(0, completedAt - turnStartedAt),
          });
          this.emitBotEvent(botId, { type: "error", botId, code: "BOT_ERROR", message: slot.lastError });
        }
        const botMessage = this.store.appendMessage(botId, {
          role: "bot",
          channel,
          sender: bot.name,
          text: isUserInterrupted
            ? turn.streamText.trim() || "本轮已停止"
            : `执行失败：${failureMessage}`,
          ...(threadTaskId ? { threadTaskId } : {}),
          ...(turn.reasoningText.trim() ? { reasoning: turn.reasoningText.trim() } : {}),
          meta: isUserInterrupted ? `${bot.framework}${channel ? ` · ${channel}` : ""}` : "error",
          ...(turn.tools.length > 0 ? { tools: turn.tools } : {}),
          ...(finalizedBlocks.length > 0 ? { blocks: finalizedBlocks } : {}),
          turnMeta: {
            startedAt: turnStartedAt,
            completedAt,
            durationMs: Math.max(0, completedAt - turnStartedAt),
            verdict: turnVerdict,
          },
          ...(options?.collab
            ? {
                collab: {
                  ...options.collab,
                  status: "error",
                  durationMs: Math.max(0, completedAt - turnStartedAt),
                },
              }
            : {}),
        });
        this.emitBotEvent(botId, { type: "turn_end", botId, botMessage });
        options?.onTurnSettled?.({
          outcome: "error",
          finalText: turn.streamText.trim(),
          errorMessage: slot.lastError,
          durationMs: Math.max(0, completedAt - turnStartedAt),
          toolCount: turn.tools.length,
          sentMailRecipients: new Set(turn.sentMailRecipients),
          sentMailTaskIds: new Set(turn.sentMailTaskIds),
          delegatedParentTaskIds: new Set(turn.delegatedParentTaskIds),
        });
        throw err;
        }
      } catch (preOrTurnErr) {
        if (turnVerdict === "completed") {
          turnVerdict = turn?.interruptedByUser ? "interrupted" : "failed";
        }
        throw preOrTurnErr;
      } finally {
        releasePendingDispatch();
        if (dispatchStopGen === slot.stopGeneration) {
          slot.drainingQueue = false;
        }
        slot.lastActivityAt = this.nowFn().getTime();
        if (turnActivated && turn) {
          try {
            this.turnRecovery.clearInflightTurn(botId, turn.botMessageId);
          } catch {
            // best-effort inflight cleanup
          }
        }
        if (turn && slot.activeTurn === turn) slot.activeTurn = null;
        if (turnActivated && dispatchForceResetGen === slot.forceResetGeneration) {
          slot.activeTurns = Math.max(0, slot.activeTurns - 1);
        }
        const sameGeneration = dispatchStopGen === slot.stopGeneration;
        if (
          sameGeneration &&
          turnActivated &&
          slot.activeTurns === 0 &&
          slot.pendingDispatches === 0 &&
          slot.queuedMessages.length === 0 &&
          !this.shuttingDown
        ) {
          try {
            this.restartCoordinator.onBotTurnSettled(botId);
          } catch {
            // best-effort drain receipt must never disrupt turn finalization
          }
        }
        if (
          sameGeneration &&
          slot.activeTurns === 0 &&
          slot.pendingDispatches === 0 &&
          !slot.contextOpInFlight &&
          slot.queuedMessages.length > 0 &&
          !this.shuttingDown &&
          this.store.getBot(botId)?.enabled
        ) {
          if (turnVerdict === "completed" || slot.steerPending) {
            this.scheduleQueueDrain(botId);
          } else {
            slot.queuePausedReason = turnVerdict === "interrupted" ? "interrupted" : "failed";
            this.emitQueueUpdated(botId);
          }
        }
      }
    };

    const next = slot.queue.then(run, run);
    slot.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async deliverToolReply(
    botId: string,
    text: string,
    opts?: { channel?: "auto" | "wechat" | "dingtalk" | "feishu"; to?: string },
  ): Promise<{ delivered: boolean; note: string; channel?: string }> {
    const bot = this.store.getBot(botId);
    if (!bot) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);

    const slot = this.slots.get(botId);
    const turn = slot?.activeTurn;
    const requestedChannel = opts?.channel;
    const explicitTo = opts?.to?.trim() || undefined;
    const hasExplicitExternalTarget = Boolean(
      (requestedChannel && requestedChannel !== "auto") || explicitTo,
    );

    const recordChannelSendTool = (targetTurn: ActiveChannelTurn): void => {
      const nowMs = this.nowFn().getTime();
      for (const pending of targetTurn.pendingTools.values()) {
        if (/send_channel_reply/i.test(pending.name) && !pending.summary) {
          pending.summary = text;
          upsertToolBlock(
            targetTurn.blocks,
            { toolId: pending.toolId, name: pending.name, status: "running", summary: text },
            nowMs,
          );
          this.emitBotEvent(botId, {
            type: "tool_update",
            botId,
            toolId: pending.toolId,
            name: pending.name,
            summary: text,
          });
          return;
        }
      }
      const toolId = `channel-send-${targetTurn.tools.length + 1}`;
      targetTurn.tools.push({
        toolId,
        name: "send_channel_reply",
        status: "done",
        summary: text,
      });
      upsertToolBlock(
        targetTurn.blocks,
        { toolId, name: "send_channel_reply", status: "done", summary: text },
        nowMs,
      );
      this.emitBotEvent(botId, {
        type: "tool_update",
        botId,
        toolId,
        name: "send_channel_reply",
        summary: text,
      });
      this.emitBotEvent(botId, {
        type: "tool_end",
        botId,
        toolId,
        name: "send_channel_reply",
        ok: true,
        summary: text,
      });
    };

    const appendTimelineTool = (channelLabel: string): void => {
      this.store.appendMessage(botId, {
        role: "bot",
        channel: channelLabel,
        sender: bot.name,
        text: "",
        meta: `${bot.framework} · ${channelLabel}`,
        tools: [
          {
            toolId: "channel-send-1",
            name: "send_channel_reply",
            status: "done",
            summary: text,
          },
        ],
      });
    };

    const isExternalTextChannel = (ch: string | undefined): ch is ExternalVoiceChannel =>
      ch === "wechat" || ch === "dingtalk" || ch === "feishu";
    const getExternalRunner = (ch: ExternalVoiceChannel): BotChannelRunner | null => {
      if (!slot) return null;
      return ch === "wechat" ? slot.wechat : ch === "dingtalk" ? slot.dingtalk : slot.feishu;
    };
    const isConnectedTextRunner = (ch: ExternalVoiceChannel): boolean => {
      const r = getExternalRunner(ch);
      return Boolean(r && r.sendText && r.status.connected);
    };
    const hasMountedTextRunner = (ch: ExternalVoiceChannel): boolean => {
      const r = getExternalRunner(ch);
      return Boolean(r && r.sendText);
    };

    const resolveBestExternalTextChannel = (): ExternalVoiceChannel | null => {
      const preferred: ExternalVoiceChannel[] = [];
      if (isExternalTextChannel(turn?.channel)) preferred.push(turn.channel);
      if (isExternalTextChannel(slot?.lastExternalChannel) && !preferred.includes(slot.lastExternalChannel)) {
        preferred.push(slot.lastExternalChannel);
      }
      const defaultOrder: ExternalVoiceChannel[] = ["wechat", "dingtalk", "feishu"];
      const candidates: ExternalVoiceChannel[] = [
        ...preferred,
        ...defaultOrder.filter((ch) => !preferred.includes(ch)),
      ];
      const connected = candidates.find((ch) => isConnectedTextRunner(ch));
      if (connected) return connected;
      const mounted = candidates.find((ch) => hasMountedTextRunner(ch));
      if (mounted) return mounted;
      if (this.getWechatNotifyTarget(botId)) return "wechat";
      return null;
    };

    const sendViaExternalTextChannel = async (
      targetChannel: ExternalVoiceChannel,
      toTarget?: string,
    ): Promise<void> => {
      if (this.isHubLockedFn()) {
        throw AppError.locked("Hub 当前已锁定，禁止向外发送渠道回复");
      }
      const runner = getExternalRunner(targetChannel);
      if (targetChannel === "wechat") {
        if (runner?.sendText && (runner.status.connected || Boolean(this.runnerFactories.createWechatRunner))) {
          await runner.sendText(text, toTarget);
          return;
        }
        if (this.getWechatNotifyTarget(botId) || toTarget) {
          await this.sendProactiveWechatText(botId, text, undefined, toTarget);
          return;
        }
        if (runner?.sendText) {
          await runner.sendText(text, toTarget);
          return;
        }
        throw AppError.conflict("CONFLICT", `Bot「${bot.name}」未绑定可用的微信账号或接收者`);
      }

      if (!runner?.sendText) {
        throw AppError.conflict(
          "CONFLICT",
          `当前 Bot 的 ${targetChannel} 渠道未绑定或未运行，无法发送文本消息`,
        );
      }
      await runner.sendText(text, toTarget);
    };

    const channelDisplayName = (ch: ExternalVoiceChannel): string =>
      ch === "wechat" ? "微信" : ch === "dingtalk" ? "钉钉" : "飞书";

    // 1. Explicit target channel (`wechat` | `dingtalk` | `feishu`) or explicit recipient `to`
    if (hasExplicitExternalTarget) {
      if (this.isHubLockedFn()) {
        throw AppError.locked("Hub 当前已锁定，禁止向外发送渠道回复");
      }
      const targetChannel: ExternalVoiceChannel | null =
        requestedChannel && requestedChannel !== "auto"
          ? requestedChannel
          : resolveBestExternalTextChannel();
      if (!targetChannel) {
        throw AppError.conflict(
          "CONFLICT",
          "当前 Bot 未绑定或未上线任何支持文本主动推送的外部渠道（wechat / dingtalk / feishu）",
        );
      }
      await sendViaExternalTextChannel(targetChannel, explicitTo);
      if (turn) {
        turn.toolReplied = true;
        recordChannelSendTool(turn);
      } else {
        appendTimelineTool(targetChannel);
      }
      return {
        delivered: true,
        channel: targetChannel,
        note: `已通过${channelDisplayName(targetChannel)}主动推送回复${turn ? "并记录到本轮工具流" : ""}`,
      };
    }

    // 2. Active inbound turn with bound reply sink (default path)
    if (turn?.sink) {
      if (this.isHubLockedFn()) {
        throw AppError.locked("Hub 当前已锁定，禁止向外发送渠道回复");
      }
      await turn.sink(text, turn.botMessageId);
      turn.toolReplied = true;
      recordChannelSendTool(turn);
      return { delivered: true, channel: turn.channel, note: `已通过 ${turn.channel} 渠道发送回复` };
    }

    const ASYNC_PROACTIVE_CHANNELS = new Set(["group", "mailbox", "timer", "action-reply", "scout"]);

    // 3. Active turn without sink (async internal turns or explicit channel="auto")
    if (turn) {
      const explicitAuto = requestedChannel === "auto";
      const isEligibleAsyncTurn =
        ASYNC_PROACTIVE_CHANNELS.has(turn.channel) && (bot.tier === "leader" || explicitAuto);
      if (explicitAuto && this.isHubLockedFn()) {
        throw AppError.locked("Hub 当前已锁定，禁止向外发送渠道回复");
      }
      if ((isEligibleAsyncTurn || explicitAuto) && !this.isHubLockedFn()) {
        const targetChannel = resolveBestExternalTextChannel();
        if (targetChannel) {
          await sendViaExternalTextChannel(targetChannel);
          turn.toolReplied = true;
          recordChannelSendTool(turn);
          return {
            delivered: true,
            channel: targetChannel,
            note: `已通过${channelDisplayName(targetChannel)}主动推送回复并记录到本轮工具流`,
          };
        }
      }
      turn.toolReplied = true;
      recordChannelSendTool(turn);
      return { delivered: false, note: "当前无外部渠道上下文，已记录到本轮工具流" };
    }

    // 4. Out-of-turn call (no active turn): route proactively for leader or explicit channel="auto"
    if (requestedChannel === "auto" && this.isHubLockedFn()) {
      throw AppError.locked("Hub 当前已锁定，禁止向外发送渠道回复");
    }
    if ((requestedChannel === "auto" || bot.tier === "leader") && !this.isHubLockedFn()) {
      const targetChannel = resolveBestExternalTextChannel();
      if (targetChannel) {
        await sendViaExternalTextChannel(targetChannel);
        appendTimelineTool(targetChannel);
        return {
          delivered: true,
          channel: targetChannel,
          note: `已通过${channelDisplayName(targetChannel)}主动推送回复并记录到控制台时间线`,
        };
      }
    }

    appendTimelineTool("dashboard");
    return { delivered: false, note: "当前无外部渠道上下文，回复已记录到控制台时间线" };
  }

  async sendChannelFile(
    botId: string,
    channel: "wechat" | "dingtalk" | "feishu",
    filePath: string,
    to?: string,
  ): Promise<void> {
    if (this.isHubLockedFn()) {
      throw AppError.locked("Hub 当前已锁定，禁止向外发送渠道文件");
    }
    const slot = this.slots.get(botId);
    const runner = channel === "wechat" ? slot?.wechat : channel === "dingtalk" ? slot?.dingtalk : slot?.feishu;
    if (!runner || !runner.sendFile) {
      throw AppError.conflict("CONFLICT", `当前 Bot 的 ${channel} 渠道未运行或不支持文件发送`);
    }
    await runner.sendFile(filePath, to);
  }

  async sendChannelVoice(
    botId: string,
    opts: SendChannelVoiceOptions,
  ): Promise<SendChannelVoiceResult> {
    if (this.isHubLockedFn()) {
      throw AppError.locked("Hub 当前已锁定，禁止向外发送渠道语音");
    }
    const bot = this.store.getBot(botId);
    if (!bot) {
      throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    }
    const text = opts.text?.trim() ?? "";
    if (!text) {
      throw AppError.badRequest("语音文本 text 不能为空", "VALIDATION_ERROR", { field: "text" });
    }

    const slot = this.slots.get(botId);
    const getRunner = (ch: ExternalVoiceChannel): BotChannelRunner | null => {
      if (!slot) return null;
      return ch === "wechat" ? slot.wechat : ch === "dingtalk" ? slot.dingtalk : slot.feishu;
    };
    const isExternalVoiceChannel = (ch: string | undefined): ch is ExternalVoiceChannel =>
      ch === "wechat" || ch === "dingtalk" || ch === "feishu";
    const isConnectedRunner = (ch: ExternalVoiceChannel): boolean => {
      const r = getRunner(ch);
      return Boolean(r && r.sendVoice && r.status.connected);
    };
    const hasMountedRunner = (ch: ExternalVoiceChannel): boolean => {
      const r = getRunner(ch);
      return Boolean(r && r.sendVoice);
    };

    const requested = opts.channel ?? "auto";
    let targetChannel: ExternalVoiceChannel | null = null;

    if (requested !== "auto") {
      targetChannel = requested;
    } else {
      const activeCh = slot?.activeTurn?.channel;
      const lastCh = slot?.lastExternalChannel;
      const preferred: ExternalVoiceChannel[] = [];
      if (isExternalVoiceChannel(activeCh)) preferred.push(activeCh);
      if (isExternalVoiceChannel(lastCh) && !preferred.includes(lastCh)) preferred.push(lastCh);

      const defaultOrder: ExternalVoiceChannel[] = ["wechat", "dingtalk", "feishu"];
      const orderedCandidates: ExternalVoiceChannel[] = [
        ...preferred,
        ...defaultOrder.filter((ch) => !preferred.includes(ch)),
      ];

      // Priority 1: connected runner (prefer active/last inbound external channel first)
      targetChannel = orderedCandidates.find((ch) => isConnectedRunner(ch)) ?? null;
      // Priority 2: mounted runner on slot
      if (!targetChannel) {
        targetChannel = orderedCandidates.find((ch) => hasMountedRunner(ch)) ?? null;
      }
      // Priority 3: bound WeChat target fallback when runner hasn't started yet
      if (!targetChannel && this.getWechatNotifyTarget(botId)) {
        targetChannel = "wechat";
      }
    }

    if (!targetChannel) {
      throw AppError.conflict(
        "CONFLICT",
        "当前 Bot 未绑定或未上线任何支持语音发送的外部渠道（wechat / dingtalk / feishu）",
      );
    }

    const runner = getRunner(targetChannel);
    if (runner?.sendVoice) {
      const res = await runner.sendVoice({
        text,
        to: opts.to?.trim() || undefined,
        voice: opts.voice?.trim() || undefined,
        speechRate: opts.speechRate,
      });
      return {
        channel: targetChannel,
        ...res,
      };
    }

    // Fallback for bound WeChat even if the polling runner is not currently started
    if (targetChannel === "wechat") {
      const wxTarget = this.getWechatNotifyTarget(botId);
      if (wxTarget) {
        const mediaDir = this.store.mediaDir(botId);
        fs.mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
        const effectiveVoice = opts.voice?.trim() || this.tts.getConfig().voice;
        await sendTtsAsMp3File(
          wxTarget.baseUrl,
          wxTarget.token,
          opts.to?.trim() || wxTarget.toUserId,
          text,
          wxTarget.contextToken,
          mediaDir,
          {
            ttsService: this.tts,
            voice: opts.voice?.trim() || undefined,
            speechRate: opts.speechRate,
          },
        );
        return {
          channel: "wechat",
          delivery: "audio_file",
          voice: effectiveVoice,
          note: "微信 iLink 协议暂不支持原生语音条，已自动以 MP3 音频附件发送",
        };
      }
    }

    throw AppError.conflict(
      "CONFLICT",
      `当前 Bot 的 ${targetChannel} 渠道未运行或不支持语音发送`,
    );
  }

  private async dispatchTimerWake(timer: ScheduledTimerRecord): Promise<void> {
    if (this.isHubLockedFn()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，跳过定时唤醒");
    }
    const targetBotId = timer.targetBotId?.trim();
    if (!targetBotId) {
      throw AppError.badRequest("wake_bot 任务缺少 targetBotId", "VALIDATION_ERROR", {
        field: "targetBotId",
      });
    }
    const targetBot = this.store.getBot(targetBotId);
    if (!targetBot) {
      throw AppError.notFound("BOT_NOT_FOUND", `定时唤醒目标 Bot 不存在: ${targetBotId}`);
    }
    if (timer.workspaceId && targetBot.workspaceId !== timer.workspaceId) {
      throw AppError.forbidden("禁止跨项目定时唤醒：目标 Bot 不属于该任务所在项目");
    }
    if (!targetBot.enabled) {
      throw AppError.conflict("BOT_PAUSED", `目标 Bot「${targetBot.name}」当前已暂停，无法定时唤醒`);
    }

    const wakePrompt = [
      `<scheduled_timer id=${JSON.stringify(timer.id)} title=${JSON.stringify(timer.title)} fire_at=${JSON.stringify(timer.fireAt)} repeat_rule=${JSON.stringify(timer.repeatRule)}>`,
      timer.message,
      `</scheduled_timer>`,
    ].join("\n");

    await this.dispatchPrompt(
      targetBot.id,
      wakePrompt,
      "timer",
      "system:timer",
      undefined,
      undefined,
      {
        displayText: `[定时唤醒 · ${timer.title}] ${timer.message}`,
        statusLabel: `定时任务「${timer.title}」已唤醒…`,
        eventKind: "notice",
        wakeSource: "timer",
        sourceMeta: {
          timerTitle: timer.title,
        },
      },
    );
  }

  async sendProactiveWechatText(
    botId: string,
    text: string,
    sendWechatText?: typeof sendText,
    toOverride?: string,
  ): Promise<{ delivered: boolean; toUserId: string; chunks: number }> {
    if (this.isHubLockedFn()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止主动发送微信消息");
    }
    const bot = this.store.getBot(botId);
    if (!bot) {
      throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    }
    const cleaned = stripMarkdown(text).trim();
    if (!cleaned) {
      throw AppError.badRequest("微信推送文本不能为空", "VALIDATION_ERROR", { field: "text" });
    }
    const target = this.getWechatNotifyTarget(botId);
    const account = target ? null : this.store.getWechatAccount(botId);
    const baseUrl = target?.baseUrl || account?.baseUrl;
    const token = target?.token || account?.token;
    const toUserId = toOverride?.trim() || target?.toUserId || account?.userId;
    const contextToken = target?.contextToken || "";
    if (!baseUrl || !token || !toUserId) {
      throw AppError.conflict("CONFLICT", `Bot「${bot.name}」未绑定可用的微信账号或接收者`);
    }

    const chunks = chunkText(cleaned).length;
    const sender = sendWechatText ?? this.sendWechatTextFn;
    try {
      await sender(baseUrl, token, toUserId, cleaned, contextToken);
      this.logInfo("主动微信文本推送成功", {
        module: "wechat",
        botId,
        channel: "wechat",
        toUserId,
        length: cleaned.length,
        chunks,
      });
      return { delivered: true, toUserId, chunks };
    } catch (err) {
      this.logErr(`主动微信文本推送失败: ${err instanceof Error ? err.message : String(err)}`, {
        module: "wechat",
        botId,
        channel: "wechat",
        toUserId,
      });
      throw err;
    }
  }

  resolveBotAllowedScoutRoots(botId: string): string[] {
    const bot = this.store.getBot(botId);
    if (!bot) {
      throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    }

    const candidates: string[] = [];
    const selectedDirs = this.store.getSelectedDirs(botId);
    if (selectedDirs.length > 0) {
      candidates.push(...selectedDirs);
    } else {
      const projects = this.store.getProjectsState(botId).projects;
      for (const p of projects) {
        if (p.workingDir?.trim()) candidates.push(p.workingDir.trim());
      }
      if (bot.frameworkConfig.workingDir?.trim()) {
        candidates.push(bot.frameworkConfig.workingDir.trim());
      }
      const ws = this.store.getWorkspace(bot.workspaceId);
      if (ws?.rootDir?.trim()) {
        candidates.push(ws.rootDir.trim());
      }
    }

    const realHubDir = (() => {
      try {
        return fs.realpathSync(path.resolve(this.store.hubDir));
      } catch {
        return path.resolve(this.store.hubDir);
      }
    })();

    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of candidates) {
      const resolved = resolveWorkingDir(raw);
      if (!resolved) continue;
      let realPath: string;
      try {
        realPath = fs.realpathSync(resolved);
      } catch {
        realPath = path.resolve(resolved);
      }
      // Never include <HUB_DIR> itself or paths inside <HUB_DIR>
      if (realPath === realHubDir || realPath.startsWith(`${realHubDir}${path.sep}`)) {
        continue;
      }
      if (seen.has(realPath)) continue;
      seen.add(realPath);
      out.push(realPath);
    }

    // Append dedicated OSS research directory (`/tmp/hub-scout-repos`) LAST so default `dir="."`
    // always stays anchored to the Bot's own project root, while explicit scans under reposDir work safely.
    const safeReposDir = ensureSafeScoutReposDir(this.scout.reposDir, this.store.hubDir);
    if (safeReposDir) {
      let realReposDir = safeReposDir;
      try {
        realReposDir = fs.realpathSync(safeReposDir);
      } catch {
        // keep lexical
      }
      if (!seen.has(realReposDir)) {
        seen.add(realReposDir);
        // Preserve lexical path (e.g. `/tmp/hub-scout-repos`) so macOS `/tmp` -> `/private/tmp`
        // passes both lexical and realpath checks in `resolveScoutPath`.
        out.push(safeReposDir);
      }
    }
    return out;
  }

  // ── Workspace Tables, Global Announcements & Project Sync Group (delegated) ─

  listProjectTables(...args: Parameters<WorkspaceOpsCoordinator["listProjectTables"]>) {
    return this.workspaceOpsCoordinator.listProjectTables(...args);
  }
  getProjectTableSchema(...args: Parameters<WorkspaceOpsCoordinator["getProjectTableSchema"]>) {
    return this.workspaceOpsCoordinator.getProjectTableSchema(...args);
  }
  resolveDepartmentLeaderId(...args: Parameters<WorkspaceOpsCoordinator["resolveDepartmentLeaderId"]>) {
    return this.workspaceOpsCoordinator.resolveDepartmentLeaderId(...args);
  }
  resolveEffectiveTableOwner(...args: Parameters<WorkspaceOpsCoordinator["resolveEffectiveTableOwner"]>) {
    return this.workspaceOpsCoordinator.resolveEffectiveTableOwner(...args);
  }
  computeTableAccessForBot(...args: Parameters<WorkspaceOpsCoordinator["computeTableAccessForBot"]>) {
    return this.workspaceOpsCoordinator.computeTableAccessForBot(...args);
  }
  enrichTableRow(...args: Parameters<WorkspaceOpsCoordinator["enrichTableRow"]>) {
    return this.workspaceOpsCoordinator.enrichTableRow(...args);
  }
  queryProjectTableRows(...args: Parameters<WorkspaceOpsCoordinator["queryProjectTableRows"]>) {
    return this.workspaceOpsCoordinator.queryProjectTableRows(...args);
  }
  getProjectTableRowDetail(...args: Parameters<WorkspaceOpsCoordinator["getProjectTableRowDetail"]>) {
    return this.workspaceOpsCoordinator.getProjectTableRowDetail(...args);
  }
  defineProjectTableSchema(...args: Parameters<WorkspaceOpsCoordinator["defineProjectTableSchema"]>) {
    return this.workspaceOpsCoordinator.defineProjectTableSchema(...args);
  }
  deleteProjectTable(...args: Parameters<WorkspaceOpsCoordinator["deleteProjectTable"]>) {
    return this.workspaceOpsCoordinator.deleteProjectTable(...args);
  }
  upsertProjectTableRow(...args: Parameters<WorkspaceOpsCoordinator["upsertProjectTableRow"]>) {
    return this.workspaceOpsCoordinator.upsertProjectTableRow(...args);
  }
  commentProjectTableRow(...args: Parameters<WorkspaceOpsCoordinator["commentProjectTableRow"]>) {
    return this.workspaceOpsCoordinator.commentProjectTableRow(...args);
  }
  deleteProjectTableRow(...args: Parameters<WorkspaceOpsCoordinator["deleteProjectTableRow"]>) {
    return this.workspaceOpsCoordinator.deleteProjectTableRow(...args);
  }
  publishWorkspaceAnnouncement(...args: Parameters<WorkspaceOpsCoordinator["publishWorkspaceAnnouncement"]>) {
    return this.workspaceOpsCoordinator.publishWorkspaceAnnouncement(...args);
  }
  deleteWorkspaceAnnouncement(...args: Parameters<WorkspaceOpsCoordinator["deleteWorkspaceAnnouncement"]>) {
    return this.workspaceOpsCoordinator.deleteWorkspaceAnnouncement(...args);
  }

  /**
   * HUB-46 Pillar 2: Unified blackboard write entrypoint enforcing department anti-overwrite.
   * - L0 (`human` / `dashboard` / `system`, or HTTP `isAdminOverride: true`): full access; supports
   *   setting `ownerLeaderBotId` or clearing to public via `ownerLeaderBotId: null | ""` (`ownerCleared: true`).
   * - Bot MCP callers: cross-department overwrite of an owned entry throws 403 FORBIDDEN;
   *   same-department updates preserve original owner; public entries stay public; new entries bind caller's L1.
   */
  upsertBlackboardEntryForCaller(input: {
    workspaceId?: string;
    key: string;
    title?: string;
    content: string;
    callerBotId: string;
    callerBotName?: string;
    scopedDirs?: string[];
    ownerLeaderBotId?: string | null;
    isAdminOverride?: boolean;
  }): BotBlackboardEntry {
    const callerId = input.callerBotId?.trim() || "dashboard";
    const isL0 =
      input.isAdminOverride === true ||
      callerId === "human" ||
      callerId === "dashboard" ||
      callerId === "system";
    const callerBot = !isL0 ? this.store.getBot(callerId) : this.store.getBot(callerId);
    const wsId =
      input.workspaceId?.trim() ||
      callerBot?.workspaceId ||
      this.store.defaultWorkspaceId();
    const authorName = input.callerBotName?.trim() || callerBot?.name || (isL0 ? "控制台" : callerId);

    const existing = this.store.getBlackboardEntry(input.key, wsId);

    if (isL0) {
      let ownerLeaderBotId: string | null | undefined;
      let ownerLeaderName: string | undefined;
      let ownerCleared: boolean | undefined;

      if (input.ownerLeaderBotId === null || (typeof input.ownerLeaderBotId === "string" && input.ownerLeaderBotId.trim() === "")) {
        ownerLeaderBotId = null;
        ownerCleared = true;
      } else if (typeof input.ownerLeaderBotId === "string" && input.ownerLeaderBotId.trim()) {
        const cleanOwnerId = input.ownerLeaderBotId.trim();
        const ownerBot = this.store.getBot(cleanOwnerId);
        if (!ownerBot || ownerBot.workspaceId !== wsId || ownerBot.tier !== "leader") {
          throw AppError.badRequest(
            `指定的黑板归属部门领导人不存在或非当前项目 L1 领导人: ${cleanOwnerId}`,
            "VALIDATION_ERROR",
            { field: "ownerLeaderBotId" },
          );
        }
        ownerLeaderBotId = ownerBot.id;
        ownerLeaderName = ownerBot.name;
        ownerCleared = false;
      } else if (existing) {
        if (existing.ownerLeaderBotId) {
          ownerLeaderBotId = existing.ownerLeaderBotId;
          ownerLeaderName = existing.ownerLeaderName;
        } else if (existing.ownerCleared) {
          ownerCleared = true;
        }
      }

      return this.store.upsertBlackboardEntry({
        workspaceId: wsId,
        key: input.key,
        title: input.title,
        content: input.content,
        authorBotId: callerId,
        authorBotName: authorName,
        scopedDirs: input.scopedDirs,
        ownerLeaderBotId,
        ownerLeaderName,
        ownerCleared,
      });
    }

    const callerDeptLeaderId = resolveDepartmentLeaderId(this.store, wsId, callerId);

    if (existing) {
      const effectiveOwnerId = existing.ownerLeaderBotId;
      if (effectiveOwnerId) {
        if (callerDeptLeaderId !== effectiveOwnerId) {
          const ownerName =
            existing.ownerLeaderName || this.store.getBot(effectiveOwnerId)?.name || effectiveOwnerId;
          throw AppError.forbidden(
            `该黑板条目归属「${ownerName}」部门，跨部门仅支持只读，禁止覆盖；请另起新 key 或联系对方部门修改`,
          );
        }
        return this.store.upsertBlackboardEntry({
          workspaceId: wsId,
          key: input.key,
          title: input.title,
          content: input.content,
          authorBotId: callerId,
          authorBotName: authorName,
          scopedDirs: input.scopedDirs,
          ownerLeaderBotId: effectiveOwnerId,
          ownerLeaderName: existing.ownerLeaderName || this.store.getBot(effectiveOwnerId)?.name,
        });
      }

      // Existing public entry: allow update while preserving public status
      return this.store.upsertBlackboardEntry({
        workspaceId: wsId,
        key: input.key,
        title: input.title,
        content: input.content,
        authorBotId: callerId,
        authorBotName: authorName,
        scopedDirs: input.scopedDirs,
        ownerCleared: existing.ownerCleared || Boolean(callerDeptLeaderId),
      });
    }

    // Creating a new entry: bind caller's department L1 if present, else public
    const ownerLeaderName = callerDeptLeaderId
      ? this.store.getBot(callerDeptLeaderId)?.name
      : undefined;
    return this.store.upsertBlackboardEntry({
      workspaceId: wsId,
      key: input.key,
      title: input.title,
      content: input.content,
      authorBotId: callerId,
      authorBotName: authorName,
      scopedDirs: input.scopedDirs,
      ...(callerDeptLeaderId ? { ownerLeaderBotId: callerDeptLeaderId } : {}),
      ...(ownerLeaderName ? { ownerLeaderName } : {}),
    });
  }
  restoreOpenDiscussionTimers() {
    return this.groupChatCoordinator.restoreOpenDiscussionTimers();
  }
  listWorkspaceGroupChannels(...args: Parameters<GroupChatCoordinator["listWorkspaceGroupChannels"]>) {
    return this.groupChatCoordinator.listWorkspaceGroupChannels(...args);
  }
  listWorkspaceGroupMessages(...args: Parameters<GroupChatCoordinator["listWorkspaceGroupMessages"]>) {
    return this.groupChatCoordinator.listWorkspaceGroupMessages(...args);
  }
  readBotGroupMessages(...args: Parameters<GroupChatCoordinator["readBotGroupMessages"]>) {
    return this.groupChatCoordinator.readBotGroupMessages(...args);
  }
  summarizeWorkspaceGroupTopic(...args: Parameters<GroupChatCoordinator["summarizeWorkspaceGroupTopic"]>) {
    return this.groupChatCoordinator.summarizeWorkspaceGroupTopic(...args);
  }
  closeWorkspaceGroupTopic(...args: Parameters<GroupChatCoordinator["closeWorkspaceGroupTopic"]>) {
    return this.groupChatCoordinator.closeWorkspaceGroupTopic(...args);
  }
  postWorkspaceGroupMessage(...args: Parameters<GroupChatCoordinator["postWorkspaceGroupMessage"]>) {
    return this.groupChatCoordinator.postWorkspaceGroupMessage(...args);
  }

  private scheduleScoutWakeup(botId: string, batches: ScoutBatchSnapshot[]): void {
    if (this.shuttingDown || this.isHubLockedFn() || batches.length === 0) return;
    const bot = this.store.getBot(botId);
    if (!bot || !bot.enabled) return;

    const batchBlocks = batches
      .map((b) => {
        const bAttrs = [
          `batch_id=${JSON.stringify(b.batchId)}`,
          `status=${JSON.stringify(b.status)}`,
          `done=${JSON.stringify(String(b.done))}`,
          `total=${JSON.stringify(String(b.total))}`,
          ...(b.originChannel ? [`origin_channel=${JSON.stringify(b.originChannel)}`] : []),
        ].join(" ");
        const itemBlocks = b.items
          .map((item) => {
            const iAttrs = [
              `index=${JSON.stringify(String(item.index))}`,
              `status=${JSON.stringify(item.status)}`,
              ...(item.label ? [`label=${JSON.stringify(item.label)}`] : []),
              ...(item.leaseId ? [`lease_id=${JSON.stringify(item.leaseId)}`] : []),
              ...(item.laneId ? [`lane_id=${JSON.stringify(item.laneId)}`] : []),
              ...(item.provider ? [`provider=${JSON.stringify(item.provider)}`] : []),
              ...(item.model ? [`model=${JSON.stringify(item.model)}`] : []),
            ].join(" ");
            const body = item.status === "ok" ? (item.summary ?? "(无摘要)") : (item.error ?? "(执行失败)");
            return `  <scout_item ${iAttrs}>\n${body}\n  </scout_item>`;
          })
          .join("\n");
        return `<scout_batch ${bAttrs}>\n${itemBlocks}\n</scout_batch>`;
      })
      .join("\n\n");

    const wakePrompt = [
      `<scout_results bot=${JSON.stringify(bot.name)} count=${JSON.stringify(String(batches.length))}>`,
      batchBlocks,
      `</scout_results>`,
    ].join("\n");

    const totalItems = batches.reduce((acc, b) => acc + b.total, 0);
    const task = (async () => {
      try {
        await Promise.resolve();
        const slot = this.getOrCreateSlot(botId);
        await slot.queue.catch(() => {});
        if (this.shuttingDown || this.isHubLockedFn()) return;
        const latestBot = this.store.getBot(botId);
        if (!latestBot || !latestBot.enabled) return;
        await this.dispatchPrompt(botId, wakePrompt, "scout", "hub-scout", undefined, undefined, {
          displayText: `[并发代码快筛回传 · ${batches.length} 批 / ${totalItems} 项]`,
          statusLabel: `并发快筛已完成（${totalItems} 项），正在汇总结果…`,
          eventKind: "notice",
          wakeSource: "scout",
          sourceMeta: {
            batchId: batches[0]?.batchId,
            count: totalItems,
          },
        });
      } catch (err) {
        this.logErr(`快筛批次异步回调唤醒 Bot ${botId} 失败: ${String(err)}`, {
          module: "scout",
          botId,
        });
      }
    })();

    this.mailboxWakePromises.add(task);
    void task.finally(() => {
      this.mailboxWakePromises.delete(task);
    });
  }

  findWorkspaceWechatBot(workspaceId: string, preferredBotId?: string): BotRecord | null {
    if (preferredBotId) {
      const preferred = this.store.getBot(preferredBotId);
      if (preferred && preferred.workspaceId === workspaceId && this.getWechatNotifyTarget(preferred.id)) {
        return preferred;
      }
    }
    const wsBots = this.store.listBots(workspaceId);
    const leaderWithWx = wsBots.find((b) => b.tier === "leader" && Boolean(this.getWechatNotifyTarget(b.id)));
    if (leaderWithWx) return leaderWithWx;
    return wsBots.find((b) => Boolean(this.getWechatNotifyTarget(b.id))) ?? null;
  }

  getWechatNotifyTarget(botId: string): {
    baseUrl: string;
    token: string;
    toUserId: string;
    contextToken: string;
  } | null {
    const account = this.store.getWechatAccount(botId);
    if (!account?.token || !account.baseUrl) return null;
    const last = this.slots.get(botId)?.wechat?.getLastContext();
    const toUserId = last?.senderId || account.userId;
    if (!toUserId) return null;
    return {
      baseUrl: account.baseUrl,
      token: account.token,
      toUserId,
      contextToken: last?.contextToken || "",
    };
  }

  async interruptBot(botId: string): Promise<boolean> {
    this.scout.onBotStopped(botId);
    this.abortMailboxWaitersForBot(botId);
    this.cancelPendingTaskRetriesForBot(botId);

    const slot = this.slots.get(botId);
    if (slot) {
      slot.interruptGeneration++;
    }
    const hadActiveOrPending = Boolean(slot?.activeTurn) || (slot?.pendingDispatches ?? 0) > 0;
    if (slot?.activeTurn) {
      slot.activeTurn.stopping = true;
      slot.activeTurn.interruptedByUser = true;
      this.emitBotEvent(botId, {
        type: "turn_stopping",
        botId,
        turnId: slot.activeTurn.botMessageId,
      });
    }
    if (!slot?.adapter) return hadActiveOrPending;
    await slot.adapter.interrupt();
    return true;
  }

  // ── Per-Bot Channel Binding: WeChat QR, DingTalk, Feishu, DevTailor ───────

  async startWechatQr(botId: string): Promise<WechatQrSession> {
    if (!this.store.getBot(botId)) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    return await this.wechatQr.createQr(botId);
  }

  async pollWechatQr(botId: string, qrSessionId: string): Promise<WechatQrStatusResult> {
    const bot = this.store.getBot(botId);
    if (!bot) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    return await this.wechatQr.pollStatus(botId, qrSessionId, async (account) => {
      this.store.saveWechatAccount(botId, account);
      const slot = this.getOrCreateSlot(botId);
      slot.wechat?.stop();
      slot.wechat = null;
      if (bot.enabled) {
        slot.wechat = this.buildWechatRunner(botId);
        slot.wechat.start();
      }
    });
  }

  async bindDingTalkChannel(
    botId: string,
    input: { clientId: string; clientSecret: string; robotCode?: string; allowlist?: string[] },
  ): Promise<BotRuntimeView> {
    const bot = this.store.getBot(botId);
    if (!bot) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    this.store.saveDingTalkCredentials(botId, input);
    const slot = this.getOrCreateSlot(botId);
    if (slot.dingtalk) {
      await Promise.resolve(slot.dingtalk.stop()).catch(() => {});
      slot.dingtalk = null;
    }
    if (bot.enabled) {
      slot.dingtalk = this.buildDingTalkRunner(botId);
      await Promise.resolve(slot.dingtalk.start()).catch((err) => {
        this.logErr(`Bot ${botId} 钉钉启动失败: ${String(err)}`, { botId, channel: "dingtalk" });
      });
    }
    return this.getBotView(botId)!;
  }

  async bindFeishuChannel(
    botId: string,
    input: { appId: string; appSecret: string; domain?: "feishu" | "lark"; allowlist?: string[] },
  ): Promise<BotRuntimeView> {
    const bot = this.store.getBot(botId);
    if (!bot) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    this.store.saveFeishuCredentials(botId, input);
    const slot = this.getOrCreateSlot(botId);
    if (slot.feishu) {
      await Promise.resolve(slot.feishu.stop()).catch(() => {});
      slot.feishu = null;
    }
    if (bot.enabled) {
      slot.feishu = this.buildFeishuRunner(botId);
      await Promise.resolve(slot.feishu.start()).catch((err) => {
        this.logErr(`Bot ${botId} 飞书启动失败: ${String(err)}`, { botId, channel: "feishu" });
      });
    }
    return this.getBotView(botId)!;
  }

  updateChannelAllowlist(
    botId: string,
    channel: Exclude<BotChannelType, "devtailor">,
    allowlist: string[],
  ): BotRuntimeView {
    if (!this.store.getBot(botId)) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    this.store.setChannelAllowlist(botId, channel, allowlist);
    return this.getBotView(botId)!;
  }

  generateDevTailorPairCode(botId: string, port = 34781, hostOverride?: string): ActivePairCode {
    return this.store.generateDevTailorPairCode(botId, port, hostOverride);
  }

  async unbindChannel(botId: string, type: BotChannelType): Promise<BotRuntimeView> {
    if (!this.store.getBot(botId)) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);

    const slot = this.slots.get(botId);
    if (type === "wechat" && slot?.wechat) {
      slot.wechat.stop();
      slot.wechat = null;
    } else if (type === "dingtalk" && slot?.dingtalk) {
      await Promise.resolve(slot.dingtalk.stop()).catch(() => {});
      slot.dingtalk = null;
    } else if (type === "feishu" && slot?.feishu) {
      await Promise.resolve(slot.feishu.stop()).catch(() => {});
      slot.feishu = null;
    }
    this.store.clearChannel(botId, type);
    return this.getBotView(botId)!;
  }

  // ── View Builder (Sanitized, No Plaintext Secrets) ────────────────────────

  private buildView(bot: BotRecord): BotRuntimeView {
    const slot = this.slots.get(bot.id);
    const adapterHealth = slot?.adapter?.health();
    const parkedMeta = slot?.parkedAt ? slot.parkedMeta : undefined;

    let edgeHost: BotEdgeHostRuntimeView | undefined;
    let edgeFallbackStatus: BotRuntimeView["runtime"]["status"] | undefined;
    let edgeFallbackError: string | undefined;
    let edgeFallbackSessionId: string | undefined;
    let edgeFallbackModelId: string | undefined;
    let edgeFallbackAvailableModels: BotModelOption[] | undefined;

    if (bot.executionHost?.kind === "edge") {
      const edgeNodeId = bot.executionHost.nodeId;
      const edgeRemoteBotId = bot.executionHost.remoteBotId;
      const nodeView = this.edgeNodes.getNodeView(edgeNodeId);
      const matchedRemote = nodeView?.bots.find((b) => b.bot?.id === edgeRemoteBotId);
      const online = Boolean(nodeView?.online);
      const awaitingReconnect = Boolean(
        !online && slot?.awaitingEdgeReconnect && this.isWithinEdgeReconnectGraceWindow(),
      );
      edgeHost = {
        nodeId: edgeNodeId,
        nodeName: nodeView?.name || bot.executionHost.nodeLabel || edgeNodeId,
        remoteBotId: edgeRemoteBotId,
        online,
        ...(awaitingReconnect ? { reconnecting: true } : {}),
        ...(nodeView?.os ? { os: nodeView.os } : {}),
        ...(nodeView?.arch ? { arch: nodeView.arch } : {}),
        ...(nodeView?.gitEngine ? { gitEngine: nodeView.gitEngine } : {}),
      };
      if (!online) {
        if (awaitingReconnect) {
          edgeFallbackStatus = "starting";
          edgeFallbackError = undefined;
        } else {
          edgeFallbackStatus = "stopped";
          edgeFallbackError = "边缘设备离线";
        }
      } else if (matchedRemote) {
        const rs = matchedRemote.runtime?.status;
        edgeFallbackStatus =
          rs === "running" || rs === "starting" || rs === "stopped" || rs === "error"
            ? rs
            : "stopped";
        edgeFallbackError = matchedRemote.runtime?.lastError;
        edgeFallbackSessionId = matchedRemote.runtime?.sessionId;
        edgeFallbackModelId = matchedRemote.runtime?.currentModelId;
        if (Array.isArray(matchedRemote.runtime?.availableModels) && matchedRemote.runtime.availableModels.length > 0) {
          edgeFallbackAvailableModels = matchedRemote.runtime.availableModels;
        }
      }
    }

    const isAwaitingEdgeReconnect = Boolean(edgeHost?.reconnecting);
    const runtimeStatus: BotRuntimeView["runtime"]["status"] = !bot.enabled
      ? "stopped"
      : isAwaitingEdgeReconnect
        ? "starting"
        : adapterHealth
          ? adapterHealth.status
          : edgeFallbackStatus !== undefined
            ? edgeFallbackStatus
            : slot?.parkedAt
              ? "running"
              : slot?.lastError
                ? "error"
                : "stopped";

    const channels: BotChannelSummary[] = [];

    // 1. WeChat
    const wxAcc = this.store.getWechatAccount(bot.id);
    const wxStatus = slot?.wechat?.status;
    channels.push({
      type: "wechat",
      configured: Boolean(wxAcc),
      connected: Boolean(wxAcc && wxStatus?.connected),
      status: !wxAcc ? "unconfigured" : wxStatus?.lastError ? "error" : wxStatus?.connected ? "online" : "offline",
      summary: wxAcc ? `已扫码 (${wxAcc.accountId ? `${wxAcc.accountId.slice(0, 8)}…` : "独立账号"})` : "未扫码绑定",
      lastError: wxStatus?.lastError,
      allowlist: this.store.getChannelAllowlist(bot.id, "wechat"),
    });

    // 2. DingTalk
    const dtCreds = this.store.getDingTalkCredentials(bot.id);
    const dtStatus = slot?.dingtalk?.status;
    channels.push({
      type: "dingtalk",
      configured: Boolean(dtCreds),
      connected: Boolean(dtCreds && dtStatus?.connected),
      status: !dtCreds ? "unconfigured" : dtStatus?.lastError ? "error" : dtStatus?.connected ? "online" : "offline",
      summary: dtCreds ? `Stream 模式 (${dtCreds.clientId.slice(0, 10)}…)` : "未配置 Stream 机器人",
      lastError: dtStatus?.lastError,
      allowlist: this.store.getChannelAllowlist(bot.id, "dingtalk"),
    });

    // 3. Feishu
    const fsCreds = this.store.getFeishuCredentials(bot.id);
    const fsStatus = slot?.feishu?.status;
    channels.push({
      type: "feishu",
      configured: Boolean(fsCreds),
      connected: Boolean(fsCreds && fsStatus?.connected),
      status: !fsCreds ? "unconfigured" : fsStatus?.lastError ? "error" : fsStatus?.connected ? "online" : "offline",
      summary: fsCreds
        ? `${fsCreds.domain === "lark" ? "Lark" : "飞书"}长连接 (${fsCreds.appId.slice(0, 10)}…)`
        : "未配置专属应用",
      lastError: fsStatus?.lastError,
      allowlist: this.store.getChannelAllowlist(bot.id, "feishu"),
    });

    // 4. DevTailor
    const dtDevices = this.store.listDevTailorDevices(bot.id);
    channels.push({
      type: "devtailor",
      configured: dtDevices.length > 0,
      connected: dtDevices.length > 0 && bot.enabled,
      status: dtDevices.length > 0 ? (bot.enabled ? "online" : "offline") : "unconfigured",
      summary: dtDevices.length > 0 ? `已配对 ${dtDevices.length} 台设备（局域网对接码）` : "点击生成局域网对接码",
      pairedDevices: dtDevices,
    });

    const projectsState = this.store.getProjectsState(bot.id);
    const selectedDirs = this.store.getSelectedDirs(bot.id);
    const lockedWriteDirs = this.getLockedWriteDirs(bot.id).map((l) => l.dir);
    const unreadMailCount = this.store.countUnreadMailbox(bot.id);
    const effectiveCurrentModelId =
      adapterHealth?.currentModelId ?? edgeFallbackModelId ?? parkedMeta?.currentModelId;
    const effectiveAvailableModels = adapterHealth?.availableModels?.length
      ? adapterHealth.availableModels
      : edgeFallbackAvailableModels?.length
        ? edgeFallbackAvailableModels
        : parkedMeta?.availableModels;
    const effectivePromptCapabilities = adapterHealth?.promptCapabilities ?? parkedMeta?.promptCapabilities;
    const effectiveSupportsCompact =
      adapterHealth?.supportsCompact !== undefined
        ? adapterHealth.supportsCompact
        : parkedMeta?.supportsCompact;

    return {
      bot,
      runtime: {
        status: runtimeStatus,
        sessionId:
          adapterHealth?.sessionId ??
          edgeFallbackSessionId ??
          parkedMeta?.sessionId ??
          this.store.getSavedSessionId(bot.id),
        lastError: isAwaitingEdgeReconnect
          ? undefined
          : (adapterHealth?.lastError ?? edgeFallbackError ?? slot?.lastError),
        activeTurns: slot?.activeTurns ?? 0,
        ...(effectiveCurrentModelId ? { currentModelId: effectiveCurrentModelId } : {}),
        ...(effectiveAvailableModels?.length ? { availableModels: effectiveAvailableModels } : {}),
        ...(effectivePromptCapabilities ? { promptCapabilities: effectivePromptCapabilities } : {}),
        ...(slot?.contextUsage ?? adapterHealth?.contextUsage
          ? { contextUsage: slot?.contextUsage ?? adapterHealth?.contextUsage }
          : {}),
        ...(effectiveSupportsCompact !== undefined ? { supportsCompact: effectiveSupportsCompact } : {}),
        ...(lockedWriteDirs.length > 0 ? { lockedWriteDirs } : {}),
        unreadMailCount,
        ...(slot && slot.queuedMessages.length > 0 ? { queuedCount: slot.queuedMessages.length } : {}),
        ...(edgeHost ? { edgeHost } : {}),
      },
      projects: projectsState.projects,
      selectedProjectIds: projectsState.selectedProjectIds,
      selectedDirs,
      activeProjectId: projectsState.activeProjectId,
      channels,
    };
  }
}

let singletonManager: BotRuntimeManager | null = null;

export function getBotManager(): BotRuntimeManager {
  if (!singletonManager) {
    singletonManager = new BotRuntimeManager();
  }
  return singletonManager;
}
