/**
 * Hub-Bot — Workspace Data MCP Tool Groups (`hub-tables`, `hub-memory`, `hub-scout`)
 */

import { isLocked } from "../../core/config.js";
import { AppError } from "../../core/http.js";
import { defineZodMcpTool, requiredTrimmedString, z } from "../../core/schema.js";
import { createEdgeNodeScoutBackend } from "../../bots/scout-edge-backend.js";
import type { ScoutToolBackend } from "../../bots/scout-runner.js";
import type { BotRoleTier } from "../../bots/types.js";
import type { BotMcpToolCallResult, BotMcpToolDefinition, BotToolGroup } from "../types.js";

const SCOUT_TASK_ITEM_SCHEMA = z.object({
  task: requiredTrimmedString("task").describe("具体只读代码快筛指令"),
  dir: z.string().optional().describe("可选：限定该分片的子目录路径"),
  label: z.string().optional().describe("可选：分片可读标签"),
  provider: z.string().optional().describe("可选：指定 Provider 名称"),
  model: z.string().optional().describe("可选：指定模型 ID"),
  leaseId: z.string().optional().describe("可选：续用既有热会话租约 ID"),
  keepAlive: z.boolean().optional().describe("可选：完成后保留热会话租约以复用 KV-Cache（默认 false，一次性任务不占热槽）"),
});

const SCOUT_RUN_ZOD = defineZodMcpTool({
  name: "scout_run",
  description:
    "调用 Hub-Bot 内置并发只读代码快筛引擎执行单路（task）或多路并行扇出（tasks[]）代码定位。支持 waitMs 混合快等（默认 15000ms，传 0 立刻转后台并在整批完成时通过 <scout_results> 自动唤醒）。",
  schema: z.object({
    task: z.string().optional().describe("单路快筛任务说明（与 tasks 二选一）"),
    tasks: z.array(SCOUT_TASK_ITEM_SCHEMA).optional().describe("多路并行快筛分片列表（与 task 二选一）"),
    dir: z.string().optional().describe("可选：默认子目录路径（必须在当前 Bot 允许工作目录内）"),
    provider: z.string().optional().describe("可选：默认 Provider 名称"),
    model: z.string().optional().describe("可选：默认模型 ID"),
    leaseId: z.string().optional().describe("可选：单路任务续用的热会话租约 ID"),
    keepAlive: z.boolean().optional().describe("可选：是否保留热会话租约（默认 false）"),
    nodeKey: z
      .string()
      .optional()
      .describe("可选（本机 Bot 跨设备快筛）：目标边缘节点 pairingId / nodeId，须与 remoteBotId 同时传入"),
    remoteBotId: z
      .string()
      .optional()
      .describe("可选（本机 Bot 跨设备快筛）：目标边缘节点上的远端 Bot ID（nbot-...），须与 nodeKey 同时传入"),
    waitMs: z
      .number()
      .finite()
      .min(0, "waitMs 不能小于 0")
      .max(120_000, "waitMs 最大 120000")
      .optional()
      .describe("可选：同步快等毫秒数；传 0 立即返回 batchId 转后台"),
  }),
});

const SCOUT_STATUS_ZOD = defineZodMcpTool({
  name: "scout_status",
  description: "查看当前快筛引擎配置（已脱敏）、Provider 状态、双层信号量槽位、当前 Bot 热会话租约与批次进度。",
  schema: z.object({
    probe: z.boolean().optional().describe("可选：是否主动 GET /models 探活各 Provider（默认 false）"),
  }),
});

const SCOUT_RELEASE_ZOD = defineZodMcpTool({
  name: "scout_release",
  description: "主动释放指定热会话租约（leaseId）或取消运行中的快筛批次（batchId），至少填写其一。",
  schema: z.object({
    leaseId: z.string().optional().describe("可选：待释放的热会话租约 ID"),
    batchId: z.string().optional().describe("可选：待取消的快筛批次 ID"),
  }),
});

