import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpAdapter, verifyExecutable } from "./acp-adapter.js";
import { ClaudeAdapter } from "./claude-adapter.js";
import { CodexAdapter } from "./codex-adapter.js";
import type { AdapterStartContext, NormalizedAgentEvent } from "../bots/types.js";

function createTestContext(
  workingDir: string,
  overrides: Partial<AdapterStartContext> = {},
): { ctx: AdapterStartContext; logs: string[]; errors: string[] } {
  const logs: string[] = [];
  const errors: string[] = [];
  const ctx: AdapterStartContext = {
    botId: "bot-test-1",
    workingDir,
    config: { workingDir },
    log: (msg) => logs.push(msg),
    logError: (msg) => errors.push(msg),
    ...overrides,
  };
  return { ctx, logs, errors };
}

function writeExecutableBunMock(dir: string, name: string, jsBody: string): string {
  const jsPath = path.join(dir, `${name}.mjs`);
  const shPath = path.join(dir, name);
  fs.writeFileSync(jsPath, jsBody, { encoding: "utf8" });
  const script = `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`;
  fs.writeFileSync(shPath, script, { encoding: "utf8", mode: 0o755 });
  fs.chmodSync(shPath, 0o755);
  return shPath;
}

describe("Adapter executable verification & MCP mounting", () => {
  let tmpDir = "";

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-bot-adapters-test-"));
  });

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("verifyExecutable rejects missing binaries, directories, and non-executable files", () => {
    const missing = verifyExecutable("__nonexistent_cli_binary_xyz__");
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error).toContain('未找到可执行命令 "__nonexistent_cli_binary_xyz__"');
    }

    const dirCheck = verifyExecutable(tmpDir);
    expect(dirCheck.ok).toBe(false);

    const nonExecFile = path.join(tmpDir, "not-executable.sh");
    fs.writeFileSync(nonExecFile, "#!/bin/sh\necho hi\n", { mode: 0o644 });
    fs.chmodSync(nonExecFile, 0o644);
    const nonExecCheck = verifyExecutable(nonExecFile);
    expect(nonExecCheck.ok).toBe(false);

    const execFile = writeExecutableBunMock(tmpDir, "ok-cli", "process.exit(0);");
    const execCheck = verifyExecutable(execFile);
    expect(execCheck).toEqual({ ok: true, resolvedPath: execFile });
  });

  test("ClaudeAdapter, CodexAdapter, and AcpAdapter fail fast on start() when binary does not exist", async () => {
    const missingCmd = "__nonexistent_cli_binary_xyz__";

    // 1. ClaudeAdapter
    const claude = new ClaudeAdapter(missingCmd);
    const claudeCtx = createTestContext(tmpDir);
    await expect(claude.start(claudeCtx.ctx)).rejects.toThrow(
      `未找到可执行命令 "${missingCmd}"，请确认已安装对应 CLI 并加入 PATH`,
    );
    expect(claude.health().ok).toBe(false);
    expect(claude.health().status).toBe("error");
    expect(claude.health().lastError).toContain(missingCmd);
    expect(claudeCtx.errors.length).toBe(1);

    // 2. CodexAdapter
    const codex = new CodexAdapter(missingCmd);
    const codexCtx = createTestContext(tmpDir);
    await expect(codex.start(codexCtx.ctx)).rejects.toThrow(
      `未找到可执行命令 "${missingCmd}"，请确认已安装对应 CLI 并加入 PATH`,
    );
    expect(codex.health().ok).toBe(false);
    expect(codex.health().status).toBe("error");
    expect(codex.health().lastError).toContain(missingCmd);
    expect(codexCtx.errors.length).toBe(1);

    // 3. AcpAdapter
    const acp = new AcpAdapter({
      framework: "antigravity",
      command: missingCmd,
      args: () => ["acp"],
    });
    const acpCtx = createTestContext(tmpDir);
    await expect(acp.start(acpCtx.ctx)).rejects.toThrow(
      `未找到可执行命令 "${missingCmd}"，请确认已安装对应 CLI 并加入 PATH`,
    );
    expect(acp.health().ok).toBe(false);
    expect(acp.health().status).toBe("error");
    expect(acp.health().lastError).toContain(missingCmd);
    expect(acpCtx.errors.length).toBe(1);
  });

  test("ClaudeAdapter mounts 0600 --mcp-config JSON, normalizes tool events, and cleans up temp dir on exit", async () => {
    const captureFile = path.join(tmpDir, "claude-capture.json");
    const secretToken = "claude_secret_bearer_token_987654";

    const mockClaude = writeExecutableBunMock(
      tmpDir,
      "mock-claude",
      `
      import fs from "node:fs";
      import path from "node:path";

      const argv = process.argv.slice(2);
      const mcpIdx = argv.indexOf("--mcp-config");
      const mcpConfigPath = mcpIdx >= 0 ? argv[mcpIdx + 1] : null;
      let fileMode = null;
      let dirMode = null;
      let parsedConfig = null;

      if (mcpConfigPath && fs.existsSync(mcpConfigPath)) {
        fileMode = fs.statSync(mcpConfigPath).mode & 0o777;
        dirMode = fs.statSync(path.dirname(mcpConfigPath)).mode & 0o777;
        parsedConfig = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8"));
      }

      fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
        argv,
        mcpConfigPath,
        nextArgAfterMcpConfig: mcpIdx >= 0 ? argv[mcpIdx + 2] : null,
        promptArg: argv[argv.length - 1],
        fileMode,
        dirMode,
        parsedConfig,
      }));

      if (argv[argv.length - 1] === "__FAIL__") {
        console.error("simulated claude failure");
        process.exit(1);
      }

      const lines = [
        { type: "system", session_id: "claude-sess-001" },
        {
          type: "assistant",
          session_id: "claude-sess-001",
          message: {
            content: [
              { type: "thinking", thinking: "先调用微信回复工具" },
              { type: "tool_use", id: "toolu_reply_1", name: "mcp__hub-bot__hub_reply" },
              { type: "tool_use", id: "toolu_reply_1", name: "mcp__hub-bot__hub_reply" },
              { type: "tool_use", id: "toolu_fail_2", name: "Bash" }
            ]
          }
        },
        {
          type: "user",
          session_id: "claude-sess-001",
          message: {
            content: [
              { type: "tool_result", tool_use_id: "toolu_reply_1", is_error: false },
              { type: "tool_result", tool_use_id: "toolu_fail_2", is_error: true }
            ]
          }
        },
        {
          type: "assistant",
          session_id: "claude-sess-001",
          message: {
            content: [
              { type: "tool_use", id: "toolu_unclosed_3", name: "Read" },
              { type: "text", text: "Claude 处理完成" }
            ]
          }
        },
        { type: "result", session_id: "claude-sess-001", result: "Claude 处理完成" }
      ];

      for (const l of lines) {
        process.stdout.write(JSON.stringify(l) + "\\n");
      }
      `,
    );

    const adapter = new ClaudeAdapter(mockClaude);
    const { ctx } = createTestContext(tmpDir, {
      mcpServers: [
        {
          type: "http",
          name: "hub-bot",
          url: "http://127.0.0.1:9900/mcp/bots/bot-claude",
          headers: [{ name: "Authorization", value: `Bearer ${secretToken}` }],
        },
      ],
    });

    await adapter.start(ctx);
    expect(adapter.health().ok).toBe(true);

    const events: NormalizedAgentEvent[] = [];
    const res = await adapter.sendPrompt({ text: "你好 Claude" }, (ev) => events.push(ev));

    expect(res.finalText).toBe("Claude 处理完成");
    expect(res.sessionId).toBe("claude-sess-001");

    const captured = JSON.parse(fs.readFileSync(captureFile, "utf8")) as {
      argv: string[];
      mcpConfigPath: string;
      nextArgAfterMcpConfig: string;
      promptArg: string;
      fileMode: number;
      dirMode: number;
      parsedConfig: {
        mcpServers: Record<string, { type: string; url: string; headers?: Record<string, string> }>;
      };
    };

    // Secret token must NEVER appear in CLI arguments
    expect(captured.argv.join(" ")).not.toContain(secretToken);
    expect(captured.promptArg).toBe("你好 Claude");
    // Ensure variadic --mcp-config is followed by an option flag, not the positional prompt
    expect(captured.nextArgAfterMcpConfig.startsWith("-")).toBe(true);

    // Permissions: 0700 dir, 0600 file
    expect(captured.dirMode).toBe(0o700);
    expect(captured.fileMode).toBe(0o600);
    expect(captured.parsedConfig).toEqual({
      mcpServers: {
        "hub-bot": {
          type: "http",
          url: "http://127.0.0.1:9900/mcp/bots/bot-claude",
          headers: {
            Authorization: `Bearer ${secretToken}`,
          },
        },
      },
    });

    // Temp file and directory must be completely removed after sendPrompt completes
    expect(fs.existsSync(captured.mcpConfigPath)).toBe(false);
    expect(fs.existsSync(path.dirname(captured.mcpConfigPath))).toBe(false);

    // Verify normalized tool events (including dedup of toolu_reply_1 & auto-close of toolu_unclosed_3)
    const toolEvents = events.filter((e) => e.type === "tool_start" || e.type === "tool_end");
    expect(toolEvents).toEqual([
      { type: "tool_start", toolId: "toolu_reply_1", name: "mcp__hub-bot__hub_reply" },
      { type: "tool_start", toolId: "toolu_fail_2", name: "Bash" },
      { type: "tool_end", toolId: "toolu_reply_1", ok: true },
      { type: "tool_end", toolId: "toolu_fail_2", ok: false },
      { type: "tool_start", toolId: "toolu_unclosed_3", name: "Read" },
      { type: "tool_end", toolId: "toolu_unclosed_3", ok: true },
    ]);
    expect(events.at(-1)).toEqual({
      type: "done",
      finalText: "Claude 处理完成",
      sessionId: "claude-sess-001",
    });

    // Even when child exits non-zero, temporary MCP directory must still be cleaned up
    await expect(adapter.sendPrompt({ text: "__FAIL__" })).rejects.toThrow("simulated claude failure");
    const failedCapture = JSON.parse(fs.readFileSync(captureFile, "utf8")) as { mcpConfigPath: string };
    expect(fs.existsSync(failedCapture.mcpConfigPath)).toBe(false);
    expect(fs.existsSync(path.dirname(failedCapture.mcpConfigPath))).toBe(false);
  });

  test("CodexAdapter passes -c mcp_servers overrides, injects Bearer token via child env only, and normalizes tool events", async () => {
    const captureFile = path.join(tmpDir, "codex-capture.json");
    const secretToken = "codex_secret_bearer_token_112233";

    const mockCodex = writeExecutableBunMock(
      tmpDir,
      "mock-codex",
      `
      import fs from "node:fs";

      const argv = process.argv.slice(2);
      fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
        argv,
        tokenEnv0: process.env.HUB_BOT_MCP_TOKEN_0 ?? null,
      }));

      const lines = [
        { type: "thread.started", thread_id: "codex-thread-777" },
        {
          type: "item.started",
          item: { id: "call_mcp_1", type: "mcp_tool_call", server: "hub_bot", tool: "hub_reply" }
        },
        {
          type: "item.completed",
          item: { id: "call_mcp_1", type: "mcp_tool_call", server: "hub_bot", tool: "hub_reply", status: "completed" }
        },
        {
          type: "item.started",
          item: { id: "call_cmd_2", type: "command_execution", command: "ls -la" }
        },
        {
          type: "item.completed",
          item: { id: "call_cmd_2", type: "command_execution", command: "ls -la", status: "failed", exit_code: 2 }
        },
        {
          type: "item.completed",
          item: { id: "msg_1", type: "agent_message", text: "Codex 回复成功" }
        }
      ];

      for (const l of lines) {
        process.stdout.write(JSON.stringify(l) + "\\n");
      }
      `,
    );

    const adapter = new CodexAdapter(mockCodex);
    const { ctx } = createTestContext(tmpDir, {
      mcpServers: [
        {
          type: "http",
          name: "hub-bot",
          url: "http://127.0.0.1:9900/mcp/bots/bot-codex",
          headers: [{ name: "Authorization", value: `Bearer ${secretToken}` }],
        },
      ],
    });

    await adapter.start(ctx);
    expect(adapter.health().ok).toBe(true);

    const events: NormalizedAgentEvent[] = [];
    const res = await adapter.sendPrompt({ text: "你好 Codex" }, (ev) => events.push(ev));

    expect(res.finalText).toBe("Codex 回复成功");
    expect(res.sessionId).toBe("codex-thread-777");

    const captured = JSON.parse(fs.readFileSync(captureFile, "utf8")) as {
      argv: string[];
      tokenEnv0: string | null;
    };

    // Plaintext Bearer token must NEVER appear in argv, only in child env var
    expect(captured.argv.join(" ")).not.toContain(secretToken);
    expect(process.env.HUB_BOT_MCP_TOKEN_0).toBeUndefined();
    expect(captured.tokenEnv0).toBe(secretToken);

    // Check -c TOML overrides appear before trailing prompt text
    const urlOverride = `mcp_servers.hub_bot.url="http://127.0.0.1:9900/mcp/bots/bot-codex"`;
    const envOverride = `mcp_servers.hub_bot.bearer_token_env_var="HUB_BOT_MCP_TOKEN_0"`;
    const urlIdx = captured.argv.indexOf(urlOverride);
    const envIdx = captured.argv.indexOf(envOverride);
    const promptIdx = captured.argv.indexOf("你好 Codex");

    expect(urlIdx).toBeGreaterThan(0);
    expect(captured.argv[urlIdx - 1]).toBe("-c");
    expect(envIdx).toBeGreaterThan(0);
    expect(captured.argv[envIdx - 1]).toBe("-c");
    expect(promptIdx).toBe(captured.argv.length - 1);
    expect(urlIdx).toBeLessThan(promptIdx);
    expect(envIdx).toBeLessThan(promptIdx);

    // Verify normalized tool events
    const toolEvents = events.filter((e) => e.type === "tool_start" || e.type === "tool_end");
    expect(toolEvents).toEqual([
      { type: "tool_start", toolId: "call_mcp_1", name: "hub_bot/hub_reply" },
      { type: "tool_end", toolId: "call_mcp_1", ok: true },
      { type: "tool_start", toolId: "call_cmd_2", name: "ls -la" },
      { type: "tool_end", toolId: "call_cmd_2", ok: false },
    ]);
    expect(events.at(-1)).toEqual({
      type: "done",
      finalText: "Codex 回复成功",
      sessionId: "codex-thread-777",
    });

    // Multi-folder scope & read-only scope resume checks on CodexAdapter + ClaudeAdapter
    const extraDirA = path.join(tmpDir, "extra-a");
    const extraDirB = path.join(tmpDir, "extra-b");
    fs.mkdirSync(extraDirA, { recursive: true });
    fs.mkdirSync(extraDirB, { recursive: true });

    await adapter.sendPrompt({
      text: "跨目录修改",
      primaryWorkingDir: tmpDir,
      editableDirs: [tmpDir, extraDirA, extraDirB],
    });
    const resumedCapture = JSON.parse(fs.readFileSync(captureFile, "utf8")) as { argv: string[] };
    const resumeIdx = resumedCapture.argv.indexOf("resume");
    const addDirIdx = resumedCapture.argv.indexOf("--add-dir");
    expect(resumeIdx).toBeGreaterThan(0);
    // --add-dir MUST appear before `resume <thread_id>` in Codex CLI
    expect(addDirIdx).toBeGreaterThan(0);
    expect(addDirIdx).toBeLessThan(resumeIdx);
    expect(resumedCapture.argv).toContain("--all");
    expect(resumedCapture.argv).toContain(extraDirA);
    expect(resumedCapture.argv).toContain(extraDirB);

    await adapter.sendPrompt({
      text: "只读咨询",
      primaryWorkingDir: tmpDir,
      editableDirs: [],
      readOnlyScope: true,
    });
    const roCapture = JSON.parse(fs.readFileSync(captureFile, "utf8")) as { argv: string[] };
    expect(roCapture.argv.slice(0, 3)).toEqual(["exec", "-s", "read-only"]);
  });
});

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("Adapter process-tree lifecycle, ACP state cleanup & concurrency guards", () => {
  let tmpDir = "";

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-bot-adapters-p05-"));
  });

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("AcpAdapter clears loadedSessions and contextUsage on abnormal exit, and discards oversized stdout lines without blocking", async () => {
    const rpcLogFile = path.join(tmpDir, "acp-crash-rpc.jsonl");
    const mockAcp = writeExecutableBunMock(
      tmpDir,
      "mock-acp-crash",
      `
      import fs from "node:fs";
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        fs.appendFileSync(${JSON.stringify(rpcLogFile)}, JSON.stringify(msg) + "\\n");
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
        } else if (msg.method === "session/new") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-crash-" + process.pid } }) + "\\n");
        } else if (msg.method === "session/resume") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } }) + "\\n");
        } else if (msg.method === "session/prompt") {
          const text = msg.params?.prompt?.[0]?.text ?? "";
          if (text === "__OVERSIZED__") {
            // Emit an oversized line (> 512 chars) followed by a valid update + response
            process.stdout.write("X".repeat(2048) + "\\n");
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: { update: { sessionUpdate: "usage_update", used: 12000, size: 100000 } }
            }) + "\\n");
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "after-oversized-ok" } } }
            }) + "\\n");
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
          } else if (text === "__CRASH__") {
            process.exit(42);
          }
        }
      });
      `,
    );

    const adapter = new AcpAdapter({
      framework: "antigravity",
      command: mockAcp,
      args: () => ["acp"],
      maxStdoutLineBytes: 512,
    });
    const { ctx, errors } = createTestContext(tmpDir);

    try {
      await adapter.start(ctx);
      const firstSessionId = adapter.health().sessionId;
      expect(firstSessionId).toBeTruthy();

      // 1. Oversized stdout line is dropped without blocking subsequent valid JSON-RPC frames
      const res = await adapter.sendPrompt({ text: "__OVERSIZED__" });
      expect(res.finalText).toBe("after-oversized-ok");
      expect(errors.some((e) => e.includes("stdout 单行超出上限"))).toBe(true);
      expect(adapter.health().contextUsage?.usedTokens).toBe(12000);

      // 2. Crash the ACP subprocess -> watchExit must clear contextUsage and loadedSessions
      await expect(adapter.sendPrompt({ text: "__CRASH__" })).rejects.toThrow(/exited \(code=42\)/);
      expect(adapter.health().status).toBe("stopped");
      expect(adapter.health().contextUsage).toBeUndefined();
      expect(adapter.health().lastError).toContain("42");

      // 3. Restart (new process gets a new sessionId) and call switchSession with firstSessionId:
      //    if loadedSessions had NOT been cleared by watchExit, switchSession would skip session/resume RPC.
      await adapter.start(ctx);
      expect(adapter.health().sessionId).not.toBe(firstSessionId);
      await adapter.switchSession({ cwd: tmpDir, resumeSessionId: firstSessionId });
      const rpcCalls = fs
        .readFileSync(rpcLogFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { method?: string; params?: { sessionId?: string } });
      expect(
        rpcCalls.some((m) => m.method === "session/resume" && m.params?.sessionId === firstSessionId),
      ).toBe(true);
    } finally {
      await adapter.stop();
    }
  });

  test("AcpAdapter pumpStderr continuous noise cannot bypass maxPromptDurationMs timeout cap", async () => {
    const mockAcpNoisy = writeExecutableBunMock(
      tmpDir,
      "mock-acp-noisy-stderr",
      `
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      let noiseTimer = null;
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
        } else if (msg.method === "session/new") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-noisy-1" } }) + "\\n");
        } else if (msg.method === "session/prompt") {
          // Continuously spam stderr every 15ms and never reply
          noiseTimer = setInterval(() => {
            process.stderr.write("noisy progress tick\\n");
          }, 15);
        } else if (msg.method === "session/cancel") {
          if (noiseTimer) clearInterval(noiseTimer);
        }
      });
      `,
    );

    const adapter = new AcpAdapter({
      framework: "antigravity",
      command: mockAcpNoisy,
      args: () => ["acp"],
      promptTimeoutMs: 120,
      maxPromptDurationMs: 260,
      stderrTouchThrottleMs: 10,
      stopGraceMs: 150,
    });
    const { ctx } = createTestContext(tmpDir);

    try {
      await adapter.start(ctx);
      const startedAt = Date.now();
      await expect(adapter.sendPrompt({ text: "hang with stderr" })).rejects.toThrow(/timed out/i);
      const elapsed = Date.now() - startedAt;
      expect(elapsed).toBeGreaterThanOrEqual(200);
      expect(elapsed).toBeLessThan(1_500);
    } finally {
      await adapter.stop();
    }
  });

  test("AcpAdapter stop() escalates to SIGKILL via terminateProcessTree when child ignores EOF and SIGTERM", async () => {
    const pidFile = path.join(tmpDir, "acp-stubborn.pid");
    const mockAcpStubborn = writeExecutableBunMock(
      tmpDir,
      "mock-acp-stubborn",
      `
      import fs from "node:fs";
      import readline from "node:readline";
      process.on("SIGTERM", () => {});
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      // Keep event loop alive even after stdin EOF
      setInterval(() => {}, 1000);
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
        } else if (msg.method === "session/new") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-stubborn-1" } }) + "\\n");
        }
      });
      `,
    );

    const adapter = new AcpAdapter({
      framework: "antigravity",
      command: mockAcpStubborn,
      args: () => ["acp"],
      stopGraceMs: 150,
    });
    const { ctx } = createTestContext(tmpDir);
    await adapter.start(ctx);

    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    expect(isPidAlive(pid)).toBe(true);

    const stopStart = Date.now();
    await adapter.stop();
    expect(Date.now() - stopStart).toBeLessThan(2_500);
    expect(isPidAlive(pid)).toBe(false);
    expect(adapter.health().status).toBe("stopped");
  });

  test("ClaudeAdapter rejects concurrent sendPrompt via inFlightPrompt mutex, converges on stop() (even ignoring SIGTERM), and bounds post-exit stream drain", async () => {
    const pidFile = path.join(tmpDir, "claude-stubborn.pid");
    const mockClaude = writeExecutableBunMock(
      tmpDir,
      "mock-claude-lifecycle",
      `
      import fs from "node:fs";
      const argv = process.argv.slice(2);
      const prompt = argv[argv.length - 1];
      if (prompt === "__STUBBORN__") {
        process.on("SIGTERM", () => {});
        fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
        process.stdout.write(JSON.stringify({ type: "system", session_id: "claude-stub-1" }) + "\\n");
        setInterval(() => {}, 1000);
      } else if (prompt === "__SLOW__") {
        process.stdout.write(JSON.stringify({ type: "system", session_id: "claude-slow-1" }) + "\\n");
        setTimeout(() => {
          process.stdout.write(JSON.stringify({ type: "result", session_id: "claude-slow-1", result: "slow-done" }) + "\\n");
          process.exit(0);
        }, 180);
      }
      `,
    );

    const adapter = new ClaudeAdapter(mockClaude, {
      stopGraceMs: 150,
      killGraceMs: 1_000,
      postExitDrainMs: 200,
    });
    const { ctx } = createTestContext(tmpDir);
    await adapter.start(ctx);

    // 1. Concurrent sendPrompt rejected by mutex while first prompt completes normally
    const first = adapter.sendPrompt({ text: "__SLOW__" });
    await expect(adapter.sendPrompt({ text: "__SLOW__" })).rejects.toThrow(/in-flight prompt/i);
    const firstRes = await first;
    expect(firstRes.finalText).toBe("slow-done");

    // 2. stop() reliably escalates SIGTERM->SIGKILL on stubborn child and converges
    const stubbornPrompt = adapter.sendPrompt({ text: "__STUBBORN__" });
    const waitDeadline = Date.now() + 2_000;
    while (!fs.existsSync(pidFile) && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const stubbornPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    expect(isPidAlive(stubbornPid)).toBe(true);

    const stopStart = Date.now();
    await adapter.stop();
    expect(Date.now() - stopStart).toBeLessThan(2_000);
    expect(isPidAlive(stubbornPid)).toBe(false);
    await expect(stubbornPrompt).rejects.toThrow();

    // 3. Post-exit bounded drain: grandchild holds stdout/stderr fd open, sendPrompt still converges
    const gcPidFile = path.join(tmpDir, "claude-gc.pid");
    const mockClaudeInheritedFd = path.join(tmpDir, "mock-claude-fd");
    fs.writeFileSync(
      mockClaudeInheritedFd,
      `#!/bin/sh
sleep 30 &
echo $! > ${JSON.stringify(gcPidFile)}
printf '{"type":"system","session_id":"claude-fd-1"}\\n'
printf '{"type":"result","session_id":"claude-fd-1","result":"fd-converged"}\\n'
exit 0
`,
      { mode: 0o755 },
    );
    fs.chmodSync(mockClaudeInheritedFd, 0o755);

    const fdAdapter = new ClaudeAdapter(mockClaudeInheritedFd, { postExitDrainMs: 150 });
    await fdAdapter.start(ctx);
    try {
      const t0 = Date.now();
      const fdRes = await fdAdapter.sendPrompt({ text: "test-fd" });
      expect(fdRes.finalText).toBe("fd-converged");
      expect(Date.now() - t0).toBeLessThan(1_500);
    } finally {
      if (fs.existsSync(gcPidFile)) {
        const gcPid = Number(fs.readFileSync(gcPidFile, "utf8").trim());
        if (Number.isInteger(gcPid) && gcPid > 0) {
          try {
            process.kill(gcPid, "SIGKILL");
          } catch {
            // already dead
          }
        }
      }
      await fdAdapter.stop();
    }
  });

  test("CodexAdapter rejects concurrent sendPrompt via inFlightPrompt mutex and converges on stop() (even ignoring SIGTERM)", async () => {
    const pidFile = path.join(tmpDir, "codex-stubborn.pid");
    const mockCodex = writeExecutableBunMock(
      tmpDir,
      "mock-codex-lifecycle",
      `
      import fs from "node:fs";
      const argv = process.argv.slice(2);
      const prompt = argv[argv.length - 1];
      if (prompt === "__STUBBORN__") {
        process.on("SIGTERM", () => {});
        fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
        process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "codex-stub-1" }) + "\\n");
        setInterval(() => {}, 1000);
      } else if (prompt === "__SLOW__") {
        process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "codex-slow-1" }) + "\\n");
        setTimeout(() => {
          process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "codex-slow-done" } }) + "\\n");
          process.exit(0);
        }, 180);
      }
      `,
    );

    const adapter = new CodexAdapter(mockCodex, {
      stopGraceMs: 150,
      killGraceMs: 1_000,
      postExitDrainMs: 200,
    });
    const { ctx } = createTestContext(tmpDir);
    await adapter.start(ctx);

    // 1. Concurrent sendPrompt rejected by mutex while first completes normally
    const first = adapter.sendPrompt({ text: "__SLOW__" });
    await expect(adapter.sendPrompt({ text: "__SLOW__" })).rejects.toThrow(/in-flight prompt/i);
    const firstRes = await first;
    expect(firstRes.finalText).toBe("codex-slow-done");

    // 2. stop() reliably escalates SIGTERM->SIGKILL on stubborn child and converges
    const stubbornPrompt = adapter.sendPrompt({ text: "__STUBBORN__" });
    const waitDeadline = Date.now() + 2_000;
    while (!fs.existsSync(pidFile) && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const stubbornPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    expect(isPidAlive(stubbornPid)).toBe(true);

    const stopStart = Date.now();
    await adapter.stop();
    expect(Date.now() - stopStart).toBeLessThan(2_000);
    expect(isPidAlive(stubbornPid)).toBe(false);
    await expect(stubbornPrompt).rejects.toThrow();
  });
});
