/**
 * Hub-Bot CLI — Package Deployment & OS Service Unit Management (`install` / `sync` / `uninstall`)
 *
 * Designed around the 3-package monorepo (`packages/hub-server`, `packages/hub-web/dist`, `packages/hub-cli`):
 * - Stages runtime snapshot into `<HUB_DIR>/package/`
 * - Renders macOS LaunchAgent (`com.hub-bot.plist`) or Linux systemd user unit (`hub-bot.service`)
 * - Creates `~/bin/hub-bot` CLI symlink
 * - Preserves all user state (`state/`, `bots/`, `api-token`, `hub-config.json`, `devtailor/`, `sendable/`)
 *
 * All filesystem targets and command executors are injectable so unit tests run
 * strictly inside temporary directories and NEVER touch real `~/Library/LaunchAgents`
 * or restart running background services.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_HUB_PORT,
  resolveHomeDir,
  resolveHubDir,
  resolveHubPort,
  syncApiTokenFileAt,
} from "./env.js";

export const LAUNCHD_LABEL = "com.hub-bot";
export const LEGACY_LAUNCHD_LABEL = "com.forge-hub";
export const SYSTEMD_UNIT_NAME = "hub-bot.service";
export const LEGACY_SYSTEMD_UNIT_NAME = "forge-hub.service";
export const DEFAULT_LOG_MAX_BYTES = 20 * 1024 * 1024; // 20 MiB
export const DEFAULT_LOG_MAX_ARCHIVES = 3;
export const HUB_LOG_FILES = ["hub.log", "hub-stderr.log"] as const;

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MONOREPO_ROOT = path.resolve(CURRENT_DIR, "..", "..", "..");

export function isValidHubMonorepoRoot(dir: string): boolean {
  return (
    fs.existsSync(path.join(dir, "packages", "hub-server", "src", "index.ts")) &&
    fs.existsSync(path.join(dir, "packages", "hub-cli", "src", "index.ts"))
  );
}

/**
 * Resolves the source monorepo root for `install` / `sync`.
 * When `hub-bot` is invoked via the `~/bin/hub-bot` symlink pointing inside `<hubDir>/package`,
 * `DEFAULT_MONOREPO_ROOT` equals `<hubDir>/package`; preferring `cwd` when `cwd` is a valid
 * Hub-Bot source checkout ensures `hub-bot sync` from the git repo actually stages new code.
 */
