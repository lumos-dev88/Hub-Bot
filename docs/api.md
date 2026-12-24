# Hub-Bot HTTP API、实时流与结构化日志规范

本文档定义 **Hub-Bot (`@hub-bot/server`)** 的统一控制面通信契约与可观测性规范，涵盖：
1. **HTTP REST API 规范**（鉴权机制、`X-Request-Id` 链路追踪、统一 `ApiEnvelope<T>` 信封、`ApiErrorCode` 字典与全部 REST 端点）
2. **SSE 与 Per-Bot WebSocket 实时事件流协议**（`POST /api/bots/:botId/chat/stream` 与 `GET /ws?bot=:botId`）
3. **Per-Bot Streamable HTTP MCP 协议**（`POST /mcp/bots/:botId` JSON-RPC 2.0）
4. **结构化日志规范**（`LogRecord` JSONL Schema、自动脱敏规则、环境变量与 `GET /api/logs` / `hub-bot logs` 排障指南）

---

## 1. HTTP 控制面基础约定

### 1.1 监听地址与路径归一化
- **默认基础地址**：`http://127.0.0.1:9900`（由环境变量 `HUB_BOT_HOST` 与 `HUB_BOT_PORT` 控制；CLI 可通过 `HUB_BOT_URL` 或 `--url` 覆盖）。
- **路径归一化**：服务端 `normalizeApiPath` 将 `/api/<path>` 与 `/<path>` 映射至同一内部路由表（例如 `GET /api/health` 与 `GET /health` 等价，`GET /api/bots` 与 `GET /bots` 等价）。**推荐客户端统一使用 `/health`、`/ws`、`/mcp/bots/:botId` 及 `/api/*` 前缀调用 REST 接口**，避免与前端 SPA 静态路由冲突。

### 1.2 鉴权机制

当 `<HUB_BOT_DIR>/api-token`（或环境变量 `HUB_BOT_API_TOKEN`）存在时，除公开探活端点 `GET /health`、登录登出端点 `POST /api/dashboard-auth` / `POST /api/dashboard-logout` 以及前端静态资源外，所有接口均强制鉴权，支持以下两种等效凭证：

| 鉴权方式 | 适用客户端 | 传递格式与校验规则 |
| :--- | :--- | :--- |
| **Bearer Token** | `hub-bot` CLI、脚本、MCP 客户端 | 请求头 `Authorization: Bearer <api-token>`；WebSocket 握手无自定义头时可使用 URL Query `?token=<api-token>` |
| **Dashboard 会话 Cookie** | `@hub-bot/web` 浏览器控制台 | Cookie `hub_bot_dashboard=<sha256("hub-bot-dashboard:" + apiToken)>`（属性：`Path=/; HttpOnly; SameSite=Strict`），由 `POST /api/dashboard-auth` 校验明文 Token 后签发 |

鉴权失败时，服务端统一返回 HTTP `401` 与 `UNAUTHORIZED` 错误信封。

### 1.3 `X-Request-Id` 透传与生成规则

每个进入 Hub Server 的 HTTP 请求都会分配唯一的 `requestId`：
1. **客户端透传优先**：若请求头携带 `X-Request-Id`（大小写不敏感），且去除首尾空白后满足正则 `/^[A-Za-z0-9._-]{4,64}$/`，服务端原样采纳该 ID。
2. **服务端自动生成**：未携带或格式不合法时，自动生成形如 `req_<timestamp36>_<6hex>`（例如 `req_m54k9z_8f3a1c`）的唯一标识。
3. **全链路回传与绑定**：
   - 所有 HTTP 响应均写入响应头 `X-Request-Id: <requestId>`；
   - 所有 REST JSON 响应体顶层均携带 `"requestId": "<requestId>"`；
   - 请求生命周期内的访问日志与业务结构化日志均自动绑定 `requestId` 字段，可直接通过 `hub-bot logs` 或 `GET /api/logs?requestId=<id>` 串联排障。

### 1.4 统一响应信封 (`ApiEnvelope<T>`)

