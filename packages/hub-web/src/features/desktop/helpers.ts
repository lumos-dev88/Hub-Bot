/**
 * Hub-Bot Web — Pure Helper Utilities for Desktop Views (Slice 2)
 */

import type { QuietHoursConfig } from "./api";

export type SnoozePreset = "1h" | "tonight_18" | "tomorrow_9";

export function computeSnoozePresetIso(preset: SnoozePreset, now: Date = new Date()): string {
  if (preset === "1h") {
    return new Date(now.getTime() + 60 * 60 * 1000).toISOString();
  }
  const target = new Date(now.getTime());
  if (preset === "tonight_18") {
    target.setHours(18, 0, 0, 0);
    if (target.getTime() <= now.getTime()) {
      target.setDate(target.getDate() + 1);
    }
    return target.toISOString();
  }
  target.setDate(target.getDate() + 1);
  target.setHours(9, 0, 0, 0);
  return target.toISOString();
}

export function formatHourLabel(hour: number): string {
  const clamped = ((Math.trunc(hour) % 24) + 24) % 24;
  return `${String(clamped).padStart(2, "0")}:00`;
}

export function formatQuietHoursSummary(cfg: QuietHoursConfig | null): string {
  if (!cfg || !cfg.enabled) return "免打扰";
  return `${formatHourLabel(cfg.startHour)}–${formatHourLabel(cfg.endHour)}`;
}
