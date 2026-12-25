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
| `TIMER_NOT_FOUND` | `404` | 指定定时提醒/唤醒任务 `timerId` 不存在 |
| `ACTION_NOT_FOUND` | `404` | 指定 L0 待我处理事项 `actionId` 不存在 |
| `TODO_NOT_FOUND` | `404` | 指定本地轻清单待办 `todoId` 不存在 |
| `SCOUT_NOT_CONFIGURED` | `400` | 尚未配置并启用并发代码快筛引擎（`hub-scout`） |
| `SCOUT_LEASE_NOT_FOUND` | `404` | 指定快筛热会话租约 `leaseId` 不存在 |
| `LEASE_EVICTED` | `409` | 指定快筛热会话租约已被回收（`lru`/`ttl`/`released`/`over_budget`/`bot_stopped`/`workspace_deleted`），需省略 `leaseId` 新开槽位 |
| `SCOUT_BATCH_NOT_FOUND` | `404` | 指定快筛批次 `batchId` 不存在 |
| `ANNOUNCEMENT_NOT_FOUND` | `404` | 指定项目全局公告 `key` 不存在 |
| `TABLE_NOT_FOUND` | `404` | 指定项目多维表格 `tableId` 不存在 |
| `TABLE_ROW_NOT_FOUND` | `404` | 指定项目多维表格行 `rowId` 不存在 |
| `BLACKBOARD_ENTRY_NOT_FOUND` | `404` | 指定共享黑板 `key` 不存在 |
| `MEDIA_NOT_FOUND` | `404` | 指定 Bot 聊天图片媒体文件不存在 |
| `MEMORY_NOT_FOUND` | `404` | 指定 Bot 长期记忆事实或变更历史记录不存在 |
| `HANDOFF_NOT_FOUND` | `404` | 指定 Bot 会话交接文档 `handoffId` 不存在 |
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
| `POST /api/dashboard-auth` | 免预先 | `{ username: string, password: string }`（默认 `admin`/`admin`，可通过 `HUB_DASHBOARD_USERNAME`/`HUB_DASHBOARD_PASSWORD` 或 `hub-config.json` `dashboardAuth` 覆盖）或兼容 `{ token: string }` | `200` → `{ authenticated: true, authRequired: false }` + 30 天 `HttpOnly` `Set-Cookie` |
| `POST /api/dashboard-logout` | 免预先 | 无 | `200` → `{ authenticated: false }` + 清除 Cookie |
| `POST /api/lock` | 必需 | 无 | `200` → `{ locked: true }` |
| `POST /api/unlock` | 必需 | 无 | `200` → `{ locked: false }` |
| `GET /api/workspaces` | 必需 | 无 | `200` → `{ workspaces: WorkspaceSummary[] }`（含 `unreadActionCount`、`openTodoCount`、`scheduledTimerCount`） |
| `POST /api/workspaces` | 必需 | `{ name: string, description?: string, rootDir?: string }` | `201` → `{ workspace: WorkspaceRecord }` |
| `PATCH /api/workspaces/:workspaceId` | 必需 | `{ name?: string, description?: string, rootDir?: string }` | `200` → `{ workspace: WorkspaceRecord }` |
| `DELETE /api/workspaces/:workspaceId` | 必需 | 无（非空或最后一个项目返回 `409 CONFLICT`；成功后级联清理该项目 `actions.json`、`announcements.json`、`tables.json`、`todos/ws-<id>.json` 与 `scope=workspace` 定时任务，严禁触碰 `personal` 数据） | `200` → `{ deleted: true, workspaceId }` |
| `GET /api/workspaces/:workspaceId/tables` | 必需 | 无 | `200` → `{ workspaceId, tables: ProjectTableSummary[] }`（含 `rowCount` 与 4 语义态汇总 `statusCounts`） |
| `PUT /api/workspaces/:workspaceId/tables/:tableId` | 必需 | `{ name, description?, codePrefix?, statusOptions?, columns?, defaultGroupBy? }`（每项目最多 5 表 / 12 自定义列，超限 `409 CONFLICT`；更新递增 `schemaVersion` 并保留历史行；锁态 `423 HUB_LOCKED`） | `200` → `{ table: ProjectTableSchema }` |
| `DELETE /api/workspaces/:workspaceId/tables/:tableId` | 必需 | 无（仅 L0 REST 开放，MCP 永不暴露；锁态 `423 HUB_LOCKED`；不存在返回 `404 TABLE_NOT_FOUND`） | `200` → `{ deleted: true, workspaceId, tableId }` |
| `GET /api/workspaces/:workspaceId/tables/:tableId/rows` | 必需 | Query: `?statusId=&semantic=&filterKey=&filterValue=&q=&groupBy=`（`groupBy` 支持 `status` 或任意 `single_select` 列 key） | `200` → `{ workspaceId, table, rows: ProjectTableRowView[], groups? }`（含实时聚合 `linkedTasksSummary`） |
| `POST /api/workspaces/:workspaceId/tables/:tableId/rows` | 必需 | `{ title, description?, statusId?, cells?, ownerBotId?, ownerName?, blackboardRefs?, externalRef?, notifyReview? }`（每表上限 500 行超限 `409 CONFLICT`；`notifyReview=true` 且进入 `review` 语义态时自动推送 Action Queue 待验收卡片） | `201` → `{ table, row: ProjectTableRowView, created: true, actionItem? }` |
| `GET /api/workspaces/:workspaceId/tables/:tableId/rows/:rowId` | 必需 | 无（不存在返回 `404 TABLE_ROW_NOT_FOUND`） | `200` → `{ workspaceId, table, row: ProjectTableRowView, linkedTasks }` |
| `PATCH /api/workspaces/:workspaceId/tables/:tableId/rows/:rowId` | 必需 | 局部更新 `title`/`description`/`statusId`/`cells`（`null` 清空单元格）/`ownerBotId`/`ownerName`/`blackboardRefs`/`externalRef`/`notifyReview`/`reviewComment`（<=2000 字符）；L0 将 `review` 行切为 `done` 时自动归档同 `tableRef` 的活跃 `review` 卡片，退回 `active` 时原子写评论、归档旧审阅卡并向 `ownerBotId`（兜底 L1 leader）发 `assign` 邮件自动唤醒 | `200` → `{ table, row: ProjectTableRowView, created: false, actionItem?, comment?, archivedActionIds?, reviewWake? }` |
| `POST /api/workspaces/:workspaceId/tables/:tableId/rows/:rowId/comments` | 必需 | `{ text: string (<=2000) }`（每行保留最新 100 条评论） | `201` → `{ table, row: ProjectTableRowView, comment: ProjectRowComment }` |
| `DELETE /api/workspaces/:workspaceId/tables/:tableId/rows/:rowId` | 必需 | 无（仅 L0 REST 开放，MCP 永不暴露；不存在返回 `404 TABLE_ROW_NOT_FOUND`） | `200` → `{ deleted: true, workspaceId, tableId, rowId }` |
| `GET /api/workspaces/:workspaceId/announcements` | 必需 | Query: `?includeExpired=true`（可选，默认仅返回未过期活跃公告） | `200` → `{ workspaceId, announcements: WorkspaceAnnouncementRecord[] }` |
| `PUT /api/workspaces/:workspaceId/announcements/:key` | 必需 | `{ title: string (<=120), body: string (<=1500), pinnedForNewBots?: boolean, blackboardRefs?: string[], expiresAt?: string \| null, autoWake?: boolean }`（支持含 `/` 的 key；每项目活跃 `pinnedForNewBots` 最多 5 条、总活跃最多 20 条，超限 `409 CONFLICT`；锁态 `423 HUB_LOCKED`） | `200` → `{ announcement: WorkspaceAnnouncementRecord, wakeScheduledCount: number }` |
| `DELETE /api/workspaces/:workspaceId/announcements/:key` | 必需 | 无（锁态 `423 HUB_LOCKED`，不存在返回 `404 ANNOUNCEMENT_NOT_FOUND`） | `200` → `{ deleted: true, workspaceId, key }` |
| `GET /api/settings/quiet-hours` | 必需 | 无 | `200` → `{ quietHours: { enabled, startHour, endHour, timezoneOffsetMinutes } }` |
| `PUT /api/settings/quiet-hours` | 必需 | `{ enabled: boolean, startHour: 0..23, endHour: 0..23, timezoneOffsetMinutes?: -720..840 }` | `200` → `{ quietHours: QuietHoursConfig }` |
| `GET /api/settings/scout` | 必需 | Query: `?probe=true`（可选主动探活各 Provider `/models`） | `200` → `{ scout: RedactedScoutConfig, status: ScoutStatusView }`（含 `status.reposDir` 外部开源调研专用白名单目录，默认 `/tmp/hub-scout-repos`，严禁返回明文 `apiKey`） |
| `PUT /api/settings/scout` | 必需 | `Partial<ScoutConfig>`（省略或传 `"***"` 保留旧 `apiKey`，保存后热更新信号量与租约池上限） | `200` → `{ scout: RedactedScoutConfig, status: ScoutStatusView }` |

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
| `POST /api/bots/tasks` | `{ callerBotId?, title, assignee, description?, acceptance?, tableRef?, parentTaskId?, blockedBy?: string[], guidedDirs?, notifyAssignee? }`（`blockedBy` 校验同项目存在且 DFS 无环，含未完成前置时初始状态为 `blocked` 并延迟唤醒） | `201` → `{ task, mailResult? }` |
| `PATCH /api/bots/tasks/:taskId` | `{ status?, resultSummary?, acceptance?, blockedBy?: string[], guidedDirs? }`（推至 `completed` 时自动解锁依赖全完成的同项目 `blocked` 下游任务并派单唤醒） | `200` → `{ task: SwarmTaskRecord }` |
| `GET /api/bots/:botId/mailbox` | Query: `?status=all\|unread\|read&limit=50` | `200` → `{ unreadCount, messages: BotMailboxMessage[] }` |
| `POST /api/bots/:botId/mailbox/send` | `{ to, body, kind?: "assign" \| "report" \| "ask" \| "notice" \| "proposal", deliveryMode?: "wakeup" \| "passive", subject?, taskId?, guidedDirs?, autoWake? }`（`passive` 静默入箱不唤醒空闲 Bot，随下次正常回合搭车注入；命中活跃 `wait_mailbox` waiter 时直投并返回 `delivered_to_active_waiter`） | `201` → `{ message, autoWakeScheduled, wakeSkippedReason? }` |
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
| `POST /api/bots/:botId/escalate` | `{ messageId?, subject?, summary?, deliveryMode?: "wakeup" \| "passive" }`（`messageId` 与 `summary` 至少填一个；将非 L1 Bot 的直聊结论以 `kind="proposal"` 确定性转报至直属活跃上级，锁定时 `423 HUB_LOCKED`，L1 或无活跃上级返回 `400 VALIDATION_ERROR`） | `201` → `{ mail, delivered, waking, superiorBotId, superiorBotName, superiorTier, chain }` |
| `POST /api/bots/:botId/media` | `multipart/form-data`（`file` 字段）或 `application/json`（`{ dataUrl, name? }`）；严格魔数校验 PNG/JPEG/WebP/GIF（禁 SVG，≤ 8MB），`0700/0600` 落盘至 `<HUB_DIR>/bots/:botId/media/` | `201` → `{ image: BotMessageImage }` |
| `GET /api/bots/:botId/media/:fileName` | 统一鉴权（Cookie 或 Bearer），严格文件名正则与 `assertRealPathInsideDir` 防穿越，缺失返回 `404 MEDIA_NOT_FOUND` | `200` → 图片二进制流（`nosniff`、`CSP: default-src 'none'`、`private` 缓存） |
| `GET /api/bots/:botId/queue` | 无 | `200` → `{ items: BotQueuedMessageRecord[], pausedReason: "interrupted" \| "failed" \| null }` |
| `POST /api/bots/:botId/queue` | `{ text?: string, deliveryMode?: "queue" \| "steer", directPolicy?: "report_first" \| "direct_execute", images?: BotMessageImageInputRef[] }`（运行中默认入队；`steer` 立即插队并中断当前轮；`images` 最多 4 张，支持纯图消息） | `201` → `{ queued: boolean, item?, items, pausedReason }` |
| `DELETE /api/bots/:botId/queue` | 无（清空待发队列） | `200` → `{ clearedCount: number, items: [], pausedReason: null }` |
| `DELETE /api/bots/:botId/queue/:queueId` | 无（撤回单条排队消息） | `200` → `{ removed: boolean, items, pausedReason }` |
| `POST /api/bots/:botId/queue/resume` | 无（恢复因中断/失败暂停的队列） | `200` → `{ items, pausedReason }` |
| `POST /api/bots/:botId/queue/:queueId/send-now` | 无（将指定排队项提至队首并立即插队发送） | `200` → `{ dispatched: boolean, items, pausedReason }` |
| `POST /api/bots/:botId/collaborate` | `{ toBotId, goal, mode?: "consult" \| "delegate_edit", scopedDirs?, acceptance? }` | `200` → `{ collaboration: PeerBotCollabResult }` |
| `GET /api/bots/:botId/messages` | Query: `?limit=200` | `200` → `{ messages: BotMessageRecord[] }`（单 Bot 统一连续时间线，含向后兼容 `blocks[]`、`turnMeta` 及 `eventKind`/`wakeSource`/`threadTaskId`/`sourceMeta` 来源分级元数据） |
| `GET /api/bots/:botId/logs` | Query: `?level=&module=&limit=100` | `200` → `{ logs: LogRecord[] }` |
| `POST /api/bots/:botId/test-message` | `{ text?: string, directPolicy?: "report_first" \| "direct_execute", images?: BotMessageImageInputRef[] }`（支持纯图消息，最多 4 张） | `200` → `{ reply, sessionId?, stopReason? }` |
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

