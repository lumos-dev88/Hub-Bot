/**
 * Hub-Bot — Swarm Organization, Mailbox & Team Task MCP Tool Group (`hub-swarm`)
 */

import { isLocked } from "../../core/config.js";
import { AppError } from "../../core/http.js";
import {
  AgentFrameworkSchema,
  BotRoleTierSchema,
  MailboxMessageKindSchema,
  RecruitTierSchema,
  SwarmTaskStatusSchema,
  defineZodMcpTool,
  requiredTrimmedString,
  z,
} from "../../core/schema.js";
import { resolveDepartmentLeaderId } from "../../bots/org-hierarchy.js";
import type { BotRoleTier } from "../../bots/types.js";
import { cleanDirList, type BotMcpToolDefinition, type BotToolGroup } from "../types.js";

const SEND_MESSAGE_ZOD = defineZodMcpTool({
  name: "send_message",
  description:
    "向团队内指定单个 Agent 发送 1v1 点对点异步私信（用于任务派单、提交 review、向直属上级提案/静默报备或 1v1 私下讨论；需同步等待回复时配 wait_mailbox）。消息非阻塞写入对方收件箱并在空闲时自动唤醒；若为全项目公开进展、拍板、上线通告或多人公开 @点名对齐，请改用 post_group_message，严禁同一事项既发群聊又私信双发。",
  schema: z.object({
    to: requiredTrimmedString("to").describe("收件方 Agent Bot 的 ID（如 bot-xxx）或精确名称"),
    subject: z.string().optional().describe("可选：5-10 字简短摘要（展示在 UI 收件箱预览中）"),
    body: requiredTrimmedString("body").describe("消息正文（直接写清上下文、问题或结论）"),
    kind: MailboxMessageKindSchema.optional().describe("可选：仅用于 UI 展示的标签（默认 notice）"),
    deliveryMode: z
      .enum(["wakeup", "passive"] as const)
      .optional()
      .describe(
        "可选：投递模式；wakeup（默认）空闲自动唤醒，passive 静默入箱随对方下次正常回合顺风搭车送达（仅用于单人/上级静默报备；全员同步请用不 @ 人的 post_group_message）",
      ),
    taskId: z.string().optional().describe("可选：关联的任务单 ID（如 task-xxx）"),
    guidedDirs: z.array(z.string()).optional().describe("可选：引导对方本轮聚焦的文件夹列表"),
    autoWake: z.boolean().optional().describe("可选：是否自动唤醒空闲收件方（默认 true；未传 deliveryMode 时 false 等价 passive）"),
  }),
});

const WAIT_MAILBOX_ZOD = defineZodMcpTool({
  name: "wait_mailbox",
  description:
    "【L1 领导人 & L2 负责人专属】在当前回合内挂起等待同项目下属/队友的新来信（挂起前自动临时让渡目录写租约防死锁，收到匹配来信后直接带回本回合继续衔接，避免拆成新回合）。",
  schema: z.object({
    taskIds: z.array(z.string()).optional().describe("可选：只等待关联这些任务单 ID 的来信"),
    fromBots: z.array(z.string()).optional().describe("可选：只等待来自这些 Bot ID 或精确名称的来信（校验同项目且非自身）"),
    timeoutMs: z
      .number()
      .int()
      .min(5_000)
      .max(120_000)
      .optional()
      .describe("可选：等待超时毫秒数（默认 30000，硬约束 5000..120000 整数）"),
  }),
});

const CHECK_MAILBOX_ZOD = defineZodMcpTool({
  name: "check_mailbox",
  description: "读取当前 Agent Bot 自己的持久化收件箱信件（默认优先看未读，可选标记已读）。",
  schema: z.object({
    status: z.enum(["unread", "read", "all"]).optional().describe("筛选状态，默认 all"),
    markAsRead: z.boolean().optional().describe("是否将读取到的未读邮件标记为已读，默认 true"),
    limit: z.number().finite().optional().describe("返回条数，默认 20"),
  }),
});

const GET_ORG_CHART_ZOD = defineZodMcpTool({
  name: "get_org_chart",
  description:
    "查看三层层级蜂群完整组织架构图（L1 领导人 leader → L2 负责人 lead → L3 专职员工 worker）、汇报上下级关系、各自岗位职责、未读邮件数及任务看板统计。",
  schema: z.object({}),
});

