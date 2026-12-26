/**
 * Forge Hub — Generic ACP (Agent Client Protocol) Adapter
 *
 * Inspired by stablyai/orca's AcpAgentConnection + AcpLaunchSpec:
 * Speaks standard ACP v1 JSON-RPC 2.0 over newline-delimited stdio,
 * supporting Antigravity (`agy acp`), OpenCode (`opencode acp`), Gemini, etc.
 */

import type { Subprocess } from "bun";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveExtraPath } from "../core/env.js";
import { createLogger } from "../core/logger.js";
import {
  awaitWithBoundedTimeout,
  DETACHED_PROCESS_GROUP,
  terminateProcessTree,
} from "../core/managed-subprocess.js";
import { MAX_CHAT_IMAGE_BYTES } from "../bots/bot-media.js";
import type {
  AcpPromptCapabilities,
  AdapterHealth,
  AdapterStartContext,
  AgentFrameworkId,
  BotAgentAdapter,
  BotContextUsage,
  BotFrameworkConfig,
  BotModelOption,
  NormalizedAgentEvent,
  PromptInput,
  PromptResult,
} from "../bots/types.js";

export interface AcpLaunchSpec {
  framework: AgentFrameworkId;
  command: string;
  args: (config: BotFrameworkConfig) => string[];
  env?: Record<string, string>;
  promptTimeoutMs?: number;
  maxPromptDurationMs?: number;
  maxStdoutLineBytes?: number;
  stderrTouchThrottleMs?: number;
  stopGraceMs?: number;
  /** Context ratio (used/window) above which quiet-period compaction grace applies (default 0.75). */
  highContextRatioThreshold?: number;
  /** Multiplier applied to prompt idle timeout while above highContextRatioThreshold (default 2). */
  highContextGraceMultiplier?: number;
  /** Quiet-period interval before emitting a non-intrusive compacting_suspected status hint (default 20_000ms). */
  highContextQuietHeartbeatMs?: number;
}

const acpLogger = createLogger({ module: "acp-adapter" });
const MAX_ACP_STDOUT_LINE_BYTES = 8 * 1024 * 1024;
const STDERR_TOUCH_THROTTLE_MS = 5_000;
const ACP_STDIN_EOF_GRACE_MS = 500;
const ACP_STOP_GRACE_MS = 2_000;
const ACP_KILL_GRACE_MS = 2_000;
const COMPACTION_CLIFF_MIN_PREV_TOKENS = 16_000;
const COMPACTION_CLIFF_DROP_RATIO = 0.6;
const HIGH_CONTEXT_RATIO_THRESHOLD = 0.75;
const HIGH_CONTEXT_IDLE_GRACE_MULTIPLIER = 2;
const HIGH_CONTEXT_QUIET_HEARTBEAT_MS = 20_000;

const SEALED_ENV_KEYS = [
  "ANTIGRAVITY_CONVERSATION_ID",
  "ANTIGRAVITY_ROOT_CONVERSATION_ID",
  "ANTIGRAVITY_TRAJECTORY_ID",
  "ANTIGRAVITY_LS_ADDRESS",
  "ANTIGRAVITY_CSRF_TOKEN",
  "CLAUDECODE",
  "CLAUDE_CODE_SSE_PORT",
];

const LOGIN_SHELL_PATH_MARKER = "__FH_PATH__";
let cachedLoginShellPath: string | null = null;

/**
 * Probe the user's login shell PATH once per process so launchd/systemd daemons
 * inherit nvm/volta/fnm/mise/bun/~/.local/bin and any custom user PATH entries
 * without hardcoding machine-specific locations.
 */
function probeLoginShellPath(): string {
  if (cachedLoginShellPath !== null) return cachedLoginShellPath;
  if (process.platform === "win32") {
    cachedLoginShellPath = "";
    return "";
  }
  const shell = process.env.SHELL || "/bin/zsh";
  const markerCmd = `printf '${LOGIN_SHELL_PATH_MARKER}%s${LOGIN_SHELL_PATH_MARKER}' "$PATH"`;
  for (const flags of [["-ilc", markerCmd], ["-lc", markerCmd]]) {
    try {
      const res = Bun.spawnSync([shell, ...flags], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        timeout: 2_000,
      });
      if (res.exitCode === 0) {
        const out = res.stdout.toString();
        const start = out.indexOf(LOGIN_SHELL_PATH_MARKER);
        const end = start >= 0 ? out.indexOf(LOGIN_SHELL_PATH_MARKER, start + LOGIN_SHELL_PATH_MARKER.length) : -1;
        if (start >= 0 && end > start) {
          const probed = out.slice(start + LOGIN_SHELL_PATH_MARKER.length, end).trim();
          if (probed) {
            cachedLoginShellPath = probed;
            return probed;
          }
        }
      }
    } catch {
      // Fall through to next flag / fallback paths
    }
  }
  cachedLoginShellPath = "";
  return "";
}