### 3.4 定时提醒与定时唤醒调度 (`/api/timers`)

持久化于 `<HUB_BOT_DIR>/state/timers.json`（`0600` 原子写入），支持零 Token 微信文本提醒（`notify_user`）与同项目 Bot 唤醒（`wake_bot`）。

| 方法与路径 | 请求参数 / Body | 状态码与 Response `data` |
| :--- | :--- | :--- |
| `GET /api/timers` | Query: `?workspaceId=&scope=personal\|workspace&status=scheduled\|firing\|completed\|cancelled\|expired\|failed` | `200` → `{ timers: ScheduledTimerRecord[] }` |
| `POST /api/timers` | `{ title, message?, kind?: "notify_user" \| "wake_bot", scope?: "personal" \| "workspace", workspaceId?, targetBotId?, fireAt? \| delayMinutes?, repeatRule?: "none" \| "daily" \| "weekdays" \| "weekly", urgent?: boolean, linkedTodoId? }`（`fireAt` ISO 时间与正数 `delayMinutes` 二选一；夜间免打扰窗口内非 `urgent` 的 `notify_user` 自动顺延至 `endHour:00`） | `201` → `{ timer: ScheduledTimerRecord }` |
| `PATCH /api/timers/:timerId` | `{ title?, message?, fireAt? \| delayMinutes?, repeatRule?, status?, urgent?, targetBotId?, linkedTodoId? }`（不存在返回 `404 TIMER_NOT_FOUND`） | `200` → `{ timer: ScheduledTimerRecord }` |
| `DELETE /api/timers/:timerId` | 无（不存在返回 `404 TIMER_NOT_FOUND`） | `200` → `{ deleted: true, timerId }` |

