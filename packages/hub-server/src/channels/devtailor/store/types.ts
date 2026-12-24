/**
 * Types used by the DevTailor session store.
 *
 * Only the shapes actually stored/returned by `session-store.ts` are kept
 * here (mirrors the `ws-server.ts` internal types of the original bridge).
 */

/** A single display message persisted in the `messages` table. */
export interface StoredMessage {
  id: string;
  role: string;
  type: string;
  content: string;
  timestamp: number;
  /** Any additional field is round-tripped through the `extra` JSON column. */
  [key: string]: unknown;
}

/** A display session together with its (optional) messages. */
export interface StoredSession {
  id: string;
  clientId: string;
  /** Project the session belongs to; `''` means the default/unscoped project. */
  projectId?: string;
  agentKey?: string;
  title: string;
  agentSessionId: string | null;
  messages: StoredMessage[];
  createdAt: number;
  updatedAt: number;
}

/** A saved element target (devtools element picker). */
export interface StoredElementTarget {
  id: string;
  name: string;
  description?: string;
  pagePattern?: string;
  pageUrl?: string;
  /** Project the target belongs to; `''` means the default/unscoped project. */
  projectId?: string;
  payload: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

/** Optional logger injected by the caller (never `console` from this module). */
export type LogFn = (message: string) => void;