所有 REST 接口统一返回 `application/json` 格式的 `ApiEnvelope<T>`：

```ts
export interface ApiSuccessEnvelope<T> {
  ok: true;
  data: T;
  requestId: string;
}

export interface ApiErrorEnvelope {
  ok: false;
  error: {
    code: ApiErrorCode;
    message: string;      // 已通过 redactSensitiveText 自动脱敏并截断至 <= 400 字符
    details?: unknown;    // 可选结构化上下文，如 { field: "framework" }
  };
  requestId: string;
}

export type ApiEnvelope<T> = ApiSuccessEnvelope<T> | ApiErrorEnvelope;
```

**成功响应示例**：
```json
{
  "ok": true,
  "data": {
    "locked": true
  },
  "requestId": "req_m54k9z_8f3a1c"
}
```

**错误响应示例**：
```json
{
  "ok": false,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "不支持的日志级别: trace",
    "details": {
      "field": "level"
    }
  },
  "requestId": "req_m54ka2_19b04e"
}
```

### 1.5 `ApiErrorCode` 字典与 HTTP 状态码映射表

| `error.code` | HTTP 状态码 | 触发场景说明 |
| :--- | :---: | :--- |
| `UNAUTHORIZED` | `401` | 缺少凭证、Bearer Token 不匹配、`hub_bot_dashboard` Cookie 无效或登录口令错误 |
| `INVALID_JSON` | `400` | 请求体无法解析为合法 JSON |
| `VALIDATION_ERROR` | `400` | 请求体不是 JSON 对象、必填字段缺失、字段类型不符或枚举值非法（`details.field` 标明出错字段） |
| `CHANNEL_NOT_SUPPORTED` | `400` | 渠道类型不在 `"wechat" \| "dingtalk" \| "feishu" \| "devtailor"` 范围内 |
| `BOT_NOT_FOUND` | `404` | 指定 `botId` 不存在 |
| `PROJECT_NOT_FOUND` | `404` | 指定 `projectId` 在目标 Bot 下不存在 |
| `TOKEN_NOT_FOUND` | `404` | 待吊销的 DevTailor 设备 `tokenId` 不存在 |
| `ROUTE_NOT_FOUND` | `404` | 请求的 HTTP 方法或 API 路径未注册 |
| `CONFLICT` | `409` | 资源状态冲突（如重复绑定或非法状态转换） |
| `BOT_PAUSED` | `409` | 目标 Bot 当前已停用/暂停，拒绝派发新回合 |
| `HUB_LOCKED` | `423` | Hub 处于全局紧急锁定状态，拒绝外部转发与出站操作 |
| `ADAPTER_ERROR` | `502` / `500` | 底层 Agent 适配器（ACP / Claude Code / Codex）启动或执行失败 |
| `INTERNAL_ERROR` | `500` | 未预期的服务端内部异常 |

---

## 2. REST API 端点全集

### 2.1 系统探活、全局状态、日志与控制台会话

#### `GET /health`（公开免鉴权）
用于进程存活探测与锁定状态快速检查，不暴露任何敏感配置或 Bot 清单。
- **Response `data`**:
  ```ts
  {
    name: string;     // "hub-bot"
    version: string;  // 如 "0.3.0"
    uptime: number;   // 进程运行秒数（整数）
    locked: boolean;  // 当前是否处于全局紧急锁定状态
  }
  ```

#### `GET /api/status`（需鉴权）
返回 Hub 进程运行指标、数据目录、锁详情及全量 Bot 运行时摘要。
- **Response `data`**:
  ```ts
  {
    hub: {
      name: string;
      version: string;
      pid: number;
      hubDir: string;
      uptime: number;
      memoryMb: number;
      startedAt: string; // ISO-8601 启动时间
      locked: boolean;
      lock: { locked: boolean; lockedAt?: string; source?: string } | null;
    };
    bots: {
      total: number;
      running: number;
      items: BotRuntimeView[];
    };
  }
  ```

