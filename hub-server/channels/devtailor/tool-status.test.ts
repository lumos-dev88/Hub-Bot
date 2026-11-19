/**
 * 任务 E：MCP 工具层的 `tool_status` 事件（取代已放弃的 /agent-status + hooks 方案）。
 *
 * 契约（扩展侧同时按它实现，见 DEVTAILOR.md「工具调用事件」）：
 *   { type:"tool_status", tabId, sessionId, toolName, requestId,
 *     toolStatus:"running"|"success"|"error"|"timeout", errorCode?, durationMs? }
 * 工具开始时发一次 running（无 durationMs），结束时再发一次 success/error/timeout（带 durationMs，
 * 失败带 errorCode）；同一次调用的开始与结束用同一个 requestId。`/cancel` 的
 * `toolStatus:"canceled"` 行为不变。
 *
 * 真实 DevTailorServer + 随机端口 + 临时目录（test-setup.ts 也把 FORGE_HUB_DIR 指到临时目录），
 * SSE 客户端读帧，没有真实 Hub / wechat / 真实扩展。
 */
import { afterEach, describe, it } from "bun:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DevTailorServer } from "./server.js";
import type { DevTailorReview, DevTailorServerOptions } from "./server.js";
import { SessionStore } from "../../devtailor-store/session-store.js";
import { nextOfType, openSse, rawRequest, sleep, TEST_EXTENSION_ORIGIN } from "./test-helpers.js";
import type { SseStream } from "./test-helpers.js";

interface Harness {
  server: DevTailorServer;
  port: number;
  logs: string[];
  reviews: DevTailorReview[];
  call: (method: string, p: string, body?: unknown, project?: string) => Promise<{ status: number; json: any }>;
  sse: (clientId: string, project?: string) => Promise<SseStream>;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function startServer(opts: Partial<DevTailorServerOptions> = {}): Promise<Harness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "devtailor-tool-status-"));
  const store = new SessionStore(path.join(dir, "sessions.db"));
  const logs: string[] = [];
  const reviews: DevTailorReview[] = [];
  const server = new DevTailorServer({
    port: 0,
    store,
    hasOnlineInstance: () => true,
    onReview: (r) => { reviews.push(r); },
    log: (m) => { logs.push(m); },
    ...opts,
  });
  const port = await server.start();
  const streams: SseStream[] = [];
  cleanups.push(async () => {
    for (const s of streams) s.close();
    await server.stop();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const call = async (method: string, p: string, body?: unknown, project?: string) => {
    const r = await rawRequest(port, {
      method,
      path: p,
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: TEST_EXTENSION_ORIGIN,
        ...(project ? { "X-DevTailor-Project": project } : {}),
      },
      body,
    });
    return { status: r.status, json: r.text ? r.json() : null };
  };
  return {
    server, port, logs, reviews, call,
    sse: async (clientId, project) => {
      const s = await openSse(port, clientId, {
        Origin: TEST_EXTENSION_ORIGIN,
        ...(project ? { "X-DevTailor-Project": project } : {}),
      } as Record<string, string>);
      streams.push(s);
      await s.next(); // connected
      return s;
    },
  };
}

/** Frames the contract allows on a tool_status event (plus the runtime fields sendRuntimeEvent adds). */
const ALLOWED_KEYS = new Set([
  "type", "tabId", "sessionId", "toolName", "requestId", "toolStatus", "errorCode", "durationMs",
  // sendRuntimeEvent enrichment (session/processing state, phase 3)
  "activeSessionId", "isProcessing", "processingSessionId",
]);

function assertContract(ev: Record<string, any>): void {
  assert.strictEqual(ev.type, "tool_status");
  for (const key of Object.keys(ev)) assert.ok(ALLOWED_KEYS.has(key), `unexpected key on tool_status: ${key}`);
  for (const forbidden of ["arguments", "params", "args", "errorMessage", "message", "detail"]) {
    assert.ok(!(forbidden in ev), `tool_status must not carry ${forbidden}`);
  }
  assert.strictEqual(typeof ev.tabId, "string");
  assert.strictEqual(typeof ev.toolName, "string");
  assert.strictEqual(typeof ev.requestId, "string");
  assert.ok(ev.requestId.length > 0);
}

