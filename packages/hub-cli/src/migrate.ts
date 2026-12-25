/**
 * Hub-Bot CLI — Non-Destructive Legacy State Migration (`~/.forge-hub` -> `~/.hub-bot`)
 *
 * Copies valid Hub-Bot runtime assets without touching or deleting anything in
 * `~/.forge-hub`:
 *   - `api-token`
 *   - `hub-config.json`
 *   - `state/bots/` (and `bots/` if present)
 *   - `devtailor/`
 *   - `sendable/`
 *
 * Enforces `0o700` on all created directories and `0o600` on sensitive files.
 */

import fs from "node:fs";
import path from "node:path";
import { resolveHomeDir } from "./env.js";

export const MIGRATE_ASSET_ENTRIES = [
  { relPath: "api-token", kind: "file", sensitive: true },
  { relPath: "hub-config.json", kind: "file", sensitive: true },
  { relPath: path.join("state", "bots"), kind: "dir", sensitive: true },
  { relPath: "bots", kind: "dir", sensitive: true },
  { relPath: "devtailor", kind: "dir", sensitive: false },
  { relPath: "sendable", kind: "dir", sensitive: false },
] as const;

const SENSITIVE_FILE_NAMES = new Set([
  "api-token",
  "hub-config.json",
  "bots.json",
  "projects.json",
  "session.json",
  "account.json",
  "credentials.json",
  "tokens.json",
  "allowlist.json",
  "sync-buf.json",
  "messages.jsonl",
]);

export interface MigrateOptions {
  fromDir?: string;
  toDir?: string;
  dryRun?: boolean;
  overwrite?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface MigrateResult {
  fromDir: string;
  toDir: string;
  dryRun: boolean;
  sourceExists: boolean;
  copiedFiles: string[];
  createdDirs: string[];
  skippedExisting: string[];
  skippedSymlinks: string[];
  missingAssets: string[];
}

function isSensitiveFile(relPath: string, forceSensitive: boolean): boolean {
  if (forceSensitive) return true;
  const base = path.basename(relPath);
  return SENSITIVE_FILE_NAMES.has(base) || base.endsWith(".json") || base.endsWith(".jsonl");
}

export function resolveMigratedFileMode(relPath: string, forceSensitive: boolean): number {
  return isSensitiveFile(relPath, forceSensitive) ? 0o600 : 0o644;
}

function ensureSecureDir(dirPath: string, dryRun: boolean, createdSet: Set<string>, rootDir: string): void {
  const rel = path.relative(rootDir, dirPath) || ".";
  if (!fs.existsSync(dirPath)) {
    createdSet.add(rel);
  }
  if (dryRun) return;
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    // best-effort on non-POSIX
  }
}

