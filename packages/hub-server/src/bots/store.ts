/**
 * Hub-Bot — Per-Bot Persistent Store
 *
 * Layout under <HUB_DIR>/state/bots/ (or <HUB_DIR>/bots/):
 *   bots.json                                 # Bot definitions (no channel secrets)
 *   <botId>/projects.json                     # Per-Bot workspace folder pool & multi-select `selectedProjectIds`
 *   <botId>/session.json                      # Single continuous Agent session handle per Bot
 *   <botId>/messages.jsonl                    # Single unified continuous timeline per Bot
 *   <botId>/channels/wechat/account.json      # chmod 0600, per-Bot WeChat credentials
 *   <botId>/channels/wechat/allowlist.json    # per-Bot WeChat allowlist
 *   <botId>/channels/wechat/sync-buf.json     # per-Bot WeChat sync cursor
 *   <botId>/channels/dingtalk/credentials.json# chmod 0600, per-Bot DingTalk Stream credentials
 *   <botId>/channels/dingtalk/allowlist.json  # per-Bot DingTalk allowlist
 *   <botId>/channels/feishu/credentials.json  # chmod 0600, per-Bot Feishu SDK credentials
 *   <botId>/channels/feishu/allowlist.json    # per-Bot Feishu allowlist
 *   <botId>/channels/devtailor/tokens.json    # chmod 0600, SHA-256 hashes of paired botTokens
 *
 * Shared single-sandbox collaboration blackboard:
 *   <HUB_DIR>/state/blackboard/entries.json   # chmod 0600, cross-Bot structured notes & contracts
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  readJsonSafeWithQuarantine,
  writeJsonAtomicSafe,
  writeTextAtomicSafe,
} from "../core/atomic-store.js";
import { resolveBotsRootDir, resolveHubDir } from "../core/env.js";
import { AppError } from "../core/http.js";
import { StatValidatedJsonlCache } from "../core/jsonl-cache.js";
import { createLogger } from "../core/logger.js";
import { resolveDepartmentLeaderId } from "./org-hierarchy.js";
import {
  DEFAULT_WORKSPACE_ID,
  type BotBlackboardEntry,
  type BotChannelType,
  type BotDraftInput,
  type BotExecutionHost,
  type BotMailboxMessage,
  type BotMessageRecord,
  type BotProjectRecord,
  type BotRecord,
  type BotRoleTier,
  type BotWorkspaceState,
  type DevTailorDeviceSummary,
  type DevTailorTokenRecord,
  type DingTalkBotCredentials,
  type FeishuBotCredentials,
  type MailboxDeliveryMode,
  type MailboxMessageKind,
  type SwarmTaskRecord,
  type SwarmTaskStatus,
  type SwarmTaskWorktreeRecord,
  type TableRowRef,
  type TaskInterruptionReason,
  type WechatBotAccount,
  type WorkspaceDraftInput,
  type WorkspaceGitSyncConfig,
  type WorkspaceRecord,
} from "./types.js";

export { resolveHubDir };

const VALID_BOT_ID = /^[a-zA-Z0-9_-]{1,64}$/;
const VALID_FRAMEWORKS = new Set(["antigravity", "claude-code", "codex", "opencode", "custom"]);
const VALID_ROLE_TIERS = new Set<BotRoleTier>(["leader", "lead", "worker"]);
const VALID_TASK_STATUSES = new Set<SwarmTaskStatus>([
  "pending",
  "in_progress",
  "review",
  "completed",
  "blocked",
]);
const PAIR_CODE_TTL_MS = 5 * 60 * 1000;

export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf-8").digest("hex");
}

const storeLogger = createLogger({ module: "bot-store" });

function isJsonObject(v: unknown): boolean {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function ensureDir(dir: string, mode = 0o700): void {
  fs.mkdirSync(dir, { recursive: true, mode });
}

function writeJsonAtomic(filePath: string, data: unknown, mode?: number): void {
  writeJsonAtomicSafe(filePath, data, { fileMode: mode ?? 0o600, logger: storeLogger });
}

export function detectLanIpv4(): string {
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const iface of entries) {
      if (iface.family === "IPv4" && !iface.internal && iface.address) {
        return iface.address;
      }
    }
  }
  return "127.0.0.1";
}

export interface ActivePairCode {
  code: string;
  botId: string;
  host: string;
  port: number;
  connectCode: string;
  expiresAt: number;
}

export class BotStore {
  readonly hubDir: string;
  readonly botsRoot: string;
  private readonly pairCodes = new Map<string, ActivePairCode>();
  private readonly unifiedMessageBots = new Set<string>();
  private readonly messagesCache = new StatValidatedJsonlCache<BotMessageRecord>();
  private readonly mailboxCache = new StatValidatedJsonlCache<BotMailboxMessage>();

  constructor(hubDir?: string) {
    this.hubDir = resolveHubDir(hubDir);
    this.botsRoot = resolveBotsRootDir(this.hubDir);
  }

  private assertBotId(botId: string): void {
    if (!VALID_BOT_ID.test(botId)) {
      throw AppError.badRequest(`非法的 Bot ID: ${botId}`, "VALIDATION_ERROR", { field: "botId" });
    }
  }

  private botsFile(): string {
    return path.join(this.botsRoot, "bots.json");
  }

  botDir(botId: string): string {
    this.assertBotId(botId);
    return path.join(this.botsRoot, botId);
  }

  channelDir(botId: string, channel: BotChannelType): string {
    return path.join(this.botDir(botId), "channels", channel);
  }

  mediaDir(botId: string): string {
    return path.join(this.botDir(botId), "media");
  }

  memoryDir(botId: string): string {
    return path.join(this.botDir(botId), "memory");
  }

  handoffsDir(botId: string): string {
    return path.join(this.botDir(botId), "handoffs");
  }

  // ── Top-Level Isolated Workspaces (<HUB_DIR>/state/workspaces.json) ───────

  private workspacesFile(): string {
    return path.join(this.hubDir, "state", "workspaces.json");
  }

  private buildDefaultWorkspace(): WorkspaceRecord {
    const ts = "2026-01-01T00:00:00.000Z";
    return {
      id: DEFAULT_WORKSPACE_ID,
      name: "默认项目",
      description: "默认独立项目空间",
      createdAt: ts,
      updatedAt: ts,
    };
  }

  private normalizeWorkspaceGitSync(raw: unknown): WorkspaceGitSyncConfig | undefined {
    if (!isJsonObject(raw)) return undefined;
    const obj = raw as Record<string, unknown>;
    const mode = obj.mode === "external" ? "external" : obj.mode === "internal" ? "internal" : null;
    if (!mode) return undefined;
    const repoName = typeof obj.repoName === "string" && obj.repoName.trim() ? obj.repoName.trim() : undefined;
    const repoUrl = typeof obj.repoUrl === "string" && obj.repoUrl.trim() ? obj.repoUrl.trim() : undefined;
    const defaultBranch =
      typeof obj.defaultBranch === "string" && obj.defaultBranch.trim()
        ? obj.defaultBranch.trim()
        : undefined;
    return {
      mode,
      ...(repoName ? { repoName } : {}),
      ...(repoUrl ? { repoUrl } : {}),
      ...(defaultBranch ? { defaultBranch } : {}),
    };
  }

  listWorkspaces(): WorkspaceRecord[] {
    const raw = readJsonSafeWithQuarantine<unknown>(this.workspacesFile(), null, {
      validate: Array.isArray,
      logger: storeLogger,
    });
    if (Array.isArray(raw) && raw.length > 0) {
      return (raw as WorkspaceRecord[]).map((w) => {
        const gitSync = this.normalizeWorkspaceGitSync(w.gitSync);
        return {
          id: String(w.id || DEFAULT_WORKSPACE_ID).trim(),
          name: String(w.name || "默认项目").trim(),
          description: typeof w.description === "string" ? w.description.trim() : "",
          ...(typeof w.rootDir === "string" && w.rootDir.trim() ? { rootDir: w.rootDir.trim() } : {}),
          ...(gitSync ? { gitSync } : {}),
          createdAt: w.createdAt || "2026-01-01T00:00:00.000Z",
          updatedAt: w.updatedAt || "2026-01-01T00:00:00.000Z",
        };
      });
    }
    return [this.buildDefaultWorkspace()];
  }

  defaultWorkspaceId(): string {
    return this.listWorkspaces()[0]?.id ?? DEFAULT_WORKSPACE_ID;
  }

  getWorkspace(workspaceId: string): WorkspaceRecord | null {
    const trimmed = typeof workspaceId === "string" ? workspaceId.trim() : "";
    if (!trimmed) return null;
    return this.listWorkspaces().find((w) => w.id === trimmed) ?? null;
  }

  resolveWorkspaceOrThrow(workspaceId?: string): WorkspaceRecord {
    const trimmed = workspaceId?.trim();
    if (!trimmed) {
      return this.listWorkspaces()[0] ?? this.buildDefaultWorkspace();
    }
    const hit = this.getWorkspace(trimmed);
    if (!hit) {
      throw AppError.notFound("WORKSPACE_NOT_FOUND", `顶层项目不存在: ${trimmed}`);
    }
    return hit;
  }

  createWorkspace(input: WorkspaceDraftInput): WorkspaceRecord {
    const name = (input.name ?? "").trim();
    if (!name) {
      throw AppError.badRequest("项目名称不能为空", "VALIDATION_ERROR", { field: "name" });
    }
    const existing = this.listWorkspaces();
    const now = new Date().toISOString();
    const gitSync = this.normalizeWorkspaceGitSync(input.gitSync);
    const record: WorkspaceRecord = {
      id: `ws-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
      name,
      description: (input.description ?? "").trim(),
      ...(input.rootDir?.trim() ? { rootDir: input.rootDir.trim() } : {}),
      ...(gitSync ? { gitSync } : {}),
      createdAt: now,
      updatedAt: now,
    };
    writeJsonAtomic(this.workspacesFile(), [...existing, record], 0o600);
    return record;
  }

  updateWorkspace(workspaceId: string, patch: Partial<WorkspaceDraftInput>): WorkspaceRecord {
    const existing = this.listWorkspaces();
    const idx = existing.findIndex((w) => w.id === workspaceId.trim());
    if (idx === -1) {
      throw AppError.notFound("WORKSPACE_NOT_FOUND", `顶层项目不存在: ${workspaceId}`);
    }
    const cur = existing[idx]!;
    const nextName = patch.name !== undefined ? patch.name.trim() : cur.name;
    if (!nextName) {
      throw AppError.badRequest("项目名称不能为空", "VALIDATION_ERROR", { field: "name" });
    }
    const nextRootDir =
      patch.rootDir !== undefined ? patch.rootDir.trim() : cur.rootDir ?? "";
    const nextGitSync =
      patch.gitSync !== undefined
        ? patch.gitSync === null
          ? undefined
          : this.normalizeWorkspaceGitSync(patch.gitSync)
        : cur.gitSync;
    const updated: WorkspaceRecord = {
      ...cur,
      name: nextName,
      description:
        patch.description !== undefined ? patch.description.trim() : cur.description,
      ...(nextRootDir ? { rootDir: nextRootDir } : {}),
      ...(nextGitSync ? { gitSync: nextGitSync } : {}),
      updatedAt: new Date().toISOString(),
    };
    if (!nextRootDir) delete updated.rootDir;
    if (!nextGitSync) delete updated.gitSync;
    existing[idx] = updated;
    writeJsonAtomic(this.workspacesFile(), existing, 0o600);
    return updated;
  }

  deleteWorkspace(workspaceId: string): boolean {
    const targetId = workspaceId.trim();
    const existing = this.listWorkspaces();
    const hit = existing.find((w) => w.id === targetId);
    if (!hit) return false;
    if (existing.length <= 1) {
      throw AppError.conflict("CONFLICT", "至少需要保留一个项目，不能删除最后一个项目");
    }
    const botsInWs = this.listBots(targetId);
    if (botsInWs.length > 0) {
      throw AppError.conflict(
        "CONFLICT",
        `项目「${hit.name}」下仍有 ${botsInWs.length} 个 Agent，请先移除或迁移后再删除该项目`,
      );
    }
    const nextWorkspaces = existing.filter((w) => w.id !== targetId);
    writeJsonAtomic(this.workspacesFile(), nextWorkspaces, 0o600);

    // Clean up orphaned tasks & blackboard entries belonging to this empty workspace
    const allTasks = this.listSwarmTasks();
    const keptTasks = allTasks.filter((t) => t.workspaceId !== targetId);
    if (keptTasks.length !== allTasks.length) {
      writeJsonAtomic(this.swarmTasksFile(), keptTasks, 0o600);
    }
    const allBb = this.listBlackboardEntries();
    const keptBb = allBb.filter((e) => e.workspaceId !== targetId);
    if (keptBb.length !== allBb.length) {
      writeJsonAtomic(this.blackboardFile(), keptBb, 0o600);
    }
    return true;
  }

  // ── Bot CRUD & Three-Tier Hierarchy (Leader -> Lead -> Worker) ────────────

  private normalizeExecutionHost(raw: unknown): BotExecutionHost | undefined {
    if (!raw || typeof raw !== "object") return undefined;
    const obj = raw as Record<string, unknown>;
    if (obj.kind === "local") {
      return { kind: "local" };
    }
    if (obj.kind === "edge") {
      const nodeId = typeof obj.nodeId === "string" ? obj.nodeId.trim() : "";
      const remoteBotId = typeof obj.remoteBotId === "string" ? obj.remoteBotId.trim() : "";
      if (!nodeId || !remoteBotId) return undefined;
      const nodeLabel = typeof obj.nodeLabel === "string" ? obj.nodeLabel.trim() : "";
      return {
        kind: "edge",
        nodeId,
        remoteBotId,
        ...(nodeLabel ? { nodeLabel } : {}),
      };
    }
    return undefined;
  }

  private normalizeMcpServerIds(raw: unknown): string[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of raw) {
      if (typeof entry !== "string") continue;
      const clean = entry.trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
    }
    return out.length > 0 ? out : undefined;
  }

  private normalizeBotRecord(
    raw: Partial<BotRecord> & { id: string; name: string },
    fallbackWorkspaceId: string,
  ): BotRecord {
    const tier: BotRoleTier =
      raw.tier && VALID_ROLE_TIERS.has(raw.tier) ? raw.tier : "worker";
    const workspaceId =
      typeof raw.workspaceId === "string" && raw.workspaceId.trim()
        ? raw.workspaceId.trim()
        : fallbackWorkspaceId;
    const reportsTo =
      tier === "leader"
        ? undefined
        : typeof raw.reportsTo === "string" && raw.reportsTo.trim()
          ? raw.reportsTo.trim()
          : undefined;
    const executionHost = this.normalizeExecutionHost(raw.executionHost);
    const mcpServerIds = this.normalizeMcpServerIds(raw.mcpServerIds);
    const out: BotRecord = {
      ...(raw as BotRecord),
      workspaceId,
      tier,
      ...(typeof raw.roleTitle === "string" && raw.roleTitle.trim()
        ? { roleTitle: raw.roleTitle.trim() }
        : {}),
      ...(reportsTo ? { reportsTo } : {}),
      ...(executionHost ? { executionHost } : {}),
      ...(mcpServerIds ? { mcpServerIds } : {}),
    };
    if (!executionHost) delete out.executionHost;
    if (!mcpServerIds) delete out.mcpServerIds;
    return out;
  }

  private validateHierarchy(
    existingBots: BotRecord[],
    targetId: string,
    workspaceId: string,
    tier: BotRoleTier,
    rawReportsTo?: string,
  ): string | undefined {
    if (!VALID_ROLE_TIERS.has(tier)) {
      throw AppError.badRequest(`不支持的组织层级: ${String(tier)}`, "VALIDATION_ERROR", {
        field: "tier",
      });
    }
    if (tier === "leader") {
      return undefined;
    }
    const reportsTo = rawReportsTo?.trim();
    if (!reportsTo) {
      return undefined;
    }
    if (reportsTo === targetId) {
      throw AppError.badRequest("Bot 不能将直属上级设为自己", "VALIDATION_ERROR", {
        field: "reportsTo",
      });
    }
    const byId = new Map(existingBots.map((b) => [b.id, b]));
    const manager = byId.get(reportsTo);
    if (!manager) {
      throw AppError.badRequest(`指定的直属上级 Bot 不存在: ${reportsTo}`, "VALIDATION_ERROR", {
        field: "reportsTo",
      });
    }
    if (manager.workspaceId !== workspaceId) {
      throw AppError.badRequest("汇报上级必须属于同一个顶层项目", "VALIDATION_ERROR", {
        field: "reportsTo",
      });
    }
    // Walk up reporting chain to guarantee zero cycles
    const visited = new Set<string>([targetId]);
    let cursor: string | undefined = reportsTo;
    while (cursor) {
      if (visited.has(cursor)) {
        throw AppError.badRequest("组织汇报关系存在循环引用，已拦截", "VALIDATION_ERROR", {
          field: "reportsTo",
        });
      }
      visited.add(cursor);
      cursor = cursor === targetId ? reportsTo : byId.get(cursor)?.reportsTo;
    }
    return reportsTo;
  }

  listBots(workspaceId?: string): BotRecord[] {
    const raw = readJsonSafeWithQuarantine<unknown>(this.botsFile(), [], {
      validate: Array.isArray,
      logger: storeLogger,
    });
    if (!Array.isArray(raw)) return [];
    const fallbackWsId = this.defaultWorkspaceId();
    const normalized = (raw as BotRecord[]).map((b) => this.normalizeBotRecord(b, fallbackWsId));
    const filterWs = workspaceId?.trim();
    return filterWs ? normalized.filter((b) => b.workspaceId === filterWs) : normalized;
  }

  getBot(botId: string): BotRecord | null {
    return this.listBots().find((b) => b.id === botId) ?? null;
  }

  findBotByIdOrName(idOrName: string, workspaceId?: string): BotRecord | null {
    const trimmed = typeof idOrName === "string" ? idOrName.trim() : "";
    if (!trimmed) return null;
    const pool = this.listBots(workspaceId);
    return (
      pool.find((b) => b.id === trimmed) ??
      pool.find((b) => b.name.toLowerCase() === trimmed.toLowerCase()) ??
      null
    );
  }

  findEdgeBotBinding(nodeId: string, remoteBotId: string): BotRecord | null {
    const cleanNodeId = nodeId.trim();
    const cleanRemoteId = remoteBotId.trim();
    if (!cleanNodeId || !cleanRemoteId) return null;
    return (
      this.listBots().find(
        (b) =>
          b.executionHost?.kind === "edge" &&
          b.executionHost.nodeId === cleanNodeId &&
          b.executionHost.remoteBotId === cleanRemoteId,
      ) ?? null
    );
  }

  listEdgeBotsByNode(nodeId: string): BotRecord[] {
    const cleanNodeId = nodeId.trim();
    if (!cleanNodeId) return [];
    return this.listBots().filter(
      (b) => b.executionHost?.kind === "edge" && b.executionHost.nodeId === cleanNodeId,
    );
  }

  createBot(input: BotDraftInput): BotRecord {
    const name = (input.name ?? "").trim();
    if (!name) throw AppError.badRequest("Bot 名称不能为空", "VALIDATION_ERROR", { field: "name" });
    if (!VALID_FRAMEWORKS.has(input.framework)) {
      throw AppError.badRequest(`不支持的 Agent 框架: ${String(input.framework)}`, "VALIDATION_ERROR", {
        field: "framework",
      });
    }

    const ws = this.resolveWorkspaceOrThrow(input.workspaceId);
    const existing = this.listBots();
    const now = new Date().toISOString();
    const id = `bot-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
    const tier: BotRoleTier = input.tier ?? "worker";
    const reportsTo = this.validateHierarchy(existing, id, ws.id, tier, input.reportsTo);
    const roleTitle = input.roleTitle?.trim();
    const executionHost = this.normalizeExecutionHost(input.executionHost);
    const mcpServerIds = this.normalizeMcpServerIds(input.mcpServerIds);
    const cfg = { ...(input.frameworkConfig ?? {}) };
    if (!cfg.workingDir && ws.rootDir && input.framework !== "custom" && executionHost?.kind !== "edge") {
      cfg.workingDir = ws.rootDir;
    }

    const record: BotRecord = {
      id,
      workspaceId: ws.id,
      name,
      description: (input.description ?? "").trim(),
      tier,
      ...(roleTitle ? { roleTitle } : {}),
      ...(reportsTo ? { reportsTo } : {}),
      framework: input.framework,
      frameworkConfig: cfg,
      ...(executionHost ? { executionHost } : {}),
      ...(mcpServerIds ? { mcpServerIds } : {}),
      enabled: input.enabled ?? true,
      avatarSeed: typeof input.avatarSeed === "number" ? input.avatarSeed : 162,
      avatarShape: input.avatarShape || "flower",
      createdAt: now,
      updatedAt: now,
    };

    const all = [record, ...existing];
    writeJsonAtomic(this.botsFile(), all, 0o600);
    ensureDir(this.botDir(id), 0o700);
    return record;
  }

  updateBot(botId: string, patch: Partial<BotDraftInput>): BotRecord {
    const all = this.listBots();
    const idx = all.findIndex((b) => b.id === botId);
    if (idx === -1) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);

    const current = all[idx]!;
    const nextName = patch.name !== undefined ? patch.name.trim() : current.name;
    if (!nextName) throw AppError.badRequest("Bot 名称不能为空", "VALIDATION_ERROR", { field: "name" });
    if (patch.framework !== undefined && !VALID_FRAMEWORKS.has(patch.framework)) {
      throw AppError.badRequest(`不支持的 Agent 框架: ${String(patch.framework)}`, "VALIDATION_ERROR", {
        field: "framework",
      });
    }

    const nextWorkspaceId =
      patch.workspaceId !== undefined
        ? this.resolveWorkspaceOrThrow(patch.workspaceId).id
        : current.workspaceId;
    const workspaceChanged = nextWorkspaceId !== current.workspaceId;
    const nextTier: BotRoleTier = patch.tier ?? current.tier ?? "worker";
    const candidateReportsTo =
      patch.reportsTo !== undefined
        ? patch.reportsTo
        : workspaceChanged
          ? undefined
          : current.reportsTo;
    const nextReportsTo = this.validateHierarchy(
      all,
      botId,
      nextWorkspaceId,
      nextTier,
      candidateReportsTo,
    );
    const nextRoleTitle =
      patch.roleTitle !== undefined ? patch.roleTitle.trim() : current.roleTitle;

    const nextExecutionHost =
      patch.executionHost !== undefined
        ? this.normalizeExecutionHost(patch.executionHost)
        : current.executionHost;
    const nextMcpServerIds =
      patch.mcpServerIds !== undefined
        ? this.normalizeMcpServerIds(patch.mcpServerIds)
        : current.mcpServerIds;

    const updated: BotRecord = {
      ...current,
      workspaceId: nextWorkspaceId,
      name: nextName,
      description: patch.description !== undefined ? patch.description.trim() : current.description,
      tier: nextTier,
      roleTitle: nextRoleTitle || undefined,
      reportsTo: nextReportsTo,
      framework: patch.framework ?? current.framework,
      frameworkConfig: patch.frameworkConfig ? { ...patch.frameworkConfig } : current.frameworkConfig,
      ...(nextExecutionHost ? { executionHost: nextExecutionHost } : {}),
      ...(nextMcpServerIds ? { mcpServerIds: nextMcpServerIds } : {}),
      enabled: patch.enabled !== undefined ? patch.enabled : current.enabled,
      avatarSeed: patch.avatarSeed !== undefined ? patch.avatarSeed : current.avatarSeed,
      avatarShape: patch.avatarShape ?? current.avatarShape,
      updatedAt: new Date().toISOString(),
    };
    if (!updated.roleTitle) delete updated.roleTitle;
    if (!updated.reportsTo) delete updated.reportsTo;
    if (!nextExecutionHost) delete updated.executionHost;
    if (!nextMcpServerIds) delete updated.mcpServerIds;

    all[idx] = updated;
    if (workspaceChanged) {
      for (let i = 0; i < all.length; i++) {
        if (all[i]!.id !== botId && all[i]!.reportsTo === botId) {
          const copy = { ...all[i]! };
          delete copy.reportsTo;
          all[i] = copy;
        }
      }
    }
    writeJsonAtomic(this.botsFile(), all, 0o600);
    return updated;
  }

  removeMcpServerReferences(serverId: string): string[] {
    const cleanId = serverId.trim();
    if (!cleanId) return [];
    const all = this.listBots();
    const affected: string[] = [];
    const nowIso = new Date().toISOString();
    let changed = false;

    const next = all.map((b) => {
      if (!b.mcpServerIds || !b.mcpServerIds.includes(cleanId)) return b;
      changed = true;
      affected.push(b.id);
      const filtered = b.mcpServerIds.filter((id) => id !== cleanId);
      const copy: BotRecord = {
        ...b,
        updatedAt: nowIso,
      };
      if (filtered.length > 0) {
        copy.mcpServerIds = filtered;
      } else {
        delete copy.mcpServerIds;
      }
      return copy;
    });

    if (changed) {
      writeJsonAtomic(this.botsFile(), next, 0o600);
    }
    return affected;
  }

  deleteBot(botId: string): boolean {
    const all = this.listBots();
    const removed = all.find((b) => b.id === botId);
    if (!removed) return false;
    const next = all
      .filter((b) => b.id !== botId)
      .map((b) => {
        if (b.reportsTo !== botId) return b;
        const fallbackParent = removed.reportsTo && removed.reportsTo !== b.id ? removed.reportsTo : undefined;
        const copy = { ...b, reportsTo: fallbackParent };
        if (!copy.reportsTo) delete copy.reportsTo;
        return copy;
      });
    writeJsonAtomic(this.botsFile(), next, 0o600);
    for (const [code, entry] of this.pairCodes.entries()) {
      if (entry.botId === botId) this.pairCodes.delete(code);
    }
    this.messagesCache.invalidate(this.messagesFile(botId));
    this.mailboxCache.invalidate(this.mailboxFile(botId));
    try {
      fs.rmSync(this.botDir(botId), { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
    return true;
  }

  // ── Per-Bot Workspace Folders & Dynamic Multi-Folder Scope ────────────────

  private projectsFile(botId: string): string {
    return path.join(this.botDir(botId), "projects.json");
  }

  private deriveProjectName(workingDir?: string): string {
    const trimmed = (workingDir ?? "").trim().replace(/\/+$/, "");
    if (!trimmed || trimmed === "~") return "默认目录";
    const base = path.basename(trimmed);
    return base || "默认目录";
  }

  getProjectsState(botId: string): BotWorkspaceState {
    const bot = this.getBot(botId);
    const file = this.projectsFile(botId);
    const raw = readJsonSafeWithQuarantine<{
      activeProjectId?: string;
      selectedProjectIds?: string[];
      projects?: BotProjectRecord[];
    } | null>(file, null, { validate: isJsonObject, logger: storeLogger });
    if (raw && Array.isArray(raw.projects) && raw.projects.length > 0) {
      const validIds = new Set(raw.projects.map((p) => p.id));
      const fallbackActive =
        raw.activeProjectId && validIds.has(raw.activeProjectId)
          ? raw.activeProjectId
          : raw.projects[0].id;
      const selectedProjectIds = Array.isArray(raw.selectedProjectIds)
        ? [...new Set(raw.selectedProjectIds.filter((id) => typeof id === "string" && validIds.has(id)))]
        : [fallbackActive];
      const activeProjectId = selectedProjectIds[0] ?? fallbackActive;
      return {
        activeProjectId,
        selectedProjectIds,
        projects: raw.projects,
      };
    }
    const now = bot?.createdAt || new Date().toISOString();
    const workingDir = bot?.frameworkConfig.workingDir?.trim() || "";
    const fallback: BotProjectRecord = {
      id: "default",
      name: this.deriveProjectName(workingDir),
      workingDir,
      createdAt: now,
      updatedAt: now,
    };
    return {
      activeProjectId: "default",
      selectedProjectIds: ["default"],
      projects: [fallback],
    };
  }

  private saveProjectsState(botId: string, state: BotWorkspaceState): void {
    writeJsonAtomic(this.projectsFile(botId), state, 0o600);
  }

  getActiveProject(botId: string): BotProjectRecord {
    const state = this.getProjectsState(botId);
    return state.projects.find((p) => p.id === state.activeProjectId) ?? state.projects[0];
  }

  getSelectedProjects(botId: string): BotProjectRecord[] {
    const state = this.getProjectsState(botId);
    const byId = new Map(state.projects.map((p) => [p.id, p]));
    const ordered: BotProjectRecord[] = [];
    for (const id of state.selectedProjectIds) {
      const hit = byId.get(id);
      if (hit) ordered.push(hit);
    }
    return ordered;
  }

  getSelectedDirs(botId: string): string[] {
    const bot = this.getBot(botId);
    const selected = this.getSelectedProjects(botId);
    if (selected.length === 0) return [];
    const dirs: string[] = [];
    for (const proj of selected) {
      const dir = proj.workingDir.trim() || (proj.id === "default" ? bot?.frameworkConfig.workingDir?.trim() || "" : "");
      if (dir && !dirs.includes(dir)) {
        dirs.push(dir);
      }
    }
    return dirs;
  }

  addProject(
    botId: string,
    input: {
      name?: string;
      workingDir: string;
      activate?: boolean;
      replaceSelection?: boolean;
    },
  ): { project: BotProjectRecord } & BotWorkspaceState {
    if (!this.getBot(botId)) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    const workingDir = (input.workingDir ?? "").trim();
    if (!workingDir) throw AppError.badRequest("文件夹路径不能为空", "VALIDATION_ERROR", { field: "workingDir" });
    const state = this.getProjectsState(botId);
    const now = new Date().toISOString();
    const project: BotProjectRecord = {
      id: `proj-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
      name: (input.name?.trim() || this.deriveProjectName(workingDir)).slice(0, 60),
      workingDir,
      createdAt: now,
      updatedAt: now,
    };
    const nextProjects = [...state.projects, project];
    let selectedProjectIds = state.selectedProjectIds;
    let activeProjectId = state.activeProjectId;
    if (input.activate) {
      selectedProjectIds = input.replaceSelection
        ? [project.id]
        : [project.id, ...state.selectedProjectIds.filter((id) => id !== project.id)];
      activeProjectId = project.id;
    }
    const nextState: BotWorkspaceState = {
      activeProjectId,
      selectedProjectIds,
      projects: nextProjects,
    };
    this.saveProjectsState(botId, nextState);
    return { project, ...nextState };
  }

  updateProject(
    botId: string,
    projectId: string,
    patch: { name?: string; workingDir?: string },
  ): { project: BotProjectRecord; dirChanged: boolean } & BotWorkspaceState {
    if (!this.getBot(botId)) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    const state = this.getProjectsState(botId);
    const idx = state.projects.findIndex((p) => p.id === projectId);
    if (idx === -1) throw AppError.notFound("PROJECT_NOT_FOUND", `文件夹不存在: ${projectId}`);
    const prev = state.projects[idx];
    const nextDir = patch.workingDir !== undefined ? patch.workingDir.trim() : prev.workingDir;
    if (!nextDir) throw AppError.badRequest("文件夹路径不能为空", "VALIDATION_ERROR", { field: "workingDir" });
    const dirChanged = nextDir !== prev.workingDir;
    const updated: BotProjectRecord = {
      ...prev,
      name: patch.name !== undefined ? (patch.name.trim() || this.deriveProjectName(nextDir)).slice(0, 60) : prev.name,
      workingDir: nextDir,
      updatedAt: new Date().toISOString(),
    };
    const nextProjects = state.projects.map((p, i) => (i === idx ? updated : p));
    const nextState: BotWorkspaceState = {
      activeProjectId: state.activeProjectId,
      selectedProjectIds: state.selectedProjectIds,
      projects: nextProjects,
    };
    this.saveProjectsState(botId, nextState);
    return { project: updated, ...nextState, dirChanged };
  }

  deleteProject(
    botId: string,
    projectId: string,
  ): { activeChanged: boolean } & BotWorkspaceState {
    if (!this.getBot(botId)) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    const state = this.getProjectsState(botId);
    if (state.projects.length <= 1) {
      throw AppError.conflict("CONFLICT", "至少保留一个工作文件夹书签");
    }
    const nextProjects = state.projects.filter((p) => p.id !== projectId);
    if (nextProjects.length === state.projects.length) {
      throw AppError.notFound("PROJECT_NOT_FOUND", `文件夹不存在: ${projectId}`);
    }
    // Merge any legacy messages under projects/<projectId> before removing bookmark metadata
    this.ensureUnifiedMessages(botId);
    const nextSelected = state.selectedProjectIds.filter((id) => id !== projectId);
    const activeChanged = state.activeProjectId === projectId || nextSelected.length !== state.selectedProjectIds.length;
    const activeProjectId =
      nextSelected[0] ??
      (state.activeProjectId !== projectId ? state.activeProjectId : nextProjects[0].id);
    const nextState: BotWorkspaceState = {
      activeProjectId,
      selectedProjectIds: nextSelected,
      projects: nextProjects,
    };
    this.saveProjectsState(botId, nextState);
    return { ...nextState, activeChanged };
  }

  setSelectedProjects(botId: string, projectIds: string[]): BotWorkspaceState {
    if (!this.getBot(botId)) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    const state = this.getProjectsState(botId);
    const validIds = new Set(state.projects.map((p) => p.id));
    const deduped: string[] = [];
    for (const rawId of projectIds) {
      const id = rawId.trim();
      if (!id) continue;
      if (!validIds.has(id)) {
        throw AppError.notFound("PROJECT_NOT_FOUND", `文件夹不存在: ${id}`);
      }
      if (!deduped.includes(id)) {
        deduped.push(id);
      }
    }
    const activeProjectId =
      deduped[0] ?? (validIds.has(state.activeProjectId) ? state.activeProjectId : state.projects[0].id);
    const nextState: BotWorkspaceState = {
      activeProjectId,
      selectedProjectIds: deduped,
      projects: state.projects,
    };
    this.saveProjectsState(botId, nextState);
    return nextState;
  }

  setActiveProject(
    botId: string,
    projectId: string,
  ): { project: BotProjectRecord } & BotWorkspaceState {
    if (!this.getBot(botId)) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    const state = this.getProjectsState(botId);
    const target = state.projects.find((p) => p.id === projectId);
    if (!target) throw AppError.notFound("PROJECT_NOT_FOUND", `文件夹不存在: ${projectId}`);
    const nextState = this.setSelectedProjects(botId, [target.id]);
    return { project: target, ...nextState };
  }

  // ── Single Continuous Per-Bot Session Handle ──────────────────────────────

  private sessionFile(botId: string): string {
    return path.join(this.botDir(botId), "session.json");
  }

  getSavedSession(botId: string): { sessionId?: string; baseCwd?: string } {
    const data = readJsonSafeWithQuarantine<{ sessionId?: string; baseCwd?: string }>(
      this.sessionFile(botId),
      {},
      { validate: isJsonObject, logger: storeLogger },
    );
    if (typeof data.sessionId === "string" && data.sessionId) {
      return {
        sessionId: data.sessionId,
        ...(typeof data.baseCwd === "string" && data.baseCwd ? { baseCwd: data.baseCwd } : {}),
      };
    }

    // Legacy fallback: promote existing project-level sessionId once so existing Bots keep continuity
    const rawProjects = readJsonSafeWithQuarantine<{
      activeProjectId?: string;
      projects?: BotProjectRecord[];
    } | null>(this.projectsFile(botId), null, { validate: isJsonObject, logger: storeLogger });
    if (rawProjects && Array.isArray(rawProjects.projects)) {
      const activeHit = rawProjects.projects.find(
        (p) => p.id === rawProjects.activeProjectId && typeof p.sessionId === "string" && p.sessionId,
      );
      const anyHit = activeHit ?? rawProjects.projects.find((p) => typeof p.sessionId === "string" && p.sessionId);
      if (anyHit?.sessionId) {
        const promotedCwd = anyHit.workingDir?.trim() || undefined;
        this.saveSessionId(botId, anyHit.sessionId, promotedCwd);
        return { sessionId: anyHit.sessionId, ...(promotedCwd ? { baseCwd: promotedCwd } : {}) };
      }
    }
    return {};
  }

  getSavedSessionId(botId: string, _legacyProjectId?: string): string | undefined {
    return this.getSavedSession(botId).sessionId;
  }

  saveSessionId(botId: string, sessionId: string, baseCwd?: string): void {
    const prev = readJsonSafeWithQuarantine<{ sessionId?: string; baseCwd?: string }>(
      this.sessionFile(botId),
      {},
      { validate: isJsonObject, logger: storeLogger },
    );
    const resolvedBaseCwd = baseCwd?.trim() || prev.baseCwd;
    writeJsonAtomic(
      this.sessionFile(botId),
      {
        sessionId,
        ...(resolvedBaseCwd ? { baseCwd: resolvedBaseCwd } : {}),
        updatedAt: new Date().toISOString(),
      },
      0o600,
    );
  }

  clearSessionId(botId: string): void {
    try {
      fs.rmSync(this.sessionFile(botId), { force: true });
    } catch {
      // ignore if missing
    }
    const projFile = this.projectsFile(botId);
    if (fs.existsSync(projFile)) {
      const rawProjects = readJsonSafeWithQuarantine<{
        activeProjectId?: string;
        selectedProjectIds?: string[];
        projects?: BotProjectRecord[];
      } | null>(projFile, null, { validate: isJsonObject, logger: storeLogger });
      if (rawProjects && Array.isArray(rawProjects.projects) && rawProjects.projects.some((p) => p.sessionId)) {
        const cleaned = {
          ...rawProjects,
          projects: rawProjects.projects.map((p) => {
            if (!p.sessionId) return p;
            const { sessionId: _drop, ...rest } = p;
            return rest;
          }),
        };
        writeJsonAtomic(projFile, cleaned, 0o600);
      }
    }
  }

  // ── Unified Continuous Per-Bot Message Timeline ───────────────────────────

  private messagesFile(botId: string): string {
    return path.join(this.botDir(botId), "messages.jsonl");
  }

  private parseJsonlMessages(filePath: string): BotMessageRecord[] {
    try {
      return this.messagesCache.get(filePath, (raw) => {
        const lines = raw.split("\n").filter((l) => l.trim().length > 0);
        const out: BotMessageRecord[] = [];
        for (const line of lines) {
          try {
            out.push(JSON.parse(line) as BotMessageRecord);
          } catch {
            // skip corrupted partial line
          }
        }
        return out;
      });
    } catch {
      return [];
    }
  }

  /**
   * Non-destructively merges any legacy `<botId>/projects/<projId>/messages.jsonl` timelines
   * into the single unified `<botId>/messages.jsonl` timeline sorted chronologically.
   */
  private ensureUnifiedMessages(botId: string): void {
    if (this.unifiedMessageBots.has(botId)) return;
    this.unifiedMessageBots.add(botId);

    const legacyProjectsRoot = path.join(this.botDir(botId), "projects");
    if (!fs.existsSync(legacyProjectsRoot)) return;

    let subDirs: fs.Dirent[] = [];
    try {
      subDirs = fs.readdirSync(legacyProjectsRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      return;
    }

    const legacyFiles: string[] = [];
    for (const dir of subDirs) {
      const candidate = path.join(legacyProjectsRoot, dir.name, "messages.jsonl");
      if (fs.existsSync(candidate)) {
        legacyFiles.push(candidate);
      }
    }
    if (legacyFiles.length === 0) return;

    const mainFile = this.messagesFile(botId);
    const mergedById = new Map<string, { rec: BotMessageRecord; order: number }>();
    let seq = 0;

    for (const rec of this.parseJsonlMessages(mainFile)) {
      if (rec?.id) mergedById.set(rec.id, { rec, order: seq++ });
    }
    for (const file of legacyFiles) {
      for (const rec of this.parseJsonlMessages(file)) {
        if (rec?.id && !mergedById.has(rec.id)) {
          mergedById.set(rec.id, { rec, order: seq++ });
        }
      }
    }

    const sorted = [...mergedById.values()]
      .sort((a, b) => {
        const ta = Date.parse(a.rec.ts || "");
        const tb = Date.parse(b.rec.ts || "");
        if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
          return ta - tb;
        }
        return a.order - b.order;
      })
      .map((item) => item.rec);

    const body = sorted.length > 0 ? `${sorted.map((r) => JSON.stringify(r)).join("\n")}\n` : "";
    writeTextAtomicSafe(mainFile, body, { fileMode: 0o600, logger: storeLogger });
    this.messagesCache.invalidate(mainFile);

    for (const file of legacyFiles) {
      this.messagesCache.invalidate(file);
      try {
        fs.renameSync(file, `${file}.migrated`);
      } catch {
        // best-effort archive
      }
    }
  }

  appendMessage(
    botId: string,
    entry: Omit<BotMessageRecord, "id" | "ts"> & { id?: string; ts?: string },
    _legacyProjectId?: string,
  ): BotMessageRecord {
    this.ensureUnifiedMessages(botId);
    const record: BotMessageRecord = {
      id: entry.id || `m-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
      ts: entry.ts || new Date().toISOString(),
      role: entry.role,
      channel: entry.channel,
      sender: entry.sender,
      text: entry.text,
      ...(entry.images && entry.images.length > 0 ? { images: entry.images } : {}),
      ...(entry.eventKind ? { eventKind: entry.eventKind } : {}),
      ...(entry.wakeSource ? { wakeSource: entry.wakeSource } : {}),
      ...(entry.threadTaskId ? { threadTaskId: entry.threadTaskId } : {}),
      ...(entry.sourceMeta ? { sourceMeta: entry.sourceMeta } : {}),
      ...(entry.context ? { context: entry.context } : {}),
      ...(entry.reasoning ? { reasoning: entry.reasoning } : {}),
      ...(entry.meta ? { meta: entry.meta } : {}),
      ...(entry.tools && entry.tools.length > 0 ? { tools: entry.tools } : {}),
      ...(entry.blocks && entry.blocks.length > 0 ? { blocks: entry.blocks } : {}),
      ...(entry.turnMeta ? { turnMeta: entry.turnMeta } : {}),
      ...(entry.scopedDirs && entry.scopedDirs.length > 0 ? { scopedDirs: entry.scopedDirs } : {}),
      ...(entry.collab ? { collab: entry.collab } : {}),
    };
    const file = this.messagesFile(botId);
    ensureDir(path.dirname(file), 0o700);
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { encoding: "utf-8", mode: 0o600 });
    this.messagesCache.invalidate(file);
    return record;
  }

  listMessages(botId: string, limit = 200, _legacyProjectId?: string): BotMessageRecord[] {
    this.ensureUnifiedMessages(botId);
    const file = this.messagesFile(botId);
    if (!fs.existsSync(file)) return [];
    const cap = Math.min(Math.max(1, limit), 1000);
    const all = this.parseJsonlMessages(file);
    return all.slice(-cap);
  }

  // ── Shared Single-Sandbox Blackboard (<HUB_DIR>/state/blackboard) ─────────

  private blackboardFile(): string {
    return path.join(this.hubDir, "state", "blackboard", "entries.json");
  }

  private readRawBlackboardEntries(): BotBlackboardEntry[] {
    const raw = readJsonSafeWithQuarantine<unknown>(this.blackboardFile(), [], {
      validate: Array.isArray,
      logger: storeLogger,
    });
    if (!Array.isArray(raw)) return [];
    const fallbackWsId = this.defaultWorkspaceId();
    const botWsMap = new Map(this.listBots().map((b) => [b.id, b.workspaceId]));
    return (raw as BotBlackboardEntry[]).map((e) => ({
      ...e,
      workspaceId:
        typeof e.workspaceId === "string" && e.workspaceId.trim()
          ? e.workspaceId.trim()
          : botWsMap.get(e.authorBotId) ?? fallbackWsId,
    }));
  }

  private enrichBlackboardEntry(
    e: BotBlackboardEntry,
    botById: ReadonlyMap<string, BotRecord>,
  ): BotBlackboardEntry {
    const wsId = e.workspaceId;
    const explicitOwnerId = typeof e.ownerLeaderBotId === "string" ? e.ownerLeaderBotId.trim() : "";
    if (explicitOwnerId) {
      const ownerBot = botById.get(explicitOwnerId);
      const ownerName =
        ownerBot && ownerBot.workspaceId === wsId
          ? ownerBot.name
          : e.ownerLeaderName?.trim() || undefined;
      const out: BotBlackboardEntry = {
        ...e,
        ownerLeaderBotId: explicitOwnerId,
        ...(ownerName ? { ownerLeaderName: ownerName } : {}),
      };
      delete out.ownerCleared;
      return out;
    }

    if (
      !e.ownerCleared &&
      e.authorBotId &&
      e.authorBotId !== "human" &&
      e.authorBotId !== "dashboard" &&
      e.authorBotId !== "system"
    ) {
      const inferredLeaderId = resolveDepartmentLeaderId(this, wsId, e.authorBotId);
      if (inferredLeaderId) {
        const leaderBot = botById.get(inferredLeaderId);
        return {
          ...e,
          ownerLeaderBotId: inferredLeaderId,
          ...(leaderBot?.name ? { ownerLeaderName: leaderBot.name } : {}),
        };
      }
    }

    const out: BotBlackboardEntry = { ...e };
    delete out.ownerLeaderBotId;
    delete out.ownerLeaderName;
    if (!e.ownerCleared) {
      delete out.ownerCleared;
    }
    return out;
  }

  listBlackboardEntries(workspaceId?: string): BotBlackboardEntry[] {
    const raw = this.readRawBlackboardEntries();
    const botById = new Map(this.listBots().map((b) => [b.id, b]));
    const filterWs = workspaceId?.trim();
    const scoped = filterWs ? raw.filter((e) => e.workspaceId === filterWs) : raw;
    return scoped.map((e) => this.enrichBlackboardEntry(e, botById));
  }

  getBlackboardEntry(key: string, workspaceId?: string): BotBlackboardEntry | null {
    const normalized = key.trim();
    if (!normalized) return null;
    return this.listBlackboardEntries(workspaceId).find((e) => e.key === normalized) ?? null;
  }

  upsertBlackboardEntry(input: {
    workspaceId?: string;
    key: string;
    title?: string;
    content: string;
    authorBotId: string;
    authorBotName: string;
    scopedDirs?: string[];
    ownerLeaderBotId?: string | null;
    ownerLeaderName?: string;
    ownerCleared?: boolean;
  }): BotBlackboardEntry {
    const key = input.key.trim();
    if (!key || !/^[a-zA-Z0-9._:/-]{1,80}$/.test(key)) {
      throw AppError.badRequest(
        "黑板 key 不能为空且仅允许字母、数字及 . _ : / -（最长 80 字符）",
        "VALIDATION_ERROR",
        { field: "key" },
      );
    }
    const content = input.content.trim();
    if (!content) {
      throw AppError.badRequest("黑板内容不能为空", "VALIDATION_ERROR", { field: "content" });
    }
    const wsId =
      input.workspaceId?.trim() ||
      this.getBot(input.authorBotId)?.workspaceId ||
      this.defaultWorkspaceId();
    const all = this.readRawBlackboardEntries();

    const clearOwner =
      input.ownerCleared === true ||
      input.ownerLeaderBotId === null ||
      (typeof input.ownerLeaderBotId === "string" && input.ownerLeaderBotId.trim() === "");
    const cleanOwnerId =
      !clearOwner && typeof input.ownerLeaderBotId === "string"
        ? input.ownerLeaderBotId.trim()
        : "";
    const resolvedOwnerName =
      cleanOwnerId
        ? input.ownerLeaderName?.trim() || this.getBot(cleanOwnerId)?.name || undefined
        : undefined;

    const entry: BotBlackboardEntry = {
      workspaceId: wsId,
      key,
      title: (input.title?.trim() || key).slice(0, 120),
      content,
      authorBotId: input.authorBotId,
      authorBotName: input.authorBotName,
      ...(input.scopedDirs && input.scopedDirs.length > 0 ? { scopedDirs: input.scopedDirs } : {}),
      updatedAt: new Date().toISOString(),
      ...(cleanOwnerId ? { ownerLeaderBotId: cleanOwnerId } : {}),
      ...(resolvedOwnerName ? { ownerLeaderName: resolvedOwnerName } : {}),
      ...(clearOwner ? { ownerCleared: true } : {}),
    };
    const idx = all.findIndex((e) => e.workspaceId === wsId && e.key === key);
    const next = idx === -1 ? [entry, ...all] : all.map((e, i) => (i === idx ? entry : e));
    writeJsonAtomic(this.blackboardFile(), next, 0o600);
    const botById = new Map(this.listBots().map((b) => [b.id, b]));
    return this.enrichBlackboardEntry(entry, botById);
  }

  deleteBlackboardEntry(key: string, workspaceId?: string): boolean {
    const normalized = key.trim();
    const filterWs = workspaceId?.trim();
    const all = this.readRawBlackboardEntries();
    const next = all.filter(
      (e) => !(e.key === normalized && (!filterWs || e.workspaceId === filterWs)),
    );
    if (next.length === all.length) return false;
    writeJsonAtomic(this.blackboardFile(), next, 0o600);
    return true;
  }

  // ── Per-Bot Async Mailbox (<botId>/mailbox.jsonl) ─────────────────────────

  private mailboxFile(botId: string): string {
    return path.join(this.botDir(botId), "mailbox.jsonl");
  }

  private parseMailboxLines(filePath: string): BotMailboxMessage[] {
    try {
      return this.mailboxCache.get(filePath, (raw) => {
        const lines = raw.split("\n").filter((l) => l.trim().length > 0);
        const out: BotMailboxMessage[] = [];
        for (const line of lines) {
          try {
            out.push(JSON.parse(line) as BotMailboxMessage);
          } catch {
            // ignore malformed line
          }
        }
        return out;
      });
    } catch {
      return [];
    }
  }

  private writeMailboxLinesAtomic(botId: string, messages: BotMailboxMessage[]): void {
    const file = this.mailboxFile(botId);
    const body = messages.length > 0 ? `${messages.map((m) => JSON.stringify(m)).join("\n")}\n` : "";
    writeTextAtomicSafe(file, body, { fileMode: 0o600, logger: storeLogger });
    this.mailboxCache.invalidate(file);
  }

  appendMailboxMessage(input: {
    fromBotId: string;
    fromBotName: string;
    fromTier: BotRoleTier | "human";
    toBotId: string;
    toBotName: string;
    kind?: MailboxMessageKind;
    deliveryMode?: MailboxDeliveryMode;
    subject?: string;
    body: string;
    taskId?: string;
    guidedDirs?: string[];
    hopCount?: number;
  }): BotMailboxMessage {
    if (!this.getBot(input.toBotId)) {
      throw AppError.notFound("BOT_NOT_FOUND", `收件方 Bot 不存在: ${input.toBotId}`);
    }
    const body = input.body.trim();
    if (!body) {
      throw AppError.badRequest("邮件正文 body 不能为空", "VALIDATION_ERROR", { field: "body" });
    }
    const kind: MailboxMessageKind = input.kind ?? "ask";
    const subject = (input.subject?.trim() || body.split("\n")[0] || "协同消息").slice(0, 120);
    const record: BotMailboxMessage = {
      id: `mail-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
      ts: new Date().toISOString(),
      fromBotId: input.fromBotId,
      fromBotName: input.fromBotName,
      fromTier: input.fromTier,
      toBotId: input.toBotId,
      toBotName: input.toBotName,
      kind,
      ...(input.deliveryMode ? { deliveryMode: input.deliveryMode } : {}),
      subject,
      body,
      ...(input.taskId?.trim() ? { taskId: input.taskId.trim() } : {}),
      ...(input.guidedDirs && input.guidedDirs.length > 0 ? { guidedDirs: input.guidedDirs } : {}),
      hopCount: Math.max(1, input.hopCount ?? 1),
      status: "unread",
    };
    const file = this.mailboxFile(input.toBotId);
    ensureDir(path.dirname(file), 0o700);
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { encoding: "utf-8", mode: 0o600 });
    this.mailboxCache.invalidate(file);
    return record;
  }

  listMailboxMessages(
    botId: string,
    opts?: { status?: "unread" | "read" | "all"; limit?: number; deliveryMode?: MailboxDeliveryMode | "all" },
  ): BotMailboxMessage[] {
    if (!this.getBot(botId)) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    const all = this.parseMailboxLines(this.mailboxFile(botId));
    const statusFilter = opts?.status ?? "all";
    const modeFilter = opts?.deliveryMode ?? "all";
    const filtered = all.filter((m) => {
      if (statusFilter !== "all" && m.status !== statusFilter) return false;
      if (modeFilter === "passive") return m.deliveryMode === "passive";
      if (modeFilter === "wakeup") return m.deliveryMode !== "passive";
      return true;
    });
    const cap = Math.min(Math.max(1, opts?.limit ?? 50), 200);
    return filtered.slice(-cap);
  }

  countUnreadMailbox(botId: string): number {
    const all = this.parseMailboxLines(this.mailboxFile(botId));
    let count = 0;
    for (const m of all) {
      if (m.status === "unread") count++;
    }
    return count;
  }

  countUnreadWakeupMailbox(botId: string): number {
    const all = this.parseMailboxLines(this.mailboxFile(botId));
    let count = 0;
    for (const m of all) {
      if (m.status === "unread" && m.deliveryMode !== "passive") count++;
    }
    return count;
  }

  consumeUnreadMailbox(
    botId: string,
    messageIds?: string[],
    opts?: { deliveryMode?: MailboxDeliveryMode | "all" },
  ): BotMailboxMessage[] {
    if (!this.getBot(botId)) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    const all = this.parseMailboxLines(this.mailboxFile(botId));
    if (all.length === 0) return [];
    const targetSet = messageIds && messageIds.length > 0 ? new Set(messageIds) : null;
    const modeFilter = opts?.deliveryMode ?? "all";
    const now = new Date().toISOString();
    const consumed: BotMailboxMessage[] = [];
    const next = all.map((m) => {
      const modeMatches =
        modeFilter === "all"
          ? true
          : modeFilter === "passive"
            ? m.deliveryMode === "passive"
            : m.deliveryMode !== "passive";
      if (m.status === "unread" && modeMatches && (!targetSet || targetSet.has(m.id))) {
        const readMsg: BotMailboxMessage = { ...m, status: "read", readAt: now };
        consumed.push(readMsg);
        return readMsg;
      }
      return m;
    });
    if (consumed.length > 0) {
      this.writeMailboxLinesAtomic(botId, next);
    }
    return consumed;
  }

  // ── Shared Hierarchical Swarm Task Board (<HUB_DIR>/state/swarm/tasks.json) ─

  private swarmTasksFile(): string {
    return path.join(this.hubDir, "state", "swarm", "tasks.json");
  }

  listSwarmTasks(filter?: {
    workspaceId?: string;
    assigneeBotId?: string;
    creatorBotId?: string;
    status?: SwarmTaskStatus;
  }): SwarmTaskRecord[] {
    const raw = readJsonSafeWithQuarantine<unknown>(this.swarmTasksFile(), [], {
      validate: Array.isArray,
      logger: storeLogger,
    });
    const list = Array.isArray(raw) ? (raw as SwarmTaskRecord[]) : [];
    const fallbackWsId = this.defaultWorkspaceId();
    const botWsMap = new Map(this.listBots().map((b) => [b.id, b.workspaceId]));
    const normalized = list.map((t) => ({
      ...t,
      workspaceId:
        typeof t.workspaceId === "string" && t.workspaceId.trim()
          ? t.workspaceId.trim()
          : botWsMap.get(t.assigneeBotId) ?? botWsMap.get(t.creatorBotId) ?? fallbackWsId,
    }));
    const filterWs = filter?.workspaceId?.trim();
    return normalized.filter((t) => {
      if (filterWs && t.workspaceId !== filterWs) return false;
      if (filter?.assigneeBotId && t.assigneeBotId !== filter.assigneeBotId) return false;
      if (filter?.creatorBotId && t.creatorBotId !== filter.creatorBotId) return false;
      if (filter?.status && t.status !== filter.status) return false;
      return true;
    });
  }

  getSwarmTask(taskId: string, workspaceId?: string): SwarmTaskRecord | null {
    const id = taskId.trim();
    if (!id) return null;
    return this.listSwarmTasks({ workspaceId }).find((t) => t.id === id) ?? null;
  }

  private validateSwarmTaskBlockedBy(
    workspaceId: string,
    candidateTaskId: string,
    rawBlockedBy: string[],
    allTasks: SwarmTaskRecord[],
  ): string[] {
    const cleaned = [...new Set(rawBlockedBy.map((id) => id.trim()).filter(Boolean))];
    if (cleaned.length === 0) return [];

    const wsTaskMap = new Map<string, SwarmTaskRecord>();
    for (const t of allTasks) {
      if (t.workspaceId === workspaceId) {
        wsTaskMap.set(t.id, t);
      }
    }

    for (const depId of cleaned) {
      if (depId === candidateTaskId) {
        throw AppError.badRequest(`任务不能依赖自身 (${depId})`, "VALIDATION_ERROR", {
          field: "blockedBy",
        });
      }
      if (!wsTaskMap.has(depId)) {
        throw AppError.badRequest(
          `前置依赖任务不存在或不属于当前项目: ${depId}`,
          "VALIDATION_ERROR",
          { field: "blockedBy" },
        );
      }
    }

    // DFS cycle detection across workspace task dependency graph
    const adj = new Map<string, string[]>();
    for (const t of wsTaskMap.values()) {
      adj.set(t.id, t.id === candidateTaskId ? cleaned : [...(t.blockedBy ?? [])]);
    }
    adj.set(candidateTaskId, cleaned);

    const state = new Map<string, 0 | 1 | 2>();
    const hasCycle = (nodeId: string): boolean => {
      state.set(nodeId, 1);
      for (const nextId of adj.get(nodeId) ?? []) {
        const s = state.get(nextId) ?? 0;
        if (s === 1) return true;
        if (s === 0 && hasCycle(nextId)) return true;
      }
      state.set(nodeId, 2);
      return false;
    };

    if (hasCycle(candidateTaskId)) {
      throw AppError.badRequest("任务依赖 blockedBy 存在循环依赖（DAG 成环）", "VALIDATION_ERROR", {
        field: "blockedBy",
      });
    }

    return cleaned;
  }

  createSwarmTask(input: {
    id?: string;
    workspaceId?: string;
    title: string;
    description?: string;
    acceptance?: string;
    tableRef?: TableRowRef;
    creatorBotId: string;
    creatorBotName: string;
    assigneeBotId: string;
    assigneeBotName: string;
    parentTaskId?: string;
    blockedBy?: string[];
    initialStatus?: SwarmTaskStatus;
    guidedDirs?: string[];
    worktree?: SwarmTaskWorktreeRecord;
  }): SwarmTaskRecord {
    const title = input.title.trim();
    if (!title) {
      throw AppError.badRequest("任务标题 title 不能为空", "VALIDATION_ERROR", { field: "title" });
    }
    const wsId =
      input.workspaceId?.trim() ||
      this.getBot(input.assigneeBotId)?.workspaceId ||
      this.getBot(input.creatorBotId)?.workspaceId ||
      this.defaultWorkspaceId();
    const existingAll = this.listSwarmTasks();
    const taskId =
      input.id?.trim() || `task-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
    const validatedBlockedBy =
      input.blockedBy && input.blockedBy.length > 0
        ? this.validateSwarmTaskBlockedBy(wsId, taskId, input.blockedBy, existingAll)
        : [];
    const now = new Date().toISOString();
    const record: SwarmTaskRecord = {
      id: taskId,
      workspaceId: wsId,
      title: title.slice(0, 160),
      description: (input.description ?? "").trim(),
      ...(input.acceptance?.trim() ? { acceptance: input.acceptance.trim() } : {}),
      ...(input.tableRef
        ? {
            tableRef: {
              tableId: input.tableRef.tableId,
              rowId: input.tableRef.rowId,
              code: input.tableRef.code,
            },
          }
        : {}),
      status: input.initialStatus ?? "pending",
      creatorBotId: input.creatorBotId,
      creatorBotName: input.creatorBotName,
      assigneeBotId: input.assigneeBotId,
      assigneeBotName: input.assigneeBotName,
      ...(input.parentTaskId?.trim() ? { parentTaskId: input.parentTaskId.trim() } : {}),
      ...(validatedBlockedBy.length > 0 ? { blockedBy: validatedBlockedBy } : {}),
      ...(input.guidedDirs && input.guidedDirs.length > 0 ? { guidedDirs: input.guidedDirs } : {}),
      ...(input.worktree ? { worktree: input.worktree } : {}),
      wakeHopsUsed: 0,
      createdAt: now,
      updatedAt: now,
    };
    const all = [record, ...existingAll];
    writeJsonAtomic(this.swarmTasksFile(), all, 0o600);
    return record;
  }

  updateSwarmTask(
    taskId: string,
    patch: {
      status?: SwarmTaskStatus;
      assigneeBotId?: string;
      assigneeBotName?: string;
      resultSummary?: string;
      acceptance?: string;
      blockedBy?: string[];
      guidedDirs?: string[];
      worktree?: SwarmTaskWorktreeRecord;
      autoRetryCount?: number;
      lastFailureReason?: TaskInterruptionReason | null;
      lastFailureMessage?: string | null;
      lastAlertedAt?: string | null;
      lastAlertReason?: TaskInterruptionReason | null;
    },
    workspaceId?: string,
  ): SwarmTaskRecord {
    const all = this.listSwarmTasks();
    const idx = all.findIndex((t) => t.id === taskId.trim());
    if (idx === -1) {
      throw AppError.notFound("TASK_NOT_FOUND", `蜂群任务不存在: ${taskId}`);
    }
    if (patch.status !== undefined && !VALID_TASK_STATUSES.has(patch.status)) {
      throw AppError.badRequest(`非法的任务状态: ${String(patch.status)}`, "VALIDATION_ERROR", {
        field: "status",
      });
    }
    const cur = all[idx]!;
    if (workspaceId?.trim() && cur.workspaceId !== workspaceId.trim()) {
      throw AppError.forbidden("禁止跨项目修改其他隔离项目的任务单");
    }
    let nextBlockedBy: string[] | undefined = cur.blockedBy;
    if (patch.blockedBy !== undefined) {
      const validated = this.validateSwarmTaskBlockedBy(cur.workspaceId, cur.id, patch.blockedBy, all);
      nextBlockedBy = validated.length > 0 ? validated : undefined;
    }
    const clearDiagnostics = patch.status === "review" || patch.status === "completed";
    const updated: SwarmTaskRecord = {
      ...cur,
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.assigneeBotId !== undefined ? { assigneeBotId: patch.assigneeBotId } : {}),
      ...(patch.assigneeBotName !== undefined ? { assigneeBotName: patch.assigneeBotName } : {}),
      ...(patch.resultSummary !== undefined ? { resultSummary: patch.resultSummary.trim() } : {}),
      ...(patch.acceptance !== undefined ? { acceptance: patch.acceptance.trim() } : {}),
      ...(patch.guidedDirs !== undefined ? { guidedDirs: patch.guidedDirs } : {}),
      ...(patch.worktree !== undefined ? { worktree: patch.worktree } : {}),
      ...(patch.autoRetryCount !== undefined ? { autoRetryCount: Math.max(0, patch.autoRetryCount) } : {}),
      updatedAt: new Date().toISOString(),
    };
    if (nextBlockedBy && nextBlockedBy.length > 0) {
      updated.blockedBy = nextBlockedBy;
    } else {
      delete updated.blockedBy;
    }
    if (clearDiagnostics) {
      delete updated.lastFailureReason;
      delete updated.lastFailureMessage;
      delete updated.lastAlertedAt;
      delete updated.lastAlertReason;
    } else {
      if (patch.lastFailureReason === null) delete updated.lastFailureReason;
      else if (patch.lastFailureReason !== undefined) updated.lastFailureReason = patch.lastFailureReason;
      if (patch.lastFailureMessage === null) delete updated.lastFailureMessage;
      else if (patch.lastFailureMessage !== undefined) {
        updated.lastFailureMessage = patch.lastFailureMessage.trim().slice(0, 400);
      }
      if (patch.lastAlertedAt === null) delete updated.lastAlertedAt;
      else if (patch.lastAlertedAt !== undefined) updated.lastAlertedAt = patch.lastAlertedAt;
      if (patch.lastAlertReason === null) delete updated.lastAlertReason;
      else if (patch.lastAlertReason !== undefined) updated.lastAlertReason = patch.lastAlertReason;
    }
    all[idx] = updated;
    writeJsonAtomic(this.swarmTasksFile(), all, 0o600);
    return updated;
  }

  incrementTaskWakeHops(taskId: string): number {
    const all = this.listSwarmTasks();
    const idx = all.findIndex((t) => t.id === taskId.trim());
    if (idx === -1) return 0;
    const nextHops = (all[idx].wakeHopsUsed ?? 0) + 1;
    all[idx] = { ...all[idx], wakeHopsUsed: nextHops, updatedAt: new Date().toISOString() };
    writeJsonAtomic(this.swarmTasksFile(), all, 0o600);
    return nextHops;
  }

  /**
   * Clears dangling `tableRef` pointers on swarm tasks linked to a deleted project table
   * (`rowId` omitted) or deleted project table row without deleting the tasks themselves.
   */
  clearSwarmTasksTableRef(workspaceId: string, tableId: string, rowId?: string): number {
    const cleanWs = workspaceId.trim();
    const cleanTableId = tableId.trim();
    const cleanRowId = rowId?.trim() || "";
    if (!cleanWs || !cleanTableId) return 0;

    const all = this.listSwarmTasks();
    const nowIso = new Date().toISOString();
    let cleared = 0;

    for (let i = 0; i < all.length; i++) {
      const cur = all[i]!;
      if (cur.workspaceId !== cleanWs) continue;
      if (cur.tableRef?.tableId !== cleanTableId) continue;
      if (cleanRowId && cur.tableRef?.rowId !== cleanRowId) continue;

      const next: SwarmTaskRecord = { ...cur, updatedAt: nowIso };
      delete next.tableRef;
      all[i] = next;
      cleared++;
    }

    if (cleared > 0) {
      writeJsonAtomic(this.swarmTasksFile(), all, 0o600);
    }
    return cleared;
  }

  // ── Unified Per-Bot Channel Allowlists ────────────────────────────────────

  getChannelAllowlist(botId: string, channel: Exclude<BotChannelType, "devtailor">): string[] {
    const file = path.join(this.channelDir(botId, channel), "allowlist.json");
    const data = readJsonSafeWithQuarantine<{ allowed?: Array<{ id?: string } | string> }>(
      file,
      { allowed: [] },
      { validate: isJsonObject, logger: storeLogger },
    );
    const out: string[] = [];
    for (const item of data.allowed ?? []) {
      const id = typeof item === "string" ? item.trim() : item?.id?.trim();
      if (id && !out.includes(id)) out.push(id);
    }
    return out;
  }

  setChannelAllowlist(botId: string, channel: Exclude<BotChannelType, "devtailor">, ids: string[]): string[] {
    const normalized = [...new Set(ids.map((s) => s.trim()).filter(Boolean))];
    const file = path.join(this.channelDir(botId, channel), "allowlist.json");
    const payload = {
      allowed: normalized.map((id) => ({ id, nickname: id })),
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(file, payload, 0o600);
    return normalized;
  }

  addChannelAllowedUser(
    botId: string,
    channel: Exclude<BotChannelType, "devtailor">,
    userId: string,
    nickname = userId,
  ): void {
    const trimmed = userId.trim();
    if (!trimmed) return;
    const file = path.join(this.channelDir(botId, channel), "allowlist.json");
    const data = readJsonSafeWithQuarantine<{ allowed: Array<{ id: string; nickname: string }> }>(
      file,
      { allowed: [] },
      { validate: isJsonObject, logger: storeLogger },
    );
    if (!Array.isArray(data.allowed)) data.allowed = [];
    if (!data.allowed.some((e) => e.id === trimmed)) {
      data.allowed.push({ id: trimmed, nickname });
      writeJsonAtomic(file, data, 0o600);
    }
  }

  // ── Per-Bot WeChat Credentials & Sync Cursor ──────────────────────────────

  getWechatAccount(botId: string): WechatBotAccount | null {
    const file = path.join(this.channelDir(botId, "wechat"), "account.json");
    const acc = readJsonSafeWithQuarantine<WechatBotAccount | null>(file, null, {
      validate: isJsonObject,
      logger: storeLogger,
    });
    return acc && acc.token && acc.baseUrl ? acc : null;
  }

  saveWechatAccount(botId: string, account: WechatBotAccount): void {
    const dir = this.channelDir(botId, "wechat");
    writeJsonAtomic(path.join(dir, "account.json"), account, 0o600);
    if (account.userId) {
      this.addWechatAllowedUser(botId, account.userId, "扫码绑定用户");
    }
  }

  getWechatAllowlist(botId: string): string[] {
    return this.getChannelAllowlist(botId, "wechat");
  }

  addWechatAllowedUser(botId: string, userId: string, nickname: string): void {
    this.addChannelAllowedUser(botId, "wechat", userId, nickname);
  }

  getWechatSyncBuf(botId: string): string {
    const file = path.join(this.channelDir(botId, "wechat"), "sync-buf.json");
    const data = readJsonSafeWithQuarantine<{ buf?: string }>(file, {}, {
      validate: isJsonObject,
      logger: storeLogger,
    });
    return typeof data.buf === "string" ? data.buf : "";
  }

  saveWechatSyncBuf(botId: string, buf: string): void {
    const file = path.join(this.channelDir(botId, "wechat"), "sync-buf.json");
    writeJsonAtomic(file, { buf, updatedAt: new Date().toISOString() }, 0o600);
  }

  getWechatSeenIds(botId: string): string[] {
    const file = path.join(this.channelDir(botId, "wechat"), "seen-ids.json");
    const data = readJsonSafeWithQuarantine<{ ids?: unknown }>(file, {}, {
      validate: isJsonObject,
      logger: storeLogger,
    });
    if (!Array.isArray(data.ids)) return [];
    return data.ids.filter((id): id is string => typeof id === "string" && id.trim().length > 0);
  }

  saveWechatSeenIds(botId: string, ids: string[]): void {
    const file = path.join(this.channelDir(botId, "wechat"), "seen-ids.json");
    writeJsonAtomic(file, { ids, updatedAt: new Date().toISOString() }, 0o600);
  }

  // ── Per-Bot DingTalk & Feishu Credentials ─────────────────────────────────

  getDingTalkCredentials(botId: string): DingTalkBotCredentials | null {
    const file = path.join(this.channelDir(botId, "dingtalk"), "credentials.json");
    const creds = readJsonSafeWithQuarantine<Partial<DingTalkBotCredentials> | null>(file, null, {
      validate: isJsonObject,
      logger: storeLogger,
    });
    if (!creds?.clientId?.trim() || !creds?.clientSecret?.trim()) return null;
    return {
      clientId: creds.clientId.trim(),
      clientSecret: creds.clientSecret.trim(),
      ...(creds.robotCode?.trim() ? { robotCode: creds.robotCode.trim() } : {}),
      savedAt: creds.savedAt || new Date().toISOString(),
    };
  }

  saveDingTalkCredentials(
    botId: string,
    input: { clientId: string; clientSecret: string; robotCode?: string; allowlist?: string[] },
  ): DingTalkBotCredentials {
    const clientId = (input.clientId ?? "").trim();
    const clientSecret = (input.clientSecret ?? "").trim();
    if (!clientId || !clientSecret) {
      throw AppError.badRequest("钉钉 Client ID 与 Client Secret 不能为空", "VALIDATION_ERROR");
    }
    const record: DingTalkBotCredentials = {
      clientId,
      clientSecret,
      ...(input.robotCode?.trim() ? { robotCode: input.robotCode.trim() } : {}),
      savedAt: new Date().toISOString(),
    };
    writeJsonAtomic(path.join(this.channelDir(botId, "dingtalk"), "credentials.json"), record, 0o600);
    if (Array.isArray(input.allowlist)) {
      this.setChannelAllowlist(botId, "dingtalk", input.allowlist);
    }
    return record;
  }

  getFeishuCredentials(botId: string): FeishuBotCredentials | null {
    const file = path.join(this.channelDir(botId, "feishu"), "credentials.json");
    const creds = readJsonSafeWithQuarantine<Partial<FeishuBotCredentials> | null>(file, null, {
      validate: isJsonObject,
      logger: storeLogger,
    });
    if (!creds?.appId?.trim() || !creds?.appSecret?.trim()) return null;
    return {
      appId: creds.appId.trim(),
      appSecret: creds.appSecret.trim(),
      domain: creds.domain === "lark" ? "lark" : "feishu",
      savedAt: creds.savedAt || new Date().toISOString(),
    };
  }

  saveFeishuCredentials(
    botId: string,
    input: { appId: string; appSecret: string; domain?: "feishu" | "lark"; allowlist?: string[] },
  ): FeishuBotCredentials {
    const appId = (input.appId ?? "").trim();
    const appSecret = (input.appSecret ?? "").trim();
    if (!appId || !appSecret) {
      throw AppError.badRequest("飞书 App ID 与 App Secret 不能为空", "VALIDATION_ERROR");
    }
    const record: FeishuBotCredentials = {
      appId,
      appSecret,
      domain: input.domain === "lark" ? "lark" : "feishu",
      savedAt: new Date().toISOString(),
    };
    writeJsonAtomic(path.join(this.channelDir(botId, "feishu"), "credentials.json"), record, 0o600);
    if (Array.isArray(input.allowlist)) {
      this.setChannelAllowlist(botId, "feishu", input.allowlist);
    }
    return record;
  }

  clearChannel(botId: string, type: BotChannelType): void {
    try {
      fs.rmSync(this.channelDir(botId, type), { recursive: true, force: true });
    } catch {
      // ignore
    }
  }

  // ── DevTailor LAN Pairing Codes & Hashed botTokens ────────────────────────

  generateDevTailorPairCode(botId: string, port = 34781, hostOverride?: string): ActivePairCode {
    if (!this.getBot(botId)) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    this.pruneExpiredPairCodes();
    for (const [oldCode, existing] of this.pairCodes.entries()) {
      if (existing.botId === botId) this.pairCodes.delete(oldCode);
    }

    const code = String(crypto.randomInt(100_000, 1_000_000));
    const host = hostOverride || detectLanIpv4();
    const entry: ActivePairCode = {
      code,
      botId,
      host,
      port,
      connectCode: `dt://${host}:${port}#${code}`,
      expiresAt: Date.now() + PAIR_CODE_TTL_MS,
    };
    this.pairCodes.set(code, entry);
    return entry;
  }

  exchangeDevTailorPairCode(
    rawCode: string,
    deviceLabel = "Chrome DevTailor",
  ): { botId: string; botToken: string; tokenId: string } | null {
    this.pruneExpiredPairCodes();
    const trimmed = rawCode.trim();
    const code = trimmed.includes("#") ? trimmed.split("#").pop()!.trim() : trimmed;
    const entry = this.pairCodes.get(code);
    if (!entry || entry.expiresAt < Date.now()) {
      this.pairCodes.delete(code);
      return null;
    }

    this.pairCodes.delete(code);

    const botToken = `dtk_${crypto.randomBytes(24).toString("hex")}`;
    const tokenId = `dev-${crypto.randomBytes(4).toString("hex")}`;
    const record: DevTailorTokenRecord = {
      tokenId,
      tokenHash: sha256Hex(botToken),
      label: deviceLabel.slice(0, 80) || "Chrome DevTailor",
      pairedAt: new Date().toISOString(),
    };

    const existing = this.listDevTailorTokensRaw(entry.botId);
    writeJsonAtomic(this.devTailorTokensFile(entry.botId), [...existing, record], 0o600);
    return { botId: entry.botId, botToken, tokenId };
  }

  verifyDevTailorToken(botToken: string): { botId: string; tokenId: string; label: string } | null {
    if (!botToken) return null;
    const hash = sha256Hex(botToken);
    for (const bot of this.listBots()) {
      const tokens = this.listDevTailorTokensRaw(bot.id);
      const hit = tokens.find((t) => t.tokenHash === hash);
      if (hit) {
        hit.lastUsedAt = new Date().toISOString();
        writeJsonAtomic(this.devTailorTokensFile(bot.id), tokens, 0o600);
        return { botId: bot.id, tokenId: hit.tokenId, label: hit.label };
      }
    }
    return null;
  }

  listDevTailorDevices(botId: string): DevTailorDeviceSummary[] {
    return this.listDevTailorTokensRaw(botId).map(({ tokenId, label, pairedAt, lastUsedAt }) => ({
      tokenId,
      label,
      pairedAt,
      lastUsedAt,
    }));
  }

  revokeDevTailorToken(botId: string, tokenId: string): boolean {
    const existing = this.listDevTailorTokensRaw(botId);
    const next = existing.filter((t) => t.tokenId !== tokenId);
    if (next.length === existing.length) return false;
    writeJsonAtomic(this.devTailorTokensFile(botId), next, 0o600);
    return true;
  }

  private devTailorTokensFile(botId: string): string {
    return path.join(this.channelDir(botId, "devtailor"), "tokens.json");
  }

  private listDevTailorTokensRaw(botId: string): DevTailorTokenRecord[] {
    const raw = readJsonSafeWithQuarantine<unknown>(this.devTailorTokensFile(botId), [], {
      validate: Array.isArray,
      logger: storeLogger,
    });
    return Array.isArray(raw) ? (raw as DevTailorTokenRecord[]) : [];
  }

  private pruneExpiredPairCodes(): void {
    const now = Date.now();
    for (const [code, entry] of this.pairCodes.entries()) {
      if (entry.expiresAt <= now) this.pairCodes.delete(code);
    }
  }
}
