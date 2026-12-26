import { afterEach, describe, expect, test } from "bun:test";
import type {
  ProjectTableColumn,
  ProjectTableRowDetailResult,
  ProjectTableRowView,
  ProjectTableSchema,
  ProjectTableSummary,
} from "./api";
import {
  filterTableRows,
  findPrimaryChipColumn,
  findStatusIdBySemantic,
  formatRowDisplayTitle,
  getVisibleCustomColumns,
  groupTableRows,
  isGroupFullyDone,
  normalizeCellInput,
  parseUrlOrRef,
  sortTableRows,
} from "./table-helpers";
import { useDesktopStore } from "./useDesktopStore";

const originalFetch = globalThis.fetch;

function envelopeOk<T>(data: T, status = 200, requestId = "req_slice3_ok"): Response {
  return Response.json(
    { ok: true, data, requestId },
    { status, headers: { "X-Request-Id": requestId } },
  );
}

function mockFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    return await handler(url, init);
  }) as typeof fetch;
}

function makeSchema(overrides: Partial<ProjectTableSchema> = {}): ProjectTableSchema {
  return {
    id: "roadmap",
    workspaceId: "ws-hub",
    name: "需求研发表",
    codePrefix: "HUB",
    nextSeq: 13,
    schemaVersion: 3,
    statusOptions: [
      { id: "review", label: "待我验收", semantic: "review", tone: "orange" },
      { id: "active", label: "进行中", semantic: "active", tone: "blue" },
      { id: "todo", label: "已排期", semantic: "todo", tone: "neutral" },
      { id: "done", label: "已完成", semantic: "done", tone: "neutral" },
    ],
    columns: [
      {
        key: "milestone",
        label: "里程碑",
        type: "single_select",
        options: [
          { id: "m2", label: "M2 桌面能力", tone: "blue" },
          { id: "m1", label: "M1 底座", tone: "neutral" },
        ],
      },
      {
        key: "modules",
        label: "模块",
        type: "multi_select",
        options: [
          { id: "web", label: "web" },
          { id: "server", label: "server" },
          { id: "cli", label: "cli" },
        ],
      },
      { key: "points", label: "工时", type: "number" },
      { key: "targetDate", label: "目标日", type: "date" },
      { key: "contractRef", label: "契约", type: "url_or_ref" },
      { key: "note", label: "备注", type: "text" },
    ],
    defaultGroupBy: "milestone",
    createdByBotId: "bot-l1",
    createdByName: "项目架构师",
    createdAt: "2026-12-25T07:00:00.000Z",
    updatedAt: "2026-12-25T08:00:00.000Z",
    ...overrides,
  };
}

function makeRow(overrides: Partial<ProjectTableRowView> = {}): ProjectTableRowView {
  return {
    id: "row-12",
    tableId: "roadmap",
    workspaceId: "ws-hub",
    code: "HUB-12",
    title: "项目全局公告邮箱与首轮入职",
    description: "验收要点：支持置顶与 TTL",
    statusId: "review",
    statusSemantic: "review",
    statusLabel: "待我验收",
    cells: {
      milestone: "m2",
      modules: ["server", "web"],
      points: 5,
      targetDate: "2026-12-28",
      contractRef: "blackboard:contract/ann-v1",
      note: "已联调",
    },
    ownerBotId: "bot-l1",
    ownerName: "项目架构师",
    blackboardRefs: ["contract/ann-v1"],
    comments: [],
    linkedTasksSummary: {
      total: 2,
      pending: 0,
      inProgress: 0,
      review: 0,
      completed: 2,
      blocked: 0,
    },
    createdAt: "2026-12-25T07:00:00.000Z",
    updatedAt: "2026-12-25T08:30:00.000Z",
    ...overrides,
  };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  useDesktopStore.getState().reset();
});

