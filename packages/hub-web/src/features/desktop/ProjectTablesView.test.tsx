import { afterEach, describe, expect, mock, test } from "bun:test";
import * as React from "react";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import * as ActualTanstackTable from "@tanstack/react-table";
import type { ProjectTableRowView, ProjectTableSchema } from "./api";
import { useDesktopStore } from "./useDesktopStore";

// Bridge `@tanstack/react-table` to the workspace single `React` copy (matches TableGridView.test.tsx)
void mock.module("@tanstack/react-table", () => ({
  ...ActualTanstackTable,
  flexRender(Comp: unknown, props: unknown) {
    if (!Comp) return null;
    if (typeof Comp === "function") {
      return React.createElement(
        Comp as React.ComponentType<Record<string, unknown>>,
        props as Record<string, unknown>,
      );
    }
    return Comp;
  },
  useReactTable(options: Record<string, unknown>) {
    const resolvedOptions = {
      state: {},
      onStateChange: () => {},
      renderFallbackValue: null,
      ...options,
    };
    const [tableRef] = React.useState(() => ({
      current: ActualTanstackTable.createTable(resolvedOptions as never),
    }));
    const [state, setState] = React.useState(() => tableRef.current.initialState);
    tableRef.current.setOptions((prev) => ({
      ...prev,
      ...(options as Record<string, unknown>),
      state: {
        ...state,
        ...((options.state as Record<string, unknown> | undefined) ?? {}),
      },
      onStateChange: (updater: unknown) => {
        setState(updater as never);
        if (typeof options.onStateChange === "function") {
          (options.onStateChange as (u: unknown) => void)(updater);
        }
      },
    }));
    return tableRef.current;
  },
}));

// Capture TableToolbar props to directly inspect & drive groupByMode / sortSpec / searchQuery / newRowDraft
let latestToolbarProps: import("./tables/TableToolbar").TableToolbarProps | null = null;
void mock.module("./tables/TableToolbar", () => ({
  TableToolbar(props: import("./tables/TableToolbar").TableToolbarProps) {
    latestToolbarProps = props;
    return React.createElement(
      "div",
      { "data-testid": "toolbar-probe" },
      `table=${props.activeTableId ?? "none"}|q=${props.searchQuery}|group=${props.groupByMode}|sort=${props.sortSpec.key}:${props.sortSpec.dir}|newRow=${String(props.newRowOpen)}|sel=${props.selectedCount}|del=${String(props.batchConfirmDelete)}`,
    );
  },
}));

const { ProjectTablesView } = await import("./ProjectTablesView");

class MiniNode {
  nodeType: number;
  nodeName: string;
  tagName: string;
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  ownerDocument: MiniDocument;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  private _textContent = "";
  private _value = "";
  private _checked = false;
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  disabled = false;
  selected = false;
  defaultSelected = false;
  type = "";

  constructor(nodeType: number, nodeName: string, ownerDocument: MiniDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.tagName = nodeName;
    this.ownerDocument = ownerDocument;
  }

