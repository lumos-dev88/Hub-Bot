# DevTailor 通道（devtailor-hub）

本项目是 forge-hub（MIT）的二开版本。目标：把 DevTailor Chrome 扩展原来依赖的独立 Bridge（`DOM-Review/devtailor-bridge`，Node/TS）并进 Hub，作为名为 `devtailor` 的通道，让 Hub 成为唯一常驻进程。阶段 1：通道骨架 + 守卫 + SSE + 浏览器动作路由。阶段 2：review/reply/cancel 与浏览器工具经 hub-client 打通（见「阶段 2」）。

## 通道设计

- Hub loader 只加载 `hub-server/channels/*.ts` 顶层文件，所以入口是 `channels/devtailor.ts`（`export default createDevTailorPlugin()`），实现拆在 `channels/devtailor/`：
  - `guard.ts`：统一守卫（Host / Origin / 客户端头 / 拒绝日志）。
  - `server.ts`：`DevTailorServer`，HTTP/SSE，路由 `GET /events?clientId=`、`POST /activate`、`GET /health`、`POST /browser-action-result`、`POST /review`。
  - `browser-action-router.ts` / `browser-action-types.ts` / `browser-tool-definitions.ts`：自 Bridge 移植（router 的日志改为注入的 logger）。
  - `browser-tools.ts`：`listBrowserTools()` / `createBrowserTools({run})`，把 19 个浏览器工具包成 MCP 形状（name/description/inputSchema + `call`），供后续挂到 hub-client。
  - `plugin.ts`：`createDevTailorPlugin({port})`，`start` 起 server，`send` 走回复路径。
- 监听 `127.0.0.1:34781`（扩展写死）。`DEVTAILOR_PORT` 仅测试/调试覆盖；测试用 `port: 0`（随机端口）。端口被占用（例如独立 Bridge 还在跑）时抛 `ChannelStartSkipError`，通道跳过，**不杀占用者**。
- 入站：`POST /review` → `hub.pushMessage({channel:"devtailor", from:"devtailor:<client_id>", fromId:<client_id>, content, raw:{kind:"review", turn_id, page_url, client_id}})`，响应 202 `{ok, queued, queueDepth, turnId}`。`turn_id` 12 位十六进制。
- 出站（`hub_reply` → `plugin.send`）：`to` = client_id；`raw.turn_id` 缺省取该 client 最近进行中的轮次；默认 `final=true`（`raw.final === false` 保持轮次打开）。SSE 发 `stream`（`delta`、`turnId`）和唯一一次 `done`（`reason: end_turn`）。只支持 `text`。
- 日志：hub-server 内用 `hub.log`（→ hub.log），通道内不 `console.log`。hub-client 是 MCP stdio 进程，stdout 是协议通道，**hub-client 内不得向 stdout 打印**（阶段 2 已改 hub-client，日志只走 stderr）。

## 守卫规则（逐条保留，不要放宽）

1. 只绑 `127.0.0.1`。
2. Host 必须是 `127.0.0.1:<port>` 或 `localhost:<port>`，否则 403（防 DNS rebinding）。
3. 除 `GET|OPTIONS /health` 外，所有路由要求 `Origin` 以 `chrome-extension://` 开头且 id 为 `[a-z0-9]+`；`DEVTAILOR_EXTENSION_ID` 设置后只放行该 id。
4. 无 Origin 的请求只有带合法 `X-DevTailor-Client: <chrome.runtime.id>`（`[a-z0-9]+`，受 `DEVTAILOR_EXTENSION_ID` 约束）才受信（Chrome service worker 的 GET 不带 Origin）。带网页 Origin 的请求不会因为带这个头而放行；预检带网页 Origin 被拒。不要删这个头。
5. 不返回 `Access-Control-Allow-Origin: *`；仅合法 Origin 时回显该 Origin 并带 `Vary: Origin`。被拒请求不带 CORS 头。OPTIONS 预检同样先过守卫。
6. 被拒请求日志一行：`[Guard] <时间> denied <METHOD> <path> reason=<原因> origin=<scheme://host>`，不含 body、query、token。
7. `GET /health`：无 Origin / 非法 Origin 只返回 `{ok, protocolVersion}`；受信才额外返回 `hubInstanceId/activeClientId/isProcessing`。不返回 pid、路径、会话标题。
8. 不要新增 `POST /browser-tool` 之类无审批执行通道；浏览器动作只能经 `BrowserActionRouter`（SSE `browser_action` → `POST /browser-action-result`）。
9. 守卫在路由分发最前面，新路由自动受保护；不要为调试放开校验；扩展侧请求必须继续走 service worker 代理。
10. 测试里不得启用 wechat 通道，`FORGE_HUB_DIR` 用临时目录（`test-setup.ts` 已处理），端口随机。

## 与原 Bridge 的差异

- 没有 `/agent-status` 守卫例外（hook 上报路由未迁移，因此「无 Origin 也可访问」的例外一律不存在，比 Bridge 更严）。
- `/health` 受信字段不同：无 projectId/projectName/agentKey 等（Hub 没有“项目”概念），改为 `hubInstanceId`。
- `/review` 不做队列/串行/持久化/截图落盘；只拼最小文本（页面 URL、用户意图、选中元素 selector/annotation/text），然后转成 Hub 内部消息。每 client 最多 10 个未完成轮次（429）。
- `/activate` 不关联 projectId/sessionId。
- 浏览器工具结果里的 `data:image/...` 一律替换为占位说明（Bridge 会转成 MCP image 内容并落盘）。
- BrowserActionRouter 日志注入（原来写 stderr）。
- 响应头合并方式不同但语义一致（CORS/Vary 通过 `setHeader` 在所有响应上生效）。

## 阶段 2：review / reply / 浏览器工具

