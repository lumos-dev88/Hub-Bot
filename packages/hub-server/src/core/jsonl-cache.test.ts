import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StatValidatedJsonlCache } from "./jsonl-cache.js";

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
      // ignore
    }
  }
});

interface SampleRow {
  id: number;
  text: string;
}

function parseSampleJsonl(raw: string): SampleRow[] {
  return raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as SampleRow);
}

describe("StatValidatedJsonlCache", () => {
  it("hits on unchanged (mtimeMs, size, ino), misses on external modification (same mtime with changed size or atomic replace with new ino), and tracks stats", () => {
    const dir = makeTempDir("hub-jsonl-cache-basic-");
    const file = path.join(dir, "sample.jsonl");
    fs.writeFileSync(file, `${JSON.stringify({ id: 1, text: "a" })}\n`, "utf-8");

    const cache = new StatValidatedJsonlCache<SampleRow>({ maxEntries: 8 });
    let parseCalls = 0;
    const parser = (raw: string) => {
      parseCalls++;
      return parseSampleJsonl(raw);
    };

    // First read -> miss
    const r1 = cache.get(file, parser);
    expect(r1).toEqual([{ id: 1, text: "a" }]);
    expect(parseCalls).toBe(1);
    expect(cache.getStats()).toEqual({ entries: 1, hits: 0, misses: 1, hitRate: 0 });

    // Second read unchanged -> hit
    const r2 = cache.get(file, parser);
    expect(r2).toEqual([{ id: 1, text: "a" }]);
    expect(parseCalls).toBe(1);
    expect(cache.getStats()).toEqual({ entries: 1, hits: 1, misses: 1, hitRate: 0.5 });

    // External modification keeping exact same mtime but changing size -> must invalidate and re-parse!
    const origStat = fs.statSync(file);
    fs.appendFileSync(file, `${JSON.stringify({ id: 2, text: "bb" })}\n`, "utf-8");
    fs.utimesSync(file, origStat.atime, origStat.mtime);
    const r3 = cache.get(file, parser);
    expect(r3).toEqual([
      { id: 1, text: "a" },
      { id: 2, text: "bb" },
    ]);
    expect(parseCalls).toBe(2);

    // Atomic rename replacement with identical size AND identical mtime but new inode -> must invalidate!
    const beforeReplaceStat = fs.statSync(file);
    const tmp = path.join(dir, "sample.jsonl.tmp");
    fs.writeFileSync(
      tmp,
      `${JSON.stringify({ id: 1, text: "x" })}\n${JSON.stringify({ id: 2, text: "yy" })}\n`,
      "utf-8",
    );
    fs.utimesSync(tmp, beforeReplaceStat.atime, beforeReplaceStat.mtime);
    fs.renameSync(tmp, file);
    const afterReplaceStat = fs.statSync(file);
    expect(afterReplaceStat.size).toBe(beforeReplaceStat.size);
    const r4 = cache.get(file, parser);
    expect(r4).toEqual([
      { id: 1, text: "x" },
      { id: 2, text: "yy" },
    ]);
    expect(parseCalls).toBe(3);

    // Explicit write-through invalidate forces re-parse even without stat change
    cache.invalidate(file);
    expect(cache.getStats().entries).toBe(0);
    const r5 = cache.get(file, parser);
    expect(r5).toHaveLength(2);
    expect(parseCalls).toBe(4);
  });

  it("returns a shallow copy so caller array mutations never poison cached entries", () => {
    const dir = makeTempDir("hub-jsonl-cache-copy-");
    const file = path.join(dir, "immutable.jsonl");
    fs.writeFileSync(
      file,
      `${JSON.stringify({ id: 1, text: "first" })}\n${JSON.stringify({ id: 2, text: "second" })}\n`,
      "utf-8",
    );

    const cache = new StatValidatedJsonlCache<SampleRow>();
    const first = cache.get(file, parseSampleJsonl);
    first.push({ id: 999, text: "poison" });
    first.splice(0, 1);

    const second = cache.get(file, parseSampleJsonl);
    expect(second).toEqual([
      { id: 1, text: "first" },
      { id: 2, text: "second" },
    ]);
    expect(cache.getStats().hits).toBe(1);
  });

  it("evicts least-recently-used entries when exceeding maxEntries", () => {
    const dir = makeTempDir("hub-jsonl-cache-lru-");
    const f1 = path.join(dir, "f1.jsonl");
    const f2 = path.join(dir, "f2.jsonl");
    const f3 = path.join(dir, "f3.jsonl");
    fs.writeFileSync(f1, `${JSON.stringify({ id: 1, text: "1" })}\n`, "utf-8");
    fs.writeFileSync(f2, `${JSON.stringify({ id: 2, text: "2" })}\n`, "utf-8");
    fs.writeFileSync(f3, `${JSON.stringify({ id: 3, text: "3" })}\n`, "utf-8");

    const cache = new StatValidatedJsonlCache<SampleRow>({ maxEntries: 2 });
    const parsedFiles: string[] = [];
    const trackedParser = (label: string) => (raw: string) => {
      parsedFiles.push(label);
      return parseSampleJsonl(raw);
    };

    cache.get(f1, trackedParser("f1")); // cache: [f1]
    cache.get(f2, trackedParser("f2")); // cache: [f1, f2]
    cache.get(f1, trackedParser("f1")); // hit -> refresh f1; cache: [f2, f1]
    cache.get(f3, trackedParser("f3")); // miss -> evict f2; cache: [f1, f3]

    expect(cache.getStats().entries).toBe(2);
    // f1 is still cached (no new parse)
    cache.get(f1, trackedParser("f1"));
    expect(parsedFiles).toEqual(["f1", "f2", "f3"]);
    // f2 was evicted -> re-parses
    cache.get(f2, trackedParser("f2"));
    expect(parsedFiles).toEqual(["f1", "f2", "f3", "f2"]);
  });

  it("is strictly pure-read on missing files (never creates parent dirs or files and clears stale entries after unlink)", () => {
    const dir = makeTempDir("hub-jsonl-cache-pure-");
    const missingNested = path.join(dir, "does-not-exist", "nested", "messages.jsonl");
    const cache = new StatValidatedJsonlCache<SampleRow>();

    expect(cache.get(missingNested, parseSampleJsonl)).toEqual([]);
    expect(fs.existsSync(path.join(dir, "does-not-exist"))).toBe(false);
    expect(cache.getStats().entries).toBe(0);

    // Populate then unlink externally -> subsequent get clears entry and returns []
    const tempFile = path.join(dir, "ephemeral.jsonl");
    fs.writeFileSync(tempFile, `${JSON.stringify({ id: 7, text: "gone" })}\n`, "utf-8");
    expect(cache.get(tempFile, parseSampleJsonl)).toHaveLength(1);
    expect(cache.getStats().entries).toBe(1);

    fs.unlinkSync(tempFile);
    expect(cache.get(tempFile, parseSampleJsonl)).toEqual([]);
    expect(cache.getStats().entries).toBe(0);
  });
});
