/**
 * Forge Hub — Claude Code Adapter (`claude -p --output-format stream-json --verbose`)
 *
 * Runs each turn as a clean structured stream-json invocation and persists `session_id`
 * so subsequent turns continue the same conversation via `--resume <session_id>`.
 */

import type { Subprocess } from "bun";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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

const claudeLogger = createLogger({ module: "claude-adapter" });
const DEFAULT_CLAUDE_PROMPT_TIMEOUT_MS = 4 * 60 * 60 * 1000;
const DEFAULT_CLAUDE_POST_EXIT_DRAIN_MS = 1_500;
const DEFAULT_CLAUDE_MAX_LINE_BYTES = 8 * 1024 * 1024;

export interface ClaudeAdapterOptions {
  promptTimeoutMs?: number;
  postExitDrainMs?: number;
  stopGraceMs?: number;
  killGraceMs?: number;
  maxLineBytes?: number;
  maxStderrBytes?: number;
}

interface ClaudeLineCallbacks {
  onDelta: (text: string) => void;
  onResult: (text: string) => void;
  onThought?: (text: string) => void;
  onToolStart?: (toolId: string, name: string) => void;
  onToolEnd?: (toolId: string, ok: boolean) => void;
  onContextCompacted?: (summary?: string) => void;
  onContextUsage?: (usedTokens: number, windowTokens?: number) => void;
}

interface ClaudeTurnUsageState {
  lastAssistantPromptTokens?: number;
  responseModel?: string;
}

function resolveClaudePromptTokens(usageObj: Record<string, unknown> | undefined): number {
  if (!usageObj || typeof usageObj !== "object") return 0;
  const inputTok = Number(usageObj.input_tokens ?? 0);
  const cacheRead = Number(usageObj.cache_read_input_tokens ?? 0);
  const cacheCreate = Number(usageObj.cache_creation_input_tokens ?? 0);
  const totalPrompt =
    (Number.isFinite(inputTok) && inputTok > 0 ? inputTok : 0) +
    (Number.isFinite(cacheRead) && cacheRead > 0 ? cacheRead : 0) +
    (Number.isFinite(cacheCreate) && cacheCreate > 0 ? cacheCreate : 0);
  return Math.round(totalPrompt);
}

function normalizeClaudeBaseModel(model: string): string {
  return model.trim().replace(/\[[^\]]+\]$/u, "").toLowerCase();
}

function inferClaudeWindowFromModelName(model?: string): number | undefined {
  if (!model) return undefined;
  if (/\[1m\]$/iu.test(model.trim())) return 1_000_000;
  return undefined;
}

function resolveClaudeContextWindow(
  modelUsageObj: Record<string, Record<string, unknown>> | undefined,
  preferredModel?: string,
): number | undefined {
  if (modelUsageObj && typeof modelUsageObj === "object") {
    const entries: Array<{ key: string; bases: string[]; window: number }> = [];
    for (const [key, entry] of Object.entries(modelUsageObj)) {
      if (!entry || typeof entry !== "object") continue;
      const cw = Number(entry.contextWindow ?? entry.context_window ?? 0);
      if (!Number.isFinite(cw) || cw <= 0) continue;
      const canonical = typeof entry.canonicalModel === "string" ? entry.canonicalModel : "";
      const bases = [key, ...(canonical ? [canonical] : [])]
        .filter(Boolean)
        .map(normalizeClaudeBaseModel);
      entries.push({ key, bases, window: Math.round(cw) });
    }
    if (entries.length > 0) {
      const trimmedPreferred = preferredModel?.trim();
      if (trimmedPreferred) {
        const exact = entries.find((e) => e.key === trimmedPreferred);
        if (exact) return exact.window;
        const targetBase = normalizeClaudeBaseModel(trimmedPreferred);
        const matched = entries.filter((e) => e.bases.includes(targetBase));
        if (matched.length > 0) {
          return matched.reduce((max, e) => (e.window > max ? e.window : max), matched[0]!.window);
        }
      }
      return entries.reduce((max, e) => (e.window > max ? e.window : max), entries[0]!.window);
    }
  }
  return inferClaudeWindowFromModelName(preferredModel);
}

export class ClaudeAdapter implements BotAgentAdapter {
  readonly framework = "claude-code" as const;
  private ctx: AdapterStartContext | null = null;
  private status: AdapterHealth["status"] = "stopped";
  private sessionId: string | undefined;
  private contextUsage: BotContextUsage | undefined;
  private knownContextWindowTokens: number | undefined;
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