const LIST_TEAM_TASKS_ZOD = defineZodMcpTool({
  name: "list_team_tasks",
  description: "查询蜂群共享任务看板（可按执行人 assigneeBotId 或状态过滤）。",
  schema: z.object({
    assigneeBotId: z.string().optional().describe("可选：按执行人 Bot ID 过滤（传 'me' 查看分配给自己的任务）"),
    status: SwarmTaskStatusSchema.optional().describe("可选：按任务状态过滤"),
  }),
});

const UPDATE_TASK_STATUS_ZOD = defineZodMcpTool({
  name: "update_task_status",
  description: "更新蜂群任务看板上指定任务的执行状态（in_progress / review / completed / blocked）及产出摘要。",
  schema: z.object({
    taskId: requiredTrimmedString("taskId").describe("任务单 ID（如 task-xxx）"),
    status: SwarmTaskStatusSchema.describe("最新任务状态"),
    resultSummary: z.string().optional().describe("可选：阶段进展、验收结论或变更文件清单"),
  }),
});

const CREATE_TEAM_TASK_ZOD = defineZodMcpTool({
  name: "create_team_task",
  description:
    "【L1 领导人 & L2 负责人专属】在蜂群任务看板创建并分派子任务给下属 Agent（默认自动投递 assign 邮件并唤醒执行人）。",
  schema: z.object({
    title: requiredTrimmedString("title").describe("任务标题"),
    description: z.string().optional().describe("具体任务说明与上下文文件路径"),
    acceptance: z.string().optional().describe("验收条件或测试命令"),
    tableRef: z
      .object({
        tableId: requiredTrimmedString("tableRef.tableId").describe("关联的项目多维表格 ID"),
        rowId: requiredTrimmedString("tableRef.rowId").describe("关联的表格行 ID"),
        code: requiredTrimmedString("tableRef.code").describe("关联的表格行编号（如 HUB-1）"),
      })
      .optional()
      .describe("可选：关联到项目多维表格的指定行（将自动实时汇总到行 linkedTasksSummary）"),
    assignee: requiredTrimmedString("assignee").describe("执行人 Bot ID 或精确名称（L2 负责人仅限派给本组直属员工）"),
    parentTaskId: z.string().optional().describe("可选：父任务 ID"),
    blockedBy: z
      .array(z.string())
      .optional()
      .describe("可选：前置依赖任务 ID 列表（同项目 DAG，存在未完成前置时新任务自动置 blocked，前置全部 completed 后自动解锁并派单唤醒）"),
    guidedDirs: z.array(z.string()).optional().describe("可选：引导聚焦的文件夹列表"),
    notifyAssignee: z.boolean().optional().describe("可选：是否同步发邮件唤醒执行人（默认 true）"),
    isolation: z
      .enum(["shared", "worktree"])
      .optional()
      .describe(
        "可选：代码隔离模式（系统已取消共享目录写锁，凡涉及修改代码的研发任务强烈推荐传 worktree，自动为本机员工创建独立 git worktree 与 bot/* 分支并置入 guidedDirs 首位；shared 仅用于只读探索、调研、QA 验证或无需改代码的协同任务；边缘员工传 worktree 时会在派单邮件中建议对应 bot/* 分支）",
      ),
    branchName: z
      .string()
      .optional()
      .describe("可选：worktree 隔离模式下的目标分支短名（自动规范化并补齐 bot/ 前缀）"),
    baseBranch: z
      .string()
      .optional()
      .describe("可选：worktree 隔离模式下的基准分支名（缺省取主仓默认分支，如 main）"),
  }),
});

