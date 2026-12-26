/**
 * Hub-Bot Web — Lightweight Table Schema Modal (Create Table / Manage Dynamic Columns)
 *
 * Strictly follows `hub-bot-desktop-ui` & HUB-19:
 *   - Radix Dialog (`22px` pure white modal, `--sh-modal`, borderless linear `×`)
 *   - Radix Select (zero native HTML select)
 *   - Apple Blue `#0071E3` pill primary button
 */

import { useMemo, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ConfirmDialog } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Empty, EmptyDescription } from "@/components/ui/empty";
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
const UNASSIGNED_LEADER = "__unassigned__";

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
  leaderBots?: Array<{ id: string; name: string }>;
  onClose: () => void;
  onSave: (tableId: string, input: DefineProjectTableInput) => Promise<void>;
  onDeleteTable?: (tableId: string) => Promise<void>;
}

export function TableSchemaModal(props: TableSchemaModalProps) {
  if (!props.open) return null;
  const key = `${props.mode}:${props.initialSchema?.id ?? "new"}:${props.initialSchema?.schemaVersion ?? 0}:${props.initialSchema?.ownerLeaderBotId ?? ""}`;
  return <TableSchemaModalBody key={key} {...props} />;
}

function TableSchemaModalBody({
  open,
  mode,
  initialSchema,
  leaderBots,
  onClose,
  onSave,
  onDeleteTable,
}: TableSchemaModalProps) {
  const [tableId, setTableId] = useState(initialSchema?.id ?? "");
  const [name, setName] = useState(initialSchema?.name ?? "");
  const [description, setDescription] = useState(initialSchema?.description ?? "");
  const [codePrefix, setCodePrefix] = useState(initialSchema?.codePrefix ?? "ITEM");
  const [selectedLeaderId, setSelectedLeaderId] = useState(
    () => initialSchema?.ownerLeaderBotId?.trim() || UNASSIGNED_LEADER,
  );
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
        ownerLeaderBotId:
          selectedLeaderId === UNASSIGNED_LEADER ? null : selectedLeaderId,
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

  const leaderOptions = useMemo(() => {
    const list = leaderBots ? [...leaderBots] : [];
    const existingOwnerId = initialSchema?.ownerLeaderBotId?.trim();
    if (existingOwnerId && !list.some((b) => b.id === existingOwnerId)) {
      list.push({
        id: existingOwnerId,
        name: initialSchema?.ownerLeaderName?.trim() || existingOwnerId,
      });
    }
    return list;
  }, [leaderBots, initialSchema?.ownerLeaderBotId, initialSchema?.ownerLeaderName]);

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !confirmDelete) onClose();
        }}
      >
        <DialogContent
          closeLabel="关闭表格配置弹层"
          closeDisabled={busy}
          onEscapeKeyDown={(e) => {
            if (confirmDelete) e.preventDefault();
          }}
          onInteractOutside={(e) => {
            if (confirmDelete) e.preventDefault();
          }}
          className="max-h-[86vh] w-[min(620px,94vw)]"
        >
          <form onSubmit={(e) => void handleSubmit(e)} className="flex min-h-0 flex-1 flex-col">
            <DialogHeader className="pr-12">
              <DialogTitle>
                {mode === "create" ? "新建多维表格" : `编辑列配置 · ${initialSchema?.name}`}
              </DialogTitle>
              <DialogDescription>
                最多定义 12 个 AI 自定义列，支持单选、多选、文本、数字、日期与链接/黑板引用。
              </DialogDescription>
            </DialogHeader>

            <DialogBody className="py-5">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <label className="flex flex-col gap-1 sm:col-span-2">
                  <span className="text-xs font-medium text-[#424245]">表格名称</span>
                  <input
                    autoFocus
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="例如：需求研发表、缺陷追踪表"
                    className="h-9 w-full rounded-xl border border-[#D2D2D7] bg-white px-3 text-xs text-[#1D1D1F] outline-none focus:border-[#0071E3] focus:shadow-[0_0_0_1px_#0071E3]"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-[#424245]">编号前缀</span>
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
                  <label className="flex flex-col gap-1">
                    <span className="text-xs font-medium text-[#424245]">
                      表 ID（英文短标识，留空自动生成）
                    </span>
                    <input
                      value={tableId}
                      onChange={(e) => setTableId(e.target.value)}
                      placeholder="roadmap / bugs / contracts"
                      className="h-9 w-full rounded-xl border border-[#D2D2D7] bg-white px-3 font-mono text-xs text-[#1D1D1F] outline-none focus:border-[#0071E3]"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-xs font-medium text-[#424245]">备注说明</span>
                    <input
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      placeholder="简短说明该表用途"
                      className="h-9 w-full rounded-xl border border-[#D2D2D7] bg-white px-3 text-xs text-[#1D1D1F] outline-none focus:border-[#0071E3]"
                    />
                  </label>
                </div>
              )}

              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-[#424245]">
                  归属部门 (L1 负责人)
                </span>
                <Select value={selectedLeaderId} onValueChange={setSelectedLeaderId}>
                  <SelectTrigger
                    aria-label="归属部门 (L1 负责人)"
                    className="h-9 w-full rounded-xl border border-[#D2D2D7] bg-white px-3 text-xs hover:bg-white"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={UNASSIGNED_LEADER}>
                      未绑定（项目公共 · 所有 L1 可写）
                    </SelectItem>
                    {leaderOptions.length > 0 && <SelectSeparator />}
                    {leaderOptions.map((leader) => (
                      <SelectItem key={leader.id} value={leader.id}>
                        {leader.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <span className="text-[11px] leading-relaxed text-[#86868B]">
                  同 L1 部门及下属员工可变更行数据，其他部门仅可只读；结构调整仅归属 L1 与管理员可改。
                </span>
              </div>

              <div className="flex flex-col gap-2.5">
                <div className="flex items-center justify-between">
                  <div className="text-xs font-semibold text-[#1D1D1F]">
                    AI 自定义列（<span className="num">{columns.length}/12</span>）
                  </div>
                  <button
                    type="button"
                    disabled={columns.length >= 12}
                    onClick={handleAddColumn}
                    className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full bg-[#EEF5FE] px-3 text-xs font-medium text-[#0066CC] transition-colors hover:bg-[#DCEBFC] disabled:opacity-40"
                  >
                    <Plus className="size-3.5" />
                    添加列
                  </button>
                </div>

                {columns.length === 0 ? (
                  <Empty className="rounded-xl border-none bg-[#F5F5F7] px-4 py-6">
                    <EmptyDescription>
                      尚未添加自定义列，当前仅使用核心列（编号 / 标题 / 状态 / 关联子单 / 维护人）。
                    </EmptyDescription>
                  </Empty>
                ) : (
                  <div className="flex flex-col gap-2">
                    {columns.map((col, idx) => {
                      const isSelect = col.type === "single_select" || col.type === "multi_select";
                      return (
                        <div key={idx} className="flex flex-col gap-2 rounded-xl bg-[#F5F5F7] p-3">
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
                              className="grid size-7 cursor-pointer place-items-center rounded-lg text-[#86868B] hover:bg-white hover:text-[#D70015]"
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
                <div className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-[#424245]">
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
                <Alert variant="destructive">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}
            </DialogBody>

            <DialogFooter className="sm:justify-between">
              <div>
                {mode === "edit" && initialSchema && onDeleteTable && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setConfirmDelete(true)}
                    className="inline-flex cursor-pointer items-center gap-1 text-xs text-[#D70015] hover:underline disabled:opacity-45"
                  >
                    <Trash2 className="size-3.5" />
                    删除该表
                  </button>
                )}
              </div>

              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={onClose}
                  className="h-9 rounded-full px-4"
                >
                  取消
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  disabled={busy}
                  className="h-9 rounded-full px-5"
                >
                  {busy ? "保存中…" : mode === "create" ? "创建表格" : "保存 Schema"}
                </Button>
              </div>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`确认删除整张表「${initialSchema?.name ?? ""}」？`}
        description="删除后该表下的全部自定义列与条目数据将被永久移除，此操作不可恢复。"
        confirmLabel={busy ? "删除中…" : "确认删除整张表"}
        variant="destructive"
        busy={busy}
        onConfirm={handleConfirmDelete}
      />
    </>
  );
}
