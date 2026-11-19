/**
 * Display-session manager on top of the devtailor SessionStore (bun:sqlite).
 * Ported from Bridge `ws-server.ts` display-session helpers. Sessions are project-scoped
 * (`projectId`, '' = default project); the active session is tracked per project in memory and
 * falls back to the most recently updated stored session after a restart.
 */

import { randomUUID } from "node:crypto";
import type { SessionStore, StoredMessage, StoredSession } from "../../devtailor-store/session-store.js";

/** Bridge keeps one project-wide session list; the store's client_id column carries this scope. */
export const PROJECT_SESSION_SCOPE = "project";
export const NEW_SESSION_TITLE = "新会话";

export interface ReviewPayloadLike {
  userIntent?: unknown;
  items?: unknown;
  screenshot?: unknown;
  screenshots?: unknown;
}

export class DisplaySessions {
  private active = new Map<string, string>();

  constructor(readonly store: SessionStore) {}

  private pid(projectId: string | undefined): string {
    return projectId || "";
  }

  /** Active session of the project, or the latest stored one; null when the project has none. */
  current(projectId: string): StoredSession | null {
    const pid = this.pid(projectId);
    const activeId = this.active.get(pid);
    if (activeId) {
      const s = this.store.getSession(activeId, pid);
      if (s) return s;
    }
    const latest = this.store.listAllSessions(undefined, pid)[0];
    if (!latest) return null;
    this.active.set(pid, latest.id);
    return this.store.getSession(latest.id, pid);
  }

  getOrCreate(projectId: string): StoredSession {
    return this.current(projectId) ?? this.create(projectId);
  }

  get(projectId: string, sessionId: string): StoredSession | null {
    return this.store.getSession(sessionId, this.pid(projectId));
  }

  create(projectId: string): StoredSession {
    const pid = this.pid(projectId);
    const now = Date.now();
    const session: StoredSession = {
      id: `dt_${randomUUID()}`,
      clientId: PROJECT_SESSION_SCOPE,
      projectId: pid,
      title: NEW_SESSION_TITLE,
      agentSessionId: null,
      messages: [],
      createdAt: now,
      updatedAt: now,
    };
    this.store.createSession(session, pid);
    this.active.set(pid, session.id);
    return session;
  }

  setActive(projectId: string, sessionId: string): void {
    this.active.set(this.pid(projectId), sessionId);
  }

  /** Cheap lookup (no message load) for per-event enrichment; falls back to current(). */
  activeId(projectId: string): string | null {
    return this.active.get(this.pid(projectId)) ?? this.current(projectId)?.id ?? null;
  }

  list(projectId: string): StoredSession[] {
    const pid = this.pid(projectId);
    return this.store
      .listAllSessions(undefined, pid)
      .map((s) => this.store.getSession(s.id, pid))
      .filter((s): s is StoredSession => s !== null);
  }

  delete(projectId: string, sessionId: string): void {
    const pid = this.pid(projectId);
    this.store.deleteSession(sessionId, pid);
    if (this.active.get(pid) === sessionId) this.active.delete(pid);
  }

  isEmpty(session: StoredSession): boolean {
    return session.messages.length === 0 && !session.agentSessionId && session.title === NEW_SESSION_TITLE;
  }

  publicSession(session: StoredSession): Record<string, unknown> {
    return {
      sessionId: session.id,
      agentSessionId: session.agentSessionId,
      agentKey: session.agentKey ?? "claude",
      title: session.title,
      updatedAt: new Date(session.updatedAt).toISOString(),
      createdAt: new Date(session.createdAt).toISOString(),
      messageCount: session.messages.length,
    };
  }

  /** Persist the user's message (and title from the first one). */
  appendUserMessage(projectId: string, sessionId: string, payload: ReviewPayloadLike): StoredMessage {
    const pid = this.pid(projectId);
    const images: unknown[] = Array.isArray(payload.screenshots)
      ? payload.screenshots
      : payload.screenshot
        ? [payload.screenshot]
        : [];
    const itemCount = Array.isArray(payload.items) ? payload.items.length : 0;
    const content =
      (typeof payload.userIntent === "string" && payload.userIntent) ||
      (images.length ? `发送 ${images.length} 张图片` : `发送 ${itemCount} 个标记`);
    const msg: StoredMessage = {
      id: `msg_${Date.now()}_${randomUUID()}`,
      role: "user",
      type: "text",
      content,
      images,
      image: images[0] ?? null,
      timestamp: Date.now(),
    };
    this.store.addMessage(sessionId, msg, pid);
    const session = this.store.getSession(sessionId, pid);
    if (session && (!session.title || session.title === NEW_SESSION_TITLE)) {
      session.title = content.slice(0, 30) || NEW_SESSION_TITLE;
      session.updatedAt = Date.now();
      this.store.updateSession(session, pid);
    }
    this.store.trimMessages(sessionId, pid);
    return msg;
  }

  /** Create the assistant stream message for a turn (content filled by appendAssistantDelta). */
  startAssistantMessage(projectId: string, sessionId: string): StoredMessage {
    const msg: StoredMessage = {
      id: `msg_${Date.now()}_${randomUUID()}`,
      role: "assistant",
      type: "stream",
      content: "",
      timestamp: Date.now(),
    };
    this.store.addMessage(sessionId, msg, this.pid(projectId));
    return msg;
  }

  /** Append to (and persist) the turn's assistant message. */
  appendAssistantDelta(projectId: string, sessionId: string, msg: StoredMessage, delta: string): StoredMessage {
    const pid = this.pid(projectId);
    msg.content += delta;
    msg.timestamp = Date.now();
    this.store.updateMessage(sessionId, msg, pid);
    return msg;
  }

  trim(projectId: string, sessionId: string): void {
    this.store.trimMessages(sessionId, this.pid(projectId));
  }
}

