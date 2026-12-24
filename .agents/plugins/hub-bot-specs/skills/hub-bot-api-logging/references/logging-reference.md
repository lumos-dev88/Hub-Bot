# Hub-Bot 结构化日志规范参考 (`core/logger.ts` & `hub-bot logs`)

## 1. `LogRecord` JSONL Schema

`<HUB_BOT_DIR>/hub.log`（权限 `0600`，1 MB × 3 自动轮转）每行均为一条合法 JSON 对象：

| 字段名 | 类型 | 必选 | 说明 |
| :--- | :--- | :---: | :--- |
| `ts` | `string` | 是 | ISO-8601 UTC 时间戳（如 `"2026-12-24T05:04:18.844Z"`） |
| `level` | `"debug" \| "info" \| "warn" \| "error"` | 是 | 日志级别（权重：`debug=10`、`info=20`、`warn=30`、`error=40`） |
| `module` | `string` | 是 | 模块名（`"hub"`、`"http"`、`"bots"`、`"adapter"`、`"wechat"`、`"dingtalk"`、`"feishu"`、`"devtailor"`、`"mcp"`） |
| `msg` | `string` | 是 | 脱敏后的主消息（上限 1000 字符） |
| `requestId` | `string` | 否 | 关联 HTTP 请求 `X-Request-Id` |
| `botId` | `string` | 否 | 关联 Bot ID |
| `projectId` | `string` | 否 | 关联项目工作区 ID |
| `channel` | `string` | 否 | 关联消息渠道（`"wechat"` / `"dingtalk"` / `"feishu"` / `"devtailor"` / `"dashboard"`） |
| `turnId` | `string` | 否 | 关联对话轮次 ID |
| `durationMs` | `number` | 否 | HTTP 请求或回合执行耗时（毫秒） |
| `status` | `number` | 否 | HTTP 响应状态码 |

## 2. 双层自动脱敏规则

1. **对象键名拦截 (`sanitizeMetaValue`)**：
   - 元数据对象中键名匹配 `/secret|password|token|authorization|apikey|api_key/i` 且值为字符串时，强制替换为 `"<REDACTED>"`（最大递归深度 3 层，数组最多保留 20 项）。
2. **字符串正则擦除 (`redactSensitiveText`)**：
   - 类 Bot Token（`\b\d{8,10}:[A-Za-z0-9_-]{30,}\b`）→ `"<REDACTED_TOKEN>"`
   - Bearer 凭证（`Bearer\s+[A-Za-z0-9_.\-]+`）→ `"Bearer <REDACTED>"`
   - 内嵌 JSON 敏感字段（`"(token|api_key|apikey|secret|clientSecret|appSecret|password|authorization|access_token|bot_token)"\s*:\s*"[^"]*"`）→ `"$1":"<REDACTED>"`
   - API / 设备密钥前缀（`\b(sk|pk|dtk)[-_][A-Za-z0-9_\-]{16,}\b`）→ `"<REDACTED_KEY>"`

## 3. 环境变量

| 环境变量 | 可选值 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `HUB_BOT_LOG_LEVEL` | `debug` \| `info` \| `warn` \| `error` | `info` | 全局最低日志级别（兼容 `LOG_LEVEL`）；`/health` 与静态资源访问为 `debug` 级 |
| `HUB_BOT_LOG_FORMAT` | `pretty` \| `json` | `pretty` | 控制 `stderr` 输出格式；磁盘 `hub.log` 恒为严格 JSON Lines |
| `HUB_BOT_SILENT_STDERR` | `"1"` | 未设置 | 单测静默开关（仅关闭 `stderr` 打印，不影响内存缓冲区与磁盘 JSONL） |

## 4. 在线/离线排障命令示例

`hub-bot logs` 优先请求在线 `GET /api/logs`；当 Hub 未运行或离线时自动回退读取本地 `<HUB_BOT_DIR>/hub.log` JSONL 尾部并执行完全相同的过滤规则：

```bash
# 查看最近 100 条结构化日志
hub-bot logs

# 按 Bot、模块与最低级别过滤
hub-bot logs --bot bot-alpha --module wechat --level warn --limit 50

# 输出原始 JSON Lines 并用 jq 按 requestId 追踪单次请求全链路
hub-bot logs --limit 200 --json | jq 'select(.requestId == "req_my13k8m3_4db2d0")'
```