### 3.5 L0「待我处理」Action Queue (`/api/actions`)

按顶层项目物理隔离存储于 `<HUB_BOT_DIR>/state/workspaces/<workspaceId>/actions.json`（`0600` 原子写入），支持决策/审阅/知会分类、星标/稍后/归档、原地回复并自动唤醒发件 Bot。

| 方法与路径 | 请求参数 / Body | 状态码与 Response `data` |
| :--- | :--- | :--- |
| `GET /api/actions` | Query: `?workspaceId=&category=decision\|review\|notice&status=unread\|read\|archived\|snoozed\|all&includeSnoozed=true\|false&starred=true\|false&q=&limit=50&offset=0`（省略 `status` 默认隐藏 `archived` 与未到期 `snoozed`；查询前自动将到期 `snoozedUntil <= now` 条目浮起标为 `unread`） | `200` → `{ workspaceId, items: ActionItemRecord[], total, counts: { all, unread, decision, review, notice, archived, starred, snoozed } }` |
| `GET /api/actions/:actionId` | Query: `?workspaceId=`（不存在返回 `404 ACTION_NOT_FOUND`） | `200` → `{ item: ActionItemRecord }` |
| `PATCH /api/actions/:actionId` | `{ status?: "unread" \| "read" \| "archived", starred?: boolean, snoozedUntil?: string \| null }` | `200` → `{ item: ActionItemRecord }` |
| `POST /api/actions/:actionId/reply` | `{ text, archive?: boolean, channel?: "desktop" \| "wechat" \| "bot" }`（锁定时返回 `423 HUB_LOCKED`；默认 `archive=true` 并异步唤醒 `fromBotId` 且在 `<human_action_reply>` 中附带 `table_id`/`row_id`/`row_code`；若为 `category=review` 且带 `tableRef`，精确快捷回复 `通过验收` 或 `退回修改`（含 `退回修改：...`）将自动同步对应多维表行状态并写入留痕评论，自由文本不误改状态） | `200` → `{ item, reply, wakeDispatched, wakeSkippedReason? }` |
| `DELETE /api/actions/:actionId` | Query: `?workspaceId=`（不存在返回 `404 ACTION_NOT_FOUND`） | `200` → `{ deleted: true, actionId }` |

