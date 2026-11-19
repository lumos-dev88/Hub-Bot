# DevTailor 通道（devtailor-hub）

本项目是 forge-hub（MIT）的二开版本。目标：把 DevTailor Chrome 扩展原来依赖的独立 Bridge（`DOM-Review/devtailor-bridge`，Node/TS）并进 Hub，作为名为 `devtailor` 的通道，让 Hub 成为唯一常驻进程。**阶段 1 只做：通道骨架 + 守卫 + SSE + 浏览器动作路由。**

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
- 日志：hub-server 内用 `hub.log`（→ hub.log），通道内不 `console.log`。hub-client 是 MCP stdio 进程，stdout 是协议通道，**hub-client 内不得向 stdout 打印**；本阶段没有改 hub-client。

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

## 尚未迁移

会话持久化/展示会话/`/sessions*`/`/new-session`、元素库（`/element-targets` 与本地 handler 的实际存储）、`/approval-decision` 与 `/question-answer`、权限转发、`/cancel`、`/agent-status` + hooks、design docs、图片入站与落盘、完整 prompt builder、回复超时与无响应兜底、项目身份（projectId）与多项目、hub-client 侧 MCP 工具挂载（含 `reply` 工具）、微信联动、`isProcessing` 精确语义、Hub 入站 allowlist 对 `devtailor` 通道的处理（见下）。

## 已知注意点

- Hub 的 router 对入站 sender 做 allowlist 校验；`devtailor` 的 sender 是 client_id（`tab_<id>`），阶段 2 需要决定放行策略（例如通道内自动授权回环通道，或固定 sender_id），否则 review 会被当作未授权消息。
- 开发时若本机还跑着独立 Bridge，会占 34781，通道会跳过；两者同时只能一个。
