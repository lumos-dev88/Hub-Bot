---
name: hub-bot-architecture
description: >-
  Hub-Bot 核心架构、恒定 Agent Bot 身份（单连续会话与统一时间线）、动态多文件夹工作区作用域（selectedProjectIds + 目录写租约）、单沙箱跨 Bot 协同总线（hub-collab MCP + 共享黑板）、BotAgentAdapter 契约（verifyExecutable 真探活及 ACP / Claude Code / Codex 多目录与 MCP 自动挂载）与 0700/0600 磁盘存储布局规范。当修改运行时管理、适配器、MCP 工具组、自举重启或状态存储时必须先读取本 Skill。
---

# Hub-Bot 核心架构与 Adapter 规范

修改 `BotRuntimeManager`、`BotStore`、`src/adapters/*`、`src/mcp/*` 或 `hub-restart.ts` 时必须遵守以下架构不变量。

## 1. `BotRuntimeManager` 调度、恒定身份与单沙箱协同不变量

1. **顶层项目强隔离 (`Workspace` 项目单切) + 项目内恒定 Agent 身份 (`1 Bot = 1 Session + 1 Timeline`)**：
   - **项目间 100% 隔离（`state/workspaces.json`）**：每个顶层项目（`workspaceId`，默认自动初始化 `ws-default` 无损承接存量资产）拥有各自独立的 `L1 → L2 → L3` 团队、会话句柄、异步信箱、任务看板与共享黑板；MCP 工具（`get_org_chart`、`send_message`、`create_team_task`、`list_team_tasks`、`update_task_status`、`recruit_agent`、`assign_team_role`、`blackboard_*`）严格限定在调用方 Bot 所属 `workspaceId` 内解析与鉴权，跨项目同名岗位零冲突、跨项目 ID 访问直接 `403 FORBIDDEN` 阻断，彻底消除跨项目上下文污染。
   - **项目内多子目录引导（`selectedProjectIds: string[]`）**：在同一个项目内部，每个 `botId` 维护唯一连续会话句柄（`<botId>/session.json`）与统一消息时间线（`<botId>/messages.jsonl`），勾选子文件夹仅引导当前聚焦目录（未勾选 `[]` 即全局工作区访问），同项目内增减子文件夹绝不重置会话。
2. **Per-Bot FIFO 串行队列 (`slot.queue`) 与公平目录写租约 (`DirectoryLeaseManager` / `dir-leases.ts`)**：
   - 同一 `botId` 来自任何入口（微信、钉钉、飞书、DevTailor、Web 控制台、`peer-bot`）的 `dispatchPrompt` 在该 Bot 专属 `slot.queue` 上严格串行。
   - 不同 `botId` 并行执行；当两个独立 Bot 的写回合涉及重叠目录（相同目录或父子目录）时，经独立解耦的 `DirectoryLeaseManager`（`packages/hub-server/src/bots/dir-leases.ts`）按 **Per-Resource 严格 FIFO 公平队列**自动排队防并发写踩踏，同时互不重叠目录与 `isolation: "worktree"` 任务零头阻塞立即并行。
   - **读写分层免锁边界**：`readOnlyScope`（`consult` / `announcement`）、`group`（群聊讨论）与 `scout`（并发快筛汇总）回合免除目录写租约；父 Bot 同步委托子 Bot 时自动继承父 `callChain` 租约避免自锁。
   - **等锁显性反馈、可中断与可观测**：`dispatchPrompt` 先持久化用户消息、置 `activeTurns` 并推送 `turn_start` / `turn_status`（`等待目录写锁（当前由「xxx」占用）…`），再等待租约；`interruptBot` 与 `stopAll` 立即唤醒并中止等锁 waiter；`GET /api/diagnostics` 暴露 `dirLeases: { active, waiting }` 实时锁快照。
