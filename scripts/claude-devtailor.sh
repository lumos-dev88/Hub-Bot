#!/usr/bin/env bash
# claude-devtailor — 在目标项目目录里启动带 DevTailor 浏览器通道的 Claude Code。
#
# 用法（先 cd 到要调试的项目，再跑）：
#
#   claude-devtailor.sh [claude 参数...]
#
# 本脚本不必放在目标项目里：可以加进 PATH、用绝对路径调用、或从任意目录 `cd` 过去再跑。
# 项目目录固定取**当前工作目录**（不做参数解析，claude 自己的参数原样透传）。
#
# 它做四件事：
#   1. 检查环境：claude 在 PATH、Hub 活着、devtailor 通道占着端口、MCP server `hub` 已注册；
#   2. 把当前目录的 realpath 交给 hub-client（DEVTAILOR_PROJECT_DIR），让 Hub 按项目精确路由；
#   3. 起会话时带上 --dangerously-load-development-channels server:hub（否则侧边栏消息被丢弃）；
#   4. exec claude，参数原样透传（--resume / --model 等都不被吞掉）。
#
# 为什么不用 plugin 形态：hub-client 已由 `forge-hub install` 注册成用户级 MCP server
# （名字 hub，见 ~/.claude.json 的 mcpServers.hub，由 cli.ts 的 registerMcp 写入），
# channel 条目直接引用它即可。再叠一个 plugin 形态会让同一个 hub-client 以两个实例 id
# 各连一次 Hub（双连接、闪断），所以本脚本只走 server:hub。
#
# 环境变量（都是可选的）：
#   DEVTAILOR_CHANNEL_ENTRY        覆盖 channel 条目（默认 server:hub）
#   CLAUDE_DEVTAILOR_DRY_RUN=1     只打印将执行的命令，不 exec（也不 cd）
#   CLAUDE_DEVTAILOR_SKIP_CHECKS=1 跳过需要网络 / 真实 claude 的检查（调试、无 Hub 时用）；
#                                  也可以只跳部分：逗号分隔子集，如 claude,hub,devtailor,mcp
#                                  （1 = 全跳；skill 提示从不阻塞，永远只打印）
#   CLAUDE_DEVTAILOR_CONFIG        覆盖 ~/.claude.json 路径（测试用）
#   CLAUDE_SKILLS_DIR              覆盖 skills 目录（默认 ~/.claude/skills，与安装脚本一致）
#   DEVTAILOR_PORT                 覆盖 devtailor 通道端口（默认 34781，扩展里写死的）
#   FORGE_HUB_URL / FORGE_HUB_DIR  用户自己设置时原样继承；本脚本不设置、不改写它们
#
# 边界（有意为之，别改）：
#   * 不读 Hub 的 API token（hub-client 自己从 $FORGE_HUB_DIR/api-token 读）。
#   * 不写 Hub 的任何会话/通道状态文件（写了会打乱通道订阅，还有竞态）。
#   * 不自己启动 Hub：Hub 由 launchd（com.forge-hub, KeepAlive）托管，抢着起会互相打架。
set -euo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SELF_DIR/.." && pwd)"

HUB_URL="${FORGE_HUB_URL:-http://127.0.0.1:9900}"
HUB_URL="${HUB_URL%/}"
CHANNEL_ENTRY="${DEVTAILOR_CHANNEL_ENTRY:-server:hub}"
DEVTAILOR_PORT="${DEVTAILOR_PORT:-34781}"
CLAUDE_CONFIG="${CLAUDE_DEVTAILOR_CONFIG:-${HOME}/.claude.json}"
SKILLS_DIR="${CLAUDE_SKILLS_DIR:-${HOME}/.claude/skills}"
HUB_DIR_FOR_LOG="${FORGE_HUB_DIR:-${HOME}/.forge-hub}"

USER_ARGS=("$@")

info() { printf 'claude-devtailor: %s\n' "$*" >&2; }
warn() { printf 'claude-devtailor: warning: %s\n' "$*" >&2; }
die() { printf 'claude-devtailor: error: %s\n' "$*" >&2; exit 1; }

# ── 小工具 ─────────────────────────────────────────────────────────────────

