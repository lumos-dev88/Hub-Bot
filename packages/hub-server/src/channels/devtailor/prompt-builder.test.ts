/**
 * prompt-builder — ported from the DevTailor bridge `src/prompt-builder.test.ts`
 * (all cases kept), plus cases for the `designDocPaths` option.
 */
import { describe, it } from "bun:test";
import assert from "node:assert";

import { buildPrompt } from "./prompt-builder.js";
import type { ReviewPayload } from "./prompt-builder.js";

describe("prompt-builder", () => {
  const payload: ReviewPayload["payload"] = {
    pageUrl: "http://localhost:3000/dashboard",
    userIntent: "卡片圆角改 12px，按钮换成 outline",
    screenshot: null,
    items: [
      {
        index: 1,
        selector: ".card.dashboard-item",
        xpath: '//div[contains(@class,"card")]',
        outerHTML: '<div class="card dashboard-item" style="border-radius:8px">...</div>',
        computedStyle: { borderRadius: "8px", padding: "16px", backgroundColor: "#fff" },
        annotation: "圆角太小了，改成 12px",
        text: "Dashboard Card",
        boundingBox: { x: 100, y: 200, w: 300, h: 150 },
        framework: { framework: "react", componentName: "DashboardCard", filePath: "src/components/DashboardCard.tsx" },
      },
      {
        index: 2,
        selector: "button.btn-primary",
        xpath: "//button",
        outerHTML: '<button class="btn-primary">Save</button>',
        computedStyle: { color: "#fff", backgroundColor: "#3b82f6" },
        annotation: "换成 outline 样式",
        text: "Save",
        boundingBox: null,
        framework: null,
      },
    ],
  };

  it("returns ContentBlock array", () => {
    const blocks = buildPrompt(payload);
    assert.ok(Array.isArray(blocks));
    assert.strictEqual(blocks.length, 1);
    assert.strictEqual(blocks[0].type, "text");
  });

  it("includes page URL", () => {
    const blocks = buildPrompt(payload);
    const text = blocks[0].text;
    assert.ok(text.includes("http://localhost:3000/dashboard"));
  });

  it("includes user intent", () => {
    const blocks = buildPrompt(payload);
    const text = blocks[0].text;
    assert.ok(text.includes("卡片圆角改 12px，按钮换成 outline"));
  });

  it("includes all selectors", () => {
    const blocks = buildPrompt(payload);
    const text = blocks[0].text;
    assert.ok(text.includes(".card.dashboard-item"));
    assert.ok(text.includes("button.btn-primary"));
  });

  it("includes annotations", () => {
    const blocks = buildPrompt(payload);
    const text = blocks[0].text;
    assert.ok(text.includes("圆角太小了，改成 12px"));
    assert.ok(text.includes("换成 outline 样式"));
  });

  it("includes framework info", () => {
    const blocks = buildPrompt(payload);
    const text = blocks[0].text;
    assert.ok(text.includes("DashboardCard"));
    assert.ok(text.includes("src/components/DashboardCard.tsx"));
  });

  it("includes computed styles", () => {
    const blocks = buildPrompt(payload);
    const text = blocks[0].text;
    assert.ok(text.includes("borderRadius: 8px"));
    assert.ok(text.includes("padding: 16px"));
  });

  it("includes outerHTML", () => {
    const blocks = buildPrompt(payload);
    const text = blocks[0].text;
    assert.ok(text.includes('<div class="card dashboard-item"'));
  });

  it("includes bounding box when present", () => {
    const blocks = buildPrompt(payload);
    const text = blocks[0].text;
    assert.ok(text.includes("x=100"));
    assert.ok(text.includes("y=200"));
  });

  it("does not include framework section when null", () => {
    const blocks = buildPrompt(payload);
    const text = blocks[0].text;
    assert.ok(text.includes("button.btn-primary"));
  });

  it("shows fallback when no user intent", () => {
    const blocks = buildPrompt({ ...payload, userIntent: "" });
    const text = blocks[0].text;
    assert.ok(text.includes("No additional description provided"));
  });

  it("does not build image blocks", () => {
    const screenshot = "data:image/png;base64,iVBORw0KGgo=";
    const blocks = buildPrompt({ ...payload, screenshot, screenshots: [screenshot] });
    assert.strictEqual(blocks.length, 1);
    assert.strictEqual(blocks[0].type, "text");
  });

  // -- section headings / exact layout (bridge wording is part of the contract) --

  it("keeps the bridge section headings and element count", () => {
    const text = buildPrompt(payload)[0].text;
    assert.ok(text.startsWith("## Current Page\nURL: http://localhost:3000/dashboard\n\n"));
    assert.ok(text.includes("## User Intent\n卡片圆角改 12px，按钮换成 outline\n\n"));
    assert.ok(text.includes("## Marked Elements (2 total)\n\n"));
    assert.ok(text.includes("### 1 `.card.dashboard-item`\n"));
    assert.ok(text.includes("- **User annotation**: 圆角太小了，改成 12px\n"));
    assert.ok(text.includes("- **Component file**: src/components/DashboardCard.tsx\n"));
    assert.ok(text.includes("- **Component name**: DashboardCard\n"));
    assert.ok(text.includes("- **Computed Styles**:\n  - borderRadius: 8px\n"));
    assert.ok(text.includes('- **DOM Structure**:\n```html\n<div class="card dashboard-item"'));
    assert.ok(text.includes("- **Bounding Box**: x=100, y=200, w=300, h=150\n"));
  });

  it("shows the no-marks fallback", () => {
    const text = buildPrompt({ ...payload, items: [] })[0].text;
    assert.ok(
      text.includes("## Marked Elements\nNo elements were marked. Use the user's request as the primary context.\n\n"),
    );
    assert.ok(!text.includes("## Marked Elements ("));
  });

  it("filters noise out of computed styles and skips bbox when null", () => {
    const text = buildPrompt({
      pageUrl: "http://x/",
      userIntent: "",
      items: [
        {
          ...payload.items[1],
          computedStyle: { display: "none", fontWeight: "normal", margin: "0px", color: "#fff" },
        } as any,
      ],
    })[0].text;
    assert.ok(!text.includes("display: none"));
    assert.ok(!text.includes("fontWeight: normal"));
    assert.ok(!text.includes("margin: 0px"));
    assert.ok(text.includes("  - color: #fff"));
    assert.ok(!text.includes("Bounding Box"));
  });

  // -- design docs (bridge BuildPromptOptions.designDocPaths) ----------------

  it("omits the design spec section without designDocPaths", () => {
    assert.ok(!buildPrompt(payload)[0].text.includes("## Design Spec"));
    assert.ok(!buildPrompt(payload, { designDocPaths: [] })[0].text.includes("## Design Spec"));
  });

  it("lists enabled design docs in order (later wins) and keeps the bridge wording", () => {
    const text = buildPrompt(payload, {
      designDocPaths: ["/proj/DESIGN.md", "/proj/design/a/DESIGN.md"],
    })[0].text;
    assert.ok(text.includes("## Design Spec\n"));
    const spec = text.slice(text.indexOf("## Design Spec"));
    assert.strictEqual(
      spec,
      "## Design Spec\n"
        + "- /proj/DESIGN.md\n"
        + "- /proj/design/a/DESIGN.md\n"
        + "Read these design spec files before making changes. All style and component changes must follow them. "
        + "If they conflict, the later file takes precedence. Where the spec says nothing, keep the existing style. "
        + "If the project has its own frontend standard (CLAUDE.md, CODE_STANDARD, etc.) that contradicts a spec rule, "
        + "the project standard wins; say which rule you followed.\n\n",
    );
    // enable order is preserved: the first path listed comes first, the last one wins
    assert.ok(spec.indexOf("/proj/DESIGN.md") < spec.indexOf("/proj/design/a/DESIGN.md"));
  });

  it("drops empty design doc entries instead of printing blank bullets", () => {
    const text = buildPrompt(payload, { designDocPaths: ["", "/proj/DESIGN.md"] })[0].text;
    assert.ok(text.includes("## Design Spec\n- /proj/DESIGN.md\n"));
    assert.ok(!text.includes("- \n"));
  });
});
