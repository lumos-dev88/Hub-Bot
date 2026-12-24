import { describe, expect, it } from "bun:test";
import { AppError } from "./http.js";
import {
  AgentFrameworkSchema,
  BotFrameworkConfigSchema,
  defineZodMcpTool,
  nullishToUndefined,
  parseBodyWithSchema,
  requiredTrimmedString,
  toMcpInputSchema,
  z,
} from "./schema.js";

describe("Zod v4 schema bridge (HTTP AppError & MCP JSON Schema)", () => {
  it("generates clean MCP inputSchema without $schema, ~standard, or functions", () => {
    const tool = defineZodMcpTool({
      name: "send_message",
      description: "Send async message",
      schema: z.object({
        to: requiredTrimmedString("to").describe("收件方 ID 或名称"),
        body: requiredTrimmedString("body").describe("消息正文"),
        autoWake: z.boolean().optional().describe("是否自动唤醒"),
      }),
    });

    const schema = tool.definition.inputSchema;
    expect(schema.$schema).toBeUndefined();
    expect(schema["~standard"]).toBeUndefined();
    expect(schema.additionalProperties).toBeUndefined();
    expect(schema.type).toBe("object");
    expect(schema.required).toEqual(["to", "body"]);
    expect((schema.properties as Record<string, { description?: string }>).to?.description).toBe(
      "收件方 ID 或名称",
    );

    // Valid arguments parse & trim cleanly
    const ok = tool.parseArgs({ to: "  ops-后端  ", body: "  请同步契约  " });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.data).toEqual({ to: "ops-后端", body: "请同步契约", autoWake: undefined });
    }

    // Invalid arguments return structured MCP isError result
    const bad = tool.parseArgs({ to: "   ", body: "" });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error.isError).toBe(true);
      expect(bad.error.content[0]?.text).toContain("to 不能为空");
    }
  });

  it("maps HTTP request validation failures to 400 VALIDATION_ERROR AppError with field & issues", async () => {
    const CreateBotBodySchema = z.object({
      name: requiredTrimmedString("Bot 名称"),
      framework: AgentFrameworkSchema,
      description: nullishToUndefined(z.string()),
      frameworkConfig: nullishToUndefined(BotFrameworkConfigSchema),
    });

    // 1. Valid payload including null optional fields
    const okReq = new Request("http://127.0.0.1/api/bots", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "  架构师  ",
        framework: "antigravity",
        description: null,
        frameworkConfig: { workingDir: "~/代码", approvalMode: null },
      }),
    });
    const parsed = await parseBodyWithSchema(okReq, CreateBotBodySchema);
    expect(parsed).toEqual({
      name: "架构师",
      framework: "antigravity",
      description: undefined,
      frameworkConfig: { workingDir: "~/代码" },
    });

    // 2. Invalid enum field -> AppError 400 VALIDATION_ERROR with details.field === "framework"
    const badReq = new Request("http://127.0.0.1/api/bots", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "测试", framework: "invalid-fw" }),
    });
    let caught: unknown;
    try {
      await parseBodyWithSchema(badReq, CreateBotBodySchema);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppError);
    const appErr = caught as AppError;
    expect(appErr.status).toBe(400);
    expect(appErr.code).toBe("VALIDATION_ERROR");
    expect((appErr.details as { field?: string })?.field).toBe("framework");

    // 3. Malformed JSON -> preserves 400 INVALID_JSON
    const invalidJsonReq = new Request("http://127.0.0.1/api/bots", {
      method: "POST",
      body: "{broken-json",
    });
    await expect(parseBodyWithSchema(invalidJsonReq, CreateBotBodySchema)).rejects.toMatchObject({
      status: 400,
      code: "INVALID_JSON",
    });

    // Also verify empty object schema produces valid MCP object schema
    expect(toMcpInputSchema(z.object({}))).toEqual({
      type: "object",
      properties: {},
    });
  });
});