3. **三层层级蜂群组织 (`leader -> lead -> worker`) 与异步邮箱自动唤醒 (`mailbox.jsonl`)**：
   - 每个 Bot 拥有层级属性 `tier: "leader" | "lead" | "worker"` 与汇报上级 `reportsTo?: string`（防环校验，删除节点自动上移从属关系）。
   - **L1 `leader`（领导人）**拥有 `recruit_agent` / `assign_team_role` 动态建立负责人与分派员工（受 `maxStaffBots=12` 软上限保护）；**L1 `leader` 与 L2 `lead`（负责人）**拥有 `create_team_task` 派单权；全员标配主流训练原生 `send_message` / `check_mailbox` / `get_org_chart` / `list_team_tasks` / `update_task_status`。
   - **异步投递 + 空闲自动唤醒（对齐 Claude Code Agent Teams `<teammate_message>`）+ 防乒乓跳数预算**：邮件非阻塞写入 `<botId>/mailbox.jsonl`；收件方空闲时以 `<mailbox_inbox><teammate_message ...>` 批量唤醒，仅声明「本回合普通文本输出对其他 Agent 不可见，需沟通时调 `send_message`」，**严禁按 `kind` 做硬编码分类自动回信兜底或强加教条规则**，回复与否完全由模型自主判断；单条自动唤醒链超过 `maxAutoWakeHops=8` 时暂停自动唤醒防死循环。
   - **跨层级直聊项目信息同步与逐级上报协议（`HUB-9`）**：针对人类（L0）直接与非 L1 Bot（`lead`/`worker`）对话的场景，`resolveEscalationTarget(botId)` 在同项目内优先解析已启用 `reportsTo` 并回退同项目首个启用 `leader`（L1 豁免返回 `null`）。人类直聊默认注入主流 Agent Teams 轻量 `<team_context>`（及 MCP `initialize.instructions`）：`report_first` 默认先通过 `send_message(..., kind="proposal", deliveryMode="wakeup")` 上报上级统筹（Codex 同步联动 OS 级 `-s read-only`），`direct_execute` 授权直改后补发 `deliveryMode="passive"` 静默同步；内部/派单回合不注入；若非 L1 Bot 在人类直聊中调用文件写工具且未向直属上级发信，回合结束自动补发 `passive` 变更同步兜底；前端及 REST 另提供确定性一键转报 `POST /api/bots/:botId/escalate`。
   - **派单中断闭环核对 + 有界自愈 + 孤儿任务看门狗 (`task-watchdog.ts`)**：`scheduleMailboxWakeup` 追踪本轮关联的 `assign/ask` `taskId`，回合结束时按任务终态、出站 `send_message` 及子单委派情况做确定性核对——仅对明确瞬时网络/超时错误（含上游软错误文本如 `⚠ There was a network issue...`）延迟 5s 自动续跑最多 **1 次**（要求基于现有进度续做、禁止推倒重来）；不可重试异常、续跑再败或 `silent_exit` 静默丢单（排除合法 L2→L3 拆单）立即向派单方发 `system:watchdog` 中断告警，并在人类派单/派单方不可用/续跑耗尽时同步推入 `Action Queue (待我处理)` 兜底；同时通过 `timers.onTickMaintenance` 周期巡检重启遗留孤儿单（`orphaned_idle`）、暂停执行人（`bot_paused`）与长耗时无进展回合（`turn_stalled`），按 10 分钟同原因冷却去重且受 `HUB_LOCKED` 拦截。
4. **跨 Bot 共享黑板 (`blackboard_read` / `blackboard_write`)、项目全局公告邮箱 (`announcements.json`) 与纯异步通信收口**：
   - 遵循「高带宽契约走共享磁盘/黑板（`<HUB_DIR>/state/blackboard/entries.json`），跨 Agent 派单与沟通**统一走异步邮箱（`create_team_task` / `send_message`）**」。
   - **项目全局公告邮箱与首轮入职指引**：按 `workspaceId` 物理隔离存盘 `<HUB_DIR>/state/workspaces/<workspaceId>/announcements.json`（`0700`/`0600` 原子写），按 `key` 幂等 Upsert（`version++`）、每项目活跃 `pinnedForNewBots: true` 上限 5 条 / 总活跃 20 条 / 正文上限 1500 字；默认静默入箱（`autoWake: false` 零空跑），新 Bot 仅继承 `pinnedForNewBots: true` 常驻信，存量 Bot 接收 `botCreatedAt <= updatedAt` 广播；首次有项目上下文的真实回合自动一次性注入 `<workspace_onboarding no_reply="true">`，非内部非 `scout` 回合静默合并 `<workspace_announcements no_reply="true">`；仅 `autoWake: true` 经独立内部通道 `"announcement"` 空闲唤醒（不写 `mailbox.jsonl`、不扣 `hopCount`）。
   - MCP 工具面**不暴露同步阻塞 RPC 工具（`collaborate_with_bot` / `list_peer_bots` 已从 MCP 下线）**，防止上级回合同步挂起等待下级导致阻塞、串行化与客户端 MCP 工具超时。

## 2. `BotAgentAdapter` 真探活与 MCP 自动挂载契约

所有框架适配器（`packages/hub-server/src/adapters/`）必须遵守统一契约：

