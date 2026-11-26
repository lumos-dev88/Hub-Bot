/**
 * Design-doc storage — bun:test coverage for `DesignDocs`.
 *
 * These are the Bridge `src/design-docs.test.ts` cases, adapted to the Hub's
 * single global library. The store is the real `SessionStore` (SQLite, temp DB
 * file) so the same settings table production uses is exercised; files go to a
 * temp data dir instead of `<project>/.devtailor/design`.
 *
 * Three Bridge cases are NOT migrated, because they test the review prompt
 * (task A) rather than design-doc storage, and neither `buildPrompt` nor a
 * `## Design Spec` prompt section exists in this repo yet:
 *   - "puts enabled doc paths into the review prompt" (`/review` → prompt),
 *   - "omits the section without enabled docs" (buildPrompt),
 *   - "lists absolute paths in order at the end, without inlining content".
 * The storage contract they lean on (`enabledPaths`, enable order, a disabled
 * doc disappearing) is covered here by "exposes enabled paths in enable order
 * and drops them when disabled" / `getEnabledDesignDocPaths`, so only the
 * prompt-side assertions are pending.
 *
 * Run: bun test hub-server/channels/devtailor/design-docs.test.ts
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SessionStore } from "../../devtailor-store/session-store.js";
import {
  DESIGN_DOC_EXTENSIONS,
  DESIGN_DOCS_SETTING_KEY,
  DesignDocs,
  DesignDocsError,
  MAX_DESIGN_DOC_BYTES,
  MAX_DESIGN_DOC_NAME_LENGTH,
  MAX_DESIGN_DOCS,
  designProjectSegment,
} from "./design-docs.js";
import type { DesignDocMeta } from "./design-docs.js";

const UUID = "11111111-2222-4333-8444-555555555555";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let dataDir: string;
let store: SessionStore;
let logs: string[];
let docs: DesignDocs;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "devtailor-design-docs-"));
  store = new SessionStore(join(dataDir, "sessions.db"), { wal: false });
  logs = [];
  docs = new DesignDocs({ dataDir, store, log: (m) => logs.push(m) });
});

afterEach(async () => {
  store.close();
  await rm(dataDir, { recursive: true, force: true });
});

/** `<realpath(dataDir)>/design/<segment>` — where files actually land. */
function designDir(): string {
  return join(realpathSync(dataDir), "design", designProjectSegment());
}

/** Asserts `fn` throws a `DesignDocsError` with these status/code. */
function expectError(fn: () => unknown, status: number, code: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(DesignDocsError);
  const err = caught as DesignDocsError;
  expect(err.status).toBe(status);
  expect(err.code).toBe(code);
}

