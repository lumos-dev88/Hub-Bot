/**
 * Forge Hub — Claude Code Adapter (`claude -p --output-format stream-json --verbose`)
 *
 * Runs each turn as a clean structured stream-json invocation and persists `session_id`
 * so subsequent turns continue the same conversation via `--resume <session_id>`.
 */

import type { Subprocess } from "bun";
import { resolveExecutable, resolveWorkingDir, sealChildEnv } from "./acp-adapter.js";
import type {
  AdapterHealth,
  AdapterStartContext,
  BotAgentAdapter,
  NormalizedAgentEvent,
  PromptInput,
  PromptResult,
} from "../bots/types.js";

export class ClaudeAdapter implements BotAgentAdapter {
  readonly framework = "claude-code" as const;
  private ctx: AdapterStartContext | null = null;
  private status: AdapterHealth["status"] = "stopped";
  private sessionId: string | undefined;
  private lastError: string | undefined;
  private activeProc: Subprocess<"ignore", "pipe", "pipe"> | null = null;
  private readonly command: string;

  constructor(commandOverride?: string) {
    this.command = commandOverride || resolveExecutable("claude");
  }

  health(): AdapterHealth {
    return {
      ok: this.status === "running",
      status: this.status,
      sessionId: this.sessionId,
      lastError: this.lastError,
      ...(this.ctx?.config.model?.trim() ? { currentModelId: this.ctx.config.model.trim() } : {}),
    };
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
    return { sessionId: this.sessionId };
  }

  async start(ctx: AdapterStartContext): Promise<void> {
    this.ctx = ctx;
    this.sessionId = ctx.resumeSessionId;
    this.lastError = undefined;
    this.status = "running";
    ctx.log(`[claude] ready (cmd=${this.command}, resume=${this.sessionId ?? "new"})`);
  }

  async sendPrompt(
    input: PromptInput,
    onEvent?: (ev: NormalizedAgentEvent) => void,
  ): Promise<PromptResult> {
    if (!this.ctx || this.status !== "running") {
      throw new Error(`ClaudeAdapter not running (status=${this.status})`);
    }

    const cwd = resolveWorkingDir(this.ctx.workingDir || this.ctx.config.workingDir);
    const args = ["-p", "--output-format", "stream-json", "--verbose"];
    if (this.sessionId) {
      args.push("--resume", this.sessionId);
    }
    if (this.ctx.config.model?.trim()) {
      args.push("--model", this.ctx.config.model.trim());
    }
    if (this.ctx.config.skipPermissions) {
      args.push("--dangerously-skip-permissions");
    }
    args.push(input.text);

    const proc = Bun.spawn([this.command, ...args], {
      cwd,
      env: sealChildEnv(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.activeProc = proc;

    let finalText = "";
    let streamedText = "";
    let stderrText = "";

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
          this.parseLine(
            line,
            (delta) => {
              streamedText += delta;
              onEvent?.({ type: "delta", text: delta });
            },
            (res) => {
              finalText = res;
            },
            (thought) => {
              onEvent?.({ type: "reasoning_delta", text: thought });
            },
          );
        }
      }
      if (buf.trim()) {
        this.parseLine(
          buf,
          (delta) => {
            streamedText += delta;
            onEvent?.({ type: "delta", text: delta });
          },
          (res) => {
            finalText = res;
          },
          (thought) => {
            onEvent?.({ type: "reasoning_delta", text: thought });
          },
        );
      }

      const code = await proc.exited;
      await stderrDone;
      if (code !== 0) {
        const msg = stderrText || `claude exited with code ${code}`;
        this.lastError = msg;
        onEvent?.({ type: "error", code: "CLAUDE_EXIT", message: msg });
        throw new Error(msg);
      }

      const resolvedText = (finalText || streamedText).trim();
      this.lastError = undefined;
      onEvent?.({ type: "done", finalText: resolvedText, sessionId: this.sessionId });
      return { finalText: resolvedText, sessionId: this.sessionId, stopReason: "end_turn" };
    } finally {
      if (this.activeProc === proc) this.activeProc = null;
    }
  }

  private parseLine(
    line: string,
    onDelta: (text: string) => void,
    onResult: (text: string) => void,
    onThought?: (text: string) => void,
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

    if (obj.type === "assistant") {
      const message = obj.message as { content?: Array<{ type?: string; text?: string; thinking?: string }> } | undefined;
      for (const block of message?.content ?? []) {
        if (block.type === "thinking") {
          const thought = typeof block.thinking === "string" ? block.thinking : typeof block.text === "string" ? block.text : "";
          if (thought) onThought?.(thought);
        } else if (block.type === "text" && typeof block.text === "string" && block.text) {
          onDelta(block.text);
        }
      }
    } else if (obj.type === "result" && typeof obj.result === "string") {
      onResult(obj.result);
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
    this.status = "stopped";
  }
}
