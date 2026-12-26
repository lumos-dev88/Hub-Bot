/**
 * Hub-Bot — Edge Node Scout Tool Backend (`contract/hub-29-edge-scout-v1`)
 *
 * Bridges the center Hub's LLM Scout brain (`ScoutRunner`) to an edge device's
 * read-only file RPCs (`list_files`, `grep_files`, `read_file`) over `/ws/node`.
 *
 * Key invariants:
 *   1. LLM API keys, concurrency gates, prompt-cache lanes & circuit breakers stay 100%
 *      in the center Hub.
 *   2. Strict path normalization (`normalizeEdgeSubPath`): strips matching Windows/POSIX
 *      `workingDir` prefixes (case-insensitive Windows drive letters), rejects `..` escape
 *      segments and out-of-root absolute paths with `403 FORBIDDEN`.
 *   3. Fail-fast offline check: throws `503 NODE_OFFLINE` BEFORE lease allocation.
 *   4. Output formats (`list_tree`, `find_files`, `relPath:L<n>:`, `# path (L...-L... / total ...)`)
 *      match local `ScoutRunner` tools verbatim.
 */

import { AppError } from "../core/http.js";
import type { EdgeNodeRegistry } from "../nodes/registry.js";
import { globToRegExp, type ScoutToolBackend } from "./scout-runner.js";

const MAX_LIST_TREE_ENTRIES = 200;
const MAX_FIND_FILES_RESULTS = 100;
const MAX_GREP_MATCHES = 150;
const MAX_READ_SLICE_LINES = 250;
const DEFAULT_EDGE_SCOUT_RPC_TIMEOUT_MS = 15_000;

interface EdgeFileEntry {
  path: string;
  name: string;
  isDir: boolean;
  sizeBytes?: number;
}

interface EdgeListFilesResult {
  botId?: string;
  root?: string;
  entries?: EdgeFileEntry[];
  truncated?: boolean;
}

interface EdgeGrepMatch {
  path: string;
  line: number;
  text: string;
}

interface EdgeGrepFilesResult {
  botId?: string;
  query?: string;
  matches?: EdgeGrepMatch[];
  truncated?: boolean;
}

interface EdgeReadFileResult {
  botId?: string;
  path?: string;
  content?: string;
  totalLines?: number;
  startLine?: number;
  endLine?: number;
  truncated?: boolean;
  binary?: boolean;
}

function toPosixSlashes(raw: string): string {
  return raw.replace(/\\/g, "/");
}

function isWindowsDriveAbsolute(p: string): boolean {
  return /^[a-zA-Z]:(\/|$)/.test(p);
}

function isAbsoluteRemotePath(p: string): boolean {
  return p.startsWith("/") || p.startsWith("//") || isWindowsDriveAbsolute(p);
}

function stripTrailingSlashes(p: string): string {
  if (p === "/" || /^[a-zA-Z]:\/$/.test(p)) return p;
  return p.replace(/\/+$/, "");
}

function stripMatchingWorkingDir(
  candidatePosix: string,
  workingDirRaw?: string,
): string | null {
  const wdTrim = (workingDirRaw ?? "").trim();
  if (!wdTrim) return null;
  const wdPosix = stripTrailingSlashes(toPosixSlashes(wdTrim));
  const candClean = stripTrailingSlashes(candidatePosix);

  if (isWindowsDriveAbsolute(wdPosix)) {
    if (!isWindowsDriveAbsolute(candClean)) return null;
    const wdLower = wdPosix.toLowerCase();
    const candLower = candClean.toLowerCase();
    if (candLower === wdLower) return "";
    const prefix = wdLower.endsWith("/") ? wdLower : `${wdLower}/`;
    if (candLower.startsWith(prefix)) {
      return candClean.slice(prefix.length);
    }
    return null;
  }

  if (wdPosix.startsWith("/")) {
    if (!candClean.startsWith("/")) return null;
    if (candClean === wdPosix) return "";
    const prefix = wdPosix === "/" ? "/" : `${wdPosix}/`;
    if (candClean.startsWith(prefix)) {
      return candClean.slice(prefix.length);
    }
    return null;
  }

  return null;
}

