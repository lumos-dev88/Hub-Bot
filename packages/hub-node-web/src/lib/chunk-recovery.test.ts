import { describe, expect, it } from "bun:test";
import {
  CHUNK_RECOVERY_STORAGE_KEY,
  DEFAULT_CHUNK_RECOVERY_COOLDOWN_MS,
  installVitePreloadErrorRecovery,
  isDynamicImportError,
  tryRecoverChunkError,
} from "./chunk-recovery";

function createMemoryStorage(initial?: Record<string, string>) {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    getItem(key: string): string | null {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    setItem(key: string, value: string): void {
      map.set(key, value);
    },
  };
}

describe("HUB-33 — Edge chunk-drift detection & loop-guarded reload recovery", () => {
  it("1) identifies dynamic import / chunk / Vite CSS preload errors and ignores ordinary errors", () => {
    expect(
      isDynamicImportError(
        new TypeError(
          "Failed to fetch dynamically imported module: http://127.0.0.1:9910/assets/index-oldHash.js",
        ),
      ),
    ).toBe(true);
    expect(
      isDynamicImportError(new TypeError("Importing a module script failed.")),
    ).toBe(true);
    expect(
      isDynamicImportError(
        new TypeError("error loading dynamically imported module: /assets/Foo.js"),
      ),
    ).toBe(true);

    const chunkErr = new Error("Loading chunk 7 failed.");
    chunkErr.name = "ChunkLoadError";
    expect(isDynamicImportError(chunkErr)).toBe(true);

    expect(
      isDynamicImportError(
        new Error("Unable to preload CSS for /assets/index-abc.css"),
      ),
    ).toBe(true);
    expect(
      isDynamicImportError({
        reason: new Error("Failed to fetch dynamically imported module"),
      }),
    ).toBe(true);
    expect(
      isDynamicImportError("Failed to fetch dynamically imported module"),
    ).toBe(true);

    expect(
      isDynamicImportError(
        new TypeError("Cannot read properties of undefined (reading 'bot')"),
      ),
    ).toBe(false);
    expect(isDynamicImportError(new Error("Network timeout"))).toBe(false);
    expect(isDynamicImportError(null)).toBe(false);
    expect(isDynamicImportError(undefined)).toBe(false);
    expect(isDynamicImportError({})).toBe(false);
  });

  it("2) uses hub_node_chunk_reload_at and reloads at most once per 15s cooldown", () => {
    expect(CHUNK_RECOVERY_STORAGE_KEY).toBe("hub_node_chunk_reload_at");
    expect(DEFAULT_CHUNK_RECOVERY_COOLDOWN_MS).toBe(15_000);

    const storage = createMemoryStorage();
    let reloadCount = 0;
    const reload = () => {
      reloadCount += 1;
    };

    const t0 = 1_700_000_000_000;
    expect(tryRecoverChunkError({ now: t0, storage, reload })).toBe(true);
    expect(reloadCount).toBe(1);
    expect(storage.getItem(CHUNK_RECOVERY_STORAGE_KEY)).toBe(String(t0));

    // Suppressed inside 15s cooldown window
    expect(
      tryRecoverChunkError({
        now: t0 + DEFAULT_CHUNK_RECOVERY_COOLDOWN_MS - 1,
        storage,
        reload,
      }),
    ).toBe(false);
    expect(reloadCount).toBe(1);

    // Allowed again once cooldown expires
    const tAfter = t0 + DEFAULT_CHUNK_RECOVERY_COOLDOWN_MS;
    expect(tryRecoverChunkError({ now: tAfter, storage, reload })).toBe(true);
    expect(reloadCount).toBe(2);
    expect(storage.getItem(CHUNK_RECOVERY_STORAGE_KEY)).toBe(String(tAfter));
  });

  it("3) recovers cleanly when stored timestamp is corrupted", () => {
    const storage = createMemoryStorage({
      [CHUNK_RECOVERY_STORAGE_KEY]: "corrupted",
    });
    let reloadCount = 0;

    expect(
      tryRecoverChunkError({
        now: 2_500_000,
        storage,
        reload: () => {
          reloadCount += 1;
        },
      }),
    ).toBe(true);
    expect(reloadCount).toBe(1);
    expect(storage.getItem(CHUNK_RECOVERY_STORAGE_KEY)).toBe("2500000");
  });

  it("4) degrades safely without throwing when sessionStorage is unavailable or throws", () => {
    let reloadCount = 0;
    const reload = () => {
      reloadCount += 1;
    };

    expect(tryRecoverChunkError({ now: 1_000, storage: null, reload })).toBe(
      false,
    );
    expect(reloadCount).toBe(0);

    const throwingRead = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {},
    };
    expect(
      tryRecoverChunkError({ now: 1_000, storage: throwingRead, reload }),
    ).toBe(false);
    expect(reloadCount).toBe(0);

    const throwingWrite = {
      getItem: () => null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(
      tryRecoverChunkError({ now: 1_000, storage: throwingWrite, reload }),
    ).toBe(false);
    expect(reloadCount).toBe(0);
  });

  it("5) installVitePreloadErrorRecovery prevents default only when reload triggers and cleans up", () => {
    const listeners = new Map<string, Set<(event: Event) => void>>();
    const target = {
      addEventListener(type: string, fn: (event: Event) => void) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type: string, fn: (event: Event) => void) {
        listeners.get(type)?.delete(fn);
      },
    };

    const storage = createMemoryStorage();
    let reloadCount = 0;
    const dispose = installVitePreloadErrorRecovery(target, {
      now: 50_000,
      storage,
      reload: () => {
        reloadCount += 1;
      },
    });

    let prevented = 0;
    const fakeEvent = {
      preventDefault: () => {
        prevented += 1;
      },
    } as unknown as Event;

    // First preload error triggers reload and calls preventDefault()
    for (const fn of listeners.get("vite:preloadError") ?? []) {
      fn(fakeEvent);
    }
    expect(prevented).toBe(1);
    expect(reloadCount).toBe(1);

    // Second preload error inside cooldown suppresses reload AND does NOT swallow event
    for (const fn of listeners.get("vite:preloadError") ?? []) {
      fn(fakeEvent);
    }
    expect(prevented).toBe(1);
    expect(reloadCount).toBe(1);

    dispose();
    expect(listeners.get("vite:preloadError")?.size ?? 0).toBe(0);
  });
});
