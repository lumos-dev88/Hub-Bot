/**
 * Session Store — SQLite persistence for DisplaySession & DisplayMessage
 *
 * Bun port of the original Node + sql.js implementation. The database is a
 * real SQLite file handled directly by `bun:sqlite` (no WASM, no manual
 * `db.export()` / write-file dance). Pass `:memory:` as the path for tests.
 *
 * Schema:
 *   sessions:        id, client_id, project_id, agent_key, title,
 *                    agent_session_id, created_at, updated_at
 *   messages:        id, session_id, role, type, content, timestamp, extra (JSON)
 *   images:          id, session_id, filename, data_url, created_at
 *   element_targets: id, project_id, name, description, page_pattern, page_url,
 *                    payload_json, created_at, updated_at
 *   settings:        key, value_json, updated_at
 *
 * The `project_id` column is kept for schema compatibility but every value is
 * fixed to `''` (the single global scope); it no longer takes part in any query
 * filter the caller can influence. Databases written by the retired per-project
 * version are collapsed into that global scope at startup.
 *
 * Images are stored as files inside an `images/` folder when an images
 * directory is configured; the DB keeps the filename reference and the full
 * data URL, so `getImages()` works even without a files directory.
 */

import { Database } from 'bun:sqlite';
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

import type { LogFn, StoredElementTarget, StoredMessage, StoredSession } from './types';

export type { LogFn, StoredElementTarget, StoredMessage, StoredSession } from './types';

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface SessionStoreOptions {
  /**
   * Path of the SQLite database file, or `':memory:'` for a throw-away
   * in-memory database (tests).
   */
  dbPath: string;
  /**
   * Folder where image files are written. Defaults to `<dirname(dbPath)>/images`
   * for file databases and to "no image files" for `':memory:'`.
   */
  imagesDir?: string;
  /** Enable WAL journal mode (default `true`; always off for `':memory:'`). */
  wal?: boolean;
  /** Optional logger. The store never calls `console.*` itself. */
  log?: LogFn;
}

/** Fields of the session that are stored in dedicated columns. */
const MESSAGE_CORE_FIELDS = ['id', 'role', 'type', 'content', 'timestamp'];

/** Keep only the latest N messages per session. */
const MESSAGE_LIMIT = 80;

/** Settings left behind by the removed bridge-owned AI runtime. */
const LEGACY_RUNTIME_PATHS = ['scream-home', 'session-memory.md'];

// ---------------------------------------------------------------------------
// SessionStore
// ---------------------------------------------------------------------------

export class SessionStore {
  private db: Database;
  private dbPath: string;
  private imagesDir: string;
  private useWal: boolean;
  private log: LogFn | null;

  static readonly DEFAULT_AGENT_KEY = 'claude';
  /** Default value of the `project_id` column ("no project"). */
  static readonly DEFAULT_PROJECT_ID = '';