const RECRUIT_AGENT_ZOD = defineZodMcpTool({
  name: "recruit_agent",
  description:
    "【仅 L1 领导人 leader 专属】按项目实际需求动态建立新的 L2 负责人（lead）或 L3 专职员工（worker）Agent Bot，设置其岗位头衔、汇报上级与引导文件夹并启动上岗；传 nodeKey 可直接在已配对的在线边缘设备上建立边缘员工。",
  schema: z.object({
    name: requiredTrimmedString("name").describe("新 Agent 名称（如 '前端负责人'、'Windows联调员工'）"),
    tier: RecruitTierSchema.describe("组织层级：lead=L2 领域负责人；worker=L3 专职员工"),
    roleTitle: z.string().optional().describe("岗位头衔（如 'Web 交互负责人'、'测试回归工程师'）"),
    description: z.string().optional().describe("职责边界说明"),
    reportsTo: z.string().optional().describe("可选：直属上级 Bot ID 或名称（省略则默认直接向当前领导人汇报）"),
    framework: AgentFrameworkSchema.optional().describe("可选：底层 Agent 框架（省略则继承当前领导人框架）"),
    guidedDirs: z.array(z.string()).optional().describe("可选：初始引导聚焦的目录路径列表（边缘员工必填远端目录）"),
    nodeKey: z.string().optional().describe("可选：目标边缘节点 pairingId / nodeId（传入后直接在远端设备建员并纳编）"),
    command: z.string().optional().describe("可选：远端自定义框架可执行命令"),
    args: z.array(z.string()).optional().describe("可选：远端自定义框架启动参数"),
    model: z.string().optional().describe("可选：初始模型 ID"),
  }),
});

const ASSIGN_TEAM_ROLE_ZOD = defineZodMcpTool({
  name: "assign_team_role",
  description:
    "【L1 领导人专属】调整已有员工的组织与基础资料：组织层级（tier，仅允许 lead/worker，禁止提拔下属为 leader 或降级自身）、直属汇报上级（reportsTo）、岗位头衔（roleTitle）、显示名称（name，同项目内唯一）、职责描述（description）以及启停状态（enabled：false=停用并停止运行，true=启用并启动运行；禁止停用自身或修改其他同级领导人，不支持删除员工）。",
  schema: z.object({
    targetBotId: requiredTrimmedString("targetBotId").describe("目标 Agent Bot ID 或精确名称"),
    tier: BotRoleTierSchema.optional().describe("可选：新组织层级（leader / lead / worker）"),
    reportsTo: z.string().optional().describe("可选：新直属上级 Bot ID 或名称"),
    roleTitle: z.string().optional().describe("可选：新岗位头衔"),
    name: z.string().optional().describe("可选：新显示名称（1..64 字符，同项目内不可重名）"),
    description: z.string().optional().describe("可选：新职责描述（0..2000 字符）"),
    enabled: z
      .boolean()
      .optional()
      .describe("可选：启停状态（false=停用并停止运行，true=启用并启动运行；禁止停用自身）"),
  }),
});

const PUBLISH_ANNOUNCEMENT_ZOD = defineZodMcpTool({
  name: "publish_announcement",
  description:
    "【仅 L1 领导人 leader 专属】在当前项目置顶公告栏按 key 幂等维护长期静态须知与新人必读信（pinnedForNewBots=true，每项目最多 5 条，正文上限 1500 字，长文档请写共享黑板并通过 blackboardRefs 引用；传 delete=true 下架）。仅用于长期团队规范、环境红线与新人指引；日常进展、上线通告与每日汇总一律发项目同步群（post_group_message），不要拿公告写流水账；默认静默（autoWake=false）。",
  schema: z.object({
    key: requiredTrimmedString("key").describe("公告唯一 key（^[a-zA-Z0-9._:/-]{1,64}$，按 key 幂等覆盖更新）"),
    title: z.string().optional().describe("公告标题（发布/更新必填，最多 120 字符）"),
    body: z.string().optional().describe("公告正文（发布/更新必填，最多 1500 字符；长文档请写黑板并用 blackboardRefs 引用）"),
    pinnedForNewBots: z.boolean().optional().describe("可选：是否为新人常驻必读信（默认 false；每项目活跃上限 5 条）"),
    blackboardRefs: z.array(z.string()).optional().describe("可选：关联的项目共享黑板 key 列表"),
    expiresAt: z.string().nullable().optional().describe("可选：过期时间（ISO 8601 字符串，传 null 清除过期时间）"),
    scope: z
      .enum(["global", "dept"] as const)
      .optional()
      .describe("可选：公告作用范围（global=项目全局公告，默认；dept=仅本 L1 汇报树部门公告，拥有独立 5 条置顶/20 条活跃配额且仅注入本部门成员）"),
    autoWake: z.boolean().optional().describe("可选：是否立即异步唤醒目标范围内其他已启用 Bot（默认 false 静默入箱，仅紧急变更传 true；dept 仅唤醒本部门成员）"),
    delete: z.boolean().optional().describe("可选：为 true 时按 key 下架该公告"),
  }),
});

