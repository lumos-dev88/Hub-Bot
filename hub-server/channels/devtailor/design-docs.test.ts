/**
 * Design-doc storage — bun:test coverage for `DesignDocs`.
 *
 * These are the Bridge `src/design-docs.test.ts` cases, rewritten around the
 * Hub's project dimension. The store is the real `SessionStore` (SQLite, temp
 * DB file) so the same settings table production uses is exercised; files go
 * to a temp data dir instead of `<project>/.devtailor/design`.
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
function designDir(projectId = ""): string {
  return join(realpathSync(dataDir), "design", designProjectSegment(projectId));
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
  it("adds, lists, toggles and deletes docs; files live under design/<project>/<uuid>.md", () => {
    expect(docs.list("p1")).toEqual([]);

    // The client name is a label only: traversal-looking names never reach a path.
    const a = docs.add("p1", "../../evil.md", "# A\n主色 #123456");
    expect(a.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(a.enabled).toBe(true);
    expect(a.size).toBe(Buffer.byteLength("# A\n主色 #123456"));
    expect(a.name).toBe("../../evil.md"); // kept verbatim for display, truncated to 120 chars

    const dir = designDir("p1");
    expect(readdirSync(dir)).toEqual([`${a.id}.md`]);
    expect(readFileSync(join(dir, `${a.id}.md`), "utf8")).toBe("# A\n主色 #123456");
    // nothing was written next to (or above) the design dir
    expect(readdirSync(join(realpathSync(dataDir), "design"))).toEqual(["p1"]);
    expect(existsSync(join(realpathSync(dataDir), "evil.md"))).toBe(false);
    expect(existsSync(join(realpathSync(dataDir), "..", "evil.md"))).toBe(false);

    const b = docs.add("p1", "B", "# B");
    expect(docs.list("p1").map((d) => d.id)).toEqual([a.id, b.id]);
    expect(docs.enabledPaths("p1")).toEqual([join(dir, `${a.id}.md`), join(dir, `${b.id}.md`)]);

    // Disabling takes the doc out of the enabled set but keeps the file.
    const off = docs.toggle("p1", a.id, false);
    expect(off.enabled).toBe(false);
    expect(docs.enabledPaths("p1")).toEqual([join(dir, `${b.id}.md`)]);

    docs.remove("p1", a.id);
    expect(existsSync(join(dir, `${a.id}.md`))).toBe(false);
    expect(docs.list("p1").map((d) => d.id)).toEqual([b.id]);
    expectError(() => docs.remove("p1", a.id), 404, "design_doc_not_found");
    expectError(() => docs.toggle("p1", a.id, true), 404, "design_doc_not_found");

    // Logging is injected, never console.
    expect(logs.some((l) => l.includes("[DesignDocs] saved"))).toBe(true);
  });

  it("rejects traversal ids, bad names and invalid content", () => {
    for (const id of ["../../etc/passwd", "..", "abc", "", 5, null, undefined, `${UUID}x`, "ABCDEF12-2222-4333-8444-555555555555"]) {
      expectError(() => docs.remove("p1", id), 400, "invalid_design_doc_id");
      expectError(() => docs.toggle("p1", id, true), 400, "invalid_design_doc_id");
    }
    // a well-formed but unknown id is a 404, not a path error
    expectError(() => docs.remove("p1", UUID), 404, "design_doc_not_found");

    expectError(() => docs.add("p1", "x", ""), 400, "invalid_design_doc");
    expectError(() => docs.add("p1", "x", "   \n\t "), 400, "invalid_design_doc");
    expectError(() => docs.add("p1", "x", 42), 400, "invalid_design_doc");
    expectError(() => docs.add("p1", "", "x"), 400, "invalid_design_doc");
    expectError(() => docs.add("p1", "   ", "x"), 400, "invalid_design_doc");
    expectError(() => docs.add("p1", undefined, "x"), 400, "invalid_design_doc");
    expectError(() => docs.add("p1", "x", "a\0b"), 400, "invalid_design_doc");
    expectError(() => docs.add("p1", "x", "bad\uFFFD"), 400, "invalid_design_doc");

    // size limit is measured in UTF-8 bytes, not characters
    let tooLarge: DesignDocsError | null = null;
    try {
      docs.add("p1", "x", "a".repeat(MAX_DESIGN_DOC_BYTES + 1));
    } catch (err) {
      tooLarge = err as DesignDocsError;
    }
    expect(tooLarge?.status).toBe(413);
    expect(tooLarge?.code).toBe("design_doc_too_large");
    expect(tooLarge?.message).toBe("Design doc exceeds 256KB");
    // exactly at the limit is accepted
    expect(docs.add("p1", "big.md", "a".repeat(MAX_DESIGN_DOC_BYTES)).size).toBe(MAX_DESIGN_DOC_BYTES);

    expectError(() => docs.toggle("p1", docs.list("p1")[0].id, "yes"), 400, "invalid_design_doc");
    expectError(() => docs.toggle("p1", docs.list("p1")[0].id, undefined), 400, "invalid_design_doc");
  });

  it("accepts .md / .markdown / .txt names, cleans control chars and caps the label", () => {
    // The three supported extensions all work, and the stored file is always `<uuid>.md`.
    for (const ext of DESIGN_DOC_EXTENSIONS) {
      const doc = docs.add("p1", `spec${ext}`, `# ${ext}`);
      expect(doc.name).toBe(`spec${ext}`);
      expect(readdirSync(designDir("p1"))).toContain(`${doc.id}.md`);
    }
    expect(docs.add("p1", "E", "# no extension").name).toBe("E");
    expect(docs.add("p1", "v1.2", "# digits are not an extension").name).toBe("v1.2");
    // Like the Bridge, the label is not restricted: it is never used as a path
    // (so "../x", "shot.png" or "a/b.md" stay display strings only).
    expect(docs.add("p1", "shot.png", "x").name).toBe("shot.png");
    expect(docs.add("p1", "a/b.md", "x").name).toBe("a/b.md");
    expect(readdirSync(designDir("p1"))).toHaveLength(DESIGN_DOC_EXTENSIONS.length + 4);

    // control characters become spaces (Bridge behaviour), the label is capped
    expect(docs.add("p1", "  a\u0001b.md  ", "x").name).toBe("a b.md");
    const long = `${"n".repeat(400)}.md`;
    expect(docs.add("p1", long, "x").name).toBe(long.slice(0, MAX_DESIGN_DOC_NAME_LENGTH));
  });

  it("caps the number of docs per project", () => {
    for (let i = 0; i < MAX_DESIGN_DOCS; i++) {
      expect(docs.add("p1", `d${i}.md`, `# ${i}`).enabled).toBe(true);
    }
    let over: DesignDocsError | null = null;
    try {
      docs.add("p1", "extra.md", "# x");
    } catch (err) {
      over = err as DesignDocsError;
    }
    expect(over?.status).toBe(409);
    expect(over?.code).toBe("design_doc_limit");
    // the cap is per project: another project still accepts docs
    expect(docs.add("p2", "extra.md", "# x").name).toBe("extra.md");
  });

  it("exposes enabled paths in enable order and drops them when disabled", async () => {
    const a = docs.add("p1", "A.md", "# A");
    const b = docs.add("p1", "B.md", "# B");
    const dir = designDir("p1");
    expect(docs.getEnabledDesignDocPaths("p1")).toEqual([join(dir, `${a.id}.md`), join(dir, `${b.id}.md`)]);

    // Re-enabling A moves it behind B (enable order, later wins).
    docs.toggle("p1", a.id, false);
    await sleep(5);
    docs.toggle("p1", a.id, true);
    expect(docs.getEnabledDesignDocPaths("p1")).toEqual([join(dir, `${b.id}.md`), join(dir, `${a.id}.md`)]);

    // Disabled docs never reach the agent.
    docs.toggle("p1", a.id, false);
    docs.toggle("p1", b.id, false);
    expect(docs.getEnabledDesignDocPaths("p1")).toEqual([]);
    expect(docs.list("p1")).toHaveLength(2); // metadata is still listed

    // A doc whose file vanished from disk is not handed over either.
    docs.toggle("p1", b.id, true);
    rmSync(join(dir, `${b.id}.md`));
    expect(docs.getEnabledDesignDocPaths("p1")).toEqual([]);
  });

  it("isolates projects: separate metadata, folders and ids", () => {
    const a = docs.add("proj-a", "A.md", "# A");
    const b = docs.add("proj-b", "B.md", "# B");
    const c = docs.add("", "C.md", "# C");

    expect(docs.list("proj-a").map((d) => d.id)).toEqual([a.id]);
    expect(docs.list("proj-b").map((d) => d.id)).toEqual([b.id]);
    expect(docs.list("").map((d) => d.id)).toEqual([c.id]);
    expect(designProjectSegment("")).toBe("_");
    expect(existsSync(join(designDir(""), `${c.id}.md`))).toBe(true);

    // One project cannot see, toggle or delete another project's document.
    expectError(() => docs.toggle("proj-b", a.id, false), 404, "design_doc_not_found");
    expectError(() => docs.remove("proj-b", a.id), 404, "design_doc_not_found");
    expect(existsSync(join(designDir("proj-a"), `${a.id}.md`))).toBe(true);
    expect(docs.list("proj-a")).toHaveLength(1);

    // Metadata is grouped by project segment under one settings key.
    expect(Object.keys(store.getSetting<Record<string, unknown>>(DESIGN_DOCS_SETTING_KEY)!).sort()).toEqual(
      ["_", "proj-a", "proj-b"].sort(),
    );
  });

  it("turns a hostile project id into a safe folder inside the design root", () => {
    const hostile = ["../../escape", "a/b", "..", ".", "p\nq", "проект", "x".repeat(200)];
    const segments = new Set<string>();
    for (const id of hostile) {
      const segment = designProjectSegment(id);
      segments.add(segment);
      expect(segment).not.toContain("/");
      expect(segment).not.toContain("..");
      expect(segment.length).toBeLessThanOrEqual(64);
      const doc = docs.add(id, "A.md", `# ${id}`);
      const file = join(designDir(id), `${doc.id}.md`);
      expect(file.startsWith(join(realpathSync(dataDir), "design"))).toBe(true);
      expect(readFileSync(file, "utf8")).toBe(`# ${id}`);
      // deleting stays inside its own project as well
      expectError(() => docs.remove("proj-other", doc.id), 404, "design_doc_not_found");
      docs.remove(id, doc.id);
      expect(existsSync(file)).toBe(false);
    }
    // distinct ids never share a folder, and folders are all direct children of design/
    expect(segments.size).toBe(hostile.length);
    for (const entry of readdirSync(join(realpathSync(dataDir), "design"))) {
      expect(entry).not.toContain("/");
    }
  });

  it("keeps metadata in the settings table across instances", () => {
    const a = docs.add("p1", "A.md", "# A");
    const reopened = new DesignDocs({ dataDir, store, log: () => {} });
    expect(reopened.list("p1").map((d) => d.id)).toEqual([a.id]);

    // Same DB file, brand-new store: metadata (not the file) is the source of truth.
    const dbPath = join(dataDir, "sessions.db");
    store.close();
    store = new SessionStore(dbPath, { wal: false });
    const afterRestart = new DesignDocs({ dataDir, store, log: () => {} });
    expect(afterRestart.list("p1")).toEqual([a]);
    expect(afterRestart.getEnabledDesignDocPaths("p1")).toEqual([join(designDir("p1"), `${a.id}.md`)]);
  });

  it("ignores garbage in the settings key and accepts the Bridge's bare array", () => {
    store.setSetting(DESIGN_DOCS_SETTING_KEY, { p1: [{ id: "not-a-uuid" }, null, 5], p2: "nope" });
    expect(docs.list("p1")).toEqual([]);
    expect(docs.list("p2")).toEqual([]);

    const legacy: DesignDocMeta = { id: UUID, name: "old.md", enabled: true, size: 1, updatedAt: 1, enabledAt: 1 };
    store.setSetting(DESIGN_DOCS_SETTING_KEY, [legacy]);
    expect(docs.list("").map((d) => d.id)).toEqual([UUID]);
    // a new upload keeps the pre-project documents under the fallback segment
    const added = docs.add("", "new.md", "# new");
    expect(docs.list("").map((d) => d.id)).toEqual([UUID, added.id]);
  });

  it("answers 503 when no settings store is available", () => {
    const noStore = new DesignDocs({ dataDir });
    expect(noStore.list("p1")).toEqual([]);
    expectError(() => noStore.add("p1", "A.md", "# A"), 503, "store_unavailable");
    expectError(() => noStore.remove("p1", UUID), 503, "store_unavailable");
    expectError(() => noStore.toggle("p1", UUID, true), 503, "store_unavailable");
  });

  it("limits are counted per project and the file of a removed doc is gone", () => {
    // Removing a doc frees a slot again (the cap counts metadata, not files).
    for (let i = 0; i < MAX_DESIGN_DOCS; i++) docs.add("p1", `d${i}.md`, `# ${i}`);
    docs.remove("p1", docs.list("p1")[0].id);
    expect(docs.add("p1", "again.md", "# again").name).toBe("again.md");
    expect(docs.list("p1")).toHaveLength(MAX_DESIGN_DOCS);
    expect(readdirSync(designDir("p1"))).toHaveLength(MAX_DESIGN_DOCS);
  });

  it("leaves an externally deleted file alone when the doc is removed", () => {
    const a = docs.add("p1", "A.md", "# A");
    rmSync(join(designDir("p1"), `${a.id}.md`));
    const direct = new DesignDocs({ dataDir, store, log: (m) => logs.push(m) });
    expect(() => direct.remove("p1", a.id)).not.toThrow();
    expect(direct.list("p1")).toEqual([]);
    expect(logs.some((l) => l.includes(`[DesignDocs] removed ${a.id}`))).toBe(true);
    expect(logs.some((l) => l.includes(`unlink ${a.id} failed`))).toBe(true);
  });
});
