/**
 * Hub-Bot — Fair FIFO Directory Write Lease Manager
 *
 * Extracted from `BotRuntimeManager` (zero external deps, strictly acyclic):
 *   - Prevents concurrent write stomping on overlapping directories across Bots
 *   - Per-resource FIFO fairness: earlier waiters cannot be starved by latecomers,
 *     while non-overlapping directories still proceed in parallel with zero head-of-line blocking
 *   - Cooperative cancellation (`isAborted` / `checkAborts`): interrupting a blocked turn
 *     or shutting down Hub immediately unblocks waiting promises and promotes subsequent waiters
 *   - Live diagnostics snapshot (`active` + `waiting`) for `/api/diagnostics`
 */

import { leaseKeysOverlap } from "./prompt-builders.js";

export interface ActiveDirectoryLease {
  dir: string;
  holderBotId: string;
  acquiredAt: number;
}

export interface DirectoryLeaseActiveView {
  dir: string;
  holderBotId: string;
  holderBotName: string;
  acquiredAt: number;
}

export interface DirectoryLeaseWaitingView {
  botId: string;
  botName: string;
  dirs: string[];
  blockedByBotIds: string[];
  blockedByBotNames: string[];
  waitingSince: number;
}

export interface DirectoryLeaseDiagnosticsSnapshot {
  active: DirectoryLeaseActiveView[];
  waiting: DirectoryLeaseWaitingView[];
}

export interface DirectoryLeaseAcquireOptions {
  isAborted?: () => boolean;
  onWaitingChange?: (holderNames: string[]) => void;
}

interface LeaseWaiterEntry {
  botId: string;
  dirs: string[];
  callChain: string[];
  waitingSince: number;
  lastHoldersKey: string;
  isAborted?: () => boolean;
  onWaitingChange?: (holderNames: string[]) => void;
  resolve: (release: () => void) => void;
  reject: (err: Error) => void;
}

export interface DirectoryLeaseManagerHost {
  resolveBotName(botId: string): string;
  isShuttingDown(): boolean;
  nowMs?: () => number;
}

export class DirectoryLeaseManager {
  private readonly host: DirectoryLeaseManagerHost;
  private readonly active: ActiveDirectoryLease[] = [];
  private readonly waitQueue: LeaseWaiterEntry[] = [];

  constructor(host: DirectoryLeaseManagerHost) {
    this.host = host;
  }

  private nowMs(): number {
    return this.host.nowMs ? this.host.nowMs() : Date.now();
  }

  getLockedWriteDirs(botId?: string): ActiveDirectoryLease[] {
    return botId
      ? this.active.filter((l) => l.holderBotId === botId).map((l) => ({ ...l }))
      : this.active.map((l) => ({ ...l }));
  }

