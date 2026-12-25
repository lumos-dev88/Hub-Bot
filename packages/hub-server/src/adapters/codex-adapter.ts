/**
 * Forge Hub — Codex Adapter (`codex exec --json` / `codex exec resume <id> --json`)
 *
 * Uses Codex CLI's structured JSONL event stream, persisting `thread_id`
 * so subsequent turns continue the same session seamlessly.
 */

import type { Subprocess } from "bun";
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
  private readonly command: string;
  private resolvedCommand: string | undefined;

  constructor(commandOverride?: string) {
    this.command = commandOverride || "codex";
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

    const proc = Bun.spawn([this.resolvedCommand || this.command, ...args], {
      cwd,
      env: sealChildEnv(extraEnv),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.activeProc = proc;

    let finalText = "";
    let stderrText = "";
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

    const stderrDone = new Response(proc.stderr)
      .text()
      .then((t) => {
        stderrText = t.trim();
      })
      .catch(() => {});

    const decoder = new TextDecoder();
    let buf = "";

    try {
      for await (const chunk of proc.stdout) {
        buf += decoder.decode(chunk, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          this.parseLine(line, callbacks);
        }
      }
      if (buf.trim()) {
        this.parseLine(buf, callbacks);
      }

      const code = await proc.exited;
      await stderrDone;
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
      if (this.activeProc === proc) this.activeProc = null;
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
    if (!this.activeProc) return;
    try {
      this.activeProc.kill("SIGTERM");
    } catch {
      // ignore
    }
  }

  async stop(): Promise<void> {
    await this.interrupt();
    this.activeProc = null;
    this.contextUsage = undefined;
    this.status = "stopped";
  }
}
