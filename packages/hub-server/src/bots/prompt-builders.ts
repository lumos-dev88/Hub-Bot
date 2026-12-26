/**
 * Hub-Bot — Stateless Prompt & Organization Context Builders
 *
 * Extracted from `bots/manager.ts` (HUB-16 Wave 1) with zero behavior change.
 * Pure functions responsible for assembling workspace scope envelopes,
 * first-turn onboarding prompts, global announcements, cross-tier direct-chat
 * policy blocks, passive mailbox digests, file-write tool detection, and
 * directory-overlap checks.
 */

import fs from "node:fs";
import path from "node:path";
import { resolveWorkingDir } from "../adapters/acp-adapter.js";
import type {
  BotMailboxMessage,
  BotRecord,
  BotRoleTier,
  DirectChatPolicy,
  EscalationTargetView,
  WorkspaceAnnouncementRecord,
  WorkspaceRecord,
} from "./types.js";

function normalizeLocalDirForCompare(raw: string): string {
  let resolved = path.resolve(raw);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // Path may not exist on disk yet: resolve deepest existing ancestor so symlinks
    // (e.g. macOS /tmp -> /private/tmp) still canonicalize identically.
    const tail: string[] = [];
    let cur = resolved;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      tail.unshift(path.basename(cur));
      cur = parent;
      try {
        const realAncestor = fs.realpathSync.native(cur);
        resolved = path.join(realAncestor, ...tail);
        break;
      } catch {
        // climb further
      }
    }
  }
  if (process.platform === "darwin" || process.platform === "win32") {
    resolved = resolved.toLowerCase();
  }
  return resolved;
}

export function dirsOverlap(dirA: string, dirB: string): boolean {
  const a = normalizeLocalDirForCompare(dirA);
  const b = normalizeLocalDirForCompare(dirB);
  if (a === b) return true;
  const sep = path.sep;
  const prefixA = a.endsWith(sep) ? a : `${a}${sep}`;
  const prefixB = b.endsWith(sep) ? b : `${b}${sep}`;
  return a.startsWith(prefixB) || b.startsWith(prefixA);
}

const EDGE_LEASE_PREFIX = "edge:";

export function isWindowsStylePath(raw: string): boolean {
  const trimmed = raw.trim();
  return /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\");
}

export function formatEdgeLeaseDir(nodeId: string, rawDir: string): string {
  const trimmed = rawDir.trim();
  if (!trimmed) return "";
  const stripped = trimmed.replace(/[\\/]+$/, "");
  const cleanDir = stripped || trimmed;
  return `${EDGE_LEASE_PREFIX}${nodeId.trim()}:${cleanDir}`;
}

function parseEdgeLeaseKey(key: string): { nodeId: string; innerPath: string } | null {
  if (!key.startsWith(EDGE_LEASE_PREFIX)) return null;
  const rest = key.slice(EDGE_LEASE_PREFIX.length);
  const colonIdx = rest.indexOf(":");
  if (colonIdx <= 0) return null;
  const nodeId = rest.slice(0, colonIdx);
  const rawInner = rest.slice(colonIdx + 1);
  if (!rawInner) return null;
  // Normalize slashes and Windows drive letter casing for overlap checks
  let normalized = rawInner.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized) normalized = "/";
  if (/^[a-zA-Z]:/.test(normalized)) {
    normalized = normalized.toLowerCase();
  }
  return { nodeId, innerPath: normalized };
}

/**
 * Overlap check supporting both local filesystem paths and namespaced
 * edge-node paths (`edge:<nodeId>:<dir>`). Local and edge namespaces
 * never collide; different edge nodes never collide.
 */
