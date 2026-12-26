import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BotRuntimeManager } from "../bots/manager.js";
import { BotStore } from "../bots/store.js";
import { handleProjectTableRoutes } from "./tables.js";

const tempDirs: string[] = [];
const activeManagers: BotRuntimeManager[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeManagers.length > 0) {
    const mgr = activeManagers.pop()!;
    await mgr.stopAll().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
});

describe("HUB-43 REST /api/workspaces/:wsId/tables department ownership & backfill", () => {
  test("supports L0 bind, transfer, clear (even on L1-created table), rejects non-L1 with 400, and backfills legacy L1 tables on GET", async () => {
    const hubDir = makeTempDir("hub-tables-route-acl-");
    const store = new BotStore(hubDir);
    const ws = store.createWorkspace({ name: "多部门测试空间" });
    const otherWs = store.createWorkspace({ name: "其他空间" });

    const leaderA = store.createBot({
      workspaceId: ws.id,
      name: "研发L1",
      tier: "leader",
      framework: "codex",
    });
    const leaderB = store.createBot({
      workspaceId: ws.id,
      name: "产品L1",
      tier: "leader",
      framework: "codex",
    });
    const workerA = store.createBot({
      workspaceId: ws.id,
      name: "研发L3",
      tier: "worker",
      reportsTo: leaderA.id,
      framework: "codex",
    });
    const workerB = store.createBot({
      workspaceId: ws.id,
      name: "产品L3",
      tier: "worker",
      reportsTo: leaderB.id,
      framework: "codex",
    });
    const otherLeader = store.createBot({
      workspaceId: otherWs.id,
      name: "外部L1",
      tier: "leader",
      framework: "codex",
    });

    const manager = new BotRuntimeManager({ store });
    activeManagers.push(manager);

    // Seed a legacy table on disk without ownerLeaderBotId but createdByBotId = leaderA.id
    manager.tables.defineTableSchema(
      ws.id,
      { id: "roadmap", name: "项目路线图", codePrefix: "HUB" },
      { botId: leaderA.id, name: "历史架构师名" },
    );

    // 1. GET /workspaces/:wsId/tables automatically backfills live ownerLeaderBotId/ownerLeaderName
    const getRes = await handleProjectTableRoutes(
      new Request(`http://127.0.0.1:9900/api/workspaces/${ws.id}/tables`),
      `/workspaces/${ws.id}/tables`,
      manager,
      "req-get-tables",
    );
    expect(getRes?.status).toBe(200);
    const getJson = (await getRes!.json()) as {
      ok: boolean;
      data: {
        tables: Array<{
          table: { id: string; ownerLeaderBotId?: string; ownerLeaderName?: string };
        }>;
      };
    };
    expect(getJson.ok).toBe(true);
    expect(getJson.data.tables[0]?.table).toMatchObject({
      id: "roadmap",
      ownerLeaderBotId: leaderA.id,
      ownerLeaderName: "研发L1",
    });

    // 2. PUT with invalid non-L1 / nonexistent / cross-workspace ownerLeaderBotId -> 400 VALIDATION_ERROR
    for (const invalidId of [workerA.id, otherLeader.id, "bot-nonexistent"]) {
      const badRes = await handleProjectTableRoutes(
        new Request(`http://127.0.0.1:9900/api/workspaces/${ws.id}/tables/dept-board`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "部门看板", ownerLeaderBotId: invalidId }),
        }),
        `/workspaces/${ws.id}/tables/dept-board`,
        manager,
        `req-bad-${invalidId}`,
      );
      expect(badRes?.status).toBe(400);
      const badJson = (await badRes!.json()) as { ok: false; error: { code: string } };
      expect(badJson.error.code).toBe("VALIDATION_ERROR");
    }

    // 3. L0 creates table bound to leaderA -> 200
    const bindRes = await handleProjectTableRoutes(
      new Request(`http://127.0.0.1:9900/api/workspaces/${ws.id}/tables/dept-board`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "部门看板", codePrefix: "DB", ownerLeaderBotId: leaderA.id }),
      }),
      `/workspaces/${ws.id}/tables/dept-board`,
      manager,
      "req-bind-a",
    );
    expect(bindRes?.status).toBe(200);
    const bindJson = (await bindRes!.json()) as {
      data: { table: { ownerLeaderBotId?: string; ownerLeaderName?: string } };
    };
    expect(bindJson.data.table.ownerLeaderBotId).toBe(leaderA.id);
    expect(bindJson.data.table.ownerLeaderName).toBe("研发L1");

    // workerA can write, workerB cannot
    expect(() =>
      manager.upsertProjectTableRow(ws.id, "dept-board", { title: "A部门行" }, workerA.id),
    ).not.toThrow();
    expect(() =>
      manager.upsertProjectTableRow(ws.id, "dept-board", { title: "B部门越权行" }, workerB.id),
    ).toThrow(/跨部门表格仅支持只读/);

    // 4. L0 transfers ownership to leaderB -> workerB gains write access, workerA loses it
    const transferRes = await handleProjectTableRoutes(
      new Request(`http://127.0.0.1:9900/api/workspaces/${ws.id}/tables/dept-board`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "部门看板", ownerLeaderBotId: leaderB.id }),
      }),
      `/workspaces/${ws.id}/tables/dept-board`,
      manager,
      "req-transfer-b",
    );
    expect(transferRes?.status).toBe(200);
    const transferJson = (await transferRes!.json()) as {
      data: { table: { ownerLeaderBotId?: string; ownerLeaderName?: string } };
    };
    expect(transferJson.data.table.ownerLeaderBotId).toBe(leaderB.id);
    expect(transferJson.data.table.ownerLeaderName).toBe("产品L1");

    expect(() =>
      manager.upsertProjectTableRow(ws.id, "dept-board", { title: "移交后B可写" }, workerB.id),
    ).not.toThrow();
    expect(() =>
      manager.upsertProjectTableRow(ws.id, "dept-board", { title: "移交后A不可写" }, workerA.id),
    ).toThrow(/跨部门表格仅支持只读/);

    // 5. L0 explicitly clears ownership on legacy L1-created table (`roadmap`) with ownerLeaderBotId: null -> becomes public!
    const clearRes = await handleProjectTableRoutes(
      new Request(`http://127.0.0.1:9900/api/workspaces/${ws.id}/tables/roadmap`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "项目路线图", ownerLeaderBotId: null }),
      }),
      `/workspaces/${ws.id}/tables/roadmap`,
      manager,
      "req-clear-legacy",
    );
    expect(clearRes?.status).toBe(200);
    const clearJson = (await clearRes!.json()) as {
      data: { table: { ownerLeaderBotId?: string; ownerLeaderName?: string } };
    };
    expect(clearJson.data.table.ownerLeaderBotId).toBeUndefined();
    expect(clearJson.data.table.ownerLeaderName).toBeUndefined();

    // After clearing to public: both L1s can write, L3 workers are read-only
    expect(() =>
      manager.upsertProjectTableRow(ws.id, "roadmap", { title: "公共表L1B可写" }, leaderB.id),
    ).not.toThrow();
    expect(() =>
      manager.upsertProjectTableRow(ws.id, "roadmap", { title: "公共表L3不可写" }, workerA.id),
    ).toThrow(/项目公共表/);
  });

  test("HUB-49 (L2/L5/L6) — POST row forwards reviewComment, PUT rejects deleting in-use statusOption with 400, DELETE cascades actions & task tableRef", async () => {
    const hubDir = makeTempDir("hub49-routes-tables-");
    const store = new BotStore(hubDir);
    const ws = store.createWorkspace({ name: "HUB-49 REST 测试空间" });
    const leader = store.createBot({
      workspaceId: ws.id,
      name: "项目架构师",
      tier: "leader",
      framework: "codex",
    });
    const worker = store.createBot({
      workspaceId: ws.id,
      name: "研发工程师",
      tier: "worker",
      reportsTo: leader.id,
      framework: "codex",
    });

    const manager = new BotRuntimeManager({ store });
    activeManagers.push(manager);

    manager.defineProjectTableSchema(
      ws.id,
      {
        id: "sprint",
        name: "迭代规划",
        codePrefix: "SP",
        statusOptions: [
          { id: "todo", label: "待排期", semantic: "todo" },
          { id: "review", label: "待验收", semantic: "review" },
          { id: "done", label: "已完成", semantic: "done" },
        ],
      },
      leader.id,
    );

    // L6: POST /rows forwards reviewComment identically to PATCH
    const postRes = await handleProjectTableRoutes(
      new Request(`http://127.0.0.1:9900/api/workspaces/${ws.id}/tables/sprint/rows`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "新建即带首条审阅备注",
          statusId: "review",
          notifyReview: true,
          reviewComment: "首轮建行附带的验收说明",
        }),
      }),
      `/workspaces/${ws.id}/tables/sprint/rows`,
      manager,
      "req-post-review-comment",
    );
    expect(postRes?.status).toBe(201);
    const postJson = (await postRes!.json()) as {
      data: {
        row: { id: string; code: string; comments: Array<{ text: string }> };
        comment?: { text: string };
        actionItem?: { id: string };
      };
    };
    expect(postJson.data.comment?.text).toBe("首轮建行附带的验收说明");
    expect(postJson.data.row.comments).toHaveLength(1);
    expect(postJson.data.row.comments[0]?.text).toBe("首轮建行附带的验收说明");
    expect(postJson.data.actionItem?.id).toBeTruthy();

    const rowId = postJson.data.row.id;
    const actionId = postJson.data.actionItem!.id;
    const linkedTask = manager.createTeamTask(leader.id, {
      title: "关联SP-1任务",
      assignee: worker.id,
      tableRef: { tableId: "sprint", rowId, code: postJson.data.row.code },
      notifyAssignee: false,
    }).task;

    // L5 via HTTP PUT: deleting referenced statusId 'review' -> 400 VALIDATION_ERROR
    const badPutRes = await handleProjectTableRoutes(
      new Request(`http://127.0.0.1:9900/api/workspaces/${ws.id}/tables/sprint`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "迭代规划",
          statusOptions: [
            { id: "todo", label: "待排期", semantic: "todo" },
            { id: "done", label: "已完成", semantic: "done" },
          ],
        }),
      }),
      `/workspaces/${ws.id}/tables/sprint`,
      manager,
      "req-put-bad-status",
    );
    expect(badPutRes?.status).toBe(400);
    const badPutJson = (await badPutRes!.json()) as {
      ok: false;
      error: { code: string; message: string };
    };
    expect(badPutJson.error.code).toBe("VALIDATION_ERROR");
    expect(badPutJson.error.message).toContain("待验收");

    // L2 via HTTP DELETE row: cascades archive of actionId & clears linkedTask.tableRef
    const delRowRes = await handleProjectTableRoutes(
      new Request(`http://127.0.0.1:9900/api/workspaces/${ws.id}/tables/sprint/rows/${rowId}`, {
        method: "DELETE",
      }),
      `/workspaces/${ws.id}/tables/sprint/rows/${rowId}`,
      manager,
      "req-del-row",
    );
    expect(delRowRes?.status).toBe(200);
    expect(manager.actions.getAction(actionId, ws.id, true).status).toBe("archived");
    expect(store.getSwarmTask(linkedTask.id)?.tableRef).toBeUndefined();
  });
});
