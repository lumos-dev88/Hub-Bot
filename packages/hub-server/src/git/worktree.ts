/**
 * Hub-Bot — Local Task Worktree Isolation Lifecycle (`contract/hub-39-worktree-isolation-and-pr-gate-v1`)
 *
 * Encapsulates all local Git worktree creation, instant `node_modules` symlink reuse,
 * sensitive-file guarded branch pushing into the center bare repo, dual-gated safe cleanup,
 * and pure read-only worktree status inspection.
 *
 * Guarantees:
 *   - ZERO external npm dependencies
 *   - ZERO `console.log` (structured `createLogger`)
 *   - Strict `<hubDir>/worktrees/<workspaceId>/<slug>` containment (0700)
 *   - Per-`repoRoot` serialized locking to avoid concurrent `git worktree add/remove` races
 *   - Never touches `.gitignore` (idempotently writes `node_modules` to `<gitCommonDir>/info/exclude`)
 */

import fs from "node:fs";
import path from "node:path";
import type { SwarmTaskWorktreeRecord } from "../bots/types.js";
import { AppError } from "../core/http.js";
import { createLogger } from "../core/logger.js";
import {
  assertValidGitId,
  assertValidGitRef,
  normalizeEdgePushBranch,
  normalizeGitRepoNameFromDir,
  resolveGitTopLevel,
  type InternalGitStore,
} from "./store.js";

const wtLogger = createLogger({ module: "git-worktree" });

const DEFAULT_GIT_TIMEOUT_MS = 30_000;
const PUSH_GIT_TIMEOUT_MS = 45_000;
const MAX_DEDUP_SUFFIX = 99;

const repoWorktreeLocks = new Map<string, Promise<void>>();

function realpathSafe(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

function isPathInside(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isPathSameOrInside(candidate: string, root: string): boolean {
  return candidate === root || isPathInside(candidate, root);
}

async function withRepoWorktreeLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
  const key = realpathSafe(repoRoot);
  const prev = repoWorktreeLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(
    () => next,
    () => next,
  );
  repoWorktreeLocks.set(key, tail);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (repoWorktreeLocks.get(key) === tail) {
      repoWorktreeLocks.delete(key);
    }
  }
}

async function runGit(
  args: string[],
  opts?: { cwd?: string; timeoutMs?: number },
): Promise<{ code: number; stdout: string; stderr: string }> {
  const timeoutMs = Math.max(500, opts?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS);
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
      // ignore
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

export function isSensitiveWorktreePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const segments = normalized.split("/").filter(Boolean);
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (lower === ".env" || lower.startsWith(".env.")) return true;
    if (lower === "api-token") return true;
    if (lower === "credentials.json" || lower === "account.json") return true;
    if (lower.endsWith(".pem") || lower.endsWith(".key")) return true;
  }
  return false;
}

function deriveSlugFromBranch(branch: string): string {
  const withoutPrefix = branch.startsWith("bot/") ? branch.slice(4) : branch;
  const cleaned = withoutPrefix
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[^a-zA-Z0-9]+/, "")
    .replace(/\.{2,}/g, ".")
    .slice(0, 80)
    .replace(/[._-]+$/, "");
  return cleaned || "wt";
}

function realpathWithNearestAncestor(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    // Walk upward until an existing ancestor is found (handles macOS /var -> /private/var symlinks
    // for not-yet-created directories while still detecting any symlink escapes).
    const parts: string[] = [];
    let cur = abs;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) {
        return abs;
      }
      parts.unshift(path.basename(cur));
      cur = parent;
      if (fs.existsSync(cur)) {
        try {
          return path.join(fs.realpathSync(cur), ...parts);
        } catch {
          return abs;
        }
      }
    }
  }
}

