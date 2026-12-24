/**
 * Forge Hub — Codex Adapter (`codex exec --json` / `codex exec resume <id> --json`)
 *
 * Uses Codex CLI's structured JSONL event stream, persisting `thread_id`
 * so subsequent turns continue the same session seamlessly.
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

export class CodexAdapter implements BotAgentAdapter {
  readonly framework = "codex" as const;
  private ctx: AdapterStartContext | null = null;
  private status: AdapterHealth["status"] = "stopped";
  private sessionId: string | undefined;
  private lastError: string | undefined;
  private activeProc: Subprocess<"ignore", "pipe", "pipe"> | null = null;
  private readonly command: string;

  constructor(commandOverride?: string) {
    this.command = commandOverride || resolveExecutable("codex");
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
    ctx.log(`[codex] ready (cmd=${this.command}, resume=${this.sessionId ?? "new"})`);
  }

  async sendPrompt(
    input: PromptInput,
    onEvent?: (ev: NormalizedAgentEvent) => void,
  ): Promise<PromptResult> {
    if (!this.ctx || this.status !== "running") {
      throw new Error(`CodexAdapter not running (status=${this.status})`);
    }

    const cwd = resolveWorkingDir(this.ctx.workingDir || this.ctx.config.workingDir);
    const args: string[] = ["exec"];
    if (this.sessionId) {
      args.push("resume", this.sessionId);
    }
    args.push("--json", "--skip-git-repo-check");
    if (this.ctx.config.model?.trim()) {
      args.push("--model", this.ctx.config.model.trim());
    }
    if (this.ctx.config.approvalMode === "auto") {
      args.push("--full-auto");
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
            (text) => {
              finalText = finalText ? `${finalText}\n${text}` : text;
              onEvent?.({ type: "delta", text });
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
          (text) => {
            finalText = finalText ? `${finalText}\n${text}` : text;
            onEvent?.({ type: "delta", text });
          },
          (thought) => {
            onEvent?.({ type: "reasoning_delta", text: thought });
          },
        );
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

  private parseLine(line: string, onMessage: (text: string) => void, onThought?: (text: string) => void): void {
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

    if (obj.type === "item.completed") {
      const item = obj.item as { type?: string; text?: string; summary?: string } | undefined;
      if (item?.type === "reasoning") {
        const thought = typeof item.text === "string" ? item.text : typeof item.summary === "string" ? item.summary : "";
        if (thought.trim()) onThought?.(thought.trim());
      } else if (item?.type === "agent_message" && typeof item.text === "string" && item.text.trim()) {
        onMessage(item.text.trim());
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
    this.status = "stopped";
  }
}
