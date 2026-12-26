/**
 * Hub-Bot — Unified External MCP Server Registry Store (`contract/hub-28-unified-mcp-gateway-v1`)
 *
 * Persists registered external MCP servers (HTTP & Stdio) in
 * `<HUB_DIR>/state/mcp-servers.json` using `0600` atomic writes.
 *
 * Security invariants:
 *   1. Sensitive HTTP `headers` and Stdio `env` values NEVER leave the center Hub:
 *      `toMcpServerView` exposes ONLY `headerKeys`, `envKeys`, `hasSecrets`, and
 *      strips URL userinfo credentials.
 *   2. Pure-read queries (`listServers`, `getServer`) NEVER create files or directories.
 *   3. Every server receives a deterministic, unique safe `slug` (`^[a-z0-9_]{2,20}$`).
 */

import crypto from "node:crypto";
import path from "node:path";
import { readJsonSafeWithQuarantine, writeJsonAtomicSafe } from "../core/atomic-store.js";
import { AppError } from "../core/http.js";
import { createLogger } from "../core/logger.js";

const mcpStoreLogger = createLogger({ module: "mcp-registry" });

export type McpTransportType = "http" | "stdio";
export type McpServerScope = "global" | "workspace";
export type McpMountMode = "selected" | "all";

export interface McpServerRecord {
  id: string;
  slug: string;
  name: string;
  description: string;
  transport: McpTransportType;
  enabled: boolean;
  scope: McpServerScope;
  workspaceId?: string;
  mountMode: McpMountMode;
  timeoutMs: number;
  // HTTP transport
  url?: string;
  headers?: Record<string, string>;
  // Stdio transport
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  // Security whitelist during 423 HUB_LOCKED
  readOnlyTools?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface McpDiscoveredTool {
  name: string;
  namespacedName: string;
  description: string;
}

export interface McpServerRuntimeState {
  status: "idle" | "connected" | "error" | "disabled";
  toolCount: number;
  tools: McpDiscoveredTool[];
  lastCheckedAt?: string;
  lastError?: string;
  lastLatencyMs?: number;
  totalCalls: number;
  totalErrors: number;
  lastCalledAt?: string;
  pid?: number;
}

export interface McpServerView {
  id: string;
  slug: string;
  name: string;
  description: string;
  transport: McpTransportType;
  enabled: boolean;
  scope: McpServerScope;
  workspaceId?: string;
  mountMode: McpMountMode;
  timeoutMs: number;
  url?: string;
  headerKeys: string[];
  command?: string;
  args?: string[];
  cwd?: string;
  envKeys: string[];
  hasSecrets: boolean;
  readOnlyTools: string[];
  createdAt: string;
  updatedAt: string;
  runtime: McpServerRuntimeState;
}

export interface McpServerCreateInput {
  name: string;
  description?: string;
  transport: McpTransportType;
  enabled?: boolean;
  scope?: McpServerScope;
  workspaceId?: string;
  mountMode?: McpMountMode;
  timeoutMs?: number;
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  readOnlyTools?: string[];
}

export interface McpServerUpdateInput {
  name?: string;
  description?: string;
  transport?: McpTransportType;
  enabled?: boolean;
  scope?: McpServerScope;
  workspaceId?: string | null;
  mountMode?: McpMountMode;
  timeoutMs?: number;
  url?: string;
  headers?: Record<string, string>;
  clearHeaderKeys?: string[];
  command?: string;
  args?: string[];
  cwd?: string | null;
  env?: Record<string, string>;
  clearEnvKeys?: string[];
  readOnlyTools?: string[];
}

export const DEFAULT_MCP_TIMEOUT_MS = 30_000;
export const MIN_MCP_TIMEOUT_MS = 2_000;
export const MAX_MCP_TIMEOUT_MS = 120_000;
const VALID_SLUG_RE = /^[a-z0-9_]{2,20}$/;

function isJsonObject(v: unknown): boolean {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function normalizeStringMap(raw: unknown): Record<string, string> | undefined {
  if (!isJsonObject(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!key || typeof v !== "string") continue;
    out[key] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeStringList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.length > 0 ? out : undefined;
}

function normalizeArgsList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.filter((item): item is string => typeof item === "string");
  return out.length > 0 ? out : undefined;
}

export function clampMcpTimeoutMs(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_MCP_TIMEOUT_MS;
  return Math.max(MIN_MCP_TIMEOUT_MS, Math.min(MAX_MCP_TIMEOUT_MS, Math.floor(raw)));
}

export function validateHttpMcpUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw AppError.badRequest("HTTP MCP Server 必须提供 url", "VALIDATION_ERROR", { field: "url" });
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw AppError.badRequest(`非法的 HTTP MCP URL: ${trimmed}`, "VALIDATION_ERROR", {
      field: "url",
    });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw AppError.badRequest("HTTP MCP URL 仅支持 http:// 或 https:// 协议", "VALIDATION_ERROR", {
      field: "url",
    });
  }
  return trimmed;
}

