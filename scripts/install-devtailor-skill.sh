#!/usr/bin/env bash
# 把仓库里的 skills/devtailor-browser 安装成用户级 Claude skill。
#
#   scripts/install-devtailor-skill.sh              安装（符号链接）
#   scripts/install-devtailor-skill.sh --uninstall  卸载（只删指向本仓库的链接）
#   scripts/install-devtailor-skill.sh --dry-run    只打印将做什么
#
# 用符号链接而不是拷贝：改仓库里的 SKILL.md 立刻生效，不留两份会漂移的副本。
# 目标：$CLAUDE_SKILLS_DIR/devtailor-browser（默认 ~/.claude/skills/devtailor-browser）。
#   CLAUDE_SKILLS_DIR  覆盖目标目录（测试用，别写用户 home）
#
# 已存在且指向别处 → 报错不覆盖（那是别人的 skill）；已正确链接 → 幂等成功。
set -euo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SELF_DIR/.." && pwd)"
SOURCE_DIR="$REPO_DIR/skills/devtailor-browser"
SKILLS_DIR="${CLAUDE_SKILLS_DIR:-${HOME}/.claude/skills}"
TARGET="$SKILLS_DIR/devtailor-browser"

MODE="install"
DRY_RUN=0

info() { printf 'install-devtailor-skill: %s\n' "$*"; }
die() { printf 'install-devtailor-skill: error: %s\n' "$*" >&2; exit 1; }

for arg in "$@"; do
  case "$arg" in
    --uninstall) MODE="uninstall" ;;
    --install) MODE="install" ;;
    --dry-run) DRY_RUN=1 ;;
    -h|--help)
      awk 'NR>1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "${BASH_SOURCE[0]}"
      exit 0
      ;;
    *)
      die "不认识的参数 '$arg'。用法：install-devtailor-skill.sh [--install|--uninstall] [--dry-run]"
      ;;
  esac
done

# 绝对化（父目录可能还不存在，所以用 cd + pwd -P 逐层兜底）
canonicalize() {
  local path="$1"
  if [ -e "$path" ]; then
    ( cd "$path" 2>/dev/null && pwd -P )
  else
    printf '%s' "$path"
  fi
}

# 链接指向本仓库的 skills/devtailor-browser 吗？
points_here() {
  local link="$1" target_abs src_abs
  target_abs="$(canonicalize "$(readlink "$link")")"
  src_abs="$(canonicalize "$SOURCE_DIR")"
  [ "$target_abs" = "$src_abs" ]
}

uninstall() {
  if [ -L "$TARGET" ]; then
    if points_here "$TARGET"; then
      if [ "$DRY_RUN" = "1" ]; then
        info "[dry-run] 会删除链接 $TARGET"
      else
        rm -f "$TARGET"
        info "已删除链接 $TARGET"
      fi
    else
      info "$TARGET 指向别处（$(readlink "$TARGET")），不是本仓库的 skill，保留不动"
    fi
  elif [ -e "$TARGET" ]; then
    info "$TARGET 是真实目录（不是符号链接），不删。需要的话自己删掉：rm -rf \"$TARGET\""
  else
    info "没装：$TARGET 不存在，无需卸载"
  fi
  return 0
}

install() {
  [ -f "$SOURCE_DIR/SKILL.md" ] ||
    die "仓库里找不到 $SOURCE_DIR/SKILL.md——仓库目录不完整？先确认 ${REPO_DIR} 是完整 clone。"

  if [ -L "$TARGET" ]; then
    if points_here "$TARGET"; then
      info "已安装且指向本仓库：$TARGET -> $(readlink "$TARGET")（无需改动）"
      return 0
    fi
    die "$TARGET 已经是一个符号链接，但指向 $(readlink "$TARGET")，不是本仓库。
  为免覆盖别的 skill，这里不动它。确认要换成本仓库的话：
    rm \"$TARGET\" && \"$SELF_DIR/$(basename "${BASH_SOURCE[0]}")\""
  fi

  if [ -e "$TARGET" ]; then
    die "$TARGET 已存在且不是符号链接（可能是以前拷过去的旧版本）。
  为免覆盖，这里不动它。确认后手动处理再重跑：
    rm -rf \"$TARGET\" && \"$SELF_DIR/$(basename "${BASH_SOURCE[0]}")\""
  fi

  if [ "$DRY_RUN" = "1" ]; then
    info "[dry-run] 会创建 $SKILLS_DIR 并链接 $TARGET -> $SOURCE_DIR"
    return 0
  fi

  mkdir -p "$SKILLS_DIR"
  ln -s "$SOURCE_DIR" "$TARGET"
  info "已安装：$TARGET -> $SOURCE_DIR"
  info "（Claude Code 下次启动即可用到 devtailor-browser skill）"
}

case "$MODE" in
  install) install ;;
  uninstall) uninstall ;;
esac
