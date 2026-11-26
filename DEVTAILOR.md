# DevTailor 通道（devtailor-hub）

本项目是 forge-hub（MIT）的二开版本。目标：把 DevTailor Chrome 扩展原来依赖的独立 Bridge（`DOM-Review/devtailor-bridge`，Node/TS）并进 Hub，作为名为 `devtailor` 的通道，让 Hub 成为唯一常驻进程。阶段 1：通道骨架 + 守卫 + SSE + 浏览器动作路由。阶段 2：review/reply/cancel 与浏览器工具经 hub-client 打通（见「阶段 2」）。阶段 3：展示会话与聊天式 review/reply（见「阶段 3」）。阶段 4：元素库与项目通道路由（见「阶段 4」）。阶段 5：项目统一从请求头读取 + `/health` 顶层项目（见「阶段 5」）。**当前形态：数据全局、按实例选择**（见「全局数据模型与实例选择」）；项目维度（projectId / X-DevTailor-Project）已废弃，旧客户端发的这些字段被忽略。工具调用的开始/结束状态由 MCP 工具层发 `tool_status` SSE 事件上报（见「工具调用事件」）。

## 通道设计

- Hub loader 只加载 `hub-server/channels/*.ts` 顶层文件，所以入口是 `channels/devtailor.ts`（`export default createDevTailorPlugin()`），实现拆在 `channels/devtailor/`：
  - `guard.ts`：统一守卫（Host / Origin / 客户端头 / 拒绝日志）。
  - `server.ts`：`DevTailorServer`，HTTP/SSE，路由 `GET /events?clientId=`、`POST /activate`、`GET /health`、`POST /browser-action-result`、`POST /review`、`POST /cancel`，阶段 3 起另有 `/new-session`、`/sessions*`。
  - `browser-action-router.ts` / `browser-action-types.ts` / `browser-tool-definitions.ts`：自 Bridge 移植（router 的日志改为注入的 logger）。
  - `browser-tools.ts`：`listBrowserTools()` / `createBrowserTools({run})`，把 19 个浏览器工具包成 MCP 形状（name/description/inputSchema + `call`），供后续挂到 hub-client。
  - `plugin.ts`：`createDevTailorPlugin({port})`，`start` 起 server，`send` 走回复路径。
- 监听 `127.0.0.1:34781`（扩展写死）。`DEVTAILOR_PORT` 仅测试/调试覆盖；测试用 `port: 0`（随机端口）。端口被占用（例如独立 Bridge 还在跑）时抛 `ChannelStartSkipError`，通道跳过，**不杀占用者**。
- 入站：`POST /review` → `hub.pushMessage({channel:"devtailor", from:"devtailor:<client_id>", fromId:<client_id>, content, raw:{kind:"review", turn_id, page_url, client_id}})`，响应 202 `{ok, turnId, sessionId, referencesAccepted}`（发送即完成，像聊天：不排队、不串行；`referencesAccepted` 见「参考元素」）。`turn_id` 12 位十六进制，**只是回复的路由标签**。
- 出站（`hub_reply` → `plugin.send`）：`to` = client_id；`raw.turn_id` 缺省取该 client 最近一次 review。每次调用 = 一条独立 assistant 消息，SSE 发一条 `stream`（`delta`=全文、`turnId`、`appendAssistantDelta:true`、`displayMessage`），不再有 `done`。`raw.final` 接受但忽略。只支持 `text`。
- 日志：hub-server 内用 `hub.log`（→ hub.log），通道内不 `console.log`。hub-client 是 MCP stdio 进程，stdout 是协议通道，**hub-client 内不得向 stdout 打印**（阶段 2 已改 hub-client，日志只走 stderr）。

## 守卫规则（逐条保留，不要放宽）

1. 只绑 `127.0.0.1`。
2. Host 必须是 `127.0.0.1:<port>` 或 `localhost:<port>`，否则 403（防 DNS rebinding）。
3. 除 `GET|OPTIONS /health` 外，所有路由要求 `Origin` 以 `chrome-extension://` 开头且 id 为 `[a-z0-9]+`；`DEVTAILOR_EXTENSION_ID` 设置后只放行该 id。
4. 无 Origin 的请求只有带合法 `X-DevTailor-Client: <chrome.runtime.id>`（`[a-z0-9]+`，受 `DEVTAILOR_EXTENSION_ID` 约束）才受信（Chrome service worker 的 GET 不带 Origin）。带网页 Origin 的请求不会因为带这个头而放行；预检带网页 Origin 被拒。不要删这个头。
5. 不返回 `Access-Control-Allow-Origin: *`；仅合法 Origin 时回显该 Origin 并带 `Vary: Origin`。被拒请求不带 CORS 头。OPTIONS 预检同样先过守卫。
6. 被拒请求日志一行：`[Guard] <时间> denied <METHOD> <path> reason=<原因> origin=<scheme://host>`，不含 body、query、token。
7. `GET /health`：无 Origin / 非法 Origin 只返回 `{ok, protocolVersion}`；受信才额外返回 `hubInstanceId/activeClientId/activeSessionId/instances/defaultInstanceId`。不返回 pid、路径、会话标题。
8. 不要新增 `POST /browser-tool` 之类无审批执行通道；浏览器动作只能经 `BrowserActionRouter`（SSE `browser_action` → `POST /browser-action-result`）。
9. 守卫在路由分发最前面，新路由自动受保护；不要为调试放开校验；扩展侧请求必须继续走 service worker 代理。
10. 测试里不得启用 wechat 通道，`FORGE_HUB_DIR` 用临时目录（`test-setup.ts` 已处理），端口随机。

## 全局数据模型与实例选择

**数据是全局的，不按项目隔离。** 展示会话、元素目标库、设计规范都只有 `<FORGE_HUB_DIR>/devtailor/` 下的一份：
- `sessions.db` 的 `project_id` 列保留（schema 兼容），但运行时固定读写 `''`；
- 设计规范统一放 `<dataDir>/design/_/<uuid>.md`，元数据是设置键 `design_docs` 里唯一的一张列表；
- `projectId` 相关的解析/兼容函数（`resolveProjectId` / `requestProjectId` / `projectsCompatible` /
  `projectOf` / `rememberProject` / `defaultProjectId`）与 `PROJECT_MISMATCH` 分支已删除。旧客户端发送的
  `projectId`（body / query）或 `X-DevTailor-Project` 头**被接受但被忽略，不会报错**；CORS 允许头保留
  `X-DevTailor-Project`（只是让预检通过）。

