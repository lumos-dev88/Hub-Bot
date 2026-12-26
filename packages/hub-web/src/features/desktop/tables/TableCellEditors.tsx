/**
 * Hub-Bot Web — Radix-Powered Inline Table Cell Editors (HUB-19)
 *
 * Zero native HTML select elements:
 *   - Status & `single_select` use Apple frosted Radix `Select` (Portal z-[70])
 *   - `multi_select` uses Radix `Popover` + `Checkbox`
 *   - `text` / `number` / `date` / `url_or_ref` use click-to-edit inline inputs
 */

import { useState } from "react";
import { ExternalLink, Pencil } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type {
  ProjectTableCellValue,
  ProjectTableColumn,
  ProjectTableRowView,
  ProjectTableSchema,
} from "../api";
import {
  findStatusOption,
  formatCompactDate,
  getSelectOption,
  optionTonePillClass,
  optionToneTextClass,
  parseUrlOrRef,
  statusTonePillClass,
} from "../table-helpers";

const EMPTY_SELECT_SENTINEL = "__empty__";

export interface TableStatusCellProps {
  row: ProjectTableRowView;
  schema: ProjectTableSchema;
  onChangeStatus: (row: ProjectTableRowView, nextStatusId: string) => Promise<void>;
  compact?: boolean;
}

