# Hub-Bot 系统架构详解

本文档详细阐述 **Hub-Bot** 的控制面设计、`BotRuntimeManager` 串行调度模型、三种 `BotAgentAdapter` 协议适配机制、`/mcp/bots/:botId` 动态 Streamable HTTP MCP 挂载原理以及磁盘持久化布局。

---

## 1. 全局架构拓扑

```mermaid
flowchart TB
  subgraph Clients["交互入口与外部渠道（免公网 IP）"]
    WebUI["Web 控制台 (@hub-bot/web)<br/>HTTP REST + WebSocket /ws?bot=:id"]
    CLI["运维 CLI (@hub-bot/cli)<br/>hub-bot status / doctor / bots / logs / lock"]
    WX["微信 iLink<br/>Per-Bot 扫码长轮询"]
    DT_IM["钉钉机器人<br/>Per-Bot Stream WebSocket"]
    FS_IM["飞书自建应用<br/>Per-Bot SDK 长连接"]
    Chrome["DevTailor Chrome 扩展<br/>LAN HTTP/WS (:34781)"]
  end

  subgraph HubServer["@hub-bot/server 控制面与编排内核 (127.0.0.1:9900)"]
    Auth["鉴权与安全网关<br/>Bearer api-token / HttpOnly Session / Lock Guard"]
    Manager["BotRuntimeManager<br/>生命周期托管 · 多项目热切换 · Per-Bot FIFO 串行队列"]
    Store["BotStore<br/>原子 JSON 持久化 · 0700/0600 权限 · SHA-256 Token 校验"]
    MCP["Streamable HTTP MCP 端点<br/>POST /mcp/bots/:botId (按绑定渠道动态挂载工具组)"]
  end

  subgraph Adapters["Per-Bot 隔离 Agent 适配器 (BotAgentAdapter)"]
    ACP["AcpAdapter<br/>Antigravity (agy acp) / Custom ACP<br/>常驻 JSON-RPC 2.0 over stdio"]
    Claude["ClaudeAdapter<br/>Claude Code CLI<br/>stream-json + --resume"]
    Codex["CodexAdapter<br/>Codex CLI<br/>exec --json + thread_id resume"]
  end

  WebUI --> Auth
  CLI --> Auth
  Auth --> Manager
  WX <--> Manager
  DT_IM <--> Manager
  FS_IM <--> Manager
  Chrome <--> Manager

  Manager <--> Store
  Manager --> ACP
  Manager --> Claude
  Manager --> Codex

  ACP -- "HTTP MCP 工具调用" --> MCP
  Claude -- "HTTP MCP 工具调用" --> MCP
  Codex -- "HTTP MCP 工具调用" --> MCP
  MCP --> Manager
```

---

## 2. Hub-Bot 控制面与实时事件协议

### 2.1 HTTP 控制面与鉴权模型
`hub-server` 默认仅绑定本机回环地址 `127.0.0.1:9900`（可通过 `HUB_BOT_HOST` / `HUB_BOT_PORT` 配置）。所有 REST 接口统一遵循 [`docs/api.md`](./api.md) 定义的 `ApiEnvelope<T>`（`{ ok: true, data, requestId }` / `{ ok: false, error: { code, message, details? }, requestId }`）与 `X-Request-Id` 链路追踪规范，核心路由分为四层：

1. **探活端点（公开只读）**：
   - `GET /health`：返回 `data: { name: "hub-bot", version, uptime, locked }`，不暴露任何 Bot 列表、项目路径或渠道凭证。
2. **全局状态、日志与锁控制端点（需鉴权）**：
   - `GET /api/status`：返回 Hub 进程指标、锁状态及全部 Bot 运行时视图。
   - `GET /api/logs`（及 `GET /api/bots/:botId/logs`）：按 `botId`、`level`、`module`、`requestId`、`limit` 检索内存环形缓冲区与 `hub.log` JSONL 结构化日志。
   - `POST /api/lock` / `POST /api/unlock`：全局紧急断路器。锁定后立即阻断所有外部入站消息路由与主动出站外发工具。
   - `POST /api/dashboard-auth` / `POST /api/dashboard-logout`：校验 `api-token` 并签发 `hub_bot_dashboard` HttpOnly 会话 Cookie。
