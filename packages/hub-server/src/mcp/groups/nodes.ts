/**
 * Hub-Bot — Read-Only Edge Node Code Review MCP Tool Group (`hub-nodes`)
 *
 * Conditionally enabled ONLY when at least one paired edge node exists
 * (`manager.edgeNodes.listNodes().length > 0`) to guarantee zero prompt bloat
 * on single-host setups and zero regression on existing tool-group contracts.
 */

import { AppError } from "../../core/http.js";
import { redactSensitiveText } from "../../core/logger.js";
import { defineZodMcpTool, requiredTrimmedString, z } from "../../core/schema.js";
import type { BotMcpToolDefinition, BotToolGroup } from "../types.js";

const NODE_REVIEW_RPC_TIMEOUT_MS = 15_000;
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

export const NODE_INSPECT_CHANGES_TOOL: BotMcpToolDefinition = NODE_INSPECT_CHANGES_ZOD.definition;
export const NODE_READ_FILE_TOOL: BotMcpToolDefinition = NODE_READ_FILE_ZOD.definition;
export const NODE_GREP_FILES_TOOL: BotMcpToolDefinition = NODE_GREP_FILES_ZOD.definition;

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
  label: "边缘节点只读代码审查",
  isEnabled: (ctx) => ctx.manager.edgeNodes.listNodes().length > 0,
  listTools: () => [NODE_INSPECT_CHANGES_TOOL, NODE_READ_FILE_TOOL, NODE_GREP_FILES_TOOL],
  async callTool(ctx, name, args) {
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
