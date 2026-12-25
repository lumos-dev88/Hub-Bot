/**
 * Hub-Bot — Managed Subprocess Utilities
 *
 * Cross-runtime (Bun.Subprocess & Node ChildProcess) process-tree termination
 * with SIGTERM -> SIGKILL escalation, bounded exit convergence, and bounded
 * UTF-8 text buffering to prevent OOM on runaway child output.
 */

import { createLogger } from "./logger.js";

const logger = createLogger({ module: "managed-subprocess" });

export const DEFAULT_SIGTERM_GRACE_MS = 3_000;
export const DEFAULT_SIGKILL_GRACE_MS = 2_000;
export const DEFAULT_MAX_BUFFER_BYTES = 10 * 1024 * 1024; // 10 MiB
export const DETACHED_PROCESS_GROUP = process.platform !== "win32";

export interface BunLikeSubprocess {
  readonly pid?: number;
  readonly exitCode?: number | null;
  readonly signalCode?: NodeJS.Signals | number | null;
  readonly exited: Promise<number>;
  kill(signal?: number | NodeJS.Signals): void;
}

export interface NodeLikeChildProcess {
  readonly pid?: number;
  readonly exitCode?: number | null;
  readonly signalCode?: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: "exit", listener: (...args: unknown[]) => void): unknown;
  once(event: "close", listener: (...args: unknown[]) => void): unknown;
  off?(event: "exit" | "close", listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: "exit" | "close", listener: (...args: unknown[]) => void): unknown;
}

export type TerminableProcess = BunLikeSubprocess | NodeLikeChildProcess;

export interface TerminateProcessTreeOptions {
  /** Wait window after initial signal before escalating to SIGKILL (default 3000ms). */
  graceMs?: number;
  /** Bounded wait window after SIGKILL so termination never hangs forever (default 2000ms). */
  killGraceMs?: number;
  /** Initial termination signal (default "SIGTERM"). */
  signal?: NodeJS.Signals;
  /** Optional diagnostic label for structured logs. */
  label?: string;
}

export interface TerminateProcessTreeResult {
  exited: boolean;
  escalated: boolean;
}

export interface BoundedBufferResult {
  text: string;
  bytes: number;
  truncated: boolean;
}

function isBunSubprocess(proc: TerminableProcess): proc is BunLikeSubprocess {
  return "exited" in proc && typeof (proc as BunLikeSubprocess).exited?.then === "function";
}

export function isProcessExited(proc: TerminableProcess): boolean {
  if (proc.exitCode !== null && proc.exitCode !== undefined) return true;
  if (proc.signalCode !== null && proc.signalCode !== undefined) return true;
  return false;
}

/**
 * Race a promise against a bounded timeout, always clearing the timer when done.
 */
export async function awaitWithBoundedTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  fallback: T,
): Promise<T> {
  const safeTimeout = Math.max(0, timeoutMs);
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), safeTimeout);
      }),
    ]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

function signalProcessTree(
  proc: TerminableProcess,
  signal: NodeJS.Signals,
  alsoDirect = false,
): void {
  const pid = proc.pid;
  let groupSignaled = false;
  if (process.platform !== "win32" && typeof pid === "number" && Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(-pid, signal);
      groupSignaled = true;
    } catch {
      // Process may not be a process-group leader (ESRCH) or already exited; fall back to direct kill
    }
  }
  if (!groupSignaled || alsoDirect) {
    try {
      proc.kill(signal);
    } catch {
      // Process already exited or unreachable
    }
  }
}

function waitForProcessExit(proc: TerminableProcess, timeoutMs: number): Promise<boolean> {
  if (isProcessExited(proc)) return Promise.resolve(true);

  if (isBunSubprocess(proc)) {
    return awaitWithBoundedTimeout(
      proc.exited.then(
        () => true,
        () => true,
      ),
      timeoutMs,
      false,
    );
  }

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const cleanup = () => {
      if (typeof proc.off === "function") {
        proc.off("exit", onExit);
        proc.off("close", onExit);
      } else if (typeof proc.removeListener === "function") {
        proc.removeListener("exit", onExit);
        proc.removeListener("close", onExit);
      }
    };
    const done = (exited: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve(exited);
    };
    const onExit = () => done(true);

    const timer = setTimeout(() => done(isProcessExited(proc)), Math.max(0, timeoutMs));
    proc.once("exit", onExit);
    proc.once("close", onExit);

    if (isProcessExited(proc)) {
      done(true);
    }
  });
}