describe("tool_status: 一次浏览器工具调用的开始与结束", () => {
  it("成功调用：先 running（无 durationMs）后 success（同 requestId、durationMs>=0）", async () => {
    const h = await startServer({ browserActionTimeoutMs: 1000 });
    const sse = await h.sse("tab_a");
    const created = (await h.call("POST", "/new-session", { clientId: "tab_a" })).json;
    await h.call("POST", "/activate", { clientId: "tab_a" });
    await nextOfType(sse, "active_client");

    const pending = h.server.runBrowserAction("get_page_snapshot", { scope: "#main" }, "");
    const running = await nextOfType(sse, "tool_status");
    assertContract(running);
    assert.strictEqual(running.toolStatus, "running");
    assert.strictEqual(running.toolName, "get_page_snapshot");
    assert.strictEqual(running.sessionId, created.sessionId);
    assert.strictEqual(running.errorCode, undefined);
    assert.ok(!("durationMs" in running), "running must not carry durationMs");

    const action = await nextOfType(sse, "browser_action");
    assert.strictEqual(action.action, "get_page_snapshot");
    assert.strictEqual(action.requestId, running.requestId, "browser_action shares the tool_status requestId");
    await h.call("POST", "/browser-action-result", { requestId: action.requestId, ok: true, result: { elements: [] } });

    const ended = await nextOfType(sse, "tool_status");
    assertContract(ended);
    assert.strictEqual(ended.toolStatus, "success");
    assert.strictEqual(ended.requestId, running.requestId, "start and end share one requestId");
    assert.strictEqual(ended.toolName, "get_page_snapshot");
    assert.strictEqual(typeof ended.durationMs, "number");
    assert.ok(ended.durationMs >= 0);
    assert.strictEqual(ended.errorCode, undefined);

    const result = await pending;
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.requestId, running.requestId);
    assert.deepStrictEqual(result.result, { elements: [] });
  });

  it("NO_ACTIVE_TAB：结束事件是 error + errorCode=NO_ACTIVE_TAB", async () => {
    const h = await startServer();
    const sse = await h.sse("tab_e");

    const pending = h.server.runBrowserAction("reload_page", {}, "");
    const running = await nextOfType(sse, "tool_status");
    assert.strictEqual(running.toolStatus, "running");
    const ended = await nextOfType(sse, "tool_status");
    assertContract(ended);
    assert.strictEqual(ended.toolStatus, "error");
    assert.strictEqual(ended.errorCode, "NO_ACTIVE_TAB");
    assert.strictEqual(ended.requestId, running.requestId);
    assert.ok(ended.durationMs >= 0);

    const result = await pending;
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.error?.code, "NO_ACTIVE_TAB");
  });

  it("ACTION_TIMEOUT：结束事件是 timeout + errorCode=ACTION_TIMEOUT", async () => {
    const h = await startServer({ browserActionTimeoutMs: 120 });
    const sse = await h.sse("tab_t");
    await h.call("POST", "/activate", { clientId: "tab_t" });
    await nextOfType(sse, "active_client");

    const pending = h.server.runBrowserAction("wait_for_selector", { selector: "#never" }, "");
    const running = await nextOfType(sse, "tool_status");
    const action = await nextOfType(sse, "browser_action");
    assert.strictEqual(action.requestId, running.requestId);
    const ended = await nextOfType(sse, "tool_status");
    assertContract(ended);
    assert.strictEqual(ended.toolStatus, "timeout");
    assert.strictEqual(ended.errorCode, "ACTION_TIMEOUT");
    assert.strictEqual(ended.requestId, running.requestId);
    assert.ok(ended.durationMs >= 0);

    const result = await pending;
    assert.strictEqual(result.error?.code, "ACTION_TIMEOUT");
  });

  it("其它失败（扩展回的 error）：结束事件是 error + 扩展的 error.code，且不带错误原文", async () => {
    const h = await startServer({ browserActionTimeoutMs: 1000 });
    const sse = await h.sse("tab_f");
    await h.call("POST", "/activate", { clientId: "tab_f" });
    await nextOfType(sse, "active_client");

    const pending = h.server.runBrowserAction("click_page", { selector: "#missing" }, "");
    const running = await nextOfType(sse, "tool_status");
    const action = await nextOfType(sse, "browser_action");
    await h.call("POST", "/browser-action-result", {
      requestId: action.requestId,
      ok: false,
      error: { code: "ELEMENT_NOT_FOUND", message: "no such element DETAIL_TEXT_XYZ" },
    });
    const ended = await nextOfType(sse, "tool_status");
    assertContract(ended);
    assert.strictEqual(ended.toolStatus, "error");
    assert.strictEqual(ended.errorCode, "ELEMENT_NOT_FOUND");
    assert.strictEqual(ended.requestId, running.requestId);
    assert.ok(!JSON.stringify(ended).includes("DETAIL_TEXT_XYZ"), "error message must not be sent");
    assert.strictEqual((await pending).error?.code, "ELEMENT_NOT_FOUND");
  });

  it("PROJECT_MISMATCH 分支同样发 running + error", async () => {
    const h = await startServer();
    const sse = await h.sse("tab_m", "projA");
    await h.call("POST", "/activate", { clientId: "tab_m", projectId: "projA" }, "projA");
    await nextOfType(sse, "active_client");

    const pending = h.server.runBrowserAction("reload_page", {}, "projB");
    const running = await nextOfType(sse, "tool_status");
    const ended = await nextOfType(sse, "tool_status");
    assert.strictEqual(ended.toolStatus, "error");
    assert.strictEqual(ended.errorCode, "PROJECT_MISMATCH");
    assert.strictEqual(ended.requestId, running.requestId);
    assert.strictEqual((await pending).error?.code, "PROJECT_MISMATCH");
  });
});

