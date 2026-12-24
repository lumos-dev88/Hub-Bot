# Hub-Bot HTTP REST、SSE、WebSocket 与 MCP 完整协议参考

## 1. 基础约定、鉴权与 `X-Request-Id`

- **默认监听地址**：`http://127.0.0.1:9900`（`HUB_BOT_HOST` / `HUB_BOT_PORT`；CLI 可通过 `HUB_BOT_URL` 或 `--url` 覆盖）。
- **路径归一化**：`normalizeApiPath` 将 `/api/<path>` 与 `/<path>` 映射至同一内部路由表；未知 `/api/*` 与 `/mcp/*` 路由始终返回 JSON `404 ROUTE_NOT_FOUND`（不落入 SPA HTML）。
- **鉴权方式**（当 `<HUB_BOT_DIR>/api-token` 或 `HUB_BOT_API_TOKEN` 存在时，除 `GET /health`、`POST /api/dashboard-auth`、`POST /api/dashboard-logout` 与前端静态资源外均强制鉴权）：
  1. **Bearer Token**：`Authorization: Bearer <api-token>`（WebSocket 支持 `?token=<api-token>`）。
  2. **Dashboard Cookie**：`hub_bot_dashboard=<sha256("hub-bot-dashboard:" + apiToken)>`（`Path=/; HttpOnly; SameSite=Strict`）。
- **`X-Request-Id` 规则**：
  - 请求头 `X-Request-Id` 满足 `/^[A-Za-z0-9._-]{4,64}$/` 时原样采纳，否则自动生成 `req_<ts36>_<6hex>`。
  - 所有 HTTP 响应均写入响应头 `X-Request-Id` 并在 REST JSON 顶层回传 `requestId`。

