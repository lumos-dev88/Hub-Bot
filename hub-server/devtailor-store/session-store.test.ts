/**
 * Session Store — Unit Tests (bun:test)
 *
 * Port of the original `_ref/session-store.test.ts` (node:test + sql.js) to
 * bun:test + bun:sqlite. Every original case is kept; project_id isolation and
 * the legacy-schema migration are covered additionally.
 *
 * Legacy fixtures are built with `bun:sqlite` directly (no sql.js dependency).
 *
 * Run: bun test hub-server/devtailor-store
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SessionStore } from './session-store';
import type { StoredMessage, StoredSession } from './types';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function columnNames(store: SessionStore, table: 'sessions' | 'element_targets'): string[] {
  const rows = (store as any).db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.map(row => row.name);
}

function journalMode(store: SessionStore): string {
  return ((store as any).db.query('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode;
}

function newSession(overrides: Partial<StoredSession> & { id: string; clientId: string }): StoredSession {
  return {
    title: '新会话',
    agentSessionId: null,
    messages: [],
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Main suite — one store on disk, shared across the original cases
// ---------------------------------------------------------------------------

describe('SessionStore', () => {
  let store: SessionStore;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = makeTmpDir('devtailor-store-');
    store = await SessionStore.create(tmpDir, { log: () => {} });
  });

  afterAll(() => {
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  // -------------------------------------------------------------------------
  // Schema initialization
  // -------------------------------------------------------------------------
  describe('schema', () => {
    it('should create sessions.db file', () => {
      expect(existsSync(join(tmpDir, 'sessions.db'))).toBe(true);
    });

    it('should create images directory', () => {
      expect(existsSync(join(tmpDir, 'images'))).toBe(true);
    });

    it('should create settings table for project config', () => {
      const rows = (store as any).db
        .query(`SELECT name FROM sqlite_master WHERE type='table' AND name='settings'`)
        .all();
      expect(rows.length).toBe(1);
    });

    it('purges legacy model_config and scream-home on startup', async () => {
      const dir = makeTmpDir('devtailor-store-purge-');
      const first = await SessionStore.create(dir);
      first.setSetting('model_config', { apiKey: 'secret' });
      first.close();
      mkdirSync(join(dir, 'scream-home'), { recursive: true });
      writeFileSync(join(dir, 'scream-home', 'cred'), 'secret');
      writeFileSync(join(dir, 'session-memory.md'), 'x');

      const second = await SessionStore.create(dir);
      try {
        expect(second.getSetting('model_config')).toBeNull();
        expect(existsSync(join(dir, 'scream-home'))).toBe(false);
        expect(existsSync(join(dir, 'session-memory.md'))).toBe(false);
      } finally {
        second.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('creates sessions with the current agent session id column', () => {
      const columns = columnNames(store, 'sessions');
      expect(columns).toContain('agent_session_id');
      expect(columns).not.toContain('acp_session_id');
      // project dimension is part of the fresh schema
      expect(columns).toContain('project_id');
      expect(columnNames(store, 'element_targets')).toContain('project_id');
    });

    it('migrates legacy sessions without losing the session ID or messages', async () => {
      const legacyDir = makeTmpDir('devtailor-store-legacy-');
      const legacyDb = new Database(join(legacyDir, 'sessions.db'), { create: true });
      legacyDb.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          client_id TEXT NOT NULL,
          title TEXT NOT NULL DEFAULT '新会话',
          acp_session_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      legacyDb.run(`
        INSERT INTO sessions (id, client_id, title, acp_session_id, created_at, updated_at)
        VALUES ('dt_legacy', 'tab_legacy', 'Legacy', 'acp_legacy', 1, 2)
      `);
      legacyDb.exec(`
        CREATE TABLE messages (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          role TEXT NOT NULL,
          type TEXT NOT NULL,
          content TEXT NOT NULL,
          timestamp INTEGER NOT NULL,
          extra TEXT
        )
      `);
      legacyDb.run(`
        INSERT INTO messages (id, session_id, role, type, content, timestamp)
        VALUES ('m1', 'dt_legacy', 'user', 'text', 'Keep this message', 2)
      `);
      legacyDb.close();

      const legacyStore = await SessionStore.create(legacyDir);
      try {
        const sessions = legacyStore.listSessions('tab_legacy', 'claude');
        expect(sessions.length).toBe(1);
        expect(sessions[0].id).toBe('dt_legacy');
        expect(sessions[0].agentKey).toBe('claude');
        expect(sessions[0].agentSessionId).toBe('acp_legacy');
        expect(legacyStore.getSession('dt_legacy')?.messages[0].content).toBe('Keep this message');

        const columns = columnNames(legacyStore, 'sessions');
        expect(columns).toContain('agent_session_id');
        expect(columns).not.toContain('acp_session_id');
      } finally {
        legacyStore.close();
        rmSync(legacyDir, { recursive: true, force: true });
      }
    });

    it('migrates legacy element_targets without payload_json', async () => {
      const legacyDir = makeTmpDir('devtailor-store-et-legacy-');
      const legacyDb = new Database(join(legacyDir, 'sessions.db'), { create: true });
      legacyDb.exec(`
        CREATE TABLE element_targets (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          page_pattern TEXT NOT NULL DEFAULT '',
          payload TEXT NOT NULL DEFAULT '{}',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      legacyDb.run(`
        INSERT INTO element_targets (id, name, page_pattern, payload, created_at, updated_at)
        VALUES ('target_legacy', 'Legacy Button', 'http://localhost:5173/', '{"selector":"button"}', 1, 2)
      `);
      legacyDb.close();

      const legacyStore = await SessionStore.create(legacyDir);
      try {
        const targets = legacyStore.listElementTargets();
        expect(targets.length).toBe(1);
        expect(targets[0].id).toBe('target_legacy');
        expect(targets[0].name).toBe('Legacy Button');
        expect(targets[0].payload).toEqual({ selector: 'button' });
      } finally {
        legacyStore.close();
        rmSync(legacyDir, { recursive: true, force: true });
      }
    });
  });

  // -------------------------------------------------------------------------
  // Session CRUD
  // -------------------------------------------------------------------------
  describe('session CRUD', () => {
    const session: StoredSession = {
      id: 'dt_test-001',
      clientId: 'tab_123',
      title: '测试会话',
      agentSessionId: 'agent_001',
      messages: [],
      createdAt: 1000000,
      updatedAt: 1000000,
    };

    it('createSession + getSession round-trip', () => {
      store.createSession(session);
      const loaded = store.getSession(session.id);
      expect(loaded).not.toBeNull();
      expect(loaded!.id).toBe(session.id);
      expect(loaded!.clientId).toBe(session.clientId);
      expect(loaded!.agentKey).toBe('claude');
      expect(loaded!.title).toBe(session.title);
      expect(loaded!.agentSessionId).toBe(session.agentSessionId);
      expect(loaded!.createdAt).toBe(session.createdAt);
      expect(loaded!.messages.length).toBe(0);
    });

    it('updateSession changes title and agentSessionId', () => {
      const updated: StoredSession = {
        ...session,
        title: '更新后的标题',
        agentSessionId: 'agent_002',
        updatedAt: 2000000,
      };
      store.updateSession(updated);
      const loaded = store.getSession(session.id);
      expect(loaded!.title).toBe('更新后的标题');
      expect(loaded!.agentSessionId).toBe('agent_002');
      expect(loaded!.updatedAt).toBe(2000000);
    });

    it('listSessions returns sessions sorted by updatedAt DESC', () => {
      const s2: StoredSession = {
        id: 'dt_test-002',
        clientId: 'tab_123',
        title: '较新的会话',
        agentSessionId: null,
        messages: [],
        createdAt: 3000000,
        updatedAt: 3000000,
      };
      store.createSession(s2);
      const list = store.listSessions('tab_123');
      expect(list.length).toBe(2);
      expect(list[0].id).toBe('dt_test-002'); // newer first
      expect(list[1].id).toBe('dt_test-001');
    });

    it('listSessions filters by agentKey', () => {
      store.createSession({
        id: 'dt_agent_gemini',
        clientId: 'tab_123',
        agentKey: 'gemini',
        title: 'Gemini 会话',
        agentSessionId: null,
        messages: [],
        createdAt: 3500000,
        updatedAt: 3500000,
      });

      const claudeList = store.listSessions('tab_123', 'claude');
      expect(claudeList.some(item => item.id === 'dt_agent_gemini')).toBe(false);

      const geminiList = store.listSessions('tab_123', 'gemini');
      expect(geminiList.length).toBe(1);
      expect(geminiList[0].id).toBe('dt_agent_gemini');

      store.deleteSession('dt_agent_gemini');
    });

    it('deleteSession removes session and its messages', () => {
      // Add a message first
      const msg: StoredMessage = {
        id: 'msg_del_001',
        role: 'user',
        type: 'text',
        content: '待删除的消息',
        timestamp: 4000000,
      };
      store.addMessage('dt_test-001', msg);

      // Delete session
      store.deleteSession('dt_test-001');

      // Verify session is gone
      expect(store.getSession('dt_test-001')).toBeNull();

      // Verify list no longer includes it
      const list = store.listSessions('tab_123');
      expect(list.length).toBe(1);
      expect(list[0].id).toBe('dt_test-002');
    });
  });

  // -------------------------------------------------------------------------
  // Message operations
  // -------------------------------------------------------------------------
  describe('message operations', () => {
    const sessionId = 'dt_test-002';

    it('addMessage inserts and retrieves correctly', () => {
      const msg: StoredMessage = {
        id: 'msg_001',
        role: 'user',
        type: 'text',
        content: '你好世界',
        timestamp: 5000001,
      };
      store.addMessage(sessionId, msg);

      const session = store.getSession(sessionId);
      expect(session!.messages.length).toBe(1);
      expect(session!.messages[0].id).toBe('msg_001');
      expect(session!.messages[0].content).toBe('你好世界');
    });

    it('addMessage preserves extra fields in JSON', () => {
      const msg: StoredMessage = {
        id: 'msg_002',
        role: 'assistant',
        type: 'tool',
        content: '',
        toolCallId: 'tool_001',
        title: 'Read File',
        kind: 'read',
        status: 'running',
        timestamp: 5000002,
      };
      store.addMessage(sessionId, msg);

      const session = store.getSession(sessionId);
      const loaded = session!.messages.find(m => m.id === 'msg_002');
      expect(loaded).not.toBeUndefined();
      expect(loaded!.toolCallId).toBe('tool_001');
      expect(loaded!.title).toBe('Read File');
      expect(loaded!.kind).toBe('read');
      expect(loaded!.status).toBe('running');
    });

    it('updateMessage modifies content and extra fields', () => {
      const updated: StoredMessage = {
        id: 'msg_002',
        role: 'assistant',
        type: 'tool',
        content: 'file content here',
        status: 'completed',
        output: '42 lines',
        timestamp: 5000003,
      };
      store.updateMessage(sessionId, updated);

      const session = store.getSession(sessionId);
      const loaded = session!.messages.find(m => m.id === 'msg_002');
      expect(loaded!.content).toBe('file content here');
      expect(loaded!.status).toBe('completed');
      expect(loaded!.output).toBe('42 lines');
    });

    it('messages are ordered by timestamp ASC', () => {
      // msg_001 (5000001) should come before msg_002 (5000003)
      const session = store.getSession(sessionId);
      expect(session!.messages[0].id).toBe('msg_001');
      expect(session!.messages[1].id).toBe('msg_002');
    });

    it('trimMessages keeps only latest 80 messages', () => {
      // Create a session with 85 messages
      const trimSessionId = 'dt_test-trim';
      store.createSession({
        id: trimSessionId,
        clientId: 'tab_trim',
        title: 'Trim Test',
        agentSessionId: null,
        messages: [],
        createdAt: 6000000,
        updatedAt: 6000000,
      });

      for (let i = 0; i < 85; i++) {
        store.addMessage(trimSessionId, {
          id: `msg_trim_${String(i).padStart(3, '0')}`,
          role: i % 2 === 0 ? 'user' : 'assistant',
          type: 'text',
          content: `Message ${i}`,
          timestamp: 6000001 + i,
        });
      }

      // Trim to 80
      store.trimMessages(trimSessionId);

      const session = store.getSession(trimSessionId);
      expect(session!.messages.length).toBe(80);
      // First message should be msg_trim_005 (index 5, the 6th message)
      expect(session!.messages[0].id).toBe('msg_trim_005');
      // Last message should be msg_trim_084 (index 84)
      expect(session!.messages[79].id).toBe('msg_trim_084');

      // Cleanup
      store.deleteSession(trimSessionId);
    });

    it('addMessage updates session updatedAt', () => {
      const sessionBefore = store.getSession(sessionId);
      const tsBefore = sessionBefore!.updatedAt;
      expect(tsBefore).toBeGreaterThan(0);

      store.addMessage(sessionId, {
        id: 'msg_ts_update',
        role: 'user',
        type: 'text',
        content: 'timestamp test',
        timestamp: 9999999,
      });

      const sessionAfter = store.getSession(sessionId);
      expect(sessionAfter!.updatedAt).toBe(9999999);
    });
  });

  // -------------------------------------------------------------------------
  // Image operations
  // -------------------------------------------------------------------------
  describe('image operations', () => {
    const sessionId = 'dt_test-002';

    it('saveImage writes file and stores reference', () => {
      const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
      const filename = store.saveImage(sessionId, 'img_001', dataUrl);

      // File should exist
      expect(existsSync(join(tmpDir, 'images', filename))).toBe(true);
      // File content should match
      expect(readFileSync(join(tmpDir, 'images', filename), 'utf8')).toBe(dataUrl);
    });

    it('getImages returns data URLs', () => {
      const images = store.getImages(sessionId);
      expect(images.length).toBe(1);
      expect(images[0].id).toBe('img_001');
      expect(images[0].dataUrl).toBe('data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==');
    });

    it('deleteSession cleans up image files', () => {
      store.deleteSession(sessionId);
      // Image file should be deleted
      const files = readdirSync(join(tmpDir, 'images'));
      expect(files.length).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // loadAllSessions (startup restore)
  // -------------------------------------------------------------------------
  describe('loadAllSessions', () => {
    it('loads all sessions with messages for a clientId', () => {
      // Create fresh sessions
      store.createSession({
        id: 'dt_load_1',
        clientId: 'tab_load',
        title: '会话1',
        agentSessionId: null,
        messages: [],
        createdAt: 7000000,
        updatedAt: 7000000,
      });
      store.addMessage('dt_load_1', {
        id: 'msg_load_1',
        role: 'user',
        type: 'text',
        content: '消息1',
        timestamp: 7000001,
      });

      store.createSession({
        id: 'dt_load_2',
        clientId: 'tab_load',
        title: '会话2',
        agentSessionId: null,
        messages: [],
        createdAt: 7000010,
        updatedAt: 7000010,
      });
      store.addMessage('dt_load_2', {
        id: 'msg_load_2',
        role: 'assistant',
        type: 'stream',
        content: '回复2',
        timestamp: 7000011,
      });

      const sessions = store.loadAllSessions('tab_load');
      expect(sessions.length).toBe(2);
      // listSessions returns sorted by updatedAt DESC, so dt_load_2 comes first
      expect(sessions[0].messages.length).toBe(1);
      expect(sessions[0].messages[0].content).toBe('回复2');
      expect(sessions[1].messages.length).toBe(1);
      expect(sessions[1].messages[0].content).toBe('消息1');

      // Cleanup
      store.deleteSession('dt_load_1');
      store.deleteSession('dt_load_2');
    });
  });

  // -------------------------------------------------------------------------
  // Edge cases
  // -------------------------------------------------------------------------
  describe('edge cases', () => {
    it('getSession returns null for non-existent session', () => {
      expect(store.getSession('non_existent')).toBeNull();
    });

    it('updateMessage on non-existent message is a no-op (no throw)', () => {
      // Should not throw
      store.updateMessage('non_existent', {
        id: 'ghost_msg',
        role: 'user',
        type: 'text',
        content: 'ghost',
        timestamp: 1,
      });
    });

    it('deleteSession on non-existent session is a no-op (no throw)', () => {
      // Should not throw
      store.deleteSession('non_existent');
    });

    it('handles unicode content correctly', () => {
      store.createSession({
        id: 'dt_unicode',
        clientId: 'tab_unicode',
        title: '🧪 Unicode 测试 🎌',
        agentSessionId: null,
        messages: [],
        createdAt: 8000000,
        updatedAt: 8000000,
      });
      store.addMessage('dt_unicode', {
        id: 'msg_unicode',
        role: 'user',
        type: 'text',
        content: '你好世界 🌍 こんにちは 한국어',
        timestamp: 8000001,
      });

      const session = store.getSession('dt_unicode');
      expect(session!.title).toBe('🧪 Unicode 测试 🎌');
      expect(session!.messages[0].content).toBe('你好世界 🌍 こんにちは 한국어');

      store.deleteSession('dt_unicode');
    });

    it('handles large content (100KB text)', () => {
      store.createSession({
        id: 'dt_large',
        clientId: 'tab_large',
        title: '大内容测试',
        agentSessionId: null,
        messages: [],
        createdAt: 9000000,
        updatedAt: 9000000,
      });
      const bigContent = 'A'.repeat(100_000);
      store.addMessage('dt_large', {
        id: 'msg_large',
        role: 'assistant',
        type: 'stream',
        content: bigContent,
        timestamp: 9000001,
      });

      const session = store.getSession('dt_large');
      expect(session!.messages[0].content.length).toBe(100_000);

      store.deleteSession('dt_large');
    });
  });

  // -------------------------------------------------------------------------
  // Settings
  // -------------------------------------------------------------------------
  describe('settings', () => {
    it('setSetting / getSetting round-trip and overwrite', () => {
      expect(store.getSetting('unknown_key')).toBeNull();
      store.setSetting('devtailor_config', { theme: 'dark', nested: { a: 1 } });
      expect(store.getSetting('devtailor_config')).toEqual({ theme: 'dark', nested: { a: 1 } });
      store.setSetting('devtailor_config', { theme: 'light' });
      expect(store.getSetting('devtailor_config')).toEqual({ theme: 'light' });
    });
  });

  // -------------------------------------------------------------------------
  // project_id isolation (new)
  // -------------------------------------------------------------------------
  describe('project isolation', () => {
    it('keeps sessions of different projectIds invisible to each other', () => {
      store.createSession(
        newSession({ id: 'dt_pa_1', clientId: 'tab_shared', title: 'A 会话', createdAt: 100, updatedAt: 100 }),
        'proj-a',
      );
      store.createSession(
        newSession({ id: 'dt_pb_1', clientId: 'tab_shared', title: 'B 会话', createdAt: 200, updatedAt: 200 }),
        'proj-b',
      );

      expect(store.listSessions('tab_shared', 'claude', 'proj-a').map(s => s.id)).toEqual(['dt_pa_1']);
      expect(store.listSessions('tab_shared', 'claude', 'proj-b').map(s => s.id)).toEqual(['dt_pb_1']);
      // Default (unscoped) project must not see either of them.
      expect(store.listSessions('tab_shared')).toEqual([]);

      // Direct lookups are scoped too.
      expect(store.getSession('dt_pa_1', 'proj-b')).toBeNull();
      expect(store.getSession('dt_pa_1', 'proj-a')!.title).toBe('A 会话');

      // Messages added through the wrong project do not leak into the session.
      store.addMessage('dt_pa_1', { id: 'm_cross', role: 'user', type: 'text', content: 'x', timestamp: 1 }, 'proj-b');
      expect(store.getSession('dt_pa_1', 'proj-a')!.messages.length).toBe(0);
      store.addMessage('dt_pa_1', { id: 'm_own', role: 'user', type: 'text', content: 'y', timestamp: 2 }, 'proj-a');
      expect(store.getSession('dt_pa_1', 'proj-a')!.messages.length).toBe(1);

      // listAllSessions is project-scoped as well.
      expect(store.listAllSessions('claude', 'proj-a').map(s => s.id)).toEqual(['dt_pa_1']);
      expect(store.listAllSessions('claude', 'proj-b').map(s => s.id)).toEqual(['dt_pb_1']);

      // Deleting through the wrong project is a no-op.
      store.deleteSession('dt_pa_1', 'proj-b');
      expect(store.getSession('dt_pa_1', 'proj-a')).not.toBeNull();

      // loadAllSessions is project-scoped.
      expect(store.loadAllSessions('tab_shared', 'claude', 'proj-b').length).toBe(1);
      expect(store.loadAllSessions('tab_shared', 'claude', 'proj-a')[0].messages[0].id).toBe('m_own');
    });

    it('keeps element targets of different projectIds invisible to each other', () => {
      store.saveElementTarget(
        {
          id: 'target_a',
          name: 'A Button',
          pagePattern: 'http://a.test/',
          payload: { selector: '#a' },
          createdAt: 1,
          updatedAt: 1,
        },
        'proj-a',
      );
      store.saveElementTarget(
        {
          id: 'target_b',
          name: 'B Button',
          pagePattern: 'http://b.test/',
          payload: { selector: '#b' },
          createdAt: 2,
          updatedAt: 2,
        },
        'proj-b',
      );

      expect(store.listElementTargets('proj-a').map(t => t.id)).toEqual(['target_a']);
      expect(store.listElementTargets('proj-b').map(t => t.id)).toEqual(['target_b']);
      expect(store.listElementTargets()).toEqual([]);

      // `id` is still the table primary key, so reusing an id across projects
      // fails closed instead of silently moving the target.
      expect(() =>
        store.saveElementTarget(
          { id: 'target_a', name: 'A Button (hijack)', payload: {}, createdAt: 3, updatedAt: 3 },
          'proj-b',
        ),
      ).toThrow();

      // Deleting through the wrong project is a no-op.
      store.deleteElementTarget('target_a', 'proj-b');
      expect(store.listElementTargets('proj-a').map(t => t.name)).toEqual(['A Button']);
      expect(store.listElementTargets('proj-b').map(t => t.name)).toEqual(['B Button']);

      // Deleting in the owning project works.
      store.deleteElementTarget('target_a', 'proj-a');
      expect(store.listElementTargets('proj-a')).toEqual([]);
      expect(store.listElementTargets('proj-b').length).toBe(1);
    });

    it('rejects reusing a session id across projects (id remains the table primary key)', () => {
      store.createSession(newSession({ id: 'dt_dup', clientId: 'tab_dup' }), 'proj-a');
      // Fail closed instead of silently overwriting / stealing the row.
      expect(() => store.createSession(newSession({ id: 'dt_dup', clientId: 'tab_dup' }), 'proj-b')).toThrow();
      expect(store.getSession('dt_dup', 'proj-a')).not.toBeNull();
      expect(store.getSession('dt_dup', 'proj-b')).toBeNull();
      store.deleteSession('dt_dup', 'proj-a');
    });

    it('images are resolved through the session project', () => {
      const dir = makeTmpDir('devtailor-store-img-');
      const local = new SessionStore({ dbPath: join(dir, 'sessions.db'), log: () => {} });
      try {
        local.createSession(newSession({ id: 'dt_img_a', clientId: 'tab_img' }), 'proj-a');
        local.createSession(newSession({ id: 'dt_img_b', clientId: 'tab_img' }), 'proj-b');
        local.saveImage('dt_img_a', 'img_a', 'data:image/png;base64,AAA', 'proj-a');
        local.saveImage('dt_img_b', 'img_b', 'data:image/png;base64,BBB', 'proj-b');
        expect(local.getImages('dt_img_a', 'proj-a').map(i => i.id)).toEqual(['img_a']);
        expect(local.getImages('dt_img_a', 'proj-b')).toEqual([]);
        expect(local.getImages('dt_img_b', 'proj-b').map(i => i.id)).toEqual(['img_b']);
      } finally {
        local.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  // -------------------------------------------------------------------------
  // Legacy → current schema migration incl. project_id (new)
  // -------------------------------------------------------------------------
  describe('legacy database migration', () => {
    it('adds project_id columns to a pre-project database and keeps rows in the default project', async () => {
      const legacyDir = makeTmpDir('devtailor-store-proj-migrate-');
      const legacyDb = new Database(join(legacyDir, 'sessions.db'), { create: true });
      // Pre-project schema: no project_id anywhere.
      legacyDb.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          client_id TEXT NOT NULL,
          agent_key TEXT NOT NULL DEFAULT 'claude',
          title TEXT NOT NULL DEFAULT '新会话',
          agent_session_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      legacyDb.run(`
        INSERT INTO sessions (id, client_id, agent_key, title, agent_session_id, created_at, updated_at)
        VALUES ('dt_old', 'tab_old', 'claude', '旧会话', 'agent_old', 10, 20)
      `);
      legacyDb.exec(`
        CREATE TABLE element_targets (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          page_pattern TEXT NOT NULL DEFAULT '',
          page_url TEXT NOT NULL DEFAULT '',
          payload_json TEXT NOT NULL DEFAULT '{}',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      legacyDb.run(`
        INSERT INTO element_targets (id, name, page_pattern, payload_json, created_at, updated_at)
        VALUES ('target_old', 'Old Button', 'http://localhost:5173/', '{"selector":"#old"}', 5, 6)
      `);
      legacyDb.close();

      const logs: string[] = [];
      const migrated = await SessionStore.create(legacyDir, { log: msg => logs.push(msg) });
      try {
        expect(columnNames(migrated, 'sessions')).toContain('project_id');
        expect(columnNames(migrated, 'element_targets')).toContain('project_id');

        // Legacy rows land in the default project and stay readable.
        const sessions = migrated.listSessions('tab_old', 'claude');
        expect(sessions.length).toBe(1);
        expect(sessions[0].id).toBe('dt_old');
        expect(sessions[0].projectId).toBe('');
        expect(migrated.listAllSessions('claude', 'proj-a')).toEqual([]);

        const targets = migrated.listElementTargets();
        expect(targets.length).toBe(1);
        expect(targets[0].payload).toEqual({ selector: '#old' });
        expect(migrated.listElementTargets('proj-a')).toEqual([]);

        // The migration is reported through the injected logger.
        expect(logs).toContain('[Store] Added sessions.project_id');
        expect(logs).toContain('[Store] Added element_targets.project_id');
      } finally {
        migrated.close();
      }

      // Migration is idempotent: reopening keeps the data and does not re-add columns.
      const reopened = await SessionStore.create(legacyDir, { log: () => {} });
      try {
        expect(columnNames(reopened, 'sessions').filter(name => name === 'project_id').length).toBe(1);
        expect(reopened.getSession('dt_old')!.title).toBe('旧会话');
        expect(reopened.listElementTargets().length).toBe(1);
      } finally {
        reopened.close();
        rmSync(legacyDir, { recursive: true, force: true });
      }
    });
  });

  // -------------------------------------------------------------------------
  // In-memory database + logger (new)
  // -------------------------------------------------------------------------
  describe('in-memory database', () => {
    it('works without touching the filesystem', () => {
      const logs: string[] = [];
      const mem = new SessionStore({ dbPath: ':memory:', log: msg => logs.push(msg) });
      try {
        mem.createSession(newSession({ id: 'dt_mem', clientId: 'tab_mem' }));
        mem.addMessage('dt_mem', { id: 'msg_mem', role: 'user', type: 'text', content: 'hi', timestamp: 5 });
        expect(mem.getSession('dt_mem')!.messages[0].content).toBe('hi');
        expect(mem.getSetting('nope')).toBeNull();

        // No images dir for :memory: — the data URL still round-trips via the DB.
        const filename = mem.saveImage('dt_mem', 'img_mem', 'data:image/png;base64,MEM');
        expect(filename).toBe('img_mem.dat');
        expect(mem.getImages('dt_mem').map(i => i.dataUrl)).toEqual(['data:image/png;base64,MEM']);

        expect(logs).toEqual([]); // nothing to migrate → no logging
      } finally {
        mem.close();
      }
    });

    it('migrates and logs through the injected log function, never console', async () => {
      const dir = makeTmpDir('devtailor-store-log-');
      const legacyDb = new Database(join(dir, 'sessions.db'), { create: true });
      legacyDb.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          client_id TEXT NOT NULL,
          title TEXT NOT NULL DEFAULT '新会话',
          acp_session_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      legacyDb.close();

      const logs: string[] = [];
      const migrated = await SessionStore.create(dir, { log: msg => logs.push(msg) });
      try {
        expect(logs.some(msg => msg.includes('acp_session_id'))).toBe(true);
        expect(logs.some(msg => msg.includes('project_id'))).toBe(true);
      } finally {
        migrated.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('accepts a bare ":memory:" path string', () => {
      const mem = new SessionStore(':memory:');
      try {
        mem.createSession(newSession({ id: 'dt_str', clientId: 'tab_str', projectId: 'proj-str' }));
        expect(mem.getSession('dt_str', 'proj-str')!.projectId).toBe('proj-str');
        expect(mem.getSession('dt_str')).toBeNull();
      } finally {
        mem.close();
      }
    });

    it('persists through a file DB across reopen (no manual export/落盘)', async () => {
      const dir = makeTmpDir('devtailor-store-persist-');
      const first = new SessionStore({ dbPath: join(dir, 'sessions.db'), log: () => {} });
      first.createSession(newSession({ id: 'dt_persist', clientId: 'tab_p' }), 'proj-p');
      first.addMessage('dt_persist', { id: 'm_p', role: 'user', type: 'text', content: '存下来', timestamp: 42 }, 'proj-p');
      first.setSetting('k', { ok: true });
      first.close();

      const second = new SessionStore({ dbPath: join(dir, 'sessions.db'), log: () => {} });
      try {
        const session = second.getSession('dt_persist', 'proj-p');
        expect(session!.messages[0].content).toBe('存下来');
        expect(second.getSetting('k')).toEqual({ ok: true });
      } finally {
        second.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('can run without WAL', () => {
      const dir = makeTmpDir('devtailor-store-nowal-');
      const db = new SessionStore({ dbPath: join(dir, 'sessions.db'), wal: false, log: () => {} });
      try {
        expect(journalMode(db)).toBe('delete');
      } finally {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('uses WAL by default for file databases', () => {
      const dir = makeTmpDir('devtailor-store-wal-');
      const db = new SessionStore({ dbPath: join(dir, 'sessions.db'), log: () => {} });
      try {
        expect(journalMode(db)).toBe('wal');
      } finally {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