# 从 FORGE_HUB_URL 里取端口（默认 9900）。IPv6 形如 [::1]:9900 也走 ##*: 。
hub_port_from_url() {
  local url="$1" rest hostport
  rest="${url#*://}"
  rest="${rest%%/*}"
  hostport="${rest##*@}"
  case "$hostport" in
    *:*) printf '%s' "${hostport##*:}" ;;
    *)
      case "$url" in
        https://*) printf '443' ;;
        *) printf '80' ;;
      esac
      ;;
  esac
}

have() { command -v "$1" >/dev/null 2>&1; }

# SKIP="1" 跳全部；否则是逗号分隔的子集（claude|hub|devtailor|mcp）。
skipping() {
  case ",${CLAUDE_DEVTAILOR_SKIP_CHECKS:-}," in
    *,1,*) return 0 ;;
    *,"$1",*) return 0 ;;
    *) return 1 ;;
  esac
}

skipped_list() { printf '%s' "${CLAUDE_DEVTAILOR_SKIP_CHECKS:-}"; }

# 端口上的监听 pid（macOS/Linux 的 lsof；没有 lsof 时返回空字符串）
listener_pid() {
  local port="$1"
  have lsof || { printf ''; return 0; }
  lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null | head -n 1 || true
}

# ── 1. claude 在 PATH，版本尽量 >= 2.1.80（低版本只 warn，不拦） ─────────────

check_claude_cli() {
  have claude || die "'claude' 不在 PATH 里。先安装 Claude Code（>= 2.1.80），或把它加进 PATH 后重试：
  which claude        # 应为空才需要修
  npm i -g @anthropic-ai/claude-code   # 或按官方文档装好后重开终端"

  local ver major minor patch
  ver="$(claude --version 2>/dev/null | head -n 1 || true)"
  if [[ "$ver" =~ ([0-9]+)\.([0-9]+)\.([0-9]+) ]]; then
    major="${BASH_REMATCH[1]}"
    minor="${BASH_REMATCH[2]}"
    patch="${BASH_REMATCH[3]}"
    if (( major < 2 || (major == 2 && (minor < 1 || (minor == 1 && patch < 80))) )); then
      warn "claude 版本 ${major}.${minor}.${patch} 低于 2.1.80：development channel 可能不可用，侧边栏消息会被丢弃。建议升级到 >= 2.1.80 后重试。"
    fi
  else
    warn "解析不出 'claude --version' 的版本号（输出：${ver:-<空>}），跳过版本检查。"
  fi
}

# ── 2. 项目身份：projectId = sha256(realpath(dir)) 前 12 位（与 hub-client 同一算法） ──

resolve_project_identity() {
  PWD_REAL="$(pwd -P)"
  PROJECT_NAME="$(basename "$PWD_REAL")"
  [ -n "$PROJECT_NAME" ] || PROJECT_NAME="$PWD_REAL"
  PROJECT_ID="$(hash_first_12 "$PWD_REAL")" ||
    die "算不出 projectId：需要 shasum 或 sha256sum（macOS 自带 shasum）。"
}

# sha256(字符串字节) 的前 12 位十六进制。注意用 printf '%s' 不加换行，
# 与 hub-client 的 createHash("sha256").update(realpath).digest("hex").slice(0,12) 完全一致。
hash_first_12() {
  local input="$1" hex
  if have shasum; then
    hex="$(printf '%s' "$input" | shasum -a 256 | awk '{print $1}')"
  elif have sha256sum; then
    hex="$(printf '%s' "$input" | sha256sum | awk '{print $1}')"
  else
    return 1
  fi
  [ "${#hex}" -ge 12 ] || return 1
  printf '%s' "${hex:0:12}"
}

# ── 3. Hub 活着 ────────────────────────────────────────────────────────────

check_hub_alive() {
  local health="${HUB_URL}/health"
  if curl -fsS -m 2 "$health" >/dev/null 2>&1; then
    return 0
  fi
  die "Hub 没响应（${health}）。先把它拉起来，等 /health 有响应再重跑本脚本：
  macOS（launchd 托管）：launchctl kickstart -k gui/$(id -u)/com.forge-hub
  其它：cd ${REPO_DIR}/hub-server && bun hub.ts
本脚本不自己启动 Hub（会和 launchd KeepAlive 抢，两个进程会互相挤掉）。"
}

# ── 4. devtailor 通道占着 34781，且占用者是 Hub 自己 ────────────────────────

