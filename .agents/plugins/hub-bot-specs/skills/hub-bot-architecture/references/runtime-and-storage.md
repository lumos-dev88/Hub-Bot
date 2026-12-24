# Hub-Bot 运行时拓扑、Adapter 参数、自举重启与磁盘存储参考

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
    ACP["AcpAdapter (agy acp / Custom ACP)<br/>常驻 JSON-RPC 2.0 over stdio"]
    Claude["ClaudeAdapter (claude -p)<br/>stream-json + 0600 --mcp-config"]
    Codex["CodexAdapter (codex exec --json)<br/>thread_id resume + -c mcp_servers.*"]
  end

  WebUI --> Auth --> Manager
  CLI --> Auth
  WX <--> Manager
  DT_IM <--> Manager
  FS_IM <--> Manager
  Chrome <--> Manager
  Manager <--> Store
  Manager --> ACP & Claude & Codex
  ACP & Claude & Codex -- "HTTP MCP 工具调用" --> MCP --> Manager
```

## 2. 三种 `BotAgentAdapter` 实现对照

| 适配器 | `framework` | 探活与进程模型 | 连续会话与多目录作用域挂载 | Per-Bot MCP 挂载实现 |
| :--- | :--- | :--- | :--- | :--- |
| **`AcpAdapter`** | `antigravity` / `custom` | `verifyExecutable` + 常驻子进程（ACP v1 JSON-RPC 2.0 over stdio） | 单一持久 `sessionId`（切目录不调 `session/new`），每轮动态注入 `<workspace_scope>` 边界契约 | 在 `session/new` / `session/resume` 参数 `mcpServers` 中原生传入 HTTP MCP 描述符 |
| **`ClaudeAdapter`** | `claude-code` | `verifyExecutable` + 按回合短进程 `claude -p --mcp-config <tmp> --add-dir <dirs...> --output-format stream-json --verbose` | 固定 `baseCwd` 续接同一 `--resume <session_id>`，额外已勾选目录通过前置 `--add-dir` 动态挂载 | `os.tmpdir()` 下创建 `0700` 目录与 `0600` `mcp-config.json`（与 `--add-dir` 一并置于 `--output-format` 之前防吞 prompt），`finally` 无条件删除 |
| **`CodexAdapter`** | `codex` | `verifyExecutable` + 按回合短进程 `codex exec [--add-dir <dir> \| -s read-only] [resume <id> --all] --json` | 续接同一 `thread_id`（`resume <id> --all`），前置 `--add-dir` 挂载多目录，零目录/只读咨询时传 `-s read-only` | 传入 `-c mcp_servers.<safeName>.url=...` 与 `-c mcp_servers.<safeName>.bearer_token_env_var="HUB_BOT_MCP_TOKEN_<i>"`，Token 仅走子进程 `env` |

## 3. 动态 MCP 工具组矩阵 (`packages/hub-server/src/mcp/tool-groups.ts`)

| 工具组 ID | 挂载条件 | 暴露工具清单 |
| :--- | :--- | :--- |
| `hub-core` | 始终挂载 | `send_channel_reply`、`get_chat_history`、`restart_hub` |
| `hub-swarm` | 始终挂载（按 `tier` 动态赋权） | 全员：`send_message`、`check_mailbox`、`get_org_chart`、`list_team_tasks`、`update_task_status`；L1/L2 额外解锁：`create_team_task`；仅 L1 `leader` 解锁：`recruit_agent`、`assign_team_role` |
| `hub-collab` | 始终挂载 | `list_peer_bots`、`collaborate_with_bot`、`blackboard_read`、`blackboard_write` |
| `devtailor` | 该 Bot 已配对 `>= 1` 台 DevTailor 设备 | 19 项实时浏览器页面快照、元素定位、点击输入、Console 日志与截图工具 |
| `wechat` | 该 Bot 已扫码绑定微信账号 | `wechat_send_file`、`wechat_send_voice` |
| `dingtalk` / `feishu` | 已绑定对应企业凭证 | 对应渠道文件外发工具扩展位 |

## 4. 自举安全重启与看门狗 (`hub-restart.ts`)

1. 校验 `confirm: true`、非空 `reason` 与冷却锁（30s）；若 `sync: true`，先通过 `bun build` 预检新源码语法与打包完整性，预检失败零停机拒绝。
2. 写入一次性 `.pending-post-restart.json` 续跑钩子并派生独立 detached watchdog 子进程。
3. Watchdog 备份运行时代码至 `.restart-backup/` → 优雅停止旧 PID → 同步新代码并拉起新 Hub → 轮询 `GET /health`；若探活超时，自动回滚 `.restart-backup/` 并恢复旧版，最后写入 `last-restart.json`。
4. 新 Hub 启动后通过 `runPendingPostRestartHook()` 静默消费续跑钩子（`internal: true`，不污染用户侧气泡）向原渠道汇报结果。

## 5. `~/.hub-bot` 磁盘存储目录树与权限标准

```text
~/.hub-bot/                                      # [0700] 数据根目录（兼容回退 ~/.forge-hub）
├── api-token                                    # [0600] 控制面 Bearer 鉴权密钥（拒绝符号链接）
├── hub-config.json                              # [0600] 全局服务配置
├── lock.json                                    # [0600] 全局紧急锁定状态（损坏时 fail-closed 默认锁定）
├── hub.pid                                      # 当前守护进程 PID
├── hub.log (.1~.3) / hub-stderr.log             # [0600] JSONL 结构化日志（1MB×3 轮转）与错误流
├── package/                                     # [0700] `hub-bot install/sync` 部署的三包运行时快照
├── sendable/                                    # [0700] 允许外发至外部渠道的本地文件白名单目录
├── devtailor/images/                            # [0700] DevTailor 浏览器标注与截图存储目录
├── state/swarm/tasks.json                       # [0600] 三层蜂群共享任务看板
├── state/blackboard/entries.json                # [0600] 单沙箱跨 Bot 共享黑板契约与产物索引
└── state/bots/                                  # [0700] 多 Bot 状态根目录（兼容 <HUB_DIR>/bots/）
    ├── bots.json                                # [0600] Bot 元数据与三层组织树（tier / roleTitle / reportsTo）
    └── <botId>/                                 # [0700] 单 Bot 隔离目录
        ├── projects.json                        # [0600] 引导文件夹书签池与多选 selectedProjectIds[]（为空即全局访问）
        ├── session.json                         # [0600] 单 Bot 唯一连续会话句柄 { sessionId, baseCwd }
        ├── messages.jsonl                       # [0600] 单 Bot 统一连续消息时间线（旧分项目消息自动归并）
        ├── mailbox.jsonl                        # [0600] 单 Bot 持久化异步收件箱（unread/read + hopCount）
        ├── media/                               # [0700] 该 Bot 入站/出站媒体缓存目录
        └── channels/                            # [0700] 四大渠道隔离凭证
            ├── wechat/{account,allowlist,sync-buf}.json      # [0600]
            ├── dingtalk/{credentials,allowlist}.json         # [0600]
            ├── feishu/{credentials,allowlist}.json           # [0600]
            └── devtailor/tokens.json                         # [0600] 仅存 SHA-256 tokenHash
```
