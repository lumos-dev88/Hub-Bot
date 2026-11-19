import { describe, it } from "bun:test";
import assert from "node:assert";
import { createBrowserTools, listBrowserTools, NO_ACTIVE_TAB_HINT } from "./browser-tools.js";
import { createBrowserToolDefinitions, isBrowserToolName } from "./browser-tool-definitions.js";

describe("browser tools", () => {
  it("lists 19 tools as MCP descriptors", () => {
    const tools = listBrowserTools();
    assert.strictEqual(tools.length, 19);
    assert.strictEqual(tools.length, createBrowserToolDefinitions().length);
    for (const t of tools) {
      assert.ok(isBrowserToolName(t.name));
      assert.strictEqual(typeof t.inputSchema, "object");
    }
  });

  it("wraps ok results as {ok,result} and strips data-URL images", async () => {
    const tools = createBrowserTools({ run: async () => ({ requestId: "r", ok: true, result: { shot: "data:image/png;base64,AAAA", n: 1 } }) });
    const out = await tools.call("take_visible_screenshot", {});
    assert.ok(!out.isError);
    const body = JSON.parse(out.content[0].text);
    assert.strictEqual(body.ok, true);
    assert.ok(body.result.shot.startsWith("[image omitted"));
    assert.strictEqual(body.result.n, 1);
  });

  it("adds a hint for NO_ACTIVE_TAB and marks errors", async () => {
    const tools = createBrowserTools({ run: async () => ({ requestId: "", ok: false, error: { code: "NO_ACTIVE_TAB", message: "x" } }) });
    const out = await tools.call("reload_page", {});
    assert.strictEqual(out.isError, true);
    assert.strictEqual(JSON.parse(out.content[0].text).error.hint, NO_ACTIVE_TAB_HINT);
  });

  it("rejects unknown tools and converts thrown errors, and reports activity", async () => {
    let activity = 0;
    const tools = createBrowserTools({ run: async () => { throw new Error("boom"); }, onActivity: () => { activity++; } });
    assert.strictEqual((await tools.call("not_a_tool", {})).isError, true);
    const out = await tools.call("reload_page", null);
    assert.strictEqual(out.isError, true);
    assert.strictEqual(JSON.parse(out.content[0].text).error.message, "boom");
    assert.strictEqual(activity, 1);
  });
});