export function leaseKeysOverlap(keyA: string, keyB: string): boolean {
  const edgeA = parseEdgeLeaseKey(keyA);
  const edgeB = parseEdgeLeaseKey(keyB);
  if (!edgeA && !edgeB) {
    return dirsOverlap(keyA, keyB);
  }
  if (!edgeA || !edgeB) {
    return false;
  }
  if (edgeA.nodeId !== edgeB.nodeId) {
    return false;
  }
  const a = edgeA.innerPath;
  const b = edgeB.innerPath;
  if (a === b) return true;
  if (a === "/" || b === "/") return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

export function buildWorkspaceScopeBlock(
  editableDirs: string[],
  readOnlyScope: boolean,
  scoutHint?: string,
  concurrentBotNames?: string[],
): string {
  const scoutLine = scoutHint?.trim() ? `\n${scoutHint.trim()}` : "";
  if (readOnlyScope) {
    return (
      `<workspace_scope mode="read_only">\n` +
      `【工作目录边界契约】本轮来自只读协同咨询（consult）。仅允许回答问题与只读查阅代码，严禁创建、修改或删除任何文件。${scoutLine}\n` +
      `</workspace_scope>`
    );
  }
  const extraLines: string[] = [];
  if (concurrentBotNames && concurrentBotNames.length > 0) {
    const names = concurrentBotNames.slice(0, 3).join("、");
    const suffix = concurrentBotNames.length > 3 ? ` 等 ${concurrentBotNames.length} 位队友` : "";
    extraLines.push(
      `【并发协作提示（无锁并行）】当前有队友（${names}${suffix}）正并发访问重叠目录，系统已取消目录写锁不再阻塞；只读探索/问答/QA 可直接并行，若需修改代码请务必在独立 Git Worktree 分支（isolation="worktree"）中操作以避免工作区冲突。`,
    );
  }
  if (scoutHint?.trim()) {
    extraLines.push(scoutHint.trim());
  }
  const hintLine = extraLines.length > 0 ? `\n${extraLines.join("\n")}` : "";
  if (editableDirs.length === 0) {
    if (!hintLine) return "";
    return `<workspace_scope mode="global">${hintLine}\n</workspace_scope>`;
  }
  const lines = editableDirs
    .map((d) => `- ${isWindowsStylePath(d) ? d.trim() : resolveWorkingDir(d)}`)
    .join("\n");
  return (
    `<workspace_scope mode="guided_dirs" count="${editableDirs.length}">\n` +
    `【当前引导工作目录】用户当前勾选了以下文件夹作为本轮开发与修正的聚焦范围（增减目录不会重置你的会话记忆）：\n` +
    `${lines}${hintLine}\n` +
    `</workspace_scope>`
  );
}

export function buildWorkspaceOnboardingBlock(params: {
  bot: BotRecord;
  workspace: WorkspaceRecord | null;
  reportsToName?: string;
  blackboardEntries: Array<{ key: string; title: string }>;
  scoutConfigured: boolean;
}): string {
  const { bot, workspace, reportsToName, blackboardEntries, scoutConfigured } = params;
  const workspaceName = workspace?.name || bot.workspaceId;
  const attrs = [
    `bot=${JSON.stringify(bot.name)}`,
    `tier=${JSON.stringify(bot.tier)}`,
    `role=${JSON.stringify(bot.roleTitle || bot.tier)}`,
    `workspace=${JSON.stringify(workspaceName)}`,
    `workspace_id=${JSON.stringify(bot.workspaceId)}`,
    `no_reply="true"`,
  ].join(" ");

  const identityParts = [
    `身份: ${bot.name}（tier=${bot.tier}${bot.roleTitle ? ` · ${bot.roleTitle}` : ""}）`,
    `所属项目: ${workspaceName}（${bot.workspaceId}${workspace?.rootDir ? ` · 根目录: ${workspace.rootDir}` : ""}）`,
    ...(reportsToName ? [`汇报上级: ${reportsToName}`] : []),
  ];

  const bbSlice = blackboardEntries.slice(0, 12);
  const bbSection =
    bbSlice.length > 0
      ? [
          `项目共享黑板已有文档（共 ${blackboardEntries.length} 篇${blackboardEntries.length > 12 ? "，展示前 12 篇" : ""}，可按需 blackboard_read）：`,
          ...bbSlice.map((e) => `  - ${e.key}: ${e.title}`),
        ].join("\n")
      : "项目共享黑板当前暂无文档。";

  const step3 = scoutConfigured
    ? "3. 需要了解陌生代码目录、调用链或影响面时，优先调用 hub-bot 的 scout_run 并发只读快筛，再精读关键文件。"
    : "3. 需要了解代码实现时，按项目目录边界按需查阅相关文件。";

  const worktreeStep =
    "4. 代码隔离规范：共享主仓默认无锁并行，用于只读探索、QA 测试、L1 统筹与群聊；凡涉及修改代码的研发任务，默认使用独立 Git Worktree 分支（create_team_task 传 isolation=\"worktree\"）隔离开发并推送分支提审合流。";

  const edgeGitStep =
    bot.executionHost?.kind === "edge"
      ? [
          "5. 如需将当前项目源码拉取到本机或把本机改动推回中心审查，请直接调用 sync_workspace_repo / push_workspace_branch MCP 工具（零凭证自动走中心安全 Git 通道）。",
        ]
      : [];

  return [
    `<workspace_onboarding ${attrs}>`,
    `【新人入职一次性指引（仅首轮注入，系统只读提示 no_reply="true"，无需向系统回信）】`,
    ...identityParts,
    bbSection,
    "建议摸底顺序：",
    "1. 先阅读随本轮附带的项目置顶公告（长期规范）、同步群动态及关键黑板契约（blackboard_read）。",
    "2. 查阅团队组织架构与当前任务板（get_org_chart / list_team_tasks）；1v1 派单/汇报走邮箱（send_message），全员公开里程碑或跨端 @点名对齐 发项目同步群（post_group_message），同一事项严禁双发。",
    step3,
    worktreeStep,
    ...edgeGitStep,
    "注意：若本轮只是普通寒暄、简单问答或明确单点指令，请直接回复，无需主动扫描代码库。",
    `</workspace_onboarding>`,
  ].join("\n");
}

export function buildWorkspaceAnnouncementsBlock(
  workspaceName: string,
  workspaceId: string,
  announcements: WorkspaceAnnouncementRecord[],
): string {
  if (announcements.length === 0) return "";
  const outerAttrs = [
    `workspace=${JSON.stringify(workspaceName)}`,
    `workspace_id=${JSON.stringify(workspaceId)}`,
    `count=${JSON.stringify(String(announcements.length))}`,
    `no_reply="true"`,
  ].join(" ");

  const itemBlocks = announcements.map((a) => {
    const isDept = a.scope === "dept";
    const deptLabel = a.ownerLeaderName?.trim() || a.ownerLeaderBotId?.trim();
    const attrs = [
      `key=${JSON.stringify(a.key)}`,
      `version=${JSON.stringify(String(a.version))}`,
      `pinned=${JSON.stringify(String(a.pinnedForNewBots))}`,
      `author=${JSON.stringify(a.createdByName)}`,
      `updated_at=${JSON.stringify(a.updatedAt)}`,
      ...(isDept ? [`scope="dept"`] : []),
      ...(isDept && deptLabel ? [`department=${JSON.stringify(deptLabel)}`] : []),
      ...(a.blackboardRefs && a.blackboardRefs.length > 0
        ? [`blackboard_refs=${JSON.stringify(a.blackboardRefs.join(","))}`]
        : []),
    ].join(" ");
    const refsLine =
      a.blackboardRefs && a.blackboardRefs.length > 0
        ? `\n关联黑板指针（按需 blackboard_read）: ${a.blackboardRefs.join(", ")}`
        : "";
    return `  <announcement ${attrs}>\n【${a.title}】\n${a.body}${refsLine}\n  </announcement>`;
  });

  return [
    `<workspace_announcements ${outerAttrs}>`,
    `【项目全局公告（系统只读投递 no_reply="true"，请知悉并遵循，无需向系统回信）】`,
    ...itemBlocks,
    `</workspace_announcements>`,
  ].join("\n");
}

export const FILE_WRITE_TOOL_NAMES = new Set([
  "edit_file",
  "write_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "apply_patch",
  "str_replace",
  "edit",
  "write",
  "notebookedit",
  "create_file",
  "delete_file",
  "rename_file",
  "patch_file",
]);

export function isFileWriteToolName(rawName: string): boolean {
  const trimmed = (rawName ?? "").trim();
  if (!trimmed) return false;
  const afterSlashOrColon = trimmed.split(/[:/]/).pop() ?? trimmed;
  const base = afterSlashOrColon.includes("__")
    ? (afterSlashOrColon.split("__").pop() ?? afterSlashOrColon)
    : afterSlashOrColon;
  return FILE_WRITE_TOOL_NAMES.has(base.toLowerCase());
}

export function buildDirectChatOrgPolicyBlock(params: {
  bot: BotRecord;
  target: EscalationTargetView;
  policy: DirectChatPolicy;
}): string {
  const { bot, target, policy } = params;
  const chainText = target.chain.map((n) => `${n.name}(${n.tier})`).join(" -> ");
  const attrs = [
    `bot=${JSON.stringify(bot.name)}`,
    `tier=${JSON.stringify(bot.tier)}`,
    `superior=${JSON.stringify(target.superiorBotName)}`,
    `superior_id=${JSON.stringify(target.superiorBotId)}`,
    `superior_tier=${JSON.stringify(target.superiorTier)}`,
    `policy=${JSON.stringify(policy)}`,
    `chain=${JSON.stringify(chainText)}`,
  ].join(" ");

  const policyRule =
    policy === "direct_execute"
      ? `【特批直做 · direct_execute】老板已授权本轮直接修改代码并验证；完成后请自觉调用 send_message(to=${JSON.stringify(target.superiorBotName)}, kind="report", deliveryMode="passive") 静默同步改动文件与结论（不唤醒打扰），保证项目上下文连续。`
      : [
          `【直聊协作规范 · report_first】当前为老板（L0）直接对话，请自主判断阶段并用标准 send_message 保持项目同步：`,
          `1. 讨论、调研、查代码与排查问题：直接回复老板，无需打扰上级；`,
          `2. 老板拍板定方案、明确推进立项或涉及改代码/跨模块协作：默认不要私自改文件，自觉调用 send_message(to=${JSON.stringify(target.superiorBotName)}, kind="proposal", deliveryMode="wakeup") 将拍板结论、关键代码路径与建议方案同步给上级统筹，再简洁告知老板已上报；`,
          `3. 若老板本轮明确口头要求「不用报上级直接改」：改完后自觉补发 send_message(to=${JSON.stringify(target.superiorBotName)}, kind="report", deliveryMode="passive") 静默报备变更摘要。`,
        ].join("\n");

  return [
    `<team_context ${attrs}>`,
    `你的汇报链：${bot.name}(${bot.tier}) -> ${chainText}`,
    policyRule,
    `</team_context>`,
  ].join("\n");
}

export function buildPassiveMailboxUpdatesBlock(messages: BotMailboxMessage[]): string {
  if (messages.length === 0) return "";
  const items = messages
    .map((m) => {
      const attrs = [
        `id=${JSON.stringify(m.id)}`,
        `from=${JSON.stringify(m.fromBotName)}`,
        `from_id=${JSON.stringify(m.fromBotId)}`,
        `tier=${JSON.stringify(m.fromTier)}`,
        `kind=${JSON.stringify(m.kind)}`,
        ...(m.subject ? [`summary=${JSON.stringify(m.subject)}`] : []),
        ...(m.taskId ? [`task_id=${JSON.stringify(m.taskId)}`] : []),
      ].join(" ");
      return `  <teammate_message ${attrs}>\n${m.body}\n  </teammate_message>`;
    })
    .join("\n");
  return [
    `<passive_mailbox_updates count=${JSON.stringify(String(messages.length))}>`,
    `以下为近期静默入箱（passive）的队友进度/通知，已随本轮顺风搭车送达并自动标为已读：`,
    items,
    `</passive_mailbox_updates>`,
  ].join("\n");
}

/**
 * Clarifies the boundary between 1v1 mailbox (`send_message`), project sync group
 * (`post_group_message`), and pinned static announcements (`publish_announcement`)
 * so agents in multi-bot workspaces choose one primary channel and never double-post.
 * Returns undefined for single-bot solo workspaces to avoid unnecessary prompt noise.
 */
export function buildCollabChannelInstructions(
  tier: BotRoleTier,
  workspaceBotCount: number,
): string | undefined {
  if (workspaceBotCount < 2) return undefined;
  if (tier === "leader") {
    return (
      "【协作渠道分工（严禁双发）】" +
      "1v1 派单/review/定向沟通与 wait_mailbox 用点对点邮箱（send_message）；" +
      "全项目公开进展、拍板、上线同步、每日汇总与公开 @点名 用项目同步群（post_group_message，默认闭麦零消耗）；" +
      "长期置顶规章与新人必读才用公告（publish_announcement，按 key 覆写，不写流水账）。" +
      "同一事项只选一个主渠道，严禁群聊与私信重复双发。"
    );
  }
  return (
    "【协作渠道分工（严禁双发）】" +
    "1v1 任务交付、提交 review、向直属上级提案或静默报备（passive）用点对点邮箱（send_message）；" +
    "全项目公开进展、拍板或跨端公开 @点名对齐 用项目同步群（post_group_message，默认闭麦零消耗）。" +
    "同一事项只选一个主渠道，严禁群聊与私信重复双发。"
  );
}
