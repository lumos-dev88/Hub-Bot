/**
 * Hub-Bot — Read-Only Edge Node Code Review MCP Tool Group (`hub-nodes`)
 *
 * Conditionally enabled ONLY when at least one paired edge node exists
 * (`manager.edgeNodes.listNodes().length > 0`) to guarantee zero prompt bloat
 * on single-host setups and zero regression on existing tool-group contracts.
 */

import { isLocked } from "../../core/config.js";
import { AppError } from "../../core/http.js";
import { redactSensitiveText } from "../../core/logger.js";
import { defineZodMcpTool, requiredTrimmedString, z } from "../../core/schema.js";
import { normalizeEdgePushBranch } from "../../git/store.js";
import { MCP_LOCKED_ERROR_TEXT, type BotMcpToolDefinition, type BotToolGroup } from "../types.js";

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
    "【边缘员工专属】自动将当前项目主仓最新已提交代码刷新到中心内部安全裸仓，并免凭证同步拉取到本机边缘工作区（默认远端名 hub-internal 不覆写原有 origin；空目录自动初始化检出，已有分支仅安全 fetch 不强覆本地改动）。",
  schema: z.object({
    branch: z.string().optional().describe("可选：目标分支名（缺省自动对齐项目默认分支或主仓当前分支）"),
    remoteName: z.string().optional().describe("可选：远端名称（默认 hub-internal，不覆写用户原 origin）"),
    repoName: z.string().optional().describe("可选：显式指定中心内部裸仓名称"),
  }),
});

const PUSH_WORKSPACE_BRANCH_ZOD = defineZodMcpTool({
  name: "push_workspace_branch",
  description:
    "【边缘员工专属】将本机边缘工作区改动自动提交并免凭证推送至中心内部安全裸仓的 bot/* 分支（默认远端名 hub-internal，自动补齐 bot/ 前缀，缺省 bot/<remoteBotId>），便于中心团队直接 diff 审查。",
  schema: z.object({
    branch: z.string().optional().describe("可选：推送分支名（未带 bot/ 前缀将自动补齐为 bot/<branch>，缺省 bot/<remoteBotId>）"),
    commitMessage: z.string().optional().describe("可选：本次自动提交的说明文字"),
    remoteName: z.string().optional().describe("可选：远端名称（默认 hub-internal，不覆写用户原 origin）"),
    repoName: z.string().optional().describe("可选：显式指定中心内部裸仓名称"),
  }),
});

export const NODE_INSPECT_CHANGES_TOOL: BotMcpToolDefinition = NODE_INSPECT_CHANGES_ZOD.definition;
export const NODE_READ_FILE_TOOL: BotMcpToolDefinition = NODE_READ_FILE_ZOD.definition;
export const NODE_GREP_FILES_TOOL: BotMcpToolDefinition = NODE_GREP_FILES_ZOD.definition;
export const SYNC_WORKSPACE_REPO_TOOL: BotMcpToolDefinition = SYNC_WORKSPACE_REPO_ZOD.definition;
export const PUSH_WORKSPACE_BRANCH_TOOL: BotMcpToolDefinition = PUSH_WORKSPACE_BRANCH_ZOD.definition;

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

export const HUB_NODES_REVIEW_GROUP: BotToolGroup = {
  id: "hub-nodes",
  label: "边缘节点代码审查与 Git 同步",
  isEnabled: (ctx) => ctx.manager.edgeNodes.listNodes().length > 0,
  listTools: (ctx) => {
    const base = [NODE_INSPECT_CHANGES_TOOL, NODE_READ_FILE_TOOL, NODE_GREP_FILES_TOOL];
    const self = ctx.manager.store.getBot(ctx.botId);
    if (self?.executionHost?.kind === "edge") {
      return [...base, SYNC_WORKSPACE_REPO_TOOL, PUSH_WORKSPACE_BRANCH_TOOL];
    }
    return base;
  },
  async callTool(ctx, name, args) {
    const lockedCheck = ctx.isHubLocked ?? isLocked;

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
        const syncRes = await ctx.manager.syncWorkspaceInternalRepo(self.workspaceId, {
          repoName: parsed.data.repoName,
          branch: parsed.data.branch,
        });
        const remoteName = parsed.data.remoteName?.trim() || "hub-internal";
        const edgeRes = await ctx.manager.edgeNodes.callRpc<{
          engine?: string;
          remoteName?: string;
          branch?: string;
          headCommit?: string;
          synced?: boolean;
        }>(
          nodeId,
          "git_sync",
          {
            botId: remoteBotId,
            repoUrl: syncRes.repoUrl,
            remoteName,
            branch: syncRes.branch,
          },
          NODE_GIT_RPC_TIMEOUT_MS,
        );

        const effectiveBranch = edgeRes?.branch || syncRes.branch;
        const centerHeadCommit = syncRes.headCommit;
        const edgeHeadCommit = edgeRes?.headCommit;
        const edgeUpToDate = Boolean(
          centerHeadCommit && edgeHeadCommit && centerHeadCommit === edgeHeadCommit,
        );
        const nextStepHint = edgeUpToDate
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
      if (!self || self.executionHost?.kind !== "edge") {
        return {
          isError: true,
          content: [{ type: "text", text: "推送分支失败: [403 FORBIDDEN] 仅边缘设备员工可调用 push_workspace_branch" }],
        };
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