export function sanitizeMcpUrl(rawUrl?: string): { url?: string; hadUserInfo: boolean } {
  if (!rawUrl || !rawUrl.trim()) return { hadUserInfo: false };
  try {
    const parsed = new URL(rawUrl.trim());
    const hadUserInfo = Boolean(parsed.username || parsed.password);
    if (hadUserInfo) {
      parsed.username = "";
      parsed.password = "";
    }
    return { url: parsed.toString(), hadUserInfo };
  } catch {
    return { url: rawUrl.trim(), hadUserInfo: false };
  }
}

/**
 * Generates a deterministic, unique safe slug matching `^[a-z0-9_]{2,20}$`.
 */
export function generateUniqueMcpSlug(name: string, existingSlugs: ReadonlySet<string>): string {
  const ascii = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");

  let base = ascii;
  if (base.length < 2) {
    const hash = crypto.createHash("sha256").update(name.trim() || "mcp", "utf-8").digest("hex");
    base = `srv_${hash.slice(0, 6)}`;
  }
  if (base.length > 20) {
    base = base.slice(0, 20).replace(/_+$/g, "");
    if (base.length < 2) {
      const hash = crypto.createHash("sha256").update(name, "utf-8").digest("hex");
      base = `srv_${hash.slice(0, 6)}`;
    }
  }

  if (!existingSlugs.has(base) && VALID_SLUG_RE.test(base)) {
    return base;
  }

  for (let i = 2; i < 10_000; i++) {
    const suffix = `_${i}`;
    const trimmedBase = base.slice(0, Math.max(1, 20 - suffix.length)).replace(/_+$/g, "") || "s";
    const candidate = `${trimmedBase}${suffix}`;
    if (!existingSlugs.has(candidate) && VALID_SLUG_RE.test(candidate)) {
      return candidate;
    }
  }

  const fallback = `s_${crypto.randomBytes(4).toString("hex")}`;
  return fallback.slice(0, 20);
}

export function createIdleRuntimeState(enabled: boolean): McpServerRuntimeState {
  return {
    status: enabled ? "idle" : "disabled",
    toolCount: 0,
    tools: [],
    totalCalls: 0,
    totalErrors: 0,
  };
}

export function toMcpServerView(
  record: McpServerRecord,
  runtime?: McpServerRuntimeState,
): McpServerView {
  const { url: sanitizedUrl, hadUserInfo } = sanitizeMcpUrl(record.url);
  const headerKeys = record.headers ? Object.keys(record.headers).sort() : [];
  const envKeys = record.env ? Object.keys(record.env).sort() : [];
  const hasSecrets = headerKeys.length > 0 || envKeys.length > 0 || hadUserInfo;

  return {
    id: record.id,
    slug: record.slug,
    name: record.name,
    description: record.description,
    transport: record.transport,
    enabled: record.enabled,
    scope: record.scope,
    ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
    mountMode: record.mountMode,
    timeoutMs: record.timeoutMs,
    ...(sanitizedUrl ? { url: sanitizedUrl } : {}),
    headerKeys,
    ...(record.command ? { command: record.command } : {}),
    ...(record.args ? { args: [...record.args] } : {}),
    ...(record.cwd ? { cwd: record.cwd } : {}),
    envKeys,
    hasSecrets,
    readOnlyTools: [...(record.readOnlyTools ?? [])],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    runtime: runtime ?? createIdleRuntimeState(record.enabled),
  };
}

export interface McpRegistryStoreOptions {
  hubDir: string;
  now?: () => Date;
  hasWorkspace?: (workspaceId: string) => boolean;
}

interface StoredRegistryFile {
  version: 1;
  servers: McpServerRecord[];
}

export class McpRegistryStore {
  readonly filePath: string;
  private readonly nowFn: () => Date;
  private readonly hasWorkspace?: (workspaceId: string) => boolean;

  constructor(opts: McpRegistryStoreOptions) {
    this.filePath = path.join(opts.hubDir, "state", "mcp-servers.json");
    this.nowFn = opts.now ?? (() => new Date());
    this.hasWorkspace = opts.hasWorkspace;
  }

