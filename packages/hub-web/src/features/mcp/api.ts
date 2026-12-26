/**
 * Hub-Bot Web — Unified MCP Server Gateway REST Client (`contract/hub-28-unified-mcp-gateway-v1`)
 *
 * All responses unwrap unified `ApiEnvelope` (`unwrapApiResponse`).
 * Sensitive HTTP `headers` and Stdio `env` values are write-only; REST views
 * expose only redacted key names (`headerKeys` / `envKeys`) and `hasSecrets`.
 */

import {
  apiUrl,
  authHeaders,
  credentialsMode,
  unwrapApiResponse,
} from "@/lib/auth-api";

export type McpTransportType = "http" | "stdio";
export type McpServerScope = "global" | "workspace";
export type McpMountMode = "selected" | "all";
export type McpServerRuntimeStatus = "idle" | "connected" | "error" | "disabled";

export interface McpDiscoveredTool {
  name: string;
  namespacedName: string;
  description: string;
}

export interface McpServerRuntimeState {
  status: McpServerRuntimeStatus;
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

export interface McpBuiltinInfo {
  id: string;
  name: string;
  transport: "builtin";
  enabled: boolean;
}

export interface McpGatewayStats {
  total: number;
  enabled: number;
  connected: number;
  totalExternalTools: number;
  totalCalls: number;
  totalErrors: number;
}

export interface ListMcpServersResponse {
  builtin: McpBuiltinInfo;
  servers: McpServerView[];
  stats: McpGatewayStats;
}

export interface CreateMcpServerInput {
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

export interface UpdateMcpServerInput {
  name?: string;
  description?: string;
  transport?: McpTransportType;
  enabled?: boolean;
  scope?: McpServerScope;
  workspaceId?: string;
  mountMode?: McpMountMode;
  timeoutMs?: number;
  url?: string;
  headers?: Record<string, string>;
  clearHeaderKeys?: string[];
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  clearEnvKeys?: string[];
  readOnlyTools?: string[];
}

export interface TestMcpServerResponse {
  ok: boolean;
  latencyMs: number;
  tools: McpDiscoveredTool[];
  error?: string;
  server: McpServerView;
}

export interface FetchMcpServerToolsResponse {
  serverId: string;
  tools: McpDiscoveredTool[];
  lastCheckedAt?: string;
  lastError?: string;
}

export interface BotMcpToolsResponse {
  botId: string;
  groups: Array<{
    id: string;
    label: string;
    enabled: boolean;
    toolCount: number;
  }>;
  externalServers: Array<{
    id: string;
    name: string;
    slug: string;
    status: McpServerRuntimeStatus;
    toolCount: number;
    tools: McpDiscoveredTool[];
  }>;
  totalTools: number;
}

// ── Pure Form Parsing Helpers (Write-Only Secrets & Whitelists) ─────────────

/**
 * Parses `Key: Value` lines into a headers map. Ignores blank lines and `#` comments.
 */
export function parseHeaderLines(raw: string): {
  headers: Record<string, string>;
  error?: string;
} {
  const headers: Record<string, string> = {};
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx <= 0) {
      return { headers: {}, error: `第 ${i + 1} 行 Header 格式无效，请使用「Key: Value」` };
    }
    const key = trimmed.slice(0, colonIdx).trim();
    const val = trimmed.slice(colonIdx + 1).trim();
    if (!key) {
      return { headers: {}, error: `第 ${i + 1} 行 Header 名称不能为空` };
    }
    headers[key] = val;
  }
  return { headers };
}

/**
 * Parses `KEY=VALUE` lines into an env map. Ignores blank lines and `#` comments.
 */
export function parseEnvLines(raw: string): {
  env: Record<string, string>;
  error?: string;
} {
  const env: Record<string, string> = {};
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) {
      return { env: {}, error: `第 ${i + 1} 行环境变量格式无效，请使用「KEY=VALUE」` };
    }
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      return { env: {}, error: `第 ${i + 1} 行环境变量名「${key}」不合法` };
    }
    env[key] = val;
  }
  return { env };
}

export const DEFAULT_MCP_TIMEOUT_MS = 30_000;

/**
 * Parses comma / newline / semicolon separated read-only tool names into a unique array.
 */
