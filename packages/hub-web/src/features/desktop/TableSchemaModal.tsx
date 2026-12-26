/**
 * Hub-Bot Web — Lightweight Table Schema Modal (Create Table / Manage Dynamic Columns)
 *
 * Strictly follows `hub-bot-desktop-ui` & HUB-19:
 *   - Radix Dialog (`22px` pure white modal, `--sh-modal`, borderless linear `×`)
 *   - Radix Select (zero native HTML select)
 *   - Apple Blue `#0071E3` pill primary button
 */

import { useState } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { Plus, Trash2, X } from "lucide-react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type {
  DefineProjectTableInput,
  ProjectColumnType,
  ProjectStatusOption,
  ProjectTableColumn,
  ProjectTableSchema,
} from "./api";

const GROUP_BY_STATUS_SENTINEL = "__status__";

const COLUMN_TYPE_OPTIONS: Array<{ value: ProjectColumnType; label: string }> = [
  { value: "single_select", label: "单选 (single_select)" },
  { value: "multi_select", label: "多选标签 (multi_select)" },
  { value: "text", label: "文本 (text)" },
  { value: "number", label: "数字 (number)" },
  { value: "date", label: "日期 (date)" },
  { value: "url_or_ref", label: "链接/黑板引用 (url_or_ref)" },
];

const DEFAULT_STATUS_OPTIONS: ProjectStatusOption[] = [
  { id: "todo", label: "已排期", semantic: "todo", tone: "neutral" },
  { id: "active", label: "进行中", semantic: "active", tone: "blue" },
  { id: "review", label: "待我验收", semantic: "review", tone: "orange" },
  { id: "done", label: "已完成", semantic: "done", tone: "neutral" },
];

interface DraftColumn {
  key: string;
  label: string;
  type: ProjectColumnType;
  optionsText: string;
}

function toDraftColumns(cols: ProjectTableColumn[]): DraftColumn[] {
  return cols.map((c) => ({
    key: c.key,
    label: c.label,
    type: c.type,
    optionsText: (c.options ?? []).map((o) => o.label).join(", "),
  }));
}

function slugifyId(raw: string, fallbackPrefix: string): string {
  const ascii = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return ascii || `${fallbackPrefix}-${Date.now().toString(36)}`;
}

export interface TableSchemaModalProps {
  open: boolean;
  mode: "create" | "edit";
  initialSchema?: ProjectTableSchema | null;
  onClose: () => void;
  onSave: (tableId: string, input: DefineProjectTableInput) => Promise<void>;
  onDeleteTable?: (tableId: string) => Promise<void>;
}

export function TableSchemaModal(props: TableSchemaModalProps) {
  if (!props.open) return null;
  const key = `${props.mode}:${props.initialSchema?.id ?? "new"}:${props.initialSchema?.schemaVersion ?? 0}`;
  return <TableSchemaModalBody key={key} {...props} />;
}