const SCOUT_RESULT_ZOD = defineZodMcpTool({
  name: "scout_result",
  description: "按 batchId 兜底拉取已完成或进行中的快筛批次结果快照。",
  schema: z.object({
    batchId: requiredTrimmedString("batchId").describe("快筛批次 ID（如 sb-xxx）"),
  }),
});

const PROJECT_STATUS_SEMANTIC_SCHEMA = z.enum(["todo", "active", "review", "done"] as const);
const PROJECT_OPTION_TONE_SCHEMA = z.enum(["neutral", "blue", "orange", "red"] as const);
const PROJECT_COLUMN_TYPE_SCHEMA = z.enum([
  "single_select",
  "multi_select",
  "text",
  "number",
  "date",
  "url_or_ref",
] as const);

const LIST_TABLES_ZOD = defineZodMcpTool({
  name: "list_tables",
  description: "只读列出当前隔离项目下的所有内置多维表格及其行数与 4 语义状态（todo / active / review / done）统计。",
  schema: z.object({}),
});

const QUERY_ROWS_ZOD = defineZodMcpTool({
  name: "query_rows",
  description:
    "只读查询当前项目指定多维表格的行记录（含实时聚合的 linkedTasksSummary），支持按状态、语义态、自定义列筛选、关键词搜索及按 status / single_select 列分组。",
  schema: z.object({
    tableId: requiredTrimmedString("tableId").describe("目标多维表格 ID"),
    statusId: z.string().optional().describe("可选：按精确状态 ID 过滤"),
    semantic: PROJECT_STATUS_SEMANTIC_SCHEMA.optional().describe("可选：按语义态过滤（todo | active | review | done）"),
    filterKey: z.string().optional().describe("可选：按自定义列 key 或 ownerBotId/status 过滤"),
    filterValue: z.string().optional().describe("可选：与 filterKey 搭配的匹配值"),
    q: z.string().optional().describe("可选：按编号、标题、描述或单元格内容模糊搜索"),
    groupBy: z.string().optional().describe("可选：按 'status' 或任意 single_select 列 key 分组返回 groups"),
  }),
});

const GET_ROW_ZOD = defineZodMcpTool({
  name: "get_row",
  description: "只读获取当前项目多维表格指定行的完整详情、评论记录及实时关联的 swarm-tasks 列表。",
  schema: z.object({
    tableId: requiredTrimmedString("tableId").describe("目标多维表格 ID"),
    rowId: requiredTrimmedString("rowId").describe("目标行 ID"),
  }),
});

const DEFINE_TABLE_SCHEMA_ZOD = defineZodMcpTool({
  name: "define_table_schema",
  description:
    "【仅 L1 领导人 leader 专属】在当前项目下创建或演进多维表格 Schema（每项目最多 20 张表、每表最多 12 自定义列；新建表自动绑定归属当前 L1 部门，跨部门表格仅支持只读不可修改；更新自动递增 schemaVersion 并安全保留历史行数据）。",
  schema: z.object({
    tableId: requiredTrimmedString("tableId").describe("表格唯一 ID（^[a-zA-Z0-9_-]{1,48}$）"),
    name: requiredTrimmedString("name").describe("表格名称（最多 60 字符）"),
    description: z.string().nullable().optional().describe("可选：表格用途简介（最多 300 字符）"),
    codePrefix: z.string().optional().describe("可选：行编号前缀（^[A-Z][A-Z0-9]{0,7}$，默认 ITEM）"),
    statusOptions: z
      .array(
        z.object({
          id: requiredTrimmedString("statusOption.id"),
          label: requiredTrimmedString("statusOption.label"),
          semantic: PROJECT_STATUS_SEMANTIC_SCHEMA,
          tone: PROJECT_OPTION_TONE_SCHEMA.optional(),
        }),
      )
      .optional()
      .describe("可选：2..12 个状态选项，必须覆盖至少 1 个 todo 与 1 个 done 语义态"),
    columns: z
      .array(
        z.object({
          key: requiredTrimmedString("column.key"),
          label: requiredTrimmedString("column.label"),
          type: PROJECT_COLUMN_TYPE_SCHEMA,
          options: z
            .array(
              z.object({
                id: requiredTrimmedString("option.id"),
                label: requiredTrimmedString("option.label"),
                tone: PROJECT_OPTION_TONE_SCHEMA.optional(),
              }),
            )
            .optional(),
          required: z.boolean().optional(),
          width: z.number().finite().optional(),
        }),
      )
      .optional()
      .describe("可选：最多 12 个自定义列（6 种类型：single_select / multi_select / text / number / date / url_or_ref）"),
    defaultGroupBy: z.string().nullable().optional().describe("可选：默认分组列（'status' 或某 single_select 列 key）"),
  }),
});

