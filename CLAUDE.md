# CLAUDE.md — Hub-Bot AI 编码代理工程规范

本文档定义了 AI 编码代理在 `hub-bot` 仓库中开发、重构与验证时必须严格遵守的架构契约、命令规范与安全红线。

---

## 1. Bun Workspaces 三包结构

仓库采用 Bun Workspaces 单体多包结构（`workspaces: ["packages/*"]`）：

| 包路径 | 包名 | 职责边界 |
| :--- | :--- | :--- |
| `packages/hub-server` | `@hub-bot/server` | HTTP/WS 控制面（默认 `127.0.0.1:9900`）、`BotStore` 持久化、`BotRuntimeManager` 生命周期与串行队列、Agent Adapters（ACP / Claude / Codex）、Per-Bot 四大渠道运行时（微信 / 钉钉 / 飞书 / DevTailor）、`/mcp/bots/:botId` Streamable HTTP MCP 端点 |
| `packages/hub-web` | `@hub-bot/web` | React 19 + TypeScript + Vite + Tailwind CSS v4 Web 控制台，经构建产物 `packages/hub-web/dist` 由 `hub-server` 静态托管 |
| `packages/hub-cli` | `@hub-bot/cli` | `hub-bot` 命令行运维工具（`status` / `doctor` / `bots` / `logs` / `lock` / `unlock` / `migrate` / `install` / `sync` / `uninstall`），保持零重型第三方依赖 |

---

## 2. 构建、类型检查与测试命令

### 仓库根目录聚合命令
```bash
# 全量类型检查（依次检查 hub-server -> hub-web -> hub-cli）
bun run typecheck

# 全量单元测试
bun test

# 构建前端静态产物（输出到 packages/hub-web/dist）
bun run build:web

# 启动本地服务端 / 前端开发服务器 / CLI
bun start
bun run dev:web
bun run cli --help
```

### 单包定向验证命令
```bash
# @hub-bot/server
cd packages/hub-server && bunx tsc --noEmit && bun test

# @hub-bot/web
cd packages/hub-web && bunx tsc -b && bun run build

# @hub-bot/cli
cd packages/hub-cli && bunx tsc --noEmit && bun test
```

---

## 3. 测试隔离红线（最高优先级，严禁违反）

1. **禁止读写任何真实运行目录**：
   - 测试在任何情况下**严禁读写**用户真实的 `~/.hub-bot`、`~/.forge-hub`、`~/Library/LaunchAgents`、`~/.config/systemd/user` 或 `~/bin`。
   - 根级 `test-setup.ts` 会在测试启动前将 `process.env.HUB_BOT_DIR` 与 `process.env.FORGE_HUB_DIR` 强制重定向至 `os.tmpdir()` 下的独立临时目录（`/tmp/hub-bot-test-*`）。
2. **子包 `bunfig.toml` 预加载约束**：
   - Bun 在子目录执行 `bun test` 时只会读取当前工作目录的 `bunfig.toml`，不会自动向上合并根目录配置。
   - 因此每个包含测试的子包（如 `packages/hub-server/bunfig.toml`、`packages/hub-cli/bunfig.toml`）**必须保留**：
     ```toml
     [test]
     preload = ["../../test-setup.ts"]
     ```
   - 新增任何子包时，必须同步创建指向 `../../test-setup.ts` 的 `bunfig.toml`。
3. **显式注入临时目录与副作用桩**：
   - 编写涉及 `BotStore`、`BotRuntimeManager`、`migrateLegacyHubDir`、`installHubService` 等模块的单元测试时，必须在 `beforeEach` 中使用 `fs.mkdtempSync(path.join(os.tmpdir(), ...))` 创建独立沙箱目录并通过参数显式传入，在 `afterEach` 中清理。
   - 测试 CLI 服务部署逻辑（`install` / `sync` / `uninstall`）时，必须设置 `manageOsService: false` 或注入 Mock `execCommand`，**绝不能在测试中执行真实的 `launchctl` / `systemctl` 或停启用户正在运行的后台端口（`9900` / `34781`）**。

---

## 4. Per-Bot 渠道与 Adapter 契约边界

### 4.1 仅维护四大标准渠道 (`BotChannelType`)
- 系统严格聚焦四种 Per-Bot 免公网渠道：`"wechat" | "dingtalk" | "feishu" | "devtailor"`。
- **禁止**引入旧版全局共享通道概念、短码远程审批队列、`lock-phrase` 暗号文件、`homeland` 或向 `~/.claude.json` 注入全局 `mcpServers.hub` 的遗留逻辑。
- 每个渠道实例的生命周期、登录态和白名单均归属于具体的 `botId`，存放在 `<HUB_BOT_DIR>/state/bots/<botId>/channels/<type>/` 下。

### 4.2 `BotAgentAdapter` 协议隔离
- 所有 Agent 框架交互必须实现 `packages/hub-server/src/bots/types.ts` 中的 `BotAgentAdapter` 接口：
  - 生命周期：`start(ctx)` / `stop()` / `health()`
  - 对话执行：`sendPrompt(input, onEvent)` -> 将底层异构输出统一归一化为 `NormalizedAgentEvent`（`delta`、`reasoning_delta`、`tool_start`、`tool_end`、`approval_request`、`done`、`error`）
  - 控制与热切换：`interrupt()`、`setModel?(modelId)`、`switchSession?({ cwd, resumeSessionId, model })`
