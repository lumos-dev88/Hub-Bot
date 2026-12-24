/**
 * Forge Hub — Bot Runtime Manager
 *
 * Supervises each Bot's Agent Adapter + dedicated per-Bot channel runners,
 * enforces per-Bot FIFO prompt serialization, and guarantees clean teardown on exit.
 */

import crypto from "node:crypto";
import { readAuthToken } from "../config.js";
import { sendText } from "../channels/wechat-ilink.js";
import { stripMarkdown } from "../wechat-text-utils.js";
import { AcpAdapter, antigravityAcpSpec } from "./acp-adapter.js";
import { ClaudeAdapter } from "./claude-adapter.js";
import { CodexAdapter } from "./codex-adapter.js";
import { consumePendingPostRestartHook } from "./hub-restart.js";
import { BotStore, type ActivePairCode } from "./store.js";
import type {
  AcpHttpMcpServer,
  BotActiveTurnSnapshot,
  BotAgentAdapter,
  BotChannelSummary,
  BotChannelType,
  BotDraftInput,
  BotLiveToolState,
  BotMessageContext,
  BotMessageToolCall,
  BotRecord,
  BotRuntimeView,
  BotStreamEvent,
  NormalizedAgentEvent,
  PromptResult,
} from "./types.js";
import { BotWechatRunner, WechatQrManager, type WechatQrSession, type WechatQrStatusResult } from "./wechat-instance.js";

export type AdapterFactory = (bot: BotRecord) => BotAgentAdapter | null;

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
  internal?: boolean;
  statusLabel?: string;
  streamText: string;
  reasoningText: string;
  tools: BotMessageToolCall[];
  pendingTools: Map<string, PendingTurnTool>;
}

interface BotSlot {
  adapter: BotAgentAdapter | null;
  wechat: BotWechatRunner | null;
  queue: Promise<unknown>;
  activeTurns: number;
  activeTurn: ActiveChannelTurn | null;
  lastError?: string;
}

function buildBotMcpServers(botId: string): AcpHttpMcpServer[] {
  const port = Number(process.env.FORGE_HUB_PORT) || 9900;
  const token = readAuthToken();
  return [
    {
      type: "http",
      name: "forge-bot",
      url: `http://127.0.0.1:${port}/mcp/bots/${encodeURIComponent(botId)}`,
      headers: token ? [{ name: "Authorization", value: `Bearer ${token}` }] : [],
    },
  ];
}