1. **启动真探活 (`verifyExecutable`)**：
   - `AcpAdapter`、`ClaudeAdapter`、`CodexAdapter` 在 `start(ctx)` 中必须先调用 `verifyExecutable(command)`（结合 `probeLoginShellPath` 通用 PATH 与 `X_OK` 权限校验）。
   - 命令缺失或不可执行时，**必须立即将状态置为 `status: "error"`、记录 `lastError` 并抛错**，严禁返回“假就绪 (`running`)”；前端 `deriveBotsFromViews` 必须原样映射 `runtime.status === "error"` 与 `lastError`。
2. **宿主环境净化 (`sealChildEnv`)**：
   - 派生子进程前必须剥离 `ANTIGRAVITY_*`、`CLAUDECODE`、`CLAUDE_CODE_SSE_PORT` 等宿主会话环境变量。
3. **Per-Bot `/mcp/bots/:botId` 自动挂载（零全局污染、零 `ps` 泄密）**：
   - **`AcpAdapter`**：在 `session/new` / `session/load` 参数 `mcpServers` 中原生传入 HTTP MCP 描述符。
   - **`ClaudeAdapter`**：在 `os.tmpdir()` 下创建 `0700` 临时目录与 `0600` `mcp-config.json`，将 `--mcp-config <file>` 置于 `--output-format stream-json --verbose` **之前**（防止变长参数吞掉末尾 positional prompt），在 `finally` 中无条件删除临时目录；严禁修改用户 `~/.claude.json`。
   - **`CodexAdapter`**：在 trailing prompt 之前传入 `-c mcp_servers.<safeName>.url="..."` 与 `-c mcp_servers.<safeName>.bearer_token_env_var="HUB_BOT_MCP_TOKEN_<i>"`，将纯 Bearer Token 仅放入子进程私有 `env`（`sealChildEnv(extraEnv)`）；严禁将明文 Token 拼入命令行参数或修改 `~/.codex/config.toml`。
4. **流式工具事件归一化与多模态图片输入（`HUB-10`）**：
   - 三种适配器均须将底层工具调用归一化为 `NormalizedAgentEvent` 的 `tool_start` / `tool_end(ok)` 事件流，支撑 Web 控制台实时工具卡片与 DevTailor 状态同步。
   - **安全媒体与多模态透传**：聊天图片经 `bot-media.ts` 严格魔数校验（仅 PNG/JPEG/WebP/GIF，禁 SVG，≤ 8MB，单条 ≤ 4 张）后 `0700/0600` 落盘 `<HUB_DIR>/state/bots/<botId>/media/`，`messages.jsonl`、队列与 WS 帧**严禁存 Base64** 仅保存轻量 `BotMessageImage` 引用；`AcpAdapter` 在 `initialize` 解析 `agentCapabilities.promptCapabilities` 并在 `session/prompt` 组装官方 ACP `{ type: "image", mimeType, data }` 块（`image === false` 时降级路径提示），`CodexAdapter` 在 `exec` 与 `resume` 均传 `-i <filePath>`（置于 `--json` 之前避免 variadic 参数吞 prompt），`ClaudeAdapter` 将图片目录去重加入 `--add-dir` 并附路径提示由内置 `Read` 查看。
5. **上下文压缩边界感知、防失忆与 `/new` 规范交接文档（`HUB-12`）**：
   - **防压缩失忆**：三适配器分别捕获压缩边界与上下文占用（`AcpAdapter` 捕获 `available_commands_update`、`usage_update` 且压缩期按 `compactionUsageIsStale` 屏蔽旧 `used`、`session/close + session/new` 与 `/compact`；`ClaudeAdapter` 捕获 `system/compact_boundary` 与 `result.usage`/`modelUsage`；`CodexAdapter` 捕获 `context_compacted`/`context_compaction` 与 `turn.completed.usage`）。回合内一旦触发 `context_compacted`，`manager.ts` 立即清零 `slot.lastMemoryFingerprint` / `lastMemorySessionId` 且锁死当轮不再回写旧指纹，确保压缩后下一轮必全量重喂 `<bot_memory>`。
   - **规范交接与 `/new`（`bot-handoff.ts`）**：持久化于 `<HUB_DIR>/state/bots/<botId>/handoffs/`（`0700/0600` 原子写，`index.json` 最近 30 条 + `<id>.md`）；按 7 段标准模板（融合 Anthropic/Pi/Claude/Orca 规范）+ 信任围栏 + 宿主程序确定性提取的 `<touched-files>` 与 `<open-team-tasks>` 生成，复用 `hub-scout` 合规模型并严守 `localOnly` 边界（不合规自动降级 `deterministic_fallback`），落盘联动写入 `HUB-11` 今日日记；重置底层会话不断聊天时间线，插入可折叠 `handoff` 分隔卡，并在新会话首轮一次性消费注入 `<session_handoff>`（发送失败保留不丢棒）；另支持 `/new --clean`（`/clear`）纯空白重置与按框架能力诚实透传的 `/compact`。