const UPSERT_ROW_ZOD = defineZodMcpTool({
  name: "upsert_row",
  description:
    "【归属部门可写 · 跨部门只读】在本部门归属的项目多维表格（或由 L1 操作公共表）中新增（省略 rowId）或局部更新（提供 rowId）一行记录；归属 L1 与同 L1 汇报树下 L2/L3 均可写入本部门表，跨部门表格返回 403 只读拒绝；仅 L1 领导人传 notifyReview=true 且行进入 review 语义态时推送 L0「待我处理」卡片（L2/L3 静默不推送）。",
  schema: z.object({
    tableId: requiredTrimmedString("tableId").describe("目标多维表格 ID"),
    rowId: z.string().optional().describe("可选：传入则更新已有行，省略则新建行并自动分配递增编号"),
    title: z.string().optional().describe("行标题（新建必填，最多 160 字符）"),
    description: z.string().nullable().optional().describe("可选：详细说明（最多 4000 字符，传 null 清空）"),
    statusId: z.string().optional().describe("可选：状态选项 ID（须属于当前表的 statusOptions）"),
    cells: z
      .record(z.string(), z.union([z.string(), z.number().finite(), z.array(z.string()), z.null()]))
      .optional()
      .describe("可选：按列 Schema 严格校验的自定义单元格键值（传 null 清空该单元格）"),
    ownerBotId: z.string().nullable().optional().describe("可选：负责 Bot ID"),
    ownerName: z.string().nullable().optional().describe("可选：负责人显示名"),
    blackboardRefs: z.array(z.string()).nullable().optional().describe("可选：关联的黑板文档 key 列表"),
    externalRef: z
      .object({
        provider: requiredTrimmedString("externalRef.provider"),
        id: requiredTrimmedString("externalRef.id"),
        url: z.string().optional(),
      })
      .nullable()
      .optional()
      .describe("可选：外部引用（如 GitHub Issue / PR / 飞书文档）"),
    notifyReview: z
      .boolean()
      .optional()
      .describe("可选：当行状态处于 review 语义态时自动向「待我处理」推一条待验收卡片（默认 false）"),
  }),
});

const COMMENT_ROW_ZOD = defineZodMcpTool({
  name: "comment_row",
  description:
    "【归属部门可写 · 跨部门只读】在本部门归属的项目多维表格指定行追加一条留痕评论（每行保留最新 100 条；归属 L1 与同 L1 汇报树下 L2/L3 可评论，跨部门表格返回 403 只读拒绝）。",
  schema: z.object({
    tableId: requiredTrimmedString("tableId").describe("目标多维表格 ID"),
    rowId: requiredTrimmedString("rowId").describe("目标行 ID"),
    text: requiredTrimmedString("text").describe("评论内容（最多 2000 字符）"),
  }),
});