#### `GET /api/logs`（需鉴权）
查询服务端内存环形缓冲区（容量 500 条；若刚重启缓冲区为空则自动回退读取 `<HUB_BOT_DIR>/hub.log` 尾部）中的结构化日志。
- **Query 参数**：
  - `botId`（可选）：按 `botId` 精确过滤
  - `level`（可选）：最低日志级别阈值（`debug` | `info` | `warn` | `error`；例如传 `warn` 返回 `warn` 与 `error`）
  - `module`（可选）：按模块名精确过滤（如 `http`、`bots`、`wechat`、`dingtalk`、`feishu`、`devtailor`、`mcp`）
  - `requestId`（可选）：按 `requestId` 精确过滤单次请求链路
  - `limit`（可选）：返回最近条数，默认 `100`，取值自动钳制在 `1..500`
- **Response `data`**: `{ logs: LogRecord[] }`

#### `POST /api/dashboard-auth` / `POST /api/dashboard-logout`（免预先鉴权）
- **`POST /api/dashboard-auth`**：
  - Body：`{ "token": "<api-token>" }`
  - 成功：返回 `data: { authenticated: true, authRequired: false }`，并通过 `Set-Cookie` 写入 `HttpOnly; SameSite=Strict` 的 `hub_bot_dashboard` 会话 Cookie。
- **`POST /api/dashboard-logout`**：
  - 成功：返回 `data: { authenticated: false }`，并通过 `Max-Age=0` 清除 `hub_bot_dashboard` Cookie。

---

### 2.2 全局紧急锁开关

| 方法与路径 | 说明 | Response `data` |
| :--- | :--- | :--- |
| `POST /api/lock` | 立即开启全局紧急锁定：阻断所有外部渠道入站消息转发及主动外发工具（`wechat_send_file` / `wechat_send_voice` 等），状态持久化至 `lock.json` | `{ locked: true }` |
| `POST /api/unlock` | 解除全局紧急锁定，恢复渠道消息路由与外发能力 | `{ locked: false }` |

---

### 2.3 Bot CRUD、生命周期、消息与目录浏览

#### `BotRuntimeView` 核心视图模型
所有返回单个或多个 Bot 的接口均使用脱敏后的 `BotRuntimeView`（**绝不包含任何渠道密钥明文**）：

```ts
interface BotRuntimeView {
  bot: {
    id: string;
    name: string;
    description: string;
    framework: "antigravity" | "claude-code" | "codex" | "custom";
    frameworkConfig: {
      model?: string;
      workingDir?: string;
      systemPrompt?: string;
      skipPermissions?: boolean;
      approvalMode?: "ask" | "auto";
      endpointOrCommand?: string;
      extraArgs?: string[];
    };
    enabled: boolean;
    avatarSeed: number;
    avatarShape: string;
    createdAt: string;
    updatedAt: string;
  };
  runtime: {
    status: "running" | "stopped" | "starting" | "error";
    sessionId?: string;
    lastError?: string;
    activeTurns: number;
    currentModelId?: string;
    availableModels?: Array<{ modelId: string; name: string }>;
  };
  projects: Array<{
    id: string;
    name: string;
    workingDir: string;
    sessionId?: string;
    createdAt: string;
    updatedAt: string;
  }>;
  activeProjectId: string;
  channels: Array<{
    type: "wechat" | "dingtalk" | "feishu" | "devtailor";
    configured: boolean;
    connected: boolean;
    status: "online" | "offline" | "unconfigured" | "error";
    summary: string;
    lastError?: string;
    allowlist?: string[];
    pairedDevices?: Array<{
      tokenId: string;
      label: string;
      pairedAt: string;
      lastUsedAt?: string;
    }>;
  }>;
}
```

#### Bot 管理端点清单