## 2. `ApiEnvelope<T>` 与 `ApiErrorCode` 字典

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
    message: string;      // 自动脱敏并截断至 <= 400 字符
    details?: unknown;    // 如 { field: "framework" }
  };
  requestId: string;
}
```

| `error.code` | HTTP 状态码 | 触发场景说明 |
| :--- | :---: | :--- |
| `UNAUTHORIZED` | `401` | 缺少凭证、Bearer Token 不匹配、Dashboard Cookie 无效或登录口令错误 |
| `FORBIDDEN` | `403` | 当前 Bot 层级角色（如 `worker` / `lead`）无权执行高阶组织操作（如 `recruit_agent`） |
| `INVALID_JSON` | `400` | 请求体无法解析为合法 JSON |
| `VALIDATION_ERROR` | `400` | 请求体非 JSON 对象、必填字段缺失、类型或枚举值非法（`details.field` 标明字段） |
| `CHANNEL_NOT_SUPPORTED` | `400` | 渠道类型不在 `"wechat" \| "dingtalk" \| "feishu" \| "devtailor"` 范围内 |
| `WORKSPACE_NOT_FOUND` | `404` | 指定顶层隔离项目 `workspaceId` 不存在 |
| `BOT_NOT_FOUND` | `404` | 指定 `botId` 不存在 |
| `PROJECT_NOT_FOUND` | `404` | 指定 `projectId` 在目标 Bot 下不存在 |
| `TASK_NOT_FOUND` | `404` | 指定蜂群任务 `taskId` 不存在 |
| `BLACKBOARD_ENTRY_NOT_FOUND` | `404` | 指定共享黑板 `key` 不存在 |
| `TOKEN_NOT_FOUND` | `404` | 待吊销的 DevTailor 设备 `tokenId` 不存在 |
| `ROUTE_NOT_FOUND` | `404` | 请求的 HTTP 方法或 API 路径未注册 |
| `CONFLICT` | `409` | 资源状态冲突（如尝试删除最后一个保留项目或渠道未运行） |
| `BOT_PAUSED` | `409` | 目标 Bot 当前已暂停，拒绝派发新回合 |
| `HUB_LOCKED` | `423` | Hub 处于全局紧急锁定状态，拒绝外部转发与出站操作 |
| `ADAPTER_ERROR` | `502` / `500` | 底层 Agent 适配器（ACP / Claude Code / Codex）启动或执行失败 |
| `INTERNAL_ERROR` | `500` | 未预期的服务端内部异常 |

## 3. REST 端点全集

### 3.1 系统探活、状态、日志、鉴权与紧急锁

| 方法与路径 | 鉴权 | 请求参数 / Body | 状态码与 Response `data` |
| :--- | :---: | :--- | :--- |
| `GET /health` | 公开 | 无 | `200` → `{ name, version, uptime, locked }` |
| `GET /api/status` | 必需 | 无 | `200` → `{ hub: { name, version, pid, hubDir, uptime, memoryMb, startedAt, locked, lock }, bots: { total, running, items } }` |
| `GET /api/logs` | 必需 | Query: `?botId=&level=&module=&requestId=&limit=100` | `200` → `{ logs: LogRecord[] }` |
| `POST /api/dashboard-auth` | 免预先 | `{ token: string }` | `200` → `{ authenticated: true, authRequired: false }` + `Set-Cookie` |
| `POST /api/dashboard-logout` | 免预先 | 无 | `200` → `{ authenticated: false }` + 清除 Cookie |
| `POST /api/lock` | 必需 | 无 | `200` → `{ locked: true }` |
| `POST /api/unlock` | 必需 | 无 | `200` → `{ locked: false }` |
| `GET /api/workspaces` | 必需 | 无 | `200` → `{ workspaces: WorkspaceSummary[] }` |
| `POST /api/workspaces` | 必需 | `{ name: string, description?: string, rootDir?: string }` | `201` → `{ workspace: WorkspaceRecord }` |
| `PATCH /api/workspaces/:workspaceId` | 必需 | `{ name?: string, description?: string, rootDir?: string }` | `200` → `{ workspace: WorkspaceRecord }` |
| `DELETE /api/workspaces/:workspaceId` | 必需 | 无（非空或最后一个项目返回 `409 CONFLICT`） | `200` → `{ deleted: true, workspaceId }` |

### 3.2 `BotRuntimeView` 脱敏视图结构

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
      skipPermissions?: boolean;
      approvalMode?: "ask" | "auto";
      endpointOrCommand?: string;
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
    lockedWriteDirs?: string[];
  };
  projects: Array<{
    id: string;
    name: string;
    workingDir: string;
    createdAt: string;
    updatedAt: string;
  }>;
  selectedProjectIds: string[];
  selectedDirs: string[];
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

### 3.3 Bot CRUD、多项目与四大渠道端点

| 方法与路径 | 请求参数 / Body | 状态码与 Response `data` |
| :--- | :--- | :--- |
| `GET /api/bots` | 无 | `200` → `{ bots: BotRuntimeView[] }` |
| `POST /api/bots` | `{ name, framework, description?, enabled?, avatarSeed?, avatarShape?, frameworkConfig? }` | `201` → `{ bot: BotRuntimeView }` |
| `GET /api/bots/org-chart` | 无 | `200` → `{ leaders, leads, workers, tasksSummary }` |
| `POST /api/bots/recruit` | `{ callerBotId?, name, tier: "lead" \| "worker", roleTitle?, description?, reportsTo?, framework?, guidedDirs? }` | `201` → `{ bot: BotRuntimeView }` |
| `GET /api/bots/tasks` | Query: `?assigneeBotId=&status=` | `200` → `{ tasks: SwarmTaskRecord[] }` |
| `POST /api/bots/tasks` | `{ callerBotId?, title, assignee, description?, acceptance?, guidedDirs?, notifyAssignee? }` | `201` → `{ task, mailResult? }` |
| `PATCH /api/bots/tasks/:taskId` | `{ status?, resultSummary?, acceptance?, guidedDirs? }` | `200` → `{ task: SwarmTaskRecord }` |
| `GET /api/bots/:botId/mailbox` | Query: `?status=all\|unread\|read&limit=50` | `200` → `{ unreadCount, messages: BotMailboxMessage[] }` |
| `POST /api/bots/:botId/mailbox/send` | `{ to, body, kind?, subject?, taskId?, guidedDirs?, autoWake? }` | `201` → `{ message, autoWakeScheduled, wakeSkippedReason? }` |
| `POST /api/bots/:botId/mailbox/read` | `{ messageIds?: string[] }` | `200` → `{ markedCount, unreadCount }` |
| `GET /api/bots/fs/browse` | Query: `?path=<dir>` | `200` → `{ currentPath, parentPath, dirs: Array<{ name, path, isGitRepo }> }` |
| `GET /api/bots/blackboard` | 无 | `200` → `{ entries: BotBlackboardEntry[], writeLeases: Array<{ dir, holderBotId, acquiredAt }> }` |
| `PUT /api/bots/blackboard` | `{ key, content, title?, authorBotId?, scopedDirs? }` | `200` → `{ entry: BotBlackboardEntry }` |
| `DELETE /api/bots/blackboard/:key` | 无 | `200` → `{ deleted: true, key }` |
| `GET /api/bots/:botId` | 无 | `200` → `{ bot: BotRuntimeView }` |
| `PATCH /api/bots/:botId` | `Partial<BotDraftInput>` | `200` → `{ bot: BotRuntimeView }` |
| `DELETE /api/bots/:botId` | 无 | `200` → `{ deleted: true, botId }` |
| `POST /api/bots/:botId/start` | 无 | `200` → `{ bot: BotRuntimeView }` |
| `POST /api/bots/:botId/stop` | 无 | `200` → `{ bot: BotRuntimeView }` |
| `POST /api/bots/:botId/interrupt` | 无 | `200` → `{ interrupted: boolean }` |
| `POST /api/bots/:botId/collaborate` | `{ toBotId, goal, mode?: "consult" \| "delegate_edit", scopedDirs?, acceptance? }` | `200` → `{ collaboration: PeerBotCollabResult }` |
| `GET /api/bots/:botId/messages` | Query: `?limit=200` | `200` → `{ messages: BotMessageRecord[] }`（单 Bot 统一连续时间线） |
| `GET /api/bots/:botId/logs` | Query: `?level=&module=&limit=100` | `200` → `{ logs: LogRecord[] }` |
| `POST /api/bots/:botId/test-message` | `{ text: string }` | `200` → `{ reply, sessionId?, stopReason? }` |
| `GET /api/bots/:botId/projects` | 无 | `200` → `{ activeProjectId, selectedProjectIds, selectedDirs, projects }` |
| `POST /api/bots/:botId/projects` | `{ workingDir, name?, activate?, replaceSelection? }` | `201` → `{ bot: BotRuntimeView }` |
| `PUT /api/bots/:botId/projects/selection` | `{ selectedProjectIds: string[] }`（支持 `[]` 只读纯对话与 `1..N` 多目录作用域） | `200` → `{ bot: BotRuntimeView }` |
| `PATCH /api/bots/:botId/projects/:projectId` | `{ name?, workingDir? }` | `200` → `{ bot: BotRuntimeView }` |
| `DELETE /api/bots/:botId/projects/:projectId` | 无 | `200` → `{ bot: BotRuntimeView }` |
| `POST /api/bots/:botId/projects/:projectId/activate` | 无 | `200` → `{ bot: BotRuntimeView }` |
| `POST /api/bots/:botId/channels/wechat/qr` | 无 | `200` → `{ qrSessionId, qrUrl, expiresAt }` |
| `GET /api/bots/:botId/channels/wechat/qr/:sid` | 无 | `200` → `{ status, accountId?, userId?, error?, bot: BotRuntimeView \| null }` |
| `POST /api/bots/:botId/channels/dingtalk/bind` | `{ clientId, clientSecret, robotCode?, allowlist? }` | `200` → `{ bot: BotRuntimeView }` |
| `POST /api/bots/:botId/channels/feishu/bind` | `{ appId, appSecret, domain?: "feishu" \| "lark", allowlist? }` | `200` → `{ bot: BotRuntimeView }` |
| `POST /api/bots/:botId/channels/devtailor/pair-code` | 无 | `200` → `{ code, connectCode, host, port, expiresAt }` |
| `DELETE /api/bots/:botId/channels/devtailor/tokens/:tokenId` | 无 | `200` → `{ bot: BotRuntimeView }` |
| `PUT /api/bots/:botId/channels/:type/allowlist` | `{ allowlist: string[] }` | `200` → `{ bot: BotRuntimeView }` |
| `DELETE /api/bots/:botId/channels/:type` | 无 | `200` → `{ bot: BotRuntimeView }` |

## 4. SSE、WebSocket 与 Streamable HTTP MCP 协议

1. **SSE (`POST /api/bots/:botId/chat/stream`)**：
   - Body `{ text }`；前置校验失败返回 JSON `ApiErrorEnvelope`；成功建立流返回 `text/event-stream` + `X-Request-Id`。
   - `data: <JSON>\n\n` 事件帧：`start` → `reasoning_delta` / `delta` / `tool_start` / `tool_end` / `approval_request` → `done` / `error`。
2. **Per-Bot WebSocket (`GET /ws?bot=:botId`)**：
   - 握手前校验鉴权与 `botId`（失败返回 401/400/404 `ApiErrorEnvelope`）。
   - 下行帧：`connected`（含进行中回合 `activeTurn` 恢复快照）、`turn_start`、`reasoning_delta`、`delta`、`tool_start`、`tool_update`、`tool_end`、`turn_end`、`project_switched`、`error`、`pong`。
   - 上行帧：`{ type: "ping" }`、`{ type: "send", text }`、`{ type: "interrupt" }`。
3. **Per-Bot Streamable HTTP MCP (`POST /mcp/bots/:botId`, 协议版本 `2025-03-26`)**：
   - 鉴权：`Authorization: Bearer <api-token>`。
   - JSON-RPC Notification（无 `id`）返回 `202 Accepted`；标准请求（`initialize` / `ping` / `tools/list` / `tools/call`）返回 `200 application/json`；`DELETE` 返回 `204`；`GET` 返回 `405`。
