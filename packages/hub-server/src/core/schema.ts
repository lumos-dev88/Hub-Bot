/**
 * Hub-Bot — Unified Zod v4 Schema Validation & MCP JSON-Schema Bridge
 *
 * Single source of truth for:
 *   1. HTTP REST request body validation -> `AppError(400, "VALIDATION_ERROR", msg, { field, issues })`
 *   2. Streamable HTTP MCP tool `inputSchema` generation (`z.toJSONSchema`) + runtime `args` parsing
 */

import { z } from "zod";
import { AppError, parseJsonObject } from "./http.js";
import type {
  ActionItemCategory,
  ActionItemReplyChannel,
  ActionItemStatus,
  AgentFrameworkId,
  BotChannelType,
  BotFrameworkConfig,
  BotRoleTier,
  DirectChatPolicy,
  GroupMessageKind,
  MailboxMessageKind,
  SwarmTaskStatus,
  TimerKind,
  TimerRepeatRule,
  TimerScope,
  TimerStatus,
  TodoQuadrant,
  TodoScope,
  TodoSource,
  TodoStatus,
  WorkspaceGitSyncConfig,
} from "../bots/types.js";
import type {
  McpMountMode,
  McpServerScope,
  McpTransportType,
} from "../mcp/registry-store.js";

export { z };

// ── Shared Domain Enum & Config Schemas ─────────────────────────────────────

export const AgentFrameworkSchema = z.enum(
  ["antigravity", "claude-code", "codex", "opencode", "custom"] as const satisfies readonly AgentFrameworkId[],
  { error: "不支持的 Agent 框架" },
);

export const BotRoleTierSchema = z.enum(
  ["leader", "lead", "worker"] as const satisfies readonly BotRoleTier[],
  { error: "不支持的组织层级（仅支持 leader / lead / worker）" },
);

export const RecruitTierSchema = z.enum(["lead", "worker"] as const, {
  error: "recruit 仅支持创建 lead 或 worker",
});

export const BotChannelTypeSchema = z.enum(
  ["wechat", "dingtalk", "feishu", "devtailor"] as const satisfies readonly BotChannelType[],
  { error: "不支持的渠道类型" },
);

export const MailboxMessageKindSchema = z.enum(
  ["assign", "report", "ask", "notice", "proposal"] as const satisfies readonly MailboxMessageKind[],
  { error: "非法的邮件类型" },
);

export const GroupMessageKindSchema = z.enum(
  ["update", "decision", "question", "notice", "discussion"] as const satisfies readonly GroupMessageKind[],
  { error: "非法的群消息类型（仅支持 update / decision / question / notice / discussion）" },
);

export const DirectChatPolicySchema = z.enum(
  ["report_first", "direct_execute"] as const satisfies readonly DirectChatPolicy[],
  { error: "非法的直聊同步策略（仅支持 report_first 或 direct_execute）" },
);

export const SwarmTaskStatusSchema = z.enum(
  ["pending", "in_progress", "review", "completed", "blocked"] as const satisfies readonly SwarmTaskStatus[],
  { error: "非法的任务状态" },
);

export const TimerScopeSchema = z.enum(
  ["personal", "workspace"] as const satisfies readonly TimerScope[],
  { error: "非法的作用域（仅支持 personal / workspace）" },
);

export const TimerKindSchema = z.enum(
  ["notify_user", "wake_bot"] as const satisfies readonly TimerKind[],
  { error: "非法的定时任务类型（仅支持 notify_user / wake_bot）" },
);

export const TimerRepeatRuleSchema = z.enum(
  ["none", "daily", "weekdays", "weekly"] as const satisfies readonly TimerRepeatRule[],
  { error: "非法的重复规则（仅支持 none / daily / weekdays / weekly）" },
);

export const TimerStatusSchema = z.enum(
  ["scheduled", "firing", "completed", "cancelled", "expired", "failed"] as const satisfies readonly TimerStatus[],
  { error: "非法的定时任务状态" },
);

export const ActionItemCategorySchema = z.enum(
  ["decision", "review", "notice"] as const satisfies readonly ActionItemCategory[],
  { error: "非法的待处理分类（仅支持 decision / review / notice）" },
);

export const ActionItemStatusSchema = z.enum(
  ["unread", "read", "archived"] as const satisfies readonly ActionItemStatus[],
  { error: "非法的待处理状态（仅支持 unread / read / archived）" },
);