### 3.6 本地轻清单：我的一天与自动四象限 (`/api/todos`)

物理分文件硬隔离：个人待办 `<HUB_BOT_DIR>/state/todos/personal.json`（`workspaceId` 恒为空），项目待办 `<HUB_BOT_DIR>/state/todos/ws-<workspaceId>.json`（`0600` 原子写入）。L2/L3（`lead`/`worker`）调用 MCP 严禁读写 `personal` 作用域（`403 FORBIDDEN`）。

| 方法与路径 | 请求参数 / Body | 状态码与 Response `data` |
| :--- | :--- | :--- |
| `GET /api/todos` | Query: `?view=all\|my-day\|quadrant&scope=all\|personal\|workspace&workspaceId=&date=YYYY-MM-DD&status=open\|done&starred=true\|false` | `200` → `view=all`: `{ view, todos }`；`view=my-day`: `{ view, date, scope, open, completed, suggestions, counts }`；`view=quadrant`: `{ view, scope, q1_do_now, q2_schedule, q3_delegated, q4_later, counts }`（`scope=personal` 时绝不混入项目 Action/Task） |
| `POST /api/todos` | `{ title, scope?: "personal" \| "workspace", workspaceId?, notes?, steps?, myDayDate?, starred?, dueAt?, remindAt?, repeatRule?, urgent?, important?, source?, linkedBotId?, linkedTaskId?, createTimer?: boolean }`（`createTimer=true` 须提供 `remindAt` 并自动联动创建 `notify_user` 定时提醒） | `201` → `{ todo: TodoItemRecord }` |
| `PATCH /api/todos/:todoId` | `{ title?, notes?, steps?, status?: "open" \| "done", myDayDate?, starred?, dueAt?, remindAt?, repeatRule?, urgent?, important?, linkedBotId?, linkedTaskId? }`（不存在返回 `404 TODO_NOT_FOUND`） | `200` → `{ todo: TodoItemRecord }` |
| `DELETE /api/todos/:todoId` | 无（不存在返回 `404 TODO_NOT_FOUND`） | `200` → `{ deleted: true, todoId }` |