describe("Phase 6 Slice 3 (HUB-7) — AI Multi-Dimensional Tables & Row Detail Modal", () => {
  test("1) table-helpers: filters, sorts, groups, normalizes all 6 column types, and parses url_or_ref", () => {
    const schema = makeSchema();
    const r12 = makeRow({ id: "row-12", code: "HUB-12", statusId: "review", statusSemantic: "review", statusLabel: "待我验收", cells: { milestone: "m2", points: 8, modules: ["web"] } });
    const r2 = makeRow({ id: "row-2", code: "HUB-2", title: "多维表格视图", statusId: "active", statusSemantic: "active", statusLabel: "进行中", cells: { milestone: "m2", points: 3, modules: ["web", "server"] } });
    const r9 = makeRow({ id: "row-9", code: "HUB-9", title: "底座快筛", statusId: "done", statusSemantic: "done", statusLabel: "已完成", cells: { milestone: "m1", points: 2, modules: ["server"] } });

    expect(findPrimaryChipColumn(schema)?.key).toBe("milestone");
    expect(findStatusIdBySemantic(schema, "done")).toBe("done");
    expect(findStatusIdBySemantic(schema, "active")).toBe("active");

    // Search + status + chip filtering
    expect(filterTableRows([r12, r2, r9], schema, { q: "多维" }).map((r) => r.code)).toEqual(["HUB-2"]);
    expect(filterTableRows([r12, r2, r9], schema, { statusFilter: "done" }).map((r) => r.code)).toEqual(["HUB-9"]);
    expect(
      filterTableRows([r12, r2, r9], schema, { chipFilter: { key: "milestone", value: "m2" } }).map(
        (r) => r.code,
      ),
    ).toEqual(["HUB-12", "HUB-2"]);

    // Natural numeric code sorting (HUB-2 < HUB-9 < HUB-12) & custom numeric sorting
    expect(
      sortTableRows([r12, r2, r9], schema, { key: "code", dir: "asc" }).map((r) => r.code),
    ).toEqual(["HUB-2", "HUB-9", "HUB-12"]);
    expect(
      sortTableRows([r12, r2, r9], schema, { key: "points", dir: "desc" }).map((r) => r.code),
    ).toEqual(["HUB-12", "HUB-2", "HUB-9"]);

    // Grouping by default column (milestone) computes doneCount & isAllDone
    const grouped = groupTableRows([r12, r2, r9], schema, "default");
    expect(grouped.map((g) => g.key)).toEqual(["m2", "m1"]);
    expect(grouped[0]?.total).toBe(2);
    expect(grouped[0]?.doneCount).toBe(0);
    expect(grouped[0]?.isAllDone).toBe(false);
    expect(grouped[1]?.doneCount).toBe(1);
    expect(grouped[1]?.isAllDone).toBe(true);

    // Grouping by status & none
    expect(groupTableRows([r12, r2, r9], schema, "status").map((g) => g.key)).toEqual([
      "review",
      "active",
      "done",
    ]);
    expect(groupTableRows([r12, r2, r9], schema, "none")).toHaveLength(1);

    // All 6 column types normalize cleanly including null clear
    const byKey = new Map<string, ProjectTableColumn>(schema.columns.map((c) => [c.key, c]));
    expect(normalizeCellInput(byKey.get("milestone")!, "m2")).toBe("m2");
    expect(normalizeCellInput(byKey.get("milestone")!, "")).toBeNull();
    expect(normalizeCellInput(byKey.get("modules")!, "web, server, web")).toEqual(["web", "server"]);
    expect(normalizeCellInput(byKey.get("modules")!, [])).toBeNull();
    expect(normalizeCellInput(byKey.get("points")!, "42")).toBe(42);
    expect(normalizeCellInput(byKey.get("points")!, "not-a-number")).toBeNull();
    expect(normalizeCellInput(byKey.get("targetDate")!, "2026-12-30")).toBe("2026-12-30");
    expect(normalizeCellInput(byKey.get("contractRef")!, "blackboard:contract/ann-v1")).toBe(
      "blackboard:contract/ann-v1",
    );
    expect(normalizeCellInput(byKey.get("note")!, "  hello  ")).toBe("hello");

    // url_or_ref parsing
    expect(parseUrlOrRef("blackboard:contract/ann-v1")).toEqual({
      kind: "blackboard",
      key: "contract/ann-v1",
      label: "contract/ann-v1",
    });
    expect(parseUrlOrRef("contract/desktop-ui-v1")).toEqual({
      kind: "blackboard",
      key: "contract/desktop-ui-v1",
      label: "contract/desktop-ui-v1",
    });
    expect(parseUrlOrRef("https://example.com/spec/1")?.kind).toBe("external");
    expect(parseUrlOrRef("javascript:alert(1)")?.kind).toBe("text");
  });

  test("2) Store row CRUD, 6-column inline PATCH, batch operations, accept/reject review & SSE live detail sync", async () => {
    let schema = makeSchema();
    let rows: ProjectTableRowView[] = [
      makeRow({ id: "row-12", code: "HUB-12", statusId: "review", statusSemantic: "review", statusLabel: "待我验收" }),
      makeRow({ id: "row-11", code: "HUB-11", title: "多维表格主视图", statusId: "active", statusSemantic: "active", statusLabel: "进行中" }),
    ];
    let linkedTasks = [
      {
        id: "task-1",
        title: "实现后端表接口",
        status: "completed" as const,
        assigneeBotId: "bot-be",
        assigneeBotName: "hub后端",
        updatedAt: "2026-12-25T08:00:00.000Z",
      },
    ];

    const summary = (): ProjectTableSummary => {
      const statusCounts = { todo: 0, active: 0, review: 0, done: 0 };
      for (const r of rows) statusCounts[r.statusSemantic] += 1;
      return { table: schema, rowCount: rows.length, statusCounts };
    };

    const patchPayloads: Array<{ rowId: string; body: Record<string, unknown> }> = [];

    let actionsRefreshed = 0;

    mockFetch((url, init) => {
      const method = init?.method ?? "GET";
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;

      if (url.startsWith("/api/actions") && method === "GET") {
        actionsRefreshed += 1;
        return envelopeOk({
          workspaceId: "ws-hub",
          items: [],
          total: 0,
          counts: {
            all: 0,
            unread: 0,
            decision: 0,
            review: 0,
            notice: 0,
            archived: 1,
            starred: 0,
            snoozed: 0,
          },
        });
      }

      if (url === "/api/workspaces/ws-hub/tables" && method === "GET") {
        return envelopeOk({ workspaceId: "ws-hub", tables: [summary()] });
      }
      if (url === "/api/workspaces/ws-hub/tables/roadmap" && method === "PUT") {
        schema = {
          ...schema,
          name: String(body?.name ?? schema.name),
          schemaVersion: schema.schemaVersion + 1,
          columns: (body?.columns as ProjectTableColumn[]) ?? schema.columns,
        };
        return envelopeOk({ table: schema });
      }
      if (url === "/api/workspaces/ws-hub/tables/roadmap/rows" && method === "GET") {
        return envelopeOk({ workspaceId: "ws-hub", table: schema, rows });
      }
      if (url === "/api/workspaces/ws-hub/tables/roadmap/rows" && method === "POST") {
        const created = makeRow({
          id: "row-13",
          code: "HUB-13",
          title: String(body?.title ?? ""),
          statusId: String(body?.statusId ?? "todo"),
          statusSemantic: "todo",
          statusLabel: "已排期",
          cells: (body?.cells as Record<string, string>) ?? {},
        });
        rows = [created, ...rows];
        return envelopeOk({ table: schema, row: created, created: true }, 201);
      }
      const rowMatch = /^\/api\/workspaces\/ws-hub\/tables\/roadmap\/rows\/([^/]+)$/.exec(url);
      if (rowMatch) {
        const rowId = decodeURIComponent(rowMatch[1]!);
        if (method === "GET") {
          const hit = rows.find((r) => r.id === rowId)!;
          const detail: ProjectTableRowDetailResult = {
            workspaceId: "ws-hub",
            table: schema,
            row: hit,
            linkedTasks,
          };
          return envelopeOk(detail);
        }
        if (method === "PATCH") {
          patchPayloads.push({ rowId, body: body ?? {} });
          rows = rows.map((r) => {
            if (r.id !== rowId) return r;
            const nextStatusId = (body?.statusId as string | undefined) ?? r.statusId;
            const statusOpt = schema.statusOptions.find((o) => o.id === nextStatusId);
            const nextCells = { ...r.cells };
            if (body?.cells && typeof body.cells === "object") {
              for (const [k, v] of Object.entries(body.cells as Record<string, unknown>)) {
                if (v === null) delete nextCells[k];
                else nextCells[k] = v as ProjectTableRowView["cells"][string];
              }
            }
            const addedComments =
              typeof body?.reviewComment === "string" && body.reviewComment.trim()
                ? [
                    ...r.comments,
                    {
                      id: `c-rc-${Date.now()}`,
                      authorBotId: "human",
                      authorName: "Human",
                      text: body.reviewComment.trim(),
                      createdAt: "2026-12-25T08:40:00.000Z",
                    },
                  ]
                : r.comments;
            return {
              ...r,
              ...(body?.title ? { title: String(body.title) } : {}),
              ...(body?.description !== undefined
                ? { description: (body.description as string | null) ?? undefined }
                : {}),
              statusId: nextStatusId,
              statusSemantic: statusOpt?.semantic ?? r.statusSemantic,
              statusLabel: statusOpt?.label ?? r.statusLabel,
              cells: nextCells,
              comments: addedComments,
            };
          });
          const updated = rows.find((r) => r.id === rowId)!;
          const isReviewClosedLoop =
            typeof body?.reviewComment === "string" || body?.statusId === "done";
          return envelopeOk({
            table: schema,
            row: updated,
            created: false,
            ...(isReviewClosedLoop ? { archivedActionIds: ["act-review-12"] } : {}),
            ...(typeof body?.reviewComment === "string"
              ? {
                  reviewWake: {
                    dispatched: true,
                    targetBotId: "bot-l1",
                    targetBotName: "项目架构师",
                  },
                }
              : {}),
          });
        }
        if (method === "DELETE") {
          rows = rows.filter((r) => r.id !== rowId);
          return envelopeOk({ deleted: true, workspaceId: "ws-hub", tableId: "roadmap", rowId });
        }
      }
      const commentMatch = /^\/api\/workspaces\/ws-hub\/tables\/roadmap\/rows\/([^/]+)\/comments$/.exec(url);
      if (commentMatch && method === "POST") {
        const rowId = decodeURIComponent(commentMatch[1]!);
        const comment = {
          id: `c-${Date.now()}`,
          authorBotId: "human",
          authorName: "Human",
          text: String(body?.text ?? ""),
          createdAt: "2026-12-25T08:40:00.000Z",
        };
        rows = rows.map((r) => (r.id === rowId ? { ...r, comments: [...r.comments, comment] } : r));
        const updated = rows.find((r) => r.id === rowId)!;
        return envelopeOk({ table: schema, row: updated, comment }, 201);
      }

      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    const store = useDesktopStore.getState();
    await store.refreshTables("ws-hub");
    expect(useDesktopStore.getState().selectedTableRows).toHaveLength(2);
    expect(useDesktopStore.getState().counts.activeTableRowCount).toBe(2);

    // Create row
    const created = await store.createTableRow("ws-hub", "roadmap", {
      title: "补充 E2E 校验",
      cells: { milestone: "m2" },
    });
    expect(created.row.code).toBe("HUB-13");
    expect(useDesktopStore.getState().selectedTableRows).toHaveLength(3);

    // Open Screen 05b row detail (fetches linkedTasks)
    const detail = await store.openTableRowDetail("ws-hub", "roadmap", "row-12");
    expect(detail?.linkedTasks).toHaveLength(1);
    expect(detail?.linkedTasks[0]?.assigneeBotName).toBe("hub后端");

    // Inline 6-column PATCH & clear cell to null
    await store.patchTableRow("ws-hub", "roadmap", "row-12", {
      cells: { points: 8, note: null, modules: ["web", "cli"] },
    });
    expect(useDesktopStore.getState().selectedRowDetail?.row.cells.points).toBe(8);
    expect(useDesktopStore.getState().selectedRowDetail?.row.cells.note).toBeUndefined();
    expect(useDesktopStore.getState().selectedRowDetail?.row.cells.modules).toEqual(["web", "cli"]);

    // Reject review -> single atomic PATCH with reviewComment (archives review card + wakes L1 + refreshes actions)
    const rejectResult = await store.patchTableRow("ws-hub", "roadmap", "row-12", {
      statusId: "active",
      reviewComment: "【退回修改】请补充边界用例",
    });
    expect(rejectResult.archivedActionIds).toEqual(["act-review-12"]);
    expect(rejectResult.reviewWake?.dispatched).toBe(true);
    expect(rejectResult.reviewWake?.targetBotName).toBe("项目架构师");
    expect(actionsRefreshed).toBeGreaterThanOrEqual(1);
    expect(useDesktopStore.getState().selectedRowDetail?.row.statusSemantic).toBe("active");
    expect(useDesktopStore.getState().selectedRowDetail?.row.comments).toHaveLength(1);

    // SSE `table_updated` automatically refreshes open Screen 05b detail & linkedTasks
    linkedTasks = [
      ...linkedTasks,
      {
        id: "task-2",
        title: "补齐边界单测",
        status: "in_progress",
        assigneeBotId: "bot-fe",
        assigneeBotName: "hub前端",
        updatedAt: "2026-12-25T08:45:00.000Z",
      },
    ];
    store.handleGlobalEvent("ws-hub", {
      type: "table_updated",
      ts: "2026-12-25T08:45:01.000Z",
      workspaceId: "ws-hub",
      tableId: "roadmap",
      rowId: "row-12",
      reason: "row_updated",
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(useDesktopStore.getState().selectedRowDetail?.linkedTasks).toHaveLength(2);

    // Accept review -> done drops activeTableRowCount
    await store.patchTableRow("ws-hub", "roadmap", "row-12", { statusId: "done" });
    expect(useDesktopStore.getState().selectedRowDetail?.row.statusSemantic).toBe("done");
    expect(useDesktopStore.getState().counts.activeTableRowCount).toBe(2); // row-11 + row-13 still active

    // Save Schema increments schemaVersion
    const savedSchema = await store.saveTableSchema("ws-hub", "roadmap", {
      name: "需求研发表 v2",
      columns: schema.columns,
    });
    expect(savedSchema.schemaVersion).toBe(4);

    // Delete open row clears modal state cleanly
    await store.deleteTableRow("ws-hub", "roadmap", "row-12");
    expect(useDesktopStore.getState().selectedRowId).toBeNull();
    expect(useDesktopStore.getState().selectedRowDetail).toBeNull();
    expect(patchPayloads.length).toBeGreaterThanOrEqual(3);
  });

  test("3) HUB-19 helpers: formatRowDisplayTitle deduplication, isGroupFullyDone, grouped column auto-hide, onlyActive filter", () => {
    const schema = makeSchema();

    // Title code deduplication with various separators and brackets
    expect(formatRowDisplayTitle("HUB-19", "HUB-19 · 项目规划 UI 深度升级")).toBe("项目规划 UI 深度升级");
    expect(formatRowDisplayTitle("HUB-19", "hub-19 - 表格看板双视图")).toBe("表格看板双视图");
    expect(formatRowDisplayTitle("HUB-19", "HUB-19：中文冒号")).toBe("中文冒号");
    expect(formatRowDisplayTitle("HUB-19", "[HUB-19] 方括号标题")).toBe("方括号标题");
    expect(formatRowDisplayTitle("HUB-19", "【HUB-19】中文括号标题")).toBe("中文括号标题");
    expect(formatRowDisplayTitle("HUB-19", "HUB-19 空格分隔")).toBe("空格分隔");
    // Must not falsely strip prefix of longer numeric code (HUB-1 vs HUB-19)
    expect(formatRowDisplayTitle("HUB-1", "HUB-19 保持完整")).toBe("HUB-19 保持完整");
    // Must not return empty string when title is only the code
    expect(formatRowDisplayTitle("HUB-19", "HUB-19")).toBe("HUB-19");
    // Plain title untouched
    expect(formatRowDisplayTitle("HUB-19", "普通需求标题")).toBe("普通需求标题");

    // isGroupFullyDone
    const rActive = makeRow({ id: "r1", code: "HUB-1", statusId: "active", statusSemantic: "active", statusLabel: "进行中", cells: { milestone: "m2" } });
    const rDone = makeRow({ id: "r2", code: "HUB-2", statusId: "done", statusSemantic: "done", statusLabel: "已完成", cells: { milestone: "m1" } });
    const groups = groupTableRows([rActive, rDone], schema, "milestone");
    expect(isGroupFullyDone(groups[0]!)).toBe(false);
    expect(isGroupFullyDone(groups[1]!)).toBe(true);
    expect(
      isGroupFullyDone({
        key: "empty",
        label: "空分组",
        rows: [],
        total: 0,
        doneCount: 0,
        isAllDone: false,
      }),
    ).toBe(false);

    // getVisibleCustomColumns auto-hides grouped custom column & respects user hidden set
    const hiddenByUser = new Set(["note"]);
    expect(getVisibleCustomColumns(schema, hiddenByUser, "milestone").map((c) => c.key)).toEqual([
      "modules",
      "points",
      "targetDate",
      "contractRef",
    ]);
    expect(getVisibleCustomColumns(schema, hiddenByUser, "status").map((c) => c.key)).toEqual([
      "milestone",
      "modules",
      "points",
      "targetDate",
      "contractRef",
    ]);
    expect(getVisibleCustomColumns(schema, new Set(), "none").map((c) => c.key)).toEqual(
      schema.columns.map((c) => c.key),
    );

    // filterTableRows with onlyActive excludes done rows
    const rReview = makeRow({ id: "r3", code: "HUB-3", statusId: "review", statusSemantic: "review", statusLabel: "待我验收" });
    expect(
      filterTableRows([rActive, rDone, rReview], schema, { onlyActive: true }).map((r) => r.code),
    ).toEqual(["HUB-1", "HUB-3"]);
    expect(
      filterTableRows([rActive, rDone, rReview], schema, { onlyActive: false }).map((r) => r.code),
    ).toEqual(["HUB-1", "HUB-2", "HUB-3"]);
  });

  test("4) HUB-49 F1: selectTable & refreshTables cross-generation race guard, stale clearing & workspace-switch loadingTables reset", async () => {
    const roadmapSchema = makeSchema({ id: "roadmap", name: "需求研发表", codePrefix: "HUB" });
    const bugsSchema = makeSchema({ id: "qa-bugs", name: "缺陷追踪表", codePrefix: "BUG" });
    const roadmapRow = makeRow({ id: "row-1", tableId: "roadmap", code: "HUB-1", title: "路线图项" });
    const bugRow = makeRow({ id: "bug-1", tableId: "qa-bugs", code: "BUG-1", title: "缺陷项" });

    let resolveSlowRefreshList: ((res: Response) => void) | null = null;
    let holdFirstList = true;

    mockFetch((url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/workspaces/ws-hub/tables" && method === "GET") {
        if (holdFirstList) {
          holdFirstList = false;
          return new Promise<Response>((resolve) => {
            resolveSlowRefreshList = resolve;
          });
        }
        return envelopeOk({
          workspaceId: "ws-hub",
          tables: [
            { table: roadmapSchema, totalRows: 1, statusCounts: { active: 1 } },
            { table: bugsSchema, totalRows: 1, statusCounts: { active: 1 } },
          ],
        });
      }
      if (url === "/api/workspaces/ws-hub/tables/roadmap/rows" && method === "GET") {
        return envelopeOk({ workspaceId: "ws-hub", table: roadmapSchema, rows: [roadmapRow] });
      }
      if (url === "/api/workspaces/ws-hub/tables/qa-bugs/rows" && method === "GET") {
        return envelopeOk({ workspaceId: "ws-hub", table: bugsSchema, rows: [bugRow] });
      }
      if (url === "/api/workspaces/ws-old/tables" && method === "GET") {
        return envelopeOk({
          workspaceId: "ws-old",
          tables: [{ table: roadmapSchema, totalRows: 1, statusCounts: { active: 1 } }],
        });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    // Pre-populate roadmap state so we can verify selectTable clears stale schema/rows immediately
    useDesktopStore.setState({
      activeWorkspaceId: "ws-hub",
      selectedTableId: "roadmap",
      selectedTableSchema: roadmapSchema,
      selectedTableRows: [roadmapRow],
    });

    // Start slow refreshTables("ws-hub"), then immediately switch to qa-bugs via selectTable
    const slowRefresh = useDesktopStore.getState().refreshTables("ws-hub");
    const selectPromise = useDesktopStore.getState().selectTable("ws-hub", "qa-bugs");

    // Synchronously cleared stale schema & rows while fetching qa-bugs
    expect(useDesktopStore.getState().selectedTableId).toBe("qa-bugs");
    expect(useDesktopStore.getState().selectedTableSchema).toBeNull();
    expect(useDesktopStore.getState().selectedTableRows).toEqual([]);

    await selectPromise;
    expect(useDesktopStore.getState().selectedTableId).toBe("qa-bugs");
    expect(useDesktopStore.getState().selectedTableSchema?.id).toBe("qa-bugs");
    expect(useDesktopStore.getState().selectedTableRows.map((r) => r.id)).toEqual(["bug-1"]);

    // Resolve stale refreshTables for roadmap -> must be ignored by cross-incremented sliceGen.tables!
    resolveSlowRefreshList!(
      envelopeOk({
        workspaceId: "ws-hub",
        tables: [
          { table: roadmapSchema, totalRows: 1, statusCounts: { active: 1 } },
          { table: bugsSchema, totalRows: 1, statusCounts: { active: 1 } },
        ],
      }),
    );
    await slowRefresh;
    expect(useDesktopStore.getState().selectedTableId).toBe("qa-bugs");
    expect(useDesktopStore.getState().selectedTableSchema?.id).toBe("qa-bugs");
    expect(useDesktopStore.getState().selectedTableRows.map((r) => r.id)).toEqual(["bug-1"]);

    // Workspace-switch early exit resets loadingTables: false instead of sticking at true
    useDesktopStore.setState({ activeWorkspaceId: "ws-new", loadingTables: false });
    await useDesktopStore.getState().refreshTables("ws-old");
    expect(useDesktopStore.getState().loadingTables).toBe(false);
    expect(useDesktopStore.getState().activeWorkspaceId).toBe("ws-new");
  });

  test("5) HUB-49 F1: openTableRowDetail clears stale detail on cache miss/mismatch & refreshTables guards stale openTableRowDetail", async () => {
    const roadmapSchema = makeSchema({ id: "roadmap" });
    const bugsSchema = makeSchema({ id: "qa-bugs", name: "缺陷表", codePrefix: "BUG" });
    const rowA = makeRow({ id: "row-a", tableId: "roadmap", code: "HUB-10", title: "旧行 A" });
    const rowAFresh = makeRow({ id: "row-a", tableId: "roadmap", code: "HUB-10", title: "WS 最新行 A" });
    const bugRow = makeRow({ id: "bug-5", tableId: "qa-bugs", code: "BUG-5", title: "缺陷行 5" });

    let resolveSlowDetail: ((res: Response) => void) | null = null;
    let holdFirstRowAGet = true;

    mockFetch((url) => {
      if (url === "/api/workspaces/ws-hub/tables") {
        return envelopeOk({
          workspaceId: "ws-hub",
          tables: [{ table: roadmapSchema, totalRows: 1, statusCounts: { active: 1 } }],
        });
      }
      if (url === "/api/workspaces/ws-hub/tables/roadmap/rows") {
        return envelopeOk({ workspaceId: "ws-hub", table: roadmapSchema, rows: [rowAFresh] });
      }
      if (url === "/api/workspaces/ws-hub/tables/roadmap/rows/row-a") {
        if (holdFirstRowAGet) {
          holdFirstRowAGet = false;
          return new Promise<Response>((resolve) => {
            resolveSlowDetail = resolve;
          });
        }
        return envelopeOk({
          workspaceId: "ws-hub",
          table: roadmapSchema,
          row: rowAFresh,
          linkedTasks: [],
        });
      }
      if (url === "/api/workspaces/ws-hub/tables/qa-bugs/rows/bug-5") {
        return envelopeOk({
          workspaceId: "ws-hub",
          table: bugsSchema,
          row: bugRow,
          linkedTasks: [],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    // Seed an open detail for row-a on roadmap
    useDesktopStore.setState({
      activeWorkspaceId: "ws-hub",
      selectedTableId: "roadmap",
      selectedTableSchema: roadmapSchema,
      selectedTableRows: [rowA],
      selectedRowId: "row-a",
      selectedRowDetail: {
        workspaceId: "ws-hub",
        table: roadmapSchema,
        row: rowA,
        linkedTasks: [],
      },
    });

    // Opening a row from another table (cache miss / schema mismatch) must clear stale detail immediately!
    const openOtherPromise = useDesktopStore
      .getState()
      .openTableRowDetail("ws-hub", "qa-bugs", "bug-5");
    expect(useDesktopStore.getState().selectedRowDetail).toBeNull();
    await openOtherPromise;
    expect(useDesktopStore.getState().selectedRowDetail?.row.id).toBe("bug-5");

    // In-flight slow openTableRowDetail must NOT overwrite fresher detail loaded by refreshTables
    useDesktopStore.setState({
      selectedTableId: "roadmap",
      selectedTableSchema: roadmapSchema,
      selectedTableRows: [rowA],
      selectedRowId: "row-a",
    });
    const slowOpen = useDesktopStore.getState().openTableRowDetail("ws-hub", "roadmap", "row-a");
    await useDesktopStore.getState().refreshTables("ws-hub");
    expect(useDesktopStore.getState().selectedRowDetail?.row.title).toBe("WS 最新行 A");

    resolveSlowDetail!(
      envelopeOk({
        workspaceId: "ws-hub",
        table: roadmapSchema,
        row: rowA,
        linkedTasks: [],
      }),
    );
    await slowOpen;
    expect(useDesktopStore.getState().selectedRowDetail?.row.title).toBe("WS 最新行 A");
  });

  test("6) HUB-49 F1: handleGlobalEvent filters cross-workspace events while keeping personal todos/timers", async () => {
    const requestedUrls: string[] = [];
    mockFetch((url) => {
      requestedUrls.push(url);
      if (url.startsWith("/api/todos")) {
        return envelopeOk({
          date: "2026-12-27",
          today: [],
          overdue: [],
          starred: [],
          upcoming: [],
          completed: [],
          counts: { open: 0, overdue: 0, completedToday: 0, total: 0 },
        });
      }
      if (url.startsWith("/api/timers")) {
        return envelopeOk({ timers: [] });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const store = useDesktopStore.getState();
    useDesktopStore.setState({ activeWorkspaceId: "ws-hub" });

    // Cross-workspace events must all be ignored (0 fetches)
    store.handleGlobalEvent("ws-hub", {
      type: "action_updated",
      ts: "2026-12-27T02:20:00.000Z",
      workspaceId: "ws-other",
      reason: "pushed",
    });
    store.handleGlobalEvent("ws-hub", {
      type: "todo_updated",
      ts: "2026-12-27T02:20:01.000Z",
      scope: "workspace",
      workspaceId: "ws-other",
      reason: "created",
    });
    store.handleGlobalEvent("ws-hub", {
      type: "timer_updated",
      ts: "2026-12-27T02:20:02.000Z",
      scope: "workspace",
      workspaceId: "ws-other",
      reason: "created",
    });
    store.handleGlobalEvent("ws-hub", {
      type: "table_updated",
      ts: "2026-12-27T02:20:03.000Z",
      workspaceId: "ws-other",
      tableId: "roadmap",
      reason: "row_updated",
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(requestedUrls).toEqual([]);

    // Personal-scope todo_updated (workspaceId omitted) still triggers refresh
    store.handleGlobalEvent("ws-hub", {
      type: "todo_updated",
      ts: "2026-12-27T02:20:05.000Z",
      scope: "personal",
      reason: "created",
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(requestedUrls.some((u) => u.startsWith("/api/todos"))).toBe(true);
  });

  test("7) HUB-49 F1/F2: navigateToTableRow atomically switches view, table & opens row detail (and degrades cleanly on 404 row)", async () => {
    const bugsSchema = makeSchema({ id: "qa-bugs", name: "缺陷追踪表", codePrefix: "BUG" });
    const bugRow = makeRow({ id: "bug-5", tableId: "qa-bugs", code: "BUG-5", title: "表格视图漏行" });

    mockFetch((url) => {
      if (url === "/api/workspaces/ws-hub/tables") {
        return envelopeOk({
          workspaceId: "ws-hub",
          tables: [{ table: bugsSchema, totalRows: 1, statusCounts: { active: 1 } }],
        });
      }
      if (url === "/api/workspaces/ws-hub/tables/qa-bugs/rows") {
        return envelopeOk({ workspaceId: "ws-hub", table: bugsSchema, rows: [bugRow] });
      }
      if (url === "/api/workspaces/ws-hub/tables/qa-bugs/rows/bug-5") {
        return envelopeOk({
          workspaceId: "ws-hub",
          table: bugsSchema,
          row: bugRow,
          linkedTasks: [
            {
              id: "task-bug-5",
              title: "修 BUG-5",
              status: "completed",
              assigneeBotId: "bot-fe",
              assigneeBotName: "hub前端",
              updatedAt: "2026-12-27T00:15:00.000Z",
            },
          ],
        });
      }
      if (url === "/api/workspaces/ws-hub/tables/qa-bugs/rows/row-deleted") {
        return Response.json(
          { ok: false, error: { code: "NOT_FOUND", message: "该记录行已删除" }, requestId: "req-404" },
          { status: 404 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    useDesktopStore.setState({ activeWorkspaceId: "ws-hub", activeView: "actions" });

    // Atomic navigation directly opens tables view + qa-bugs + bug-5 detail with linkedTasks
    await useDesktopStore.getState().navigateToTableRow("ws-hub", "qa-bugs", "bug-5");
    const state = useDesktopStore.getState();
    expect(state.activeView).toBe("tables");
    expect(state.selectedTableId).toBe("qa-bugs");
    expect(state.selectedTableRows.map((r) => r.id)).toEqual(["bug-5"]);
    expect(state.selectedRowId).toBe("bug-5");
    expect(state.selectedRowDetail?.row.code).toBe("BUG-5");
    expect(state.selectedRowDetail?.linkedTasks).toHaveLength(1);
    expect(state.loadingTables).toBe(false);
    expect(state.loadingRowDetail).toBe(false);

    // Deleted row 404 keeps target table loaded while clearing row modal & surfacing lastError
    await useDesktopStore.getState().navigateToTableRow("ws-hub", "qa-bugs", "row-deleted");
    const after404 = useDesktopStore.getState();
    expect(after404.selectedTableId).toBe("qa-bugs");
    expect(after404.selectedTableRows.map((r) => r.id)).toEqual(["bug-5"]);
    expect(after404.selectedRowId).toBeNull();
    expect(after404.selectedRowDetail).toBeNull();
    expect(after404.lastError).toContain("该记录行已删除");
  });
});
