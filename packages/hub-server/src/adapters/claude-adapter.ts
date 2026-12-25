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
import { resolveWorkingDir, sealChildEnv, verifyExecutable } from "./acp-adapter.js";
import type {
  AdapterHealth,
  AdapterStartContext,
  BotAgentAdapter,
  NormalizedAgentEvent,
  PromptInput,
  PromptResult,
} from "../bots/types.js";

interface ClaudeLineCallbacks {
  onDelta: (text: string) => void;
  onResult: (text: string) => void;
  onThought?: (text: string) => void;
  onToolStart?: (toolId: string, name: string) => void;
  onToolEnd?: (toolId: string, ok: boolean) => void;
}

export class ClaudeAdapter implements BotAgentAdapter {
  readonly framework = "claude-code" as const;
  private ctx: AdapterStartContext | null = null;
  private status: AdapterHealth["status"] = "stopped";
  private sessionId: string | undefined;
  private lastError: string | undefined;
  private activeProc: Subprocess<"ignore", "pipe", "pipe"> | null = null;
  private readonly command: string;
  private resolvedCommand: string | undefined;

  constructor(commandOverride?: string) {
    this.command = commandOverride || "claude";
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
      });
      this.activeProc = proc;

      let finalText = "";
      let streamedText = "";
      let stderrText = "";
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
      };

      const stderrDone = new Response(proc.stderr)
        .text()
        .then((t) => {
          stderrText = t.trim();
        })
        .catch(() => {});

      const decoder = new TextDecoder();
      let buf = "";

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
      if (proc && this.activeProc === proc) {
        this.activeProc = null;
      }
      if (mcpTmpDir) {
        fs.rmSync(mcpTmpDir, { recursive: true, force: true });
      }
    }
  }

  private parseLine(line: string, cb: ClaudeLineCallbacks): void {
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
      const message = obj.message as {
        content?: Array<{
          type?: string;
          text?: string;
          thinking?: string;
          id?: string;
          name?: string;
        }>;
      } | undefined;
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
    } else if (obj.type === "result" && typeof obj.result === "string") {
      cb.onResult(obj.result);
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
