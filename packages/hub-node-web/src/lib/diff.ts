import type { ChangedFileStatus, GitEngineInfo } from "./types";

export type DiffLineKind = "meta" | "hunk" | "add" | "del" | "context";

export interface DiffLine {
  index: number;
  kind: DiffLineKind;
  text: string;
  oldLine?: number;
  newLine?: number;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * Lightweight unified diff line classifier & line-number tracker (zero dependencies).
 */
export function parseDiffLines(diff: string): DiffLine[] {
  if (!diff) return [];
  const rawLines = diff.replace(/\r\n/g, "\n").split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  let oldLine: number | null = null;
  let newLine: number | null = null;

  return rawLines.map((line, index) => {
    const hunkMatch = line.match(HUNK_HEADER_RE);
    if (hunkMatch) {
      oldLine = Number.parseInt(hunkMatch[1]!, 10);
      newLine = Number.parseInt(hunkMatch[2]!, 10);
      return { index, kind: "hunk", text: line };
    }

    if (
      line.startsWith("diff --git ") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ") ||
      line.startsWith("new file mode ") ||
      line.startsWith("deleted file mode ") ||
      line.startsWith("rename from ") ||
      line.startsWith("rename to ") ||
      line.startsWith("Binary files ") ||
      line.startsWith("\\ No newline")
    ) {
      return { index, kind: "meta", text: line };
    }

    if (line.startsWith("+")) {
      const assignedNew = newLine !== null ? newLine++ : undefined;
      return { index, kind: "add", text: line, newLine: assignedNew };
    }

    if (line.startsWith("-")) {
      const assignedOld = oldLine !== null ? oldLine++ : undefined;
      return { index, kind: "del", text: line, oldLine: assignedOld };
    }

    const assignedOld = oldLine !== null ? oldLine++ : undefined;
    const assignedNew = newLine !== null ? newLine++ : undefined;
    return {
      index,
      kind: "context",
      text: line,
      oldLine: assignedOld,
      newLine: assignedNew,
    };
  });
}

export function formatGitEngineLabel(engine?: GitEngineInfo): string {
  if (!engine) return "—";
  if (engine.mode === "system") {
    const cleanVersion = engine.version?.trim();
    return cleanVersion ? `系统 Git (${cleanVersion})` : "系统 Git";
  }
  return "内置 go-git";
}

export function formatByteSize(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) {
    return "";
  }
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(1)} MB`;
}

export function changedFileStatusMeta(status: ChangedFileStatus): {
  code: string;
  label: string;
  tone: "add" | "mod" | "del" | "warn";
} {
  switch (status) {
    case "added":
      return { code: "A", label: "新增", tone: "add" };
    case "untracked":
      return { code: "U", label: "未跟踪", tone: "add" };
    case "deleted":
      return { code: "D", label: "已删除", tone: "del" };
    case "renamed":
      return { code: "R", label: "重命名", tone: "warn" };
    default:
      return { code: "M", label: "已修改", tone: "mod" };
  }
}
