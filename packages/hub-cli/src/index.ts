#!/usr/bin/env bun
/**
 * Hub-Bot CLI (`hub-bot`) — Entry Point & Subcommand Router
 *
 * Commands:
 *   hub-bot status                   查看 Hub 运行状态、锁定态、数据目录及 Bot 摘要
 *   hub-bot doctor                   完整诊断环境依赖、目录权限、Hub 连通性与 Bot 渠道状态
 *   hub-bot bots                     表格列出所有已配置 Bot（ID/名称/框架/活跃项目/运行态/渠道）
 *   hub-bot logs [filters]           查询结构化日志（优先在线 GET /api/logs，离线回退本地 hub.log）
 *   hub-bot lock                     紧急锁定 Hub（拦截出站与外部转发）
 *   hub-bot unlock                   解除 Hub 锁定
 *   hub-bot migrate [--dry-run]      非破坏性将 ~/.forge-hub 有效资产迁移到 ~/.hub-bot
 *   hub-bot install [--no-service]   部署三包运行时至 ~/.hub-bot/package 并注册守护服务
 *   hub-bot sync [--no-service]      增量同步源码构建产物至运行时并重启服务
 *   hub-bot uninstall [--no-service] 卸载守护服务与运行时代码（保留 Bot 状态与凭证）
 */

import {
  formatBotsTable,
  formatHubProbeReport,
  probeHubStatus,
  setHubLockState,
  type FetchLike,
} from "./doctor.js";
import { HUB_VERSION } from "./env.js";
import { formatLogsOutput, isValidLogLevel, queryHubLogs, type CliLogLevel } from "./logs.js";
import { formatMigrateResult, migrateLegacyHubDir } from "./migrate.js";
import {
  installHubService,
  syncHubService,
  uninstallHubService,
  type ServiceCommandOptions,
} from "./service.js";

export type CliCommandName =
  | "status"
  | "doctor"
  | "bots"
  | "logs"
  | "lock"
  | "unlock"
  | "migrate"
  | "install"
  | "sync"
  | "uninstall"
  | "help"
  | "version";

export interface ParsedCliArgs {
  command: CliCommandName;
  dir?: string;
  url?: string;
  fromDir?: string;
  toDir?: string;
  bot?: string;
  level?: string;
  module?: string;
  limit?: string;
  dryRun: boolean;
  overwrite: boolean;
  noService: boolean;
  json: boolean;
  unknownCommand?: string;
  unknownFlags: string[];
}

const VALID_COMMANDS = new Set<string>([
  "status",
  "doctor",
  "bots",
  "logs",
  "lock",
  "unlock",
  "migrate",
  "install",
  "sync",
  "uninstall",
  "help",
  "version",
]);

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const result: ParsedCliArgs = {
    command: "help",
    dryRun: false,
    overwrite: false,
    noService: false,
    json: false,
    unknownFlags: [],
  };

  let commandSet = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      result.command = "help";
      return result;
    }
    if (arg === "--version" || arg === "-v") {
      result.command = "version";
      return result;
    }
    if (arg === "--dry-run" || arg === "-n") {
      result.dryRun = true;
      continue;
    }
    if (arg === "--overwrite") {
      result.overwrite = true;
      continue;
    }
    if (arg === "--no-service") {
      result.noService = true;
      continue;
    }
    if (arg === "--json") {
      result.json = true;
      continue;
    }
    if (arg === "--dir" && argv[i + 1] && !argv[i + 1].startsWith("-")) {
      result.dir = argv[++i];
      continue;
    }
    if (arg.startsWith("--dir=")) {
      result.dir = arg.slice("--dir=".length);
      continue;
    }
    if (arg === "--url" && argv[i + 1] && !argv[i + 1].startsWith("-")) {
      result.url = argv[++i];
      continue;
    }
    if (arg.startsWith("--url=")) {
      result.url = arg.slice("--url=".length);
      continue;
    }
    if (arg === "--from" && argv[i + 1] && !argv[i + 1].startsWith("-")) {
      result.fromDir = argv[++i];
      continue;
    }
    if (arg.startsWith("--from=")) {
      result.fromDir = arg.slice("--from=".length);
      continue;
    }
    if (arg === "--to" && argv[i + 1] && !argv[i + 1].startsWith("-")) {
      result.toDir = argv[++i];
      continue;
    }
    if (arg.startsWith("--to=")) {
      result.toDir = arg.slice("--to=".length);
      continue;
    }
    if (arg === "--bot" && argv[i + 1] && !argv[i + 1].startsWith("-")) {
      result.bot = argv[++i];
      continue;
    }
    if (arg.startsWith("--bot=")) {
      result.bot = arg.slice("--bot=".length);
      continue;
    }
    if (arg === "--level" && argv[i + 1] && !argv[i + 1].startsWith("-")) {
      result.level = argv[++i];
      continue;
    }
    if (arg.startsWith("--level=")) {
      result.level = arg.slice("--level=".length);
      continue;
    }
    if (arg === "--module" && argv[i + 1] && !argv[i + 1].startsWith("-")) {
      result.module = argv[++i];
      continue;
    }
    if (arg.startsWith("--module=")) {
      result.module = arg.slice("--module=".length);
      continue;
    }
    if (arg === "--limit" && argv[i + 1] && !argv[i + 1].startsWith("-")) {
      result.limit = argv[++i];
      continue;
    }
    if (arg.startsWith("--limit=")) {
      result.limit = arg.slice("--limit=".length);
      continue;
    }
    if (arg.startsWith("-")) {
      result.unknownFlags.push(arg);
      continue;
    }

    if (!commandSet) {
      commandSet = true;
      if (VALID_COMMANDS.has(arg)) {
        result.command = arg as CliCommandName;
      } else {
        result.unknownCommand = arg;
      }
    }
  }

  return result;
}