function validateAndCleanRelativeSegments(relPosix: string, rawInput: string): string {
  const parts = relPosix.split("/");
  const clean: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      throw AppError.forbidden(`禁止路径穿越逃逸（包含 '..'）: ${rawInput}`);
    }
    clean.push(part);
  }
  return clean.join("/");
}

/**
 * Normalizes a remote edge path into a clean POSIX relative path inside `workingDir`
 * (and inside optional `baseSubDir`).
 *
 * - Accepts `""` / `"."` / relative paths (`"src/app"` / `"src\\app"`).
 * - Automatically strips matching Windows or POSIX `workingDir` prefixes
 *   (case-insensitive on Windows drive paths).
 * - Rejects `..` escape segments and out-of-root absolute paths with `403 FORBIDDEN`.
 */
export function normalizeEdgeSubPath(
  rawPath?: string,
  workingDir?: string,
  baseSubDir?: string,
): string {
  const normalizedBase =
    baseSubDir !== undefined && baseSubDir.trim() && baseSubDir.trim() !== "."
      ? normalizeEdgeSubPath(baseSubDir, workingDir)
      : "";

  const trimmed = (rawPath ?? "").trim();
  if (!trimmed || trimmed === "." || trimmed === "./" || trimmed === ".\\") {
    return normalizedBase;
  }
  if (trimmed.includes("\0")) {
    throw AppError.forbidden("路径包含非法空字节");
  }

  const posix = toPosixSlashes(trimmed);

  if (isAbsoluteRemotePath(posix)) {
    const stripped = stripMatchingWorkingDir(posix, workingDir);
    if (stripped === null) {
      throw AppError.forbidden(`路径越界，不在边缘 Bot 工作目录内: ${trimmed}`);
    }
    const cleanRel = validateAndCleanRelativeSegments(stripped, trimmed);
    if (normalizedBase) {
      if (cleanRel === normalizedBase || cleanRel.startsWith(`${normalizedBase}/`)) {
        return cleanRel;
      }
      throw AppError.forbidden(`路径越界，不在限定的子目录 (${normalizedBase}) 内: ${trimmed}`);
    }
    return cleanRel;
  }

  const cleanRel = validateAndCleanRelativeSegments(posix, trimmed);
  if (!normalizedBase) return cleanRel;
  if (!cleanRel) return normalizedBase;
  return `${normalizedBase}/${cleanRel}`;
}

function normalizeEntryRelPath(entryPath: string, scopeRelPath: string): string {
  const clean = toPosixSlashes(entryPath.trim()).replace(/^\/+/, "").replace(/\/+$/, "");
  if (!scopeRelPath) return clean;
  const prefix = `${scopeRelPath}/`;
  if (clean.startsWith(prefix)) {
    return clean.slice(prefix.length);
  }
  return clean;
}

function formatEdgeTree(entries: EdgeFileEntry[], scopeRelPath: string, remoteTruncated: boolean): string {
  if (entries.length === 0) return "(空目录)";

  const normalized = entries
    .map((e) => {
      const rel = normalizeEntryRelPath(e.path || e.name, scopeRelPath);
      const segments = rel ? rel.split("/").filter(Boolean) : [e.name];
      const depth = Math.max(0, segments.length - 1);
      const displayName = segments[segments.length - 1] || e.name;
      return {
        rel,
        depth,
        displayName,
        isDir: Boolean(e.isDir),
      };
    })
    .filter((item) => Boolean(item.displayName));

  if (normalized.length === 0) return "(空目录)";

  const lines: string[] = [];
  let truncated = false;
  for (const item of normalized) {
    if (lines.length >= MAX_LIST_TREE_ENTRIES) {
      truncated = true;
      break;
    }
    lines.push(`${"  ".repeat(item.depth)}${item.displayName}${item.isDir ? "/" : ""}`);
  }

  if (truncated || remoteTruncated) {
    lines.push(`... [已达上限 ${MAX_LIST_TREE_ENTRIES} 项，请缩小 path 或 max_depth]`);
  }
  return lines.join("\n");
}

export interface EdgeNodeScoutBackendOptions {
  edgeNodes: EdgeNodeRegistry;
  nodeKey: string;
  remoteBotId: string;
  workingDir?: string;
  baseSubDir?: string;
  rpcTimeoutMs?: number;
}

