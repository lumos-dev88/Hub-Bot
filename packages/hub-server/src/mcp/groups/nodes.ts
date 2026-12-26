/**
 * Hub-Bot — Read-Only Edge Node Code Review MCP Tool Group (`hub-nodes`)
 *
 * Conditionally enabled ONLY when at least one paired edge node exists
 * (`manager.edgeNodes.listNodes().length > 0`) to guarantee zero prompt bloat
 * on single-host setups and zero regression on existing tool-group contracts.
 */

import fs from "node:fs";
import path from "node:path";
import { isLocked } from "../../core/config.js";
import { AppError } from "../../core/http.js";
import { redactSensitiveText } from "../../core/logger.js";
import { defineZodMcpTool, requiredTrimmedString, z } from "../../core/schema.js";
import { normalizeEdgePushBranch } from "../../git/store.js";
import {
  MCP_LOCKED_ERROR_TEXT,
  type BotMcpToolDefinition,
  type BotToolContext,
  type BotToolGroup,
} from "../types.js";

const NODE_REVIEW_RPC_TIMEOUT_MS = 15_000;
const NODE_GIT_RPC_TIMEOUT_MS = 60_000;
const MAX_MCP_RESULT_CHARS = 32_000;

const NODE_INSPECT_CHANGES_ZOD = defineZodMcpTool({
  name: "node_inspect_changes",
  description:
    "【只读代码审查】查看远端边缘节点指定 Bot 工作目录的变更文件清单（支持 Git 与无 .git 目录快照双模）；传入 path 时按需懒拉该单文件 diff/预览（不传 path 仅返文件清单）。",
  schema: z.object({
    nodeKey: requiredTrimmedString("nodeKey").describe("边缘节点 pairingId 或自报 nodeId"),
    botId: requiredTrimmedString("botId").describe("边缘节点上的目标 Bot ID"),
    path: z.string().optional().describe("可选：传入相对路径以按需获取该单文件 diff"),
    refreshBaseline: z.boolean().optional().describe("可选：非 Git 目录下重置快照基准时间"),
  }),
});

const NODE_READ_FILE_ZOD = defineZodMcpTool({
  name: "node_read_file",
  description:
    "【只读代码审查】安全按行切片读取远端边缘节点指定 Bot 工作目录内的文本文件（硬上限 128 KB，自动拒绝敏感文件与越界路径）。",
  schema: z.object({
    nodeKey: requiredTrimmedString("nodeKey").describe("边缘节点 pairingId 或自报 nodeId"),
    botId: requiredTrimmedString("botId").describe("边缘节点上的目标 Bot ID"),
    path: requiredTrimmedString("path").describe("工作目录内相对文件路径"),
    startLine: z.number().int().min(1).optional().describe("可选：起始行号（1-indexed 闭区间）"),
    endLine: z.number().int().min(1).optional().describe("可选：结束行号（1-indexed 闭区间）"),
  }),
});

const NODE_GREP_FILES_ZOD = defineZodMcpTool({
  name: "node_grep_files",
  description:
    "【只读代码审查】在远端边缘节点指定 Bot 工作目录内按字面子串检索代码行（大小写不敏感，限时 5s，上限 200 条）。",
  schema: z.object({
    nodeKey: requiredTrimmedString("nodeKey").describe("边缘节点 pairingId 或自报 nodeId"),
    botId: requiredTrimmedString("botId").describe("边缘节点上的目标 Bot ID"),
    query: requiredTrimmedString("query").describe("搜索关键词（字面子串）"),
    path: z.string().optional().describe("可选：限定子目录相对路径"),
    maxResults: z.number().int().min(1).max(200).optional().describe("可选：最大返回条数（1..200）"),
  }),
});