check_devtailor_channel() {
  local channel_health="http://127.0.0.1:${DEVTAILOR_PORT}/health"
  local hub_port channel_pid hub_pid
  hub_port="$(hub_port_from_url "$HUB_URL")"
  channel_pid="$(listener_pid "$DEVTAILOR_PORT")"
  hub_pid="$(listener_pid "$hub_port")"

  # 端口被别人占着（不是 Hub 那个进程）——最典型是旧 DevTailor Bridge 或旧 Hub 还在跑。
  if [ -n "$channel_pid" ] && [ -n "$hub_pid" ] && [ "$channel_pid" != "$hub_pid" ]; then
    die "端口 ${DEVTAILOR_PORT} 被其他进程占用（pid ${channel_pid}），不是 Hub（pid ${hub_pid}）——很可能是旧的 DevTailor Bridge 或旧 Hub，请先停掉它再重试：
  lsof -nP -iTCP:${DEVTAILOR_PORT} -sTCP:LISTEN   # 确认是谁
  kill ${channel_pid}                            # 确认是旧进程后停掉（或它自己的停止方式）
Hub 不会杀端口占用者：通道会直接跳过（ChannelStartSkipError），之后 34781 上没有任何东西。"
  fi

  if curl -fsS -m 2 "$channel_health" >/dev/null 2>&1; then
    info "devtailor 通道：${channel_health} 有响应"
    return 0
  fi

  if [ -z "$channel_pid" ]; then
    die "devtailor 通道没起来：${channel_health} 无响应，且端口 ${DEVTAILOR_PORT} 没有任何进程监听。
  说明 Hub 活着但 devtailor 通道没启动（常见：通道插件没部署，或启动时 34781 被占 → ChannelStartSkipError → 通道跳过）。
  看 Hub 日志：tail -n 80 ${HUB_DIR_FOR_LOG}/hub.log
  Docker/自定义端口调试时可以用 CLAUDE_DEVTAILOR_SKIP_CHECKS=1 跳过本检查。"
  fi

  die "端口 ${DEVTAILOR_PORT} 有进程监听（pid ${channel_pid}），但 ${channel_health} 在 2 秒内没给出正常 /health 响应——它多半不是 Hub 的 devtailor 通道，请先停掉它：
  lsof -nP -iTCP:${DEVTAILOR_PORT} -sTCP:LISTEN
  kill ${channel_pid}"
}

# ── 5. MCP server `hub` 已注册（~/.claude.json 的 mcpServers.hub） ──────────

# 输出一行，字段用 | 分隔：absent | no-arg0 | arg0|<路径> | parse-error|<原因> | no-runner
probe_claude_config() {
  local runner=""
  if have bun; then
    runner="bun"
  elif have node; then
    runner="node"
  else
    printf 'no-runner'
    return 0
  fi
  # 只从 stdin 读 JSON，不依赖 require/import，bun 与 node 都能跑（不受 package.json type 影响）。
  "$runner" -e '
    let s = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => { s += d; });
    process.stdin.on("end", () => {
      let data;
      try { data = JSON.parse(s); } catch (e) { console.log("parse-error|" + String(e && e.message)); return; }
      const servers = data && data.mcpServers;
      const hub = servers && servers.hub;
      if (!hub) { console.log("absent"); return; }
      const arg0 = Array.isArray(hub.args) ? String(hub.args[0] ?? "") : "";
      if (!arg0) { console.log("no-arg0"); return; }
      console.log("arg0|" + arg0);
    });
  ' < "$1" 2>/dev/null || printf 'parse-error|读取失败'
}

check_mcp_registration() {
  local out status arg0
  [ -f "$CLAUDE_CONFIG" ] ||
    die "找不到 ${CLAUDE_CONFIG}（Claude Code 还没初始化，或路径不对）。先跑一次 claude，再运行 forge-hub install 注册 MCP server，然后重试本脚本。"

  out="$(probe_claude_config "$CLAUDE_CONFIG")"
  status="${out%%|*}"
  case "$status" in
    absent|no-arg0)
      die "${CLAUDE_CONFIG} 里没有可用的 mcpServers.hub（${status}）。devtailor 通道要靠它工作，先注册：
  cd ${REPO_DIR} && bun cli.ts install    # 即 forge-hub install：注册 mcpServers.hub 并部署 hub-client