**实例选择**：hub-client 的 `ready` 上报 `projectName`（工作目录 basename，仅用于实例选择 UI 的人类可读名称）。
可信 `GET /health` 返回：

```json
{
  "ok": true,
  "protocolVersion": 1,
  "instances": [
    { "instanceId": "forge-123", "name": "my-project", "lastActiveAt": 1710000000000 }
  ],
  "defaultInstanceId": "forge-123"
}
```

`instances` 只含**在线且订阅 devtailor** 的 Claude Code 实例，按最近活跃倒序；重名时追加 tag 或实例 ID 短码。Hub 锁定时为空。旧的 `projects/projectId/projectName` 健康字段已移除。

review / cancel 用 `InboundMessage.targetInstanceId` 精确投递，实例来自 `projects.ts#resolveDevTailorInstance`：

- 请求可带 `instanceId`（优先级 body > query `?instanceId=` > 头 `X-DevTailor-Instance`）；非法值视为未指定。
- 未指定 → 取最近活跃的订阅实例；显式指定的实例不在线或未订阅 → `POST /review` 返回 503
  `code:"instance_offline"`，并向该 SSE client 发同 code 的 `error` 事件，**绝不改投其他实例**。
  完全没有在线实例时仍是 `no_claude_instance`。
- `POST /cancel` 固定发给该 client 最近一次 review **实际投递**的实例。
- hub-client 侧实例 ID = `forge-${Claude Code 父进程 PID}`：同一 Claude Code 进程内 WebSocket 断线重连
  用同一个 ID；进程重启后 PID 变化，ID 也随之变化（见 `hub-client/hub-channel.ts#getInstanceId`）。

**启动迁移**（`session-store.ts#migrateProjectDataToGlobal`，打开 `sessions.db` 时执行一次）：
- 先用 SQLite `VACUUM INTO` 备份 DB、再复制 `design/` 树；任一备份失败即中止打开，源数据保持原样。
- `design_docs` 设置 JSON 损坏时：**不改该设置、不删任何设计规范目录**，只记日志（避免把项目元数据清成空列表）。
- 合并后只保留“`enabledAt`（缺省 `updatedAt`）最新”那个 scope 的启用状态，其余设为未启用；**文档一份不丢**
  （id 冲突时给较旧那份生成新 uuid，文件照样复制）。
- 只有在文件确认已复制到 `design/_/` 后才删除对应源文件；元数据没有记录的游离文件保留不删。
- 迁移幂等：成功后再次打开不会再备份、不再搬文件。

## 与原 Bridge 的差异

- 没有 `/agent-status` 守卫例外：`/agent-status` + hooks 方案**已放弃**，改由 MCP 工具层的 `tool_status` 事件替代（见「工具调用事件」），因此「无 Origin 也可访问」的例外一律不存在，比 Bridge 更严。
- `/health` 受信字段不同：无 projectId/projectName/agentKey 等（Hub 没有“项目”概念），改为 `hubInstanceId` 与实例清单 `instances/defaultInstanceId`（见「全局数据模型与实例选择」）。
- （阶段 1/2 描述）`/review` 不再只拼最小文本：现在推给 Claude 的是完整 prompt + 截图落盘 + 设计规范（见「/review 内容与设计规范接线」）。不排队、无并发上限。
- `/activate` 不关联 projectId/sessionId（项目维度已废弃）。
- 浏览器工具结果里的 `data:image/...` 一律替换为占位说明（Bridge 会转成 MCP image 内容并落盘）。
- BrowserActionRouter 日志注入（原来写 stderr）。
- 响应头合并方式不同但语义一致（CORS/Vary 通过 `setHeader` 在所有响应上生效）。
- 权限转发/审批卡/提问卡：事件字段与 HTTP 契约与 Bridge 一致，但**分发范围更窄**（只发发起卡片那个实例对应的 SSE client，不全局广播）；接入点是 Hub 自带 `/permission-request`，按「发起实例订阅 devtailor 且某个在线 SSE client 最近一次 review 实际投递给了它」分流，不满足时原 IM 流程完全不变（见「权限转发与审批 / 提问卡」）。

## 阶段 2：review / reply / 浏览器工具

- **入站放行（固定 sender）**：Hub 的 allowlist 校验（hub.ts）未改。devtailor 所有入站统一 `fromId = "devtailor-local"`（`from = "DevTailor"`），真实 client_id 放 `raw.client_id`。通道 `start` 时 `ensureDevTailorAllowlist` 通过 `hub.getState/setState` 把该 id 写进 `state/devtailor/allowlist.json`（已存在不重复写，保留其它条目和字段）。理由：不绕过白名单、不放宽 hub.ts，授权范围只限本通道自己的 allowlist；扩展只连回环端口且有守卫，回环信任由守卫保证。
- **meta 透传**：hub-client 在 `hub_channel=devtailor` 的通知里把 `raw.kind / turn_id / page_url / client_id`（字符串）放进 channel meta。`kind` 为 `review` 或 `cancel`。
- **router**：`route()` 对 devtailor 跳过 @mention 解析（review 文本里的 `@xxx` 不当路由），按无 @ 广播给订阅实例。
- **/cancel**：扩展 `POST /cancel {clientId}` → 取消该 client 最近一次 review 所投实例的未决审批/提问卡（`approval_resolved cancelled`），发 SSE `tool_status canceled`，并推 `kind=cancel` 通知（content 固定文案；turn_id 取该 client 最近一次 review，没有则为空）。响应 `{ok:true, canceled:true}`；该 client 没发过 review 且没有未决卡片 → `{ok:true, canceled:false, reason:"nothing_to_cancel"}`，不推通知。不影响之后的 review / reply。
- **reply 工具**（hub-client 新增）：`reply(turn_id?, text?, final?)`；每次调用 = 一条独立 assistant 消息（持久化 + SSE `stream`），不拼段、无 `done`；`final` 接受但忽略；`turn_id` 只是路由标签（`reviewTargets` 内存映射，最多保留最近 200 条 review），缺省取最近一次 review；未知/过期 turn_id、没有任何 review、text 与 final 都缺失 → `isError` 文本，不抛。
- **浏览器工具**：hub-client 暴露 `reply` + 19 个浏览器工具（名字不变）。工具列表由 hub-server `GET /devtailor/tools` 提供（hub-client 是单独拷贝部署，不能 import hub-server；首次拉取成功后缓存）。调用链：hub-client → `POST /devtailor/tool`（9900，同 Hub token 鉴权，不开新端口）→ `plugin.browserTools().call` → `server.runBrowserAction` → SSE → `POST /browser-action-result`。`POST /devtailor/reply` 同理。Hub 锁定时两者都拒绝。无接管 tab → `NO_ACTIVE_TAB` + hint。34781 上仍没有 `/browser-tool`，守卫规则 8 不变（这里是 9900 上的鉴权内部接口）。
- **微信 turn 调浏览器工具**：工具调用不看 turn 来源，全开。结果回微信仍用 `hub_reply`，截图用 `hub_send_file`。约定：回微信只给简短结论，不要把整页 snapshot / 元素详情塞回微信（不强制截断，靠 instructions 约束）。
- **截图**：`data:image/...` 在文本里仍是占位说明，另落盘 `<FORGE_HUB_DIR>/devtailor/images/shot-<ts>-<n>.<ext>` 并在占位里给路径；文件名只含 `[A-Za-z0-9_-]`，校验解析后路径在目录内，png/jpeg/webp/gif，单张 ≤8MB，单次结果最多 8 张。
- `plugin.send`（`hub_reply` 到 devtailor）：`to = devtailor-local` 表示全局最近一次 review；`isNativeId` 认该固定 id。正常回复请用 `reply` 工具。

