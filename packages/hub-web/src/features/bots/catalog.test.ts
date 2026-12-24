import { describe, expect, test } from "bun:test";
import {
  BOT_CHANNEL_TYPES,
  CHANNEL_CATALOG,
  defaultFrameworkConfig,
  formatAllowlistInput,
  formatModelLabel,
  getChannelMeta,
  getFrameworkMeta,
  isBotChannelType,
  parseAllowlistInput,
  summarizeFrameworkConfig,
  type BotConfig,
} from "./catalog";

function makeBot(framework: BotConfig["framework"]): BotConfig {
  return {
    id: `bot-${framework}`,
    name: `Bot ${framework}`,
    description: "",
    framework,
    frameworkConfig: defaultFrameworkConfig(framework),
    channels: ["devtailor"],
    status: "running",
    avatarSeed: 162,
    avatarShape: "orbit",
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    messages: [],
  };
}

describe("catalog", () => {
  test("strictly defines the four Hub-Bot per-bot channels", () => {
    expect([...BOT_CHANNEL_TYPES]).toEqual(["wechat", "dingtalk", "feishu", "devtailor"]);
    expect(CHANNEL_CATALOG.map((c) => c.id)).toEqual([
      "wechat",
      "dingtalk",
      "feishu",
      "devtailor",
    ]);
    expect(isBotChannelType("wechat")).toBe(true);
    expect(isBotChannelType("dingtalk")).toBe(true);
    expect(isBotChannelType("feishu")).toBe(true);
    expect(isBotChannelType("devtailor")).toBe(true);
    expect(isBotChannelType("homeland")).toBe(false);
    expect(isBotChannelType("telegram")).toBe(false);
    expect(isBotChannelType("imessage")).toBe(false);
    expect(getChannelMeta("dingtalk").name).toBe("钉钉");
  });

  test("resolves framework metadata and backend-aligned defaults", () => {
    expect(getFrameworkMeta("antigravity").badge).toBe("AGY");
    expect(getFrameworkMeta("claude-code").badge).toBe("CC");
    expect(getFrameworkMeta("codex").badge).toBe("CDX");
    expect(getFrameworkMeta("custom").badge).toBe("EXT");

    const allowedKeys = new Set([
      "model",
      "workingDir",
      "skipPermissions",
      "approvalMode",
      "endpointOrCommand",
    ]);
    for (const fw of ["antigravity", "claude-code", "codex", "custom"] as const) {
      const cfg = defaultFrameworkConfig(fw);
      for (const key of Object.keys(cfg)) {
        expect(allowedKeys.has(key)).toBe(true);
      }
    }
  });

  test("formats model labels and summarizes framework config concisely", () => {
    expect(formatModelLabel("antigravity", undefined)).toBe("跟随默认");
    expect(formatModelLabel("antigravity", "gemini-4-carbon-high")).toBe("Gemini Carbon (High)");
    expect(summarizeFrameworkConfig(makeBot("antigravity"))[0]).toContain("ACP");
    expect(summarizeFrameworkConfig(makeBot("claude-code"))[0]).toContain("CLI");
    expect(summarizeFrameworkConfig(makeBot("codex"))[0]).toContain("工作目录");
    expect(summarizeFrameworkConfig(makeBot("custom"))[0]).toContain("接入目标");

    const bot = makeBot("antigravity");
    bot.frameworkConfig = { ...bot.frameworkConfig, model: "gemini-4-carbon-high" };
    expect(
      summarizeFrameworkConfig(bot).some((line) => line.includes("Gemini Carbon (High)")),
    ).toBe(true);
  });

  test("parses and formats allowlist inputs cleanly", () => {
    expect(parseAllowlistInput(" user_a, user_b，user_c\nuser_a ; user_d； ")).toEqual([
      "user_a",
      "user_b",
      "user_c",
      "user_d",
    ]);
    expect(parseAllowlistInput("   \n , ")).toEqual([]);
    expect(formatAllowlistInput(["ou_1", "ou_2"])).toBe("ou_1\nou_2");
  });
});
