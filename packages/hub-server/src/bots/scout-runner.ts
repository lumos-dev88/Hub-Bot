/**
 * Hub-Bot — Built-in Sandboxed Read-Only Code Scout Runner
 *
 * Security & correctness invariants:
 *   - ZERO write tools, ZERO bash/shell execution
 *   - Path sandbox (`resolveScoutPath`): lexical + `fs.realpathSync` symlink escape defense
 *     + `forbiddenRoots` rejection (e.g. `<HUB_DIR>`)
 *   - 4 read-only tools (`list_tree`, `find_files`, `grep_code` rg->JS fallback, `read_slice` with `L<n>:`) + `finish`
 *   - Native Bun `fetch` (injectable `fetchImpl`), `user: laneId` + optional `laneHeader`,
 *     lossless copy-based Anthropic 4-breakpoint Prompt-Cache injection, `reasoning_content` preservation,
 *     real `usage.prompt_tokens` + 6 cached-token aliases, bounded retry for network/429/502/503/504,
 *     parallel multi-tool execution, consecutive repeat detection (3/5/8 + maxRepeat hard stop)
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { AppError } from "../core/http.js";
import { createLogger, redactSensitiveText } from "../core/logger.js";
import type { ScoutProviderConfig } from "./scout-config.js";
import type { ScoutChatMessage, ScoutToolCallMessage } from "./scout-pool.js";

const scoutLogger = createLogger({ module: "scout" });

export type ScoutFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  "coverage",
  ".turbo",
]);

const MAX_LIST_TREE_ENTRIES = 200;
const MAX_FIND_FILES_RESULTS = 100;
const MAX_GREP_MATCHES = 150;
const MAX_READ_SLICE_LINES = 250;
const MAX_FINAL_SUMMARY_CHARS = 8_000;
const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);
const MAX_HTTP_RETRIES = 2;

// ── 1. Path Sandbox (Lexical + Realpath + Forbidden Roots) ──────────────────

function resolveRealpathOrNearestAncestor(targetPath: string): string {
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync(abs);
  } catch {
    // Walk up until an existing ancestor is found, resolve its realpath, then re-append tail
    const tail: string[] = [];
    let cur = abs;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) {
        return abs;
      }
      tail.unshift(path.basename(cur));
      cur = parent;
      try {
        const realParent = fs.realpathSync(cur);
        return path.join(realParent, ...tail);
      } catch {
        // continue walking up
      }
    }
  }
}

function isPathInsideRoot(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

export function resolveScoutPath(
  allowedRoots: string[],
  targetPath?: string,
  forbiddenRoots: string[] = [],
): string {
  if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) {
    throw AppError.forbidden("当前快筛任务未配置允许访问的工作目录");
  }

  const lexicalAllowed = allowedRoots
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => path.resolve(r));

  const realAllowed = lexicalAllowed.map((r) => resolveRealpathOrNearestAncestor(r));

  if (realAllowed.length === 0) {
    throw AppError.forbidden("当前快筛任务未配置有效的只读工作目录");
  }

  const lexicalForbidden = forbiddenRoots
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => path.resolve(r));
  const realForbidden = lexicalForbidden.map((r) => resolveRealpathOrNearestAncestor(r));

  const trimmed = (targetPath ?? "").trim();
  const lexicalCandidate =
    !trimmed || trimmed === "."
      ? realAllowed[0]!
      : path.isAbsolute(trimmed)
        ? path.resolve(trimmed)
        : path.resolve(realAllowed[0]!, trimmed);

  // Dual verification: lexical candidate (against raw or real allowed roots so OS temp symlinks
  // like macOS /var -> /private/var work cleanly) + realpath (catches symlink escapes)
  const realCandidate = resolveRealpathOrNearestAncestor(lexicalCandidate);

  for (let i = 0; i < realForbidden.length; i++) {
    const fReal = realForbidden[i]!;
    const fLex = lexicalForbidden[i]!;
    if (
      isPathInsideRoot(lexicalCandidate, fLex) ||
      isPathInsideRoot(lexicalCandidate, fReal) ||
      isPathInsideRoot(realCandidate, fReal)
    ) {
      throw AppError.forbidden(`路径命中禁止访问的敏感目录: ${trimmed || realCandidate}`);
    }
  }

  const allowedLexically =
    lexicalAllowed.some((root) => isPathInsideRoot(lexicalCandidate, root)) ||
    realAllowed.some((root) => isPathInsideRoot(lexicalCandidate, root));
  const allowedReally = realAllowed.some((root) => isPathInsideRoot(realCandidate, root));
  if (!allowedLexically || !allowedReally) {
    throw AppError.forbidden(`路径越界，不在允许的只读工作目录内: ${trimmed || realCandidate}`);
  }

  return realCandidate;
}

// ── 2. Built-in Sandboxed Read-Only Tools (4 Read Tools + finish) ───────────

interface ScoutSandboxContext {
  allowedRoots: string[];
  forbiddenRoots: string[];
  signal?: AbortSignal;
  disableRg?: boolean;
}

export interface ScoutToolBackend {
  readonly rootLabel: string;
  listTree(args: { path?: string; max_depth?: number }): Promise<string>;
  findFiles(args: { pattern: string; path?: string }): Promise<string>;
  grepCode(args: {
    pattern: string;
    path?: string;
    glob?: string;
    max_matches?: number;
  }): Promise<string>;
  readSlice(args: {
    path: string;
    start_line?: number;
    end_line?: number;
  }): Promise<string>;
}

function isEntryBlocked(entryPath: string, ctx: ScoutSandboxContext): boolean {
  try {
    resolveScoutPath(ctx.allowedRoots, entryPath, ctx.forbiddenRoots);
    return false;
  } catch {
    return true;
  }
}

export function globToRegExp(pattern: string): RegExp {
  let out = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        out += ".*";
        i += 2;
        if (pattern[i] === "/") i++;
        continue;
      }
      out += "[^/]*";
      i++;
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      i++;
      continue;
    }
    if ("\\^$+?.()|[]{}".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
    i++;
  }
  out += "$";
  return new RegExp(out, "i");
}

function toolListTree(
  ctx: ScoutSandboxContext,
  args: { path?: string; max_depth?: number },
): string {
  const targetDir = resolveScoutPath(ctx.allowedRoots, args.path, ctx.forbiddenRoots);
  const st = fs.statSync(targetDir);
  if (!st.isDirectory()) {
    throw AppError.badRequest(`路径不是目录: ${args.path ?? targetDir}`);
  }
  const maxDepth = Math.max(1, Math.min(6, Math.floor(args.max_depth ?? 3)));
  const lines: string[] = [];
  let truncated = false;

  const walk = (dir: string, depth: number, prefix: string) => {
    if (depth > maxDepth || truncated) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if ((entry.isSymbolicLink() || ctx.forbiddenRoots.length > 0) && isEntryBlocked(full, ctx)) continue;
      if (lines.length >= MAX_LIST_TREE_ENTRIES) {
        truncated = true;
        return;
      }
      const isDir = entry.isDirectory();
      lines.push(`${prefix}${entry.name}${isDir ? "/" : ""}`);
      if (isDir && depth < maxDepth) {
        walk(full, depth + 1, `${prefix}  `);
      }
    }
  };

  walk(targetDir, 1, "");
  if (lines.length === 0) return "(空目录)";
  if (truncated) lines.push(`... [已达上限 ${MAX_LIST_TREE_ENTRIES} 项，请缩小 path 或 max_depth]`);
  return lines.join("\n");
}

function toolFindFiles(
  ctx: ScoutSandboxContext,
  args: { pattern: string; path?: string },
): string {
  const rawPattern = (args.pattern ?? "").trim();
  if (!rawPattern) {
    throw AppError.badRequest("find_files 缺少 pattern 参数");
  }
  const targetDir = resolveScoutPath(ctx.allowedRoots, args.path, ctx.forbiddenRoots);
  const st = fs.statSync(targetDir);
  if (!st.isDirectory()) {
    throw AppError.badRequest(`路径不是目录: ${args.path ?? targetDir}`);
  }

  const hasGlob = /[*?]/.test(rawPattern);
  const regex = hasGlob ? globToRegExp(rawPattern) : null;
  const lowerNeedle = rawPattern.toLowerCase();
  const matches: string[] = [];
  let truncated = false;

  const walk = (dir: string) => {
    if (truncated) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if ((entry.isSymbolicLink() || ctx.forbiddenRoots.length > 0) && isEntryBlocked(full, ctx)) continue;
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = path.relative(targetDir, full).replace(/\\/g, "/");
      const matched = regex
        ? regex.test(rel) || regex.test(entry.name)
        : rel.toLowerCase().includes(lowerNeedle) || entry.name.toLowerCase().includes(lowerNeedle);
      if (matched) {
        if (matches.length >= MAX_FIND_FILES_RESULTS) {
          truncated = true;
          return;
        }
        matches.push(rel);
      }
    }
  };

  walk(targetDir);
  if (matches.length === 0) return "(未找到匹配文件)";
  if (truncated) matches.push(`... [已达上限 ${MAX_FIND_FILES_RESULTS} 项]`);
  return matches.join("\n");
}

function grepWithJsFallback(
  ctx: ScoutSandboxContext,
  targetPath: string,
  pattern: string,
  globFilter: string | undefined,
  maxMatches: number,
): string {
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, "i");
  } catch {
    regex = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  }
  const globRe = globFilter?.trim() ? globToRegExp(globFilter.trim()) : null;
  const results: string[] = [];
  let truncated = false;

  const searchFile = (filePath: string, baseDir: string) => {
    if (truncated) return;
    const rel = path.relative(baseDir, filePath).replace(/\\/g, "/") || path.basename(filePath);
    if (globRe && !globRe.test(rel) && !globRe.test(path.basename(filePath))) return;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return;
    }
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return;
    let buf: Buffer;
    try {
      buf = fs.readFileSync(filePath);
    } catch {
      return;
    }
    // Skip binary files containing NUL byte in first 4KB
    if (buf.subarray(0, 4096).includes(0)) return;
    const lines = buf.toString("utf-8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (regex.test(lines[i]!)) {
        if (results.length >= maxMatches) {
          truncated = true;
          return;
        }
        results.push(`${rel}:L${i + 1}: ${lines[i]!.slice(0, 300)}`);
      }
    }
  };

  const st = fs.statSync(targetPath);
  if (st.isFile()) {
    searchFile(targetPath, path.dirname(targetPath));
  } else {
    const walk = (dir: string) => {
      if (truncated || ctx.signal?.aborted) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if ((entry.isSymbolicLink() || ctx.forbiddenRoots.length > 0) && isEntryBlocked(full, ctx)) continue;
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          searchFile(full, targetPath);
        }
      }
    };
    walk(targetPath);
  }

  if (results.length === 0) return "(无匹配结果)";
  if (truncated) results.push(`... [已达上限 ${maxMatches} 条匹配]`);
  return results.join("\n");
}

async function toolGrepCode(
  ctx: ScoutSandboxContext,
  args: { pattern: string; path?: string; glob?: string; max_matches?: number },
): Promise<string> {
  const pattern = (args.pattern ?? "").trim();
  if (!pattern) {
    throw AppError.badRequest("grep_code 缺少 pattern 参数");
  }
  const targetPath = resolveScoutPath(ctx.allowedRoots, args.path, ctx.forbiddenRoots);
  const maxMatches = Math.max(1, Math.min(MAX_GREP_MATCHES, Math.floor(args.max_matches ?? 80)));

  if (ctx.disableRg) {
    return grepWithJsFallback(ctx, targetPath, pattern, args.glob, maxMatches);
  }

  const rgArgs: string[] = [
    "--line-number",
    "--no-heading",
    "--color=never",
    "--max-columns=300",
  ];
  for (const ignored of IGNORED_DIRS) {
    rgArgs.push("--glob", `!${ignored}/**`);
  }
  if (args.glob?.trim()) {
    rgArgs.push("--glob", args.glob.trim());
  }
  rgArgs.push("--", pattern, targetPath);

  const st = fs.statSync(targetPath);
  const baseDir = st.isDirectory() ? targetPath : path.dirname(targetPath);

  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(
        "rg",
        rgArgs,
        {
          signal: ctx.signal,
          maxBuffer: 2 * 1024 * 1024,
        },
        (err, out) => {
          if (err) {
            const code = (err as NodeJS.ErrnoException).code;
            // rg exits with status 1 when no matches are found
            if ((err as { status?: number; code?: unknown }).code === 1) {
              resolve("");
              return;
            }
            if (code === "ENOENT") {
              reject(err);
              return;
            }
            if (out) {
              resolve(out);
              return;
            }
            reject(err);
            return;
          }
          resolve(out);
        },
      );
    });

    const rawLines = stdout.split(/\r?\n/).filter(Boolean);
    if (rawLines.length === 0) return "(无匹配结果)";
    const formatted: string[] = [];
    for (const line of rawLines) {
      if (formatted.length >= maxMatches) break;
      // Single-file rg omits filename: `<lineNo>:<text>`; multi-file: `<file>:<lineNo>:<text>`
      if (st.isFile()) {
        const m = /^(\d+):(.*)$/.exec(line);
        if (m) {
          formatted.push(`${path.basename(targetPath)}:L${m[1]}: ${m[2]}`);
          continue;
        }
      } else {
        const m = /^(.+?):(\d+):(.*)$/.exec(line);
        if (m) {
          const matchedFile = m[1]!;
          if (ctx.forbiddenRoots.length > 0 && isEntryBlocked(matchedFile, ctx)) {
            continue;
          }
          const rel = path.relative(baseDir, matchedFile).replace(/\\/g, "/");
          formatted.push(`${rel}:L${m[2]}: ${m[3]}`);
          continue;
        }
      }
      formatted.push(line);
    }
    if (formatted.length === 0) return "(无匹配结果)";
    if (rawLines.length > maxMatches) {
      formatted.push(`... [已截断，仅展示前 ${maxMatches} 条，共 ${rawLines.length} 条]`);
    }
    return formatted.join("\n");
  } catch (err) {
    if (ctx.signal?.aborted) {
      throw err;
    }
    // Seamless fallback to pure JS search if rg is unavailable or errored
    return grepWithJsFallback(ctx, targetPath, pattern, args.glob, maxMatches);
  }
}

function toolReadSlice(
  ctx: ScoutSandboxContext,
  args: { path: string; start_line?: number; end_line?: number },
): string {
  const rawPath = (args.path ?? "").trim();
  if (!rawPath) {
    throw AppError.badRequest("read_slice 缺少 path 参数");
  }
  const targetFile = resolveScoutPath(ctx.allowedRoots, rawPath, ctx.forbiddenRoots);
  const st = fs.statSync(targetFile);
  if (!st.isFile()) {
    throw AppError.badRequest(`路径不是普通文件: ${rawPath}`);
  }
  if (st.size > 4 * 1024 * 1024) {
    throw AppError.badRequest(`文件过大 (${st.size} bytes)，请使用 grep_code 定位后再读取`);
  }

  const buf = fs.readFileSync(targetFile);
  if (buf.subarray(0, 4096).includes(0)) {
    throw AppError.badRequest(`不支持读取二进制文件: ${rawPath}`);
  }

  const allLines = buf.toString("utf-8").split(/\r?\n/);
  const totalLines = allLines.length;
  const startLine = Math.max(1, Math.min(totalLines, Math.floor(args.start_line ?? 1)));
  const requestedEnd = args.end_line !== undefined ? Math.floor(args.end_line) : startLine + MAX_READ_SLICE_LINES - 1;
  const endLine = Math.max(
    startLine,
    Math.min(totalLines, Math.min(requestedEnd, startLine + MAX_READ_SLICE_LINES - 1)),
  );

  const slice: string[] = [`# ${rawPath} (L${startLine}-L${endLine} / total ${totalLines})`];
  for (let lineNo = startLine; lineNo <= endLine; lineNo++) {
    slice.push(`L${lineNo}: ${allLines[lineNo - 1] ?? ""}`);
  }
  return slice.join("\n");
}

// ── 3. OpenAI Tool Definitions & Prompt-Cache Copy Injection ────────────────

const SCOUT_SYSTEM_PROMPT = [
  "你是 Hub-Bot 内置的只读代码快筛引擎（Scout）。你只能使用提供的 4 个只读工具查阅代码，严禁尝试修改文件或执行命令。",
  "工作原则：",
  "1. 先用 list_tree / find_files / grep_code 快速定位候选文件，再对所有要引用的关键函数、路由或逻辑调用 read_slice 精读真实源码。",
  "2. 硬性红线：引用任何函数名、参数逻辑或代码块起止行号前，必须先通过 read_slice 亲眼看到对应 `L<n>:` 源码行；严禁仅凭 grep_code 单行命中去臆测下方代码或编造行号/函数名。",
  "3. 信息核实充分后立即调用 finish(summary) 输出结构化、精炼、附带真实 `file:L<start>-L<end>` 引用的定位结论。",
].join("\n");

export const SCOUT_OPENAI_TOOLS = [
  {
    type: "function" as const,
    function: {
      name: "list_tree",
      description: "列出指定目录下的文件树（自动跳过 .git/node_modules/dist 等目录，最多 200 项）。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "可选：相对工作目录的子路径，默认根目录" },
          max_depth: { type: "integer", description: "可选：最大递归深度（1..6，默认 3）" },
        },
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "find_files",
      description: "按 glob 或子串搜索匹配的文件路径（最多 100 项）。",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "glob 模式（如 *.ts）或文件名子串" },
          path: { type: "string", description: "可选：搜索起始目录" },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "grep_code",
      description: "在代码中检索正则或关键词，返回 `file:L<line>: <text>`（最多 150 条）。",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "搜索正则或关键词" },
          path: { type: "string", description: "可选：限定子目录或单文件" },
          glob: { type: "string", description: "可选：文件名过滤 glob（如 *.ts）" },
          max_matches: { type: "integer", description: "可选：最大返回条数（1..150，默认 80）" },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "read_slice",
      description: "按 1-based 行号闭区间读取文件片段，每行带 `L<n>:` 绝对行号（默认最多 250 行）。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "相对或绝对文件路径（必须在沙箱允许目录内）" },
          start_line: { type: "integer", description: "起始行号（1-based，默认 1）" },
          end_line: { type: "integer", description: "结束行号（1-based 闭区间）" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "finish",
      description: "完成快筛任务并提交最终精炼结论（包含精确 file:line 引用）。",
      parameters: {
        type: "object",
        properties: {
          summary: { type: "string", description: "结构化最终结论，含精确 file:line 引用" },
        },
        required: ["summary"],
      },
    },
  },
];

/**
 * Produces a lossless request payload copy with up to 4 Anthropic ephemeral prompt-cache
 * breakpoints (system message, last tool definition, and last 2 conversation messages)
 * without mutating the stored conversation history.
 */
