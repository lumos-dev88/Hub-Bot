# 迁移台账：DOM-Review/devtailor-bridge → devtailor-hub

> 目的：防止忘记。原则：**不简化迁移**——原 Bridge 有的行为都要么迁过来，要么在这里写明“不迁”及理由。
> 原项目：`/Users/liguangzhen/代码/DOM-Review`（Chrome 扩展 + devtailor-bridge，Node/TS）。
> 目标：本项目（forge-hub 二开，MIT，来源 LinekForge/forge-hub），Hub 为唯一常驻进程，DevTailor 为独立“项目通道”。
> 规则参考：原项目 `docs/HANDOFF.md`（防回归规则必须带过来）。

状态：✅已迁并有测试 / 🟡部分 / ⬜未迁 / ❌不迁（写理由）

## 一、传输与安全

| 项 | 状态 | 位置/说明 |
|---|---|---|
| HTTP/SSE 服务 127.0.0.1:34781，只绑回环 | ✅ | channels/devtailor/server.ts |
| Host / Origin / X-DevTailor-Client 守卫、CORS 回显 | ✅ | channels/devtailor/guard.ts（规则不得放宽） |
| /health 无 Origin 仅 {ok, protocolVersion} | ✅ | 受信字段与 Bridge 不同（见 DEVTAILOR.md） |
| /agent-status 守卫例外（Bearer 令牌，无 Origin） | ❌ | 不迁：hooks 上报的触发点不准确，改由 MCP 工具层 `tool_status` 事件替代（见「五、AI 状态」） |
| 端口被占用不杀占用者 | ✅ | ChannelStartSkipError |

## 二、会话与 review/reply（聊天式）

| 项 | 状态 | 说明 |
|---|---|---|
| 展示会话、/new-session、/sessions*、/sessions/load=410 | ✅ | sessions.ts |
| 会话持久化（SQLite，project_id） | ✅ | devtailor-store（bun:sqlite） |
| /review 串行队列、queued/queueDepth | ⛔ 有意删除 | 发送即完成：202 `{ok, turnId, sessionId}`，每条直接推送，无 429 |
| reply 语义 | 🟡 改 | 每次 reply = 一条独立 assistant 消息；`final` 接受但忽略；无 `done`；turn_id 仅路由标签（未知 → 错误） |
| /cancel、kind=cancel | 🟡 改 | 取消该项目未决审批/提问卡 + `tool_status canceled` + kind=cancel；不再有 not_running / 迟到回复丢弃 |
| 10 分钟超时、30 秒无响应提示 | ⛔ 有意删除 | 审批/提问卡 300s 超时不变 |
| 无在线 Claude 时明确报错 | ✅ | 503 no_claude_instance |
| 项目通道路由（projectId） | 🟡 | 服务端 ✅；**扩展尚未发 projectId**（任务 #2） |
| SSE 断开 3s 宽限期 deactivate | ✅ | |
| done / isProcessing / queue_status 事件 | ⛔ 有意删除 | 需 e2e 确认扩展侧不依赖（扩展需适配） |

## 三、prompt 与输入

| 项 | 状态 | 说明 |
|---|---|---|
| buildPrompt 完整版（URL、意图、selector、组件、样式、outerHTML、bbox） | ✅ | prompt-builder.ts，`/review` 经 review-content.ts 调用（review-wiring.test.ts） |
| 截图落盘 + `## Screenshots` 路径清单（8MB、格式白名单、文件名受控） | ✅ | inbound-images.ts + review-content.ts，落 `<dataDir>/images/<turnId>-<n>.<ext>`（review-wiring.test.ts） |
| 设计规范 DESIGN.md（上传/启停/删除，路径注入 prompt） | ✅ | design-docs.ts + design-docs-mount.ts，插件挂载 `/design-docs` 并经 `server.designDocPaths` 注入 `## Design Spec`（review-wiring.test.ts） |
| 元素库 HTTP 路由 + 三个本地 MCP 工具 | ✅ | element-routes/element-mount/element-local |

## 四、浏览器工具

| 项 | 状态 | 说明 |
|---|---|---|
| 19 个工具定义 + BrowserActionRouter | ✅ | |
| NO_ACTIVE_TAB 带 hint | ✅ | |
| 工具返回截图转 MCP image content | ⬜ | 当前为占位文字 + 落盘路径（任务 A 一并处理） |
| 工具结果最多 8 张图、落盘 shot-<ts>-<n> | ✅ | |

## 五、审批、状态、插件

