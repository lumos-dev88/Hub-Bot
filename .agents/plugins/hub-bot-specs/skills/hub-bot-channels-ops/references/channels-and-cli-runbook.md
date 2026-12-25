# Hub-Bot 四大渠道接入步骤与 CLI 运维手册

## 1. 微信 (WeChat — iLink 扫码免公网接入)

1. 打开 Hub-Bot Web 控制台（默认 `http://127.0.0.1:9900`）→ 选中目标 Bot → **Per-Bot 专属渠道 → 微信 → 绑定**。
2. 点击生成二维码，使用手机微信扫码并确认。
3. 确认后凭证以 `0600` 写入 `channels/wechat/account.json`，扫码用户自动加入 `allowlist.json` 并启动独立长轮询协程。
4. **外发文件白名单**：`wechat_send_file` 仅允许发送位于 `<HUB_BOT_DIR>/sendable/`、`<HUB_BOT_DIR>/devtailor/images/` 或 `<HUB_BOT_DIR>/state/bots/<botId>/media/` 内的本地文件；语音消息（`wechat_send_voice`）需宿主机安装 `ffmpeg`。

## 2. 钉钉 (DingTalk — 企业内部机器人 Stream 模式)

1. 登录 [钉钉开放平台](https://open-dev.dingtalk.com/) → **应用开发 → 企业内部开发 → 创建钉钉应用**。
2. 在 **添加应用能力** 中添加 **机器人**，将 **消息接收模式** 设为 **Stream 模式**（切勿选 HTTP Webhook）。
3. 在 **凭证与基础信息** 复制 `Client ID` 与 `Client Secret`（可选记录 `Robot Code`），并在 **版本管理与发布** 中发布上线。
4. 在 Hub-Bot Web 控制台对应 Bot 的 **钉钉 → 绑定** 中填入 `Client ID`、`Client Secret` 与可选白名单保存，状态变为 **在线** 后即可单聊或群内 `@机器人` 对话。

## 3. 飞书 (Feishu / Lark — 官方 SDK 长连接模式)

> **关键顺序**：飞书后台保存“使用长连接接收事件”时会即时探测应用是否已有活跃连接。必须**先在 Hub-Bot 填入 App ID / App Secret 启动连接，再回飞书后台保存长连接订阅**。

1. 登录 [飞书开放平台](https://open.feishu.cn/app)（或 [Lark Developer](https://open.larksuite.com/app)）创建企业自建应用并添加 **机器人** 能力。
2. 复制 `App ID` 与 `App Secret`，先在 Hub-Bot 控制台目标 Bot 的 **飞书 → 绑定** 中填入并启动长连接。
3. 回飞书后台 **权限管理** 开通：`im:message`、`im:message.p2p_msg:readonly`、`im:message.group_at_msg:readonly`、`im:message:send_as_bot`（可选 `im:resource`）。
4. 在 **事件与回调 → 事件配置** 选择 **使用长连接接收事件** 并添加 **`接收消息` (`im.message.receive_v1`)**，随后创建版本并发布。

## 4. DevTailor 浏览器扩展（局域网一次性配对码）

1. Hub-Bot 默认在 `:34781`（`DEVTAILOR_PORT`）启动 DevTailor 局域网网关。
2. 在控制台目标 Bot 点击 **DevTailor → 绑定 → 生成局域网对接码**，获取 5 分钟有效、单次兑换即销毁的连接串 `dt://<host>:34781#<6位数字>`。
3. 在 Chrome DevTailor 扩展侧边栏粘贴连接串完成配对：扩展换取独立高熵 `dtk_*` 令牌（服务端 `tokens.json` 仅存 SHA-256 哈希），该 Bot 的 `/mcp/bots/:botId` 即刻自动解锁 19 项浏览器实时交互工具。
4. 同一 Bot 支持配对多台设备，并可在控制台按设备独立吊销（吊销最后一台设备后自动卸载 `devtailor` 工具组）。

## 5. `hub-bot` CLI 命令与故障排查速查

| 命令 | 用途 |
| :--- | :--- |
| `hub-bot status` | 查看 Hub 在线/锁定状态、数据目录（含 `~/.forge-hub` 兼容回退提示）、各 Bot 运行态及各项目待处理/待办/定时汇总 |
| `hub-bot doctor` | 全量体检：Bun 环境、`0700`/`0600` 权限、系统守护服务、连通性及渠道健康度 |
| `hub-bot bots` | 表格打印全部 Bot（ID、名称、框架、运行态、已绑定渠道、当前项目目录） |
| `hub-bot actions [--workspace] [--category] [--status] [--json]` | 调用 `GET /api/actions` 查看 L0「待我处理」Action Queue 分类计数与条目 |
| `hub-bot todos [--view my-day\|quadrant\|all] [--scope] [--workspace] [--json]` | 调用 `GET /api/todos` 查看「我的一天」/ 自动四象限 / 全量本地轻清单 |
| `hub-bot reminders [--workspace] [--scope] [--status] [--json]` | 调用 `GET /api/timers` 查看持久化定时提醒与定时唤醒任务列表 |
| `hub-bot quiet-hours [--enable\|--disable] [--start 0..23] [--end 0..23] [--json]` | 查看或合并更新夜间免打扰（Quiet Hours）配置（`GET/PUT /api/settings/quiet-hours`） |
| `hub-bot scout [--probe] [--json]` | 调用 `GET /api/settings/scout` 查看内置并发代码快筛引擎（`hub-scout`）网关、槽位、热租约与批次状态 |
| `hub-bot announcements [--workspace <id>] [--json]` | 调用 `GET /api/workspaces/:workspaceId/announcements` 查看项目全局公告邮箱与新人常驻欢迎信 |
| `hub-bot tables [--workspace <id>] [--table <tableId>] [--group-by <col>] [--json]` | 调用 `GET /api/workspaces/:workspaceId/tables(/:tableId/rows)` 查看项目内置多维表格列表或分组行视图 |
| `hub-bot logs [--bot] [--level] [--module] [--limit] [--json]` | 在线调用 `GET /api/logs` 或离线回退过滤本地 `hub.log` JSONL |
| `hub-bot lock` / `hub-bot unlock` | 开启或解除全局紧急锁定 |
| `hub-bot migrate [--dry-run]` | 非破坏性将 `~/.forge-hub` 有效资产复制至 `~/.hub-bot` |
| `hub-bot install` / `sync` / `uninstall` | 部署/增量同步/卸载 `~/.hub-bot/package` 与系统守护进程（保留 `state/` 数据） |

常见排障：
1. **Bot 显示 `✗ error` / `启动异常`**：适配器 `verifyExecutable` 未在通用 PATH 中找到对应 CLI（如 `agy`、`claude`、`codex`），运行 `hub-bot logs --level error` 查看具体缺失命令。
2. **渠道无响应**：先运行 `hub-bot status` 检查是否处于 `🔒 已锁定`（执行 `hub-bot unlock` 解除），再用 `hub-bot logs --bot <botId> --level warn` 查看对应渠道重连或白名单拦截记录。