export const ActionItemReplyChannelSchema = z.enum(
  ["desktop", "wechat", "bot"] as const satisfies readonly ActionItemReplyChannel[],
  { error: "非法的回复通道（仅支持 desktop / wechat / bot）" },
);

export const TodoScopeSchema = z.enum(
  ["personal", "workspace"] as const satisfies readonly TodoScope[],
  { error: "非法的清单作用域（仅支持 personal / workspace）" },
);

export const TodoStatusSchema = z.enum(
  ["open", "done"] as const satisfies readonly TodoStatus[],
  { error: "非法的清单状态（仅支持 open / done）" },
);

export const TodoSourceSchema = z.enum(
  ["desktop", "wechat", "bot", "system"] as const satisfies readonly TodoSource[],
  { error: "非法的清单来源（仅支持 desktop / wechat / bot / system）" },
);

export const TodoQuadrantSchema = z.enum(
  ["q1_do_now", "q2_schedule", "q3_delegated", "q4_later"] as const satisfies readonly TodoQuadrant[],
  { error: "非法的四象限标识" },
);

export const TodoStepInputSchema = z.object({
  id: z.string({ error: "步骤 id 必须是字符串" }).trim().min(1).optional(),
  title: z.string({ error: "步骤标题不能为空" }).trim().min(1, "步骤标题不能为空"),
  done: z.boolean({ error: "步骤 done 必须是布尔值" }).optional(),
});

export const McpTransportSchema = z.enum(
  ["http", "stdio"] as const satisfies readonly McpTransportType[],
  { error: "不支持的 MCP 传输协议（仅支持 http 或 stdio）" },
);

export const McpServerScopeSchema = z.enum(
  ["global", "workspace"] as const satisfies readonly McpServerScope[],
  { error: "不支持的 MCP 作用域（仅支持 global 或 workspace）" },
);

export const McpMountModeSchema = z.enum(
  ["selected", "all"] as const satisfies readonly McpMountMode[],
  { error: "不支持的 MCP 挂载模式（仅支持 selected 或 all）" },
);

export const McpServerIdsSchema = z.array(
  z.string({ error: "mcpServerIds 元素必须是字符串" }).trim().min(1, "mcpServerIds 元素不能为空"),
  { error: "字段 mcpServerIds 必须是字符串数组" },
);

export const WorkspaceGitSyncConfigSchema: z.ZodType<WorkspaceGitSyncConfig> = z
  .object(
    {
      mode: z.enum(["internal", "external"] as const, {
        error: "gitSync.mode 仅支持 internal 或 external",
      }),
      repoName: nullishToUndefined(z.string({ error: "字段 gitSync.repoName 必须是字符串" })),
      repoUrl: nullishToUndefined(z.string({ error: "字段 gitSync.repoUrl 必须是字符串" })),
      defaultBranch: nullishToUndefined(
        z.string({ error: "字段 gitSync.defaultBranch 必须是字符串" }),
      ),
    },
    { error: "gitSync 必须是 JSON 对象" },
  )
  .transform((obj): WorkspaceGitSyncConfig => {
    const out: WorkspaceGitSyncConfig = { mode: obj.mode };
    if (obj.repoName?.trim()) out.repoName = obj.repoName.trim();
    if (obj.repoUrl?.trim()) out.repoUrl = obj.repoUrl.trim();
    if (obj.defaultBranch?.trim()) out.defaultBranch = obj.defaultBranch.trim();
    return out;
  });

/**
 * Helper for HTTP JSON fields where clients may send `null` to mean "omitted".
 */
export function nullishToUndefined<T extends z.ZodType>(inner: T) {
  return inner.nullish().transform((v) => (v === null ? undefined : v));
}

export function requiredTrimmedString(label: string) {
  return z
    .string({ error: `${label} 不能为空` })
    .trim()
    .min(1, `${label} 不能为空`);
}