| 方法与路径 | 请求参数 / Body | 状态码与 Response `data` |
| :--- | :--- | :--- |
| `GET /api/bots` | 无 | `200` → `{ bots: BotRuntimeView[] }` |
| `POST /api/bots` | `{ name: string, framework: AgentFramework, description?: string, enabled?: boolean, avatarSeed?: number, avatarShape?: string, frameworkConfig?: BotFrameworkConfig }` | `201` → `{ bot: BotRuntimeView }` |
| `GET /api/bots/fs/browse` | Query: `?path=<dir>`（支持 `~` 展开，自动优先排序 Git 仓库并过滤隐藏目录） | `200` → `{ currentPath: string, parentPath: string \| null, dirs: Array<{ name, path, isGitRepo }> }` |
| `GET /api/bots/:botId` | 无 | `200` → `{ bot: BotRuntimeView }` |
| `PATCH /api/bots/:botId` | `Partial<BotDraftInput>` | `200` → `{ bot: BotRuntimeView }` |
| `DELETE /api/bots/:botId` | 无（停止运行时并清理该 Bot 状态目录） | `200` → `{ deleted: true, botId: string }` |
| `POST /api/bots/:botId/start` | 无（启用并启动该 Bot 适配器与已配置渠道） | `200` → `{ bot: BotRuntimeView }` |
| `POST /api/bots/:botId/stop` | 无（停止该 Bot 适配器与渠道连接并置 `enabled: false`） | `200` → `{ bot: BotRuntimeView }` |
| `POST /api/bots/:botId/interrupt` | 无（中断当前正在执行的活跃 Agent 回合） | `200` → `{ interrupted: boolean }` |
| `GET /api/bots/:botId/messages` | Query: `?projectId=<id>&limit=200` | `200` → `{ messages: BotMessageRecord[] }` |
| `GET /api/bots/:botId/logs` | Query: `?level=<lvl>&module=<mod>&limit=100` | `200` → `{ logs: LogRecord[] }` |
| `POST /api/bots/:botId/test-message` | `{ text: string }`（进入该 Bot FIFO 队列同步等待回合完成；底层失败时返回 `502 ADAPTER_ERROR`） | `200` → `{ reply: string, sessionId?: string, stopReason?: string }` |

---

### 2.4 多项目工作区热切换端点 (`/api/bots/:botId/projects`)

每个项目独立维护各自的 `workingDir`、Agent `sessionId` 与 `messages.jsonl`：

| 方法与路径 | 请求 Body | 状态码与 Response `data` |
| :--- | :--- | :--- |
| `GET /api/bots/:botId/projects` | 无 | `200` → `{ activeProjectId: string, projects: BotProjectRecord[] }` |
| `POST /api/bots/:botId/projects` | `{ workingDir: string, name?: string, activate?: boolean }` | `201` → `{ bot: BotRuntimeView }` |
| `PATCH /api/bots/:botId/projects/:projectId` | `{ name?: string, workingDir?: string }` | `200` → `{ bot: BotRuntimeView }` |
| `DELETE /api/bots/:botId/projects/:projectId` | 无 | `200` → `{ bot: BotRuntimeView }` |
| `POST /api/bots/:botId/projects/:projectId/activate` | 无（在 Bot FIFO 串行队列保护下原地 `switchSession` 或平滑重启适配器切入目标项目目录与历史会话，并向 `/ws` 广播 `project_switched`） | `200` → `{ bot: BotRuntimeView }` |

---

### 2.5 四大外部渠道管理端点 (`/api/bots/:botId/channels/:type`)

`:type` 仅允许 `"wechat" | "dingtalk" | "feishu" | "devtailor"`，传入其他值返回 `400 CHANNEL_NOT_SUPPORTED`。