### 3.7 仿生分层 Bot 长期记忆 (`/api/bots/:botId/memory`, `HUB-11`)

完全由宿主自控持久化于 `<HUB_BOT_DIR>/state/bots/<botId>/memory/`（`0700/0600` 原子写，`SOUL.md` / `memory-state.json` / `MEMORY.md` / Archive-First `archive.md` / `history.json` / `journal/YYYY-MM-DD.md`）。写接口受 `423 HUB_LOCKED` 保护，明文密钥与不可见控制字符自动拒存；删除/遗忘自动记录负样本防睡眠复生。

| 方法与路径 | 请求参数 / Body | 状态码与 Response `data` |
| :--- | :--- | :--- |
| `GET /api/bots/:botId/memory` | 无（纯只读，零建目录） | `200` → `BotMemorySnapshot`（含 `soul`、`activeFacts`、`archivedFacts`、`recentJournals`、`history`、`sleep` 与 `stats`） |
| `PUT /api/bots/:botId/memory/soul` | `{ soul: string }`（`<= 4000` 字） | `200` → `{ snapshot: BotMemorySnapshot }` |
| `POST /api/bots/:botId/memory/facts` | `{ text: string (1..500), pinned?: boolean }`（手动添加自动清除同文本负样本；返回最多 2 条词面相近提醒 `similarFacts`） | `201` → `{ fact: BotMemoryFactView, deduplicated: boolean, similarFacts?, snapshot: BotMemorySnapshot }` |
| `PATCH /api/bots/:botId/memory/facts/:factId` | `{ text?: string, pinned?: boolean }`（不存在返回 `404 MEMORY_NOT_FOUND`） | `200` → `{ fact: BotMemoryFactView, snapshot: BotMemorySnapshot }` |
| `DELETE /api/bots/:botId/memory/facts/:factId` | Query: `?permanent=true`（可选，仅对已归档条目彻底清除；默认软归档 `forgotten` 并记负样本） | `200` → `{ snapshot: BotMemorySnapshot }` |
| `POST /api/bots/:botId/memory/facts/:factId/revive` | 无（复活冷归档并刷新半衰期阶梯，同时清除同文本负样本） | `200` → `{ fact: BotMemoryFactView, snapshot: BotMemorySnapshot }` |
| `POST /api/bots/:botId/memory/journal` | `{ entry: string (<=500) }`（自动剥离隐形字符并脱敏，单日上限 200 行） | `201` → `{ date, entry, snapshot: BotMemorySnapshot }` |
| `POST /api/bots/:botId/memory/sleep` | `{ force?: boolean }`（默认 `force: true`；复用 `hub-scout` 合规模型与 `localOnly` 边界，不满足自动降级 `decay_only`，内置 25% 熔断与 `pinned`/`source=user` 保护） | `200` → `{ report: BotMemorySleepReport, snapshot: BotMemorySnapshot }` |
| `POST /api/bots/:botId/memory/history/:historyId/undo` | 无（原子恢复 `soul` / `facts` / `rejectedEntries` / 睡眠水位） | `200` → `{ undoneId, snapshot: BotMemorySnapshot }` |

