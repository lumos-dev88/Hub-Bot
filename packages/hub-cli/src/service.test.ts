import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { migrateLegacyHubDir, resolveMigratedFileMode } from "./migrate.js";
import {
  renderSystemdUserUnit,
  rotateHubLogsIfNeeded,
  rotateLogFileIfNeeded,
  stageThreePackageRuntime,
} from "./service.js";

let sandboxRoot: string;

beforeEach(() => {
  sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hub-bot-service-hardening-"));
});

afterEach(() => {
  fs.rmSync(sandboxRoot, { recursive: true, force: true });
});

function seedMonorepo(repoDir: string, versionTag: string, opts: { omitCli?: boolean } = {}): void {
  fs.mkdirSync(path.join(repoDir, "packages", "hub-server", "src"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "packages", "hub-web", "dist"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({ name: "hub-bot" }));
  fs.writeFileSync(
    path.join(repoDir, "packages", "hub-server", "package.json"),
    JSON.stringify({ name: "@hub-bot/server" }),
  );
  fs.writeFileSync(
    path.join(repoDir, "packages", "hub-server", "src", "index.ts"),
    `export const VERSION = ${JSON.stringify(versionTag)};\n`,
  );
  fs.writeFileSync(
    path.join(repoDir, "packages", "hub-web", "package.json"),
    JSON.stringify({ name: "@hub-bot/web" }),
  );
  fs.writeFileSync(
    path.join(repoDir, "packages", "hub-web", "dist", "index.html"),
    `<html>${versionTag}</html>`,
  );

  if (!opts.omitCli) {
    fs.mkdirSync(path.join(repoDir, "packages", "hub-cli", "src"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, "packages", "hub-cli", "package.json"),
      JSON.stringify({ name: "@hub-bot/cli" }),
    );
    fs.writeFileSync(
      path.join(repoDir, "packages", "hub-cli", "src", "index.ts"),
      `#!/usr/bin/env bun\n// ${versionTag}\n`,
    );
  }
}

describe("CLI service & migrate hardening (P0-6)", () => {
  test("renderSystemdUserUnit includes StartLimitIntervalSec=120 and StartLimitBurst=5", () => {
    const unit = renderSystemdUserUnit({
      bunPath: "/home/dev/.bun/bin/bun",
      entryScript: "/home/dev/.hub-bot/package/packages/hub-server/src/index.ts",
      hubDir: "/home/dev/.hub-bot",
      homeDir: "/home/dev",
      port: 9900,
    });

    expect(unit).toContain("[Unit]");
    expect(unit).toContain("StartLimitIntervalSec=120");
    expect(unit).toContain("StartLimitBurst=5");
    expect(unit.indexOf("StartLimitIntervalSec=120")).toBeLessThan(unit.indexOf("[Service]"));
    expect(unit.indexOf("StartLimitBurst=5")).toBeLessThan(unit.indexOf("[Service]"));
  });

  test("stageThreePackageRuntime rolls back cleanly on pre-swap copy failure and mid-swap rename failure, preserving old package and node_modules", () => {
    const hubDir = path.join(sandboxRoot, "hub");
    const repoV1 = path.join(sandboxRoot, "repo-v1");
    const repoBroken = path.join(sandboxRoot, "repo-broken");
    const repoV2 = path.join(sandboxRoot, "repo-v2");

    seedMonorepo(repoV1, "v1");
    seedMonorepo(repoBroken, "broken", { omitCli: true });
    seedMonorepo(repoV2, "v2");

    // 1. Initial successful staging of v1 + pre-planted node_modules
    const stagedV1 = stageThreePackageRuntime({ repoRoot: repoV1, hubDir });
    const installedDep = path.join(
      stagedV1.packageRoot,
      "packages",
      "hub-server",
      "node_modules",
      "sample-dep",
      "index.js",
    );
    fs.mkdirSync(path.dirname(installedDep), { recursive: true });
    fs.writeFileSync(installedDep, "module.exports = 'kept';");

    // 2. Pre-swap failure (missing hub-cli) -> throws, cleans staging dir, preserves v1 untouched
    expect(() => stageThreePackageRuntime({ repoRoot: repoBroken, hubDir })).toThrow();
    expect(fs.readFileSync(stagedV1.serverEntry, "utf-8")).toContain('"v1"');
    expect(fs.existsSync(installedDep)).toBe(true);
    const strayAfterPreFail = fs
      .readdirSync(hubDir)
      .filter((name) => name.includes(".staging.") || name.includes(".prev."));
    expect(strayAfterPreFail).toEqual([]);

    // 3. Mid-swap failure (fails on rename staging -> package AFTER old package moved to .prev) -> rolls back to v1!
    let renameCount = 0;
    const failingRename: typeof fs.renameSync = (oldPath, newPath) => {
      renameCount += 1;
      if (renameCount === 2) {
        throw new Error("EXDEV simulated swap failure");
      }
      fs.renameSync(oldPath, newPath);
    };

    expect(() =>
      stageThreePackageRuntime({
        repoRoot: repoV2,
        hubDir,
        renameSyncImpl: failingRename,
      }),
    ).toThrow("EXDEV simulated swap failure");

    expect(fs.readFileSync(stagedV1.serverEntry, "utf-8")).toContain('"v1"');
    expect(fs.existsSync(installedDep)).toBe(true);
    const strayAfterSwapFail = fs
      .readdirSync(hubDir)
      .filter((name) => name.includes(".staging.") || name.includes(".prev."));
    expect(strayAfterSwapFail).toEqual([]);

    // 4. Subsequent healthy staging of v2 succeeds and preserves node_modules
    const stagedV2 = stageThreePackageRuntime({ repoRoot: repoV2, hubDir });
    expect(fs.readFileSync(stagedV2.serverEntry, "utf-8")).toContain('"v2"');
    expect(fs.existsSync(installedDep)).toBe(true);
    const strayAfterSuccess = fs
      .readdirSync(hubDir)
      .filter((name) => name.includes(".staging.") || name.includes(".prev."));
    expect(strayAfterSuccess).toEqual([]);
  });

  test("rotateLogFileIfNeeded & rotateHubLogsIfNeeded enforce size cap, archive to .1..N, and prune beyond maxArchives", () => {
    const hubDir = path.join(sandboxRoot, "hub-logs");
    fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
    const stdoutLog = path.join(hubDir, "hub.log");
    const stderrLog = path.join(hubDir, "hub-stderr.log");

    // Below threshold -> not rotated
    fs.writeFileSync(stdoutLog, "small-log");
    fs.writeFileSync(stderrLog, "small-err");
    const noRotate = rotateHubLogsIfNeeded(hubDir, { maxBytes: 100, maxArchives: 2 });
    expect(noRotate.every((r) => r.rotated === false)).toBe(true);
    expect(fs.existsSync(`${stdoutLog}.1`)).toBe(false);

    // Exceed threshold 3 times with maxArchives=2 -> keeps .1 and .2, never .3
    fs.writeFileSync(stdoutLog, "A".repeat(120));
    const r1 = rotateLogFileIfNeeded(stdoutLog, { maxBytes: 100, maxArchives: 2 });
    expect(r1.rotated).toBe(true);
    expect(r1.archivePath).toBe(`${stdoutLog}.1`);
    expect(fs.readFileSync(stdoutLog, "utf-8")).toBe("");
    expect(fs.statSync(stdoutLog).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(`${stdoutLog}.1`, "utf-8")).toBe("A".repeat(120));

    fs.writeFileSync(stdoutLog, "B".repeat(120));
    rotateLogFileIfNeeded(stdoutLog, { maxBytes: 100, maxArchives: 2 });
    expect(fs.readFileSync(`${stdoutLog}.1`, "utf-8")).toBe("B".repeat(120));
    expect(fs.readFileSync(`${stdoutLog}.2`, "utf-8")).toBe("A".repeat(120));

    fs.writeFileSync(stdoutLog, "C".repeat(120));
    rotateLogFileIfNeeded(stdoutLog, { maxBytes: 100, maxArchives: 2 });
    expect(fs.readFileSync(`${stdoutLog}.1`, "utf-8")).toBe("C".repeat(120));
    expect(fs.readFileSync(`${stdoutLog}.2`, "utf-8")).toBe("B".repeat(120));
    expect(fs.existsSync(`${stdoutLog}.3`)).toBe(false);
  });

  test("migrate.ts distinguishes sensitive (0600) vs non-sensitive asset (0644) permissions (dead-branch fix)", () => {
    expect(resolveMigratedFileMode("api-token", true)).toBe(0o600);
    expect(resolveMigratedFileMode("devtailor/config.json", false)).toBe(0o600);
    expect(resolveMigratedFileMode("devtailor/images/shot.png", false)).toBe(0o644);
    expect(resolveMigratedFileMode("sendable/report.txt", false)).toBe(0o644);

    const legacyDir = path.join(sandboxRoot, ".forge-hub");
    const targetDir = path.join(sandboxRoot, ".hub-bot");
    fs.mkdirSync(path.join(legacyDir, "devtailor", "images"), { recursive: true });
    fs.mkdirSync(path.join(legacyDir, "sendable"), { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "api-token"), "tok-secret");
    fs.writeFileSync(path.join(legacyDir, "devtailor", "settings.json"), '{"a":1}');
    fs.writeFileSync(path.join(legacyDir, "devtailor", "images", "shot.png"), "png-data");
    fs.writeFileSync(path.join(legacyDir, "sendable", "report.txt"), "hello-world");

    const res = migrateLegacyHubDir({ fromDir: legacyDir, toDir: targetDir });
    expect(res.copiedFiles.length).toBe(4);
    expect(fs.statSync(path.join(targetDir, "api-token")).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(targetDir, "devtailor", "settings.json")).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(targetDir, "devtailor", "images", "shot.png")).mode & 0o777).toBe(0o644);
    expect(fs.statSync(path.join(targetDir, "sendable", "report.txt")).mode & 0o777).toBe(0o644);
  });
});
