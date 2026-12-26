/**
 * Hub-Bot — Edge Node Reconnect Grace, MCP Tunnel Proxy & Remote Bot Adoption Coordinator (HUB-16 Wave 2-C)
 *
 * Extracted from `BotRuntimeManager` via explicit host dependency injection
 * (ZERO imports of `manager.ts` — strictly acyclic, zero behavior change).
 */

import { AppError } from "../core/http.js";
import type { LogContext } from "../core/logger.js";
import type { EdgeNodeRegistry } from "../nodes/registry.js";
import type {
  EdgeNodeAdoptedBinding,
  EdgeNodeMcpTunnelRequest,
  EdgeNodeMcpTunnelResponse,
  NodeBotView,
} from "../nodes/types.js";
import {
  buildEdgeHubMcpSpec,
  mergeEdgeHubMcpServers,
  removeEdgeHubMcpServers,
} from "./remote-edge-adapter.js";
import type { BotStore } from "./store.js";
import type {
  AgentFrameworkId,
  BotDraftInput,
  BotRecord,
  BotRoleTier,
  BotRuntimeView,
  HubGlobalEvent,
} from "./types.js";

export interface AdoptEdgeBotInput {
  workspaceId?: string;
  name?: string;
  tier?: BotRoleTier;
  roleTitle?: string;
  reportsTo?: string;
  description?: string;
}

export interface EdgeBotCoordinatorHost {
  readonly store: BotStore;
  readonly edgeNodes: EdgeNodeRegistry;
  readonly edgeReconnectGraceMs: number;
  readonly startedAtMs: number;
  now(): Date;
  isHubLocked(): boolean;
  isShuttingDown(): boolean;
  listAwaitingEdgeReconnectBotIds(): string[];
  isAwaitingEdgeReconnect(botId: string): boolean;
  clearAwaitingEdgeReconnect(botId: string, clearLastError?: boolean): void;
  setSlotLastError(botId: string, message: string): void;
  ensureSlotAdapterAttached(bot: BotRecord): void;
  getBotView(botId: string): BotRuntimeView | null;
  startBot(botId: string): Promise<unknown>;
  scheduleMailboxWakeup(botId: string): void;
  emitGlobalEvent(ev: HubGlobalEvent): void;
  dispatchMcpRequest(req: Request, routePath: string): Promise<Response | null>;
  logInfo(msg: string, ctx?: LogContext): void;
  logErr(msg: string, ctx?: LogContext): void;
}

export class EdgeBotCoordinator {
  private readonly host: EdgeBotCoordinatorHost;
  private readonly seenConnectedEdgeNodes = new Set<string>();
  private edgeReconnectGraceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(host: EdgeBotCoordinatorHost) {
    this.host = host;
  }

  markNodeConnected(nodeId: string): void {
    this.seenConnectedEdgeNodes.add(nodeId);
  }

  hasSeenNodeConnected(nodeId: string): boolean {
    return this.seenConnectedEdgeNodes.has(nodeId);
  }

  clearGraceTimer(): void {
    if (this.edgeReconnectGraceTimer) {
      clearTimeout(this.edgeReconnectGraceTimer);
      this.edgeReconnectGraceTimer = null;
    }
  }

  // ── Reconnect Grace Window ───────────────────────────────────────────────

  isWithinEdgeReconnectGraceWindow(): boolean {
    return (
      this.host.edgeReconnectGraceMs > 0 &&
      this.host.now().getTime() - this.host.startedAtMs < this.host.edgeReconnectGraceMs
    );
  }