/**
 * Reliably terminate a subprocess and its process group:
 *   1. Return immediately if already exited.
 *   2. Send SIGTERM to process group `-pid` (POSIX) with fallback to `proc.kill("SIGTERM")`.
 *   3. Wait up to `graceMs` (default 3000ms).
 *   4. If still alive, escalate to SIGKILL on `-pid` and direct child.
 *   5. Await process exit with a bounded `killGraceMs` (default 2000ms) so callers never hang.
 */
export async function terminateProcessTree(
  proc: TerminableProcess | null | undefined,
  opts: TerminateProcessTreeOptions = {},
): Promise<TerminateProcessTreeResult> {
  if (!proc || isProcessExited(proc)) {
    return { exited: true, escalated: false };
  }

  const graceMs = Math.max(0, opts.graceMs ?? DEFAULT_SIGTERM_GRACE_MS);
  const killGraceMs = Math.max(0, opts.killGraceMs ?? DEFAULT_SIGKILL_GRACE_MS);
  const initialSignal = opts.signal ?? "SIGTERM";

  signalProcessTree(proc, initialSignal, false);
  const exitedAfterGrace = await waitForProcessExit(proc, graceMs);
  if (exitedAfterGrace || isProcessExited(proc)) {
    return { exited: true, escalated: false };
  }

  logger.warn("Subprocess did not exit within grace period; escalating to SIGKILL", {
    label: opts.label,
    pid: proc.pid,
    signal: initialSignal,
    graceMs,
  });

  signalProcessTree(proc, "SIGKILL", true);
  const exitedAfterKill = await waitForProcessExit(proc, killGraceMs);
  const exited = exitedAfterKill || isProcessExited(proc);

  if (!exited) {
    logger.error("Subprocess did not converge after SIGKILL within killGraceMs", {
      label: opts.label,
      pid: proc.pid,
      killGraceMs,
    });
  }

  return { exited, escalated: true };
}

/**
 * Trim any incomplete trailing multi-byte UTF-8 sequence from a sliced Buffer.
 */
function sliceUtf8Safe(buf: Buffer, maxBytes: number): Buffer {
  if (buf.length <= maxBytes) return buf;
  let end = maxBytes;
  if (end <= 0) return buf.subarray(0, 0);

  // Walk back over trailing UTF-8 continuation bytes (10xxxxxx)
  let leadIdx = end - 1;
  while (leadIdx >= 0 && (buf[leadIdx]! & 0xc0) === 0x80) {
    leadIdx -= 1;
  }
  if (leadIdx < 0) return buf.subarray(0, 0);

  const lead = buf[leadIdx]!;
  let expectedLen = 1;
  if ((lead & 0x80) === 0x00) expectedLen = 1;
  else if ((lead & 0xe0) === 0xc0) expectedLen = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4;

  if (end - leadIdx < expectedLen) {
    end = leadIdx;
  }
  return buf.subarray(0, end);
}

/**
 * Append `chunk` to `current` without exceeding `maxBytes` UTF-8 bytes.
 * Pass `currentBytes` from the previous call to keep streaming appends O(chunk.length).
 */
export function appendBoundedBuffer(
  current: string,
  chunk: string,
  maxBytes: number,
  currentBytes?: number,
): BoundedBufferResult {
  const limit = Math.max(0, Math.floor(maxBytes));
  const usedBytes = currentBytes ?? Buffer.byteLength(current, "utf8");

  if (limit === 0) {
    return {
      text: "",
      bytes: 0,
      truncated: usedBytes > 0 || chunk.length > 0,
    };
  }

  if (usedBytes >= limit) {
    return {
      text: current,
      bytes: usedBytes,
      truncated: chunk.length > 0,
    };
  }

  if (!chunk) {
    return {
      text: current,
      bytes: usedBytes,
      truncated: false,
    };
  }

  const chunkBytes = Buffer.byteLength(chunk, "utf8");
  if (usedBytes + chunkBytes <= limit) {
    return {
      text: current + chunk,
      bytes: usedBytes + chunkBytes,
      truncated: false,
    };
  }

  const remaining = limit - usedBytes;
  const sliced = sliceUtf8Safe(Buffer.from(chunk, "utf8"), remaining);
  const appended = sliced.toString("utf8");
  return {
    text: current + appended,
    bytes: usedBytes + sliced.length,
    truncated: true,
  };
}
