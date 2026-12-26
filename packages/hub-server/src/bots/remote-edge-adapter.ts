/**
 * Hub-Bot — Remote Edge Bot Adapter (`RemoteEdgeAdapter`)
 *
 * Bridges a center Hub employee (`BotRecord` with `executionHost.kind === "edge"`)
 * to its remote runtime on an edge `hub-node` over the `/ws/node` federation tunnel.
 *
 * Key invariants:
 *   1. Zero plaintext `hn_*` tokens persisted — only injects relative URL
 *      `{ name: "hub-bot", url: "/mcp/bots/" + centerBotId }`; the edge node
 *      resolves same-origin URLs and attaches `Bearer hn_*` strictly in memory.
 *   2. Race-free streaming — `subscribeNodeBot` ALWAYS runs BEFORE `send_prompt` RPC.
 *   3. Zero FIFO deadlock — when `EdgeNodeRegistry` broadcasts `NODE_OFFLINE` on
 *      disconnect/revoke, `sendPrompt` rejects immediately and cleans up subscriptions.
 */

import { AppError } from "../core/http.js";
import type { EdgeNodeRegistry } from "../nodes/registry.js";
import type {
  NodeBotStreamEvent,
  NodeBotView,
  NodeMcpServerSpec,
} from "../nodes/types.js";
import type {
  AdapterHealth,
  AdapterStartContext,
  AgentFrameworkId,
  BotAgentAdapter,
  NormalizedAgentEvent,
  PromptInput,
  PromptResult,
} from "./types.js";

export const HUB_BOT_MCP_SERVER_NAME = "hub-bot";

export function buildEdgeHubMcpUrl(centerBotId: string): string {
  return `/mcp/bots/${encodeURIComponent(centerBotId.trim())}`;
}

export function buildEdgeHubMcpSpec(centerBotId: string): NodeMcpServerSpec {
  return {
    name: HUB_BOT_MCP_SERVER_NAME,
    url: buildEdgeHubMcpUrl(centerBotId),
  };
}

function isHubBotMcpEntry(spec: NodeMcpServerSpec, centerBotId?: string): boolean {
  const name = (spec.name ?? "").trim().toLowerCase();
  const url = (spec.url ?? "").trim();
  if (name === HUB_BOT_MCP_SERVER_NAME) return true;
  if (centerBotId && url === buildEdgeHubMcpUrl(centerBotId)) return true;
  return false;
}

/**
 * Ensures `mcpServers` contains `{ name: "hub-bot", url: "/mcp/bots/<centerBotId>" }`
 * with zero inline Authorization headers while preserving all user-configured MCP entries.
 */
export function mergeEdgeHubMcpServers(
  existing: NodeMcpServerSpec[] | undefined,
  centerBotId: string,
): { next: NodeMcpServerSpec[]; changed: boolean } {
  const desired = buildEdgeHubMcpSpec(centerBotId);
  const current = Array.isArray(existing) ? existing : [];

  let matchedExact = false;
  let duplicateOrModified = false;
  const kept: NodeMcpServerSpec[] = [];

  for (const item of current) {
    if (!item || typeof item !== "object") continue;
    if (isHubBotMcpEntry(item, centerBotId)) {
      const hasExactName = item.name === desired.name;
      const hasExactUrl = item.url === desired.url;
      const hasHeaders = Array.isArray(item.headers) && item.headers.length > 0;
      if (!matchedExact && hasExactName && hasExactUrl && !hasHeaders) {
        matchedExact = true;
        kept.push({ name: desired.name, url: desired.url });
      } else {
        duplicateOrModified = true;
      }
      continue;
    }
    kept.push(item);
  }

  if (!matchedExact) {
    kept.push(desired);
    return { next: kept, changed: true };
  }

  return { next: kept, changed: duplicateOrModified };
}

/**
 * Removes the Hub-managed `hub-bot` MCP entry on employee detach while preserving
 * all other user-configured MCP servers untouched.
 */
export function removeEdgeHubMcpServers(
  existing: NodeMcpServerSpec[] | undefined,
  centerBotId?: string,
): { next: NodeMcpServerSpec[]; changed: boolean } {
  const current = Array.isArray(existing) ? existing : [];
  const next = current.filter((item) => {
    if (!item || typeof item !== "object") return false;
    return !isHubBotMcpEntry(item, centerBotId);
  });
  return {
    next,
    changed: next.length !== current.length,
  };
}

function mapRemoteStatus(raw: string | undefined): AdapterHealth["status"] {
  if (raw === "running" || raw === "starting" || raw === "stopped" || raw === "error") {
    return raw;
  }
  return "stopped";
}

function isIgnorableDisconnectError(err: unknown): boolean {
  if (err instanceof AppError) {
    return err.code === "NODE_OFFLINE" || err.code === "NODE_NOT_FOUND" || err.code === "BOT_NOT_FOUND";
  }
  return false;
}

export interface RemoteEdgeAdapterOptions {
  botId: string;
  framework: AgentFrameworkId;
  nodeId: string;
  remoteBotId: string;
  edgeNodes: EdgeNodeRegistry;
}

