#!/usr/bin/env bun
/**
 * agy-tmux-bridge.ts
 *
 * 监听 Forge Hub (hub-server) WebSocket 入站消息，并通过 `tmux send-keys`
 * 将消息注入运行中的交互式 `agy` 终端会话。
 * `agy` 侧配合 hub-client MCP（tools 模式）即可用 `hub_reply` / `reply` 回发消息。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface BridgeOptions {
  target: string;
  channels?: string[];
  instanceId: string;
  hubUrl: string;
  dryRun: boolean;
}

export interface InboundHubMessage {
  type?: string;
  channel?: string;
  from?: string;
  fromId?: string;
  content?: string;
  raw?: Record<string, unknown>;
}

const DEFAULT_HUB_URL = "http://localhost:9900";
const SEND_ENTER_DELAY_MS = 80;
const BETWEEN_MESSAGES_DELAY_MS = 300;
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30000;

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): BridgeOptions | { help: true } {
  let target = env.AGY_TMUX_TARGET ?? "agy";
  let channelsRaw = env.AGY_BRIDGE_CHANNELS ?? "";
  let instanceId = env.AGY_BRIDGE_INSTANCE ?? "";
  let hubUrl = env.FORGE_HUB_URL ?? DEFAULT_HUB_URL;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      return { help: true };
    } else if (arg === "--target" || arg === "-t") {
      target = argv[++i] ?? target;
    } else if (arg === "--channels" || arg === "-c") {
      channelsRaw = argv[++i] ?? "";
    } else if (arg === "--instance" || arg === "-i") {
      instanceId = argv[++i] ?? "";
    } else if (arg === "--hub-url") {
      hubUrl = argv[++i] ?? hubUrl;
    } else if (arg === "--dry-run") {
      dryRun = true;
    }
  }

  const channels = channelsRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (!instanceId) {
    const safeTarget = target.replace(/[^A-Za-z0-9_-]/g, "_");
    instanceId = `agy-tmux-${safeTarget}`;
  }

  return {
    target,
    channels: channels.length > 0 ? channels : undefined,
    instanceId,
    hubUrl: hubUrl.replace(/\/+$/, ""),
    dryRun,
  };
}

export function collapseSingleLine(text: string): string {
  return text
    .replace(/\r\n|\r|\n/g, " | ")
    .replace(/\t/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function formatPromptForTmux(msg: InboundHubMessage): string | null {
  if (msg.type !== "message" && msg.type !== "instance_message") {
    return null;
  }

  const channel = String(msg.channel ?? "unknown");
  const from = collapseSingleLine(String(msg.from ?? "unknown"));
  const fromId = collapseSingleLine(String(msg.fromId ?? ""));
  const content = collapseSingleLine(String(msg.content ?? ""));
  if (!content) return null;

  if (channel === "devtailor") {
    const kind = typeof msg.raw?.kind === "string" ? msg.raw.kind : "review";
    if (kind === "cancel") {
      return null;
    }
    const turnId = typeof msg.raw?.turn_id === "string" ? msg.raw.turn_id : "";
    const pageUrl = typeof msg.raw?.page_url === "string" ? collapseSingleLine(msg.raw.page_url) : "";
    const metaParts = [
      turnId ? `turn_id=${turnId}` : "",
      pageUrl ? `page_url=${pageUrl}` : "",
    ].filter(Boolean);
    const metaStr = metaParts.length > 0 ? ` (${metaParts.join(", ")})` : "";
    return `[DevTailor${metaStr}] ${content} — 处理后请用 reply 工具回复(turn_id="${turnId}")。`;
  }

  return `[${channel} 来自 ${from} | sender_id=${fromId}] ${content} — 处理后请用 hub_reply(channel="${channel}", to="${fromId}", text="...") 回复。`;
}

function readAuthToken(env: NodeJS.ProcessEnv = process.env): string {
  if (env.HUB_API_TOKEN) return env.HUB_API_TOKEN.trim();
  const hubDir = env.FORGE_HUB_DIR ?? path.join(os.homedir(), ".forge-hub");
  const tokenFile = path.join(hubDir, "api-token");
  try {
    if (fs.existsSync(tokenFile)) {
      return fs.readFileSync(tokenFile, "utf-8").trim();
    }
  } catch (err) {
    console.error(`[agy-bridge] 读取 api-token 失败: ${String(err)}`);
  }
  return "";
}

function log(message: string): void {
  const ts = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  console.log(`[${ts}] ${message}`);
}

async function runTmux(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["tmux", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}

async function sendToTmux(target: string, text: string, dryRun: boolean): Promise<void> {
  if (dryRun) {
    log(`[dry-run] tmux -> ${target}: ${text}`);
    return;
  }

  const check = await runTmux(["display-message", "-p", "-t", target, "#{pane_id}"]);
  if (check.code !== 0 || !check.stdout) {
    throw new Error(`找不到 tmux 目标 "${target}": ${check.stderr || "session/pane 不存在"}`);
  }

  const sendText = await runTmux(["send-keys", "-t", target, "-l", "--", text]);
  if (sendText.code !== 0) {
    throw new Error(`tmux send-keys -l 失败: ${sendText.stderr}`);
  }

  await Bun.sleep(SEND_ENTER_DELAY_MS);

  const sendEnter = await runTmux(["send-keys", "-t", target, "Enter"]);
  if (sendEnter.code !== 0) {
    throw new Error(`tmux send-keys Enter 失败: ${sendEnter.stderr}`);
  }
}

function printUsage(): void {
  console.log(`用法:
  bun scripts/agy-tmux-bridge.ts [选项]

选项:
  -t, --target <tmux-target>   tmux 会话/窗格名（默认: agy，或环境变量 AGY_TMUX_TARGET）
  -c, --channels <list>        逗号分隔订阅通道（如 wechat,feishu；默认全部）
  -i, --instance <id>          注册到 Hub 的实例 ID（默认: agy-tmux-<target>）
      --hub-url <url>          Hub 地址（默认: http://localhost:9900）
      --dry-run                仅打印将发送给 tmux 的文本，不实际执行 send-keys
  -h, --help                   显示帮助`);
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if ("help" in parsed) {
    printUsage();
    return;
  }

  const opts = parsed;
  const token = readAuthToken();
  const wsBase = opts.hubUrl.replace(/^http/, "ws");
  const tokenQuery = token ? `&token=${encodeURIComponent(token)}` : "";
  const wsUrl = `${wsBase}/ws?instance=${encodeURIComponent(opts.instanceId)}${tokenQuery}`;
  const projectName = path.basename(process.cwd()) || "agy";

  let stopped = false;
  let activeWs: WebSocket | null = null;

  // 串行发送队列：防止并发消息在 tmux 里交错输入
  let sendChain = Promise.resolve();
  function enqueueTmuxSend(text: string): void {
    sendChain = sendChain
      .then(async () => {
        await sendToTmux(opts.target, text, opts.dryRun);
        log(`➡️  已投递到 tmux(${opts.target}): ${text.slice(0, 100)}${text.length > 100 ? "..." : ""}`);
        await Bun.sleep(BETWEEN_MESSAGES_DELAY_MS);
      })
      .catch((err) => {
        console.error(`[agy-bridge] 投递 tmux 失败: ${String(err)}`);
      });
  }

  const shutdown = () => {
    stopped = true;
    log("正在退出 agy-tmux-bridge...");
    try {
      activeWs?.close(1000, "bridge shutdown");
    } catch {
      /* ignore */
    }
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  log(`启动 agy-tmux-bridge: target=${opts.target}, instance=${opts.instanceId}, channels=${opts.channels?.join(",") ?? "all"}`);

  let retryDelay = RECONNECT_BASE_MS;
  while (!stopped) {
    try {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        activeWs = ws;

        ws.onopen = () => {
          retryDelay = RECONNECT_BASE_MS;
          const readyMsg: Record<string, unknown> = {
            type: "ready",
            isChannel: true,
            projectName,
            tag: "agy-tmux",
            channels: opts.channels ?? ["all"],
          };
          ws.send(JSON.stringify(readyMsg));
          log(`✅ 已连接 Hub (${opts.hubUrl})，等待入站消息...`);
        };

        ws.onmessage = (event) => {
          try {
            const msg = JSON.parse(String(event.data)) as InboundHubMessage;
            if (msg.type === "history" || msg.type === "context" || msg.type === "connected") {
              return;
            }
            if (msg.type === "system") {
              log(`ℹ️  Hub 系统消息: ${collapseSingleLine(String(msg.content ?? ""))}`);
              return;
            }
            const prompt = formatPromptForTmux(msg);
            if (prompt) {
              enqueueTmuxSend(prompt);
            }
          } catch (err) {
            console.error(`[agy-bridge] 消息解析失败: ${String(err)}`);
          }
        };

        ws.onclose = (ev) => {
          activeWs = null;
          reject(new Error(`WebSocket 关闭 (code=${ev.code})`));
        };

        ws.onerror = () => {
          console.error("[agy-bridge] WebSocket 连接错误");
        };
      });
    } catch (err) {
      if (stopped) break;
      console.error(`[agy-bridge] ${String(err)}，${retryDelay / 1000}s 后重连...`);
      await Bun.sleep(retryDelay);
      retryDelay = Math.min(retryDelay * 2, RECONNECT_MAX_MS);
    }
  }
}

if (import.meta.main) {
  await main();
}
