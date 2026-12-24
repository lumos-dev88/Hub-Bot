/**
 * Hub-Bot — TTS (Text-to-Speech) Hook Service
 *
 * Hook protocol:
 *   $1 = UTF-8 text to synthesize
 *   $2 = output MP3 file path
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { logError, resolveFfmpeg } from "../core/config.js";
import { execFileText } from "../core/process-utils.js";

export function resolveTtsHookPath(): string {
  return process.env.HUB_BOT_TTS_HOOK?.trim() || process.env.FORGE_HUB_TTS_HOOK?.trim() || "";
}

export async function synthesizeToOgg(text: string): Promise<string | null> {
  const hook = resolveTtsHookPath();
  if (!hook) {
    logError("TTS 未配置：设置 HUB_BOT_TTS_HOOK 指向你的 TTS 脚本");
    return null;
  }
  const ffmpeg = resolveFfmpeg();
  if (!ffmpeg) {
    logError("找不到 ffmpeg：请安装 ffmpeg 或设置 HUB_BOT_FFMPEG_PATH");
    return null;
  }

  let tmpDir: string;
  try {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "hub-tts-"));
    await fs.promises.chmod(tmpDir, 0o700);
  } catch (err) {
    logError(`TTS 临时目录创建失败: ${String(err)}`);
    return null;
  }
  const mp3 = path.join(tmpDir, "v.mp3");
  const ogg = path.join(tmpDir, "v.ogg");

  try {
    await execFileText("/bin/bash", [hook, text, mp3], { timeout: 15_000 });
    try {
      await fs.promises.access(mp3, fs.constants.F_OK);
    } catch {
      logError(`TTS hook 返回成功但 mp3 文件未生成: ${hook}`);
      try {
        await fs.promises.rm(tmpDir, { recursive: true, force: true });
      } catch {
        // cleanup
      }
      return null;
    }
    await execFileText(ffmpeg, ["-y", "-i", mp3, "-c:a", "libopus", "-b:a", "64k", ogg], { timeout: 10_000 });
    try {
      await fs.promises.unlink(mp3);
    } catch {
      // cleanup
    }
    try {
      await fs.promises.access(ogg, fs.constants.F_OK);
    } catch {
      logError(`ffmpeg 退出成功但 ogg 未生成: ffmpeg=${ffmpeg}`);
      try {
        await fs.promises.rm(tmpDir, { recursive: true, force: true });
      } catch {
        // cleanup
      }
      return null;
    }
    return ogg;
  } catch (err) {
    logError(`TTS 合成失败 (hook=${hook}): ${String(err)}`);
    try {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    } catch {
      // cleanup
    }
    return null;
  }
}