## 消息域隔离

devtailor 的内容（元素、selector、outerHTML、截图路径等调试上下文）单独维护，不混入主沟通渠道：

1. 不写 Hub 主历史：`history.ts` 的 `HISTORY_ISOLATED_CHANNELS = {"devtailor"}`，`appendHistory` 对其是 no-op（同时不进搜索索引），hub.ts 入站路径也显式跳过。
2. 不回放：`readRecentHistory` 对其恒返回空，所以 `hub_replay_history`、`/history`、ready 自动回放都拿不到。
3. 不离线排队：hub.ts 的 `enqueueInbound` 对其不入队（队列会明文落盘）。无在线实例时 `/review` 在 devtailor 层就被拒绝并给侧边栏提示（阶段 3），不会走到入队。
4. 不转发其它通道：devtailor 消息只推给订阅的 Claude 实例，Hub 没有跨通道转发。
5. 只有 `reviewTargets`（turn_id → client/instance/session 路由标签，上限 200）在内存；展示会话与消息持久化在独立 devtailor store（`<FORGE_HUB_DIR>/devtailor/sessions.db`，阶段 3），不落主历史。回复用 `reply`，不用 `hub_reply`。
6. 微信 turn 调用浏览器工具后，回微信只给简短结论（见上）。
7. 未覆盖：`/send` 对其它通道仍照常写历史；本隔离只针对 `channel === "devtailor"`。hub.ts 本身没有可单测入口，隔离用 history.ts 层测试覆盖，入队跳过靠代码审查。

## 阶段 3：展示会话与聊天式 review/reply

- **存储**：通道 `start` 打开 `<FORGE_HUB_DIR>/devtailor/sessions.db`（`devtailor-store/session-store.ts`，bun:sqlite，`stop` 时关闭）。`sessions.ts`（`DisplaySessions`）封装展示会话：全局一个“当前会话”（内存），重启后回落到最近更新的会话；session 的 `client_id` 列固定为 `project`。每会话最多保留 80 条消息。请求里的 `projectId`（body / query / 头）被接受但忽略。
- **路由**（返回结构对齐 Bridge）：`POST /new-session`（当前会话为空则复用；不再因“运行中”返回 409；发 SSE `session_reset`+`session_info`）、`GET /sessions`、`GET /sessions/active?clientId`（`session/messages/activeSessionId`）、`POST /sessions/delete`（未知会话 404；删当前会话时回落最新或新建，并发 `session_info`+`session_snapshot`）、`POST /sessions/load` 恒 410。`/health` 受信字段含 `activeSessionId`。已移除 `isProcessing` / `processingSessionId`。
- **SSE**：`stream/tool_status/error/display_message` 都经 `sendRuntimeEvent`，带 `sessionId`、`activeSessionId`。`connected` 带 `activeSessionId/Title`。已移除 `done`、`queue_status` 事件。
- **发送即完成**：`/review` 校验(400) → SSE client 存在(409) → 有在线实例(503 `no_claude_instance`)后，立即写用户消息、发 `display_message`、`onReview` 推给 Claude，返回 202 `{ok, turnId, sessionId}`。同一 client 可连发多条，每条都直接推送，不串行、没有 429。`onReview` 抛错 → 侧边栏收到 `error`（"Hub failed to accept the review"）。`reply` 见上（每次一条独立消息）。
- **无兜底计时**：已删除 10 分钟 reply 超时（`DEVTAILOR_REPLY_TIMEOUT_MS`）与 30 秒等待提示；审批/提问卡的 300s 超时不变。
- **无在线实例**：`hasOnlineDevTailorInstance()`（Hub 未锁定且存在订阅 devtailor 的实例，复用 `filterBySubscription`）为假时，`/review` 立即返回 503 `{ok:false,error:"no_claude_instance",message}`，并给侧边栏发 `error` 事件；不写用户消息。
- **路由扩展点**：`DevTailorServer.registerRoute("METHOD /path", handler)`（`server.ts`）。在守卫之后、404 之前分发，内置路由不可覆盖；handler 拿到 `{req,res,url,trusted,readJson,sendJson,store,log}`，`store` 就是会话 store（元素库路由用它的 `*ElementTarget*` 方法，全局作用域）。阶段 4 已用它挂上 element-targets，并扩展为支持 `:param` 路径段（见「阶段 4」）。

### 阶段 3 与 Bridge 的差异

- 没有 per-display-session 的 `AgentSession`：AI 是 Claude Code，上下文在它那边；`new-session` 只重置展示层。
- Hub 没有 turn 生命周期：无 `done`、无 `isProcessing`、无队列；Bridge 的串行/done 语义在此不再保留。
- 没有 `session_snapshot`/`active` 之外的 transcript 修剪逻辑差异：消息上限在每次追加后由 store 的 `trimMessages` 执行（80 条）。
- 目标标签页断开时 `reply` 不再报错：仍写入 assistant 消息，刷新/重连后可从 `/sessions/active` 恢复（Bridge 同样持久化）。
- 项目维度已废弃：`projectId` 相关的解析/回落函数与 `PROJECT_MISMATCH` 分支都已删除，Hub 没有项目身份；`/health` 无 projectName 等字段（只保留实例清单）。
- 用户消息里的截图仍原样存在消息 extra 里（同 Bridge），入站图片落盘/MCP image 未迁移。