function TableSchemaModalBody({
  open,
  mode,
  initialSchema,
  onClose,
  onSave,
  onDeleteTable,
}: TableSchemaModalProps) {
  const [tableId, setTableId] = useState(initialSchema?.id ?? "");
  const [name, setName] = useState(initialSchema?.name ?? "");
  const [description, setDescription] = useState(initialSchema?.description ?? "");
  const [codePrefix, setCodePrefix] = useState(initialSchema?.codePrefix ?? "ITEM");
  const [defaultGroupBy, setDefaultGroupBy] = useState(initialSchema?.defaultGroupBy ?? "");
  const [columns, setColumns] = useState<DraftColumn[]>(() =>
    initialSchema ? toDraftColumns(initialSchema.columns) : [],
  );
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState("");

  function handleAddColumn() {
    if (columns.length >= 12) return;
    const idx = columns.length + 1;
    setColumns((prev) => [
      ...prev,
      {
        key: `col_${idx}`,
        label: `自定义列 ${idx}`,
        type: "single_select",
        optionsText: "选项 A, 选项 B",
      },
    ]);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("请输入表格名称");
      return;
    }

    const resolvedTableId =
      mode === "edit" && initialSchema
        ? initialSchema.id
        : slugifyId(tableId || trimmedName, "table");

    const builtColumns: ProjectTableColumn[] = [];
    const seenKeys = new Set<string>();
    for (const draft of columns) {
      const label = draft.label.trim();
      if (!label) continue;
      const key = slugifyId(draft.key || label, "col").replace(/-/g, "_");
      if (seenKeys.has(key)) {
        setError(`列名 key 重复：${key}`);
        return;
      }
      seenKeys.add(key);

      const isSelect = draft.type === "single_select" || draft.type === "multi_select";
      const existingCol = initialSchema?.columns.find((c) => c.key === key);
      const options = isSelect
        ? draft.optionsText
            .split(/[,，\n]+/)
            .map((s) => s.trim())
            .filter(Boolean)
            .map((optLabel) => {
              const matched = existingCol?.options?.find(
                (o) => o.label === optLabel || o.id === optLabel,
              );
              return {
                id: matched?.id ?? slugifyId(optLabel, "opt"),
                label: optLabel,
                ...(matched?.tone ? { tone: matched.tone } : {}),
              };
            })
        : undefined;

      builtColumns.push({
        key,
        label,
        type: draft.type,
        ...(options && options.length > 0 ? { options } : {}),
      });
    }

    setBusy(true);
    setError("");
    try {
      const cleanGroupBy =
        defaultGroupBy &&
        builtColumns.some((c) => c.key === defaultGroupBy && c.type === "single_select")
          ? defaultGroupBy
          : null;

      await onSave(resolvedTableId, {
        name: trimmedName,
        description: description.trim() || null,
        codePrefix: codePrefix.trim().toUpperCase() || "ITEM",
        statusOptions: initialSchema?.statusOptions ?? DEFAULT_STATUS_OPTIONS,
        columns: builtColumns,
        defaultGroupBy: cleanGroupBy,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmDelete() {
    if (!initialSchema || !onDeleteTable) return;
    setBusy(true);
    setError("");
    try {
      await onDeleteTable(initialSchema.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const singleSelectCols = columns.filter((c) => c.type === "single_select" && c.key.trim());
  const validGroupByValue = singleSelectCols.some((c) => c.key === defaultGroupBy)
    ? defaultGroupBy
    : GROUP_BY_STATUS_SENTINEL;

  return (
    <DialogPrimitive.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/30 backdrop-blur-sm data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content className="fixed left-1/2 top-1/2 z-50 flex max-h-[86vh] w-[min(620px,94vw)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-[22px] bg-white text-[#1D1D1F] shadow-[var(--sh-modal)] outline-none">
          <form onSubmit={(e) => void handleSubmit(e)} className="flex min-h-0 flex-1 flex-col">
            <div className="flex items-start justify-between gap-3 border-b border-[#EBEBF0] px-6 py-4">
              <div>
                <DialogPrimitive.Title className="text-[15px] font-semibold tracking-normal text-[#1D1D1F]">
                  {mode === "create" ? "新建多维表格" : `编辑列配置 · ${initialSchema?.name}`}
                </DialogPrimitive.Title>
                <DialogPrimitive.Description className="mt-0.5 text-xs text-[#6E6E73]">
                  最多定义 12 个 AI 自定义列，支持单选、多选、文本、数字、日期与链接/黑板引用。
                </DialogPrimitive.Description>
              </div>
              <DialogPrimitive.Close
                aria-label="关闭表格配置弹层"
                className="p-1 text-[#86868B] transition-colors hover:text-[#1D1D1F]"
              >
                <X className="size-4" />
              </DialogPrimitive.Close>
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <label className="sm:col-span-2">
                  <span className="mb-1 block text-xs font-medium text-[#424245]">表格名称</span>
                  <input
                    autoFocus
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="例如：需求研发表、缺陷追踪表"
                    className="h-9 w-full rounded-xl border border-[#D2D2D7] bg-white px-3 text-xs text-[#1D1D1F] outline-none focus:border-[#0071E3] focus:shadow-[0_0_0_1px_#0071E3]"
                  />
                </label>
                <label>
                  <span className="mb-1 block text-xs font-medium text-[#424245]">编号前缀</span>
                  <input
                    value={codePrefix}
                    onChange={(e) => setCodePrefix(e.target.value)}
                    placeholder="HUB"
                    className="h-9 w-full rounded-xl border border-[#D2D2D7] bg-white px-3 font-mono text-xs uppercase text-[#1D1D1F] outline-none focus:border-[#0071E3] focus:shadow-[0_0_0_1px_#0071E3]"
                  />
                </label>
              </div>

              {mode === "create" && (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label>
                    <span className="mb-1 block text-xs font-medium text-[#424245]">
                      表 ID（英文短标识，留空自动生成）
                    </span>
                    <input
                      value={tableId}
                      onChange={(e) => setTableId(e.target.value)}
                      placeholder="roadmap / bugs / contracts"
                      className="h-9 w-full rounded-xl border border-[#D2D2D7] bg-white px-3 font-mono text-xs text-[#1D1D1F] outline-none focus:border-[#0071E3]"
                    />
                  </label>
                  <label>
                    <span className="mb-1 block text-xs font-medium text-[#424245]">备注说明</span>
                    <input
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      placeholder="简短说明该表用途"
                      className="h-9 w-full rounded-xl border border-[#D2D2D7] bg-white px-3 text-xs text-[#1D1D1F] outline-none focus:border-[#0071E3]"
                    />
                  </label>
                </div>
              )}

              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <div className="text-xs font-semibold text-[#1D1D1F]">
                    AI 自定义列（<span className="num">{columns.length}/12</span>）
                  </div>
                  <button
                    type="button"
                    disabled={columns.length >= 12}
                    onClick={handleAddColumn}
                    className="inline-flex h-7 items-center gap-1 rounded-full bg-[#EEF5FE] px-3 text-xs font-medium text-[#0066CC] transition-colors hover:bg-[#DCEBFC] disabled:opacity-40"
                  >
                    <Plus className="size-3.5" />
                    添加列
                  </button>
                </div>

                {columns.length === 0 ? (
                  <div className="rounded-xl bg-[#F5F5F7] px-4 py-6 text-center text-xs text-[#6E6E73]">
                    尚未添加自定义列，当前仅使用核心列（编号 / 标题 / 状态 / 关联子单 / 维护人）。
                  </div>
                ) : (
                  <div className="space-y-2">
                    {columns.map((col, idx) => {
                      const isSelect = col.type === "single_select" || col.type === "multi_select";
                      return (
                        <div key={idx} className="space-y-2 rounded-xl bg-[#F5F5F7] p-3">
                          <div className="grid grid-cols-[1fr_110px_160px_28px] items-center gap-2">
                            <input
                              value={col.label}
                              onChange={(e) =>
                                setColumns((prev) =>
                                  prev.map((item, i) =>
                                    i === idx ? { ...item, label: e.target.value } : item,
                                  ),
                                )
                              }
                              placeholder="列标题"
                              className="h-8 rounded-lg border border-[#D2D2D7] bg-white px-2.5 text-xs text-[#1D1D1F] outline-none focus:border-[#0071E3]"
                            />
                            <input
                              value={col.key}
                              onChange={(e) =>
                                setColumns((prev) =>
                                  prev.map((item, i) =>
                                    i === idx ? { ...item, key: e.target.value } : item,
                                  ),
                                )
                              }
                              placeholder="field_key"
                              className="h-8 rounded-lg border border-[#D2D2D7] bg-white px-2 font-mono text-[11px] text-[#424245] outline-none focus:border-[#0071E3]"
                            />
                            <Select
                              value={col.type}
                              onValueChange={(nextType) =>
                                setColumns((prev) =>
                                  prev.map((item, i) =>
                                    i === idx
                                      ? { ...item, type: nextType as ProjectColumnType }
                                      : item,
                                  ),
                                )
                              }
                            >
                              <SelectTrigger
                                aria-label={`列 ${col.label} 类型`}
                                className="h-8 w-full border border-[#D2D2D7] bg-white px-2.5 text-xs hover:bg-white"
                              >
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {COLUMN_TYPE_OPTIONS.map((opt) => (
                                  <SelectItem key={opt.value} value={opt.value}>
                                    {opt.label}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                            <button
                              type="button"
                              aria-label={`移除列 ${col.label}`}
                              onClick={() =>
                                setColumns((prev) => prev.filter((_, i) => i !== idx))
                              }
                              className="grid size-7 place-items-center rounded-lg text-[#86868B] hover:bg-white hover:text-[#D70015]"
                            >
                              <Trash2 className="size-3.5" />
                            </button>
                          </div>

                          {isSelect && (
                            <input
                              value={col.optionsText}
                              onChange={(e) =>
                                setColumns((prev) =>
                                  prev.map((item, i) =>
                                    i === idx ? { ...item, optionsText: e.target.value } : item,
                                  ),
                                )
                              }
                              placeholder="选项列表（英文或中文逗号分隔，如：M1 底座, M2 能力, M3 验收）"
                              className="h-8 w-full rounded-lg border border-[#D2D2D7] bg-white px-2.5 text-xs text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:border-[#0071E3]"
                            />
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {singleSelectCols.length > 0 && (
                <div>
                  <span className="mb-1 block text-xs font-medium text-[#424245]">
                    默认分组列（可选）
                  </span>
                  <Select
                    value={validGroupByValue}
                    onValueChange={(nextVal) =>
                      setDefaultGroupBy(nextVal === GROUP_BY_STATUS_SENTINEL ? "" : nextVal)
                    }
                  >
                    <SelectTrigger
                      aria-label="默认分组列"
                      className="h-9 w-full rounded-xl border border-[#D2D2D7] bg-white px-3 text-xs hover:bg-white"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={GROUP_BY_STATUS_SENTINEL}>按状态分组</SelectItem>
                      <SelectSeparator />
                      {singleSelectCols.map((c) => (
                        <SelectItem key={c.key} value={c.key}>
                          {c.label} ({c.key})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}

              {error && (
                <div className="rounded-xl bg-[#FFF0F1] px-3 py-2 text-xs text-[#D70015]">
                  {error}
                </div>
              )}
            </div>

            <div className="flex items-center justify-between gap-2 border-t border-[#EBEBF0] px-6 py-3.5">
              <div>
                {mode === "edit" &&
                  initialSchema &&
                  onDeleteTable &&
                  (confirmDelete ? (
                    <span className="inline-flex items-center gap-2 text-xs">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleConfirmDelete()}
                        className="font-semibold text-[#D70015] hover:underline"
                      >
                        确认删除整张表
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDelete(false)}
                        className="text-[#6E6E73]"
                      >
                        取消
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDelete(true)}
                      className="inline-flex items-center gap-1 text-xs text-[#D70015] hover:underline"
                    >
                      <Trash2 className="size-3.5" />
                      删除该表
                    </button>
                  ))}
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="h-9 rounded-full px-4 text-xs font-medium text-[#6E6E73] hover:bg-[#F5F5F7] hover:text-[#1D1D1F]"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="h-9 rounded-full bg-[#0071E3] px-5 text-xs font-medium text-white hover:bg-[#0077ED] disabled:opacity-40"
                >
                  {busy ? "保存中…" : mode === "create" ? "创建表格" : "保存 Schema"}
                </button>
              </div>
            </div>
          </form>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