function copyFileAtomicSecure(srcFile: string, dstFile: string, mode: number): void {
  // Refuse to write through a pre-existing symlink at dstFile
  try {
    const dstStat = fs.lstatSync(dstFile);
    if (dstStat.isSymbolicLink()) {
      fs.unlinkSync(dstFile);
    }
  } catch (err) {
    if ((err as { code?: string })?.code !== "ENOENT") throw err;
  }

  const tmpFile = `${dstFile}.migrate.tmp.${process.pid}.${Date.now()}`;
  try {
    const content = fs.readFileSync(srcFile);
    fs.writeFileSync(tmpFile, content, { mode });
    fs.chmodSync(tmpFile, mode);
    fs.renameSync(tmpFile, dstFile);
    fs.chmodSync(dstFile, mode);
  } catch (err) {
    try {
      fs.rmSync(tmpFile, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

export function migrateLegacyHubDir(opts: MigrateOptions = {}): MigrateResult {
  const env = opts.env ?? process.env;
  const home = resolveHomeDir(env);
  const fromDir = path.resolve(opts.fromDir?.trim() || path.join(home, ".forge-hub"));
  const toDir = path.resolve(opts.toDir?.trim() || path.join(home, ".hub-bot"));
  const dryRun = opts.dryRun === true;
  const overwrite = opts.overwrite === true;

  if (fromDir === toDir) {
    throw new Error(`源目录与目标目录相同 (${fromDir})，无需迁移`);
  }

  const result: MigrateResult = {
    fromDir,
    toDir,
    dryRun,
    sourceExists: fs.existsSync(fromDir),
    copiedFiles: [],
    createdDirs: [],
    skippedExisting: [],
    skippedSymlinks: [],
    missingAssets: [],
  };

  if (!result.sourceExists) {
    return result;
  }

  const createdDirsSet = new Set<string>();
  ensureSecureDir(toDir, dryRun, createdDirsSet, toDir);

  const walkAndCopyDir = (srcDir: string, dstDir: string, relPrefix: string, sensitiveTree: boolean) => {
    ensureSecureDir(dstDir, dryRun, createdDirsSet, toDir);
    const entries = fs.readdirSync(srcDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === ".DS_Store" || entry.name.endsWith(".db-shm") || entry.name.endsWith(".db-wal")) continue;
      const srcPath = path.join(srcDir, entry.name);
      const dstPath = path.join(dstDir, entry.name);
      const relPath = path.join(relPrefix, entry.name);

      const lst = fs.lstatSync(srcPath);
      if (lst.isSymbolicLink()) {
        result.skippedSymlinks.push(relPath);
        continue;
      }

      if (lst.isDirectory()) {
        walkAndCopyDir(srcPath, dstPath, relPath, sensitiveTree);
      } else if (lst.isFile()) {
        if (fs.existsSync(dstPath) && !overwrite) {
          result.skippedExisting.push(relPath);
          continue;
        }
        const fileMode = resolveMigratedFileMode(relPath, sensitiveTree);
        if (!dryRun) {
          ensureSecureDir(path.dirname(dstPath), false, createdDirsSet, toDir);
          copyFileAtomicSecure(srcPath, dstPath, fileMode);
        }
        result.copiedFiles.push(relPath);
      }
    }
  };

  for (const asset of MIGRATE_ASSET_ENTRIES) {
    const srcAsset = path.join(fromDir, asset.relPath);
    const dstAsset = path.join(toDir, asset.relPath);

    if (!fs.existsSync(srcAsset)) {
      // `bots` at top-level is optional fallback; only record canonical missing items
      if (asset.relPath !== "bots") {
        result.missingAssets.push(asset.relPath);
      }
      continue;
    }

    // In legacy ~/.forge-hub, top-level `bots/` held TypeScript source files (`manager.ts`, etc.),
    // while actual Bot data lived in `state/bots/`. Only migrate top-level `bots/` if it holds `bots.json`.
    if (asset.relPath === "bots" && !fs.existsSync(path.join(srcAsset, "bots.json"))) {
      continue;
    }

    const lst = fs.lstatSync(srcAsset);
    if (lst.isSymbolicLink()) {
      result.skippedSymlinks.push(asset.relPath);
      continue;
    }

    if (asset.kind === "file") {
      if (!lst.isFile()) continue;
      if (fs.existsSync(dstAsset) && !overwrite) {
        result.skippedExisting.push(asset.relPath);
        continue;
      }
      const mode = resolveMigratedFileMode(asset.relPath, asset.sensitive);
      if (!dryRun) {
        ensureSecureDir(path.dirname(dstAsset), false, createdDirsSet, toDir);
        copyFileAtomicSecure(srcAsset, dstAsset, mode);
      }
      result.copiedFiles.push(asset.relPath);
    } else if (asset.kind === "dir" && lst.isDirectory()) {
      // Ensure intermediate parent directory (e.g. `state/`) also has 0o700
      const parentDir = path.dirname(dstAsset);
      if (parentDir !== toDir) {
        ensureSecureDir(parentDir, dryRun, createdDirsSet, toDir);
      }
      walkAndCopyDir(srcAsset, dstAsset, asset.relPath, asset.sensitive);
    }
  }

  result.createdDirs = [...createdDirsSet];
  return result;
}

export function formatMigrateResult(res: MigrateResult): string {
  const lines: string[] = [];
  const badge = res.dryRun ? "🔍 [DRY-RUN 预演]" : "📦";
  lines.push(`${badge} Hub-Bot 数据迁移 (${res.fromDir} -> ${res.toDir})`);
  lines.push("────────────────────────────────────────────────────────");

  if (!res.sourceExists) {
    lines.push(`ℹ️  未检测到旧目录 ${res.fromDir}，无需迁移。`);
    return lines.join("\n");
  }

  const actionVerb = res.dryRun ? "将复制" : "已复制";
  lines.push(`${actionVerb}文件 (${res.copiedFiles.length}):`);
  if (res.copiedFiles.length === 0) {
    lines.push("  (无新增文件需要复制)");
  } else {
    for (const f of res.copiedFiles) {
      lines.push(`  + ${f}`);
    }
  }

  if (res.skippedExisting.length > 0) {
    lines.push(`已跳过目标已存在文件 (${res.skippedExisting.length}，使用 --overwrite 可覆盖):`);
    for (const f of res.skippedExisting) {
      lines.push(`  = ${f}`);
    }
  }

  if (res.skippedSymlinks.length > 0) {
    lines.push(`安全跳过符号链接 (${res.skippedSymlinks.length}):`);
    for (const s of res.skippedSymlinks) {
      lines.push(`  ! ${s}`);
    }
  }

  lines.push("");
  lines.push(`✓ 原目录 ${res.fromDir} 保持完整未做任何删除（非破坏性切流）。`);
  if (!res.dryRun) {
    lines.push("✓ 目录权限已设为 0700，凭证与状态文件权限已设为 0600。");
  }
  return lines.join("\n");
}