export function buildUniversalPath(basePath?: string): string {
  const sep = process.platform === "win32" ? ";" : ":";
  const seen = new Set<string>();
  const parts: string[] = [];
  const addList = (raw?: string) => {
    if (!raw) return;
    for (const entry of raw.split(sep)) {
      const trimmed = entry.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      parts.push(trimmed);
    }
  };

  addList(resolveExtraPath());
  addList(basePath ?? process.env.PATH);
  addList(probeLoginShellPath());
  if (process.platform !== "win32") {
    const home = os.homedir();
    addList([
      path.join(home, ".local", "bin"),
      path.join(home, ".bun", "bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
    ].join(sep));
  }
  return parts.join(sep);
}

export function sealChildEnv(extra: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !SEALED_ENV_KEYS.includes(k)) {
      out[k] = v;
    }
  }
  out.PATH = buildUniversalPath(out.PATH);
  return { ...out, ...extra };
}

export function resolveWorkingDir(raw?: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) return os.homedir();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/")) return path.join(os.homedir(), trimmed.slice(2));
  return path.resolve(trimmed);
}

export function verifyExecutable(
  command: string,
): { ok: true; resolvedPath: string } | { ok: false; error: string } {
  const trimmed = command.trim();
  const errMsg = `未找到可执行命令 "${command}"，请确认已安装对应 CLI 并加入 PATH`;
  if (!trimmed) {
    return { ok: false, error: errMsg };
  }

  const hasPathSep = trimmed.includes("/") || (process.platform === "win32" && trimmed.includes("\\"));
  if (path.isAbsolute(trimmed) || hasPathSep) {
    const candidate = trimmed.startsWith("~/")
      ? path.join(os.homedir(), trimmed.slice(2))
      : path.resolve(trimmed);
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isDirectory()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return { ok: true, resolvedPath: candidate };
      }
    } catch {
      // Fall through to unified diagnostic error
    }
    return { ok: false, error: errMsg };
  }

  const found = Bun.which(trimmed, { PATH: buildUniversalPath() });
  if (found) {
    return { ok: true, resolvedPath: found };
  }
  return { ok: false, error: errMsg };
}

export function resolveExecutable(name: string): string {
  if (!name || path.isAbsolute(name)) return name;
  return Bun.which(name, { PATH: buildUniversalPath() }) || name;
}

export function antigravityAcpSpec(commandOverride?: string): AcpLaunchSpec {
  return {
    framework: "antigravity",
    command: commandOverride || "agy",
    args: (cfg) => [
      "acp",
      ...(cfg.skipPermissions ? ["--dangerously-skip-permissions"] : []),
    ],
    env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
  };
}

interface PendingRpc {
  method: string;
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  touch?: () => void;
}

const RPC_INIT_TIMEOUT_MS = 20_000;
const RPC_PROMPT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const RPC_PROMPT_MAX_TOTAL_MS = 4 * 60 * 60 * 1000;

class AcpRpcTimeoutError extends Error {
  constructor(method: string, timeoutMs: number) {
    super(`ACP RPC ${method} timed out after ${timeoutMs}ms`);
    this.name = "AcpRpcTimeoutError";
  }
}

export class AcpAdapter implements BotAgentAdapter {
  readonly framework: AgentFrameworkId;
  private proc: Subprocess<"pipe", "pipe", "pipe"> | null = null;
  private startPromise: Promise<void> | null = null;
  private status: AdapterHealth["status"] = "stopped";
  private sessionId: string | undefined;
  private loadedSessions = new Set<string>();
  private currentModelId: string | undefined;
  private availableModels: BotModelOption[] | undefined;
  private promptCapabilities: AcpPromptCapabilities | undefined;
  private supportsCompact: boolean | undefined;
  private contextUsage: BotContextUsage | undefined;
  private knownContextWindowTokens: number | undefined;
  private lastObservedUsedTokens: number | undefined;
  private compactionUsageIsStale = false;
  private lastContentActivityAt = 0;
  private lastError: string | undefined;
  private resolvedCommand: string | undefined;
  private nextRpcId = 1;
  private pending = new Map<number, PendingRpc>();
  private activePromptListener: ((ev: NormalizedAgentEvent) => void) | null = null;
  private activePromptBuffer = "";
  private ctx: AdapterStartContext | null = null;

  constructor(private readonly spec: AcpLaunchSpec) {
    this.framework = spec.framework;
  }

  health(): AdapterHealth {
    return {
      ok: this.status === "running",
      status: this.status,
      sessionId: this.sessionId,
      lastError: this.lastError,
      ...(this.currentModelId ? { currentModelId: this.currentModelId } : {}),
      ...(this.availableModels?.length ? { availableModels: this.availableModels } : {}),
      ...(this.promptCapabilities ? { promptCapabilities: { ...this.promptCapabilities } } : {}),
      ...(this.contextUsage ? { contextUsage: { ...this.contextUsage } } : {}),
      ...(this.supportsCompact !== undefined ? { supportsCompact: this.supportsCompact } : {}),
    };
  }

  async start(ctx: AdapterStartContext): Promise<void> {
    if (this.proc && this.status === "running") return;
    if (this.startPromise) return this.startPromise;
    const starting = this.doStart(ctx).finally(() => {
      if (this.startPromise === starting) {
        this.startPromise = null;
      }
    });
    this.startPromise = starting;
    return starting;
  }

