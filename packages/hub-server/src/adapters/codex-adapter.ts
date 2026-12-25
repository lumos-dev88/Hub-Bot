/**
 * Forge Hub — Codex Adapter (`codex exec --json` / `codex exec resume <id> --json`)
 *
 * Uses Codex CLI's structured JSONL event stream, persisting `thread_id`
 * so subsequent turns continue the same session seamlessly.
 */

import type { Subprocess } from "bun";
import { createLogger } from "../core/logger.js";
import {
  appendBoundedBuffer,
  awaitWithBoundedTimeout,
  DEFAULT_MAX_BUFFER_BYTES,
  DEFAULT_SIGKILL_GRACE_MS,
  DEFAULT_SIGTERM_GRACE_MS,
  DETACHED_PROCESS_GROUP,
  terminateProcessTree,
} from "../core/managed-subprocess.js";
import { resolveWorkingDir, sealChildEnv, verifyExecutable } from "./acp-adapter.js";
import type {
  AdapterHealth,
  AdapterStartContext,
  BotAgentAdapter,
  BotContextUsage,
  NormalizedAgentEvent,
  PromptInput,
  PromptResult,
} from "../bots/types.js";

const codexLogger = createLogger({ module: "codex-adapter" });
const DEFAULT_CODEX_PROMPT_TIMEOUT_MS = 4 * 60 * 60 * 1000;
const DEFAULT_CODEX_POST_EXIT_DRAIN_MS = 1_500;
const DEFAULT_CODEX_MAX_LINE_BYTES = 8 * 1024 * 1024;

export interface CodexAdapterOptions {
  promptTimeoutMs?: number;
  postExitDrainMs?: number;
  stopGraceMs?: number;
  killGraceMs?: number;
  maxLineBytes?: number;
  maxStderrBytes?: number;
}

interface CodexStreamItem {
  id?: string;
  type?: string;
  text?: string;
  summary?: string;
  server?: string;
  tool?: string;
  command?: string;
  status?: string;
  error?: unknown;
  exit_code?: number | null;
}

interface CodexLineCallbacks {
  onMessage: (text: string) => void;
  onThought?: (text: string) => void;
  onToolStart?: (toolId: string, name: string) => void;
  onToolEnd?: (toolId: string, ok: boolean) => void;
  onContextCompacted?: (summary?: string) => void;
  onContextUsage?: (usedTokens: number, windowTokens?: number) => void;
}

function resolveCodexToolName(item: CodexStreamItem): string {
  if (typeof item.server === "string" && item.server && typeof item.tool === "string" && item.tool) {
    return `${item.server}/${item.tool}`;
  }
  if (typeof item.tool === "string" && item.tool) {
    return item.tool;
  }
  if (typeof item.command === "string" && item.command) {
    return item.command;
  }
  return item.type || "tool";
}

export class CodexAdapter implements BotAgentAdapter {
  readonly framework = "codex" as const;
  private ctx: AdapterStartContext | null = null;
  private status: AdapterHealth["status"] = "stopped";
  private sessionId: string | undefined;
  private contextUsage: BotContextUsage | undefined;
  private lastError: string | undefined;
  private activeProc: Subprocess<"ignore", "pipe", "pipe"> | null = null;
  private inFlightPrompt = false;
  private readonly command: string;
  private readonly promptTimeoutMs: number;
  private readonly postExitDrainMs: number;
  private readonly stopGraceMs: number;
  private readonly killGraceMs: number;
  private readonly maxLineBytes: number;
  private readonly maxStderrBytes: number;
  private resolvedCommand: string | undefined;

  constructor(commandOverride?: string, options: CodexAdapterOptions = {}) {
    this.command = commandOverride || "codex";
    this.promptTimeoutMs = options.promptTimeoutMs ?? DEFAULT_CODEX_PROMPT_TIMEOUT_MS;
    this.postExitDrainMs = options.postExitDrainMs ?? DEFAULT_CODEX_POST_EXIT_DRAIN_MS;
    this.stopGraceMs = options.stopGraceMs ?? DEFAULT_SIGTERM_GRACE_MS;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_SIGKILL_GRACE_MS;
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_CODEX_MAX_LINE_BYTES;
    this.maxStderrBytes = options.maxStderrBytes ?? DEFAULT_MAX_BUFFER_BYTES;
  }