- `BotRuntimeManager` 只依赖 `BotAgentAdapter` 抽象接口，不得散落特定 CLI 的命令行拼接或 stdout 解析逻辑。

### 4.3 Per-Bot FIFO 串行调度与多项目会话
- 同一 `botId` 来自任意入口（微信、钉钉、飞书、DevTailor、Web 控制台）的 Prompt 必须经过该 Bot 的串行队列排队执行，保证同一时刻最多只有 1 个活跃 Turn 修改工作区或写入会话。
- 不同 `botId` 之间完全并行、互不阻塞。
- 切换项目（`switchProject`）时，优先调用 `adapter.switchSession` 原地切换 `cwd` 与对应项目的 `sessionId`；若适配器不支持原地切换，则在串行队列保护下平滑重启适配器并加载目标项目会话。

### 4.4 动态 MCP 工具组 (`/mcp/bots/:botId`)
- Per-Bot MCP 工具注册统一收敛在 `packages/hub-server/src/mcp/tool-groups.ts`。
- 工具组是否暴露给某个 Bot 取决于**该 Bot 当前绑定的渠道状态**（如 `isChannelBoundForBot`），而非单条入站消息的来源渠道，从而保障跨渠道协同能力，同时避免未绑定渠道的工具膨胀 Prompt 上下文。

---

## 5. 统一 HTTP API 信封与结构化日志硬约束

完整契约详见 [`docs/api.md`](./docs/api.md)，新增或修改接口与日志时必须遵守：

1. **统一 `ApiEnvelope<T>` 与 `X-Request-Id`**：
   - 除 SSE 流（`/api/bots/:botId/chat/stream`）、WebSocket（`/ws`）、Streamable HTTP MCP（`/mcp/bots/:botId` JSON-RPC 2.0）与静态资源外，**所有 REST 接口**必须通过 `packages/hub-server/src/core/http.ts` 中的 `apiOk(requestId, data)` / `apiError(requestId, status, code, message, details)` 返回 `{ ok: true, data, requestId }` 或 `{ ok: false, error: { code, message, details? }, requestId }`，严禁私自返回 `{ success: true, ... }` 等非标结构。
   - 所有 HTTP 响应必须附带 `X-Request-Id` 响应头（优先采纳合法请求头 `X-Request-Id`，否则自动生成 `req_<ts36>_<hex>`）。
   - 业务异常统一抛出 `AppError` 并映射到标准 `ApiErrorCode`（详见 `docs/api.md`）。
2. **结构化日志 (`createLogger`) 与自动脱敏**：
   - 服务端日志统一使用 `packages/hub-server/src/core/logger.ts` 的 `createLogger({ module })`（支持 `.child({ botId, channel, requestId, turnId })` 上下文绑定），禁止散落裸 `console.log` 打印业务状态。
   - `<HUB_BOT_DIR>/hub.log` 严格保持 `0600` 权限与 **JSON Lines (`LogRecord`)** 格式（1 MB × 3 自动轮转），以便 `GET /api/logs` 与 `hub-bot logs`（在线优先 + 离线 `hub.log` 回退）按 `botId` / `level` / `module` / `requestId` 精准检索。
   - 任何写入日志或错误信封的文本与对象均须经过 `redactSensitiveText` / `sanitizeMetaValue` 脱敏，严禁绕过脱敏直接落盘原始请求头或凭证对象。

---

## 6. 安全红线

1. **权限与原子写入**：
   - 运行时根目录与状态子目录统一使用 `0o700`（`rwx------`）。
   - 所有敏感凭证文件（`api-token`、`hub-config.json`、`account.json`、`credentials.json`、`tokens.json`、`allowlist.json`）必须使用 `0o600`（`rw-------`），并通过同目录临时文件 + `fs.renameSync` 原子替换；写入前检查 `lstatSync`，拒绝穿透符号链接覆写外部文件。
2. **凭证不落公开视图与日志**：
   - `bots.json` 与 `GET /api/bots` 响应严禁包含任何明文 `token`、`clientSecret`、`appSecret` 或 `botToken`。
   - DevTailor 配对码为一次性 6 位短码（5 分钟过期，兑换即销毁），兑换生成的 `dtk_*` 设备令牌在服务端磁盘仅保存 SHA-256 哈希（`tokenHash`）。
3. **控制面鉴权与紧急锁定**：
   - 除 `GET /health` 与前端静态资源外，所有 `/api/*`、`/bots*`、`/ws` 请求均强制校验 `Authorization: Bearer <api-token>` 或有效的 HttpOnly Dashboard 会话 Cookie。
   - 当 Hub 处于锁定状态（`POST /api/lock`）时，必须阻断外部渠道消息转发与主动出站文件/消息工具（如 `wechat_send_file`、`wechat_send_voice`）。
4. **本地文件外发沙箱**：
   - 任何通过渠道外发本地文件的工具（如 `wechat_send_file`），必须先经 `fs.realpathSync` 解析真实路径，严格校验其位于 `<HUB_BOT_DIR>/sendable/`、`<HUB_BOT_DIR>/devtailor/images/` 或 `<botDir>/media/` 白名单目录内，防止任意本机文件读取泄露。
5. **子进程环境变量净化**：
   - 拉起 Agent 子进程（`agy` / `claude` / `codex`）时，必须通过 `sealChildEnv` 剥离宿主环境可能残留的父级会话变量（如 `ANTIGRAVITY_*`、`CLAUDECODE` 等），防止子进程误连宿主 IDE 会话。
