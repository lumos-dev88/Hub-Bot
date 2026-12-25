/**
 * Hub-Bot — Atomic JSON/Text Persistence, Corruption Quarantine & Per-File Locking
 *
 * Provides unified, crash-safe file persistence primitives for all Hub-Bot JSON stores:
 *   - `readJsonSafeWithQuarantine`: Pure read (zero side effects on missing files);
 *     quarantines corrupt or schema-invalid JSON files to `<file>.corrupt.<ts>[.<n>]`
 *     without ever overwriting prior quarantine backups, and logs structured errors.
 *   - `writeTextAtomicSafe` / `writeJsonAtomicSafe`: Creates parent dirs (`0700`), writes
 *     to a unique sibling `.tmp.<pid>.<ts>.<rand>` (`0600`), calls `fsyncSync` when
 *     supported, enforces mode via `chmodSync`, and atomically `renameSync`s into place.
 *     Any failure cleans up the temporary file before rethrowing (zero `.tmp` residue).
 *   - `withFileLock` / `updateJsonAtomic`: In-process per-file FIFO Promise lock and
 *     atomic read-modify-write helper so concurrent async updates never drop writes.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createLogger, type Logger } from "./logger.js";

const atomicStoreLogger = createLogger({ module: "atomic-store" });

const IGNORABLE_FSYNC_CODES = new Set(["EINVAL", "ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EROFS"]);

export interface CorruptFileInfo {
  filePath: string;
  quarantinePath: string;
  error: unknown;
}

export interface ReadJsonSafeOptions {
  /** Optional structural validator; returning `false` treats the file as corrupted and quarantines it. */
  validate?: (parsed: unknown) => boolean;
  /** Optional callback invoked after a corrupted file has been quarantined. */
  onCorrupt?: (info: CorruptFileInfo) => void;
  /** Optional structured logger (defaults to module `atomic-store`). */
  logger?: Logger;
}

export interface WriteAtomicOptions {
  /** Directory permission mode when creating missing parent directories (default `0o700`). */
  dirMode?: number;
  /** File permission mode for the temp & final file (default `0o600`). */
  fileMode?: number;
  /** Alias for `fileMode` for call-site convenience. */
  mode?: number;
  /** Whether to call `fs.fsyncSync(fd)` before closing and renaming (default `true`). */
  fsync?: boolean;
  /** Optional structured logger. */
  logger?: Logger;
}

export interface WriteJsonAtomicOptions extends WriteAtomicOptions {
  /** JSON indentation spaces (default `2`). */
  spaces?: number;
}

export interface UpdateJsonAtomicOptions extends ReadJsonSafeOptions, WriteJsonAtomicOptions {}

function resolveUniqueQuarantinePath(filePath: string): string {
  const base = `${filePath}.corrupt.${Date.now()}`;
  if (!fs.existsSync(base)) {
    return base;
  }
  for (let seq = 1; seq <= 100; seq++) {
    const candidate = `${base}.${seq}`;
    if (!fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return `${base}.${crypto.randomBytes(4).toString("hex")}`;
}

/**
 * Safely reads and parses a JSON file.
 * - Missing files (`ENOENT`) return `fallback` with zero side effects (no mkdir/write).
 * - Corrupt JSON or files failing `opts.validate` are renamed to `<filePath>.corrupt.<ts>[.<suffix>]`
 *   (never overwriting an existing backup) and logged via structured `error` logging before returning `fallback`.
 */
export function readJsonSafeWithQuarantine<T>(
  filePath: string,
  fallback: T,
  opts?: ReadJsonSafeOptions,
): T {
  const logger = opts?.logger ?? atomicStoreLogger;

  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, "utf-8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return fallback;
    }
    logger.error("读取持久化 JSON 文件失败，已回退默认值", { filePath, err });
    return fallback;
  }

  try {
    const parsed: unknown = JSON.parse(rawText);
    if (opts?.validate && !opts.validate(parsed)) {
      throw new Error("JSON 顶层结构校验失败");
    }
    return parsed as T;
  } catch (err) {
    const quarantinePath = resolveUniqueQuarantinePath(filePath);
    let quarantined = false;
    try {
      fs.renameSync(filePath, quarantinePath);
      quarantined = true;
    } catch (renameErr) {
      logger.error("损坏 JSON 文件隔离重命名失败", {
        filePath,
        quarantinePath,
        err: renameErr,
        parseErr: err,
      });
    }

    logger.error("检测到损坏或结构异常的持久化 JSON 文件，已隔离备份并回退默认值", {
      filePath,
      quarantinePath: quarantined ? quarantinePath : "(rename_failed)",
      err,
    });

    if (quarantined && opts?.onCorrupt) {
      try {
        opts.onCorrupt({ filePath, quarantinePath, error: err });
      } catch (cbErr) {
        logger.warn("readJsonSafeWithQuarantine onCorrupt 回调执行异常", {
          filePath,
          quarantinePath,
          err: cbErr,
        });
      }
    }

    return fallback;
  }
}