  scheduleEdgeReconnectGraceExpiry(): void {
    if (
      this.host.isShuttingDown() ||
      this.edgeReconnectGraceTimer ||
      this.host.edgeReconnectGraceMs <= 0
    ) {
      return;
    }
    const remainingMs = Math.max(
      5,
      this.host.edgeReconnectGraceMs - (this.host.now().getTime() - this.host.startedAtMs),
    );
    this.edgeReconnectGraceTimer = setTimeout(() => {
      this.edgeReconnectGraceTimer = null;
      if (this.host.isShuttingDown()) return;
      for (const botId of this.host.listAwaitingEdgeReconnectBotIds()) {
        const bot = this.host.store.getBot(botId);
        const nodeId = bot?.executionHost?.kind === "edge" ? bot.executionHost.nodeId : undefined;
        const online = nodeId ? Boolean(this.host.edgeNodes.getNodeView(nodeId)?.online) : false;
        if (!online) {
          this.host.clearAwaitingEdgeReconnect(botId, false);
          this.host.logInfo(`边缘节点冷启动重连宽限期已过，Bot ${botId} 当前保持离线等待上线`, {
            botId,
            ...(nodeId ? { nodeId } : {}),
          });
        }
      }
    }, remainingMs);
    this.edgeReconnectGraceTimer.unref?.();
  }

  async promotePendingEdgeBotsForNode(nodeId: string): Promise<void> {
    if (this.host.isShuttingDown()) return;
    const bots = this.host.store.listEdgeBotsByNode(nodeId);
    for (const bot of bots) {
      if (!bot.enabled) continue;
      if (!this.host.isAwaitingEdgeReconnect(bot.id)) continue;
      this.host.clearAwaitingEdgeReconnect(bot.id, true);
      this.host.logInfo(`边缘节点已重连上线，正在自动恢复边缘员工 Bot ${bot.id} (${bot.name})`, {
        botId: bot.id,
        nodeId,
      });
      await this.host.startBot(bot.id).catch((err) => {
        this.host.logErr(`边缘节点重连后恢复 Bot ${bot.id} (${bot.name}) 失败: ${String(err)}`, {
          botId: bot.id,
          nodeId,
        });
      });
    }
  }

  // ── Edge MCP Tunnel Proxy ────────────────────────────────────────────────

  async handleEdgeMcpTunnelRequest(
    req: EdgeNodeMcpTunnelRequest,
  ): Promise<EdgeNodeMcpTunnelResponse> {
    const reqBodyId =
      req.body && typeof req.body === "object" && !Array.isArray(req.body)
        ? ((req.body as { id?: unknown }).id ?? null)
        : null;

    const bot = this.host.store.getBot(req.botId);
    const isBound =
      bot?.executionHost?.kind === "edge" && bot.executionHost.nodeId === req.pairingId;
    if (!isBound) {
      return {
        status: 403,
        body: {
          jsonrpc: "2.0",
          id: reqBodyId,
          error: {
            code: -32003,
            message: "FORBIDDEN: 边缘节点无权访问该 Bot 的 MCP 端点",
          },
        },
      };
    }

    const routePath = `/mcp/bots/${encodeURIComponent(bot.id)}`;
    const syntheticReq = new Request(`http://127.0.0.1${routePath}`, {
      method: req.method,
      headers: { "Content-Type": "application/json" },
      ...(req.method === "POST"
        ? {
            body: typeof req.body === "string" ? req.body : JSON.stringify(req.body ?? {}),
          }
        : {}),
    });

    const res = await this.host.dispatchMcpRequest(syntheticReq, routePath);
    if (!res) {
      return {
        status: 404,
        body: {
          jsonrpc: "2.0",
          id: reqBodyId,
          error: { code: -32004, message: "bot_not_found" },
        },
      };
    }

    if (res.status === 202 || res.status === 204) {
      return { status: res.status };
    }

    const text = await res.text();
    if (!text.trim()) {
      return { status: res.status };
    }
    try {
      return { status: res.status, body: JSON.parse(text) };
    } catch {
      return {
        status: res.status,
        body: {
          jsonrpc: "2.0",
          id: reqBodyId,
          error: { code: -32603, message: text.slice(0, 300) },
        },
      };
    }
  }

  // ── Adopted Bindings, Unread Wakeup & Remote Bot Adoption ────────────────

  getAdoptedBindingsForNode(pairingId: string): EdgeNodeAdoptedBinding[] {
    return this.host.store.listEdgeBotsByNode(pairingId).flatMap((b) => {
      if (b.executionHost?.kind !== "edge") return [];
      return [
        {
          remoteBotId: b.executionHost.remoteBotId,
          centerBotId: b.id,
          workspaceId: b.workspaceId,
          name: b.name,
          tier: b.tier,
          ...(b.roleTitle ? { roleTitle: b.roleTitle } : {}),
        },
      ];
    });
  }