## 阶段 4：元素库与项目通道路由

### 元素库
- `plugin.start` 里 `mountElementRoutes(server)`（`element-mount.ts`）挂 `GET/POST /element-targets`、`DELETE /element-targets/:id`。`element-routes.ts` 对外签名不变（只多导出 `publicElementTarget`），适配层把 Node req/res 转成 Web Request/Response。
- `registerRoute` 现支持 `:param` 路径段（`ctx.params`）；精确路由优先，内置路由仍不可覆盖，仍在守卫之后、404 之前。CORS 允许头保留 `X-DevTailor-Project`（只是让旧客户端的预检通过，服务端不读它，不放宽 Origin 规则）。
- 元素库是**全局**的一份：`/element-targets` 三个 MCP 工具（`get_element_targets` / `save_element_target` / `delete_element_target`）在 `DevTailorServer.runBrowserAction` 里直接走本地 store（`element-local.ts`，移植自 Bridge `handleLocalBrowserAction`），不需要接管 tab；与 HTTP 路由共用同一 store。请求里的 `projectId`（body / query / 头）被接受但忽略，不会产生项目隔离或 `PROJECT_MISMATCH`。

### 项目通道（已废弃，改为实例选择）
- hub-client 的 `ready` 仍带 `projectName` = basename（工作目录只用于实例选择 UI 的人类可读名称），不再算/发 `projectId`；hub-server 侧 `ConnectedInstance` 也只有 `projectName`（`lastActiveAt` 保留，作为“最近活跃”）。
- “最近活跃”：ready、收到 devtailor 投递、实例调用 `/devtailor/tool|reply`（hub-client 带 `X-Hub-Instance` 头）时刷新，单调递增。
- review/cancel 通知用 `InboundMessage.targetInstanceId` 只投给目标实例（`projects.ts#resolveDevTailorInstance`）：请求显式指定 `instanceId` → 该实例（须在线且订阅 devtailor）；未指定 → 最近活跃的订阅实例。无匹配 → 沿用 503 `no_claude_instance` / `instance_offline`（review 入口检查；投递瞬间若实例消失则 `onReview` 抛错，侧边栏收到 error）。详见「全局数据模型与实例选择」。
- `/health` 受信字段为 `instances: [{instanceId, name, lastActiveAt}]` + `defaultInstanceId`（订阅 devtailor 的在线实例，按最近活跃倒序）。未受信仍只返回 `{ok, protocolVersion}`。
- reply 与浏览器工具不做项目校验：`reply` 缺省 turn 取最近一次 review；浏览器工具作用于当前接管的 tab（跨实例的 tab 也能用）。`/activate` 接受可选 `projectId` 但忽略。

### 与 Bridge 的差异
- Bridge 一个进程一个项目（元素库、会话全按进程）；Hub 是全局数据 + 按实例选择，见「全局数据模型与实例选择」。
- 元素库全局一份；`delete_element_target` 按名删除在全局库内查找。
- Tab 接管不持久化项目身份，`/activate` 只记录 client。
- 测试：`project-channel.test.ts`。

### 阶段 4 未完成
- hub-client 无 node_modules，实例注册与请求头未做自动化测试（服务端行为已测）。

## 阶段 5：项目统一从请求头读取 + /health 顶层项目（已废弃）

- **统一解析**：`DevTailorServer.resolveProjectId(req, url, body?)`，优先级 `body.projectId` > `body.payload.projectId` > query `projectId` > 请求头 `X-DevTailor-Project` > 回落项目。`/review`、`/cancel`、`/new-session`、`/sessions`、`/sessions/active`、`/sessions/delete`、`/activate`、`/events`（query 或头）以及元素库路由（`element-mount.ts` 复用同一函数）都走它；`/browser-action-result` 无项目维度。响应结构全部不变。
- **当前状态**：项目维度整体已移除——`resolveProjectId`/`requestProjectId`/`projectsCompatible`/`projectOf`/`rememberProject`/`defaultProjectId` 已删除，`/health` 不再返回 `projectId/projectName/projects`，改为实例清单（见「全局数据模型与实例选择」）。旧客户端发送的 `projectId`（body / query）或 `X-DevTailor-Project` 头仍被接受（不报错），只是被忽略。
- **CORS**：`Access-Control-Allow-Headers` 保留 `X-DevTailor-Project`（让旧客户端的预检通过；服务端不读它，不放宽 Origin 规则）。
- 测试：`project-header.test.ts`（旧 projectId 值全部落到同一全局会话/元素库）。

## /review 内容与设计规范接线

把已合入但没被 `server.ts` / `plugin.ts` 使用的三个模块接进通道。**不改这些模块本身的语义**（`prompt-builder.ts` / `review-content.ts` / `inbound-images.ts` / `design-docs*.ts` 一行未动）。

- **发给 Claude 的 content**：`/review` 收到 payload 后调用 `review-content.ts#buildReviewContent(payload, { turnId, imagesDir, designDocPaths, clientId })`，得到 `{ content, meta }`：
  - `content` = `buildPrompt` 的完整文本（`## Current Page`、`## User Intent`、`## Marked Elements (n total)` 及每条的 selector / annotation / 组件文件与名字 / computed style / outerHTML / bounding box；没有标记元素时是 `No elements were marked` 提示），有截图时再接 `## Screenshots` 路径清单 + 「用 Read 工具看」提示，有启用的设计规范时中间还有 `## Design Spec` 段。
  - `turnId` 就是本轮 turn 的 id（12 位 hex，仍是 `/review` 202 里返回的那个）；截图文件名因此是 `<turnId>-<n>.<ext>`。
  - `imagesDir` = `<dataDir>/images`（`plugin.start` 里 `path.join(dataDir, "images")` 传给 `DevTailorServerOptions.imagesDir`；`dataDir` 默认 `<FORGE_HUB_DIR>/devtailor`，与 `images.ts#imagesDir()` 同一约定）。`DevTailorServer` 未注入时回落到 `imagesDir()`。
  - `clientId` = 发起该 SSE 的 client（`body.clientId || body.tabId || "default"`）。
  - `designDocPaths` = `designDocs.getEnabledDesignDocPaths()`（全局设计规范库，见「全局数据模型与实例选择」）；没挂设计规范时是 `[]`（查一次出错也只记一行 log，不让 review 失败）。
  - **截图落盘/超限语义沿用 `inbound-images.ts`**：png/jpeg/webp/gif，单张 ≤8MB，写不进/格式不符就跳过并在 content 里留 `- (skipped) screenshot <n>: <原因>`，`has_images` 相应为 `false`。超限或落盘失败**不会**让 `/review` 失败。
  - 内容在 `/review` 收到时算好并立即原样推给 Hub（`onReview`）。
