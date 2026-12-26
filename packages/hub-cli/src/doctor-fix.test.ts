import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FetchLike } from "./doctor.js";
import { parseCliArgs, runCli } from "./index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("HUB-35 — hub-bot doctor --fix [--json] (online & offline safe fix)", () => {
  test("parseCliArgs recognizes doctor --fix --json", () => {
    const parsed = parseCliArgs(["doctor", "--fix", "--json"]);
    expect(parsed.command).toBe("doctor");
    expect(parsed.fix).toBe(true);
    expect(parsed.json).toBe(true);
    expect(parsed.unknownFlags).toEqual([]);
  });

  test("online mode calls POST /api/doctor/fix with Bearer token and handles 200 & 423 HUB_LOCKED", async () => {
    const hubDir = makeTempDir("hub35-cli-online-");
    fs.writeFileSync(path.join(hubDir, "api-token"), "cli-tok-35", { mode: 0o600 });

    const calls: Array<{ url: string; method: string; auth: string | null }> = [];
    const okFetch: FetchLike = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, method: init?.method ?? "GET", auth: headers.get("Authorization") });
      return Response.json({
        ok: true,
        requestId: "req_doc_fix_1",
        data: {
          fixed: [{ id: "secret_permissions", action: "已将 api-token 权限收紧为 0600" }],
          report: {
            generatedAt: "2026-12-26T10:50:00.000Z",
            hubDir,
            version: "0.3.0",
            expectedEdgeVersion: "fca0d85",
            summary: { status: "ok", ok: 8, warn: 0, error: 0, fixable: 0 },
            checks: [
              { id: "secret_permissions", label: "敏感文件权限", status: "ok", summary: "权限均为 0600" },
            ],
          },
        },
      });
    };

    const stdoutLines: string[] = [];
    const code = await runCli(["doctor", "--fix", "--json", "--dir", hubDir, "--url", "http://127.0.0.1:9999"], {
      fetchImpl: okFetch,
      stdout: (line) => stdoutLines.push(line),
      stderr: () => {},
    });
    expect(code).toBe(0);
    expect(calls).toEqual([
      {
        url: "http://127.0.0.1:9999/api/doctor/fix",
        method: "POST",
        auth: "Bearer cli-tok-35",
      },
    ]);
    const jsonOut = JSON.parse(stdoutLines.join("\n")) as {
      ok: boolean;
      mode: string;
      fixed: Array<{ id: string }>;
      report: { summary: { status: string } };
    };
    expect(jsonOut.ok).toBe(true);
    expect(jsonOut.mode).toBe("online");
    expect(jsonOut.fixed).toHaveLength(1);
    expect(jsonOut.report.summary.status).toBe("ok");

    // 423 HUB_LOCKED returns exit code 1 with standard [code] message (requestId=...) formatting
    const lockedFetch: FetchLike = async () =>
      Response.json(
        {
          ok: false,
          requestId: "req_doc_locked",
          error: { code: "HUB_LOCKED", message: "Hub 当前处于紧急锁定状态" },
        },
        { status: 423 },
      );

    const errLines: string[] = [];
    const lockedCode = await runCli(["doctor", "--fix", "--dir", hubDir, "--url", "http://127.0.0.1:9999"], {
      fetchImpl: lockedFetch,
      stdout: () => {},
      stderr: (line) => errLines.push(line),
    });
    expect(lockedCode).toBe(1);
    expect(errLines.join("\n")).toContain("[HUB_LOCKED]");
    expect(errLines.join("\n")).toContain("requestId=req_doc_locked");
  });

  test("offline mode safely fixes 0600 permissions and moves *.tmp into backups/doctor-tmp-<ts>/ without deletion", async () => {
    const hubDir = makeTempDir("hub35-cli-offline-");
    fs.mkdirSync(path.join(hubDir, "state"), { recursive: true, mode: 0o700 });

    const tokenFile = path.join(hubDir, "api-token");
    const ttsFile = path.join(hubDir, "tts-config.json");
    const tmpFile = path.join(hubDir, "state", "orphan.json.tmp");
    fs.writeFileSync(tokenFile, "offline-secret", { mode: 0o644 });
    fs.chmodSync(tokenFile, 0o644);
    fs.writeFileSync(ttsFile, "{}", { mode: 0o644 });
    fs.chmodSync(ttsFile, 0o644);
    fs.writeFileSync(tmpFile, "preserve-me-offline", "utf-8");

    const offlineFetch: FetchLike = async () => {
      throw new Error("ECONNREFUSED");
    };

    const stdoutLines: string[] = [];
    const code = await runCli(
      ["doctor", "--fix", "--json", "--dir", hubDir, "--url", "http://127.0.0.1:9999"],
      {
        fetchImpl: offlineFetch,
        stdout: (line) => stdoutLines.push(line),
        stderr: () => {},
      },
    );
    expect(code).toBe(0);

    const out = JSON.parse(stdoutLines.join("\n")) as {
      ok: boolean;
      mode: string;
      fixed: Array<{ id: string; action: string }>;
    };
    expect(out.ok).toBe(true);
    expect(out.mode).toBe("offline");
    expect(out.fixed.some((f) => f.id === "secret_permissions")).toBe(true);
    expect(out.fixed.some((f) => f.id === "temp_files")).toBe(true);

    // Permissions fixed to 0600
    expect(fs.statSync(tokenFile).mode & 0o777).toBe(0o600);
    expect(fs.statSync(ttsFile).mode & 0o777).toBe(0o600);

    // .tmp file moved to backups/doctor-tmp-<ts>/state/orphan.json.tmp with content preserved
    expect(fs.existsSync(tmpFile)).toBe(false);
    const backupDirs = fs
      .readdirSync(path.join(hubDir, "backups"))
      .filter((d) => d.startsWith("doctor-tmp-"));
    expect(backupDirs).toHaveLength(1);
    expect(
      fs.readFileSync(
        path.join(hubDir, "backups", backupDirs[0]!, "state", "orphan.json.tmp"),
        "utf-8",
      ),
    ).toBe("preserve-me-offline");
  });
});
