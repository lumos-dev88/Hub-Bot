# Hub-Bot

**Hub-Bot** 是面向本地与团队研发工作流的 **多 Bot AI Agent 隔离运行时与免公网全渠道编排中枢**。

每一个 Bot 都是完全隔离的独立自治单元：拥有专属的 Agent 框架会话（Antigravity ACP / Claude Code / Codex / 自定义 ACP）、支持热切换的多项目工作区、串行防冲突的执行队列、按渠道动态挂载的 Streamable HTTP MCP 工具组，以及各自独立的外部消息渠道连接（**微信 / 钉钉 / 飞书 / DevTailor 浏览器扩展**）。

---

## 核心特性

### 1. 多 Bot 隔离运行时 (Multi-Bot Isolated Runtime)
- **会话与状态完全隔离**：每个 Bot 独立维护系统身份、Agent 子进程适配器、FIFO 回合队列（防止并发修改同一工作区）、消息时间线与渠道凭证。
- **多框架原生适配**：统一抽象 `BotAgentAdapter` 契约，开箱支持：
  - **Antigravity (`antigravity`)**：通过标准 ACP v1 JSON-RPC over stdio 常驻连接（`agy acp`），支持会话内原地切换工作目录与模型。
  - **Claude Code (`claude-code`)**：基于 `claude -p --output-format stream-json` 结构化事件流与 `--resume` 跨回合会话续接。
  - **Codex (`codex`)**：基于 `codex exec --json` / `codex exec resume` JSONL 事件流与 `thread_id` 持久化续接。
  - **Custom ACP (`custom`)**：接入任意兼容 ACP 标准协议的自定义 Agent 可执行命令。

### 2. 多项目工作区热切换 (Multi-Project Hot-Switching)
- 单个 Bot 可绑定多个本地代码仓库（Projects），每个项目独立持久化各自的 Agent `sessionId` 与历史消息流（`messages.jsonl`）。
- 在 Web 控制台一键激活目标项目即可完成**工作区热切换**——无需重建 Bot，也无需重新扫码或重复绑定外部渠道。

### 3. 四大免公网 Per-Bot 专属渠道
所有渠道均采用**客户端主动长轮询 / 出站 WebSocket 长连接 / 局域网直连**架构，**零公网 IP、零反向代理、零内网穿透**即可在任何开发机或内网主机运行：

| 渠道 | 连接机制 | 核心能力 |
| :--- | :--- | :--- |
| **微信 (WeChat)** | iLink 扫码登录 + 客户端长轮询 | 私聊交互、图片/文件收发、可选语音转写与语音合成 (ASR/TTS)、自动白名单保护 |
| **钉钉 (DingTalk)** | 企业内部机器人 **Stream 模式** (出站 WebSocket) | 单聊与群聊 `@机器人` 实时收发，无需配置公网 Webhook 回调 |
| **飞书 (Feishu / Lark)** | 企业自建应用官方 SDK **长连接模式** | 支持飞书国内版与 Lark 国际版，订阅 `im.message.receive_v1` 实时双向通信 |
| **DevTailor 浏览器扩展** | 局域网一次性 6 位配对码 (`dt://<ip>:34781#<code>`) | 浏览器侧边栏协同、DOM 元素标注与截图上下文、解锁 19 项实时网页操作 MCP 工具 |

### 4. 动态 Streamable HTTP MCP 工具组 (`/mcp/bots/:botId`)
- Hub Server 内置进程内 **Streamable HTTP MCP (`2025-03-26`)** 端点，直接注入各 Bot 的 Agent 会话，无需额外启动 stdio 桥接子进程。
- **按绑定关系动态装配工具包**，杜绝无关工具污染上下文：
  - `hub-core`（常驻挂载）：`send_channel_reply`、`get_chat_history`、`restart_hub`
  - `devtailor`（配对至少 1 台 DevTailor 设备后自动挂载）：19 项浏览器页面快照、元素定位、点击输入、控制台日志与视觉截图工具
  - `wechat`（绑定微信账号后自动挂载）：`wechat_send_file`、`wechat_send_voice`
- **跨渠道协同**：同时绑定微信与 DevTailor 的 Bot，可在手机微信发指令驱动本机浏览器操作网页并截图，随后直接调用 `wechat_send_file` 将截图发回微信。

---

## 三包目录结构 (Bun Workspaces)

```text
hub-bot/
├── package.json                 # Workspace 根配置与统一编排脚本
├── bunfig.toml                  # 根级测试预加载隔离配置
├── test-setup.ts                # 全局测试沙箱隔离（强制重定向数据目录至 /tmp）
├── packages/
│   ├── hub-server/              # @hub-bot/server — 控制面、BotRuntimeManager、Adapters、四大渠道与 MCP 端点
│   ├── hub-web/                 # @hub-bot/web    — React 19 + Vite + Tailwind v4 多 Bot 实时管理控制台
│   └── hub-cli/                 # @hub-bot/cli    — `hub-bot` 运维诊断、平滑迁移与系统服务部署 CLI
└── docs/
    ├── api.md                   # 统一 HTTP API 信封、错误码、SSE/WS/MCP 协议与结构化日志规范
    ├── architecture.md          # 控制面架构、串行队列、Adapter 契约、动态 MCP 与磁盘布局详解
    └── channels.md              # 微信 / 钉钉 / 飞书 / DevTailor 四大渠道完整接入指南
```

---

## 快速启动

