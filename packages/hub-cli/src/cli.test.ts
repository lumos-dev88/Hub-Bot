import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  formatBotsTable,
  formatHubProbeReport,
  parseBotsResponse,
  parseHealthResponse,
  parseStatusResponse,
  probeHubStatus,
  setHubLockState,
  type FetchLike,
} from "./doctor.js";
import {
  readApiToken,
  resolveHubDirInfo,
  resolveHubPort,
  resolveHubUrl,
  syncApiTokenFileAt,
} from "./env.js";
import { parseCliArgs, runCli } from "./index.js";
import { migrateLegacyHubDir } from "./migrate.js";
import {
  installHubService,
  renderLaunchAgentPlist,
  renderSystemdUserUnit,
  syncHubService,
  uninstallHubService,
} from "./service.js";

let sandboxRoot: string;

beforeEach(() => {
  sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hub-bot-cli-test-"));
});

afterEach(() => {
  fs.rmSync(sandboxRoot, { recursive: true, force: true });
});

describe("env resolution & fallback", () => {
  test("prefers HUB_BOT_DIR, falls back to ~/.forge-hub when ~/.hub-bot is absent", () => {
    const fakeHome = path.join(sandboxRoot, "home");
    const legacyDir = path.join(fakeHome, ".forge-hub");
    fs.mkdirSync(legacyDir, { recursive: true, mode: 0o700 });

    const fallback = resolveHubDirInfo(undefined, { HOME: fakeHome });
    expect(fallback.hubDir).toBe(legacyDir);
    expect(fallback.isLegacyFallback).toBe(true);
    expect(fallback.source).toBe("legacy-fallback");

    const canonicalDir = path.join(fakeHome, ".hub-bot");
    fs.mkdirSync(canonicalDir, { recursive: true, mode: 0o700 });
    const canonical = resolveHubDirInfo(undefined, { HOME: fakeHome });
    expect(canonical.hubDir).toBe(canonicalDir);
    expect(canonical.isLegacyFallback).toBe(false);
    expect(canonical.source).toBe("canonical");
  });

  test("resolves HUB_BOT_PORT and HUB_BOT_URL defaults cleanly", () => {
    expect(resolveHubPort({})).toBe(9900);
    expect(resolveHubPort({ HUB_BOT_PORT: "9955" })).toBe(9955);
    expect(resolveHubUrl(undefined, {})).toBe("http://127.0.0.1:9900");
    expect(resolveHubUrl(undefined, { HUB_BOT_URL: "http://127.0.0.1:9911/" })).toBe(
      "http://127.0.0.1:9911",
    );
  });

  test("syncApiTokenFileAt writes 0600 regular file and unlinks pre-planted symlink", () => {
    const hubDir = path.join(sandboxRoot, "hub");
    fs.mkdirSync(hubDir, { recursive: true });
    const tokenFile = path.join(hubDir, "api-token");
    const victimFile = path.join(sandboxRoot, "victim");
    fs.symlinkSync(victimFile, tokenFile);

    const written = syncApiTokenFileAt({
      hubDir,
      apiTokenFile: tokenFile,
      token: "secret-token-123",
    });

    expect(written).toBe("secret-token-123");
    expect(fs.lstatSync(tokenFile).isSymbolicLink()).toBe(false);
    expect(fs.existsSync(victimFile)).toBe(false);
    expect(fs.statSync(tokenFile).mode & 0o077).toBe(0);
    expect(readApiToken(hubDir, {})).toBe("secret-token-123");
  });
});

describe("doctor & status parsing (Unified ApiEnvelope)", () => {
  test("parses /health, /api/status, and /api/bots envelopes including four supported channels and error codes", () => {
    const health = parseHealthResponse(
      200,
      JSON.stringify({
        ok: true,
        data: { name: "hub-bot", version: "0.3.0", uptime: 365, locked: false },
        requestId: "req_test_1",
      }),
    );
    expect(health).toEqual({
      kind: "online",
      name: "hub-bot",
      version: "0.3.0",
      uptime: 365,
      locked: false,
      requestId: "req_test_1",
    });

    const healthErr = parseHealthResponse(
      500,
      JSON.stringify({
        ok: false,
        error: { code: "INTERNAL_ERROR", message: "进程初始化异常" },
        requestId: "req_err_1",
      }),
    );
    expect(healthErr).toEqual({
      kind: "invalid",
      reason: "[INTERNAL_ERROR] 进程初始化异常 (requestId=req_err_1)",
    });

    expect(
      parseBotsResponse(
        401,
        JSON.stringify({
          ok: false,
          error: { code: "UNAUTHORIZED", message: "未授权访问，请提供有效的 API Token" },
          requestId: "req_err_1",
        }),
      ),
    ).toEqual({
      kind: "unauthorized",
      reason: "[UNAUTHORIZED] 未授权访问，请提供有效的 API Token (requestId=req_err_1)",
    });

    const botsServerError = parseBotsResponse(
      500,
      JSON.stringify({
        ok: false,
        error: { code: "INTERNAL_ERROR", message: "读取 BotStore 失败" },
        requestId: "req_err_1",
      }),
    );
    expect(botsServerError).toEqual({
      kind: "invalid",
      reason: "[INTERNAL_ERROR] 读取 BotStore 失败 (requestId=req_err_1)",
    });

    const sampleBotView = {
      bot: {
        id: "bot-alpha",
        name: "前端助手",
        framework: "antigravity",
        enabled: true,
      },
      runtime: {
        status: "running" as const,
        activeTurns: 0,
      },
      activeProjectId: "proj-1",
      projects: [{ id: "proj-1", name: "hub-web", workingDir: "/workspace/hub-web" }],
      channels: [
        { type: "wechat", configured: true, connected: true, status: "online", summary: "已登录" },
        {
          type: "dingtalk",
          configured: true,
          connected: true,
          status: "online",
          summary: "Stream 在线",
        },
        { type: "feishu", configured: true, connected: false, status: "offline", summary: "离线" },
        {
          type: "devtailor",
          configured: true,
          connected: true,
          status: "online",
          summary: "1 台设备",
        },
      ],
    };

    const botsPayload = {
      ok: true,
      data: {
        bots: [sampleBotView],
      },
      requestId: "req_test_1",
    };

    const parsedBots = parseBotsResponse(200, JSON.stringify(botsPayload));
    expect(parsedBots.kind).toBe("ok");
    if (parsedBots.kind === "ok") {
      expect(parsedBots.requestId).toBe("req_test_1");
      const table = formatBotsTable(parsedBots.bots);
      expect(table).toContain("bot-alpha");
      expect(table).toContain("前端助手");
      expect(table).toContain("antigravity");
      expect(table).toContain("/workspace/hub-web");
      expect(table).toContain("微信, 钉钉, DevTailor, 飞书(离线)");

      const multiScopeTable = formatBotsTable([
        {
          ...parsedBots.bots[0]!,
          selectedProjectIds: ["proj-1", "proj-2"],
          selectedDirs: ["/workspace/hub-web", "/workspace/devtailor"],
        },
        {
          ...parsedBots.bots[0]!,
          bot: { ...parsedBots.bots[0]!.bot, id: "bot-global", name: "全局总控" },
          selectedProjectIds: [],
          selectedDirs: [],
        },
      ]);
      expect(multiScopeTable).toContain("/workspace/hub-web, /workspace/devtailor");
      expect(multiScopeTable).toContain("(全局访问)");
    }

    const parsedStatus = parseStatusResponse(
      200,
      JSON.stringify({
        ok: true,
        data: {
          hub: {
            name: "hub-bot",
            version: "0.3.0",
            pid: 12345,
            hubDir: "/tmp/hub-test",
            uptime: 180,
            memoryMb: 64,
            startedAt: "2026-12-24T04:00:00.000Z",
            locked: false,
            lock: null,
          },
          bots: {
            total: 1,
            running: 1,
            items: [sampleBotView],
          },
        },
        requestId: "req_test_1",
      }),
    );
    expect(parsedStatus.kind).toBe("ok");
    if (parsedStatus.kind === "ok") {
      expect(parsedStatus.data.hub.pid).toBe(12345);
      expect(parsedStatus.data.bots.running).toBe(1);
    }
  });

  test("probeHubStatus sends Bearer token to /api/bots and surfaces legacy ~/.forge-hub fallback notice", async () => {
    const fakeHome = path.join(sandboxRoot, "home");
    const legacyDir = path.join(fakeHome, ".forge-hub");
    fs.mkdirSync(legacyDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(legacyDir, "api-token"), "tok_test_abc", { mode: 0o600 });

    const seenHeaders: Record<string, string>[] = [];
    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenHeaders.push(headers);
      if (url.endsWith("/health")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: { name: "hub-bot", version: "0.3.0", uptime: 120, locked: true },
            requestId: "req_test_1",
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/bots")) {
        expect(headers.Authorization).toBe("Bearer tok_test_abc");
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              bots: [
                {
                  bot: { id: "bot-1", name: "主力研发", framework: "claude-code", enabled: true },
                  runtime: { status: "running" },
                  activeProjectId: "default",
                  projects: [{ id: "default", name: "hub", workingDir: "/repo/hub" }],
                  channels: [
                    {
                      type: "wechat",
                      configured: true,
                      connected: true,
                      status: "online",
                      summary: "ok",
                    },
                    {
                      type: "devtailor",
                      configured: true,
                      connected: true,
                      status: "online",
                      summary: "ok",
                    },
                  ],
                },
              ],
            },
            requestId: "req_test_1",
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          ok: false,
          error: { code: "ROUTE_NOT_FOUND", message: "未找到路由" },
          requestId: "req_err_1",
        }),
        { status: 404 },
      );
    };

    const report = await probeHubStatus({
      env: { HOME: fakeHome },
      fetchImpl: mockFetch,
      includeLocalChecks: true,
      platform: "darwin",
      whichFn: () => "/opt/homebrew/bin/bun",
    });

    expect(report.health.online).toBe(true);
    expect(report.dirInfo.isLegacyFallback).toBe(true);
    const formatted = formatHubProbeReport(report, "doctor");
    expect(formatted).toContain("兼容回退模式");
    expect(formatted).toContain("🔒 已锁定");
    expect(formatted).toContain("主力研发 (bot-1)");
    expect(formatted).toContain("微信:在线 | DevTailor:在线");
  });
});

