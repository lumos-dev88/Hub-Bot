import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { clearMemoryLogsForTest, createLogger, queryRecentLogs, redactSensitiveText, resolveLogLevel } from "./logger.js";
import { drainQueuedWrites } from "./write-queue.js";

const tempDirs: string[] = [];
let savedHubDir: string | undefined;
let savedLogLevel: string | undefined;
let savedSilent: string | undefined;

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  savedHubDir = process.env.HUB_BOT_DIR;
  savedLogLevel = process.env.HUB_BOT_LOG_LEVEL;
  savedSilent = process.env.HUB_BOT_SILENT_STDERR;
  process.env.HUB_BOT_SILENT_STDERR = "1";
  clearMemoryLogsForTest();
});

afterEach(async () => {
  await drainQueuedWrites();
  clearMemoryLogsForTest();
  if (savedHubDir !== undefined) process.env.HUB_BOT_DIR = savedHubDir;
  else delete process.env.HUB_BOT_DIR;
  if (savedLogLevel !== undefined) process.env.HUB_BOT_LOG_LEVEL = savedLogLevel;
  else delete process.env.HUB_BOT_LOG_LEVEL;
  if (savedSilent !== undefined) process.env.HUB_BOT_SILENT_STDERR = savedSilent;
  else delete process.env.HUB_BOT_SILENT_STDERR;

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("core/logger.ts — structured JSONL logger & ring buffer", () => {
  it("resolves log levels from env with fallback to info", () => {
    expect(resolveLogLevel({})).toBe("info");
    expect(resolveLogLevel({ HUB_BOT_LOG_LEVEL: "DEBUG" })).toBe("debug");
    expect(resolveLogLevel({ LOG_LEVEL: "warn" })).toBe("warn");
    expect(resolveLogLevel({ HUB_BOT_LOG_LEVEL: "invalid" })).toBe("info");
  });

  it("writes redacted JSONL records to disk, binds child context, and filters queries", async () => {
    const dir = makeTempDir("hub-logger-test-");
    process.env.HUB_BOT_DIR = dir;
    process.env.HUB_BOT_LOG_LEVEL = "info";

    const botLog = createLogger({ module: "bots" }).child({ botId: "bot-alpha", channel: "wechat" });
    botLog.debug("hidden debug message");
    botLog.info("inbound turn completed", {
      turnId: "m-123",
      durationMs: 245,
      clientSecret: "super-secret-value",
      authHeader: "Bearer tok_secret_987654",
    });
    botLog.error("channel network timeout for dtk_abcdef1234567890abcdef12");

    await drainQueuedWrites();

    // 1. Ring buffer query & filtering
    const all = queryRecentLogs();
    expect(all.length).toBe(2); // debug filtered out
    expect(all[0].botId).toBe("bot-alpha");
    expect(all[0].channel).toBe("wechat");
    expect(all[0].turnId).toBe("m-123");
    expect(all[0].clientSecret).toBe("<REDACTED>");
    expect(String(all[0].authHeader)).not.toContain("tok_secret_987654");
    expect(all[1].msg).not.toContain("dtk_abcdef1234567890abcdef12");

    const errorsOnly = queryRecentLogs({ botId: "bot-alpha", level: "error" });
    expect(errorsOnly.length).toBe(1);
    expect(errorsOnly[0].level).toBe("error");

    expect(queryRecentLogs({ botId: "bot-other" })).toEqual([]);

    // 2. Disk JSONL format & disk tail fallback when ring buffer is empty
    const logFile = path.join(dir, "hub.log");
    expect(fs.existsSync(logFile)).toBe(true);
    const rawLines = fs.readFileSync(logFile, "utf-8").trim().split("\n");
    expect(rawLines.length).toBe(2);
    const parsed0 = JSON.parse(rawLines[0]) as Record<string, unknown>;
    expect(parsed0.module).toBe("bots");
    expect(parsed0.botId).toBe("bot-alpha");
    expect(parsed0.clientSecret).toBe("<REDACTED>");

    clearMemoryLogsForTest();
    const fromDisk = queryRecentLogs({ botId: "bot-alpha" });
    expect(fromDisk.length).toBe(2);
  });

  it("redacts sensitive bearer tokens, JSON secrets, and sk/dtk keys", () => {
    const out = redactSensitiveText(
      `Authorization: Bearer my_jwt_token_123 {"appSecret":"top_secret_app"} sk-1234567890abcdefghij`,
    );
    expect(out).not.toContain("my_jwt_token_123");
    expect(out).not.toContain("top_secret_app");
    expect(out).not.toContain("sk-1234567890abcdefghij");
  });
});