### 3.8 上下文清理、`/new` 规范交接文档与 `/compact` (`/api/bots/:botId/context/*` & `/handoffs`, `HUB-12`)

规范交接文档持久化于 `<HUB_BOT_DIR>/state/bots/<botId>/handoffs/`（`0700/0600` 原子写，`index.json` 最近 30 条 + `<handoffId>.md`）。写接口受 `423 HUB_LOCKED` 与回合执行中 `409 CONFLICT` 保护。

| 方法与路径 | 请求参数 / Body | 状态码与 Response `data` |
| :--- | :--- | :--- |
| `POST /api/bots/:botId/context/new` | `{ mode?: "handoff" \| "clean", note?: string (<=2000) }`（默认 `handoff`；生成 7 段规范交接文档 + 确定性文件/任务块、联动 `HUB-11` 日记、清底层 `sessionId` 与记忆指纹、追加时间线分隔消息并广播 `context_reset`） | `200` → `{ handoff?: BotHandoffRecord, message: BotMessageRecord, bot: BotRuntimeView }` |
| `POST /api/bots/:botId/context/compact` | `{ instructions?: string (<=2000) }`（按底层适配器真实能力透传 `/compact`；不支持框架如 Claude/Codex 非交互模式诚实返回 `compacted: false` 与 `unsupportedReason`；成功即清零记忆指纹防压缩失忆） | `200` → `{ compacted: boolean, reply: string, unsupportedReason?: string, bot: BotRuntimeView }` |
| `GET /api/bots/:botId/handoffs` | Query: `?limit=20`（纯只读，零建目录） | `200` → `{ botId, pendingHandoffId?, handoffs: BotHandoffSummary[] }` |
| `GET /api/bots/:botId/handoffs/:handoffId` | 无（不存在返回 `404 HANDOFF_NOT_FOUND`） | `200` → `{ handoff: BotHandoffRecord }` |

### 3.9 语音合成引擎（TTS）配置与朗读 (`/api/settings/tts` & `/api/tts/*`, `HUB-13`)

配置原子持久化于 `<HUB_BOT_DIR>/tts-config.json`（`0600` 权限，纯只读绝不自动创建；`apiKey` 永远脱敏为 `hasApiKey` + `apiKeyPreview`）。支持阿里云百炼 DashScope `SpeechSynthesizer`（自动从 `/compatible-mode/v1` 推导，SSE base64 拼接）与标准 OpenAI `/audio/speech` 双协议，向下兼容旧 `HUB_BOT_TTS_HOOK`。

