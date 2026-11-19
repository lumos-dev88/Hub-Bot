/**
 * Forge Hub — 统一聊天历史
 *
 * 每通道一份 jsonl: ~/.forge-hub/state/{channel}/chat-history.jsonl
 * 每行 JSON: { ts, direction: "in" | "out", from, text }
 *
 * in  = 从通道收到的消息（通道层 append）
 * out = Hub 发出的消息（send handler append）
 */

import fs from "node:fs";
import { HUB_DIR, logError, recordOutbound } from "./config.js";
import { getChannelInstanceCount, getInstances } from "./instance-manager.js";
import { getCurrentConfig } from "./hub-state.js";
import { enqueueAppend } from "./write-queue.js";
import { indexMessage } from "./search.js";

export interface HistoryEntry {
  ts: string;
  [key: string]: unknown;
}

function historyFilePath(channel: string): string {
  return `${HUB_DIR}/state/${channel}/chat-history.jsonl`;
}

/**
 * 消息域隔离：这些通道的内容（元素/selector/outerHTML/截图路径等调试上下文）不进主历史、
 * 不进搜索索引、不进 hub_replay_history / ready 回放。见 DEVTAILOR.md「消息域隔离」。
 */
export const HISTORY_ISOLATED_CHANNELS: ReadonlySet<string> = new Set(["devtailor"]);

export function isHistoryIsolated(channel: string): boolean {
  return HISTORY_ISOLATED_CHANNELS.has(channel);
}

export function appendHistory(channel: string, direction: "in" | "out", from: string, text: string): void {
  if (isHistoryIsolated(channel)) return;
  if (direction === "out") recordOutbound(channel);
  const entry = JSON.stringify({ ts: new Date().toISOString(), direction, from, text });
  enqueueAppend(historyFilePath(channel), entry + "\n", {
    dirMode: 0o700,
    fileMode: 0o600,
    onError: (err) => { logError(`历史写入失败 (${channel}): ${String(err)}`); },
  });
  indexMessage(channel, direction, from, text);
}

export async function readRecentHistory(channel: string, limit: number, sinceTs?: string): Promise<HistoryEntry[]> {
  if (isHistoryIsolated(channel)) return [];
  return await readRecentHistoryFile(historyFilePath(channel), limit, sinceTs);
}

export async function readRecentHistoryFile(
  filePath: string,
  limit: number,
  sinceTs?: string,
): Promise<HistoryEntry[]> {
  if (limit <= 0) return [];

  let file: fs.promises.FileHandle | null = null;
  try {
    file = await fs.promises.open(filePath, "r");
    const stat = await file.stat();
    if (stat.size <= 0) return [];

    const chunkSize = 64 * 1024;
    let position = stat.size;
    let remainder = "";
    const entries: HistoryEntry[] = [];

    const pushLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const entry = JSON.parse(trimmed) as HistoryEntry;
        if (sinceTs && (typeof entry.ts !== "string" || entry.ts <= sinceTs)) return;
        entries.push(entry);
      } catch { /* malformed JSON line — skip */ }
    };

    while (position > 0 && entries.length < limit) {
      const readSize = Math.min(chunkSize, position);
      position -= readSize;
      const buffer = Buffer.alloc(readSize);
      const { bytesRead } = await file.read(buffer, 0, readSize, position);
      const chunk = buffer.toString("utf-8", 0, bytesRead);
      const combined = chunk + remainder;
      const parts = combined.split("\n");
      remainder = parts.shift() ?? "";
      for (let i = parts.length - 1; i >= 0 && entries.length < limit; i--) {
        pushLine(parts[i]);
      }
    }

    if (entries.length < limit && remainder) {
      pushLine(remainder);
    }

    return entries.reverse();
  } catch (err) {
    if (String(err).includes("ENOENT")) return [];
    throw err;
  } finally {
    await file?.close();
  }
}

/**
 * 出站消息的 from 字段。
 * Resolution: HUB_AGENT_NAME env > hub-config.json agent_name > "Forge"
 * 多实例在线时追加 instance label 做 disambiguate。
 */
export function getOutboundFrom(instanceId: string | undefined): string {
  const rawName = process.env.HUB_AGENT_NAME || getCurrentConfig().agent_name || "Forge";
  const baseName = rawName.replace(/[\n\r\x00-\x1f]/g, "").trim().slice(0, 50) || "Forge";
  if (!instanceId) return baseName;
  const instances = getInstances();
  const inst = instances.get(instanceId);
  if (!inst) return baseName;
  if (getChannelInstanceCount() <= 1) return baseName;
  if (inst.description && inst.tag) return `${baseName} (${inst.description}@${inst.tag})`;
  if (inst.description) return `${baseName} (${inst.description})`;
  if (inst.tag) return `${baseName} (@${inst.tag})`;
  return baseName;
}
