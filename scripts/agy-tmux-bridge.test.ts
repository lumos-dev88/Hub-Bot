import { describe, expect, it } from "bun:test";
import { collapseSingleLine, formatPromptForTmux, parseArgs } from "./agy-tmux-bridge.ts";

describe("agy-tmux-bridge", () => {
  it("parses CLI flags and defaults", () => {
    const res = parseArgs(["--target", "work:0.1", "--channels", "wechat, feishu", "--dry-run"], {});
    expect(res).toEqual({
      target: "work:0.1",
      channels: ["wechat", "feishu"],
      instanceId: "agy-tmux-work_0_1",
      hubUrl: "http://localhost:9900",
      dryRun: true,
    });
  });

  it("collapses multiline content into a single line", () => {
    expect(collapseSingleLine("第一行\r\n第二行\n\t第三行")).toBe("第一行 | 第二行 | 第三行");
  });

  it("formats wechat inbound message for agy tmux", () => {
    const prompt = formatPromptForTmux({
      type: "message",
      channel: "wechat",
      from: "张三",
      fromId: "wx_user_1",
      content: "帮我看下\n当前目录",
    });
    expect(prompt).toBe(
      '[wechat 来自 张三 | sender_id=wx_user_1] 帮我看下 | 当前目录 — 处理后请用 hub_reply(channel="wechat", to="wx_user_1", text="...") 回复。',
    );
  });

  it("ignores non-message types and devtailor cancel", () => {
    expect(formatPromptForTmux({ type: "history", content: "hi" })).toBeNull();
    expect(
      formatPromptForTmux({
        type: "message",
        channel: "devtailor",
        content: "cancel",
        raw: { kind: "cancel", turn_id: "abc" },
      }),
    ).toBeNull();
  });
});