装好后重跑本脚本（若 install 报 'hub' 名字冲突，按它的提示手工处理后再来）。"
      ;;
    no-runner)
      warn "PATH 里没有 bun / node，跳过 MCP 注册检查（hub-client 运行也要 bun，请先装 Bun）。"
      return 0
      ;;
    parse-error)
      die "${CLAUDE_CONFIG} 解析失败（${out#*|}）。这个文件坏了所有 MCP server 都会失效，先修好它（或从备份恢复）再重试。"
      ;;
    arg0)
      arg0="${out#*|}"
      [ -f "$arg0" ] ||
        die "mcpServers.hub 指向的文件不存在：${arg0}
（通常是在这个仓库之外删了/挪了运行时目录。）重跑安装：
  cd ${REPO_DIR} && bun cli.ts install"
      ;;
    *)
      warn "MCP 注册检查结果看不懂（${out}），跳过。"
      ;;
  esac
}

# ── 6. devtailor-browser skill（不阻塞，只提示） ───────────────────────────

check_skill() {
  [ -f "${SKILLS_DIR}/devtailor-browser/SKILL.md" ] && return 0
  info "提示：还没装 devtailor-browser skill（${SKILLS_DIR}/devtailor-browser/SKILL.md 不存在）。
  装上它 Claude 才懂侧边栏那套工作流（reply/final、截图、接管）：${REPO_DIR}/scripts/install-devtailor-skill.sh"
  return 0
}

# ── 7/8/9. 环境、提醒、exec ────────────────────────────────────────────────

print_consent_notice() {
  printf 'claude-devtailor: 注意：--dangerously-load-development-channels 会允许 hub 通道向本会话注入消息（等同信任 Hub 上所有已订阅通道）。\n' >&2
}

print_dry_run_plan() {
  local a
  printf 'export DEVTAILOR_PROJECT_DIR=%s\n' "$PWD_REAL"
  printf 'export MCP_PROTOCOL_NEGOTIATION=legacy\n'
  printf 'cd %s\n' "$PWD_REAL"
  printf 'claude --dangerously-load-development-channels %s' "$CHANNEL_ENTRY"
  # bash 3.2 + set -u：空数组直接展开会报 unbound，用 +"..." 惯用法兜住
  for a in ${USER_ARGS[@]+"${USER_ARGS[@]}"}; do
    printf ' %q' "$a"
  done
  printf '\n'
}

main() {
  print_consent_notice

  if skipping claude; then
    info "跳过 claude 版本检查（CLAUDE_DEVTAILOR_SKIP_CHECKS=$(skipped_list)）"
  else
    check_claude_cli
  fi

  resolve_project_identity
  info "project=${PROJECT_NAME} id=${PROJECT_ID}"

  if skipping hub; then
    info "跳过 Hub 健康检查（CLAUDE_DEVTAILOR_SKIP_CHECKS=$(skipped_list)）"
  else
    check_hub_alive
  fi

  if skipping devtailor; then
    info "跳过 devtailor 通道检查（CLAUDE_DEVTAILOR_SKIP_CHECKS=$(skipped_list)）"
  else
    check_devtailor_channel
  fi

  if skipping mcp; then
    info "跳过 MCP 注册检查（CLAUDE_DEVTAILOR_SKIP_CHECKS=$(skipped_list)）"
  else
    check_mcp_registration
  fi

  check_skill

  # 让 hub-client 精确上报本项目（它按 DEVTAILOR_PROJECT_DIR → CLAUDE_PROJECT_DIR → cwd 取目录）。
  export DEVTAILOR_PROJECT_DIR="$PWD_REAL"
  # 保险：MCP 协议协商保持 legacy，channel 注册不受新协商流程影响（见 docs 里 channel 握手兼容说明）。
  export MCP_PROTOCOL_NEGOTIATION=legacy

  if [ "${CLAUDE_DEVTAILOR_DRY_RUN:-}" = "1" ]; then
    info "DRY_RUN：只打印命令，不执行"
    print_dry_run_plan
    return 0
  fi

  cd "$PWD_REAL"
  exec claude --dangerously-load-development-channels "$CHANNEL_ENTRY" ${USER_ARGS[@]+"${USER_ARGS[@]}"}
}

main "$@"