- **meta 透传**：`DevTailorReview` 新增 `meta`（`review-content.ts` 的 `kind / turn_id / page_url / client_id / has_images / image_count / image_paths / reference_count`），`plugin.ts#inbound` 把它并进 `InboundMessage.raw`，再写最后 4 个基础键（`kind / turn_id / page_url / client_id`）以保证描述本条消息。hub-client 的 `DEVTAILOR_META_KEYS` 目前只取这 4 个，其余键留在 raw 里（后续要用直接加进那个数组即可）。`kind=cancel` 的 raw 不变。
- **设计规范路由**：`plugin.start` 在 `mountElementRoutes(s)` 之后、`s.start()` 之前调用 `mountDesignDocs(s, { dataDir, store: s.store, log })`（与元素库同一挂载位置、同一 dataDir/store/log 传法），把返回的 `DesignDocs` 交给 `s.setDesignDocs(docs)`：`/review` 时通过 `server.designDocPaths()` 读；`plugin.designDocs` 暴露实例。生命周期随 `start`/`stop`（stop 时 `setDesignDocs(null)`，start 失败也清空）。
  - GET/POST `/design-docs`（以及 `/design-docs/toggle`、`/design-docs/delete`）走 `registerRoute`，即**在守卫之后**：只接受扩展 Origin 或 `X-DevTailor-Client` 头。
  - 文件落在 `<dataDir>/design/_/<uuid>.md`，元数据存 session store 的 `design_docs` 设置键（一个全局列表）；10 份上限、256KB 上限、id 校验都在 `design-docs.ts` 里（未改）。请求里的 `projectId` 被忽略。
- **只有一句话的 review**（`items` 为空）正常工作：content 是 `## Current Page` + `## User Intent` + `No elements were marked…`，没有 `## Marked Elements (…)` 段。
## 参考元素（references）

扩展可以在**别的页面**选元素作为「参考」，随本轮 `/review` 一起发来。参考是只读上下文，永远不是改动目标。

- **请求字段**：`payload.references: [{ id, url, title, selector, note, styles, html, screenshot? }]`。`screenshot` 是 data URL，其余是字符串 / 字符串字典。参考**不混进** `items` 或 `screenshots`。只有参考、没有标记和文字也允许发送。
- **可用性判定**：`prompt-builder.ts#usableReferences` 只保留对象且 `url / selector / note / html` 至少有一个非空字符串、或带 `styles` 对象的条目；其它（null / 字符串 / 空对象 / 数字）跳过。
- **prompt 段落**：`## Reference Elements (n total) — LOOK, DO NOT CHANGE`，位于 `## Marked Elements` 之后、`## Design Spec` 之前，段首明确写「这些是别的页面上的示例，只读，不要改那些页面/文件/selector，只有上面的标记元素和用户请求才是要改的」。每条列来源页 URL、页面标题、用户备注、computed style、裁剪后的 HTML、截图路径。
- **参考截图落盘**：`<imagesDir>/<turnId>-ref-<n>.<ext>`（`n` 从 1 起，按可用参考的顺序），与页面截图 `<turnId>-<n>.<ext>` 不会撞名。沿用 `inbound-images.ts` 的格式与大小限制；存不下就只是没有截图行，参考本身照常进 prompt，不影响 `image_count`。
- **响应 ack（扩展据此清理待发列表）**：`/review` 202 响应新增数字字段 `referencesAccepted` = 实际写进 prompt 的参考条数。**扩展只有在它等于本次发送条数时才移除那些参考**；旧版 Hub 没有这个字段，扩展必须保留参考并提示「当前 Hub 版本不支持参考元素」。因此这里不能返回「收到了几条」而必须是「渲染了几条」。
- **meta**：新增 `reference_count`（可用参考条数）。
- **展示会话**：没有文字、没有图片、没有标记时，用户气泡文案是 `发送 N 个参考`；有参考时消息带 `referenceCount`。
- **脱敏在扩展侧**：URL 的账号密码 / hash / 敏感查询值、HTML 里的事件属性和表单输入值都由扩展去掉，Hub 不再二次采集；Hub 只负责长度与类型校验和落盘。
- 测试：`review-content.test.ts` 的 `reference elements` 分组（只读段落、截图不撞名、截图存不下仍保留参考、非法条目不计入 ack、无参考不加段落、只有参考）、`sessions.test.ts` 的 ack 用例。

- 测试：`review-wiring.test.ts`（真实插件 + 随机端口 + 临时目录 + 假 Hub）：两个标记元素的完整 prompt（`## Marked Elements (2 total)`、selector、outerHTML）、截图真实落在 `<dataDir>/images` 且 `## Screenshots` 列出路径、启用/停用设计规范、无元素只有一句话、GET/POST `/design-docs` 经真实 server 可达且无扩展 Origin/头时 403。

## 工具调用事件（tool_status）

AI 状态不再用 `/agent-status` + hooks 上报（**已放弃**：hooks 触发点不准，常与实际工具调用错位），改由 MCP 工具层在浏览器工具调用的开始/结束时直接发 SSE 事件。实现位置：`server.ts#runBrowserAction`（外层包住元素库本地工具与 SSE 转发：先发 `running`，再 `await` 真实结果，结尾按结果发终态；异常路径同样发 `error` 后原样抛出），发送方法 `DevTailorServer#emitToolStatus`。

**事件契约**（扩展侧按它实现，不得随意加字段）：

```jsonc
{
  "type": "tool_status",
  "tabId": "…",        // 收到事件的 SSE client
  "sessionId": "…",    // sendRuntimeEvent 自动补（该 client 当前展示会话）
  "toolName": "click_page",  // = BrowserActionName，与 browser-tools.ts 的工具名一一对应
  "requestId": "tool_<uuid>",
  "toolStatus": "running" | "success" | "error" | "timeout",
  "errorCode": "NO_ACTIVE_TAB",  // 仅 error/timeout
  "durationMs": 12               // 仅结束事件，>= 0
}
```