  private async doStart(ctx: AdapterStartContext): Promise<void> {
    this.ctx = ctx;
    this.status = "starting";
    this.lastError = undefined;

    const checked = verifyExecutable(this.spec.command);
    if (!checked.ok) {
      this.status = "error";
      this.lastError = checked.error;
      ctx.logError(checked.error);
      throw new Error(checked.error);
    }
    this.resolvedCommand = checked.resolvedPath;

    const cwd = resolveWorkingDir(ctx.workingDir || ctx.config.workingDir);
    const args = this.spec.args(ctx.config);
    const env = sealChildEnv(this.spec.env);

    ctx.log(`[acp:${this.framework}] spawning ${this.resolvedCommand} ${args.join(" ")} (cwd=${cwd})`);
    const proc = Bun.spawn([this.resolvedCommand, ...args], {
      cwd,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      detached: DETACHED_PROCESS_GROUP,
    });
    this.proc = proc;

    this.pumpStdout(proc);
    this.pumpStderr(proc);
    this.watchExit(proc);

    try {
      this.promptCapabilities = undefined;
      this.supportsCompact = undefined;
      this.contextUsage = undefined;
      this.knownContextWindowTokens = undefined;
      this.compactionUsageIsStale = false;
      const initRes = (await this.rpcCall(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "forge-hub", version: "0.2.0" },
        },
        RPC_INIT_TIMEOUT_MS,
      )) as Record<string, unknown> | undefined;

      const agentCaps = (initRes?.agentCapabilities ?? initRes?.agent_capabilities) as
        | Record<string, unknown>
        | undefined;
      const rawPromptCaps = (agentCaps?.promptCapabilities ?? agentCaps?.prompt_capabilities) as
        | Record<string, unknown>
        | undefined;
      if (rawPromptCaps && typeof rawPromptCaps === "object") {
        const caps: AcpPromptCapabilities = {};
        if (typeof rawPromptCaps.image === "boolean") caps.image = rawPromptCaps.image;
        if (typeof rawPromptCaps.audio === "boolean") caps.audio = rawPromptCaps.audio;
        const embedded = rawPromptCaps.embeddedContext ?? rawPromptCaps.embedded_context;
        if (typeof embedded === "boolean") caps.embeddedContext = embedded;
        if (Object.keys(caps).length > 0) {
          this.promptCapabilities = caps;
        }
      }

      const mcpServers = ctx.mcpServers ?? [];
      type AcpSessionResp = {
        sessionId?: string;
        models?: {
          currentModelId?: string;
          availableModels?: Array<{ modelId?: string; name?: string }>;
        };
      };
      let sessRes: AcpSessionResp | null = null;
      if (ctx.resumeSessionId) {
        try {
          sessRes = (await this.rpcCall(
            "session/resume",
            { sessionId: ctx.resumeSessionId, cwd, mcpServers },
            RPC_INIT_TIMEOUT_MS,
          )) as AcpSessionResp;
        } catch (resumeErr) {
          ctx.log(`[acp:${this.framework}] resume 失败，回落新建会话: ${String(resumeErr)}`);
        }
      }

      if (!sessRes?.sessionId) {
        sessRes = (await this.rpcCall(
          "session/new",
          { cwd, mcpServers },
          RPC_INIT_TIMEOUT_MS,
        )) as AcpSessionResp;
      }

      if (this.proc !== proc) {
        throw new Error("ACP adapter stopped during startup");
      }

      this.sessionId = sessRes?.sessionId || ctx.resumeSessionId;
      if (this.sessionId) {
        this.loadedSessions.add(this.sessionId);
      }
      if (sessRes?.models?.availableModels?.length) {
        this.availableModels = sessRes.models.availableModels
          .filter((m): m is { modelId: string; name?: string } => typeof m?.modelId === "string" && Boolean(m.modelId))
          .map((m) => ({ modelId: m.modelId, name: m.name || m.modelId }));
      }
      if (typeof sessRes?.models?.currentModelId === "string" && sessRes.models.currentModelId) {
        this.currentModelId = sessRes.models.currentModelId;
      }

      const desiredModel = ctx.config.model?.trim();
      if (desiredModel && this.sessionId && desiredModel !== this.currentModelId) {
        const listedIds = (this.availableModels ?? []).map((m) => m.modelId);
        const isListed = listedIds.length === 0 || listedIds.includes(desiredModel);
        if (!isListed) {
          const preview = listedIds.slice(0, 6).join(", ");
          ctx.log(
            `[acp:${this.framework}] 警告：配置的模型 ${desiredModel} 不在当前可用列表 [${preview}${listedIds.length > 6 ? ", ..." : ""}] 中，将尝试设置并在失败时回退至实际生效模型 ${this.currentModelId ?? "default"}`,
          );
        }
        try {
          await this.rpcCall(
            "session/set_model",
            { sessionId: this.sessionId, modelId: desiredModel },
            RPC_INIT_TIMEOUT_MS,
          );
          this.currentModelId = desiredModel;
          ctx.log(`[acp:${this.framework}] model set to ${desiredModel}`);
        } catch (modelErr) {
          const fallbackLabel = this.currentModelId || listedIds[0] || "default";
          ctx.log(
            `[acp:${this.framework}] 设置模型 ${desiredModel} 失败（已回退至 ${fallbackLabel}，请在 Bot 配置核对模型 ID）: ${String(modelErr)}`,
          );
        }
      }