  private normalizeRecord(raw: unknown): McpServerRecord | null {
    if (!isJsonObject(raw)) return null;
    const obj = raw as Record<string, unknown>;
    const id = typeof obj.id === "string" ? obj.id.trim() : "";
    const slug = typeof obj.slug === "string" ? obj.slug.trim() : "";
    const name = typeof obj.name === "string" ? obj.name.trim() : "";
    const transport = obj.transport === "http" || obj.transport === "stdio" ? obj.transport : null;
    if (!id || !slug || !name || !transport) return null;

    const scope: McpServerScope = obj.scope === "workspace" ? "workspace" : "global";
    const workspaceId =
      scope === "workspace" && typeof obj.workspaceId === "string" && obj.workspaceId.trim()
        ? obj.workspaceId.trim()
        : undefined;
    const mountMode: McpMountMode = obj.mountMode === "all" ? "all" : "selected";
    const headers = normalizeStringMap(obj.headers);
    const env = normalizeStringMap(obj.env);
    const args = normalizeArgsList(obj.args);
    const readOnlyTools = normalizeStringList(obj.readOnlyTools);
    const url = typeof obj.url === "string" && obj.url.trim() ? obj.url.trim() : undefined;
    const command =
      typeof obj.command === "string" && obj.command.trim() ? obj.command.trim() : undefined;
    const cwd = typeof obj.cwd === "string" && obj.cwd.trim() ? obj.cwd.trim() : undefined;
    const nowIso = this.nowFn().toISOString();

    return {
      id,
      slug,
      name,
      description: typeof obj.description === "string" ? obj.description.trim() : "",
      transport,
      enabled: obj.enabled !== false,
      scope,
      ...(workspaceId ? { workspaceId } : {}),
      mountMode,
      timeoutMs: clampMcpTimeoutMs(obj.timeoutMs),
      ...(url ? { url } : {}),
      ...(headers ? { headers } : {}),
      ...(command ? { command } : {}),
      ...(args ? { args } : {}),
      ...(cwd ? { cwd } : {}),
      ...(env ? { env } : {}),
      ...(readOnlyTools ? { readOnlyTools } : {}),
      createdAt: typeof obj.createdAt === "string" && obj.createdAt ? obj.createdAt : nowIso,
      updatedAt: typeof obj.updatedAt === "string" && obj.updatedAt ? obj.updatedAt : nowIso,
    };
  }

  private readAll(): McpServerRecord[] {
    const raw = readJsonSafeWithQuarantine<unknown>(this.filePath, null, {
      validate: (v) =>
        Array.isArray(v) || (isJsonObject(v) && Array.isArray((v as StoredRegistryFile).servers)),
      logger: mcpStoreLogger,
    });
    const list = Array.isArray(raw)
      ? raw
      : isJsonObject(raw) && Array.isArray((raw as StoredRegistryFile).servers)
        ? (raw as StoredRegistryFile).servers
        : [];
    const out: McpServerRecord[] = [];
    for (const entry of list) {
      const norm = this.normalizeRecord(entry);
      if (norm) out.push(norm);
    }
    return out;
  }

  private writeAll(servers: McpServerRecord[]): void {
    const payload: StoredRegistryFile = {
      version: 1,
      servers,
    };
    writeJsonAtomicSafe(this.filePath, payload, {
      fileMode: 0o600,
      dirMode: 0o700,
      logger: mcpStoreLogger,
    });
  }

  listServers(): McpServerRecord[] {
    return this.readAll();
  }

  getServer(id: string): McpServerRecord | null {
    const clean = id.trim();
    if (!clean) return null;
    return this.readAll().find((s) => s.id === clean) ?? null;
  }