3. **Multi-Bot 资源管理端点（需鉴权）**：
   - `GET /api/bots`、`POST /api/bots`、`GET /api/bots/:botId`、`PATCH /api/bots/:botId`、`DELETE /api/bots/:botId`
   - `POST /api/bots/:botId/start`、`POST /api/bots/:botId/stop`、`POST /api/bots/:botId/interrupt`
   - `GET /api/bots/:botId/projects`、`POST /api/bots/:botId/projects`、`PATCH /api/bots/:botId/projects/:projectId`、`DELETE /api/bots/:botId/projects/:projectId`、`POST /api/bots/:botId/projects/:projectId/activate`
   - `GET /api/bots/:botId/messages?projectId=...&limit=200`
   - `POST /api/bots/:botId/channels/:type/...`（微信扫码会话、钉钉/飞书凭证绑定、DevTailor 6 位配对码签发与设备吊销）
4. **Streamable HTTP MCP 端点**：
   - `POST /mcp/bots/:botId`（携带 `Authorization: Bearer <api-token>`）：供 Bot 关联的 Agent 进程直接调用进程内 MCP 工具。

### 2.2 Per-Bot WebSocket 实时流 (`/ws?bot=<botId>`)
Web 控制台通过 `/ws?bot=<botId>` 订阅指定 Bot 的全双工实时事件流（`BotStreamEvent`）：

- **断线重连快照恢复**：连接建立瞬间，服务端立即下发 `{ type: "connected", botId, activeTurn }`。若该 Bot 正在执行来自微信、钉钉或飞书的长耗时回合，新打开的网页能无缝恢复已输出的流式正文（`text`）、思考链（`reasoning`）以及正在运行的工具状态（`tools`）。
- **回合全生命周期广播**：
  `turn_start` → `reasoning_delta` / `delta` / `tool_start` / `tool_update` / `tool_end` → `turn_end`（落盘完整 `BotMessageRecord`）。
- **项目切换广播**：`project_switched` 实时同步所有打开的控制台标签页。

---

## 3. `BotRuntimeManager` 与串行队列机制

`BotRuntimeManager` 是整个服务的核心调度器，为每个 `botId` 维护一个独立的运行时槽位（`BotSlot`）：

### 3.1 Per-Bot FIFO 串行队列 (`slot.queue`)
- **问题背景**：同一个 Bot 可能同时收到来自手机微信的追问、DevTailor 浏览器侧边栏的元素审查请求以及 Web 控制台的测试消息。如果并发投递给底层 Agent，会导致同一个 Git 工作区产生并发写冲突，或破坏单会话协议状态机（如 ACP JSON-RPC / Claude `--resume`）。
- **设计实现**：每个 `BotSlot` 持有一条 Promise 链 `slot.queue`。所有入站 `dispatchPrompt` 以及多项目切换操作都会挂载到该 Bot 自己的 `slot.queue` 尾部按 FIFO 顺序串行执行：
  - **单 Bot 内严格串行**：前一个 Turn 完整结束（含落盘与回执发送）后，下一个 Turn 才开始执行。
  - **多 Bot 间完全并行**：`bot-frontend` 与 `bot-backend` 各自拥有独立的 `BotSlot` 与子进程，互不等待。

### 3.2 多项目工作区热切换 (`switchProject`)
每个 Bot 支持维护多个 `BotProjectRecord`（`{ id, name, workingDir, sessionId }`）：
1. 当用户激活目标项目 `proj-B` 时，`BotStore` 更新 `activeProjectId` 并读取 `proj-B` 上次保存的 `sessionId`。
2. 若当前适配器实现了 `switchSession({ cwd, resumeSessionId, model })`，则在保持连接或轻量切换上下文的前提下直接切入新目录与新会话。
3. 若适配器需要重启进程才能更换工作目录，则在 `slot.queue` 保护下安全停止旧会话并在新 `workingDir` 拉起适配器。
4. 每次 Turn 完成返回新的 `sessionId` 时，自动写回当前活跃项目的记录中，实现多项目无缝往返。