/**
 * Atomically writes UTF-8 text to `filePath` via sibling temporary file + optional fsync + chmod + rename.
 * Guarantees zero `.tmp.*` file residue on any error.
 */
export function writeTextAtomicSafe(
  filePath: string,
  content: string,
  opts?: WriteAtomicOptions,
): void {
  const dirMode = opts?.dirMode ?? 0o700;
  const fileMode = opts?.fileMode ?? opts?.mode ?? 0o600;
  const shouldFsync = opts?.fsync !== false;

  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: dirMode });

  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;
  let fd: number | null = null;

  try {
    fd = fs.openSync(tmpPath, "wx", fileMode);
    const buf = Buffer.from(content, "utf-8");
    let offset = 0;
    while (offset < buf.length) {
      const written = fs.writeSync(fd, buf, offset, buf.length - offset);
      if (written <= 0) {
        throw new Error(`Short write to temporary file: ${tmpPath}`);
      }
      offset += written;
    }

    if (shouldFsync) {
      try {
        fs.fsyncSync(fd);
      } catch (syncErr) {
        const code = (syncErr as NodeJS.ErrnoException)?.code;
        if (!code || !IGNORABLE_FSYNC_CODES.has(code)) {
          throw syncErr;
        }
      }
    }

    fs.closeSync(fd);
    fd = null;

    try {
      fs.chmodSync(tmpPath, fileMode);
    } catch {
      // best-effort on non-POSIX filesystems
    }

    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error during cleanup
      }
    }
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // best-effort temp cleanup
    }
    throw err;
  }
}

/**
 * Atomically serializes and writes JSON data to `filePath`.
 * Serialization happens before touching the filesystem; any write/sync/rename failure
 * removes the temporary file before rethrowing.
 */
export function writeJsonAtomicSafe(
  filePath: string,
  data: unknown,
  opts?: WriteJsonAtomicOptions,
): void {
  const payload = JSON.stringify(data, null, opts?.spaces ?? 2);
  if (payload === undefined) {
    throw new TypeError(`Cannot serialize undefined as JSON for ${filePath}`);
  }
  writeTextAtomicSafe(filePath, payload, opts);
}

// ── Per-File In-Process FIFO Lock & Atomic Read-Modify-Write ────────────────

const fileLocks = new Map<string, Promise<void>>();

/**
 * Executes `fn` exclusively within a per-file in-process FIFO Promise queue keyed by
 * the normalized (`path.resolve`) file path. Errors thrown by an earlier queued task
 * reject only that caller and never block subsequent waiters.
 */
export async function withFileLock<T>(
  filePath: string,
  fn: () => Promise<T> | T,
): Promise<T> {
  const key = path.resolve(filePath);
  const previous = fileLocks.get(key) ?? Promise.resolve();

  let release!: () => void;
  const currentDone = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => currentDone);
  fileLocks.set(key, tail);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (fileLocks.get(key) === tail) {
      fileLocks.delete(key);
    }
  }
}

/**
 * Performs a serialized read-modify-write cycle on a JSON file:
 *   `withFileLock` -> `readJsonSafeWithQuarantine` -> `updater(current)` -> `writeJsonAtomicSafe`.
 */
export async function updateJsonAtomic<T>(
  filePath: string,
  fallback: T,
  updater: (current: T) => Promise<T> | T,
  opts?: UpdateJsonAtomicOptions,
): Promise<T> {
  return withFileLock(filePath, async () => {
    const current = readJsonSafeWithQuarantine<T>(filePath, fallback, opts);
    const next = await updater(current);
    writeJsonAtomicSafe(filePath, next, opts);
    return next;
  });
}
