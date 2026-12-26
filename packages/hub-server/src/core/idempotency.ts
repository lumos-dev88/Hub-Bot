/**
 * Hub-Bot — HTTP Request Idempotency Cache (`X-Idempotency-Key`)
 *
 * Provides bounded in-memory TTL deduplication + in-flight request coalescing
 * for mutating HTTP requests carrying a valid `X-Idempotency-Key` header.
 */

import crypto from "node:crypto";
import { apiError } from "./http.js";

export const IDEMPOTENCY_KEY_HEADER = "X-Idempotency-Key";
export const IDEMPOTENT_REPLAY_HEADER = "X-Idempotent-Replay";

export const DEFAULT_IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_IDEMPOTENCY_MAX_ENTRIES = 512;
export const DEFAULT_IDEMPOTENCY_MAX_BODY_BYTES = 1024 * 1024;

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;

/** Headers that must never be replayed across requests. */
const EXCLUDED_REPLAY_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "set-cookie",
  "x-request-id",
  "x-idempotent-replay",
]);

export interface HttpIdempotencyCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  maxBodyBytes?: number;
  now?: () => number;
}

export interface IdempotencyExecuteOptions {
  requestFingerprint?: string;
  requestId?: string;
}

interface CachedResponseSnapshot {
  status: number;
  statusText: string;
  headers: Array<[string, string]>;
  body: Uint8Array;
  expiresAt: number;
  requestFingerprint?: string;
}

interface InFlightEntry {
  promise: Promise<InFlightOutcome>;
  requestFingerprint?: string;
}

type InFlightOutcome =
  | { kind: "cached"; snapshot: CachedResponseSnapshot }
  | { kind: "uncacheable" }
  | { kind: "error" };

/**
 * Validates raw `X-Idempotency-Key` header value.
 * Returns normalized key string when valid (8..128 chars matching `^[A-Za-z0-9._:-]{8,128}$`),
 * or `null` when absent or malformed.
 */
export function validateIdempotencyKey(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!IDEMPOTENCY_KEY_RE.test(trimmed)) return null;
  return trimmed;
}

/** Builds a canonical cache key scoped by HTTP method, route path (+ optional query string), and idempotency header key. */
export function buildIdempotencyCacheKey(method: string, routePath: string, headerKey: string): string {
  return `${method.toUpperCase()}:${routePath}:${headerKey}`;
}

/**
 * Computes a bounded SHA-256 fingerprint of a Request body using `req.clone()`.
 * Returns `undefined` if the body exceeds `maxBodyBytes` (to prevent memory bloat on large streams).
 */
export async function computeRequestBodyFingerprint(
  req: Request,
  maxBodyBytes: number = DEFAULT_IDEMPOTENCY_MAX_BODY_BYTES,
): Promise<string | undefined> {
  if (req.body === null) {
    return crypto.createHash("sha256").update("").digest("hex");
  }
  const contentLengthRaw = req.headers.get("Content-Length");
  if (contentLengthRaw !== null) {
    const declaredLength = Number(contentLengthRaw);
    if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
      return undefined;
    }
  }
  let cloned: Request;
  try {
    cloned = req.clone();
  } catch {
    return undefined;
  }
  const bodyStream = cloned.body;
  if (!bodyStream) {
    return crypto.createHash("sha256").update("").digest("hex");
  }
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = bodyStream.getReader();
  } catch {
    return undefined;
  }
  const hash = crypto.createHash("sha256");
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBodyBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        return undefined;
      }
      hash.update(chunk);
    }
    return hash.digest("hex");
  } catch {
    return undefined;
  }
}

function hasFingerprintMismatch(existingFp?: string, incomingFp?: string): boolean {
  return existingFp !== undefined && incomingFp !== undefined && existingFp !== incomingFp;
}

function buildIdempotencyConflictResponse(requestId?: string): Response {
  return apiError(
    requestId ?? "req_idempotency_conflict",
    409,
    "CONFLICT",
    "同一 X-Idempotency-Key 不能用于不同的请求体，请更换幂等键",
  );
}

function isBodylessStatus(status: number): boolean {
  return status === 204 || status === 304 || (status >= 100 && status < 200);
}

function isStreamingContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  return contentType.toLowerCase().includes("text/event-stream");
}

function extractReplayableHeaders(headers: Headers): Array<[string, string]> {
  const safe: Array<[string, string]> = [];
  headers.forEach((value, key) => {
    if (!EXCLUDED_REPLAY_HEADERS.has(key.toLowerCase())) {
      safe.push([key, value]);
    }
  });
  return safe;
}

function buildReplayResponse(snapshot: CachedResponseSnapshot): Response {
  const headers = new Headers();
  for (const [key, value] of snapshot.headers) {
    headers.append(key, value);
  }
  headers.set(IDEMPOTENT_REPLAY_HEADER, "true");

  if (isBodylessStatus(snapshot.status)) {
    return new Response(null, {
      status: snapshot.status,
      statusText: snapshot.statusText,
      headers,
    });
  }

  return new Response(snapshot.body.slice(), {
    status: snapshot.status,
    statusText: snapshot.statusText,
    headers,
  });
}

function concatChunks(chunks: Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function buildPassthroughStream(
  bufferedChunks: Uint8Array[],
  reader: ReadableStreamDefaultReader<Uint8Array>,
): ReadableStream<Uint8Array> {
  let chunkIndex = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (chunkIndex < bufferedChunks.length) {
        controller.enqueue(bufferedChunks[chunkIndex++]!);
        return;
      }
      const next = await reader.read();
      if (next.done) {
        controller.close();
      } else {
        controller.enqueue(next.value);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } catch {
        // ignore cancel errors on already-closed streams
      }
    },
  });
}

