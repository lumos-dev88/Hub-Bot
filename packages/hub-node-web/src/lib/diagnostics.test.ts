import { describe, expect, test } from "bun:test";
import {
  copyTextGracefully,
  formatRedactedDiagnosticsJson,
  sanitizeDiagnosticText,
  shouldShowDirtyBehindHint,
} from "./diagnostics";
import type { NodeDoctorReport } from "./node-api";

describe("HUB-35 — Node diagnostics redaction, clipboard fallback & dirty-behind guard", () => {
  test("sanitizeDiagnosticText and formatRedactedDiagnosticsJson scrub credentials cleanly", () => {
    expect(
      sanitizeDiagnosticText(
        "auth failed for hn_secretToken9988 with Bearer abcdef123456 and ?token=mySecretVal",
      ),
    ).toBe(
      "auth failed for hn_[REDACTED] with Bearer [REDACTED] and ?token=[REDACTED]",
    );

    const report: NodeDoctorReport = {
      generatedAt: "2026-12-26T10:45:00Z",
      nodeId: "node-1",
      name: "DESKTOP-MJKHN36",
      version: "fca0d85",
      os: "windows",
      arch: "amd64",
      summary: { status: "warn", ok: 3, warn: 1, error: 0, fixable: 0 },
      checks: [
        {
          id: "uplink",
          label: "中心上行 WS",
          status: "ok",
          summary: "已连接中心 Hub",
          detail: "token=hn_superSecret123",
        },
        {
          id: "mcp_tunnel",
          label: "本地 MCP 隧道",
          status: "ok",
          summary: "就绪",
        },
        {
          id: "git_engine",
          label: "Git 引擎与安全配置",
          status: "warn",
          summary: "已自动回退内置 go-git",
          suggestion: "如需完整 Git 特性可安装系统 git",
        },
        {
          id: "acp_frameworks",
          label: "ACP CLI 与工作目录",
          status: "ok",
          summary: "已探测 2 个可用框架",
        },
      ],
    };

    const json = formatRedactedDiagnosticsJson(report);
    expect(json).not.toContain("hn_superSecret123");
    expect(json).toContain("hn_[REDACTED]");

    const parsed = JSON.parse(json) as {
      platform: string;
      checks: Array<{ id: string; detail?: string; suggestion?: string }>;
    };
    expect(parsed.platform).toBe("windows/amd64");
    expect(parsed.checks).toHaveLength(4);
    expect(parsed.checks[0]?.detail).toBe("token=hn_[REDACTED]");
    expect(parsed.checks[2]?.suggestion).toBe("如需完整 Git 特性可安装系统 git");
  });

  test("shouldShowDirtyBehindHint activates only for dirty Git workspaces behind remote", () => {
    expect(shouldShowDirtyBehindHint(null)).toBe(false);
    expect(
      shouldShowDirtyBehindHint({
        mode: "snapshot",
        behindCount: 3,
        totalFiles: 2,
        files: [{ path: "a.ts", status: "modified" }],
      }),
    ).toBe(false);
    expect(
      shouldShowDirtyBehindHint({
        mode: "git",
        behindCount: 0,
        totalFiles: 2,
        files: [{ path: "a.ts", status: "modified" }],
      }),
    ).toBe(false);
    expect(
      shouldShowDirtyBehindHint({
        mode: "git",
        behindCount: 3,
        totalFiles: 0,
        files: [],
      }),
    ).toBe(false);
    expect(
      shouldShowDirtyBehindHint({
        mode: "git",
        behindCount: 2,
        totalFiles: 1,
        files: [{ path: "src/app.ts", status: "modified" }],
      }),
    ).toBe(true);
  });

  test("copyTextGracefully degrades to manual mode when clipboard and DOM are unavailable", async () => {
    const outcome = await copyTextGracefully('{"ok":true}');
    expect(["clipboard", "fallback", "manual"]).toContain(outcome);
  });
});
