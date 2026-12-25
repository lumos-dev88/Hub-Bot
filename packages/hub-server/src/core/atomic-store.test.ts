import { afterEach, describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ActionQueueStore } from "../bots/action-queue.js";
import { WorkspaceAnnouncementStore } from "../bots/announcements.js";
import { ProjectTableStore } from "../bots/project-tables.js";
import { QuietHoursStore } from "../bots/quiet-hours.js";
import { BotStore } from "../bots/store.js";
import { TimerScheduler } from "../bots/timers.js";
import { TodoStore } from "../bots/todos.js";
import {
  readJsonSafeWithQuarantine,
  updateJsonAtomic,
  withFileLock,
  writeJsonAtomicSafe,
  type CorruptFileInfo,
} from "./atomic-store.js";
import { clearMemoryLogsForTest, createLogger, queryRecentLogs } from "./logger.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
});

describe("atomic-store — quarantine, atomic writes & per-file locking", () => {
  it("returns fallback without creating parent directories or files when file is missing", () => {
    const root = makeTempDir("hub-atomic-missing-");
    const nestedDir = path.join(root, "does-not-exist", "nested");
    const target = path.join(nestedDir, "state.json");

    const result = readJsonSafeWithQuarantine(target, { ok: true });
    expect(result).toEqual({ ok: true });
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.existsSync(nestedDir)).toBe(false);
  });

  it("quarantines corrupt JSON to .corrupt.* with structured error log and never overwrites prior backups", () => {
    clearMemoryLogsForTest();
    const dir = makeTempDir("hub-atomic-corrupt-");
    const target = path.join(dir, "data.json");
    const testLogger = createLogger({ module: "atomic-store-test" });

    // First corruption
    fs.writeFileSync(target, "{ broken json #1", "utf-8");
    const events: CorruptFileInfo[] = [];
    const r1 = readJsonSafeWithQuarantine<string[]>(target, [], {
      onCorrupt: (info) => events.push(info),
      logger: testLogger,
    });
    expect(r1).toEqual([]);
    expect(fs.existsSync(target)).toBe(false);
    expect(events).toHaveLength(1);
    expect(path.basename(events[0]!.quarantinePath)).toMatch(/^data\.json\.corrupt\.\d+/);
    expect(fs.readFileSync(events[0]!.quarantinePath, "utf-8")).toBe("{ broken json #1");

    // Second corruption within the same millisecond (forced by mocking Date.now)
    const frozenNow = Date.now();
    const nowSpy = spyOn(Date, "now").mockReturnValue(frozenNow);
    try {
      fs.writeFileSync(target, "{ broken json #2", "utf-8");
      const r2 = readJsonSafeWithQuarantine<string[]>(target, [], {
        onCorrupt: (info) => events.push(info),
        logger: testLogger,
      });
      expect(r2).toEqual([]);

      fs.writeFileSync(target, "{ broken json #3", "utf-8");
      const r3 = readJsonSafeWithQuarantine<string[]>(target, [], {
        onCorrupt: (info) => events.push(info),
        logger: testLogger,
      });
      expect(r3).toEqual([]);
    } finally {
      nowSpy.mockRestore();
    }

    expect(events).toHaveLength(3);
    const uniquePaths = new Set(events.map((e) => e.quarantinePath));
    expect(uniquePaths.size).toBe(3);
    expect(fs.readFileSync(events[0]!.quarantinePath, "utf-8")).toBe("{ broken json #1");
    expect(fs.readFileSync(events[1]!.quarantinePath, "utf-8")).toBe("{ broken json #2");
    expect(fs.readFileSync(events[2]!.quarantinePath, "utf-8")).toBe("{ broken json #3");

    // Structured error logs were emitted
    const errLogs = queryRecentLogs({ module: "atomic-store-test", level: "error" });
    expect(errLogs.length).toBeGreaterThanOrEqual(3);

    // Schema validation failure also triggers quarantine
    fs.writeFileSync(target, JSON.stringify({ notAnArray: true }), "utf-8");
    const r4 = readJsonSafeWithQuarantine<string[]>(target, ["fallback"], {
      validate: Array.isArray,
      onCorrupt: (info) => events.push(info),
      logger: testLogger,
    });
    expect(r4).toEqual(["fallback"]);
    expect(events).toHaveLength(4);
    expect(fs.existsSync(events[3]!.quarantinePath)).toBe(true);
  });

  it("cleans up .tmp.* files with zero residue when write or rename fails", () => {
    const dir = makeTempDir("hub-atomic-fail-");

    // Case 1: renameSync fails because target path is an existing directory (EISDIR)
    const dirAsTarget = path.join(dir, "collide.json");
    fs.mkdirSync(dirAsTarget, { recursive: true });
    expect(() => writeJsonAtomicSafe(dirAsTarget, { a: 1 })).toThrow();
    const afterRenameFail = fs.readdirSync(dir);
    expect(afterRenameFail.filter((f) => f.includes(".tmp."))).toEqual([]);

    // Case 2: fs.writeSync throws mid-write
    const target = path.join(dir, "midwrite.json");
    const writeSpy = spyOn(fs, "writeSync").mockImplementation(() => {
      throw new Error("Simulated ENOSPC disk full");
    });
    try {
      expect(() => writeJsonAtomicSafe(target, { ok: true })).toThrow("Simulated ENOSPC disk full");
    } finally {
      writeSpy.mockRestore();
    }
    const afterWriteFail = fs.readdirSync(dir);
    expect(afterWriteFail.filter((f) => f.includes(".tmp."))).toEqual([]);
    expect(fs.existsSync(target)).toBe(false);

    // Case 3: successful write enforces 0600 mode and leaves zero .tmp files
    writeJsonAtomicSafe(target, { ok: true, count: 42 }, { fileMode: 0o600, dirMode: 0o700 });
    expect(JSON.parse(fs.readFileSync(target, "utf-8"))).toEqual({ ok: true, count: 42 });
    if (process.platform !== "win32") {
      const mode = fs.statSync(target).mode & 0o777;
      expect(mode).toBe(0o600);
    }
    expect(fs.readdirSync(dir).filter((f) => f.includes(".tmp."))).toEqual([]);
  });

  it("serializes concurrent operations via withFileLock (isolating errors) and updateJsonAtomic without lost updates", async () => {
    const dir = makeTempDir("hub-atomic-lock-");
    const file = path.join(dir, "counter.json");

    // 1. withFileLock isolates an earlier rejection so subsequent waiters still execute in FIFO order
    const order: string[] = [];
    const p1 = withFileLock(file, async () => {
      order.push("t1-start");
      await new Promise((r) => setTimeout(r, 15));
      order.push("t1-throw");
      throw new Error("boom-1");
    });
    const p2 = withFileLock(file, async () => {
      order.push("t2-start");
      await new Promise((r) => setTimeout(r, 5));
      order.push("t2-end");
      return "ok-2";
    });
    const p3 = withFileLock(path.join(dir, ".", "counter.json"), () => {
      order.push("t3-sync");
      return "ok-3";
    });

    await expect(p1).rejects.toThrow("boom-1");
    expect(await p2).toBe("ok-2");
    expect(await p3).toBe("ok-3");
    expect(order).toEqual(["t1-start", "t1-throw", "t2-start", "t2-end", "t3-sync"]);

    // 2. updateJsonAtomic prevents lost updates under 25 concurrent async RMW callers
    const totalCallers = 25;
    await Promise.all(
      Array.from({ length: totalCallers }, (_, idx) =>
        updateJsonAtomic<{ count: number; ids: number[] }>(
          file,
          { count: 0, ids: [] },
          async (cur) => {
            // Yield microtasks/timers to simulate async work inside the lock
            await new Promise((r) => setTimeout(r, idx % 3));
            return {
              count: cur.count + 1,
              ids: [...cur.ids, idx],
            };
          },
        ),
      ),
    );

    const finalState = readJsonSafeWithQuarantine<{ count: number; ids: number[] }>(file, {
      count: -1,
      ids: [],
    });
    expect(finalState.count).toBe(totalCallers);
    expect(finalState.ids).toHaveLength(totalCallers);
    expect(new Set(finalState.ids).size).toBe(totalCallers);
    expect(fs.readdirSync(dir).filter((f) => f.includes(".tmp."))).toEqual([]);
  });

  it("quarantines corrupt JSON files across all Hub-Bot JSON stores instead of silently discarding data", () => {
    const hubDir = makeTempDir("hub-stores-quarantine-");

    // 1. BotStore (bots.json)
    const botStore = new BotStore(hubDir);
    const botsFile = path.join(botStore.botsRoot, "bots.json");
    fs.mkdirSync(path.dirname(botsFile), { recursive: true });
    fs.writeFileSync(botsFile, "{corrupt bots", "utf-8");
    expect(botStore.listBots()).toEqual([]);
    expect(fs.readdirSync(path.dirname(botsFile)).some((f) => f.startsWith("bots.json.corrupt."))).toBe(true);

    // 2. ProjectTableStore (tables.json)
    const tableStore = new ProjectTableStore({ hubDir });
    const tablesFile = tableStore.tablesFilePath("ws-default");
    fs.mkdirSync(path.dirname(tablesFile), { recursive: true });
    fs.writeFileSync(tablesFile, "{corrupt tables", "utf-8");
    expect(tableStore.listTables("ws-default")).toEqual([]);
    expect(fs.readdirSync(path.dirname(tablesFile)).some((f) => f.startsWith("tables.json.corrupt."))).toBe(true);

    // 3. ActionQueueStore (actions.json)
    const actionStore = new ActionQueueStore({ hubDir });
    const actionsFile = actionStore.actionsFile("ws-default");
    fs.mkdirSync(path.dirname(actionsFile), { recursive: true });
    fs.writeFileSync(actionsFile, "{corrupt actions", "utf-8");
    expect(actionStore.listActions({ workspaceId: "ws-default" }).items).toEqual([]);
    expect(fs.readdirSync(path.dirname(actionsFile)).some((f) => f.startsWith("actions.json.corrupt."))).toBe(true);

    // 4. TodoStore (personal.json)
    const todoStore = new TodoStore({ hubDir });
    const personalFile = todoStore.personalFile();
    fs.mkdirSync(path.dirname(personalFile), { recursive: true });
    fs.writeFileSync(personalFile, "{corrupt todos", "utf-8");
    expect(todoStore.listTodos({ scope: "personal" })).toEqual([]);
    expect(fs.readdirSync(path.dirname(personalFile)).some((f) => f.startsWith("personal.json.corrupt."))).toBe(true);

    // 5. WorkspaceAnnouncementStore (announcements.json)
    const annStore = new WorkspaceAnnouncementStore({ hubDir });
    const annFile = annStore.announcementsFilePath("ws-default");
    fs.mkdirSync(path.dirname(annFile), { recursive: true });
    fs.writeFileSync(annFile, "{corrupt announcements", "utf-8");
    expect(annStore.listAnnouncements("ws-default")).toEqual([]);
    expect(fs.readdirSync(path.dirname(annFile)).some((f) => f.startsWith("announcements.json.corrupt."))).toBe(true);

    // 6. QuietHoursStore (quiet-hours.json)
    const qhStore = new QuietHoursStore(hubDir);
    fs.mkdirSync(path.dirname(qhStore.configFile), { recursive: true });
    fs.writeFileSync(qhStore.configFile, "{corrupt quiet hours", "utf-8");
    expect(qhStore.getConfig().enabled).toBe(false);
    expect(fs.readdirSync(path.dirname(qhStore.configFile)).some((f) => f.startsWith("quiet-hours.json.corrupt."))).toBe(
      true,
    );

    // 7. TimerScheduler (timers.json)
    const timersFile = path.join(hubDir, "state", "timers.json");
    fs.mkdirSync(path.dirname(timersFile), { recursive: true });
    fs.writeFileSync(timersFile, "{corrupt timers", "utf-8");
    const scheduler = new TimerScheduler({ hubDir });
    expect(scheduler.listTimers()).toEqual([]);
    expect(fs.readdirSync(path.dirname(timersFile)).some((f) => f.startsWith("timers.json.corrupt."))).toBe(true);
  });
});
