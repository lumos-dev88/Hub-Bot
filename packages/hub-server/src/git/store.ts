/**
 * Hub-Bot — Internal Bare Git Repository Store (`<HUB_DIR>/git/<workspaceId>/<repo>.git`)
 *
 * Design & security guarantees:
 *   - ZERO external npm dependencies (native `Bun.spawn` calling system `git`)
 *   - Strict ID regex `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$` + resolved root containment check
 *   - 0700 directory permissions for bare repos
 *   - Pure read operations (`listRepos`, `getRepo`, `listBranches`, `diffRefs`) NEVER create dirs/files
 *   - Anti-flag-injection ref validation + `--no-ext-diff` + 256 KB diff cap
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AppError } from "../core/http.js";
import { createLogger } from "../core/logger.js";
import type {
  InternalGitBranchInfo,
  InternalGitCommitSummary,
  InternalGitDiffFile,
  InternalGitDiffResult,
  InternalGitLocalSyncStatus,
  InternalGitMergeInput,
  InternalGitMergeResult,
  InternalGitMergeStrategy,
  InternalGitRepoInfo,
} from "./types.js";

const gitLogger = createLogger({ module: "git" });

export const VALID_GIT_IDENTIFIER_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const VALID_GIT_REF_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/;
const VALID_BOT_BRANCH_RE = /^bot\/[a-zA-Z0-9][a-zA-Z0-9._/-]{0,120}$/;
export const MAX_GIT_DIFF_BYTES = 256 * 1024; // 256 KB
const DEFAULT_GIT_CMD_TIMEOUT_MS = 20_000;

const SEED_IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  "vendor",
  "target",
  "__pycache__",
  ".venv",
]);

function isSensitiveSeedFile(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower === ".env" || lower.startsWith(".env.")) return true;
  if (
    lower.endsWith(".key") ||
    lower.endsWith(".pem") ||
    lower.endsWith(".p12") ||
    lower.endsWith(".pfx")
  ) {
    return true;
  }
  if (
    lower.startsWith("id_rsa") ||
    lower.startsWith("id_ed25519") ||
    lower === ".npmrc" ||
    lower === ".netrc"
  ) {
    return true;
  }
  return false;
}

export function assertValidGitId(raw: string, field: "workspaceId" | "name" | "repo"): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (
    !trimmed ||
    !VALID_GIT_IDENTIFIER_RE.test(trimmed) ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..")
  ) {
    throw AppError.badRequest(
      `非法的 ${field}: ${trimmed || "(空)"}（仅允许字母/数字开头，后接字母/数字/._-，最长 64 字符）`,
      "VALIDATION_ERROR",
      { field },
    );
  }
  return trimmed;
}

export function assertValidGitRef(raw: string, field: "base" | "head" | "branch"): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (
    !trimmed ||
    !VALID_GIT_REF_RE.test(trimmed) ||
    trimmed.startsWith("-") ||
    trimmed.includes("..") ||
    trimmed.includes("//") ||
    trimmed.includes("@{") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".") ||
    trimmed.endsWith(".lock")
  ) {
    throw AppError.badRequest(`非法的 Git 引用 ${field}: ${trimmed || "(空)"}`, "VALIDATION_ERROR", {
      field,
    });
  }
  return trimmed;
}

export function assertValidGitRelPath(raw: string): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (
    !trimmed ||
    trimmed.length > 512 ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("-") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    trimmed.includes("\r") ||
    trimmed.includes("\n") ||
    /^[a-zA-Z]:/.test(trimmed)
  ) {
    throw AppError.badRequest(`非法的文件相对路径: ${trimmed || "(空)"}`, "VALIDATION_ERROR", {
      field: "path",
    });
  }
  const segments = trimmed.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
    throw AppError.badRequest(`非法的文件相对路径: ${trimmed}`, "VALIDATION_ERROR", {
      field: "path",
    });
  }
  return trimmed;
}

/**
 * Derives a valid `VALID_GIT_IDENTIFIER_RE` repo name from a local directory path.
 */
export function normalizeGitRepoNameFromDir(localDir: string): string {
  const base = path.basename(path.resolve(localDir)).replace(/\.git$/i, "");
  const ascii = base
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/\.{2,}/g, ".")
    .slice(0, 64)
    .replace(/[._-]+$/, "");
  if (ascii && VALID_GIT_IDENTIFIER_RE.test(ascii) && !ascii.includes("..")) {
    return ascii;
  }
  const hash = crypto.createHash("sha256").update(base || "repo", "utf-8").digest("hex").slice(0, 8);
  return `repo-${hash}`;
}

/**
 * Normalizes an edge push branch name to strictly satisfy `hub-node` `ValidateBotBranch`
 * (always starts with `bot/`, defaults to `bot/${remoteBotId}`).
 */
export function normalizeEdgePushBranch(rawBranch: string | undefined, remoteBotId: string): string {
  const cleanRemoteId = remoteBotId.trim().replace(/[^a-zA-Z0-9._-]+/g, "-") || "edge";
  let candidate = (rawBranch ?? "").trim();
  if (candidate.startsWith("refs/heads/")) {
    candidate = candidate.slice("refs/heads/".length);
  }
  if (!candidate) {
    candidate = `bot/${cleanRemoteId}`;
  } else if (!candidate.startsWith("bot/")) {
    candidate = `bot/${candidate.replace(/^\/+/, "")}`;
  }
  if (
    !VALID_BOT_BRANCH_RE.test(candidate) ||
    candidate.includes("..") ||
    candidate.includes("//") ||
    candidate.includes("@{") ||
    candidate.endsWith("/") ||
    candidate.endsWith(".") ||
    candidate.endsWith(".lock")
  ) {
    throw AppError.badRequest(
      `非法的边缘推送分支名: ${candidate}（必须满足 bot/<safe-ref> 规范）`,
      "VALIDATION_ERROR",
      { field: "branch" },
    );
  }
  return candidate;
}

function realpathSafe(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

export async function resolveGitTopLevel(dir: string): Promise<string | null> {
  const trimmed = dir.trim();
  if (!trimmed) return null;
  const abs = path.resolve(trimmed);
  try {
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) return null;
  } catch {
    return null;
  }
  const res = await runGitCommand(["-C", abs, "rev-parse", "--show-toplevel"], {
    timeoutMs: 5_000,
  }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
  if (res.code !== 0 || !res.stdout.trim()) return null;
  return realpathSafe(res.stdout.trim());
}

async function runGitCommand(
  args: string[],
  opts?: { cwd?: string; timeoutMs?: number },
): Promise<{ code: number; stdout: string; stderr: string }> {
  const timeoutMs = Math.max(500, opts?.timeoutMs ?? DEFAULT_GIT_CMD_TIMEOUT_MS);
  const proc = Bun.spawn(["git", ...args], {
    cwd: opts?.cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
    },
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGKILL");
    } catch {
      // already exited
    }
  }, timeoutMs);
  timer.unref?.();

  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) {
      throw new AppError(504, "ADAPTER_ERROR", `Git 命令执行超时 (${timeoutMs}ms): git ${args[0] ?? ""}`);
    }
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