export const SEND_MESSAGE_TOOL: BotMcpToolDefinition = SEND_MESSAGE_ZOD.definition;
export const WAIT_MAILBOX_TOOL: BotMcpToolDefinition = WAIT_MAILBOX_ZOD.definition;
export const CHECK_MAILBOX_TOOL: BotMcpToolDefinition = CHECK_MAILBOX_ZOD.definition;
export const GET_ORG_CHART_TOOL: BotMcpToolDefinition = GET_ORG_CHART_ZOD.definition;
export const LIST_TEAM_TASKS_TOOL: BotMcpToolDefinition = LIST_TEAM_TASKS_ZOD.definition;
export const UPDATE_TASK_STATUS_TOOL: BotMcpToolDefinition = UPDATE_TASK_STATUS_ZOD.definition;
export const CREATE_TEAM_TASK_TOOL: BotMcpToolDefinition = CREATE_TEAM_TASK_ZOD.definition;
export const RECRUIT_AGENT_TOOL: BotMcpToolDefinition = RECRUIT_AGENT_ZOD.definition;
export const ASSIGN_TEAM_ROLE_TOOL: BotMcpToolDefinition = ASSIGN_TEAM_ROLE_ZOD.definition;
export const PUBLISH_ANNOUNCEMENT_TOOL: BotMcpToolDefinition = PUBLISH_ANNOUNCEMENT_ZOD.definition;

