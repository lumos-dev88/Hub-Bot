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

    // Create 5 tables -> ok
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

    // 6th table -> 409 CONFLICT
    try {
      tableStore.defineTableSchema(
        "ws-default",
        { id: "tbl-6", name: "第6张表" },
        { botId: "human", name: "Human" },
      );
      expect.unreachable("should reject 6th table with 409 CONFLICT");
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

      // Tool visibility: L1 sees 6 hub-tables tools (no delete), L2/L3 see 3 read-only tools
      const l1ToolNames = listToolsForBot(leaderACtx).map((t) => t.name);
      expect(l1ToolNames).toContain("define_table_schema");
      expect(l1ToolNames).toContain("upsert_row");
      expect(l1ToolNames).toContain("comment_row");
      expect(l1ToolNames).not.toContain("delete_table");
      expect(l1ToolNames).not.toContain("delete_row");

      // L2/L3 direct call to write tools -> 403 FORBIDDEN
      const leadWrite = await callToolForBot(leadACtx, "define_table_schema", {
        tableId: "hack",
        name: "越权表",
      });
      expect(leadWrite?.isError).toBe(true);
      expect(leadWrite?.content[0]?.text).toContain("403 FORBIDDEN");

      const workerComment = await callToolForBot(workerACtx, "comment_row", {
        tableId: "hack",
        rowId: "r1",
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
});