  get value(): string {
    return this._value;
  }
  set value(v: string) {
    this._value = String(v ?? "");
  }
  get checked(): boolean {
    return this._checked;
  }
  set checked(v: boolean) {
    this._checked = Boolean(v);
  }
  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }
  get options(): MiniNode[] {
    return this.childNodes.filter((c) => c.tagName === "OPTION");
  }
  get children(): MiniNode[] {
    return this.childNodes.filter((c) => c.nodeType === 1);
  }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get textContent(): string {
    if (this.nodeType === 3) return this._textContent;
    if (this.nodeType === 8) return "";
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    if (this.nodeType === 3 || this.nodeType === 8) {
      this._textContent = String(v ?? "");
      return;
    }
    this.childNodes = [];
    if (v) this.appendChild(this.ownerDocument.createTextNode(String(v)));
  }
  get nodeValue(): string {
    return this._textContent;
  }
  set nodeValue(v: string) {
    this._textContent = String(v ?? "");
  }
  get length(): number {
    return this._textContent.length;
  }
  closest(): null {
    return null;
  }
  contains(other: MiniNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  appendChild<T extends MiniNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends MiniNode>(child: T, refNode: MiniNode | null): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    if (!refNode) return this.appendChild(child);
    const idx = this.childNodes.indexOf(refNode);
    if (idx < 0) return this.appendChild(child);
    child.parentNode = this;
    this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild<T extends MiniNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  setAttribute(name: string, val: string): void {
    this.attributes.set(name, String(val));
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  setAttributeNS(_ns: string | null, name: string, val: string): void {
    this.setAttribute(name, val);
  }
  addEventListener(): void {}
  removeEventListener(): void {}
  dispatchEvent(): boolean {
    return true;
  }
  focus(): void {}
  blur(): void {}
}

class MiniDocument extends MiniNode {
  defaultView: unknown;
  documentElement: MiniNode;
  body: MiniNode;
  head: MiniNode;

  constructor(win: unknown) {
    super(9, "#document", null as unknown as MiniDocument);
    this.ownerDocument = this;
    this.defaultView = win;
    this.documentElement = this.createElement("html");
    this.head = this.createElement("head");
    this.body = this.createElement("body");
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
  }
  createElement(tag: string): MiniNode {
    return new MiniNode(1, tag.toUpperCase(), this);
  }
  createElementNS(_ns: string, tag: string): MiniNode {
    return new MiniNode(1, tag.toUpperCase(), this);
  }
  createTextNode(text: string): MiniNode {
    const node = new MiniNode(3, "#text", this);
    node.textContent = text;
    return node;
  }
  createComment(text: string): MiniNode {
    const node = new MiniNode(8, "#comment", this);
    node.nodeValue = text;
    return node;
  }
}

class FakeIFrame {}

const savedGlobals = {
  window: globalThis.window,
  document: globalThis.document,
  HTMLElement: globalThis.HTMLElement,
  HTMLInputElement: globalThis.HTMLInputElement,
  HTMLSelectElement: globalThis.HTMLSelectElement,
  HTMLButtonElement: globalThis.HTMLButtonElement,
  HTMLFormElement: globalThis.HTMLFormElement,
  Element: globalThis.Element,
  SVGElement: globalThis.SVGElement,
  Node: globalThis.Node,
  Document: globalThis.Document,
  IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
};

function installMiniDom() {
  const win = {
    document: null as unknown as MiniDocument,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    navigator: { userAgent: "bun-test" },
    HTMLElement: MiniNode,
    HTMLInputElement: MiniNode,
    HTMLSelectElement: MiniNode,
    HTMLButtonElement: MiniNode,
    HTMLFormElement: MiniNode,
    HTMLIFrameElement: FakeIFrame,
    Node: MiniNode,
    Element: MiniNode,
    SVGElement: MiniNode,
    Document: MiniDocument,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    getComputedStyle: () => ({}),
    requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
  };
  const doc = new MiniDocument(win);
  win.document = doc;
  (globalThis as unknown as Record<string, unknown>).window = win;
  (globalThis as unknown as Record<string, unknown>).document = doc;
  (globalThis as unknown as Record<string, unknown>).HTMLElement = MiniNode;
  (globalThis as unknown as Record<string, unknown>).HTMLInputElement = MiniNode;
  (globalThis as unknown as Record<string, unknown>).HTMLSelectElement = MiniNode;
  (globalThis as unknown as Record<string, unknown>).HTMLButtonElement = MiniNode;
  (globalThis as unknown as Record<string, unknown>).HTMLFormElement = MiniNode;
  (globalThis as unknown as Record<string, unknown>).Element = MiniNode;
  (globalThis as unknown as Record<string, unknown>).SVGElement = MiniNode;
  (globalThis as unknown as Record<string, unknown>).Node = MiniNode;
  (globalThis as unknown as Record<string, unknown>).Document = MiniDocument;
  (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  return { container };
}

function restoreMiniDom() {
  (globalThis as unknown as Record<string, unknown>).window = savedGlobals.window;
  (globalThis as unknown as Record<string, unknown>).document = savedGlobals.document;
  (globalThis as unknown as Record<string, unknown>).HTMLElement = savedGlobals.HTMLElement;
  (globalThis as unknown as Record<string, unknown>).HTMLInputElement =
    savedGlobals.HTMLInputElement;
  (globalThis as unknown as Record<string, unknown>).HTMLSelectElement =
    savedGlobals.HTMLSelectElement;
  (globalThis as unknown as Record<string, unknown>).HTMLButtonElement =
    savedGlobals.HTMLButtonElement;
  (globalThis as unknown as Record<string, unknown>).HTMLFormElement =
    savedGlobals.HTMLFormElement;
  (globalThis as unknown as Record<string, unknown>).Element = savedGlobals.Element;
  (globalThis as unknown as Record<string, unknown>).SVGElement = savedGlobals.SVGElement;
  (globalThis as unknown as Record<string, unknown>).Node = savedGlobals.Node;
  (globalThis as unknown as Record<string, unknown>).Document = savedGlobals.Document;
  (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT =
    savedGlobals.IS_REACT_ACT_ENVIRONMENT;
}

const ROADMAP_SCHEMA: ProjectTableSchema = {
  id: "roadmap",
  workspaceId: "ws-hub",
  name: "需求研发表",
  codePrefix: "HUB",
  nextSeq: 50,
  schemaVersion: 1,
  statusOptions: [
    { id: "active", label: "进行中", semantic: "active", tone: "blue" },
    { id: "done", label: "已完成", semantic: "done", tone: "neutral" },
  ],
  columns: [
    {
      key: "milestone",
      label: "里程碑",
      type: "single_select",
      options: [{ id: "m5", label: "M5", tone: "blue" }],
    },
  ],
  defaultGroupBy: "milestone",
  createdByBotId: "bot-l1",
  createdByName: "项目架构师",
  createdAt: "2026-12-26T00:00:00.000Z",
  updatedAt: "2026-12-26T00:00:00.000Z",
};

const BUGS_SCHEMA: ProjectTableSchema = {
  id: "qa-bugs",
  workspaceId: "ws-hub",
  name: "缺陷追踪表",
  codePrefix: "BUG",
  nextSeq: 30,
  schemaVersion: 1,
  statusOptions: [
    { id: "active", label: "待修复", semantic: "active", tone: "orange" },
    { id: "done", label: "已关闭", semantic: "done", tone: "neutral" },
  ],
  columns: [
    {
      key: "severity",
      label: "严重度",
      type: "single_select",
      options: [{ id: "s2", label: "S2", tone: "orange" }],
    },
  ],
  defaultGroupBy: "severity",
  createdByBotId: "bot-qa",
  createdByName: "测试负责人",
  createdAt: "2026-12-26T00:00:00.000Z",
  updatedAt: "2026-12-26T00:00:00.000Z",
};

function makeRow(
  tableId: string,
  id: string,
  code: string,
  title: string,
  cells: Record<string, string>,
): ProjectTableRowView {
  return {
    id,
    tableId,
    workspaceId: "ws-hub",
    code,
    title,
    statusId: "active",
    statusSemantic: "active",
    statusLabel: "进行中",
    cells,
    comments: [],
    linkedTasksSummary: {
      total: 0,
      pending: 0,
      inProgress: 0,
      review: 0,
      completed: 0,
      blocked: 0,
    },
    createdAt: "2026-12-26T00:00:00.000Z",
    updatedAt: "2026-12-26T00:00:00.000Z",
  };
}

let activeRoot: Root | null = null;

afterEach(() => {
  if (activeRoot) {
    act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  latestToolbarProps = null;
  useDesktopStore.getState().reset();
  restoreMiniDom();
});

describe("HUB-49 BUG-23 — ProjectTablesView resets all table-scoped UI state on any activeTableId switch", () => {
  test("resets groupByMode, sortSpec, searchQuery, newRowDraft & filters on external activeTableId change while preserving storeLastError", () => {
    const roadmapRow = makeRow("roadmap", "r1", "HUB-49", "项目规划联动加固", {
      milestone: "m5",
    });
    const bugRow = makeRow("qa-bugs", "b23", "BUG-23", "切表未重置排序与分组", {
      severity: "s2",
    });

    useDesktopStore.setState({
      activeWorkspaceId: "ws-hub",
      activeView: "tables",
      tables: [
        { table: ROADMAP_SCHEMA, totalRows: 1, statusCounts: { active: 1 } },
        { table: BUGS_SCHEMA, totalRows: 1, statusCounts: { active: 1 } },
      ],
      selectedTableId: "roadmap",
      selectedTableSchema: ROADMAP_SCHEMA,
      selectedTableRows: [roadmapRow],
      lastError: null,
    });

    const { container } = installMiniDom();
    activeRoot = createRoot(container as unknown as Element);

    act(() => {
      activeRoot!.render(
        createElement(ProjectTablesView, {
          workspaceId: "ws-hub",
          workspaceName: "默认项目",
        }),
      );
    });

    expect(latestToolbarProps?.activeTableId).toBe("roadmap");
    expect(latestToolbarProps?.groupByMode).toBe("default");
    expect(latestToolbarProps?.sortSpec).toEqual({ key: "code", dir: "desc" });

    // Mutate table A's custom groupByMode, sortSpec, searchQuery, statusFilter, chipFilter, newRowDraft & batchConfirmDelete
    act(() => {
      latestToolbarProps!.onGroupByModeChange("milestone");
      latestToolbarProps!.onSortSpecChange({ key: "milestone", dir: "asc" });
      latestToolbarProps!.onSearchQueryChange("仅限A表");
      latestToolbarProps!.onStatusFilterChange("active");
      latestToolbarProps!.onChipFilterChange({ key: "milestone", value: "m5" });
      latestToolbarProps!.onOpenNewRow();
      latestToolbarProps!.onNewRowTitleChange("A表未提交草稿");
      latestToolbarProps!.onBatchConfirmDeleteChange(true);
    });

    expect(latestToolbarProps?.groupByMode).toBe("milestone");
    expect(latestToolbarProps?.sortSpec).toEqual({ key: "milestone", dir: "asc" });
    expect(latestToolbarProps?.searchQuery).toBe("仅限A表");
    expect(latestToolbarProps?.newRowOpen).toBe(true);
    expect(latestToolbarProps?.newRowTitle).toBe("A表未提交草稿");
    expect(latestToolbarProps?.batchConfirmDelete).toBe(true);

    // External table switch (e.g. navigateToTableRow / deleteTable fallback / ⌘K) + 404 row lastError
    act(() => {
      useDesktopStore.setState({
        selectedTableId: "qa-bugs",
        selectedTableSchema: BUGS_SCHEMA,
        selectedTableRows: [bugRow],
        lastError: "目标记录行已删除",
      });
    });

    // All per-table UI state MUST reset cleanly without leaking table A's milestone group/sort/search/draft
    expect(latestToolbarProps?.activeTableId).toBe("qa-bugs");
    expect(latestToolbarProps?.groupByMode).toBe("default");
    expect(latestToolbarProps?.effectiveGroupBy).toBe("severity");
    expect(latestToolbarProps?.sortSpec).toEqual({ key: "code", dir: "desc" });
    expect(latestToolbarProps?.searchQuery).toBe("");
    expect(latestToolbarProps?.statusFilter).toBe("all");
    expect(latestToolbarProps?.effectiveChipFilter).toBeNull();
    expect(latestToolbarProps?.newRowOpen).toBe(false);
    expect(latestToolbarProps?.newRowTitle).toBe("");
    expect(latestToolbarProps?.batchConfirmDelete).toBe(false);
    expect(container.textContent).toContain("BUG-23");
    // Store lastError from external navigateToTableRow 404 must NOT be wiped by table switch!
    expect(container.textContent).toContain("目标记录行已删除");

    // Switching back A -> B -> A must NOT resurrect stale A state either
    act(() => {
      useDesktopStore.setState({
        selectedTableId: "roadmap",
        selectedTableSchema: ROADMAP_SCHEMA,
        selectedTableRows: [roadmapRow],
      });
    });
    expect(latestToolbarProps?.activeTableId).toBe("roadmap");
    expect(latestToolbarProps?.groupByMode).toBe("default");
    expect(latestToolbarProps?.sortSpec).toEqual({ key: "code", dir: "desc" });
    expect(latestToolbarProps?.searchQuery).toBe("");
    expect(latestToolbarProps?.newRowOpen).toBe(false);
  });
});
