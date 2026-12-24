# Hub-Bot 项目工程红线（Always-On Rules）

本仓库（`hub-bot`）的所有架构规范、HTTP API 契约、日志标准与渠道运维手册统一收口在当前项目的 `.agents/plugins/hub-bot-specs/` Skills 包中维护，**不再在仓库根目录或 `docs/` 下维护散落的规范 Markdown 文件**。

## 1. 三包职责与验证命令（Bun Workspaces）

- `packages/hub-server`（`@hub-bot/server`）：HTTP/WS 控制面（默认 `127.0.0.1:9900`）、`BotStore`、`BotRuntimeManager`、Adapters（ACP / Claude / Codex）、Per-Bot 四大渠道（`wechat` / `dingtalk` / `feishu` / `devtailor`）、`/mcp/bots/:botId` Streamable HTTP MCP。
- `packages/hub-web`（`@hub-bot/web`）：React 19 + TypeScript + Vite + Tailwind CSS v4 控制台（构建至 `packages/hub-web/dist`）。
- `packages/hub-cli`（`@hub-bot/cli`）：`hub-bot` 运维与部署 CLI（零重型第三方依赖）。

常用验证命令（仓库根目录执行）：
- 类型检查：`bun run typecheck`
- 前端检查与构建：`bun run lint:web && bun run build:web`
- 隔离单元测试：`bun test packages/hub-server/src packages/hub-web/src packages/hub-cli/src`

## 2. 测试与环境隔离红线（最高优先级）

1. **严禁触碰真实数据与运行中服务**：测试禁止读写 `~/.hub-bot`、`~/.forge-hub`、`~/Library/LaunchAgents`、`~/.config/systemd/user` 或 `~/bin`；严禁擅自停止或重启宿主机正在运行的 `9900` / `34781` 服务。
2. **强制沙箱预加载**：根级 `test-setup.ts` 将 `HUB_BOT_DIR` 与 `FORGE_HUB_DIR` 重定向至 `/tmp/hub-bot-test-*`。每个含测试的子包必须保留指向 `../../test-setup.ts` 的 `bunfig.toml`。
3. **副作用显式注入**：涉及 `BotStore`、`BotRuntimeManager`、`migrate`、`install` 的测试必须显式传入 `os.tmpdir()` 临时目录并设 `manageOsService: false`。

## 3. 核心安全与架构边界

1. **仅维护四大 Per-Bot 渠道**：`"wechat" | "dingtalk" | "feishu" | "devtailor"`。禁止引入旧版全局共享通道、短码审批、`lock-phrase`、`homeland` 或写 `~/.claude.json` 的遗留逻辑。
2. **权限与脱敏**：运行时目录 `0o700`，凭证与 `hub.log` 统一 `0o600` 原子写入（防符号链接穿透）；公开 API 视图与日志严禁泄露明文 `token` / `clientSecret` / `appSecret` / `dtk_*`。
3. **外发文件沙箱与子进程净化**：渠道外发本地文件必须经 `validateOutboundLocalFilePath` 校验位于 `sendable/`、`devtailor/images/` 或 `<botDir>/media/` 内；拉起 Agent 子进程必须经 `sealChildEnv` 剥离宿主 IDE 会话环境变量。

## 4. 项目管理与任务追踪（Linear 优先）

- 本仓库（`hub-bot`）的所有架构演进、功能拆解与 Issue 跟踪统一通过 **Linear MCP（`linear_linear`，项目：`Hub-Bot 层级蜂群与多 Agent 平台` `P-SAN-2`）** 维护，**不再使用滴答清单（`dida` CLI）**。

## 5. 按需加载专项 Skills 路由

涉及具体模块开发或排障时，**必须先读取对应 Skill**：
- 修改/新增 HTTP 接口、错误码、前端/CLI 解包或日志打印 → 读取 `hub-bot-api-logging`
- 修改 `BotRuntimeManager`、`BotStore`、`AcpAdapter`/`ClaudeAdapter`/`CodexAdapter`、动态 MCP 工具组或自举重启 → 读取 `hub-bot-architecture`
- 修改微信 / 钉钉 / 飞书 / DevTailor 渠道或 `hub-bot` CLI 部署/迁移/诊断 → 读取 `hub-bot-channels-ops`
- 设计、在 OpenPencil 绘制或开发 Hub-Bot 电脑端桌面 UI 与组件 → 读取 `hub-bot-desktop-ui`（含完整 `DESIGN.md`）
