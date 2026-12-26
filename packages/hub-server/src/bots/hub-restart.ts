/**
 * Forge Hub — Safe Self-Restart & Watchdog Module
 *
 * Exposes the `restart_hub` MCP tool and a detached watchdog runner so Hub can
 * safely restart itself without dropping the MCP response or stranding remote
 * channels if new code fails to boot:
 *
 *   1. Validate guardrails (`confirm: true`, non-empty `reason`, lock/cooldown).
 *   2. If `sync: true`, preflight-check the source entrypoint BEFORE touching the
 *      running Hub. Bad code is rejected immediately with zero downtime.
 *   3. Write a 0600 job spec file and spawn a detached watchdog subprocess.
 *   4. Return MCP confirmation immediately; after a short delay the watchdog:
 *      - backs up current runtime files to `<hubDir>/.restart-backup/`
 *      - stops the old Hub PID gracefully (SIGTERM -> SIGKILL fallback)
 *      - optionally syncs verified server/dashboard artifacts into `<hubDir>`
 *      - starts the new Hub (launchctl on macOS when available, or direct detached spawn)
 *      - polls `/health`; if unhealthy, restores the backup and relaunches old Hub
 *      - writes `<hubDir>/last-restart.json` and notifies WeChat independently of Hub
 */

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { getHubDir } from "../core/config.js";
import { resolveHubPort } from "../core/env.js";
import { sendText } from "../channels/wechat/ilink.js";

export const RESTART_HUB_TOOL = {
  name: "restart_hub",
  description:
    "安全重启 Forge Hub 服务（内置预检、备份、健康探测与失败自动回滚，并在完成后独立通知微信）。高影响运维操作：会中断当前所有活跃会话约 2~5 秒，仅限用户明确要求重启或上线后端代码时调用，且必须显式传 confirm: true 与 reason。",
  inputSchema: {
    type: "object",
    properties: {
      confirm: {
        type: "boolean",
        description: "必须为 true 才会执行重启，用于防止误触发",
      },
      reason: {
        type: "string",
        description: "本次重启原因（将记录到日志与重启报告中）",
      },
      sync: {
        type: "boolean",
        description: "可选：重启前先将源码仓库最新 hub-server 代码（及已构建的 hub-dashboard/dist）预检并同步到运行时目录，默认 false",
      },
      sourceDir: {
        type: "string",
        description: "可选：当 sync=true 时指定 devtailor-hub 源码根目录，留空则自动探测",
      },
      resumePrompt: {
        type: "string",
        description:
          "可选：Hub 重启就绪后自动唤醒当前 Bot 继续执行的内部续跑指令（如验证新代码并向用户汇报）。默认自动开启续跑，不填则使用默认续跑提示；该钩子作为中间态静默触发，不会渲染为用户消息。",
      },
      autoResume: {
        type: "boolean",
        description: "可选：是否在重启就绪后自动唤醒当前 Bot 续跑，默认 true；传 false 可关闭",
      },
      requestId: {
        type: "string",
        description:
          "可选：多 L1 协同审批或等待在跑任务排空时返回的协同请求 ID（rreq-...）；收到系统排空/审批通过回执后携带此 ID 复调以正式触发重启",
      },
    },
    required: ["confirm", "reason"],
  },
};

export interface RestartWechatTarget {
  baseUrl: string;
  token: string;
  toUserId: string;
  contextToken: string;
}

export interface HubRestartRequest {
  confirm?: boolean;
  reason?: string;
  sync?: boolean;
  sourceDir?: string;
  botId?: string;
  originChannel?: string;
  resumePrompt?: string;
  autoResume?: boolean;
  // Injectable overrides for isolated testing
  hubDir?: string;
  port?: number;
  healthUrl?: string;
  targetPid?: number;
  delayMs?: number;
  stopTimeoutMs?: number;
  healthTimeoutMs?: number;
  cooldownMs?: number;
  useLaunchd?: boolean;
  startCommand?: string[];
  startEnv?: Record<string, string>;
  notifyWechat?: RestartWechatTarget | null;
  enableWechatFallbackScript?: boolean;
  spawnImpl?: typeof spawn;
}

export interface ActiveBusyBotWarning {
  botId: string;
  botName: string;
  activeTurns: number;
  statusLabel?: string;
}

export interface HubRestartResponse {
  accepted: boolean;
  message: string;
  status?: "accepted" | "pending_coordination" | "rejected";
  requestId?: string;
  jobId?: string;
  backupDir?: string;
  activeBotsWarning?: ActiveBusyBotWarning[];
  waitingBusyBots?: ActiveBusyBotWarning[];
  pendingApproverBotIds?: string[];
}

interface WatchdogJobSpec {
  jobId: string;
  reason: string;
  hubDir: string;
  port: number;
  healthUrl: string;
  targetPid: number;
  delayMs: number;
  stopTimeoutMs: number;
  healthTimeoutMs: number;
  sync: boolean;
  sourceDir?: string;
  backupDir: string;
  useLaunchd: boolean;
  startCommand?: string[];
  startEnv?: Record<string, string>;
  bunPath: string;
  notifyWechat?: RestartWechatTarget | null;
  enableWechatFallbackScript: boolean;
  hasResumeHook?: boolean;
  startedAtMs?: number;
}