describe("migrate non-destructive copy & permissions", () => {
  test("copies valid assets with 0700/0600 permissions, skips obsolete files, and keeps source intact", () => {
    const legacyDir = path.join(sandboxRoot, ".forge-hub");
    const newDir = path.join(sandboxRoot, ".hub-bot");

    fs.mkdirSync(path.join(legacyDir, "state", "bots", "bot-1", "channels", "wechat"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(legacyDir, "devtailor", "images"), { recursive: true });
    fs.mkdirSync(path.join(legacyDir, "sendable"), { recursive: true });
    fs.mkdirSync(path.join(legacyDir, "engine-data"), { recursive: true });
    fs.mkdirSync(path.join(legacyDir, "bots"), { recursive: true });

    fs.writeFileSync(path.join(legacyDir, "api-token"), "legacy-secret-token", { mode: 0o644 });
    fs.writeFileSync(path.join(legacyDir, "hub-config.json"), '{"port":9900}', { mode: 0o644 });
    fs.writeFileSync(path.join(legacyDir, "lock-phrase.json"), '{"obsolete":true}');
    fs.writeFileSync(path.join(legacyDir, "engine-data", "old.db"), "obsolete");
    fs.writeFileSync(path.join(legacyDir, "bots", "manager.ts"), "// legacy source code");
    fs.writeFileSync(path.join(legacyDir, "devtailor", "sessions.db-shm"), "transient-shm");
    fs.writeFileSync(
      path.join(legacyDir, "state", "bots", "bots.json"),
      JSON.stringify([{ id: "bot-1", name: "Bot One" }]),
    );
    fs.writeFileSync(
      path.join(legacyDir, "state", "bots", "bot-1", "channels", "wechat", "account.json"),
      '{"token":"wx-secret"}',
      { mode: 0o644 },
    );
    fs.writeFileSync(path.join(legacyDir, "devtailor", "images", "shot.png"), "png-bytes");
    fs.writeFileSync(path.join(legacyDir, "sendable", "report.txt"), "hello");

    // 1. Dry-run must not write target directory
    const dryRes = migrateLegacyHubDir({
      fromDir: legacyDir,
      toDir: newDir,
      dryRun: true,
    });
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.copiedFiles.length).toBe(6);
    expect(fs.existsSync(newDir)).toBe(false);

    // 2. Real migration copies valid assets with strict permissions
    const liveRes = migrateLegacyHubDir({
      fromDir: legacyDir,
      toDir: newDir,
      dryRun: false,
    });
    expect(liveRes.copiedFiles.length).toBe(6);
    expect(fs.existsSync(newDir)).toBe(true);
    expect(fs.statSync(newDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(newDir, "state")).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(newDir, "state", "bots")).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(newDir, "api-token")).mode & 0o777).toBe(0o600);
    expect(
      fs.statSync(
        path.join(newDir, "state", "bots", "bot-1", "channels", "wechat", "account.json"),
      ).mode & 0o777,
    ).toBe(0o600);

    // Obsolete forge-hub files & legacy source-only bots/ dir must NOT be migrated
    expect(fs.existsSync(path.join(newDir, "lock-phrase.json"))).toBe(false);
    expect(fs.existsSync(path.join(newDir, "engine-data"))).toBe(false);
    expect(fs.existsSync(path.join(newDir, "bots"))).toBe(false);
    expect(fs.existsSync(path.join(newDir, "devtailor", "sessions.db-shm"))).toBe(false);

    // Source directory must remain completely untouched
    expect(fs.readFileSync(path.join(legacyDir, "api-token"), "utf-8")).toBe("legacy-secret-token");
    expect(fs.existsSync(path.join(legacyDir, "lock-phrase.json"))).toBe(true);

    // 3. Second run skips existing files non-destructively
    fs.writeFileSync(path.join(newDir, "api-token"), "rotated-new-token", { mode: 0o600 });
    const rerunRes = migrateLegacyHubDir({
      fromDir: legacyDir,
      toDir: newDir,
    });
    expect(rerunRes.copiedFiles.length).toBe(0);
    expect(rerunRes.skippedExisting).toContain("api-token");
    expect(fs.readFileSync(path.join(newDir, "api-token"), "utf-8")).toBe("rotated-new-token");
  });
});