type CapturedResponseResult =
  | { cacheable: true; body: Uint8Array; response: Response }
  | { cacheable: false; response: Response };

async function captureResponseIfBounded(
  response: Response,
  maxBodyBytes: number,
): Promise<CapturedResponseResult> {
  if (
    response.status >= 500 ||
    response.status === 101 ||
    isStreamingContentType(response.headers.get("Content-Type"))
  ) {
    return { cacheable: false, response };
  }

  if (isBodylessStatus(response.status) || response.body === null) {
    return { cacheable: true, body: new Uint8Array(0), response };
  }

  const contentLengthRaw = response.headers.get("Content-Length");
  if (contentLengthRaw !== null) {
    const declaredLength = Number(contentLengthRaw);
    if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
      return { cacheable: false, response };
    }
  }

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = response.body.getReader();
  } catch {
    return { cacheable: false, response };
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      const body = concatChunks(chunks, totalBytes);
      const freshHeaders = new Headers(response.headers);
      freshHeaders.delete("Content-Length");
      return {
        cacheable: true,
        body,
        response: new Response(body.slice(), {
          status: response.status,
          statusText: response.statusText,
          headers: freshHeaders,
        }),
      };
    }

    const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
    chunks.push(chunk);
    totalBytes += chunk.byteLength;

    if (totalBytes > maxBodyBytes) {
      const passthrough = buildPassthroughStream(chunks, reader);
      return {
        cacheable: false,
        response: new Response(passthrough, {
          status: response.status,
          statusText: response.statusText,
          headers: new Headers(response.headers),
        }),
      };
    }
  }
}

export class HttpIdempotencyCache {
  readonly ttlMs: number;
  readonly maxEntries: number;
  readonly maxBodyBytes: number;
  private readonly now: () => number;

  private readonly completed = new Map<string, CachedResponseSnapshot>();
  private readonly inFlight = new Map<string, InFlightEntry>();

  constructor(options: HttpIdempotencyCacheOptions = {}) {
    this.ttlMs = Math.max(1, options.ttlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS);
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_IDEMPOTENCY_MAX_ENTRIES);
    this.maxBodyBytes = Math.max(0, options.maxBodyBytes ?? DEFAULT_IDEMPOTENCY_MAX_BODY_BYTES);
    this.now = options.now ?? (() => Date.now());
  }

  get size(): number {
    this.pruneExpired();
    return this.completed.size;
  }

  get inFlightCount(): number {
    return this.inFlight.size;
  }

  clear(): void {
    this.completed.clear();
  }

  private pruneExpired(): void {
    const currentNow = this.now();
    for (const [key, entry] of this.completed.entries()) {
      if (entry.expiresAt <= currentNow) {
        this.completed.delete(key);
      }
    }
  }

  private evictOverflow(): void {
    while (this.completed.size > this.maxEntries) {
      const oldestKey = this.completed.keys().next().value;
      if (oldestKey === undefined) break;
      this.completed.delete(oldestKey);
    }
  }

  async execute(
    key: string,
    fn: () => Promise<Response>,
    opts?: IdempotencyExecuteOptions,
  ): Promise<Response> {
    const incomingFingerprint = opts?.requestFingerprint;
    while (true) {
      this.pruneExpired();

      const cached = this.completed.get(key);
      if (cached) {
        if (hasFingerprintMismatch(cached.requestFingerprint, incomingFingerprint)) {
          return buildIdempotencyConflictResponse(opts?.requestId);
        }
        return buildReplayResponse(cached);
      }

      const pending = this.inFlight.get(key);
      if (pending) {
        if (hasFingerprintMismatch(pending.requestFingerprint, incomingFingerprint)) {
          return buildIdempotencyConflictResponse(opts?.requestId);
        }
        const outcome = await pending.promise;
        if (outcome.kind === "cached" && outcome.snapshot.expiresAt > this.now()) {
          if (hasFingerprintMismatch(outcome.snapshot.requestFingerprint, incomingFingerprint)) {
            return buildIdempotencyConflictResponse(opts?.requestId);
          }
          return buildReplayResponse(outcome.snapshot);
        }
        if (outcome.kind === "uncacheable") {
          return await fn();
        }
        // First request threw an error (or cached entry expired before wakeup): retry loop.
        continue;
      }

      let resolveInFlight!: (outcome: InFlightOutcome) => void;
      const inFlightPromise = new Promise<InFlightOutcome>((resolve) => {
        resolveInFlight = resolve;
      });
      this.inFlight.set(key, {
        promise: inFlightPromise,
        ...(incomingFingerprint !== undefined ? { requestFingerprint: incomingFingerprint } : {}),
      });

      let settled = false;
      const settle = (outcome: InFlightOutcome): void => {
        if (settled) return;
        settled = true;
        this.inFlight.delete(key);
        resolveInFlight(outcome);
      };

      try {
        const rawResponse = await fn();
        const captured = await captureResponseIfBounded(rawResponse, this.maxBodyBytes);

        if (!captured.cacheable) {
          settle({ kind: "uncacheable" });
          return captured.response;
        }

        const snapshot: CachedResponseSnapshot = {
          status: captured.response.status,
          statusText: captured.response.statusText,
          headers: extractReplayableHeaders(captured.response.headers),
          body: captured.body,
          expiresAt: this.now() + this.ttlMs,
          ...(incomingFingerprint !== undefined ? { requestFingerprint: incomingFingerprint } : {}),
        };

        this.pruneExpired();
        this.completed.delete(key);
        this.completed.set(key, snapshot);
        this.evictOverflow();

        settle({ kind: "cached", snapshot });
        return captured.response;
      } catch (err) {
        settle({ kind: "error" });
        throw err;
      }
    }
  }
}