function assertWorktreeContainment(hubDir: string, workspaceId: string, candidatePath: string): void {
  const safeWs = assertValidGitId(workspaceId, "workspaceId");
  const wsWorktreesRoot = path.resolve(hubDir, "worktrees", safeWs);
  const absCandidate = path.resolve(candidatePath);
  const realRoot = realpathWithNearestAncestor(wsWorktreesRoot);
  const realCandidate = realpathWithNearestAncestor(absCandidate);
  if (!isPathInside(realCandidate, realRoot)) {
    throw AppError.forbidden(`Worktree 真实路径越界，必须位于 <hubDir>/worktrees/${safeWs}/ 下`);
  }
}

async function resolveDefaultBaseBranch(
  repoRoot: string,
  explicitBaseBranch?: string,
): Promise<{ baseBranch: string; baseCommit: string }> {
  if (explicitBaseBranch?.trim()) {
    const validated = assertValidGitRef(explicitBaseBranch, "branch");
    const verify = await runGit([
      "-C",
      repoRoot,
      "rev-parse",
      "--verify",
      `refs/heads/${validated}^{commit}`,
    ]);
    if (verify.code !== 0 || !verify.stdout.trim()) {
      throw AppError.badRequest(`基准分支不存在: ${validated}`, "VALIDATION_ERROR", {
        field: "baseBranch",
      });
    }
    return { baseBranch: validated, baseCommit: verify.stdout.trim() };
  }

  // Always prefer canonical default branch (main -> master -> origin/HEAD -> current non-bot branch)
  // and NEVER implicitly branch from a dirty feature `bot/*` branch if a default branch exists.
  const candidates: string[] = ["main", "master"];

  const originHead = await runGit([
    "-C",
    repoRoot,
    "symbolic-ref",
    "--short",
    "refs/remotes/origin/HEAD",
  ]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
  if (originHead.code === 0 && originHead.stdout.trim()) {
    const stripped = originHead.stdout.trim().replace(/^origin\//, "");
    if (stripped && !candidates.includes(stripped)) {
      candidates.unshift(stripped);
    }
  }

  for (const name of candidates) {
    const check = await runGit([
      "-C",
      repoRoot,
      "rev-parse",
      "--verify",
      `refs/heads/${name}^{commit}`,
    ]);
    if (check.code === 0 && check.stdout.trim()) {
      return { baseBranch: name, baseCommit: check.stdout.trim() };
    }
  }

  // Fallback: current symbolic branch if not a bot/* branch, otherwise first local non-bot branch, otherwise HEAD.
  const curHead = await runGit(["-C", repoRoot, "symbolic-ref", "--short", "HEAD"]).catch(() => ({
    code: 1,
    stdout: "",
    stderr: "",
  }));
  const curName = curHead.code === 0 ? curHead.stdout.trim() : "";
  if (curName && !curName.startsWith("bot/")) {
    const rev = await runGit(["-C", repoRoot, "rev-parse", "--verify", `refs/heads/${curName}^{commit}`]);
    if (rev.code === 0 && rev.stdout.trim()) {
      return { baseBranch: curName, baseCommit: rev.stdout.trim() };
    }
  }

  const allLocal = await runGit([
    "-C",
    repoRoot,
    "for-each-ref",
    "--format=%(refname:short)",
    "refs/heads",
  ]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
  if (allLocal.code === 0) {
    for (const b of allLocal.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      if (b.startsWith("bot/")) continue;
      const rev = await runGit(["-C", repoRoot, "rev-parse", "--verify", `refs/heads/${b}^{commit}`]);
      if (rev.code === 0 && rev.stdout.trim()) {
        return { baseBranch: b, baseCommit: rev.stdout.trim() };
      }
    }
  }

  const headRev = await runGit(["-C", repoRoot, "rev-parse", "--verify", "HEAD^{commit}"]);
  if (headRev.code !== 0 || !headRev.stdout.trim()) {
    throw AppError.badRequest(
      "项目 Git 仓库尚无任何提交记录，无法创建隔离 worktree",
      "VALIDATION_ERROR",
      { field: "repoRoot" },
    );
  }
  return { baseBranch: curName || "HEAD", baseCommit: headRev.stdout.trim() };
}

function isRealDirectory(dirPath: string): boolean {
  try {
    const st = fs.lstatSync(dirPath);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

async function ensureNodeModulesExcluded(repoRoot: string): Promise<void> {
  const commonRes = await runGit(["-C", repoRoot, "rev-parse", "--git-common-dir"]);
  if (commonRes.code !== 0 || !commonRes.stdout.trim()) return;
  const commonDir = path.resolve(repoRoot, commonRes.stdout.trim());
  const infoDir = path.join(commonDir, "info");
  const excludeFile = path.join(infoDir, "exclude");
  try {
    fs.mkdirSync(infoDir, { recursive: true });
    let existing = "";
    if (fs.existsSync(excludeFile)) {
      existing = fs.readFileSync(excludeFile, "utf-8");
    }
    const lines = existing.split(/\r?\n/).map((line) => line.trim());
    if (!lines.includes("node_modules")) {
      const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
      fs.writeFileSync(excludeFile, `${existing}${prefix}node_modules\n`, "utf-8");
    }
  } catch (err) {
    wtLogger.warn("写入 .git/info/exclude 失败（不影响 worktree 创建）", {
      repoRoot,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

function symlinkNodeModulesIntoWorktree(repoRoot: string, worktreePath: string): number {
  let linked = 0;
  const symlinkType = process.platform === "win32" ? "junction" : "dir";

  const linkIfPresent = (src: string, dst: string) => {
    if (!isRealDirectory(src)) return;
    if (fs.existsSync(dst)) return;
    const dstParent = path.dirname(dst);
    if (!fs.existsSync(dstParent)) return;
    try {
      fs.symlinkSync(src, dst, symlinkType);
      linked++;
    } catch (err) {
      wtLogger.warn("软链 node_modules 失败（跳过该目录）", {
        src,
        dst,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  };

  // Depth 1: <repoRoot>/node_modules
  linkIfPresent(path.join(repoRoot, "node_modules"), path.join(worktreePath, "node_modules"));

  // Depth 2: <repoRoot>/packages/*/node_modules
  const packagesDir = path.join(repoRoot, "packages");
  if (isRealDirectory(packagesDir)) {
    try {
      const entries = fs.readdirSync(packagesDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const pkgNodeModules = path.join(packagesDir, entry.name, "node_modules");
        const wtPkgNodeModules = path.join(worktreePath, "packages", entry.name, "node_modules");
        linkIfPresent(pkgNodeModules, wtPkgNodeModules);
      }
    } catch {
      // best-effort scan
    }
  }

  return linked;
}

function parsePorcelainZ(stdout: string): Array<{ x: string; y: string; path: string }> {
  const entries: Array<{ x: string; y: string; path: string }> = [];
  if (!stdout) return entries;
  const tokens = stdout.split("\0");
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i]!;
    i++;
    if (token.length < 4) continue;
    const x = token[0]!;
    const y = token[1]!;
    const relPath = token.slice(3);
    // For rename/copy records in index or worktree, git emits an extra NUL-separated origPath.
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      i++;
    }
    if (relPath) {
      entries.push({ x, y, path: relPath });
    }
  }
  return entries;
}

export interface CreateLocalTaskWorktreeInput {
  hubDir: string;
  workspaceId: string;
  repoRoot: string;
  repoName?: string;
  taskId: string;
  assigneeBotId: string;
  branchName?: string;
  baseBranch?: string;
}

export async function createLocalTaskWorktree(
  input: CreateLocalTaskWorktreeInput,
): Promise<SwarmTaskWorktreeRecord> {
  const safeWs = assertValidGitId(input.workspaceId, "workspaceId");
  const topLevel = await resolveGitTopLevel(input.repoRoot);
  if (!topLevel) {
    throw AppError.badRequest(
      `指定目录不是有效的 Git 仓库，无法创建隔离 worktree: ${input.repoRoot}`,
      "VALIDATION_ERROR",
      { field: "repoRoot" },
    );
  }

  const realHub = realpathSafe(input.hubDir);
  if (isPathSameOrInside(topLevel, realHub)) {
    throw AppError.forbidden("禁止在 <HUB_DIR> 状态目录内部创建源码 worktree");
  }

  const repoName = input.repoName?.trim()
    ? assertValidGitId(input.repoName.trim().replace(/\.git$/i, ""), "name")
    : normalizeGitRepoNameFromDir(topLevel);

  const baseBranchCandidate = normalizeEdgePushBranch(
    input.branchName?.trim() || input.taskId,
    input.assigneeBotId,
  );

  return await withRepoWorktreeLock(topLevel, async () => {
    const { baseBranch, baseCommit } = await resolveDefaultBaseBranch(topLevel, input.baseBranch);
    const wsWorktreesDir = path.resolve(input.hubDir, "worktrees", safeWs);
    fs.mkdirSync(wsWorktreesDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(path.resolve(input.hubDir, "worktrees"), 0o700);
      fs.chmodSync(wsWorktreesDir, 0o700);
    } catch {
      // best-effort on non-POSIX
    }

    let chosenBranch = baseBranchCandidate;
    let chosenPath = path.join(wsWorktreesDir, deriveSlugFromBranch(chosenBranch));

    for (let attempt = 1; attempt <= MAX_DEDUP_SUFFIX; attempt++) {
      const candidateBranch =
        attempt === 1 ? baseBranchCandidate : `${baseBranchCandidate}-${attempt}`;
      const candidateSlug = deriveSlugFromBranch(candidateBranch);
      const candidatePath = path.join(wsWorktreesDir, candidateSlug);
      assertWorktreeContainment(input.hubDir, safeWs, candidatePath);

      const branchCheck = await runGit([
        "-C",
        topLevel,
        "rev-parse",
        "--verify",
        `refs/heads/${candidateBranch}`,
      ]);
      const branchExists = branchCheck.code === 0;
      const dirExists = fs.existsSync(candidatePath);

      if (!branchExists && !dirExists) {
        chosenBranch = candidateBranch;
        chosenPath = candidatePath;
        break;
      }
      if (attempt === MAX_DEDUP_SUFFIX) {
        throw AppError.conflict(
          "CONFLICT",
          `无法为分支 ${baseBranchCandidate} 分配唯一 worktree 名称（已重试 ${MAX_DEDUP_SUFFIX} 次）`,
        );
      }
    }

    assertWorktreeContainment(input.hubDir, safeWs, chosenPath);

    // Ensure `node_modules` is excluded in git common info/exclude BEFORE symlinking
    await ensureNodeModulesExcluded(topLevel);

    const baseRef = baseBranch === "HEAD" ? baseCommit : `refs/heads/${baseBranch}`;
    const addRes = await runGit([
      "-C",
      topLevel,
      "worktree",
      "add",
      "--no-track",
      "-b",
      chosenBranch,
      chosenPath,
      baseRef,
    ]);
    if (addRes.code !== 0) {
      throw AppError.internal(`创建本机隔离 worktree 失败: ${(addRes.stderr || addRes.stdout).trim()}`);
    }

    try {
      fs.chmodSync(chosenPath, 0o700);
    } catch {
      // best-effort on non-POSIX
    }

    const linkedModules = symlinkNodeModulesIntoWorktree(topLevel, chosenPath);
    const resolvedWorktreePath = realpathSafe(chosenPath);

    wtLogger.info("已创建本机任务隔离 worktree", {
      workspaceId: safeWs,
      taskId: input.taskId,
      repoName,
      branch: chosenBranch,
      baseBranch,
      baseCommit: baseCommit.slice(0, 8),
      worktreePath: resolvedWorktreePath,
      linkedModules,
    });

    return {
      mode: "worktree",
      repoRoot: topLevel,
      repoName,
      worktreePath: resolvedWorktreePath,
      branch: chosenBranch,
      baseBranch,
      baseCommit,
      status: "active",
      createdAt: new Date().toISOString(),
    };
  });
}

export interface PushLocalTaskWorktreeInput {
  hubDir: string;
  workspaceId: string;
  taskId: string;
  taskTitle: string;
  worktree: SwarmTaskWorktreeRecord;
  gitRepos: InternalGitStore;
  commitMessage?: string;
}

export interface PushLocalTaskWorktreeResult {
  repoName: string;
  repoUrl: string;
  branch: string;
  commitHash: string;
  filesCommitted: number;
  skippedFiles: string[];
  pushed: boolean;
  taskId: string;
  note?: string;
}

export async function pushLocalTaskWorktree(
  input: PushLocalTaskWorktreeInput,
): Promise<PushLocalTaskWorktreeResult> {
  const { worktree, taskId, taskTitle, gitRepos } = input;
  if (worktree.status !== "active") {
    throw AppError.badRequest(
      `任务 ${taskId} 的 worktree 当前状态为 ${worktree.status}，无法执行推送`,
      "VALIDATION_ERROR",
      { field: "taskId", status: worktree.status },
    );
  }

  assertWorktreeContainment(input.hubDir, input.workspaceId, worktree.worktreePath);
  if (!fs.existsSync(worktree.worktreePath)) {
    throw AppError.badRequest(
      `任务 ${taskId} 的隔离 worktree 目录已不存在: ${worktree.worktreePath}`,
      "VALIDATION_ERROR",
      { field: "worktreePath" },
    );
  }

  // Ensure `node_modules` stays ignored in common info/exclude
  await ensureNodeModulesExcluded(worktree.repoRoot);

  const statusRes = await runGit([
    "-C",
    worktree.worktreePath,
    "status",
    "--porcelain=v1",
    "-uall",
    "-z",
  ]);
  if (statusRes.code !== 0) {
    throw AppError.internal(`读取隔离 worktree 状态失败: ${statusRes.stderr.trim()}`);
  }

  const entries = parsePorcelainZ(statusRes.stdout);
  const skippedSet = new Set<string>();
  const safePaths: string[] = [];

  for (const entry of entries) {
    const relPath = entry.path;
    if (isSensitiveWorktreePath(relPath)) {
      skippedSet.add(relPath);
      // If a sensitive file was somehow already staged, unstage it immediately.
      if (entry.x !== " " && entry.x !== "?") {
        await runGit(["-C", worktree.worktreePath, "reset", "-q", "HEAD", "--", relPath]).catch(
          () => {},
        );
      }
      continue;
    }
    safePaths.push(relPath);
  }

  const skippedFiles = [...skippedSet];
  let filesCommitted = 0;

  if (safePaths.length > 0) {
    // Stage safe paths in chunks to avoid argv limits on huge change sets
    const chunkSize = 100;
    for (let i = 0; i < safePaths.length; i += chunkSize) {
      const chunk = safePaths.slice(i, i + chunkSize);
      const addRes = await runGit(["-C", worktree.worktreePath, "add", "-A", "--", ...chunk]);
      if (addRes.code !== 0) {
        throw AppError.internal(`暂存工作区变更失败: ${addRes.stderr.trim()}`);
      }
    }

    const stagedNamesRes = await runGit([
      "-C",
      worktree.worktreePath,
      "diff",
      "--cached",
      "--name-only",
    ]);
    const stagedList = stagedNamesRes.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

    if (stagedList.length > 0) {
      const nameCheck = await runGit(["-C", worktree.worktreePath, "config", "user.name"]).catch(
        () => ({ code: 1, stdout: "", stderr: "" }),
      );
      const emailCheck = await runGit(["-C", worktree.worktreePath, "config", "user.email"]).catch(
        () => ({ code: 1, stdout: "", stderr: "" }),
      );

      const commitArgs: string[] = ["-C", worktree.worktreePath];
      if (nameCheck.code !== 0 || !nameCheck.stdout.trim()) {
        commitArgs.push("-c", "user.name=Hub-Bot");
      }
      if (emailCheck.code !== 0 || !emailCheck.stdout.trim()) {
        commitArgs.push("-c", "user.email=hub-bot@local");
      }
      const message = input.commitMessage?.trim() || `chore(bot): ${taskTitle}`;
      commitArgs.push("commit", "-m", message);

      const commitRes = await runGit(commitArgs);
      if (commitRes.code !== 0) {
        throw AppError.internal(
          `提交工作区变更失败: ${(commitRes.stderr || commitRes.stdout).trim()}`,
        );
      }
      filesCommitted = stagedList.length;
    }
  }

  const headRes = await runGit(["-C", worktree.worktreePath, "rev-parse", "HEAD"]);
  if (headRes.code !== 0 || !headRes.stdout.trim()) {
    throw AppError.internal(`读取工作区 HEAD 提交失败: ${headRes.stderr.trim()}`);
  }
  const headCommit = headRes.stdout.trim();

  // Count commits ahead of baseCommit
  let aheadCount = 0;
  if (headCommit !== worktree.baseCommit) {
    const revCountRes = await runGit([
      "-C",
      worktree.worktreePath,
      "rev-list",
      "--count",
      `${worktree.baseCommit}..HEAD`,
    ]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
    aheadCount =
      revCountRes.code === 0
        ? Number.parseInt(revCountRes.stdout.trim(), 10) || 0
        : 1;
  }

  const safeWs = assertValidGitId(input.workspaceId, "workspaceId");
  const defaultClonePath = `/git/${safeWs}/${worktree.repoName}.git`;

  if (filesCommitted === 0 && aheadCount === 0) {
    return {
      repoName: worktree.repoName,
      repoUrl: defaultClonePath,
      branch: worktree.branch,
      commitHash: headCommit,
      filesCommitted: 0,
      skippedFiles,
      pushed: false,
      taskId,
      note: "工作区与基准分支无新增改动",
    };
  }

  // Ensure center bare repo exists & base branch is synced without rewinding ahead bare commits
  const synced = await gitRepos.ensureSyncedFromLocalDir({
    workspaceId: safeWs,
    name: worktree.repoName,
    localDir: worktree.repoRoot,
    branch: worktree.baseBranch,
    preserveAheadBare: true,
  });

  const bareRepoDir = gitRepos.repoDir(safeWs, worktree.repoName);
  const pushRes = await runGit(
    ["-C", worktree.worktreePath, "push", bareRepoDir, `HEAD:refs/heads/${worktree.branch}`],
    { timeoutMs: PUSH_GIT_TIMEOUT_MS },
  );
  if (pushRes.code !== 0) {
    throw AppError.internal(
      `推送隔离分支 ${worktree.branch} 至中心内部裸仓失败: ${(pushRes.stderr || pushRes.stdout).trim()}`,
    );
  }

  wtLogger.info("已推送本机隔离 worktree 分支至中心内部裸仓", {
    workspaceId: safeWs,
    taskId,
    repoName: worktree.repoName,
    branch: worktree.branch,
    commitHash: headCommit.slice(0, 8),
    filesCommitted,
    skippedCount: skippedFiles.length,
  });

  return {
    repoName: worktree.repoName,
    repoUrl: synced.repo.clonePath,
    branch: worktree.branch,
    commitHash: headCommit,
    filesCommitted,
    skippedFiles,
    pushed: true,
    taskId,
  };
}

export interface CleanupLocalTaskWorktreeInput {
  hubDir: string;
  workspaceId: string;
  worktree: SwarmTaskWorktreeRecord;
  gitRepos?: InternalGitStore;
  force?: boolean;
  deleteLocalBranch?: boolean;
  isBotBusy?: () => boolean;
  /** Optional known-merged/accepted commit SHA (e.g. `sourceCommit` during post-merge auto-cleanup). */
  acceptedHeadCommit?: string;
}

export interface CleanupLocalTaskWorktreeResult {
  cleaned: true;
  deletedLocalBranch: boolean;
}

async function isCommitSyncedOrAccepted(
  worktreePath: string,
  headCommit: string,
  worktree: SwarmTaskWorktreeRecord,
  bareRepoDir?: string,
  acceptedHeadCommit?: string,
): Promise<boolean> {
  if (headCommit === worktree.baseCommit) {
    return true;
  }

  const checkAncestorInWorktree = async (targetSha: string): Promise<boolean> => {
    if (!targetSha) return false;
    if (headCommit === targetSha) return true;
    const res = await runGit([
      "-C",
      worktreePath,
      "merge-base",
      "--is-ancestor",
      headCommit,
      targetSha,
    ]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
    return res.code === 0;
  };

  if (acceptedHeadCommit && (await checkAncestorInWorktree(acceptedHeadCommit))) {
    return true;
  }
  if (worktree.pushedCommit && (await checkAncestorInWorktree(worktree.pushedCommit))) {
    return true;
  }

  // Also check current bare repo branch head (covers manual `git push` without MCP `pushedCommit`)
  if (bareRepoDir && fs.existsSync(bareRepoDir)) {
    const bareBranchRev = await runGit([
      "--git-dir",
      bareRepoDir,
      "rev-parse",
      "--verify",
      `refs/heads/${worktree.branch}^{commit}`,
    ]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
    if (bareBranchRev.code === 0 && bareBranchRev.stdout.trim()) {
      const bareCommit = bareBranchRev.stdout.trim();
      if (bareCommit === headCommit) return true;
      const anc = await runGit([
        "--git-dir",
        bareRepoDir,
        "merge-base",
        "--is-ancestor",
        headCommit,
        bareCommit,
      ]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
      if (anc.code === 0) return true;
    }

    if (worktree.mergedCommit) {
      const mergedAnc = await runGit([
        "--git-dir",
        bareRepoDir,
        "merge-base",
        "--is-ancestor",
        headCommit,
        worktree.mergedCommit,
      ]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
      if (mergedAnc.code === 0) return true;
    }
  }

  return false;
}

export async function cleanupLocalTaskWorktree(
  input: CleanupLocalTaskWorktreeInput,
): Promise<CleanupLocalTaskWorktreeResult> {
  const { worktree, force = false, deleteLocalBranch = true } = input;
  assertWorktreeContainment(input.hubDir, input.workspaceId, worktree.worktreePath);

  if (!force) {
    // Gate 1: Refuse cleanup while assignee bot has an active turn running
    if (input.isBotBusy?.()) {
      throw AppError.conflict(
        "CONFLICT",
        "该员工当前仍有活跃回合在运行，禁止清理隔离 worktree（请等待空闲或传入 force=true 强制清理）",
        { reason: "bot_busy", branch: worktree.branch },
      );
    }

    // Gate 2: Refuse cleanup when worktree has uncommitted dirty changes or unpushed local commits
    if (fs.existsSync(worktree.worktreePath)) {
      const statusRes = await runGit(["-C", worktree.worktreePath, "status", "--porcelain"]);
      if (statusRes.code !== 0) {
        throw AppError.conflict(
          "CONFLICT",
          `无法确认 worktree 干净状态（${statusRes.stderr.trim()}），已保守保留现场`,
          { reason: "status_check_failed", branch: worktree.branch },
        );
      }
      if (statusRes.stdout.trim().length > 0) {
        throw AppError.conflict(
          "CONFLICT",
          "隔离 worktree 存在未提交或未跟踪的脏改动，已保留现场（请先推送或传入 force=true 强制清理）",
          { reason: "dirty_worktree", branch: worktree.branch },
        );
      }

      const headRes = await runGit(["-C", worktree.worktreePath, "rev-parse", "HEAD"]);
      if (headRes.code === 0 && headRes.stdout.trim()) {
        const headCommit = headRes.stdout.trim();
        let bareRepoDir: string | undefined;
        try {
          bareRepoDir = input.gitRepos?.repoDir(input.workspaceId, worktree.repoName);
        } catch {
          bareRepoDir = undefined;
        }
        const synced = await isCommitSyncedOrAccepted(
          worktree.worktreePath,
          headCommit,
          worktree,
          bareRepoDir,
          input.acceptedHeadCommit,
        );
        if (!synced) {
          throw AppError.conflict(
            "CONFLICT",
            `隔离 worktree 存在未推送至中心裸仓的本地提交（HEAD ${headCommit.slice(0, 8)}），已保留现场（请先推送或传入 force=true 强制清理）`,
            { reason: "unpushed_commits", branch: worktree.branch, headCommit },
          );
        }
      }
    }
  }

  return await withRepoWorktreeLock(worktree.repoRoot, async () => {
    if (fs.existsSync(worktree.worktreePath)) {
      const removeRes = await runGit([
        "-C",
        worktree.repoRoot,
        "worktree",
        "remove",
        "--force",
        worktree.worktreePath,
      ]);
      if (removeRes.code !== 0 && fs.existsSync(worktree.worktreePath)) {
        // Fallback if git metadata was already detached: safe rmSync (never follows symlinks)
        fs.rmSync(worktree.worktreePath, { recursive: true, force: true });
      }
    }

    await runGit(["-C", worktree.repoRoot, "worktree", "prune"]).catch(() => {});

    let deletedLocalBranch = false;
    if (deleteLocalBranch && worktree.branch.startsWith("bot/")) {
      const checkBranch = await runGit([
        "-C",
        worktree.repoRoot,
        "rev-parse",
        "--verify",
        `refs/heads/${worktree.branch}`,
      ]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
      if (checkBranch.code === 0) {
        const delRes = await runGit(["-C", worktree.repoRoot, "branch", "-D", worktree.branch]).catch(
          () => ({ code: 1, stdout: "", stderr: "" }),
        );
        deletedLocalBranch = delRes.code === 0;
      }
    }

    wtLogger.info("已清理本机隔离 worktree", {
      workspaceId: input.workspaceId,
      branch: worktree.branch,
      worktreePath: worktree.worktreePath,
      force,
      deletedLocalBranch,
    });

    return { cleaned: true, deletedLocalBranch };
  });
}

export interface LocalWorktreeInspection {
  exists: boolean;
  dirtyCount: number;
  aheadCount: number;
}

/**
 * Pure read-only inspection of a local task worktree (NEVER writes files or modifies git state).
 */
export async function inspectLocalWorktreeStatus(
  worktree: SwarmTaskWorktreeRecord,
): Promise<LocalWorktreeInspection> {
  if (!worktree.worktreePath || !fs.existsSync(worktree.worktreePath)) {
    return { exists: false, dirtyCount: 0, aheadCount: 0 };
  }

  const [statusRes, aheadRes] = await Promise.all([
    runGit(["-C", worktree.worktreePath, "status", "--porcelain"]).catch(() => ({
      code: 1,
      stdout: "",
      stderr: "",
    })),
    runGit([
      "-C",
      worktree.worktreePath,
      "rev-list",
      "--count",
      `${worktree.baseCommit}..HEAD`,
    ]).catch(() => ({ code: 1, stdout: "", stderr: "" })),
  ]);

  const dirtyCount =
    statusRes.code === 0
      ? statusRes.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean).length
      : 0;
  const aheadCount =
    aheadRes.code === 0 ? Number.parseInt(aheadRes.stdout.trim(), 10) || 0 : 0;

  return {
    exists: true,
    dirtyCount,
    aheadCount,
  };
}