export function TableStatusCell({
  row,
  schema,
  onChangeStatus,
  compact = false,
}: TableStatusCellProps) {
  const statusOpt = findStatusOption(schema, row.statusId);

  return (
    <div onClick={(e) => e.stopPropagation()} className="inline-flex">
      <Select
        value={row.statusId}
        onValueChange={(nextId) => {
          if (nextId && nextId !== row.statusId) {
            void onChangeStatus(row, nextId);
          }
        }}
      >
        <SelectTrigger
          hideIcon={compact}
          aria-label={`编辑 ${row.code} 状态`}
          className={`h-6 w-auto rounded-full border-0 px-2.5 text-[11px] font-medium shadow-none transition-opacity hover:opacity-85 ${statusTonePillClass(
            row.statusSemantic,
            statusOpt?.tone,
          )}`}
        >
          <SelectValue>{row.statusLabel}</SelectValue>
        </SelectTrigger>
        <SelectContent align="start">
          {schema.statusOptions.map((opt) => (
            <SelectItem key={opt.id} value={opt.id}>
              <span
                className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium ${statusTonePillClass(
                  opt.semantic,
                  opt.tone,
                )}`}
              >
                {opt.label}
              </span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

export interface TableDynamicCellProps {
  row: ProjectTableRowView;
  col: ProjectTableColumn;
  onCommitCell: (
    row: ProjectTableRowView,
    col: ProjectTableColumn,
    nextVal: ProjectTableCellValue | null,
  ) => Promise<void>;
  onOpenBlackboard?: () => void;
}

export function TableDynamicCell({
  row,
  col,
  onCommitCell,
  onOpenBlackboard,
}: TableDynamicCellProps) {
  const isDone = row.statusSemantic === "done";
  const val = row.cells[col.key];

  // 1) single_select — Apple Radix Select (never clipped by table overflow)
  if (col.type === "single_select") {
    const strVal = typeof val === "string" && val ? val : "";
    const currentOpt = getSelectOption(col, strVal || undefined);
    return (
      <div onClick={(e) => e.stopPropagation()} className="inline-flex max-w-[144px]">
        <Select
          value={strVal || EMPTY_SELECT_SENTINEL}
          onValueChange={(next) => {
            const resolved = next === EMPTY_SELECT_SENTINEL ? null : next;
            if ((resolved ?? "") !== strVal) {
              void onCommitCell(row, col, resolved);
            }
          }}
        >
          <SelectTrigger
            hideIcon
            aria-label={`编辑 ${row.code} ${col.label}`}
            className="h-7 w-auto max-w-[144px] rounded-md border-0 bg-transparent px-1.5 text-xs shadow-none hover:bg-[#EBEBF0]/70"
          >
            {currentOpt ? (
              <span className={`truncate ${optionToneTextClass(currentOpt.tone, isDone)}`}>
                {currentOpt.label}
              </span>
            ) : (
              <span className="text-[#C7C7CC]">—</span>
            )}
          </SelectTrigger>
          <SelectContent align="start">
            <SelectItem value={EMPTY_SELECT_SENTINEL} className="text-[#86868B]">
              未设置
            </SelectItem>
            {(col.options?.length ?? 0) > 0 && <SelectSeparator />}
            {(col.options ?? []).map((opt) => (
              <SelectItem key={opt.id} value={opt.id}>
                <span className={optionToneTextClass(opt.tone)}>{opt.label}</span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    );
  }

  // 2) multi_select — Apple Radix Popover + Checkbox list
  if (col.type === "multi_select") {
    return (
      <MultiSelectCell
        row={row}
        col={col}
        value={Array.isArray(val) ? val : []}
        isDone={isDone}
        onCommitCell={onCommitCell}
      />
    );
  }

  // 3) url_or_ref / text / number / date — Inline click-to-edit
  return (
    <InlineTextLikeCell
      row={row}
      col={col}
      val={val}
      isDone={isDone}
      onCommitCell={onCommitCell}
      onOpenBlackboard={onOpenBlackboard}
    />
  );
}

function MultiSelectCell({
  row,
  col,
  value,
  isDone,
  onCommitCell,
}: {
  row: ProjectTableRowView;
  col: ProjectTableColumn;
  value: string[];
  isDone: boolean;
  onCommitCell: TableDynamicCellProps["onCommitCell"];
}) {
  const [open, setOpen] = useState(false);
  const [freeDraft, setFreeDraft] = useState(value.join(", "));
  const selectedSet = new Set(value);
  const options = col.options ?? [];

  return (
    <div onClick={(e) => e.stopPropagation()} className="inline-flex">
      <Popover
        open={open}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          if (nextOpen) setFreeDraft(value.join(", "));
        }}
      >
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={`编辑 ${row.code} ${col.label}`}
            className="flex flex-nowrap items-center gap-1 whitespace-nowrap rounded-md px-1 py-0.5 text-left transition-colors hover:bg-[#EBEBF0]/70"
          >
            {value.length === 0 ? (
              <span className="text-xs text-[#C7C7CC]">—</span>
            ) : (
              value.slice(0, 3).map((tagId) => {
                const opt = getSelectOption(col, tagId);
                return (
                  <span
                    key={tagId}
                    className={`rounded px-1.5 py-0.5 font-mono text-[11px] ${optionTonePillClass(
                      opt?.tone,
                      isDone,
                    )}`}
                  >
                    {opt?.label ?? tagId}
                  </span>
                );
              })
            )}
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-52 p-2">
          <div className="mb-1.5 flex items-center justify-between px-1.5">
            <span className="text-[11px] font-medium text-[#86868B]">{col.label}</span>
            {value.length > 0 && (
              <button
                type="button"
                onClick={() => void onCommitCell(row, col, null)}
                className="text-[11px] text-[#0066CC] hover:underline"
              >
                清空
              </button>
            )}
          </div>

          {options.length > 0 ? (
            <div className="max-h-52 space-y-0.5 overflow-y-auto">
              {options.map((opt) => {
                const picked = selectedSet.has(opt.id);
                return (
                  <label
                    key={opt.id}
                    className="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs text-[#1D1D1F] hover:bg-[#F5F5F7]"
                  >
                    <span className="truncate">{opt.label}</span>
                    <Checkbox
                      checked={picked}
                      onCheckedChange={() => {
                        const next = picked
                          ? value.filter((id) => id !== opt.id)
                          : [...value, opt.id];
                        void onCommitCell(row, col, next.length > 0 ? next : null);
                      }}
                    />
                  </label>
                );
              })}
            </div>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setOpen(false);
                void onCommitCell(row, col, freeDraft.trim() || null);
              }}
              className="space-y-2 p-1"
            >
              <input
                autoFocus
                value={freeDraft}
                onChange={(e) => setFreeDraft(e.target.value)}
                placeholder="逗号分隔多个标签"
                className="h-8 w-full rounded-lg border border-[#D2D2D7] bg-white px-2 text-xs text-[#1D1D1F] outline-none focus:border-[#0071E3]"
              />
              <div className="flex justify-end">
                <button
                  type="submit"
                  className="h-7 rounded-full bg-[#0071E3] px-3 text-[11px] font-medium text-white hover:bg-[#0077ED]"
                >
                  保存
                </button>
              </div>
            </form>
          )}
        </PopoverContent>
      </Popover>
    </div>
  );
}

function InlineTextLikeCell({
  row,
  col,
  val,
  isDone,
  onCommitCell,
  onOpenBlackboard,
}: {
  row: ProjectTableRowView;
  col: ProjectTableColumn;
  val: ProjectTableCellValue | undefined;
  isDone: boolean;
  onCommitCell: TableDynamicCellProps["onCommitCell"];
  onOpenBlackboard?: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");

  function startEdit(initial: string) {
    setDraft(initial);
    setEditing(true);
  }

  function commit(nextRaw: string) {
    setEditing(false);
    void onCommitCell(row, col, nextRaw.trim() || null);
  }

  if (editing) {
    if (col.type === "date") {
      return (
        <div onClick={(e) => e.stopPropagation()}>
          <input
            type="date"
            autoFocus
            aria-label={`编辑 ${row.code} ${col.label}`}
            value={draft}
            onChange={(e) => commit(e.target.value)}
            onBlur={() => setEditing(false)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setEditing(false);
            }}
            className="num h-7 rounded-lg border border-[#0071E3] bg-white px-2 text-xs text-[#1D1D1F] outline-none"
          />
        </div>
      );
    }

    return (
      <div onClick={(e) => e.stopPropagation()}>
        <input
          type={col.type === "number" ? "number" : "text"}
          autoFocus
          aria-label={`编辑 ${row.code} ${col.label}`}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => commit(draft)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commit(draft);
            } else if (e.key === "Escape") {
              setEditing(false);
            }
          }}
          className={`h-7 w-32 rounded-lg border border-[#0071E3] bg-white px-2 text-xs text-[#1D1D1F] outline-none ${
            col.type === "number" ? "num font-mono" : ""
          }`}
        />
      </div>
    );
  }

  if (col.type === "url_or_ref") {
    const strVal = typeof val === "string" ? val : "";
    const parsed = parseUrlOrRef(strVal);
    return (
      <div onClick={(e) => e.stopPropagation()} className="group/cell flex items-center gap-1">
        {parsed?.kind === "blackboard" ? (
          <button
            type="button"
            onClick={() => onOpenBlackboard?.()}
            className={`max-w-[128px] truncate whitespace-nowrap font-mono text-xs hover:underline ${
              isDone ? "text-[#86868B]" : "text-[#0066CC]"
            }`}
          >
            {parsed.label} ›
          </button>
        ) : parsed?.kind === "external" ? (
          <a
            href={parsed.href}
            target="_blank"
            rel="noopener noreferrer"
            className={`inline-flex max-w-[128px] items-center gap-1 truncate whitespace-nowrap font-mono text-xs hover:underline ${
              isDone ? "text-[#86868B]" : "text-[#0066CC]"
            }`}
          >
            <span className="truncate">{parsed.label}</span>
            <ExternalLink className="size-3 shrink-0" />
          </a>
        ) : (
          <button
            type="button"
            onClick={() => startEdit(strVal)}
            className={`max-w-[140px] truncate rounded-md px-1.5 py-0.5 text-xs transition-colors hover:bg-[#EBEBF0]/70 ${
              isDone ? "text-[#AEAEB2]" : strVal ? "text-[#6E6E73]" : "text-[#C7C7CC]"
            }`}
          >
            {strVal || "—"}
          </button>
        )}
        <button
          type="button"
          aria-label={`编辑 ${row.code} ${col.label}`}
          onClick={() => startEdit(strVal)}
          className="p-0.5 text-[#86868B] opacity-0 transition-opacity hover:text-[#1D1D1F] group-hover/cell:opacity-100"
        >
          <Pencil className="size-3" />
        </button>
      </div>
    );
  }

  const displayStr =
    col.type === "date"
      ? formatCompactDate(typeof val === "string" ? val : "")
      : col.type === "number"
        ? typeof val === "number"
          ? String(val)
          : ""
        : typeof val === "string"
          ? val
          : "";

  const initialDraft =
    col.type === "date" && typeof val === "string"
      ? val.slice(0, 10)
      : typeof val === "number"
        ? String(val)
        : typeof val === "string"
          ? val
          : "";

  return (
    <div onClick={(e) => e.stopPropagation()} className="inline-flex">
      <button
        type="button"
        onClick={() => startEdit(initialDraft)}
        className={`max-w-[140px] truncate rounded-md px-1.5 py-0.5 text-left text-xs transition-colors hover:bg-[#EBEBF0]/70 ${
          col.type === "number" || col.type === "date" ? "num font-mono" : ""
        } ${isDone ? "text-[#AEAEB2]" : displayStr ? "text-[#424245]" : "text-[#C7C7CC]"}`}
      >
        {displayStr || "—"}
      </button>
    </div>
  );
}