export function renderHelpText(): string {
  return `hub-bot v${HUB_VERSION} — Multi-Bot AI Agent Runtime & Per-Bot Channel Orchestrator CLI

用法:
  hub-bot <command> [options]

核心运维命令:
  status                 探测 Hub 运行状态、锁定状态、数据目录及已配置 Bot 概览
  doctor                 完整诊断本地环境、文件权限、Hub 连通性及各 Bot 渠道状态
  bots                   表格打印所有已配置 Bot（ID、名称、框架、活跃项目、运行态、渠道）
  logs [options]         查询结构化日志（优先在线请求 /api/logs，离线自动回退本地 hub.log）
  lock                   紧急锁定 Hub（拦截出站发送与外部消息路由）
  unlock                 解除 Hub 锁定状态

日志过滤参数 (用于 logs):
  --bot <botId>          按 Bot ID 过滤日志记录
  --level <lvl>          按最低日志级别过滤 (debug | info | warn | error)
  --module <mod>         按模块名过滤 (如 http | bots | wechat | mcp)
  --limit <N>            返回最近 N 条记录 (默认 100，最大 500)

迁移与服务部署:
  migrate [--dry-run]    非破坏性将旧 ~/.forge-hub 有效资产复制到 ~/.hub-bot（保持 0700/0600 权限）
  install [--no-service] 部署三包运行时到 ~/.hub-bot/package 并注册系统守护进程 + ~/bin/hub-bot
  sync [--no-service]    同步最新源码与前端构建产物到运行时目录并重启服务
  uninstall              卸载系统守护进程与运行时代码（完整保留 Bot 状态与渠道凭证）

全局参数:
  --dir <path>           显式指定数据目录（默认读取 HUB_BOT_DIR -> ~/.hub-bot，兼容 ~/.forge-hub）
  --url <url>            显式指定 Hub 地址（默认读取 HUB_BOT_URL -> http://127.0.0.1:9900）
  --json                 以 JSON / JSON Lines 格式输出（适用于 status / doctor / bots / logs / migrate）
  -v, --version          打印版本号
  -h, --help             显示帮助信息
`;
}

export interface CliRuntimeDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  stdout?: (msg: string) => void;
  stderr?: (msg: string) => void;
  serviceOpts?: Omit<ServiceCommandOptions, "hubDir" | "env" | "log">;
}

