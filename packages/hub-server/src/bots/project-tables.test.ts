import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AppError } from "../core/http.js";
import {
  MAX_CUSTOM_COLUMNS_PER_TABLE,
  MAX_ROWS_PER_TABLE,
  MAX_TABLES_PER_WORKSPACE,
  ProjectTableStore,
} from "./project-tables.js";
import { BotRuntimeManager } from "./manager.js";
import { BotStore } from "./store.js";
import type { HubGlobalEvent } from "./types.js";
import { callToolForBot, listToolsForBot } from "../mcp/tool-groups.js";
import { handleProjectTableRoutes } from "../routes/tables.js";
import { handleWorkspaceRoutes } from "../routes/workspaces.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("ProjectTableStore — 0600 persistence, guardrails, 6 column types, schema evolution & grouping", () => {
  it("persists with 0600 mode, enforces 5-table / 12-column / 500-row limits, statusOptions semantics & path traversal safety", () => {
    const hubDir = makeTempDir("hub-tables-store-");
    let nowMs = Date.parse("2026-12-25T07:00:00.000Z");
    const events: Array<{ tableId: string; reason: string; rowId?: string }> = [];
    const tableStore = new ProjectTableStore({
      hubDir,
      now: () => new Date(nowMs),
      hasWorkspace: (wsId) => wsId === "ws-default" || wsId === "ws-other",
      onEvent: (ev) => events.push({ tableId: ev.tableId, reason: ev.reason, rowId: ev.rowId }),
    });

    // Path traversal workspaceId blocked
    expect(() =>
      tableStore.defineTableSchema("../escape", { id: "t1", name: "越界" }, { botId: "human", name: "Human" }),
    ).toThrow(AppError);

    // Status options must cover at least one todo & one done
    try {
      tableStore.defineTableSchema(
        "ws-default",
        {
          id: "bad-status",
          name: "缺少done",
          statusOptions: [
            { id: "todo", label: "待做", semantic: "todo" },
            { id: "doing", label: "进行中", semantic: "active" },
          ],
        },
        { botId: "human", name: "Human" },
      );
      expect.unreachable("should require done semantic");
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).status).toBe(400);
      expect((err as AppError).code).toBe("VALIDATION_ERROR");
    }

    // > 12 custom columns -> 409 CONFLICT
    const thirteenCols = Array.from({ length: MAX_CUSTOM_COLUMNS_PER_TABLE + 1 }, (_, i) => ({
      key: `col_${i + 1}`,
      label: `列${i + 1}`,
      type: "text" as const,
    }));
    try {
      tableStore.defineTableSchema(
        "ws-default",
        { id: "too-many-cols", name: "列超限", columns: thirteenCols },
        { botId: "human", name: "Human" },
      );
      expect.unreachable("should reject >12 columns with 409 CONFLICT");
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).status).toBe(409);
      expect((err as AppError).code).toBe("CONFLICT");
    }

    // Verify MAX_TABLES_PER_WORKSPACE === 20 (HUB-43 multi-department capacity)
    expect(MAX_TABLES_PER_WORKSPACE).toBe(20);
    // Create 20 tables -> ok
    for (let i = 1; i <= MAX_TABLES_PER_WORKSPACE; i++) {
      const schema = tableStore.defineTableSchema(
        "ws-default",
        { id: `tbl-${i}`, name: `表格 ${i}`, codePrefix: `T${i}` },
        { botId: "human", name: "Human" },
      );
      expect(schema.schemaVersion).toBe(1);
      expect(schema.statusOptions).toHaveLength(4);
    }

    // Check 0600 file permissions
    const filePath = tableStore.tablesFilePath("ws-default");
    expect(fs.existsSync(filePath)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
    }

    // (MAX_TABLES_PER_WORKSPACE + 1)th table -> 409 CONFLICT
    try {
      tableStore.defineTableSchema(
        "ws-default",
        { id: `tbl-${MAX_TABLES_PER_WORKSPACE + 1}`, name: `第${MAX_TABLES_PER_WORKSPACE + 1}张表` },
        { botId: "human", name: "Human" },
      );
      expect.unreachable("should reject exceeding MAX_TABLES_PER_WORKSPACE with 409 CONFLICT");
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).status).toBe(409);
      expect((err as AppError).code).toBe("CONFLICT");
    }

    // Seed 500 rows directly via upsertRow limit check (use fast file pre-seed of 499 + 1 + 1 overflow)
    const raw = JSON.parse(fs.readFileSync(filePath, "utf-8")) as {
      tables: Record<string, { schema: { nextSeq: number }; rows: unknown[] }>;
    };
    for (let i = 1; i <= MAX_ROWS_PER_TABLE - 1; i++) {
      raw.tables["tbl-1"].rows.push({
        id: `row-seed-${i}`,
        tableId: "tbl-1",
        workspaceId: "ws-default",
        code: `T1-${i}`,
        title: `Seed ${i}`,
        statusId: "todo",
        cells: {},
        comments: [],
        createdAt: "2026-12-25T07:00:00.000Z",
        updatedAt: "2026-12-25T07:00:00.000Z",
      });
    }
    raw.tables["tbl-1"].schema.nextSeq = MAX_ROWS_PER_TABLE;
    fs.writeFileSync(filePath, JSON.stringify(raw), { mode: 0o600 });

    // 500th row succeeds with code T1-500
    nowMs += 1000;
    const row500 = tableStore.upsertRow("ws-default", "tbl-1", { title: "第500行" }, { botId: "human", name: "Human" });
    expect(row500.row.code).toBe("T1-500");

    // 501st row -> 409 CONFLICT
    try {
      tableStore.upsertRow("ws-default", "tbl-1", { title: "第501行" }, { botId: "human", name: "Human" });
      expect.unreachable("should enforce 500-row cap");
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).status).toBe(409);
      expect((err as AppError).code).toBe("CONFLICT");
    }

    expect(events.some((e) => e.reason === "schema_updated")).toBe(true);
    expect(events.some((e) => e.reason === "row_created")).toBe(true);
  });

  it("validates all 6 column types, rejects unknown/invalid cells, preserves historical rows on schema evolution, and groups by status or single_select", () => {
    const hubDir = makeTempDir("hub-tables-types-");
    const tableStore = new ProjectTableStore({
      hubDir,
      hasWorkspace: () => true,
    });

    const schemaV1 = tableStore.defineTableSchema(
      "ws-default",
      {
        id: "roadmap",
        name: "需求排期表",
        codePrefix: "HUB",
        defaultGroupBy: "priority",
        columns: [
          {
            key: "priority",
            label: "优先级",
            type: "single_select",
            required: true,
            options: [
              { id: "p0", label: "P0 紧急", tone: "red" },
              { id: "p1", label: "P1 高", tone: "orange" },
            ],
          },
          {
            key: "tags",
            label: "标签",
            type: "multi_select",
            options: [
              { id: "backend", label: "后端", tone: "blue" },
              { id: "cli", label: "CLI", tone: "neutral" },
            ],
          },
          { key: "summary", label: "备注", type: "text" },
          { key: "points", label: "工时点数", type: "number" },
          { key: "dueDate", label: "截止日期", type: "date" },
          { key: "prLink", label: "PR/文档引用", type: "url_or_ref" },
        ],
      },
      { botId: "bot-l1", name: "项目架构师" },
    );
    expect(schemaV1.schemaVersion).toBe(1);

    // Valid row covering all 6 column types
    const r1 = tableStore.upsertRow(
      "ws-default",
      "roadmap",
      {
        title: "多维表格存储引擎",
        statusId: "active",
        cells: {
          priority: "p0",
          tags: ["backend", "cli"],
          summary: "支持 6 种列类型",
          points: 5,
          dueDate: "2026-12-30",
          prLink: "https://example.com/pr/42",
        },
      },
      { botId: "bot-l1", name: "项目架构师" },
    );
    expect(r1.row.code).toBe("HUB-1");
    expect(r1.row.cells).toEqual({
      priority: "p0",
      tags: ["backend", "cli"],
      summary: "支持 6 种列类型",
      points: 5,
      dueDate: "2026-12-30",
      prLink: "https://example.com/pr/42",
    });

    const r2 = tableStore.upsertRow(
      "ws-default",
      "roadmap",
      {
        title: "CLI tables 子命令",
        statusId: "done",
        cells: { priority: "p1", points: 2 },
      },
      { botId: "bot-l1", name: "项目架构师" },
    );
    expect(r2.row.code).toBe("HUB-2");

    // Reject unknown column, missing required column, invalid option, bad date, bad number, unsafe url_or_ref
    expect(() =>
      tableStore.upsertRow("ws-default", "roadmap", { title: "缺必填列", cells: {} }, { botId: "human", name: "H" }),
    ).toThrow(AppError);
    expect(() =>
      tableStore.upsertRow(
        "ws-default",
        "roadmap",
        { title: "未知列", cells: { priority: "p0", ghost: "x" } },
        { botId: "human", name: "H" },
      ),
    ).toThrow(AppError);
    expect(() =>
      tableStore.upsertRow(
        "ws-default",
        "roadmap",
        { title: "非法选项", cells: { priority: "p999" } },
        { botId: "human", name: "H" },
      ),
    ).toThrow(AppError);
    expect(() =>
      tableStore.upsertRow(
        "ws-default",
        "roadmap",
        { title: "非法日期", cells: { priority: "p0", dueDate: "2026-02-31" } },
        { botId: "human", name: "H" },
      ),
    ).toThrow(AppError);
    expect(() =>
      tableStore.upsertRow(
        "ws-default",
        "roadmap",
        { title: "非法协议", cells: { priority: "p0", prLink: "javascript:alert(1)" } },
        { botId: "human", name: "H" },
      ),
    ).toThrow(AppError);

    // Clearing optional cell with null works; clearing required column with null rejected
    const cleared = tableStore.upsertRow(
      "ws-default",
      "roadmap",
      { rowId: r1.row.id, cells: { summary: null } },
      { botId: "human", name: "H" },
    );
    expect(cleared.row.cells.summary).toBeUndefined();
    expect(() =>
      tableStore.upsertRow(
        "ws-default",
        "roadmap",
        { rowId: r1.row.id, cells: { priority: null } },
        { botId: "human", name: "H" },
      ),
    ).toThrow(AppError);

    // Group by status & custom single_select column
    const byStatus = tableStore.queryRows("ws-default", "roadmap", { groupBy: "status" });
    expect(byStatus.groups?.map((g) => `${g.key}:${g.count}`)).toEqual(["todo:0", "active:1", "review:0", "done:1"]);

    const byPriority = tableStore.queryRows("ws-default", "roadmap", { groupBy: "priority" });
    expect(byPriority.groups?.map((g) => `${g.key}:${g.count}`)).toEqual(["p0:1", "p1:1"]);

    // Filter by multi_select & keyword q
    const filtered = tableStore.queryRows("ws-default", "roadmap", {
      filterKey: "tags",
      filterValue: "cli",
      q: "HUB-1",
    });
    expect(filtered.rows.map((r) => r.code)).toEqual(["HUB-1"]);

    // Schema evolution: schemaVersion++, preserve nextSeq & compliant cells on historical rows
    const schemaV2 = tableStore.defineTableSchema(
      "ws-default",
      {
        id: "roadmap",
        name: "需求排期表 v2",
        columns: [
          {
            key: "priority",
            label: "优先级",
            type: "single_select",
            required: true,
            options: [
              { id: "p0", label: "P0 紧急", tone: "red" },
              { id: "p1", label: "P1 高", tone: "orange" },
            ],
          },
          // `points` kept; `tags` removed
          { key: "points", label: "工时点数", type: "number" },
        ],
      },
      { botId: "bot-l1", name: "项目架构师" },
    );
    expect(schemaV2.schemaVersion).toBe(2);
    expect(schemaV2.nextSeq).toBe(3);

    const r1AfterEvo = tableStore.getRow("ws-default", "roadmap", r1.row.id).row;
    expect(r1AfterEvo.cells).toEqual({ priority: "p0", points: 5 });

    // Next created row continues sequence at HUB-3
    const r3 = tableStore.upsertRow(
      "ws-default",
      "roadmap",
      { title: "第三条", cells: { priority: "p1" } },
      { botId: "human", name: "H" },
    );
    expect(r3.row.code).toBe("HUB-3");
  });
});