### 3.3 自举重启与断点续跑 (`hub-restart.ts`)
当 Agent 在开发 Hub-Bot 自身代码并调用 `restart_hub` MCP 工具时：
1. 若当前存在活跃回合，自动延迟 3 秒以便当前回合先向用户返回确认响应，同时将续跑钩子持久化到磁盘。
2. 新进程启动并完成 `startEnabledBots()` 后，`runPendingPostRestartHook()` 自动消费续跑任务，向来源渠道汇报重启成功并继续后续验证。

---

## 4. 三种 `BotAgentAdapter` 实现机制

所有适配器统一实现 `BotAgentAdapter` 接口，屏蔽底层协议差异，并在派生子进程前统一调用：
- **登录态 Shell `PATH` 探测 (`probeLoginShellPath`)**：解决 macOS `launchd` / Linux `systemd` 守护进程默认 `PATH` 极简、找不到 `~/.bun/bin`、`nvm`、`mise`、`~/.local/bin` 下 CLI 的痛点。
- **宿主环境变量隔离 (`sealChildEnv`)**：剔除 `ANTIGRAVITY_*`、`CLAUDECODE`、`CLAUDE_CODE_SSE_PORT` 等父级会话变量，防止子 Agent 串入宿主会话。

| 适配器 | 对应 `framework` | 进程模型与通信协议 | 会话续接与项目切换机制 | MCP 注入方式 |
| :--- | :--- | :--- | :--- | :--- |
| **`AcpAdapter`** | `antigravity` / `custom` | **常驻子进程**（如 `agy acp`），通过换行分隔的 **ACP v1 JSON-RPC 2.0 over stdio** 双向通信 | `session/new` 或 `session/load` 加载 `resumeSessionId`；支持进程不重启原地 `switchSession` 与 `session/set_model` | 在 ACP `session/new` / `session/load` 请求参数 `mcpServers` 中原生传入 HTTP MCP 描述符 |
| **`ClaudeAdapter`** | `claude-code` | **按回合短进程**，执行 `claude -p --output-format stream-json --verbose`，实时解析流式文本块与工具调用 | 首轮从 `result` 事件提取 `session_id` 落盘；后续回合自动附加 `--resume <session_id>` | 动态传入指向 `/mcp/bots/:botId` 的 HTTP MCP 配置 |
| **`CodexAdapter`** | `codex` | **按回合短进程**，执行 `codex exec --json --skip-git-repo-check` | 首轮从 `thread.started` 事件捕获 `thread_id`；后续回合执行 `codex exec resume <thread_id> --json` | 通过 Codex MCP 配置接入 `/mcp/bots/:botId` |

---

## 5. `/mcp/bots/:botId` 动态工具挂载机制

传统 MCP 方案往往需要为每个会话额外派生一层 `bun mcp-bridge.ts` stdio 代理子进程，并把所有工具一次性塞进全局配置（如 `~/.claude.json`），既浪费内存又严重污染无关会话的上下文窗口。

Hub-Bot 采用 **进程内 Streamable HTTP MCP (`POST /mcp/bots/:botId`, 协议版本 `2025-03-26`) + 按 Bot 绑定关系动态装配工具组 (`BotToolGroup`)** 的设计：

```mermaid
flowchart LR
  Req["Agent 调用 tools/list 或 tools/call<br/>POST /mcp/bots/:botId"] --> Lookup["查询 BotStore 中<br/>:botId 的已绑定渠道"]
  Lookup --> Core["始终启用: hub-core<br/>• send_channel_reply<br/>• get_chat_history<br/>• restart_hub"]
  Lookup -- "已配对 >=1 台 DevTailor" --> DT["动态启用: devtailor<br/>• 19 项浏览器 DOM/截图/控制台工具"]
  Lookup -- "已绑定微信账号" --> WX["动态启用: wechat<br/>• wechat_send_file<br/>• wechat_send_voice"]
  Lookup -- "已绑定钉钉 / 飞书" --> Enterprise["预留渠道工具包:<br/>dingtalk / feishu"]
```

