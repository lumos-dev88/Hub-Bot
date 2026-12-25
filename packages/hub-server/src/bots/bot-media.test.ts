import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pruneBotMediaDir, saveBotUploadedImage } from "./bot-media.js";

const SAMPLE_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFileWithMtime(filePath: string, content: Buffer | string, mtimeMs: number): number {
  fs.writeFileSync(filePath, content);
  const date = new Date(mtimeMs);
  fs.utimesSync(filePath, date, date);
  return fs.statSync(filePath).size;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("bot-media — pruneBotMediaDir GC & orphan tmp cleanup", () => {
  it("returns all zeros without creating the directory when mediaDir does not exist", async () => {
    const rootDir = makeTempDir("hub-media-gc-missing-");
    const missingDir = path.join(rootDir, "nonexistent", "media");

    const res = await pruneBotMediaDir(missingDir);
    expect(res).toEqual({ removedFiles: 0, removedTmpFiles: 0, freedBytes: 0 });
    expect(fs.existsSync(missingDir)).toBe(false);
  });

  it("prunes expired media files, trims remaining media oldest-first to maxTotalBytes, and cleans stale orphan tmp files", async () => {
    const mediaDir = makeTempDir("hub-media-gc-prune-");
    const nowMs = Date.UTC(2026, 11, 25, 12, 0, 0);
    const hourMs = 60 * 60 * 1000;
    const dayMs = 24 * hourMs;

    // 1. Expired valid media (> 30 days)
    const expiredPath = path.join(mediaDir, "img-expired.png");
    const expiredSize = writeFileWithMtime(expiredPath, Buffer.alloc(100, 1), nowMs - 31 * dayMs);

    // 2. Valid non-expired media files with ordered mtimes (total = 120 + 120 + 120 = 360 > maxTotalBytes 250)
    const oldKeepPath = path.join(mediaDir, "img-oldest.jpg");
    const oldKeepSize = writeFileWithMtime(oldKeepPath, Buffer.alloc(120, 2), nowMs - 10 * dayMs);

    const midKeepPath = path.join(mediaDir, "img-middle.webp");
    writeFileWithMtime(midKeepPath, Buffer.alloc(120, 3), nowMs - 5 * dayMs);

    const newKeepPath = path.join(mediaDir, "img-newest.gif");
    writeFileWithMtime(newKeepPath, Buffer.alloc(120, 4), nowMs - 1 * dayMs);

    // 3. Stale orphan temp files (> 1 hour)
    const staleTmpDotPath = path.join(mediaDir, "img-1.png.tmp.1234.abcdef");
    const staleTmpDotSize = writeFileWithMtime(staleTmpDotPath, Buffer.alloc(64, 5), nowMs - 2 * hourMs);

    const staleTmpSuffixPath = path.join(mediaDir, "upload.tmp");
    const staleTmpSuffixSize = writeFileWithMtime(staleTmpSuffixPath, Buffer.alloc(32, 6), nowMs - 3 * hourMs);

    // 4. Fresh temp file (<= 1 hour) must be preserved
    const freshTmpPath = path.join(mediaDir, "img-2.png.tmp.5678.fedcba");
    writeFileWithMtime(freshTmpPath, Buffer.alloc(50, 7), nowMs - 10 * 60 * 1000);

    const result = await pruneBotMediaDir(mediaDir, {
      maxAgeMs: 30 * dayMs,
      maxTotalBytes: 250,
      orphanTmpMaxAgeMs: hourMs,
      nowMs,
    });

    expect(result).toEqual({
      removedFiles: 2, // expiredPath + oldKeepPath
      removedTmpFiles: 2, // staleTmpDotPath + staleTmpSuffixPath
      freedBytes: expiredSize + oldKeepSize + staleTmpDotSize + staleTmpSuffixSize,
    });

    expect(fs.existsSync(expiredPath)).toBe(false);
    expect(fs.existsSync(oldKeepPath)).toBe(false);
    expect(fs.existsSync(midKeepPath)).toBe(true);
    expect(fs.existsSync(newKeepPath)).toBe(true);
    expect(fs.existsSync(staleTmpDotPath)).toBe(false);
    expect(fs.existsSync(staleTmpSuffixPath)).toBe(false);
    expect(fs.existsSync(freshTmpPath)).toBe(true);
  });

  it("never deletes non-media regular files, subdirectories, or symlinks", async () => {
    const rootDir = makeTempDir("hub-media-gc-safe-");
    const mediaDir = path.join(rootDir, "media");
    fs.mkdirSync(mediaDir, { recursive: true });
    const nowMs = Date.UTC(2026, 11, 25, 12, 0, 0);
    const oldMs = nowMs - 90 * 24 * 3600 * 1000;

    // Non-media regular file
    const keepTxt = path.join(mediaDir, "keep.txt");
    writeFileWithMtime(keepTxt, "do not delete", oldMs);

    // Subdirectory (even named like a media file)
    const subDir = path.join(mediaDir, "nested.png");
    fs.mkdirSync(subDir);
    const subFile = path.join(subDir, "inside.png");
    writeFileWithMtime(subFile, Buffer.alloc(500, 9), oldMs);
    fs.utimesSync(subDir, new Date(oldMs), new Date(oldMs));

    // External target & symlinks (matching both valid media name and .tmp name)
    const outsideTarget = path.join(rootDir, "outside.png");
    writeFileWithMtime(outsideTarget, Buffer.alloc(500, 8), oldMs);
    const mediaSymlink = path.join(mediaDir, "img-link.png");
    fs.symlinkSync(outsideTarget, mediaSymlink);
    const tmpSymlink = path.join(mediaDir, "img-link.png.tmp.999");
    fs.symlinkSync(outsideTarget, tmpSymlink);
    const danglingSymlink = path.join(mediaDir, "img-dangling.png");
    fs.symlinkSync(path.join(rootDir, "does-not-exist.png"), danglingSymlink);

    const result = await pruneBotMediaDir(mediaDir, {
      maxAgeMs: 1000,
      maxTotalBytes: 0,
      orphanTmpMaxAgeMs: 1000,
      nowMs,
    });

    expect(result).toEqual({ removedFiles: 0, removedTmpFiles: 0, freedBytes: 0 });
    expect(fs.existsSync(keepTxt)).toBe(true);
    expect(fs.existsSync(subDir)).toBe(true);
    expect(fs.existsSync(subFile)).toBe(true);
    expect(fs.existsSync(outsideTarget)).toBe(true);
    expect(fs.lstatSync(mediaSymlink).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(tmpSymlink).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(danglingSymlink).isSymbolicLink()).toBe(true);
  });

  it("triggers throttled background GC from saveBotUploadedImage without blocking upload", async () => {
    const mediaDir = makeTempDir("hub-media-gc-trigger-");
    const staleTmp = path.join(mediaDir, "img-stale.png.tmp.42.abcd");
    const oldMs = Date.now() - 2 * 60 * 60 * 1000;
    writeFileWithMtime(staleTmp, Buffer.alloc(64, 1), oldMs);

    const saved = await saveBotUploadedImage(mediaDir, "bot-gc", {
      bytes: SAMPLE_PNG,
      originalName: "fresh.png",
      declaredMime: "image/png",
    });

    expect(fs.existsSync(path.join(mediaDir, saved.fileName))).toBe(true);

    // Wait briefly for the async background prune to complete
    for (let i = 0; i < 40 && fs.existsSync(staleTmp); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(fs.existsSync(staleTmp)).toBe(false);
    expect(fs.existsSync(path.join(mediaDir, saved.fileName))).toBe(true);
  });
});
