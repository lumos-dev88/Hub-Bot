/**
 * Hub-Bot Web — Quiet Hours Light Popover / Modal (`GET/PUT /api/settings/quiet-hours`)
 *
 * Follows `hub-bot-desktop-ui`: `22px` rounded pure-white card, `--sh-modal`,
 * borderless linear `×` close button, Apple Blue `#0071E3` pill Save button.
 */

import { useEffect, useState } from "react";
import { Moon, X } from "lucide-react";
import type { QuietHoursConfig, UpdateQuietHoursInput } from "./api";
import { formatHourLabel } from "./helpers";

const HOURS = Array.from({ length: 24 }, (_, i) => i);

export interface QuietHoursPopoverProps {
  open: boolean;
  config: QuietHoursConfig | null;
  onClose: () => void;
  onSave: (input: UpdateQuietHoursInput) => Promise<QuietHoursConfig>;
}

export function QuietHoursPopover(props: QuietHoursPopoverProps) {
  if (!props.open) return null;
  const key = props.config
    ? `${props.config.enabled}:${props.config.startHour}:${props.config.endHour}`
    : "default-quiet-hours";
  return <QuietHoursPopoverBody key={key} {...props} />;
}

function QuietHoursPopoverBody({
  config,
  onClose,
  onSave,
}: QuietHoursPopoverProps) {
  const [enabled, setEnabled] = useState(config?.enabled ?? false);
  const [startHour, setStartHour] = useState(config?.startHour ?? 23);
  const [endHour, setEndHour] = useState(config?.endHour ?? 8);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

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
    <div
      role="dialog"
      aria-modal="true"
      aria-label="夜间免打扰设置"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-4 backdrop-blur-sm"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="w-full max-w-[400px] rounded-[22px] bg-white p-6 text-[#1D1D1F] shadow-[var(--sh-modal)]"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="grid size-8 shrink-0 place-items-center rounded-full bg-[#F5F5F7] text-[#1D1D1F]">
              <Moon className="size-4" />
            </span>
            <div>
              <h2 className="text-[15px] font-semibold text-[#1D1D1F]">夜间免打扰</h2>
              <p className="mt-0.5 text-xs text-[#6E6E73]">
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

        <div className="mt-5 space-y-4">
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
            <label className="block">
              <span className="mb-1.5 block text-xs font-medium text-[#424245]">开始时间</span>
              <select
                aria-label="免打扰开始小时"
                value={startHour}
                disabled={!enabled}
                onChange={(e) => setStartHour(Number(e.target.value))}
                className="num h-10 w-full rounded-xl border border-[#D2D2D7] bg-white px-3 text-sm text-[#1D1D1F] outline-none focus:border-[#0071E3] focus:shadow-[0_0_0_1px_#0071E3] disabled:bg-[#F5F5F7] disabled:text-[#86868B]"
              >
                {HOURS.map((h) => (
                  <option key={h} value={h}>
                    {formatHourLabel(h)}
                  </option>
                ))}
              </select>
            </label>

            <label className="block">
              <span className="mb-1.5 block text-xs font-medium text-[#424245]">结束时间</span>
              <select
                aria-label="免打扰结束小时"
                value={endHour}
                disabled={!enabled}
                onChange={(e) => setEndHour(Number(e.target.value))}
                className="num h-10 w-full rounded-xl border border-[#D2D2D7] bg-white px-3 text-sm text-[#1D1D1F] outline-none focus:border-[#0071E3] focus:shadow-[0_0_0_1px_#0071E3] disabled:bg-[#F5F5F7] disabled:text-[#86868B]"
              >
                {HOURS.map((h) => (
                  <option key={h} value={h}>
                    {formatHourLabel(h)}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <p className="text-xs leading-relaxed text-[#6E6E73]">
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
            className="h-9 rounded-full px-4 text-xs font-medium text-[#6E6E73] transition-colors hover:bg-[#F5F5F7] hover:text-[#1D1D1F]"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={busy}
            className="h-9 rounded-full bg-[#0071E3] px-5 text-xs font-medium text-white transition-colors hover:bg-[#0077ED] disabled:opacity-40"
          >
            {busy ? "保存中…" : "保存设置"}
          </button>
        </div>
      </form>
    </div>
  );
}