| 渠道 | 方法与路径 | 请求 Body | Response `data` 与说明 |
| :--- | :--- | :--- | :--- |
| **微信** | `POST /api/bots/:botId/channels/wechat/qr` | 无 | `{ qrSessionId: string, qrUrl: string, expiresAt: string }` — 创建 iLink 扫码登录会话 |
| **微信** | `GET /api/bots/:botId/channels/wechat/qr/:qrSessionId` | 无 | `{ status: "pending" \| "scanned" \| "confirmed" \| "expired", accountId?: string, userId?: string, bot: BotRuntimeView }` — 轮询扫码进度，确认后自动保存 `0600` 凭证并启动长轮询 |
| **钉钉** | `POST /api/bots/:botId/channels/dingtalk/bind` | `{ clientId: string, clientSecret: string, robotCode?: string, allowlist?: string[] }` | `{ bot: BotRuntimeView }` — 保存钉钉企业内部机器人凭证并建立出站 Stream 长连接 |
| **飞书** | `POST /api/bots/:botId/channels/feishu/bind` | `{ appId: string, appSecret: string, domain?: "feishu" \| "lark", allowlist?: string[] }` | `{ bot: BotRuntimeView }` — 保存飞书/Lark 自建应用凭证并建立官方 SDK 长连接 |
| **DevTailor** | `POST /api/bots/:botId/channels/devtailor/pair-code` | 无 | `{ code: string, connectCode: string, host: string, port: number, expiresAt: string }` — 签发 5 分钟有效的一次性 6 位配对码（`dt://<host>:<port>#<code>`） |
| **DevTailor** | `DELETE /api/bots/:botId/channels/devtailor/tokens/:tokenId` | 无 | `{ bot: BotRuntimeView }` — 吊销指定已配对浏览器设备令牌（不存在时返回 `404 TOKEN_NOT_FOUND`） |
| **白名单** | `PUT /api/bots/:botId/channels/:type/allowlist` | `{ allowlist: string[] }`（适用于 `wechat` / `dingtalk` / `feishu`） | `{ bot: BotRuntimeView }` — 更新允许触发该 Bot 的发送者 ID 白名单（空数组表示不限制或按渠道默认策略） |
| **解绑渠道** | `DELETE /api/bots/:botId/channels/:type` | 无（适用于全部四种渠道） | `{ bot: BotRuntimeView }` — 断开该渠道连接并移除磁盘凭证/配对设备 |

---

## 3. 实时流协议（SSE 与 WebSocket）

### 3.1 SSE 流式对话端点：`POST /api/bots/:botId/chat/stream`

供 Web 控制台或脚本发起单回合流式对话：
- **请求体**：`{ "text": "帮我检查当前仓库的单元测试" }`（参数校验失败或 Bot 不存在时直接返回对应的 JSON `ApiErrorEnvelope`）。
- **响应头**：
  - `Content-Type: text/event-stream; charset=utf-8`
  - `Cache-Control: no-cache, no-transform`
  - `Connection: keep-alive`
  - `X-Request-Id: <requestId>`
- **事件帧格式**：标准 SSE `data: <JSON>\n\n` 行序列：
  1. 首帧握手：`data: {"type":"start","botId":"bot-1","requestId":"req_..."}`
  2. 思考增量：`data: {"type":"reasoning_delta","text":"..."}`
  3. 正文增量：`data: {"type":"delta","text":"..."}`
  4. 工具调用开始/结束：
     - `data: {"type":"tool_start","toolId":"call_1","name":"Bash"}`
     - `data: {"type":"tool_end","toolId":"call_1","ok":true,"durationMs":420}`
  5. 权限确认（可选）：`data: {"type":"approval_request","requestId":"...","toolName":"...","summary":"..."}`
  6. 回合完成：`data: {"type":"done","finalText":"...","sessionId":"..."}`（随后服务端主动关闭流）
  7. 异常中断：`data: {"type":"error","code":"BOT_ERROR","message":"..."}`

---

### 3.2 Per-Bot WebSocket 事件流：`GET /ws?bot=:botId`

用于订阅指定 Bot 的全渠道实时生命周期广播（包括来自微信、钉钉、飞书、DevTailor 和控制台的回合），并支持断线重连后的进行中回合无缝恢复。

#### 握手与鉴权
- **URL**：`ws://127.0.0.1:9900/ws?bot=<botId>`（浏览器已带 `hub_bot_dashboard` Cookie）或 `ws://127.0.0.1:9900/ws?bot=<botId>&token=<api-token>`。
- **握手期错误**：升级前若未授权、缺少 `bot` 参数或 `botId` 不存在，直接返回标准 HTTP `401` / `400` / `404` `ApiErrorEnvelope`。

