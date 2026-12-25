/**
 * Hub-Bot — Bot Memory Sleep Consolidation Engine (`bot-memory-sleep.ts`)
 *
 * Nighttime (or manual) memory consolidation reusing `ScoutService`'s provider pool:
 *   - Strictly honors `localOnly` / `allowRemoteWorkspaceIds` privacy boundaries;
 *     falls back gracefully to `mode: "decay_only"` when unconfigured or blocked.
 *   - Single tool-less OpenAI Chat Completion (`temperature: 0.2`) producing strict JSON:
 *     `{ promote, merges, supersedes }`.
 *   - 4 hard guardrails:
 *     1. Zero-change fast skip (`no_changes`, 0 tokens)
 *     2. Pinned facts are immutable (never merged, superseded, or decayed)
 *     3. 25% max-loss circuit breaker (`Math.max(2, Math.floor(nonPinnedCount * 0.25))`)
 *     4. Archive-First atomic write + reversible `sleep_consolidated` history entry
 */

import crypto from "node:crypto";
import { createLogger } from "../core/logger.js";
import {
  BOT_MEMORY_FADE_THRESHOLD,
  BOT_MEMORY_HALF_LIFE_STEPS,
  BOT_MEMORY_MAX_ACTIVE_FACTS,
  BOT_MEMORY_MAX_FACT_CHARS,
  applyDeterministicDecayAndCap,
  computeEffectiveStrength,
  containsInvisibleChars,
  detectPlaintextSecret,
  formatMemoryLocalDate,
  looksLikeForbiddenClaim,
  looksLikePromptInjection,
  normalizeMemoryLine,
  sharesEnoughTerms,
  type BotMemoryStore,
} from "./bot-memory.js";
import type { ScoutService } from "./scout.js";
import type { ResolvedScoutTarget } from "./scout-config.js";
import type {
  BotMemoryFact,
  BotMemoryRejectedEntry,
  BotMemorySleepReport,
  BotMemoryStateFile,
  QuietHoursConfig,
} from "./types.js";

const sleepLogger = createLogger({ module: "bot-memory-sleep" });

const MAX_PROMOTE_PER_SLEEP = 5;
const MAX_PROMPT_REJECTED_SAMPLES = 15;
const SLEEP_LLM_TIMEOUT_MS = 30_000;

interface SleepPreSnapshot {
  factsById: Map<string, BotMemoryFact>;
  rejectedNorms: Set<string>;
  soulDigest: string;
  stateFingerprint: string;
  journalDigest: string;
  historyTailId: string | null;
  lastSleepAt?: string;
  lastSleepDate?: string;
}

interface SleepReconcileResult {
  conflictReason?: string;
  latestState: BotMemoryStateFile;
  latestJournalDigest: string;
  concurrentAddedIds: Set<string>;
  concurrentModifiedIds: Set<string>;
  concurrentRemovedNorms: Set<string>;
  stateChangedDuringLlm: boolean;
  journalChangedDuringLlm: boolean;
}

function computeStateFingerprint(state: BotMemoryStateFile): string {
  const canonicalFacts = [...state.facts]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((f) => ({
      id: f.id,
      text: f.text,
      pinned: f.pinned,
      status: f.status,
      source: f.source,
      updatedAt: f.updatedAt,
      archivedReason: f.archivedReason ?? null,
    }));
  const canonicalRejected = (state.rejectedEntries ?? [])
    .map((r) => `${r.norm}|${r.rejectedAt}`)
    .sort();
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        facts: canonicalFacts,
        rejected: canonicalRejected,
        lastSleepAt: state.lastSleepAt ?? null,
        lastSleepDate: state.lastSleepDate ?? null,
      }),
      "utf-8",
    )
    .digest("hex");
}

function captureSleepPreSnapshot(
  memoryStore: BotMemoryStore,
  botId: string,
  state: BotMemoryStateFile,
  journalDigest: string,
): SleepPreSnapshot {
  const history = memoryStore.readHistory(botId);
  const soul = memoryStore.readSoul(botId);
  const soulDigest = crypto.createHash("sha256").update(soul, "utf-8").digest("hex");
  return {
    factsById: new Map(state.facts.map((f) => [f.id, { ...f }])),
    rejectedNorms: new Set((state.rejectedEntries ?? []).map((r) => r.norm)),
    soulDigest,
    stateFingerprint: computeStateFingerprint(state),
    journalDigest,
    historyTailId: history.length > 0 ? history[history.length - 1]!.id : null,
    ...(state.lastSleepAt ? { lastSleepAt: state.lastSleepAt } : {}),
    ...(state.lastSleepDate ? { lastSleepDate: state.lastSleepDate } : {}),
  };
}