  health(): AdapterHealth {
    return {
      ok: this.status === "running",
      status: this.status,
      sessionId: this.sessionId,
      lastError: this.lastError,
      supportsCompact: false,
      ...(this.ctx?.config.model?.trim() ? { currentModelId: this.ctx.config.model.trim() } : {}),
      ...(this.contextUsage ? { contextUsage: { ...this.contextUsage } } : {}),
    };
  }

  async resetSession(): Promise<void> {
    this.sessionId = undefined;
    this.contextUsage = undefined;
  }

  async setModel(modelId: string): Promise<void> {
    if (this.ctx) {
      this.ctx.config = { ...this.ctx.config, model: modelId.trim() || undefined };
    }
  }

  async switchSession(opts: { cwd: string; resumeSessionId?: string; model?: string }): Promise<{ sessionId?: string }> {
    if (this.ctx) {
      this.ctx.workingDir = resolveWorkingDir(opts.cwd);
      if (opts.model !== undefined) {
        this.ctx.config = { ...this.ctx.config, model: opts.model.trim() || undefined };
      }
    }
    this.sessionId = opts.resumeSessionId;
    this.contextUsage = undefined;
    return { sessionId: this.sessionId };
  }

  async start(ctx: AdapterStartContext): Promise<void> {
    this.ctx = ctx;
    this.sessionId = ctx.resumeSessionId;
    const checked = verifyExecutable(this.command);
    if (!checked.ok) {
      this.status = "error";
      this.lastError = checked.error;
      ctx.logError(checked.error);
      throw new Error(checked.error);
    }
    this.resolvedCommand = checked.resolvedPath;
    this.lastError = undefined;
    this.status = "running";
    ctx.log(`[codex] ready (cmd=${this.resolvedCommand}, resume=${this.sessionId ?? "new"})`);
  }