const MEMORY_REMEMBER_ZOD = defineZodMcpTool({
  name: "memory_remember",
  description:
    "将一条长期有价值的事实、偏好或规范写入你自己的私域长期记忆（若内容已存在则自动去重并强化半衰期）。严禁保存任何明文密钥、Token 或密码。",
  schema: z.object({
    text: requiredTrimmedString("text").describe("单行记忆内容（1..500 字符，严禁包含密钥或临时流水账）"),
    pinned: z.boolean().optional().describe("可选：是否标记为固定红线（pinned=true 永不衰减）"),
  }),
});

const MEMORY_JOURNAL_ZOD = defineZodMcpTool({
  name: "memory_journal",
  description:
    "向今日情景工作日记（journal/YYYY-MM-DD.md）追加一条简短进展、上下文线索或踩坑笔记，供夜间睡眠整理自动提炼。",
  schema: z.object({
    entry: requiredTrimmedString("entry").describe("单行日记内容（自动脱敏，<= 500 字符）"),
  }),
});

const MEMORY_SEARCH_ZOD = defineZodMcpTool({
  name: "memory_search",
  description:
    "检索你自己的活跃长期记忆、冷归档（默认只读返回，仅显式传 reviveOnHit: true 时复活非主动遗忘条目）以及近 30 天工作日记。",
  schema: z.object({
    query: requiredTrimmedString("query").describe("检索关键词"),
    includeArchive: z.boolean().optional().describe("是否检索冷归档（默认 true，默认仅只读返回不自动复活）"),
    includeJournal: z.boolean().optional().describe("是否检索近 30 天工作日记（默认 true）"),
    reviveOnHit: z
      .boolean()
      .optional()
      .describe("可选：命中衰减/淘汰等冷归档条目时是否自动复活回活跃层（默认 false；用户主动遗忘的 forgotten 永不自动复活）"),
    limit: z.number().int().min(1).max(50).optional().describe("每类最多返回条数（默认 12）"),
  }),
});

const MEMORY_FORGET_ZOD = defineZodMcpTool({
  name: "memory_forget",
  description:
    "将匹配的非固定活跃记忆移入冷归档（archivedReason=forgotten）。受保护的固定记忆（pinned=true）无法由 Bot 遗忘，需由用户在侧边栏取消固定。",
  schema: z
    .object({
      factId: z.string().optional().describe("要遗忘的精确记忆 ID（如 mem-xxx）"),
      query: z.string().optional().describe("或按关键词匹配活跃记忆"),
    })
    .refine((data) => Boolean(data.factId?.trim() || data.query?.trim()), {
      message: "factId 与 query 至少提供一个",
    }),
});

export const SCOUT_RUN_TOOL: BotMcpToolDefinition = SCOUT_RUN_ZOD.definition;
export const SCOUT_STATUS_TOOL: BotMcpToolDefinition = SCOUT_STATUS_ZOD.definition;
export const SCOUT_RELEASE_TOOL: BotMcpToolDefinition = SCOUT_RELEASE_ZOD.definition;
export const SCOUT_RESULT_TOOL: BotMcpToolDefinition = SCOUT_RESULT_ZOD.definition;
export const LIST_TABLES_TOOL: BotMcpToolDefinition = LIST_TABLES_ZOD.definition;
export const QUERY_ROWS_TOOL: BotMcpToolDefinition = QUERY_ROWS_ZOD.definition;
export const GET_ROW_TOOL: BotMcpToolDefinition = GET_ROW_ZOD.definition;
export const DEFINE_TABLE_SCHEMA_TOOL: BotMcpToolDefinition = DEFINE_TABLE_SCHEMA_ZOD.definition;
export const UPSERT_ROW_TOOL: BotMcpToolDefinition = UPSERT_ROW_ZOD.definition;
export const COMMENT_ROW_TOOL: BotMcpToolDefinition = COMMENT_ROW_ZOD.definition;