| 项 | 状态 | 说明 |
|---|---|---|
| ApprovalRouter / QuestionRouter 传输层（/approval-decision、/question-answer） | ✅ | `channels/devtailor/approval-router.ts` / `question-router.ts`（事件契约与 Bridge 一致）+ `server.ts` 两个 POST 路由；原单测逐条迁移（approval-router.test.ts / question-router.test.ts） |
| 权限转发 permission relay（Claude 权限请求 → 侧边栏卡片 → 裁决回传） | ✅ | 分流规则（`routes/approval.ts` 最小钩子 + `DevTailorServer#canApproveInSidebar`）：请求所属实例 `projectId` 的项目在 devtailor 里**有兼容的在线 SSE client**（`hasClientFor`，不再要求进行中 turn）→ 只推该项目 SSE（发起 client `approval_request`、其余 `approval_pending`），不推 IM / 不写 pending / 不写 chat-history，裁决经 `sendPermissionVerdict` 回传到发起实例；没有 client → 完全走原 IM 流程不变。300s 无裁决：不回传、广播 approval_resolved(rejected, reason=timeout)，由终端弹窗接管（与 Bridge 一致，hub-client 收到 success 不会自动 deny）、`/cancel` 时取消未决卡片。见 approval-wiring.test.ts |
| AI 状态（hooks 上报：AgentStatus 状态机、/agent-status、SSE agent_status、claude-plugin/hooks/report.cjs） | ✅ | 由 MCP 工具层 `tool_status` 事件替代（`runBrowserAction` → running / success / error / timeout，见 DEVTAILOR.md「工具调用事件」与 tool-status.test.ts）；原 hooks 方案已放弃。**hooks 不迁**（原因同上：触发点不准） |
| Claude 插件：skills/devtailor-browser、commands/status.md | ✅ | `skills/devtailor-browser/SKILL.md` 已按 Hub 形态重写（`<channel source="hub" hub_channel="devtailor">`、`mcp__hub__*` 前缀、截图落 Hub 数据目录），`scripts/install-devtailor-skill.sh` 把它符号链接到 `~/.claude/skills/`。**插件形态不迁**：hub-client 已由 `forge-hub install` 注册为用户级 MCP server `hub`（`~/.claude.json` 的 `mcpServers.hub`），再叠 plugin 会让同一 hub-client 双连接；**commands/status.md 也不迁**，内容并入 skill 末尾「排查连接」小节 |
| scripts/claude-devtailor.sh 启动脚本 | ✅ | 改为 `claude --dangerously-load-development-channels server:hub "$@"`（不再用 plugin 条目），另加 Hub 存活 / 34781 占用者 / MCP 注册 / skill 检查，`export DEVTAILOR_PROJECT_DIR`；见 DEVTAILOR.md「启动入口」与 tests/launch.test.ts |
| /model-config 等已删除路由 | ❌ | Bridge 已删除，不迁 |

## 六、扩展侧（DOM-Review 仓库，需单独改）

| 项 | 状态 | 说明 |
|---|---|---|
| 扩展请求带 projectId（/review、/element-targets、/activate、/events） | ⬜ | 任务 #2 |
| 扩展 e2e（npm run e2e:ext）对新 Hub 通过 | ⬜ | 切换前验收线 |

## 七、切换步骤（旧 Hub / 旧 Bridge → 新 Hub）

1. 旧 Hub 由 launchd 托管（com.forge-hub），**kill 会被拉起**，需 `launchctl bootout` / unload 后再停。
2. 新 Hub 默认复用 `~/.forge-hub`（微信账号、allowlist、sync 游标），无需拷贝；先确认旧 Hub 已停，避免两个进程同时轮询同一个微信账号。
3. 启动新 Hub（hub-server），确认 devtailor 通道监听 34781、微信通道登录成功。
4. 发一条微信测试消息，用户回复后确认收发链路。
5. 旧 Hub 的 launchd plist 改指向新项目（或保留旧的备份后替换），确认开机自启。
6. 验收通过后删除旧 Bridge 与旧 Hub 的运行配置，保留 DOM-Review 的扩展。

## 八、中期重构（不挡路）

- 隔离由“跳过名单”改为 devtailor 独立通道线（只复用实例路由和 WS 推送）。
- 去掉固定发送方 `devtailor-local` 入白名单、router.ts 里为 devtailor 跳过 @mention 的绕弯。
- 修 hub-server 测试文件 3 处类型报错。
- 安全评估（用户已确认先功能后评估）：微信 turn 可无限制驱动已登录浏览器、Hub 默认无 token 的 GET 路由。