- `running`：工具开始时发一次，无 `durationMs`、无 `errorCode`。
- 结束事件：`success`（`result.ok === true`）/ `timeout`（`error.code === "ACTION_TIMEOUT"`）/ `error`（其余失败，`errorCode` 取 `BrowserActionResult.error.code`，缺失补 `ACTION_FAILED`），带 `durationMs`。
- **`requestId` 全程一致**：`runBrowserAction` 在调用前自己生成 `tool_<uuid>`，用它做 `tool_status` 的相关 id，并作为该次 `BrowserActionRouter#run` / `runLocalElementAction` 的 `requestId`（扩展回的 `/browser-action-result` 也用同一个），所以同一次调用的开始与结束必然同 id。
- **不发敏感内容**：只有工具名、id、状态、错误码和耗时；不带工具 arguments/params，不带 `errorMessage` / 错误原文。
- **发送目标**：优先 `router.activeClientId`；没有活动 client 时发给所有在线 SSE client；都没有则静默不发（不抛错）。走 `sendRuntimeEvent`（自动带 `sessionId` 与 `activeSessionId`）。
- **不影响工具结果**：emit 过程的任何异常（例如 SSE 流已死）都被吞掉并记一行 `log`（`[tool_status] emit failed …`），工具返回值与抛出的异常原样透传。
- `/cancel` 的 `tool_status`（`toolStatus:"canceled"`）**保持不变**：没有 `toolName`/`requestId`/`durationMs`，仍是“取消当前轮次”的信号，与上面工具调用事件共存于同一个 `type`。
- 测试：`tool-status.test.ts`。

## 权限转发与审批 / 提问卡

把原 Bridge 的「权限转发 + 审批卡 + 提问卡」传输层忠实移植到 Hub。Claude Code 需要工具权限时，
hub-client（`hub-channel.ts` 的 `permission_request` handler）照旧 POST `/permission-request`；
**分流规则**决定这次请求是走 Hub 原有 IM 审批，还是变成侧边栏审批卡。

### 分流规则（判据：发起实例 + 实际投递过的在线 SSE client）

1. 判据在 `DevTailorServer#canApproveInSidebar(instanceId)`，必须**同时**满足：
   - **订阅**：`isSubscribed(instanceId)`（plugin.ts 用 `filterBySubscription` 注入）为真——只走微信等
     IM 审批的实例不满足；
   - **实际投递过**：某个**当前在线**的 SSE client，其最近一次 review 真的投给了该实例
     （`reviewTargets` 里该 client 的最新目标 instanceId 命中）。仅仅连上 SSE、或最近 review 投给了别的
     实例，都不算。
2. 满足 → 走侧边栏（`DevTailorServer#requestPermission` → `approval-router.ts`）。此时：
   - 只推给在线 SSE client：活跃 client 收到 `approval_request`，其余在线 client 收到
     `approval_pending` 观察态；**不全局广播**、不推任何 IM 通道、不写 chat-history / 主历史 /
     pendingPermissions / dashboard SSE approval；
   - 卡片的目标 client：活跃 tab 优先，否则最近一次 review 的 client（仍在线），最后才是第一个在线
     client（Bridge 的 `activeClientId ?? live[0]` 语义）；
   - `tool_name` / `description` / `input_preview` **只进卡片**，不进 Hub 日志（日志只有 `approvalId`、
     状态、耗时）。
3. 任一不满足 → **完全走原有 IM 流程**，行为不变（注册 pending、按 `approval_channels` 推送、
   homeland / dashboard 审批、`yes/no <id>` 回复）。未订阅实例 / 订阅但从未把 review 投给它的在线
   client / 发起时无任何在线 client，都按此处理。

### 事件契约（与 Bridge 完全一致，扩展侧已按它实现，不要改字段）

```jsonc
// 发给发起/活跃 client
{ "type": "approval_request", "approvalId": "approval_<uuid>", "toolCallId": "abcde",
  "toolName": "Bash", "action": "执行 shell 命令", "risk": "medium", "detail": "npm run build",
  "sessionId": "…" }
// 发给其余在线 client（观察态）
{ "type": "approval_pending", "approvalId": "approval_<uuid>", "toolName": "Bash", "targetClientId": "tab-a" }
// 裁决 / 超时 / 取消后发给在线 client
{ "type": "approval_resolved", "approvalId": "approval_<uuid>", "decision": "approved" | "rejected" | "cancelled", "reason": "timeout" }
```

提问卡同理（`question-router.ts`）：`question_request {type, questionId, toolCallId?, turnId?, questions[]}`、
`question_pending {type, questionId, targetClientId}`、`question_resolved {type, questionId, answered, reason?}`。

### 裁决回传

- `POST /approval-decision {approvalId, decision:'approved'|'rejected'}` → `DevTailorServer#decideApproval`
  → `ApprovalRouter#receiveDecision`；200 `{ok:true}` 第一次生效，409 `{ok:false}` 重复/未知，
  400 缺 `approvalId` 或 decision 非法（与 Bridge 同）。
- 回传：`DevTailorServer` 只在**显式裁决**时调用 `onPermissionVerdict`，`plugin.ts` 用
  `hub-server/approval.ts#sendPermissionVerdict`（从 `sendPendingApprovalResponse` 抽出的同一个
  `permission_response` 回传函数，`sendPendingApprovalResponse` 现在是它的薄包装）发给发起请求的
  hub-client 实例 → MCP permission 通知。超时 / 取消 / 停止**什么都不回传**，终端弹窗继续有效
  （Bridge `requestChannelPermission` 的 `null` 语义）。若该实例在裁决时已离线，则丢弃并写日志，
  不转给其他实例。
- `POST /question-answer {questionId, answers}` → `QuestionRouter#receiveAnswer`，同样的 200 / 409 / 400。
  提问卡目前没有生产触发入口；`requestQuestion({instanceId})` 必须由调用方传入发起实例，缺省才会
  回落到“最近活跃的订阅实例”，不会默认落到别的活跃实例。