function formatToolErr(prefix: string, err: unknown): BotMcpToolCallResult {
  if (err instanceof AppError) {
    return {
      isError: true,
      content: [{ type: "text", text: `${prefix}: [${err.status} ${err.code}] ${err.message}` }],
    };
  }
  return {
    isError: true,
    content: [{ type: "text", text: `${prefix}: ${err instanceof Error ? err.message : String(err)}` }],
  };
}

export const HUB_SCOUT_GROUP: BotToolGroup = {
  id: "hub-scout",
  label: "内置并发只读代码快筛引擎",
  isEnabled: (ctx) => ctx.manager.scout.isConfigured(),
  listTools: (ctx) => {
    if (!ctx.manager.scout.isConfigured()) return [];
    const self = ctx.manager.store.getBot(ctx.botId);
    const workspaceId = self?.workspaceId ?? ctx.manager.store.defaultWorkspaceId();
    const isEdgeBot = self?.executionHost?.kind === "edge";
    const dynamicRunTool: BotMcpToolDefinition = {
      ...SCOUT_RUN_TOOL,
      description: ctx.manager.scout.buildScoutRunDescription(workspaceId, { isEdgeBot }),
    };
    return [dynamicRunTool, SCOUT_STATUS_TOOL, SCOUT_RELEASE_TOOL, SCOUT_RESULT_TOOL];
  },
  async callTool(ctx, name, args) {
    if (
      name !== "scout_run" &&
      name !== "scout_status" &&
      name !== "scout_release" &&
      name !== "scout_result"
    ) {
      return null;
    }

    const lockedCheck = ctx.isHubLocked ?? isLocked;
    const self = ctx.manager.store.getBot(ctx.botId);
    const workspaceId = self?.workspaceId ?? ctx.manager.store.defaultWorkspaceId();

    if (name === "scout_run") {
      if (lockedCheck()) {
        return {
          isError: true,
          content: [{ type: "text", text: "发起并发快筛失败: [423 HUB_LOCKED] Hub 已锁定，禁止发起并发快筛任务" }],
        };
      }
      const parsed = SCOUT_RUN_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const { nodeKey, remoteBotId, ...scoutArgs } = parsed.data;
        const originChannel = ctx.manager.getActiveTurnChannel(ctx.botId);
        let allowedRoots: string[] = [];
        let createTaskBackend: ((dir?: string) => ScoutToolBackend) | undefined;

        if (self?.executionHost?.kind === "edge") {
          const ownNodeId = self.executionHost.nodeId;
          const ownRemoteBotId = self.executionHost.remoteBotId;
          const reqNode = nodeKey?.trim();
          const reqRemote = remoteBotId?.trim();
          if (reqNode || reqRemote) {
            const resolvedTarget = reqNode ? ctx.manager.edgeNodes.resolveNode(reqNode) : null;
            const nodeMismatch = Boolean(reqNode && resolvedTarget?.pairingId !== ownNodeId);
            const botMismatch = Boolean(reqRemote && reqRemote !== ownRemoteBotId);
            if (nodeMismatch || botMismatch) {
              throw AppError.forbidden("边缘员工仅允许快筛自身绑定的边缘工作目录，禁止跨节点指定其他边缘目标");
            }
          }
          createTaskBackend = (dir?: string) =>
            createEdgeNodeScoutBackend({
              edgeNodes: ctx.manager.edgeNodes,
              nodeKey: ownNodeId,
              remoteBotId: ownRemoteBotId,
              workingDir: self.frameworkConfig.workingDir,
              baseSubDir: dir,
            });
        } else if (nodeKey?.trim() || remoteBotId?.trim()) {
          const cleanNodeKey = nodeKey?.trim() || "";
          const cleanRemoteBotId = remoteBotId?.trim() || "";
          if (!cleanNodeKey || !cleanRemoteBotId) {
            throw AppError.badRequest(
              "跨设备快筛必须同时提供 nodeKey 与 remoteBotId",
              "VALIDATION_ERROR",
              { field: !cleanNodeKey ? "nodeKey" : "remoteBotId" },
            );
          }
          const nodeView = ctx.manager.edgeNodes.getNodeView(cleanNodeKey);
          if (!nodeView) {
            throw AppError.notFound("NODE_NOT_FOUND", `边缘节点不存在: ${cleanNodeKey}`);
          }
          if (!nodeView.online) {
            throw new AppError(
              503,
              "NODE_OFFLINE",
              `边缘节点「${nodeView.name || nodeView.label}」当前不在线，无法执行跨设备快筛`,
            );
          }
          const matchedRemote = nodeView.bots.find((b) => b.bot?.id === cleanRemoteBotId);
          if (!matchedRemote) {
            throw AppError.notFound(
              "BOT_NOT_FOUND",
              `边缘节点「${nodeView.name || nodeView.label}」上未找到远端 Bot: ${cleanRemoteBotId}`,
            );
          }
          createTaskBackend = (dir?: string) =>
            createEdgeNodeScoutBackend({
              edgeNodes: ctx.manager.edgeNodes,
              nodeKey: nodeView.pairingId,
              remoteBotId: matchedRemote.bot.id,
              workingDir: matchedRemote.bot.workingDir,
              baseSubDir: dir,
            });
        } else {
          allowedRoots = ctx.manager.resolveBotAllowedScoutRoots(ctx.botId);
        }

        const snapshot = await ctx.manager.scout.runScout({
          callerBotId: ctx.botId,
          workspaceId,
          allowedRoots,
          ...(createTaskBackend ? { createTaskBackend } : {}),
          originChannel,
          ...scoutArgs,
        });
        return { content: [{ type: "text", text: JSON.stringify(snapshot, null, 2) }] };
      } catch (err) {
        return formatToolErr("并发代码快筛失败", err);
      }
    }

    if (name === "scout_status") {
      const parsed = SCOUT_STATUS_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const status = await ctx.manager.scout.getStatus({
          callerBotId: ctx.botId,
          workspaceId,
          probe: parsed.data.probe === true,
        });
        return { content: [{ type: "text", text: JSON.stringify(status, null, 2) }] };
      } catch (err) {
        return formatToolErr("获取快筛状态失败", err);
      }
    }

    if (name === "scout_release") {
      const parsed = SCOUT_RELEASE_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const res = ctx.manager.scout.release({
          callerBotId: ctx.botId,
          workspaceId,
          leaseId: parsed.data.leaseId,
          batchId: parsed.data.batchId,
        });
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return formatToolErr("释放快筛资源失败", err);
      }
    }

    // scout_result
    const parsed = SCOUT_RESULT_ZOD.parseArgs(args);
    if (!parsed.ok) return parsed.error;
    try {
      const batch = ctx.manager.scout.getBatchResult({
        callerBotId: ctx.botId,
        workspaceId,
        batchId: parsed.data.batchId,
      });
      return { content: [{ type: "text", text: JSON.stringify(batch, null, 2) }] };
    } catch (err) {
      return formatToolErr("拉取快筛批次结果失败", err);
    }
  },
};

