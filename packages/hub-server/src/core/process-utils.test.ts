import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  appendBoundedBuffer,
  DETACHED_PROCESS_GROUP,
  terminateProcessTree,
} from "./managed-subprocess.js";
import { execFileText, spawnText } from "./process-utils.js";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// ── execFileText ────────────────────────────────────────────────────────────

describe("execFileText", () => {
  test("captures stdout from echo", async () => {
    const result = await execFileText("echo", ["hello"]);
    expect(result).toBe("hello\n");
  });

  test("captures multi-word echo", async () => {
    const result = await execFileText("echo", ["hello", "world"]);
    expect(result).toBe("hello world\n");
  });

  test("returns empty string for empty echo", async () => {
    const result = await execFileText("echo", ["-n", ""]);
    expect(result).toBe("");
  });

  test("respects cwd option", async () => {
    const result = await execFileText("pwd", [], { cwd: "/tmp" });
    expect(["/tmp", "/private/tmp"]).toContain(result.trim());
  });

  test("respects env option", async () => {
    const result = await execFileText("env", [], {
      env: { ...process.env, TEST_FORGE_VAR: "forge_value" },
    });
    expect(result).toContain("TEST_FORGE_VAR=forge_value");
  });

  test("rejects on non-zero exit code", async () => {
    await expect(execFileText("false", [])).rejects.toThrow();
  });

  test("rejects on command not found", async () => {
    await expect(
      execFileText("__nonexistent_command_12345__", []),
    ).rejects.toThrow();
  });
});

// ── spawnText ───────────────────────────────────────────────────────────────