export async function runCli(argv: string[], deps: CliRuntimeDeps = {}): Promise<number> {
  const out = deps.stdout ?? console.log;
  const errOut = deps.stderr ?? console.error;
  const env = deps.env ?? process.env;

  const parsed = parseCliArgs(argv);

  if (parsed.unknownCommand) {
    errOut(`❌ 未知子命令: ${parsed.unknownCommand}\n运行 \`hub-bot --help\` 查看可用命令。`);
    return 1;
  }
  if (parsed.unknownFlags.length > 0) {
    errOut(`❌ 未知参数: ${parsed.unknownFlags.join(", ")}\n运行 \`hub-bot --help\` 查看可用参数。`);
    return 1;
  }

  switch (parsed.command) {
    case "help": {
      out(renderHelpText());
      return 0;
    }

    case "version": {
      out(`hub-bot v${HUB_VERSION}`);
      return 0;
    }

    case "status":
    case "doctor": {
      const isDoctor = parsed.command === "doctor";
      const report = await probeHubStatus({
        dirOverride: parsed.dir,
        urlOverride: parsed.url,
        env,
        includeLocalChecks: isDoctor,
        fetchImpl: deps.fetchImpl,
      });
      if (parsed.json) {
        out(JSON.stringify(report, null, 2));
      } else {
        out(formatHubProbeReport(report, isDoctor ? "doctor" : "status"));
      }
      const hardLocalFail =
        report.localChecks?.some((c) => !c.ok && !c.optional) ?? false;
      return report.health.online && !hardLocalFail ? 0 : 1;
    }

    case "bots": {
      const report = await probeHubStatus({
        dirOverride: parsed.dir,
        urlOverride: parsed.url,
        env,
        includeLocalChecks: false,
        fetchImpl: deps.fetchImpl,
      });
      if (!report.health.online) {
        errOut(`❌ Hub 未在线 (${report.baseUrl}): ${report.health.reason}`);
        return 1;
      }
      if (report.botsResult.kind === "unauthorized") {
        const authReason = report.botsResult.reason ?? "HTTP 401";
        errOut(
          `❌ 鉴权失败 (${authReason}): 请确认 ${report.dirInfo.hubDir}/api-token 或 HUB_BOT_API_TOKEN`,
        );
        return 1;
      }
      if (report.botsResult.kind !== "ok") {
        errOut(`❌ 获取 Bot 列表失败: ${report.botsResult.reason}`);
        return 1;
      }
      if (parsed.json) {
        out(JSON.stringify(report.botsResult.bots, null, 2));
      } else {
        out(formatBotsTable(report.botsResult.bots));
      }
      return 0;
    }

    case "logs": {
      let levelFilter: CliLogLevel | undefined;
      if (parsed.level !== undefined) {
        const normalizedLevel = parsed.level.trim().toLowerCase();
        if (!isValidLogLevel(normalizedLevel)) {
          errOut(
            `❌ 无效的日志级别: ${parsed.level}（可选值: debug | info | warn | error）`,
          );
          return 1;
        }
        levelFilter = normalizedLevel;
      }

      let limitFilter: number | undefined;
      if (parsed.limit !== undefined) {
        const raw = parsed.limit.trim();
        const num = /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : Number.NaN;
        if (!Number.isInteger(num) || num <= 0) {
          errOut(`❌ 无效的 --limit 参数: ${parsed.limit}（需为大于 0 的整数）`);
          return 1;
        }
        limitFilter = num;
      }

      const res = await queryHubLogs({
        botId: parsed.bot?.trim() || undefined,
        level: levelFilter,
        module: parsed.module?.trim() || undefined,
        limit: limitFilter,
        dirOverride: parsed.dir,
        urlOverride: parsed.url,
        env,
        fetchImpl: deps.fetchImpl,
      });

      if (!res.ok) {
        errOut(`❌ 查询日志失败: ${res.error}`);
        return 1;
      }

      const formatted = formatLogsOutput(res.logs, { json: parsed.json });
      if (!parsed.json || formatted.length > 0) {
        out(formatted);
      }
      return 0;
    }

    case "lock":
    case "unlock": {
      const targetLock = parsed.command === "lock";
      const res = await setHubLockState(targetLock, {
        dirOverride: parsed.dir,
        urlOverride: parsed.url,
        env,
        fetchImpl: deps.fetchImpl,
      });
      if (!res.ok) {
        errOut(`❌ ${targetLock ? "锁定" : "解锁"}失败: ${res.error}`);
        return 1;
      }
      out(res.locked ? "🔒 Hub 已锁定" : "🔓 Hub 已解锁");
      return 0;
    }

    case "migrate": {
      try {
        const res = migrateLegacyHubDir({
          fromDir: parsed.fromDir,
          toDir: parsed.toDir ?? parsed.dir,
          dryRun: parsed.dryRun,
          overwrite: parsed.overwrite,
          env,
        });
        if (parsed.json) {
          out(JSON.stringify(res, null, 2));
        } else {
          out(formatMigrateResult(res));
        }
        return 0;
      } catch (err) {
        errOut(`❌ 迁移失败: ${err instanceof Error ? err.message : String(err)}`);
        return 1;
      }
    }

    case "install": {
      try {
        installHubService({
          ...deps.serviceOpts,
          hubDir: parsed.dir,
          env,
          manageOsService: parsed.noService
            ? false
            : (deps.serviceOpts?.manageOsService ?? true),
          log: out,
        });
        return 0;
      } catch (err) {
        errOut(`❌ 安装失败: ${err instanceof Error ? err.message : String(err)}`);
        return 1;
      }
    }

    case "sync": {
      try {
        syncHubService({
          ...deps.serviceOpts,
          hubDir: parsed.dir,
          env,
          manageOsService: parsed.noService
            ? false
            : (deps.serviceOpts?.manageOsService ?? true),
          log: out,
        });
        return 0;
      } catch (err) {
        errOut(`❌ 同步失败: ${err instanceof Error ? err.message : String(err)}`);
        return 1;
      }
    }

    case "uninstall": {
      try {
        uninstallHubService({
          ...deps.serviceOpts,
          hubDir: parsed.dir,
          env,
          manageOsService: parsed.noService
            ? false
            : (deps.serviceOpts?.manageOsService ?? true),
          log: out,
        });
        return 0;
      } catch (err) {
        errOut(`❌ 卸载失败: ${err instanceof Error ? err.message : String(err)}`);
        return 1;
      }
    }
  }
}

if (import.meta.main) {
  const code = await runCli(process.argv.slice(2));
  if (code !== 0) {
    process.exit(code);
  }
}