## 3. 动态 Streamable HTTP MCP 工具组 (`/mcp/bots/:botId`)

- 工具组定义收敛于 `packages/hub-server/src/mcp/tool-groups.ts`。
- 常驻工具组：`hub-core`（通道回复、聊天历史、安全自举重启）、`hub-collab`（`blackboard_read`、`blackboard_write` 共享黑板）、`hub-swarm`（`get_org_chart`、`send_message`、`check_mailbox`（含 `unreadAnnouncements`）、`list_team_tasks`、`update_task_status` 及按层级开放的 `create_team_task`（支持可选 `tableRef`）/ `recruit_agent` / `assign_team_role` / `publish_announcement`（仅 L1 `leader`））、`hub-schedule`（`schedule_reminder`、`list_reminders`、`cancel_reminder`，持久化 `<HUB_DIR>/state/timers.json`）、`hub-inbox`（`push_action_item`、`list_action_items`，按项目隔离存储 `<HUB_DIR>/state/workspaces/<workspaceId>/actions.json`）、`hub-todos`（`create_todo`、`list_todos`、`update_todo`，物理分文件硬隔离 `todos/personal.json` 与 `todos/ws-<workspaceId>.json`，严禁 L2/L3 读写 `personal`）、`hub-tables`（项目内置 AI 可定义多维表格引擎，物理隔离存储 `<HUB_DIR>/state/workspaces/<workspaceId>/tables.json`，全员开放只读 `list_tables`/`query_rows`/`get_row`，仅 L1 `leader` 开放 `define_table_schema`/`upsert_row`/`comment_row`，MCP 永不暴露物理删除表/行工具；支持 5 表 / 12 列 / 500 行护栏、`swarm-tasks` 实时聚合、`notifyReview` 联动 Action Queue 及 `table_updated` SSE 事件）与 `hub-memory`（`HUB-11` 仿生分层私域长期记忆，全员按 `ctx.botId` 严格私有隔离：`memory_remember`、`memory_journal`、`memory_search`、`memory_forget`，持久化于 `<HUB_DIR>/state/bots/<botId>/memory/` 含 `SOUL.md`、`memory-state.json`、`MEMORY.md`、Archive-First `archive.md`、可一键撤销的 `history.json` 与 `journal/YYYY-MM-DD.md`；支持艾宾浩斯半衰期衰减、隐形字符/提示注入/毒条目拦截、删除即负样本、词面相近提醒、中文短语感知 BM25-IDF 检索、首轮 `<bot_memory>` 注入 + 同会话 `sha256` 指纹零额外 Token 跳过，以及夜间免打扰错峰睡眠整理与 25% 损失熔断、保护 `pinned` 与 `source=user` 并严格遵守 `localOnly` 隐私边界）。
- 条件挂载工具组：`hub-scout`（`scout_run`、`scout_status`、`scout_release`、`scout_result`）仅在 `<HUB_DIR>/state/scout-config.json` 配置并启用时动态挂载（未配置时零暴露）；转后台的批量快筛通过独立内部通道 `"scout"` 走 `slot.queue` 空闲投递 `<scout_results>` 回调唤醒（不写入 `mailbox.jsonl`，不影响 `unreadMailCount` 与 `hopCount`，L1 `leader` 在 `"scout"` 回合可经 `deliverToolReply` 主动推微信）。
- 渠道工具组取决于**该 `botId` 当前已绑定的渠道状态**（绑定微信解锁 `wechat` 工具组；绑定钉钉/飞书解锁对应文件外发工具；绑定微信/钉钉/飞书任一渠道自动解锁 `channel-voice` 统一工具 `send_channel_voice`，底层与 `wechat_send_voice` 共享内置 `TtsService`（`<HUB_DIR>/tts-config.json` `0600` 原子存储，支持阿里云百炼 DashScope `SpeechSynthesizer` 与 OpenAI `/audio/speech` 及旧 `HUB_BOT_TTS_HOOK` 回落），受 `423 HUB_LOCKED` 保护：微信发 MP3 附件，钉钉 ≤58s 转 AMR/OGG 发原生 `sampleAudio`、飞书转 Opus 发原生 `audio` 且无 ffmpeg 自动降级文件；配对至少 1 台 DevTailor 设备解锁 19 项 `devtailor` 浏览器工具）。

## 4. 详细参考手册（按需查阅）

- 全局架构拓扑图、三种适配器参数对照表、自举重启与断点续跑（`hub-restart.ts`）、`~/.hub-bot` `0700/0600` 完整磁盘目录树：[runtime-and-storage.md](./references/runtime-and-storage.md)