async function readStreamCapped(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        const remain = Math.max(0, maxBytes - total);
        if (remain > 0) {
          chunks.push(value.subarray(0, remain));
          total += remain;
        }
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return {
    text: new TextDecoder("utf-8", { fatal: false }).decode(merged),
    truncated,
  };
}

function copySafeTreeForSeed(srcDir: string, dstDir: string): number {
  let copied = 0;
  const walk = (src: string, dst: string) => {
    const entries = fs.readdirSync(src, { withFileTypes: true });
    for (const entry of entries) {
      if (SEED_IGNORED_DIRS.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      const srcPath = path.join(src, entry.name);
      const dstPath = path.join(dst, entry.name);
      if (entry.isDirectory()) {
        fs.mkdirSync(dstPath, { recursive: true, mode: 0o700 });
        walk(srcPath, dstPath);
      } else if (entry.isFile()) {
        if (isSensitiveSeedFile(entry.name)) continue;
        const st = fs.statSync(srcPath);
        if (st.size > 5 * 1024 * 1024) continue;
        fs.copyFileSync(srcPath, dstPath);
        copied++;
      }
    }
  };
  walk(srcDir, dstDir);
  return copied;
}

export interface InternalGitStoreOptions {
  hubDir: string;
}

export class InternalGitStore {
  readonly hubDir: string;
  readonly gitRoot: string;
  private readonly repoLocks = new Map<string, Promise<void>>();

  constructor(opts: InternalGitStoreOptions) {
    this.hubDir = opts.hubDir;
    this.gitRoot = path.resolve(opts.hubDir, "git");
  }

  private async withRepoLock<T>(repoKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.repoLocks.get(repoKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(
      () => next,
      () => next,
    );
    this.repoLocks.set(repoKey, tail);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.repoLocks.get(repoKey) === tail) {
        this.repoLocks.delete(repoKey);
      }
    }
  }

  private isInsideHubDir(absLocalDir: string): boolean {
    const lexHub = path.resolve(this.hubDir);
    const realHub = realpathSafe(this.hubDir);
    const lexTarget = path.resolve(absLocalDir);
    const realTarget = realpathSafe(absLocalDir);

    const inside = (candidate: string, root: string) =>
      candidate === root || candidate.startsWith(`${root}${path.sep}`);

    return (
      inside(lexTarget, lexHub) ||
      inside(lexTarget, realHub) ||
      inside(realTarget, lexHub) ||
      inside(realTarget, realHub)
    );
  }

  private assertNotInsideHubDir(absLocalDir: string): void {
    if (this.isInsideHubDir(absLocalDir)) {
      throw AppError.forbidden("禁止将 Hub 状态目录 (<HUB_DIR>) 同步至内部 Git 仓库");
    }
  }

  repoDir(workspaceId: string, rawName: string): string {
    const cleanWs = assertValidGitId(workspaceId, "workspaceId");
    const cleanName = assertValidGitId(rawName.replace(/\.git$/i, ""), "repo");
    const target = path.resolve(this.gitRoot, cleanWs, `${cleanName}.git`);
    if (!target.startsWith(`${this.gitRoot}${path.sep}`)) {
      throw AppError.badRequest("非法的仓库路径", "VALIDATION_ERROR", { field: "repo" });
    }
    return target;
  }

  private async inspectBareRepo(
    workspaceId: string,
    name: string,
    dirPath: string,
  ): Promise<InternalGitRepoInfo> {
    const stat = fs.statSync(dirPath);
    const headRefRes = await runGitCommand(["--git-dir", dirPath, "symbolic-ref", "--short", "HEAD"]).catch(
      () => ({ code: 1, stdout: "", stderr: "" }),
    );
    const defaultBranch = headRefRes.code === 0 && headRefRes.stdout.trim() ? headRefRes.stdout.trim() : "main";

    const refsRes = await runGitCommand([
      "--git-dir",
      dirPath,
      "for-each-ref",
      "--format=%(refname:short)\t%(objectname)\t%(committerdate:iso-strict)",
      "refs/heads",
    ]).catch(() => ({ code: 1, stdout: "", stderr: "" }));

    const branches: string[] = [];
    let headCommit: string | undefined;
    let latestIso = stat.mtime.toISOString();

    if (refsRes.code === 0 && refsRes.stdout.trim()) {
      for (const line of refsRes.stdout.trim().split(/\r?\n/)) {
        const [bName, commit, iso] = line.split("\t");
        if (!bName) continue;
        branches.push(bName);
        if (bName === defaultBranch && commit) {
          headCommit = commit;
        }
        if (iso && iso > latestIso) {
          latestIso = iso;
        }
      }
      if (!headCommit && branches.length > 0) {
        const firstLine = refsRes.stdout.trim().split(/\r?\n/)[0] ?? "";
        const [, commit] = firstLine.split("\t");
        if (commit) headCommit = commit;
      }
    }

    return {
      workspaceId,
      name,
      clonePath: `/git/${workspaceId}/${name}.git`,
      defaultBranch,
      branches,
      ...(headCommit ? { headCommit } : {}),
      updatedAt: latestIso,
    };
  }

  /**
   * Pure read: returns `null` if bare repo does not exist. Never creates files/dirs.
   */
  async getRepo(workspaceId: string, rawName: string): Promise<InternalGitRepoInfo | null> {
    const cleanWs = assertValidGitId(workspaceId, "workspaceId");
    const cleanName = assertValidGitId(rawName.replace(/\.git$/i, ""), "repo");
    const dirPath = this.repoDir(cleanWs, cleanName);
    if (!fs.existsSync(dirPath)) return null;
    try {
      if (!fs.statSync(dirPath).isDirectory()) return null;
      return await this.inspectBareRepo(cleanWs, cleanName, dirPath);
    } catch {
      return null;
    }
  }

  /**
   * Pure read: lists bare repositories under `<HUB_DIR>/git`. Never creates dirs/files.
   */
  async listRepos(workspaceId?: string): Promise<InternalGitRepoInfo[]> {
    if (!fs.existsSync(this.gitRoot)) return [];

    const wsDirs: string[] = [];
    if (workspaceId?.trim()) {
      wsDirs.push(assertValidGitId(workspaceId.trim(), "workspaceId"));
    } else {
      for (const entry of fs.readdirSync(this.gitRoot, { withFileTypes: true })) {
        if (entry.isDirectory() && VALID_GIT_IDENTIFIER_RE.test(entry.name)) {
          wsDirs.push(entry.name);
        }
      }
    }

    const repos: InternalGitRepoInfo[] = [];
    for (const wsId of wsDirs) {
      const wsRoot = path.join(this.gitRoot, wsId);
      if (!fs.existsSync(wsRoot)) continue;
      for (const entry of fs.readdirSync(wsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.endsWith(".git")) continue;
        const repoName = entry.name.slice(0, -4);
        if (!VALID_GIT_IDENTIFIER_RE.test(repoName)) continue;
        const fullDir = path.join(wsRoot, entry.name);
        try {
          repos.push(await this.inspectBareRepo(wsId, repoName, fullDir));
        } catch (err) {
          gitLogger.warn("跳过损坏的内部裸仓目录", { workspaceId: wsId, repoName, err });
        }
      }
    }

    repos.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return repos;
  }

  async createRepo(input: {
    workspaceId: string;
    name: string;
    seedFromDir?: string;
    branch?: string;
  }): Promise<InternalGitRepoInfo> {
    const cleanWs = assertValidGitId(input.workspaceId, "workspaceId");
    const cleanName = assertValidGitId(input.name.replace(/\.git$/i, ""), "name");
    const targetBranch = input.branch?.trim() ? assertValidGitRef(input.branch, "branch") : "main";
    const dirPath = this.repoDir(cleanWs, cleanName);

    if (fs.existsSync(dirPath)) {
      throw AppError.conflict("CONFLICT", `内部 Git 仓库已存在: ${cleanWs}/${cleanName}`);
    }

    const seedDir = input.seedFromDir?.trim();
    if (seedDir) {
      const absSeed = path.resolve(seedDir);
      this.assertNotInsideHubDir(absSeed);
      let st: fs.Stats;
      try {
        st = fs.statSync(absSeed);
      } catch {
        throw AppError.badRequest(`seedFromDir 不存在: ${seedDir}`, "VALIDATION_ERROR", {
          field: "seedFromDir",
        });
      }
      if (!st.isDirectory()) {
        throw AppError.badRequest(`seedFromDir 不是目录: ${seedDir}`, "VALIDATION_ERROR", {
          field: "seedFromDir",
        });
      }
    }

    const wsRoot = path.dirname(dirPath);
    fs.mkdirSync(wsRoot, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(this.gitRoot, 0o700);
      fs.chmodSync(wsRoot, 0o700);
    } catch {
      // best-effort on non-POSIX
    }

    const initRes = await runGitCommand([
      "init",
      "--bare",
      `--initial-branch=${targetBranch}`,
      dirPath,
    ]);
    if (initRes.code !== 0) {
      // Fallback for older git versions without --initial-branch
      const fallback = await runGitCommand(["init", "--bare", dirPath]);
      if (fallback.code !== 0) {
        throw AppError.internal(`初始化内部裸仓失败: ${fallback.stderr.trim() || initRes.stderr.trim()}`);
      }
      await runGitCommand(["--git-dir", dirPath, "symbolic-ref", "HEAD", `refs/heads/${targetBranch}`]);
    }

    try {
      fs.chmodSync(dirPath, 0o700);
    } catch {
      // best-effort
    }
    await runGitCommand(["--git-dir", dirPath, "config", "http.receivepack", "true"]);

    if (seedDir) {
      try {
        await this.seedBareRepoFromDir(dirPath, path.resolve(seedDir), targetBranch);
      } catch (err) {
        try {
          fs.rmSync(dirPath, { recursive: true, force: true });
        } catch {
          // ignore cleanup failure
        }
        throw err;
      }
    }

    gitLogger.info("已创建内部轻量 Bare Git 仓库", {
      workspaceId: cleanWs,
      name: cleanName,
      seeded: Boolean(seedDir),
    });
    return await this.inspectBareRepo(cleanWs, cleanName, dirPath);
  }

  private async seedBareRepoFromDir(
    bareDir: string,
    sourceDir: string,
    targetBranch = "main",
  ): Promise<void> {
    const isGitRes = await runGitCommand(["-C", sourceDir, "rev-parse", "--is-inside-work-tree"]);
    const hasHeadRes =
      isGitRes.code === 0 && isGitRes.stdout.trim() === "true"
        ? await runGitCommand(["-C", sourceDir, "rev-parse", "--verify", "HEAD"])
        : { code: 1, stdout: "", stderr: "" };

    if (hasHeadRes.code === 0) {
      const pushRes = await runGitCommand(
        ["-C", sourceDir, "push", bareDir, `HEAD:refs/heads/${targetBranch}`],
        { timeoutMs: 45_000 },
      );
      if (pushRes.code !== 0) {
        throw AppError.internal(`从本地 Git 仓库初始化内部裸仓失败: ${pushRes.stderr.trim()}`);
      }
      await runGitCommand(["--git-dir", bareDir, "symbolic-ref", "HEAD", `refs/heads/${targetBranch}`]);
      return;
    }

    // Plain non-Git directory (or Git repo without commits): stage safe copy in tmpdir and push
    const tmpStage = fs.mkdtempSync(path.join(os.tmpdir(), "hub-git-seed-"));
    try {
      fs.chmodSync(tmpStage, 0o700);
      const copied = copySafeTreeForSeed(sourceDir, tmpStage);
      if (copied === 0) return;

      const initTmp = await runGitCommand(["init", `--initial-branch=${targetBranch}`, tmpStage]);
      if (initTmp.code !== 0) {
        await runGitCommand(["init", tmpStage]);
        await runGitCommand(["-C", tmpStage, "checkout", "-b", targetBranch]);
      }
      await runGitCommand(["-C", tmpStage, "config", "user.name", "Hub-Bot"]);
      await runGitCommand(["-C", tmpStage, "config", "user.email", "hub-bot@local"]);
      await runGitCommand(["-C", tmpStage, "add", "-A"]);
      const commitRes = await runGitCommand(["-C", tmpStage, "commit", "-m", "chore: initial seed"]);
      if (commitRes.code !== 0) {
        throw AppError.internal(`提交初始种子快照失败: ${commitRes.stderr.trim()}`);
      }
      const pushRes = await runGitCommand(
        ["-C", tmpStage, "push", bareDir, `HEAD:refs/heads/${targetBranch}`],
        { timeoutMs: 45_000 },
      );
      if (pushRes.code !== 0) {
        throw AppError.internal(`推送初始种子快照失败: ${pushRes.stderr.trim()}`);
      }
      await runGitCommand(["--git-dir", bareDir, "symbolic-ref", "HEAD", `refs/heads/${targetBranch}`]);
    } finally {
      try {
        fs.rmSync(tmpStage, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }

  async ensureSyncedFromLocalDir(input: {
    workspaceId: string;
    name: string;
    localDir: string;
    branch?: string;
    preserveAheadBare?: boolean;
  }): Promise<{
    repo: InternalGitRepoInfo;
    branch: string;
    headCommit?: string;
    created: boolean;
    sourceMode: "git" | "snapshot";
  }> {
    const cleanWs = assertValidGitId(input.workspaceId, "workspaceId");
    const cleanName = assertValidGitId(input.name.replace(/\.git$/i, ""), "name");
    return await this.withRepoLock(`${cleanWs}/${cleanName}`, async () =>
      this.ensureSyncedFromLocalDirUnlocked(cleanWs, cleanName, input),
    );
  }

  private async ensureSyncedFromLocalDirUnlocked(
    cleanWs: string,
    cleanName: string,
    input: {
      workspaceId: string;
      name: string;
      localDir: string;
      branch?: string;
      preserveAheadBare?: boolean;
    },
  ): Promise<{
    repo: InternalGitRepoInfo;
    branch: string;
    headCommit?: string;
    created: boolean;
    sourceMode: "git" | "snapshot";
  }> {
    const rawLocal = (input.localDir ?? "").trim();
    if (!rawLocal) {
      throw AppError.badRequest("localDir 不能为空", "VALIDATION_ERROR", { field: "localDir" });
    }
    const absLocal = path.resolve(rawLocal);
    this.assertNotInsideHubDir(absLocal);

    let st: fs.Stats;
    try {
      st = fs.statSync(absLocal);
    } catch {
      throw AppError.badRequest(`本地目录不存在: ${rawLocal}`, "VALIDATION_ERROR", {
        field: "localDir",
      });
    }
    if (!st.isDirectory()) {
      throw AppError.badRequest(`localDir 不是目录: ${rawLocal}`, "VALIDATION_ERROR", {
        field: "localDir",
      });
    }

    const isGitRes = await runGitCommand(["-C", absLocal, "rev-parse", "--is-inside-work-tree"]);
    const hasHeadRes =
      isGitRes.code === 0 && isGitRes.stdout.trim() === "true"
        ? await runGitCommand(["-C", absLocal, "rev-parse", "--verify", "HEAD"])
        : { code: 1, stdout: "", stderr: "" };
    const sourceMode: "git" | "snapshot" = hasHeadRes.code === 0 ? "git" : "snapshot";

    let targetBranch: string;
    if (input.branch?.trim()) {
      targetBranch = assertValidGitRef(input.branch, "branch");
    } else if (sourceMode === "git") {
      const curBranchRes = await runGitCommand(["-C", absLocal, "symbolic-ref", "--short", "HEAD"]);
      const detected = curBranchRes.code === 0 ? curBranchRes.stdout.trim() : "";
      targetBranch = detected ? assertValidGitRef(detected, "branch") : "main";
    } else {
      targetBranch = "main";
    }

    const dirPath = this.repoDir(cleanWs, cleanName);
    if (!fs.existsSync(dirPath)) {
      const repo = await this.createRepo({
        workspaceId: cleanWs,
        name: cleanName,
        seedFromDir: absLocal,
        branch: targetBranch,
      });
      const revRes = await runGitCommand([
        "--git-dir",
        dirPath,
        "rev-parse",
        "--verify",
        `refs/heads/${targetBranch}`,
      ]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
      const headCommit = revRes.code === 0 && revRes.stdout.trim() ? revRes.stdout.trim() : repo.headCommit;
      return {
        repo,
        branch: targetBranch,
        ...(headCommit ? { headCommit } : {}),
        created: true,
        sourceMode,
      };
    }

    if (sourceMode === "git") {
      let srcRef = "HEAD";
      if (input.branch?.trim()) {
        const localBranchCheck = await runGitCommand([
          "-C",
          absLocal,
          "rev-parse",
          "--verify",
          `refs/heads/${targetBranch}`,
        ]);
        if (localBranchCheck.code === 0) {
          srcRef = `refs/heads/${targetBranch}`;
        }
      }
      if (input.preserveAheadBare) {
        const bareRevRes = await runGitCommand([
          "--git-dir",
          dirPath,
          "rev-parse",
          "--verify",
          `refs/heads/${targetBranch}^{commit}`,
        ]);
        const localRevRes = await runGitCommand([
          "-C",
          absLocal,
          "rev-parse",
          "--verify",
          `${srcRef}^{commit}`,
        ]);
        const bareCommit = bareRevRes.code === 0 ? bareRevRes.stdout.trim() : "";
        const localCommit = localRevRes.code === 0 ? localRevRes.stdout.trim() : "";
        let skipPush = false;
        if (bareCommit && localCommit) {
          if (bareCommit === localCommit) {
            skipPush = true;
          } else {
            const ancRes = await runGitCommand([
              "--git-dir",
              dirPath,
              "merge-base",
              "--is-ancestor",
              localCommit,
              bareCommit,
            ]);
            if (ancRes.code === 0) {
              // Bare repo is already strictly ahead of local repo (e.g., previous merged PR skipped dirty local writeback).
              // Never rewind bare targetBranch!
              skipPush = true;
            }
          }
        }
        if (!skipPush) {
          const pushRes = await runGitCommand(
            ["-C", absLocal, "push", dirPath, `${srcRef}:refs/heads/${targetBranch}`],
            { timeoutMs: 45_000 },
          );
          if (pushRes.code !== 0) {
            gitLogger.warn("保留领先裸仓基线：跳过非 fast-forward 的本地推送", {
              workspaceId: cleanWs,
              name: cleanName,
              branch: targetBranch,
              stderr: pushRes.stderr.trim(),
            });
          } else {
            await runGitCommand(["--git-dir", dirPath, "symbolic-ref", "HEAD", `refs/heads/${targetBranch}`]);
          }
        }
      } else {
        const pushRes = await runGitCommand(
          ["-C", absLocal, "push", "--force", dirPath, `${srcRef}:refs/heads/${targetBranch}`],
          { timeoutMs: 45_000 },
        );
        if (pushRes.code !== 0) {
          throw AppError.internal(`刷新中心内部裸仓失败: ${pushRes.stderr.trim()}`);
        }
        await runGitCommand(["--git-dir", dirPath, "symbolic-ref", "HEAD", `refs/heads/${targetBranch}`]);
      }
    } else {
      // Non-Git directory: clone existing branch into tmpdir (preserving history), replace with safe tree, commit if changed
      const tmpStage = fs.mkdtempSync(path.join(os.tmpdir(), "hub-git-sync-"));
      try {
        fs.chmodSync(tmpStage, 0o700);
        const branchExists = await runGitCommand([
          "--git-dir",
          dirPath,
          "rev-parse",
          "--verify",
          `refs/heads/${targetBranch}`,
        ]);
        if (branchExists.code === 0) {
          const cloneRes = await runGitCommand(
            ["clone", "--branch", targetBranch, "--single-branch", dirPath, tmpStage],
            { timeoutMs: 30_000 },
          );
          if (cloneRes.code !== 0) {
            throw AppError.internal(`拉取现有快照基线失败: ${cloneRes.stderr.trim()}`);
          }
          for (const entry of fs.readdirSync(tmpStage)) {
            if (entry === ".git") continue;
            fs.rmSync(path.join(tmpStage, entry), { recursive: true, force: true });
          }
        } else {
          const initTmp = await runGitCommand(["init", `--initial-branch=${targetBranch}`, tmpStage]);
          if (initTmp.code !== 0) {
            await runGitCommand(["init", tmpStage]);
            await runGitCommand(["-C", tmpStage, "checkout", "-b", targetBranch]);
          }
        }

        const copied = copySafeTreeForSeed(absLocal, tmpStage);
        await runGitCommand(["-C", tmpStage, "config", "user.name", "Hub-Bot"]);
        await runGitCommand(["-C", tmpStage, "config", "user.email", "hub-bot@local"]);
        await runGitCommand(["-C", tmpStage, "add", "-A"]);
        const statusRes = await runGitCommand(["-C", tmpStage, "status", "--porcelain"]);
        const hasChanges = Boolean(statusRes.stdout.trim());

        if (hasChanges || (branchExists.code !== 0 && copied > 0)) {
          const commitRes = await runGitCommand([
            "-C",
            tmpStage,
            "commit",
            "-m",
            "chore: workspace snapshot sync",
          ]);
          if (commitRes.code !== 0) {
            throw AppError.internal(`提交非 Git 目录快照失败: ${commitRes.stderr.trim()}`);
          }
          const pushRes = await runGitCommand(
            ["-C", tmpStage, "push", "--force", dirPath, `HEAD:refs/heads/${targetBranch}`],
            { timeoutMs: 45_000 },
          );
          if (pushRes.code !== 0) {
            throw AppError.internal(`推送非 Git 目录快照失败: ${pushRes.stderr.trim()}`);
          }
          await runGitCommand(["--git-dir", dirPath, "symbolic-ref", "HEAD", `refs/heads/${targetBranch}`]);
        }
      } finally {
        try {
          fs.rmSync(tmpStage, { recursive: true, force: true });
        } catch {
          // ignore cleanup error
        }
      }
    }

    const repo = await this.inspectBareRepo(cleanWs, cleanName, dirPath);
    const revRes = await runGitCommand([
      "--git-dir",
      dirPath,
      "rev-parse",
      "--verify",
      `refs/heads/${targetBranch}`,
    ]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
    const headCommit = revRes.code === 0 && revRes.stdout.trim() ? revRes.stdout.trim() : repo.headCommit;

    gitLogger.info("已将本地项目目录同步至中心内部裸仓", {
      workspaceId: cleanWs,
      name: cleanName,
      branch: targetBranch,
      sourceMode,
    });
    return {
      repo,
      branch: targetBranch,
      ...(headCommit ? { headCommit } : {}),
      created: false,
      sourceMode,
    };
  }

  async deleteRepo(
    workspaceId: string,
    rawName: string,
  ): Promise<{ deleted: true; workspaceId: string; name: string }> {
    const cleanWs = assertValidGitId(workspaceId, "workspaceId");
    const cleanName = assertValidGitId(rawName.replace(/\.git$/i, ""), "repo");
    const dirPath = this.repoDir(cleanWs, cleanName);

    if (!fs.existsSync(dirPath)) {
      throw AppError.notFound("REPO_NOT_FOUND", `内部 Git 仓库不存在: ${cleanWs}/${cleanName}`);
    }
    fs.rmSync(dirPath, { recursive: true, force: true });
    gitLogger.info("已删除内部 Bare Git 仓库", { workspaceId: cleanWs, name: cleanName });
    return { deleted: true, workspaceId: cleanWs, name: cleanName };
  }

  async listBranches(
    workspaceId: string,
    rawName: string,
  ): Promise<{
    workspaceId: string;
    name: string;
    defaultBranch: string;
    branches: InternalGitBranchInfo[];
  }> {
    const cleanWs = assertValidGitId(workspaceId, "workspaceId");
    const cleanName = assertValidGitId(rawName.replace(/\.git$/i, ""), "repo");
    const dirPath = this.repoDir(cleanWs, cleanName);

    if (!fs.existsSync(dirPath)) {
      throw AppError.notFound("REPO_NOT_FOUND", `内部 Git 仓库不存在: ${cleanWs}/${cleanName}`);
    }

    const headRefRes = await runGitCommand(["--git-dir", dirPath, "symbolic-ref", "--short", "HEAD"]).catch(
      () => ({ code: 1, stdout: "", stderr: "" }),
    );
    const defaultBranch = headRefRes.code === 0 && headRefRes.stdout.trim() ? headRefRes.stdout.trim() : "main";

    const refsRes = await runGitCommand([
      "--git-dir",
      dirPath,
      "for-each-ref",
      "--sort=-committerdate",
      "--format=%(refname:short)\t%(objectname)\t%(committerdate:iso-strict)",
      "refs/heads",
    ]);
    if (refsRes.code !== 0) {
      throw AppError.internal(`读取分支列表失败: ${refsRes.stderr.trim()}`);
    }

    const branches: InternalGitBranchInfo[] = [];
    for (const line of refsRes.stdout.trim().split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [bName, commit, updatedAt] = line.split("\t");
      if (!bName || !commit) continue;
      branches.push({
        name: bName,
        commit,
        ...(updatedAt ? { updatedAt } : {}),
        isBotBranch: bName.startsWith("bot/"),
      });
    }

    return {
      workspaceId: cleanWs,
      name: cleanName,
      defaultBranch,
      branches,
    };
  }

  async deleteBranch(
    workspaceId: string,
    rawName: string,
    rawBranch: string,
  ): Promise<{ deleted: true; workspaceId: string; name: string; branch: string }> {
    const cleanWs = assertValidGitId(workspaceId, "workspaceId");
    const cleanName = assertValidGitId(rawName.replace(/\.git$/i, ""), "repo");
    const branch = assertValidGitRef(rawBranch, "branch");
    const dirPath = this.repoDir(cleanWs, cleanName);

    if (!fs.existsSync(dirPath)) {
      throw AppError.notFound("REPO_NOT_FOUND", `内部 Git 仓库不存在: ${cleanWs}/${cleanName}`);
    }

    const headRefRes = await runGitCommand(["--git-dir", dirPath, "symbolic-ref", "--short", "HEAD"]).catch(
      () => ({ code: 1, stdout: "", stderr: "" }),
    );
    const defaultBranch = headRefRes.code === 0 && headRefRes.stdout.trim() ? headRefRes.stdout.trim() : "main";

    if (
      !branch.startsWith("bot/") ||
      branch === "main" ||
      branch === "master" ||
      branch === defaultBranch
    ) {
      throw AppError.forbidden(`仅允许删除 bot/* 分支，禁止删除受保护分支: ${branch}`);
    }

    return await this.withRepoLock(`${cleanWs}/${cleanName}`, async () => {
      const existsRes = await runGitCommand([
        "--git-dir",
        dirPath,
        "rev-parse",
        "--verify",
        `refs/heads/${branch}`,
      ]);
      if (existsRes.code !== 0) {
        throw AppError.badRequest(`分支不存在: ${branch}`, "VALIDATION_ERROR", { field: "branch" });
      }
      const delRes = await runGitCommand([
        "--git-dir",
        dirPath,
        "update-ref",
        "-d",
        `refs/heads/${branch}`,
      ]);
      if (delRes.code !== 0) {
        throw AppError.internal(`删除分支失败: ${delRes.stderr.trim()}`);
      }
      gitLogger.info("已删除内部裸仓 bot 分支", { workspaceId: cleanWs, name: cleanName, branch });
      return { deleted: true, workspaceId: cleanWs, name: cleanName, branch };
    });
  }

  private async syncMergedTargetBackToLocal(
    bareDir: string,
    targetBranch: string,
    rawLocalDir?: string,
  ): Promise<{ localSyncStatus: InternalGitLocalSyncStatus; localSyncMessage?: string }> {
    const trimmed = rawLocalDir?.trim();
    if (!trimmed) {
      return { localSyncStatus: "not_configured" };
    }
    const absLocal = path.resolve(trimmed);
    if (this.isInsideHubDir(absLocal)) {
      return {
        localSyncStatus: "not_configured",
        localSyncMessage: "目标目录位于受保护的 <HUB_DIR> 内，已跳过本地主仓回写",
      };
    }
    try {
      if (!fs.existsSync(absLocal) || !fs.statSync(absLocal).isDirectory()) {
        return {
          localSyncStatus: "not_configured",
          localSyncMessage: "本地主仓目录不存在，已跳过回写",
        };
      }
    } catch {
      return {
        localSyncStatus: "not_configured",
        localSyncMessage: "本地主仓目录不可访问，已跳过回写",
      };
    }

    const isGitRes = await runGitCommand(["-C", absLocal, "rev-parse", "--is-inside-work-tree"]).catch(
      () => ({ code: 1, stdout: "", stderr: "" }),
    );
    if (isGitRes.code !== 0 || isGitRes.stdout.trim() !== "true") {
      return {
        localSyncStatus: "not_configured",
        localSyncMessage: "本地目录不是有效的 Git 仓库，已跳过回写",
      };
    }

    const curBranchRes = await runGitCommand(["-C", absLocal, "symbolic-ref", "--short", "HEAD"]).catch(
      () => ({ code: 1, stdout: "", stderr: "" }),
    );
    const curBranch = curBranchRes.code === 0 ? curBranchRes.stdout.trim() : "";
    if (!curBranch || curBranch !== targetBranch) {
      return {
        localSyncStatus: "skipped_branch_mismatch",
        localSyncMessage: `本地主仓当前位于 ${curBranch || "(detached HEAD)"}，与目标分支 ${targetBranch} 不一致，已跳过自动快进回写`,
      };
    }

    const statusRes = await runGitCommand(["-C", absLocal, "status", "--porcelain"]);
    if (statusRes.code !== 0 || statusRes.stdout.trim().length > 0) {
      return {
        localSyncStatus: "skipped_dirty",
        localSyncMessage: "本地主仓存在未提交或未跟踪改动，已跳过自动回写以避免覆盖",
      };
    }

    const fetchRes = await runGitCommand(
      ["-C", absLocal, "fetch", bareDir, `refs/heads/${targetBranch}`],
      { timeoutMs: 30_000 },
    );
    if (fetchRes.code !== 0) {
      return {
        localSyncStatus: "skipped_dirty",
        localSyncMessage: `从中心裸仓拉取 ${targetBranch} 失败（${fetchRes.stderr.trim()}），已跳过回写`,
      };
    }

    const ffRes = await runGitCommand(["-C", absLocal, "merge", "--ff-only", "FETCH_HEAD"], {
      timeoutMs: 20_000,
    });
    if (ffRes.code !== 0) {
      return {
        localSyncStatus: "skipped_dirty",
        localSyncMessage: `本地主仓无法 fast-forward 到最新 ${targetBranch}（${ffRes.stderr.trim()}），已跳过避免覆盖`,
      };
    }

    return {
      localSyncStatus: "synced",
      localSyncMessage: `已安全 fast-forward 回写本地主仓分支 ${targetBranch}`,
    };
  }

  async mergeBranchIntoMain(input: InternalGitMergeInput): Promise<InternalGitMergeResult> {
    const cleanWs = assertValidGitId(input.workspaceId, "workspaceId");
    const cleanName = assertValidGitId(input.name.replace(/\.git$/i, ""), "name");
    const sourceBranch = assertValidGitRef(input.sourceBranch, "branch");
    if (!sourceBranch.startsWith("bot/")) {
      throw AppError.badRequest(
        `仅允许合入 bot/* 分支: ${sourceBranch}`,
        "VALIDATION_ERROR",
        { field: "sourceBranch" },
      );
    }

    const strategy: InternalGitMergeStrategy = input.strategy ?? "merge";
    if (strategy !== "merge" && strategy !== "squash" && strategy !== "ff-only") {
      throw AppError.badRequest(
        `不支持的合流策略: ${String(strategy)}（仅允许 merge | squash | ff-only）`,
        "VALIDATION_ERROR",
        { field: "strategy" },
      );
    }

    return await this.withRepoLock(`${cleanWs}/${cleanName}`, async () => {
      const dirPath = this.repoDir(cleanWs, cleanName);
      if (!fs.existsSync(dirPath)) {
        throw AppError.notFound("REPO_NOT_FOUND", `内部 Git 仓库不存在: ${cleanWs}/${cleanName}`);
      }

      const headRefRes = await runGitCommand([
        "--git-dir",
        dirPath,
        "symbolic-ref",
        "--short",
        "HEAD",
      ]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
      const defaultBranch =
        headRefRes.code === 0 && headRefRes.stdout.trim() ? headRefRes.stdout.trim() : "main";
      const targetBranch = input.targetBranch?.trim()
        ? assertValidGitRef(input.targetBranch, "branch")
        : defaultBranch;

      if (sourceBranch === targetBranch) {
        throw AppError.badRequest("源分支与目标分支不能相同", "VALIDATION_ERROR", {
          field: "sourceBranch",
        });
      }

      const baseRevRes = await runGitCommand([
        "--git-dir",
        dirPath,
        "rev-parse",
        "--verify",
        `refs/heads/${targetBranch}^{commit}`,
      ]);
      if (baseRevRes.code !== 0 || !baseRevRes.stdout.trim()) {
        throw AppError.badRequest(`目标分支不存在: ${targetBranch}`, "VALIDATION_ERROR", {
          field: "targetBranch",
        });
      }
      const baseCommit = baseRevRes.stdout.trim();

      const srcRevRes = await runGitCommand([
        "--git-dir",
        dirPath,
        "rev-parse",
        "--verify",
        `refs/heads/${sourceBranch}^{commit}`,
      ]);
      if (srcRevRes.code !== 0 || !srcRevRes.stdout.trim()) {
        throw AppError.badRequest(`源分支不存在: ${sourceBranch}`, "VALIDATION_ERROR", {
          field: "sourceBranch",
        });
      }
      const sourceCommit = srcRevRes.stdout.trim();

      if (input.expectedHeadSha !== undefined && input.expectedHeadSha.trim() !== "") {
        const expected = input.expectedHeadSha.trim();
        if (!/^[0-9a-f]{7,40}$/i.test(expected)) {
          throw AppError.badRequest(
            `非法的 expectedHeadSha: ${expected}（必须为 7..40 位十六进制 Git commit SHA）`,
            "VALIDATION_ERROR",
            { field: "expectedHeadSha" },
          );
        }
        if (!sourceCommit.toLowerCase().startsWith(expected.toLowerCase())) {
          throw AppError.conflict(
            "HEAD_MISMATCH",
            `分支 ${sourceBranch} 头指针已变化（审阅版本 ${expected.slice(0, 12)} ≠ 最新版本 ${sourceCommit.slice(0, 12)}），请刷新 Diff 重新审阅后再合流`,
            {
              expectedHeadSha: expected,
              actualHeadSha: sourceCommit,
              sourceBranch,
            },
          );
        }
      }

      const tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), "hub-git-merge-"));
      let mergedCommit = baseCommit;
      let deletedSourceBranch = false;

      try {
        try {
          fs.chmodSync(tmpWork, 0o700);
        } catch {
          // best-effort on non-POSIX
        }

        const cloneRes = await runGitCommand(
          ["clone", "--no-hardlinks", "--branch", targetBranch, dirPath, tmpWork],
          { timeoutMs: 45_000 },
        );
        if (cloneRes.code !== 0) {
          throw AppError.internal(`克隆临时合流工作树失败: ${cloneRes.stderr.trim()}`);
        }

        await runGitCommand(["-C", tmpWork, "config", "user.name", "Hub-Bot"]);
        await runGitCommand(["-C", tmpWork, "config", "user.email", "hub-bot@local"]);

        const commitMessage =
          input.commitMessage?.trim() ||
          (strategy === "squash"
            ? `Merge branch '${sourceBranch}' into ${targetBranch} (squash)`
            : `Merge branch '${sourceBranch}' into ${targetBranch}`);

        let mergeRes: { code: number; stdout: string; stderr: string };
        if (strategy === "merge") {
          mergeRes = await runGitCommand(
            ["-C", tmpWork, "merge", "--no-ff", "-m", commitMessage, `origin/${sourceBranch}`],
            { timeoutMs: 30_000 },
          );
        } else if (strategy === "squash") {
          mergeRes = await runGitCommand(
            ["-C", tmpWork, "merge", "--squash", `origin/${sourceBranch}`],
            { timeoutMs: 30_000 },
          );
        } else {
          mergeRes = await runGitCommand(
            ["-C", tmpWork, "merge", "--ff-only", `origin/${sourceBranch}`],
            { timeoutMs: 30_000 },
          );
        }

        if (mergeRes.code !== 0) {
          const conflictRes = await runGitCommand([
            "-C",
            tmpWork,
            "diff",
            "--name-only",
            "--diff-filter=U",
          ]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
          const conflictFiles = conflictRes.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);

          await runGitCommand(["-C", tmpWork, "merge", "--abort"]).catch(() => {});

          const reason =
            conflictFiles.length > 0
              ? `合入分支 ${sourceBranch} 到 ${targetBranch} 存在 ${conflictFiles.length} 个文件冲突: ${conflictFiles.slice(0, 5).join(", ")}`
              : strategy === "ff-only"
                ? `无法 fast-forward 合入分支 ${sourceBranch} 到 ${targetBranch}（分支历史已分叉，请先同步主分支或改用 merge/squash）`
                : `合入分支 ${sourceBranch} 到 ${targetBranch} 冲突: ${(mergeRes.stderr || mergeRes.stdout).trim()}`;

          throw AppError.conflict("MERGE_CONFLICT", reason, {
            conflictFiles,
            baseCommit,
            sourceCommit,
            sourceBranch,
            targetBranch,
          });
        }

        if (strategy === "squash") {
          const stagedCheck = await runGitCommand(["-C", tmpWork, "diff", "--cached", "--quiet"]);
          if (stagedCheck.code !== 0) {
            const commitRes = await runGitCommand(["-C", tmpWork, "commit", "-m", commitMessage]);
            if (commitRes.code !== 0) {
              throw AppError.internal(`创建 squash 合流提交失败: ${commitRes.stderr.trim()}`);
            }
          }
        }

        const headAfterRes = await runGitCommand(["-C", tmpWork, "rev-parse", "HEAD"]);
        if (headAfterRes.code !== 0 || !headAfterRes.stdout.trim()) {
          throw AppError.internal(`读取合流后提交哈希失败: ${headAfterRes.stderr.trim()}`);
        }
        mergedCommit = headAfterRes.stdout.trim();

        const pushRes = await runGitCommand(
          ["-C", tmpWork, "push", "origin", `HEAD:refs/heads/${targetBranch}`],
          { timeoutMs: 45_000 },
        );
        if (pushRes.code !== 0) {
          throw AppError.internal(`推送合流结果至中心裸仓失败: ${pushRes.stderr.trim()}`);
        }

        if (input.deleteSourceBranch !== false) {
          const delRes = await runGitCommand([
            "--git-dir",
            dirPath,
            "update-ref",
            "-d",
            `refs/heads/${sourceBranch}`,
          ]);
          deletedSourceBranch = delRes.code === 0;
        }
      } finally {
        try {
          fs.rmSync(tmpWork, { recursive: true, force: true });
        } catch {
          // ignore cleanup failure
        }
      }

      const localSync = await this.syncMergedTargetBackToLocal(
        dirPath,
        targetBranch,
        input.syncBackToLocalDir,
      );

      gitLogger.info("已完成中心内部裸仓串行合流", {
        workspaceId: cleanWs,
        name: cleanName,
        sourceBranch,
        targetBranch,
        strategy,
        baseCommit: baseCommit.slice(0, 8),
        sourceCommit: sourceCommit.slice(0, 8),
        mergedCommit: mergedCommit.slice(0, 8),
        deletedSourceBranch,
        localSyncStatus: localSync.localSyncStatus,
      });

      return {
        workspaceId: cleanWs,
        name: cleanName,
        sourceBranch,
        targetBranch,
        strategy,
        baseCommit,
        sourceCommit,
        mergedCommit,
        deletedSourceBranch,
        localSyncStatus: localSync.localSyncStatus,
        ...(localSync.localSyncMessage ? { localSyncMessage: localSync.localSyncMessage } : {}),
      };
    });
  }

  async diffRefs(
    workspaceId: string,
    rawName: string,
    rawBase: string,
    rawHead: string,
    opts?: { path?: string },
  ): Promise<InternalGitDiffResult> {
    const cleanWs = assertValidGitId(workspaceId, "workspaceId");
    const cleanName = assertValidGitId(rawName.replace(/\.git$/i, ""), "repo");
    const base = assertValidGitRef(rawBase, "base");
    const head = assertValidGitRef(rawHead, "head");
    const selectedPath = opts?.path?.trim() ? assertValidGitRelPath(opts.path.trim()) : undefined;
    const dirPath = this.repoDir(cleanWs, cleanName);

    if (!fs.existsSync(dirPath)) {
      throw AppError.notFound("REPO_NOT_FOUND", `内部 Git 仓库不存在: ${cleanWs}/${cleanName}`);
    }

    // Verify both refs exist to prevent confusing git errors
    const verifyBase = await runGitCommand(["--git-dir", dirPath, "rev-parse", "--verify", `${base}^{commit}`]);
    if (verifyBase.code !== 0) {
      throw AppError.badRequest(`基准分支或提交不存在: ${base}`, "VALIDATION_ERROR", { field: "base" });
    }
    const baseCommit = verifyBase.stdout.trim() || undefined;
    const verifyHead = await runGitCommand(["--git-dir", dirPath, "rev-parse", "--verify", `${head}^{commit}`]);
    if (verifyHead.code !== 0) {
      throw AppError.badRequest(`目标分支或提交不存在: ${head}`, "VALIDATION_ERROR", { field: "head" });
    }
    const headCommit = verifyHead.stdout.trim() || undefined;

    // Use Git's standard 3-dot PR diff (`base...head`, i.e. merge-base(base, head)..head)
    // whenever a common ancestor exists, so commits added to `base` after branching never
    // appear as false deletions on `head`. Fall back to 2-dot `[base, head]` only for unrelated histories.
    const mergeBaseRes = await runGitCommand([
      "--git-dir",
      dirPath,
      "merge-base",
      base,
      head,
    ]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
    const diffRangeArgs =
      mergeBaseRes.code === 0 && mergeBaseRes.stdout.trim()
        ? [`${base}...${head}`]
        : [base, head];

    const [nameStatusRes, revListRes, logRes] = await Promise.all([
      runGitCommand([
        "--git-dir",
        dirPath,
        "diff",
        "--no-ext-diff",
        "--name-status",
        ...diffRangeArgs,
        "--",
      ]),
      runGitCommand([
        "--git-dir",
        dirPath,
        "rev-list",
        "--left-right",
        "--count",
        `${base}...${head}`,
      ]).catch(() => ({ code: 1, stdout: "", stderr: "" })),
      runGitCommand([
        "--git-dir",
        dirPath,
        "log",
        "-n",
        "20",
        "--format=%H%x1f%h%x1f%s%x1f%an%x1f%cI",
        `${base}..${head}`,
      ]).catch(() => ({ code: 1, stdout: "", stderr: "" })),
    ]);

    if (nameStatusRes.code !== 0) {
      throw AppError.internal(`计算变更文件清单失败: ${nameStatusRes.stderr.trim()}`);
    }

    const files: InternalGitDiffFile[] = [];
    for (const line of nameStatusRes.stdout.trim().split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split("\t");
      const rawStatus = parts[0]?.trim() || "M";
      const filePath = parts.length >= 3 ? parts[2]! : parts[1] ?? "";
      if (!filePath) continue;
      const status = rawStatus.startsWith("A")
        ? "added"
        : rawStatus.startsWith("D")
          ? "deleted"
          : rawStatus.startsWith("R")
            ? "renamed"
            : "modified";
      files.push({ path: filePath, status });
    }

    let behindCount = 0;
    let aheadCount = 0;
    if (revListRes.code === 0 && revListRes.stdout.trim()) {
      const [leftRaw, rightRaw] = revListRes.stdout.trim().split(/\s+/);
      behindCount = Number.parseInt(leftRaw ?? "0", 10) || 0;
      aheadCount = Number.parseInt(rightRaw ?? "0", 10) || 0;
    }

    const commits: InternalGitCommitSummary[] = [];
    if (logRes.code === 0 && logRes.stdout.trim()) {
      for (const line of logRes.stdout.trim().split(/\r?\n/)) {
        if (!line.trim()) continue;
        const [hash, shortHash, subject, author, date] = line.split("\x1f");
        if (!hash || !shortHash) continue;
        commits.push({
          hash,
          shortHash,
          subject: subject ?? "",
          author: author ?? "",
          date: date ?? "",
        });
      }
    }

    const diffArgs = ["git", "--git-dir", dirPath, "diff", "--no-ext-diff", ...diffRangeArgs, "--"];
    if (selectedPath) {
      diffArgs.push(selectedPath);
    }

    const proc = Bun.spawn(diffArgs, {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, DEFAULT_GIT_CMD_TIMEOUT_MS);
    timer.unref?.();

    try {
      const [{ text, truncated }, stderr, code] = await Promise.all([
        readStreamCapped(proc.stdout, MAX_GIT_DIFF_BYTES),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (code !== 0 && !truncated) {
        throw AppError.internal(`计算 Diff 失败: ${stderr.trim()}`);
      }
      return {
        workspaceId: cleanWs,
        name: cleanName,
        base,
        head,
        ...(baseCommit ? { baseCommit } : {}),
        ...(headCommit ? { headCommit } : {}),
        files,
        diff: text,
        truncated,
        aheadCount,
        behindCount,
        commits,
        ...(selectedPath ? { selectedPath } : {}),
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