#### 服务端下发事件帧 (`BotStreamEvent`)

| `type` | 载荷关键字段 | 说明 |
| :--- | :--- | :--- |
| `connected` | `{ type: "connected", botId, activeTurn: BotActiveTurnSnapshot \| null }` | 连接建立后**立即下发**。若当前 Bot 有正在执行的回合，`activeTurn` 携带已累积的 `{ channel, text, reasoning?, tools, internal?, statusLabel? }` 快照供前端原地恢复进度 |
| `turn_start` | `{ type: "turn_start", botId, channel, userMessage?, internal?, statusLabel? }` | 新回合出队开始执行 |
| `reasoning_delta` | `{ type: "reasoning_delta", botId, text }` | 思考链流式增量文本 |
| `delta` | `{ type: "delta", botId, text }` | 回复正文流式增量文本 |
| `tool_start` | `{ type: "tool_start", botId, toolId, name }` | Agent 开始调用工具 |
| `tool_update` | `{ type: "tool_update", botId, toolId, name, summary }` | 工具执行过程中的状态摘要更新 |
| `tool_end` | `{ type: "tool_end", botId, toolId, name, ok, summary?, durationMs? }` | 工具调用结束及耗时 |
| `turn_end` | `{ type: "turn_end", botId, botMessage: BotMessageRecord }` | 回合结束并已完成 `messages.jsonl` 持久化 |
| `project_switched` | `{ type: "project_switched", botId, activeProjectId, projects }` | 该 Bot 切换了当前活跃项目工作区 |
| `error` | `{ type: "error", botId, code, message }` | 回合执行或上行指令出错（如 `INVALID_JSON`、`EMPTY_MESSAGE`、`BOT_ERROR`） |
| `pong` | `{ type: "pong" }` | 响应客户端 `ping` 心跳帧 |

#### 客户端上行控制帧

| 上行 JSON 帧 | 行为说明 |
| :--- | :--- |
| `{ "type": "ping" }` | 应用层保活探测，服务端回复 `{ "type": "pong" }` |
| `{ "type": "send", "text": "..." }` | 以 `dashboard` 渠道向该 Bot 串行队列投递一条用户 Prompt（空文本返回 `EMPTY_MESSAGE` 错误帧） |
| `{ "type": "interrupt" }` | 请求中断该 Bot 当前正在运行的回合 |

---

## 4. Per-Bot Streamable HTTP MCP 端点 (`/mcp/bots/:botId`)

Hub Server 内置遵循 **MCP Streamable HTTP (`2025-03-26`)** 标准的 JSON-RPC 2.0 服务端，由各 `BotAgentAdapter` 自动注入对应 Bot 的 Agent 子进程，无需额外启动 stdio 桥接进程。

### 4.1 传输层与 HTTP 方法语义
- **端点路径**：`/mcp/bots/:botId`（`:botId` 仅允许 `[a-zA-Z0-9_-]+`）
- **鉴权要求**：请求头必须携带 `Authorization: Bearer <api-token>`（未通过鉴权时由网关层返回 `401 ApiErrorEnvelope`）。
- **HTTP 方法**：
  - `POST /mcp/bots/:botId`：发送 JSON-RPC 2.0 请求或通知：
    - 若请求对象不含 `id`（或 `id === null`，即 JSON-RPC Notification，如 `notifications/initialized`），返回 HTTP `202 Accepted`（空响应体）。
    - 若包含 `id`，返回 HTTP `200 OK` 与 `application/json` JSON-RPC 2.0 响应。
  - `DELETE /mcp/bots/:botId`：客户端主动释放会话，返回 HTTP `204 No Content`。
  - `GET /mcp/bots/:botId`：不支持独立 SSE 监听流，返回 HTTP `405 Method Not Allowed`（`Allow: POST, DELETE`）。

### 4.2 支持的 JSON-RPC 2.0 方法与错误码

