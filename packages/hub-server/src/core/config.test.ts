import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveBotsRootDir, resolveHubDir } from "./env.js";
import { getLockState, isLocked, loadLockState, redactSensitive, setLocked, setUnlocked } from "./config.js";
import {
  MediaSizeLimitError,
  assertBufferWithinMediaSizeLimit,
  assertRealPathInsideDir,
  sanitizeMediaFileName,
  validateOutboundLocalFilePath,
} from "./media-guard.js";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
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
      // ignore
    }
  }
});

describe("env & directory compatibility resolution", () => {
  test("prefers HUB_BOT_DIR over FORGE_HUB_DIR and falls back to existing ~/.forge-hub", () => {
    const fakeHome = makeTmp("hub-home-");
    const legacyDir = path.join(fakeHome, ".forge-hub");
    fs.mkdirSync(legacyDir, { recursive: true });

    expect(resolveHubDir(undefined, { HOME: fakeHome })).toBe(legacyDir);

    const newDir = path.join(fakeHome, ".hub-bot");
    fs.mkdirSync(newDir, { recursive: true });
    expect(resolveHubDir(undefined, { HOME: fakeHome })).toBe(newDir);

    const explicitDir = makeTmp("hub-explicit-");
    expect(resolveHubDir(undefined, { HOME: fakeHome, HUB_BOT_DIR: explicitDir, FORGE_HUB_DIR: legacyDir })).toBe(
      explicitDir,
    );
  });

  test("resolves legacy state/bots and new direct bots directory cleanly", () => {
    const hubDir = makeTmp("hub-bots-root-");
    expect(resolveBotsRootDir(hubDir)).toBe(path.join(hubDir, "state", "bots"));

    fs.mkdirSync(path.join(hubDir, "bots"), { recursive: true });
    fs.writeFileSync(path.join(hubDir, "bots", "bots.json"), "[]", "utf-8");
    expect(resolveBotsRootDir(hubDir)).toBe(path.join(hubDir, "bots"));
  });
});

describe("lock state & sensitive redaction", () => {
  test("fail-closed lock recovery on corrupted lock.json and clean lock/unlock cycle", () => {
    const saved = process.env.HUB_BOT_DIR;
    const dir = makeTmp("hub-lock-test-");
    process.env.HUB_BOT_DIR = dir;
    try {
      fs.writeFileSync(path.join(dir, "lock.json"), "{corrupted-json", "utf-8");
      loadLockState();
      expect(isLocked()).toBe(true);
      expect(getLockState().by).toContain("corrupted");

      setUnlocked();
      expect(isLocked()).toBe(false);

      setLocked("unit-test");
      expect(isLocked()).toBe(true);
      setUnlocked();
      expect(isLocked()).toBe(false);
    } finally {
      if (saved !== undefined) process.env.HUB_BOT_DIR = saved;
    }
  });

  test("redacts bearer tokens, secrets, and dtk tokens", () => {
    const raw = `Authorization: Bearer secret_abc123 {"clientSecret":"topsecret","token":"dtk_1234567890abcdef123456"}`;
    const redacted = redactSensitive(raw);
    expect(redacted).not.toContain("secret_abc123");
    expect(redacted).not.toContain("topsecret");
    expect(redacted).not.toContain("dtk_1234567890abcdef123456");
  });
});

describe("unified media-guard", () => {
  test("sanitizes media filenames and enforces containment & size limits", async () => {
    expect(sanitizeMediaFileName("../evil\x00name.png", 1700000000)).toBe("1700000000-evil_name.png");
    expect(() => assertBufferWithinMediaSizeLimit(Buffer.alloc(16), "tiny", 8)).toThrow(MediaSizeLimitError);

    const root = makeTmp("hub-media-guard-");
    const mediaDir = path.join(root, "bot-media");
    fs.mkdirSync(mediaDir, { recursive: true });
    const safeFile = path.join(mediaDir, "pic.png");
    fs.writeFileSync(safeFile, "ok", "utf-8");
    await assertRealPathInsideDir(mediaDir, safeFile);

    const outsideFile = path.join(root, "outside.txt");
    fs.writeFileSync(outsideFile, "no", "utf-8");
    await expect(assertRealPathInsideDir(mediaDir, outsideFile)).rejects.toThrow();

    expect(validateOutboundLocalFilePath(safeFile, root, mediaDir).ok).toBe(true);
    expect(validateOutboundLocalFilePath(outsideFile, root, mediaDir).ok).toBe(false);
  });
});
