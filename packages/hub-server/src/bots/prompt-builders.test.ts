import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildCollabChannelInstructions,
  buildPassiveMailboxUpdatesBlock,
  buildWorkspaceScopeBlock,
  dirsOverlap,
  isFileWriteToolName,
} from "./prompt-builders.js";
import {
  appendReasoningBlock,
  appendTextBlock,
  finalizeTurnBlocks,
  upsertToolBlock,
} from "./turn-blocks.js";
import type { BotMessageBlock } from "./types.js";

describe("HUB-16 Wave 1 — prompt-builders & turn-blocks pure units", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("detects overlapping directories (including root '/', symlinks, and macOS/Win case) and file-write tool variants accurately", () => {
    expect(dirsOverlap("/tmp/a/b", "/tmp/a")).toBe(true);
    expect(dirsOverlap("/tmp/a", "/tmp/a/b")).toBe(true);
    expect(dirsOverlap("/tmp/ab", "/tmp/a")).toBe(false);
    // BUG-9: root directory '/' overlaps any absolute path
    expect(dirsOverlap("/", "/tmp/a")).toBe(true);
    expect(dirsOverlap("/tmp/a", "/")).toBe(true);

    // BUG-9: symlink canonicalization via realpathSync.native
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-dir-overlap-"));
    tempDirs.push(baseDir);
    const realTarget = path.join(baseDir, "RealRepo");
    fs.mkdirSync(realTarget, { recursive: true });
    const symlinkDir = path.join(baseDir, "LinkRepo");
    fs.symlinkSync(realTarget, symlinkDir);
    expect(dirsOverlap(realTarget, symlinkDir)).toBe(true);
    expect(dirsOverlap(path.join(symlinkDir, "sub", "future-child"), realTarget)).toBe(true);
    if (process.platform === "darwin" || process.platform === "win32") {
      expect(dirsOverlap(realTarget, path.join(baseDir, "realrepo", "src"))).toBe(true);
    }

    expect(isFileWriteToolName("edit_file")).toBe(true);
    expect(isFileWriteToolName("mcp__fs__write_file")).toBe(true);
    expect(isFileWriteToolName("tools:apply_patch")).toBe(true);
    expect(isFileWriteToolName("read_file")).toBe(false);
    expect(isFileWriteToolName("")).toBe(false);
  });

  it("formats workspace scope (with optional non-blocking soft concurrency hint) and passive mailbox blocks cleanly", () => {
    expect(buildWorkspaceScopeBlock([], false)).toBe("");
    expect(buildWorkspaceScopeBlock([], false, "hint")).toContain('mode="global"');
    expect(buildWorkspaceScopeBlock(["/tmp"], true)).toContain('mode="read_only"');
    expect(buildWorkspaceScopeBlock(["/tmp"], true, undefined, ["同事A"])).not.toContain("并发协作提示");

    const softHintBlock = buildWorkspaceScopeBlock(["/tmp/repo"], false, undefined, [
      "测试负责人",
      "回归验收测试",
    ]);
    expect(softHintBlock).toContain("并发协作提示");
    expect(softHintBlock).toContain("测试负责人、回归验收测试");
    expect(softHintBlock).toContain('isolation="worktree"');

    expect(buildPassiveMailboxUpdatesBlock([])).toBe("");
    const passive = buildPassiveMailboxUpdatesBlock([
      {
        id: "m1",
        ts: "2026-12-26T04:00:00.000Z",
        fromBotId: "b1",
        fromBotName: "hub后端",
        fromTier: "worker",
        toBotId: "b2",
        toBotName: "架构师",
        kind: "report",
        subject: "已完成",
        body: "测试全绿",
        hopCount: 1,
        status: "read",
      },
    ]);
    expect(passive).toContain('<passive_mailbox_updates count="1">');
    expect(passive).toContain("测试全绿");
  });

  it("tailors collab channel boundary instructions by role and omits them in solo workspaces", () => {
    expect(buildCollabChannelInstructions("leader", 1)).toBeUndefined();
    expect(buildCollabChannelInstructions("worker", 1)).toBeUndefined();

    const leaderGuide = buildCollabChannelInstructions("leader", 3) ?? "";
    expect(leaderGuide).toContain("协作渠道分工");
    expect(leaderGuide).toContain("send_message");
    expect(leaderGuide).toContain("post_group_message");
    expect(leaderGuide).toContain("publish_announcement");
    expect(leaderGuide).toContain("严禁群聊与私信重复双发");

    const workerGuide = buildCollabChannelInstructions("worker", 3) ?? "";
    expect(workerGuide).toContain("协作渠道分工");
    expect(workerGuide).toContain("send_message");
    expect(workerGuide).toContain("post_group_message");
    expect(workerGuide).not.toContain("publish_announcement");
  });

  it("merges consecutive reasoning/text blocks, closes reasoning on tool/text, and finalizes running tools", () => {
    const blocks: BotMessageBlock[] = [];
    appendReasoningBlock(blocks, "先思考 ", 100);
    appendReasoningBlock(blocks, "再执行", 110);
    upsertToolBlock(blocks, { toolId: "t1", name: "read_file", status: "running" }, 120);
    upsertToolBlock(blocks, { toolId: "t1", name: "read_file", status: "done", durationMs: 30 }, 150);
    upsertToolBlock(blocks, { toolId: "t2", name: "write_file", status: "running" }, 160);
    appendTextBlock(blocks, "第一句。", 170);
    appendTextBlock(blocks, "第二句。", 180);

    const finalized = finalizeTurnBlocks(blocks, "error", 200);
    expect(finalized).toHaveLength(4);
    expect(finalized[0]).toEqual({
      type: "reasoning",
      text: "先思考 再执行",
      startedAt: 100,
      completedAt: 120,
    });
    expect(finalized[1]).toEqual({
      type: "tool",
      toolId: "t1",
      name: "read_file",
      status: "done",
      durationMs: 30,
    });
    expect(finalized[2]).toEqual({
      type: "tool",
      toolId: "t2",
      name: "write_file",
      status: "error",
    });
    expect(finalized[3]).toEqual({
      type: "text",
      text: "第一句。第二句。",
    });
  });
});