function reconcileAfterLlm(
  memoryStore: BotMemoryStore,
  botId: string,
  pre: SleepPreSnapshot,
): SleepReconcileResult {
  const latestState = memoryStore.readState(botId);
  const latestHistory = memoryStore.readHistory(botId);
  const { digest: latestJournalDigest } = memoryStore.getRecentJournalsDigest(botId, 2);
  const latestFingerprint = computeStateFingerprint(latestState);
  const stateChangedDuringLlm = latestFingerprint !== pre.stateFingerprint;
  const journalChangedDuringLlm = latestJournalDigest !== pre.journalDigest;

  const concurrentAddedIds = new Set<string>();
  const concurrentModifiedIds = new Set<string>();
  const concurrentRemovedNorms = new Set<string>();

  if (
    latestState.lastSleepAt !== pre.lastSleepAt ||
    latestState.lastSleepDate !== pre.lastSleepDate
  ) {
    return {
      conflictReason: "concurrent_sleep_meta_changed",
      latestState,
      latestJournalDigest,
      concurrentAddedIds,
      concurrentModifiedIds,
      concurrentRemovedNorms,
      stateChangedDuringLlm,
      journalChangedDuringLlm,
    };
  }

  let newHistoryEntries = latestHistory;
  if (pre.historyTailId !== null) {
    const tailIdx = latestHistory.findIndex((h) => h.id === pre.historyTailId);
    if (tailIdx === -1) {
      return {
        conflictReason: "history_reset_or_overflow",
        latestState,
        latestJournalDigest,
        concurrentAddedIds,
        concurrentModifiedIds,
        concurrentRemovedNorms,
        stateChangedDuringLlm,
        journalChangedDuringLlm,
      };
    }
    newHistoryEntries = latestHistory.slice(tailIdx + 1);
  }

  if (newHistoryEntries.some((h) => h.kind === "undo")) {
    return {
      conflictReason: "concurrent_undo",
      latestState,
      latestJournalDigest,
      concurrentAddedIds,
      concurrentModifiedIds,
      concurrentRemovedNorms,
      stateChangedDuringLlm,
      journalChangedDuringLlm,
    };
  }

  if (newHistoryEntries.some((h) => h.kind === "sleep_consolidated")) {
    return {
      conflictReason: "concurrent_sleep",
      latestState,
      latestJournalDigest,
      concurrentAddedIds,
      concurrentModifiedIds,
      concurrentRemovedNorms,
      stateChangedDuringLlm,
      journalChangedDuringLlm,
    };
  }

  if (stateChangedDuringLlm) {
    const latestById = new Map(latestState.facts.map((f) => [f.id, f]));
    for (const f of latestState.facts) {
      const prev = pre.factsById.get(f.id);
      if (!prev) {
        concurrentAddedIds.add(f.id);
      } else if (
        prev.text !== f.text ||
        prev.pinned !== f.pinned ||
        prev.status !== f.status ||
        prev.updatedAt !== f.updatedAt ||
        prev.source !== f.source ||
        prev.archivedReason !== f.archivedReason
      ) {
        concurrentModifiedIds.add(f.id);
        if (prev.status === "active" && f.status === "archived") {
          concurrentRemovedNorms.add(normalizeMemoryLine(prev.text).toLowerCase());
        }
      }
    }
    for (const [id, prev] of pre.factsById.entries()) {
      if (!latestById.has(id)) {
        concurrentRemovedNorms.add(normalizeMemoryLine(prev.text).toLowerCase());
      }
    }
  }

  return {
    latestState,
    latestJournalDigest,
    concurrentAddedIds,
    concurrentModifiedIds,
    concurrentRemovedNorms,
    stateChangedDuringLlm,
    journalChangedDuringLlm,
  };
}