export interface WatchdogRuntimeDeps {
  execFileSyncImpl?: typeof execFileSync;
  launchdPlistPath?: string;
  launchdBootstrapRetries?: number;
  launchdBootstrapRetryDelayMs?: number;
  fetchImpl?: typeof fetch;
}

interface LaunchAgentTarget {
  domain: string;
  label: string;
  fullLabel: string;
  plist: string;
}

export interface PollHealthOptions {
  excludePid?: number;
  expectedPid?: number;
}

export interface PendingPostRestartHook {
  jobId: string;
  botId: string;
  channel: string;
  resumePrompt: string;
  reason: string;
  createdAt: number;
  notifyWechat?: RestartWechatTarget | null;
}

export interface ConsumedPostRestartHook {
  hook: PendingPostRestartHook;
  lastRestart: LastRestartRecord | null;
}

interface RestartLockState {
  inProgress: boolean;
  jobId: string;
  pid?: number;
  reason: string;
  startedAt: number;
  completedAt?: number;
}

export interface LastRestartRecord {
  jobId: string;
  reason: string;
  sync: boolean;
  status: "restarted" | "rolled_back" | "failed";
  detail: string;
  startedAt: string;
  finishedAt: string;
  newPid?: number;
  rolledBack?: boolean;
}

const DEFAULT_DELAY_MS = 350;
const DEFAULT_STOP_TIMEOUT_MS = 5_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 10_000;
const DEFAULT_COOLDOWN_MS = 30_000;
const STALE_LOCK_MS = 90_000;

const SYNC_SKIP_NAMES = new Set([
  "hub-config.json",
  "api-token",
  "lock.json",
  "hub.pid",
  "queue.db",
  "queue.db-shm",
  "queue.db-wal",
  "restart.lock.json",
  "last-restart.json",
]);

const SYNC_SKIP_DIRS = new Set([
  "state",
  "devtailor",
  "sendable",
  "node_modules",
  "package",
  "hub-dashboard",
  ".restart-backup",
  ".git",
]);

const SYNC_EXTENSIONS = new Set([".ts", ".json", ".lock"]);

function lockFilePath(hubDir: string): string {
  return path.join(hubDir, "restart.lock.json");
}

function lastRestartFilePath(hubDir: string): string {
  return path.join(hubDir, "last-restart.json");
}

function pendingPostRestartHookPath(hubDir: string): string {
  return path.join(hubDir, ".pending-post-restart.json");
}

/**
 * Consume the one-shot post-restart resume hook written before Hub restarted.
 * Always unlinks the file BEFORE returning so a crash can never trigger a restart loop.
 */
export function consumePendingPostRestartHook(
  hubDir: string = getHubDir(),
  maxAgeMs = 120_000,
): ConsumedPostRestartHook | null {
  const hookPath = pendingPostRestartHookPath(hubDir);
  if (!fs.existsSync(hookPath)) return null;
  const hook = readJsonSafe<PendingPostRestartHook>(hookPath);
  try {
    fs.unlinkSync(hookPath);
  } catch {
    // ignore
  }
  if (!hook || !hook.botId || !hook.resumePrompt?.trim()) return null;
  if (typeof hook.createdAt !== "number" || Date.now() - hook.createdAt > maxAgeMs) {
    return null;
  }
  const last = readJsonSafe<LastRestartRecord>(lastRestartFilePath(hubDir));
  return {
    hook,
    lastRestart: last && last.jobId === hook.jobId ? last : null,
  };
}

