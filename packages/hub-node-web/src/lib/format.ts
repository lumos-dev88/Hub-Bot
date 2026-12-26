import type {
  FrameworkId,
  HubUplinkStatus,
  NodeBotStatus,
  NodeMcpServerSpec,
} from "./types";

export function formatUptime(sec?: number): string {
  if (typeof sec !== "number" || !Number.isFinite(sec) || sec < 0) return "—";
  const s = Math.floor(sec);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24}h`;
}

export function formatClockTime(iso?: string, withMs = false): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const base = `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
  if (!withMs) return base;
  const ms = String(date.getMilliseconds()).padStart(3, "0");
  return `${base}.${ms}`;
}

export function formatDateTime(iso?: string): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad2 = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

export function frameworkDisplayLabel(framework: FrameworkId): string {
  switch (framework) {
    case "antigravity":
      return "Antigravity";
    case "opencode":
      return "OpenCode";
    case "custom":
      return "自定义 ACP";
    default:
      return framework;
  }
}

export function botStatusMeta(status: NodeBotStatus): {
  label: string;
  tone: "ok" | "warn" | "err" | "muted";
} {
  switch (status) {
    case "running":
      return { label: "运行中", tone: "ok" };
    case "starting":
      return { label: "启动中", tone: "warn" };
    case "error":
      return { label: "异常", tone: "err" };
    default:
      return { label: "已停止", tone: "muted" };
  }
}

export function uplinkStatusMeta(status: HubUplinkStatus): {
  label: string;
  shortLabel: string;
  tone: "ok" | "warn" | "err" | "muted";
} {
  switch (status) {
    case "connected":
      return { label: "已连接中心 Hub", shortLabel: "中心已连", tone: "ok" };
    case "connecting":
      return { label: "正在连接中心…", shortLabel: "连接中", tone: "warn" };
    case "reconnecting":
      return { label: "中心断线重连中…", shortLabel: "重连中", tone: "warn" };
    case "error":
      return { label: "中心连接异常", shortLabel: "上行异常", tone: "err" };
    default:
      return { label: "独立运行（未启用上行）", shortLabel: "本地独立", tone: "muted" };
  }
}

/**
 * Splits a shell-like argument string into an args array while supporting single/double quotes.
 */
export function parseCommandArgs(input: string): string[] {
  const trimmed = input.trim();
  if (!trimmed) return [];
  const args: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        args.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) args.push(current);
  return args;
}

export function joinCommandArgs(args?: string[]): string {
  if (!args || args.length === 0) return "";
  return args
    .map((arg) => (/\s/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg))
    .join(" ");
}

/**
 * Matches Go `NodeBotRecord.EffectiveSkipPermissions()`: headless edge Bots
 * default to auto-approving ACP tool permissions unless explicitly set to false.
 */
export function effectiveSkipPermissions(skipPermissions?: boolean): boolean {
  return skipPermissions ?? true;
}

/**
 * Returns true if an MCP server URL targets the Hub-managed `/mcp/bots/*` tunnel path.
 */
export function isHubTunnelMcpUrl(url?: string): boolean {
  return typeof url === "string" && url.trim().startsWith("/mcp/bots/");
}

export function hasHubTunnelMcp(mcpServers?: NodeMcpServerSpec[]): boolean {
  return Array.isArray(mcpServers) && mcpServers.some((srv) => isHubTunnelMcpUrl(srv.url));
}
