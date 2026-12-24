import { describe, expect, test } from "bun:test";
import {
  defaultFrameworkConfig,
  getFrameworkMeta,
  summarizeFrameworkConfig,
  type BotConfig,
} from "./src/bot_store";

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

describe("bot_store helpers", () => {
  test("resolves framework metadata and defaults for supported frameworks", () => {
    expect(getFrameworkMeta("antigravity").badge).toBe("AGY");
    expect(getFrameworkMeta("claude-code").badge).toBe("CC");
    expect(getFrameworkMeta("codex").badge).toBe("CDX");
    expect(defaultFrameworkConfig("antigravity").workingDir).toBeTruthy();
  });

  test("summarizes framework config concisely", () => {
    expect(summarizeFrameworkConfig(makeBot("antigravity"))[0]).toContain("ACP");
    expect(summarizeFrameworkConfig(makeBot("codex"))[0]).toContain("工作目录");
    expect(summarizeFrameworkConfig(makeBot("custom"))[0]).toContain("接入目标");

    const bot = makeBot("antigravity");
    bot.frameworkConfig = { ...bot.frameworkConfig, model: "gemini-4-carbon-high" };
    expect(summarizeFrameworkConfig(bot).some((line) => line.includes("Gemini Carbon (High)"))).toBe(true);
  });
});