export class RemoteEdgeAdapter implements BotAgentAdapter {
  readonly framework: AgentFrameworkId;
  private readonly botId: string;
  private readonly nodeId: string;
  private readonly remoteBotId: string;
  private readonly edgeNodes: EdgeNodeRegistry;

  constructor(opts: RemoteEdgeAdapterOptions) {
    this.botId = opts.botId;
    this.framework = opts.framework;
    this.nodeId = opts.nodeId;
    this.remoteBotId = opts.remoteBotId;
    this.edgeNodes = opts.edgeNodes;
  }

  private lookupRemoteBot(): { online: boolean; nodeName: string; remote: NodeBotView | null } {
    const view = this.edgeNodes.getNodeView(this.nodeId);
    if (!view) {
      return { online: false, nodeName: this.nodeId, remote: null };
    }
    const remote = view.bots.find((b) => b.bot?.id === this.remoteBotId) ?? null;
    return {
      online: view.online,
      nodeName: view.name || view.label || this.nodeId,
      remote,
    };
  }

  health(): AdapterHealth {
    const { online, remote } = this.lookupRemoteBot();
    if (!online) {
      return {
        ok: false,
        status: "stopped",
        lastError: "边缘设备离线",
      };
    }
    if (!remote) {
      return {
        ok: false,
        status: "stopped",
        lastError: `远端 Bot 不存在: ${this.remoteBotId}`,
      };
    }
    const status = mapRemoteStatus(remote.runtime?.status);
    return {
      ok: status === "running",
      status,
      ...(remote.runtime?.sessionId ? { sessionId: remote.runtime.sessionId } : {}),
      ...(remote.runtime?.lastError ? { lastError: remote.runtime.lastError } : {}),
      ...(remote.runtime?.currentModelId ? { currentModelId: remote.runtime.currentModelId } : {}),
      ...(Array.isArray(remote.runtime?.availableModels) && remote.runtime.availableModels.length > 0
        ? { availableModels: remote.runtime.availableModels }
        : {}),
    };
  }

  private async ensureRemoteReady(log?: (msg: string) => void): Promise<void> {
    let { online, nodeName, remote } = this.lookupRemoteBot();
    if (!online) {
      throw new AppError(503, "NODE_OFFLINE", `边缘设备「${nodeName}」当前不在线`);
    }

    // If snapshot hasn't populated the remote bot yet (e.g. immediately after reconnect),
    // fetch fresh list_bots before merging MCP so we never clobber user-defined MCP servers.
    if (!remote) {
      try {
        await this.edgeNodes.callRpc<{ bots?: NodeBotView[] }>(this.nodeId, "list_bots", {});
        ({ online, nodeName, remote } = this.lookupRemoteBot());
      } catch (err) {
        if (!isIgnorableDisconnectError(err)) throw err;
      }
    }

    let mcpUpdated = false;
    if (remote) {
      const { next, changed } = mergeEdgeHubMcpServers(remote.bot.mcpServers, this.botId);
      if (changed) {
        await this.edgeNodes.callRpc(this.nodeId, "update_bot", {
          botId: this.remoteBotId,
          mcpServers: next,
        });
        mcpUpdated = true;
        log?.(`已为远端 Bot ${this.remoteBotId} 注入中心 Hub MCP (${buildEdgeHubMcpUrl(this.botId)})`);
      }
    }

    const currentStatus = remote?.runtime?.status;
    if (currentStatus === "running" && mcpUpdated) {
      await this.edgeNodes.callRpc(this.nodeId, "restart_bot", {
        botId: this.remoteBotId,
      });
    } else if (currentStatus !== "running") {
      await this.edgeNodes.callRpc(this.nodeId, "start_bot", {
        botId: this.remoteBotId,
      });
    }
  }

  async start(ctx: AdapterStartContext): Promise<void> {
    await this.ensureRemoteReady(ctx.log);
  }

  async stop(): Promise<void> {
    try {
      await this.edgeNodes.callRpc(this.nodeId, "stop_bot", {
        botId: this.remoteBotId,
      });
    } catch (err) {
      if (isIgnorableDisconnectError(err)) return;
      throw err;
    }
  }

  async interrupt(): Promise<void> {
    try {
      await this.edgeNodes.callRpc(this.nodeId, "interrupt_bot", {
        botId: this.remoteBotId,
      });
    } catch (err) {
      if (isIgnorableDisconnectError(err)) return;
      throw err;
    }
  }

  async setModel(modelId: string): Promise<void> {
    const clean = modelId.trim();
    if (!clean) return;
    await this.edgeNodes.callRpc(this.nodeId, "update_bot", {
      botId: this.remoteBotId,
      model: clean,
    });
  }

