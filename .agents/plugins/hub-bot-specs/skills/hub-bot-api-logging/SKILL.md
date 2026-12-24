---
name: hub-bot-api-logging
description: >-
  Hub-Bot 统一 HTTP API 信封（ApiEnvelope、X-Request-Id、AppError 错误码）、SSE/WebSocket/MCP 协议与结构化 JSONL 日志（createLogger、自动脱敏、hub-bot logs）规范。当新增、修改或审查 Hub-Bot 的服务端路由、前端 API 调用、CLI 接口解包或服务端日志时必须先读取本 Skill。
---

# Hub-Bot HTTP API 与结构化日志规范

在 `packages/hub-server`、`packages/hub-web` 与 `packages/hub-cli` 中新增或修改任何 HTTP 接口、错误处理或日志输出时，必须严格遵循本规范。

## 1. HTTP REST API 开发硬约束

1. **统一信封 (`ApiEnvelope<T>`)**：
   - 除 SSE 流（`POST /api/bots/:botId/chat/stream`）、WebSocket（`GET /ws`）、Streamable HTTP MCP（`/mcp/bots/:botId` JSON-RPC 2.0）与静态资源外，**所有 REST 接口**必须通过 `packages/hub-server/src/core/http.ts` 返回：
     - 成功：`apiOk(requestId, data, init?)` → `{ ok: true, data: T, requestId }`
     - 失败：`apiError(requestId, status, code, message, details?)` 或 `apiErrorFromUnknown(requestId, err)` → `{ ok: false, error: { code, message, details? }, requestId }`
   - **禁止**私自返回 `{ success: true, ... }`、顶层散落字段或纯文本/HTML 404/500（`/api/*` 与 `/mcp/*` 未命中路由必须返回 JSON `404 ROUTE_NOT_FOUND`）。
2. **`X-Request-Id` 全链路透传**：
   - 入口统一使用 `resolveRequestId(req)` 提取合法请求头（`/^[A-Za-z0-9._-]{4,64}$/`）或生成 `req_<ts36>_<6hex>`，所有响应头必须携带 `X-Request-Id`。
3. **类型化异常与单源 Zod v4 入参校验**：
   - 业务层（如 `BotStore`、`BotRuntimeManager`）统一抛出 `AppError`（`AppError.badRequest` / `unauthorized` / `forbidden` / `notFound` / `conflict` / `locked`），严禁用 `err.message.includes("不存在")` 猜测 HTTP 状态码。
   - **单源 Schema 规范（`packages/hub-server/src/core/schema.ts`）**：新增或修改 HTTP 路由 JSON Body 优先使用 `parseBodyWithSchema(req, Schema)`（自动映射为 `400 VALIDATION_ERROR` 并携带 `details.field` 与 `issues`）；新增或修改 MCP 工具必须使用 `defineZodMcpTool({ name, description, schema })` 单源生成 JSON Schema `inputSchema`（自动剥离 `$schema`/`~standard`）与 `parseArgs` 运行时校验，严禁手写双份 JSON Schema 与 `typeof args.x` 散落校验。
4. **跨端契约同步**：
   - `@hub-bot/web`：所有 `fetch` 必须经过 `packages/hub-web/src/lib/auth-api.ts` 的 `unwrapApiResponse<T>(res)` 解包（`401` 自动触发 `HUB_AUTH_EVENT` 并抛出 `HubApiClientError`）。
   - `@hub-bot/cli`：所有接口响应必须经过 `packages/hub-cli/src/doctor.ts` 的 `parseApiEnvelope<T>(status, body)` 解包，错误按 `[error.code] error.message (requestId=...)` 呈现。
   - 接口变更后必须同步更新 `./references/http-api-reference.md` 并补齐三端单测。

## 2. 结构化日志开发硬约束

1. **统一入口 `createLogger`**：
   - 使用 `packages/hub-server/src/core/logger.ts` 的 `createLogger({ module })` 及 `.child({ botId, projectId, channel, turnId, requestId })`，禁止在业务代码中裸写 `console.log`。
2. **三路输出与轮转**：
   - 磁盘 `<HUB_BOT_DIR>/hub.log` 恒为 `0600` 严格 **JSON Lines (`LogRecord`)**，经 `write-queue.ts` 串行队列追加，1 MB × 3 自动轮转（`hub.log.1`~`.3`）。
   - 内存维护 500 条环形缓冲区（重启后为空时自动回退读取磁盘 `hub.log` 尾部），支撑 `GET /api/logs`、`GET /api/bots/:botId/logs` 与 `hub-bot logs`（在线优先 + 离线本地 JSONL 回退）。
   - `stderr` 默认输出可读单行，设 `HUB_BOT_LOG_FORMAT=json` 切换 JSONL；最低级别由 `HUB_BOT_LOG_LEVEL`（默认 `info`）控制。
3. **强制双层脱敏**：
   - 所有消息与 `meta` 对象自动经过 `redactSensitiveText` 与 `sanitizeMetaValue` 脱敏，严禁绕过 logger 直接向文件写入原始请求头或渠道密钥。

## 3. 详细参考手册（按需查阅）

- 全量 REST 端点参数与 `data` 结构、`ApiErrorCode` 字典、SSE/WebSocket 帧定义、`/mcp/bots/:botId` JSON-RPC 2.0 规范：[http-api-reference.md](./references/http-api-reference.md)
- `LogRecord` JSONL Schema、脱敏正则明细、环境变量与 `hub-bot logs` 排障命令示例：[logging-reference.md](./references/logging-reference.md)