export const BotFrameworkConfigSchema: z.ZodType<BotFrameworkConfig> = z
  .object(
    {
      workingDir: nullishToUndefined(z.string({ error: "字段 workingDir 必须是字符串" })),
      model: nullishToUndefined(z.string({ error: "字段 model 必须是字符串" })),
      skipPermissions: nullishToUndefined(z.boolean({ error: "字段 skipPermissions 必须是布尔值" })),
      approvalMode: nullishToUndefined(
        z.enum(["ask", "auto"] as const, { error: "不支持的 approvalMode（仅支持 ask 或 auto）" }),
      ),
      endpointOrCommand: nullishToUndefined(z.string({ error: "字段 endpointOrCommand 必须是字符串" })),
    },
    { error: "frameworkConfig 必须是 JSON 对象" },
  )
  .transform((obj): BotFrameworkConfig => {
    const out: BotFrameworkConfig = {};
    if (obj.workingDir !== undefined) out.workingDir = obj.workingDir;
    if (obj.model !== undefined) out.model = obj.model;
    if (obj.skipPermissions !== undefined) out.skipPermissions = obj.skipPermissions;
    if (obj.approvalMode !== undefined) out.approvalMode = obj.approvalMode;
    if (obj.endpointOrCommand !== undefined) out.endpointOrCommand = obj.endpointOrCommand;
    return out;
  });

// ── HTTP Request Validation Bridge (`ZodError` -> `AppError`) ───────────────

export interface ValidationIssueSummary {
  path: string;
  code: string;
  message: string;
}

export function validateWithSchema<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const parsed = schema.safeParse(value);
  if (parsed.success) {
    return parsed.data;
  }

  const issues: ValidationIssueSummary[] = parsed.error.issues.map((issue) => ({
    path: issue.path.map(String).join("."),
    code: issue.code,
    message: issue.message,
  }));
  const first = issues[0];
  const topField = parsed.error.issues[0]?.path[0];
  const field = typeof topField === "string" || typeof topField === "number" ? String(topField) : undefined;
  const message = first?.message || "请求参数校验失败";

  throw AppError.badRequest(message, "VALIDATION_ERROR", {
    ...(field ? { field } : {}),
    issues,
  });
}

export async function parseBodyWithSchema<S extends z.ZodType>(
  req: Request,
  schema: S,
): Promise<z.output<S>> {
  const rawObj = await parseJsonObject(req);
  return validateWithSchema(schema, rawObj);
}

// ── MCP JSON-Schema Generator & Tool Argument Validator ─────────────────────

function sanitizeJsonSchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(sanitizeJsonSchemaNode);
  }
  if (!node || typeof node !== "object") {
    return node;
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
    if (key === "$schema" || key === "~standard" || key === "additionalProperties") {
      continue;
    }
    if (typeof val === "function") {
      continue;
    }
    out[key] = sanitizeJsonSchemaNode(val);
  }
  return out;
}

/**
 * Converts a Zod v4 object schema into a clean MCP `inputSchema` JSON Schema object
 * (`{ type: "object", properties: ..., required?: ... }`).
 */
export function toMcpInputSchema(schema: z.ZodType): Record<string, unknown> {
  const raw = z.toJSONSchema(schema, { unrepresentable: "any" });
  return sanitizeJsonSchemaNode(raw) as Record<string, unknown>;
}

export interface ZodMcpToolSpec<S extends z.ZodType> {
  name: string;
  description: string;
  schema: S;
}

export interface ZodMcpTool<S extends z.ZodType> {
  readonly name: string;
  readonly description: string;
  readonly schema: S;
  readonly definition: {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
  };
  parseArgs(
    args: Record<string, unknown>,
  ):
    | { ok: true; data: z.output<S> }
    | {
        ok: false;
        error: {
          isError: true;
          content: Array<{ type: "text"; text: string }>;
        };
      };
}

export function defineZodMcpTool<S extends z.ZodType>(spec: ZodMcpToolSpec<S>): ZodMcpTool<S> {
  const definition = {
    name: spec.name,
    description: spec.description,
    inputSchema: toMcpInputSchema(spec.schema),
  };

  return {
    name: spec.name,
    description: spec.description,
    schema: spec.schema,
    definition,
    parseArgs(args: Record<string, unknown>) {
      const res = spec.schema.safeParse(args ?? {});
      if (res.success) {
        return { ok: true, data: res.data };
      }
      const summary = res.error.issues
        .map((issue) => {
          const p = issue.path.map(String).join(".");
          return p && !issue.message.includes(p) ? `${p}: ${issue.message}` : issue.message;
        })
        .join("; ");
      return {
        ok: false,
        error: {
          isError: true,
          content: [{ type: "text", text: summary || "工具参数校验失败" }],
        },
      };
    },
  };
}
