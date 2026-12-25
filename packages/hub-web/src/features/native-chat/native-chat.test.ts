import { describe, expect, it } from "bun:test";
import type { BotMessage } from "../bots/catalog";
import { EMPTY_STREAM } from "../bots/useBotsStore";
import {
  deriveActiveTurnLine,
  describeSettledTurnHeadline,
  formatTurnDurationMs,
  formatTurnDurationSeconds,
  isNearBottom,
  partitionBotMessage,
} from "./autoscroll";
import {
  repairTrailingStreamingMarkdown,
  splitStreamingMarkdownBlocks,
  UNSETTLED_BLOCKS,
} from "./markdownBlocks";

describe("markdownBlocks (Orca incremental top-level block splitter + remend)", () => {
  it("reuses settled prefix blocks by identity when streaming appends to tail", () => {
    const p1 = "# 标题一\n\n第一段已完成内容。\n\n第二段也已完成。\n\n第三段开始";
    const split1 = splitStreamingMarkdownBlocks(p1);
    expect(split1.whole).toBe(false);
    expect(split1.blocks.length).toBeGreaterThan(UNSETTLED_BLOCKS);

    const p2 = `${p1}继续流式吐字中`;
    const split2 = splitStreamingMarkdownBlocks(p2, split1);
    expect(split2.whole).toBe(false);
    // Settled prefix blocks keep exact object identity so React.memo skips them
    const settledCount = split1.blocks.length - UNSETTLED_BLOCKS;
    for (let i = 0; i < settledCount; i++) {
      expect(split2.blocks[i]).toBe(split1.blocks[i]);
    }
    expect(split2.blocks.at(-1)?.text).toContain("继续流式吐字中");
  });

  it("repairs unclosed inline bold / code / link syntax on trailing streaming chunk", () => {
    const incompleteBold = "正在分析 **核心模块";
    const repaired = repairTrailingStreamingMarkdown(incompleteBold);
    expect(repaired).toContain("**核心模块**");

    const incompleteFence = "```ts\nconst x = 1;";
    const repairedFence = repairTrailingStreamingMarkdown(incompleteFence);
    expect(repairedFence).toContain("const x = 1;");
  });

  it("falls back to whole-document mode when link definitions span blocks", () => {
    const src = "请参考 [文档][ref]\n\n中间段落\n\n[ref]: https://example.com";
    const split = splitStreamingMarkdownBlocks(src);
    expect(split.whole).toBe(true);
    expect(split.blocks).toHaveLength(1);
  });
});

describe("autoscroll, duration formatting, turn status priority & block folding", () => {
  it("computes near-bottom scroll threshold and formats Orca durations accurately", () => {
    expect(isNearBottom(960, 500, 1500)).toBe(true); // 40px from bottom <= 48px
    expect(isNearBottom(800, 500, 1500)).toBe(false); // 200px from bottom > 48px

    expect(formatTurnDurationSeconds(48)).toBe("48s");
    expect(formatTurnDurationSeconds(90)).toBe("1m 30s");
    expect(formatTurnDurationSeconds(3665)).toBe("1h 1m 5s");
    expect(formatTurnDurationMs(400)).toBe("<1s");
    expect(formatTurnDurationMs(48_200)).toBe("48s");
  });

  it("applies Orca priority ladder on live turn activity line (stopping > tool > slow wait > thinking > waiting)", () => {
    const stopping = deriveActiveTurnLine(
      { ...EMPTY_STREAM, isStreaming: true, stopping: true },
      35,
    );
    expect(stopping.label).toContain("正在停止");
    expect(stopping.tone).toBe("warn");

    const runningTool = deriveActiveTurnLine(
      {
        ...EMPTY_STREAM,
        isStreaming: true,
        tools: [{ toolId: "t1", name: "scout_run", status: "running", summary: "3 路并行快筛" }],
      },
      20,
    );
    expect(runningTool.label).toContain("scout_run");
    expect(runningTool.label).toContain("3 路并行快筛");

    const slow15 = deriveActiveTurnLine({ ...EMPTY_STREAM, isStreaming: true }, 18);
    expect(slow15.tone).toBe("blue");
    expect(slow15.showStopButton).toBe(false);

    const slow30 = deriveActiveTurnLine({ ...EMPTY_STREAM, isStreaming: true }, 34);
    expect(slow30.tone).toBe("warn");
    expect(slow30.showStopButton).toBe(true);
  });

  it("folds interleaved reasoning, tool calls, and pre-final notes into workSteps while preserving final prose", () => {
    const modernMsg: BotMessage = {
      id: "m1",
      role: "bot",
      text: "先看下目录。全部修复完成。",
      time: "21:15",
      turnMeta: {
        startedAt: 1000,
        completedAt: 49_000,
        durationMs: 48_000,
        verdict: "completed",
      },
      blocks: [
        { type: "reasoning", text: "定位问题文件", startedAt: 1000, completedAt: 5000 },
        { type: "text", text: "先看下目录。" },
        { type: "tool", toolId: "t1", name: "read_file", status: "done", durationMs: 300 },
        { type: "text", text: "全部修复完成。" },
      ],
    };

    const part = partitionBotMessage(modernMsg);
    expect(part.hasWorkSteps).toBe(true);
    expect(part.toolCount).toBe(1);
    expect(part.workSteps.map((s) => s.kind)).toEqual(["reasoning", "note", "tool"]);
    expect(part.answerText).toBe("全部修复完成。");
    expect(describeSettledTurnHeadline(part)).toBe("已处理 48s");

    // Legacy message without `blocks` / `turnMeta` remains backward compatible
    const legacyMsg: BotMessage = {
      id: "m-old",
      role: "bot",
      text: "旧格式回复",
      reasoning: "旧思考",
      tools: [{ toolId: "t-old", name: "bash", status: "done" }],
      time: "20:00",
    };
    const legacyPart = partitionBotMessage(legacyMsg);
    expect(legacyPart.hasWorkSteps).toBe(true);
    expect(legacyPart.toolCount).toBe(1);
    expect(legacyPart.answerText).toBe("旧格式回复");
    expect(describeSettledTurnHeadline(legacyPart)).toBe("已执行 1 项工具调用");
  });
});
