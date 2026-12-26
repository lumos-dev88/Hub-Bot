import { describe, expect, test } from "bun:test";
import {
  changedFileStatusMeta,
  formatByteSize,
  formatGitEngineLabel,
  parseDiffLines,
} from "./diff";

describe("diff & gitEngine helpers", () => {
  test("parseDiffLines classifies meta, hunk, add, del, context lines and tracks line numbers", () => {
    const sample = [
      "diff --git a/src/app.ts b/src/app.ts",
      "index 1111111..2222222 100644",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -10,4 +10,5 @@ export function run() {",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
      "+const c = 4;",
      " return a + b;",
      "",
    ].join("\n");

    const lines = parseDiffLines(sample);
    expect(lines).toHaveLength(10);
    expect(lines[0]?.kind).toBe("meta");
    expect(lines[2]?.kind).toBe("meta");
    expect(lines[3]?.kind).toBe("meta");
    expect(lines[4]?.kind).toBe("hunk");

    expect(lines[5]).toMatchObject({
      kind: "context",
      oldLine: 10,
      newLine: 10,
      text: " const a = 1;",
    });
    expect(lines[6]).toMatchObject({
      kind: "del",
      oldLine: 11,
      text: "-const b = 2;",
    });
    expect(lines[6]?.newLine).toBeUndefined();
    expect(lines[7]).toMatchObject({
      kind: "add",
      newLine: 11,
      text: "+const b = 3;",
    });
    expect(lines[7]?.oldLine).toBeUndefined();
    expect(lines[8]).toMatchObject({
      kind: "add",
      newLine: 12,
      text: "+const c = 4;",
    });
    expect(lines[9]).toMatchObject({
      kind: "context",
      oldLine: 12,
      newLine: 13,
      text: " return a + b;",
    });
  });

  test("parseDiffLines handles empty string and CRLF newlines", () => {
    expect(parseDiffLines("")).toEqual([]);
    const lines = parseDiffLines("--- /dev/null\r\n+++ b/a.txt\r\n@@ -0,0 +1,1 @@\r\n+hello\r\n");
    expect(lines.map((l) => l.kind)).toEqual(["meta", "meta", "hunk", "add"]);
    expect(lines[3]?.newLine).toBe(1);
    expect(lines[3]?.text).toBe("+hello");
  });

  test("formatGitEngineLabel formats system and builtin engines", () => {
    expect(formatGitEngineLabel(undefined)).toBe("—");
    expect(
      formatGitEngineLabel({ mode: "system", systemAvailable: true, version: "2.49.0" }),
    ).toBe("系统 Git (2.49.0)");
    expect(
      formatGitEngineLabel({ mode: "system", systemAvailable: true }),
    ).toBe("系统 Git");
    expect(
      formatGitEngineLabel({ mode: "builtin", systemAvailable: false }),
    ).toBe("内置 go-git");
  });

  test("formatByteSize and changedFileStatusMeta return expected labels", () => {
    expect(formatByteSize(undefined)).toBe("");
    expect(formatByteSize(512)).toBe("512 B");
    expect(formatByteSize(2048)).toBe("2.0 KB");
    expect(formatByteSize(15 * 1024)).toBe("15 KB");
    expect(formatByteSize(2.5 * 1024 * 1024)).toBe("2.5 MB");

    expect(changedFileStatusMeta("added")).toEqual({
      code: "A",
      label: "新增",
      tone: "add",
    });
    expect(changedFileStatusMeta("untracked")).toEqual({
      code: "U",
      label: "未跟踪",
      tone: "add",
    });
    expect(changedFileStatusMeta("modified")).toEqual({
      code: "M",
      label: "已修改",
      tone: "mod",
    });
    expect(changedFileStatusMeta("deleted")).toEqual({
      code: "D",
      label: "已删除",
      tone: "del",
    });
    expect(changedFileStatusMeta("renamed")).toEqual({
      code: "R",
      label: "重命名",
      tone: "warn",
    });
  });
});