describe("spawnText", () => {
  test("captures stdout from echo", async () => {
    const { stdout } = await spawnText("echo", ["hello"]);
    expect(stdout).toBe("hello\n");
  });

  test("returns empty stderr on success", async () => {
    const { stderr } = await spawnText("echo", ["hello"]);
    expect(stderr).toBe("");
  });

  test("captures stderr", async () => {
    // sh -c writes to stderr via >&2
    const { stderr } = await spawnText("sh", ["-c", "echo oops >&2"]);
    expect(stderr).toBe("oops\n");
  });

  test("pipes input via stdin", async () => {
    const { stdout } = await spawnText("cat", [], { input: "from stdin" });
    expect(stdout).toBe("from stdin");
  });

  test("respects cwd option", async () => {
    const { stdout } = await spawnText("pwd", [], { cwd: "/tmp" });
    expect(["/tmp", "/private/tmp"]).toContain(stdout.trim());
  });

  test("respects env option", async () => {
    const { stdout } = await spawnText("sh", ["-c", "echo $MY_VAR"], {
      env: { ...process.env, MY_VAR: "hello_forge" },
    });
    expect(stdout.trim()).toBe("hello_forge");
  });

  test("rejects on non-zero exit code", async () => {
    await expect(spawnText("false", [])).rejects.toThrow();
  });

  test("rejects with stderr content as error message", async () => {
    try {
      await spawnText("sh", ["-c", "echo bad >&2; exit 1"]);
      throw new Error("should have rejected");
    } catch (err: unknown) {
      expect((err as Error).message).toBe("bad");
    }
  });

  test("rejects on command not found", async () => {
    await expect(
      spawnText("__nonexistent_command_12345__", []),
    ).rejects.toThrow();
  });

  test("rejects on timeout", async () => {
    await expect(
      spawnText("sleep", ["10"], { timeoutMs: 100 }),
    ).rejects.toThrow(/timeout/i);
  });

  test("multi-line stdout is captured fully", async () => {
    const { stdout } = await spawnText("sh", [
      "-c",
      "echo line1; echo line2; echo line3",
    ]);
    expect(stdout).toBe("line1\nline2\nline3\n");
  });

  test("escalates to SIGKILL when timed-out child ignores SIGTERM", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-proc-kill-"));
    const pidFile = path.join(tmpDir, "stubborn.pid");
    try {
      const startedAt = Date.now();
      await expect(
        spawnText(
          "sh",
          ["-c", `trap '' TERM; echo $$ > ${JSON.stringify(pidFile)}; sleep 30`],
          { timeoutMs: 120, graceMs: 150, killGraceMs: 1_000 },
        ),
      ).rejects.toThrow(/timeout/i);

      const elapsed = Date.now() - startedAt;
      expect(elapsed).toBeLessThan(2_500);
      if (fs.existsSync(pidFile)) {
        const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
        expect(Number.isInteger(pid) && pid > 0).toBe(true);
        expect(isPidAlive(pid)).toBe(false);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("truncates stdout and stderr at maxBuffer to prevent OOM", async () => {
    const { stdout, stderr } = await spawnText(
      process.execPath,
      [
        "-e",
        'process.stdout.write("A".repeat(4096)); process.stderr.write("B".repeat(4096));',
      ],
      { maxBuffer: 256 },
    );
    expect(Buffer.byteLength(stdout, "utf8")).toBe(256);
    expect(stdout).toBe("A".repeat(256));
    expect(Buffer.byteLength(stderr, "utf8")).toBe(256);
    expect(stderr).toBe("B".repeat(256));
  });

  test("safely merges env without dropping PATH in spawnText and execFileText", async () => {
    const spawnRes = await spawnText("sh", ["-c", 'printf "%s|%s" "$MY_ONLY_VAR" "$PATH"'], {
      env: { MY_ONLY_VAR: "merged_ok" },
    });
    const [spawnVar, spawnPath] = spawnRes.stdout.split("|");
    expect(spawnVar).toBe("merged_ok");
    expect(spawnPath.length).toBeGreaterThan(0);

    const execRes = await execFileText("sh", ["-c", 'printf "%s|%s" "$EXEC_ONLY_VAR" "$PATH"'], {
      env: { EXEC_ONLY_VAR: "exec_merged_ok" },
    });
    const [execVar, execPath] = execRes.split("|");
    expect(execVar).toBe("exec_merged_ok");
    expect(execPath.length).toBeGreaterThan(0);
  });

  test("handles child exiting early during large stdin write without unhandled EPIPE", async () => {
    const bigInput = "x".repeat(2 * 1024 * 1024);
    const { stdout } = await spawnText(process.execPath, ["-e", "process.exit(0);"], {
      input: bigInput,
    });
    expect(stdout).toBe("");
  });
});

// ── managed-subprocess ──────────────────────────────────────────────────────

describe("managed-subprocess", () => {
  test("terminateProcessTree escalates SIGTERM->SIGKILL on Bun.Subprocess + grandchild", async () => {
    const proc = Bun.spawn(
      ["sh", "-c", "trap '' TERM; sleep 30 & echo $!; wait"],
      {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        detached: DETACHED_PROCESS_GROUP,
      },
    );

    const reader = proc.stdout.getReader();
    const { value } = await reader.read();
    reader.releaseLock();
    const grandchildPid = Number(new TextDecoder().decode(value).trim());
    expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);

    const res = await terminateProcessTree(proc, {
      graceMs: 150,
      killGraceMs: 1_000,
      label: "test-bun-stubborn",
    });
    expect(res).toEqual({ exited: true, escalated: true });
    expect(isPidAlive(proc.pid)).toBe(false);
    const reapDeadline = Date.now() + 500;
    while (isPidAlive(grandchildPid) && Date.now() < reapDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(isPidAlive(grandchildPid)).toBe(false);

    // Calling again on already-exited process returns immediately without escalation
    const repeat = await terminateProcessTree(proc, { graceMs: 100 });
    expect(repeat).toEqual({ exited: true, escalated: false });
  });

  test("terminateProcessTree escalates SIGTERM->SIGKILL on Node ChildProcess", async () => {
    const child = spawn("sh", ["-c", "trap '' TERM; echo ready; sleep 30"], {
      stdio: ["ignore", "pipe", "pipe"],
      detached: DETACHED_PROCESS_GROUP,
    });

    await new Promise<void>((resolve) => {
      child.stdout?.once("data", () => resolve());
    });

    const res = await terminateProcessTree(child, {
      graceMs: 150,
      killGraceMs: 1_000,
      label: "test-node-stubborn",
    });
    expect(res).toEqual({ exited: true, escalated: true });
    if (child.pid) {
      expect(isPidAlive(child.pid)).toBe(false);
    }
  });

  test("appendBoundedBuffer enforces UTF-8 byte cap without corrupting multi-byte chars", () => {
    // Each Chinese char is 3 UTF-8 bytes ("你"=3, "好"=3, "世"=3, "界"=3)
    const r1 = appendBoundedBuffer("", "你好", 7);
    expect(r1).toEqual({ text: "你好", bytes: 6, truncated: false });

    // Only 1 byte left -> cannot fit a 3-byte char, should not emit replacement char
    const r2 = appendBoundedBuffer(r1.text, "世界", 7, r1.bytes);
    expect(r2.text).toBe("你好");
    expect(r2.bytes).toBe(6);
    expect(r2.truncated).toBe(true);

    // Exact fit for 1 ASCII byte
    const r3 = appendBoundedBuffer(r1.text, "!rest", 7, r1.bytes);
    expect(r3).toEqual({ text: "你好!", bytes: 7, truncated: true });
  });
});
