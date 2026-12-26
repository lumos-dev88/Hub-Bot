/**
 * Hub-Bot — Center Doctor Diagnostics & Safe Auto-Fix (`contract/hub-35-doctor-diagnostics-and-edge-install-v1`)
 *
 * Guarantees:
 *   1. `runHubDoctor` is 100% pure read-only (never creates directories/files).
 *   2. `runHubDoctorFix` ONLY performs safe, non-destructive fixes:
 *      - Tightens existing sensitive files to `0600` on POSIX.
 *      - Moves orphan `*.tmp` files into `<hubDir>/backups/doctor-tmp-<ts>/` (NEVER deletes!).
 *   3. All human-readable strings pass through `redactSensitiveText` (zero plaintext secret leakage).
 *   4. Zero external npm dependencies, zero `console.log`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BotRuntimeManager } from "../bots/manager.js";
import type { EdgeNodeView } from "../nodes/types.js";
import { HUB_VERSION } from "./env.js";
import { createLogger, redactSensitiveText } from "./logger.js";

const doctorLogger = createLogger({ module: "doctor" });

export type DoctorCheckStatus = "ok" | "warn" | "error";

export interface DoctorCheckItem {
  id: string;
  label: string;
  status: DoctorCheckStatus;
  summary: string;
  detail?: string;
  fixable?: boolean;
  suggestion?: string;
}

export interface DoctorReport {
  generatedAt: string;
  summary: {
    status: DoctorCheckStatus;
    ok: number;
    warn: number;
    error: number;
    fixable: number;
  };
  checks: DoctorCheckItem[];
}

export interface HubDoctorReport extends DoctorReport {
  hubDir: string;
  version: string;
  expectedEdgeVersion: string | null;
}

export interface DoctorFixAction {
  id: string;
  action: string;
}

export interface HubDoctorFixResult {
  fixed: DoctorFixAction[];
  report: HubDoctorReport;
}

const SENSITIVE_REL_PATHS: readonly string[] = [
  "api-token",
  "tts-config.json",
  path.join("state", "wechat", "account.json"),
  path.join("state", "nodes.json"),
  path.join("state", "mcp-servers.json"),
];

const CORE_STATE_JSON_FILES: readonly string[] = [
  "bots.json",
  "nodes.json",
  "mcp-servers.json",
  "workspaces.json",
  "git-repos.json",
];

const TMP_SCAN_SKIP_DIRS = new Set(["backups", "git", "package", "node_modules", ".git", ".restart-backup"]);

let cachedGitShortCommit: string | null | undefined;

export function resetExpectedEdgeVersionCacheForTests(): void {
  cachedGitShortCommit = undefined;
}

/**
 * Resolves the expected edge `hub-node` version for version-outdated detection:
 *   1. Explicit `process.env.HUB_NODE_EXPECTED_VERSION`
 *   2. Per candidate dir:
 *      a) Staged runtime `.hub-edge-git-version` marker (edge-scoped commit)
 *      b) Live git latest commit touching `packages/hub-node` or `packages/hub-node-web`
 *      c) Legacy staged runtime `.hub-git-version` marker
 *      d) Live git repository `HEAD` short hash (fallback for repos without edge dirs)
 *   3. `null` when none are available
 */