export const HUB_SWARM_MAILBOX_GROUP: BotToolGroup = {
  id: "hub-swarm",
  label: "三层层级蜂群与异步邮箱总线",
  alwaysEnabled: true,
  listTools: (ctx) => {
    const self = ctx.manager.store.getBot(ctx.botId);
    const tier: BotRoleTier = self?.tier ?? "worker";
    const base = [
      SEND_MESSAGE_TOOL,
      CHECK_MAILBOX_TOOL,
      GET_ORG_CHART_TOOL,
      LIST_TEAM_TASKS_TOOL,
      UPDATE_TASK_STATUS_TOOL,
    ];
    if (tier === "lead") {
      return [...base, WAIT_MAILBOX_TOOL, CREATE_TEAM_TASK_TOOL];
    }
    if (tier === "leader") {
      return [
        ...base,
        WAIT_MAILBOX_TOOL,
        CREATE_TEAM_TASK_TOOL,
        RECRUIT_AGENT_TOOL,
        ASSIGN_TEAM_ROLE_TOOL,
        PUBLISH_ANNOUNCEMENT_TOOL,
      ];
    }
    return base;
  },
  async callTool(ctx, name, args) {
    const swarmToolNames = new Set([
      "send_message",
      "wait_mailbox",
      "check_mailbox",
      "get_org_chart",
      "list_team_tasks",
      "update_task_status",
      "create_team_task",
      "recruit_agent",
      "assign_team_role",
      "publish_announcement",
    ]);
    if (!swarmToolNames.has(name)) {
      return null;
    }

    const lockedCheck = ctx.isHubLocked ?? isLocked;
    const callerWorkspaceId = ctx.manager.store.getBot(ctx.botId)?.workspaceId;

    if (name === "get_org_chart") {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(ctx.manager.getOrgChart(callerWorkspaceId), null, 2),
          },
        ],
      };
    }

    if (name === "send_message") {
      if (lockedCheck()) {
        return { isError: true, content: [{ type: "text", text: "Hub 已锁定，禁止发送跨 Bot 邮件" }] };
      }
      const parsed = SEND_MESSAGE_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      const { to, body, kind, deliveryMode, subject, taskId, guidedDirs, autoWake } = parsed.data;
      try {
        const result = ctx.manager.sendMailboxMessage({
          fromBotId: ctx.botId,
          to,
          kind: kind ?? "notice",
          deliveryMode,
          subject,
          body,
          taskId,
          guidedDirs: cleanDirList(guidedDirs),
          autoWake,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `邮件发送失败: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    }

    if (name === "wait_mailbox") {
      const parsed = WAIT_MAILBOX_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const res = await ctx.manager.waitForMailboxMessages(ctx.botId, {
          taskIds: parsed.data.taskIds,
          fromBots: parsed.data.fromBots,
          timeoutMs: parsed.data.timeoutMs,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        };
      } catch (err) {
        if (err instanceof AppError) {
          return {
            isError: true,
            content: [{ type: "text", text: `等待邮箱失败: [${err.status} ${err.code}] ${err.message}` }],
          };
        }
        return {
          isError: true,
          content: [{ type: "text", text: `等待邮箱失败: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    }

    if (name === "check_mailbox") {
      const parsed = CHECK_MAILBOX_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      const status = parsed.data.status ?? "all";
      const limit = parsed.data.limit !== undefined ? Math.floor(parsed.data.limit) : 20;
      const markAsRead = parsed.data.markAsRead !== false;

      try {
        const selfBot = ctx.manager.store.getBot(ctx.botId);
        const messages = ctx.manager.store.listMailboxMessages(ctx.botId, { status, limit });
        if (markAsRead && messages.some((m) => m.status === "unread")) {
          ctx.manager.store.consumeUnreadMailbox(
            ctx.botId,
            messages.filter((m) => m.status === "unread").map((m) => m.id),
          );
        }
        const botDeptLeaderId = selfBot
          ? resolveDepartmentLeaderId(ctx.manager.store, selfBot.workspaceId, ctx.botId)
          : undefined;
        const unreadAnnouncements = selfBot
          ? markAsRead
            ? ctx.manager.announcements.consumeUnreadForBot(
                selfBot.workspaceId,
                ctx.botId,
                selfBot.createdAt,
                botDeptLeaderId,
              )
            : ctx.manager.announcements.peekUnreadForBot(
                selfBot.workspaceId,
                ctx.botId,
                selfBot.createdAt,
                botDeptLeaderId,
              )
          : [];
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  unreadRemaining: ctx.manager.store.countUnreadMailbox(ctx.botId),
                  messages,
                  unreadAnnouncements,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `读取邮箱失败: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    }

    if (name === "list_team_tasks") {
      const parsed = LIST_TEAM_TASKS_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      const rawAssignee = (parsed.data.assigneeBotId ?? "").trim();
      const assigneeBotId = rawAssignee === "me" ? ctx.botId : rawAssignee || undefined;
      const tasks = ctx.manager.store.listSwarmTasks({
        workspaceId: callerWorkspaceId,
        assigneeBotId,
        status: parsed.data.status,
      });
      return {
        content: [{ type: "text", text: JSON.stringify({ tasks }, null, 2) }],
      };
    }

    if (name === "update_task_status") {
      if (lockedCheck()) {
        return { isError: true, content: [{ type: "text", text: "Hub 已锁定，禁止更新任务状态" }] };
      }
      const parsed = UPDATE_TASK_STATUS_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const task = ctx.manager.updateTeamTask(
          parsed.data.taskId,
          {
            status: parsed.data.status,
            resultSummary: parsed.data.resultSummary,
          },
          callerWorkspaceId,
          ctx.botId,
        );
        return { content: [{ type: "text", text: JSON.stringify({ task }, null, 2) }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `更新任务失败: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    }

    if (name === "create_team_task") {
      if (lockedCheck()) {
        return { isError: true, content: [{ type: "text", text: "Hub 已锁定，禁止创建派单任务" }] };
      }
      const parsed = CREATE_TEAM_TASK_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const res = await ctx.manager.createTeamTaskAsync(ctx.botId, {
          title: parsed.data.title,
          description: parsed.data.description,
          acceptance: parsed.data.acceptance,
          tableRef: parsed.data.tableRef,
          assignee: parsed.data.assignee,
          parentTaskId: parsed.data.parentTaskId,
          blockedBy: parsed.data.blockedBy,
          guidedDirs: cleanDirList(parsed.data.guidedDirs),
          notifyAssignee: parsed.data.notifyAssignee ?? true,
          isolation: parsed.data.isolation,
          branchName: parsed.data.branchName,
          baseBranch: parsed.data.baseBranch,
        });
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `创建团队任务失败: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    }

    if (name === "recruit_agent") {
      if (lockedCheck()) {
        return { isError: true, content: [{ type: "text", text: "Hub 已锁定，禁止招募创建新 Agent" }] };
      }
      const parsed = RECRUIT_AGENT_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const created = await ctx.manager.recruitAgentStaff(ctx.botId, {
          name: parsed.data.name,
          tier: parsed.data.tier,
          roleTitle: parsed.data.roleTitle,
          description: parsed.data.description,
          reportsTo: parsed.data.reportsTo,
          framework: parsed.data.framework,
          guidedDirs: cleanDirList(parsed.data.guidedDirs),
          nodeKey: parsed.data.nodeKey,
          command: parsed.data.command,
          args: parsed.data.args,
          model: parsed.data.model,
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  recruited: true,
                  botId: created.bot.id,
                  name: created.bot.name,
                  tier: created.bot.tier,
                  roleTitle: created.bot.roleTitle,
                  reportsTo: created.bot.reportsTo,
                  status: created.runtime.status,
                  guidedDirs: created.selectedDirs,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `招募 Agent 失败: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    }

    if (name === "assign_team_role") {
      if (lockedCheck()) {
        return { isError: true, content: [{ type: "text", text: "Hub 已锁定，禁止调整组织角色" }] };
      }
      const parsed = ASSIGN_TEAM_ROLE_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      try {
        const updated = await ctx.manager.assignTeamRole(ctx.botId, {
          targetBotId: parsed.data.targetBotId,
          tier: parsed.data.tier,
          reportsTo: parsed.data.reportsTo,
          roleTitle: parsed.data.roleTitle,
          name: parsed.data.name,
          description: parsed.data.description,
          enabled: parsed.data.enabled,
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  updated: true,
                  botId: updated.bot.id,
                  name: updated.bot.name,
                  enabled: updated.bot.enabled,
                  status: updated.runtime.status,
                  ...(updated.runtime.lastError ? { lastError: updated.runtime.lastError } : {}),
                  tier: updated.bot.tier,
                  roleTitle: updated.bot.roleTitle ?? null,
                  description: updated.bot.description,
                  reportsTo: updated.bot.reportsTo ?? null,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `调整团队角色失败: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    }

    if (name === "publish_announcement") {
      if (lockedCheck()) {
        return {
          isError: true,
          content: [{ type: "text", text: "发布项目公告失败: [423 HUB_LOCKED] Hub 已锁定，禁止发布或下架项目全局公告" }],
        };
      }
      const parsed = PUBLISH_ANNOUNCEMENT_ZOD.parseArgs(args);
      if (!parsed.ok) return parsed.error;
      const selfBot = ctx.manager.store.getBot(ctx.botId);
      if (!selfBot) {
        return {
          isError: true,
          content: [{ type: "text", text: `发布项目公告失败: Bot 不存在 (${ctx.botId})` }],
        };
      }
      if (selfBot.tier !== "leader") {
        return {
          isError: true,
          content: [{ type: "text", text: "发布项目公告失败: [403 FORBIDDEN] 仅 L1 领导人（leader）可发布或下架项目全局公告" }],
        };
      }
      try {
        if (parsed.data.delete === true) {
          const removed = ctx.manager.deleteWorkspaceAnnouncement({
            workspaceId: selfBot.workspaceId,
            key: parsed.data.key,
            callerBotId: ctx.botId,
          });
          return {
            content: [{ type: "text", text: JSON.stringify(removed, null, 2) }],
          };
        }
        const result = ctx.manager.publishWorkspaceAnnouncement({
          workspaceId: selfBot.workspaceId,
          key: parsed.data.key,
          title: parsed.data.title ?? "",
          body: parsed.data.body ?? "",
          pinnedForNewBots: parsed.data.pinnedForNewBots,
          blackboardRefs: parsed.data.blackboardRefs,
          expiresAt: parsed.data.expiresAt,
          scope: parsed.data.scope,
          autoWake: parsed.data.autoWake ?? false,
          callerBotId: ctx.botId,
          callerName: selfBot.name,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        if (err instanceof AppError) {
          return {
            isError: true,
            content: [{ type: "text", text: `发布项目公告失败: [${err.status} ${err.code}] ${err.message}` }],
          };
        }
        return {
          isError: true,
          content: [{ type: "text", text: `发布项目公告失败: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    }

    return null;
  },
};
