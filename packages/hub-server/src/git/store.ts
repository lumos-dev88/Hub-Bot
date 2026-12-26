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

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AppError } from "../core/http.js";
import { createLogger } from "../core/logger.js";
import type {
  InternalGitBranchInfo,
  InternalGitDiffFile,
  InternalGitDiffResult,
  InternalGitRepoInfo,
} from "./types.js";

const gitLogger = createLogger({ module: "git" });

export const VALID_GIT_IDENTIFIER_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const VALID_GIT_REF_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/;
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

export function assertValidGitRef(raw: string, field: "base" | "head"): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (
    !trimmed ||
    !VALID_GIT_REF_RE.test(trimmed) ||
    trimmed.startsWith("-") ||
    trimmed.includes("..") ||
    trimmed.includes("//") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".lock")
  ) {
    throw AppError.badRequest(`非法的 Git 引用 ${field}: ${trimmed || "(空)"}`, "VALIDATION_ERROR", {
      field,
    });
  }
  return trimmed;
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

  constructor(opts: InternalGitStoreOptions) {
    this.hubDir = opts.hubDir;
    this.gitRoot = path.resolve(opts.hubDir, "git");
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
  }): Promise<InternalGitRepoInfo> {
    const cleanWs = assertValidGitId(input.workspaceId, "workspaceId");
    const cleanName = assertValidGitId(input.name.replace(/\.git$/i, ""), "name");
    const dirPath = this.repoDir(cleanWs, cleanName);

    if (fs.existsSync(dirPath)) {
      throw AppError.conflict("CONFLICT", `内部 Git 仓库已存在: ${cleanWs}/${cleanName}`);
    }

    const seedDir = input.seedFromDir?.trim();
    if (seedDir) {
      const absSeed = path.resolve(seedDir);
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

    const initRes = await runGitCommand(["init", "--bare", "--initial-branch=main", dirPath]);
    if (initRes.code !== 0) {
      // Fallback for older git versions without --initial-branch
      const fallback = await runGitCommand(["init", "--bare", dirPath]);
      if (fallback.code !== 0) {
        throw AppError.internal(`初始化内部裸仓失败: ${fallback.stderr.trim() || initRes.stderr.trim()}`);
      }
      await runGitCommand(["--git-dir", dirPath, "symbolic-ref", "HEAD", "refs/heads/main"]);
    }

    try {
      fs.chmodSync(dirPath, 0o700);
    } catch {
      // best-effort
    }
    await runGitCommand(["--git-dir", dirPath, "config", "http.receivepack", "true"]);

    if (seedDir) {
      try {
        await this.seedBareRepoFromDir(dirPath, path.resolve(seedDir));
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

  private async seedBareRepoFromDir(bareDir: string, sourceDir: string): Promise<void> {
    const isGitRes = await runGitCommand(["-C", sourceDir, "rev-parse", "--is-inside-work-tree"]);
    const hasHeadRes =
      isGitRes.code === 0 && isGitRes.stdout.trim() === "true"
        ? await runGitCommand(["-C", sourceDir, "rev-parse", "--verify", "HEAD"])
        : { code: 1, stdout: "", stderr: "" };

    if (hasHeadRes.code === 0) {
      const pushRes = await runGitCommand(["-C", sourceDir, "push", bareDir, "HEAD:refs/heads/main"], {
        timeoutMs: 45_000,
      });
      if (pushRes.code !== 0) {
        throw AppError.internal(`从本地 Git 仓库初始化内部裸仓失败: ${pushRes.stderr.trim()}`);
      }
      return;
    }

    // Plain non-Git directory (or Git repo without commits): stage safe copy in tmpdir and push
    const tmpStage = fs.mkdtempSync(path.join(os.tmpdir(), "hub-git-seed-"));
    try {
      fs.chmodSync(tmpStage, 0o700);
      const copied = copySafeTreeForSeed(sourceDir, tmpStage);
      if (copied === 0) return;

      const initTmp = await runGitCommand(["init", "--initial-branch=main", tmpStage]);
      if (initTmp.code !== 0) {
        await runGitCommand(["init", tmpStage]);
        await runGitCommand(["-C", tmpStage, "checkout", "-b", "main"]);
      }
      await runGitCommand(["-C", tmpStage, "config", "user.name", "Hub-Bot"]);
      await runGitCommand(["-C", tmpStage, "config", "user.email", "hub-bot@local"]);
      await runGitCommand(["-C", tmpStage, "add", "-A"]);
      const commitRes = await runGitCommand(["-C", tmpStage, "commit", "-m", "chore: initial seed"]);
      if (commitRes.code !== 0) {
        throw AppError.internal(`提交初始种子快照失败: ${commitRes.stderr.trim()}`);
      }
      const pushRes = await runGitCommand(["-C", tmpStage, "push", bareDir, "HEAD:refs/heads/main"], {
        timeoutMs: 45_000,
      });
      if (pushRes.code !== 0) {
        throw AppError.internal(`推送初始种子快照失败: ${pushRes.stderr.trim()}`);
      }
    } finally {
      try {
        fs.rmSync(tmpStage, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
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

  async diffRefs(
    workspaceId: string,
    rawName: string,
    rawBase: string,
    rawHead: string,
  ): Promise<InternalGitDiffResult> {
    const cleanWs = assertValidGitId(workspaceId, "workspaceId");
    const cleanName = assertValidGitId(rawName.replace(/\.git$/i, ""), "repo");
    const base = assertValidGitRef(rawBase, "base");
    const head = assertValidGitRef(rawHead, "head");
    const dirPath = this.repoDir(cleanWs, cleanName);

    if (!fs.existsSync(dirPath)) {
      throw AppError.notFound("REPO_NOT_FOUND", `内部 Git 仓库不存在: ${cleanWs}/${cleanName}`);
    }

    // Verify both refs exist to prevent confusing git errors
    const verifyBase = await runGitCommand(["--git-dir", dirPath, "rev-parse", "--verify", `${base}^{commit}`]);
    if (verifyBase.code !== 0) {
      throw AppError.badRequest(`基准分支或提交不存在: ${base}`, "VALIDATION_ERROR", { field: "base" });
    }
    const verifyHead = await runGitCommand(["--git-dir", dirPath, "rev-parse", "--verify", `${head}^{commit}`]);
    if (verifyHead.code !== 0) {
      throw AppError.badRequest(`目标分支或提交不存在: ${head}`, "VALIDATION_ERROR", { field: "head" });
    }

    const nameStatusRes = await runGitCommand([
      "--git-dir",
      dirPath,
      "diff",
      "--no-ext-diff",
      "--name-status",
      base,
      head,
      "--",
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

    const proc = Bun.spawn(
      ["git", "--git-dir", dirPath, "diff", "--no-ext-diff", base, head, "--"],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      },
    );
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
        files,
        diff: text,
        truncated,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
