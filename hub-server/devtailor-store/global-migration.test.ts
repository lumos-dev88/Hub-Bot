import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionStore } from "./session-store.js";

const GLOBAL_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_ID = "33333333-3333-4333-8333-333333333333";

interface Doc {
  id: string;
  name: string;
  enabled: boolean;
  size: number;
  updatedAt: number;
  enabledAt?: number;
}

/** Build a legacy DB with the given `design_docs` setting value and design folders/files. */
function seedWith(
  root: string,
  docs: Record<string, Doc[]>,
  files: Array<{ segment: string; id: string; content?: string }>,
): string {
  const dbPath = join(root, "sessions.db");
  const store = new SessionStore(dbPath, { wal: false });
  store.createSession({ id: "session-a", clientId: "project", title: "A", agentSessionId: null, messages: [], createdAt: 1, updatedAt: 2 });
  store.close();
  const db = new Database(dbPath);
  db.run("UPDATE sessions SET project_id = 'legacy-project'");
  db.run("INSERT INTO settings(key,value_json,updated_at) VALUES('design_docs', ?, 20)", [JSON.stringify(docs)]);
  db.close();
  for (const file of files) {
    const dir = join(root, "design", file.segment);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${file.id}.md`), file.content ?? file.id);
  }
  return dbPath;
}

function seed(root: string, conflict = false): string {
  const dbPath = join(root, "sessions.db");
  const store = new SessionStore(dbPath, { wal: false });
  store.createSession({ id: "session-a", clientId: "project", title: "A", agentSessionId: null, messages: [], createdAt: 1, updatedAt: 2 });
  store.close();
  const db = new Database(dbPath);
  db.run("UPDATE sessions SET project_id = 'legacy-project'");
  const globalDoc = { id: GLOBAL_ID, name: "global", enabled: false, size: 6, updatedAt: 10 };
  const projectDoc = { id: conflict ? GLOBAL_ID : PROJECT_ID, name: "project", enabled: true, size: 7, updatedAt: 20, enabledAt: 20 };
  db.run("INSERT INTO settings(key,value_json,updated_at) VALUES('design_docs', ?, 20)", [JSON.stringify({ _: [globalDoc], legacy: [projectDoc] })]);
  db.close();
  mkdirSync(join(root, "design", "_"), { recursive: true });
  mkdirSync(join(root, "design", "legacy"), { recursive: true });
  writeFileSync(join(root, "design", "_", `${GLOBAL_ID}.md`), "global");
  writeFileSync(join(root, "design", "legacy", `${projectDoc.id}.md`), "project");
  return dbPath;
}

function backups(root: string): string[] {
  return readdirSync(root).filter(name => name.startsWith("sessions.db.bak-"));
}

describe("project data to global migration", () => {
  it("backs up, merges rows and design docs, and is idempotent", () => {
    const root = mkdtempSync(join(tmpdir(), "devtailor-global-migration-"));
    try {
      const dbPath = seed(root);
      const first = new SessionStore(dbPath, { wal: false });
      expect(first.getSession("session-a", "")?.projectId).toBe("");
      const docs = first.getSetting<Record<string, Array<{ id: string; enabled: boolean }>>>("design_docs")!;
      expect(Object.keys(docs)).toEqual(["_"]);
      expect(docs._.map(d => d.id).sort()).toEqual([GLOBAL_ID, PROJECT_ID].sort());
      expect(docs._.find(d => d.id === PROJECT_ID)?.enabled).toBe(true);
      first.close();
      expect(backups(root)).toHaveLength(1);
      expect(readdirSync(root).some(name => name.startsWith("design.bak-"))).toBe(true);

      const second = new SessionStore(dbPath, { wal: false });
      second.close();
      expect(backups(root)).toHaveLength(1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("aborts without changing source rows when the database backup cannot be created", () => {
    const root = mkdtempSync(join(tmpdir(), "devtailor-global-backup-failure-"));
    const dbPath = seed(root);
    try {
      chmodSync(root, 0o500);
      expect(() => new SessionStore(dbPath, { wal: false })).toThrow();
      chmodSync(root, 0o700);
      const db = new Database(dbPath);
      expect((db.query("SELECT project_id FROM sessions WHERE id = 'session-a'").get() as any).project_id).toBe("legacy-project");
      db.close();
    } finally {
      chmodSync(root, 0o700);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves both documents when ids conflict, keeping the newer metadata on the original id", () => {
    const root = mkdtempSync(join(tmpdir(), "devtailor-global-conflict-"));
    try {
      const dbPath = seed(root, true);
      const store = new SessionStore(dbPath, { wal: false });
      const docs = store.getSetting<Record<string, Array<{ id: string; name: string }>>>("design_docs")!._;
      expect(docs).toHaveLength(2);
      expect(new Set(docs.map(d => d.id)).size).toBe(2);
      expect(docs.find(d => d.id === GLOBAL_ID)?.name).toBe("project");
      store.close();
      expect(backups(root)).toHaveLength(1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("leaves a corrupt design_docs setting untouched and deletes no design directory", () => {
    const root = mkdtempSync(join(tmpdir(), "devtailor-corrupt-design-"));
    const brokenJson = "{not json";
    try {
      const dbPath = join(root, "sessions.db");
      const store = new SessionStore(dbPath, { wal: false });
      store.createSession({ id: "session-a", clientId: "project", title: "A", agentSessionId: null, messages: [], createdAt: 1, updatedAt: 2 });
      store.close();
      const db = new Database(dbPath);
      db.run("UPDATE sessions SET project_id = 'legacy-project'");
      db.run("INSERT INTO settings(key,value_json,updated_at) VALUES('design_docs', ?, 20)", [brokenJson]);
      db.close();
      mkdirSync(join(root, "design", "legacy"), { recursive: true });
      writeFileSync(join(root, "design", "legacy", `${PROJECT_ID}.md`), "project");

      const logs: string[] = [];
      const reopened = new SessionStore(dbPath, { wal: false, log: (m) => logs.push(m) });
      try {
        // The setting keeps its exact bytes; the session row was still collapsed.
        expect(reopened.getSetting<string>("design_docs")).toBe(null);
        const db = new Database(dbPath);
        expect((db.query("SELECT value_json FROM settings WHERE key='design_docs'").get() as any).value_json).toBe(brokenJson);
        expect((db.query("SELECT project_id FROM sessions WHERE id='session-a'").get() as any).project_id).toBe("");
        db.close();
        expect(existsSync(join(root, "design", "legacy", `${PROJECT_ID}.md`))).toBe(true);
        expect(logs.some((l) => l.includes("design_docs") && l.includes("JSON"))).toBe(true);
      } finally {
        reopened.close();
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps exactly one enabled doc: newest enabledAt wins, other scopes disabled, nothing lost", () => {
    const root = mkdtempSync(join(tmpdir(), "devtailor-enabled-merge-"));
    try {
      const older = { id: GLOBAL_ID, name: "older", enabled: true, size: 6, updatedAt: 10, enabledAt: 10 };
      const newer = { id: PROJECT_ID, name: "newer", enabled: true, size: 7, updatedAt: 20, enabledAt: 25 };
      const third = { id: OTHER_ID, name: "third", enabled: true, size: 8, updatedAt: 30, enabledAt: 5 };
      const dbPath = seedWith(root, { _: [older], legacy: [newer], other: [third] }, [
        { segment: "_", id: GLOBAL_ID },
        { segment: "legacy", id: PROJECT_ID },
        { segment: "other", id: OTHER_ID },
      ]);
      const store = new SessionStore(dbPath, { wal: false });
      const docs = store.getSetting<Record<string, Doc[]>>("design_docs")!._;
      expect(docs).toHaveLength(3);
      const enabled = docs.filter((d) => d.enabled);
      expect(enabled).toHaveLength(1);
      expect(enabled[0].id).toBe(PROJECT_ID);
      expect(docs.find((d) => d.id === GLOBAL_ID)!.enabled).toBe(false);
      expect(docs.find((d) => d.id === OTHER_ID)!.enabled).toBe(false);
      store.close();
      // Every file survived under design/_/.
      const globalDir = join(root, "design", "_");
      expect(readdirSync(globalDir).sort()).toEqual([`${GLOBAL_ID}.md`, `${OTHER_ID}.md`, `${PROJECT_ID}.md`].sort());
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps both file contents when a project doc id clashes with a global one", () => {
    const root = mkdtempSync(join(tmpdir(), "devtailor-clash-content-"));
    try {
      const dbPath = seedWith(root, {
        _: [{ id: GLOBAL_ID, name: "global", enabled: false, size: 6, updatedAt: 300 }],
        legacy: [{ id: GLOBAL_ID, name: "project", enabled: true, size: 7, updatedAt: 100, enabledAt: 100 }],
      }, [
        { segment: "_", id: GLOBAL_ID, content: "GLOBAL-CONTENT" },
        { segment: "legacy", id: GLOBAL_ID, content: "PROJECT-CONTENT" },
      ]);
      const store = new SessionStore(dbPath, { wal: false });
      const docs = store.getSetting<Record<string, Doc[]>>("design_docs")!._;
      store.close();
      const globalDir = join(root, "design", "_");
      // Every merged document owns a file, and neither copy overwrote the other.
      const contents = docs.map((doc) => readFileSync(join(globalDir, `${doc.id}.md`), "utf8"));
      expect(contents.sort()).toEqual(["GLOBAL-CONTENT", "PROJECT-CONTENT"]);
      expect(docs.find((d) => d.name === "global")!.id).toBe(GLOBAL_ID);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps both documents when two project scopes share an id", () => {
    const root = mkdtempSync(join(tmpdir(), "devtailor-cross-project-clash-"));
    try {
      const dbPath = seedWith(root, {
        one: [{ id: PROJECT_ID, name: "one", enabled: false, size: 6, updatedAt: 100 }],
        two: [{ id: PROJECT_ID, name: "two", enabled: true, size: 7, updatedAt: 200, enabledAt: 200 }],
      }, [
        { segment: "one", id: PROJECT_ID, content: "ONE-CONTENT" },
        { segment: "two", id: PROJECT_ID, content: "TWO-CONTENT" },
      ]);
      const store = new SessionStore(dbPath, { wal: false });
      const docs = store.getSetting<Record<string, Doc[]>>("design_docs")!._;
      store.close();
      expect(docs).toHaveLength(2);
      expect(new Set(docs.map((d) => d.id)).size).toBe(2);
      const globalDir = join(root, "design", "_");
      const contents = docs.map((doc) => readFileSync(join(globalDir, `${doc.id}.md`), "utf8"));
      expect(contents.sort()).toEqual(["ONE-CONTENT", "TWO-CONTENT"]);
      expect(docs.find((d) => d.name === "two")!.id).toBe(PROJECT_ID);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("deletes a source file only after its copy exists; orphan files are kept", () => {
    const root = mkdtempSync(join(tmpdir(), "devtailor-orphan-file-"));
    try {
      const doc = { id: PROJECT_ID, name: "project", enabled: true, size: 7, updatedAt: 20, enabledAt: 20 };
      const dbPath = seedWith(root, { legacy: [doc] }, [
        { segment: "legacy", id: PROJECT_ID },
        { segment: "legacy", id: OTHER_ID }, // documented nowhere -> must survive
      ]);
      const store = new SessionStore(dbPath, { wal: false });
      store.close();
      const legacyDir = join(root, "design", "legacy");
      expect(existsSync(join(root, "design", "_", `${PROJECT_ID}.md`))).toBe(true);
      expect(existsSync(join(legacyDir, `${PROJECT_ID}.md`))).toBe(false, "copied file is removed");
      expect(existsSync(join(legacyDir, `${OTHER_ID}.md`))).toBe(true, "undocumented file stays");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