  async sendPrompt(
    input: PromptInput,
    onEvent?: (ev: NormalizedAgentEvent) => void,
  ): Promise<PromptResult> {
    if (!this.ctx || this.status !== "running") {
      throw new Error(`CodexAdapter not running (status=${this.status})`);
    }
    if (this.inFlightPrompt) {
      throw new Error("CodexAdapter already has an in-flight prompt; concurrent sendPrompt is not allowed");
    }
    this.inFlightPrompt = true;

    let proc: Subprocess<"ignore", "pipe", "pipe"> | null = null;
    let cancelReaders: (() => Promise<void>) | null = null;

    try {
      const cwd = resolveWorkingDir(
        input.primaryWorkingDir || this.ctx.workingDir || this.ctx.config.workingDir,
      );
      const additionalDirs = [...new Set((input.editableDirs ?? []).map((d) => resolveWorkingDir(d)))].filter(
        (dir) => dir && dir !== cwd,
      );
      const args: string[] = ["exec"];
      if (input.readOnlyScope) {
        args.push("-s", "read-only");
      } else {
        for (const extraDir of additionalDirs) {
          args.push("--add-dir", extraDir);
        }
      }
      if (this.sessionId) {
        args.push("resume", this.sessionId, "--all");
      }
      // Place `-i <filePath>` before `--json` so clap's variadic `-i <FILE>...` in `codex exec`
      // is terminated by `--json` and never swallows the trailing positional prompt.
      for (const img of input.images ?? []) {
        args.push("-i", img.filePath);
      }
      args.push("--json", "--skip-git-repo-check");
      if (this.ctx.config.model?.trim()) {
        args.push("--model", this.ctx.config.model.trim());
      }
      if (this.ctx.config.approvalMode === "auto" && !this.sessionId && !input.readOnlyScope) {
        args.push("--full-auto");
      }

      const extraEnv: Record<string, string> = {};
      if (this.ctx.mcpServers && this.ctx.mcpServers.length > 0) {
        for (let i = 0; i < this.ctx.mcpServers.length; i++) {
          const srv = this.ctx.mcpServers[i];
          const safeName = srv.name.replace(/[^a-zA-Z0-9_]/g, "_") || `mcp_${i}`;
          args.push("-c", `mcp_servers.${safeName}.url=${JSON.stringify(srv.url)}`);

          const authHeader = (srv.headers ?? []).find(
            (h) => h.name.toLowerCase() === "authorization" && /^Bearer\s+/i.test(h.value),
          );
          if (authHeader) {
            const bearerToken = authHeader.value.replace(/^Bearer\s+/i, "").trim();
            if (bearerToken) {
              const envVarName = `HUB_BOT_MCP_TOKEN_${i}`;
              extraEnv[envVarName] = bearerToken;
              args.push("-c", `mcp_servers.${safeName}.bearer_token_env_var=${JSON.stringify(envVarName)}`);
            }
          }
        }
      }

      args.push(input.text);

      proc = Bun.spawn([this.resolvedCommand || this.command, ...args], {
        cwd,
        env: sealChildEnv(extraEnv),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        detached: DETACHED_PROCESS_GROUP,
      });
      this.activeProc = proc;

      let finalText = "";
      let stderrRaw = "";
      let stderrBytes = 0;
      let stderrTruncated = false;
      let readersCancelled = false;
      const startedTools = new Set<string>();

      const callbacks: CodexLineCallbacks = {
        onMessage: (text) => {
          finalText = finalText ? `${finalText}\n${text}` : text;
          onEvent?.({ type: "delta", text });
        },
        onThought: (thought) => {
          onEvent?.({ type: "reasoning_delta", text: thought });
        },
        onToolStart: (toolId, name) => {
          if (startedTools.has(toolId)) return;
          startedTools.add(toolId);
          onEvent?.({ type: "tool_start", toolId, name });
        },
        onToolEnd: (toolId, ok) => {
          onEvent?.({ type: "tool_end", toolId, ok });
        },
        onContextCompacted: (summary) => {
          onEvent?.({
            type: "context_compacted",
            source: "codex_compaction",
            ...(summary ? { summary } : {}),
          });
        },
        onContextUsage: (usedTokens, windowTokens) => {
          onEvent?.({
            type: "context_usage",
            usedTokens,
            ...(windowTokens ? { windowTokens } : {}),
          });
        },
      };

      const stdoutReader = proc.stdout.getReader();
      const stderrReader = proc.stderr.getReader();
      cancelReaders = async () => {
        if (readersCancelled) return;
        readersCancelled = true;
        await Promise.allSettled([
          awaitWithBoundedTimeout(stdoutReader.cancel().catch(() => {}), 500, undefined),
          awaitWithBoundedTimeout(stderrReader.cancel().catch(() => {}), 500, undefined),
        ]);
      };

      const stderrDecoder = new TextDecoder();
      const stderrDone = (async () => {
        try {
          while (true) {
            const { value, done } = await stderrReader.read();
            if (done) break;
            const text = stderrDecoder.decode(value, { stream: true });
            const next = appendBoundedBuffer(stderrRaw, text, this.maxStderrBytes, stderrBytes);
            stderrRaw = next.text;
            stderrBytes = next.bytes;
            if (next.truncated && !stderrTruncated) {
              stderrTruncated = true;
              codexLogger.warn("Codex stderr exceeded maxBuffer; truncating further output", {
                botId: this.ctx?.botId,
                maxStderrBytes: this.maxStderrBytes,
              });
            }
          }
          const trailing = stderrDecoder.decode();
          if (trailing) {
            const next = appendBoundedBuffer(stderrRaw, trailing, this.maxStderrBytes, stderrBytes);
            stderrRaw = next.text;
            stderrBytes = next.bytes;
          }
        } catch {
          // Stream closed or reader cancelled
        }
      })();

      const stdoutDecoder = new TextDecoder();
      let buf = "";
      let discardingOversizedLine = false;

      const stdoutDone = (async () => {
        try {
          while (true) {
            const { value, done } = await stdoutReader.read();
            if (done) break;
            let text = stdoutDecoder.decode(value, { stream: true });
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
                if (buf.length + tail.length > this.maxLineBytes) {
                  codexLogger.error("Codex stdout line exceeded max buffer limit; discarding oversized buffer", {
                    botId: this.ctx?.botId,
                    maxLineBytes: this.maxLineBytes,
                    observedLength: buf.length + tail.length,
                  });
                  buf = "";
                  discardingOversizedLine = true;
                } else {
                  buf += tail;
                }
                break;
              }
              const segment = text.slice(start, nlIdx);
              start = nlIdx + 1;
              if (buf.length + segment.length > this.maxLineBytes) {
                codexLogger.error("Codex stdout line exceeded max buffer limit; discarding oversized buffer", {
                  botId: this.ctx?.botId,
                  maxLineBytes: this.maxLineBytes,
                  observedLength: buf.length + segment.length,
                });
                buf = "";
              } else {
                const line = buf ? buf + segment : segment;
                buf = "";
                this.parseLine(line, callbacks);
              }
            }
          }
          const trailing = stdoutDecoder.decode();
          if (!discardingOversizedLine) {
            const remaining = buf + trailing;
            if (remaining.trim()) {
              this.parseLine(remaining, callbacks);
            }
          }
        } catch (err) {
          if (!readersCancelled) {
            codexLogger.warn("Codex stdout reader exited with error", {
              botId: this.ctx?.botId,
              error: String(err),
            });
          }
        }
      })();