export function buildPromptCachedPayload(
  messages: ScoutChatMessage[],
  tools: typeof SCOUT_OPENAI_TOOLS,
  mode: "none" | "anthropic" = "none",
): { messages: unknown[]; tools: unknown[] } {
  const clonedMessages: Array<Record<string, unknown>> = messages.map((m) => ({ ...m }));
  const clonedTools: Array<Record<string, unknown>> = tools.map((t) => ({
    ...t,
    function: { ...t.function },
  }));

  if (mode !== "anthropic") {
    return { messages: clonedMessages, tools: clonedTools };
  }

  const markMessageBreakpoint = (idx: number) => {
    const msg = clonedMessages[idx];
    if (!msg) return;
    if (typeof msg.content === "string") {
      msg.content = [
        {
          type: "text",
          text: msg.content,
          cache_control: { type: "ephemeral" },
        },
      ];
    } else if (Array.isArray(msg.content) && msg.content.length > 0) {
      const blocks = msg.content.map((b) => (b && typeof b === "object" ? { ...(b as Record<string, unknown>) } : b));
      const lastBlock = blocks[blocks.length - 1];
      if (lastBlock && typeof lastBlock === "object") {
        (lastBlock as Record<string, unknown>).cache_control = { type: "ephemeral" };
      }
      msg.content = blocks;
    } else {
      msg.cache_control = { type: "ephemeral" };
    }
  };

  // Breakpoint 1: system message
  if (clonedMessages.length > 0 && clonedMessages[0]?.role === "system") {
    markMessageBreakpoint(0);
  }
  // Breakpoint 2: last tool definition
  if (clonedTools.length > 0) {
    clonedTools[clonedTools.length - 1]!.cache_control = { type: "ephemeral" };
  }
  // Breakpoints 3 & 4: last 2 non-system messages
  const nonSystemIndices: number[] = [];
  for (let i = 0; i < clonedMessages.length; i++) {
    if (clonedMessages[i]?.role !== "system") nonSystemIndices.push(i);
  }
  const tailIndices = nonSystemIndices.slice(-2);
  for (const idx of tailIndices) {
    markMessageBreakpoint(idx);
  }

  return { messages: clonedMessages, tools: clonedTools };
}