describe("tool_status: 元素库本地工具与隔离", () => {
  it("本地元素库工具（无接管 tab）也发 running + success", async () => {
    const h = await startServer();
    const sse = await h.sse("tab_l");
    const created = (await h.call("POST", "/new-session", { clientId: "tab_l" })).json;

    const saved = await h.server.runBrowserAction("save_element_target", { name: "submit", selector: "#go" }, "");
    const events: any[] = [await nextOfType(sse, "tool_status"), await nextOfType(sse, "tool_status")];
    assert.deepStrictEqual(events.map((e) => e.toolStatus), ["running", "success"]);
    for (const ev of events) assertContract(ev);
    assert.strictEqual(events[0].toolName, "save_element_target");
    assert.strictEqual(events[0].sessionId, created.sessionId);
    assert.strictEqual(events[1].requestId, events[0].requestId);
    assert.strictEqual(events[1].requestId, saved.requestId, "local result reuses the emitted requestId");
    assert.ok(events[1].durationMs >= 0);
    assert.strictEqual(saved.ok, true);

    // 本地失败（缺 locator）也算 error，并带错误码
    const failed = await h.server.runBrowserAction("save_element_target", { name: "no-locator" }, "");
    const failedEvents: any[] = [await nextOfType(sse, "tool_status"), await nextOfType(sse, "tool_status")];
    assert.deepStrictEqual(failedEvents.map((e) => e.toolStatus), ["running", "error"]);
    assert.strictEqual(failedEvents[1].errorCode, "INVALID_PARAMS");
    assert.strictEqual(failed.ok, false);
  });

  it("事件里不含工具 arguments/params 内容", async () => {
    const h = await startServer({ browserActionTimeoutMs: 1000 });
    const sse = await h.sse("tab_p");
    await h.call("POST", "/activate", { clientId: "tab_p" });
    await nextOfType(sse, "active_client");

    const pending = h.server.runBrowserAction("fill_text", { selector: "#secret", text: "SECRET_VALUE_ABC" }, "");
    const frames: any[] = [];
    const running = await nextOfType(sse, "tool_status");
    frames.push(running);
    const action = await nextOfType(sse, "browser_action");
    await h.call("POST", "/browser-action-result", { requestId: action.requestId, ok: true, result: { filled: true } });
    frames.push(await nextOfType(sse, "tool_status"));
    await pending;

    const wire = JSON.stringify(frames);
    for (const forbidden of ["SECRET_VALUE_ABC", "#secret", "arguments", "params"]) {
      assert.ok(!wire.includes(forbidden), `tool_status leaked ${forbidden}: ${wire}`);
    }
    for (const ev of frames) assertContract(ev);
  });

  it("没有任何 SSE client：不发事件，工具结果不受影响（不抛错）", async () => {
    const h = await startServer();
    const missingTab = await h.server.runBrowserAction("reload_page", {}, "");
    assert.strictEqual(missingTab.ok, false);
    assert.strictEqual(missingTab.error?.code, "NO_ACTIVE_TAB");
    const local = await h.server.runBrowserAction("get_element_targets", {}, "");
    assert.strictEqual(local.ok, true);
    assert.ok(!h.logs.some((l) => l.includes("tool_status")), "no emit error expected without clients");
  });

  it("没有活动 client 时只发给该 project 兼容的 SSE client", async () => {
    const h = await startServer();
    const a = await h.sse("tab_a", "projA");
    const b = await h.sse("tab_b", "projB");
    const aFrames: any[] = [];
    const bFrames: any[] = [];
    a.onMessage((m) => aFrames.push(m));
    b.onMessage((m) => bFrames.push(m));

    await h.server.runBrowserAction("reload_page", {}, "projA");
    await sleep(80);
    assert.deepStrictEqual(aFrames.map((f) => f.toolStatus).filter(Boolean), ["running", "error"]);
    assert.strictEqual(aFrames.filter((f) => f.type === "tool_status").length, 2);
    assert.strictEqual(bFrames.filter((f) => f.type === "tool_status").length, 0, "projB client must not see projA's events");
  });

  it("emit 抛异常（send 抛错）时工具结果仍原样返回", async () => {
    const h = await startServer({ browserActionTimeoutMs: 1000 });
    const sse = await h.sse("tab_x");
    await h.call("POST", "/activate", { clientId: "tab_x" });
    await nextOfType(sse, "active_client");

    // 只让 tool_status 帧写入失败：browser_action / 其它帧照常走
    const clients = (h.server as any).clients as Map<string, { res: any }>;
    const client = clients.get("tab_x")!;
    const originalWrite = client.res.write.bind(client.res);
    client.res.write = (chunk: any, ...rest: any[]) => {
      if (typeof chunk === "string" && chunk.includes('"tool_status"')) throw new Error("sse write boom");
      return originalWrite(chunk, ...rest);
    };

    const pending = h.server.runBrowserAction("reload_page", {}, "");
    const action = await nextOfType(sse, "browser_action"); // running 的写入抛错被吞掉，动作仍能下发
    await h.call("POST", "/browser-action-result", { requestId: action.requestId, ok: true, result: { reloaded: true } });
    const result = await pending;
    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(result.result, { reloaded: true });
    assert.strictEqual(result.requestId, action.requestId);
    assert.ok(h.logs.some((l) => l.includes("[tool_status] emit failed")), "emit failure is logged, not thrown");
  });

  it("/cancel 的 tool_status canceled 行为不变（无 toolName / requestId）", async () => {
    const h = await startServer();
    const sse = await h.sse("tab_c");
    const frames: any[] = [];
    sse.onMessage((m) => frames.push(m));

    const reviewed = await h.call("POST", "/review", {
      type: "review", clientId: "tab_c", payload: { pageUrl: "http://x/", userIntent: "hi" },
    });
    assert.strictEqual(reviewed.status, 202);
    await sleep(50);
    const canceledRes = await h.call("POST", "/cancel", { clientId: "tab_c" });
    assert.deepStrictEqual(canceledRes.json, { ok: true, canceled: true });
    await sleep(50);

    const toolFrames = frames.filter((f) => f.type === "tool_status");
    assert.strictEqual(toolFrames.length, 1, `only the cancel tool_status: ${JSON.stringify(frames)}`);
    const canceled = toolFrames[0];
    assert.strictEqual(canceled.toolStatus, "canceled");
    assert.strictEqual(canceled.tabId, "tab_c");
    assert.strictEqual(canceled.toolName, undefined);
    assert.strictEqual(canceled.requestId, undefined);
    assert.strictEqual(canceled.durationMs, undefined);
    assert.ok(frames.some((f) => f.type === "done" && f.reason === "cancelled"));
  });
});
