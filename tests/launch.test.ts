/**
 * 启动入口脚本的测试：scripts/claude-devtailor.sh + scripts/install-devtailor-skill.sh
 *
 * 全部用临时目录 + 环境变量覆盖，不碰真实 home、不碰真实 Hub、不 exec claude。
 * 需要 bash（macOS/Linux 自带）。
 */
import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const LAUNCH = path.join(REPO_ROOT, "scripts", "claude-devtailor.sh");
const INSTALL_SKILL = path.join(REPO_ROOT, "scripts", "install-devtailor-skill.sh");

function tmpdir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** createHash("sha256").update(realpath).digest("hex").slice(0, 12) —— 与 hub-client 同算法 */
function expectedProjectId(realpath: string): string {
  return createHash("sha256").update(realpath).digest("hex").slice(0, 12);
}

async function run(
  script: string,
  args: string[],
  opts: { cwd: string; env?: Record<string, string> },
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["bash", script, ...args], {
    cwd: opts.cwd,
    env: {
      ...process.env,
      // 默认：不跑网络检查、不 exec
      CLAUDE_DEVTAILOR_DRY_RUN: "1",
      CLAUDE_DEVTAILOR_SKIP_CHECKS: "1",
      CLAUDE_SKILLS_DIR: path.join(opts.cwd, ".no-skills"),
      ...opts.env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

describe("claude-devtailor.sh", () => {
  it("dry-run 打印 channel flag、DEVTAILOR_PROJECT_DIR(realpath)，且不含 plugin 形态", async () => {
    const dir = tmpdir("dt-launch-");
    const real = fs.realpathSync(dir);
    const { code, stdout, stderr } = await run(LAUNCH, [], { cwd: dir });

    expect(code).toBe(0);
    expect(stdout).toContain("--dangerously-load-development-channels server:hub");
    expect(stdout).toContain(`DEVTAILOR_PROJECT_DIR=${real}`);
    // 项目身份行是诊断信息，走 stderr（stdout 留给 dry-run 的计划 / 真跑时的 claude）
    expect(stderr).toContain(`project=${path.basename(real)} id=${expectedProjectId(real)}`);
    // plugin 形态已废弃：参数里不能出现
    expect(stdout).not.toContain("--plugin-dir");
  });

  it("符号链接目录用 realpath 算 projectId，并在打印的 cd 里用 realpath", async () => {
    const base = tmpdir("dt-launch-link-");
    const realDir = path.join(base, "real-project");
    fs.mkdirSync(realDir);
    const linkDir = path.join(base, "link-project");
    fs.symlinkSync(realDir, linkDir);

    // macOS 上 /var -> /private/var，脚本用的是 pwd -P（全解析），这里也全解析后再比
    const real = fs.realpathSync(realDir);
    const { code, stdout, stderr } = await run(LAUNCH, [], { cwd: linkDir });

    expect(code).toBe(0);
    expect(stdout).toContain(`DEVTAILOR_PROJECT_DIR=${real}`);
    expect(stderr).toContain(`id=${expectedProjectId(real)}`);
    expect(stderr).not.toContain(`id=${expectedProjectId(linkDir)}`);
  });

  it("用户参数原样透传，且一定出现在 channel flag 之后", async () => {
    const dir = tmpdir("dt-launch-args-");
    const { code, stdout } = await run(LAUNCH, ["--resume", "abc", "--model=opus"], { cwd: dir });

    expect(code).toBe(0);
    const claudeLine = stdout.split("\n").find((line) => line.startsWith("claude "));
    expect(claudeLine).toBeDefined();
    if (!claudeLine) return;
    const flagAt = claudeLine.indexOf("--dangerously-load-development-channels server:hub");
    const resumeAt = claudeLine.indexOf("--resume abc");
    const modelAt = claudeLine.indexOf("--model=opus");
    expect(flagAt).toBeGreaterThanOrEqual(0);
    expect(resumeAt).toBeGreaterThan(flagAt);
    expect(modelAt).toBeGreaterThan(resumeAt);
  });

  it("DEVTAILOR_CHANNEL_ENTRY 覆盖 channel 条目", async () => {
    const dir = tmpdir("dt-launch-entry-");
    const { code, stdout } = await run(LAUNCH, [], {
      cwd: dir,
      env: { DEVTAILOR_CHANNEL_ENTRY: "server:hub-local" },
    });

    expect(code).toBe(0);
    expect(stdout).toContain("--dangerously-load-development-channels server:hub-local");
  });

  it("同一目录两次运行的命令行完全一致（顺序稳定）", async () => {
    const dir = tmpdir("dt-launch-stable-");
    const args = ["--resume", "abc", "--model", "opus"];
    const first = await run(LAUNCH, args, { cwd: dir });
    const second = await run(LAUNCH, args, { cwd: dir });

    const lineOf = (out: string) => out.split("\n").filter((l) => l.startsWith("claude ")).join("\n");
    expect(lineOf(first.stdout)).toBe(lineOf(second.stdout));
    // 每个参数都还在，顺序与用户给的顺序一致
    expect(lineOf(first.stdout)).toContain("--resume abc --model opus");
  });

  it("Hub 不活时退出码非 0，提示含 kickstart", async () => {
    const dir = tmpdir("dt-launch-hub-");
    const { code, stderr } = await run(LAUNCH, [], {
      cwd: dir,
      // 未监听的端口 + 允许跑网络检查（只跳 mcp，Hub 检查照跑）
      env: {
        FORGE_HUB_URL: "http://127.0.0.1:1",
        CLAUDE_DEVTAILOR_SKIP_CHECKS: "mcp",
      },
    });

    expect(code).not.toBe(0);
    expect(stderr).toContain("kickstart");
    expect(stderr).toContain("com.forge-hub");
  });

  it("~/.claude.json 里没有 mcpServers.hub 时提示安装并退出", async () => {
    const dir = tmpdir("dt-launch-mcp-");
    const cfg = path.join(dir, "claude.json");
    fs.writeFileSync(cfg, JSON.stringify({ mcpServers: {} }));
    const { code, stderr } = await run(LAUNCH, [], {
      cwd: dir,
      env: {
        CLAUDE_DEVTAILOR_CONFIG: cfg,
        // Hub / 通道检查要真网络，这里只测 MCP 注册检查
        CLAUDE_DEVTAILOR_SKIP_CHECKS: "hub,devtailor",
      },
    });

    expect(code).not.toBe(0);
    expect(stderr).toContain("mcpServers.hub");
    expect(stderr).toContain("bun cli.ts install");
  });

  it("mcpServers.hub 的 args[0] 文件不存在时同样提示安装", async () => {
    const dir = tmpdir("dt-launch-mcp-missing-");
    const cfg = path.join(dir, "claude.json");
    fs.writeFileSync(
      cfg,
      JSON.stringify({ mcpServers: { hub: { command: "bun", args: [path.join(dir, "nope", "hub-channel.ts")] } } }),
    );
    const { code, stderr } = await run(LAUNCH, [], {
      cwd: dir,
      env: { CLAUDE_DEVTAILOR_CONFIG: cfg, CLAUDE_DEVTAILOR_SKIP_CHECKS: "hub,devtailor" },
    });

    expect(code).not.toBe(0);
    expect(stderr).toContain("hub-channel.ts");
    expect(stderr).toContain("bun cli.ts install");
  });

  it("mcpServers.hub 指向存在的文件时放行（继续走到 dry-run 输出）", async () => {
    const dir = tmpdir("dt-launch-mcp-ok-");
    const cfg = path.join(dir, "claude.json");
    const channelFile = path.join(dir, "hub-channel.ts");
    fs.writeFileSync(channelFile, "// stub\n");
    fs.writeFileSync(cfg, JSON.stringify({ mcpServers: { hub: { command: "bun", args: [channelFile] } } }));
    const { code, stdout } = await run(LAUNCH, [], {
      cwd: dir,
      env: { CLAUDE_DEVTAILOR_CONFIG: cfg, CLAUDE_DEVTAILOR_SKIP_CHECKS: "hub,devtailor" },
    });

    expect(code).toBe(0);
    expect(stdout).toContain("--dangerously-load-development-channels server:hub");
  });

  it("脚本静态文本不含 plugin 形态 / next-session / HUB_API_TOKEN", () => {
    const script = fs.readFileSync(LAUNCH, "utf-8");
    expect(script).not.toContain("--plugin-dir");
    expect(script).not.toContain("plugin:devtailor");
    expect(script).not.toContain("next-session");
    expect(script).not.toContain("HUB_API_TOKEN");
    // 不自己启动 Hub
    expect(script).not.toMatch(/bun\s+\S*hub\.ts\s*&/);
  });

  it("打印的同意提醒走 stderr，不污染 stdout", async () => {
    const dir = tmpdir("dt-launch-notice-");
    const { stdout, stderr } = await run(LAUNCH, [], { cwd: dir });
    expect(stderr).toContain("--dangerously-load-development-channels");
    expect(stdout).not.toContain("注意");
  });
});

describe("skills/devtailor-browser/SKILL.md", () => {
  const skillPath = path.join(REPO_ROOT, "skills", "devtailor-browser", "SKILL.md");

  it("frontmatter 有效，description 用 hub 的 channel 形态（不是 plugin 形态）", () => {
    const skill = fs.readFileSync(skillPath, "utf-8");
    expect(skill.startsWith("---\n")).toBe(true);
    const frontmatter = skill.split("---\n")[1] ?? "";
    expect(frontmatter).toContain("name: devtailor-browser");
    expect(frontmatter).toMatch(/description: .+hub_channel="devtailor"/);
    expect(skill).not.toContain("plugin:devtailor");
    expect(skill).toContain('<channel source="hub" hub_channel="devtailor" kind="review">');
  });

  it("保留 7 条工作流要点 + 新补充（mcp__hub__ 前缀、Hub 数据目录、其它通道、排查小节）", () => {
    const skill = fs.readFileSync(skillPath, "utf-8");
    // 7 条要点都在（编号 1..8，新增了一条“截图不在项目里”）
    for (const n of ["1.", "2.", "3.", "4.", "5.", "6.", "7.", "8."]) {
      expect(skill).toContain(`\n${n} **`);
    }
    expect(skill).toContain("mcp__hub__get_page_snapshot");
    expect(skill).toContain("mcp__hub__reply");
    expect(skill).toContain("~/.forge-hub/devtailor/images/");
    expect(skill).toContain("FORGE_HUB_DIR");
    expect(skill).toContain("hub_reply");
    expect(skill).toContain("127.0.0.1:34781/health");
    expect(skill).toContain("NO_ACTIVE_TAB");
    expect(skill).toContain("scripts/claude-devtailor.sh");
    expect(skill).toContain("fh hub status");
    // 旧文案里的重复编号 3. 已修；旧路径不再出现
    expect(skill).not.toContain(".devtailor/images/");
    expect(skill).not.toContain("Never commit .devtailor/");
  });
});

describe("install-devtailor-skill.sh", () => {
  const skillSource = path.join(REPO_ROOT, "skills", "devtailor-browser");

  it("安装为指向仓库的符号链接，幂等", async () => {
    const dir = tmpdir("dt-skill-");
    const skillsDir = path.join(dir, "skills");
    const env = { CLAUDE_SKILLS_DIR: skillsDir, CLAUDE_DEVTAILOR_DRY_RUN: "0" };

    const first = await run(INSTALL_SKILL, [], { cwd: dir, env });
    expect(first.code).toBe(0);
    const link = path.join(skillsDir, "devtailor-browser");
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(link)).toBe(fs.realpathSync(skillSource));
    expect(fs.existsSync(path.join(link, "SKILL.md"))).toBe(true);

    const second = await run(INSTALL_SKILL, [], { cwd: dir, env });
    expect(second.code).toBe(0);
    expect(second.stdout).toContain("无需改动");
    expect(fs.realpathSync(link)).toBe(fs.realpathSync(skillSource));
  });

  it("目标已指向别处时报错且不覆盖", async () => {
    const dir = tmpdir("dt-skill-conflict-");
    const skillsDir = path.join(dir, "skills");
    fs.mkdirSync(skillsDir, { recursive: true });
    const other = path.join(dir, "other-skill");
    fs.mkdirSync(other);
    const link = path.join(skillsDir, "devtailor-browser");
    fs.symlinkSync(other, link);

    const res = await run(INSTALL_SKILL, [], { cwd: dir, env: { CLAUDE_SKILLS_DIR: skillsDir } });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("不是本仓库");
    expect(fs.realpathSync(link)).toBe(fs.realpathSync(other));
  });

  it("目标已是真实目录时报错且不删", async () => {
    const dir = tmpdir("dt-skill-dir-");
    const skillsDir = path.join(dir, "skills");
    const real = path.join(skillsDir, "devtailor-browser");
    fs.mkdirSync(real, { recursive: true });
    fs.writeFileSync(path.join(real, "SKILL.md"), "old copy\n");

    const res = await run(INSTALL_SKILL, [], { cwd: dir, env: { CLAUDE_SKILLS_DIR: skillsDir } });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("不是符号链接");
    expect(fs.readFileSync(path.join(real, "SKILL.md"), "utf-8")).toBe("old copy\n");
  });

  it("--uninstall 只删指向本仓库的链接", async () => {
    const dir = tmpdir("dt-skill-uninstall-");
    const skillsDir = path.join(dir, "skills");
    const env = { CLAUDE_SKILLS_DIR: skillsDir };

    await run(INSTALL_SKILL, [], { cwd: dir, env });
    const link = path.join(skillsDir, "devtailor-browser");
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);

    const res = await run(INSTALL_SKILL, ["--uninstall"], { cwd: dir, env });
    expect(res.code).toBe(0);
    expect(fs.existsSync(link)).toBe(false);
    // 源目录当然还在
    expect(fs.existsSync(path.join(skillSource, "SKILL.md"))).toBe(true);
  });

  it("--dry-run 不创建任何东西", async () => {
    const dir = tmpdir("dt-skill-dry-");
    const skillsDir = path.join(dir, "skills");
    const res = await run(INSTALL_SKILL, ["--dry-run"], { cwd: dir, env: { CLAUDE_SKILLS_DIR: skillsDir } });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("[dry-run]");
    expect(fs.existsSync(skillsDir)).toBe(false);
  });

  it("不认识的参数报错退出", async () => {
    const dir = tmpdir("dt-skill-arg-");
    const res = await run(INSTALL_SKILL, ["--bogus"], { cwd: dir, env: {} });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("--bogus");
  });

  it("--uninstall 不动指向别处的链接", async () => {    const dir = tmpdir("dt-skill-uninstall-other-");
    const skillsDir = path.join(dir, "skills");
    fs.mkdirSync(skillsDir, { recursive: true });
    const other = path.join(dir, "other-skill");
    fs.mkdirSync(other);
    const link = path.join(skillsDir, "devtailor-browser");
    fs.symlinkSync(other, link);

    const res = await run(INSTALL_SKILL, ["--uninstall"], { cwd: dir, env: { CLAUDE_SKILLS_DIR: skillsDir } });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("保留不动");
    expect(fs.realpathSync(link)).toBe(fs.realpathSync(other));
  });
});
