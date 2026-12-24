/**
 * Hub-Bot — ASR (Automatic Speech Recognition) Hook Service
 *
 * Hook protocol:
 *   $1 = absolute audio file path
 *   $2 = output UTF-8 text file path
 *   $3 = channel name ("wechat" | "dingtalk" | "feishu")
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { logError } from "../core/config.js";
import { execFileText } from "../core/process-utils.js";

function resolveAsrHookPath(): string {
  return process.env.HUB_BOT_ASR_HOOK?.trim() || process.env.FORGE_HUB_ASR_HOOK?.trim() || "";
}

export async function resolveAsr(channel: string, audioPath: string): Promise<string | null> {
  const hook = resolveAsrHookPath();
  if (!hook) return null;

  let tmpDir: string;
  try {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "hub-asr-"));
    await fs.promises.chmod(tmpDir, 0o700);
  } catch (err) {
    logError(`[asr] 临时目录创建失败: ${String(err)}`);
    return null;
  }

  const textPath = path.join(tmpDir, "out.txt");
  try {
    await execFileText("/bin/bash", [hook, audioPath, textPath, channel], {
      timeout: 30_000,
    });
    try {
      await fs.promises.access(textPath, fs.constants.F_OK);
    } catch {
      logError(`[asr] hook 退出成功但未生成 text 文件: hook=${hook} channel=${channel}`);
      return null;
    }
    const text = (await fs.promises.readFile(textPath, "utf-8")).trim();
    if (!text) {
      logError(`[asr] hook 生成的 text 为空: hook=${hook} channel=${channel}`);
      return null;
    }
    return text;
  } catch (err) {
    logError(`[asr] hook 执行失败 (hook=${hook} channel=${channel}): ${String(err)}`);
    return null;
  } finally {
    try {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
}