const SYNC_WORKSPACE_REPO_ZOD = defineZodMcpTool({
  name: "sync_workspace_repo",
  description:
    "【边缘员工专属】自动将当前项目主仓最新已提交代码刷新到中心内部安全裸仓，并免凭证同步拉取到本机边缘工作区（默认远端名 hub-internal 不覆写原有 origin；干净工作区自动 fast-forward，可选自动切出 bot/* 任务分支，脏工作区绝不强覆本地改动）。",
  schema: z.object({
    branch: z.string().optional().describe("可选：目标基准分支名（缺省自动对齐项目默认分支或主仓当前分支）"),
    remoteName: z.string().optional().describe("可选：远端名称（默认 hub-internal，不覆写用户原 origin）"),
    repoName: z.string().optional().describe("可选：显式指定中心内部裸仓名称"),
    checkoutBranch: z
      .string()
      .optional()
      .describe("可选：同步后自动切出或切换至指定 bot/* 任务分支（未带 bot/ 前缀将自动补齐）"),
    ffOnly: z
      .boolean()
      .optional()
      .describe("可选：当前分支与目标基准一致且工作区干净时自动 fast-forward（默认 true）"),
  }),
});

const PUSH_WORKSPACE_BRANCH_ZOD = defineZodMcpTool({
  name: "push_workspace_branch",
  description:
    "【边缘员工 / 本机隔离 worktree 员工】将当前隔离工作区改动自动提交（自动跳过敏感文件）并免凭证推送至中心内部安全裸仓的 bot/* 分支，便于中心 L1 直接 diff 审查与串行合流。",
  schema: z.object({
    taskId: z
      .string()
      .optional()
      .describe("可选（本机隔离 worktree 员工使用）：指定推送的蜂群任务单 ID；仅有一条活跃隔离任务时可省略"),
    branch: z.string().optional().describe("可选（边缘员工使用）：推送分支名（未带 bot/ 前缀将自动补齐为 bot/<branch>，缺省 bot/<remoteBotId>）"),
    commitMessage: z.string().optional().describe("可选：本次自动提交的说明文字"),
    remoteName: z.string().optional().describe("可选（边缘员工使用）：远端名称（默认 hub-internal，不覆写用户原 origin）"),
    repoName: z.string().optional().describe("可选（边缘员工使用）：显式指定中心内部裸仓名称"),
  }),
});

const GIT_REVIEW_BRANCH_ZOD = defineZodMcpTool({
  name: "git_review_branch",
  description:
    "【仅本机 L1 领导人 · 只读】查看中心内部裸仓中指定 bot/* 分支相对基准分支（默认 main）的领先/落后提交数、最近提交记录（最多 20 条）、变更文件清单与差异；传入 path 可按需查看单文件 diff。",
  schema: z.object({
    repoName: z.string().optional().describe("可选：显式指定中心内部裸仓名称（缺省自动定位当前项目仓库）"),
    sourceBranch: requiredTrimmedString("sourceBranch").describe("待审阅的分支名（通常为 bot/*）"),
    baseBranch: z.string().optional().describe("可选：对比基准分支名（缺省为裸仓默认分支，通常为 main）"),
    path: z.string().optional().describe("可选：仅拉取该相对路径单文件的 diff"),
  }),
});

const GIT_MERGE_BRANCH_ZOD = defineZodMcpTool({
  name: "git_merge_branch",
  description:
    "【仅本机 L1 领导人】在中心内部裸仓中串行将 bot/* 分支合入目标主分支（支持 merge / squash / ff-only 及 expectedHeadSha 防漂移围栏）；合流前自动对齐本地主仓基线，合流后默认删除源分支、自动清理干净空闲的隔离 worktree 并在本地主仓干净时安全 fast-forward 回写，发生冲突或头指针变化时绝不污染裸仓并返回结构化错误详情。",
  schema: z.object({
    repoName: z.string().optional().describe("可选：显式指定中心内部裸仓名称（缺省自动定位当前项目仓库）"),
    sourceBranch: requiredTrimmedString("sourceBranch").describe("待合入的 bot/* 分支名"),
    targetBranch: z.string().optional().describe("可选：目标主分支名（缺省为裸仓默认分支，通常为 main）"),
    expectedHeadSha: z
      .string()
      .optional()
      .describe("可选：审阅时锁定的源分支 headCommit（7..40 位十六进制 SHA），若合流时远端头指针已漂移则返回 409 HEAD_MISMATCH 拒绝误合"),
    strategy: z
      .enum(["merge", "squash", "ff-only"])
      .optional()
      .describe("可选：合流策略（merge | squash | ff-only，默认 merge）"),
    commitMessage: z.string().optional().describe("可选：合流提交说明文字"),
    deleteSourceBranch: z
      .boolean()
      .optional()
      .describe("可选：合流成功后是否自动删除源 bot/* 分支（默认 true）"),
    syncToLocalWorkspace: z
      .boolean()
      .optional()
      .describe("可选：是否先对齐本地主仓基线并在合流后于干净工作区安全快进回写（默认 true）"),
  }),
});