describe("BotRuntimeManager, MCP hub-tables, Action Queue & swarm-tasks integration, REST routes & isolation", () => {
  it("aggregates swarm-tasks into linkedTasksSummary, triggers Action Queue on notifyReview, enforces L1/L2/L3 & 423 lock, emits SSE table_updated, and cascades deleteWorkspace", async () => {
    const hubDir = makeTempDir("hub-tables-mgr-");
    const store = new BotStore(hubDir);
    let locked = false;

    const sseEvents: HubGlobalEvent[] = [];
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => locked,
      log: () => {},
      logError: () => {},
    });
    const unsub = manager.subscribeGlobalEvents((ev) => sseEvents.push(ev));

    try {
      const wsA = manager.createWorkspace({ name: "项目 A" });
      const wsB = manager.createWorkspace({ name: "项目 B" });
      const leaderA = store.createBot({ workspaceId: wsA.id, name: "A-L1", tier: "leader", framework: "custom" });
      const leadA = store.createBot({
        workspaceId: wsA.id,
        name: "A-L2",
        tier: "lead",
        reportsTo: leaderA.id,
        framework: "custom",
      });
      const workerA = store.createBot({
        workspaceId: wsA.id,
        name: "A-L3",
        tier: "worker",
        reportsTo: leadA.id,
        framework: "custom",
      });
      const leaderB = store.createBot({ workspaceId: wsB.id, name: "B-L1", tier: "leader", framework: "custom" });

      const leaderACtx = {
        botId: leaderA.id,
        manager,
        restartHandler: () => ({ accepted: false, message: "noop" }),
        isHubLocked: () => locked,
      };
      const leadACtx = {
        botId: leadA.id,
        manager,
        restartHandler: () => ({ accepted: false, message: "noop" }),
        isHubLocked: () => locked,
      };
      const workerACtx = {
        botId: workerA.id,
        manager,
        restartHandler: () => ({ accepted: false, message: "noop" }),
        isHubLocked: () => locked,
      };
      const leaderBCtx = {
        botId: leaderB.id,
        manager,
        restartHandler: () => ({ accepted: false, message: "noop" }),
        isHubLocked: () => locked,
      };

      // Tool visibility: L1 sees 6 hub-tables tools (no delete), L2/L3 see 5 tools (no define_table_schema / delete)
      const l1ToolNames = listToolsForBot(leaderACtx).map((t) => t.name);
      expect(l1ToolNames).toContain("define_table_schema");
      expect(l1ToolNames).toContain("upsert_row");
      expect(l1ToolNames).toContain("comment_row");
      expect(l1ToolNames).not.toContain("delete_table");
      expect(l1ToolNames).not.toContain("delete_row");

      const l2ToolNames = listToolsForBot(leadACtx).map((t) => t.name);
      expect(l2ToolNames).not.toContain("define_table_schema");
      expect(l2ToolNames).toContain("upsert_row");
      expect(l2ToolNames).toContain("comment_row");

      const l3ToolNames = listToolsForBot(workerACtx).map((t) => t.name);
      expect(l3ToolNames).not.toContain("define_table_schema");
      expect(l3ToolNames).toContain("upsert_row");
      expect(l3ToolNames).toContain("comment_row");

      // L2/L3 direct call to define_table_schema -> 403 FORBIDDEN
      const leadWrite = await callToolForBot(leadACtx, "define_table_schema", {
        tableId: "hack",
        name: "越权表",
      });
      expect(leadWrite?.isError).toBe(true);
      expect(leadWrite?.content[0]?.text).toContain("403 FORBIDDEN");

      // Human-created public table (unbound) -> L3 worker comment returns 403 FORBIDDEN
      manager.defineProjectTableSchema(wsA.id, { id: "public-board", name: "公共看板" }, "human");
      const pubRow = manager.upsertProjectTableRow(wsA.id, "public-board", { title: "公共事项" }, "human");
      const workerComment = await callToolForBot(workerACtx, "comment_row", {
        tableId: "public-board",
        rowId: pubRow.row.id,
        text: "越权评论",
      });
      expect(workerComment?.isError).toBe(true);
      expect(workerComment?.content[0]?.text).toContain("403 FORBIDDEN");

      // L1 defines table & inserts row via MCP
      const defRes = await callToolForBot(leaderACtx, "define_table_schema", {
        tableId: "milestones",
        name: "核心里程碑",
        codePrefix: "MS",
        columns: [
          {
            key: "priority",
            label: "优先级",
            type: "single_select",
            options: [
              { id: "p0", label: "P0", tone: "red" },
              { id: "p1", label: "P1", tone: "blue" },
            ],
          },
        ],
      });
      expect(defRes?.isError).toBeUndefined();

      const upsertRes = await callToolForBot(leaderACtx, "upsert_row", {
        tableId: "milestones",
        title: "上线项目多维表格",
        description: "包含后端存储、MCP、REST 与 CLI",
        statusId: "active",
        cells: { priority: "p0" },
        ownerBotId: workerA.id,
      });
      expect(upsertRes?.isError).toBeUndefined();
      const createdRow = JSON.parse(upsertRes!.content[0]!.text ?? "{}").row;
      expect(createdRow.code).toBe("MS-1");
      expect(createdRow.ownerName).toBe("A-L3");

      // L1 creates 2 swarm tasks linked to MS-1 via create_team_task(tableRef)
      const t1Res = await callToolForBot(leaderACtx, "create_team_task", {
        title: "实现表格存储",
        assignee: workerA.id,
        notifyAssignee: false,
        tableRef: { tableId: "milestones", rowId: createdRow.id, code: createdRow.code },
      });
      expect(t1Res?.isError).toBeUndefined();
      const t1Id = JSON.parse(t1Res!.content[0]!.text ?? "{}").task.id;

      const t2Res = await callToolForBot(leaderACtx, "create_team_task", {
        title: "编写单测与文档",
        assignee: workerA.id,
        notifyAssignee: false,
        tableRef: { tableId: "milestones", rowId: createdRow.id, code: createdRow.code },
      });
      expect(t2Res?.isError).toBeUndefined();
      const t2Id = JSON.parse(t2Res!.content[0]!.text ?? "{}").task.id;

      store.updateSwarmTask(t1Id, { status: "completed" }, wsA.id);
      store.updateSwarmTask(t2Id, { status: "in_progress" }, wsA.id);

      // Worker reads row via get_row -> sees live linkedTasksSummary + linkedTasks!
      const getRowRes = await callToolForBot(workerACtx, "get_row", {
        tableId: "milestones",
        rowId: createdRow.id,
      });
      expect(getRowRes?.isError).toBeUndefined();
      const rowDetail = JSON.parse(getRowRes!.content[0]!.text ?? "{}");
      expect(rowDetail.row.linkedTasksSummary).toEqual({
        total: 2,
        pending: 0,
        inProgress: 1,
        review: 0,
        completed: 1,
        blocked: 0,
      });
      expect(rowDetail.linkedTasks).toHaveLength(2);

      // Cross-workspace isolation: leaderB sees 0 tables in wsB and cannot read wsA's table
      const listBRes = await callToolForBot(leaderBCtx, "list_tables", {});
      expect(JSON.parse(listBRes!.content[0]!.text ?? "{}").tables).toEqual([]);
      const crossReadB = await callToolForBot(leaderBCtx, "query_rows", { tableId: "milestones" });
      expect(crossReadB?.isError).toBe(true);
      expect(crossReadB?.content[0]?.text).toContain("TABLE_NOT_FOUND");

      // Move row to review with notifyReview=true -> pushes review card to Action Queue with tableRef!
      const reviewUpsert = await callToolForBot(leaderACtx, "upsert_row", {
        tableId: "milestones",
        rowId: createdRow.id,
        statusId: "review",
        notifyReview: true,
      });
      expect(reviewUpsert?.isError).toBeUndefined();
      const reviewPayload = JSON.parse(reviewUpsert!.content[0]!.text ?? "{}");
      expect(reviewPayload.actionItem).toBeDefined();
      expect(reviewPayload.actionItem.category).toBe("review");
      expect(reviewPayload.actionItem.tableRef).toEqual({
        tableId: "milestones",
        rowId: createdRow.id,
        code: "MS-1",
      });
      expect(reviewPayload.actionItem.quickReplies).toEqual(["通过验收", "退回修改"]);

      const actionsA = manager.actions.listActions({ workspaceId: wsA.id });
      expect(actionsA.items.some((a) => a.tableRef?.code === "MS-1")).toBe(true);

      // Comment on row via MCP
      const cmtRes = await callToolForBot(leaderACtx, "comment_row", {
        tableId: "milestones",
        rowId: createdRow.id,
        text: "请老板确认最终验收口径。",
      });
      expect(cmtRes?.isError).toBeUndefined();
      expect(JSON.parse(cmtRes!.content[0]!.text ?? "{}").row.comments).toHaveLength(1);

      // Global emergency lock blocks all write calls with 423 HUB_LOCKED
      locked = true;
      const lockedUpsert = await callToolForBot(leaderACtx, "upsert_row", {
        tableId: "milestones",
        title: "锁态写入",
      });
      expect(lockedUpsert?.isError).toBe(true);
      expect(lockedUpsert?.content[0]?.text).toContain("423 HUB_LOCKED");
      locked = false;

      // SSE emitted table_updated events
      expect(sseEvents.some((e) => e.type === "table_updated" && e.reason === "schema_updated")).toBe(true);
      expect(sseEvents.some((e) => e.type === "table_updated" && e.reason === "row_created")).toBe(true);
      expect(sseEvents.some((e) => e.type === "table_updated" && e.reason === "row_commented")).toBe(true);

      // Cascade deleteWorkspace cleans wsA tables.json while preserving wsB tables.json
      manager.defineProjectTableSchema(wsB.id, { id: "b-plan", name: "B表" }, "human");
      const wsATablesFile = manager.tables.tablesFilePath(wsA.id);
      const wsBTablesFile = manager.tables.tablesFilePath(wsB.id);
      expect(fs.existsSync(wsATablesFile)).toBe(true);
      expect(fs.existsSync(wsBTablesFile)).toBe(true);

      store.deleteBot(leaderA.id);
      store.deleteBot(leadA.id);
      store.deleteBot(workerA.id);
      expect(manager.deleteWorkspace(wsA.id)).toBe(true);
      expect(fs.existsSync(wsATablesFile)).toBe(false);
      expect(fs.existsSync(wsBTablesFile)).toBe(true);
    } finally {
      unsub();
      await manager.stopAll();
    }
  });

  it("handles all 9 REST routes with Zod v4 + ApiEnvelope + X-Request-Id without swallowing other /workspaces routes", async () => {
    const hubDir = makeTempDir("hub-tables-rest-");
    const store = new BotStore(hubDir);
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => false,
      log: () => {},
      logError: () => {},
    });

    try {
      const ws = manager.createWorkspace({ name: "REST 测试项目" });

      // Must NOT swallow non-table workspace routes
      expect(
        await handleProjectTableRoutes(
          new Request(`http://127.0.0.1/api/workspaces/${ws.id}/announcements`),
          `/workspaces/${ws.id}/announcements`,
          manager,
          "req_pass_1",
        ),
      ).toBeNull();
      const wsAnnRes = await handleWorkspaceRoutes(
        new Request(`http://127.0.0.1/api/workspaces/${ws.id}/announcements`),
        `/workspaces/${ws.id}/announcements`,
        manager,
        "req_pass_1",
      );
      expect(wsAnnRes?.status).toBe(200);

      // 1. PUT /workspaces/:wsId/tables/:tableId
      const putRes = await handleProjectTableRoutes(
        new Request(`http://127.0.0.1/api/workspaces/${ws.id}/tables/sprint`, {
          method: "PUT",
          headers: { "Content-Type": "application/json", "X-Request-Id": "req_t_put" },
          body: JSON.stringify({
            name: "迭代冲刺表",
            codePrefix: "SP",
            columns: [
              {
                key: "track",
                label: "赛道",
                type: "single_select",
                options: [
                  { id: "server", label: "服务端", tone: "blue" },
                  { id: "cli", label: "CLI", tone: "neutral" },
                ],
              },
            ],
          }),
        }),
        `/workspaces/${ws.id}/tables/sprint`,
        manager,
        "req_t_put",
      );
      expect(putRes?.status).toBe(200);
      expect(putRes?.headers.get("X-Request-Id")).toBe("req_t_put");

      // 2. GET /workspaces/:wsId/tables
      const listRes = await handleProjectTableRoutes(
        new Request(`http://127.0.0.1/api/workspaces/${ws.id}/tables`),
        `/workspaces/${ws.id}/tables`,
        manager,
        "req_t_list",
      );
      expect(listRes?.status).toBe(200);
      const listJson = (await listRes!.json()) as { ok: boolean; data: { tables: Array<{ table: { id: string } }> } };
      expect(listJson.data.tables.map((t) => t.table.id)).toEqual(["sprint"]);

      // 3. POST /workspaces/:wsId/tables/:tableId/rows (201)
      const createRowRes = await handleProjectTableRoutes(
        new Request(`http://127.0.0.1/api/workspaces/${ws.id}/tables/sprint/rows`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: "REST 路由开发", cells: { track: "server" } }),
        }),
        `/workspaces/${ws.id}/tables/sprint/rows`,
        manager,
        "req_r_post",
      );
      expect(createRowRes?.status).toBe(201);
      const createdRowId = ((await createRowRes!.json()) as { data: { row: { id: string; code: string } } }).data.row
        .id;

      // 4. GET /workspaces/:wsId/tables/:tableId/rows?groupBy=track
      const queryRes = await handleProjectTableRoutes(
        new Request(`http://127.0.0.1/api/workspaces/${ws.id}/tables/sprint/rows?groupBy=track`),
        `/workspaces/${ws.id}/tables/sprint/rows`,
        manager,
        "req_r_get",
      );
      expect(queryRes?.status).toBe(200);
      const queryJson = (await queryRes!.json()) as {
        ok: boolean;
        data: { rows: Array<{ code: string }>; groups: Array<{ key: string; count: number }> };
      };
      expect(queryJson.data.rows.map((r) => r.code)).toEqual(["SP-1"]);
      expect(queryJson.data.groups.map((g) => `${g.key}:${g.count}`)).toEqual(["server:1", "cli:0"]);

      // 5. PATCH /workspaces/:wsId/tables/:tableId/rows/:rowId (with notifyReview=true)
      const patchRes = await handleProjectTableRoutes(
        new Request(`http://127.0.0.1/api/workspaces/${ws.id}/tables/sprint/rows/${createdRowId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ statusId: "review", notifyReview: true }),
        }),
        `/workspaces/${ws.id}/tables/sprint/rows/${createdRowId}`,
        manager,
        "req_r_patch",
      );
      expect(patchRes?.status).toBe(200);
      const patchJson = (await patchRes!.json()) as {
        data: { row: { statusSemantic: string }; actionItem?: { category: string } };
      };
      expect(patchJson.data.row.statusSemantic).toBe("review");
      expect(patchJson.data.actionItem?.category).toBe("review");

      // 6. POST /workspaces/:wsId/tables/:tableId/rows/:rowId/comments (201)
      const cmtRes = await handleProjectTableRoutes(
        new Request(`http://127.0.0.1/api/workspaces/${ws.id}/tables/sprint/rows/${createdRowId}/comments`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: "REST 验收评论" }),
        }),
        `/workspaces/${ws.id}/tables/sprint/rows/${createdRowId}/comments`,
        manager,
        "req_r_cmt",
      );
      expect(cmtRes?.status).toBe(201);

      // 7. GET /workspaces/:wsId/tables/:tableId/rows/:rowId
      const detailRes = await handleProjectTableRoutes(
        new Request(`http://127.0.0.1/api/workspaces/${ws.id}/tables/sprint/rows/${createdRowId}`),
        `/workspaces/${ws.id}/tables/sprint/rows/${createdRowId}`,
        manager,
        "req_r_detail",
      );
      expect(detailRes?.status).toBe(200);
      const detailJson = (await detailRes!.json()) as {
        data: { row: { comments: Array<{ text: string }> }; linkedTasks: unknown[] };
      };
      expect(detailJson.data.row.comments[0]?.text).toBe("REST 验收评论");

      // 8. DELETE row -> 200, then GET missing row -> 404 TABLE_ROW_NOT_FOUND
      const delRowRes = await handleProjectTableRoutes(
        new Request(`http://127.0.0.1/api/workspaces/${ws.id}/tables/sprint/rows/${createdRowId}`, {
          method: "DELETE",
        }),
        `/workspaces/${ws.id}/tables/sprint/rows/${createdRowId}`,
        manager,
        "req_r_del",
      );
      expect(delRowRes?.status).toBe(200);

      const missingRowRes = await handleProjectTableRoutes(
        new Request(`http://127.0.0.1/api/workspaces/${ws.id}/tables/sprint/rows/${createdRowId}`),
        `/workspaces/${ws.id}/tables/sprint/rows/${createdRowId}`,
        manager,
        "req_r_404",
      );
      expect(missingRowRes?.status).toBe(404);
      expect(((await missingRowRes!.json()) as { error: { code: string } }).error.code).toBe("TABLE_ROW_NOT_FOUND");

      // 9. DELETE table -> 200, then GET missing table -> 404 TABLE_NOT_FOUND
      const delTblRes = await handleProjectTableRoutes(
        new Request(`http://127.0.0.1/api/workspaces/${ws.id}/tables/sprint`, { method: "DELETE" }),
        `/workspaces/${ws.id}/tables/sprint`,
        manager,
        "req_t_del",
      );
      expect(delTblRes?.status).toBe(200);

      const missingTblRes = await handleProjectTableRoutes(
        new Request(`http://127.0.0.1/api/workspaces/${ws.id}/tables/sprint/rows`),
        `/workspaces/${ws.id}/tables/sprint/rows`,
        manager,
        "req_t_404",
      );
      expect(missingTblRes?.status).toBe(404);
      expect(((await missingTblRes!.json()) as { error: { code: string } }).error.code).toBe("TABLE_NOT_FOUND");
    } finally {
      await manager.stopAll();
    }
  });

  it("closes bidirectional review/reject loop between Project Tables and Action Queue without Bot echo loops", async () => {
    const hubDir = makeTempDir("hub-tables-review-loop-");
    const store = new BotStore(hubDir);
    const ws = store.createWorkspace({ name: "ReviewLoopWS" });
    const leader = store.createBot({
      name: "架构师L1",
      workspaceId: ws.id,
      tier: "leader",
      framework: "antigravity",
      frameworkConfig: {},
    });
    const worker = store.createBot({
      name: "后端L3",
      workspaceId: ws.id,
      tier: "worker",
      reportsTo: leader.id,
      framework: "antigravity",
      frameworkConfig: {},
    });

    const dispatchedPrompts: Array<{ botId: string; channel: string; text: string }> = [];
    const globalEvents: HubGlobalEvent[] = [];
    const manager = new BotRuntimeManager({
      store,
      log: () => {},
      logError: () => {},
    });
    manager.subscribeGlobalEvents((ev) => globalEvents.push(ev));

    // Stub dispatchPrompt so mailbox/action-reply wakes are captured cleanly without spawning CLI
    (manager as unknown as { dispatchPrompt: (...args: unknown[]) => Promise<{ finalText: string }> }).dispatchPrompt =
      async (botId: unknown, text: unknown, channel: unknown) => {
        dispatchedPrompts.push({
          botId: String(botId),
          channel: String(channel),
          text: String(text),
        });
        return { finalText: "ack" };
      };

    try {
      manager.defineProjectTableSchema(
        ws.id,
        { id: "roadmap", name: "路线图", codePrefix: "HUB" },
        leader.id,
      );

      // Row 1: enters review with notifyReview=true -> creates Action Queue review card
      const created1 = manager.upsertProjectTableRow(
        ws.id,
        "roadmap",
        {
          title: "实现验收通过自动归档",
          statusId: "review",
          ownerBotId: leader.id,
          notifyReview: true,
        },
        leader.id,
      );
      expect(created1.actionItem?.category).toBe("review");
      expect(created1.actionItem?.tableRef?.code).toBe("HUB-1");

      // Also push an unrelated decision card referencing HUB-1 to verify it is NOT auto-archived
      const decisionCard = manager.actions.pushAction({
        workspaceId: ws.id,
        category: "decision",
        fromBotId: leader.id,
        fromBotName: leader.name,
        fromTier: "leader",
        subject: "严重告警：需人工拍板",
        body: "独立决策告警",
        tableRef: { tableId: "roadmap", rowId: created1.row.id, code: "HUB-1" },
      });

      // 1) L0 accepts HUB-1 in Project Tables (review -> done via HTTP PATCH)
      const acceptRes = await handleProjectTableRoutes(
        new Request(`http://127.0.0.1/api/workspaces/${ws.id}/tables/roadmap/rows/${created1.row.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ statusId: "done" }),
        }),
        `/workspaces/${ws.id}/tables/roadmap/rows/${created1.row.id}`,
        manager,
        "req_accept_1",
      );
      expect(acceptRes?.status).toBe(200);
      const acceptJson = (await acceptRes!.json()) as {
        data: { row: { statusSemantic: string }; archivedActionIds?: string[]; reviewWake?: unknown };
      };
      expect(acceptJson.data.row.statusSemantic).toBe("done");
      expect(acceptJson.data.archivedActionIds).toEqual([created1.actionItem!.id]);
      expect(acceptJson.data.reviewWake).toBeUndefined(); // accepting does not wake L1 noisily

      const archivedReview = manager.actions.getAction(created1.actionItem!.id, ws.id, true);
      expect(archivedReview.status).toBe("archived");
      expect(archivedReview.replies.at(-1)?.text).toContain("通过验收");
      // Decision card remains active
      expect(manager.actions.getAction(decisionCard.id, ws.id, true).status).toBe("unread");

      // 2) Row 2: enters review -> L0 rejects via single atomic PATCH with reviewComment
      const created2 = manager.upsertProjectTableRow(
        ws.id,
        "roadmap",
        {
          title: "实现退回修改自动唤醒",
          statusId: "review",
          notifyReview: true, // no ownerBotId -> should fall back to workspace L1 leader
        },
        leader.id,
      );
      expect(created2.actionItem).toBeDefined();

      const rejectRes = await handleProjectTableRoutes(
        new Request(`http://127.0.0.1/api/workspaces/${ws.id}/tables/roadmap/rows/${created2.row.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            statusId: "active",
            reviewComment: "【退回修改】请补充 423 锁定单测",
          }),
        }),
        `/workspaces/${ws.id}/tables/roadmap/rows/${created2.row.id}`,
        manager,
        "req_reject_2",
      );
      expect(rejectRes?.status).toBe(200);
      const rejectJson = (await rejectRes!.json()) as {
        data: {
          row: { statusSemantic: string; comments: Array<{ text: string }> };
          archivedActionIds?: string[];
          reviewWake?: { dispatched: boolean; targetBotId?: string; targetBotName?: string };
        };
      };
      expect(rejectJson.data.row.statusSemantic).toBe("active");
      expect(rejectJson.data.row.comments).toHaveLength(1);
      expect(rejectJson.data.row.comments[0]?.text).toContain("请补充 423 锁定单测");
      expect(rejectJson.data.archivedActionIds).toEqual([created2.actionItem!.id]);
      expect(rejectJson.data.reviewWake?.dispatched).toBe(true);
      expect(rejectJson.data.reviewWake?.targetBotId).toBe(leader.id);
      expect(rejectJson.data.reviewWake?.targetBotName).toBe(leader.name);

      // Wait for async mailbox wakeup microtask
      await new Promise((r) => setTimeout(r, 25));
      const leaderInbox = store.listMailboxMessages(leader.id, { status: "all", limit: 10 });
      expect(leaderInbox.some((m) => m.subject.includes("[退回修改 HUB-2]") && m.body.includes("请补充 423 锁定单测"))).toBe(
        true,
      );
      expect(dispatchedPrompts.some((p) => p.botId === leader.id && p.channel === "mailbox")).toBe(true);

      // 3) Bot MCP updates (callerBotId = leader.id) or normal todo->active NEVER trigger human reject wakes
      const beforeMailCount = store.listMailboxMessages(leader.id, { status: "all", limit: 50 }).length;
      const row3 = manager.upsertProjectTableRow(
        ws.id,
        "roadmap",
        { title: "普通排期行", statusId: "todo", ownerBotId: worker.id },
        leader.id,
      );
      const todoToActive = manager.upsertProjectTableRow(
        ws.id,
        "roadmap",
        { rowId: row3.row.id, statusId: "active" },
        "human",
      );
      expect(todoToActive.reviewWake).toBeUndefined();

      // Leader moving row3 review -> active via MCP must not wake itself
      manager.upsertProjectTableRow(ws.id, "roadmap", { rowId: row3.row.id, statusId: "review" }, leader.id);
      const botMovedBack = manager.upsertProjectTableRow(
        ws.id,
        "roadmap",
        { rowId: row3.row.id, statusId: "active" },
        leader.id,
      );
      expect(botMovedBack.reviewWake).toBeUndefined();
      expect(store.listMailboxMessages(leader.id, { status: "all", limit: 50 }).length).toBe(beforeMailCount);

      // 4) Reverse loop: Action Queue exact reply "通过验收" syncs review row -> done
      const row4 = manager.upsertProjectTableRow(
        ws.id,
        "roadmap",
        { title: "邮箱侧通过验收同步", statusId: "review", ownerBotId: leader.id, notifyReview: true },
        leader.id,
      );
      const replyAccept = manager.actions.replyToAction(
        row4.actionItem!.id,
        { text: "通过验收", archive: true, channel: "desktop" },
        { workspaceId: ws.id, strictWorkspace: true },
      );
      expect(replyAccept.wakeDispatched).toBe(true);
      await new Promise((r) => setTimeout(r, 25));

      const row4After = manager.getProjectTableRowDetail(ws.id, "roadmap", row4.row.id);
      expect(row4After.row.statusSemantic).toBe("done");
      expect(row4After.row.comments.at(-1)?.text).toContain("【待我处理 · 通过验收】");
      const wakeForRow4 = dispatchedPrompts.find(
        (p) => p.channel === "action-reply" && p.text.includes(`row_code="HUB-4"`),
      );
      expect(wakeForRow4?.text).toContain(`table_id="roadmap"`);
      expect(wakeForRow4?.text).toContain(`row_id="${row4.row.id}"`);

      // 5) Reverse loop: Action Queue exact "退回修改：..." syncs review row -> active; free-form text does NOT mutate status
      const row5 = manager.upsertProjectTableRow(
        ws.id,
        "roadmap",
        { title: "邮箱侧自由文本与退回同步", statusId: "review", ownerBotId: leader.id, notifyReview: true },
        leader.id,
      );
      // Free-form text -> keeps row in review
      manager.actions.replyToAction(
        row5.actionItem!.id,
        { text: "我晚上再仔细看一下", archive: false, channel: "desktop" },
        { workspaceId: ws.id, strictWorkspace: true },
      );
      expect(manager.getProjectTableRowDetail(ws.id, "roadmap", row5.row.id).row.statusSemantic).toBe("review");

      // Exact prefix "退回修改：" -> flips row to active + logs comment
      manager.actions.replyToAction(
        row5.actionItem!.id,
        { text: "退回修改：按钮间距再拉开一点", archive: true, channel: "desktop" },
        { workspaceId: ws.id, strictWorkspace: true },
      );
      const row5After = manager.getProjectTableRowDetail(ws.id, "roadmap", row5.row.id);
      expect(row5After.row.statusSemantic).toBe("active");
      expect(row5After.row.comments.at(-1)?.text).toContain("按钮间距再拉开一点");
      expect(globalEvents.some((e) => e.type === "action_updated" && e.reason === "updated")).toBe(true);
    } finally {
      await manager.stopAll();
    }
  });

  it("HUB-43 — dual-department L1 ownership binding, multi-hop reporting tree ACL, notifyReview suppression, cycle/orphan safety, and legacy table backfill", async () => {
    const hubDir = makeTempDir("hub-tables-acl-");
    const store = new BotStore(hubDir);
    const ws = store.createWorkspace({ name: "多部门研发项目" });

    // Dept A: leaderDev -> leadBackend -> workerApi (3-level chain)
    const leaderDev = store.createBot({
      workspaceId: ws.id,
      name: "研发架构师",
      tier: "leader",
      framework: "codex",
    });
    const leadBackend = store.createBot({
      workspaceId: ws.id,
      name: "后端主管",
      tier: "lead",
      reportsTo: leaderDev.id,
      framework: "codex",
    });
    const workerApi = store.createBot({
      workspaceId: ws.id,
      name: "接口工程师",
      tier: "worker",
      reportsTo: leadBackend.id,
      framework: "codex",
    });

    // Dept B: leaderQa -> workerQa
    const leaderQa = store.createBot({
      workspaceId: ws.id,
      name: "测试总监",
      tier: "leader",
      framework: "codex",
    });
    const workerQa = store.createBot({
      workspaceId: ws.id,
      name: "自动化测试员",
      tier: "worker",
      reportsTo: leaderQa.id,
      framework: "codex",
    });

    // Orphan worker (no reportsTo) & cyclic reporting chain (cycleA <-> cycleB)
    const orphanWorker = store.createBot({
      workspaceId: ws.id,
      name: "孤立员工",
      tier: "worker",
      framework: "codex",
    });
    const cycleA = store.createBot({
      workspaceId: ws.id,
      name: "环形A",
      tier: "lead",
      framework: "codex",
    });
    const cycleB = store.createBot({
      workspaceId: ws.id,
      name: "环形B",
      tier: "worker",
      reportsTo: cycleA.id,
      framework: "codex",
    });
    // Inject cyclic reportsTo directly into bots.json on disk to test defensive cycle guard in resolveDepartmentLeaderId
    const botsJsonPath = path.join(store.botsRoot, "bots.json");
    const botsOnDisk = JSON.parse(fs.readFileSync(botsJsonPath, "utf-8")) as
      | Array<{ id: string; reportsTo?: string }>
      | { bots?: Array<{ id: string; reportsTo?: string }> };
    const botList = Array.isArray(botsOnDisk) ? botsOnDisk : (botsOnDisk.bots ?? []);
    const recA = botList.find((b) => b.id === cycleA.id);
    if (recA) recA.reportsTo = cycleB.id;
    fs.writeFileSync(botsJsonPath, JSON.stringify(botsOnDisk, null, 2), "utf-8");

    const manager = new BotRuntimeManager({ store });
    const mkCtx = (botId: string) => ({
      botId,
      manager,
      restartHandler: () => ({ accepted: false, message: "noop" }),
      isHubLocked: () => false,
    });

    try {
      // 1. Reporting tree resolution: multi-hop, orphan, and cycle safety
      expect(manager.resolveDepartmentLeaderId(ws.id, leaderDev.id)).toBe(leaderDev.id);
      expect(manager.resolveDepartmentLeaderId(ws.id, leadBackend.id)).toBe(leaderDev.id);
      expect(manager.resolveDepartmentLeaderId(ws.id, workerApi.id)).toBe(leaderDev.id);
      expect(manager.resolveDepartmentLeaderId(ws.id, workerQa.id)).toBe(leaderQa.id);
      expect(manager.resolveDepartmentLeaderId(ws.id, orphanWorker.id)).toBeUndefined();
      expect(manager.resolveDepartmentLeaderId(ws.id, cycleA.id)).toBeUndefined();
      expect(manager.resolveDepartmentLeaderId(ws.id, cycleB.id)).toBeUndefined();

      // 2. L1 creates table -> auto-binds ownerLeaderBotId & ownerLeaderName; cannot spoof another L1
      const devTable = manager.defineProjectTableSchema(
        ws.id,
        { id: "dev-roadmap", name: "研发路线图", codePrefix: "DEV" },
        leaderDev.id,
      );
      expect(devTable.ownerLeaderBotId).toBe(leaderDev.id);
      expect(devTable.ownerLeaderName).toBe("研发架构师");

      expect(() =>
        manager.defineProjectTableSchema(
          ws.id,
          { id: "spoof-tbl", name: "伪造归属表", ownerLeaderBotId: leaderQa.id },
          leaderDev.id,
        ),
      ).toThrow(/403|不可将归属指定为其他 L1/);

      const qaTable = manager.defineProjectTableSchema(
        ws.id,
        { id: "qa-bugs", name: "缺陷追踪表", codePrefix: "BUG" },
        leaderQa.id,
      );
      expect(qaTable.ownerLeaderBotId).toBe(leaderQa.id);
      expect(qaTable.ownerLeaderName).toBe("测试总监");

      // 3. Legacy table backward-compatible backfill (no ownerLeaderBotId on disk, createdByBotId = leaderDev.id)
      const legacyRaw = manager.tables.defineTableSchema(
        ws.id,
        { id: "legacy-roadmap", name: "历史遗留表", codePrefix: "LEG" },
        { botId: leaderDev.id, name: "旧称呼" },
      );
      expect(legacyRaw.ownerLeaderBotId).toBeUndefined();
      // Coordinator enriches live ownerLeaderBotId & latest ownerLeaderName
      const enrichedLegacy = manager.getProjectTableSchema(ws.id, "legacy-roadmap");
      expect(enrichedLegacy.ownerLeaderBotId).toBe(leaderDev.id);
      expect(enrichedLegacy.ownerLeaderName).toBe("研发架构师");
      expect(
        manager.listProjectTables(ws.id).find((s) => s.table.id === "legacy-roadmap")?.table,
      ).toMatchObject({
        ownerLeaderBotId: leaderDev.id,
        ownerLeaderName: "研发架构师",
      });

      // 4. Same-dept L2/L3 (including 3-level L3->L2->L1) can upsert_row & comment_row on dev-roadmap AND legacy-roadmap
      const l2Upsert = await callToolForBot(mkCtx(leadBackend.id), "upsert_row", {
        tableId: "dev-roadmap",
        title: "L2 主管写入需求",
        statusId: "active",
      });
      expect(l2Upsert?.isError).toBeUndefined();
      const l2Row = JSON.parse(l2Upsert!.content[0]!.text ?? "{}").row;
      expect(l2Row.code).toBe("DEV-1");

      // L3 worker upserts row in review state with notifyReview=true -> succeeds, but L0 Action Queue is silently suppressed!
      const actionsBefore = manager.actions.listActions({ workspaceId: ws.id }).items.length;
      const l3Upsert = await callToolForBot(mkCtx(workerApi.id), "upsert_row", {
        tableId: "dev-roadmap",
        title: "L3 员工写入待验收行",
        statusId: "review",
        notifyReview: true,
      });
      expect(l3Upsert?.isError).toBeUndefined();
      const l3Payload = JSON.parse(l3Upsert!.content[0]!.text ?? "{}") as {
        row: { id: string; code: string };
        actionItem?: unknown;
      };
      expect(l3Payload.row.code).toBe("DEV-2");
      expect(l3Payload.actionItem).toBeUndefined();
      expect(manager.actions.listActions({ workspaceId: ws.id }).items.length).toBe(actionsBefore);

      // L3 worker can comment on same-dept row and write legacy-roadmap
      const l3Comment = await callToolForBot(mkCtx(workerApi.id), "comment_row", {
        tableId: "dev-roadmap",
        rowId: l2Row.id,
        text: "接口联调已完成",
      });
      expect(l3Comment?.isError).toBeUndefined();
      const l3LegacyWrite = await callToolForBot(mkCtx(workerApi.id), "upsert_row", {
        tableId: "legacy-roadmap",
        title: "兼容历史表写入",
      });
      expect(l3LegacyWrite?.isError).toBeUndefined();

      // Same-dept L2/L3 calling define_table_schema -> 403 FORBIDDEN
      const l2Def = await callToolForBot(mkCtx(leadBackend.id), "define_table_schema", {
        tableId: "dev-roadmap",
        name: "试图改表结构",
      });
      expect(l2Def?.isError).toBe(true);
      expect(l2Def?.content[0]?.text).toContain("403 FORBIDDEN");

      // 5. Cross-department ACL: Dept B (leaderQa & workerQa) can read dev-roadmap, but ALL writes/comments return 403
      const qaReadList = await callToolForBot(mkCtx(leaderQa.id), "list_tables", {});
      expect(qaReadList?.isError).toBeUndefined();
      const qaTables = JSON.parse(qaReadList!.content[0]!.text ?? "{}").tables as Array<{
        table: { id: string };
        access: {
          ownerLeaderBotId?: string;
          ownerLeaderName?: string;
          canEditSchema: boolean;
          canWriteRows: boolean;
        };
      }>;
      expect(qaTables.find((t) => t.table.id === "dev-roadmap")?.access).toEqual({
        ownerLeaderBotId: leaderDev.id,
        ownerLeaderName: "研发架构师",
        canEditSchema: false,
        canWriteRows: false,
      });
      expect(qaTables.find((t) => t.table.id === "qa-bugs")?.access).toEqual({
        ownerLeaderBotId: leaderQa.id,
        ownerLeaderName: "测试总监",
        canEditSchema: true,
        canWriteRows: true,
      });

      const workerApiList = await callToolForBot(mkCtx(workerApi.id), "list_tables", {});
      const workerApiTables = JSON.parse(workerApiList!.content[0]!.text ?? "{}").tables as Array<{
        table: { id: string };
        access: { canEditSchema: boolean; canWriteRows: boolean };
      }>;
      expect(workerApiTables.find((t) => t.table.id === "dev-roadmap")?.access).toMatchObject({
        canEditSchema: false,
        canWriteRows: true,
      });
      expect(workerApiTables.find((t) => t.table.id === "qa-bugs")?.access).toMatchObject({
        canEditSchema: false,
        canWriteRows: false,
      });

      const qaQueryDev = await callToolForBot(mkCtx(workerQa.id), "query_rows", {
        tableId: "dev-roadmap",
      });
      expect(qaQueryDev?.isError).toBeUndefined();
      const qaGetDev = await callToolForBot(mkCtx(workerQa.id), "get_row", {
        tableId: "dev-roadmap",
        rowId: l2Row.id,
      });
      expect(qaGetDev?.isError).toBeUndefined();

      // Cross-dept L1 writes -> 403 FORBIDDEN (mentioning department owner name)
      const qaEditDevSchema = await callToolForBot(mkCtx(leaderQa.id), "define_table_schema", {
        tableId: "dev-roadmap",
        name: "越权改研发表",
      });
      expect(qaEditDevSchema?.isError).toBe(true);
      expect(qaEditDevSchema?.content[0]?.text).toContain("403 FORBIDDEN");
      expect(qaEditDevSchema?.content[0]?.text).toContain("研发架构师");

      const qaUpsertDev = await callToolForBot(mkCtx(leaderQa.id), "upsert_row", {
        tableId: "dev-roadmap",
        title: "跨部门L1写行",
      });
      expect(qaUpsertDev?.isError).toBe(true);
      expect(qaUpsertDev?.content[0]?.text).toContain("403 FORBIDDEN");

      const qaCommentDev = await callToolForBot(mkCtx(leaderQa.id), "comment_row", {
        tableId: "dev-roadmap",
        rowId: l2Row.id,
        text: "跨部门L1评论",
      });
      expect(qaCommentDev?.isError).toBe(true);
      expect(qaCommentDev?.content[0]?.text).toContain("403 FORBIDDEN");

      // Cross-dept L3 writes -> 403 FORBIDDEN
      const workerQaUpsertDev = await callToolForBot(mkCtx(workerQa.id), "upsert_row", {
        tableId: "dev-roadmap",
        title: "跨部门L3写行",
      });
      expect(workerQaUpsertDev?.isError).toBe(true);
      expect(workerQaUpsertDev?.content[0]?.text).toContain("403 FORBIDDEN");

      const workerQaCommentDev = await callToolForBot(mkCtx(workerQa.id), "comment_row", {
        tableId: "dev-roadmap",
        rowId: l2Row.id,
        text: "跨部门L3评论",
      });
      expect(workerQaCommentDev?.isError).toBe(true);
      expect(workerQaCommentDev?.content[0]?.text).toContain("403 FORBIDDEN");

      // 6. Orphan & cyclic workers cannot write any department table (403 FORBIDDEN, no hang)
      const orphanWrite = await callToolForBot(mkCtx(orphanWorker.id), "upsert_row", {
        tableId: "dev-roadmap",
        title: "孤立员工写入",
      });
      expect(orphanWrite?.isError).toBe(true);
      expect(orphanWrite?.content[0]?.text).toContain("403 FORBIDDEN");

      const cycleWrite = await callToolForBot(mkCtx(cycleB.id), "upsert_row", {
        tableId: "dev-roadmap",
        title: "环形链员工写入",
      });
      expect(cycleWrite?.isError).toBe(true);
      expect(cycleWrite?.content[0]?.text).toContain("403 FORBIDDEN");
    } finally {
      await manager.stopAll();
    }
  });

  it("HUB-49 (L1~L5) — task table_updated broadcast, delete cascade cleanup, idempotent notifyReview, L0 review->todo archive + custom reply comment, and statusOption in-use guard", async () => {
    const hubDir = makeTempDir("hub49-linkage-");
    const store = new BotStore(hubDir);
    const ws = store.createWorkspace({ name: "HUB-49 关联联动项目" });
    const leader = store.createBot({
      workspaceId: ws.id,
      name: "项目架构师",
      tier: "leader",
      framework: "custom",
      frameworkConfig: {},
    });
    const worker = store.createBot({
      workspaceId: ws.id,
      name: "后端研发",
      tier: "worker",
      reportsTo: leader.id,
      framework: "custom",
      frameworkConfig: {},
    });

    const globalEvents: HubGlobalEvent[] = [];
    const manager = new BotRuntimeManager({
      store,
      log: () => {},
      logError: () => {},
    });
    manager.subscribeGlobalEvents((ev) => globalEvents.push(ev));
    (manager as unknown as { dispatchPrompt: (...args: unknown[]) => Promise<{ finalText: string }> }).dispatchPrompt =
      async () => ({ finalText: "ack" });

    try {
      manager.defineProjectTableSchema(
        ws.id,
        {
          id: "roadmap",
          name: "研发路线图",
          codePrefix: "HUB",
          statusOptions: [
            { id: "todo", label: "待排期", semantic: "todo" },
            { id: "active", label: "进行中", semantic: "active" },
            { id: "review", label: "待验收", semantic: "review" },
            { id: "done", label: "已完成", semantic: "done" },
            { id: "unused", label: "废弃草稿", semantic: "todo" },
          ],
        },
        leader.id,
      );

      // ── L1: tableRef-linked task create / update / DAG unlock / watchdog broadcast table_updated ──
      const rowA = manager.upsertProjectTableRow(
        ws.id,
        "roadmap",
        { title: "需求A", statusId: "active", ownerBotId: leader.id },
        leader.id,
      ).row;
      const rowB = manager.upsertProjectTableRow(
        ws.id,
        "roadmap",
        { title: "需求B", statusId: "todo", ownerBotId: leader.id },
        leader.id,
      ).row;

      globalEvents.length = 0;
      const task1 = manager.createTeamTask(leader.id, {
        title: "前置任务1",
        assignee: worker.id,
        tableRef: { tableId: "roadmap", rowId: rowA.id, code: rowA.code },
        notifyAssignee: false,
      }).task;
      expect(
        globalEvents.some(
          (e) =>
            e.type === "table_updated" &&
            e.workspaceId === ws.id &&
            e.tableId === "roadmap" &&
            e.rowId === rowA.id &&
            e.reason === "row_updated",
        ),
      ).toBe(true);

      const task2 = manager.createTeamTask(leader.id, {
        title: "下游依赖任务2",
        assignee: worker.id,
        blockedBy: [task1.id],
        tableRef: { tableId: "roadmap", rowId: rowB.id, code: rowB.code },
        notifyAssignee: false,
      }).task;
      expect(task2.status).toBe("blocked");

      // Updating task1 to completed broadcasts for rowA AND DAG-unlocked task2 broadcasts for rowB!
      globalEvents.length = 0;
      manager.updateTeamTask(task1.id, { status: "completed" }, ws.id, leader.id);
      const updatedRowIds = globalEvents
        .filter((e): e is Extract<HubGlobalEvent, { type: "table_updated" }> => e.type === "table_updated")
        .map((e) => e.rowId);
      expect(updatedRowIds).toContain(rowA.id);
      expect(updatedRowIds).toContain(rowB.id);

      // Watchdog failure update on task2 also broadcasts table_updated for rowB
      globalEvents.length = 0;
      (
        manager as unknown as {
          escalateTaskInterruption: (
            t: ReturnType<typeof store.getSwarmTask>,
            reason: string,
            detail: string,
          ) => boolean;
        }
      ).escalateTaskInterruption(store.getSwarmTask(task2.id), "turn_error", "模拟超时中断");
      expect(
        globalEvents.some(
          (e) =>
            e.type === "table_updated" &&
            e.tableId === "roadmap" &&
            e.rowId === rowB.id &&
            e.reason === "row_updated",
        ),
      ).toBe(true);

      // ── L3: notifyReview=true idempotent in-place update (zero duplicate review cards) ──
      const firstPush = manager.upsertProjectTableRow(
        ws.id,
        "roadmap",
        {
          rowId: rowA.id,
          title: "需求A-首次提审",
          description: "首次验收说明",
          statusId: "review",
          notifyReview: true,
        },
        leader.id,
      );
      expect(firstPush.actionItem).toBeDefined();
      const firstCardId = firstPush.actionItem!.id;

      const secondPush = manager.upsertProjectTableRow(
        ws.id,
        "roadmap",
        {
          rowId: rowA.id,
          title: "需求A-补充说明再提审",
          description: "补充后的验收说明",
          statusId: "review",
          notifyReview: true,
        },
        leader.id,
      );
      expect(secondPush.actionItem?.id).toBe(firstCardId);
      expect(secondPush.actionItem?.subject).toContain("需求A-补充说明再提审");
      expect(secondPush.actionItem?.body).toBe("补充后的验收说明");
      const activeReviewCards = manager.actions
        .listActions({ workspaceId: ws.id, status: "all" })
        .items.filter(
          (i) =>
            i.status !== "archived" &&
            i.category === "review" &&
            i.tableRef?.tableId === "roadmap" &&
            i.tableRef?.rowId === rowA.id,
        );
      expect(activeReviewCards).toHaveLength(1);

      // ── L4: custom action reply appends 【待我处理 · 批复】 comment; L0 review -> todo archives card ──
      manager.actions.replyToAction(
        firstCardId,
        { text: "先看下指标，晚点再定", archive: false, channel: "desktop" },
        { workspaceId: ws.id, strictWorkspace: true },
      );
      const rowAAfterCustomReply = manager.getProjectTableRowDetail(ws.id, "roadmap", rowA.id);
      expect(rowAAfterCustomReply.row.statusSemantic).toBe("review");
      expect(rowAAfterCustomReply.row.comments.at(-1)?.text).toBe("【待我处理 · 批复】先看下指标，晚点再定");

      const movedToTodo = manager.upsertProjectTableRow(
        ws.id,
        "roadmap",
        { rowId: rowA.id, statusId: "todo", reviewComment: "下周再排期" },
        "human",
      );
      expect(movedToTodo.row.statusSemantic).toBe("todo");
      expect(movedToTodo.archivedActionIds).toEqual([firstCardId]);
      const archivedCardA = manager.actions.getAction(firstCardId, ws.id, true);
      expect(archivedCardA.status).toBe("archived");
      expect(archivedCardA.replies.at(-1)?.text).toContain("退回待排期");

      // ── L5: defineTableSchema refuses removing statusOption still referenced by rows, allows removing unused ──
      try {
        manager.defineProjectTableSchema(
          ws.id,
          {
            id: "roadmap",
            name: "研发路线图",
            statusOptions: [
              { id: "backlog", label: "新待排期", semantic: "todo" },
              { id: "active", label: "进行中", semantic: "active" },
              { id: "review", label: "待验收", semantic: "review" },
              { id: "done", label: "已完成", semantic: "done" },
            ],
          },
          leader.id,
        );
        expect.unreachable("should reject deleting in-use statusOption 'todo'");
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).status).toBe(400);
        expect((err as AppError).code).toBe("VALIDATION_ERROR");
        expect((err as AppError).message).toContain("待排期");
        expect((err as AppError).message).toContain("(todo)");
        expect((err as AppError).message).toContain("2 条记录");
      }

      // Removing unreferenced 'unused' statusOption succeeds
      const updatedSchema = manager.defineProjectTableSchema(
        ws.id,
        {
          id: "roadmap",
          name: "研发路线图",
          statusOptions: [
            { id: "todo", label: "待排期", semantic: "todo" },
            { id: "active", label: "进行中", semantic: "active" },
            { id: "review", label: "待验收", semantic: "review" },
            { id: "done", label: "已完成", semantic: "done" },
          ],
        },
        leader.id,
      );
      expect(updatedSchema.statusOptions.map((o) => o.id)).not.toContain("unused");

      // ── L2: deleteProjectTableRow & deleteProjectTable cascade archive ALL action categories & clear task tableRef ──
      const decisionForA = manager.actions.pushAction({
        workspaceId: ws.id,
        category: "decision",
        fromBotId: leader.id,
        fromBotName: leader.name,
        fromTier: "leader",
        subject: "需求A拍板卡",
        body: "请拍板",
        tableRef: { tableId: "roadmap", rowId: rowA.id, code: rowA.code },
      });
      const noticeForB = manager.actions.pushAction({
        workspaceId: ws.id,
        category: "notice",
        fromBotId: leader.id,
        fromBotName: leader.name,
        fromTier: "leader",
        subject: "需求B通知卡",
        body: "通知",
        tableRef: { tableId: "roadmap", rowId: rowB.id, code: rowB.code },
      });

      // Delete rowA -> archives decisionForA (leaves noticeForB active), clears task1.tableRef (keeps task1 + task2.tableRef)
      manager.deleteProjectTableRow(ws.id, "roadmap", rowA.id, "human");
      expect(manager.actions.getAction(decisionForA.id, ws.id, true).status).toBe("archived");
      expect(manager.actions.getAction(noticeForB.id, ws.id, true).status).toBe("unread");
      const task1AfterRowDel = store.getSwarmTask(task1.id);
      expect(task1AfterRowDel).not.toBeNull();
      expect(task1AfterRowDel?.tableRef).toBeUndefined();
      expect(store.getSwarmTask(task2.id)?.tableRef?.rowId).toBe(rowB.id);

      // Delete entire table -> archives noticeForB and clears task2.tableRef (task2 itself preserved)
      manager.deleteProjectTable(ws.id, "roadmap", "human");
      expect(manager.actions.getAction(noticeForB.id, ws.id, true).status).toBe("archived");
      expect(manager.actions.getAction(noticeForB.id, ws.id, true).replies.at(-1)?.text).toContain(
        "关联项目规划表已删除",
      );
      const task2AfterTableDel = store.getSwarmTask(task2.id);
      expect(task2AfterTableDel).not.toBeNull();
      expect(task2AfterTableDel?.tableRef).toBeUndefined();

      // ── BUG-16 wake guard: replying to a dangling review card whose table/row was deleted skips L1 wake ──
      const danglingReview = manager.actions.pushAction({
        workspaceId: ws.id,
        category: "review",
        fromBotId: leader.id,
        fromBotName: leader.name,
        fromTier: "leader",
        subject: "[待验收 HUB-999] 已删表悬空卡",
        body: "测试悬空阻断",
        tableRef: { tableId: "roadmap", rowId: "row-deleted-xyz", code: "HUB-999" },
      });
      const danglingReply = manager.actions.replyToAction(
        danglingReview.id,
        { text: "退回修改：测试", archive: true, channel: "desktop" },
        { workspaceId: ws.id, strictWorkspace: true },
      );
      expect(danglingReply.wakeDispatched).toBe(false);
      expect(danglingReply.wakeSkippedReason).toBe("table_row_deleted");

      // ── BUG-18: defineTableSchema removing one multi_select option preserves remaining valid subset ──
      manager.defineProjectTableSchema(
        ws.id,
        {
          id: "tags-test",
          name: "标签演进表",
          codePrefix: "TAG",
          columns: [
            {
              key: "tags",
              label: "标签",
              type: "multi_select",
              options: [
                { id: "tagA", label: "A" },
                { id: "tagB", label: "B" },
                { id: "tagC", label: "C" },
              ],
            },
          ],
        },
        leader.id,
      );
      const tagRow1 = manager.upsertProjectTableRow(
        ws.id,
        "tags-test",
        { title: "含 A+B", cells: { tags: ["tagA", "tagB"] } },
        leader.id,
      );
      const tagRow2 = manager.upsertProjectTableRow(
        ws.id,
        "tags-test",
        { title: "仅含 B", cells: { tags: ["tagB"] } },
        leader.id,
      );
      // Remove tagB while keeping tagA & tagC
      manager.defineProjectTableSchema(
        ws.id,
        {
          id: "tags-test",
          name: "标签演进表",
          columns: [
            {
              key: "tags",
              label: "标签",
              type: "multi_select",
              options: [
                { id: "tagA", label: "A" },
                { id: "tagC", label: "C" },
              ],
            },
          ],
        },
        leader.id,
      );
      const afterTagRow1 = manager.getProjectTableRowDetail(ws.id, "tags-test", tagRow1.row.id);
      const afterTagRow2 = manager.getProjectTableRowDetail(ws.id, "tags-test", tagRow2.row.id);
      expect(afterTagRow1.row.cells.tags).toEqual(["tagA"]);
      expect(afterTagRow2.row.cells.tags).toBeUndefined();

      // ── BUG-19: queryRows semantic="todo" matches legacy orphan statusId consistently with listTables ──
      const tablesJsonPath = path.join(store.hubDir, "state", "workspaces", ws.id, "tables.json");
      const rawTables = JSON.parse(fs.readFileSync(tablesJsonPath, "utf-8")) as {
        tables: Record<string, { rows: Array<{ id: string; statusId: string }> }>;
      };
      const targetRaw = rawTables.tables["tags-test"]!.rows.find((r) => r.id === tagRow2.row.id)!;
      targetRaw.statusId = "legacy_deleted_status";
      fs.writeFileSync(tablesJsonPath, JSON.stringify(rawTables, null, 2), "utf-8");

      const todoQuery = manager.queryProjectTableRows(ws.id, "tags-test", { semantic: "todo" });
      expect(todoQuery.rows.map((r) => r.id)).toContain(tagRow2.row.id);
    } finally {
      await manager.stopAll();
    }
  });
});