describe("DesignDocs storage", () => {
  it("adds, lists, toggles and deletes docs; files live under design/_/<uuid>.md", () => {
    expect(docs.list()).toEqual([]);

    // The client name is a label only: traversal-looking names never reach a path.
    const a = docs.add("../../evil.md", "# A\n主色 #123456");
    expect(a.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(a.enabled).toBe(true);
    expect(a.size).toBe(Buffer.byteLength("# A\n主色 #123456"));
    expect(a.name).toBe("../../evil.md"); // kept verbatim for display, truncated to 120 chars

    const dir = designDir();
    expect(readdirSync(dir)).toEqual([`${a.id}.md`]);
    expect(readFileSync(join(dir, `${a.id}.md`), "utf8")).toBe("# A\n主色 #123456");
    // nothing was written next to (or above) the design dir
    expect(readdirSync(join(realpathSync(dataDir), "design"))).toEqual(["_"]);
    expect(existsSync(join(realpathSync(dataDir), "evil.md"))).toBe(false);
    expect(existsSync(join(realpathSync(dataDir), "..", "evil.md"))).toBe(false);

    const b = docs.add("B", "# B");
    expect(docs.list().map((d) => d.id)).toEqual([a.id, b.id]);
    expect(docs.enabledPaths()).toEqual([join(dir, `${a.id}.md`), join(dir, `${b.id}.md`)]);

    // Disabling takes the doc out of the enabled set but keeps the file.
    const off = docs.toggle(a.id, false);
    expect(off.enabled).toBe(false);
    expect(docs.enabledPaths()).toEqual([join(dir, `${b.id}.md`)]);

    docs.remove(a.id);
    expect(existsSync(join(dir, `${a.id}.md`))).toBe(false);
    expect(docs.list().map((d) => d.id)).toEqual([b.id]);
    expectError(() => docs.remove(a.id), 404, "design_doc_not_found");
    expectError(() => docs.toggle(a.id, true), 404, "design_doc_not_found");

    // Logging is injected, never console.
    expect(logs.some((l) => l.includes("[DesignDocs] saved"))).toBe(true);
  });

  it("rejects traversal ids, bad names and invalid content", () => {
    for (const id of ["../../etc/passwd", "..", "abc", "", 5, null, undefined, `${UUID}x`, "ABCDEF12-2222-4333-8444-555555555555"]) {
      expectError(() => docs.remove(id), 400, "invalid_design_doc_id");
      expectError(() => docs.toggle(id, true), 400, "invalid_design_doc_id");
    }
    // a well-formed but unknown id is a 404, not a path error
    expectError(() => docs.remove(UUID), 404, "design_doc_not_found");

    expectError(() => docs.add("x", ""), 400, "invalid_design_doc");
    expectError(() => docs.add("x", "   \n\t "), 400, "invalid_design_doc");
    expectError(() => docs.add("x", 42), 400, "invalid_design_doc");
    expectError(() => docs.add("", "x"), 400, "invalid_design_doc");
    expectError(() => docs.add("   ", "x"), 400, "invalid_design_doc");
    expectError(() => docs.add(undefined, "x"), 400, "invalid_design_doc");
    expectError(() => docs.add("x", "a\0b"), 400, "invalid_design_doc");
    expectError(() => docs.add("x", "bad\uFFFD"), 400, "invalid_design_doc");

    // size limit is measured in UTF-8 bytes, not characters
    let tooLarge: DesignDocsError | null = null;
    try {
      docs.add("x", "a".repeat(MAX_DESIGN_DOC_BYTES + 1));
    } catch (err) {
      tooLarge = err as DesignDocsError;
    }
    expect(tooLarge?.status).toBe(413);
    expect(tooLarge?.code).toBe("design_doc_too_large");
    expect(tooLarge?.message).toBe("Design doc exceeds 256KB");
    // exactly at the limit is accepted
    expect(docs.add("big.md", "a".repeat(MAX_DESIGN_DOC_BYTES)).size).toBe(MAX_DESIGN_DOC_BYTES);

    expectError(() => docs.toggle(docs.list()[0].id, "yes"), 400, "invalid_design_doc");
    expectError(() => docs.toggle(docs.list()[0].id, undefined), 400, "invalid_design_doc");
  });

  it("accepts .md / .markdown / .txt names, cleans control chars and caps the label", () => {
    // The three supported extensions all work, and the stored file is always `<uuid>.md`.
    for (const ext of DESIGN_DOC_EXTENSIONS) {
      const doc = docs.add(`spec${ext}`, `# ${ext}`);
      expect(doc.name).toBe(`spec${ext}`);
      expect(readdirSync(designDir())).toContain(`${doc.id}.md`);
    }
    expect(docs.add("E", "# no extension").name).toBe("E");
    expect(docs.add("v1.2", "# digits are not an extension").name).toBe("v1.2");
    // Like the Bridge, the label is not restricted: it is never used as a path
    // (so "../x", "shot.png" or "a/b.md" stay display strings only).
    expect(docs.add("shot.png", "x").name).toBe("shot.png");
    expect(docs.add("a/b.md", "x").name).toBe("a/b.md");
    expect(readdirSync(designDir())).toHaveLength(DESIGN_DOC_EXTENSIONS.length + 4);

    // control characters become spaces (Bridge behaviour), the label is capped
    expect(docs.add("  a\u0001b.md  ", "x").name).toBe("a b.md");
    const long = `${"n".repeat(400)}.md`;
    expect(docs.add(long, "x").name).toBe(long.slice(0, MAX_DESIGN_DOC_NAME_LENGTH));
  });

  it("caps the number of docs in the global library", () => {
    for (let i = 0; i < MAX_DESIGN_DOCS; i++) {
      expect(docs.add(`d${i}.md`, `# ${i}`).enabled).toBe(true);
    }
    let over: DesignDocsError | null = null;
    try {
      docs.add("extra.md", "# x");
    } catch (err) {
      over = err as DesignDocsError;
    }
    expect(over?.status).toBe(409);
    expect(over?.code).toBe("design_doc_limit");
    expectError(() => docs.add("extra.md", "# x"), 409, "design_doc_limit");
  });

  it("exposes enabled paths in enable order and drops them when disabled", async () => {
    const a = docs.add("A.md", "# A");
    const b = docs.add("B.md", "# B");
    const dir = designDir();
    expect(docs.getEnabledDesignDocPaths()).toEqual([join(dir, `${a.id}.md`), join(dir, `${b.id}.md`)]);

    // Re-enabling A moves it behind B (enable order, later wins).
    docs.toggle(a.id, false);
    await sleep(5);
    docs.toggle(a.id, true);
    expect(docs.getEnabledDesignDocPaths()).toEqual([join(dir, `${b.id}.md`), join(dir, `${a.id}.md`)]);

    // Disabled docs never reach the agent.
    docs.toggle(a.id, false);
    docs.toggle(b.id, false);
    expect(docs.getEnabledDesignDocPaths()).toEqual([]);
    expect(docs.list()).toHaveLength(2); // metadata is still listed

    // A doc whose file vanished from disk is not handed over either.
    docs.toggle(b.id, true);
    rmSync(join(dir, `${b.id}.md`));
    expect(docs.getEnabledDesignDocPaths()).toEqual([]);
  });

  it("uses one global metadata list and folder", () => {
    const a = docs.add("A.md", "# A");
    const b = docs.add("B.md", "# B");
    const c = docs.add("C.md", "# C");
    const expected = [a.id, b.id, c.id];
    expect(docs.list().map((d) => d.id)).toEqual(expected);
    expect(designProjectSegment("../../escape")).toBe("_");
    expect(Object.keys(store.getSetting<Record<string, unknown>>(DESIGN_DOCS_SETTING_KEY)!)).toEqual(["_"]);
    docs.toggle(a.id, false);
    expect(docs.list().find(d => d.id === a.id)?.enabled).toBe(false);
    docs.remove(a.id);
    expect(existsSync(join(designDir(), `${a.id}.md`))).toBe(false);
  });

  it("keeps every uploaded file inside the global design folder", () => {
    const labels = ["../../escape", "a/b", "..", ".", "p\nq", "проект", "x".repeat(200)];
    for (const label of labels) {
      const doc = docs.add(label, `# ${label}`);
      const file = join(designDir(), `${doc.id}.md`);
      expect(file.startsWith(join(realpathSync(dataDir), "design", "_"))).toBe(true);
      expect(readFileSync(file, "utf8")).toBe(`# ${label}`);
      docs.remove(doc.id);
      expect(existsSync(file)).toBe(false);
    }
    expect(readdirSync(join(realpathSync(dataDir), "design"))).toEqual(["_"]);
  });

  it("keeps metadata in the settings table across instances", () => {
    const a = docs.add("A.md", "# A");
    const reopened = new DesignDocs({ dataDir, store, log: () => {} });
    expect(reopened.list().map((d) => d.id)).toEqual([a.id]);

    // Same DB file, brand-new store: metadata (not the file) is the source of truth.
    const dbPath = join(dataDir, "sessions.db");
    store.close();
    store = new SessionStore(dbPath, { wal: false });
    const afterRestart = new DesignDocs({ dataDir, store, log: () => {} });
    expect(afterRestart.list()).toEqual([a]);
    expect(afterRestart.getEnabledDesignDocPaths()).toEqual([join(designDir(), `${a.id}.md`)]);
  });

  it("ignores garbage in the settings key and accepts the Bridge's bare array", () => {
    store.setSetting(DESIGN_DOCS_SETTING_KEY, { p1: [{ id: "not-a-uuid" }, null, 5], p2: "nope" });
    expect(docs.list()).toEqual([]);
    expect(docs.list()).toEqual([]);

    const legacy: DesignDocMeta = { id: UUID, name: "old.md", enabled: true, size: 1, updatedAt: 1, enabledAt: 1 };
    store.setSetting(DESIGN_DOCS_SETTING_KEY, [legacy]);
    expect(docs.list().map((d) => d.id)).toEqual([UUID]);
    // a new upload keeps the pre-project documents under the fallback segment
    const added = docs.add("new.md", "# new");
    expect(docs.list().map((d) => d.id)).toEqual([UUID, added.id]);
  });

  it("answers 503 when no settings store is available", () => {
    const noStore = new DesignDocs({ dataDir });
    expect(noStore.list()).toEqual([]);
    expectError(() => noStore.add("A.md", "# A"), 503, "store_unavailable");
    expectError(() => noStore.remove(UUID), 503, "store_unavailable");
    expectError(() => noStore.toggle(UUID, true), 503, "store_unavailable");
  });

  it("limits are counted globally and the file of a removed doc is gone", () => {
    // Removing a doc frees a slot again (the cap counts metadata, not files).
    for (let i = 0; i < MAX_DESIGN_DOCS; i++) docs.add(`d${i}.md`, `# ${i}`);
    docs.remove(docs.list()[0].id);
    expect(docs.add("again.md", "# again").name).toBe("again.md");
    expect(docs.list()).toHaveLength(MAX_DESIGN_DOCS);
    expect(readdirSync(designDir())).toHaveLength(MAX_DESIGN_DOCS);
  });

  it("leaves an externally deleted file alone when the doc is removed", () => {
    const a = docs.add("A.md", "# A");
    rmSync(join(designDir(), `${a.id}.md`));
    const direct = new DesignDocs({ dataDir, store, log: (m) => logs.push(m) });
    expect(() => direct.remove(a.id)).not.toThrow();
    expect(direct.list()).toEqual([]);
    expect(logs.some((l) => l.includes(`[DesignDocs] removed ${a.id}`))).toBe(true);
    expect(logs.some((l) => l.includes(`unlink ${a.id} failed`))).toBe(true);
  });
});