function isUnsafeSleepFactText(rawText: string, cleanText: string): boolean {
  if (containsInvisibleChars(rawText)) return true;
  if (detectPlaintextSecret(cleanText)) return true;
  if (looksLikePromptInjection(cleanText)) return true;
  if (looksLikeForbiddenClaim(cleanText)) return true;
  return false;
}

interface SleepLlmPlan {
  promote: string[];
  merges: Array<{ keepId: string; dropIds: string[]; mergedText: string }>;
  supersedes: Array<{ oldId: string; newText: string }>;
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  try {
    const parsed = JSON.parse(candidate);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    const first = candidate.indexOf("{");
    const last = candidate.lastIndexOf("}");
    if (first >= 0 && last > first) {
      try {
        const parsed = JSON.parse(candidate.slice(first, last + 1));
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function parseSleepLlmPlan(raw: string): SleepLlmPlan | null {
  const obj = extractJsonObject(raw);
  if (!obj) return null;

  const promote: string[] = [];
  if (Array.isArray(obj.promote)) {
    for (const item of obj.promote) {
      if (typeof item === "string" && item.trim()) {
        promote.push(item.trim());
      }
    }
  }

  const merges: SleepLlmPlan["merges"] = [];
  if (Array.isArray(obj.merges)) {
    for (const item of obj.merges) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const keepId = typeof rec.keepId === "string" ? rec.keepId.trim() : "";
      const mergedText = typeof rec.mergedText === "string" ? rec.mergedText.trim() : "";
      const dropIds = Array.isArray(rec.dropIds)
        ? rec.dropIds.filter((d): d is string => typeof d === "string" && Boolean(d.trim())).map((d) => d.trim())
        : [];
      if (keepId && mergedText && dropIds.length > 0) {
        merges.push({ keepId, dropIds, mergedText });
      }
    }
  }

  const supersedes: SleepLlmPlan["supersedes"] = [];
  if (Array.isArray(obj.supersedes)) {
    for (const item of obj.supersedes) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const oldId = typeof rec.oldId === "string" ? rec.oldId.trim() : "";
      const newText = typeof rec.newText === "string" ? rec.newText.trim() : "";
      if (oldId && newText) {
        supersedes.push({ oldId, newText });
      }
    }
  }

  return { promote, merges, supersedes };
}

async function requestSleepConsolidationPlan(params: {
  target: ResolvedScoutTarget;
  scout: ScoutService;
  activeFacts: BotMemoryFact[];
  recentJournals: Array<{ date: string; entry: string }>;
  rejectedEntries: BotMemoryRejectedEntry[];
}): Promise<{ plan: SleepLlmPlan | null; error?: string }> {
  const { target, scout, activeFacts, recentJournals, rejectedEntries } = params;
  const endpoint = `${target.provider.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (target.provider.apiKey) {
    headers.Authorization = `Bearer ${target.provider.apiKey}`;
  }

  const systemPrompt = [
    "你是 Hub-Bot 的夜间记忆整理器。请阅读当前活跃长期记忆与最近两天的工作日记，输出纯 JSON（严禁输出除 JSON 以外的文字），格式如下：",
    '{"promote":["值得沉淀为长期记忆的新事实（最多5条，单行<=500字，严禁含密钥或临时流水账）"],"merges":[{"keepId":"保留的非固定factId","dropIds":["被合并的非固定且非用户手写factId"],"mergedText":"合并后的精炼单行事实"}],"supersedes":[{"oldId":"已过时的非固定且非用户手写factId","newText":"更新后的单行事实"}]}',
    "硬性规则：",
    "1. 严禁修改、合并或覆盖标记为 [PINNED] 的固定记忆；严禁将标记为 [USER] 的用户手写记忆放入 dropIds 或 supersedes.oldId；",
    "2. 若存在 <user_rejected> 列表，严禁重新提炼或写回用户主动删除/否定过的类似内容；",
    "3. 若无需要提炼、合并或更新的内容，对应数组返回空数组 []；",
    "4. 严禁臆造未在日记或事实中出现的信息，严禁包含任何密钥、Token、密码、瞬时数量统计或无根因的工具不可用断言。",
  ].join("\n");

  const factsBlock =
    activeFacts.length > 0
      ? activeFacts
          .map((f) => {
            const tags: string[] = [];
            if (f.pinned) tags.push("[PINNED]");
            if (f.source === "user") tags.push("[USER]");
            const prefix = tags.length > 0 ? `${tags.join(" ")} ` : "";
            return `- (${f.id}) ${prefix}${f.text}`;
          })
          .join("\n")
      : "(暂无活跃事实)";
  const journalsBlock =
    recentJournals.length > 0
      ? recentJournals.slice(-60).map((j) => `[${j.date}] ${j.entry}`).join("\n")
      : "(暂无近期日记)";

  const recentRejected = rejectedEntries.slice(-MAX_PROMPT_REJECTED_SAMPLES);
  const rejectedSection =
    recentRejected.length > 0
      ? `\n\n## 用户主动否定/删除过的记忆（严禁重新提炼）\n<user_rejected>\n${recentRejected
          .map((r) => `- ${r.textPreview}`)
          .join("\n")}\n</user_rejected>`
      : "";

  const userPrompt = `## 当前活跃记忆\n${factsBlock}\n\n## 最近两天工作日记\n${journalsBlock}${rejectedSection}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SLEEP_LLM_TIMEOUT_MS);
  try {
    const fetchImpl = scout.getFetchImpl();
    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: target.model.id,
        temperature: 0.2,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      return { plan: null, error: `睡眠整理上游 HTTP ${res.status}` };
    }
    const payload = (await res.json()) as {
      choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
    };
    const rawContent = payload?.choices?.[0]?.message?.content;
    const text =
      typeof rawContent === "string"
        ? rawContent
        : Array.isArray(rawContent)
          ? rawContent.map((c) => (typeof c?.text === "string" ? c.text : "")).join("")
          : "";
    const plan = parseSleepLlmPlan(text);
    if (!plan) {
      return { plan: null, error: "睡眠整理模型返回了无法解析的非 JSON 内容" };
    }
    return { plan };
  } catch (err) {
    return {
      plan: null,
      error: `睡眠整理请求异常: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface RunBotMemorySleepOptions {
  botId: string;
  workspaceId: string;
  force: boolean;
  memoryStore: BotMemoryStore;
  scout: ScoutService;
  quietHoursConfig: QuietHoursConfig;
  now: Date;
  isLocked: () => boolean;
  isBusy: () => boolean;
}

export async function runBotMemorySleepConsolidation(
  opts: RunBotMemorySleepOptions,
): Promise<BotMemorySleepReport> {
  const { botId, workspaceId, force, memoryStore, scout, quietHoursConfig, now } = opts;
  const ranAt = now.toISOString();

  if (opts.isLocked()) {
    return {
      botId,
      ranAt,
      mode: "skipped",
      skippedReason: "hub_locked",
      promotedCount: 0,
      mergedCount: 0,
      supersededCount: 0,
      decayedCount: 0,
      evictedCount: 0,
      lossCapTriggered: false,
      summary: "Hub 当前已锁定，跳过睡眠整理",
    };
  }

  if (opts.isBusy()) {
    return {
      botId,
      ranAt,
      mode: "skipped",
      skippedReason: "busy",
      promotedCount: 0,
      mergedCount: 0,
      supersededCount: 0,
      decayedCount: 0,
      evictedCount: 0,
      lossCapTriggered: false,
      summary: "Bot 当前正在执行回合，跳过睡眠整理",
    };
  }

  const todayLocalDate = formatMemoryLocalDate(now, quietHoursConfig.timezoneOffsetMinutes);
  const state = memoryStore.readState(botId);
  const prevFacts = state.facts.map((f) => ({ ...f }));
  const activeFacts = prevFacts.filter((f) => f.status === "active");

  if (!force && state.lastSleepDate === todayLocalDate) {
    return {
      botId,
      ranAt,
      mode: "skipped",
      skippedReason: "already_slept_today",
      promotedCount: 0,
      mergedCount: 0,
      supersededCount: 0,
      decayedCount: 0,
      evictedCount: 0,
      lossCapTriggered: false,
      summary: `今日（${todayLocalDate}）已完成睡眠整理`,
    };
  }

  const { lines: recentJournals, digest: journalDigest } = memoryStore.getRecentJournalsDigest(botId, 2);
  const journalChanged = recentJournals.length > 0 && journalDigest !== state.lastJournalDigest;
  const hasDecayCandidates =
    activeFacts.length > BOT_MEMORY_MAX_ACTIVE_FACTS ||
    activeFacts.some((f) => !f.pinned && computeEffectiveStrength(f, now) < BOT_MEMORY_FADE_THRESHOLD);

  // Guardrail 1: zero-change fast skip (0 extra tokens)
  if (!force && !journalChanged && !hasDecayCandidates) {
    return {
      botId,
      ranAt,
      mode: "skipped",
      skippedReason: "no_changes",
      promotedCount: 0,
      mergedCount: 0,
      supersededCount: 0,
      decayedCount: 0,
      evictedCount: 0,
      lossCapTriggered: false,
      summary: "无新增日记且无待衰减记忆，零开销跳过睡眠整理",
    };
  }

  const preSnapshot = captureSleepPreSnapshot(memoryStore, botId, state, journalDigest);
  const rejectedEntriesForPrompt = (state.rejectedEntries ?? []).map((r) => ({ ...r }));

  let mode: "llm_and_decay" | "decay_only" = "decay_only";
  let modelUsed: string | undefined;
  let fallbackReason: string | undefined;
  let promotedCount = 0;
  let mergedCount = 0;
  let supersededCount = 0;
  let lossCapTriggered = false;
  let rejectedBlockedCount = 0;
  let unsafeBlockedCount = 0;
  let refreshedExistingCount = 0;
  let llmPlan: SleepLlmPlan | null = null;

  const target = scout.resolveTargetForWorkspace(workspaceId);
  const shouldAttemptLlm = target !== null && (recentJournals.length > 0 || activeFacts.length >= 2);

  if (!target) {
    fallbackReason = scout.isConfigured()
      ? "当前项目受 localOnly 隐私边界限制，自动降级为纯数学衰减整理"
      : "未配置 hub-scout 模型，自动降级为纯数学衰减整理";
  } else if (shouldAttemptLlm) {
    const llmRes = await requestSleepConsolidationPlan({
      target,
      scout,
      activeFacts,
      recentJournals,
      rejectedEntries: rejectedEntriesForPrompt,
    });
    if (!llmRes.plan) {
      fallbackReason = llmRes.error ?? "睡眠整理模型调用失败，已降级为纯数学衰减整理";
      sleepLogger.warn("睡眠整理 LLM 降级为纯衰减模式", {
        botId,
        workspaceId,
        reason: fallbackReason,
      });
    } else {
      llmPlan = llmRes.plan;
      mode = "llm_and_decay";
      modelUsed = `${target.provider.name}/${target.model.id}`;
    }
  }

  // Re-check lock & reconcile against latest disk state before applying any mutations or committing
  if (opts.isLocked()) {
    return {
      botId,
      ranAt,
      mode: "skipped",
      skippedReason: "hub_locked",
      promotedCount: 0,
      mergedCount: 0,
      supersededCount: 0,
      decayedCount: 0,
      evictedCount: 0,
      lossCapTriggered: false,
      summary: "睡眠整理期间 Hub 已锁定，已安全放弃本次写入",
      ...(modelUsed ? { modelUsed } : {}),
    };
  }

  const reconcile = reconcileAfterLlm(memoryStore, botId, preSnapshot);
  if (reconcile.conflictReason) {
    sleepLogger.warn("睡眠整理检测到并发撤销/覆写冲突，已安全放弃本次写入", {
      botId,
      workspaceId,
      conflictReason: reconcile.conflictReason,
    });
    return {
      botId,
      ranAt,
      mode: "skipped",
      skippedReason: "busy",
      promotedCount: 0,
      mergedCount: 0,
      supersededCount: 0,
      decayedCount: 0,
      evictedCount: 0,
      lossCapTriggered: false,
      summary: `睡眠整理期间检测到并发冲突（${reconcile.conflictReason}），已安全放弃本次写入以保护最新记忆`,
      ...(modelUsed ? { modelUsed } : {}),
      fallbackReason: `concurrent_conflict_aborted:${reconcile.conflictReason}`,
    };
  }

  const latestState = reconcile.latestState;
  const commitBaseFacts = latestState.facts.map((f) => ({ ...f }));
  const nextFacts: BotMemoryFact[] = latestState.facts.map((f) => ({ ...f }));
  const protectedIds = new Set<string>();
  const concurrentTouchedIds = new Set<string>([
    ...reconcile.concurrentAddedIds,
    ...reconcile.concurrentModifiedIds,
  ]);
  for (const id of concurrentTouchedIds) {
    protectedIds.add(id);
  }

  const rejectedEntries = (latestState.rejectedEntries ?? []).map((r) => ({ ...r }));
  const rejectedNormSet = new Set(rejectedEntries.map((r) => r.norm));
  const blockedNorms = new Set<string>([
    ...rejectedNormSet,
    ...reconcile.concurrentRemovedNorms,
  ]);

  if (reconcile.stateChangedDuringLlm || reconcile.journalChangedDuringLlm) {
    sleepLogger.info("睡眠整理检测到并发记忆变更，已按最新磁盘状态合入保护", {
      botId,
      workspaceId,
      concurrentAdded: reconcile.concurrentAddedIds.size,
      concurrentModified: reconcile.concurrentModifiedIds.size,
      concurrentRemoved: reconcile.concurrentRemovedNorms.size,
      journalChangedDuringLlm: reconcile.journalChangedDuringLlm,
    });
  }

  if (llmPlan) {
    const byId = new Map(nextFacts.map((f) => [f.id, f]));
    const pinnedIds = new Set(nextFacts.filter((f) => f.status === "active" && f.pinned).map((f) => f.id));
    const userAuthoredIds = new Set(
      nextFacts.filter((f) => f.status === "active" && f.source === "user").map((f) => f.id),
    );
    const nonPinnedActiveCount = nextFacts.filter((f) => f.status === "active" && !f.pinned).length;
    const maxAllowedLoss = Math.max(2, Math.floor(nonPinnedActiveCount * 0.25));

    // Filter valid merges & supersedes respecting pinned + user-authored + concurrent-touched + safety + negative-sample guards
    const validMerges: Array<{ keepId: string; dropIds: string[]; mergedText: string }> = [];
    const claimedIds = new Set<string>();
    for (const m of llmPlan.merges) {
      if (pinnedIds.has(m.keepId) || concurrentTouchedIds.has(m.keepId)) continue;
      const keepFact = byId.get(m.keepId);
      if (!keepFact || keepFact.status !== "active" || keepFact.pinned) continue;
      if (claimedIds.has(m.keepId)) continue;

      const cleanMerged = normalizeMemoryLine(m.mergedText);
      if (!cleanMerged || cleanMerged.length > BOT_MEMORY_MAX_FACT_CHARS) continue;
      if (isUnsafeSleepFactText(m.mergedText, cleanMerged)) {
        unsafeBlockedCount += 1;
        continue;
      }
      if (blockedNorms.has(cleanMerged.toLowerCase())) {
        rejectedBlockedCount += 1;
        continue;
      }

      // Item 5: never drop pinned, source === "user", or concurrently touched facts
      const cleanDropIds = [...new Set(m.dropIds)].filter((id) => {
        if (
          id === m.keepId ||
          pinnedIds.has(id) ||
          userAuthoredIds.has(id) ||
          concurrentTouchedIds.has(id) ||
          claimedIds.has(id)
        ) {
          return false;
        }
        const f = byId.get(id);
        return Boolean(f && f.status === "active" && !f.pinned && f.source !== "user");
      });
      if (cleanDropIds.length === 0) continue;

      claimedIds.add(m.keepId);
      for (const d of cleanDropIds) claimedIds.add(d);
      validMerges.push({ keepId: m.keepId, dropIds: cleanDropIds, mergedText: cleanMerged });
    }

    const validSupersedes: Array<{ oldId: string; newText: string }> = [];
    for (const s of llmPlan.supersedes) {
      // Item 5: never supersede pinned, source === "user", or concurrently touched facts
      if (
        pinnedIds.has(s.oldId) ||
        userAuthoredIds.has(s.oldId) ||
        concurrentTouchedIds.has(s.oldId) ||
        claimedIds.has(s.oldId)
      ) {
        continue;
      }
      const oldFact = byId.get(s.oldId);
      if (!oldFact || oldFact.status !== "active" || oldFact.pinned || oldFact.source === "user") continue;

      const cleanNew = normalizeMemoryLine(s.newText);
      if (!cleanNew || cleanNew.length > BOT_MEMORY_MAX_FACT_CHARS) continue;
      if (isUnsafeSleepFactText(s.newText, cleanNew)) {
        unsafeBlockedCount += 1;
        continue;
      }
      if (blockedNorms.has(cleanNew.toLowerCase())) {
        rejectedBlockedCount += 1;
        continue;
      }

      claimedIds.add(s.oldId);
      validSupersedes.push({ oldId: s.oldId, newText: cleanNew });
    }

    // Guardrail 3: 25% max loss circuit breaker
    const plannedLossIds = new Set<string>();
    for (const m of validMerges) {
      for (const d of m.dropIds) plannedLossIds.add(d);
    }
    for (const s of validSupersedes) {
      plannedLossIds.add(s.oldId);
    }

    if (plannedLossIds.size > maxAllowedLoss) {
      lossCapTriggered = true;
      sleepLogger.warn("睡眠整理触发 25% 最大损失熔断，已丢弃本轮 merges/supersedes", {
        botId,
        plannedLoss: plannedLossIds.size,
        maxAllowedLoss,
        nonPinnedActiveCount,
      });
    } else {
      for (const m of validMerges) {
        const keepFact = byId.get(m.keepId)!;
        keepFact.text = m.mergedText;
        keepFact.updatedAt = ranAt;
        protectedIds.add(keepFact.id);
        for (const dropId of m.dropIds) {
          const dropFact = byId.get(dropId)!;
          dropFact.status = "archived";
          dropFact.archivedAt = ranAt;
          dropFact.archivedReason = "merged";
          dropFact.supersededBy = keepFact.id;
          dropFact.updatedAt = ranAt;
          mergedCount += 1;
        }
      }

      for (const s of validSupersedes) {
        const oldFact = byId.get(s.oldId)!;
        const replacement: BotMemoryFact = {
          id: `mem-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
          text: s.newText,
          pinned: false,
          strength: Math.max(0.85, oldFact.strength),
          halfLifeDays: oldFact.halfLifeDays || BOT_MEMORY_HALF_LIFE_STEPS[0],
          createdAt: ranAt,
          updatedAt: ranAt,
          lastRecalledAt: ranAt,
          recallCount: oldFact.recallCount,
          status: "active",
          source: "sleep",
        };
        oldFact.status = "archived";
        oldFact.archivedAt = ranAt;
        oldFact.archivedReason = "superseded";
        oldFact.supersededBy = replacement.id;
        oldFact.updatedAt = ranAt;
        nextFacts.push(replacement);
        protectedIds.add(replacement.id);
        supersededCount += 1;
      }
    }

    // Always keep valid promotes (up to 5, strength=0.7, pinned=false)
    const activeLowerSet = new Set(
      nextFacts.filter((f) => f.status === "active").map((f) => normalizeMemoryLine(f.text).toLowerCase()),
    );
    for (const rawPromote of llmPlan.promote) {
      if (promotedCount >= MAX_PROMOTE_PER_SLEEP) break;
      const clean = normalizeMemoryLine(rawPromote);
      if (!clean || clean.length > BOT_MEMORY_MAX_FACT_CHARS) continue;
      if (isUnsafeSleepFactText(rawPromote, clean)) {
        unsafeBlockedCount += 1;
        continue;
      }
      const lower = clean.toLowerCase();
      if (blockedNorms.has(lower)) {
        rejectedBlockedCount += 1;
        continue;
      }
      if (activeLowerSet.has(lower)) continue;

      // Item 3: high lexical overlap (>= 0.70) refreshes existing active fact updatedAt without creating a duplicate
      const highOverlapExisting = nextFacts.find(
        (f) => f.status === "active" && sharesEnoughTerms(clean, f.text, 0.7),
      );
      if (highOverlapExisting) {
        highOverlapExisting.updatedAt = ranAt;
        protectedIds.add(highOverlapExisting.id);
        refreshedExistingCount += 1;
        continue;
      }

      const created: BotMemoryFact = {
        id: `mem-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
        text: clean,
        pinned: false,
        strength: 0.7,
        halfLifeDays: BOT_MEMORY_HALF_LIFE_STEPS[0],
        createdAt: ranAt,
        updatedAt: ranAt,
        lastRecalledAt: ranAt,
        recallCount: 0,
        status: "active",
        source: "sleep",
      };
      nextFacts.push(created);
      protectedIds.add(created.id);
      activeLowerSet.add(lower);
      promotedCount += 1;
    }
  }

  // Deterministic Ebbinghaus decay + 120 active cap sweep
  const { decayedCount, evictedCount } = applyDeterministicDecayAndCap(nextFacts, now, protectedIds);

  const parts: string[] = [];
  if (promotedCount > 0) parts.push(`提炼 ${promotedCount} 条`);
  if (mergedCount > 0) parts.push(`合并 ${mergedCount} 条`);
  if (supersededCount > 0) parts.push(`更新替代 ${supersededCount} 条`);
  if (decayedCount > 0) parts.push(`衰减归档 ${decayedCount} 条`);
  if (evictedCount > 0) parts.push(`上限淘汰 ${evictedCount} 条`);
  if (lossCapTriggered) parts.push("已触发 25% 损失熔断保护");
  if (rejectedBlockedCount > 0) parts.push(`拦截负样本 ${rejectedBlockedCount} 条`);
  if (unsafeBlockedCount > 0) parts.push(`拦截不安全条目 ${unsafeBlockedCount} 条`);

  const modeLabel = mode === "llm_and_decay" ? "语义提炼+衰减" : "纯衰减整理";
  const summary =
    parts.length > 0
      ? `睡眠整理（${modeLabel}）：${parts.join("，")}`
      : `睡眠整理（${modeLabel}）：记忆保持整洁，无条目变动`;

  const factsChanged =
    promotedCount > 0 ||
    mergedCount > 0 ||
    supersededCount > 0 ||
    decayedCount > 0 ||
    evictedCount > 0 ||
    refreshedExistingCount > 0;

  // Preserve pre-sleep journal watermark if new journals arrived mid-flight so next sleep won't skip them
  const committedJournalDigest = reconcile.journalChangedDuringLlm
    ? preSnapshot.journalDigest
    : journalDigest;

  const nextState: BotMemoryStateFile = {
    version: 1,
    facts: nextFacts,
    ...(rejectedEntries.length > 0 ? { rejectedEntries } : {}),
    lastSleepAt: ranAt,
    lastSleepDate: todayLocalDate,
    lastSleepSummary: summary,
    lastJournalDigest: committedJournalDigest,
  };

  // Guardrail 4: Archive-First atomic commit + reversible sleep_consolidated history
  memoryStore.commitSleepConsolidation(botId, {
    prevFacts: commitBaseFacts,
    prevSleepMeta: {
      ...(latestState.lastSleepAt ? { lastSleepAt: latestState.lastSleepAt } : {}),
      ...(latestState.lastSleepDate ? { lastSleepDate: latestState.lastSleepDate } : {}),
      ...(latestState.lastSleepSummary ? { lastSleepSummary: latestState.lastSleepSummary } : {}),
      ...(latestState.lastJournalDigest ? { lastJournalDigest: latestState.lastJournalDigest } : {}),
    },
    nextState,
    summary,
    factsChanged,
  });

  sleepLogger.info("已完成 Bot 记忆睡眠整理", {
    botId,
    mode,
    promotedCount,
    mergedCount,
    supersededCount,
    decayedCount,
    evictedCount,
    lossCapTriggered,
    rejectedBlockedCount,
    unsafeBlockedCount,
    ...(modelUsed ? { modelUsed } : {}),
  });

  return {
    botId,
    ranAt,
    mode,
    promotedCount,
    mergedCount,
    supersededCount,
    decayedCount,
    evictedCount,
    lossCapTriggered,
    ...(rejectedBlockedCount > 0 ? { rejectedBlockedCount } : {}),
    ...(unsafeBlockedCount > 0 ? { unsafeBlockedCount } : {}),
    summary,
    ...(modelUsed ? { modelUsed } : {}),
    ...(fallbackReason ? { fallbackReason } : {}),
  };
}