  wakeEdgeBotsWithUnreadMail(nodeId: string): void {
    if (this.host.isShuttingDown() || this.host.isHubLocked()) return;
    const bots = this.host.store.listEdgeBotsByNode(nodeId);
    for (const bot of bots) {
      if (!bot.enabled) continue;
      if (this.host.store.countUnreadMailbox(bot.id) > 0) {
        this.host.scheduleMailboxWakeup(bot.id);
      }
    }
  }

  async adoptEdgeBot(
    nodeKey: string,
    remoteBotIdRaw: string,
    input: AdoptEdgeBotInput = {},
  ): Promise<BotRuntimeView> {
    if (this.host.isHubLocked()) {
      throw AppError.locked("Hub 当前处于紧急锁定状态，禁止纳编边缘节点 Bot");
    }
    const remoteBotId = remoteBotIdRaw.trim();
    if (!remoteBotId) {
      throw AppError.badRequest("remoteBotId 不能为空", "VALIDATION_ERROR", {
        field: "remoteBotId",
      });
    }

    let nodeView = this.host.edgeNodes.getNodeView(nodeKey);
    if (!nodeView) {
      throw AppError.notFound("NODE_NOT_FOUND", `边缘节点不存在: ${nodeKey}`);
    }
    if (!nodeView.online) {
      throw new AppError(
        503,
        "NODE_OFFLINE",
        `边缘节点「${nodeView.name || nodeView.label}」当前不在线，无法纳编`,
      );
    }

    const existing = this.host.store.findEdgeBotBinding(nodeView.pairingId, remoteBotId);
    if (existing) {
      throw new AppError(
        409,
        "CONFLICT",
        `远端 Bot「${remoteBotId}」已入编为中心员工「${existing.name}」`,
        { existingBotId: existing.id },
      );
    }

    let remote = nodeView.bots.find((b) => b.bot?.id === remoteBotId) ?? null;
    if (!remote) {
      await this.host.edgeNodes.callRpc<{ bots?: NodeBotView[] }>(nodeView.pairingId, "list_bots", {});
      nodeView = this.host.edgeNodes.getNodeView(nodeView.pairingId)!;
      remote = nodeView.bots.find((b) => b.bot?.id === remoteBotId) ?? null;
    }
    if (!remote) {
      throw AppError.notFound(
        "BOT_NOT_FOUND",
        `边缘节点「${nodeView.name || nodeView.label}」上未找到远端 Bot: ${remoteBotId}`,
      );
    }

    const targetWorkspace = this.host.store.resolveWorkspaceOrThrow(input.workspaceId);
    const tier: BotRoleTier = input.tier ?? "worker";
    let resolvedReportsTo: string | undefined;
    if (tier !== "leader") {
      if (input.reportsTo?.trim()) {
        const hit = this.host.store.findBotByIdOrName(input.reportsTo.trim(), targetWorkspace.id);
        if (!hit) {
          throw AppError.badRequest(
            `当前项目内未找到指定的汇报上级: ${input.reportsTo.trim()}`,
            "VALIDATION_ERROR",
            { field: "reportsTo" },
          );
        }
        resolvedReportsTo = hit.id;
      } else {
        const wsLeader = this.host.store
          .listBots(targetWorkspace.id)
          .find((b) => b.tier === "leader");
        if (wsLeader) resolvedReportsTo = wsLeader.id;
      }
    }

    const rawFw = remote.bot.framework;
    const framework: AgentFrameworkId =
      rawFw === "antigravity" ||
      rawFw === "claude-code" ||
      rawFw === "codex" ||
      rawFw === "opencode" ||
      rawFw === "custom"
        ? rawFw
        : "custom";

    const centerRecord = this.host.store.createBot({
      workspaceId: targetWorkspace.id,
      name: input.name?.trim() || remote.bot.name || remoteBotId,
      description:
        input.description !== undefined ? input.description.trim() : remote.bot.description || "",
      tier,
      roleTitle: input.roleTitle?.trim() || undefined,
      reportsTo: resolvedReportsTo,
      framework,
      frameworkConfig: {
        ...(remote.bot.workingDir ? { workingDir: remote.bot.workingDir } : {}),
        ...(remote.bot.model ? { model: remote.bot.model } : {}),
        skipPermissions:
          typeof remote.bot.skipPermissions === "boolean" ? remote.bot.skipPermissions : true,
      },
      executionHost: {
        kind: "edge",
        nodeId: nodeView.pairingId,
        remoteBotId,
        nodeLabel: nodeView.name || nodeView.label,
      },
      enabled: remote.bot.enabled !== false,
    });

    const { next: mergedMcp } = mergeEdgeHubMcpServers(remote.bot.mcpServers, centerRecord.id);
    try {
      await this.host.edgeNodes.callRpc(nodeView.pairingId, "update_bot", {
        botId: remoteBotId,
        mcpServers: mergedMcp,
      });
    } catch (err) {
      // Roll back center record on remote update failure
      this.host.store.deleteBot(centerRecord.id);
      throw err;
    }

    if (remote.runtime?.status === "running") {
      try {
        await this.host.edgeNodes.callRpc(nodeView.pairingId, "restart_bot", {
          botId: remoteBotId,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.host.setSlotLastError(centerRecord.id, `已纳编但自动重启远端 Bot 失败: ${msg}`);
        this.host.logErr(`纳编后自动重启远端 Bot ${remoteBotId} 失败: ${msg}`, {
          botId: centerRecord.id,
          nodeId: nodeView.pairingId,
          remoteBotId,
        });
      }
    }

    // Attach adapter instance on local slot without issuing duplicate start_bot
    this.host.ensureSlotAdapterAttached(centerRecord);

    this.host.logInfo(`已将远端 Bot ${remoteBotId} 一键纳编为中心员工: ${centerRecord.name}`, {
      botId: centerRecord.id,
      nodeId: nodeView.pairingId,
      remoteBotId,
    });

    this.host.emitGlobalEvent({
      type: "edge_node_updated",
      ts: this.host.now().toISOString(),
      nodeId: nodeView.pairingId,
      reason: "bots_updated",
    });

    return this.host.getBotView(centerRecord.id)!;
  }

  // ── Edge Bot Creation, Config Sync & Detach/Delete Cleanup ───────────────

  async createEdgeBot(nodeKey: string, input: BotDraftInput): Promise<BotRuntimeView> {
    const nodeView = this.host.edgeNodes.getNodeView(nodeKey);
    if (!nodeView) {
      throw AppError.notFound("NODE_NOT_FOUND", `边缘节点不存在: ${nodeKey}`);
    }
    if (!nodeView.online) {
      throw new AppError(
        503,
        "NODE_OFFLINE",
        `边缘节点「${nodeView.name || nodeView.label}」当前不在线，无法创建边缘员工`,
      );
    }
    const workingDir = input.frameworkConfig?.workingDir?.trim() || "";
    if (!workingDir) {
      throw AppError.badRequest(
        "在边缘设备上创建员工时必须指定远端工作目录 workingDir",
        "VALIDATION_ERROR",
        { field: "workingDir" },
      );
    }
    const effectiveModel = input.model?.trim() || input.frameworkConfig?.model?.trim() || undefined;
    let command = input.command?.trim() || undefined;
    let args = Array.isArray(input.args)
      ? input.args.filter((a) => typeof a === "string")
      : undefined;
    // Fallback for UI BotModal custom edge creation where command is entered in frameworkConfig.endpointOrCommand
    if (!command && input.framework === "custom" && input.frameworkConfig?.endpointOrCommand?.trim()) {
      const rawCmd = input.frameworkConfig.endpointOrCommand.trim();
      const tokens =
        rawCmd.match(/"([^"]+)"|'([^']+)'|(\S+)/g)?.map((t) =>
          (t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))
            ? t.slice(1, -1)
            : t,
        ) ?? [];
      if (tokens.length > 0) {
        command = tokens[0];
        if ((!args || args.length === 0) && tokens.length > 1) {
          args = tokens.slice(1);
        }
      }
    }

