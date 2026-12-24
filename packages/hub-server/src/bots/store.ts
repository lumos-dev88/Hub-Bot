/**
 * Hub-Bot — Per-Bot Persistent Store
 *
 * Layout under <HUB_DIR>/state/bots/ (or <HUB_DIR>/bots/):
 *   bots.json                                 # Bot definitions (no channel secrets)
 *   <botId>/projects.json                     # Per-Bot multi-project workspace list & sessionIds
 *   <botId>/messages.jsonl                    # Default project timeline
 *   <botId>/projects/<projId>/messages.jsonl  # Per-project isolated timeline
 *   <botId>/channels/wechat/account.json      # chmod 0600, per-Bot WeChat credentials
 *   <botId>/channels/wechat/allowlist.json    # per-Bot WeChat allowlist
 *   <botId>/channels/wechat/sync-buf.json     # per-Bot WeChat sync cursor
 *   <botId>/channels/dingtalk/credentials.json# chmod 0600, per-Bot DingTalk Stream credentials
 *   <botId>/channels/dingtalk/allowlist.json  # per-Bot DingTalk allowlist
 *   <botId>/channels/feishu/credentials.json  # chmod 0600, per-Bot Feishu SDK credentials
 *   <botId>/channels/feishu/allowlist.json    # per-Bot Feishu allowlist
 *   <botId>/channels/devtailor/tokens.json    # chmod 0600, SHA-256 hashes of paired botTokens
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveBotsRootDir, resolveHubDir } from "../core/env.js";
import { AppError } from "../core/http.js";
import type {
  BotChannelType,
  BotDraftInput,
  BotMessageRecord,
  BotProjectRecord,
  BotRecord,
  DevTailorDeviceSummary,
  DevTailorTokenRecord,
  DingTalkBotCredentials,
  FeishuBotCredentials,
  WechatBotAccount,
} from "./types.js";

export { resolveHubDir };

const VALID_BOT_ID = /^[a-zA-Z0-9_-]{1,64}$/;
const VALID_FRAMEWORKS = new Set(["antigravity", "claude-code", "codex", "custom"]);
const PAIR_CODE_TTL_MS = 5 * 60 * 1000;

export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf-8").digest("hex");
}

function ensureDir(dir: string, mode = 0o700): void {
  fs.mkdirSync(dir, { recursive: true, mode });
}

function writeJsonAtomic(filePath: string, data: unknown, mode?: number): void {
  ensureDir(path.dirname(filePath), 0o700);
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf-8", mode: mode ?? 0o600 });
  if (mode !== undefined) {
    try {
      fs.chmodSync(tmp, mode);
    } catch {
      // best-effort on non-POSIX
    }
  }
  fs.renameSync(tmp, filePath);
}

function readJsonSafe<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf-8")) as T;
  } catch {
    return fallback;
  }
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

  // ── Bot CRUD ──────────────────────────────────────────────────────────────

  listBots(): BotRecord[] {
    const raw = readJsonSafe<unknown>(this.botsFile(), []);
    return Array.isArray(raw) ? (raw as BotRecord[]) : [];
  }

  getBot(botId: string): BotRecord | null {
    return this.listBots().find((b) => b.id === botId) ?? null;
  }

  createBot(input: BotDraftInput): BotRecord {
    const name = (input.name ?? "").trim();
    if (!name) throw AppError.badRequest("Bot 名称不能为空", "VALIDATION_ERROR", { field: "name" });
    if (!VALID_FRAMEWORKS.has(input.framework)) {
      throw AppError.badRequest(`不支持的 Agent 框架: ${String(input.framework)}`, "VALIDATION_ERROR", {
        field: "framework",
      });
    }

    const now = new Date().toISOString();
    const id = `bot-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
    const record: BotRecord = {
      id,
      name,
      description: (input.description ?? "").trim(),
      framework: input.framework,
      frameworkConfig: { ...(input.frameworkConfig ?? {}) },
      enabled: input.enabled ?? true,
      avatarSeed: typeof input.avatarSeed === "number" ? input.avatarSeed : 162,
      avatarShape: input.avatarShape || "flower",
      createdAt: now,
      updatedAt: now,
    };

    const all = [record, ...this.listBots()];
    writeJsonAtomic(this.botsFile(), all, 0o600);
    ensureDir(this.botDir(id), 0o700);
    return record;
  }

  updateBot(botId: string, patch: Partial<BotDraftInput>): BotRecord {
    const all = this.listBots();
    const idx = all.findIndex((b) => b.id === botId);
    if (idx === -1) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);

    const current = all[idx];
    const nextName = patch.name !== undefined ? patch.name.trim() : current.name;
    if (!nextName) throw AppError.badRequest("Bot 名称不能为空", "VALIDATION_ERROR", { field: "name" });
    if (patch.framework !== undefined && !VALID_FRAMEWORKS.has(patch.framework)) {
      throw AppError.badRequest(`不支持的 Agent 框架: ${String(patch.framework)}`, "VALIDATION_ERROR", {
        field: "framework",
      });
    }

    const updated: BotRecord = {
      ...current,
      name: nextName,
      description: patch.description !== undefined ? patch.description.trim() : current.description,
      framework: patch.framework ?? current.framework,
      frameworkConfig: patch.frameworkConfig ? { ...patch.frameworkConfig } : current.frameworkConfig,
      enabled: patch.enabled !== undefined ? patch.enabled : current.enabled,
      avatarSeed: patch.avatarSeed !== undefined ? patch.avatarSeed : current.avatarSeed,
      avatarShape: patch.avatarShape ?? current.avatarShape,
      updatedAt: new Date().toISOString(),
    };

    all[idx] = updated;
    writeJsonAtomic(this.botsFile(), all, 0o600);
    return updated;
  }

  deleteBot(botId: string): boolean {
    const all = this.listBots();
    const next = all.filter((b) => b.id !== botId);
    if (next.length === all.length) return false;
    writeJsonAtomic(this.botsFile(), next, 0o600);
    for (const [code, entry] of this.pairCodes.entries()) {
      if (entry.botId === botId) this.pairCodes.delete(code);
    }
    try {
      fs.rmSync(this.botDir(botId), { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
    return true;
  }

  // ── Per-Bot Multi-Project Sessions ────────────────────────────────────────

  private projectsFile(botId: string): string {
    return path.join(this.botDir(botId), "projects.json");
  }

  private deriveProjectName(workingDir?: string): string {
    const trimmed = (workingDir ?? "").trim().replace(/\/+$/, "");
    if (!trimmed || trimmed === "~") return "默认项目";
    const base = path.basename(trimmed);
    return base || "默认项目";
  }

  getProjectsState(botId: string): { activeProjectId: string; projects: BotProjectRecord[] } {
    const bot = this.getBot(botId);
    const file = this.projectsFile(botId);
    const raw = readJsonSafe<{ activeProjectId?: string; projects?: BotProjectRecord[] } | null>(file, null);
    if (raw && Array.isArray(raw.projects) && raw.projects.length > 0) {
      const validActive = raw.projects.some((p) => p.id === raw.activeProjectId)
        ? raw.activeProjectId!
        : raw.projects[0].id;
      return { activeProjectId: validActive, projects: raw.projects };
    }
    const now = bot?.createdAt || new Date().toISOString();
    const workingDir = bot?.frameworkConfig.workingDir?.trim() || "";
    const legacySession = this.readLegacySessionId(botId);
    const fallback: BotProjectRecord = {
      id: "default",
      name: this.deriveProjectName(workingDir),
      workingDir,
      ...(legacySession ? { sessionId: legacySession } : {}),
      createdAt: now,
      updatedAt: now,
    };
    return { activeProjectId: "default", projects: [fallback] };
  }

  private saveProjectsState(botId: string, state: { activeProjectId: string; projects: BotProjectRecord[] }): void {
    writeJsonAtomic(this.projectsFile(botId), state, 0o600);
  }

  getActiveProject(botId: string): BotProjectRecord {
    const state = this.getProjectsState(botId);
    return state.projects.find((p) => p.id === state.activeProjectId) ?? state.projects[0];
  }

  addProject(
    botId: string,
    input: { name?: string; workingDir: string; activate?: boolean },
  ): { project: BotProjectRecord; activeProjectId: string; projects: BotProjectRecord[] } {
    if (!this.getBot(botId)) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    const workingDir = (input.workingDir ?? "").trim();
    if (!workingDir) throw AppError.badRequest("项目目录不能为空", "VALIDATION_ERROR", { field: "workingDir" });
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
    const activeProjectId = input.activate ? project.id : state.activeProjectId;
    const nextState = { activeProjectId, projects: nextProjects };
    this.saveProjectsState(botId, nextState);
    return { project, ...nextState };
  }

  updateProject(
    botId: string,
    projectId: string,
    patch: { name?: string; workingDir?: string },
  ): { project: BotProjectRecord; activeProjectId: string; projects: BotProjectRecord[]; dirChanged: boolean } {
    if (!this.getBot(botId)) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    const state = this.getProjectsState(botId);
    const idx = state.projects.findIndex((p) => p.id === projectId);
    if (idx === -1) throw AppError.notFound("PROJECT_NOT_FOUND", `项目不存在: ${projectId}`);
    const prev = state.projects[idx];
    const nextDir = patch.workingDir !== undefined ? patch.workingDir.trim() : prev.workingDir;
    if (!nextDir) throw AppError.badRequest("项目目录不能为空", "VALIDATION_ERROR", { field: "workingDir" });
    const dirChanged = nextDir !== prev.workingDir;
    const updated: BotProjectRecord = {
      ...prev,
      name: patch.name !== undefined ? (patch.name.trim() || this.deriveProjectName(nextDir)).slice(0, 60) : prev.name,
      workingDir: nextDir,
      ...(dirChanged ? { sessionId: undefined } : {}),
      updatedAt: new Date().toISOString(),
    };
    if (dirChanged) delete updated.sessionId;
    const nextProjects = state.projects.map((p, i) => (i === idx ? updated : p));
    const nextState = { activeProjectId: state.activeProjectId, projects: nextProjects };
    this.saveProjectsState(botId, nextState);
    return { project: updated, ...nextState, dirChanged };
  }

  deleteProject(
    botId: string,
    projectId: string,
  ): { activeProjectId: string; projects: BotProjectRecord[]; activeChanged: boolean } {
    if (!this.getBot(botId)) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    const state = this.getProjectsState(botId);
    if (state.projects.length <= 1) {
      throw AppError.conflict("CONFLICT", "至少保留一个项目");
    }
    const nextProjects = state.projects.filter((p) => p.id !== projectId);
    if (nextProjects.length === state.projects.length) {
      throw AppError.notFound("PROJECT_NOT_FOUND", `项目不存在: ${projectId}`);
    }
    const activeChanged = state.activeProjectId === projectId;
    const activeProjectId = activeChanged ? nextProjects[0].id : state.activeProjectId;
    const nextState = { activeProjectId, projects: nextProjects };
    this.saveProjectsState(botId, nextState);
    if (projectId !== "default") {
      try {
        fs.rmSync(path.join(this.botDir(botId), "projects", projectId), { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
    return { ...nextState, activeChanged };
  }

  setActiveProject(
    botId: string,
    projectId: string,
  ): { project: BotProjectRecord; activeProjectId: string; projects: BotProjectRecord[] } {
    if (!this.getBot(botId)) throw AppError.notFound("BOT_NOT_FOUND", `Bot 不存在: ${botId}`);
    const state = this.getProjectsState(botId);
    const target = state.projects.find((p) => p.id === projectId);
    if (!target) throw AppError.notFound("PROJECT_NOT_FOUND", `项目不存在: ${projectId}`);
    const nextState = { activeProjectId: target.id, projects: state.projects };
    this.saveProjectsState(botId, nextState);
    return { project: target, ...nextState };
  }

  // ── Session Handle Persistence ────────────────────────────────────────────

  private readLegacySessionId(botId: string): string | undefined {
    const data = readJsonSafe<{ sessionId?: string }>(path.join(this.botDir(botId), "session.json"), {});
    return typeof data.sessionId === "string" && data.sessionId ? data.sessionId : undefined;
  }

  getSavedSessionId(botId: string, projectId?: string): string | undefined {
    const state = this.getProjectsState(botId);
    const targetId = projectId || state.activeProjectId;
    const proj = state.projects.find((p) => p.id === targetId);
    if (proj?.sessionId) return proj.sessionId;
    if (targetId === "default") return this.readLegacySessionId(botId);
    return undefined;
  }

  saveSessionId(botId: string, sessionId: string, projectId?: string): void {
    const state = this.getProjectsState(botId);
    const targetId = projectId || state.activeProjectId;
    const idx = state.projects.findIndex((p) => p.id === targetId);
    if (idx !== -1) {
      const nextProjects = state.projects.map((p, i) =>
        i === idx ? { ...p, sessionId, updatedAt: new Date().toISOString() } : p,
      );
      this.saveProjectsState(botId, { activeProjectId: state.activeProjectId, projects: nextProjects });
    }
    if (targetId === "default") {
      writeJsonAtomic(path.join(this.botDir(botId), "session.json"), {
        sessionId,
        updatedAt: new Date().toISOString(),
      });
    }
  }

  // ── Per-Bot / Per-Project Message Timeline ────────────────────────────────

  private messagesFile(botId: string, projectId?: string): string {
    const resolvedId = projectId || this.getProjectsState(botId).activeProjectId;
    if (!resolvedId || resolvedId === "default") {
      return path.join(this.botDir(botId), "messages.jsonl");
    }
    const safeId = resolvedId.replace(/[^a-zA-Z0-9_-]/g, "");
    return path.join(this.botDir(botId), "projects", safeId || "default", "messages.jsonl");
  }

  appendMessage(
    botId: string,
    entry: Omit<BotMessageRecord, "id" | "ts"> & { id?: string; ts?: string },
    projectId?: string,
  ): BotMessageRecord {
    const record: BotMessageRecord = {
      id: entry.id || `m-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
      ts: entry.ts || new Date().toISOString(),
      role: entry.role,
      channel: entry.channel,
      sender: entry.sender,
      text: entry.text,
      ...(entry.context ? { context: entry.context } : {}),
      ...(entry.reasoning ? { reasoning: entry.reasoning } : {}),
      ...(entry.meta ? { meta: entry.meta } : {}),
      ...(entry.tools && entry.tools.length > 0 ? { tools: entry.tools } : {}),
    };
    const file = this.messagesFile(botId, projectId);
    ensureDir(path.dirname(file), 0o700);
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { encoding: "utf-8", mode: 0o600 });
    return record;
  }

  listMessages(botId: string, limit = 200, projectId?: string): BotMessageRecord[] {
    const file = this.messagesFile(botId, projectId);
    if (!fs.existsSync(file)) return [];
    const cap = Math.min(Math.max(1, limit), 1000);
    try {
      const lines = fs.readFileSync(file, "utf-8").split("\n").filter((l) => l.trim().length > 0);
      const slice = lines.slice(-cap);
      const out: BotMessageRecord[] = [];
      for (const line of slice) {
        try {
          out.push(JSON.parse(line) as BotMessageRecord);
        } catch {
          // skip corrupted partial line
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  // ── Unified Per-Bot Channel Allowlists ────────────────────────────────────

  getChannelAllowlist(botId: string, channel: Exclude<BotChannelType, "devtailor">): string[] {
    const file = path.join(this.channelDir(botId, channel), "allowlist.json");
    const data = readJsonSafe<{ allowed?: Array<{ id?: string } | string> }>(file, { allowed: [] });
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
    const data = readJsonSafe<{ allowed: Array<{ id: string; nickname: string }> }>(file, { allowed: [] });
    if (!Array.isArray(data.allowed)) data.allowed = [];
    if (!data.allowed.some((e) => e.id === trimmed)) {
      data.allowed.push({ id: trimmed, nickname });
      writeJsonAtomic(file, data, 0o600);
    }
  }

  // ── Per-Bot WeChat Credentials & Sync Cursor ──────────────────────────────

  getWechatAccount(botId: string): WechatBotAccount | null {
    const file = path.join(this.channelDir(botId, "wechat"), "account.json");
    const acc = readJsonSafe<WechatBotAccount | null>(file, null);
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
    const data = readJsonSafe<{ buf?: string }>(file, {});
    return typeof data.buf === "string" ? data.buf : "";
  }

  saveWechatSyncBuf(botId: string, buf: string): void {
    const file = path.join(this.channelDir(botId, "wechat"), "sync-buf.json");
    writeJsonAtomic(file, { buf, updatedAt: new Date().toISOString() }, 0o600);
  }

  // ── Per-Bot DingTalk & Feishu Credentials ─────────────────────────────────

  getDingTalkCredentials(botId: string): DingTalkBotCredentials | null {
    const file = path.join(this.channelDir(botId, "dingtalk"), "credentials.json");
    const creds = readJsonSafe<Partial<DingTalkBotCredentials> | null>(file, null);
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
    const creds = readJsonSafe<Partial<FeishuBotCredentials> | null>(file, null);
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
    const raw = readJsonSafe<unknown>(this.devTailorTokensFile(botId), []);
    return Array.isArray(raw) ? (raw as DevTailorTokenRecord[]) : [];
  }

  private pruneExpiredPairCodes(): void {
    const now = Date.now();
    for (const [code, entry] of this.pairCodes.entries()) {
      if (entry.expiresAt <= now) this.pairCodes.delete(code);
    }
  }
}