describe("service unit renderers & isolated install/sync/uninstall", () => {
  test("renders clean LaunchAgent plist and systemd user unit", () => {
    const plist = renderLaunchAgentPlist({
      bunPath: "/Users/dev/.bun/bin/bun",
      entryScript: "/Users/dev/.hub-bot/package/packages/hub-server/src/index.ts",
      hubDir: "/Users/dev/.hub-bot",
      homeDir: "/Users/dev",
      port: 9900,
    });
    expect(plist).toContain("<string>com.hub-bot</string>");
    expect(plist).toContain("<key>HUB_BOT_DIR</key>");
    expect(plist).toContain("<string>/Users/dev/.hub-bot</string>");
    expect(plist).toContain("packages/hub-server/src/index.ts");
    expect(plist).not.toContain("forge-hub");

    const systemdUnit = renderSystemdUserUnit({
      bunPath: "/home/dev/.bun/bin/bun",
      entryScript: "/home/dev/.hub-bot/package/packages/hub-server/src/index.ts",
      hubDir: "/home/dev/.hub-bot",
      homeDir: "/home/dev",
      port: 9900,
    });
    expect(systemdUnit).toContain("Description=Hub-Bot Multi-Bot Agent Runtime");
    expect(systemdUnit).toContain('Environment="HUB_BOT_DIR=/home/dev/.hub-bot"');
    expect(systemdUnit).toContain("WantedBy=default.target");
  });

  test("stages 3-package layout, creates symlink & plist in isolated temp dirs, and preserves state on uninstall", () => {
    const fakeRepo = path.join(sandboxRoot, "repo");
    const fakeHome = path.join(sandboxRoot, "home");
    const fakeHubDir = path.join(fakeHome, ".hub-bot");
    const fakeBinDir = path.join(fakeHome, "bin");
    const fakeLaunchAgents = path.join(fakeHome, "Library", "LaunchAgents");
    fs.mkdirSync(fakeLaunchAgents, { recursive: true });
    fs.writeFileSync(path.join(fakeLaunchAgents, "com.forge-hub.plist"), "<plist>legacy</plist>");

    // Seed fake 3-package monorepo
    fs.mkdirSync(path.join(fakeRepo, "packages", "hub-server", "src"), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, "packages", "hub-web", "dist", "assets"), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, "packages", "hub-cli", "src"), { recursive: true });
    fs.writeFileSync(path.join(fakeRepo, "package.json"), '{"name":"hub-bot","workspaces":["packages/*"]}');
    fs.writeFileSync(
      path.join(fakeRepo, "packages", "hub-server", "package.json"),
      '{"name":"@hub-bot/server"}',
    );
    fs.writeFileSync(
      path.join(fakeRepo, "packages", "hub-server", "src", "index.ts"),
      'console.log("server v1");',
    );
    fs.writeFileSync(
      path.join(fakeRepo, "packages", "hub-web", "package.json"),
      '{"name":"@hub-bot/web"}',
    );
    fs.writeFileSync(
      path.join(fakeRepo, "packages", "hub-web", "dist", "index.html"),
      "<html>Hub-Bot</html>",
    );
    fs.writeFileSync(
      path.join(fakeRepo, "packages", "hub-cli", "package.json"),
      '{"name":"@hub-bot/cli"}',
    );
    fs.writeFileSync(
      path.join(fakeRepo, "packages", "hub-cli", "src", "index.ts"),
      "#!/usr/bin/env bun\n",
    );

    const executedCommands: string[] = [];
    const noopExec = (cmd: string, args: string[]) => {
      executedCommands.push(`${cmd} ${args.join(" ")}`);
    };

    const installed = installHubService({
      repoRoot: fakeRepo,
      homeDir: fakeHome,
      hubDir: fakeHubDir,
      binDir: fakeBinDir,
      launchAgentsDir: fakeLaunchAgents,
      platform: "darwin",
      bunPath: "/usr/local/bin/bun",
      manageOsService: false,
      installDepsAndBuildWeb: false,
      execCommand: noopExec,
      log: () => {},
    });

    // Never invoked real launchctl / bun install when manageOsService is false
    expect(executedCommands).toEqual([]);
    expect(fs.existsSync(installed.staged.serverEntry)).toBe(true);
    expect(fs.existsSync(path.join(installed.staged.webDistDir, "index.html"))).toBe(true);
    expect(fs.existsSync(installed.apiTokenFile)).toBe(true);
    expect(fs.statSync(installed.apiTokenFile).mode & 0o077).toBe(0);
    expect(fs.lstatSync(installed.symlinkPath).isSymbolicLink()).toBe(true);
    expect(installed.serviceUnitPath).toBe(path.join(fakeLaunchAgents, "com.hub-bot.plist"));
    expect(fs.existsSync(installed.serviceUnitPath!)).toBe(true);
    expect(fs.existsSync(path.join(fakeLaunchAgents, "com.forge-hub.plist"))).toBe(false);
    expect(fs.existsSync(path.join(fakeLaunchAgents, "com.forge-hub.plist.bak"))).toBe(true);

    // Seed user bot state inside fakeHubDir
    const botsJson = path.join(fakeHubDir, "state", "bots", "bots.json");
    fs.mkdirSync(path.dirname(botsJson), { recursive: true });
    fs.writeFileSync(botsJson, '[{"id":"bot-keep"}]');

    // Pre-plant staged node_modules (as created by install) and verify sync preserves them
    const stagedNodeModule = path.join(
      fakeHubDir,
      "package",
      "packages",
      "hub-server",
      "node_modules",
      "@larksuiteoapi",
      "node-sdk",
      "index.js",
    );
    fs.mkdirSync(path.dirname(stagedNodeModule), { recursive: true });
    fs.writeFileSync(stagedNodeModule, "export default {};");

    // Sync updates staged server source cleanly even when invoked via symlink (cwd = fakeRepo, no explicit repoRoot)
    fs.writeFileSync(
      path.join(fakeRepo, "packages", "hub-server", "src", "index.ts"),
      'console.log("server v2");',
    );
    const synced = syncHubService({
      cwd: fakeRepo,
      homeDir: fakeHome,
      hubDir: fakeHubDir,
      launchAgentsDir: fakeLaunchAgents,
      platform: "darwin",
      manageOsService: false,
      execCommand: noopExec,
      log: () => {},
    });
    expect(fs.readFileSync(synced.serverEntry, "utf-8")).toContain("server v2");
    expect(fs.existsSync(stagedNodeModule)).toBe(true);

    // Verify darwin restart uses atomic `launchctl kickstart -k` and falls back to `bootstrap` if unloaded
    const darwinCmds: string[] = [];
    syncHubService({
      cwd: fakeRepo,
      homeDir: fakeHome,
      hubDir: fakeHubDir,
      launchAgentsDir: fakeLaunchAgents,
      platform: "darwin",
      manageOsService: true,
      installDepsAndBuildWeb: false,
      execCommand: (cmd, args) => {
        darwinCmds.push(`${cmd} ${args.join(" ")}`);
        if (args[0] === "kickstart") {
          throw new Error("not loaded");
        }
      },
      log: () => {},
    });
    expect(darwinCmds[0]).toContain("launchctl kickstart -k gui/");
    expect(darwinCmds[1]).toContain("launchctl bootstrap gui/");

    // Verify sync automatically triggers `bun install --production` when hub-server adds a new dependency (e.g. zod)
    fs.writeFileSync(
      path.join(fakeRepo, "packages", "hub-server", "package.json"),
      JSON.stringify({
        name: "@hub-bot/server",
        dependencies: { "@larksuiteoapi/node-sdk": "^1.65.0", zod: "^4.0.0" },
      }),
    );
    const depInstallCmds: string[] = [];
    syncHubService({
      cwd: fakeRepo,
      homeDir: fakeHome,
      hubDir: fakeHubDir,
      launchAgentsDir: fakeLaunchAgents,
      platform: "darwin",
      bunPath: "/usr/local/bin/bun",
      manageOsService: false,
      installDepsAndBuildWeb: true,
      execCommand: (cmd, args) => {
        depInstallCmds.push(`${cmd} ${args.join(" ")}`);
      },
      log: () => {},
    });
    expect(depInstallCmds).toEqual([
      "/usr/local/bin/bun install --production --no-frozen-lockfile",
    ]);

    // Uninstall removes package, service plist, and symlink while keeping state & api-token
    const uninstalled = uninstallHubService({
      homeDir: fakeHome,
      hubDir: fakeHubDir,
      binDir: fakeBinDir,
      launchAgentsDir: fakeLaunchAgents,
      platform: "darwin",
      manageOsService: false,
      execCommand: noopExec,
      log: () => {},
    });
    expect(uninstalled.removedPackageDir).toBe(true);
    expect(uninstalled.removedServiceUnit).toBe(true);
    expect(uninstalled.removedSymlink).toBe(true);
    expect(fs.existsSync(botsJson)).toBe(true);
    expect(fs.existsSync(installed.apiTokenFile)).toBe(true);
  });
});