export const HUB_TABLES_GROUP: BotToolGroup = {
  id: "hub-tables",
  label: "项目内置 AI 可定义多维表格引擎",
  alwaysEnabled: true,
  listTools: (ctx) => {
    const self = ctx.manager.store.getBot(ctx.botId);
    const tier: BotRoleTier = self?.tier ?? "worker";
    const baseTools = [
      LIST_TABLES_TOOL,
      QUERY_ROWS_TOOL,
      GET_ROW_TOOL,
      UPSERT_ROW_TOOL,
      COMMENT_ROW_TOOL,
    ];
    if (tier === "leader") {
      return [
        LIST_TABLES_TOOL,
        QUERY_ROWS_TOOL,
        GET_ROW_TOOL,
        DEFINE_TABLE_SCHEMA_TOOL,
        UPSERT_ROW_TOOL,
        COMMENT_ROW_TOOL,
      ];
    }
    return baseTools;
  },
  async callTool(ctx, name, args) {
    const tableToolNames = new Set([
      "list_tables",
      "query_rows",
      "get_row",
      "define_table_schema",
      "upsert_row",
      "comment_row",
    ]);
    if (!tableToolNames.has(name)) {
      return null;
    }

    const lockedCheck = ctx.isHubLocked ?? isLocked;
    const selfBot = ctx.manager.store.getBot(ctx.botId);
    if (!selfBot) {
      return {
        isError: true,
        content: [{ type: "text", text: `多维表格操作失败: Bot 不存在 (${ctx.botId})` }],
      };
    }
    const workspaceId = selfBot.workspaceId;

    if (name === "list_tables") {
      const parsed = LIST_TABLES_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const summaries = ctx.manager.listProjectTables(workspaceId);
        const tables = summaries.map((summary) => ({
          ...summary,
          access: ctx.manager.computeTableAccessForBot(workspaceId, summary.table, ctx.botId),
        }));
        return { content: [{ type: "text", text: JSON.stringify({ workspaceId, tables }, null, 2) }] };
      } catch (err) {
        return formatToolErr("查询项目多维表格列表失败", err);
      }
    }

    if (name === "query_rows") {
      const parsed = QUERY_ROWS_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const result = ctx.manager.queryProjectTableRows(workspaceId, parsed.data.tableId, {
          statusId: parsed.data.statusId,
          semantic: parsed.data.semantic,
          filterKey: parsed.data.filterKey,
          filterValue: parsed.data.filterValue,
          q: parsed.data.q,
          groupBy: parsed.data.groupBy,
        });
        return { content: [{ type: "text", text: JSON.stringify({ workspaceId, ...result }, null, 2) }] };
      } catch (err) {
        return formatToolErr("查询表格行失败", err);
      }
    }

    if (name === "get_row") {
      const parsed = GET_ROW_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const detail = ctx.manager.getProjectTableRowDetail(workspaceId, parsed.data.tableId, parsed.data.rowId);
        return { content: [{ type: "text", text: JSON.stringify({ workspaceId, ...detail }, null, 2) }] };
      } catch (err) {
        return formatToolErr("获取表格行详情失败", err);
      }
    }

    // Write operations: strictly locked-guarded; schema edits L1-only, row/comment delegated to department ACL
    if (lockedCheck()) {
      return {
        isError: true,
        content: [{ type: "text", text: "多维表格写入失败: [423 HUB_LOCKED] Hub 已锁定，禁止修改项目多维表格" }],
      };
    }

    if (name === "define_table_schema") {
      if (selfBot.tier !== "leader") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "多维表格写入失败: [403 FORBIDDEN] 仅 L1 领导人（leader）可定义或修改多维表格结构",
            },
          ],
        };
      }
      const parsed = DEFINE_TABLE_SCHEMA_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const table = ctx.manager.defineProjectTableSchema(
          workspaceId,
          {
            id: parsed.data.tableId,
            name: parsed.data.name,
            description: parsed.data.description,
            codePrefix: parsed.data.codePrefix,
            statusOptions: parsed.data.statusOptions,
            columns: parsed.data.columns,
            defaultGroupBy: parsed.data.defaultGroupBy,
          },
          ctx.botId,
        );
        return { content: [{ type: "text", text: JSON.stringify({ table }, null, 2) }] };
      } catch (err) {
        return formatToolErr("定义项目多维表格 Schema 失败", err);
      }
    }

    if (name === "upsert_row") {
      const parsed = UPSERT_ROW_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const res = ctx.manager.upsertProjectTableRow(
          workspaceId,
          parsed.data.tableId,
          {
            rowId: parsed.data.rowId,
            title: parsed.data.title,
            description: parsed.data.description,
            statusId: parsed.data.statusId,
            cells: parsed.data.cells,
            ownerBotId: parsed.data.ownerBotId,
            ownerName: parsed.data.ownerName,
            blackboardRefs: parsed.data.blackboardRefs,
            externalRef: parsed.data.externalRef,
            notifyReview: parsed.data.notifyReview,
          },
          ctx.botId,
        );
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return formatToolErr("写入表格行失败", err);
      }
    }

    // comment_row
    const parsed = COMMENT_ROW_ZOD.parseArgs(args);
    if (!parsed.ok) return parsed.error;
    try {
      const res = ctx.manager.commentProjectTableRow(
        workspaceId,
        parsed.data.tableId,
        parsed.data.rowId,
        parsed.data.text,
        ctx.botId,
      );
      return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
    } catch (err) {
      return formatToolErr("追加表格行评论失败", err);
    }
  },
};