  createServer(input: McpServerCreateInput): McpServerRecord {
    const name = (input.name ?? "").trim();
    if (!name || name.length > 60) {
      throw AppError.badRequest("MCP Server 名称长度须为 1..60 个字符", "VALIDATION_ERROR", {
        field: "name",
      });
    }
    const description = (input.description ?? "").trim();
    if (description.length > 300) {
      throw AppError.badRequest("MCP Server 简介不能超过 300 个字符", "VALIDATION_ERROR", {
        field: "description",
      });
    }
    if (input.transport !== "http" && input.transport !== "stdio") {
      throw AppError.badRequest("transport 仅支持 http 或 stdio", "VALIDATION_ERROR", {
        field: "transport",
      });
    }

    const scope: McpServerScope = input.scope === "workspace" ? "workspace" : "global";
    const workspaceId = scope === "workspace" ? input.workspaceId?.trim() || "" : undefined;
    if (scope === "workspace") {
      if (!workspaceId) {
        throw AppError.badRequest("scope=workspace 时必须指定 workspaceId", "VALIDATION_ERROR", {
          field: "workspaceId",
        });
      }
      if (this.hasWorkspace && !this.hasWorkspace(workspaceId)) {
        throw AppError.notFound("WORKSPACE_NOT_FOUND", `顶层项目不存在: ${workspaceId}`);
      }
    }

    const mountMode: McpMountMode = input.mountMode === "all" ? "all" : "selected";
    const timeoutMs = clampMcpTimeoutMs(input.timeoutMs);

    let url: string | undefined;
    let headers: Record<string, string> | undefined;
    let command: string | undefined;
    let args: string[] | undefined;
    let cwd: string | undefined;
    let env: Record<string, string> | undefined;

    if (input.transport === "http") {
      url = validateHttpMcpUrl(input.url ?? "");
      headers = normalizeStringMap(input.headers);
    } else {
      command = (input.command ?? "").trim();
      if (!command) {
        throw AppError.badRequest("Stdio MCP Server 必须提供 command", "VALIDATION_ERROR", {
          field: "command",
        });
      }
      args = normalizeArgsList(input.args);
      cwd = input.cwd?.trim() || undefined;
      env = normalizeStringMap(input.env);
    }

    const readOnlyTools = normalizeStringList(input.readOnlyTools);
    const existing = this.readAll();
    const existingSlugs = new Set(existing.map((s) => s.slug));
    const slug = generateUniqueMcpSlug(name, existingSlugs);
    const nowIso = this.nowFn().toISOString();
    const id = `mcp-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;

    const record: McpServerRecord = {
      id,
      slug,
      name,
      description,
      transport: input.transport,
      enabled: input.enabled !== false,
      scope,
      ...(workspaceId ? { workspaceId } : {}),
      mountMode,
      timeoutMs,
      ...(url ? { url } : {}),
      ...(headers ? { headers } : {}),
      ...(command ? { command } : {}),
      ...(args ? { args } : {}),
      ...(cwd ? { cwd } : {}),
      ...(env ? { env } : {}),
      ...(readOnlyTools ? { readOnlyTools } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.writeAll([...existing, record]);
    mcpStoreLogger.info("已注册外部 MCP Server", {
      serverId: record.id,
      slug: record.slug,
      transport: record.transport,
      scope: record.scope,
    });
    return record;
  }

  updateServer(id: string, patch: McpServerUpdateInput): McpServerRecord {
    const cleanId = id.trim();
    const all = this.readAll();
    const idx = all.findIndex((s) => s.id === cleanId);
    if (idx === -1) {
      throw AppError.notFound("MCP_SERVER_NOT_FOUND", `外部 MCP Server 不存在: ${cleanId}`);
    }
    const cur = all[idx]!;

    const nextName = patch.name !== undefined ? patch.name.trim() : cur.name;
    if (!nextName || nextName.length > 60) {
      throw AppError.badRequest("MCP Server 名称长度须为 1..60 个字符", "VALIDATION_ERROR", {
        field: "name",
      });
    }
    const nextDescription =
      patch.description !== undefined ? patch.description.trim() : cur.description;
    if (nextDescription.length > 300) {
      throw AppError.badRequest("MCP Server 简介不能超过 300 个字符", "VALIDATION_ERROR", {
        field: "description",
      });
    }

    const nextTransport: McpTransportType = patch.transport ?? cur.transport;
    if (nextTransport !== "http" && nextTransport !== "stdio") {
      throw AppError.badRequest("transport 仅支持 http 或 stdio", "VALIDATION_ERROR", {
        field: "transport",
      });
    }

    const nextScope: McpServerScope = patch.scope ?? cur.scope;
    const nextWorkspaceId =
      nextScope === "workspace"
        ? (patch.workspaceId !== undefined ? (patch.workspaceId ?? "").trim() : cur.workspaceId ?? "")
        : undefined;
    if (nextScope === "workspace") {
      if (!nextWorkspaceId) {
        throw AppError.badRequest("scope=workspace 时必须指定 workspaceId", "VALIDATION_ERROR", {
          field: "workspaceId",
        });
      }
      if (this.hasWorkspace && !this.hasWorkspace(nextWorkspaceId)) {
        throw AppError.notFound("WORKSPACE_NOT_FOUND", `顶层项目不存在: ${nextWorkspaceId}`);
      }
    }

    const nextMountMode: McpMountMode = patch.mountMode ?? cur.mountMode;
    const nextTimeoutMs =
      patch.timeoutMs !== undefined ? clampMcpTimeoutMs(patch.timeoutMs) : cur.timeoutMs;
    const nextEnabled = patch.enabled !== undefined ? patch.enabled : cur.enabled;

    // Incremental merge for headers & env with explicit clearHeaderKeys / clearEnvKeys
    let nextHeaders: Record<string, string> | undefined = cur.headers ? { ...cur.headers } : undefined;
    if (patch.clearHeaderKeys && nextHeaders) {
      for (const key of patch.clearHeaderKeys) {
        delete nextHeaders[key.trim()];
      }
    }
    if (patch.headers) {
      nextHeaders = { ...(nextHeaders ?? {}) };
      for (const [k, v] of Object.entries(patch.headers)) {
        const key = k.trim();
        if (!key || typeof v !== "string") continue;
        nextHeaders[key] = v;
      }
    }
    if (nextHeaders && Object.keys(nextHeaders).length === 0) nextHeaders = undefined;

    let nextEnv: Record<string, string> | undefined = cur.env ? { ...cur.env } : undefined;
    if (patch.clearEnvKeys && nextEnv) {
      for (const key of patch.clearEnvKeys) {
        delete nextEnv[key.trim()];
      }
    }
    if (patch.env) {
      nextEnv = { ...(nextEnv ?? {}) };
      for (const [k, v] of Object.entries(patch.env)) {
        const key = k.trim();
        if (!key || typeof v !== "string") continue;
        nextEnv[key] = v;
      }
    }
    if (nextEnv && Object.keys(nextEnv).length === 0) nextEnv = undefined;

    let nextUrl = patch.url !== undefined ? patch.url.trim() : cur.url;
    let nextCommand = patch.command !== undefined ? patch.command.trim() : cur.command;
    let nextArgs = patch.args !== undefined ? normalizeArgsList(patch.args) : cur.args;
    let nextCwd =
      patch.cwd !== undefined
        ? patch.cwd === null
          ? undefined
          : patch.cwd.trim() || undefined
        : cur.cwd;

    if (nextTransport === "http") {
      nextUrl = validateHttpMcpUrl(nextUrl ?? "");
      nextCommand = undefined;
      nextArgs = undefined;
      nextCwd = undefined;
      nextEnv = undefined;
    } else {
      if (!nextCommand) {
        throw AppError.badRequest("Stdio MCP Server 必须提供 command", "VALIDATION_ERROR", {
          field: "command",
        });
      }
      nextUrl = undefined;
      nextHeaders = undefined;
    }

    const nextReadOnlyTools =
      patch.readOnlyTools !== undefined
        ? normalizeStringList(patch.readOnlyTools)
        : cur.readOnlyTools;

    const updated: McpServerRecord = {
      id: cur.id,
      slug: cur.slug,
      name: nextName,
      description: nextDescription,
      transport: nextTransport,
      enabled: nextEnabled,
      scope: nextScope,
      ...(nextWorkspaceId ? { workspaceId: nextWorkspaceId } : {}),
      mountMode: nextMountMode,
      timeoutMs: nextTimeoutMs,
      ...(nextUrl ? { url: nextUrl } : {}),
      ...(nextHeaders ? { headers: nextHeaders } : {}),
      ...(nextCommand ? { command: nextCommand } : {}),
      ...(nextArgs ? { args: nextArgs } : {}),
      ...(nextCwd ? { cwd: nextCwd } : {}),
      ...(nextEnv ? { env: nextEnv } : {}),
      ...(nextReadOnlyTools ? { readOnlyTools: nextReadOnlyTools } : {}),
      createdAt: cur.createdAt,
      updatedAt: this.nowFn().toISOString(),
    };

    all[idx] = updated;
    this.writeAll(all);
    return updated;
  }

  deleteServer(id: string): McpServerRecord | null {
    const cleanId = id.trim();
    const all = this.readAll();
    const hit = all.find((s) => s.id === cleanId);
    if (!hit) return null;
    this.writeAll(all.filter((s) => s.id !== cleanId));
    mcpStoreLogger.info("已删除外部 MCP Server", { serverId: hit.id, slug: hit.slug });
    return hit;
  }
}