      let timedOut = false;
      let code = -1;
      const exitPromise = proc.exited.then((c) => {
        code = c;
        return true;
      });

      if (this.promptTimeoutMs > 0) {
        const exitedInTime = await awaitWithBoundedTimeout(exitPromise, this.promptTimeoutMs, false);
        if (!exitedInTime) {
          timedOut = true;
          await terminateProcessTree(proc, {
            graceMs: this.stopGraceMs,
            killGraceMs: this.killGraceMs,
            label: "codex",
          });
        }
      } else {
        await exitPromise;
      }

      const drainMs = timedOut ? Math.min(this.postExitDrainMs, 250) : this.postExitDrainMs;
      const streamsConverged = await awaitWithBoundedTimeout(
        Promise.all([stdoutDone, stderrDone]).then(() => true),
        drainMs,
        false,
      );
      if (!streamsConverged) {
        codexLogger.warn("Codex stdio streams remained open after process exit; cancelling readers", {
          botId: this.ctx?.botId,
          pid: proc.pid,
          drainMs,
        });
        await cancelReaders();
        await awaitWithBoundedTimeout(Promise.allSettled([stdoutDone, stderrDone]), 500, undefined);
      }

      if (timedOut) {
        const msg = `codex prompt timed out after ${this.promptTimeoutMs}ms`;
        this.lastError = msg;
        onEvent?.({ type: "error", code: "CODEX_TIMEOUT", message: msg });
        throw new Error(msg);
      }

      const stderrText = stderrRaw.trim();
      if (code !== 0) {
        const msg = stderrText || `codex exited with code ${code}`;
        this.lastError = msg;
        onEvent?.({ type: "error", code: "CODEX_EXIT", message: msg });
        throw new Error(msg);
      }