| JSON-RPC `method` | 请求 `params` | 返回 `result` |
| :--- | :--- | :--- |
| `initialize` | MCP 客户端初始化参数 | `{ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "hub-bot-mcp", version } }` |
| `ping` | `{}` | `{}` |
| `tools/list` | `{}` | `{ tools: BotMcpToolDefinition[] }`（按该 `:botId` 当前绑定的渠道实时动态计算） |
| `tools/call` | `{ name: string, arguments?: Record<string, unknown> }` | `{ content: Array<{ type: "text", text: string }>, isError?: boolean }` |

**JSON-RPC 错误码**：
- `-32700`：`Parse error`（请求体不是合法 JSON）
- `-32601`：`Method not found` 或 `Unknown tool: <name>`（工具未注册或当前 Bot 未绑定该工具所属渠道）
- `-32004`：`bot_not_found`（HTTP `404`，目标 `:botId` 不存在）

### 4.3 动态工具组挂载矩阵

| 工具组 ID | 挂载条件 | 暴露工具清单 |
| :--- | :--- | :--- |
| `hub-core` | **始终挂载** | `send_channel_reply`、`get_chat_history`、`restart_hub` |
| `devtailor` | 该 Bot 已配对 `>= 1` 台 DevTailor 浏览器设备 | 19 项实时浏览器页面快照、元素定位、点击输入、控制台日志与视觉截图工具 |
| `wechat` | 该 Bot 已扫码绑定微信账号 | `wechat_send_file`、`wechat_send_voice` |
| `dingtalk` | 该 Bot 已绑定钉钉 Stream 凭证 | `dingtalk_send_file` |
| `feishu` | 该 Bot 已绑定飞书长连接凭证 | `feishu_send_file` |

---

## 5. 结构化日志规范

### 5.1 三路存储与轮转机制

Hub Server 所有模块统一通过 `createLogger({ module })` 输出结构化日志，具备三路汇聚能力：
1. **磁盘持久化 (`<HUB_BOT_DIR>/hub.log`)**：
   - 严格采用 **JSON Lines (JSONL)** 格式，每行一条完整脱敏后的 `LogRecord`；
   - 文件权限强制为 `0600`（`rw-------`），通过串行写入队列原子追加；
   - **自动大小轮转**：单文件上限 **1 MB**，达到阈值时自动按 `hub.log` → `hub.log.1` → `hub.log.2` → `hub.log.3` 保留最近 3 个历史分片。
2. **内存环形缓冲区 (Ring Buffer)**：
   - 保留最近 **500 条** `LogRecord` 供 `GET /api/logs` 与 `GET /api/bots/:botId/logs` 微秒级在线检索；若进程刚启动缓冲区为空，服务端自动回退读取磁盘 `hub.log` 尾部 500 行。
3. **标准错误流 (`process.stderr`)**：
   - 默认输出对齐的人类可读单行格式：`[2026-12-24 04:43:33] INFO  [http] (bot=bot-1 ch=wechat req=req_1 12ms) POST /api/bots/bot-1/start`；
   - 设置 `HUB_BOT_LOG_FORMAT=json` 时切换为原始 JSON Lines 输出，便于容器或 systemd 日志采集器消费。

### 5.2 `LogRecord` JSONL 字段定义

| 字段名 | 类型 | 必选 | 说明 |
| :--- | :--- | :---: | :--- |
| `ts` | `string` | 是 | ISO-8601 UTC 时间戳（如 `"2026-12-24T04:43:33.120Z"`） |
| `level` | `"debug" \| "info" \| "warn" \| "error"` | 是 | 日志级别（权重：`debug=10`、`info=20`、`warn=30`、`error=40`） |
| `module` | `string` | 是 | 产出来源模块标识（如 `"hub"`、`"http"`、`"bots"`、`"wechat"`、`"dingtalk"`、`"feishu"`、`"devtailor"`、`"mcp"`） |
| `msg` | `string` | 是 | 脱敏后的主日志消息（上限 1000 字符） |
| `requestId` | `string` | 否 | 关联的 HTTP 请求 `X-Request-Id`（如 `"req_m54k9z_8f3a1c"`） |
| `botId` | `string` | 否 | 关联的 Bot ID |
| `projectId` | `string` | 否 | 关联的活跃项目 ID |
| `channel` | `string` | 否 | 关联的消息渠道（`"wechat"` / `"dingtalk"` / `"feishu"` / `"devtailor"` / `"dashboard"`） |
| `turnId` | `string` | 否 | 关联的 Agent 执行回合 ID |
| `durationMs` | `number` | 否 | HTTP 请求或工具/回合耗时（毫秒） |
| `status` | `number` | 否 | HTTP 响应状态码（由 `http` 访问日志记录） |

