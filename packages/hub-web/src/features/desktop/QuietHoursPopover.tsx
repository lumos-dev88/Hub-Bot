/**
 * Hub-Bot Web — Quiet Hours Radix Popover (`GET/PUT /api/settings/quiet-hours`)
 *
 * Upgraded in HUB-22:
 *   - Uses `@/components/ui/popover` (Portal z-[70], Esc & outside-click close)
 *   - Uses `@/components/ui/select` (zero native HTML select)
 *   - Follows `hub-bot-desktop-ui`: frosted white surface, borderless linear `×`, `#0071E3` pill Save
 */

import { useState, type ReactNode } from "react";
import { Moon, X } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { QuietHoursConfig, UpdateQuietHoursInput } from "./api";
import { formatHourLabel } from "./helpers";

const HOURS = Array.from({ length: 24 }, (_, i) => i);

export interface QuietHoursPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  config: QuietHoursConfig | null;
  onSave: (input: UpdateQuietHoursInput) => Promise<QuietHoursConfig>;
  children: ReactNode;
}

export function QuietHoursPopover({
  open,
  onOpenChange,
  config,
  onSave,
  children,
}: QuietHoursPopoverProps) {
  const formKey = config
    ? `${open}:${config.enabled}:${config.startHour}:${config.endHour}`
    : `${open}:default-quiet-hours`;

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={8}
        aria-label="夜间免打扰设置"
        className="w-[352px] rounded-[18px] p-6"
      >
        <QuietHoursPopoverBody
          key={formKey}
          config={config}
          onClose={() => onOpenChange(false)}
          onSave={onSave}
        />
      </PopoverContent>
    </Popover>
  );
}

function QuietHoursPopoverBody({
  config,
  onClose,
  onSave,
}: {
  config: QuietHoursConfig | null;
  onClose: () => void;
  onSave: (input: UpdateQuietHoursInput) => Promise<QuietHoursConfig>;
}) {
  const [enabled, setEnabled] = useState(config?.enabled ?? false);
  const [startHour, setStartHour] = useState(config?.startHour ?? 23);
  const [endHour, setEndHour] = useState(config?.endHour ?? 8);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const timezoneOffsetMinutes = -new Date().getTimezoneOffset();
      await onSave({
        enabled,
        startHour,
        endHour,
        timezoneOffsetMinutes,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={(e) => void handleSubmit(e)} className="text-[#1D1D1F] tracking-normal">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-3">
          <span className="grid size-8 shrink-0 place-items-center rounded-full bg-[#F5F5F7] text-[#1D1D1F]">
            <Moon className="size-4" />
          </span>
          <div>
            <h2 className="text-[14px] font-semibold text-[#1D1D1F]">夜间免打扰</h2>
            <p className="mt-0.5 text-[11.5px] text-[#6E6E73]">
              按本地时区自动静默非紧急定时提醒
            </p>
          </div>
        </div>

        {/* Pure borderless linear × (suzhe-ui rule) */}
        <button
          type="button"
          aria-label="关闭夜间免打扰设置"
          onClick={onClose}
          className="p-1 text-[#86868B] transition-colors hover:text-[#1D1D1F]"
        >
          <X className="size-4" />
        </button>
      </div>

      <div className="mt-4 space-y-4">
        <div className="flex items-center justify-between rounded-2xl bg-[#F5F5F7] px-4 py-3">
          <div>
            <div className="text-[13px] font-medium text-[#1D1D1F]">启用免打扰窗口</div>
            <div className="num mt-0.5 text-xs text-[#6E6E73]">
              {enabled
                ? `${formatHourLabel(startHour)} 至 ${formatHourLabel(endHour)}`
                : "当前未开启"}
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label="切换启用夜间免打扰"
            onClick={() => setEnabled((prev) => !prev)}
            className={`relative h-6 w-11 shrink-0 rounded-full transition-colors ${
              enabled ? "bg-[#0071E3]" : "bg-[#D2D2D7]"
            }`}
          >
            <span
              className={`absolute top-0.5 left-0.5 size-5 rounded-full bg-white shadow-sm transition-transform ${
                enabled ? "translate-x-5" : "translate-x-0"
              }`}
            />
          </button>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <span className="mb-1.5 block text-xs font-medium text-[#424245]">开始时间</span>
            <Select
              value={String(startHour)}
              disabled={!enabled}
              onValueChange={(val) => setStartHour(Number(val))}
            >
              <SelectTrigger
                aria-label="免打扰开始小时"
                className="num h-9 w-full rounded-xl border border-[#D2D2D7] bg-white px-3 text-xs hover:bg-white"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {HOURS.map((h) => (
                  <SelectItem key={h} value={String(h)} className="num">
                    {formatHourLabel(h)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div>
            <span className="mb-1.5 block text-xs font-medium text-[#424245]">结束时间</span>
            <Select
              value={String(endHour)}
              disabled={!enabled}
              onValueChange={(val) => setEndHour(Number(val))}
            >
              <SelectTrigger
                aria-label="免打扰结束小时"
                className="num h-9 w-full rounded-xl border border-[#D2D2D7] bg-white px-3 text-xs hover:bg-white"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {HOURS.map((h) => (
                  <SelectItem key={h} value={String(h)} className="num">
                    {formatHourLabel(h)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        <p className="text-[11.5px] leading-relaxed text-[#6E6E73]">
          免打扰窗口内非紧急提醒顺延，紧急破窗与拍板不受影响。
        </p>

        {error && (
          <div className="rounded-xl bg-[#FFF0F1] px-3 py-2 text-xs text-[#D70015]">{error}</div>
        )}
      </div>

      <div className="mt-6 flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={onClose}
          className="h-8 rounded-full px-4 text-xs font-medium text-[#6E6E73] transition-colors hover:bg-[#F5F5F7] hover:text-[#1D1D1F]"
        >
          取消
        </button>
        <button
          type="submit"
          disabled={busy}
          className="h-8 rounded-full bg-[#0071E3] px-4 text-xs font-medium text-white transition-colors hover:bg-[#0077ED] disabled:opacity-40"
        >
          {busy ? "保存中…" : "保存设置"}
        </button>
      </div>
    </form>
  );
}