export function parseReadOnlyToolsInput(raw: string): string[] {
  const items = raw
    .split(/[\n,，;；]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return Array.from(new Set(items));
}

/**
 * Counts how many non-default / populated advanced MCP Server settings are present
 * so the collapsed "高级设置" disclosure can surface an accurate badge.
 */
export function countMcpAdvancedCustomizations(params: {
  transport: McpTransportType;
  mountMode: McpMountMode;
  scope: McpServerScope;
  timeoutMsText: string;
  readOnlyToolsInput: string;
  existingHeaderKeys?: readonly string[];
  clearedHeaderKeys?: readonly string[];
  headersInput?: string;
  argsInput?: string;
  cwd?: string;
  existingEnvKeys?: readonly string[];
  clearedEnvKeys?: readonly string[];
  envInput?: string;
}): number {
  let count = 0;

  if (params.transport === "http") {
    const remainingHeaders = (params.existingHeaderKeys ?? []).filter(
      (k) => !(params.clearedHeaderKeys ?? []).includes(k),
    );
    if (remainingHeaders.length > 0 || Boolean(params.headersInput?.trim())) {
      count += 1;
    }
  } else {
    if (params.argsInput?.trim()) count += 1;
    if (params.cwd?.trim()) count += 1;
    const remainingEnvs = (params.existingEnvKeys ?? []).filter(
      (k) => !(params.clearedEnvKeys ?? []).includes(k),
    );
    if (remainingEnvs.length > 0 || Boolean(params.envInput?.trim())) {
      count += 1;
    }
  }

  if (params.mountMode !== "selected") count += 1;
  if (params.scope !== "global") count += 1;
  const trimmedTimeout = params.timeoutMsText.trim();
  const parsedTimeout = Number(trimmedTimeout);
  if (
    trimmedTimeout.length > 0 &&
    (!Number.isFinite(parsedTimeout) || parsedTimeout !== DEFAULT_MCP_TIMEOUT_MS)
  ) {
    count += 1;
  }
  if (parseReadOnlyToolsInput(params.readOnlyToolsInput).length > 0) {
    count += 1;
  }
  return count;
}

// ── REST API Functions ──────────────────────────────────────────────────────

export async function fetchMcpServers(): Promise<ListMcpServersResponse> {
  const res = await fetch(apiUrl("/mcp/servers"), {
    credentials: credentialsMode(),
    headers: authHeaders(),
  });
  return unwrapApiResponse<ListMcpServersResponse>(res);
}

export async function createMcpServer(
  input: CreateMcpServerInput,
): Promise<{ server: McpServerView }> {
  const res = await fetch(apiUrl("/mcp/servers"), {
    method: "POST",
    credentials: credentialsMode(),
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(input),
  });
  return unwrapApiResponse<{ server: McpServerView }>(res);
}

export async function updateMcpServer(
  id: string,
  patch: UpdateMcpServerInput,
): Promise<{ server: McpServerView }> {
  const res = await fetch(apiUrl(`/mcp/servers/${encodeURIComponent(id)}`), {
    method: "PATCH",
    credentials: credentialsMode(),
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(patch),
  });
  return unwrapApiResponse<{ server: McpServerView }>(res);
}

export async function deleteMcpServer(
  id: string,
): Promise<{ deleted: true; id: string }> {
  const res = await fetch(apiUrl(`/mcp/servers/${encodeURIComponent(id)}`), {
    method: "DELETE",
    credentials: credentialsMode(),
    headers: authHeaders(),
  });
  return unwrapApiResponse<{ deleted: true; id: string }>(res);
}

export async function testMcpServer(id: string): Promise<TestMcpServerResponse> {
  const res = await fetch(apiUrl(`/mcp/servers/${encodeURIComponent(id)}/test`), {
    method: "POST",
    credentials: credentialsMode(),
    headers: authHeaders(),
  });
  return unwrapApiResponse<TestMcpServerResponse>(res);
}

export async function fetchMcpServerTools(
  id: string,
  opts?: { refresh?: boolean },
): Promise<FetchMcpServerToolsResponse> {
  const qs = opts?.refresh ? "?refresh=1" : "";
  const res = await fetch(
    apiUrl(`/mcp/servers/${encodeURIComponent(id)}/tools${qs}`),
    {
      credentials: credentialsMode(),
      headers: authHeaders(),
    },
  );
  return unwrapApiResponse<FetchMcpServerToolsResponse>(res);
}

export async function fetchBotMcpTools(botId: string): Promise<BotMcpToolsResponse> {
  const res = await fetch(
    apiUrl(`/bots/${encodeURIComponent(botId)}/mcp-tools`),
    {
      credentials: credentialsMode(),
      headers: authHeaders(),
    },
  );
  return unwrapApiResponse<BotMcpToolsResponse>(res);
}