> 除上述标准字段外，`LogRecord` 允许附加经过 `sanitizeMetaValue` 深度清洗与脱敏后的业务诊断键值对（对象最大递归深度 3 层，数组最多保留前 20 项）。

### 5.3 敏感信息自动脱敏规则

所有写入 `hub.log`、内存缓冲区、控制台以及 `ApiErrorEnvelope.error.message` 的文本与元数据在落盘/返回前均强制执行双层脱敏：

1. **键名级拦截 (`sanitizeMetaValue`)**：
   - 元数据对象中任何键名匹配 `/secret|password|token|authorization|apikey|api_key/i` 且值为字符串的属性，直接替换为 `"<REDACTED>"`。
2. **文本正则擦除 (`redactSensitiveText`)**：
   - 类 Bot Token（`\b\d{8,10}:[A-Za-z0-9_-]{30,}\b`）→ `"<REDACTED_TOKEN>"`
   - HTTP Bearer 凭证（`Bearer\s+[A-Za-z0-9_.\-]+`）→ `"Bearer <REDACTED>"`
   - 内嵌 JSON 敏感键值（`"(token|api_key|apikey|secret|clientSecret|appSecret|password|authorization|access_token|bot_token)"\s*:\s*"[^"]*"`）→ `"$1":"<REDACTED>"`
   - 平台 API / 设备密钥前缀（`\b(sk|pk|dtk)[-_][A-Za-z0-9_\-]{16,}\b`）→ `"<REDACTED_KEY>"`

### 5.4 日志相关环境变量

| 环境变量 | 可选值 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `HUB_BOT_LOG_LEVEL` | `debug` \| `info` \| `warn` \| `error` | `info` | 全局最低日志输出级别（未设置时兼容读取 `LOG_LEVEL`）。低于该级别的记录不会进入控制台、内存缓冲区或 `hub.log`（例如 `GET /health` 与静态资源访问日志为 `debug` 级，默认不刷屏） |
| `HUB_BOT_LOG_FORMAT` | `pretty` \| `json` | `pretty` | 控制 `process.stderr` 输出格式；磁盘 `<HUB_BOT_DIR>/hub.log` 始终保持严格 JSON Lines 不受此变量影响 |

### 5.5 在线 API 与 `hub-bot logs` 排障示例

`hub-bot logs` 采用**在线优先、离线无缝回退**策略：
- 当 Hub Server 在线时，自动携带本地 `api-token` 请求 `GET /api/logs?...`；
- 当 Hub Server 已停止或崩溃离线时，自动回退读取本地 `<HUB_BOT_DIR>/hub.log` JSONL 尾部并执行完全一致的过滤条件，无需手动翻找日志文件。

```bash
# 1. 查看最近 100 条结构化日志（可读对齐格式）
hub-bot logs

# 2. 排查指定 Bot 在微信渠道上的警告与错误
hub-bot logs --bot bot-alpha --module wechat --level warn --limit 50

# 3. 输出原始 JSON Lines 并配合 jq 按 requestId 追踪完整链路
hub-bot logs --limit 200 --json | jq 'select(.requestId == "req_m54k9z_8f3a1c")'

# 4. 直接通过 curl 调用 HTTP API 并透传自定义 X-Request-Id
curl -sS \
  -H "Authorization: Bearer $(cat ~/.hub-bot/api-token)" \
  -H "X-Request-Id: req_debug_check_01" \
  "http://127.0.0.1:9900/api/logs?botId=bot-alpha&level=warn&limit=20" | jq .
```