      this.status = "running";
      ctx.log(`[acp:${this.framework}] ready (session=${this.sessionId ?? "unknown"}, model=${this.currentModelId ?? "default"})`);
    } catch (err) {
      this.lastError = String(err);
      this.status = "error";
      await this.stop();
      throw err;
    }
  }

  private isHighContextWatermark(): boolean {
    const used = this.contextUsage?.usedTokens ?? this.lastObservedUsedTokens;
    const win = this.contextUsage?.windowTokens ?? this.knownContextWindowTokens;
    if (used === undefined || win === undefined || win <= 0) return false;
    const threshold = this.spec.highContextRatioThreshold ?? HIGH_CONTEXT_RATIO_THRESHOLD;
    return used / win >= threshold;
  }

  async sendPrompt(
    input: PromptInput,
    onEvent?: (ev: NormalizedAgentEvent) => void,
  ): Promise<PromptResult> {
    if (!this.proc || this.status !== "running" || !this.sessionId) {
      throw new Error(`ACP adapter not running (status=${this.status})`);
    }

    this.activePromptBuffer = "";
    this.activePromptListener = onEvent ?? null;
    this.lastContentActivityAt = Date.now();

    const idleTimeoutMs = this.spec.promptTimeoutMs ?? RPC_PROMPT_IDLE_TIMEOUT_MS;
    const maxTotalMs =
      this.spec.maxPromptDurationMs ?? Math.max(idleTimeoutMs * 10, RPC_PROMPT_MAX_TOTAL_MS);
    const graceMultiplier = Math.max(
      1,
      this.spec.highContextGraceMultiplier ?? HIGH_CONTEXT_IDLE_GRACE_MULTIPLIER,
    );
    const resolveEffectiveIdleTimeoutMs = (): number =>
      this.isHighContextWatermark()
        ? Math.min(maxTotalMs, Math.round(idleTimeoutMs * graceMultiplier))
        : idleTimeoutMs;

    const quietHeartbeatMs = Math.max(
      10,
      this.spec.highContextQuietHeartbeatMs ?? HIGH_CONTEXT_QUIET_HEARTBEAT_MS,
    );
    let lastHintSentAt = 0;
    const quietHeartbeatTimer = setInterval(() => {
      if (!this.activePromptListener || !this.isHighContextWatermark()) return;
      const now = Date.now();
      if (now - this.lastContentActivityAt < quietHeartbeatMs) return;
      if (lastHintSentAt > 0 && now - lastHintSentAt < quietHeartbeatMs) return;
      lastHintSentAt = now;
      this.activePromptListener({
        type: "status_hint",
        phase: "compacting_suspected",
        message: "上下文水位较高，底层引擎可能正在自动压缩或深度思考，请稍候（请勿频繁中断）…",
        ...(this.contextUsage?.usedTokens !== undefined
          ? { usedTokens: this.contextUsage.usedTokens }
          : {}),
        ...(this.contextUsage?.windowTokens !== undefined
          ? { windowTokens: this.contextUsage.windowTokens }
          : {}),
      });
    }, quietHeartbeatMs);
    quietHeartbeatTimer.unref?.();

    try {
      type AcpPromptBlock =
        | { type: "text"; text: string }
        | { type: "image"; mimeType: string; data: string };
      let promptBlocks: AcpPromptBlock[];

      if (input.images && input.images.length > 0) {
        if (this.promptCapabilities?.image === false) {
          const fallbackLines = input.images.map(
            (img) => `[附带图片（当前 ACP 服务端未声明图片能力）：${img.filePath}]`,
          );
          promptBlocks = [
            {
              type: "text",
              text: [input.text, ...fallbackLines].filter(Boolean).join("\n"),
            },
          ];
        } else {
          promptBlocks = [{ type: "text", text: input.text }];
          for (const img of input.images) {
            const stat = await fs.promises.stat(img.filePath);
            if (stat.size <= 0 || stat.size > MAX_CHAT_IMAGE_BYTES) {
              throw new Error(`图片文件大小超出限制: ${img.fileName}`);
            }
            const buf = await fs.promises.readFile(img.filePath);
            promptBlocks.push({
              type: "image",
              mimeType: img.mimeType,
              data: buf.toString("base64"),
            });
          }
        }
      } else {
        promptBlocks = [{ type: "text", text: input.text }];
      }

      const res = (await this.rpcCall(
        "session/prompt",
        {
          sessionId: this.sessionId,
          prompt: promptBlocks,
        },
        resolveEffectiveIdleTimeoutMs(),
        {
          slidingIdle: true,
          maxTotalMs,
          resolveIdleTimeoutMs: resolveEffectiveIdleTimeoutMs,
        },
      )) as { stopReason?: string; output?: string } | undefined;

      const finalText = this.activePromptBuffer.trim() || (typeof res?.output === "string" ? res.output : "");
      onEvent?.({ type: "done", finalText, sessionId: this.sessionId });
      return {
        finalText,
        sessionId: this.sessionId,
        stopReason: res?.stopReason,
      };
    } catch (err) {
      if (err instanceof AcpRpcTimeoutError) {
        await this.interrupt();
      }
      const message = String(err);
      onEvent?.({ type: "error", code: "ACP_PROMPT_ERROR", message });
      throw err;
    } finally {
      clearInterval(quietHeartbeatTimer);
      this.activePromptListener = null;
    }
  }

  async setModel(modelId: string): Promise<void> {
    const trimmed = modelId.trim();
    if (!trimmed) return;
    if (!this.proc || this.status !== "running" || !this.sessionId) {
      throw new Error(`ACP adapter not running (status=${this.status})`);
    }
    await this.rpcCall(
      "session/set_model",
      { sessionId: this.sessionId, modelId: trimmed },
      RPC_INIT_TIMEOUT_MS,
    );
    this.currentModelId = trimmed;
    if (this.ctx) {
      this.ctx.config = { ...this.ctx.config, model: trimmed };
      this.ctx.log(`[acp:${this.framework}] switched model live -> ${trimmed}`);
    }
  }

  async switchSession(opts: {
    cwd: string;
    resumeSessionId?: string;
    model?: string;
  }): Promise<{ sessionId?: string }> {
    if (!this.proc || this.status !== "running" || !this.ctx) {
      throw new Error(`ACP adapter not running (status=${this.status})`);
    }
    const resolvedCwd = resolveWorkingDir(opts.cwd);
    const mcpServers = this.ctx.mcpServers ?? [];
    let nextSid = opts.resumeSessionId?.trim();

    if (nextSid && this.loadedSessions.has(nextSid)) {
      this.sessionId = nextSid;
    } else {
      type AcpSessionResp = {
        sessionId?: string;
        models?: { currentModelId?: string; availableModels?: Array<{ modelId?: string; name?: string }> };
      };
      let sessRes: AcpSessionResp | null = null;
      if (nextSid) {
        try {
          sessRes = (await this.rpcCall(
            "session/resume",
            { sessionId: nextSid, cwd: resolvedCwd, mcpServers },
            RPC_INIT_TIMEOUT_MS,
          )) as AcpSessionResp;
        } catch (resumeErr) {
          this.ctx.log(`[acp:${this.framework}] 切换项目 resume 失败，回落新建会话: ${String(resumeErr)}`);
        }
      }
      if (!sessRes?.sessionId) {
        sessRes = (await this.rpcCall(
          "session/new",
          { cwd: resolvedCwd, mcpServers },
          RPC_INIT_TIMEOUT_MS,
        )) as AcpSessionResp;
      }
      nextSid = sessRes?.sessionId || nextSid;
      this.sessionId = nextSid;
      if (nextSid) {
        this.loadedSessions.add(nextSid);
      }
      if (typeof sessRes?.models?.currentModelId === "string" && sessRes.models.currentModelId) {
        this.currentModelId = sessRes.models.currentModelId;
      }
    }

    this.ctx.workingDir = resolvedCwd;
    this.contextUsage = undefined;
    this.lastObservedUsedTokens = undefined;
    this.compactionUsageIsStale = false;
    const desiredModel = (opts.model ?? this.ctx.config.model)?.trim();
    if (desiredModel && this.sessionId && desiredModel !== this.currentModelId) {
      try {
        await this.rpcCall(
          "session/set_model",
          { sessionId: this.sessionId, modelId: desiredModel },
          RPC_INIT_TIMEOUT_MS,
        );
        this.currentModelId = desiredModel;
      } catch (err) {
        this.ctx.log(`[acp:${this.framework}] 切换项目后设置模型失败: ${String(err)}`);
      }
    }

    this.ctx.log(`[acp:${this.framework}] switched session live (cwd=${resolvedCwd}, session=${this.sessionId ?? "unknown"})`);
    return { sessionId: this.sessionId };
  }

  async resetSession(): Promise<void> {
    const oldSessionId = this.sessionId;
    this.contextUsage = undefined;
    this.lastObservedUsedTokens = undefined;
    this.compactionUsageIsStale = false;

    if (!this.proc || this.status !== "running" || !this.ctx) {
      this.sessionId = undefined;
      this.loadedSessions.clear();
      return;
    }

    if (oldSessionId) {
      this.loadedSessions.delete(oldSessionId);
      await this.rpcCall("session/close", { sessionId: oldSessionId }, 5_000).catch(() => {});
    }

    this.sessionId = undefined;
    const cwd = resolveWorkingDir(this.ctx.workingDir || this.ctx.config.workingDir);
    const mcpServers = this.ctx.mcpServers ?? [];
    const sessRes = (await this.rpcCall(
      "session/new",
      { cwd, mcpServers },
      RPC_INIT_TIMEOUT_MS,
    )) as {
      sessionId?: string;
      models?: {
        currentModelId?: string;
        availableModels?: Array<{ modelId?: string; name?: string }>;
      };
    } | null;

    this.sessionId = sessRes?.sessionId;
    if (this.sessionId) {
      this.loadedSessions.add(this.sessionId);
    }
    if (typeof sessRes?.models?.currentModelId === "string" && sessRes.models.currentModelId) {
      this.currentModelId = sessRes.models.currentModelId;
    }

    const desiredModel = this.ctx.config.model?.trim();
    if (desiredModel && this.sessionId && desiredModel !== this.currentModelId) {
      try {
        await this.rpcCall(
          "session/set_model",
          { sessionId: this.sessionId, modelId: desiredModel },
          RPC_INIT_TIMEOUT_MS,
        );
        this.currentModelId = desiredModel;
      } catch (err) {
        this.ctx.log(`[acp:${this.framework}] 重置会话后恢复模型失败: ${String(err)}`);
      }
    }
    this.ctx.log(`[acp:${this.framework}] reset session (new session=${this.sessionId ?? "unknown"})`);
  }

  async compactSession(
    instructions?: string,
    onEvent?: (ev: NormalizedAgentEvent) => void,
  ): Promise<{ ok: boolean; reply?: string; unsupportedReason?: string }> {
    if (!this.proc || this.status !== "running" || !this.sessionId) {
      throw new Error(`ACP adapter not running (status=${this.status})`);
    }
    if (this.supportsCompact === false) {
      return {
        ok: false,
        unsupportedReason: "当前 ACP Agent 未暴露 /compact 命令，建议使用 /new 生成规范交接文档重置上下文",
      };
    }

    this.compactionUsageIsStale = true;
    const trimmed = instructions?.trim();
    const promptText = trimmed ? `/compact ${trimmed}` : "/compact";
    try {
      const res = await this.sendPrompt({ text: promptText }, onEvent);
      this.contextUsage = undefined;
      this.lastObservedUsedTokens = undefined;
      onEvent?.({
        type: "context_compacted",
        source: "acp_compact",
        ...(res.finalText ? { summary: res.finalText.slice(0, 200) } : {}),
      });
      return {
        ok: true,
        reply: res.finalText || "底层 ACP 会话已完成上下文压缩",
      };
    } finally {
      this.compactionUsageIsStale = false;
    }
  }

  async interrupt(): Promise<void> {
    if (!this.proc || !this.sessionId) return;
    try {
      this.writeJson({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: this.sessionId },
      });
    } catch {
      // best-effort cancel
    }
  }

  async stop(): Promise<void> {
    const proc = this.proc;
    this.proc = null;
    this.startPromise = null;
    this.loadedSessions.clear();
    this.contextUsage = undefined;
    this.compactionUsageIsStale = false;
    this.rejectAllPending(new Error("ACP adapter stopped"));

    if (!proc) {
      if (this.status !== "error") this.status = "stopped";
      return;
    }

    try {
      proc.stdin.end();
    } catch {
      // ignore
    }

    const exitedCleanly = await awaitWithBoundedTimeout(
      proc.exited.then(
        () => true,
        () => true,
      ),
      ACP_STDIN_EOF_GRACE_MS,
      false,
    );

    if (!exitedCleanly) {
      await terminateProcessTree(proc, {
        graceMs: this.spec.stopGraceMs ?? ACP_STOP_GRACE_MS,
        killGraceMs: ACP_KILL_GRACE_MS,
        label: `acp:${this.framework}`,
      });
    }

    if (this.status !== "error") this.status = "stopped";
  }

  // ── JSON-RPC Framing ──────────────────────────────────────────────────────

  private writeJson(payload: Record<string, unknown>): void {
    if (!this.proc) throw new Error("ACP process not started");
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private rpcCall(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    opts?: {
      slidingIdle?: boolean;
      maxTotalMs?: number;
      resolveIdleTimeoutMs?: () => number;
    },
  ): Promise<unknown> {
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const maxTotalMs = opts?.maxTotalMs ?? timeoutMs;
      const deadlineMs = startedAt + maxTotalMs;
      const currentIdleMs = () =>
        Math.max(1, opts?.resolveIdleTimeoutMs ? opts.resolveIdleTimeoutMs() : timeoutMs);

      const makeTimer = (delayMs: number) =>
        setTimeout(() => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          const elapsed = Date.now() - startedAt;
          const activeIdle = currentIdleMs();
          const hitCap = Boolean(opts?.slidingIdle && Date.now() >= deadlineMs && elapsed > activeIdle);
          reject(new AcpRpcTimeoutError(method, hitCap ? maxTotalMs : activeIdle));
        }, Math.max(0, delayMs));

      const entry: PendingRpc = {
        method,
        resolve,
        reject,
        timer: makeTimer(opts?.slidingIdle ? Math.min(currentIdleMs(), maxTotalMs) : timeoutMs),
      };

      if (opts?.slidingIdle) {
        entry.touch = () => {
          if (!this.pending.has(id)) return;
          const remainingTotal = deadlineMs - Date.now();
          if (remainingTotal <= 0) {
            clearTimeout(entry.timer);
            this.pending.delete(id);
            reject(new AcpRpcTimeoutError(method, maxTotalMs));
            return;
          }
          clearTimeout(entry.timer);
          entry.timer = makeTimer(Math.min(currentIdleMs(), remainingTotal));
        };
      }

      this.pending.set(id, entry);
      try {
        this.writeJson({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private touchPendingPrompts(): void {
    for (const pending of Array.from(this.pending.values())) {
      pending.touch?.();
    }
  }

  private handleIncomingLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    // Response to our RPC request
    if (typeof msg.id === "number" && !("method" in msg)) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(msg.id);
      if (msg.error) {
        const errObj = msg.error as { message?: string; code?: number };
        pending.reject(new Error(`ACP ${pending.method} error (${errObj.code ?? "?"}): ${errObj.message ?? JSON.stringify(msg.error)}`));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Server-initiated notification: session/update
    if (msg.method === "session/update") {
      this.touchPendingPrompts();
      this.handleSessionUpdate(msg.params as Record<string, unknown> | undefined);
      return;
    }

    // Server-initiated permission request: default fail-closed unless skipPermissions
    if (msg.method === "session/request_permission" && msg.id !== undefined) {
      this.touchPendingPrompts();
      const params = (msg.params ?? {}) as {
        options?: Array<{ optionId?: string; kind?: string }>;
        toolCall?: { title?: string; toolCallId?: string };
      };
      const allowOpt = params.options?.find((o) => o.kind === "allow_once" || o.kind === "allow_always");
      const denyOpt = params.options?.find((o) => o.kind === "reject_once" || o.kind === "reject_always");
      const autoAllow = Boolean(this.ctx?.config.skipPermissions);
      const chosen = autoAllow ? allowOpt : denyOpt;

      this.activePromptListener?.({
        type: "approval_request",
        requestId: String(msg.id),
        toolName: params.toolCall?.title ?? "tool",
        summary: autoAllow ? "已按配置自动允许" : "当前模式默认拒绝未授权写操作",
      });

      this.writeJson({
        jsonrpc: "2.0",
        id: msg.id,
        result: chosen?.optionId
          ? { outcome: { outcome: "selected", optionId: chosen.optionId } }
          : { outcome: { outcome: "cancelled" } },
      });
    }
  }

  private handleSessionUpdate(params?: Record<string, unknown>): void {
    const update = (params?.update ?? params) as Record<string, unknown> | undefined;
    if (!update) return;

    const kind = String(update.sessionUpdate ?? update.type ?? "");
    if (kind === "available_commands_update") {
      const rawCommands = (update.availableCommands ?? update.available_commands ?? update.commands) as
        | Array<{ name?: unknown }>
        | undefined;
      if (Array.isArray(rawCommands)) {
        const names = rawCommands
          .map((c) => (typeof c?.name === "string" ? c.name.trim().replace(/^\//, "").toLowerCase() : ""))
          .filter(Boolean);
        this.supportsCompact = names.includes("compact");
      }
      return;
    }

    if (kind === "usage_update") {
      const rawSize =
        typeof update.size === "number"
          ? update.size
          : typeof update.windowTokens === "number"
            ? update.windowTokens
            : typeof update.limit === "number"
              ? update.limit
              : undefined;
      if (rawSize !== undefined && Number.isFinite(rawSize) && rawSize > 0) {
        this.knownContextWindowTokens = Math.round(rawSize);
      }
      if (this.compactionUsageIsStale) {
        // Ignore pre-compaction stale `used` snapshots during active `/compact`
        return;
      }
      const rawUsed =
        typeof update.used === "number"
          ? update.used
          : typeof update.usedTokens === "number"
            ? update.usedTokens
            : undefined;
      if (rawUsed !== undefined && Number.isFinite(rawUsed) && rawUsed >= 0) {
        const usedTokens = Math.round(rawUsed);
        const prevUsed = this.lastObservedUsedTokens ?? this.contextUsage?.usedTokens;
        if (
          prevUsed !== undefined &&
          prevUsed >= COMPACTION_CLIFF_MIN_PREV_TOKENS &&
          usedTokens < prevUsed * COMPACTION_CLIFF_DROP_RATIO
        ) {
          this.lastContentActivityAt = Date.now();
          acpLogger.info("检测到 ACP 上下文 usedTokens 显著骤降，触发底层自动压缩边界事件", {
            framework: this.framework,
            botId: this.ctx?.botId,
            prevUsedTokens: prevUsed,
            nextUsedTokens: usedTokens,
          });
          this.activePromptListener?.({
            type: "context_compacted",
            source: "acp_usage_cliff",
            summary: `上下文使用量从 ${prevUsed} 骤降至 ${usedTokens} tokens（底层自动压缩）`,
          });
        }

        const windowTokens = this.knownContextWindowTokens;
        const percentage =
          windowTokens && windowTokens > 0
            ? Math.min(100, Math.max(0, Math.round((usedTokens / windowTokens) * 100)))
            : undefined;
        this.lastObservedUsedTokens = usedTokens;
        this.contextUsage = {
          usedTokens,
          ...(windowTokens ? { windowTokens } : {}),
          ...(percentage !== undefined ? { percentage } : {}),
          updatedAt: new Date().toISOString(),
        };
        // Re-evaluate idle timeout window immediately if usage crossed into high-context watermark mid-turn
        this.touchPendingPrompts();
        this.activePromptListener?.({
          type: "context_usage",
          usedTokens,
          ...(windowTokens ? { windowTokens } : {}),
        });
      }
      return;
    }

    if (kind.toLowerCase().includes("compact")) {
      this.contextUsage = undefined;
      this.lastObservedUsedTokens = undefined;
      this.lastContentActivityAt = Date.now();
      const summary =
        typeof update.summary === "string"
          ? update.summary
          : typeof update.message === "string"
            ? update.message
            : undefined;
      this.activePromptListener?.({
        type: "context_compacted",
        source: "acp_compact",
        ...(summary ? { summary } : {}),
      });
      return;
    }

    if (kind === "agent_thought_chunk" || kind === "thought_chunk") {
      const content = update.content as { type?: string; text?: string } | undefined;
      const chunk = typeof content?.text === "string"
        ? content.text
        : typeof update.text === "string"
          ? update.text
          : "";
      if (chunk) {
        this.lastContentActivityAt = Date.now();
        this.activePromptListener?.({ type: "reasoning_delta", text: chunk });
      }
      return;
    }

    if (kind === "agent_message_chunk" || kind === "message_chunk") {
      const content = update.content as { type?: string; text?: string } | undefined;
      const chunk = typeof content?.text === "string"
        ? content.text
        : typeof update.text === "string"
          ? update.text
          : "";
      if (chunk) {
        this.lastContentActivityAt = Date.now();
        this.activePromptBuffer += chunk;
        this.activePromptListener?.({ type: "delta", text: chunk });
      }
      return;
    }

    if (kind === "tool_call") {
      this.lastContentActivityAt = Date.now();
      const toolId = String(update.toolCallId ?? "");
      const name = String(update.title ?? update.name ?? "tool");
      this.activePromptListener?.({ type: "tool_start", toolId, name });
      return;
    }

    if (kind === "tool_call_update") {
      const status = String(update.status ?? "");
      if (status === "completed" || status === "failed") {
        this.lastContentActivityAt = Date.now();
        this.activePromptListener?.({
          type: "tool_end",
          toolId: String(update.toolCallId ?? ""),
          ok: status === "completed",
        });
      }
    }
  }

  private pumpStdout(proc: Subprocess<"pipe", "pipe", "pipe">): void {
    const decoder = new TextDecoder();
    const maxLineBytes = this.spec.maxStdoutLineBytes ?? MAX_ACP_STDOUT_LINE_BYTES;
    let buf = "";
    let discardingOversizedLine = false;
    (async () => {
      try {
        for await (const chunk of proc.stdout) {
          let text = decoder.decode(chunk, { stream: true });
          if (discardingOversizedLine) {
            const nlIdx = text.indexOf("\n");
            if (nlIdx === -1) continue;
            discardingOversizedLine = false;
            text = text.slice(nlIdx + 1);
          }

          let start = 0;
          while (true) {
            const nlIdx = text.indexOf("\n", start);
            if (nlIdx === -1) {
              const tail = text.slice(start);
              if (buf.length + tail.length > maxLineBytes) {
                acpLogger.error("ACP stdout line exceeded max buffer limit; discarding oversized buffer", {
                  framework: this.framework,
                  botId: this.ctx?.botId,
                  maxLineBytes,
                  observedLength: buf.length + tail.length,
                });
                this.ctx?.logError(
                  `[acp:${this.framework}] stdout 单行超出上限 (${maxLineBytes})，已丢弃异常超长缓冲`,
                );
                buf = "";
                discardingOversizedLine = true;
              } else {
                buf += tail;
              }
              break;
            }

            const segment = text.slice(start, nlIdx);
            start = nlIdx + 1;
            if (buf.length + segment.length > maxLineBytes) {
              acpLogger.error("ACP stdout line exceeded max buffer limit; discarding oversized buffer", {
                framework: this.framework,
                botId: this.ctx?.botId,
                maxLineBytes,
                observedLength: buf.length + segment.length,
              });
              this.ctx?.logError(
                `[acp:${this.framework}] stdout 单行超出上限 (${maxLineBytes})，已丢弃异常超长缓冲`,
              );
              buf = "";
            } else {
              const line = buf ? buf + segment : segment;
              buf = "";
              this.handleIncomingLine(line);
            }
          }
        }
        const trailing = decoder.decode();
        if (!discardingOversizedLine) {
          const remaining = buf + trailing;
          if (remaining.trim()) this.handleIncomingLine(remaining);
        }
      } catch (err) {
        this.ctx?.logError(`[acp:${this.framework}] stdout 读取异常: ${String(err)}`);
      }
    })();
  }

  private pumpStderr(proc: Subprocess<"pipe", "pipe", "pipe">): void {
    const decoder = new TextDecoder();
    const throttleMs = this.spec.stderrTouchThrottleMs ?? STDERR_TOUCH_THROTTLE_MS;
    let lastTouchAt = 0;
    (async () => {
      try {
        for await (const chunk of proc.stderr) {
          const now = Date.now();
          if (now - lastTouchAt >= throttleMs) {
            lastTouchAt = now;
            this.touchPendingPrompts();
          }
          const text = decoder.decode(chunk, { stream: true }).trim();
          if (text) this.ctx?.log(`[acp:${this.framework}:stderr] ${text.slice(0, 300)}`);
        }
      } catch {
        // ignore
      }
    })();
  }

  private watchExit(proc: Subprocess<"pipe", "pipe", "pipe">): void {
    proc.exited.then((code) => {
      if (this.proc === proc) {
        this.proc = null;
        this.loadedSessions.clear();
        this.contextUsage = undefined;
        this.lastObservedUsedTokens = undefined;
        this.compactionUsageIsStale = false;
        if (this.status === "running" || this.status === "starting") {
          this.status = "stopped";
          this.lastError = code !== 0 ? `process exited with code ${code}` : undefined;
        }
        this.rejectAllPending(new Error(`ACP process exited (code=${code})`));
      }
    }).catch(() => {});
  }

  private rejectAllPending(err: Error): void {
    for (const [id, pending] of this.pending.entries()) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this.pending.delete(id);
    }
  }
}