function readJsonSafe<T>(filePath: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf-8")) as T;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath: string, data: unknown, mode = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf-8", mode });
  fs.renameSync(tmp, filePath);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function findServerEntrypoint(rootDir: string): string | null {
  const candidates = [
    path.join(rootDir, "package", "packages", "hub-server", "src", "index.ts"),
    path.join(rootDir, "packages", "hub-server", "src", "index.ts"),
    path.join(rootDir, "src", "index.ts"),
    path.join(rootDir, "hub-server", "hub.ts"),
    path.join(rootDir, "hub.ts"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

interface RuntimeSyncTargets {
  staged: boolean;
  serverDir: string;
  webDistDir: string;
  cliDir: string | null;
  spawnCwd: string;
}

function resolveRuntimeSyncTargets(hubDir: string): RuntimeSyncTargets {
  const stagedPackageRoot = path.join(hubDir, "package");
  const stagedServerDir = path.join(stagedPackageRoot, "packages", "hub-server");
  if (fs.existsSync(stagedServerDir)) {
    return {
      staged: true,
      serverDir: stagedServerDir,
      webDistDir: path.join(stagedPackageRoot, "packages", "hub-web", "dist"),
      cliDir: path.join(stagedPackageRoot, "packages", "hub-cli"),
      spawnCwd: stagedPackageRoot,
    };
  }
  const legacyDashDist = path.join(hubDir, "hub-dashboard", "dist");
  return {
    staged: false,
    serverDir: hubDir,
    webDistDir: fs.existsSync(legacyDashDist) ? legacyDashDist : path.join(hubDir, "hub-web", "dist"),
    cliDir: null,
    spawnCwd: hubDir,
  };
}

function resolveSourceDir(hubDir: string, explicit?: string): string | null {
  const candidates = [
    explicit?.trim(),
    process.env.HUB_BOT_SOURCE_DIR?.trim(),
    process.env.FORGE_HUB_SOURCE_DIR?.trim(),
    path.resolve(import.meta.dir, "..", "..", "..", ".."),
    path.resolve(import.meta.dir, "..", ".."),
    path.join(hubDir, "package"),
  ].filter((v): v is string => Boolean(v));

  for (const dir of candidates) {
    const resolved = path.resolve(dir);
    if (findServerEntrypoint(resolved)) {
      return resolved;
    }
  }
  return null;
}

/**
 * Preflight-check that the candidate server entrypoint parses and bundles cleanly
 * without touching any running process or runtime directory.
 */
export function preflightCheckHubSource(sourceDir: string, bunPath = process.execPath): { ok: boolean; error?: string } {
  const entry = findServerEntrypoint(sourceDir);
  if (!entry) {
    return { ok: false, error: `未找到入口文件 (packages/hub-server/src/index.ts): ${sourceDir}` };
  }
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "hub-bot-preflight-"));
  try {
    const res = Bun.spawnSync([bunPath, "build", "--target=bun", entry, "--outdir", tmpOut], {
      cwd: sourceDir,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (res.exitCode !== 0) {
      const stderr = new TextDecoder().decode(res.stderr).trim();
      const stdout = new TextDecoder().decode(res.stdout).trim();
      return { ok: false, error: (stderr || stdout || `bun build exited with code ${res.exitCode}`).slice(0, 600) };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  } finally {
    try {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

function shouldSyncSourceFile(fileName: string): boolean {
  const ext = path.extname(fileName);
  return SYNC_EXTENSIONS.has(ext) && !fileName.endsWith(".test.ts");
}

function isExistingDir(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isDirectory();
  } catch {
    return false;
  }
}

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isSymbolicLinkPath(filePath: string): boolean {
  try {
    return fs.lstatSync(filePath).isSymbolicLink();
  } catch {
    return false;
  }
}

function copyFileNoFollow(srcPath: string, dstPath: string): void {
  if (isSymbolicLinkPath(dstPath)) {
    fs.unlinkSync(dstPath);
  }
  const tmpPath = `${dstPath}.sync.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.copyFileSync(srcPath, tmpPath);
    fs.renameSync(tmpPath, dstPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

function pruneStaleSyncedTree(srcDir: string, dstDir: string): void {
  const prune = (srcCur: string | null, dstCur: string) => {
    for (const entry of fs.readdirSync(dstCur, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name.startsWith(".restart-")) {
        continue;
      }
      if (entry.isSymbolicLink()) continue;
      const dstPath = path.join(dstCur, entry.name);
      const srcPath = srcCur ? path.join(srcCur, entry.name) : null;
      if (entry.isDirectory()) {
        const srcHasDir = Boolean(srcPath && isExistingDir(srcPath));
        prune(srcHasDir ? srcPath : null, dstPath);
        if (!srcHasDir) {
          try {
            if (fs.readdirSync(dstPath).length === 0) {
              fs.rmdirSync(dstPath);
            }
          } catch {
            // ignore non-empty or concurrent removal
          }
        }
      } else if (entry.isFile()) {
        if (!shouldSyncSourceFile(entry.name)) continue;
        const srcHasFile = Boolean(srcPath && isExistingFile(srcPath));
        if (!srcHasFile) {
          fs.unlinkSync(dstPath);
        }
      }
    }
  };
  prune(srcDir, dstDir);
}

function copyFilteredServerTree(srcRoot: string, dstRoot: string, opts?: { pruneSrc?: boolean }): void {
  const walk = (srcDir: string, dstDir: string, isTopLevel: boolean) => {
    if (!isTopLevel && isSymbolicLinkPath(dstDir)) {
      fs.unlinkSync(dstDir);
    }
    fs.mkdirSync(dstDir, { recursive: true });
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      if (isTopLevel && SYNC_SKIP_DIRS.has(entry.name)) continue;
      if (entry.name.startsWith(".restart-")) continue;
      if (entry.isSymbolicLink()) continue;
      const srcPath = path.join(srcDir, entry.name);
      const dstPath = path.join(dstDir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git") continue;
        walk(srcPath, dstPath, false);
      } else if (entry.isFile()) {
        if (isTopLevel && SYNC_SKIP_NAMES.has(entry.name)) continue;
        if (!shouldSyncSourceFile(entry.name)) continue;
        copyFileNoFollow(srcPath, dstPath);
      }
    }
  };
  walk(srcRoot, dstRoot, true);

  if (opts?.pruneSrc) {
    const srcSubdir = path.join(srcRoot, "src");
    const dstSubdir = path.join(dstRoot, "src");
    if (isExistingDir(srcSubdir) && isExistingDir(dstSubdir) && !isSymbolicLinkPath(dstSubdir)) {
      pruneStaleSyncedTree(srcSubdir, dstSubdir);
    }
  }
}

function backupRuntimeFiles(hubDir: string, backupDir: string): void {
  const targets = resolveRuntimeSyncTargets(hubDir);
  fs.rmSync(backupDir, { recursive: true, force: true });
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  copyFilteredServerTree(targets.serverDir, path.join(backupDir, "server"));

  if (targets.cliDir && fs.existsSync(targets.cliDir)) {
    copyFilteredServerTree(targets.cliDir, path.join(backupDir, "cli"));
  }

  if (fs.existsSync(targets.webDistDir)) {
    fs.cpSync(targets.webDistDir, path.join(backupDir, "dashboard-dist"), { recursive: true });
  }
}

function restoreRuntimeBackup(backupDir: string, hubDir: string): void {
  const targets = resolveRuntimeSyncTargets(hubDir);
  const serverBak = path.join(backupDir, "server");
  if (fs.existsSync(serverBak)) {
    copyFilteredServerTree(serverBak, targets.serverDir, { pruneSrc: true });
  }
  const cliBak = path.join(backupDir, "cli");
  if (targets.cliDir && fs.existsSync(cliBak)) {
    copyFilteredServerTree(cliBak, targets.cliDir, { pruneSrc: true });
  }
  const dashBak = path.join(backupDir, "dashboard-dist");
  if (fs.existsSync(dashBak)) {
    const dst = targets.webDistDir;
    const tmp = `${dst}.restore.${Date.now()}`;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.cpSync(dashBak, tmp, { recursive: true });
    fs.rmSync(dst, { recursive: true, force: true });
    fs.renameSync(tmp, dst);
  }
}

export function syncSourceIntoRuntime(sourceDir: string, hubDir: string): void {
  const targets = resolveRuntimeSyncTargets(hubDir);
  const newServerSrc = path.join(sourceDir, "packages", "hub-server");
  const legacyServerSrc = path.join(sourceDir, "hub-server");
  if (fs.existsSync(newServerSrc)) {
    copyFilteredServerTree(newServerSrc, targets.serverDir, { pruneSrc: true });
  } else if (fs.existsSync(legacyServerSrc)) {
    copyFilteredServerTree(legacyServerSrc, targets.serverDir, { pruneSrc: true });
  }

  const cliSrc = path.join(sourceDir, "packages", "hub-cli");
  if (targets.cliDir && fs.existsSync(cliSrc)) {
    copyFilteredServerTree(cliSrc, targets.cliDir, { pruneSrc: true });
  }

  const webDistCandidates = [
    path.join(sourceDir, "packages", "hub-web", "dist"),
    path.join(sourceDir, "hub-dashboard", "dist"),
  ];
  for (const dashDistSrc of webDistCandidates) {
    if (fs.existsSync(path.join(dashDistSrc, "index.html"))) {
      const dst = targets.webDistDir;
      const tmp = `${dst}.sync.${Date.now()}`;
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.cpSync(dashDistSrc, tmp, { recursive: true });
      fs.rmSync(dst, { recursive: true, force: true });
      fs.renameSync(tmp, dst);
      break;
    }
  }

  // Persist short Git commit hashes for staged runtime (since `.git` is excluded from sync):
  // - `.hub-git-version`: full repository HEAD
  // - `.hub-edge-git-version`: latest commit touching `packages/hub-node` or `packages/hub-node-web` (fallback HEAD)
  try {
    const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
    const rev = Bun.spawnSync(["git", "-C", sourceDir, "rev-parse", "--short=7", "HEAD"], {
      stdout: "pipe",
      stderr: "pipe",
      env: gitEnv,
    });
    const headHash = rev.exitCode === 0 ? rev.stdout.toString("utf-8").trim() : "";
    const validHead = /^[0-9a-f]{7,40}$/i.test(headHash) ? headHash : "";

    const edgeRev = Bun.spawnSync(
      [
        "git",
        "-C",
        sourceDir,
        "log",
        "-n",
        "1",
        "--abbrev=7",
        "--format=%h",
        "--",
        "packages/hub-node",
        "packages/hub-node-web",
      ],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: gitEnv,
      },
    );
    const edgeHashRaw = edgeRev.exitCode === 0 ? edgeRev.stdout.toString("utf-8").trim() : "";
    const validEdge = /^[0-9a-f]{7,40}$/i.test(edgeHashRaw) ? edgeHashRaw : validHead;

    const pkgRoot = path.resolve(targets.serverDir, "../..");
    if (fs.existsSync(pkgRoot)) {
      if (validHead) {
        fs.writeFileSync(path.join(pkgRoot, ".hub-git-version"), `${validHead}\n`, "utf-8");
      }
      if (validEdge) {
        fs.writeFileSync(path.join(pkgRoot, ".hub-edge-git-version"), `${validEdge}\n`, "utf-8");
      }
    }
  } catch {
    // non-fatal when sourceDir has no git repo
  }
}

async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await Bun.sleep(100);
  }
  return !isPidAlive(pid);
}

async function stopPidGracefully(pid: number, timeoutMs: number): Promise<void> {
  if (!isPidAlive(pid)) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  if (await waitForPidExit(pid, timeoutMs)) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    return;
  }
  await waitForPidExit(pid, 2_000);
}

async function canBindHostPort(host: string, port: number): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", () => {
      resolve(false);
    });
    srv.listen({ host, port, exclusive: true }, () => {
      srv.close(() => resolve(true));
    });
  });
}

async function canBindPort(port: number): Promise<boolean> {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return true;
  // On macOS/BSD with default SO_REUSEADDR, binding 0.0.0.0 can succeed while 127.0.0.1 is
  // bound (and vice versa). Check sequentially so the two probes never conflict with each other.
  if (!(await canBindHostPort("127.0.0.1", port))) return false;
  return await canBindHostPort("0.0.0.0", port);
}

export async function waitForPortFree(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await canBindPort(port)) return true;
    await Bun.sleep(100);
  }
  return await canBindPort(port);
}

function extractHealthPid(body: Record<string, unknown>): number | undefined {
  const topPid = body.pid;
  if (typeof topPid === "number" && Number.isInteger(topPid) && topPid > 0) {
    return topPid;
  }
  const data = body.data;
  if (data && typeof data === "object") {
    const dataPid = (data as Record<string, unknown>).pid;
    if (typeof dataPid === "number" && Number.isInteger(dataPid) && dataPid > 0) {
      return dataPid;
    }
  }
  return undefined;
}

export async function pollHealth(
  healthUrl: string,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
  opts?: PollHealthOptions,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // If we directly spawned a child process and it already exited (e.g. EADDRINUSE / boot crash),
    // fail fast instead of waiting out the full timeout or misattributing a dying old process.
    if (opts?.expectedPid && !isPidAlive(opts.expectedPid)) {
      return false;
    }
    try {
      const res = await fetchImpl(healthUrl, { signal: AbortSignal.timeout(1_500) });
      if (res.ok) {
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (body !== null && body.ok === true) {
          const reportedPid = extractHealthPid(body);
          if (opts?.excludePid && reportedPid === opts.excludePid) {
            // Still hitting the shutting-down old Hub instance; keep waiting.
          } else if (opts?.expectedPid && reportedPid !== undefined && reportedPid !== opts.expectedPid) {
            // Hitting a different process than the freshly spawned child; keep waiting.
          } else if (opts?.expectedPid && !isPidAlive(opts.expectedPid)) {
            return false;
          } else {
            return true;
          }
        }
      }
    } catch {
      // not up yet
    }
    await Bun.sleep(250);
  }
  return false;
}

function resolveActiveLaunchAgent(
  job: WatchdogJobSpec,
  deps?: WatchdogRuntimeDeps,
): LaunchAgentTarget | null {
  if (!job.useLaunchd || job.startCommand) return null;
  if (!deps?.launchdPlistPath && os.platform() !== "darwin") return null;

  const uid = os.userInfo().uid;
  const domain = `gui/${uid}`;

  if (deps?.launchdPlistPath) {
    if (!fs.existsSync(deps.launchdPlistPath)) return null;
    const label = path.basename(deps.launchdPlistPath, ".plist");
    return { domain, label, fullLabel: `${domain}/${label}`, plist: deps.launchdPlistPath };
  }

  const launchAgentsDir = path.join(os.homedir(), "Library", "LaunchAgents");
  const plistCandidates: Array<{ label: string; plist: string }> = [
    { label: "com.hub-bot", plist: path.join(launchAgentsDir, "com.hub-bot.plist") },
    { label: "com.forge-hub", plist: path.join(launchAgentsDir, "com.forge-hub.plist") },
  ];
  const active = plistCandidates.find((c) => fs.existsSync(c.plist));
  if (!active) return null;
  return {
    domain,
    label: active.label,
    fullLabel: `${domain}/${active.label}`,
    plist: active.plist,
  };
}

function bootoutLaunchAgent(
  agent: LaunchAgentTarget | null,
  deps?: WatchdogRuntimeDeps,
): void {
  if (!agent) return;
  const execFn = deps?.execFileSyncImpl ?? execFileSync;
  try {
    execFn("launchctl", ["bootout", agent.fullLabel], { stdio: "ignore" });
  } catch {
    // ignore if not currently loaded
  }
}

async function startHubProcess(
  job: WatchdogJobSpec,
  agent: LaunchAgentTarget | null,
  deps?: WatchdogRuntimeDeps,
): Promise<number | undefined> {
  if (agent) {
    const execFn = deps?.execFileSyncImpl ?? execFileSync;
    const maxRetries = Math.max(1, deps?.launchdBootstrapRetries ?? 6);
    const retryDelayMs = Math.max(20, deps?.launchdBootstrapRetryDelayMs ?? 350);

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        execFn("launchctl", ["bootstrap", agent.domain, agent.plist], { stdio: "ignore" });
        return undefined;
      } catch {
        if (attempt + 1 < maxRetries) {
          await Bun.sleep(retryDelayMs);
        }
      }
    }
    // All launchctl bootstrap retries exhausted: ensure port is free before falling back to direct spawn.
    await waitForPortFree(job.port, 2_000);
  }

  const targets = resolveRuntimeSyncTargets(job.hubDir);
  const runtimeEntry = findServerEntrypoint(job.hubDir) || path.join(job.hubDir, "src", "index.ts");
  const cmd = job.startCommand?.length ? job.startCommand : [job.bunPath, runtimeEntry];
  fs.mkdirSync(job.hubDir, { recursive: true });
  const outFd = fs.openSync(path.join(job.hubDir, "hub.log"), "a");
  const errFd = fs.openSync(path.join(job.hubDir, "hub-stderr.log"), "a");
  try {
    const child = spawn(cmd[0], cmd.slice(1), {
      cwd: targets.spawnCwd,
      env: {
        ...process.env,
        HUB_BOT_DIR: job.hubDir,
        FORGE_HUB_DIR: job.hubDir,
        HUB_BOT_PORT: String(job.port),
        FORGE_HUB_PORT: String(job.port),
        ...(job.startEnv ?? {}),
      },
      detached: true,
      stdio: ["ignore", outFd, errFd],
    });
    child.unref();
    return child.pid;
  } finally {
    try { fs.closeSync(outFd); } catch { /* ignore */ }
    try { fs.closeSync(errFd); } catch { /* ignore */ }
  }
}

function isHubEmergencyLocked(hubDir: string): boolean {
  const emergencyLockPath = path.join(hubDir, "lock.json");
  if (!fs.existsSync(emergencyLockPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(emergencyLockPath, "utf-8")) as { locked?: unknown };
    return parsed.locked === true;
  } catch {
    // Fail-closed if lock.json is corrupted
    return true;
  }
}

async function notifyRestartOutcome(job: WatchdogJobSpec, record: LastRestartRecord): Promise<void> {
  if (isHubEmergencyLocked(job.hubDir)) {
    return;
  }
  // When a post-restart resume hook is registered and Hub booted cleanly, let the Bot's
  // own resume turn verify and report the final result to avoid duplicate WeChat messages.
  // On rollback or failure, always send the watchdog alert immediately.
  if (record.status === "restarted" && job.hasResumeHook) {
    return;
  }

  const summary =
    record.status === "restarted"
      ? `✅ Forge Hub 重启成功（原因：${record.reason}${job.sync ? "，已同步最新代码" : ""}）。`
      : record.status === "rolled_back"
        ? `⚠️ Forge Hub 新版本启动失败，已自动回滚到旧版并恢复在线（原因：${record.reason}）。`
        : `❌ Forge Hub 重启失败且自动回滚未恢复健康，请在终端检查 ~/.forge-hub/hub-stderr.log。`;

  if (job.notifyWechat?.token && job.notifyWechat.toUserId && job.notifyWechat.baseUrl) {
    try {
      await sendText(
        job.notifyWechat.baseUrl,
        job.notifyWechat.token,
        job.notifyWechat.toUserId,
        summary,
        job.notifyWechat.contextToken || "",
      );
      return;
    } catch {
      // fall through to script fallback
    }
  }

  if (job.enableWechatFallbackScript) {
    const script = path.join(os.homedir(), "bin", "send-wechat.py");
    if (fs.existsSync(script)) {
      try {
        execFileSync(script, [summary], { stdio: "ignore", timeout: 10_000 });
      } catch {
        // best-effort notification
      }
    }
  }
}

function parseLockFileStrict(raw: string): RestartLockState | null {
  try {
    const parsed = JSON.parse(raw) as Partial<RestartLockState> | null;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.inProgress !== "boolean" ||
      typeof parsed.jobId !== "string" ||
      typeof parsed.startedAt !== "number" ||
      !Number.isFinite(parsed.startedAt)
    ) {
      return null;
    }
    return parsed as RestartLockState;
  } catch {
    return null;
  }
}

function acquireRestartLock(
  lockPath: string,
  nextState: RestartLockState,
  cooldownMs: number,
  now: number,
): { ok: true } | { ok: false; message: string } {
  const payload = JSON.stringify(nextState, null, 2);
  const maxAttempts = 4;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      fs.writeFileSync(lockPath, payload, { encoding: "utf-8", flag: "wx", mode: 0o600 });
      return { ok: true };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
        throw err;
      }
    }

    let raw: string;
    try {
      raw = fs.readFileSync(lockPath, "utf-8");
    } catch (readErr) {
      if ((readErr as NodeJS.ErrnoException)?.code === "ENOENT") {
        continue;
      }
      return {
        ok: false,
        message: `拒绝重启：无法读取锁文件 restart.lock.json（${String(readErr)}），请人工检查。`,
      };
    }

    const existing = parseLockFileStrict(raw);
    if (!existing) {
      return {
        ok: false,
        message: `拒绝重启：锁文件 restart.lock.json 已损坏（fail-closed），请人工检查并确认无重启进程后清理 ${lockPath}。`,
      };
    }

    if (existing.inProgress) {
      const hasPid =
        typeof existing.pid === "number" && Number.isInteger(existing.pid) && existing.pid > 0;
      const pidAlive = hasPid ? isPidAlive(existing.pid!) : false;
      const isStale = now - existing.startedAt >= STALE_LOCK_MS;

      if (pidAlive) {
        return {
          ok: false,
          message: `已有重启任务正在进行中（job=${existing.jobId}, pid=${existing.pid}），请勿重复触发。`,
        };
      }
      if (!hasPid && !isStale) {
        return {
          ok: false,
          message: `已有重启任务正在进行中（job=${existing.jobId}），请勿重复触发。`,
        };
      }
    } else if (
      typeof existing.completedAt === "number" &&
      now - existing.completedAt < cooldownMs
    ) {
      const waitSec = Math.ceil((cooldownMs - (now - existing.completedAt)) / 1000);
      return {
        ok: false,
        message: `重启冷却中，请 ${waitSec} 秒后再试。`,
      };
    }

    const reclaimPath = `${lockPath}.reclaim.${process.pid}.${now}.${Math.random().toString(36).slice(2, 6)}`;
    try {
      fs.renameSync(lockPath, reclaimPath);
    } catch (renameErr) {
      if ((renameErr as NodeJS.ErrnoException)?.code === "ENOENT") {
        continue;
      }
      return {
        ok: false,
        message: `拒绝重启：接管过期锁文件失败（${String(renameErr)}），请稍后重试。`,
      };
    }
    try {
      fs.unlinkSync(reclaimPath);
    } catch {
      // ignore cleanup error
    }
  }

  return {
    ok: false,
    message: "已有并发重启请求正在竞争锁，请稍后重试。",
  };
}

function releaseOwnedLock(lockPath: string, jobId: string): void {
  try {
    const raw = fs.readFileSync(lockPath, "utf-8");
    const parsed = parseLockFileStrict(raw);
    if (parsed && parsed.jobId === jobId) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // ignore if already removed
  }
}

export async function runWatchdog(
  job: WatchdogJobSpec,
  deps?: WatchdogRuntimeDeps,
): Promise<LastRestartRecord> {
  const startedAtMs =
    typeof job.startedAtMs === "number" && Number.isFinite(job.startedAtMs)
      ? job.startedAtMs
      : Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const lockPath = lockFilePath(job.hubDir);
  writeJsonAtomic(lockPath, {
    inProgress: true,
    jobId: job.jobId,
    pid: process.pid,
    reason: job.reason,
    startedAt: startedAtMs,
  } satisfies RestartLockState);

  let record: LastRestartRecord;
  try {
    if (job.delayMs > 0) {
      await Bun.sleep(job.delayMs);
    }

    if (job.sync) {
      backupRuntimeFiles(job.hubDir, job.backupDir);
    }

    const launchAgent = resolveActiveLaunchAgent(job, deps);
    const fetchFn = deps?.fetchImpl ?? fetch;

    // Unload launchd job BEFORE stopping the old PID so KeepAlive cannot race-respawn
    // an interim process during sync / shutdown.
    if (launchAgent) {
      bootoutLaunchAgent(launchAgent, deps);
    }

    await stopPidGracefully(job.targetPid, job.stopTimeoutMs);
    await waitForPortFree(job.port, Math.min(Math.max(job.stopTimeoutMs, 2_000), 10_000));

    if (job.sync && job.sourceDir) {
      syncSourceIntoRuntime(job.sourceDir, job.hubDir);
    }

    const newPid = await startHubProcess(job, launchAgent, deps);
    const healthy = await pollHealth(job.healthUrl, job.healthTimeoutMs, fetchFn, {
      excludePid: job.targetPid,
      ...(newPid ? { expectedPid: newPid } : {}),
    });

    if (healthy) {
      record = {
        jobId: job.jobId,
        reason: job.reason,
        sync: job.sync,
        status: "restarted",
        detail: "Hub restarted and passed /health check",
        startedAt,
        finishedAt: new Date().toISOString(),
        ...(newPid ? { newPid } : {}),
      };
    } else {
      // Unload / kill failed candidate and wait for port release before rolling back
      if (launchAgent) {
        bootoutLaunchAgent(launchAgent, deps);
      }
      if (newPid) {
        await stopPidGracefully(newPid, 2_000);
      }
      await waitForPortFree(job.port, 5_000);
      if (job.sync && fs.existsSync(job.backupDir)) {
        restoreRuntimeBackup(job.backupDir, job.hubDir);
      }
      const rollbackPid = await startHubProcess(job, launchAgent, deps);
      const recovered = await pollHealth(job.healthUrl, job.healthTimeoutMs, fetchFn, {
        excludePid: job.targetPid,
        ...(rollbackPid ? { expectedPid: rollbackPid } : {}),
      });
      record = {
        jobId: job.jobId,
        reason: job.reason,
        sync: job.sync,
        status: recovered ? "rolled_back" : "failed",
        detail: recovered
          ? "New Hub failed /health check; restored backup and recovered old Hub"
          : "New Hub failed /health check and rollback recovery also timed out",
        startedAt,
        finishedAt: new Date().toISOString(),
        ...(rollbackPid ? { newPid: rollbackPid } : {}),
        rolledBack: true,
      };
    }
  } catch (err) {
    record = {
      jobId: job.jobId,
      reason: job.reason,
      sync: job.sync,
      status: "failed",
      detail: `Watchdog error: ${String(err)}`,
      startedAt,
      finishedAt: new Date().toISOString(),
    };
  } finally {
    try {
      if (record!) {
        writeJsonAtomic(lastRestartFilePath(job.hubDir), record!);
      }
    } finally {
      writeJsonAtomic(lockPath, {
        inProgress: false,
        jobId: job.jobId,
        pid: process.pid,
        reason: job.reason,
        startedAt: startedAtMs,
        completedAt: Date.now(),
      } satisfies RestartLockState);
    }
  }

  await notifyRestartOutcome(job, record);
  return record;
}

export function requestHubRestart(req: HubRestartRequest): HubRestartResponse {
  if (req.confirm !== true) {
    return {
      accepted: false,
      message: "拒绝重启：必须显式传入 confirm: true（仅限用户明确要求重启时调用）。",
    };
  }

  const reason = typeof req.reason === "string" ? req.reason.trim() : "";
  if (!reason) {
    return {
      accepted: false,
      message: "拒绝重启：必须填写重启原因 reason。",
    };
  }

  const hubDir = path.resolve(req.hubDir || getHubDir());
  if (isHubEmergencyLocked(hubDir)) {
    return {
      accepted: false,
      message: "拒绝重启：[423 HUB_LOCKED] Hub 当前处于紧急锁定状态，请先解锁后再执行重启。",
    };
  }
  fs.mkdirSync(hubDir, { recursive: true });
  const cooldownMs = req.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  const lockPath = lockFilePath(hubDir);
  const now = Date.now();

  const sync = Boolean(req.sync);
  let resolvedSourceDir: string | undefined;
  if (sync) {
    const found = resolveSourceDir(hubDir, req.sourceDir);
    if (!found) {
      return {
        accepted: false,
        message: "拒绝重启：未找到包含 hub-server/hub.ts 的源码目录，请传入 sourceDir。",
      };
    }
    const preflight = preflightCheckHubSource(found);
    if (!preflight.ok) {
      return {
        accepted: false,
        message: `源码预检失败，已取消重启（当前运行中的 Hub 未受影响）：${preflight.error}`,
      };
    }
    resolvedSourceDir = found;
  }

  const port = req.port ?? resolveHubPort();
  const healthUrl = req.healthUrl || `http://127.0.0.1:${port}/health`;
  const jobId = `rst-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const backupDir = path.join(hubDir, ".restart-backup");

  const lockResult = acquireRestartLock(
    lockPath,
    {
      inProgress: true,
      jobId,
      pid: process.pid,
      reason,
      startedAt: now,
    },
    cooldownMs,
    now,
  );
  if (!lockResult.ok) {
    return {
      accepted: false,
      message: lockResult.message,
    };
  }

  const autoResume = req.autoResume !== false;
  const rawResumePrompt = typeof req.resumePrompt === "string" ? req.resumePrompt.trim() : "";
  const resumePrompt =
    autoResume && req.botId
      ? rawResumePrompt || `Forge Hub 已完成重启（原因：${reason}），请确认新版本状态并向用户简短汇报。`
      : "";
  const hasResumeHook = Boolean(req.botId && resumePrompt);

  const job: WatchdogJobSpec = {
    jobId,
    reason,
    hubDir,
    port,
    healthUrl,
    targetPid: req.targetPid ?? process.pid,
    delayMs: req.delayMs ?? DEFAULT_DELAY_MS,
    stopTimeoutMs: req.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS,
    healthTimeoutMs: req.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS,
    sync,
    ...(resolvedSourceDir ? { sourceDir: resolvedSourceDir } : {}),
    backupDir,
    useLaunchd: req.useLaunchd ?? (os.platform() === "darwin"),
    ...(req.startCommand ? { startCommand: req.startCommand } : {}),
    ...(req.startEnv ? { startEnv: req.startEnv } : {}),
    bunPath: process.execPath,
    notifyWechat: req.notifyWechat ?? null,
    enableWechatFallbackScript: req.enableWechatFallbackScript ?? true,
    hasResumeHook,
    startedAtMs: now,
  };

  const jobFile = path.join(hubDir, `.restart-job-${jobId}.json`);
  const hookPath = pendingPostRestartHookPath(hubDir);
  let wroteHook = false;

  try {
    if (hasResumeHook && req.botId) {
      writeJsonAtomic(
        hookPath,
        {
          jobId,
          botId: req.botId,
          channel: req.originChannel || "dashboard",
          resumePrompt,
          reason,
          createdAt: now,
          notifyWechat: req.notifyWechat ?? null,
        } satisfies PendingPostRestartHook,
        0o600,
      );
      wroteHook = true;
    }

    writeJsonAtomic(jobFile, job, 0o600);

    const selfPath = path.resolve(import.meta.filename);
    const spawnFn = req.spawnImpl ?? spawn;
    const child = spawnFn(process.execPath, [selfPath, "--watchdog", jobFile], {
      cwd: hubDir,
      env: { ...process.env, FORGE_HUB_DIR: hubDir },
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  } catch (err) {
    try {
      fs.rmSync(jobFile, { force: true });
    } catch {
      // ignore cleanup error
    }
    if (wroteHook) {
      try {
        fs.rmSync(hookPath, { force: true });
      } catch {
        // ignore cleanup error
      }
    }
    releaseOwnedLock(lockPath, jobId);
    return {
      accepted: false,
      message: `启动重启 watchdog 进程失败: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  return {
    accepted: true,
    jobId,
    backupDir,
    message: `已受理 Hub 重启（job=${jobId}${sync ? "，含源码预检与同步" : ""}${hasResumeHook ? "，已注册重启后自动续跑钩子" : ""}）。将在 ${job.delayMs}ms 后由独立 watchdog 接管执行，失败会自动回滚，结果将自动通知。`,
  };
}

// ── Detached Watchdog CLI Entrypoint ────────────────────────────────────────

if (import.meta.main) {
  const idx = process.argv.indexOf("--watchdog");
  const jobFile = idx >= 0 ? process.argv[idx + 1] : undefined;
  if (!jobFile) {
    console.error("Usage: bun hub-restart.ts --watchdog <jobFile>");
    process.exit(2);
  }
  const job = readJsonSafe<WatchdogJobSpec>(jobFile);
  try {
    fs.unlinkSync(jobFile);
  } catch {
    // ignore
  }
  if (!job) {
    console.error(`Failed to read watchdog job file: ${jobFile}`);
    process.exit(1);
  }
  void runWatchdog(job).then((record) => {
    process.exit(record.status === "failed" ? 1 : 0);
  });
}
