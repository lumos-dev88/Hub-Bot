/**
 * Hub-Bot — Unified HTTP API Envelope, Error Hierarchy & Request Validation
 *
 * Standard JSON Envelope across all Hub-Bot REST endpoints:
 *   Success: `{ ok: true, data: T, requestId: string }`
 *   Failure: `{ ok: false, error: { code: ApiErrorCode, message: string, details?: unknown }, requestId: string }`
 *
 * Every response also carries header `X-Request-Id: <requestId>`.
 */

import crypto from "node:crypto";
import { redactSensitiveText } from "./logger.js";

export type ApiErrorCode =
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "INVALID_JSON"
  | "VALIDATION_ERROR"
  | "WORKSPACE_NOT_FOUND"
  | "BOT_NOT_FOUND"
  | "PROJECT_NOT_FOUND"
  | "TASK_NOT_FOUND"
  | "TIMER_NOT_FOUND"
  | "ACTION_NOT_FOUND"
  | "TODO_NOT_FOUND"
  | "SCOUT_NOT_CONFIGURED"
  | "SCOUT_MODEL_CIRCUIT_OPEN"
  | "SCOUT_LEASE_NOT_FOUND"
  | "LEASE_EVICTED"
  | "SCOUT_BATCH_NOT_FOUND"
  | "ANNOUNCEMENT_NOT_FOUND"
  | "TABLE_NOT_FOUND"
  | "TABLE_ROW_NOT_FOUND"
  | "BLACKBOARD_ENTRY_NOT_FOUND"
  | "TOPIC_NOT_FOUND"
  | "NO_MODERATOR_AVAILABLE"
  | "NODE_NOT_FOUND"
  | "NODE_OFFLINE"
  | "NODE_RPC_TIMEOUT"
  | "BOT_START_FAILED"
  | "REPO_NOT_FOUND"
  | "MEDIA_NOT_FOUND"
  | "MEMORY_NOT_FOUND"
  | "HANDOFF_NOT_FOUND"
  | "MCP_SERVER_NOT_FOUND"
  | "TOKEN_NOT_FOUND"
  | "CHANNEL_NOT_SUPPORTED"
  | "ROUTE_NOT_FOUND"
  | "CONFLICT"
  | "MERGE_CONFLICT"
  | "HEAD_MISMATCH"
  | "HUB_LOCKED"
  | "BOT_PAUSED"
  | "TTS_NOT_CONFIGURED"
  | "TTS_UPSTREAM_ERROR"
  | "ADAPTER_ERROR"
  | "SERVICE_UNAVAILABLE"
  | "INTERNAL_ERROR";

export interface ApiErrorDetail {
  code: ApiErrorCode;
  message: string;
  details?: unknown;
}

export interface ApiSuccessEnvelope<T> {
  ok: true;
  data: T;
  requestId: string;
}

export interface ApiErrorEnvelope {
  ok: false;
  error: ApiErrorDetail;
  requestId: string;
}

export type ApiEnvelope<T> = ApiSuccessEnvelope<T> | ApiErrorEnvelope;

export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "AppError";
  }

  static badRequest(message: string, code: ApiErrorCode = "VALIDATION_ERROR", details?: unknown): AppError {
    return new AppError(400, code, message, details);
  }

  static unauthorized(message = "未授权访问，请提供有效的 API Token"): AppError {
    return new AppError(401, "UNAUTHORIZED", message);
  }

  static forbidden(message = "当前角色无权执行此操作"): AppError {
    return new AppError(403, "FORBIDDEN", message);
  }

  static notFound(
    code:
      | "WORKSPACE_NOT_FOUND"
      | "BOT_NOT_FOUND"
      | "PROJECT_NOT_FOUND"
      | "TASK_NOT_FOUND"
      | "TIMER_NOT_FOUND"
      | "ACTION_NOT_FOUND"
      | "TODO_NOT_FOUND"
      | "SCOUT_LEASE_NOT_FOUND"
      | "SCOUT_BATCH_NOT_FOUND"
      | "ANNOUNCEMENT_NOT_FOUND"
      | "TABLE_NOT_FOUND"
      | "TABLE_ROW_NOT_FOUND"
      | "BLACKBOARD_ENTRY_NOT_FOUND"
      | "TOPIC_NOT_FOUND"
      | "NODE_NOT_FOUND"
      | "REPO_NOT_FOUND"
      | "MEDIA_NOT_FOUND"
      | "MEMORY_NOT_FOUND"
      | "HANDOFF_NOT_FOUND"
      | "MCP_SERVER_NOT_FOUND"
      | "TOKEN_NOT_FOUND"
      | "ROUTE_NOT_FOUND",
    message: string,
  ): AppError {
    return new AppError(404, code, message);
  }

  static conflict(
    code: "CONFLICT" | "BOT_PAUSED" | "LEASE_EVICTED" | "MERGE_CONFLICT" | "HEAD_MISMATCH",
    message: string,
    details?: unknown,
  ): AppError {
    return new AppError(409, code, message, details);
  }

  static locked(message = "Hub 当前处于紧急锁定状态"): AppError {
    return new AppError(423, "HUB_LOCKED", message);
  }

  static internal(message: string): AppError {
    return new AppError(500, "INTERNAL_ERROR", message);
  }
}

