/**
 * HUB-33 — Dynamic import / Vite preload chunk-drift recovery utilities
 * (aligned with HUB-32 center web invariants).
 *
 * When `hub-node` upgrades its embedded web bundle while a browser tab remains
 * open on an older `index.html`, requesting removed hashed chunks fails. These
 * helpers detect chunk-drift errors and safely trigger at most one reload per
 * cooldown window, degrading cleanly when `sessionStorage` is unavailable.
 */

export const CHUNK_RECOVERY_STORAGE_KEY = "hub_node_chunk_reload_at";
export const DEFAULT_CHUNK_RECOVERY_COOLDOWN_MS = 15_000;

const DYNAMIC_IMPORT_ERROR_PATTERNS: readonly RegExp[] = [
  /failed to fetch dynamically imported module/i,
  /importing a module script failed/i,
  /error loading dynamically imported module/i,
  /\bchunkloaderror\b/i,
  /loading (?:css )?chunk\b/i,
  /unable to preload css/i,
];

function extractErrorText(err: unknown): string {
  if (err == null) return "";
  if (typeof err === "string") return err;
  if (err instanceof Error) {
    return `${err.name} ${err.message}`.trim();
  }
  if (typeof err === "object") {
    const rec = err as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof rec.name === "string") parts.push(rec.name);
    if (typeof rec.message === "string") parts.push(rec.message);
    if (typeof rec.reason === "string") parts.push(rec.reason);
    else if (rec.reason instanceof Error) {
      parts.push(`${rec.reason.name} ${rec.reason.message}`.trim());
    }
    if (parts.length > 0) return parts.join(" ");
  }
  return "";
}

/**
 * Returns true when `err` looks like a stale/missing dynamic import chunk or
 * Vite CSS/module preload failure.
 */
export function isDynamicImportError(err: unknown): boolean {
  const text = extractErrorText(err);
  if (!text) return false;
  return DYNAMIC_IMPORT_ERROR_PATTERNS.some((pattern) => pattern.test(text));
}

export interface ChunkRecoveryOptions {
  now?: number;
  cooldownMs?: number;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  reload?: () => void;
}

function resolveDefaultStorage(): Pick<Storage, "getItem" | "setItem"> | null {
  try {
    if (typeof window === "undefined") return null;
    return window.sessionStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * Attempts a loop-guarded page reload to pick up the latest asset manifest.
 *
 * - Triggers at most 1 reload within `cooldownMs` (default 15s).
 * - All `sessionStorage` accesses are guarded by `try/catch`; when storage is
 *   unavailable or throws (e.g. strict privacy mode), returns `false` without
 *   throwing so callers degrade safely to manual recovery UI instead of looping.
 */
export function tryRecoverChunkError(opts?: ChunkRecoveryOptions): boolean {
  const now = opts?.now ?? Date.now();
  const cooldownMs = opts?.cooldownMs ?? DEFAULT_CHUNK_RECOVERY_COOLDOWN_MS;
  const storage =
    opts && "storage" in opts ? (opts.storage ?? null) : resolveDefaultStorage();

  if (!storage) {
    return false;
  }

  try {
    const raw = storage.getItem(CHUNK_RECOVERY_STORAGE_KEY);
    if (raw !== null && raw !== "") {
      const lastReloadAt = Number(raw);
      if (
        Number.isFinite(lastReloadAt) &&
        now >= lastReloadAt &&
        now - lastReloadAt < cooldownMs
      ) {
        return false;
      }
    }
    storage.setItem(CHUNK_RECOVERY_STORAGE_KEY, String(now));
  } catch {
    return false;
  }

  const doReload =
    opts?.reload ??
    (typeof window !== "undefined" ? () => window.location.reload() : null);
  if (!doReload) {
    return false;
  }

  try {
    doReload();
    return true;
  } catch {
    return false;
  }
}

export interface PreloadEventTarget {
  addEventListener: (
    type: string,
    listener: (event: Event) => void,
  ) => void;
  removeEventListener: (
    type: string,
    listener: (event: Event) => void,
  ) => void;
}

/**
 * Registers a global `vite:preloadError` listener that runs loop-guarded chunk
 * recovery. Only calls `event.preventDefault()` when a reload is actually
 * triggered, so errors suppressed during cooldown/private mode still propagate
 * to React's `ErrorBoundary` fallback UI.
 */
export function installVitePreloadErrorRecovery(
  target?: PreloadEventTarget | null,
  opts?: ChunkRecoveryOptions,
): () => void {
  const eventTarget =
    target !== undefined
      ? target
      : typeof window !== "undefined"
        ? window
        : null;
  if (!eventTarget) {
    return () => {};
  }

  const handler = (event: Event) => {
    if (tryRecoverChunkError(opts)) {
      event.preventDefault();
    }
  };

  eventTarget.addEventListener("vite:preloadError", handler);
  return () => {
    eventTarget.removeEventListener("vite:preloadError", handler);
  };
}