- **入站放行（固定 sender）**：Hub 的 allowlist 校验（hub.ts）未改。devtailor 所有入站统一 `fromId = "devtailor-local"`（`from = "DevTailor"`），真实 client_id 放 `raw.client_id`。通道 `start` 时 `ensureDevTailorAllowlist` 通过 `hub.getState/setState` 把该 id 写进 `state/devtailor/allowlist.json`（已存在不重复写，保留其它条目和字段）。理由：不绕过白名单、不放宽 hub.ts，授权范围只限本通道自己的 allowlist；扩展只连回环端口且有守卫，回环信任由守卫保证。
- **meta 透传**：hub-client 在 `hub_channel=devtailor` 的通知里把 `raw.kind / turn_id / page_url / client_id`（字符串）放进 channel meta。`kind` 为 `review` 或 `cancel`。
- **router**：`route()` 对 devtailor 跳过 @mention 解析（review 文本里的 `@xxx` 不当路由），按无 @ 广播给订阅实例。
- **/cancel**：扩展 `POST /cancel {clientId}` → 结束该 client 最近进行中轮次（SSE `tool_status canceled` + `done reason=cancelled`），并推 `kind=cancel` 通知（content 固定文案）。无进行中轮次返回 `{ok, canceled:false, reason:"not_running"}`，不推通知。
- **reply 工具**（hub-client 新增，语义同 Bridge）：`reply(turn_id?, text?, final?)`；段间补空行；只有 `final:true` 才发唯一一次 `done`；缺省 turn 为最近进行中轮次；已结束/未知/无进行中/text 与 final 都缺失 → `isError` 文本，不抛。
- **浏览器工具**：hub-client 暴露 `reply` + 19 个浏览器工具（名字不变）。工具列表由 hub-server `GET /devtailor/tools` 提供（hub-client 是单独拷贝部署，不能 import hub-server；首次拉取成功后缓存）。调用链：hub-client → `POST /devtailor/tool`（9900，同 Hub token 鉴权，不开新端口）→ `plugin.browserTools().call` → `server.runBrowserAction` → SSE → `POST /browser-action-result`。`POST /devtailor/reply` 同理。Hub 锁定时两者都拒绝。无接管 tab → `NO_ACTIVE_TAB` + hint。34781 上仍没有 `/browser-tool`，守卫规则 8 不变（这里是 9900 上的鉴权内部接口）。
- **微信 turn 调浏览器工具**：工具调用不看 turn 来源，全开。结果回微信仍用 `hub_reply`，截图用 `hub_send_file`。约定：回微信只给简短结论，不要把整页 snapshot / 元素详情塞回微信（不强制截断，靠 instructions 约束）。
- **截图**：`data:image/...` 在文本里仍是占位说明，另落盘 `<FORGE_HUB_DIR>/devtailor/images/shot-<ts>-<n>.<ext>` 并在占位里给路径；文件名只含 `[A-Za-z0-9_-]`，校验解析后路径在目录内，png/jpeg/webp/gif，单张 ≤8MB，单次结果最多 8 张。
- `plugin.send`（`hub_reply` 到 devtailor）：`to = devtailor-local` 表示全局最近进行中轮次；`isNativeId` 认该固定 id。正常回复请用 `reply` 工具。

## 消息域隔离

devtailor 的内容（元素、selector、outerHTML、截图路径等调试上下文）单独维护，不混入主沟通渠道：

1. 不写 Hub 主历史：`history.ts` 的 `HISTORY_ISOLATED_CHANNELS = {"devtailor"}`，`appendHistory` 对其是 no-op（同时不进搜索索引），hub.ts 入站路径也显式跳过。
2. 不回放：`readRecentHistory` 对其恒返回空，所以 `hub_replay_history`、`/history`、ready 自动回放都拿不到。
3. 不离线排队：hub.ts 的 `enqueueInbound` 对其不入队（队列会明文落盘）。无在线实例时 review 直接丢弃（turn 在内存里，需靠后续阶段的超时/提示兜底）。
4. 不转发其它通道：devtailor 消息只推给订阅的 Claude 实例，Hub 没有跨通道转发。
5. turn 状态只在内存（`DevTailorServer.turns`）；之后若要持久化，用独立 devtailor store，不落主历史。回复用 `reply`，不用 `hub_reply`。
6. 微信 turn 调用浏览器工具后，回微信只给简短结论（见上）。
7. 未覆盖：`/send` 对其它通道仍照常写历史；本隔离只针对 `channel === "devtailor"`。hub.ts 本身没有可单测入口，隔离用 history.ts 层测试覆盖，入队跳过靠代码审查。

## 已迁移 / 尚未迁移

已迁移：守卫、SSE、`/activate`、`/review`、`/cancel`、`/browser-action-result`、BrowserActionRouter、19 个浏览器工具、reply 工具与语义、固定 sender allowlist、meta 透传、截图落盘（占位文字 + 路径）。

尚未迁移：会话持久化/展示会话/`/sessions*`/`/new-session`、元素库实际存储（`/element-targets`）、`/approval-decision` 与 `/question-answer`、权限转发、`/agent-status` + hooks、design docs、入站图片与落盘、完整 prompt builder、回复超时（10 分钟）与 30 秒无响应提示、项目身份与多项目、MCP `image` content（现为占位文字）、`isProcessing` 精确语义、无在线实例时给侧边栏的提示、hub-client 的 meta/工具链端到端自动化测试（hub-client 无 node_modules，仅手工 `bun build` 通过）。

## 已知注意点

- 开发时若本机还跑着独立 Bridge，会占 34781，通道会跳过；两者同时只能一个。
- hub-client 的工具列表来自 Hub；Hub 不可达且无缓存时只有 `reply` 和 hub_* 工具。
