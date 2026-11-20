# DevTailor-Hub 真实端到端验证清单

目标：用真实扩展 + 真实 Claude Code + 新 Hub 串一遍，验证单测（假客户端）覆盖不到的部分。
全程用独立目录和独立端口，不影响旧 Hub（9900，微信）和 `~/.forge-hub`；新 Hub 不会启动微信（临时目录里没有账号）。

## 0. 前置

- 34781 必须空闲：旧 DevTailor Bridge 不能在运行（`lsof -nP -iTCP:34781 -sTCP:LISTEN` 应无输出）。
- 旧 Hub 可以继续跑在 9900，不用停。
- 已执行过 `cd hub-client && bun install`、`cd hub-server && bun install`。

## 1. 启动新 Hub（终端 A）

```bash
export E2E_DIR=/tmp/devtailor-hub-e2e && mkdir -p $E2E_DIR
echo '{"port": 9911}' > $E2E_DIR/hub-config.json
cd /Users/liguangzhen/代码/devtailor-hub/hub-server
FORGE_HUB_DIR=$E2E_DIR bun hub.ts
```

期望：日志里出现 devtailor 通道启动、监听 127.0.0.1:34781；没有微信通道（无账号被跳过）。

## 2. 启动 Claude Code 并加载 hub-client（终端 B，在要调试的项目目录）

先确认 MCP server `hub` 指向**本项目**的 hub-client（`mcpServers.hub` 在 `~/.claude.json`）：

- 常规路径是 `cd <本仓库> && bun cli.ts install`（= `forge-hub install`），它会把 `hub-client/` 拷到 `~/.claude/channels/hub/` 并写 `~/.claude.json` 的 `mcpServers.hub = {command: <bun 绝对路径>, args: ["~/.claude/channels/hub/hub-channel.ts"], env: {}}`（见 cli.ts `registerMcp`）。
  注意：注册的是**运行时拷贝**，不是仓库里的 `hub-client/hub-channel.ts`；改了 hub-client 源码要重跑 install 才生效。
- 如果 `mcpServers.hub` 已被别的项目占着（cli.ts 对 name 冲突会 refuse），或你想在本 e2e 里直接用仓库的源码，可以用 Claude Code 自己的项目级注册（在目标项目目录里执行）：

```bash
# 项目级 MCP 注册（写目标项目的 .mcp.json，不动 ~/.claude.json）；
# 首次在项目里用该 server 时 Claude Code 会要求确认，选 approve
claude mcp add --scope project hub -- "$(command -v bun)" "$REPO/hub-client/hub-channel.ts"
```

  两个来源同名 `hub` 时以更靠内的 scope（project > local > user）为准；先 `claude mcp list` 确认只剩一个 `hub`，否则会出现同实例 id 双连接、闪断。
  未验证项：本 e2e 没有实际跑过 `claude mcp add --scope project` + `--dangerously-load-development-channels server:hub` 的组合（只 `claude mcp add --help` 核对了参数形式）；如遇 channel 没注册，改用 `forge-hub install` 的 user 级注册。

然后用启动脚本起会话（**必须**带 development channels flag，否则侧边栏消息被静默丢弃）。hub-client 通过环境变量连新 Hub，脚本会原样继承并把 `DEVTAILOR_PROJECT_DIR` 设成当前目录：

```bash
cd /path/to/project-you-want-to-debug
FORGE_HUB_URL=http://localhost:9911 \
FORGE_HUB_DIR=/tmp/devtailor-hub-e2e \
  <本仓库>/scripts/claude-devtailor.sh
```

- 脚本会自己打印 `claude-devtailor: project=<name> id=<12位>`（这个 id 是 `sha256(realpath(pwd))` 前 12 位，应与 Hub 日志里实例的 projectId 一致）。
- 脚本内建的检查在 e2e 下会有两处需要留意：Hub 存活检查读的是 `FORGE_HUB_URL`，所以 url 必须是 `http://localhost:9911`；devtailor 通道检查固定看 `127.0.0.1:34781`（扩展写死的端口，e2e 也用这个端口，所以不用改）。
- 需要临时放宽时：`CLAUDE_DEVTAILOR_SKIP_CHECKS=1`（全跳）或 `=hub,devtailor`（只跳网络检查）；`CLAUDE_DEVTAILOR_DRY_RUN=1` 只打印将执行的命令。

期望：Claude 会话里能看到 `reply` 与浏览器工具（`mcp__hub__*`）；终端 A 日志显示实例注册，带 projectId/projectName。

## 3. 扩展侧

1. 在 Chrome 里加载本仓库对应的 DevTailor 扩展（DOM-Review 仓库，扩展代码未改动）。
2. 打开任意页面，点「接管」，打开侧边栏。
3. 访问 `http://127.0.0.1:34781/health`（需扩展 Origin，页面直接访问只返回 {ok, protocolVersion}）。

## 4. 验收点

| # | 操作 | 期望 |
|---|---|---|
| 1 | 侧边栏发一句话 | Claude 收到 `<channel ... hub_channel=devtailor kind=review turn_id=...>`；Claude 用 `reply` 回复，侧边栏每次 reply 显示为一条独立消息（无 done、无结束态）；可连发多条，不排队 |
| 2 | 标记 2 个元素并发送 | Claude 收到元素 selector/outerHTML；这些内容不出现在微信/主历史 |
| 3 | 让 Claude 调 `get_page_snapshot` / `click_page` | 在被接管的 tab 上执行并返回；未接管时返回 NO_ACTIVE_TAB |
| 4 | 点「停止」 | 侧边栏收到 tool_status canceled，未决审批卡被取消；Claude 收到 kind=cancel |
| 5 | 刷新页面 / 重启 Hub 后重开侧边栏 | 会话与消息从 `<E2E_DIR>/devtailor/sessions.db` 恢复 |
| 6 | 新建会话 | 空白会话，旧会话仍在列表 |
| 7 | 元素库：存元素、列出、删除 | 项目内隔离，Claude 的 `get_element_targets` 能读到 |
| 8 | 关掉 Claude 会话后在侧边栏发消息 | 侧边栏显示“没有在线 Claude”，不静默丢失 |
| 9 | 发送按钮状态 | 发送后立即可继续发送（Hub 不再发 `done`/`isProcessing`/`queue_status`，确认扩展不依赖它们、不卡在“处理中”） |
| 10 | 确认隔离 | `<E2E_DIR>/state/**/chat-history.jsonl` 里没有 devtailor 内容 |

## 5. 记录问题

把失败项、终端 A/B 日志（注意脱敏）和侧边栏现象记下来，按编号回报。