export const NODE_INSPECT_CHANGES_TOOL: BotMcpToolDefinition = NODE_INSPECT_CHANGES_ZOD.definition;
export const NODE_READ_FILE_TOOL: BotMcpToolDefinition = NODE_READ_FILE_ZOD.definition;
export const NODE_GREP_FILES_TOOL: BotMcpToolDefinition = NODE_GREP_FILES_ZOD.definition;
export const SYNC_WORKSPACE_REPO_TOOL: BotMcpToolDefinition = SYNC_WORKSPACE_REPO_ZOD.definition;
export const PUSH_WORKSPACE_BRANCH_TOOL: BotMcpToolDefinition = PUSH_WORKSPACE_BRANCH_ZOD.definition;
export const GIT_REVIEW_BRANCH_TOOL: BotMcpToolDefinition = GIT_REVIEW_BRANCH_ZOD.definition;
export const GIT_MERGE_BRANCH_TOOL: BotMcpToolDefinition = GIT_MERGE_BRANCH_ZOD.definition;

function formatSafeJsonResult(data: unknown): string {
  const json = JSON.stringify(data, null, 2);
  return redactSensitiveText(json, MAX_MCP_RESULT_CHARS);
}

function formatRpcError(err: unknown): { isError: true; content: Array<{ type: string; text: string }> } {
  const code = err instanceof AppError ? err.code : "ADAPTER_ERROR";
  const msg = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text", text: `远程审查失败: [${code}] ${redactSensitiveText(msg, 400)}` }],
  };
}

function hasInternalGitRepoInWorkspace(ctx: BotToolContext, workspaceId: string | undefined): boolean {
  if (!workspaceId) return false;
  const wsDir = path.join(ctx.manager.gitRepos.gitRoot, workspaceId);
  try {
    if (!fs.existsSync(wsDir)) return false;
    const entries = fs.readdirSync(wsDir, { withFileTypes: true });
    return entries.some((entry) => entry.isDirectory() && entry.name.endsWith(".git"));
  } catch {
    return false;
  }
}

function hasWorktreeTasksInWorkspace(ctx: BotToolContext, workspaceId: string | undefined): boolean {
  if (!workspaceId) return false;
  return ctx.manager.store
    .listSwarmTasks({ workspaceId })
    .some((task) => Boolean(task.worktree));
}

function hasActiveWorktreeTaskForBot(
  ctx: BotToolContext,
  workspaceId: string | undefined,
  botId: string,
): boolean {
  if (!workspaceId) return false;
  return ctx.manager.store
    .listSwarmTasks({ workspaceId, assigneeBotId: botId })
    .some((task) => task.worktree?.status === "active");
}

