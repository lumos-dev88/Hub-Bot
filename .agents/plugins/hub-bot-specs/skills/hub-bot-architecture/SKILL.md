---
name: hub-bot-architecture
description: >-
  Hub-Bot 核心架构、BotRuntimeManager Per-Bot FIFO 串行调度、多项目热切换、BotAgentAdapter 契约（verifyExecutable 真探活及 ACP / Claude Code / Codex MCP 自动挂载）、动态 Streamable HTTP MCP 工具组与 0700/0600 磁盘存储布局规范。当修改运行时管理、适配器、MCP 工具组、自举重启或状态存储时必须先读取本 Skill。
---

# Hub-Bot 核心架构与 Adapter 规范

修改 `BotRuntimeManager`、`BotStore`、`src/adapters/*`、`src/mcp/*` 或 `hub-restart.ts` 时必须遵守以下架构不变量。

## 1. `BotRuntimeManager` 调度与多项目不变量

1. **Per-Bot FIFO 串行队列 (`slot.queue`)**：
   - 同一 `botId` 来自任何入口（微信、钉钉、飞书、DevTailor、Web 控制台）的 `dispatchPrompt` 与项目切换操作，必须挂载在该 Bot 专属的 `slot.queue` 上严格串行执行，防止同一工作区并发写冲突与会话状态损坏。
   - 不同 `botId` 之间拥有独立 `BotSlot`，完全并行、互不阻塞。
2. **多项目工作区热切换 (`switchProject`)**：
   - 每个 Bot 维护多个 `BotProjectRecord`（`{ id, name, workingDir, sessionId }`）与按项目隔离的 `messages.jsonl`。
   - 切换项目时优先调用 `adapter.switchSession({ cwd, resumeSessionId, model })` 原地秒切（不重启 `agy acp` 子进程）；不支持原地切换的短进程适配器更新活跃项目指针并在下一回合自动按新目录与对应 `sessionId` 执行。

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
4. **流式工具事件归一化**：
   - 三种适配器均须将底层工具调用归一化为 `NormalizedAgentEvent` 的 `tool_start` / `tool_end(ok)` 事件流，支撑 Web 控制台实时工具卡片与 DevTailor 状态同步。

## 3. 动态 Streamable HTTP MCP 工具组 (`/mcp/bots/:botId`)

- 工具组定义收敛于 `packages/hub-server/src/mcp/tool-groups.ts`。
- 暴露哪些工具取决于**该 `botId` 当前已绑定的渠道状态**（`hub-core` 常驻；绑定微信解锁 `wechat` 工具组；配对至少 1 台 DevTailor 设备解锁 19 项 `devtailor` 浏览器工具），而非单条入站消息来源，从而兼顾上下文瘦身与“微信发指令 → 操控本机浏览器截图 → 发回微信”的跨渠道协同。

## 4. 详细参考手册（按需查阅）

- 全局架构拓扑图、三种适配器参数对照表、自举重启与断点续跑（`hub-restart.ts`）、`~/.hub-bot` `0700/0600` 完整磁盘目录树：[runtime-and-storage.md](./references/runtime-and-storage.md)
