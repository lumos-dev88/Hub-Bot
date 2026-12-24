import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveAsr } from "./asr.js";

const savedNew = process.env.HUB_BOT_ASR_HOOK;
const savedLegacy = process.env.FORGE_HUB_ASR_HOOK;
const tempDirs: string[] = [];

afterEach(() => {
  if (savedNew === undefined) delete process.env.HUB_BOT_ASR_HOOK;
  else process.env.HUB_BOT_ASR_HOOK = savedNew;
  if (savedLegacy === undefined) delete process.env.FORGE_HUB_ASR_HOOK;
  else process.env.FORGE_HUB_ASR_HOOK = savedLegacy;
  while (tempDirs.length > 0) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("resolveAsr hook service", () => {
  test("returns null when no ASR hook is configured", async () => {
    delete process.env.HUB_BOT_ASR_HOOK;
    delete process.env.FORGE_HUB_ASR_HOOK;
    expect(await resolveAsr("wechat", "/tmp/nonexistent.ogg")).toBeNull();
  });

  test("executes configured HUB_BOT_ASR_HOOK script and returns trimmed transcript", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-asr-test-"));
    tempDirs.push(dir);
    const hookPath = path.join(dir, "mock-asr.sh");
    fs.writeFileSync(hookPath, '#!/bin/bash\nprintf "  你好，钉钉语音转写 ($3)  " > "$2"\n', { mode: 0o755 });
    process.env.HUB_BOT_ASR_HOOK = hookPath;

    const audioFile = path.join(dir, "sample.ogg");
    fs.writeFileSync(audioFile, "fake-audio", "utf-8");

    const text = await resolveAsr("dingtalk", audioFile);
    expect(text).toBe("你好，钉钉语音转写 (dingtalk)");
  });
});
