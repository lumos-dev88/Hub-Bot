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

hub-client 通过环境变量连新 Hub：

```bash
export FORGE_HUB_URL=http://localhost:9911 FORGE_HUB_DIR=/tmp/devtailor-hub-e2e
# 按 hub-client/README.md 的方式把 hub-channel.ts 注册为 MCP server（名字 hub），
# 并用 --dangerously-load-development-channels server:hub 启动 claude
```

期望：Claude 会话里能看到 `reply` 与浏览器工具；终端 A 日志显示实例注册，带 projectId/projectName。

## 3. 扩展侧

1. 在 Chrome 里加载本仓库对应的 DevTailor 扩展（DOM-Review 仓库，扩展代码未改动）。
2. 打开任意页面，点「接管」，打开侧边栏。
3. 访问 `http://127.0.0.1:34781/health`（需扩展 Origin，页面直接访问只返回 {ok, protocolVersion}）。

## 4. 验收点

| # | 操作 | 期望 |
|---|---|---|
| 1 | 侧边栏发一句话 | Claude 收到 `<channel ... hub_channel=devtailor kind=review turn_id=...>`；Claude 用 `reply` 回复，侧边栏流式显示，final 后结束 |
| 2 | 标记 2 个元素并发送 | Claude 收到元素 selector/outerHTML；这些内容不出现在微信/主历史 |
| 3 | 让 Claude 调 `get_page_snapshot` / `click_page` | 在被接管的 tab 上执行并返回；未接管时返回 NO_ACTIVE_TAB |
| 4 | 点「停止」 | 侧边栏 done(cancelled)；Claude 收到 kind=cancel |
| 5 | 刷新页面 / 重启 Hub 后重开侧边栏 | 会话与消息从 `<E2E_DIR>/devtailor/sessions.db` 恢复 |
| 6 | 新建会话 | 空白会话，旧会话仍在列表 |
| 7 | 元素库：存元素、列出、删除 | 项目内隔离，Claude 的 `get_element_targets` 能读到 |
| 8 | 关掉 Claude 会话后在侧边栏发消息 | 侧边栏显示“没有在线 Claude”，不静默丢失 |
| 9 | 发送中看发送按钮状态 | done 后恢复可发送（注意：`done` 时 isProcessing 已是 false，与旧 Bridge 不同，确认扩展无异常） |
| 10 | 确认隔离 | `<E2E_DIR>/state/**/chat-history.jsonl` 里没有 devtailor 内容 |

## 5. 记录问题

把失败项、终端 A/B 日志（注意脱敏）和侧边栏现象记下来，按编号回报。