export function defaultAdapterFactory(bot: BotRecord): BotAgentAdapter | null {
  if (bot.framework === "antigravity" && bot.frameworkConfig.mode !== "sidecar") {
    return new AcpAdapter(antigravityAcpSpec());
  }
  if (bot.framework === "claude-code") {
    return new ClaudeAdapter();
  }
  if (bot.framework === "codex") {
    return new CodexAdapter();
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
  private readonly slots = new Map<string, BotSlot>();
  private readonly eventListeners = new Map<string, Set<(ev: BotStreamEvent) => void>>();
  private readonly executedPostRestartJobs = new Set<string>();
  private readonly createAdapter: AdapterFactory;
  private readonly log: (msg: string) => void;
  private readonly logError: (msg: string) => void;
  private shuttingDown = false;

  constructor(opts?: {
    store?: BotStore;
    wechatQr?: WechatQrManager;
    createAdapter?: AdapterFactory;
    log?: (msg: string) => void;
    logError?: (msg: string) => void;
  }) {
    this.store = opts?.store ?? new BotStore();
    this.wechatQr = opts?.wechatQr ?? new WechatQrManager();
    this.createAdapter = opts?.createAdapter ?? defaultAdapterFactory;
    this.log = opts?.log ?? ((m) => console.error(`[bots] ${m}`));
    this.logError = opts?.logError ?? ((m) => console.error(`[bots] ERROR: ${m}`));
  }

  private getOrCreateSlot(botId: string): BotSlot {
    let slot = this.slots.get(botId);
    if (!slot) {
      slot = { adapter: null, wechat: null, queue: Promise.resolve(), activeTurns: 0, activeTurn: null };
      this.slots.set(botId, slot);
    }
    return slot;
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  async startEnabledBots(): Promise<void> {
    for (const bot of this.store.listBots()) {
      if (bot.enabled) {
        await this.startBot(bot.id).catch((err) => {
          this.logError(`启动 Bot ${bot.id} (${bot.name}) 失败: ${String(err)}`);
        });
      }
    }
    void this.runPendingPostRestartHook().catch((err) => {
      this.logError(`执行重启后自动续跑钩子失败: ${String(err)}`);
    });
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

    const bot = this.store.getBot(hook.botId);
    if (!bot || !bot.enabled) return false;

    const sendWx = opts?.sendWechatText ?? sendText;
    const wxTarget = hook.notifyWechat ?? this.getWechatNotifyTarget(hook.botId);
    let replySink: ((replyText: string) => Promise<void>) | undefined;
    if (hook.channel === "wechat" && wxTarget?.token && wxTarget.toUserId && wxTarget.baseUrl) {
      this.slots.get(hook.botId)?.wechat?.seedLastContext(wxTarget.toUserId, wxTarget.contextToken || "");
      replySink = async (replyText: string) => {
        const cleaned = stripMarkdown(replyText).trim();
        if (cleaned) {
          await sendWx(wxTarget.baseUrl, wxTarget.token, wxTarget.toUserId, cleaned, wxTarget.contextToken || "");
        }
      };
    }

    // Wait until the target Bot's adapter is ready (or attempt one clean start)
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
    const hookPrompt =
      `[系统中间态钩子 · post_restart_hook]\n${statusLine}\n\n请按以下重启后续跑指令继续执行并向用户汇报结果：\n${hook.resumePrompt}`;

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
        this.logError(`重启后续跑钩子第 ${attempt}/${maxAttempts} 次执行异常 (bot=${hook.botId}): ${String(err)}`);
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, retryDelayMs));
        }
      }
    }

    if (replySink) {
      await replySink(`Forge Hub 已重启，但自动续跑失败：${String(lastErr)}`).catch(() => {});
    }
    return false;
  }

  async startBot(botId: string): Promise<BotRuntimeView> {
    const bot = this.store.getBot(botId);
    if (!bot) throw new Error(`Bot 不存在: ${botId}`);

    if (!bot.enabled) {
      this.store.updateBot(botId, { enabled: true });
    }

    const slot = this.getOrCreateSlot(botId);
    slot.lastError = undefined;

    // Start Agent adapter (if supported in V1; unsupported frameworks stay ready-to-configure)
    if (!slot.adapter) {
      slot.adapter = this.createAdapter(bot);
    }
    if (slot.adapter && !slot.adapter.health().ok) {
      try {
        const activeProject = this.store.getActiveProject(bot.id);
        await slot.adapter.start({
          botId: bot.id,
          workingDir: activeProject.workingDir || bot.frameworkConfig.workingDir || "",
          config: bot.frameworkConfig,
          resumeSessionId: this.store.getSavedSessionId(bot.id, activeProject.id),
          mcpServers: buildBotMcpServers(bot.id),
          log: this.log,
          logError: this.logError,
        });
        const sid = slot.adapter.health().sessionId;
        if (sid) this.store.saveSessionId(bot.id, sid, activeProject.id);
      } catch (err) {
        slot.lastError = String(err);
        this.logError(`Bot ${bot.id} Agent 启动失败: ${slot.lastError}`);
      }
    }

    // Start per-Bot dedicated WeChat runner if account is bound
    if (this.store.getWechatAccount(botId)) {
      if (!slot.wechat) {
        slot.wechat = new BotWechatRunner(
          botId,
          this.store,
          async (senderId, text, replySink) => {
            await this.dispatchPrompt(botId, text, "wechat", senderId, undefined, replySink);
          },
          this.log,
          this.logError,
        );
      }
      slot.wechat.start();
    }

    return this.getBotView(botId)!;
  }

  async stopBot(botId: string, persistDisabled = true): Promise<BotRuntimeView | null> {
    const bot = this.store.getBot(botId);
    if (bot && persistDisabled && bot.enabled) {
      this.store.updateBot(botId, { enabled: false });
    }

    const slot = this.slots.get(botId);
    if (slot) {
      slot.wechat?.stop();
      slot.wechat = null;
      if (slot.adapter) {
        await slot.adapter.stop().catch((err) => {
          this.logError(`停止 Bot ${botId} Agent 失败: ${String(err)}`);
        });
        slot.adapter = null;
      }
    }

    return bot ? this.getBotView(botId) : null;
  }

  async stopAll(): Promise<void> {
    this.shuttingDown = true;
    const ids = [...this.slots.keys()];
    await Promise.all(ids.map((id) => this.stopBot(id, false)));
    this.slots.clear();
  }

  markRestartRequested(botId: string): void {
    const turn = this.slots.get(botId)?.activeTurn;
    if (turn) turn.restartRequested = true;
  }

  hasActiveTurn(botId: string): boolean {
    return (this.slots.get(botId)?.activeTurns ?? 0) > 0;
  }

  // ── CRUD Wrappers ─────────────────────────────────────────────────────────

  listBotViews(): BotRuntimeView[] {
    return this.store.listBots().map((bot) => this.buildView(bot));
  }

  getBotView(botId: string): BotRuntimeView | null {
    const bot = this.store.getBot(botId);
    return bot ? this.buildView(bot) : null;
  }

  async createBot(input: BotDraftInput): Promise<BotRuntimeView> {
    const record = this.store.createBot(input);
    if (record.enabled) {
      // Lazy-start agent on first prompt or explicit start? Start immediately if adapter available,
      // but never fail creation if CLI isn't ready yet.
      await this.startBot(record.id).catch((err) => {
        this.logError(`新建 Bot ${record.id} 自动启动失败: ${String(err)}`);
      });
    }
    return this.getBotView(record.id)!;
  }

  async updateBot(botId: string, patch: Partial<BotDraftInput>): Promise<BotRuntimeView> {
    const before = this.store.getBot(botId);
    if (!before) throw new Error(`Bot 不存在: ${botId}`);
    const updated = this.store.updateBot(botId, patch);

    const frameworkChanged =
      before.framework !== updated.framework ||
      JSON.stringify(before.frameworkConfig) !== JSON.stringify(updated.frameworkConfig);

    if (frameworkChanged && this.slots.has(botId)) {
      const { model: beforeModel, ...beforeRest } = before.frameworkConfig;
      const { model: afterModel, ...afterRest } = updated.frameworkConfig;
      const onlyModelChanged =
        before.framework === updated.framework &&
        beforeModel !== afterModel &&
        JSON.stringify(beforeRest) === JSON.stringify(afterRest);
      const slot = this.slots.get(botId);

      if (onlyModelChanged && afterModel?.trim() && slot?.adapter?.health().ok && slot.adapter.setModel) {
        try {
          await slot.adapter.setModel(afterModel.trim());
          return this.getBotView(botId)!;
        } catch (err) {
          this.logError(`Bot ${botId} 热切换模型失败，回落重启: ${String(err)}`);
        }
      }

      await this.stopBot(botId, false);
      if (updated.enabled) {
        await this.startBot(botId).catch((err) => {
          this.logError(`重启 Bot ${botId} 失败: ${String(err)}`);
        });
      }
    }
    return this.getBotView(botId)!;
  }

  async deleteBot(botId: string): Promise<boolean> {
    await this.stopBot(botId, false);
    this.slots.delete(botId);
    return this.store.deleteBot(botId);
  }

  // ── Per-Bot Multi-Project Management ──────────────────────────────────────

  private async syncAdapterToActiveProject(botId: string): Promise<void> {
    const bot = this.store.getBot(botId);
    const slot = this.slots.get(botId);
    if (!bot || !slot?.adapter || !slot.adapter.health().ok) return;

    const activeProject = this.store.getActiveProject(botId);
    if (slot.adapter.switchSession) {
      const switched = await slot.adapter.switchSession({
        cwd: activeProject.workingDir || bot.frameworkConfig.workingDir || "",
        resumeSessionId: this.store.getSavedSessionId(botId, activeProject.id),
        model: bot.frameworkConfig.model,
      });
      if (switched.sessionId) {
        this.store.saveSessionId(botId, switched.sessionId, activeProject.id);
      }
      return;
    }

    // Fallback for adapters without switchSession
    await this.stopBot(botId, false);
    if (bot.enabled) {
      await this.startBot(botId).catch((err) => {
        this.logError(`切换项目重启 Bot ${botId} 失败: ${String(err)}`);
      });
    }
  }

  async addProject(
    botId: string,
    input: { name?: string; workingDir: string; activate?: boolean },
  ): Promise<BotRuntimeView> {
    const created = this.store.addProject(botId, input);
    if (input.activate) {
      await this.syncAdapterToActiveProject(botId);
      this.emitBotEvent(botId, {
        type: "project_switched",
        botId,
        activeProjectId: created.activeProjectId,
        projects: created.projects,
      });
    }
    return this.getBotView(botId)!;
  }

  async updateProject(
    botId: string,
    projectId: string,
    patch: { name?: string; workingDir?: string },
  ): Promise<BotRuntimeView> {
    const updated = this.store.updateProject(botId, projectId, patch);
    if (updated.dirChanged && updated.activeProjectId === projectId) {
      await this.syncAdapterToActiveProject(botId);
    }
    this.emitBotEvent(botId, {
      type: "project_switched",
      botId,
      activeProjectId: updated.activeProjectId,
      projects: updated.projects,
    });
    return this.getBotView(botId)!;
  }

  async deleteProject(botId: string, projectId: string): Promise<BotRuntimeView> {
    const res = this.store.deleteProject(botId, projectId);
    if (res.activeChanged) {
      await this.syncAdapterToActiveProject(botId);
    }
    this.emitBotEvent(botId, {
      type: "project_switched",
      botId,
      activeProjectId: res.activeProjectId,
      projects: res.projects,
    });
    return this.getBotView(botId)!;
  }

  async switchProject(botId: string, projectId: string): Promise<BotRuntimeView> {
    const res = this.store.setActiveProject(botId, projectId);
    await this.syncAdapterToActiveProject(botId);
    const view = this.getBotView(botId)!;
    this.emitBotEvent(botId, {
      type: "project_switched",
      botId,
      activeProjectId: view.activeProjectId,
      projects: view.projects,
    });
    return view;
  }

  private async tryHandleProjectSlashCommand(
    botId: string,
    text: string,
    channelReplySink?: (replyText: string) => Promise<void> | void,
  ): Promise<PromptResult | null> {
    const trimmed = text.trim();
    if (/^\/(projects|p)$/i.test(trimmed)) {
      const { activeProjectId, projects } = this.store.getProjectsState(botId);
      const lines = projects.map((p, idx) => {
        const mark = p.id === activeProjectId ? "●" : "○";
        return `${mark} ${idx + 1}. ${p.name} (${p.workingDir || "~/"})`;
      });
      const reply = `当前项目列表（发 /use <编号或名称> 切换）：\n${lines.join("\n")}`;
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
        const reply = `未找到匹配项目「${query}」，发 /projects 查看完整列表。`;
        if (channelReplySink) await channelReplySink(reply);
        return { finalText: reply, stopReason: "command" };
      }
      await this.switchProject(botId, target.id);
      const reply = `已切换到项目「${target.name}」（${target.workingDir || "~/"}），后续对话将使用该项目的独立上下文。`;
      if (channelReplySink) await channelReplySink(reply);
      return { finalText: reply, stopReason: "command" };
    }

    return null;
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

  private emitBotEvent(botId: string, ev: BotStreamEvent): void {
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
      channel: turn.channel,
      text: turn.streamText,
      ...(turn.reasoningText ? { reasoning: turn.reasoningText } : {}),
      tools: liveTools,
      ...(turn.internal ? { internal: true } : {}),
      ...(turn.statusLabel ? { statusLabel: turn.statusLabel } : {}),
    };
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
      context?: BotMessageContext;
    },
  ): Promise<PromptResult> {
    const bot = this.store.getBot(botId);
    if (!bot) return Promise.reject(new Error(`Bot 不存在: ${botId}`));
    if (!bot.enabled) return Promise.reject(new Error(`Bot「${bot.name}」当前已暂停，请先启动`));

    const isInternal = Boolean(options?.internal);
    const statusLabel = options?.statusLabel;
    // 对齐 ops-server 通道协议：dashboard 是桌面 Web 主控制台（直接流式主输出）；
    // devtailor 侧边栏与 wechat 等均为外部通道，入站包 <channel> 标签，由 AI 显式调用 send_channel_reply
    // 发送精简人话总结/中途进度，完整细节留在主输出，绝不把整段主输出原文搬到外部通道。
    const isExternalChannel = channel !== "dashboard";
    const channelEvent = isInternal ? "post_restart_hook" : "message";
    const promptText = isExternalChannel
      ? `【${channel} 通道协议（Channel）】当前消息来自外部通道 ${channel}，并已挂载 send_channel_reply 工具。\n` +
        `- 硬性要求：凡是收到 <channel source="${channel}"> 标签，本轮结束前必须调用一次 send_channel_reply(text) 发送简短的人话总结（突出结论、状态或下一步），长任务中途也可按需调用汇报进度。\n` +
        `- 格式红线：严禁把原始终端输出、大段日志、整段代码或长表格整段搬进外部通道，完整细节留在主输出即可。\n\n` +
        `<channel source="${channel}" event="${channelEvent}">\n${text}\n</channel>`
      : text;

    const slot = this.getOrCreateSlot(botId);
    const run = async (): Promise<PromptResult> => {
      if (!isInternal) {
        const cmdResult = await this.tryHandleProjectSlashCommand(botId, text, channelReplySink);
        if (cmdResult) {
          onEvent?.({ type: "done", finalText: cmdResult.finalText });
          return cmdResult;
        }
      }

      const activeProject = this.store.getActiveProject(botId);
      const projectId = activeProject.id;
      slot.activeTurns++;
      const turn: ActiveChannelTurn = {
        channel,
        botMessageId: `m-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
        sink: channelReplySink,
        toolReplied: false,
        ...(isInternal ? { internal: true } : {}),
        ...(statusLabel ? { statusLabel } : {}),
        streamText: "",
        reasoningText: "",
        tools: [],
        pendingTools: new Map(),
      };
      slot.activeTurn = turn;
      if (isInternal) {
        // 中间态钩子（如重启后自动续跑）不写入用户消息历史、不向前端渲染用户气泡
        this.emitBotEvent(botId, {
          type: "turn_start",
          botId,
          channel,
          internal: true,
          ...(statusLabel ? { statusLabel } : {}),
        });
      } else {
        const storedText = options?.displayText !== undefined ? options.displayText : text;
        const userMessage = this.store.appendMessage(
          botId,
          {
            role: "user",
            channel,
            sender,
            text: storedText,
            ...(options?.context ? { context: options.context } : {}),
            meta: channel,
          },
          projectId,
        );
        this.emitBotEvent(botId, { type: "turn_start", botId, channel, userMessage });
      }

      const handleEvent = (ev: NormalizedAgentEvent): void => {
        if (ev.type === "delta" && ev.text) {
          turn.streamText += ev.text;
          this.emitBotEvent(botId, { type: "delta", botId, text: ev.text });
        } else if (ev.type === "reasoning_delta" && ev.text) {
          turn.reasoningText += ev.text;
          this.emitBotEvent(botId, { type: "reasoning_delta", botId, text: ev.text });
        } else if (ev.type === "tool_start") {
          turn.pendingTools.set(ev.toolId, {
            toolId: ev.toolId,
            name: ev.name,
            startedAt: Date.now(),
          });
          this.emitBotEvent(botId, { type: "tool_start", botId, toolId: ev.toolId, name: ev.name });
        } else if (ev.type === "tool_end") {
          const pending = turn.pendingTools.get(ev.toolId);
          turn.pendingTools.delete(ev.toolId);
          const durationMs = ev.durationMs ?? (pending ? Math.max(0, Date.now() - pending.startedAt) : undefined);
          const toolName = pending?.name ?? ev.toolId;
          turn.tools.push({
            toolId: ev.toolId,
            name: toolName,
            status: ev.ok ? "done" : "error",
            ...(pending?.summary ? { summary: pending.summary } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
          });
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
        for (const pending of turn.pendingTools.values()) {
          turn.tools.push({
            toolId: pending.toolId,
            name: pending.name,
            status: fallbackStatus,
            ...(pending.summary ? { summary: pending.summary } : {}),
            durationMs: Math.max(0, Date.now() - pending.startedAt),
          });
        }
        turn.pendingTools.clear();
      };

      try {
        if (!slot.adapter) {
          slot.adapter = this.createAdapter(bot);
        }
        if (!slot.adapter) {
          throw new Error(`框架 ${bot.framework} 的运行时适配器将在下一期接入`);
        }
        if (!slot.adapter.health().ok) {
          await slot.adapter.start({
            botId: bot.id,
            workingDir: activeProject.workingDir || bot.frameworkConfig.workingDir || "",
            config: bot.frameworkConfig,
            resumeSessionId: this.store.getSavedSessionId(bot.id, projectId),
            mcpServers: buildBotMcpServers(bot.id),
            log: this.log,
            logError: this.logError,
          });
          const sid = slot.adapter.health().sessionId;
          if (sid) this.store.saveSessionId(bot.id, sid, projectId);
        }
        const res = await slot.adapter.sendPrompt({ text: promptText, channel, sender }, handleEvent);
        flushPendingTools("done");
        if (res.sessionId) this.store.saveSessionId(bot.id, res.sessionId, projectId);

        // Web 控制台始终保留完整主输出（对齐 Sant：工具调用收在 tools 工具条中，主回复作为正式气泡）；
        // 仅当主输出为空且确实有工具调用时，保留空 text + tools 供前端渲染工具条，避免多出「(空回复)」。
        // 先落库再推送（Write-Before-Push），复用 turn.botMessageId 保证 WS 气泡与历史记录同 ID。
        const finalText = res.finalText?.trim() ? res.finalText : (turn.tools.length > 0 ? "" : "(空回复)");
        const botMessage = this.store.appendMessage(
          botId,
          {
            id: turn.botMessageId,
            role: "bot",
            channel,
            sender: bot.name,
            text: finalText,
            ...(turn.reasoningText.trim() ? { reasoning: turn.reasoningText.trim() } : {}),
            meta: `${bot.framework}${channel ? ` · ${channel}` : ""}`,
            ...(turn.tools.length > 0 ? { tools: turn.tools } : {}),
          },
          projectId,
        );
        // Fallback: if this turn came from an external channel and the model forgot to call
        // send_channel_reply, automatically send finalText with the persisted botMessage.id.
        if (turn.sink && !turn.toolReplied && res.finalText?.trim()) {
          await turn.sink(res.finalText.trim(), botMessage.id);
        }
        slot.lastError = undefined;
        this.emitBotEvent(botId, { type: "turn_end", botId, botMessage });
        return res;
      } catch (err) {
        const errText = String(err);
        const isExpectedShutdown =
          (this.shuttingDown || Boolean(turn.restartRequested)) &&
          (this.shuttingDown || /ACP adapter stopped/i.test(errText));
        if (isExpectedShutdown) {
          flushPendingTools("done");
          const finalText = turn.streamText.trim() || "Hub 正在重启，重启完成后会自动恢复。";
          const botMessage = this.store.appendMessage(botId, {
            role: "bot",
            channel,
            sender: bot.name,
            text: finalText,
            ...(turn.reasoningText.trim() ? { reasoning: turn.reasoningText.trim() } : {}),
            meta: `${bot.framework}${channel ? ` · ${channel}` : ""}`,
            ...(turn.tools.length > 0 ? { tools: turn.tools } : {}),
          });
          slot.lastError = undefined;
          this.emitBotEvent(botId, { type: "turn_end", botId, botMessage });
          return { finalText, sessionId: slot.adapter?.health().sessionId };
        }
        flushPendingTools("error");
        slot.lastError = errText;
        this.emitBotEvent(botId, { type: "error", botId, code: "BOT_ERROR", message: slot.lastError });
        const botMessage = this.store.appendMessage(botId, {
          role: "bot",
          channel,
          sender: bot.name,
          text: `执行失败：${slot.lastError}`,
          ...(turn.reasoningText.trim() ? { reasoning: turn.reasoningText.trim() } : {}),
          meta: "error",
          ...(turn.tools.length > 0 ? { tools: turn.tools } : {}),
        });
        this.emitBotEvent(botId, { type: "turn_end", botId, botMessage });
        throw err;
      } finally {
        if (slot.activeTurn === turn) slot.activeTurn = null;
        slot.activeTurns = Math.max(0, slot.activeTurns - 1);
      }
    };

    const next = slot.queue.then(run, run);
    slot.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  async deliverToolReply(botId: string, text: string): Promise<{ delivered: boolean; note: string }> {
    const bot = this.store.getBot(botId);
    if (!bot) throw new Error(`Bot 不存在: ${botId}`);
    const slot = this.slots.get(botId);
    const turn = slot?.activeTurn;

    const recordChannelSendTool = (targetTurn: ActiveChannelTurn): void => {
      // If the adapter already emitted a tool_start for send_channel_reply, enrich it with summary
      // so we don't duplicate the tool step in the Web tool bar.
      for (const pending of targetTurn.pendingTools.values()) {
        if (/send_channel_reply/i.test(pending.name) && !pending.summary) {
          pending.summary = text;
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

    if (turn?.sink) {
      await turn.sink(text, turn.botMessageId);
      turn.toolReplied = true;
      recordChannelSendTool(turn);
      return { delivered: true, note: `已通过 ${turn.channel} 渠道发送回复` };
    }

    if (turn) {
      turn.toolReplied = true;
      recordChannelSendTool(turn);
      return { delivered: false, note: "当前无外部渠道上下文，已记录到本轮工具流" };
    }

    // Outside any active turn: append a standalone tool-only record
    this.store.appendMessage(botId, {
      role: "bot",
      channel: "dashboard",
      sender: bot.name,
      text: "",
      meta: `${bot.framework} · dashboard`,
      tools: [
        {
          toolId: "channel-send-1",
          name: "send_channel_reply",
          status: "done",
          summary: text,
        },
      ],
    });
    return { delivered: false, note: "当前无外部渠道上下文，回复已记录到控制台时间线" };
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
    const slot = this.slots.get(botId);
    if (!slot?.adapter) return false;
    await slot.adapter.interrupt();
    return true;
  }

  // ── Per-Bot Channels: WeChat QR, DevTailor Pair Code, Credentials ─────────

  async startWechatQr(botId: string): Promise<WechatQrSession> {
    if (!this.store.getBot(botId)) throw new Error(`Bot 不存在: ${botId}`);
    return await this.wechatQr.createQr(botId);
  }

  async pollWechatQr(botId: string, qrSessionId: string): Promise<WechatQrStatusResult> {
    const bot = this.store.getBot(botId);
    if (!bot) throw new Error(`Bot 不存在: ${botId}`);
    return await this.wechatQr.pollStatus(botId, qrSessionId, async (account) => {
      this.store.saveWechatAccount(botId, account);
      const slot = this.getOrCreateSlot(botId);
      slot.wechat?.stop();
      slot.wechat = null;
      if (bot.enabled) {
        slot.wechat = new BotWechatRunner(
          botId,
          this.store,
          async (senderId, text, replySink) => {
            await this.dispatchPrompt(botId, text, "wechat", senderId, undefined, replySink);
          },
          this.log,
          this.logError,
        );
        slot.wechat.start();
      }
    });
  }

  generateDevTailorPairCode(botId: string, port = 34781, hostOverride?: string): ActivePairCode {
    return this.store.generateDevTailorPairCode(botId, port, hostOverride);
  }

  bindChannelCredentials(botId: string, type: "feishu" | "telegram", creds: Record<string, string>): BotRuntimeView {
    if (!this.store.getBot(botId)) throw new Error(`Bot 不存在: ${botId}`);
    this.store.saveChannelCredentials(botId, type, creds);
    return this.getBotView(botId)!;
  }

  unbindChannel(botId: string, type: BotChannelType): BotRuntimeView {
    if (!this.store.getBot(botId)) throw new Error(`Bot 不存在: ${botId}`);
    const slot = this.slots.get(botId);
    if (type === "wechat" && slot?.wechat) {
      slot.wechat.stop();
      slot.wechat = null;
    }
    this.store.clearChannel(botId, type);
    return this.getBotView(botId)!;
  }

  // ── View Builder (Sanitized, No Plaintext Secrets) ────────────────────────

  private buildView(bot: BotRecord): BotRuntimeView {
    const slot = this.slots.get(bot.id);
    const adapterHealth = slot?.adapter?.health();

    const runtimeStatus: BotRuntimeView["runtime"]["status"] = !bot.enabled
      ? "stopped"
      : adapterHealth
        ? adapterHealth.status
        : slot?.lastError
          ? "error"
          : "stopped";

    const channels: BotChannelSummary[] = [];

    // WeChat
    const wxAcc = this.store.getWechatAccount(bot.id);
    const wxStatus = slot?.wechat?.status;
    channels.push({
      type: "wechat",
      configured: Boolean(wxAcc),
      connected: Boolean(wxAcc && wxStatus?.connected),
      status: !wxAcc
        ? "unconfigured"
        : wxStatus?.lastError
          ? "error"
          : wxStatus?.connected
            ? "online"
            : "offline",
      summary: wxAcc
        ? `已扫码 (${wxAcc.accountId ? `${wxAcc.accountId.slice(0, 8)}…` : "独立账号"})`
        : "未扫码绑定",
      lastError: wxStatus?.lastError,
    });

    // DevTailor
    const dtDevices = this.store.listDevTailorDevices(bot.id);
    channels.push({
      type: "devtailor",
      configured: dtDevices.length > 0,
      connected: dtDevices.length > 0 && bot.enabled,
      status: dtDevices.length > 0 ? (bot.enabled ? "online" : "offline") : "unconfigured",
      summary: dtDevices.length > 0 ? `已配对 ${dtDevices.length} 台设备（局域网对接码）` : "点击生成局域网对接码",
      pairedDevices: dtDevices,
    });

    // Feishu
    const feishuCreds = this.store.getChannelCredentials(bot.id, "feishu");
    channels.push({
      type: "feishu",
      configured: Boolean(feishuCreds),
      connected: false,
      status: feishuCreds ? "offline" : "unconfigured",
      summary: feishuCreds?.appId
        ? `已配置 (${feishuCreds.appId.slice(0, 8)}…)`
        : "未配置专属应用",
    });

    // Telegram
    const tgCreds = this.store.getChannelCredentials(bot.id, "telegram");
    channels.push({
      type: "telegram",
      configured: Boolean(tgCreds),
      connected: false,
      status: tgCreds ? "offline" : "unconfigured",
      summary: tgCreds?.botToken ? "已配置专属 Bot Token" : "未配置专属 Bot",
    });

    const projectsState = this.store.getProjectsState(bot.id);
    return {
      bot,
      runtime: {
        status: runtimeStatus,
        sessionId: adapterHealth?.sessionId ?? this.store.getSavedSessionId(bot.id, projectsState.activeProjectId),
        lastError: adapterHealth?.lastError ?? slot?.lastError,
        activeTurns: slot?.activeTurns ?? 0,
        ...(adapterHealth?.currentModelId ? { currentModelId: adapterHealth.currentModelId } : {}),
        ...(adapterHealth?.availableModels?.length ? { availableModels: adapterHealth.availableModels } : {}),
      },
      projects: projectsState.projects,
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