| 方法与路径 | 请求参数 / Body | 状态码与 Response `data` / Body |
| :--- | :--- | :--- |
| `GET /api/settings/tts` | 无（纯只读，零建文件） | `200` → `{ tts: RedactedTtsConfig, presets: TtsVoicePreset[], ready: boolean, fallbackHookConfigured: boolean }` |
| `PUT /api/settings/tts` | `{ enabled?, providerType?: "dashscope" \| "openai", baseUrl?, apiKey?, clearApiKey?, model?, voice?, speechRate? (0.5..2.0), sampleRate?, requestTimeoutSeconds? }`（`423 HUB_LOCKED` 保护；`apiKey` 留空/省略保留既有密钥，保存时清空服务端 LRU 缓存） | `200` → `{ tts: RedactedTtsConfig, presets, ready, fallbackHookConfigured }` |
| `POST /api/tts/speak` | `{ text (1..6000), voice?, speechRate? }`（内置 Markdown 清洗、≤450 字自然句分段拼接与 40 条/32MB LRU 缓存；未配置返回 `503 TTS_NOT_CONFIGURED`，上游失败返回 `502 TTS_UPSTREAM_ERROR`） | `200` → `audio/mpeg` 二进制流（附 `X-Request-Id`、`X-TTS-Cached: 0\|1`、`X-TTS-Voice`、`Content-Length`、`Cache-Control`） |
| `POST /api/tts/test` | `{ text?, voice?, speechRate? }`（可选空体，默认试听句，`skipCache: true` 直连验证上游连通性） | `200` → `audio/mpeg` 二进制流（`Cache-Control: no-store`） |

## 4. SSE、WebSocket 与 Streamable HTTP MCP 协议

1. **对话 SSE (`POST /api/bots/:botId/chat/stream`)**：
   - Body `{ text?, directPolicy?: "report_first" | "direct_execute", images?: BotMessageImageInputRef[] }`（支持纯图消息，最多 4 张）；前置校验失败返回 JSON `ApiErrorEnvelope`；成功建立流返回 `text/event-stream` + `X-Request-Id`。
   - `data: <JSON>\n\n` 事件帧：`start` → `reasoning_delta` / `delta` / `tool_start` / `tool_end` / `approval_request` → `done` / `error`。
2. **全局实时事件流 SSE (`GET /api/events`)**：
   - 走统一鉴权（Bearer Token / Dashboard Cookie），支持可选 `?workspaceId=<id>` 按项目过滤（指定 `workspaceId` 时仅下发该项目事件以及 `scope === "personal"` 全局事件）。
   - 返回 `text/event-stream; charset=utf-8` + `Cache-Control: no-cache` + `X-Request-Id`；建连即推送首帧 `connected`，内置心跳注释 `: ping\n\n`（25s），断连自动清理订阅与定时器。
   - 事件帧 `HubGlobalEvent`：`connected`、`action_updated`（`pushed | updated | replied | deleted | snooze_resurfaced`）、`todo_updated`（`created | updated | deleted`）、`timer_updated`（`created | updated | fired | cancelled | deleted | deferred`）、`workspace_updated`（`created | updated | deleted`）。
3. **Per-Bot WebSocket (`GET /ws?bot=:botId`)**：
   - 握手前校验鉴权与 `botId`（失败返回 401/400/404 `ApiErrorEnvelope`）。
   - 下行帧（内置 60ms 后端 delta 合批与单调递增 `seq`）：`connected`（含进行中回合 `activeTurn` 含 `turnId`/`startedAt`/`blocks`/`stopping` 与 `queuedMessages`/`queuePausedReason`/`seq` 恢复快照）、`turn_start`、`reasoning_delta`、`delta`、`tool_start`、`tool_update`、`tool_end`、`turn_stopping`、`turn_end`（`botMessage` 附带向后兼容有序 `blocks[]` 与 `turnMeta`）、`queue_updated`、`project_switched`、`mailbox_updated`、`memory_updated`、`context_usage`、`context_reset`、`error`、`pong`。
   - 上行帧：`{ type: "ping" }`、`{ type: "send", text?, deliveryMode?: "queue" | "steer", directPolicy?: "report_first" | "direct_execute", images?: BotMessageImageInputRef[] }`、`{ type: "interrupt" }`、`{ type: "queue_cancel", queueId }`、`{ type: "queue_clear" }`、`{ type: "queue_resume" }`、`{ type: "queue_send_now", queueId }`。
4. **Per-Bot Streamable HTTP MCP (`POST /mcp/bots/:botId`, 协议版本 `2025-03-26`)**：
   - 鉴权：`Authorization: Bearer <api-token>`。
   - JSON-RPC Notification（无 `id`）返回 `202 Accepted`；标准请求（`initialize` / `ping` / `tools/list` / `tools/call`）返回 `200 application/json`；`DELETE` 返回 `204`；`GET` 返回 `405`。