export function resolveExpectedEdgeVersion(opts?: {
  env?: NodeJS.ProcessEnv;
  repoDir?: string;
  bypassCache?: boolean;
}): string | null {
  const env = opts?.env ?? process.env;
  const fromEnv = env.HUB_NODE_EXPECTED_VERSION?.trim();
  if (fromEnv) {
    return fromEnv;
  }

  const useCache = !opts?.repoDir && !opts?.bypassCache;
  if (useCache && cachedGitShortCommit !== undefined) {
    return cachedGitShortCommit;
  }

  const candidateDirs = opts?.repoDir
    ? [path.resolve(opts.repoDir)]
    : [
        path.resolve(import.meta.dir, "../../../.."),
        ...(env.HUB_BOT_SOURCE_DIR?.trim() ? [path.resolve(env.HUB_BOT_SOURCE_DIR.trim())] : []),
        process.cwd(),
      ];

  const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  let resolved: string | null = null;
  for (const dir of candidateDirs) {
    try {
      if (!fs.existsSync(dir)) continue;

      // 1) Staged runtime `.hub-edge-git-version` marker (edge-scoped, highest file priority)
      const edgeMarker = path.join(dir, ".hub-edge-git-version");
      if (fs.existsSync(edgeMarker)) {
        const raw = fs.readFileSync(edgeMarker, "utf-8").trim();
        if (/^[0-9a-f]{7,40}$/i.test(raw)) {
          resolved = raw;
          break;
        }
      }

      // 2) Live git repo latest commit touching edge directories (`packages/hub-node*`)
      const edgeGit = Bun.spawnSync(
        [
          "git",
          "-C",
          dir,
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
      if (edgeGit.exitCode === 0) {
        const edgeHash = edgeGit.stdout.toString("utf-8").trim();
        if (/^[0-9a-f]{7,40}$/i.test(edgeHash)) {
          resolved = edgeHash;
          break;
        }
      }

      // 3) Legacy staged runtime `.hub-git-version` marker (backward compatibility)
      const legacyMarker = path.join(dir, ".hub-git-version");
      if (fs.existsSync(legacyMarker)) {
        const raw = fs.readFileSync(legacyMarker, "utf-8").trim();
        if (/^[0-9a-f]{7,40}$/i.test(raw)) {
          resolved = raw;
          break;
        }
      }

      // 4) Fallback to live git repository HEAD (e.g. test repos without edge directories)
      const headGit = Bun.spawnSync(["git", "-C", dir, "rev-parse", "--short=7", "HEAD"], {
        stdout: "pipe",
        stderr: "pipe",
        env: gitEnv,
      });
      if (headGit.exitCode === 0) {
        const hash = headGit.stdout.toString("utf-8").trim();
        if (/^[0-9a-f]{7,40}$/i.test(hash)) {
          resolved = hash;
          break;
        }
      }
    } catch {
      // ignore missing git or non-repo dir
    }
  }

  if (useCache) {
    cachedGitShortCommit = resolved;
  }
  return resolved;
}

export function isEdgeVersionOutdated(
  node: Pick<EdgeNodeView, "online" | "version">,
  expectedEdgeVersion: string | null,
): boolean {
  if (!node.online || !expectedEdgeVersion) return false;
  const actual = node.version?.trim() || "";
  if (!actual || actual === "0.1.0-dev") return true;
  return actual !== expectedEdgeVersion;
}

export function annotateEdgeNodesWithVersion(
  nodes: EdgeNodeView[],
  expectedEdgeVersion: string | null,
): EdgeNodeView[] {
  return nodes.map((node) => ({
    ...node,
    versionOutdated: isEdgeVersionOutdated(node, expectedEdgeVersion),
  }));
}

function isOrphanTempFileName(name: string): boolean {
  return name.endsWith(".tmp") || /\.tmp\.[A-Za-z0-9._-]+$/.test(name);
}

function collectSensitiveFileEntries(hubDir: string): Array<{ fullPath: string; relPath: string }> {
  const seen = new Set<string>();
  const out: Array<{ fullPath: string; relPath: string }> = [];

  const pushIfExists = (relPath: string) => {
    const fullPath = path.join(hubDir, relPath);
    if (seen.has(fullPath)) return;
    try {
      const st = fs.lstatSync(fullPath);
      if (st.isFile() && !st.isSymbolicLink()) {
        seen.add(fullPath);
        out.push({ fullPath, relPath: relPath.split(path.sep).join("/") });
      }
    } catch {
      // does not exist
    }
  };

  for (const rel of SENSITIVE_REL_PATHS) {
    pushIfExists(rel);
  }

  // Also check per-bot channel credential files under state/bots/<botId>/* if present
  const botsDir = path.join(hubDir, "state", "bots");
  try {
    if (fs.existsSync(botsDir) && fs.statSync(botsDir).isDirectory()) {
      for (const entry of fs.readdirSync(botsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        for (const credFile of ["wechat.json", "dingtalk.json", "feishu.json", "devtailor-tokens.json"]) {
          pushIfExists(path.join("state", "bots", entry.name, credFile));
        }
      }
    }
  } catch {
    // ignore read error
  }

  return out;
}

function findOrphanTempFiles(hubDir: string): Array<{ fullPath: string; relPath: string }> {
  const found: Array<{ fullPath: string; relPath: string }> = [];

  const scanDir = (dir: string, depth: number, maxDepth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth === 0 && TMP_SCAN_SKIP_DIRS.has(entry.name)) continue;
        if (depth < maxDepth && entry.name !== "backups") {
          scanDir(fullPath, depth + 1, maxDepth);
        }
      } else if (entry.isFile() && isOrphanTempFileName(entry.name)) {
        const relPath = path.relative(hubDir, fullPath).split(path.sep).join("/");
        found.push({ fullPath, relPath });
      }
    }
  };

  // Top-level hubDir (depth 0 files only, plus recursive state/ up to depth 4)
  try {
    for (const entry of fs.readdirSync(hubDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile() && isOrphanTempFileName(entry.name)) {
        found.push({ fullPath: path.join(hubDir, entry.name), relPath: entry.name });
      }
    }
  } catch {
    // ignore
  }

  const stateDir = path.join(hubDir, "state");
  if (fs.existsSync(stateDir)) {
    scanDir(stateDir, 1, 5);
  }

  found.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return found;
}