  async sendPrompt(
    input: PromptInput,
    onEvent?: (ev: NormalizedAgentEvent) => void,
  ): Promise<PromptResult> {
    const { online, nodeName, remote } = this.lookupRemoteBot();
    if (!online) {
      throw new AppError(503, "NODE_OFFLINE", `边缘设备「${nodeName}」当前不在线`);
    }

    // Auto-start stopped remote Bot before sending prompt (also guarantees hub-bot MCP injection)
    if (!remote || remote.runtime?.status !== "running") {
      await this.ensureRemoteReady();
    }

    return await new Promise<PromptResult>((resolve, reject) => {
      let settled = false;
      let expectedTurnId: string | null = null;
      let accumulatedText = "";

      let unsubscribe = () => {};

      const cleanup = () => {
        try {
          unsubscribe();
        } catch {
          // ignore
        }
      };

      const finishResolve = (result: PromptResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const handleStreamEvent = (ev: NodeBotStreamEvent) => {
        if (settled) return;
        const evType = typeof ev.type === "string" ? ev.type : "";
        if (evType === "connected") return;

        // NODE_OFFLINE synthetic error frame always settles immediately regardless of turnId
        if (evType === "error") {
          const code =
            typeof ev.code === "string" && ev.code.trim() ? ev.code.trim() : "ADAPTER_ERROR";
          const message =
            typeof ev.message === "string" && ev.message.trim()
              ? ev.message.trim()
              : "远端 Bot 执行失败";
          if (
            code !== "NODE_OFFLINE" &&
            expectedTurnId &&
            typeof ev.turnId === "string" &&
            ev.turnId.trim() &&
            ev.turnId.trim() !== expectedTurnId
          ) {
            return;
          }
          onEvent?.({ type: "error", code, message });
          const err =
            code === "NODE_OFFLINE"
              ? new AppError(503, "NODE_OFFLINE", message)
              : new AppError(502, "ADAPTER_ERROR", message);
          finishReject(err);
          return;
        }

        if (
          expectedTurnId &&
          typeof ev.turnId === "string" &&
          ev.turnId.trim() &&
          ev.turnId.trim() !== expectedTurnId
        ) {
          return;
        }

        if (evType === "turn_start") {
          if (!expectedTurnId && typeof ev.turnId === "string" && ev.turnId.trim()) {
            expectedTurnId = ev.turnId.trim();
          }
          return;
        }

        if (evType === "delta") {
          const text = typeof ev.text === "string" ? ev.text : "";
          if (text) {
            accumulatedText += text;
            onEvent?.({ type: "delta", text });
          }
          return;
        }

        if (evType === "reasoning_delta") {
          const text = typeof ev.text === "string" ? ev.text : "";
          if (text) {
            onEvent?.({ type: "reasoning_delta", text });
          }
          return;
        }

        if (evType === "tool_start") {
          const toolId =
            typeof ev.toolId === "string" && ev.toolId.trim()
              ? ev.toolId.trim()
              : `tool-${Date.now().toString(36)}`;
          const fallbackName = typeof ev["name"] === "string" ? ev["name"].trim() : "";
          const rawName =
            typeof ev.toolName === "string" && ev.toolName.trim()
              ? ev.toolName.trim()
              : fallbackName || "tool";
          onEvent?.({ type: "tool_start", toolId, name: rawName });
          return;
        }

        if (evType === "tool_end") {
          const toolId = typeof ev.toolId === "string" ? ev.toolId.trim() : "";
          const ok = ev.ok !== false;
          const durationMs =
            typeof ev["durationMs"] === "number" ? ev["durationMs"] : undefined;
          onEvent?.({
            type: "tool_end",
            toolId,
            ok,
            ...(durationMs !== undefined ? { durationMs } : {}),
          });
          return;
        }

        if (evType === "turn_end" || evType === "done") {
          const fallbackFinal = typeof ev["finalText"] === "string" ? ev["finalText"] : "";
          const rawFinal =
            typeof ev.text === "string" && ev.text.length > 0
              ? ev.text
              : fallbackFinal.length > 0
                ? fallbackFinal
                : accumulatedText;
          const rawSid = typeof ev["sessionId"] === "string" ? ev["sessionId"].trim() : "";
          const sessionId = rawSid || this.lookupRemoteBot().remote?.runtime?.sessionId;
          const stopReason =
            ev.status === "interrupted" ? "interrupted" : undefined;
          onEvent?.({
            type: "done",
            finalText: rawFinal,
            ...(sessionId ? { sessionId } : {}),
          });
          finishResolve({
            finalText: rawFinal,
            ...(sessionId ? { sessionId } : {}),
            ...(stopReason ? { stopReason } : {}),
          });
        }
      };

      // Subscribe FIRST before invoking send_prompt RPC so zero early stream frames are ever dropped
      try {
        const sub = this.edgeNodes.subscribeNodeBot(
          this.nodeId,
          this.remoteBotId,
          handleStreamEvent,
        );
        unsubscribe = sub.unsubscribe;
      } catch (err) {
        finishReject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      void this.edgeNodes
        .callRpc<{ turnId?: string }>(this.nodeId, "send_prompt", {
          botId: this.remoteBotId,
          text: input.text,
        })
        .then((rpcRes) => {
          if (settled) return;
          if (rpcRes && typeof rpcRes.turnId === "string" && rpcRes.turnId.trim()) {
            expectedTurnId = rpcRes.turnId.trim();
          }
        })
        .catch((err) => {
          finishReject(err instanceof Error ? err : new Error(String(err)));
        });
    });
  }
}