  constructor(dbPath: string, options?: Omit<SessionStoreOptions, 'dbPath'>);
  constructor(options: SessionStoreOptions);
  constructor(arg: string | SessionStoreOptions, extra: Omit<SessionStoreOptions, 'dbPath'> = {}) {
    const options: SessionStoreOptions =
      typeof arg === 'string' ? { ...extra, dbPath: arg } : { ...extra, ...arg };
    const { dbPath, wal = true } = options;
    const isMemory = dbPath === ':memory:';

    this.dbPath = dbPath;
    this.log = options.log ?? null;
    this.imagesDir = options.imagesDir ?? (isMemory ? '' : join(dirname(dbPath), 'images'));

    if (!isMemory) {
      const dir = dirname(dbPath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    }
    if (this.imagesDir && !existsSync(this.imagesDir)) {
      mkdirSync(this.imagesDir, { recursive: true });
    }

    this.db = new Database(dbPath, { create: true });
    this.useWal = wal && !isMemory;
    if (this.useWal) {
      // WAL lets readers and the writer coexist; the checkpoint on close()
      // keeps the main DB file up to date.
      this.db.exec('PRAGMA journal_mode = WAL');
    }

    this.schema();
    try {
      this.migrateProjectDataToGlobal();
    } catch (err) {
      this.db.close();
      throw err;
    }
    this.purgeLegacyRuntimeData();
  }

  /**
   * Convenience factory: opens `<dataDir>/sessions.db` with images in
   * `<dataDir>/images` (created when missing).
   *
   * Kept async for source compatibility with the previous sql.js factory.
   */
  static async create(
    dataDir: string,
    options: Omit<SessionStoreOptions, 'dbPath' | 'imagesDir'> & { imagesDir?: string } = {},
  ): Promise<SessionStore> {
    if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
    return new SessionStore({
      ...options,
      dbPath: join(dataDir, 'sessions.db'),
      imagesDir: options.imagesDir ?? join(dataDir, 'images'),
    });
  }

  // ---------------------------------------------------------------------------
  // Schema
  // ---------------------------------------------------------------------------

  private schema(): void {
    this.displaySessionSchema();
    this.sharedSchema();
  }

  private displaySessionSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id               TEXT PRIMARY KEY,
        client_id        TEXT NOT NULL,
        project_id       TEXT NOT NULL DEFAULT '',
        agent_key        TEXT NOT NULL DEFAULT 'claude',
        title            TEXT NOT NULL DEFAULT '新会话',
        agent_session_id TEXT,
        created_at       INTEGER NOT NULL,
        updated_at       INTEGER NOT NULL
      )
    `);
    this.migrateSessionColumns();
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_sessions_client_agent
        ON sessions(client_id, project_id, agent_key, updated_at)
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id         TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        role       TEXT NOT NULL,
        type       TEXT NOT NULL,
        content    TEXT NOT NULL DEFAULT '',
        timestamp  INTEGER NOT NULL,
        extra      TEXT NOT NULL DEFAULT '{}'
      )
    `);
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, timestamp)
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS images (
        id         TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        filename   TEXT NOT NULL,
        data_url   TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_images_session ON images(session_id)
    `);
  }

  private sharedSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS element_targets (
        id           TEXT PRIMARY KEY,
        project_id   TEXT NOT NULL DEFAULT '',
        name         TEXT NOT NULL,
        description  TEXT NOT NULL DEFAULT '',
        page_pattern TEXT NOT NULL DEFAULT '',
        page_url     TEXT NOT NULL DEFAULT '',
        payload_json TEXT NOT NULL DEFAULT '{}',
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL
      )
    `);
    this.ensureElementTargetsColumns();
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_element_targets_page
        ON element_targets(project_id, page_pattern, updated_at)
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key        TEXT PRIMARY KEY,
        value_json TEXT NOT NULL DEFAULT '{}',
        updated_at INTEGER NOT NULL
      )
    `);
  }

  /**
   * In-place migrations for `sessions`:
   *   - `acp_session_id` → `agent_session_id` (rename keeps the stored value)
   *   - add `agent_key`
   *   - add `project_id`
   */
  private migrateSessionColumns(): void {
    let columns = this.columnNames('sessions');
    if (!columns.has('agent_session_id')) {
      if (columns.has('acp_session_id')) {
        this.db.exec('ALTER TABLE sessions RENAME COLUMN acp_session_id TO agent_session_id');
        this.log?.('[Store] Migrated sessions.acp_session_id → agent_session_id');
      } else {
        this.db.exec('ALTER TABLE sessions ADD COLUMN agent_session_id TEXT');
      }
    }
    columns = this.columnNames('sessions');
    if (!columns.has('agent_key')) {
      this.db.exec(`ALTER TABLE sessions ADD COLUMN agent_key TEXT NOT NULL DEFAULT 'claude'`);
    }
    columns = this.columnNames('sessions');
    if (!columns.has('project_id')) {
      this.db.exec(`ALTER TABLE sessions ADD COLUMN project_id TEXT NOT NULL DEFAULT ''`);
      this.log?.('[Store] Added sessions.project_id');
    }
  }

  /** In-place migrations for `element_targets` (payload → payload_json, …). */
  private ensureElementTargetsColumns(): void {
    let columns = this.columnNames('element_targets');
    if (!columns.has('payload_json')) {
      this.db.exec(`ALTER TABLE element_targets ADD COLUMN payload_json TEXT NOT NULL DEFAULT '{}'`);
      if (columns.has('payload')) {
        this.db.exec(`UPDATE element_targets SET payload_json = COALESCE(payload, '{}') WHERE payload_json = '{}'`);
      }
    }
    columns = this.columnNames('element_targets');
    if (!columns.has('description')) {
      this.db.exec(`ALTER TABLE element_targets ADD COLUMN description TEXT NOT NULL DEFAULT ''`);
    }
    columns = this.columnNames('element_targets');
    if (!columns.has('page_url')) {
      this.db.exec(`ALTER TABLE element_targets ADD COLUMN page_url TEXT NOT NULL DEFAULT ''`);
    }
    columns = this.columnNames('element_targets');
    if (!columns.has('project_id')) {
      this.db.exec(`ALTER TABLE element_targets ADD COLUMN project_id TEXT NOT NULL DEFAULT ''`);
      this.log?.('[Store] Added element_targets.project_id');
    }
  }

  private columnNames(table: 'sessions' | 'element_targets'): Set<string> {
    const rows = this.db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    return new Set(rows.map(row => row.name));
  }

  /**
   * Idempotently collapse the retired project dimension into the global scope.
   *
   * Contract:
   *  - the DB and the `design/` tree are backed up first; any backup failure aborts construction
   *    before a single byte of source data changes;
   *  - a corrupt `design_docs` setting is NEVER overwritten and NO design directory is deleted
   *    (only logged) — overwriting it with an empty list would lose the project metadata for good;
   *  - merged documents keep exactly one enabled state: the scope whose `enabledAt` (falling back
   *    to `updatedAt`) is newest stays enabled, every other copy is disabled. No document is lost;
   *  - ids colliding across ANY two scopes are resolved before a single file is copied, and each
   *    file is copied to its document's FINAL id, so no copy overwrites another document's content;
   *  - a source file is deleted only after its copy under `design/_/` is confirmed to exist;
   *    files that no metadata entry mentions are left untouched.
   */
  private migrateProjectDataToGlobal(): void {
    if (this.dbPath === ':memory:') {
      this.db.exec(`UPDATE sessions SET project_id = ''; UPDATE element_targets SET project_id = ''`);
      return;
    }
    const designRoot = join(dirname(this.dbPath), 'design');
    const settingsRow = this.db.query(`SELECT value_json FROM settings WHERE key = 'design_docs'`).get() as { value_json: string } | null;

    // A malformed setting is left completely alone: don't rewrite it, don't touch any directory.
    let design: Record<string, any[]> | null = null;
    try {
      const parsed = settingsRow ? JSON.parse(settingsRow.value_json) : {};
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) design = parsed as Record<string, any[]>;
    } catch (err) {
      this.log?.(
        `[Store] design_docs 设置不是合法 JSON，已跳过设计规范迁移（不修改设置、不删除任何目录）: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const projectRows = (this.db.query(`SELECT 1 AS found FROM sessions WHERE project_id <> '' UNION ALL SELECT 1 FROM element_targets WHERE project_id <> '' LIMIT 1`).get() as { found: number } | null) !== null;
    const projectDocs = !!design && Object.keys(design).some(key => key !== '_' && Array.isArray(design[key]) && design[key].length > 0);
    const projectDirs = existsSync(designRoot) && readdirSync(designRoot).some(name => name !== '_' && statSync(join(designRoot, name)).isDirectory());
    if (!projectRows && !projectDocs && !projectDirs) return;

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dbBackup = `${this.dbPath}.bak-${stamp}`;
    const quote = dbBackup.replaceAll("'", "''");
    // Backups happen before any mutation. Any failure aborts construction and leaves source data intact.
    this.db.exec(`VACUUM INTO '${quote}'`);
    if (existsSync(designRoot)) cpSync(designRoot, `${designRoot}.bak-${stamp}`, { recursive: true, errorOnExist: true });

    // Resolve ids first: the copy plan needs each document's FINAL id, and the setting must agree
    // with the file names on disk.
    const merged = design ? this.mergeDesignDocs(design) : null;

    const transaction = this.db.transaction(() => {
      this.db.exec(`UPDATE sessions SET project_id = ''; UPDATE element_targets SET project_id = ''`);
      // Only rewrite the setting when it parsed: a corrupt value keeps its bytes (and its dirs).
      if (settingsRow && merged) {
        this.db.run(`UPDATE settings SET value_json = ?, updated_at = ? WHERE key = 'design_docs'`, [JSON.stringify({ _: merged.map(entry => entry.doc) }), Date.now()]);
      }
    });
    transaction();

    if (merged) {
      // Copy every documented file into design/_/ under its final id, then delete the sources only
      // once all copies are verified. Undocumented ("orphan") files are never touched.
      const globalDir = join(designRoot, '_');
      mkdirSync(globalDir, { recursive: true, mode: 0o700 });
      const pending: Array<{ source: string; segment: string }> = [];
      const copied: string[] = [];
      for (const { doc, sourceSegment, sourceId } of merged) {
        // Documents listed under `_` already live in the destination folder under their own id.
        if (sourceSegment === '_') continue;
        const source = join(designRoot, sourceSegment, `${sourceId}.md`);
        if (!existsSync(source)) continue;
        const dest = join(globalDir, `${doc.id}.md`);
        try {
          copyFileSync(source, dest);
        } catch (err) {
          this.log?.(`[Store] 设计规范文件复制失败，保留源文件 ${source}: ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }
        pending.push({ source, segment: sourceSegment });
        if (existsSync(dest)) copied.push(source);
      }
      for (const source of copied) {
        try {
          rmSync(source, { force: true });
        } catch (err) {
          this.log?.(`[Store] 设计规范源文件删除失败（副本已存在，保留源文件） ${source}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      // Remove the now-empty source directories; one that still holds undocumented files stays.
      for (const segment of new Set(pending.map(entry => entry.segment))) {
        const sourceDir = join(designRoot, segment);
        try {
          if (existsSync(sourceDir) && readdirSync(sourceDir).length === 0) rmSync(sourceDir, { recursive: true, force: true });
        } catch { /* best-effort */ }
      }
    }

    this.log?.(`[Store] Migrated project-scoped DevTailor data to global scope; backup=${dbBackup}`);
  }

  /**
   * Merge every scope's metadata into one global list, returning each document together with the
   * scope and id its file still lives under (the copy plan). Ids colliding across ANY two scopes —
   * including two project scopes — keep the newer metadata on the original id and give the older
   * copy a fresh uuid, so every document ends up with its own id AND its own file.
   * Exactly one document stays enabled: the one whose `enabledAt` (fallback `updatedAt`) is newest.
   */
  private mergeDesignDocs(design: Record<string, any[]>): Array<{ doc: any; sourceSegment: string; sourceId: string }> {
    const entries: Array<{ doc: any; sourceSegment: string; sourceId: string }> = [];
    const byId = new Map<string, any>();
    const add = (raw: any, segment: string) => {
      if (!raw || typeof raw.id !== 'string') return;
      const doc = { ...raw };
      const sourceId = doc.id;
      const existing = byId.get(sourceId);
      if (existing) {
        // Same id in two scopes: the newer metadata keeps the id, the older copy gets a fresh uuid
        // so its file survives under a name of its own.
        if ((doc.updatedAt ?? 0) <= (existing.updatedAt ?? 0)) doc.id = randomUUID();
        else existing.id = randomUUID();
      }
      byId.set(doc.id, doc);
      entries.push({ doc, sourceSegment: segment, sourceId });
    };

    for (const raw of Array.isArray(design._) ? design._ : []) add(raw, '_');
    for (const [segment, docs] of Object.entries(design)) {
      if (segment === '_' || !Array.isArray(docs)) continue;
      for (const raw of docs) add(raw, segment);
    }

    const stampOf = (doc: any): number =>
      Number.isFinite(doc?.enabledAt) ? doc.enabledAt : (Number.isFinite(doc?.updatedAt) ? doc.updatedAt : 0);
    // Exactly one enabled document survives the merge: the newest `enabledAt` (fallback
    // `updatedAt`) wins; every other enabled copy is switched off without losing its file.
    let winner: any = null;
    for (const { doc } of entries) {
      if (doc.enabled !== true) continue;
      if (!winner || stampOf(doc) >= stampOf(winner)) winner = doc;
    }
    for (const { doc } of entries) {
      doc.enabled = doc === winner;
      if (doc.enabled) doc.enabledAt = stampOf(doc);
    }
    return entries;
  }

  /**
   * The bridge no longer owns an AI runtime. Drop leftovers from older versions:
   * the plaintext model_config setting (contains an API key), the Scream home
   * directory (credentials) and the runtime session memory file.
   */
  private purgeLegacyRuntimeData(): void {
    const removed = this.db.run(`DELETE FROM settings WHERE key = ?`, ['model_config']);
    if (removed.changes > 0) {
      this.log?.('[Store] Removed legacy model_config setting');
    }

    if (this.dbPath === ':memory:') return;
    const dataDir = dirname(this.dbPath);
    for (const name of LEGACY_RUNTIME_PATHS) {
      const target = join(dataDir, name);
      if (!existsSync(target)) continue;
      try {
        rmSync(target, { recursive: true, force: true });
        this.log?.(`[Store] Removed legacy runtime data: ${name}`);
      } catch (err: any) {
        this.log?.(`[Store] Failed to remove legacy runtime data ${name}: ${err?.message || err}`);
      }
    }
  }

  /**
   * Bring the write-ahead log back into the main database file.
   *
   * Kept for source compatibility with the sql.js implementation, which had to
   * export the whole database manually. With `bun:sqlite` every statement is
   * already durable, so this only runs a checkpoint (no-op for `:memory:`).
   */
  flush(): void {
    if (!this.useWal) return;
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch (err: any) {
      this.log?.(`[Store] wal_checkpoint failed: ${err?.message || err}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Session CRUD
  // ---------------------------------------------------------------------------

  createSession(session: StoredSession): void {
    this.db.run(
      `INSERT INTO sessions (id, client_id, project_id, agent_key, title, agent_session_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        session.id,
        session.clientId,
        SessionStore.DEFAULT_PROJECT_ID,
        session.agentKey || SessionStore.DEFAULT_AGENT_KEY,
        session.title,
        session.agentSessionId,
        session.createdAt,
        session.updatedAt,
      ],
    );
  }

  updateSession(session: StoredSession): void {
    this.db.run(
      `UPDATE sessions SET agent_key = ?, title = ?, agent_session_id = ?, updated_at = ?
       WHERE id = ? AND project_id = ?`,
      [
        session.agentKey || SessionStore.DEFAULT_AGENT_KEY,
        session.title,
        session.agentSessionId,
        session.updatedAt,
        session.id,
        SessionStore.DEFAULT_PROJECT_ID,
      ],
    );
  }

  deleteSession(sessionId: string): void {
    if (!this.sessionExists(sessionId)) return;

    // Delete image files first
    if (this.imagesDir) {
      for (const img of this.queryImages(sessionId)) {
        try {
          unlinkSync(join(this.imagesDir, img.filename));
        } catch {
          // Missing file is fine — the row still goes away.
        }
      }
    }
    this.db.run(`DELETE FROM messages WHERE session_id = ?`, [sessionId]);
    this.db.run(`DELETE FROM images WHERE session_id = ?`, [sessionId]);
    this.db.run(`DELETE FROM sessions WHERE id = ?`, [sessionId]);
  }

  // ---------------------------------------------------------------------------
  // Message operations
  // ---------------------------------------------------------------------------

  /** Insert a new message and update session timestamp. */
  addMessage(sessionId: string, msg: StoredMessage): void {
    if (!this.sessionExists(sessionId)) {
      this.log?.(`[Store] addMessage: session ${sessionId} does not exist; ignored`);
      return;
    }
    this.db.run(
      `INSERT INTO messages (id, session_id, role, type, content, timestamp, extra)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        msg.id,
        sessionId,
        msg.role,
        msg.type,
        msg.content,
        msg.timestamp,
        JSON.stringify(this.extraFields(msg)),
      ],
    );
    this.touchSession(sessionId, msg.timestamp);
  }

  /** Update an existing message (e.g. stream append, tool update). */
  updateMessage(sessionId: string, msg: StoredMessage): void {
    if (!this.sessionExists(sessionId)) {
      this.log?.(`[Store] updateMessage: session ${sessionId} does not exist; ignored`);
      return;
    }
    this.db.run(
      `UPDATE messages SET content = ?, extra = ?, timestamp = ? WHERE id = ? AND session_id = ?`,
      [msg.content, JSON.stringify(this.extraFields(msg)), msg.timestamp, msg.id, sessionId],
    );
    this.touchSession(sessionId, msg.timestamp);
  }

  /** Keep only the latest `MESSAGE_LIMIT` messages per session. */
  trimMessages(sessionId: string): void {
    if (!this.sessionExists(sessionId)) return;
    this.db.run(
      `DELETE FROM messages WHERE session_id = ?
         AND id NOT IN (
           SELECT id FROM messages WHERE session_id = ?
           ORDER BY timestamp DESC LIMIT ${MESSAGE_LIMIT}
         )`,
      [sessionId, sessionId],
    );
  }

  private extraFields(msg: StoredMessage): Record<string, unknown> {
    const extra: Record<string, unknown> = {};
    for (const key of Object.keys(msg)) {
      if (MESSAGE_CORE_FIELDS.includes(key)) continue;
      extra[key] = msg[key];
    }
    return extra;
  }

  private touchSession(sessionId: string, timestamp: number): void {
    this.db.run(`UPDATE sessions SET updated_at = ? WHERE id = ? AND project_id = ?`, [
      timestamp,
      sessionId,
      SessionStore.DEFAULT_PROJECT_ID,
    ]);
  }

  private sessionExists(sessionId: string): boolean {
    const row = this.db
      .query(`SELECT 1 AS ok FROM sessions WHERE id = ? AND project_id = ?`)
      .get(sessionId, SessionStore.DEFAULT_PROJECT_ID) as { ok: number } | null;
    return row !== null;
  }
  // ---------------------------------------------------------------------------
  // Image operations
  // ---------------------------------------------------------------------------

  /**
   * Store an image data URL (as a file when an images dir is configured) and
   * keep the reference in the DB. Images are reached through their session.
   */
  saveImage(sessionId: string, id: string, dataUrl: string): string {
    if (!this.sessionExists(sessionId)) {
      this.log?.(`[Store] saveImage: session ${sessionId} does not exist`);
    }

    const filename = `${id}.dat`;
    if (this.imagesDir) {
      writeFileSync(join(this.imagesDir, filename), dataUrl, 'utf8');
    }

    this.db.run(
      `INSERT OR REPLACE INTO images (id, session_id, filename, data_url, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [id, sessionId, filename, dataUrl, Date.now()],
    );
    return filename;
  }

  /** Get all image data URLs for a session. */
  getImages(sessionId: string): Array<{ id: string; dataUrl: string }> {
    return this.db
      .query(
        `SELECT i.id AS id, i.data_url AS dataUrl
           FROM images i
           JOIN sessions s ON s.id = i.session_id
          WHERE i.session_id = ? AND s.project_id = ?
          ORDER BY i.created_at ASC`,
      )
      .all(sessionId, SessionStore.DEFAULT_PROJECT_ID) as Array<{
      id: string;
      dataUrl: string;
    }>;
  }

  private queryImages(sessionId: string): Array<{ id: string; filename: string }> {
    return this.db
      .query(`SELECT id, filename FROM images WHERE session_id = ?`)
      .all(sessionId) as Array<{ id: string; filename: string }>;
  }

  // ---------------------------------------------------------------------------
  // Element target operations
  // ---------------------------------------------------------------------------

  saveElementTarget(target: StoredElementTarget): void {
    const pid = SessionStore.DEFAULT_PROJECT_ID;
    // `id` stays the primary key (same as the original schema), so a target id
    // from a retired project scope must still land in the global scope.
    this.db.run(
      `INSERT OR REPLACE INTO element_targets
         (id, project_id, name, description, page_pattern, page_url, payload_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        target.id,
        SessionStore.DEFAULT_PROJECT_ID,
        target.name,
        target.description || '',
        target.pagePattern || '',
        target.pageUrl || '',
        JSON.stringify(target.payload || {}),
        target.createdAt,
        target.updatedAt,
      ],
    );
  }

  deleteElementTarget(targetId: string): void {
    this.db.run(`DELETE FROM element_targets WHERE id = ? AND project_id = ?`, [
      targetId,
      SessionStore.DEFAULT_PROJECT_ID,
    ]);
  }

  listElementTargets(): StoredElementTarget[] {
    const rows = this.db
      .query(
        `SELECT id, name, description, page_pattern, page_url, payload_json, created_at, updated_at
           FROM element_targets
          WHERE project_id = ?
          ORDER BY updated_at DESC`,
      )
      .all(SessionStore.DEFAULT_PROJECT_ID) as Array<{
      id: string;
      name: string;
      description: string;
      page_pattern: string;
      page_url: string;
      payload_json: string;
      created_at: number;
      updated_at: number;
    }>;

    return rows.map(row => {
      let payload: Record<string, unknown> = {};
      try {
        payload = JSON.parse(row.payload_json || '{}');
      } catch {
        payload = {};
      }
      return {
        id: row.id,
        name: row.name,
        description: row.description,
        pagePattern: row.page_pattern,
        pageUrl: row.page_url,
        projectId: SessionStore.DEFAULT_PROJECT_ID,
        payload,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Settings operations (global, not project-scoped)
  // ---------------------------------------------------------------------------

  getSetting<T = unknown>(key: string): T | null {
    const row = this.db.query(`SELECT value_json FROM settings WHERE key = ?`).get(key) as
      | { value_json: string }
      | null;
    if (!row || typeof row.value_json !== 'string') return null;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return null;
    }
  }

  setSetting(key: string, value: unknown): void {
    this.db.run(
      `INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      [key, JSON.stringify(value), Date.now()],
    );
  }

  // ---------------------------------------------------------------------------
  // Query operations
  // ---------------------------------------------------------------------------

  /** List all sessions for a client (without messages). */
  listSessions(
    clientId: string,
    agentKey: string = SessionStore.DEFAULT_AGENT_KEY,
  ): StoredSession[] {
    const rows = this.db
      .query(
        `SELECT id, client_id, project_id, agent_key, title, agent_session_id, created_at, updated_at
           FROM sessions
          WHERE client_id = ? AND agent_key = ? AND project_id = ?
          ORDER BY updated_at DESC`,
      )
      .all(clientId, agentKey, SessionStore.DEFAULT_PROJECT_ID) as SessionRow[];
    return rows.map(row => this.rowToSession(row));
  }

  /** List all sessions across all clients (without messages). */
  listAllSessions(
    agentKey: string = SessionStore.DEFAULT_AGENT_KEY,
  ): StoredSession[] {
    const rows = this.db
      .query(
        `SELECT id, client_id, project_id, agent_key, title, agent_session_id, created_at, updated_at
           FROM sessions
          WHERE agent_key = ? AND project_id = ?
          ORDER BY updated_at DESC`,
      )
      .all(agentKey, SessionStore.DEFAULT_PROJECT_ID) as SessionRow[];
    return rows.map(row => this.rowToSession(row));
  }

  /** Get a single session with all messages. */
  getSession(sessionId: string): StoredSession | null {
    const row = this.db
      .query(
        `SELECT id, client_id, project_id, agent_key, title, agent_session_id, created_at, updated_at
           FROM sessions WHERE id = ? AND project_id = ?`,
      )
      .get(sessionId, SessionStore.DEFAULT_PROJECT_ID) as SessionRow | null;
    if (!row) return null;

    const session = this.rowToSession(row);

    const msgRows = this.db
      .query(
        `SELECT id, role, type, content, timestamp, extra
           FROM messages WHERE session_id = ? ORDER BY timestamp ASC`,
      )
      .all(sessionId) as Array<{
      id: string;
      role: string;
      type: string;
      content: string;
      timestamp: number;
      extra: string;
    }>;

    session.messages = msgRows.map(m => {
      const msg: StoredMessage = {
        id: m.id,
        role: m.role,
        type: m.type,
        content: m.content,
        timestamp: m.timestamp,
      };
      try {
        Object.assign(msg, JSON.parse(m.extra || '{}'));
      } catch {
        // Corrupted extra payload — keep the core fields.
      }
      return msg;
    });

    return session;
  }

  /** Load all sessions for a client, messages included (used at startup). */
  loadAllSessions(
    clientId: string,
    agentKey: string = SessionStore.DEFAULT_AGENT_KEY,
  ): StoredSession[] {
    const sessions = this.listSessions(clientId, agentKey);
    for (const session of sessions) {
      const full = this.getSession(session.id);
      if (full) session.messages = full.messages;
    }
    return sessions;
  }

  private rowToSession(row: SessionRow): StoredSession {
    return {
      id: row.id,
      clientId: row.client_id,
      projectId: row.project_id,
      agentKey: row.agent_key,
      title: row.title,
      agentSessionId: row.agent_session_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      messages: [],
    };
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  close(): void {
    this.flush();
    this.db.close();
  }
}

interface SessionRow {
  id: string;
  client_id: string;
  project_id: string;
  agent_key: string;
  title: string;
  agent_session_id: string | null;
  created_at: number;
  updated_at: number;
}