  constructor(commandOverride?: string, options: ClaudeAdapterOptions = {}) {
    this.command = commandOverride || "claude";
    this.promptTimeoutMs = options.promptTimeoutMs ?? DEFAULT_CLAUDE_PROMPT_TIMEOUT_MS;
    this.postExitDrainMs = options.postExitDrainMs ?? DEFAULT_CLAUDE_POST_EXIT_DRAIN_MS;
    this.stopGraceMs = options.stopGraceMs ?? DEFAULT_SIGTERM_GRACE_MS;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_SIGKILL_GRACE_MS;
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_CLAUDE_MAX_LINE_BYTES;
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
    this.knownContextWindowTokens = undefined;
  }

  async setModel(modelId: string): Promise<void> {
    if (this.ctx) {
      this.ctx.config = { ...this.ctx.config, model: modelId.trim() || undefined };
    }
    this.knownContextWindowTokens = undefined;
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
    this.knownContextWindowTokens = undefined;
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
    ctx.log(`[claude] ready (cmd=${this.resolvedCommand}, resume=${this.sessionId ?? "new"})`);
  }

  async sendPrompt(
    input: PromptInput,
    onEvent?: (ev: NormalizedAgentEvent) => void,
  ): Promise<PromptResult> {
    if (!this.ctx || this.status !== "running") {
      throw new Error(`ClaudeAdapter not running (status=${this.status})`);
    }
    if (this.inFlightPrompt) {
      throw new Error("ClaudeAdapter already has an in-flight prompt; concurrent sendPrompt is not allowed");
    }
    this.inFlightPrompt = true;

    const cwd = resolveWorkingDir(
      input.primaryWorkingDir || this.ctx.workingDir || this.ctx.config.workingDir,
    );
    const imageDirs = (input.images ?? []).map((img) => resolveWorkingDir(path.dirname(img.filePath)));
    const additionalDirs = [
      ...new Set([
        ...(input.editableDirs ?? []).map((d) => resolveWorkingDir(d)),
        ...imageDirs,
      ]),
    ].filter((dir) => dir && dir !== cwd);
    let mcpTmpDir: string | null = null;
    let proc: Subprocess<"ignore", "pipe", "pipe"> | null = null;
    let cancelReaders: (() => Promise<void>) | null = null;

    try {
      let mcpConfigPath: string | null = null;
      if (this.ctx.mcpServers && this.ctx.mcpServers.length > 0) {
        mcpTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-bot-claude-mcp-"));
        fs.chmodSync(mcpTmpDir, 0o700);
        const mcpServersRecord: Record<
          string,
          { type: "http"; url: string; headers?: Record<string, string> }
        > = {};
        for (const srv of this.ctx.mcpServers) {
          const headers: Record<string, string> = {};
          for (const h of srv.headers ?? []) {
            if (h.name) {
              headers[h.name] = h.value;
            }
          }
          mcpServersRecord[srv.name] = {
            type: "http",
            url: srv.url,
            ...(Object.keys(headers).length > 0 ? { headers } : {}),
          };
        }
        mcpConfigPath = path.join(mcpTmpDir, "mcp-config.json");
        fs.writeFileSync(
          mcpConfigPath,
          JSON.stringify({ mcpServers: mcpServersRecord }, null, 2),
          { encoding: "utf8", mode: 0o600 },
        );
        fs.chmodSync(mcpConfigPath, 0o600);
      }

      // Place variadic `--mcp-config <file>` and `--add-dir <dirs...>` BEFORE `--output-format`
      // so variadic option parsers never consume the trailing positional prompt.
      const args = ["-p"];
      if (mcpConfigPath) {
        args.push("--mcp-config", mcpConfigPath);
      }
      for (const extraDir of additionalDirs) {
        args.push("--add-dir", extraDir);
      }
      args.push("--output-format", "stream-json", "--verbose");
      if (this.sessionId) {
        args.push("--resume", this.sessionId);
      }
      if (this.ctx.config.model?.trim()) {
        args.push("--model", this.ctx.config.model.trim());
      }
      if (this.ctx.config.skipPermissions) {
        args.push("--dangerously-skip-permissions");
      }
      const promptText =
        input.images && input.images.length > 0
          ? `${input.text}\n\n[用户附带了 ${input.images.length} 张图片，请使用 Read 工具查看：\n${input.images
              .map((img) => `- ${img.filePath}`)
              .join("\n")}\n]`
          : input.text;
      args.push(promptText);

      proc = Bun.spawn([this.resolvedCommand || this.command, ...args], {
        cwd,
        env: sealChildEnv(),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        detached: DETACHED_PROCESS_GROUP,
      });
      this.activeProc = proc;

      let finalText = "";
      let streamedText = "";
      let stderrRaw = "";
      let stderrBytes = 0;
      let stderrTruncated = false;
      let readersCancelled = false;
      const startedTools = new Set<string>();
      const openTools = new Set<string>();

      const callbacks: ClaudeLineCallbacks = {
        onDelta: (delta) => {
          streamedText += delta;
          onEvent?.({ type: "delta", text: delta });
        },
        onResult: (res) => {
          finalText = res;
        },
        onThought: (thought) => {
          onEvent?.({ type: "reasoning_delta", text: thought });
        },
        onToolStart: (toolId, name) => {
          if (startedTools.has(toolId)) return;
          startedTools.add(toolId);
          openTools.add(toolId);
          onEvent?.({ type: "tool_start", toolId, name });
        },
        onToolEnd: (toolId, ok) => {
          openTools.delete(toolId);
          onEvent?.({ type: "tool_end", toolId, ok });
        },
        onContextCompacted: (summary) => {
          onEvent?.({
            type: "context_compacted",
            source: "claude_boundary",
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
              claudeLogger.warn("Claude stderr exceeded maxBuffer; truncating further output", {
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
      const turnUsageState: ClaudeTurnUsageState = {};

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
                  claudeLogger.error("Claude stdout line exceeded max buffer limit; discarding oversized buffer", {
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
                claudeLogger.error("Claude stdout line exceeded max buffer limit; discarding oversized buffer", {
                  botId: this.ctx?.botId,
                  maxLineBytes: this.maxLineBytes,
                  observedLength: buf.length + segment.length,
                });
                buf = "";
              } else {
                const line = buf ? buf + segment : segment;
                buf = "";
                this.parseLine(line, callbacks, turnUsageState);
              }
            }
          }
          const trailing = stdoutDecoder.decode();
          if (!discardingOversizedLine) {
            const remaining = buf + trailing;
            if (remaining.trim()) {
              this.parseLine(remaining, callbacks, turnUsageState);
            }
          }
        } catch (err) {
          if (!readersCancelled) {
            claudeLogger.warn("Claude stdout reader exited with error", {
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
            label: "claude",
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
        claudeLogger.warn("Claude stdio streams remained open after process exit; cancelling readers", {
          botId: this.ctx?.botId,
          pid: proc.pid,
          drainMs,
        });
        await cancelReaders();
        await awaitWithBoundedTimeout(Promise.allSettled([stdoutDone, stderrDone]), 500, undefined);
      }

      if (timedOut) {
        const msg = `claude prompt timed out after ${this.promptTimeoutMs}ms`;
        this.lastError = msg;
        onEvent?.({ type: "error", code: "CLAUDE_TIMEOUT", message: msg });
        throw new Error(msg);
      }

      const stderrText = stderrRaw.trim();
      if (code !== 0) {
        const msg = stderrText || `claude exited with code ${code}`;
        this.lastError = msg;
        onEvent?.({ type: "error", code: "CLAUDE_EXIT", message: msg });
        throw new Error(msg);
      }

      for (const openToolId of openTools) {
        onEvent?.({ type: "tool_end", toolId: openToolId, ok: true });
      }
      openTools.clear();

      const resolvedText = (finalText || streamedText).trim();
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
      if (mcpTmpDir) {
        fs.rmSync(mcpTmpDir, { recursive: true, force: true });
      }
    }
  }

  private recordContextUsage(
    usedTokens: number,
    windowTokens: number | undefined,
    cb: ClaudeLineCallbacks,
  ): void {
    if (!Number.isFinite(usedTokens) || usedTokens <= 0) return;
    const roundedUsed = Math.round(usedTokens);
    const resolvedWindow =
      windowTokens && Number.isFinite(windowTokens) && windowTokens > 0
        ? Math.round(windowTokens)
        : this.knownContextWindowTokens;
    if (resolvedWindow) {
      this.knownContextWindowTokens = resolvedWindow;
    }
    const percentage =
      resolvedWindow && resolvedWindow > 0
        ? Math.min(100, Math.max(0, Math.round((roundedUsed / resolvedWindow) * 100)))
        : undefined;
    this.contextUsage = {
      usedTokens: roundedUsed,
      ...(resolvedWindow ? { windowTokens: resolvedWindow } : {}),
      ...(percentage !== undefined ? { percentage } : {}),
      updatedAt: new Date().toISOString(),
    };
    cb.onContextUsage?.(roundedUsed, resolvedWindow);
  }

  private parseLine(
    line: string,
    cb: ClaudeLineCallbacks,
    turnState: ClaudeTurnUsageState = {},
  ): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof obj.session_id === "string" && obj.session_id) {
      this.sessionId = obj.session_id;
    }

    if (obj.type === "system" && (obj.subtype === "compact_boundary" || obj.compact_metadata !== undefined)) {
      this.contextUsage = undefined;
      turnState.lastAssistantPromptTokens = undefined;
      const meta = obj.compact_metadata as { trigger?: unknown; pre_tokens?: unknown } | undefined;
      const summary =
        typeof obj.message === "string"
          ? obj.message
          : meta?.trigger
            ? `Claude 触发上下文压缩 (${String(meta.trigger)})`
            : undefined;
      cb.onContextCompacted?.(summary);
      return;
    }

    if (obj.type === "assistant") {
      const message = obj.message as {
        model?: string;
        usage?: Record<string, unknown>;
        content?: Array<{
          type?: string;
          text?: string;
          thinking?: string;
          id?: string;
          name?: string;
        }>;
      } | undefined;
      if (typeof message?.model === "string" && message.model.trim()) {
        turnState.responseModel = message.model.trim();
      }
      // Track latest single-request prompt tokens (authoritative context occupancy, unlike cumulative result.usage)
      const stepPromptTokens = resolveClaudePromptTokens(message?.usage);
      if (stepPromptTokens > 0) {
        turnState.lastAssistantPromptTokens = stepPromptTokens;
        const hintedWindow =
          this.knownContextWindowTokens ??
          inferClaudeWindowFromModelName(turnState.responseModel || this.ctx?.config.model);
        if (hintedWindow) {
          this.recordContextUsage(stepPromptTokens, hintedWindow, cb);
        }
      }
      for (const block of message?.content ?? []) {
        if (block.type === "thinking") {
          const thought = typeof block.thinking === "string" ? block.thinking : typeof block.text === "string" ? block.text : "";
          if (thought) cb.onThought?.(thought);
        } else if (block.type === "text" && typeof block.text === "string" && block.text) {
          cb.onDelta(block.text);
        } else if (block.type === "tool_use" && typeof block.id === "string" && block.id) {
          const toolName = typeof block.name === "string" && block.name ? block.name : "tool";
          cb.onToolStart?.(block.id, toolName);
        }
      }
    } else if (obj.type === "user") {
      const message = obj.message as {
        content?: Array<{
          type?: string;
          tool_use_id?: string;
          is_error?: boolean;
        }>;
      } | undefined;
      if (Array.isArray(message?.content)) {
        for (const block of message.content) {
          if (block?.type === "tool_result" && typeof block.tool_use_id === "string" && block.tool_use_id) {
            cb.onToolEnd?.(block.tool_use_id, !block.is_error);
          }
        }
      }
    } else if (obj.type === "result") {
      if (typeof obj.result === "string") {
        cb.onResult(obj.result);
      }
      const usageObj = obj.usage as Record<string, unknown> | undefined;
      const modelUsageObj = obj.modelUsage as Record<string, Record<string, unknown>> | undefined;
      const preferredModel = turnState.responseModel || this.ctx?.config.model;
      const windowTokens = resolveClaudeContextWindow(modelUsageObj, preferredModel);
      if (windowTokens) {
        this.knownContextWindowTokens = windowTokens;
      }
      // Prefer the final assistant request's prompt tokens (true context window occupancy)
      // and fall back to result.usage only when assistant frames omitted per-step usage.
      const fallbackPromptTokens = resolveClaudePromptTokens(usageObj);
      const fallbackRaw = usageObj
        ? Math.round(Number(usageObj.total_tokens ?? usageObj.output_tokens ?? 0))
        : 0;
      const usedTokens =
        turnState.lastAssistantPromptTokens && turnState.lastAssistantPromptTokens > 0
          ? turnState.lastAssistantPromptTokens
          : fallbackPromptTokens > 0
            ? fallbackPromptTokens
            : fallbackRaw;
      if (Number.isFinite(usedTokens) && usedTokens > 0) {
        this.recordContextUsage(usedTokens, windowTokens, cb);
      }
    }
  }

  async interrupt(): Promise<void> {
    const proc = this.activeProc;
    if (!proc) return;
    await terminateProcessTree(proc, {
      graceMs: this.stopGraceMs,
      killGraceMs: this.killGraceMs,
      label: "claude",
    });
  }

  async stop(): Promise<void> {
    this.status = "stopped";
    this.contextUsage = undefined;
    this.knownContextWindowTokens = undefined;
    await this.interrupt();
    this.activeProc = null;
  }
}