describe("CLI argument routing, lock/unlock, and structured logs command", () => {
  test("parses subcommands and flags accurately including logs options", () => {
    expect(parseCliArgs(["migrate", "--dry-run", "--from", "/a", "--to=/b"])).toMatchObject({
      command: "migrate",
      dryRun: true,
      fromDir: "/a",
      toDir: "/b",
    });
    expect(parseCliArgs(["status", "--json", "--url", "http://127.0.0.1:9900"])).toMatchObject({
      command: "status",
      json: true,
      url: "http://127.0.0.1:9900",
    });
    expect(
      parseCliArgs([
        "logs",
        "--bot",
        "bot-1",
        "--level",
        "warn",
        "--module=wechat",
        "--limit",
        "25",
        "--json",
      ]),
    ).toMatchObject({
      command: "logs",
      bot: "bot-1",
      level: "warn",
      module: "wechat",
      limit: "25",
      json: true,
    });
    expect(parseCliArgs(["bogus"]).unknownCommand).toBe("bogus");
  });

  test("routes lock, unlock, bots, status, and surfaces formatted [error.code] errors via runCli", async () => {
    const fakeHubDir = path.join(sandboxRoot, "hub-dir");
    fs.mkdirSync(fakeHubDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(fakeHubDir, "api-token"), "cli-token", { mode: 0o600 });

    let lockedState = false;
    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "POST" && url.endsWith("/api/lock")) {
        lockedState = true;
        return new Response(
          JSON.stringify({ ok: true, data: { locked: true }, requestId: "req_test_1" }),
          { status: 200 },
        );
      }
      if (method === "POST" && url.endsWith("/api/unlock")) {
        lockedState = false;
        return new Response(
          JSON.stringify({ ok: true, data: { locked: false }, requestId: "req_test_1" }),
          { status: 200 },
        );
      }
      if (url.endsWith("/health")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: { name: "hub-bot", version: "0.3.0", uptime: 42, locked: lockedState },
            requestId: "req_test_1",
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/bots")) {
        return new Response(
          JSON.stringify({ ok: true, data: { bots: [] }, requestId: "req_test_1" }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          ok: false,
          error: { code: "ROUTE_NOT_FOUND", message: "未找到路由" },
          requestId: "req_err_1",
        }),
        { status: 404 },
      );
    };

    const logs: string[] = [];
    const errs: string[] = [];
    const deps = {
      env: { HUB_BOT_DIR: fakeHubDir, HUB_BOT_URL: "http://127.0.0.1:9900" },
      fetchImpl: mockFetch,
      stdout: (m: string) => logs.push(m),
      stderr: (m: string) => errs.push(m),
    };

    expect(await runCli(["lock"], deps)).toBe(0);
    expect(lockedState).toBe(true);
    expect(logs.at(-1)).toContain("已锁定");

    expect(await runCli(["unlock"], deps)).toBe(0);
    expect(lockedState).toBe(false);
    expect(logs.at(-1)).toContain("已解锁");

    expect(await runCli(["bots"], deps)).toBe(0);
    expect(logs.at(-1)).toContain("暂无已配置的 Bot");

    expect(await runCli(["status", "--json"], deps)).toBe(0);
    const statusJson = JSON.parse(logs.at(-1)!);
    expect(statusJson.health.online).toBe(true);

    expect(await runCli(["unknown-cmd"], deps)).toBe(1);
    expect(errs.at(-1)).toContain("未知子命令");

    // Direct setHubLockState formats standard ApiErrorEnvelope with code & requestId
    const unauthorizedRes = await setHubLockState(true, {
      dirOverride: fakeHubDir,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: false,
            error: { code: "UNAUTHORIZED", message: "Token 无效或已过期" },
            requestId: "req_err_1",
          }),
          { status: 401 },
        ),
    });
    expect(unauthorizedRes.ok).toBe(false);
    if (!unauthorizedRes.ok) {
      expect(unauthorizedRes.error).toBe("[UNAUTHORIZED] Token 无效或已过期 (requestId=req_err_1)");
    }
  });

  test("hub-bot logs queries online GET /api/logs with filters in readable and --json modes", async () => {
    const fakeHubDir = path.join(sandboxRoot, "hub-logs-online");
    fs.mkdirSync(fakeHubDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(fakeHubDir, "api-token"), "logs-token-xyz", { mode: 0o600 });

    const requestedUrls: string[] = [];
    const sampleRecords = [
      {
        ts: "2026-12-24T04:40:10.123Z",
        level: "warn" as const,
        module: "wechat",
        botId: "bot-alpha",
        channel: "wechat",
        requestId: "req_wx_1",
        msg: "iLink 长轮询超时，准备重试",
      },
      {
        ts: "2026-12-24T04:41:02.456Z",
        level: "error" as const,
        module: "wechat",
        botId: "bot-alpha",
        channel: "wechat",
        turnId: "turn_9",
        durationMs: 1520,
        msg: "媒体上传失败",
      },
    ];

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      requestedUrls.push(url);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      expect(headers.Authorization).toBe("Bearer logs-token-xyz");
      return new Response(
        JSON.stringify({
          ok: true,
          data: { logs: sampleRecords },
          requestId: "req_test_1",
        }),
        { status: 200 },
      );
    };

    const outLines: string[] = [];
    const errLines: string[] = [];
    const deps = {
      env: { HUB_BOT_DIR: fakeHubDir, HUB_BOT_URL: "http://127.0.0.1:9900" },
      fetchImpl: mockFetch,
      stdout: (m: string) => outLines.push(m),
      stderr: (m: string) => errLines.push(m),
    };

    const codeReadable = await runCli(
      ["logs", "--bot", "bot-alpha", "--level", "warn", "--module", "wechat", "--limit", "20"],
      deps,
    );
    expect(codeReadable).toBe(0);
    expect(errLines).toEqual([]);
    expect(requestedUrls[0]).toBe(
      "http://127.0.0.1:9900/api/logs?botId=bot-alpha&level=warn&module=wechat&limit=20",
    );
    expect(outLines.at(-1)).toContain(
      "[2026-12-24 04:40:10] WARN  [wechat] (bot=bot-alpha ch=wechat req=req_wx_1) iLink 长轮询超时，准备重试",
    );
    expect(outLines.at(-1)).toContain(
      "[2026-12-24 04:41:02] ERROR [wechat] (bot=bot-alpha ch=wechat turn=turn_9 1520ms) 媒体上传失败",
    );

    // --json outputs strict JSON Lines
    outLines.length = 0;
    const codeJson = await runCli(["logs", "--bot", "bot-alpha", "--json"], deps);
    expect(codeJson).toBe(0);
    const jsonLines = outLines.at(-1)!.split("\n");
    expect(jsonLines.length).toBe(2);
    expect(JSON.parse(jsonLines[0]).requestId).toBe("req_wx_1");
    expect(JSON.parse(jsonLines[1]).turnId).toBe("turn_9");

    // Online API error surfaces [error.code] message (requestId=...)
    const codeApiErr = await runCli(["logs"], {
      ...deps,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: false,
            error: { code: "UNAUTHORIZED", message: "未授权访问日志接口" },
            requestId: "req_err_1",
          }),
          { status: 401 },
        ),
    });
    expect(codeApiErr).toBe(1);
    expect(errLines.at(-1)).toContain(
      "[UNAUTHORIZED] 未授权访问日志接口 (requestId=req_err_1)",
    );
  });

  test("hub-bot logs automatically falls back to local <HUB_DIR>/hub.log JSONL when Hub is offline", async () => {
    const fakeHubDir = path.join(sandboxRoot, "hub-logs-offline");
    fs.mkdirSync(fakeHubDir, { recursive: true, mode: 0o700 });

    const rawLogLines = [
      "legacy non-json line should be ignored safely",
      JSON.stringify({
        ts: "2026-12-24T05:00:01.000Z",
        level: "debug",
        module: "http",
        botId: "bot-1",
        requestId: "req_1",
        msg: "debug 详情不应出现在 warn 过滤结果",
      }),
      JSON.stringify({
        ts: "2026-12-24T05:00:02.000Z",
        level: "info",
        module: "bots",
        botId: "bot-1",
        msg: "Bot 启动完成",
      }),
      JSON.stringify({
        ts: "2026-12-24T05:00:03.000Z",
        level: "warn",
        module: "bots",
        botId: "bot-2",
        msg: "另一个 Bot 的警告",
      }),
      JSON.stringify({
        ts: "2026-12-24T05:00:04.000Z",
        level: "warn",
        module: "bots",
        botId: "bot-1",
        channel: "dingtalk",
        requestId: "req_2",
        msg: "钉钉心跳延迟较高",
      }),
      JSON.stringify({
        ts: "2026-12-24T05:00:05.000Z",
        level: "error",
        module: "bots",
        botId: "bot-1",
        channel: "dingtalk",
        requestId: "req_3",
        msg: "Adapter 响应超时",
      }),
    ];
    fs.writeFileSync(path.join(fakeHubDir, "hub.log"), `${rawLogLines.join("\n")}\n`, {
      mode: 0o600,
    });

    const offlineFetch: FetchLike = async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:9900");
    };

    const outLines: string[] = [];
    const errLines: string[] = [];
    const deps = {
      env: { HUB_BOT_DIR: fakeHubDir, HUB_BOT_URL: "http://127.0.0.1:9900" },
      fetchImpl: offlineFetch,
      stdout: (m: string) => outLines.push(m),
      stderr: (m: string) => errLines.push(m),
    };

    // Filter by bot-1 + level >= warn + module=bots + limit=1 -> returns only the last matching error line
    expect(
      await runCli(
        ["logs", "--bot", "bot-1", "--level", "warn", "--module", "bots", "--limit", "1"],
        deps,
      ),
    ).toBe(0);
    expect(errLines).toEqual([]);
    expect(outLines).toEqual([
      "[2026-12-24 05:00:05] ERROR [bots] (bot=bot-1 ch=dingtalk req=req_3) Adapter 响应超时",
    ]);

    // Filter by bot-1 + level >= warn without limit=1 in --json mode -> returns both warn & error JSONL lines
    outLines.length = 0;
    expect(
      await runCli(["logs", "--bot", "bot-1", "--level", "warn", "--json"], deps),
    ).toBe(0);
    const parsedJsonl = outLines[0].split("\n").map((line) => JSON.parse(line));
    expect(parsedJsonl.map((r) => r.requestId)).toEqual(["req_2", "req_3"]);

    // Invalid --level or --limit rejected cleanly
    expect(await runCli(["logs", "--level", "trace"], deps)).toBe(1);
    expect(errLines.at(-1)).toContain("无效的日志级别");
    expect(await runCli(["logs", "--limit", "0"], deps)).toBe(1);
    expect(errLines.at(-1)).toContain("无效的 --limit 参数");
  });
});