- `POST /activate` 照 Bridge 的 `resendPending` 重发仍在等答案的卡片。
- 两个路由都是带扩展 Origin / `X-DevTailor-Client` 头的普通 POST，守卫现有规则已覆盖，**没有例外**。
- `/permission-request` 走侧边栏时仍返回 `200 {success:true, pushed:["devtailor"]}`：hub-client 只在
  `!success` 或非 503 错误时 auto-deny，回 `success` 才能把「无裁决」留给终端弹窗。

### 超时与取消

- 300 秒无裁决按 deny（`APPROVAL_TIMEOUT_MS`，与原 `ApprovalRouter` 常量一致），广播
  `approval_resolved(decision:'rejected', reason:'timeout')`，**不回传** deny（终端接管）。
- `/cancel` 时，该 client 最近一次 review 所投实例的未决卡片全部取消（reply / `final` 不再取消卡片，也没有 turn 超时）：
  `approval_resolved(decision:'cancelled', reason:'cancelled')`，agent 侧拿到 `cancelled` 而非 allow；
  提问卡按 dismissed（`answered:false`）收尾。取消按**实例**匹配（卡片本身不带 turnId）：`/cancel`
  只会取消该 client 最近 review 实际投递实例的未决卡片。`server.stop()` 取消全部未决卡片。

### 不落盘、日志不含内容

卡片状态只在本进程内存里（`ApprovalRouter` / `QuestionRouter` 的 Map + `DevTailorServer` 的
`approvalCards` / `questionCards`）：不写 session store、不写 `state/_hub/pending.json`、
不进 chat-history、不发 homeland / dashboard 审批事件。日志只有 `approval_<uuid>` / `question_<uuid>`、
裁决状态和耗时，**没有** `tool_name` / `description` / `input_preview`。

### 提问卡现状

`QuestionRouter` 在 Hub 里与 Bridge 一样**没有生产调用方**：传输层（`requestQuestion` /
`answerQuestion` / `/question-answer` / 事件）+ 测试已就绪，触发入口（Claude 的提问工具）尚未接。
`DEVTAILOR_ASK_TIMEOUT` 之类配置不新增，超时常量走 `DevTailorPluginOptions.questionTimeoutMs`。

测试：`approval-router.test.ts` / `question-router.test.ts`（原 Bridge 单测逐条迁移）、`approval-wiring.test.ts`（真实插件 + 随机端口 + 临时目录 + 假 hub-client：分流两条路径（有 client 走侧边栏 / 无 client 走 IM）、回传到正确实例、超时、/cancel 取消卡片、日志不含内容、多 client 的 pending 观察态、路由状态码）。

## 已迁移 / 尚未迁移

已迁移：守卫、SSE、`/activate`、`/review`、`/cancel`、`/browser-action-result`、BrowserActionRouter、19 个浏览器工具、reply 工具与语义、固定 sender allowlist、meta 透传、截图落盘（占位文字 + 路径）、完整 prompt builder 与设计规范注入（见「/review 内容与设计规范接线」）。

阶段 3 已迁移：展示会话持久化、`/new-session`、`/sessions*`、reply 持久化（每次一条独立 assistant 消息）、cancel（取消审批卡 + kind=cancel）、无实例错误、SSE session 字段。已有意删除：串行队列、`done`/`isProcessing`、10 分钟超时与 30 秒提示。

阶段 4 已迁移：`/element-targets`（GET/POST/DELETE :id）、元素库三 MCP 工具本地 handler；项目身份注册与按项目路由**已废弃**，改为全局数据 + 按实例选择（见「阶段 4」「全局数据模型与实例选择」）。

阶段 5 曾引入 `resolveProjectId` 统一项目解析与 `/health` 顶层 `projectId`/`projectName`，**现已废弃**（旧字段被忽略）。

任务 F 已迁移（接线，见「/review 内容与设计规范接线」）：完整 prompt builder、入站截图落盘 + `## Screenshots` 路径清单、设计规范（`/design-docs` 路由 + 路径注入 prompt）；测试 `review-wiring.test.ts`。

工具调用事件已迁移：`runBrowserAction` 发 `tool_status` running/success/error/timeout（`tool-status.test.ts`）；`/agent-status` + hooks 不迁。

任务 G 已迁移（启动入口，见「启动入口」）：`scripts/claude-devtailor.sh`（改用 `server:hub` 的 development channel，内建 Hub / 34781 / MCP 注册 / skill 检查，导出 `DEVTAILOR_PROJECT_DIR`）、`scripts/install-devtailor-skill.sh`、`skills/devtailor-browser/SKILL.md`（Hub 形态重写，并入旧 `/status` 内容）。**插件形态与 `commands/` 不迁**（hub-client 已是用户级 MCP server `hub`，skills 直接装到 `~/.claude/skills/`），**hooks 不迁**。测试 `tests/launch.test.ts`。

任务 D 已迁移（见「权限转发与审批 / 提问卡」）：`ApprovalRouter` / `QuestionRouter` 传输层、`POST /approval-decision`、`POST /question-answer`、权限转发 permission relay（分流规则：发起实例订阅 devtailor 且其最近 review 实际投递给的在线 SSE client 存在，才走侧边栏，否则原 IM 流程不变）；测试 `approval-router.test.ts` / `question-router.test.ts` / `approval-wiring.test.ts`。

尚未迁移：提问卡的触发入口（`QuestionRouter` 传输层就绪但无生产调用方）、工具结果截图转 MCP `image` content（现为占位文字 + 落盘路径）、hub-client 的 meta/工具链端到端自动化测试（hub-client 无 node_modules，仅手工 `bun build` 通过）。`/agent-status` + hooks **已放弃**（不迁），AI 状态改由 MCP 工具层的 `tool_status` 事件替代（见「工具调用事件」）；Bridge 式的项目身份 / Tab 接管持久化也**已放弃**（改为全局数据 + 按实例选择）。hub-client 的 `DEVTAILOR_META_KEYS` 仍只取 4 个基础键（`has_images` / `image_paths` 已在 `raw` 里，未扩 meta）。 启动入口脚本尚未在真实 claude 会话里端到端验证（`--dangerously-load-development-channels server:hub` + 用户参数透传只做了 dry-run 与单测）。

## 启动入口

入口是一个 bash 脚本：`scripts/claude-devtailor.sh [claude 参数...]`。**在要调试的目标项目目录里运行**（脚本不要求在项目里：可以放进 PATH、用绝对路径调用，项目目录固定取 `pwd -P`）。

```bash
cd ~/code/my-app
<本仓库>/scripts/claude-devtailor.sh            # 透传 claude 参数，如 --resume abc
```