function sanitizeCheckItem(item: DoctorCheckItem): DoctorCheckItem {
  return {
    ...item,
    summary: redactSensitiveText(item.summary, 280),
    ...(item.detail ? { detail: redactSensitiveText(item.detail, 500) } : {}),
    ...(item.suggestion ? { suggestion: redactSensitiveText(item.suggestion, 280) } : {}),
  };
}

function buildDoctorSummary(checks: DoctorCheckItem[]): DoctorReport["summary"] {
  let ok = 0;
  let warn = 0;
  let error = 0;
  let fixable = 0;
  for (const c of checks) {
    if (c.status === "ok") ok += 1;
    else if (c.status === "warn") warn += 1;
    else error += 1;
    if (c.fixable && c.status !== "ok") fixable += 1;
  }
  const status: DoctorCheckStatus = error > 0 ? "error" : warn > 0 ? "warn" : "ok";
  return { status, ok, warn, error, fixable };
}

/**
 * Pure read-only 8-point center Hub diagnostics. Never creates files or directories.
 */
export function runHubDoctor(
  manager: BotRuntimeManager,
  opts?: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    now?: () => Date;
    expectedEdgeVersion?: string | null;
  },
): HubDoctorReport {
  const nowFn = opts?.now ?? (() => new Date());
  const platform = opts?.platform ?? os.platform();
  const hubDir = manager.store.hubDir;
  const expectedEdgeVersion =
    opts?.expectedEdgeVersion !== undefined
      ? opts.expectedEdgeVersion
      : resolveExpectedEdgeVersion({ env: opts?.env });

  const checks: DoctorCheckItem[] = [];

  // 1. hub_dir_layout
  {
    let hubWritable = false;
    try {
      if (fs.existsSync(hubDir) && fs.statSync(hubDir).isDirectory()) {
        fs.accessSync(hubDir, fs.constants.W_OK);
        hubWritable = true;
      }
    } catch {
      hubWritable = false;
    }

    const stateDir = path.join(hubDir, "state");
    let stateWritable = false;
    try {
      if (fs.existsSync(stateDir) && fs.statSync(stateDir).isDirectory()) {
        fs.accessSync(stateDir, fs.constants.W_OK);
        stateWritable = true;
      }
    } catch {
      stateWritable = false;
    }

    const strayRootSrc = fs.existsSync(path.join(hubDir, "src"));

    if (!hubWritable) {
      checks.push({
        id: "hub_dir_layout",
        label: "数据目录布局",
        status: "error",
        summary: "数据目录不存在或不可写",
        detail: `hubDir=${hubDir}`,
        suggestion: "请确认 HUB_BOT_DIR 路径存在且当前用户具备读写权限",
      });
    } else if (strayRootSrc || !stateWritable) {
      const reasons: string[] = [];
      if (strayRootSrc) reasons.push("根目录存在残留 src/ 目录");
      if (!stateWritable) reasons.push("state/ 目录尚未创建或不可写");
      checks.push({
        id: "hub_dir_layout",
        label: "数据目录布局",
        status: "warn",
        summary: reasons.join("；"),
        detail: `hubDir=${hubDir}`,
        suggestion: strayRootSrc
          ? "请清理数据目录根部误落的 src/ 目录，运行态代码应位于 package/ 下"
          : "请确认 state/ 目录可写",
      });
    } else {
      checks.push({
        id: "hub_dir_layout",
        label: "数据目录布局",
        status: "ok",
        summary: "数据目录与 state/ 均存在可写，根目录干净无 src/ 残留",
      });
    }
  }

  // 2. secret_permissions
  {
    if (platform === "win32") {
      checks.push({
        id: "secret_permissions",
        label: "敏感文件权限",
        status: "ok",
        summary: "Windows 平台跳过 POSIX 0600 权限校验",
      });
    } else {
      const entries = collectSensitiveFileEntries(hubDir);
      const loose: string[] = [];
      for (const entry of entries) {
        try {
          const mode = fs.statSync(entry.fullPath).mode & 0o777;
          if (mode !== 0o600) {
            loose.push(`${entry.relPath} (0${mode.toString(8)})`);
          }
        } catch {
          // ignore race
        }
      }
      if (loose.length > 0) {
        checks.push({
          id: "secret_permissions",
          label: "敏感文件权限",
          status: "warn",
          summary: `发现 ${loose.length} 个敏感文件权限非 0600`,
          detail: loose.join(", "),
          fixable: true,
          suggestion: "点击「一键安全修复」或运行 hub-bot doctor --fix 自动收紧至 0600",
        });
      } else {
        checks.push({
          id: "secret_permissions",
          label: "敏感文件权限",
          status: "ok",
          summary:
            entries.length > 0
              ? `已核验 ${entries.length} 个敏感文件，权限均为 0600`
              : "暂未发现已落盘敏感文件，权限检查通过",
        });
      }
    }
  }

  // 3. temp_files
  {
    const orphans = findOrphanTempFiles(hubDir);
    if (orphans.length > 0) {
      checks.push({
        id: "temp_files",
        label: "残留临时文件",
        status: "warn",
        summary: `发现 ${orphans.length} 个孤儿 *.tmp 临时文件`,
        detail: orphans.slice(0, 10).map((f) => f.relPath).join(", "),
        fixable: true,
        suggestion: "点击「一键安全修复」安全移入 backups/doctor-tmp-<ts>/（绝不直接删除）",
      });
    } else {
      checks.push({
        id: "temp_files",
        label: "残留临时文件",
        status: "ok",
        summary: "未发现孤儿 *.tmp 临时文件",
      });
    }
  }

  // 4. state_files_json
  {
    const stateDir = path.join(hubDir, "state");
    let checkedCount = 0;
    const corrupted: string[] = [];
    for (const fileName of CORE_STATE_JSON_FILES) {
      const fullPath = path.join(stateDir, fileName);
      if (!fs.existsSync(fullPath)) continue;
      checkedCount += 1;
      try {
        const raw = fs.readFileSync(fullPath, "utf-8");
        JSON.parse(raw);
      } catch (err) {
        corrupted.push(`${fileName}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (corrupted.length > 0) {
      checks.push({
        id: "state_files_json",
        label: "核心状态文件完整性",
        status: "error",
        summary: `发现 ${corrupted.length} 个状态文件 JSON 损坏`,
        detail: corrupted.join("; "),
        suggestion: "请检查对应状态文件或从 backups/ 备份恢复",
      });
    } else {
      checks.push({
        id: "state_files_json",
        label: "核心状态文件完整性",
        status: "ok",
        summary:
          checkedCount > 0
            ? `已校验 ${checkedCount} 个核心状态文件，JSON 结构均合法`
            : "核心状态文件尚未生成，无损坏记录",
      });
    }
  }

  // 5. runtime_package_sync
  {
    const pkgDir = path.join(hubDir, "package");
    const serverPkgDir = path.join(pkgDir, "packages", "hub-server");
    if (!fs.existsSync(pkgDir)) {
      checks.push({
        id: "runtime_package_sync",
        label: "运行态包目录完整性",
        status: "ok",
        summary: "未启用独立 package 运行态（源码直跑模式）",
      });
    } else {
      const hasServerEntry = fs.existsSync(path.join(serverPkgDir, "src", "index.ts"));
      const hasWebDist = fs.existsSync(path.join(pkgDir, "packages", "hub-web", "dist", "index.html"));
      if (hasServerEntry && hasWebDist) {
        checks.push({
          id: "runtime_package_sync",
          label: "运行态包目录完整性",
          status: "ok",
          summary: "运行态三包目录完整（hub-server 入口与 hub-web 构建产物均就绪）",
        });
      } else {
        const missing: string[] = [];
        if (!hasServerEntry) missing.push("packages/hub-server/src/index.ts");
        if (!hasWebDist) missing.push("packages/hub-web/dist/index.html");
        checks.push({
          id: "runtime_package_sync",
          label: "运行态包目录完整性",
          status: "warn",
          summary: `运行态目录缺少关键文件（${missing.length} 项）`,
          detail: `缺失: ${missing.join(", ")}`,
          suggestion: "运行 hub-bot sync 重新同步运行态构建产物",
        });
      }
    }
  }

  // 6. edge_nodes_health
  {
    const nodes = annotateEdgeNodesWithVersion(manager.edgeNodes.listNodes(), expectedEdgeVersion);
    if (nodes.length === 0) {
      checks.push({
        id: "edge_nodes_health",
        label: "边缘节点在线与版本",
        status: "ok",
        summary: "当前未配对边缘节点",
      });
    } else {
      const onlineNodes = nodes.filter((n) => n.online);
      const offlineNodes = nodes.filter((n) => !n.online);
      const outdatedNodes = onlineNodes.filter((n) => n.versionOutdated);
      if (outdatedNodes.length > 0 || offlineNodes.length > 0) {
        const parts: string[] = [`在线 ${onlineNodes.length}/${nodes.length}`];
        if (outdatedNodes.length > 0) parts.push(`版本落后 ${outdatedNodes.length} 台`);
        if (offlineNodes.length > 0) parts.push(`离线 ${offlineNodes.length} 台`);
        const detailItems: string[] = [
          ...outdatedNodes.map(
            (n) => `${n.name} (${n.version || "unknown"} -> ${expectedEdgeVersion})`,
          ),
          ...offlineNodes.map((n) => `${n.name} (离线)`),
        ];
        checks.push({
          id: "edge_nodes_health",
          label: "边缘节点在线与版本",
          status: "warn",
          summary: parts.join(" · "),
          detail: detailItems.join(", "),
          suggestion:
            outdatedNodes.length > 0
              ? `请升级落后边缘节点至目标版本 ${expectedEdgeVersion}`
              : "请检查离线边缘设备网络与 hub-node 进程状态",
        });
      } else {
        checks.push({
          id: "edge_nodes_health",
          label: "边缘节点在线与版本",
          status: "ok",
          summary: `全部 ${nodes.length} 台边缘节点在线且版本最新`,
        });
      }
    }
  }

  // 7. mcp_gateway_health
  {
    const servers = manager.mcpGateway.listServerViews().filter((s) => s.enabled);
    if (servers.length === 0) {
      checks.push({
        id: "mcp_gateway_health",
        label: "外部 MCP 网关状态",
        status: "ok",
        summary: "当前未启用外部 MCP Server",
      });
    } else {
      const errored = servers.filter((s) => s.runtime.status === "error");
      const connected = servers.filter((s) => s.runtime.status === "connected");
      if (errored.length > 0) {
        checks.push({
          id: "mcp_gateway_health",
          label: "外部 MCP 网关状态",
          status: "warn",
          summary: `共启用 ${servers.length} 个服务，其中 ${errored.length} 个异常`,
          detail: errored
            .map((s) => `${s.name}: ${s.runtime.lastError || "连接异常"}`)
            .join("; "),
          suggestion: "可在「MCP 网关」页测试连接并检查上游命令/URL 配置",
        });
      } else {
        checks.push({
          id: "mcp_gateway_health",
          label: "外部 MCP 网关状态",
          status: "ok",
          summary: `已启用 ${servers.length} 个外部 MCP 服务（已连接 ${connected.length}，0 异常）`,
        });
      }
    }
  }

  // 8. hub_lock_status
  {
    const locked = manager.isHubLocked();
    if (locked) {
      checks.push({
        id: "hub_lock_status",
        label: "紧急锁定状态",
        status: "warn",
        summary: "Hub 当前处于紧急锁定状态（所有写入与出站已拦截）",
        suggestion: "确认安全后执行 hub-bot unlock 或在控制台解除锁定",
      });
    } else {
      checks.push({
        id: "hub_lock_status",
        label: "紧急锁定状态",
        status: "ok",
        summary: "Hub 未锁定，运行正常",
      });
    }
  }

  const sanitized = checks.map(sanitizeCheckItem);
  return {
    generatedAt: nowFn().toISOString(),
    hubDir,
    version: HUB_VERSION,
    expectedEdgeVersion,
    summary: buildDoctorSummary(sanitized),
    checks: sanitized,
  };
}

function formatBackupStamp(date: Date): string {
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}-` +
    `${pad(date.getUTCMilliseconds(), 3)}`
  );
}

/**
 * Pure filesystem safe auto-fix routine:
 *   1. Tightens existing sensitive files to `0600` on POSIX.
 *   2. Moves orphan `*.tmp` files into `<hubDir>/backups/doctor-tmp-<ts>/` (NEVER deletes).
 */
export function applySafeHubDirFixes(
  hubDir: string,
  opts?: { platform?: NodeJS.Platform; now?: () => Date },
): DoctorFixAction[] {
  const platform = opts?.platform ?? os.platform();
  const nowFn = opts?.now ?? (() => new Date());
  const fixed: DoctorFixAction[] = [];

  // 1. Tighten sensitive files to 0600 on POSIX
  if (platform !== "win32") {
    for (const entry of collectSensitiveFileEntries(hubDir)) {
      try {
        const mode = fs.statSync(entry.fullPath).mode & 0o777;
        if (mode !== 0o600) {
          fs.chmodSync(entry.fullPath, 0o600);
          fixed.push({
            id: "secret_permissions",
            action: `已将 ${entry.relPath} 权限从 0${mode.toString(8)} 收紧为 0600`,
          });
        }
      } catch (err) {
        doctorLogger.warn("收紧敏感文件权限失败", { path: entry.relPath, err });
      }
    }
  }

  // 2. Move orphan *.tmp files into backups/doctor-tmp-<ts>/ (NEVER directly rm/unlink!)
  const orphans = findOrphanTempFiles(hubDir);
  if (orphans.length > 0) {
    const stamp = formatBackupStamp(nowFn());
    const backupRelRoot = path.join("backups", `doctor-tmp-${stamp}`);
    const backupRoot = path.join(hubDir, backupRelRoot);
    fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(path.join(hubDir, "backups"), 0o700);
      fs.chmodSync(backupRoot, 0o700);
    } catch {
      // best-effort on non-POSIX
    }

    for (const orphan of orphans) {
      const dstPath = path.join(backupRoot, orphan.relPath);
      const dstDir = path.dirname(dstPath);
      fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 });
      try {
        fs.renameSync(orphan.fullPath, dstPath);
        const relDst = path.relative(hubDir, dstPath).split(path.sep).join("/");
        fixed.push({
          id: "temp_files",
          action: `已将孤儿临时文件 ${orphan.relPath} 备份移至 ${relDst}`,
        });
      } catch (err) {
        doctorLogger.warn("移动孤儿临时文件至备份目录失败", { path: orphan.relPath, err });
      }
    }
  }

  return fixed;
}

export function runHubDoctorFix(
  manager: BotRuntimeManager,
  opts?: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    now?: () => Date;
    expectedEdgeVersion?: string | null;
  },
): HubDoctorFixResult {
  const fixed = applySafeHubDirFixes(manager.store.hubDir, {
    platform: opts?.platform,
    now: opts?.now,
  });
  if (fixed.length > 0) {
    doctorLogger.info("已完成中心 Doctor 安全自动修复", { fixedCount: fixed.length });
  }
  const report = runHubDoctor(manager, opts);
  return { fixed, report };
}