  findConflictingActiveHolderIds(
    botId: string,
    normalizedDirs: string[],
    callChain: string[],
  ): string[] {
    if (normalizedDirs.length === 0) return [];
    const inheritedHolders = new Set(callChain);
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const wanted of normalizedDirs) {
      for (const existing of this.active) {
        if (existing.holderBotId === botId || inheritedHolders.has(existing.holderBotId)) {
          continue;
        }
        if (leaseKeysOverlap(wanted, existing.dir) && !seen.has(existing.holderBotId)) {
          seen.add(existing.holderBotId);
          ids.push(existing.holderBotId);
        }
      }
    }
    return ids;
  }

  findConflictingHolderNames(
    botId: string,
    normalizedDirs: string[],
    callChain: string[],
    precedingWaiters: readonly LeaseWaiterEntry[] = this.waitQueue,
  ): string[] {
    const ids = this.findConflictingBlockerIds(botId, normalizedDirs, callChain, precedingWaiters);
    return ids.map((id) => this.host.resolveBotName(id));
  }

  private findConflictingBlockerIds(
    botId: string,
    normalizedDirs: string[],
    callChain: string[],
    precedingWaiters: readonly LeaseWaiterEntry[],
  ): string[] {
    const activeIds = this.findConflictingActiveHolderIds(botId, normalizedDirs, callChain);
    if (precedingWaiters.length === 0 || normalizedDirs.length === 0) {
      return activeIds;
    }
    const inheritedHolders = new Set(callChain);
    const seen = new Set<string>(activeIds);
    const ids = [...activeIds];
    for (const earlier of precedingWaiters) {
      if (earlier.botId === botId || inheritedHolders.has(earlier.botId)) {
        continue;
      }
      const overlaps = normalizedDirs.some((wanted) =>
        earlier.dirs.some((earlierDir) => leaseKeysOverlap(wanted, earlierDir)),
      );
      if (overlaps && !seen.has(earlier.botId)) {
        seen.add(earlier.botId);
        ids.push(earlier.botId);
      }
    }
    return ids;
  }

  private grantImmediate(botId: string, normalizedDirs: string[]): () => void {
    const acquiredAt = this.nowMs();
    const acquired: ActiveDirectoryLease[] = normalizedDirs.map((dir) => ({
      dir,
      holderBotId: botId,
      acquiredAt,
    }));
    this.active.push(...acquired);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const item of acquired) {
        const idx = this.active.indexOf(item);
        if (idx >= 0) this.active.splice(idx, 1);
      }
      this.drainQueue();
    };
  }

  acquire(
    botId: string,
    normalizedDirs: string[],
    callChain: string[],
    opts?: DirectoryLeaseAcquireOptions,
  ): Promise<() => void> {
    if (normalizedDirs.length === 0) {
      return Promise.resolve(() => {});
    }
    if (this.host.isShuttingDown() || opts?.isAborted?.()) {
      return Promise.reject(new Error("等待目录写锁期间已被中断"));
    }

    const blockers = this.findConflictingHolderNames(botId, normalizedDirs, callChain, this.waitQueue);
    if (blockers.length === 0) {
      return Promise.resolve(this.grantImmediate(botId, normalizedDirs));
    }

    const initialKey = blockers.join("\0");
    opts?.onWaitingChange?.(blockers);

    return new Promise<() => void>((resolve, reject) => {
      this.waitQueue.push({
        botId,
        dirs: normalizedDirs,
        callChain,
        waitingSince: this.nowMs(),
        lastHoldersKey: initialKey,
        isAborted: opts?.isAborted,
        onWaitingChange: opts?.onWaitingChange,
        resolve,
        reject,
      });
    });
  }

  /**
   * Re-evaluates all queued waiters: rejects aborted/shutting-down waiters immediately,
   * grants leases in strict per-resource FIFO order, and refreshes blocker labels for
   * remaining waiters when the active holder changes.
   */
  drainQueue(): void {
    let i = 0;
    while (i < this.waitQueue.length) {
      const entry = this.waitQueue[i]!;
      if (this.host.isShuttingDown() || entry.isAborted?.()) {
        this.waitQueue.splice(i, 1);
        entry.reject(new Error("等待目录写锁期间已被中断"));
        continue;
      }

      const preceding = this.waitQueue.slice(0, i);
      const blockerIds = this.findConflictingBlockerIds(
        entry.botId,
        entry.dirs,
        entry.callChain,
        preceding,
      );
      if (blockerIds.length === 0) {
        this.waitQueue.splice(i, 1);
        const release = this.grantImmediate(entry.botId, entry.dirs);
        entry.resolve(release);
        // After granting, active leases changed; restart scan from current index
        continue;
      }

      const blockerNames = blockerIds.map((id) => this.host.resolveBotName(id));
      const key = blockerNames.join("\0");
      if (key !== entry.lastHoldersKey) {
        entry.lastHoldersKey = key;
        entry.onWaitingChange?.(blockerNames);
      }
      i++;
    }
  }

  getSnapshot(): DirectoryLeaseDiagnosticsSnapshot {
    return {
      active: this.active.map((l) => ({
        dir: l.dir,
        holderBotId: l.holderBotId,
        holderBotName: this.host.resolveBotName(l.holderBotId),
        acquiredAt: l.acquiredAt,
      })),
      waiting: this.waitQueue.map((w, idx) => {
        const blockerIds = this.findConflictingBlockerIds(
          w.botId,
          w.dirs,
          w.callChain,
          this.waitQueue.slice(0, idx),
        );
        return {
          botId: w.botId,
          botName: this.host.resolveBotName(w.botId),
          dirs: [...w.dirs],
          blockedByBotIds: blockerIds,
          blockedByBotNames: blockerIds.map((id) => this.host.resolveBotName(id)),
          waitingSince: w.waitingSince,
        };
      }),
    };
  }
}