逐步行为（`set -euo pipefail`，任何一步失败都给可执行的下一步并以非 0 退出，除非标注“只提示”）：

1. **同意提醒（stderr）**：告知 `--dangerously-load-development-channels` 允许 hub 通道向本会话注入消息。
2. **claude CLI**：不在 PATH → 退出并给安装提示；`claude --version` 能解析且 < 2.1.80 → 只 warn（不拦）。
3. **工作目录**：`PWD_REAL = pwd -P`，`projectName = basename`；打印一行 `claude-devtailor: instance name=<name>`（stderr）。项目维度废弃后不再计算/使用 `projectId`。
4. **Hub 存活**：`curl -fsS -m 2 ${FORGE_HUB_URL:-http://127.0.0.1:9900}/health`。不活 → 退出，提示 `launchctl kickstart -k gui/$(id -u)/com.forge-hub`。**脚本绝不自己启动 Hub**（Hub 由 launchd KeepAlive 托管，抢着起会互相挤掉）。
5. **devtailor 通道**：`curl -fsS -m 2 http://127.0.0.1:${DEVTAILOR_PORT:-34781}/health`（无 Origin 只返回 `{ok, protocolVersion}`，够证明端口被通道占着）。没响应时用 `lsof -nP -iTCP:34781 -sTCP:LISTEN` 分三种情况：端口空闲 → Hub 没启动 devtailor 通道（提示看 Hub 日志，常见原因是启动时端口被占触发 `ChannelStartSkipError`）；占用者 pid ≠ Hub 端口（从 `FORGE_HUB_URL` 取的 9900）的监听 pid → 明确报“被其他进程占用，可能是旧 DevTailor Bridge”，给 kill 提示；占着但 `/health` 不响应 → 同上按“不是 Hub 的通道”处理。
6. **MCP 注册**：用 `bun -e`（没有 bun 用 `node -e`）解析 `~/.claude.json`（不 grep），要求 `mcpServers.hub` 存在且 `args[0]` 文件存在；否则提示 `bun cli.ts install` 后退出。
7. **skill**：`~/.claude/skills/devtailor-browser/SKILL.md` 不存在 → 只打印一行 `scripts/install-devtailor-skill.sh` 提示，**不阻塞**。
8. **环境**：`export DEVTAILOR_PROJECT_DIR="$PWD_REAL"`（让 hub-client 上报可辨认的工作目录名）、`export MCP_PROTOCOL_NEGOTIATION=legacy`（保险：docs 里 channel 握手兼容，旧脚本也有）。`FORGE_HUB_URL` / `FORGE_HUB_DIR` 只在用户自己设置时自然继承，脚本不设置。
9. **exec**：`cd "$PWD_REAL"` 后 `exec claude --dangerously-load-development-channels "${DEVTAILOR_CHANNEL_ENTRY:-server:hub}" "$@"`。

**为什么是 `server:hub` 而不是 plugin 条目**：hub-client 已由 `forge-hub install`（`cli.ts#registerMcp`）注册成用户级 MCP server `hub`（`~/.claude.json` 的 `mcpServers.hub`）。channel 条目直接引用它；**不要**再叠一个 plugin 形态，否则同一个 hub-client 会以两个实例 id 各连一次 Hub（双连接、闪断）。

**边界**（有意为之）：不读/不 export `HUB_API_TOKEN`（hub-client 自己从 `$FORGE_HUB_DIR/api-token` 读）；不写 Hub 的任何会话/通道状态文件（会打乱通道订阅，还有竞态）；不写任何 channels 配置；不杀端口占用者。

**调试开关**：`CLAUDE_DEVTAILOR_DRY_RUN=1` 只打印将执行的命令（不 cd、不 exec）；`CLAUDE_DEVTAILOR_SKIP_CHECKS=1` 跳过需要网络/真实 claude 的检查，也可以只跳子集（`=hub,devtailor`，子检查名 `claude|hub|devtailor|mcp`）；`CLAUDE_DEVTAILOR_CONFIG` 覆盖 `~/.claude.json` 路径；`CLAUDE_SKILLS_DIR` 覆盖 skills 目录。测试见 `tests/launch.test.ts`（`bun test tests/launch.test.ts`）。

**skill 安装**：`scripts/install-devtailor-skill.sh` 把仓库里的 `skills/devtailor-browser/` **符号链接**到 `~/.claude/skills/devtailor-browser`（改仓库即生效，不留副本）。已存在且指向别处 → 报错不覆盖；已正确链接 → 幂等成功；`--uninstall` 只删指向本仓库的链接；`--dry-run` 只打印。`CLAUDE_SKILLS_DIR` 覆盖目标目录（测试用临时目录）。

**skill 内容**（`skills/devtailor-browser/SKILL.md`）：旧 `SKILL.md` 的 7 条工作流要点语义保留，改动是——description 用 `<channel source="hub" hub_channel="devtailor" kind="review">`；点明本会话同时收主通道（微信等）消息，只有 `hub_channel=devtailor` 的用 `reply`、其它用 `hub_reply`；工具在 Claude 里叫 `mcp__hub__<tool>`；截图路径改为 `~/.forge-hub/devtailor/images/`（或 `$FORGE_HUB_DIR/devtailor/images/`）且“截图与会话库在 Hub 数据目录，不在项目里”；新增“其它通道的消息也可以调浏览器工具”一段；旧 `/status` 命令的内容并入末尾「排查连接」（34781 `/health`、`NO_ACTIVE_TAB` 含义、必须用本脚本启动否则侧边栏消息被丢弃、`fh hub status`）。旧文案里重复的编号 `3.` 已修（原两条都编 3）。

## 已知注意点

- 开发时若本机还跑着独立 Bridge，会占 34781，通道会跳过；两者同时只能一个。
- hub-client 的工具列表来自 Hub；Hub 不可达且无缓存时只有 `reply` 和 hub_* 工具。

## 跑测试

测试必须在**仓库根目录**或带 `bunfig.toml` 的目录里跑（bun 只读当前目录的 bunfig），并把 `FORGE_HUB_DIR` 指向临时目录——真实 `~/.forge-hub` 是正在运行的 Hub，任何测试都不得读写：

```bash
cd hub-server && FORGE_HUB_DIR="$(mktemp -d)" bun test
cd hub-client && FORGE_HUB_DIR="$(mktemp -d)" bun test
```
