import { afterEach, describe, expect, mock, test } from "bun:test";
import * as React from "react";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import * as ActualTanstackTable from "@tanstack/react-table";
import type { ProjectTableRowView, ProjectTableSchema } from "../api";
import type { ComputedTableGroup } from "../table-helpers";

// Bun workspace `.bun` store links `@tanstack/react-table`'s peer `react` to 19.3.1 while
// `packages/hub-web` runs 19.2.5. Bridge `useReactTable` to the real `createTable`
// with the workspace's single `React` copy (preserving exact stable `tableRef.current` identity!).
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

const { TableGridView } = await import("./TableGridView");
type TableGridViewProps = import("./TableGridView").TableGridViewProps;

// Minimal DOM shim for mounting & re-rendering React 19 components in Bun without extra deps
class MiniNode {
  nodeType: number;
  nodeName: string;
  tagName: string;
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  ownerDocument: MiniDocument;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  private _textContent = "";
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  private _value = "";
  private _checked = false;
  disabled = false;
  selected = false;
  defaultSelected = false;
  type = "";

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

  constructor(nodeType: number, nodeName: string, ownerDocument: MiniDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.tagName = nodeName;
    this.ownerDocument = ownerDocument;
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

  closest(): null {
    return null;
  }

  getAttributeNames(): string[] {
    return [...this.attributes.keys()];
  }

  contains(other: MiniNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  get lastChild(): MiniNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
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
    if (v) {
      const txt = this.ownerDocument.createTextNode(String(v));
      this.appendChild(txt);
    }
  }

  get nodeValue(): string {
    return this._textContent;
  }

  get length(): number {
    return this._textContent.length;
  }

  set nodeValue(v: string) {
    this._textContent = String(v ?? "");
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
  getBoundingClientRect() {
    return { top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 };
  }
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

function collectElementsByTag(node: MiniNode, tagUpper: string, out: MiniNode[] = []): MiniNode[] {
  if (node.nodeType === 1 && node.tagName === tagUpper) out.push(node);
  for (const child of node.childNodes) collectElementsByTag(child, tagUpper, out);
  return out;
}

const savedGlobals = {
  window: globalThis.window,
  document: globalThis.document,
  navigator: globalThis.navigator,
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

class FakeIFrame {}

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
  return { doc, container };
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

const SAMPLE_SCHEMA: ProjectTableSchema = {
  id: "roadmap",
  workspaceId: "ws-default",
  name: "需求研发表",
  codePrefix: "HUB",
  nextSeq: 50,
  schemaVersion: 1,
  statusOptions: [
    { id: "todo", label: "待办", semantic: "todo", tone: "neutral" },
    { id: "active", label: "进行中", semantic: "active", tone: "blue" },
    { id: "review", label: "待验收", semantic: "review", tone: "orange" },
    { id: "done", label: "已完成", semantic: "done", tone: "neutral" },
  ],
  columns: [],
  defaultGroupBy: "none",
  createdByBotId: "bot-l1",
  createdByName: "项目架构师",
  createdAt: "2026-12-26T00:00:00.000Z",
  updatedAt: "2026-12-26T00:00:00.000Z",
};

function makeRow(
  id: string,
  code: string,
  title: string,
  overrides: Partial<ProjectTableRowView> = {},
): ProjectTableRowView {
  return {
    id,
    tableId: "roadmap",
    workspaceId: "ws-default",
    code,
    title,
    statusId: "active",
    statusSemantic: "active",
    statusLabel: "进行中",
    cells: {},
    ownerName: "hub前端",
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
    ...overrides,
  };
}

function makeProps(
  rows: ProjectTableRowView[],
  tableId = "roadmap",
): TableGridViewProps {
  const groups: ComputedTableGroup[] = [
    {
      key: "all",
      label: "全部",
      rows,
      total: rows.length,
      doneCount: rows.filter((r) => r.statusSemantic === "done").length,
    },
  ];
  return {
    activeTableId: tableId,
    schema: { ...SAMPLE_SCHEMA, id: tableId },
    groups,
    orderedRows: rows,
    visibleCustomColumns: [],
    effectiveGroupBy: "none",
    hasActiveFilters: false,
    selectedRowIds: {},
    allVisibleSelected: false,
    someVisibleSelected: false,
    groupCollapseOverrides: {},
    onToggleAllVisible: () => {},
    onToggleRowSelection: () => {},
    onToggleGroupCollapse: () => {},
    onOpenRow: () => {},
    onChangeStatus: async () => {},
    onCommitCell: async () => {},
    onOpenEditSchema: () => {},
    onOpenNewRowInGroup: () => {},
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
  restoreMiniDom();
});

describe("HUB-47 BUG-5 — TableGridView re-renders dynamically added, updated & switched-table rows", () => {
  test("renders newly added rows, refreshed row edits, and switched table rows on the same mounted instance", () => {
    const { container } = installMiniDom();
    const row1 = makeRow("row-1", "HUB-45", "两级群聊频道升级");
    const row2 = makeRow("row-2", "HUB-46", "多部门防越权加固");

    activeRoot = createRoot(container as unknown as Element);

    const renderSync = (el: React.ReactElement) => {
      try {
        act(() => {
          activeRoot!.render(el);
        });
      } catch (err) {
        if (err instanceof AggregateError && err.errors.length > 0) {
          throw err.errors[0];
        }
        throw err;
      }
    };

    // 1. Initial mount with 1 row
    renderSync(createElement(TableGridView, makeProps([row1])));
    expect(container.textContent).toContain("HUB-45");
    expect(container.textContent).toContain("两级群聊频道升级");

    // 2. Dynamic row addition on the SAME mounted TableGridView instance (reproduces BUG-5!)
    renderSync(createElement(TableGridView, makeProps([row1, row2])));
    expect(container.textContent).toContain("HUB-45");
    expect(container.textContent).toContain("HUB-46");
    expect(container.textContent).toContain("多部门防越权加固");
    const tbodyAfterAdd = collectElementsByTag(container, "TBODY")[0]!;
    expect(collectElementsByTag(tbodyAfterAdd, "TR")).toHaveLength(2);

    // 3. Dynamic row update (title & owner changed in place)
    const row2Updated = makeRow("row-2", "HUB-46", "多部门防越权加固（已刷新）", {
      ownerName: "项目架构师",
    });
    renderSync(createElement(TableGridView, makeProps([row1, row2Updated])));
    expect(container.textContent).toContain("多部门防越权加固（已刷新）");
    expect(container.textContent).toContain("项目架构师");

    // 4. Switch to a completely different table with brand-new row IDs
    const bugRow = makeRow("bug-row-5", "BUG-5", "表格视图动态增行漏行", {
      tableId: "qa-bugs",
    });
    renderSync(createElement(TableGridView, makeProps([bugRow], "qa-bugs")));
    expect(container.textContent).toContain("BUG-5");
    expect(container.textContent).toContain("表格视图动态增行漏行");
    expect(container.textContent).not.toContain("HUB-45");
  });
});