describe("workspace CLI subcommands (actions / todos / reminders / quiet-hours) & status workspace summaries", () => {
  test("parses flags for actions, todos, reminders, and quiet-hours accurately", () => {
    expect(
      parseCliArgs(["actions", "--workspace", "ws-1", "--category=decision", "--status", "snoozed", "--json"]),
    ).toMatchObject({
      command: "actions",
      workspace: "ws-1",
      category: "decision",
      status: "snoozed",
      json: true,
    });

    expect(
      parseCliArgs(["todos", "--view=quadrant", "--scope", "personal", "--workspace=ws-1"]),
    ).toMatchObject({
      command: "todos",
      view: "quadrant",
      scope: "personal",
      workspace: "ws-1",
    });

    expect(
      parseCliArgs(["reminders", "--scope=workspace", "--status=scheduled", "--json"]),
    ).toMatchObject({
      command: "reminders",
      scope: "workspace",
      status: "scheduled",
      json: true,
    });

    expect(
      parseCliArgs(["quiet-hours", "--enable", "--start", "22", "--end=7"]),
    ).toMatchObject({
      command: "quiet-hours",
      enable: true,
      disable: false,
      start: "22",
      end: "7",
    });

    expect(parseCliArgs(["quiet-hours", "--start", "-1"])).toMatchObject({
      command: "quiet-hours",
      start: "-1",
      unknownFlags: [],
    });
  });

  test("hub-bot actions, todos (my-day / quadrant / all), reminders, and quiet-hours (GET & merge PUT) unwrap ApiEnvelope and format errors", async () => {
    const fakeHubDir = path.join(sandboxRoot, "hub-ws-cli");
    fs.mkdirSync(fakeHubDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(fakeHubDir, "api-token"), "ws-cli-tok", { mode: 0o600 });

    const seenRequests: Array<{ method: string; url: string; body?: unknown }> = [];
    let quietConfig = { enabled: false, startHour: 23, endHour: 8, timezoneOffsetMinutes: 480 };

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = (init?.headers ?? {}) as Record<string, string>;
      expect(headers.Authorization).toBe("Bearer ws-cli-tok");
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      seenRequests.push({ method, url, body });

      if (url.includes("/api/actions")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              workspaceId: "ws-default",
              total: 1,
              counts: { all: 2, unread: 1, decision: 1, review: 1, notice: 0, archived: 0, starred: 1, snoozed: 1 },
              items: [
                {
                  id: "act-1",
                  workspaceId: "ws-default",
                  category: "decision",
                  status: "unread",
                  starred: true,
                  fromBotId: "bot-1",
                  fromBotName: "架构师",
                  subject: "确认发版窗口",
                  body: "今晚 22:00 是否发布？",
                  replies: [],
                  createdAt: "2026-12-25T10:00:00.000Z",
                  updatedAt: "2026-12-25T10:05:00.000Z",
                },
              ],
            },
            requestId: "req_act_cli",
          }),
          { status: 200 },
        );
      }

      if (url.includes("/api/todos")) {
        if (url.includes("view=my-day")) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                view: "my-day",
                date: "2026-12-25",
                scope: "all",
                open: [
                  {
                    id: "todo-1",
                    scope: "personal",
                    title: "买咖啡豆",
                    status: "open",
                    myDayDate: "2026-12-25",
                    starred: true,
                    repeatRule: "none",
                    urgent: false,
                    important: true,
                  },
                ],
                completed: [
                  {
                    id: "todo-2",
                    scope: "workspace",
                    workspaceId: "ws-default",
                    title: "晨会同步",
                    status: "done",
                    myDayDate: "2026-12-25",
                    starred: false,
                    repeatRule: "none",
                    urgent: false,
                    important: false,
                  },
                ],
                suggestions: [
                  {
                    id: "todo-3",
                    scope: "personal",
                    title: "昨日未完阅读",
                    status: "open",
                    myDayDate: "2026-12-24",
                    starred: false,
                    repeatRule: "none",
                    urgent: false,
                    important: false,
                  },
                ],
                counts: { open: 1, completed: 1, suggestions: 1 },
              },
              requestId: "req_todo_myday",
            }),
            { status: 200 },
          );
        }
        if (url.includes("view=quadrant")) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                view: "quadrant",
                scope: "all",
                q1_do_now: [
                  { quadrant: "q1_do_now", itemType: "action", id: "act-1", title: "确认发版窗口", scope: "workspace", workspaceId: "ws-default" },
                ],
                q2_schedule: [
                  { quadrant: "q2_schedule", itemType: "todo", id: "todo-1", title: "买咖啡豆", scope: "personal" },
                ],
                q3_delegated: [
                  { quadrant: "q3_delegated", itemType: "task", id: "task-9", title: "补齐 CLI 命令", scope: "workspace", workspaceId: "ws-default" },
                ],
                q4_later: [],
                counts: { q1_do_now: 1, q2_schedule: 1, q3_delegated: 1, q4_later: 0, total: 3 },
              },
              requestId: "req_todo_quad",
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            data: { view: "all", todos: [] },
            requestId: "req_todo_all",
          }),
          { status: 200 },
        );
      }

      if (url.includes("/api/timers")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              timers: [
                {
                  id: "tmr-1",
                  scope: "personal",
                  kind: "notify_user",
                  title: "生产值班告警",
                  message: "立即检查",
                  fireAt: "2026-12-25T23:30:00.000Z",
                  repeatRule: "daily",
                  status: "scheduled",
                  urgent: true,
                },
              ],
            },
            requestId: "req_tmr_cli",
          }),
          { status: 200 },
        );
      }

      if (url.endsWith("/api/settings/quiet-hours")) {
        if (method === "PUT") {
          quietConfig = body;
        }
        return new Response(
          JSON.stringify({
            ok: true,
            data: { quietHours: quietConfig },
            requestId: "req_qh_cli",
          }),
          { status: 200 },
        );
      }

      return new Response(
        JSON.stringify({
          ok: false,
          error: { code: "ROUTE_NOT_FOUND", message: "未找到路由" },
          requestId: "req_404",
        }),
        { status: 404 },
      );
    };

    const outLines: string[] = [];
    const errLines: string[] = [];
    const deps = {
      env: { HUB_BOT_DIR: fakeHubDir, HUB_BOT_URL: "http://127.0.0.1:9900" },
      fetchImpl: mockFetch,
      stdout: (m: string) => outLines.push(m),
      stderr: (m: string) => errLines.push(m),
    };

    // 1. actions readable & --json
    expect(await runCli(["actions", "--workspace", "ws-default", "--category", "decision"], deps)).toBe(0);
    expect(seenRequests.at(-1)?.url).toBe("http://127.0.0.1:9900/api/actions?workspaceId=ws-default&category=decision");
    expect(outLines.at(-1)).toContain("待拍板:1");
    expect(outLines.at(-1)).toContain("稍后:1");
    expect(outLines.at(-1)).toContain("确认发版窗口");

    expect(await runCli(["actions", "--json"], deps)).toBe(0);
    expect(JSON.parse(outLines.at(-1)!).counts.unread).toBe(1);

    // 2. todos my-day & quadrant & --json
    expect(await runCli(["todos", "--view", "my-day", "--scope", "all"], deps)).toBe(0);
    expect(outLines.at(-1)).toContain("今日待办 (1)");
    expect(outLines.at(-1)).toContain("昨日未完成建议 (1)");
    expect(outLines.at(-1)).toContain("买咖啡豆");

    expect(await runCli(["todos", "--view", "quadrant"], deps)).toBe(0);
    expect(outLines.at(-1)).toContain("Q1 重要且紧急 (1)");
    expect(outLines.at(-1)).toContain("Q3 已委派给 AI (1)");
    expect(outLines.at(-1)).toContain("补齐 CLI 命令");

    expect(await runCli(["todos", "--view", "quadrant", "--json"], deps)).toBe(0);
    expect(JSON.parse(outLines.at(-1)!).counts.total).toBe(3);

    // 3. reminders readable & --json (including --workspace pass-through)
    expect(await runCli(["reminders", "--workspace", "ws-default", "--scope", "personal", "--status", "scheduled"], deps)).toBe(0);
    expect(seenRequests.at(-1)?.url).toBe("http://127.0.0.1:9900/api/timers?workspaceId=ws-default&scope=personal&status=scheduled");
    expect(outLines.at(-1)).toContain("生产值班告警");
    expect(outLines.at(-1)).toContain("🚨紧急");
    expect(outLines.at(-1)).toContain("daily");

    expect(await runCli(["reminders", "--json"], deps)).toBe(0);
    expect(JSON.parse(outLines.at(-1)!).timers).toHaveLength(1);

    // 4. quiet-hours GET (no mutation) -> then merge PUT (--enable --start 22 --end 7)
    expect(await runCli(["quiet-hours"], deps)).toBe(0);
    expect(seenRequests.at(-1)?.method).toBe("GET");
    expect(outLines.at(-1)).toContain("已关闭");
    expect(outLines.at(-1)).toContain("23:00 ~ 08:00");

    expect(await runCli(["quiet-hours", "--enable", "--start", "22", "--end", "7"], deps)).toBe(0);
    expect(seenRequests.at(-1)?.method).toBe("PUT");
    expect(seenRequests.at(-1)?.body).toEqual({
      enabled: true,
      startHour: 22,
      endHour: 7,
      timezoneOffsetMinutes: 480,
    });
    expect(outLines.at(-1)).toContain("已更新");
    expect(outLines.at(-1)).toContain("22:00 ~ 07:00");

    expect(await runCli(["quiet-hours", "--disable", "--json"], deps)).toBe(0);
    expect(JSON.parse(outLines.at(-1)!).quietHours.enabled).toBe(false);

    // 5. Validation errors & standard [error.code] message (requestId=...) formatting
    expect(await runCli(["quiet-hours", "--start", "24"], deps)).toBe(1);
    expect(errLines.at(-1)).toContain("无效的 --start 参数");
    expect(await runCli(["quiet-hours", "--end", "-1"], deps)).toBe(1);
    expect(errLines.at(-1)).toContain("无效的 --end 参数");
    expect(await runCli(["quiet-hours", "--enable", "--disable"], deps)).toBe(1);
    expect(errLines.at(-1)).toContain("不能同时指定 --enable 与 --disable");
    expect(await runCli(["actions", "--category", "bad"], deps)).toBe(1);
    expect(errLines.at(-1)).toContain("无效的 --category 参数");
    expect(await runCli(["todos", "--view", "bad"], deps)).toBe(1);
    expect(errLines.at(-1)).toContain("无效的 --view 参数");
    expect(await runCli(["reminders", "--status", "bad"], deps)).toBe(1);
    expect(errLines.at(-1)).toContain("无效的 --status 参数");

    const apiErrCode = await runCli(["actions"], {
      ...deps,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: false,
            error: { code: "WORKSPACE_NOT_FOUND", message: "顶层项目不存在: ws-nope" },
            requestId: "req_ws_404",
          }),
          { status: 404 },
        ),
    });
    expect(apiErrCode).toBe(1);
    expect(errLines.at(-1)).toContain("[WORKSPACE_NOT_FOUND] 顶层项目不存在: ws-nope (requestId=req_ws_404)");
  });

  test("hub-bot status renders workspace action/todo/timer summaries and remains backward compatible with older servers", async () => {
    const fakeHubDir = path.join(sandboxRoot, "hub-status-ws");
    fs.mkdirSync(fakeHubDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(fakeHubDir, "api-token"), "status-tok", { mode: 0o600 });

    // 1. New server returning extended WorkspaceSummary counts
    const newServerReport = await probeHubStatus({
      dirOverride: fakeHubDir,
      urlOverride: "http://127.0.0.1:9900",
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return new Response(
            JSON.stringify({ ok: true, data: { name: "hub-bot", version: "0.4.0", uptime: 99, locked: false }, requestId: "req_1" }),
            { status: 200 },
          );
        }
        if (url.endsWith("/api/bots")) {
          return new Response(
            JSON.stringify({ ok: true, data: { bots: [] }, requestId: "req_2" }),
            { status: 200 },
          );
        }
        if (url.endsWith("/api/workspaces")) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                workspaces: [
                  {
                    workspace: { id: "ws-default", name: "默认项目" },
                    botCount: 3,
                    runningBotCount: 2,
                    unreadMailCount: 1,
                    unreadActionCount: 4,
                    openTodoCount: 5,
                    scheduledTimerCount: 2,
                  },
                ],
              },
              requestId: "req_3",
            }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 404 });
      },
    });
    const newFormatted = formatHubProbeReport(newServerReport, "status");
    expect(newFormatted).toContain("项目汇总 (1):");
    expect(newFormatted).toContain("默认项目 (ws-default)");
    expect(newFormatted).toContain("待处理:4");
    expect(newFormatted).toContain("待办:5");
    expect(newFormatted).toContain("定时:2");

    // 2. Older server omitting the 3 new WorkspaceSummary fields -> degrades cleanly without undefined/NaN
    const legacyServerReport = await probeHubStatus({
      dirOverride: fakeHubDir,
      urlOverride: "http://127.0.0.1:9900",
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return new Response(
            JSON.stringify({ ok: true, data: { name: "hub-bot", version: "0.3.0", uptime: 50, locked: false }, requestId: "req_1" }),
            { status: 200 },
          );
        }
        if (url.endsWith("/api/bots")) {
          return new Response(
            JSON.stringify({ ok: true, data: { bots: [] }, requestId: "req_2" }),
            { status: 200 },
          );
        }
        if (url.endsWith("/api/workspaces")) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                workspaces: [
                  {
                    workspace: { id: "ws-default", name: "旧版项目" },
                    botCount: 1,
                    runningBotCount: 1,
                    unreadMailCount: 0,
                  },
                ],
              },
              requestId: "req_3",
            }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 404 });
      },
    });
    const legacyFormatted = formatHubProbeReport(legacyServerReport, "status");
    expect(legacyFormatted).toContain("旧版项目 (ws-default) — Bot:1/1 · 未读邮件:0");
    expect(legacyFormatted).not.toContain("undefined");
    expect(legacyFormatted).not.toContain("NaN");
  });

  test("hub-bot scout [--probe] [--json] parses flags, unwraps ApiEnvelope, and displays redacted providers/gates/leases", async () => {
    expect(parseCliArgs(["scout", "--probe", "--json"])).toMatchObject({
      command: "scout",
      probe: true,
      json: true,
      unknownFlags: [],
    });

    const fakeHubDir = path.join(sandboxRoot, "hub-scout-cli");
    fs.mkdirSync(fakeHubDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(fakeHubDir, "api-token"), "scout-cli-tok", { mode: 0o600 });

    const seenUrls: string[] = [];
    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      seenUrls.push(url);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      expect(headers.Authorization).toBe("Bearer scout-cli-tok");
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            scout: {
              enabled: true,
              defaultProvider: "home",
              maxConcurrency: 8,
              maxSessions: 4,
              idleTtlSeconds: 180,
              defaultWaitMs: 15000,
              maxBatchTasks: 8,
              allowRemoteWorkspaceIds: [],
              providers: [],
            },
            status: {
              enabled: true,
              configured: true,
              defaultProvider: "home",
              providers: [
                {
                  name: "home",
                  baseUrl: "http://127.0.0.1:8080/v1",
                  defaultModel: "deepseek-flash",
                  models: [{ id: "deepseek-flash" }],
                  maxConcurrency: 4,
                  localOnly: true,
                  apiKeyConfigured: true,
                  apiKeyPreview: "sk-h***",
                  ...(url.includes("probe=true") ? { probe: { ok: true, latencyMs: 18, modelIds: ["deepseek-flash"] } } : {}),
                },
              ],
              gates: {
                global: { max: 8, running: 1, queued: 0, free: 7 },
                providers: { home: { max: 4, running: 1, queued: 0, free: 3 } },
              },
              leases: [
                {
                  leaseId: "sl-1",
                  laneId: "lane-1",
                  ownerBotId: "bot-1",
                  workspaceId: "ws-default",
                  provider: "home",
                  model: "deepseek-flash",
                  state: "held_idle",
                  lastPrompt: 1200,
                  maxTokens: 400000,
                  contextStatus: "ok",
                  taskCount: 2,
                },
              ],
              batches: [
                {
                  batchId: "sb-1",
                  ownerBotId: "bot-1",
                  workspaceId: "ws-default",
                  status: "completed",
                  done: 2,
                  total: 2,
                  detached: true,
                },
              ],
            },
          },
          requestId: "req_scout_cli",
        }),
        { status: 200 },
      );
    };

    const outLines: string[] = [];
    const errLines: string[] = [];
    const deps = {
      env: { HUB_BOT_DIR: fakeHubDir, HUB_BOT_URL: "http://127.0.0.1:9900" },
      fetchImpl: mockFetch,
      stdout: (m: string) => outLines.push(m),
      stderr: (m: string) => errLines.push(m),
    };

    expect(await runCli(["scout", "--probe"], deps)).toBe(0);
    expect(seenUrls[0]).toBe("http://127.0.0.1:9900/api/settings/scout?probe=true");
    expect(outLines.at(-1)).toContain("hub-scout");
    expect(outLines.at(-1)).toContain("已启用");
    expect(outLines.at(-1)).toContain("本地/局域网");
    expect(outLines.at(-1)).toContain("sk-h***");
    expect(outLines.at(-1)).toContain("探活:✓ 18ms");
    expect(outLines.at(-1)).toContain("sl-1 [lane-1]");
    expect(outLines.at(-1)).toContain("sb-1 (completed)");

    expect(await runCli(["scout", "--json"], deps)).toBe(0);
    expect(JSON.parse(outLines.at(-1)!).status.configured).toBe(true);

    // API error surfaces standard [error.code] message (requestId=...)
    const errCode = await runCli(["scout"], {
      ...deps,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: false,
            error: { code: "UNAUTHORIZED", message: "未授权访问快筛状态" },
            requestId: "req_scout_401",
          }),
          { status: 401 },
        ),
    });
    expect(errCode).toBe(1);
    expect(errLines.at(-1)).toContain("[UNAUTHORIZED] 未授权访问快筛状态 (requestId=req_scout_401)");
  });

  test("hub-bot announcements [--workspace <id>] [--json] queries workspace announcements and handles ApiEnvelope errors", async () => {
    expect(parseCliArgs(["announcements", "--workspace", "ws-alpha", "--json"])).toMatchObject({
      command: "announcements",
      workspace: "ws-alpha",
      json: true,
      unknownFlags: [],
    });

    const fakeHubDir = path.join(sandboxRoot, "hub-announcements-cli");
    fs.mkdirSync(fakeHubDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(fakeHubDir, "api-token"), "ann-cli-tok", { mode: 0o600 });

    const seenUrls: string[] = [];
    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      seenUrls.push(url);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      expect(headers.Authorization).toBe("Bearer ann-cli-tok");
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            workspaceId: url.includes("ws-alpha") ? "ws-alpha" : "ws-default",
            announcements: [
              {
                key: "onboarding/welcome",
                workspaceId: url.includes("ws-alpha") ? "ws-alpha" : "ws-default",
                title: "项目架构与开发红线",
                body: "请先阅读黑板契约后再动手改代码。",
                pinnedForNewBots: true,
                blackboardRefs: ["contract/workspace-announcements-v1"],
                createdByBotId: "bot-leader",
                createdByName: "项目架构师",
                version: 2,
                createdAt: "2026-12-25T05:00:00.000Z",
                updatedAt: "2026-12-25T05:10:00.000Z",
                readBy: { "bot-leader": 2, "bot-worker": 2 },
              },
            ],
          },
          requestId: "req_ann_1",
        }),
        { status: 200 },
      );
    };

    const outLines: string[] = [];
    const errLines: string[] = [];
    const deps = {
      env: { HUB_BOT_DIR: fakeHubDir, HUB_BOT_URL: "http://127.0.0.1:9900" },
      fetchImpl: mockFetch,
      stdout: (m: string) => outLines.push(m),
      stderr: (m: string) => errLines.push(m),
    };

    // Default workspace -> ws-default
    expect(await runCli(["announcements"], deps)).toBe(0);
    expect(seenUrls[0]).toBe("http://127.0.0.1:9900/api/workspaces/ws-default/announcements");
    expect(outLines.at(-1)).toContain("项目全局公告邮箱 (项目: ws-default)");
    expect(outLines.at(-1)).toContain("常驻新人信: 1/5");
    expect(outLines.at(-1)).toContain("📌常驻新人");
    expect(outLines.at(-1)).toContain("onboarding/welcome · v2");
    expect(outLines.at(-1)).toContain("contract/workspace-announcements-v1");

    // Explicit --workspace + --json
    expect(await runCli(["announcements", "--workspace", "ws-alpha", "--json"], deps)).toBe(0);
    expect(seenUrls[1]).toBe("http://127.0.0.1:9900/api/workspaces/ws-alpha/announcements");
    const parsedJson = JSON.parse(outLines.at(-1)!);
    expect(parsedJson.workspaceId).toBe("ws-alpha");
    expect(parsedJson.announcements).toHaveLength(1);
    expect(parsedJson.announcements[0].version).toBe(2);

    // Error envelope surfaces [error.code] message (requestId=...)
    const errCode = await runCli(["announcements", "--workspace", "ws-missing"], {
      ...deps,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: false,
            error: { code: "WORKSPACE_NOT_FOUND", message: "顶层项目不存在: ws-missing" },
            requestId: "req_ann_404",
          }),
          { status: 404 },
        ),
    });
    expect(errCode).toBe(1);
    expect(errLines.at(-1)).toContain("[WORKSPACE_NOT_FOUND] 顶层项目不存在: ws-missing (requestId=req_ann_404)");
  });

  test("hub-bot tables [--workspace] [--table] [--group-by] [--json] queries table list & grouped rows and surfaces ApiEnvelope errors", async () => {
    expect(
      parseCliArgs(["tables", "--workspace", "ws-1", "--table", "roadmap", "--group-by=priority", "--json"]),
    ).toMatchObject({
      command: "tables",
      workspace: "ws-1",
      table: "roadmap",
      groupBy: "priority",
      json: true,
      unknownFlags: [],
    });

    const fakeHubDir = path.join(sandboxRoot, "hub-tables-cli");
    fs.mkdirSync(fakeHubDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(fakeHubDir, "api-token"), "tbl-cli-tok", { mode: 0o600 });

    const seenUrls: string[] = [];
    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      seenUrls.push(url);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      expect(headers.Authorization).toBe("Bearer tbl-cli-tok");

      if (url.endsWith("/api/workspaces/ws-default/tables")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              workspaceId: "ws-default",
              tables: [
                {
                  table: {
                    id: "roadmap",
                    workspaceId: "ws-default",
                    name: "迭代需求排期表",
                    description: "L0 与 L1 共用规划表",
                    codePrefix: "HUB",
                    nextSeq: 3,
                    schemaVersion: 2,
                    statusOptions: [],
                    columns: [{ key: "priority", label: "优先级", type: "single_select" }],
                    defaultGroupBy: "status",
                    createdAt: "2026-12-25T06:00:00.000Z",
                    updatedAt: "2026-12-25T06:10:00.000Z",
                  },
                  rowCount: 2,
                  statusCounts: { todo: 1, active: 0, review: 1, done: 0 },
                },
              ],
            },
            requestId: "req_tbl_list",
          }),
          { status: 200 },
        );
      }

      if (url.includes("/api/workspaces/ws-1/tables/roadmap/rows")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              workspaceId: "ws-1",
              table: {
                id: "roadmap",
                workspaceId: "ws-1",
                name: "迭代需求排期表",
                codePrefix: "HUB",
                nextSeq: 2,
                schemaVersion: 1,
                statusOptions: [],
                columns: [],
                createdAt: "2026-12-25T06:00:00.000Z",
                updatedAt: "2026-12-25T06:00:00.000Z",
              },
              rows: [
                {
                  id: "row-1",
                  tableId: "roadmap",
                  workspaceId: "ws-1",
                  code: "HUB-1",
                  title: "落地多维表格引擎",
                  statusId: "review",
                  statusSemantic: "review",
                  statusLabel: "待我验收",
                  cells: { priority: "p0" },
                  ownerName: "hub后端",
                  linkedTasksSummary: {
                    total: 2,
                    pending: 0,
                    inProgress: 1,
                    review: 0,
                    completed: 1,
                    blocked: 0,
                  },
                  updatedAt: "2026-12-25T06:20:00.000Z",
                },
              ],
              groups: [
                {
                  key: "p0",
                  label: "P0 紧急",
                  tone: "red",
                  count: 1,
                  rows: [
                    {
                      id: "row-1",
                      tableId: "roadmap",
                      workspaceId: "ws-1",
                      code: "HUB-1",
                      title: "落地多维表格引擎",
                      statusId: "review",
                      statusSemantic: "review",
                      statusLabel: "待我验收",
                      cells: { priority: "p0" },
                      ownerName: "hub后端",
                      linkedTasksSummary: {
                        total: 2,
                        pending: 0,
                        inProgress: 1,
                        review: 0,
                        completed: 1,
                        blocked: 0,
                      },
                      updatedAt: "2026-12-25T06:20:00.000Z",
                    },
                  ],
                },
              ],
            },
            requestId: "req_tbl_rows",
          }),
          { status: 200 },
        );
      }

      return new Response(
        JSON.stringify({
          ok: false,
          error: { code: "TABLE_NOT_FOUND", message: "项目多维表格不存在: missing" },
          requestId: "req_tbl_404",
        }),
        { status: 404 },
      );
    };

    const outLines: string[] = [];
    const errLines: string[] = [];
    const deps = {
      env: { HUB_BOT_DIR: fakeHubDir, HUB_BOT_URL: "http://127.0.0.1:9900" },
      fetchImpl: mockFetch,
      stdout: (m: string) => outLines.push(m),
      stderr: (m: string) => errLines.push(m),
    };

    // 1. Table list
    expect(await runCli(["tables"], deps)).toBe(0);
    expect(seenUrls[0]).toBe("http://127.0.0.1:9900/api/workspaces/ws-default/tables");
    expect(outLines.at(-1)).toContain("项目多维表格列表 (项目: ws-default)");
    expect(outLines.at(-1)).toContain("迭代需求排期表 [roadmap]");
    expect(outLines.at(-1)).toContain("待排期:1 | 进行中:0 | 待验收:1 | 已完成:0");

    // 2. Grouped rows
    expect(await runCli(["tables", "--workspace", "ws-1", "--table", "roadmap", "--group-by", "priority"], deps)).toBe(0);
    expect(seenUrls[1]).toBe("http://127.0.0.1:9900/api/workspaces/ws-1/tables/roadmap/rows?groupBy=priority");
    expect(outLines.at(-1)).toContain("[P0 紧急] (1)");
    expect(outLines.at(-1)).toContain("[HUB-1] (待我验收) 落地多维表格引擎");
    expect(outLines.at(-1)).toContain("任务:1/2");

    // 3. --json output
    expect(await runCli(["tables", "--workspace", "ws-1", "--table", "roadmap", "--json"], deps)).toBe(0);
    const jsonData = JSON.parse(outLines.at(-1)!);
    expect(jsonData.rows[0].code).toBe("HUB-1");

    // 4. --group-by without --table rejected cleanly
    expect(await runCli(["tables", "--group-by", "status"], deps)).toBe(1);
    expect(errLines.at(-1)).toContain("--table");

    // 5. 404 TABLE_NOT_FOUND surfaces formatted error envelope
    expect(await runCli(["tables", "--table", "missing"], deps)).toBe(1);
    expect(errLines.at(-1)).toContain("[TABLE_NOT_FOUND] 项目多维表格不存在: missing (requestId=req_tbl_404)");
  });
});