    const effectiveSkipPermissions = input.frameworkConfig?.skipPermissions ?? true;
    // Create center BotRecord first to obtain canonical `centerBotId` for `/mcp/bots/:id`
    const centerRecord = this.host.store.createBot({
      ...input,
      executionHost: undefined,
      frameworkConfig: {
        ...(input.frameworkConfig ?? {}),
        workingDir,
        skipPermissions: effectiveSkipPermissions,
        ...(effectiveModel ? { model: effectiveModel } : {}),
      },
    });

    let remoteBotId = "";
    try {
      const remoteView = await this.host.edgeNodes.callRpc<NodeBotView>(
        nodeView.pairingId,
        "create_bot",
        {
          name: centerRecord.name,
          description: centerRecord.description,
          framework: centerRecord.framework,
          workingDir,
          ...(command ? { command } : {}),
          ...(args && args.length > 0 ? { args } : {}),
          ...(effectiveModel ? { model: effectiveModel } : {}),
          skipPermissions: effectiveSkipPermissions,
          enabled: centerRecord.enabled,
          mcpServers: [buildEdgeHubMcpSpec(centerRecord.id)],
        },
      );
      remoteBotId =
        remoteView?.bot?.id?.trim() ||
        (typeof (remoteView as unknown as { id?: unknown })?.id === "string"
          ? ((remoteView as unknown as { id: string }).id).trim()
          : "");
      if (!remoteBotId) {
        throw new AppError(502, "ADAPTER_ERROR", "边缘节点创建 Bot 未返回有效的远端 Bot ID");
      }
    } catch (err) {
      // Roll back center record on remote failure to guarantee zero orphan records
      this.host.store.deleteBot(centerRecord.id);
      throw err;
    }