// ── 4. Usage Token & 6 Cached-Token Alias Extraction ────────────────────────

export interface ScoutUsageStats {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
}

export function extractUsageStats(rawUsage: unknown): ScoutUsageStats {
  if (!rawUsage || typeof rawUsage !== "object") {
    return { promptTokens: 0, completionTokens: 0, cachedTokens: 0 };
  }
  const u = rawUsage as Record<string, unknown>;
  const num = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;

  const promptTokens = num(u.prompt_tokens) ?? num(u.input_tokens) ?? 0;
  const completionTokens = num(u.completion_tokens) ?? num(u.output_tokens) ?? 0;

  const promptDetails =
    u.prompt_tokens_details && typeof u.prompt_tokens_details === "object"
      ? (u.prompt_tokens_details as Record<string, unknown>)
      : undefined;
  const inputDetails =
    u.input_tokens_details && typeof u.input_tokens_details === "object"
      ? (u.input_tokens_details as Record<string, unknown>)
      : undefined;

  const cachedTokens =
    num(promptDetails?.cached_tokens) ??
    num(u.cache_read_input_tokens) ??
    num(u.cached_tokens) ??
    num(u.prompt_cache_hit_tokens) ??
    num(inputDetails?.cached_tokens) ??
    num(promptDetails?.cache_read_tokens) ??
    0;

  return { promptTokens, completionTokens, cachedTokens };
}