### 环境要求
- **Bun** `>= 1.1.0`
- 至少安装一种目标 Agent CLI（`agy`、`claude` 或 `codex`）
- 可选：`ffmpeg`（仅微信语音消息转写与合成需要）

### 1. 安装依赖与构建前端控制台

```bash
bun install
bun run build:web
```

### 2. 启动 Hub-Bot 服务

```bash
# 前台开发启动（默认监听 http://127.0.0.1:9900）
bun start
```

浏览器打开 **`http://127.0.0.1:9900`**（使用 `<HUB_BOT_DIR>/api-token` 登录控制台），即可创建 Bot、添加本地项目目录并绑定微信 / 钉钉 / 飞书 / DevTailor 渠道。

### 3. 注册为后台常驻服务（可选）

```bash
# 一键将三包部署至 ~/.hub-bot/package，注册 macOS LaunchAgent / Linux systemd 用户服务并创建 ~/bin/hub-bot
bun run cli install
```

> **旧版 `~/.forge-hub` 用户无缝升级**：
> 若磁盘上尚不存在 `~/.hub-bot` 而存在旧版 `~/.forge-hub`，Hub-Bot 会自动进入**兼容回退模式**直接读取既有凭证（微信免重新扫码）。确认运行稳定后，随时执行 `hub-bot migrate` 即可将有效资产非破坏性地复制至 `~/.hub-bot`（原目录完整保留）。

---

## CLI 命令速查 (`hub-bot`)

安装软链后可直接使用 `hub-bot <command>`，也可在仓库根目录通过 `bun run cli <command>` 调用：

| 命令 | 说明 |
| :--- | :--- |
| `hub-bot status` | 探测 `/health` 与 `/api/bots`，展示 Hub 在线状态、锁定状态、数据目录（含兼容回退提示）及各 Bot 状态 |
| `hub-bot doctor` | 完整体检：检查 Bun 环境、`0700`/`0600` 目录与凭证权限、守护进程单元、Hub 连通性及全部 Bot 渠道健康度 |
| `hub-bot bots` | 以对齐表格打印所有已配置 Bot（ID、名称、框架、当前活跃项目目录、运行态、已上线渠道） |
| `hub-bot logs [--bot <id>] [--level <lvl>] [--module <mod>] [--limit <N>] [--json]` | 查询结构化日志：优先请求在线 `GET /api/logs`，Hub 离线时自动回退过滤本地 `<HUB_BOT_DIR>/hub.log` JSONL；`--json` 输出原始 JSON Lines 便于 `jq` 处理 |
| `hub-bot lock` | 调用 `POST /api/lock` 紧急锁定 Hub（立即拦截出站消息发送与外部渠道转发） |
| `hub-bot unlock` | 调用 `POST /api/unlock` 解除 Hub 锁定状态 |
| `hub-bot migrate [--dry-run]` | 非破坏性地将 `~/.forge-hub` 有效资产（`api-token`、`hub-config.json`、`state/bots/`、`devtailor/`、`sendable/`）复制至 `~/.hub-bot` |
| `hub-bot install [--no-service]` | 部署运行时至 `~/.hub-bot/package`，生成 `com.hub-bot.plist` (macOS) 或 `hub-bot.service` (Linux) 并创建 `~/bin/hub-bot` |
| `hub-bot sync [--no-service]` | 增量同步最新 `hub-server` / `hub-web/dist` / `hub-cli` 至运行时目录并重启后台服务 |
| `hub-bot uninstall` | 停止并移除系统守护服务与 `package/` 运行时代码（完整保留 `state/`、`api-token` 等用户资产） |

### 常用环境变量

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `HUB_BOT_DIR` | `~/.hub-bot` | 数据与状态根目录（未设置且 `~/.hub-bot` 不存在时自动兼容回退至 `~/.forge-hub`） |
| `HUB_BOT_HOST` | `127.0.0.1` | Hub HTTP / WebSocket 控制面监听地址 |
| `HUB_BOT_PORT` | `9900` | Hub HTTP / WebSocket 控制面监听端口 |
| `HUB_BOT_URL` | `http://127.0.0.1:9900` | CLI 访问 Hub 控制面的基础 URL |
| `HUB_BOT_API_TOKEN` | 读取 `<HUB_BOT_DIR>/api-token` | 控制面 Bearer 鉴权 Token 覆盖 |
| `HUB_BOT_LOG_LEVEL` | `info` | 全局最低结构化日志级别（`debug` / `info` / `warn` / `error`） |
| `HUB_BOT_LOG_FORMAT` | `pretty` | 服务端 `stderr` 输出格式（设 `json` 输出原始 JSON Lines；`hub.log` 恒为 JSONL） |
| `DEVTAILOR_PORT` | `34781` | DevTailor 浏览器扩展局域网网关端口 |

---

## 进阶文档

- [HTTP API 与结构化日志规范 (`docs/api.md`)](./docs/api.md) — 统一 `ApiEnvelope<T>` 契约、`X-Request-Id`、`ApiErrorCode` 映射表、全部 REST / SSE / WebSocket / MCP 端点及 `LogRecord` JSONL 规范。
- [系统架构详解 (`docs/architecture.md`)](./docs/architecture.md) — 控制面协议、`BotRuntimeManager` 串行队列、三种 `BotAgentAdapter`、`/mcp/bots/:botId` 动态工具组挂载与磁盘布局。
- [四大渠道接入指南 (`docs/channels.md`)](./docs/channels.md) — 微信扫码、钉钉 Stream 机器人创建、飞书长连接企业自建应用配置、DevTailor 局域网配对全流程。