const VALID_REQUEST_ID_RE = /^[A-Za-z0-9._-]{4,64}$/;

export function resolveRequestId(req: Request): string {
  const incoming = req.headers.get("X-Request-Id")?.trim() || req.headers.get("x-request-id")?.trim();
  if (incoming && VALID_REQUEST_ID_RE.test(incoming)) {
    return incoming;
  }
  return `req_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
}

export function apiOk<T>(
  requestId: string,
  data: T,
  init?: { status?: number; headers?: Record<string, string> },
): Response {
  const status = init?.status ?? 200;
  const headers: Record<string, string> = {
    "X-Request-Id": requestId,
    ...(init?.headers ?? {}),
  };
  const body: ApiSuccessEnvelope<T> = {
    ok: true,
    data,
    requestId,
  };
  return Response.json(body, { status, headers });
}

export function apiError(
  requestId: string,
  status: number,
  code: ApiErrorCode,
  message: string,
  details?: unknown,
  extraHeaders?: Record<string, string>,
): Response {
  const body: ApiErrorEnvelope = {
    ok: false,
    error: {
      code,
      message: redactSensitiveText(message, 400),
      ...(details !== undefined ? { details } : {}),
    },
    requestId,
  };
  return Response.json(body, {
    status,
    headers: {
      "X-Request-Id": requestId,
      ...(extraHeaders ?? {}),
    },
  });
}

export function apiErrorFromUnknown(requestId: string, err: unknown): Response {
  if (err instanceof AppError) {
    return apiError(requestId, err.status, err.code, err.message, err.details);
  }
  const msg = err instanceof Error ? err.message : String(err);
  return apiError(requestId, 500, "INTERNAL_ERROR", msg || "服务器内部错误");
}

// ── Request Body Parsing & Validation Helpers ───────────────────────────────

export async function parseJsonObject(req: Request): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = await req.json();
  } catch {
    throw new AppError(400, "INVALID_JSON", "请求体不是合法的 JSON 格式");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AppError(400, "VALIDATION_ERROR", "请求体必须是 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

export function requireNonEmptyString(body: Record<string, unknown>, field: string, label = field): string {
  const val = body[field];
  if (typeof val !== "string" || !val.trim()) {
    throw AppError.badRequest(`${label} 不能为空`, "VALIDATION_ERROR", { field });
  }
  return val.trim();
}

export function optionalString(body: Record<string, unknown>, field: string): string | undefined {
  const val = body[field];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "string") {
    throw AppError.badRequest(`字段 ${field} 必须是字符串`, "VALIDATION_ERROR", { field });
  }
  return val;
}

export function optionalBoolean(body: Record<string, unknown>, field: string): boolean | undefined {
  const val = body[field];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "boolean") {
    throw AppError.badRequest(`字段 ${field} 必须是布尔值`, "VALIDATION_ERROR", { field });
  }
  return val;
}

/**
 * Safely decodes a URI path/query segment, converting malformed percent-encoding
 * (`URIError`) into a unified HTTP 400 `VALIDATION_ERROR` instead of leaking 500.
 */
export function safeDecodeUriComponent(raw: string, field = "path"): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw AppError.badRequest(`URL 参数 ${field} 编码不合法`, "VALIDATION_ERROR", { field });
  }
}

export function optionalNumber(body: Record<string, unknown>, field: string): number | undefined {
  const val = body[field];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw AppError.badRequest(`字段 ${field} 必须是有效数字`, "VALIDATION_ERROR", { field });
  }
  return val;
}

export function optionalStringArray(body: Record<string, unknown>, field: string): string[] | undefined {
  const val = body[field];
  if (val === undefined || val === null) return undefined;
  if (!Array.isArray(val) || !val.every((item) => typeof item === "string")) {
    throw AppError.badRequest(`字段 ${field} 必须是字符串数组`, "VALIDATION_ERROR", { field });
  }
  return val;
}