export function createEdgeNodeScoutBackend(opts: EdgeNodeScoutBackendOptions): ScoutToolBackend {
  const nodeView = opts.edgeNodes.getNodeView(opts.nodeKey);
  if (!nodeView) {
    throw AppError.notFound("NODE_NOT_FOUND", `边缘节点不存在: ${opts.nodeKey}`);
  }
  if (!nodeView.online) {
    throw new AppError(
      503,
      "NODE_OFFLINE",
      `边缘节点「${nodeView.name || nodeView.label}」当前不在线，无法执行并发快筛`,
    );
  }

  const remoteBotId = opts.remoteBotId.trim();
  if (!remoteBotId) {
    throw AppError.badRequest("remoteBotId 不能为空", "VALIDATION_ERROR", {
      field: "remoteBotId",
    });
  }

  const pairingId = nodeView.pairingId;
  const matchedRemote = nodeView.bots.find((b) => b.bot?.id === remoteBotId);
  const effectiveWorkingDir = opts.workingDir?.trim() || matchedRemote?.bot?.workingDir?.trim() || "";
  const normalizedBase = normalizeEdgeSubPath(opts.baseSubDir, effectiveWorkingDir);
  const rpcTimeoutMs = Math.max(1_000, Math.floor(opts.rpcTimeoutMs ?? DEFAULT_EDGE_SCOUT_RPC_TIMEOUT_MS));
  const rootLabel = `edge:${pairingId}:${remoteBotId}${normalizedBase ? `/${normalizedBase}` : ""}`;

  return {
    rootLabel,

    async listTree(args) {
      const relPath = normalizeEdgeSubPath(args.path, effectiveWorkingDir, normalizedBase);
      const maxDepth = Math.max(1, Math.min(6, Math.floor(args.max_depth ?? 3)));
      const res = await opts.edgeNodes.callRpc<EdgeListFilesResult>(
        pairingId,
        "list_files",
        {
          botId: remoteBotId,
          ...(relPath ? { path: relPath } : {}),
          maxDepth,
        },
        rpcTimeoutMs,
      );
      const entries = Array.isArray(res?.entries) ? res.entries : [];
      return formatEdgeTree(entries, relPath, Boolean(res?.truncated));
    },

    async findFiles(args) {
      const rawPattern = (args.pattern ?? "").trim();
      if (!rawPattern) {
        throw AppError.badRequest("find_files 缺少 pattern 参数");
      }
      const relPath = normalizeEdgeSubPath(args.path, effectiveWorkingDir, normalizedBase);
      const res = await opts.edgeNodes.callRpc<EdgeListFilesResult>(
        pairingId,
        "list_files",
        {
          botId: remoteBotId,
          ...(relPath ? { path: relPath } : {}),
          maxDepth: 6,
        },
        rpcTimeoutMs,
      );
      const entries = Array.isArray(res?.entries) ? res.entries : [];
      const hasGlob = /[*?]/.test(rawPattern);
      const regex = hasGlob ? globToRegExp(rawPattern) : null;
      const lowerNeedle = rawPattern.toLowerCase();

      const matches: string[] = [];
      let capReached = false;
      for (const entry of entries) {
        if (entry.isDir) continue;
        const rel = normalizeEntryRelPath(entry.path || entry.name, relPath);
        const name = entry.name || rel.split("/").pop() || rel;
        const matched = regex
          ? regex.test(rel) || regex.test(name)
          : rel.toLowerCase().includes(lowerNeedle) || name.toLowerCase().includes(lowerNeedle);
        if (matched) {
          if (matches.length >= MAX_FIND_FILES_RESULTS) {
            capReached = true;
            break;
          }
          matches.push(rel);
        }
      }

      if (matches.length === 0) {
        return res?.truncated
          ? "(未找到匹配文件；注：远端目录树已截断，建议缩小 path 后重试)"
          : "(未找到匹配文件)";
      }
      if (capReached) {
        matches.push(`... [已达上限 ${MAX_FIND_FILES_RESULTS} 项]`);
      } else if (res?.truncated) {
        matches.push("... [注：远端 list_files 返回已截断，可能仍有更深或更多未列出文件]");
      }
      return matches.join("\n");
    },

    async grepCode(args) {
      const pattern = (args.pattern ?? "").trim();
      if (!pattern) {
        throw AppError.badRequest("grep_code 缺少 pattern 参数");
      }
      const relPath = normalizeEdgeSubPath(args.path, effectiveWorkingDir, normalizedBase);
      const maxMatches = Math.max(1, Math.min(MAX_GREP_MATCHES, Math.floor(args.max_matches ?? 80)));
      const res = await opts.edgeNodes.callRpc<EdgeGrepFilesResult>(
        pairingId,
        "grep_files",
        {
          botId: remoteBotId,
          query: pattern,
          ...(relPath ? { path: relPath } : {}),
          maxResults: maxMatches,
        },
        rpcTimeoutMs,
      );

      const rawMatches = Array.isArray(res?.matches) ? res.matches : [];
      const globRe = args.glob?.trim() ? globToRegExp(args.glob.trim()) : null;
      const lines: string[] = [];
      let truncated = false;

      for (const m of rawMatches) {
        const fileRel = toPosixSlashes((m.path ?? "").trim()).replace(/^\/+/, "");
        const baseName = fileRel.split("/").pop() || fileRel;
        if (globRe && !globRe.test(fileRel) && !globRe.test(baseName)) {
          continue;
        }
        if (lines.length >= maxMatches) {
          truncated = true;
          break;
        }
        const lineNo = typeof m.line === "number" && m.line > 0 ? Math.floor(m.line) : 1;
        const text = typeof m.text === "string" ? m.text.slice(0, 300) : "";
        lines.push(`${fileRel}:L${lineNo}: ${text}`);
      }

      if (lines.length === 0) return "(无匹配结果)";
      if (truncated || res?.truncated) {
        lines.push(`... [已达上限 ${maxMatches} 条匹配]`);
      }
      return lines.join("\n");
    },

    async readSlice(args) {
      const rawPath = (args.path ?? "").trim();
      if (!rawPath) {
        throw AppError.badRequest("read_slice 缺少 path 参数");
      }
      const relPath = normalizeEdgeSubPath(rawPath, effectiveWorkingDir, normalizedBase);
      if (!relPath) {
        throw AppError.badRequest(`read_slice 必须指定具体文件路径: ${rawPath}`);
      }
      const startLine = Math.max(1, Math.floor(args.start_line ?? 1));
      const requestedEnd =
        args.end_line !== undefined ? Math.floor(args.end_line) : startLine + MAX_READ_SLICE_LINES - 1;
      const endLine = Math.max(
        startLine,
        Math.min(requestedEnd, startLine + MAX_READ_SLICE_LINES - 1),
      );

      const res = await opts.edgeNodes.callRpc<EdgeReadFileResult>(
        pairingId,
        "read_file",
        {
          botId: remoteBotId,
          path: relPath,
          startLine,
          endLine,
        },
        rpcTimeoutMs,
      );

      if (res?.binary) {
        throw AppError.badRequest(`不支持读取二进制文件: ${relPath}`);
      }

      const content = typeof res?.content === "string" ? res.content : "";
      const rawLines = content.length > 0 ? content.split(/\r?\n/) : [];
      const actualStart =
        typeof res?.startLine === "number" && res.startLine >= 1
          ? Math.floor(res.startLine)
          : startLine;
      const totalLines =
        typeof res?.totalLines === "number" && res.totalLines >= 0
          ? Math.floor(res.totalLines)
          : actualStart + Math.max(0, rawLines.length - 1);
      const actualEnd =
        typeof res?.endLine === "number" && res.endLine >= actualStart
          ? Math.floor(res.endLine)
          : rawLines.length > 0
            ? actualStart + rawLines.length - 1
            : actualStart;

      const out: string[] = [`# ${relPath} (L${actualStart}-L${actualEnd} / total ${totalLines})`];
      for (let i = 0; i < rawLines.length; i++) {
        out.push(`L${actualStart + i}: ${rawLines[i] ?? ""}`);
      }
      return out.join("\n");
    },
  };
}
