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
 * `project_id` scopes display sessions and element targets. It defaults to `''`
 * (the "default"/unscoped project) so callers written against the previous
 * single-project schema keep working unchanged, and old databases are migrated
 * in place at startup (`ALTER TABLE ... ADD COLUMN project_id`).
 *
 * Images are stored as files inside an `images/` folder when an images
 * directory is configured; the DB keeps the filename reference and the full
 * data URL, so `getImages()` works even without a files directory.
 */

import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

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

  createSession(session: StoredSession, projectId: string = session.projectId ?? ''): void {
    this.db.run(
      `INSERT INTO sessions (id, client_id, project_id, agent_key, title, agent_session_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        session.id,
        session.clientId,
        projectId || SessionStore.DEFAULT_PROJECT_ID,
        session.agentKey || SessionStore.DEFAULT_AGENT_KEY,
        session.title,
        session.agentSessionId,
        session.createdAt,
        session.updatedAt,
      ],
    );
  }

  updateSession(session: StoredSession, projectId: string = session.projectId ?? ''): void {
    this.db.run(
      `UPDATE sessions SET agent_key = ?, title = ?, agent_session_id = ?, updated_at = ?
       WHERE id = ? AND project_id = ?`,
      [
        session.agentKey || SessionStore.DEFAULT_AGENT_KEY,
        session.title,
        session.agentSessionId,
        session.updatedAt,
        session.id,
        projectId || SessionStore.DEFAULT_PROJECT_ID,
      ],
    );
  }

  deleteSession(sessionId: string, projectId: string = ''): void {
    const pid = projectId || SessionStore.DEFAULT_PROJECT_ID;
    if (!this.sessionBelongsToProject(sessionId, pid)) return;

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
    this.db.run(`DELETE FROM sessions WHERE id = ? AND project_id = ?`, [sessionId, pid]);
  }

  // ---------------------------------------------------------------------------
  // Message operations
  // ---------------------------------------------------------------------------

  /** Insert a new message and update session timestamp. */
  addMessage(sessionId: string, msg: StoredMessage, projectId: string = ''): void {
    const pid = projectId || SessionStore.DEFAULT_PROJECT_ID;
    if (!this.sessionBelongsToProject(sessionId, pid)) {
      // Session lives in another project (or does not exist): never leak a
      // message across projects.
      this.log?.(`[Store] addMessage: session ${sessionId} not in project "${pid}"`);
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
    this.touchSession(sessionId, msg.timestamp, projectId);
  }

  /** Update an existing message (e.g. stream append, tool update). */
  updateMessage(sessionId: string, msg: StoredMessage, projectId: string = ''): void {
    const pid = projectId || SessionStore.DEFAULT_PROJECT_ID;
    if (!this.sessionBelongsToProject(sessionId, pid)) {
      this.log?.(`[Store] updateMessage: session ${sessionId} not in project "${pid}"`);
      return;
    }
    this.db.run(
      `UPDATE messages SET content = ?, extra = ?, timestamp = ? WHERE id = ? AND session_id = ?`,
      [msg.content, JSON.stringify(this.extraFields(msg)), msg.timestamp, msg.id, sessionId],
    );
    this.touchSession(sessionId, msg.timestamp, projectId);
  }

  /** Keep only the latest `MESSAGE_LIMIT` messages per session. */
  trimMessages(sessionId: string, projectId: string = ''): void {
    const pid = projectId || SessionStore.DEFAULT_PROJECT_ID;
    if (!this.sessionBelongsToProject(sessionId, pid)) return;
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

  private touchSession(sessionId: string, timestamp: number, projectId: string): void {
    this.db.run(`UPDATE sessions SET updated_at = ? WHERE id = ? AND project_id = ?`, [
      timestamp,
      sessionId,
      projectId || SessionStore.DEFAULT_PROJECT_ID,
    ]);
  }

  private sessionBelongsToProject(sessionId: string, projectId: string): boolean {
    const row = this.db
      .query(`SELECT 1 AS ok FROM sessions WHERE id = ? AND project_id = ?`)
      .get(sessionId, projectId) as { ok: number } | null;
    return row !== null;
  }
  // ---------------------------------------------------------------------------
  // Image operations
  // ---------------------------------------------------------------------------

  /**
   * Store an image data URL (as a file when an images dir is configured) and
   * keep the reference in the DB. Images are reached through their session, so
   * they are implicitly project-scoped by `getImages()`'s join.
   */
  saveImage(sessionId: string, id: string, dataUrl: string, projectId: string = ''): string {
    const pid = projectId || SessionStore.DEFAULT_PROJECT_ID;
    if (!this.sessionBelongsToProject(sessionId, pid)) {
      this.log?.(`[Store] saveImage: session ${sessionId} not in project "${pid}"`);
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

  /** Get all image data URLs for a session of the given project. */
  getImages(sessionId: string, projectId: string = ''): Array<{ id: string; dataUrl: string }> {
    return this.db
      .query(
        `SELECT i.id AS id, i.data_url AS dataUrl
           FROM images i
           JOIN sessions s ON s.id = i.session_id
          WHERE i.session_id = ? AND s.project_id = ?
          ORDER BY i.created_at ASC`,
      )
      .all(sessionId, projectId || SessionStore.DEFAULT_PROJECT_ID) as Array<{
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

  saveElementTarget(target: StoredElementTarget, projectId: string = target.projectId ?? ''): void {
    const pid = projectId || SessionStore.DEFAULT_PROJECT_ID;
    // `id` stays the primary key (same as the original schema), so a target id
    // already owned by another project must not be silently stolen.
    const owner = this.db
      .query(`SELECT project_id FROM element_targets WHERE id = ?`)
      .get(target.id) as { project_id: string } | null;
    if (owner && owner.project_id !== pid) {
      throw new Error(
        `element target ${target.id} already exists in project "${owner.project_id}" (requested "${pid}")`,
      );
    }

    this.db.run(
      `INSERT OR REPLACE INTO element_targets
         (id, project_id, name, description, page_pattern, page_url, payload_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        target.id,
        projectId || SessionStore.DEFAULT_PROJECT_ID,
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

  deleteElementTarget(targetId: string, projectId: string = ''): void {
    this.db.run(`DELETE FROM element_targets WHERE id = ? AND project_id = ?`, [
      targetId,
      projectId || SessionStore.DEFAULT_PROJECT_ID,
    ]);
  }

  listElementTargets(projectId: string = ''): StoredElementTarget[] {
    const rows = this.db
      .query(
        `SELECT id, name, description, page_pattern, page_url, payload_json, created_at, updated_at
           FROM element_targets
          WHERE project_id = ?
          ORDER BY updated_at DESC`,
      )
      .all(projectId || SessionStore.DEFAULT_PROJECT_ID) as Array<{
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
        projectId: projectId || SessionStore.DEFAULT_PROJECT_ID,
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
    projectId: string = '',
  ): StoredSession[] {
    const rows = this.db
      .query(
        `SELECT id, client_id, project_id, agent_key, title, agent_session_id, created_at, updated_at
           FROM sessions
          WHERE client_id = ? AND agent_key = ? AND project_id = ?
          ORDER BY updated_at DESC`,
      )
      .all(clientId, agentKey, projectId || SessionStore.DEFAULT_PROJECT_ID) as SessionRow[];
    return rows.map(row => this.rowToSession(row));
  }

  /** List all sessions across all clients (without messages). */
  listAllSessions(
    agentKey: string = SessionStore.DEFAULT_AGENT_KEY,
    projectId: string = '',
  ): StoredSession[] {
    const rows = this.db
      .query(
        `SELECT id, client_id, project_id, agent_key, title, agent_session_id, created_at, updated_at
           FROM sessions
          WHERE agent_key = ? AND project_id = ?
          ORDER BY updated_at DESC`,
      )
      .all(agentKey, projectId || SessionStore.DEFAULT_PROJECT_ID) as SessionRow[];
    return rows.map(row => this.rowToSession(row));
  }

  /** Get a single session with all messages. */
  getSession(sessionId: string, projectId: string = ''): StoredSession | null {
    const row = this.db
      .query(
        `SELECT id, client_id, project_id, agent_key, title, agent_session_id, created_at, updated_at
           FROM sessions WHERE id = ? AND project_id = ?`,
      )
      .get(sessionId, projectId || SessionStore.DEFAULT_PROJECT_ID) as SessionRow | null;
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
    projectId: string = '',
  ): StoredSession[] {
    const pid = projectId || SessionStore.DEFAULT_PROJECT_ID;
    const sessions = this.listSessions(clientId, agentKey, pid);
    for (const session of sessions) {
      const full = this.getSession(session.id, pid);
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