export const HUB_MEMORY_GROUP: BotToolGroup = {
  id: "hub-memory",
  label: "仿生分层私域长期记忆（衰减/日记/检索复活）",
  alwaysEnabled: true,
  listTools: () => [
    MEMORY_REMEMBER_ZOD.definition,
    MEMORY_JOURNAL_ZOD.definition,
    MEMORY_SEARCH_ZOD.definition,
    MEMORY_FORGET_ZOD.definition,
  ],
  callTool: async (ctx, name, args) => {
    if (
      name !== "memory_remember" &&
      name !== "memory_journal" &&
      name !== "memory_search" &&
      name !== "memory_forget"
    ) {
      return null;
    }

    const formatErr = (prefix: string, err: unknown): BotMcpToolCallResult => ({
      isError: true,
      content: [{ type: "text", text: `${prefix}: ${err instanceof Error ? err.message : String(err)}` }],
    });

    if (name === "memory_search") {
      const parsed = MEMORY_SEARCH_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const res = ctx.manager.searchBotMemory(ctx.botId, {
          query: parsed.data.query,
          includeArchive: parsed.data.includeArchive,
          includeJournal: parsed.data.includeJournal,
          reviveOnHit: parsed.data.reviveOnHit,
          limit: parsed.data.limit,
        });
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return formatErr("检索长期记忆失败", err);
      }
    }

    const lockedCheck = ctx.isHubLocked ?? isLocked;
    if (lockedCheck()) {
      return {
        isError: true,
        content: [{ type: "text", text: "Hub 已锁定（423 HUB_LOCKED），当前禁止修改 Bot 记忆" }],
      };
    }

    if (name === "memory_remember") {
      const parsed = MEMORY_REMEMBER_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const res = ctx.manager.rememberBotMemoryFact(ctx.botId, {
          text: parsed.data.text,
          pinned: parsed.data.pinned,
          actor: "bot",
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  fact: res.fact,
                  deduplicated: res.deduplicated,
                  activeCount: res.snapshot.stats.activeCount,
                  ...(res.similarFacts && res.similarFacts.length > 0 ? { similarFacts: res.similarFacts } : {}),
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return formatErr("保存长期记忆失败", err);
      }
    }

    if (name === "memory_journal") {
      const parsed = MEMORY_JOURNAL_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const res = ctx.manager.appendBotMemoryJournal(ctx.botId, parsed.data.entry, "bot");
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  date: res.date,
                  entry: res.entry,
                  todayJournalCount: res.snapshot.stats.todayJournalCount,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return formatErr("写入工作日记失败", err);
      }
    }

    // memory_forget
    const parsed = MEMORY_FORGET_ZOD.parseArgs(args);
    if (!parsed.ok) return parsed.error;
    try {
      const res = ctx.manager.forgetBotMemoryForBot(ctx.botId, {
        factId: parsed.data.factId,
        query: parsed.data.query,
      });
      return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
    } catch (err) {
      return formatErr("遗忘长期记忆失败", err);
    }
  },
};