export function resolveMonorepoRoot(opts: {
  repoRoot?: string;
  cwd?: string;
  hubDir: string;
}): string {
  if (opts.repoRoot) {
    return path.resolve(opts.repoRoot);
  }
  const stagedPackageRoot = path.join(path.resolve(opts.hubDir), "package");
  const candidateCwd = path.resolve(opts.cwd ?? process.cwd());
  if (candidateCwd !== stagedPackageRoot && isValidHubMonorepoRoot(candidateCwd)) {
    return candidateCwd;
  }
  return DEFAULT_MONOREPO_ROOT;
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function buildServicePathEnv(homeDir: string, currentPath?: string): string {
  return Array.from(
    new Set([
      ...(currentPath ? currentPath.split(":").filter(Boolean) : []),
      path.join(homeDir, "bin"),
      path.join(homeDir, ".local", "bin"),
      path.join(homeDir, ".bun", "bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
    ]),
  ).join(":");
}

export interface ServiceUnitRenderOptions {
  bunPath: string;
  entryScript: string;
  workingDirectory?: string;
  hubDir: string;
  homeDir?: string;
  port?: number;
  pathEnv?: string;
  label?: string;
}

/**
 * Pure renderer for macOS LaunchAgent `com.hub-bot.plist`.
 */
export function renderLaunchAgentPlist(opts: ServiceUnitRenderOptions): string {
  const label = opts.label ?? LAUNCHD_LABEL;
  const homeDir = opts.homeDir ?? os.homedir();
  const port = opts.port ?? DEFAULT_HUB_PORT;
  const workDir = opts.workingDirectory ?? path.join(opts.hubDir, "package");
  const mergedPath = buildServicePathEnv(homeDir, opts.pathEnv);
  const stdoutPath = path.join(opts.hubDir, "hub.log");
  const stderrPath = path.join(opts.hubDir, "hub-stderr.log");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(opts.bunPath)}</string>
    <string>${escapeXml(opts.entryScript)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(workDir)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>15</integer>
  <key>StandardOutPath</key>
  <string>${escapeXml(stdoutPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(stderrPath)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HUB_BOT_DIR</key>
    <string>${escapeXml(opts.hubDir)}</string>
    <key>HUB_BOT_PORT</key>
    <string>${escapeXml(String(port))}</string>
    <key>PATH</key>
    <string>${escapeXml(mergedPath)}</string>
  </dict>
</dict>
</plist>
`;
}

/**
 * Pure renderer for Linux systemd user service `hub-bot.service`.
 */
export function renderSystemdUserUnit(opts: ServiceUnitRenderOptions): string {
  const homeDir = opts.homeDir ?? os.homedir();
  const port = opts.port ?? DEFAULT_HUB_PORT;
  const workDir = opts.workingDirectory ?? path.join(opts.hubDir, "package");
  const mergedPath = buildServicePathEnv(homeDir, opts.pathEnv);
  const stdoutPath = path.join(opts.hubDir, "hub.log");
  const stderrPath = path.join(opts.hubDir, "hub-stderr.log");

  return `[Unit]
Description=Hub-Bot Multi-Bot Agent Runtime
After=network.target
StartLimitIntervalSec=120
StartLimitBurst=5

[Service]
Type=simple
WorkingDirectory=${workDir}
ExecStart="${opts.bunPath}" "${opts.entryScript}"
Restart=always
RestartSec=5
Environment="HUB_BOT_DIR=${opts.hubDir}"
Environment="HUB_BOT_PORT=${port}"
Environment="PATH=${mergedPath}"
StandardOutput=append:${stdoutPath}
StandardError=append:${stderrPath}

[Install]
WantedBy=default.target
`;
}

function copyFilteredTree(
  src: string,
  dst: string,
  opts: { exts?: string[]; skipDirs?: Set<string> } = {},
): void {
  if (!fs.existsSync(src)) {
    throw new Error(`源码路径不存在: ${src}`);
  }
  const skipDirs = opts.skipDirs ?? new Set(["node_modules", ".git", "dist"]);
  fs.mkdirSync(dst, { recursive: true, mode: 0o700 });

  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === ".DS_Store") continue;
    if (skipDirs.has(entry.name)) continue;

    const sp = path.join(src, entry.name);
    const dp = path.join(dst, entry.name);
    const lst = fs.lstatSync(sp);
    if (lst.isSymbolicLink()) continue;

    if (lst.isDirectory()) {
      copyFilteredTree(sp, dp, opts);
    } else if (lst.isFile()) {
      if (opts.exts && !opts.exts.some((ext) => entry.name.endsWith(ext))) {
        continue;
      }
      fs.mkdirSync(path.dirname(dp), { recursive: true, mode: 0o700 });
      fs.copyFileSync(sp, dp);
    }
  }
}

export interface StagePackageOptions {
  repoRoot?: string;
  hubDir: string;
  /** Optional rename implementation override for deterministic swap/rollback tests. */
  renameSyncImpl?: typeof fs.renameSync;
}

export interface StagedPackagePaths {
  packageRoot: string;
  serverEntry: string;
  cliEntry: string;
  webDistDir: string;
  webDistCopied: boolean;
}

export interface RotateLogOptions {
  maxBytes?: number;
  maxArchives?: number;
}

export interface RotateLogResult {
  filePath: string;
  rotated: boolean;
  sizeBytes: number;
  archivePath?: string;
}

/**
 * Checks whether a log file reaches/exceeds `maxBytes` (default 20MB).
 * When exceeded, atomically rotates archives (.<n-1> -> .<n>, file -> .1),
 * prunes archives beyond `maxArchives` (default 3), and creates a fresh 0600 log file.
 */
export function rotateLogFileIfNeeded(
  filePath: string,
  opts: RotateLogOptions = {},
): RotateLogResult {
  const maxBytes = opts.maxBytes ?? DEFAULT_LOG_MAX_BYTES;
  const maxArchives = Math.max(1, Math.floor(opts.maxArchives ?? DEFAULT_LOG_MAX_ARCHIVES));

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { filePath, rotated: false, sizeBytes: 0 };
    }
    throw err;
  }

  if (!stat.isFile() || maxBytes <= 0 || stat.size < maxBytes) {
    return { filePath, rotated: false, sizeBytes: stat.size };
  }

  const oldestArchive = `${filePath}.${maxArchives}`;
  if (fs.existsSync(oldestArchive)) {
    fs.rmSync(oldestArchive, { force: true });
  }
  for (let i = maxArchives - 1; i >= 1; i--) {
    const src = `${filePath}.${i}`;
    const dst = `${filePath}.${i + 1}`;
    if (fs.existsSync(src)) {
      fs.renameSync(src, dst);
    }
  }

  const firstArchive = `${filePath}.1`;
  fs.renameSync(filePath, firstArchive);
  fs.writeFileSync(filePath, "", { encoding: "utf-8", mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // ignore on non-POSIX
  }

  return {
    filePath,
    rotated: true,
    sizeBytes: stat.size,
    archivePath: firstArchive,
  };
}

/**
 * Rotates `<hubDir>/hub.log` and `<hubDir>/hub-stderr.log` if either exceeds `maxBytes`.
 */
export function rotateHubLogsIfNeeded(
  hubDir: string,
  opts: RotateLogOptions = {},
): RotateLogResult[] {
  const resolved = path.resolve(hubDir);
  return HUB_LOG_FILES.map((name) => rotateLogFileIfNeeded(path.join(resolved, name), opts));
}

const PRESERVED_NODE_MODULES_RELS = [
  "node_modules",
  path.join("packages", "hub-server", "node_modules"),
  path.join("packages", "hub-cli", "node_modules"),
  path.join("packages", "hub-web", "node_modules"),
] as const;

/**
 * Copies `packages/hub-server`, `packages/hub-web/dist`, and `packages/hub-cli`
 * into `<hubDir>/package/` via an isolated staging directory and atomic swap,
 * automatically rolling back to the previous package on any copy/validation/swap failure.
 */
export function stageThreePackageRuntime(opts: StagePackageOptions): StagedPackagePaths {
  const repoRoot = path.resolve(opts.repoRoot ?? DEFAULT_MONOREPO_ROOT);
  const hubDir = path.resolve(opts.hubDir);
  const packageRoot = path.join(hubDir, "package");
  const renameSyncFn = opts.renameSyncImpl ?? fs.renameSync;

  fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(hubDir, 0o700);
  } catch {
    // ignore on non-POSIX
  }

  const sendableDir = path.join(hubDir, "sendable");
  fs.mkdirSync(sendableDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(sendableDir, 0o700);
  } catch {
    // ignore
  }

  const webDistSrc = path.join(repoRoot, "packages", "hub-web", "dist");
  const webDistDst = path.join(packageRoot, "packages", "hub-web", "dist");
  let webDistCopied = false;

  if (repoRoot === packageRoot) {
    webDistCopied = fs.existsSync(webDistSrc);
  } else {
    const stamp = Date.now();
    const rand = Math.random().toString(36).slice(2, 8);
    const stagingDir = `${packageRoot}.staging.${stamp}.${rand}`;
    const prevDir = `${packageRoot}.prev.${stamp}.${rand}`;

    let movedPrev = false;
    let movedNew = false;
    const transferredNodeModules: Array<{ from: string; to: string }> = [];

    try {
      fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });

      const rootPkg = path.join(repoRoot, "package.json");
      if (fs.existsSync(rootPkg)) {
        fs.copyFileSync(rootPkg, path.join(stagingDir, "package.json"));
      }
      for (const lockName of ["bun.lock", "bun.lockb"]) {
        const lockSrc = path.join(repoRoot, lockName);
        if (fs.existsSync(lockSrc)) {
          fs.copyFileSync(lockSrc, path.join(stagingDir, lockName));
        }
      }

      copyFilteredTree(
        path.join(repoRoot, "packages", "hub-server"),
        path.join(stagingDir, "packages", "hub-server"),
        { exts: [".ts", ".json", ".lock"] },
      );

      copyFilteredTree(
        path.join(repoRoot, "packages", "hub-cli"),
        path.join(stagingDir, "packages", "hub-cli"),
        { exts: [".ts", ".json", ".lock"] },
      );

      const webPkgSrc = path.join(repoRoot, "packages", "hub-web", "package.json");
      const webStagingRoot = path.join(stagingDir, "packages", "hub-web");
      fs.mkdirSync(webStagingRoot, { recursive: true, mode: 0o700 });
      if (fs.existsSync(webPkgSrc)) {
        fs.copyFileSync(webPkgSrc, path.join(webStagingRoot, "package.json"));
      }

      if (fs.existsSync(webDistSrc)) {
        copyFilteredTree(webDistSrc, path.join(webStagingRoot, "dist"), {
          skipDirs: new Set([".git"]),
        });
        webDistCopied = true;
      }

      // Validate staging completeness before touching live package directory
      const stagedServerEntry = path.join(stagingDir, "packages", "hub-server", "src", "index.ts");
      const stagedCliEntry = path.join(stagingDir, "packages", "hub-cli", "src", "index.ts");
      if (!fs.existsSync(stagedServerEntry)) {
        throw new Error(`staging 校验失败：缺少服务端入口 ${stagedServerEntry}`);
      }
      if (!fs.existsSync(stagedCliEntry)) {
        throw new Error(`staging 校验失败：缺少 CLI 入口 ${stagedCliEntry}`);
      }

      try {
        fs.chmodSync(stagedCliEntry, 0o755);
      } catch {
        // ignore
      }

      // Atomic swap: move existing package -> .prev, move staging -> package, preserve node_modules
      if (fs.existsSync(packageRoot)) {
        renameSyncFn(packageRoot, prevDir);
        movedPrev = true;
      }

      renameSyncFn(stagingDir, packageRoot);
      movedNew = true;

      if (movedPrev) {
        for (const nmRel of PRESERVED_NODE_MODULES_RELS) {
          const srcNm = path.join(prevDir, nmRel);
          const dstNm = path.join(packageRoot, nmRel);
          if (fs.existsSync(srcNm) && !fs.existsSync(dstNm)) {
            fs.mkdirSync(path.dirname(dstNm), { recursive: true, mode: 0o700 });
            renameSyncFn(srcNm, dstNm);
            transferredNodeModules.push({ from: srcNm, to: dstNm });
          }
        }
      }

      if (movedPrev) {
        fs.rmSync(prevDir, { recursive: true, force: true });
      }
    } catch (err) {
      // Roll back in reverse order so live packageRoot remains intact
      for (const { from, to } of transferredNodeModules.reverse()) {
        try {
          if (fs.existsSync(to) && !fs.existsSync(from)) {
            fs.mkdirSync(path.dirname(from), { recursive: true, mode: 0o700 });
            fs.renameSync(to, from);
          }
        } catch {
          // best-effort rollback
        }
      }
      if (movedNew) {
        try {
          fs.rmSync(packageRoot, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
      if (movedPrev && fs.existsSync(prevDir)) {
        try {
          fs.renameSync(prevDir, packageRoot);
        } catch {
          // best-effort restore
        }
      }
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      throw err;
    }
  }

  const cliEntry = path.join(packageRoot, "packages", "hub-cli", "src", "index.ts");
  if (fs.existsSync(cliEntry)) {
    try {
      fs.chmodSync(cliEntry, 0o755);
    } catch {
      // ignore
    }
  }

  return {
    packageRoot,
    serverEntry: path.join(packageRoot, "packages", "hub-server", "src", "index.ts"),
    cliEntry,
    webDistDir: webDistDst,
    webDistCopied,
  };
}

export function ensureCliSymlink(opts: { binDir: string; cliEntryPath: string }): string {
  fs.mkdirSync(opts.binDir, { recursive: true });
  const linkPath = path.join(opts.binDir, "hub-bot");
  try {
    fs.lstatSync(linkPath);
    fs.unlinkSync(linkPath);
  } catch (err) {
    if ((err as { code?: string })?.code !== "ENOENT") throw err;
  }
  fs.symlinkSync(opts.cliEntryPath, linkPath);
  return linkPath;
}

export function removeCliSymlinkIfOwned(opts: { binDir: string; hubDir: string }): boolean {
  const linkPath = path.join(opts.binDir, "hub-bot");
  try {
    const lst = fs.lstatSync(linkPath);
    if (!lst.isSymbolicLink()) return false;
    const target = fs.readlinkSync(linkPath);
    if (target.includes("hub-cli") || target.startsWith(opts.hubDir)) {
      fs.unlinkSync(linkPath);
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export type CommandExecutor = (
  cmd: string,
  args: string[],
  opts?: { cwd?: string },
) => void;

const defaultExecutor: CommandExecutor = (cmd, args, opts) => {
  execFileSync(cmd, args, { cwd: opts?.cwd, stdio: "inherit" });
};

export function resolveBunExecutable(whichFn?: (cmd: string) => string | null): string {
  if (process.execPath && path.basename(process.execPath).startsWith("bun")) {
    return process.execPath;
  }
  if (whichFn) {
    return whichFn("bun") ?? "bun";
  }
  try {
    return execFileSync("/usr/bin/which", ["bun"], { encoding: "utf-8" }).trim() || "bun";
  } catch {
    return "bun";
  }
}

export interface ServiceCommandOptions {
  repoRoot?: string;
  cwd?: string;
  hubDir?: string;
  homeDir?: string;
  binDir?: string;
  launchAgentsDir?: string;
  systemdUserDir?: string;
  platform?: NodeJS.Platform;
  port?: number;
  bunPath?: string;
  env?: NodeJS.ProcessEnv;
  /**
   * When false (e.g. `--no-service` or unit tests), skips `bun install`, `bun run build`,
   * `launchctl`, and `systemctl` process invocations while still staging files,
   * writing service unit files to the target directory, and creating the symlink.
   */
  manageOsService?: boolean;
  installDepsAndBuildWeb?: boolean;
  execCommand?: CommandExecutor;
  log?: (msg: string) => void;
}

export interface InstallServiceResult {
  hubDir: string;
  staged: StagedPackagePaths;
  serviceUnitPath?: string;
  symlinkPath: string;
  apiTokenFile: string;
}

export function installHubService(opts: ServiceCommandOptions = {}): InstallServiceResult {
  const env = opts.env ?? process.env;
  const log = opts.log ?? console.log;
  const homeDir = path.resolve(opts.homeDir ?? resolveHomeDir(env));
  const hubDir = path.resolve(opts.hubDir ?? path.join(homeDir, ".hub-bot"));
  const repoRoot = resolveMonorepoRoot({ repoRoot: opts.repoRoot, cwd: opts.cwd, hubDir });
  const platform = opts.platform ?? os.platform();
  const port = opts.port ?? resolveHubPort(env);
  const bunPath = opts.bunPath ?? resolveBunExecutable();
  const binDir = path.resolve(opts.binDir ?? path.join(homeDir, "bin"));
  const execCmd = opts.execCommand ?? defaultExecutor;
  const manageOsService = opts.manageOsService !== false;
  const installDepsAndBuildWeb = opts.installDepsAndBuildWeb ?? manageOsService;

  log(`🔧 Hub-Bot install -> ${hubDir}`);

  // Build web dist in source repo first if missing and building is enabled
  const webDistInRepo = path.join(repoRoot, "packages", "hub-web", "dist");
  const webPkgDir = path.join(repoRoot, "packages", "hub-web");
  if (!fs.existsSync(webDistInRepo) && installDepsAndBuildWeb && fs.existsSync(webPkgDir)) {
    log("⏳ 构建 packages/hub-web 前端产物...");
    execCmd(bunPath, ["run", "build"], { cwd: webPkgDir });
  }

  // 1. Stage 3 packages into <hubDir>/package
  const staged = stageThreePackageRuntime({ repoRoot, hubDir });
  log(`✓ 运行时包已同步至 ${staged.packageRoot}`);

  // 1b. Rotate oversized hub.log / hub-stderr.log before service startup
  rotateHubLogsIfNeeded(hubDir);

  // 2. Ensure API token exists with 0600
  const apiTokenFile = path.join(hubDir, "api-token");
  syncApiTokenFileAt({
    hubDir,
    apiTokenFile,
    token: env.HUB_BOT_API_TOKEN?.trim() || env.HUB_API_TOKEN?.trim(),
    generateIfMissing: true,
    log,
  });

  // 3. Install runtime dependencies inside staged package
  if (installDepsAndBuildWeb) {
    log("⏳ 安装运行时依赖 (bun install)...");
    execCmd(bunPath, ["install", "--production", "--no-frozen-lockfile"], {
      cwd: staged.packageRoot,
    });
  }

  // 4. Symlink ~/bin/hub-bot
  const symlinkPath = ensureCliSymlink({ binDir, cliEntryPath: staged.cliEntry });
  log(`✓ CLI 软链已创建: ${symlinkPath} -> ${staged.cliEntry}`);

  // 5. Render & write OS service unit
  let serviceUnitPath: string | undefined;
  if (platform === "darwin") {
    const launchAgentsDir = path.resolve(
      opts.launchAgentsDir ?? path.join(homeDir, "Library", "LaunchAgents"),
    );
    fs.mkdirSync(launchAgentsDir, { recursive: true });

    // Retire legacy com.forge-hub LaunchAgent if present so port 9900 / 34781 will not collide
    const legacyPlistPath = path.join(launchAgentsDir, `${LEGACY_LAUNCHD_LABEL}.plist`);
    if (fs.existsSync(legacyPlistPath)) {
      if (manageOsService) {
        const uid = String(process.getuid?.() ?? os.userInfo().uid);
        try {
          execCmd("launchctl", ["bootout", `gui/${uid}/${LEGACY_LAUNCHD_LABEL}`]);
        } catch {
          // ignore if not currently loaded
        }
      }
      const backupPlistPath = `${legacyPlistPath}.bak`;
      fs.renameSync(legacyPlistPath, backupPlistPath);
      log(`✓ 已停用并归档旧版 LaunchAgent: ${backupPlistPath}`);
    }

    serviceUnitPath = path.join(launchAgentsDir, `${LAUNCHD_LABEL}.plist`);
    const plist = renderLaunchAgentPlist({
      bunPath,
      entryScript: staged.serverEntry,
      workingDirectory: staged.packageRoot,
      hubDir,
      homeDir,
      port,
      pathEnv: env.PATH,
    });
    fs.writeFileSync(serviceUnitPath, plist, "utf-8");
    log(`✓ LaunchAgent 配置已写入: ${serviceUnitPath}`);

    if (manageOsService) {
      const uid = String(process.getuid?.() ?? os.userInfo().uid);
      try {
        execCmd("launchctl", ["bootout", `gui/${uid}/${LAUNCHD_LABEL}`]);
      } catch {
        // ignore if not currently loaded
      }
      execCmd("launchctl", ["bootstrap", `gui/${uid}`, serviceUnitPath]);
      log("✓ Hub-Bot 服务已通过 launchd 启动");
    }
  } else if (platform === "linux") {
    const systemdUserDir = path.resolve(
      opts.systemdUserDir ?? path.join(homeDir, ".config", "systemd", "user"),
    );
    fs.mkdirSync(systemdUserDir, { recursive: true });

    const legacyUnitPath = path.join(systemdUserDir, LEGACY_SYSTEMD_UNIT_NAME);
    if (fs.existsSync(legacyUnitPath)) {
      if (manageOsService) {
        try {
          execCmd("systemctl", ["--user", "disable", "--now", LEGACY_SYSTEMD_UNIT_NAME]);
        } catch {
          // ignore
        }
      }
      const backupUnitPath = `${legacyUnitPath}.bak`;
      fs.renameSync(legacyUnitPath, backupUnitPath);
      log(`✓ 已停用并归档旧版 systemd 服务: ${backupUnitPath}`);
    }

    serviceUnitPath = path.join(systemdUserDir, SYSTEMD_UNIT_NAME);
    const unit = renderSystemdUserUnit({
      bunPath,
      entryScript: staged.serverEntry,
      workingDirectory: staged.packageRoot,
      hubDir,
      homeDir,
      port,
      pathEnv: env.PATH,
    });
    fs.writeFileSync(serviceUnitPath, unit, "utf-8");
    log(`✓ systemd 用户服务已写入: ${serviceUnitPath}`);

    if (manageOsService) {
      execCmd("systemctl", ["--user", "daemon-reload"]);
      execCmd("systemctl", ["--user", "enable", "--now", SYSTEMD_UNIT_NAME]);
      log("✓ Hub-Bot 服务已通过 systemd --user 启动");
    }
  }

  return {
    hubDir,
    staged,
    serviceUnitPath,
    symlinkPath,
    apiTokenFile,
  };
}

export function hasMissingServerDependencies(packageRoot: string): boolean {
  const serverPkgPath = path.join(packageRoot, "packages", "hub-server", "package.json");
  try {
    if (!fs.existsSync(serverPkgPath)) return false;
    const pkg = JSON.parse(fs.readFileSync(serverPkgPath, "utf-8")) as {
      dependencies?: Record<string, string>;
    };
    const depNames = Object.keys(pkg.dependencies ?? {});
    if (depNames.length === 0) {
      return (
        !fs.existsSync(path.join(packageRoot, "node_modules")) &&
        !fs.existsSync(path.join(packageRoot, "packages", "hub-server", "node_modules"))
      );
    }
    for (const dep of depNames) {
      const segments = dep.split("/");
      const inRoot = fs.existsSync(path.join(packageRoot, "node_modules", ...segments));
      const inPkg = fs.existsSync(
        path.join(packageRoot, "packages", "hub-server", "node_modules", ...segments),
      );
      if (!inRoot && !inPkg) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

export function syncHubService(opts: ServiceCommandOptions = {}): StagedPackagePaths {
  const env = opts.env ?? process.env;
  const log = opts.log ?? console.log;
  const homeDir = path.resolve(opts.homeDir ?? resolveHomeDir(env));
  const hubDir = path.resolve(opts.hubDir ?? resolveHubDir(undefined, env));
  const repoRoot = resolveMonorepoRoot({ repoRoot: opts.repoRoot, cwd: opts.cwd, hubDir });
  const platform = opts.platform ?? os.platform();
  const bunPath = opts.bunPath ?? resolveBunExecutable();
  const execCmd = opts.execCommand ?? defaultExecutor;
  const manageOsService = opts.manageOsService !== false;
  const installDepsAndBuildWeb = opts.installDepsAndBuildWeb ?? manageOsService;

  log(`🔄 Hub-Bot sync (${repoRoot} -> ${hubDir})`);
  const staged = stageThreePackageRuntime({ repoRoot, hubDir });
  log(`✓ 运行时代码与前端静态产物已同步至 ${staged.packageRoot}`);

  rotateHubLogsIfNeeded(hubDir);

  if (installDepsAndBuildWeb && hasMissingServerDependencies(staged.packageRoot)) {
    log("⏳ 检测到新增运行时依赖，自动执行 bun install --production...");
    execCmd(bunPath, ["install", "--production", "--no-frozen-lockfile"], {
      cwd: staged.packageRoot,
    });
  }

  if (manageOsService) {
    if (platform === "darwin") {
      const plistPath = path.join(
        opts.launchAgentsDir ?? path.join(homeDir, "Library", "LaunchAgents"),
        `${LAUNCHD_LABEL}.plist`,
      );
      if (fs.existsSync(plistPath)) {
        const uid = String(process.getuid?.() ?? os.userInfo().uid);
        try {
          execCmd("launchctl", ["kickstart", "-k", `gui/${uid}/${LAUNCHD_LABEL}`]);
        } catch {
          execCmd("launchctl", ["bootstrap", `gui/${uid}`, plistPath]);
        }
        log("✓ Hub-Bot 服务已重启 (launchd)");
      }
    } else if (platform === "linux") {
      const unitPath = path.join(
        opts.systemdUserDir ?? path.join(homeDir, ".config", "systemd", "user"),
        SYSTEMD_UNIT_NAME,
      );
      if (fs.existsSync(unitPath)) {
        execCmd("systemctl", ["--user", "restart", SYSTEMD_UNIT_NAME]);
        log("✓ Hub-Bot 服务已重启 (systemd --user)");
      }
    }
  }

  return staged;
}

export interface UninstallServiceResult {
  hubDir: string;
  removedPackageDir: boolean;
  removedServiceUnit: boolean;
  removedSymlink: boolean;
}

export function uninstallHubService(opts: ServiceCommandOptions = {}): UninstallServiceResult {
  const env = opts.env ?? process.env;
  const log = opts.log ?? console.log;
  const homeDir = path.resolve(opts.homeDir ?? resolveHomeDir(env));
  const hubDir = path.resolve(opts.hubDir ?? path.join(homeDir, ".hub-bot"));
  const binDir = path.resolve(opts.binDir ?? path.join(homeDir, "bin"));
  const platform = opts.platform ?? os.platform();
  const execCmd = opts.execCommand ?? defaultExecutor;
  const manageOsService = opts.manageOsService !== false;

  log(`🗑️  Hub-Bot uninstall (${hubDir})`);

  let removedServiceUnit = false;
  if (platform === "darwin") {
    const plistPath = path.join(
      opts.launchAgentsDir ?? path.join(homeDir, "Library", "LaunchAgents"),
      `${LAUNCHD_LABEL}.plist`,
    );
    if (fs.existsSync(plistPath)) {
      if (manageOsService) {
        const uid = String(process.getuid?.() ?? os.userInfo().uid);
        try {
          execCmd("launchctl", ["bootout", `gui/${uid}/${LAUNCHD_LABEL}`]);
        } catch {
          // ignore
        }
      }
      fs.unlinkSync(plistPath);
      removedServiceUnit = true;
      log(`✓ 已移除 LaunchAgent: ${plistPath}`);
    }
  } else if (platform === "linux") {
    const unitPath = path.join(
      opts.systemdUserDir ?? path.join(homeDir, ".config", "systemd", "user"),
      SYSTEMD_UNIT_NAME,
    );
    if (fs.existsSync(unitPath)) {
      if (manageOsService) {
        try {
          execCmd("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT_NAME]);
        } catch {
          // ignore
        }
      }
      fs.unlinkSync(unitPath);
      removedServiceUnit = true;
      log(`✓ 已移除 systemd 服务单元: ${unitPath}`);
    }
  }

  const packageDir = path.join(hubDir, "package");
  let removedPackageDir = false;
  if (fs.existsSync(packageDir)) {
    fs.rmSync(packageDir, { recursive: true, force: true });
    removedPackageDir = true;
    log(`✓ 已清理运行时代码目录: ${packageDir}`);
  }

  const removedSymlink = removeCliSymlinkIfOwned({ binDir, hubDir });
  if (removedSymlink) {
    log(`✓ 已移除 CLI 软链: ${path.join(binDir, "hub-bot")}`);
  }

  log(`✓ 用户数据与 Bot 凭证目录已保留 (${hubDir}/state, api-token, hub-config.json)`);

  return {
    hubDir,
    removedPackageDir,
    removedServiceUnit,
    removedSymlink,
  };
}