export const HUB_NODES_REVIEW_GROUP: BotToolGroup = {
  id: "hub-nodes",
  label: "边缘节点代码审查与 Git 同步",
  isEnabled: (ctx) => {
    if (ctx.manager.edgeNodes.listNodes().length > 0) return true;
    const self = ctx.manager.store.getBot(ctx.botId);
    return (
      hasWorktreeTasksInWorkspace(ctx, self?.workspaceId) ||
      hasInternalGitRepoInWorkspace(ctx, self?.workspaceId)
    );
  },
  listTools: (ctx) => {
    const hasEdgeNodes = ctx.manager.edgeNodes.listNodes().length > 0;
    const tools: BotMcpToolDefinition[] = hasEdgeNodes
      ? [NODE_INSPECT_CHANGES_TOOL, NODE_READ_FILE_TOOL, NODE_GREP_FILES_TOOL]
      : [];
    const self = ctx.manager.store.getBot(ctx.botId);
    if (self?.executionHost?.kind === "edge") {
      tools.push(SYNC_WORKSPACE_REPO_TOOL, PUSH_WORKSPACE_BRANCH_TOOL);
    } else if (self) {
      if (hasActiveWorktreeTaskForBot(ctx, self.workspaceId, self.id)) {
        tools.push(PUSH_WORKSPACE_BRANCH_TOOL);
      }
      if (
        self.tier === "leader" &&
        (hasEdgeNodes ||
          hasWorktreeTasksInWorkspace(ctx, self.workspaceId) ||
          hasInternalGitRepoInWorkspace(ctx, self.workspaceId))
      ) {
        tools.push(GIT_REVIEW_BRANCH_TOOL, GIT_MERGE_BRANCH_TOOL);
      }
    }
    return tools;
  },
  async callTool(ctx, name, args) {
    const lockedCheck = ctx.isHubLocked ?? isLocked;

    if (name === "git_review_branch") {
      const parsed = GIT_REVIEW_BRANCH_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;

      const self = ctx.manager.store.getBot(ctx.botId);
      if (!self || self.tier !== "leader" || self.executionHost?.kind === "edge") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "分支审查失败: [403 FORBIDDEN] 仅本机 L1 领导人（leader）可调用 git_review_branch",
            },
          ],
        };
      }

      try {
        const source = await ctx.manager.resolveWorkspaceGitSource(self.workspaceId, {
          repoName: parsed.data.repoName,
          branch: parsed.data.baseBranch,
        });
        if (source.mode === "external") {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "分支审查失败: [400 VALIDATION_ERROR] 当前项目配置为外部 Git 远端，无法通过中心内部裸仓审查分支",
              },
            ],
          };
        }

        // Best-effort lightweight refresh of base branch when Hub is unlocked; strictly read-only while locked.
        if (!lockedCheck() && source.localDir) {
          try {
            await ctx.manager.syncWorkspaceInternalRepo(self.workspaceId, {
              repoName: source.repoName,
              branch: parsed.data.baseBranch,
              preserveAheadBare: true,
            });
          } catch {
            // Fall through to read existing bare repo
          }
        }

        const repoInfo = await ctx.manager.gitRepos.getRepo(source.workspaceId, source.repoName);
        if (!repoInfo) {
          throw AppError.notFound(
            "REPO_NOT_FOUND",
            `内部 Git 仓库不存在: ${source.workspaceId}/${source.repoName}`,
          );
        }
        const baseBranch = parsed.data.baseBranch?.trim() || repoInfo.defaultBranch;
        const diff = await ctx.manager.gitRepos.diffRefs(
          source.workspaceId,
          source.repoName,
          baseBranch,
          parsed.data.sourceBranch,
          { path: parsed.data.path },
        );
        return { content: [{ type: "text", text: formatSafeJsonResult(diff) }] };
      } catch (err) {
        return formatRpcError(err);
      }
    }

    if (name === "git_merge_branch") {
      if (lockedCheck()) {
        return { isError: true, content: [{ type: "text", text: MCP_LOCKED_ERROR_TEXT }] };
      }
      const parsed = GIT_MERGE_BRANCH_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;

      const self = ctx.manager.store.getBot(ctx.botId);
      if (!self || self.tier !== "leader" || self.executionHost?.kind === "edge") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "合流分支失败: [403 FORBIDDEN] 仅本机 L1 领导人（leader）可调用 git_merge_branch",
            },
          ],
        };
      }

      try {
        const source = await ctx.manager.resolveWorkspaceGitSource(self.workspaceId, {
          repoName: parsed.data.repoName,
          branch: parsed.data.targetBranch,
        });
        if (source.mode === "external") {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "合流分支失败: [400 VALIDATION_ERROR] 当前项目配置为外部 Git 远端，无法通过中心内部裸仓执行合流",
              },
            ],
          };
        }

        let syncBackToLocalDir: string | undefined;
        if (parsed.data.syncToLocalWorkspace !== false && source.localDir) {
          await ctx.manager.syncWorkspaceInternalRepo(self.workspaceId, {
            repoName: source.repoName,
            branch: parsed.data.targetBranch,
            preserveAheadBare: true,
          });
          syncBackToLocalDir = source.localDir;
        }

        const result = await ctx.manager.gitRepos.mergeBranchIntoMain({
          workspaceId: source.workspaceId,
          name: source.repoName,
          sourceBranch: parsed.data.sourceBranch,
          targetBranch: parsed.data.targetBranch,
          expectedHeadSha: parsed.data.expectedHeadSha,
          strategy: parsed.data.strategy,
          commitMessage: parsed.data.commitMessage,
          deleteSourceBranch: parsed.data.deleteSourceBranch,
          syncBackToLocalDir,
        });

        const reconciliation = await ctx.manager.reconcileWorktreesAfterMerge({
          workspaceId: source.workspaceId,
          repoName: result.name,
          sourceBranch: result.sourceBranch,
          sourceCommit: result.sourceCommit,
          mergedCommit: result.mergedCommit,
        });

        return {
          content: [
            {
              type: "text",
              text: formatSafeJsonResult({
                ...result,
                ...(reconciliation.cleanedWorktreeTaskIds.length > 0
                  ? { cleanedWorktreeTaskIds: reconciliation.cleanedWorktreeTaskIds }
                  : {}),
                ...(reconciliation.worktreeCleanupWarnings.length > 0
                  ? { worktreeCleanupWarnings: reconciliation.worktreeCleanupWarnings }
                  : {}),
              }),
            },
          ],
        };
      } catch (err) {
        if (
          err instanceof AppError &&
          (err.code === "MERGE_CONFLICT" || err.code === "HEAD_MISMATCH")
        ) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: formatSafeJsonResult({
                  error: {
                    code: err.code,
                    message: err.message,
                    details: err.details,
                  },
                }),
              },
            ],
          };
        }
        return formatRpcError(err);
      }
    }

    if (name === "sync_workspace_repo") {
      if (lockedCheck()) {
        return { isError: true, content: [{ type: "text", text: MCP_LOCKED_ERROR_TEXT }] };
      }
      const parsed = SYNC_WORKSPACE_REPO_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;

      const self = ctx.manager.store.getBot(ctx.botId);
      if (!self || self.executionHost?.kind !== "edge") {
        return {
          isError: true,
          content: [{ type: "text", text: "同步项目源码失败: [403 FORBIDDEN] 仅边缘设备员工可调用 sync_workspace_repo" }],
        };
      }

      const { nodeId, remoteBotId } = self.executionHost;
      const nodeView = ctx.manager.edgeNodes.getNodeView(nodeId);
      if (!nodeView || !nodeView.online) {
        return {
          isError: true,
          content: [{ type: "text", text: `同步项目源码失败: [503 NODE_OFFLINE] 边缘节点当前不在线` }],
        };
      }

      try {
        const normalizedCheckoutBranch = parsed.data.checkoutBranch?.trim()
          ? normalizeEdgePushBranch(parsed.data.checkoutBranch, remoteBotId)
          : undefined;
        const ffOnly = parsed.data.ffOnly ?? true;

        const syncRes = await ctx.manager.syncWorkspaceInternalRepo(self.workspaceId, {
          repoName: parsed.data.repoName,
          branch: parsed.data.branch,
          preserveAheadBare: true,
        });
        const remoteName = parsed.data.remoteName?.trim() || "hub-internal";
        const edgeRes = await ctx.manager.edgeNodes.callRpc<{
          engine?: string;
          remoteName?: string;
          branch?: string;
          headCommit?: string;
          synced?: boolean;
          fastForwarded?: boolean;
          dirtySkippedFf?: boolean;
          behindCount?: number;
          aheadCount?: number;
          suggestedBranch?: string;
          dirtyHint?: string;
        }>(
          nodeId,
          "git_sync",
          {
            botId: remoteBotId,
            repoUrl: syncRes.repoUrl,
            remoteName,
            branch: syncRes.branch,
            ffOnly,
            ...(normalizedCheckoutBranch ? { checkoutBranch: normalizedCheckoutBranch } : {}),
          },
          NODE_GIT_RPC_TIMEOUT_MS,
        );

        const effectiveBranch = edgeRes?.branch || normalizedCheckoutBranch || syncRes.branch;
        const centerHeadCommit = syncRes.headCommit;
        const edgeHeadCommit = edgeRes?.headCommit;
        const edgeUpToDate = Boolean(
          centerHeadCommit && edgeHeadCommit && centerHeadCommit === edgeHeadCommit,
        );
        const fastForwarded = edgeRes?.fastForwarded === true;
        const dirtySkippedFf = edgeRes?.dirtySkippedFf === true;
        const behindCount = typeof edgeRes?.behindCount === "number" ? edgeRes.behindCount : 0;
        const aheadCount = typeof edgeRes?.aheadCount === "number" ? edgeRes.aheadCount : 0;

        let suggestedCheckoutBranch: string | undefined;
        let suggestion: string | undefined;
        if (dirtySkippedFf) {
          const safeSlug =
            remoteBotId
              .trim()
              .replace(/[^a-zA-Z0-9._-]+/g, "-")
              .replace(/^-+|-+$/g, "") || "edge";
          const rawCandidate =
            typeof edgeRes?.suggestedBranch === "string" && edgeRes.suggestedBranch.trim()
              ? edgeRes.suggestedBranch.trim()
              : `bot/${safeSlug}-wip`;
          try {
            suggestedCheckoutBranch = normalizeEdgePushBranch(rawCandidate, remoteBotId);
          } catch {
            suggestedCheckoutBranch = `bot/${safeSlug}-wip`;
          }
          suggestion =
            typeof edgeRes?.dirtyHint === "string" && edgeRes.dirtyHint.trim()
              ? edgeRes.dirtyHint.trim()
              : `工作区存在未提交改动，已自动保护本地文件并跳过 fast-forward。建议调用 sync_workspace_repo({ checkoutBranch: "${suggestedCheckoutBranch}" }) 切出隔离 bot/* 分支继续开发，或先提交/暂存后再同步 ${remoteName}/${syncRes.branch}。`;
        }

        const nextStepHint = dirtySkippedFf
          ? suggestion!
          : fastForwarded || edgeUpToDate
            ? "边缘工作区已与中心最新提交对齐，可直接开展开发工作。"
            : `已安全拉取远端最新提交至 ${remoteName}/${effectiveBranch}（未强覆本机改动）；如需快进合并请按需执行 git merge --ff-only ${remoteName}/${effectiveBranch}。`;

        return {
          content: [
            {
              type: "text",
              text: formatSafeJsonResult({
                repoUrl: syncRes.repoUrl,
                branch: effectiveBranch,
                ...(centerHeadCommit ? { centerHeadCommit } : {}),
                ...(edgeHeadCommit ? { edgeHeadCommit } : {}),
                edgeUpToDate,
                fastForwarded,
                dirtySkippedFf,
                behindCount,
                aheadCount,
                ...(suggestedCheckoutBranch ? { suggestedCheckoutBranch } : {}),
                ...(suggestion ? { suggestion } : {}),
                ...(edgeRes?.engine ? { engine: edgeRes.engine } : {}),
                synced: edgeRes?.synced !== false,
                nextStepHint,
              }),
            },
          ],
        };
      } catch (err) {
        return formatRpcError(err);
      }
    }

    if (name === "push_workspace_branch") {
      if (lockedCheck()) {
        return { isError: true, content: [{ type: "text", text: MCP_LOCKED_ERROR_TEXT }] };
      }
      const parsed = PUSH_WORKSPACE_BRANCH_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;

      const self = ctx.manager.store.getBot(ctx.botId);
      if (!self) {
        return {
          isError: true,
          content: [{ type: "text", text: "推送分支失败: [403 FORBIDDEN] 当前员工不存在" }],
        };
      }

      // Local bot with active isolated worktree task
      if (self.executionHost?.kind !== "edge") {
        try {
          const pushRes = await ctx.manager.pushLocalWorktreeBranchForBot(ctx.botId, {
            taskId: parsed.data.taskId,
            commitMessage: parsed.data.commitMessage,
          });
          return {
            content: [{ type: "text", text: formatSafeJsonResult(pushRes) }],
          };
        } catch (err) {
          if (err instanceof AppError) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `推送分支失败: [${err.status} ${err.code}] ${redactSensitiveText(err.message, 400)}`,
                },
              ],
            };
          }
          return formatRpcError(err);
        }
      }

      const { nodeId, remoteBotId } = self.executionHost;
      const nodeView = ctx.manager.edgeNodes.getNodeView(nodeId);
      if (!nodeView || !nodeView.online) {
        return {
          isError: true,
          content: [{ type: "text", text: `推送分支失败: [503 NODE_OFFLINE] 边缘节点当前不在线` }],
        };
      }

      try {
        const normalizedBranch = normalizeEdgePushBranch(parsed.data.branch, remoteBotId);
        const source = await ctx.manager.resolveWorkspaceGitSource(self.workspaceId, {
          repoName: parsed.data.repoName,
        });
        let repoUrl: string;
        if (source.mode === "external") {
          repoUrl = source.repoUrl;
        } else {
          const existingBare = await ctx.manager.gitRepos.getRepo(
            source.workspaceId,
            source.repoName,
          );
          if (existingBare) {
            repoUrl = existingBare.clonePath;
          } else {
            const synced = await ctx.manager.syncWorkspaceInternalRepo(self.workspaceId, {
              repoName: parsed.data.repoName,
            });
            repoUrl = synced.repoUrl;
          }
        }

        const remoteName = parsed.data.remoteName?.trim() || "hub-internal";
        const commitMessage = parsed.data.commitMessage?.trim() || undefined;
        const pushRes = await ctx.manager.edgeNodes.callRpc<{
          branch?: string;
          commitHash?: string;
          filesCommitted?: number;
          skippedFiles?: string[];
          pushed?: boolean;
        }>(
          nodeId,
          "git_push_branch",
          {
            botId: remoteBotId,
            repoUrl,
            remoteName,
            branch: normalizedBranch,
            ...(commitMessage ? { commitMessage } : {}),
          },
          NODE_GIT_RPC_TIMEOUT_MS,
        );

        return {
          content: [
            {
              type: "text",
              text: formatSafeJsonResult({
                repoUrl,
                branch: pushRes?.branch || normalizedBranch,
                ...(pushRes?.commitHash ? { commitHash: pushRes.commitHash } : {}),
                filesCommitted: pushRes?.filesCommitted ?? 0,
                skippedFiles: pushRes?.skippedFiles ?? [],
                pushed: pushRes?.pushed !== false,
              }),
            },
          ],
        };
      } catch (err) {
        return formatRpcError(err);
      }
    }

    if (name === "node_inspect_changes") {
      const parsed = NODE_INSPECT_CHANGES_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const data = await ctx.manager.edgeNodes.callRpc(
          parsed.data.nodeKey,
          "inspect_changes",
          {
            botId: parsed.data.botId,
            ...(parsed.data.path?.trim() ? { path: parsed.data.path.trim() } : {}),
            ...(parsed.data.refreshBaseline === true ? { refreshBaseline: true } : {}),
          },
          NODE_REVIEW_RPC_TIMEOUT_MS,
        );
        return { content: [{ type: "text", text: formatSafeJsonResult(data) }] };
      } catch (err) {
        return formatRpcError(err);
      }
    }

    if (name === "node_read_file") {
      const parsed = NODE_READ_FILE_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const data = await ctx.manager.edgeNodes.callRpc(
          parsed.data.nodeKey,
          "read_file",
          {
            botId: parsed.data.botId,
            path: parsed.data.path,
            ...(parsed.data.startLine !== undefined ? { startLine: parsed.data.startLine } : {}),
            ...(parsed.data.endLine !== undefined ? { endLine: parsed.data.endLine } : {}),
          },
          NODE_REVIEW_RPC_TIMEOUT_MS,
        );
        return { content: [{ type: "text", text: formatSafeJsonResult(data) }] };
      } catch (err) {
        return formatRpcError(err);
      }
    }

    if (name === "node_grep_files") {
      const parsed = NODE_GREP_FILES_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const data = await ctx.manager.edgeNodes.callRpc(
          parsed.data.nodeKey,
          "grep_files",
          {
            botId: parsed.data.botId,
            query: parsed.data.query,
            ...(parsed.data.path?.trim() ? { path: parsed.data.path.trim() } : {}),
            ...(parsed.data.maxResults !== undefined ? { maxResults: parsed.data.maxResults } : {}),
          },
          NODE_REVIEW_RPC_TIMEOUT_MS,
        );
        return { content: [{ type: "text", text: formatSafeJsonResult(data) }] };
      } catch (err) {
        return formatRpcError(err);
      }
    }

    return null;
  },
};