      const resolvedText = finalText.trim();
      this.lastError = undefined;
      onEvent?.({ type: "done", finalText: resolvedText, sessionId: this.sessionId });
      return { finalText: resolvedText, sessionId: this.sessionId, stopReason: "end_turn" };
    } finally {
      if (cancelReaders) {
        await cancelReaders().catch(() => {});
      }
      if (proc && this.activeProc === proc) {
        this.activeProc = null;
      }
      this.inFlightPrompt = false;
    }
  }

  private parseLine(line: string, cb: CodexLineCallbacks): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    if (obj.type === "thread.started" && typeof obj.thread_id === "string" && obj.thread_id) {
      this.sessionId = obj.thread_id;
    } else if (typeof obj.session_id === "string" && obj.session_id) {
      this.sessionId = obj.session_id;
    }

    if (obj.type === "context_compacted") {
      this.contextUsage = undefined;
      cb.onContextCompacted?.(typeof obj.summary === "string" ? obj.summary : undefined);
      return;
    }

    if (obj.type === "turn.completed" || obj.type === "token_count" || obj.type === "thread.token_usage") {
      const tokenUsageObj = (obj.tokenUsage ?? obj.token_usage) as Record<string, unknown> | undefined;
      const lastUsageObj = (tokenUsageObj?.last ?? tokenUsageObj?.last_token_usage) as
        | Record<string, unknown>
        | undefined;
      const usageObj = (obj.usage ?? lastUsageObj ?? tokenUsageObj) as Record<string, unknown> | undefined;
      if (usageObj && typeof usageObj === "object") {
        const inputTok = Number(usageObj.input_tokens ?? usageObj.inputTokens ?? 0);
        const cachedTok = Number(usageObj.cached_input_tokens ?? usageObj.cachedInputTokens ?? 0);
        const totalTok = Number(usageObj.total_tokens ?? usageObj.totalTokens ?? 0);
        const outTok = Number(usageObj.output_tokens ?? usageObj.outputTokens ?? 0);
        const bestInput = Math.max(
          Number.isFinite(inputTok) && inputTok > 0 ? inputTok : 0,
          Number.isFinite(cachedTok) && cachedTok > 0 ? cachedTok : 0,
        );
        const usedTokens = Math.round(
          lastUsageObj && Number.isFinite(totalTok) && totalTok > 0
            ? totalTok
            : bestInput > 0
              ? bestInput
              : Number.isFinite(totalTok) && totalTok > 0
                ? totalTok
                : Number.isFinite(outTok) && outTok > 0
                  ? outTok
                  : 0,
        );
        const rawWindow = Number(
          usageObj.context_window ??
            usageObj.model_context_window ??
            usageObj.modelContextWindow ??
            tokenUsageObj?.modelContextWindow ??
            tokenUsageObj?.model_context_window ??
            0,
        );
        const windowTokens = Number.isFinite(rawWindow) && rawWindow > 0 ? Math.round(rawWindow) : undefined;
        if (usedTokens > 0) {
          const percentage =
            windowTokens && windowTokens > 0
              ? Math.min(100, Math.max(0, Math.round((usedTokens / windowTokens) * 100)))
              : undefined;
          this.contextUsage = {
            usedTokens,
            ...(windowTokens ? { windowTokens } : {}),
            ...(percentage !== undefined ? { percentage } : {}),
            updatedAt: new Date().toISOString(),
          };
          cb.onContextUsage?.(usedTokens, windowTokens);
        }
      }
      return;
    }

    if (obj.type === "item.started") {
      const item = obj.item as CodexStreamItem | undefined;
      if (
        (item?.type === "mcp_tool_call" || item?.type === "command_execution") &&
        typeof item.id === "string" &&
        item.id
      ) {
        cb.onToolStart?.(item.id, resolveCodexToolName(item));
      }
    } else if (obj.type === "item.completed") {
      const item = obj.item as CodexStreamItem | undefined;
      if (item?.type === "context_compaction") {
        this.contextUsage = undefined;
        cb.onContextCompacted?.(
          typeof item.summary === "string"
            ? item.summary
            : typeof item.text === "string"
              ? item.text
              : undefined,
        );
      } else if (item?.type === "reasoning") {
        const thought = typeof item.text === "string" ? item.text : typeof item.summary === "string" ? item.summary : "";
        if (thought.trim()) cb.onThought?.(thought.trim());
      } else if (item?.type === "agent_message" && typeof item.text === "string" && item.text.trim()) {
        cb.onMessage(item.text.trim());
      } else if (
        (item?.type === "mcp_tool_call" || item?.type === "command_execution") &&
        typeof item.id === "string" &&
        item.id
      ) {
        const ok =
          item.status !== "failed" &&
          !item.error &&
          (item.exit_code === undefined || item.exit_code === null || item.exit_code === 0);
        cb.onToolEnd?.(item.id, ok);
      }
    }
  }

  async interrupt(): Promise<void> {
    const proc = this.activeProc;
    if (!proc) return;
    await terminateProcessTree(proc, {
      graceMs: this.stopGraceMs,
      killGraceMs: this.killGraceMs,
      label: "codex",
    });
  }

  async stop(): Promise<void> {
    this.status = "stopped";
    this.contextUsage = undefined;
    await this.interrupt();
    this.activeProc = null;
  }
}
