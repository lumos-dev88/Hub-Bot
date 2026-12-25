import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createLogger } from "./logger.js";
import {
  appendBoundedBuffer,
  DEFAULT_MAX_BUFFER_BYTES,
  DETACHED_PROCESS_GROUP,
  terminateProcessTree,
} from "./managed-subprocess.js";

const execFileAsync = promisify(execFile);
const logger = createLogger({ module: "process-utils" });

export interface ExecTextOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  maxBuffer?: number;
}

export interface SpawnTextOptions {
  input?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxBuffer?: number;
  graceMs?: number;
  killGraceMs?: number;
}

function mergeSafeEnv(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
  if (!overrides) return undefined;
  const merged: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

export async function execFileText(
  command: string,
  args: string[],
  options: ExecTextOptions = {},
): Promise<string> {
  const { stdout } = await execFileAsync(command, args, {
    ...options,
    env: mergeSafeEnv(options.env),
    maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER_BYTES,
    encoding: "utf-8",
  });
  return typeof stdout === "string" ? stdout : String(stdout);
}

export async function spawnText(
  command: string,
  args: string[],
  options: SpawnTextOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER_BYTES;

  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: mergeSafeEnv(options.env),
      stdio: ["pipe", "pipe", "pipe"],
      detached: DETACHED_PROCESS_GROUP,
    });

    let stdout = "";
    let stdoutBytes = 0;
    let stdoutTruncated = false;
    let stderr = "";
    let stderrBytes = 0;
    let stderrTruncated = false;
    let settled = false;
    let timedOut = false;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      fn();
    };

    if (options.timeoutMs && options.timeoutMs > 0) {
      timeoutId = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        void terminateProcessTree(child, {
          graceMs: options.graceMs,
          killGraceMs: options.killGraceMs,
          label: command,
        }).finally(() => {
          finish(() => reject(new Error(`process timeout after ${options.timeoutMs}ms`)));
        });
      }, options.timeoutMs);
    }

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      const next = appendBoundedBuffer(stdout, chunk, maxBuffer, stdoutBytes);
      stdout = next.text;
      stdoutBytes = next.bytes;
      if (next.truncated && !stdoutTruncated) {
        stdoutTruncated = true;
        logger.warn("spawnText stdout exceeded maxBuffer; truncating further output", {
          command,
          maxBuffer,
        });
      }
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      const next = appendBoundedBuffer(stderr, chunk, maxBuffer, stderrBytes);
      stderr = next.text;
      stderrBytes = next.bytes;
      if (next.truncated && !stderrTruncated) {
        stderrTruncated = true;
        logger.warn("spawnText stderr exceeded maxBuffer; truncating further output", {
          command,
          maxBuffer,
        });
      }
    });

    child.stdin?.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED" || err.code === "ECONNRESET") {
        return;
      }
      logger.debug("spawnText stdin error ignored", {
        command,
        code: err.code,
        message: err.message,
      });
    });

    child.on("error", (err) => {
      if (timedOut) return;
      finish(() => reject(err));
    });

    child.on("close", (code, signal) => {
      if (timedOut) return;
      if (code === 0) {
        finish(() => resolve({ stdout, stderr }));
        return;
      }
      const detail =
        stderr.trim() ||
        stdout.trim() ||
        `process exited (code=${code ?? "null"}, signal=${signal ?? "none"})`;
      finish(() => reject(new Error(detail)));
    });

    try {
      if (options.input != null) {
        child.stdin?.end(options.input);
      } else {
        child.stdin?.end();
      }
    } catch (err) {
      logger.debug("spawnText stdin end threw", {
        command,
        error: String(err),
      });
    }
  });
}
