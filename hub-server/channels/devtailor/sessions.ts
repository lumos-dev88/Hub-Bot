/**
 * Display-session manager on top of the devtailor SessionStore (bun:sqlite).
 * Ported from Bridge `ws-server.ts` display-session helpers. Sessions are global
 * (one shared scope); the active session is tracked in memory and falls back to the
 * most recently updated stored session after a restart.
 */

import { randomUUID } from "node:crypto";
import type { SessionStore, StoredMessage, StoredSession } from "../../devtailor-store/session-store.js";

/** Bridge keeps one session list; the store's client_id column carries this scope. */
export const PROJECT_SESSION_SCOPE = "project";
export const NEW_SESSION_TITLE = "新会话";

export interface ReviewPayloadLike {
  userIntent?: unknown;
  items?: unknown;
  screenshot?: unknown;
  screenshots?: unknown;
  references?: unknown;
}

export class DisplaySessions {
  private activeSessionId: string | null = null;

  constructor(readonly store: SessionStore) {}

  /** The active session, or the latest stored one; null when there is none. */
  current(): StoredSession | null {
    if (this.activeSessionId) {
      const s = this.store.getSession(this.activeSessionId);
      if (s) return s;
      this.activeSessionId = null;
    }
    const latest = this.store.listAllSessions()[0];
    if (!latest) return null;
    this.activeSessionId = latest.id;
    return this.store.getSession(latest.id);
  }

  getOrCreate(): StoredSession {
    return this.current() ?? this.create();
  }

  get(sessionId: string): StoredSession | null {
    return this.store.getSession(sessionId);
  }

  create(): StoredSession {
    const now = Date.now();
    const session: StoredSession = {
      id: `dt_${randomUUID()}`,
      clientId: PROJECT_SESSION_SCOPE,
      title: NEW_SESSION_TITLE,
      agentSessionId: null,
      messages: [],
      createdAt: now,
      updatedAt: now,
    };
    this.store.createSession(session);
    this.activeSessionId = session.id;
    return session;
  }

  setActive(sessionId: string): void {
    this.activeSessionId = sessionId;
  }

  /** Cheap lookup (no message load) for per-event enrichment; falls back to current(). */
  activeId(): string | null {
    return this.activeSessionId ?? this.current()?.id ?? null;
  }

  list(): StoredSession[] {
    return this.store
      .listAllSessions()
      .map((s) => this.store.getSession(s.id))
      .filter((s): s is StoredSession => s !== null);
  }

  delete(sessionId: string): void {
    this.store.deleteSession(sessionId);
    if (this.activeSessionId === sessionId) this.activeSessionId = null;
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
  appendUserMessage(sessionId: string, payload: ReviewPayloadLike): StoredMessage {
    const images: unknown[] = Array.isArray(payload.screenshots)
      ? payload.screenshots
      : payload.screenshot
        ? [payload.screenshot]
        : [];
    const itemCount = Array.isArray(payload.items) ? payload.items.length : 0;
    const referenceCount = Array.isArray(payload.references) ? payload.references.length : 0;
    const content =
      (typeof payload.userIntent === "string" && payload.userIntent) ||
      (images.length ? `发送 ${images.length} 张图片`
        : itemCount ? `发送 ${itemCount} 个标记`
        : `发送 ${referenceCount} 个参考`);
    const msg: StoredMessage = {
      id: `msg_${Date.now()}_${randomUUID()}`,
      role: "user",
      type: "text",
      content,
      images,
      image: images[0] ?? null,
      ...(referenceCount > 0 ? { referenceCount } : {}),
      timestamp: Date.now(),
    };
    this.store.addMessage(sessionId, msg);
    const session = this.store.getSession(sessionId);
    if (session && (!session.title || session.title === NEW_SESSION_TITLE)) {
      session.title = content.slice(0, 30) || NEW_SESSION_TITLE;
      session.updatedAt = Date.now();
      this.store.updateSession(session);
    }
    this.store.trimMessages(sessionId);
    return msg;
  }

  /** Create the assistant stream message for a turn (content filled by appendAssistantDelta). */
  startAssistantMessage(sessionId: string): StoredMessage {
    const msg: StoredMessage = {
      id: `msg_${Date.now()}_${randomUUID()}`,
      role: "assistant",
      type: "stream",
      content: "",
      timestamp: Date.now(),
    };
    this.store.addMessage(sessionId, msg);
    return msg;
  }

  /** Append to (and persist) the turn's assistant message. */
  appendAssistantDelta(sessionId: string, msg: StoredMessage, delta: string): StoredMessage {
    msg.content += delta;
    msg.timestamp = Date.now();
    this.store.updateMessage(sessionId, msg);
    return msg;
  }

  trim(sessionId: string): void {
    this.store.trimMessages(sessionId);
  }
}