// ── 5. Retryable Fetch & Provider Probe ─────────────────────────────────────

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error("aborted"));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class ScoutTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScoutTimeoutError";
  }
}

function abortReasonToError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  if (typeof reason === "string" && reason.trim()) return new Error(reason);
  return new Error("aborted");
}

function cancelResponseBodyBestEffort(res: Response): void {
  try {
    const body = res.body;
    if (body && typeof body.cancel === "function") {
      void Promise.resolve(body.cancel()).catch(() => {
        // ignore cancel error (e.g. stream already locked or closed)
      });
    }
  } catch {
    // ignore synchronous cancel error
  }
}

async function fetchWithAbort(
  fetchImpl: ScoutFetchLike,
  url: string,
  init: RequestInit & { signal: AbortSignal },
): Promise<Response> {
  const { signal } = init;
  if (signal.aborted) {
    throw abortReasonToError(signal);
  }
  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortReasonToError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
  });

  const fetchPromise = fetchImpl(url, init);
  fetchPromise
    .then((res) => {
      if (signal.aborted) cancelResponseBodyBestEffort(res);
    })
    .catch(() => {});

  try {
    return await Promise.race([fetchPromise, abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

async function raceResponseReadWithAbort<T>(
  res: Response,
  readFn: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    cancelResponseBodyBestEffort(res);
    throw abortReasonToError(signal);
  }

  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      cancelResponseBodyBestEffort(res);
      reject(abortReasonToError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

  const readPromise = readFn();
  // Prevent unhandled rejection if abort wins the race and the body read later rejects
  readPromise.catch(() => {});

  try {
    return await Promise.race([readPromise, abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

function isTimeoutError(err: unknown, timedOut: boolean): boolean {
  if (timedOut) return true;
  if (err instanceof ScoutTimeoutError) return true;
  if (err instanceof Error) {
    if (err.name === "TimeoutError") return true;
    if (err.name === "AbortError" && /timeout|超时/i.test(err.message)) return true;
    if (/timeout|timed out|请求超时/i.test(err.message)) return true;
  }
  return false;
}

function combineSignals(parent?: AbortSignal, timeoutMs?: number): {
  signal: AbortSignal;
  isTimedOut: () => boolean;
  cleanup: () => void;
} {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  const onParentAbort = () => controller.abort(parent?.reason ?? new Error("aborted"));

  if (parent) {
    if (parent.aborted) {
      controller.abort(parent.reason ?? new Error("aborted"));
    } else {
      parent.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  if (timeoutMs !== undefined) {
    if (timeoutMs <= 0) {
      timedOut = true;
      controller.abort(new ScoutTimeoutError(`请求超时 (${timeoutMs}ms)`));
    } else {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new ScoutTimeoutError(`请求超时 (${timeoutMs}ms)`));
      }, timeoutMs);
      timer.unref?.();
    }
  }

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup: () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      parent?.removeEventListener("abort", onParentAbort);
    },
  };
}

export interface ScoutProviderProbeResult {
  ok: boolean;
  status?: number;
  latencyMs: number;
  modelIds?: string[];
  error?: string;
}

export async function probeProvider(
  provider: ScoutProviderConfig,
  timeoutMs = 3_000,
  fetchImpl: ScoutFetchLike = fetch,
): Promise<ScoutProviderProbeResult> {
  const started = Date.now();
  const base = provider.baseUrl.replace(/\/+$/, "");
  const url = `${base}/models`;
  const headers: Record<string, string> = {};
  if (provider.apiKey) {
    headers.Authorization = `Bearer ${provider.apiKey}`;
  }

  const { signal, cleanup } = combineSignals(undefined, timeoutMs);
  try {
    const res = await fetchWithAbort(fetchImpl, url, { method: "GET", headers, signal });
    if (!res.ok) {
      const txt = await raceResponseReadWithAbort(res, () => res.text(), signal).catch((err) => {
        if (signal.aborted) throw err;
        return "";
      });
      const latencyMs = Math.max(0, Date.now() - started);
      return {
        ok: false,
        status: res.status,
        latencyMs,
        error: redactSensitiveText(`HTTP ${res.status}: ${txt.slice(0, 200)}`, 240),
      };
    }
    const parsed = (await raceResponseReadWithAbort(res, () => res.json(), signal).catch((err) => {
      if (signal.aborted) throw err;
      return {};
    })) as { data?: Array<{ id?: unknown }> };
    const latencyMs = Math.max(0, Date.now() - started);
    const modelIds = Array.isArray(parsed.data)
      ? parsed.data.map((m) => (typeof m?.id === "string" ? m.id : "")).filter(Boolean)
      : [];
    return {
      ok: true,
      status: res.status,
      latencyMs,
      modelIds,
    };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - started);
    return {
      ok: false,
      latencyMs,
      error: redactSensitiveText(err instanceof Error ? err.message : String(err), 240),
    };
  } finally {
    cleanup();
  }
}

// ── 6. ScoutRunner (OpenAI-Compatible Agentic Read-Only Loop) ───────────────

export interface ScoutRunTaskInput {
  prompt: string;
  provider: ScoutProviderConfig;
  modelId: string;
  laneId: string;
  allowedRoots: string[];
  forbiddenRoots?: string[];
  toolBackend?: ScoutToolBackend;
  history?: ScoutChatMessage[];
  maxSteps?: number;
  maxRepeat?: number;
  toolResultCap?: number;
  requestTimeoutSeconds?: number;
  requestTimeoutMs?: number;
  signal?: AbortSignal;
}

export class ScoutUpstreamHttpError extends Error {
  readonly status: number;
  readonly providerName: string;
  readonly modelId: string;

  constructor(status: number, providerName: string, modelId: string, message: string) {
    super(message);
    this.name = "ScoutUpstreamHttpError";
    this.status = status;
    this.providerName = providerName;
    this.modelId = modelId;
  }
}

export interface ScoutRunTaskResult {
  summary: string;
  messages: ScoutChatMessage[];
  steps: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  stoppedReason: "finish" | "text" | "max_steps" | "max_steps_synthesized" | "max_repeat";
  durationMs: number;
}

export interface ScoutRunnerOptions {
  fetchImpl?: ScoutFetchLike;
  retryBaseDelayMs?: number;
  disableRg?: boolean;
}

function truncateText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 24))}\n... [truncated ${text.length} chars]`;
}

function canonicalizeToolSignature(calls: ScoutToolCallMessage[]): string {
  return calls
    .map((c) => {
      let normalizedArgs = c.function.arguments ?? "";
      try {
        const parsed = JSON.parse(normalizedArgs) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const sorted: Record<string, unknown> = {};
          for (const k of Object.keys(parsed).sort()) {
            sorted[k] = parsed[k];
          }
          normalizedArgs = JSON.stringify(sorted);
        }
      } catch {
        // keep raw
      }
      return `${c.function.name}:${normalizedArgs}`;
    })
    .sort()
    .join("|");
}

export class ScoutRunner {
  private readonly fetchImpl: ScoutFetchLike;
  private readonly retryBaseDelayMs: number;
  private readonly disableRg: boolean;

  constructor(opts: ScoutRunnerOptions = {}) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.retryBaseDelayMs = Math.max(1, opts.retryBaseDelayMs ?? 400);
    this.disableRg = Boolean(opts.disableRg);
  }

  private async postChatCompletion(
    provider: ScoutProviderConfig,
    modelId: string,
    laneId: string,
    messages: ScoutChatMessage[],
    timeoutMs: number,
    parentSignal?: AbortSignal,
    opts?: { disableTools?: boolean },
  ): Promise<{
    message: {
      role?: string;
      content?: string | null;
      reasoning_content?: string;
      tool_calls?: ScoutToolCallMessage[];
    };
    usage: ScoutUsageStats;
  }> {
    const base = provider.baseUrl.replace(/\/+$/, "");
    const url = `${base}/chat/completions`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (provider.apiKey) {
      headers.Authorization = `Bearer ${provider.apiKey}`;
    }
    if (provider.laneHeader?.trim()) {
      headers[provider.laneHeader.trim()] = laneId;
    }

    const disableTools = Boolean(opts?.disableTools);
    const cachedPayload = buildPromptCachedPayload(
      messages,
      disableTools ? [] : SCOUT_OPENAI_TOOLS,
      provider.promptCache ?? "none",
    );
    const bodyObj: Record<string, unknown> = {
      ...(provider.extraBody ?? {}),
      model: modelId,
      messages: cachedPayload.messages,
      ...(disableTools
        ? {}
        : {
            tools: cachedPayload.tools,
            tool_choice: "auto",
          }),
      user: laneId,
    };
    const bodyJson = JSON.stringify(bodyObj);

    const totalBudgetMs = Math.max(10, Math.floor(timeoutMs));
    const deadline = Date.now() + totalBudgetMs;

    let lastErr: unknown;
    for (let attempt = 0; attempt <= MAX_HTTP_RETRIES; attempt++) {
      if (parentSignal?.aborted) {
        throw new Error("快筛请求已取消");
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        const detail = lastErr
          ? redactSensitiveText(lastErr instanceof Error ? lastErr.message : String(lastErr), 260)
          : `超出总时间预算 (${totalBudgetMs}ms)`;
        throw new AppError(504, "ADAPTER_ERROR", `快筛上游请求超时 (${provider.name}): ${detail}`);
      }

      const { signal, isTimedOut, cleanup } = combineSignals(parentSignal, remainingMs);
      let retryDelayMs: number | null = null;

      try {
        const res = await fetchWithAbort(this.fetchImpl, url, {
          method: "POST",
          headers,
          body: bodyJson,
          signal,
        });

        if (!res.ok) {
          const errText = await raceResponseReadWithAbort(res, () => res.text(), signal).catch((err) => {
            if (signal.aborted) throw err;
            return "";
          });
          const safeMsg = redactSensitiveText(`HTTP ${res.status}: ${errText.slice(0, 300)}`, 320);
          const upstreamErr = new ScoutUpstreamHttpError(
            res.status,
            provider.name,
            modelId,
            `快筛上游调用失败 (${provider.name}): ${safeMsg}`,
          );
          if (RETRYABLE_HTTP_STATUSES.has(res.status) && attempt < MAX_HTTP_RETRIES) {
            lastErr = upstreamErr;
            const backoffMs = this.retryBaseDelayMs * 2 ** attempt;
            if (deadline - Date.now() > backoffMs) {
              retryDelayMs = backoffMs;
            } else {
              throw upstreamErr;
            }
          } else {
            throw upstreamErr;
          }
        } else {
          const data = (await raceResponseReadWithAbort(res, () => res.json(), signal)) as {
            choices?: Array<{
              message?: {
                role?: string;
                content?: string | null;
                reasoning_content?: string;
                tool_calls?: ScoutToolCallMessage[];
              };
            }>;
            usage?: unknown;
          };
          const msg = data.choices?.[0]?.message;
          if (!msg) {
            throw new AppError(502, "ADAPTER_ERROR", `快筛上游返回缺少 choices[0].message (${provider.name})`);
          }
          return {
            message: msg,
            usage: extractUsageStats(data.usage),
          };
        }
      } catch (err) {
        if (parentSignal?.aborted) {
          throw new Error("快筛请求已取消");
        }
        if (err instanceof AppError || err instanceof ScoutUpstreamHttpError) {
          throw err;
        }
        if (isTimeoutError(err, isTimedOut())) {
          const safeErr = redactSensitiveText(err instanceof Error ? err.message : String(err), 300);
          throw new AppError(504, "ADAPTER_ERROR", `快筛上游请求超时 (${provider.name}): ${safeErr}`);
        }
        lastErr = err;
        const backoffMs = this.retryBaseDelayMs * 2 ** attempt;
        if (attempt < MAX_HTTP_RETRIES && deadline - Date.now() > backoffMs) {
          retryDelayMs = backoffMs;
        } else {
          const safeErr = redactSensitiveText(err instanceof Error ? err.message : String(err), 300);
          throw new AppError(502, "ADAPTER_ERROR", `快筛上游网络异常 (${provider.name}): ${safeErr}`);
        }
      } finally {
        cleanup();
      }

      if (retryDelayMs !== null) {
        try {
          await sleepAbortable(retryDelayMs, parentSignal);
        } catch {
          throw new Error("快筛请求已取消");
        }
      }
    }

    if (lastErr instanceof ScoutUpstreamHttpError) {
      throw lastErr;
    }

    throw new AppError(
      502,
      "ADAPTER_ERROR",
      `快筛上游重试耗尽 (${provider.name}): ${redactSensitiveText(String(lastErr), 260)}`,
    );
  }

  private async executeToolCall(
    call: ScoutToolCallMessage,
    sandbox: ScoutSandboxContext,
    toolResultCap: number,
    toolBackend?: ScoutToolBackend,
  ): Promise<{ output: string; finishSummary?: string }> {
    const name = call.function?.name ?? "";
    let args: Record<string, unknown> = {};
    try {
      const raw = call.function?.arguments?.trim();
      args = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      return { output: `工具参数 JSON 解析失败 (${name})` };
    }

    try {
      switch (name) {
        case "list_tree": {
          const params = {
            path: typeof args.path === "string" ? args.path : undefined,
            max_depth: typeof args.max_depth === "number" ? args.max_depth : undefined,
          };
          const result = toolBackend ? await toolBackend.listTree(params) : toolListTree(sandbox, params);
          return { output: truncateText(result, toolResultCap) };
        }
        case "find_files": {
          const params = {
            pattern: typeof args.pattern === "string" ? args.pattern : "",
            path: typeof args.path === "string" ? args.path : undefined,
          };
          const result = toolBackend ? await toolBackend.findFiles(params) : toolFindFiles(sandbox, params);
          return { output: truncateText(result, toolResultCap) };
        }
        case "grep_code": {
          const params = {
            pattern: typeof args.pattern === "string" ? args.pattern : "",
            path: typeof args.path === "string" ? args.path : undefined,
            glob: typeof args.glob === "string" ? args.glob : undefined,
            max_matches: typeof args.max_matches === "number" ? args.max_matches : undefined,
          };
          const result = toolBackend
            ? await toolBackend.grepCode(params)
            : await toolGrepCode(sandbox, params);
          return { output: truncateText(result, toolResultCap) };
        }
        case "read_slice": {
          const params = {
            path: typeof args.path === "string" ? args.path : "",
            start_line: typeof args.start_line === "number" ? args.start_line : undefined,
            end_line: typeof args.end_line === "number" ? args.end_line : undefined,
          };
          const result = toolBackend ? await toolBackend.readSlice(params) : toolReadSlice(sandbox, params);
          return { output: truncateText(result, toolResultCap) };
        }
        case "finish": {
          const summary = typeof args.summary === "string" ? args.summary.trim() : "";
          return {
            output: "已接收 finish 结论",
            finishSummary: summary || "(空结论)",
          };
        }
        default:
          return { output: `拒绝调用未授权工具: ${name}（仅允许只读快筛工具）` };
      }
    } catch (err) {
      return {
        output: `工具执行失败 (${name}): ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async runTask(input: ScoutRunTaskInput): Promise<ScoutRunTaskResult> {
    const startedAt = Date.now();
    const maxSteps = Math.max(1, input.maxSteps ?? 16);
    const maxRepeat = Math.max(2, input.maxRepeat ?? 16);
    const toolResultCap = Math.max(256, input.toolResultCap ?? 12_000);
    const timeoutMs =
      input.requestTimeoutMs !== undefined
        ? Math.max(10, Math.floor(input.requestTimeoutMs))
        : Math.max(10, Math.floor((input.requestTimeoutSeconds ?? 60) * 1000));

    // Validate local sandbox roots upfront ONLY when using the default local FS backend
    if (!input.toolBackend) {
      resolveScoutPath(input.allowedRoots, ".", input.forbiddenRoots ?? []);
    }

    const sandbox: ScoutSandboxContext = {
      allowedRoots: input.allowedRoots,
      forbiddenRoots: input.forbiddenRoots ?? [],
      signal: input.signal,
      disableRg: this.disableRg,
    };

    const messages: ScoutChatMessage[] =
      input.history && input.history.length > 0
        ? input.history.map((m) => ({ ...m }))
        : [{ role: "system", content: SCOUT_SYSTEM_PROMPT }];

    messages.push({ role: "user", content: input.prompt });

    let steps = 0;
    let lastPromptTokens = 0;
    let totalCompletionTokens = 0;
    let lastCachedTokens = 0;
    let lastSig = "";
    let consecutiveRepeats = 0;

    while (steps < maxSteps) {
      if (input.signal?.aborted) {
        throw new Error("快筛任务已取消");
      }
      steps++;

      const resp = await this.postChatCompletion(
        input.provider,
        input.modelId,
        input.laneId,
        messages,
        timeoutMs,
        input.signal,
      );

      if (resp.usage.promptTokens > 0) {
        lastPromptTokens = resp.usage.promptTokens;
      }
      totalCompletionTokens += resp.usage.completionTokens;
      if (resp.usage.cachedTokens > 0) {
        lastCachedTokens = resp.usage.cachedTokens;
      }

      const assistantMsg: ScoutChatMessage = {
        role: "assistant",
        content: resp.message.content ?? null,
        ...(typeof resp.message.reasoning_content === "string"
          ? { reasoning_content: resp.message.reasoning_content }
          : {}),
        ...(Array.isArray(resp.message.tool_calls) && resp.message.tool_calls.length > 0
          ? { tool_calls: resp.message.tool_calls }
          : {}),
      };
      messages.push(assistantMsg);

      const toolCalls = assistantMsg.tool_calls;
      if (!toolCalls || toolCalls.length === 0) {
        return {
          summary: truncateText((assistantMsg.content ?? "").trim() || "(模型未返回结论)", MAX_FINAL_SUMMARY_CHARS),
          messages,
          steps,
          promptTokens: lastPromptTokens,
          completionTokens: totalCompletionTokens,
          cachedTokens: lastCachedTokens,
          stoppedReason: "text",
          durationMs: Math.max(0, Date.now() - startedAt),
        };
      }

      // Check consecutive duplicate tool-call signatures
      const sig = canonicalizeToolSignature(toolCalls);
      if (sig === lastSig) {
        consecutiveRepeats++;
      } else {
        lastSig = sig;
        consecutiveRepeats = 1;
      }

      if (consecutiveRepeats >= maxRepeat) {
        scoutLogger.warn("快筛模型连续重复相同工具调用达到上限，强制停止", {
          provider: input.provider.name,
          model: input.modelId,
          laneId: input.laneId,
          consecutiveRepeats,
        });
        // Keep history protocol-valid by pairing each pending tool_call with a tool message
        for (const call of toolCalls) {
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            name: call.function.name,
            content: `[重复调用硬停] 已连续 ${consecutiveRepeats} 次执行相同调用，循环终止。`,
          });
        }
        return {
          summary: truncateText(
            `[重复调用硬停] 模型连续 ${consecutiveRepeats} 轮执行相同只读调用 (${sig.slice(0, 160)})，已终止循环。`,
            MAX_FINAL_SUMMARY_CHARS,
          ),
          messages,
          steps,
          promptTokens: lastPromptTokens,
          completionTokens: totalCompletionTokens,
          cachedTokens: lastCachedTokens,
          stoppedReason: "max_repeat",
          durationMs: Math.max(0, Date.now() - startedAt),
        };
      }

      // Parallel execution of all tool calls in this turn
      const outcomes = await Promise.all(
        toolCalls.map((call) => this.executeToolCall(call, sandbox, toolResultCap, input.toolBackend)),
      );

      const repeatReminder =
        consecutiveRepeats === 3 || consecutiveRepeats === 5 || consecutiveRepeats === 8
          ? `\n\n[系统提醒] 你已连续 ${consecutiveRepeats} 次执行完全相同的工具调用，请调整检索策略或调用 finish(summary) 汇总当前发现。`
          : "";

      const softStep = maxSteps >= 6 ? maxSteps - 3 : Math.max(1, maxSteps - 1);
      const hasFinishInStep = outcomes.some((o) => o.finishSummary !== undefined);
      let budgetReminder = "";
      if (!hasFinishInStep) {
        if (steps === softStep) {
          budgetReminder = `\n\n[系统预算提醒] 已执行 ${steps}/${maxSteps} 轮只读检索，请立即收束范围并在接下来 1~2 轮内调用 finish(summary) 输出已核实结论与精确行号，避免耗尽步数空手返回。`;
        } else if (maxSteps >= 3 && steps === maxSteps - 1) {
          budgetReminder = `\n\n[系统最终轮提醒] 仅剩最后 1 轮（${steps}/${maxSteps}），下一轮请直接调用 finish(summary) 汇总迄今所有已核实发现，严禁再发散读取新文件。`;
        }
      }
      const combinedReminder = `${repeatReminder}${budgetReminder}`;

      let finishSummary: string | undefined;
      for (let i = 0; i < toolCalls.length; i++) {
        const call = toolCalls[i]!;
        const outcome = outcomes[i]!;
        if (outcome.finishSummary !== undefined && finishSummary === undefined) {
          finishSummary = outcome.finishSummary;
        }
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          name: call.function.name,
          content: i === toolCalls.length - 1 && combinedReminder ? `${outcome.output}${combinedReminder}` : outcome.output,
        });
      }

      if (finishSummary !== undefined) {
        return {
          summary: truncateText(finishSummary, MAX_FINAL_SUMMARY_CHARS),
          messages,
          steps,
          promptTokens: lastPromptTokens,
          completionTokens: totalCompletionTokens,
          cachedTokens: lastCachedTokens,
          stoppedReason: "finish",
          durationMs: Math.max(0, Date.now() - startedAt),
        };
      }
    }

    if (!input.signal?.aborted) {
      messages.push({
        role: "user",
        content:
          "你已达到最大检索轮次上限，严禁继续调用工具。请立即用纯文本精炼总结迄今为止所有已核实的文件路径、行号与结论；未读完部分如实标注即可。",
      });
      try {
        const synthResp = await this.postChatCompletion(
          input.provider,
          input.modelId,
          input.laneId,
          messages,
          timeoutMs,
          input.signal,
          { disableTools: true },
        );
        if (synthResp.usage.promptTokens > 0) {
          lastPromptTokens = synthResp.usage.promptTokens;
        }
        totalCompletionTokens += synthResp.usage.completionTokens;
        if (synthResp.usage.cachedTokens > 0) {
          lastCachedTokens = synthResp.usage.cachedTokens;
        }
        const synthText = (synthResp.message.content ?? "").trim();
        if (synthText) {
          messages.push({
            role: "assistant",
            content: synthResp.message.content ?? synthText,
            ...(typeof synthResp.message.reasoning_content === "string"
              ? { reasoning_content: synthResp.message.reasoning_content }
              : {}),
          });
          return {
            summary: truncateText(synthText, MAX_FINAL_SUMMARY_CHARS),
            messages,
            steps,
            promptTokens: lastPromptTokens,
            completionTokens: totalCompletionTokens,
            cachedTokens: lastCachedTokens,
            stoppedReason: "max_steps_synthesized",
            durationMs: Math.max(0, Date.now() - startedAt),
          };
        }
        messages.pop();
      } catch (err) {
        messages.pop();
        scoutLogger.warn("快筛达到步数上限后的无工具兜底总结失败，回退步数上限提示", {
          provider: input.provider.name,
          model: input.modelId,
          laneId: input.laneId,
          error: redactSensitiveText(err instanceof Error ? err.message : String(err), 200),
        });
      }
    }

    return {
      summary: truncateText(
        `[步数上限] 已执行 ${maxSteps} 轮只读检索仍未调用 finish，请缩小任务范围后重试。`,
        MAX_FINAL_SUMMARY_CHARS,
      ),
      messages,
      steps,
      promptTokens: lastPromptTokens,
      completionTokens: totalCompletionTokens,
      cachedTokens: lastCachedTokens,
      stoppedReason: "max_steps",
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }
}