    const boundRecord = this.host.store.updateBot(centerRecord.id, {
      executionHost: {
        kind: "edge",
        nodeId: nodeView.pairingId,
        remoteBotId,
        nodeLabel: nodeView.name || nodeView.label,
      },
    });

    this.host.logInfo(`创建边缘设备员工: ${boundRecord.name} -> ${nodeView.name}/${remoteBotId}`, {
      botId: boundRecord.id,
      framework: boundRecord.framework,
      nodeId: nodeView.pairingId,
      remoteBotId,
    });

    this.host.emitGlobalEvent({
      type: "edge_node_updated",
      ts: this.host.now().toISOString(),
      nodeId: nodeView.pairingId,
      reason: "bots_updated",
    });

    if (boundRecord.enabled) {
      await this.host.startBot(boundRecord.id).catch((err) => {
        this.host.logErr(`新建边缘员工 ${boundRecord.id} 自动启动失败: ${String(err)}`, {
          botId: boundRecord.id,
        });
      });
    }
    return this.host.getBotView(boundRecord.id)!;
  }

  async syncEdgeBotUpdate(
    botId: string,
    before: BotRecord,
    updated: BotRecord,
    patch: Partial<BotDraftInput>,
  ): Promise<void> {
    const edgeHost = updated.executionHost?.kind === "edge" ? updated.executionHost : null;
    if (!edgeHost) return;
    const rpcPatch: Record<string, unknown> = { botId: edgeHost.remoteBotId };
    let hasRemotePatch = false;
    if (patch.name !== undefined && before.name !== updated.name) {
      rpcPatch.name = updated.name;
      hasRemotePatch = true;
    }
    if (patch.description !== undefined && before.description !== updated.description) {
      rpcPatch.description = updated.description;
      hasRemotePatch = true;
    }
    if (before.framework !== updated.framework) {
      rpcPatch.framework = updated.framework;
      hasRemotePatch = true;
    }
    if (
      updated.frameworkConfig.workingDir !== before.frameworkConfig.workingDir &&
      updated.frameworkConfig.workingDir?.trim()
    ) {
      rpcPatch.workingDir = updated.frameworkConfig.workingDir.trim();
      hasRemotePatch = true;
    }
    if (updated.frameworkConfig.model !== before.frameworkConfig.model) {
      rpcPatch.model = updated.frameworkConfig.model?.trim() ?? "";
      hasRemotePatch = true;
    }
    if (updated.frameworkConfig.skipPermissions !== before.frameworkConfig.skipPermissions) {
      rpcPatch.skipPermissions = Boolean(updated.frameworkConfig.skipPermissions);
      hasRemotePatch = true;
    }
    if (patch.enabled !== undefined && before.enabled !== updated.enabled) {
      rpcPatch.enabled = updated.enabled;
      hasRemotePatch = true;
    }
    if (hasRemotePatch && this.host.edgeNodes.getNodeView(edgeHost.nodeId)?.online) {
      try {
        await this.host.edgeNodes.callRpc(edgeHost.nodeId, "update_bot", rpcPatch);
      } catch (err) {
        this.host.logErr(`同步边缘员工 ${botId} 配置至远端失败: ${String(err)}`, {
          botId,
          nodeId: edgeHost.nodeId,
          remoteBotId: edgeHost.remoteBotId,
        });
      }
    }
  }

  async restartEdgeBotIfRunningForMcpChange(botId: string, updated: BotRecord): Promise<void> {
    const edgeHost = updated.executionHost?.kind === "edge" ? updated.executionHost : null;
    if (!edgeHost || !updated.enabled) return;
    const nodeView = this.host.edgeNodes.getNodeView(edgeHost.nodeId);
    const remoteRunning = nodeView?.bots.some(
      (b) => b.bot?.id === edgeHost.remoteBotId && b.runtime?.status === "running",
    );
    if (nodeView?.online && remoteRunning) {
      await this.host.edgeNodes
        .callRpc(edgeHost.nodeId, "restart_bot", { botId: edgeHost.remoteBotId })
        .catch((err) => {
          this.host.logErr(
            `更新外部 MCP 绑定后重启远端 Bot ${edgeHost.remoteBotId} 失败: ${String(err)}`,
            {
              botId,
              nodeId: edgeHost.nodeId,
            },
          );
        });
    }
  }

  async cleanupEdgeBotOnDelete(
    botId: string,
    edgeHost: { nodeId: string; remoteBotId: string },
    deleteRemote: boolean,
  ): Promise<void> {
    const { nodeId, remoteBotId } = edgeHost;
    if (deleteRemote) {
      try {
        await this.host.edgeNodes.callRpc(nodeId, "delete_bot", { botId: remoteBotId });
      } catch (err) {
        this.host.logErr(`级联删除远端 Bot ${remoteBotId} 失败（已继续清理中心记录）: ${String(err)}`, {
          botId,
          nodeId,
          remoteBotId,
        });
      }
      return;
    }

    // Default safe detach: preserve remote Bot and best-effort strip hub-bot MCP entry
    try {
      const nodeView = this.host.edgeNodes.getNodeView(nodeId);
      if (nodeView?.online) {
        let remote = nodeView.bots.find((b) => b.bot?.id === remoteBotId) ?? null;
        if (!remote) {
          await this.host.edgeNodes
            .callRpc<{ bots?: NodeBotView[] }>(nodeId, "list_bots", {})
            .catch(() => {});
          remote =
            this.host.edgeNodes
              .getNodeView(nodeId)
              ?.bots.find((b) => b.bot?.id === remoteBotId) ?? null;
        }
        if (remote) {
          const { next, changed } = removeEdgeHubMcpServers(remote.bot.mcpServers, botId);
          if (changed) {
            await this.host.edgeNodes.callRpc(nodeId, "update_bot", {
              botId: remoteBotId,
              mcpServers: next,
            });
          }
        }
      }
    } catch (err) {
      this.host.logErr(`摘编移除远端 Bot ${remoteBotId} 的 hub-bot MCP 失败（已忽略）: ${String(err)}`, {
        botId,
        nodeId,
        remoteBotId,
      });
    }
  }
}
