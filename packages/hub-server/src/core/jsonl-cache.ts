/**
 * Hub-Bot — Stat-Validated In-Memory JSONL Cache
 *
 * Accelerates hot full-file JSONL reads (`group-messages.jsonl`, `messages.jsonl`,
 * `mailbox.jsonl`) without ever risking stale data:
 *   - Strong stat fingerprint: `(mtimeMs, size, ino)`
 *   - Write-through explicit `invalidate(filePath)`
 *   - Bounded LRU eviction (default 64 entries)
 *   - Returns shallow copy (`items.slice()`) so callers mutating arrays (`push`/`splice`/`sort`)
 *     cannot corrupt cached entries
 *   - Pure read: missing files (`ENOENT`) clear any stale entry and return `[]` without
 *     creating any directories or files
 */

import fs from "node:fs";

export interface JsonlCacheStats {
  entries: number;
  hits: number;
  misses: number;
  hitRate: number;
}

interface CachedJsonlEntry<T> {
  mtimeMs: number;
  size: number;
  ino: number;
  items: T[];
}

export class StatValidatedJsonlCache<T> {
  private readonly maxEntries: number;
  private readonly cache = new Map<string, CachedJsonlEntry<T>>();
  private hits = 0;
  private misses = 0;

  constructor(opts?: { maxEntries?: number }) {
    const rawMax = opts?.maxEntries ?? 64;
    this.maxEntries = Number.isFinite(rawMax) ? Math.max(1, Math.floor(rawMax)) : 64;
  }

  /**
   * Pure read: returns cached parsed entries if `(mtimeMs, size, ino)` matches,
   * otherwise reads and parses `filePath` and refreshes the LRU entry.
   * Always returns a shallow copy to prevent caller mutation from poisoning the cache.
   */
  get(filePath: string, parser: (rawText: string) => T[]): T[] {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        this.cache.delete(filePath);
        return [];
      }
      throw err;
    }

    const existing = this.cache.get(filePath);
    if (
      existing &&
      existing.mtimeMs === stat.mtimeMs &&
      existing.size === stat.size &&
      existing.ino === stat.ino
    ) {
      // Refresh LRU recency
      this.cache.delete(filePath);
      this.cache.set(filePath, existing);
      this.hits += 1;
      return existing.items.slice();
    }

    this.misses += 1;
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, "utf-8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        this.cache.delete(filePath);
        return [];
      }
      this.cache.delete(filePath);
      throw err;
    }

    const parsed = parser(raw);
    const snapshot = parsed.slice();

    if (this.cache.has(filePath)) {
      this.cache.delete(filePath);
    } else if (this.cache.size >= this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }

    this.cache.set(filePath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      ino: stat.ino,
      items: snapshot,
    });

    return snapshot.slice();
  }

  invalidate(filePath: string): void {
    this.cache.delete(filePath);
  }

  clear(): void {
    this.cache.clear();
  }

  getStats(): JsonlCacheStats {
    const total = this.hits + this.misses;
    return {
      entries: this.cache.size,
      hits: this.hits,
      misses: this.misses,
      hitRate: total === 0 ? 0 : Math.round((this.hits / total) * 1000) / 1000,
    };
  }
}