1. **零额外子进程**：Agent 直接通过本地回环 HTTP POST 访问 `http://127.0.0.1:9900/mcp/bots/<botId>`，请求直达内存中的 `BotRuntimeManager`。
2. **严格的上下文瘦身**：未配对 DevTailor 浏览器扩展的纯后端运维 Bot，在 `tools/list` 时**完全不会看到** 19 个浏览器 DOM 工具，节省数千 Token 的工具 Schema 开销。
3. **即绑即生效 & 跨渠道联动**：工具挂载绑定在 `botId` 维度而非单次消息入口。一旦某个 Bot 同时绑定了微信和 DevTailor，用户在外出时通过手机微信发一句“帮我看一下当前打开页面控制台报了什么错并截张图发我”，Agent 即可在同一回合内调用 `devtailor` 组的 `get_console_logs` + `take_visible_screenshot`，再调用 `wechat` 组的 `wechat_send_file` 将截图投递回用户微信。

---

## 6. 磁盘存储布局与权限规范

默认根目录由 `resolveHubDir()` 决定：
1. 优先读取环境变量 `HUB_BOT_DIR`；
2. 未设置时默认使用 `~/.hub-bot`；
3. **平滑兼容回退**：若 `~/.hub-bot` 尚未创建且磁盘上已存在旧版 `~/.forge-hub`（或设置了 `FORGE_HUB_DIR`），自动回退读取旧目录；用户可随时通过 `hub-bot migrate` 非破坏性地将有效资产迁移至 `~/.hub-bot`。

```text
~/.hub-bot/                                      # [0700] Hub-Bot 数据根目录
├── api-token                                    # [0600] 控制面 Bearer 鉴权密钥（原子写入，拒绝符号链接）
├── hub-config.json                              # [0600] 全局服务配置（host / port 等，支持热加载）
├── lock.json                                    # [0600] 全局紧急锁定状态持久化
├── hub.pid                                      # 当前守护进程 PID
├── hub.log (.1~.3) / hub-stderr.log             # [0600] 结构化 JSONL 日志（1MB×3 自动轮转）与标准错误流
├── package/                                     # [0700] `hub-bot install/sync` 部署的三包运行时快照
│   ├── package.json
│   └── packages/
│       ├── hub-server/
│       ├── hub-web/dist/
│       └── hub-cli/
├── sendable/                                    # [0700] 允许外发至外部渠道的本地文件白名单目录
├── devtailor/
│   └── images/                                  # [0700] DevTailor 浏览器标注与可见区域截图存储目录
└── state/
    └── bots/                                    # [0700] 多 Bot 核心持久化根目录（亦兼容 <HUB_DIR>/bots/）
        ├── bots.json                            # [0600] 所有 Bot 元数据定义（绝不含任何渠道密钥）
        └── <botId>/                             # [0700] 单个 Bot 的隔离状态空间
            ├── projects.json                    # [0600] 多项目工作区列表、活跃项目 ID 及各项目 sessionId
            ├── session.json                     # [0600] 默认项目兼容会话句柄
            ├── messages.jsonl                   # [0600] 默认项目对话与工具调用时间线
            ├── projects/
            │   └── <projectId>/
            │       └── messages.jsonl           # [0600] 非默认项目的独立对话时间线
            ├── media/                           # [0700] 该 Bot 专属的入站/出站媒体与语音合成缓存目录
            └── channels/                        # [0700] 该 Bot 专属的四大渠道隔离凭证
                ├── wechat/
                │   ├── account.json             # [0600] 微信扫码登录凭证（token / baseUrl / userId）
                │   ├── allowlist.json           # [0600] 该 Bot 的微信发送者白名单
                │   └── sync-buf.json            # [0600] iLink 消息长轮询增量游标
                ├── dingtalk/
                │   └── credentials.json         # [0600] 钉钉 Stream 凭证（clientId / clientSecret / robotCode）
                ├── feishu/
                │   └── credentials.json         # [0600] 飞书长连接凭证（appId / appSecret / domain）
                └── devtailor/
                    └── tokens.json              # [0600] 已配对浏览器设备的 SHA-256 tokenHash 列表
```
