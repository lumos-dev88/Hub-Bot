import { describe, expect, it } from "bun:test";
import {
  CHUNK_RECOVERY_STORAGE_KEY,
  DEFAULT_CHUNK_RECOVERY_COOLDOWN_MS,
  installVitePreloadRecovery,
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
    dump: () => Object.fromEntries(map.entries()),
  };
}

describe("HUB-32 — Dynamic chunk drift detection & loop-guarded reload recovery", () => {
  it("1) identifies dynamic import / chunk / Vite CSS preload errors and ignores ordinary errors", () => {
    expect(
      isDynamicImportError(
        new TypeError(
          "Failed to fetch dynamically imported module: http://192.168.66.193:9900/assets/ActionsView-DF7yP1eA.js",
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

    const chunkErr = new Error("Loading chunk 42 failed.");
    chunkErr.name = "ChunkLoadError";
    expect(isDynamicImportError(chunkErr)).toBe(true);

    expect(
      isDynamicImportError(
        new Error("Unable to preload CSS for /assets/index-abc.css"),
      ),
    ).toBe(true);
    expect(
      isDynamicImportError({ name: "ChunkLoadError", message: "missing" }),
    ).toBe(true);
    expect(
      isDynamicImportError("Failed to fetch dynamically imported module"),
    ).toBe(true);

    // Non-chunk errors must not be misclassified
    expect(
      isDynamicImportError(
        new TypeError("Cannot read properties of undefined (reading 'id')"),
      ),
    ).toBe(false);
    expect(isDynamicImportError(new Error("Network timeout"))).toBe(false);
    expect(isDynamicImportError(null)).toBe(false);
    expect(isDynamicImportError(undefined)).toBe(false);
    expect(isDynamicImportError({})).toBe(false);
  });

  it("2) reloads at most once within cooldown window and recovers again after cooldown expires", () => {
    const storage = createMemoryStorage();
    let reloadCount = 0;
    const reload = () => {
      reloadCount += 1;
    };

    const t0 = 1_700_000_000_000;
    expect(tryRecoverChunkError({ now: t0, storage, reload })).toBe(true);
    expect(reloadCount).toBe(1);
    expect(storage.getItem(CHUNK_RECOVERY_STORAGE_KEY)).toBe(String(t0));

    // Inside default 15s cooldown -> suppressed to prevent infinite reload loop
    expect(
      tryRecoverChunkError({
        now: t0 + DEFAULT_CHUNK_RECOVERY_COOLDOWN_MS - 1,
        storage,
        reload,
      }),
    ).toBe(false);
    expect(reloadCount).toBe(1);

    // At or past cooldown expiry -> allowed again
    const tAfter = t0 + DEFAULT_CHUNK_RECOVERY_COOLDOWN_MS;
    expect(tryRecoverChunkError({ now: tAfter, storage, reload })).toBe(true);
    expect(reloadCount).toBe(2);
    expect(storage.getItem(CHUNK_RECOVERY_STORAGE_KEY)).toBe(String(tAfter));
  });

  it("3) handles corrupted stored timestamps cleanly", () => {
    const storage = createMemoryStorage({
      [CHUNK_RECOVERY_STORAGE_KEY]: "not-a-number",
    });
    let reloadCount = 0;

    expect(
      tryRecoverChunkError({
        now: 2_000_000,
        storage,
        reload: () => {
          reloadCount += 1;
        },
      }),
    ).toBe(true);
    expect(reloadCount).toBe(1);
    expect(storage.getItem(CHUNK_RECOVERY_STORAGE_KEY)).toBe("2000000");
  });

  it("4) degrades gracefully without throwing when sessionStorage is unavailable or throws (private mode)", () => {
    let reloadCount = 0;
    const reload = () => {
      reloadCount += 1;
    };

    // Null storage
    expect(
      tryRecoverChunkError({ now: 1_000, storage: null, reload }),
    ).toBe(false);
    expect(reloadCount).toBe(0);

    // Throwing getItem (Safari strict privacy / blocked storage)
    const throwingReadStorage = {
      getItem: () => {
        throw new Error("SecurityError: storage denied");
      },
      setItem: () => {},
    };
    expect(
      tryRecoverChunkError({
        now: 1_000,
        storage: throwingReadStorage,
        reload,
      }),
    ).toBe(false);
    expect(reloadCount).toBe(0);

    // Throwing setItem (QuotaExceededError in private mode)
    const throwingWriteStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(
      tryRecoverChunkError({
        now: 1_000,
        storage: throwingWriteStorage,
        reload,
      }),
    ).toBe(false);
    expect(reloadCount).toBe(0);
  });

  it("5) installVitePreloadRecovery handles vite:preloadError, prevents default, and cleans up", () => {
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
    const dispose = installVitePreloadRecovery(target, {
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

    // First preloadError triggers reload + preventDefault
    for (const fn of listeners.get("vite:preloadError") ?? []) {
      fn(fakeEvent);
    }
    expect(prevented).toBe(1);
    expect(reloadCount).toBe(1);

    // Second preloadError within cooldown does NOT reload and does NOT swallow error
    // so Vite lets it propagate cleanly to React ErrorBoundary recovery card
    for (const fn of listeners.get("vite:preloadError") ?? []) {
      fn(fakeEvent);
    }
    expect(prevented).toBe(1);
    expect(reloadCount).toBe(1);

    // Dispose unsubscribes listener
    dispose();
    expect(listeners.get("vite:preloadError")?.size ?? 0).toBe(0);
  });
});
