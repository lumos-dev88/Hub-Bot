#!/usr/bin/env bun
/**
 * Hub-Bot CLI (`hub-bot`) — Entry Point & Subcommand Router
 *
 * Commands:
 *   hub-bot status                   查看 Hub 运行状态、锁定态、数据目录及 Bot/项目汇总
 *   hub-bot doctor                   完整诊断环境依赖、目录权限、Hub 连通性与 Bot 渠道状态
 *   hub-bot bots                     表格列出所有已配置 Bot（ID/名称/框架/活跃项目/运行态/渠道）
 *   hub-bot actions [filters]        查看 L0「待我处理」Action Queue 摘要与条目
 *   hub-bot todos [filters]          查看本地轻清单（支持 my-day / quadrant / all 视图）
 *   hub-bot reminders [filters]      查看持久化定时提醒与定时唤醒任务列表
 *   hub-bot quiet-hours [options]    查看或更新夜间免打扰（Quiet Hours）配置
 *   hub-bot scout [--probe] [--json] 查看内置并发代码快筛引擎（hub-scout）网关、槽位与租约状态
 *   hub-bot announcements [options]  查看指定项目的全局公告邮箱（含新人常驻信与黑板指针）
 *   hub-bot tables [options]         查看项目内置多维表格列表或指定表的行记录/分组视图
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
  formatDoctorFixOutcome,
  formatHubProbeReport,
  probeHubStatus,
  runHubDoctorFixCli,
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
import {
  formatActionsReport,
  formatAnnouncementsReport,
  formatQuietHoursReport,
  formatRemindersReport,
  formatScoutReport,
  formatTableRowsReport,
  formatTablesListReport,
  formatTodosReport,
  isValidActionCategory,
  isValidActionStatus,
  isValidReminderScope,
  isValidReminderStatus,
  isValidTodoScope,
  isValidTodoView,
  parseHourFlag,
  queryHubActions,
  queryHubAnnouncements,
  queryHubReminders,
  queryHubScout,
  queryHubTableRows,
  queryHubTables,
  queryHubTodos,
  queryOrUpdateQuietHours,
  type CliActionCategory,
  type CliActionStatusFilter,
  type CliReminderScopeFilter,
  type CliReminderStatusFilter,
  type CliTodoScopeFilter,
  type CliTodoView,
} from "./workspace-cli.js";

export type CliCommandName =
  | "status"
  | "doctor"
  | "bots"
  | "actions"
  | "todos"
  | "reminders"
  | "quiet-hours"
  | "scout"
  | "announcements"
  | "tables"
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
  workspace?: string;
  table?: string;
  groupBy?: string;
  category?: string;
  status?: string;
  view?: string;
  scope?: string;
  start?: string;
  end?: string;
  enable: boolean;
  disable: boolean;
  probe: boolean;
  fix: boolean;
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
  "actions",
  "todos",
  "reminders",
  "quiet-hours",
  "scout",
  "announcements",
  "tables",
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
    enable: false,
    disable: false,
    probe: false,
    fix: false,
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
    if (arg === "--enable") {
      result.enable = true;
      continue;
    }
    if (arg === "--disable") {
      result.disable = true;
      continue;
    }
    if (arg === "--probe") {
      result.probe = true;
      continue;
    }
    if (arg === "--fix") {
      result.fix = true;
      continue;
    }
    if (arg === "--workspace" && argv[i + 1] && !argv[i + 1].startsWith("-")) {
      result.workspace = argv[++i];
      continue;
    }
    if (arg.startsWith("--workspace=")) {
      result.workspace = arg.slice("--workspace=".length);
      continue;
    }
    if (arg === "--table" && argv[i + 1] && !argv[i + 1].startsWith("-")) {
      result.table = argv[++i];
      continue;
    }
    if (arg.startsWith("--table=")) {
      result.table = arg.slice("--table=".length);
      continue;
    }
    if (arg === "--group-by" && argv[i + 1] && !argv[i + 1].startsWith("-")) {
      result.groupBy = argv[++i];
      continue;
    }
    if (arg.startsWith("--group-by=")) {
      result.groupBy = arg.slice("--group-by=".length);
      continue;
    }
    if (arg === "--category" && argv[i + 1] && !argv[i + 1].startsWith("-")) {
      result.category = argv[++i];
      continue;
    }
    if (arg.startsWith("--category=")) {
      result.category = arg.slice("--category=".length);
      continue;
    }
    if (arg === "--status" && argv[i + 1] && !argv[i + 1].startsWith("-")) {
      result.status = argv[++i];
      continue;
    }
    if (arg.startsWith("--status=")) {
      result.status = arg.slice("--status=".length);
      continue;
    }
    if (arg === "--view" && argv[i + 1] && !argv[i + 1].startsWith("-")) {
      result.view = argv[++i];
      continue;
    }
    if (arg.startsWith("--view=")) {
      result.view = arg.slice("--view=".length);
      continue;
    }
    if (arg === "--scope" && argv[i + 1] && !argv[i + 1].startsWith("-")) {
      result.scope = argv[++i];
      continue;
    }
    if (arg.startsWith("--scope=")) {
      result.scope = arg.slice("--scope=".length);
      continue;
    }
    if (arg === "--start") {
      const next = argv[i + 1];
      if (next !== undefined && (!next.startsWith("-") || /^-\d+$/.test(next))) {
        result.start = argv[++i];
      } else {
        result.start = "";
      }
      continue;
    }
    if (arg.startsWith("--start=")) {
      result.start = arg.slice("--start=".length);
      continue;
    }
    if (arg === "--end") {
      const next = argv[i + 1];
      if (next !== undefined && (!next.startsWith("-") || /^-\d+$/.test(next))) {
        result.end = argv[++i];
      } else {
        result.end = "";
      }
      continue;
    }
    if (arg.startsWith("--end=")) {
      result.end = arg.slice("--end=".length);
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
  status                 探测 Hub 运行状态、锁定状态、数据目录、Bot 及项目汇总
  doctor [--fix]         完整诊断本地环境、文件权限、中心 8 项体检及 Bot 渠道（--fix 安全修复 0600 与 .tmp 备份）
  bots                   表格打印所有已配置 Bot（ID、名称、框架、活跃项目、运行态、渠道）
  actions [options]      查看 L0「待我处理」Action Queue（--workspace / --category / --status）
  todos [options]        查看本地轻清单（--view my-day|quadrant|all / --scope / --workspace）
  reminders [options]    查看定时提醒与定时唤醒任务（--workspace / --scope personal|workspace / --status）
  quiet-hours [options]  查看或设置夜间免打扰（--enable | --disable / --start 0..23 / --end 0..23）
  scout [--probe]        查看并发代码快筛引擎（hub-scout）网关、槽位、热租约与批次状态
  announcements [opts]   查看项目全局公告邮箱与新人常驻欢迎信（--workspace <id>）
  tables [options]       查看项目内置多维表格（--workspace <id> / --table <tableId> / --group-by <col>）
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
  --json                 以 JSON / JSON Lines 格式输出（适用于 status / doctor / bots / actions / todos / reminders / quiet-hours / scout / announcements / tables / logs / migrate）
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
      if (isDoctor && parsed.fix) {
        const outcome = await runHubDoctorFixCli({
          dirOverride: parsed.dir,
          urlOverride: parsed.url,
          env,
          fetchImpl: deps.fetchImpl,
        });
        if (parsed.json) {
          out(JSON.stringify(outcome, null, 2));
        } else if (!outcome.ok) {
          errOut(`doctor --fix 失败: ${outcome.error}`);
        } else {
          out(formatDoctorFixOutcome(outcome));
        }
        if (!outcome.ok) return 1;
        if (outcome.mode === "online") {
          return outcome.report.summary.status === "error" ? 1 : 0;
        }
        return 0;
      }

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

    case "actions": {
      let categoryFilter: CliActionCategory | undefined;
      if (parsed.category !== undefined) {
        const c = parsed.category.trim().toLowerCase();
        if (!isValidActionCategory(c)) {
          errOut(`❌ 无效的 --category 参数: ${parsed.category}（可选值: decision | review | notice）`);
          return 1;
        }
        categoryFilter = c;
      }
      let statusFilter: CliActionStatusFilter | undefined;
      if (parsed.status !== undefined) {
        const s = parsed.status.trim().toLowerCase();
        if (!isValidActionStatus(s)) {
          errOut(
            `❌ 无效的 --status 参数: ${parsed.status}（可选值: unread | read | snoozed | archived | all）`,
          );
          return 1;
        }
        statusFilter = s;
      }
      const res = await queryHubActions({
        workspaceId: parsed.workspace?.trim() || undefined,
        category: categoryFilter,
        status: statusFilter,
        dirOverride: parsed.dir,
        urlOverride: parsed.url,
        env,
        fetchImpl: deps.fetchImpl,
      });
      if (!res.ok) {
        errOut(`❌ 查询待我处理列表失败: ${res.error}`);
        return 1;
      }
      out(parsed.json ? JSON.stringify(res.data, null, 2) : formatActionsReport(res.data));
      return 0;
    }

    case "todos": {
      let viewFilter: CliTodoView | undefined;
      if (parsed.view !== undefined) {
        const v = parsed.view.trim().toLowerCase();
        if (!isValidTodoView(v)) {
          errOut(`❌ 无效的 --view 参数: ${parsed.view}（可选值: my-day | quadrant | all）`);
          return 1;
        }
        viewFilter = v;
      }
      let scopeFilter: CliTodoScopeFilter | undefined;
      if (parsed.scope !== undefined) {
        const sc = parsed.scope.trim().toLowerCase();
        if (!isValidTodoScope(sc)) {
          errOut(`❌ 无效的 --scope 参数: ${parsed.scope}（可选值: all | personal | workspace）`);
          return 1;
        }
        scopeFilter = sc;
      }
      const res = await queryHubTodos({
        view: viewFilter,
        scope: scopeFilter,
        workspaceId: parsed.workspace?.trim() || undefined,
        dirOverride: parsed.dir,
        urlOverride: parsed.url,
        env,
        fetchImpl: deps.fetchImpl,
      });
      if (!res.ok) {
        errOut(`❌ 查询轻清单失败: ${res.error}`);
        return 1;
      }
      out(parsed.json ? JSON.stringify(res.data, null, 2) : formatTodosReport(res.data));
      return 0;
    }

    case "reminders": {
      let scopeFilter: CliReminderScopeFilter | undefined;
      if (parsed.scope !== undefined) {
        const sc = parsed.scope.trim().toLowerCase();
        if (!isValidReminderScope(sc)) {
          errOut(`❌ 无效的 --scope 参数: ${parsed.scope}（可选值: personal | workspace）`);
          return 1;
        }
        scopeFilter = sc;
      }
      let statusFilter: CliReminderStatusFilter | undefined;
      if (parsed.status !== undefined) {
        const st = parsed.status.trim().toLowerCase();
        if (!isValidReminderStatus(st)) {
          errOut(
            `❌ 无效的 --status 参数: ${parsed.status}（可选值: scheduled | completed | cancelled | expired | failed）`,
          );
          return 1;
        }
        statusFilter = st;
      }
      const res = await queryHubReminders({
        workspaceId: parsed.workspace?.trim() || undefined,
        scope: scopeFilter,
        status: statusFilter,
        dirOverride: parsed.dir,
        urlOverride: parsed.url,
        env,
        fetchImpl: deps.fetchImpl,
      });
      if (!res.ok) {
        errOut(`❌ 查询定时提醒失败: ${res.error}`);
        return 1;
      }
      out(parsed.json ? JSON.stringify(res.data, null, 2) : formatRemindersReport(res.data));
      return 0;
    }

    case "quiet-hours": {
      if (parsed.enable && parsed.disable) {
        errOut("❌ 不能同时指定 --enable 与 --disable");
        return 1;
      }
      let startHour: number | undefined;
      if (parsed.start !== undefined) {
        const parsedStart = parseHourFlag(parsed.start);
        if (parsedStart === null) {
          errOut(`❌ 无效的 --start 参数: ${parsed.start || "(空)"}（需为 0..23 的整数）`);
          return 1;
        }
        startHour = parsedStart;
      }
      let endHour: number | undefined;
      if (parsed.end !== undefined) {
        const parsedEnd = parseHourFlag(parsed.end);
        if (parsedEnd === null) {
          errOut(`❌ 无效的 --end 参数: ${parsed.end || "(空)"}（需为 0..23 的整数）`);
          return 1;
        }
        endHour = parsedEnd;
      }

      const res = await queryOrUpdateQuietHours({
        enable: parsed.enable,
        disable: parsed.disable,
        startHour,
        endHour,
        dirOverride: parsed.dir,
        urlOverride: parsed.url,
        env,
        fetchImpl: deps.fetchImpl,
      });
      if (!res.ok) {
        errOut(`❌ 操作夜间免打扰失败: ${res.error}`);
        return 1;
      }
      out(
        parsed.json
          ? JSON.stringify({ quietHours: res.quietHours, updated: res.updated }, null, 2)
          : formatQuietHoursReport(res.quietHours, res.updated),
      );
      return 0;
    }

    case "scout": {
      const res = await queryHubScout({
        probe: parsed.probe,
        dirOverride: parsed.dir,
        urlOverride: parsed.url,
        env,
        fetchImpl: deps.fetchImpl,
      });
      if (!res.ok) {
        errOut(`❌ 查询并发代码快筛状态失败: ${res.error}`);
        return 1;
      }
      out(parsed.json ? JSON.stringify(res.data, null, 2) : formatScoutReport(res.data));
      return 0;
    }

    case "announcements": {
      const res = await queryHubAnnouncements({
        workspaceId: parsed.workspace,
        dirOverride: parsed.dir,
        urlOverride: parsed.url,
        env,
        fetchImpl: deps.fetchImpl,
      });
      if (!res.ok) {
        errOut(`❌ 查询项目全局公告失败: ${res.error}`);
        return 1;
      }
      out(parsed.json ? JSON.stringify(res.data, null, 2) : formatAnnouncementsReport(res.data));
      return 0;
    }

    case "tables": {
      if (parsed.table) {
        const res = await queryHubTableRows({
          workspaceId: parsed.workspace,
          tableId: parsed.table,
          groupBy: parsed.groupBy,
          dirOverride: parsed.dir,
          urlOverride: parsed.url,
          env,
          fetchImpl: deps.fetchImpl,
        });
        if (!res.ok) {
          errOut(`❌ 查询多维表格行失败: ${res.error}`);
          return 1;
        }
        out(parsed.json ? JSON.stringify(res.data, null, 2) : formatTableRowsReport(res.data));
        return 0;
      }
      if (parsed.groupBy) {
        errOut("❌ 使用 --group-by 时必须同时指定 --table <tableId>");
        return 1;
      }
      const res = await queryHubTables({
        workspaceId: parsed.workspace,
        dirOverride: parsed.dir,
        urlOverride: parsed.url,
        env,
        fetchImpl: deps.fetchImpl,
      });
      if (!res.ok) {
        errOut(`❌ 查询项目多维表格列表失败: ${res.error}`);
        return 1;
      }
      out(parsed.json ? JSON.stringify(res.data, null, 2) : formatTablesListReport(res.data));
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
