---
name: hub-bot-channels-ops
description: >-
  Hub-Bot 四大免公网 Per-Bot 专属渠道（微信 iLink、钉钉 Stream 模式、飞书 SDK 长连接、DevTailor 局域网配对网关）实现规范、媒体沙箱校验与 hub-bot CLI（status/doctor/bots/logs/lock/unlock/migrate/install/sync/uninstall）运维排障指南。当开发调试渠道、处理文件/语音收发或执行服务迁移部署时必须先读取本 Skill。
---

# Hub-Bot 四大渠道与 CLI 运维规范

开发或排查 `packages/hub-server/src/channels/*` 与 `packages/hub-cli/src/*` 时必须遵循本规范。

## 1. Per-Bot 渠道隔离与统一契约

1. **四大标准免公网渠道 (`BotChannelType`)**：
   - `wechat`：Per-Bot iLink 二维码扫码 + 独立长轮询协程（`sync-buf.json` 游标），扫码微信号自动加入该 Bot 的 `allowlist.json`。
   - `dingtalk`：企业内部机器人 **Stream 模式**（出站 WebSocket），按 Bot 独立持有 `clientId` / `clientSecret`。
   - `feishu`：官方 `@larksuiteoapi/node-sdk` `WSClient` 长连接（支持 `feishu` 国内版与 `lark` 国际版），订阅 `im.message.receive_v1`。
   - `devtailor`：局域网网关（默认 `:34781`）+ 5 分钟有效、单次兑换即销毁的 6 位配对码（`dt://<host>:<port>#<code>`）；兑换签发 `dtk_*` 设备令牌，服务端 `tokens.json` **仅存 SHA-256 `tokenHash`**，支持单 Bot 多设备配对与独立吊销。
2. **凭证与状态隔离**：
   - 所有渠道凭证必须以 `0600` 权限存放在 `<HUB_BOT_DIR>/state/bots/<botId>/channels/<type>/` 下；`GET /api/bots` 等公开视图仅返回脱敏摘要（如前缀截断的 `clientId` / `appId`、已配对设备 `tokenId` 与 `label`）。
3. **全局紧急锁 (`isLocked()`) 与白名单拦截**：
   - 当 Hub 处于紧急锁定状态（`POST /api/lock` 或 `hub-bot lock`）时，所有外部入站消息路由及主动外发工具必须立即阻断。
   - 入站与出站媒体文件必须通过 `packages/hub-server/src/core/media-guard.ts` 校验文件名净化、大小上限及真实路径包含关系（外发本地文件仅限 `sendable/`、`devtailor/images/`、`<botDir>/media/`）。

## 2. `hub-bot` CLI 运维与平滑迁移规范

- **目录兼容回退 (`resolveHubDir`)**：优先读取 `HUB_BOT_DIR` → 默认 `~/.hub-bot`；若 `~/.hub-bot` 不存在且存在旧 `~/.forge-hub`，自动无感回退读取旧目录（微信免重登）。
- **非破坏性迁移 (`hub-bot migrate [--dry-run]`)**：仅复制有效资产（`api-token`、`hub-config.json`、`state/bots/`、`devtailor/`、`sendable/`）并强制修正为 `0700`/`0600` 权限，主动跳过废弃遗留文件，且绝不删除源目录。
- **服务安装与同步 (`hub-bot install` / `sync` / `uninstall`)**：将三包运行时快照部署至 `<HUB_BOT_DIR>/package/`，注册 macOS LaunchAgent (`com.hub-bot.plist`) 或 Linux systemd 用户单元 (`hub-bot.service`) 并软链 `~/bin/hub-bot`；`uninstall` 仅卸载服务与代码包，完整保留用户状态数据。

## 3. 详细参考手册（按需查阅）

- 微信 / 钉钉开放平台 / 飞书开放平台 / DevTailor 扩展完整接入步骤、权限清单与 `hub-bot doctor` / `hub-bot logs` 常见故障排查表：[channels-and-cli-runbook.md](./references/channels-and-cli-runbook.md)
