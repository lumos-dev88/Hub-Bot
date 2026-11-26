/**
 * review-content — ported from the review/notification cases of the DevTailor
 * bridge `src/claude-channel-session.test.ts`: the notification `meta` contract,
 * the `## Screenshots` section and the screenshot files it points at.
 *
 * The bridge cases that only exercise the MCP transport (capabilities, reply
 * streaming, timeouts, no-response hint, cancel, multi-turn routing, session
 * stop, notify failure) are not ported here: they belong to the channel
 * transport, whose equivalents are already covered by `server.test.ts` /
 * `sessions.test.ts`. Behavior under test here is exactly what
 * `ClaudeChannelHub.dispatchReview` produced before the notify call.
 */
import { afterEach, beforeEach, describe, it } from "bun:test";
import assert from "node:assert";
import { readdir, readFile, stat } from "node:fs/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildPrompt } from "./prompt-builder.js";
import type { ReviewPayload } from "./prompt-builder.js";
import { projectImagesDir } from "./inbound-images.js";
import {
  CHANNEL_NOTIFICATION_METHOD,
  SCREENSHOTS_HINT,
  buildReviewContent,
  cleanMeta,
  inboundImages,
  newTurnId,
} from "./review-content.js";
import type { BuildReviewContentOptions } from "./review-content.js";

/** 1x1 transparent PNG. */
const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/** Same shape as the bridge `channel-helpers.ts` REVIEW_PAYLOAD. */
const REVIEW_PAYLOAD: ReviewPayload["payload"] = {
  pageUrl: "http://localhost:3000/dashboard",
  userIntent: "把按钮改成红色",
  screenshot: null,
  items: [
    {
      index: 1,
      selector: "button.primary",
      xpath: "//button",
      outerHTML: '<button class="primary">Save</button>',
      computedStyle: { backgroundColor: "#3b82f6" },
      annotation: "这里要红色",
      text: "Save",
      boundingBox: { x: 1, y: 2, w: 3, h: 4 },
      framework: { framework: "react", componentName: "SaveButton", filePath: "src/SaveButton.tsx" },
    },
  ],
};

const TURN_ID = "abcdef123456";

describe("review-content", () => {
  let projectDir = "";
  let imagesDir = "";
  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "devtailor-review-"));
    imagesDir = projectImagesDir(projectDir);
  });
  afterEach(() => {
    try {
      fs.rmSync(projectDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  const build = (payload: any = REVIEW_PAYLOAD, opts: Partial<BuildReviewContentOptions> = {}) =>
    buildReviewContent(payload, { turnId: TURN_ID, imagesDir, ...opts });

  it("pushes a notification payload with valid meta and the full prompt text", async () => {
    const { content, meta } = await build(REVIEW_PAYLOAD, { clientId: "tab-1" });
    for (const [key, value] of Object.entries(meta)) {
      assert.match(key, /^[A-Za-z0-9_]+$/);
      assert.strictEqual(typeof value, "string");
    }
    assert.strictEqual(meta.kind, "review");
    assert.match(meta.turn_id, /^[a-f0-9]{12}$/);
    assert.strictEqual(meta.page_url, "http://localhost:3000/dashboard");
    assert.strictEqual(meta.client_id, "tab-1");
    assert.strictEqual(meta.has_images, "false");
    assert.ok(content.includes("http://localhost:3000/dashboard"));
    assert.ok(content.includes("把按钮改成红色"));
    assert.ok(content.includes("button.primary"));
    assert.ok(content.includes("src/SaveButton.tsx"));
  });

  it("keeps the bridge meta keys, and only those", async () => {
    const noImages = await build();
    assert.deepStrictEqual(Object.keys(noImages.meta).sort(), [
      "client_id",
      "has_images",
      "image_count",
      "kind",
      "page_url",
      "reference_count",
      "turn_id",
    ]);
    const withImages = await build({ ...REVIEW_PAYLOAD, screenshots: [TINY_PNG_DATA_URL] });
    assert.deepStrictEqual(Object.keys(withImages.meta).sort(), [
      "client_id",
      "has_images",
      "image_count",
      "image_paths",
      "kind",
      "page_url",
      "reference_count",
      "turn_id",
    ]);
    assert.strictEqual(withImages.meta.client_id, "", "client id defaults to '' like the bridge");
    assert.strictEqual(withImages.meta.turn_id, TURN_ID);
  });

  it("uses the bridge notification method constant", () => {
    assert.strictEqual(CHANNEL_NOTIFICATION_METHOD, "notifications/claude/channel");
  });

  it("content is the buildPrompt text plus a Screenshots section only when there are images", async () => {
    const noImages = await build();
    assert.strictEqual(noImages.content, buildPrompt(REVIEW_PAYLOAD)[0].text);
    assert.ok(!noImages.content.includes("## Screenshots"));

    const withImages = await build({ ...REVIEW_PAYLOAD, screenshots: [TINY_PNG_DATA_URL] });
    const prompt = buildPrompt(REVIEW_PAYLOAD)[0].text;
    assert.ok(withImages.content.startsWith(prompt));
    assert.strictEqual(
      withImages.content.slice(prompt.length),
      "## Screenshots\n- " + path.join(imagesDir, `${TURN_ID}-1.png`) + `\n${SCREENSHOTS_HINT}\n\n`,
    );
  });

  it("writes screenshots under .devtailor/images with controlled names and lists them", async () => {
    const { content, meta } = await build({ ...REVIEW_PAYLOAD, screenshots: [TINY_PNG_DATA_URL] });
    const files = await readdir(imagesDir);
    assert.deepStrictEqual(files, [`${TURN_ID}-1.png`]);
    assert.match(files[0], /^[a-f0-9]{12}-\d+\.png$/);
    const file = path.join(imagesDir, files[0]);
    assert.ok((await stat(file)).size > 0);
    assert.strictEqual((await readFile(file)).subarray(1, 4).toString(), "PNG");
    assert.ok(content.includes(file));
    assert.ok(content.includes("Read tool"));
    assert.strictEqual(meta.has_images, "true");
    assert.strictEqual(meta.image_count, "1");
    assert.strictEqual(meta.image_paths, file);
  });

  it("falls back to the single `screenshot` field when `screenshots` is absent", async () => {
    const { content, meta } = await build({ ...REVIEW_PAYLOAD, screenshots: undefined, screenshot: TINY_PNG_DATA_URL });
    const file = path.join(imagesDir, `${TURN_ID}-1.png`);
    assert.deepStrictEqual(await readdir(imagesDir), [`${TURN_ID}-1.png`]);
    assert.ok(content.includes(file));
    assert.strictEqual(meta.image_count, "1");
    assert.strictEqual(meta.image_paths, file);
    assert.deepStrictEqual(inboundImages({ ...REVIEW_PAYLOAD, screenshot: TINY_PNG_DATA_URL }), [TINY_PNG_DATA_URL]);
    assert.deepStrictEqual(
      inboundImages({ ...REVIEW_PAYLOAD, screenshots: ["a"], screenshot: "b" }),
      ["a"],
      "the screenshots array wins over the single screenshot",
    );
  });

  it("numbers several screenshots in payload order and joins their paths in meta", async () => {
    const { content, meta } = await build({
      ...REVIEW_PAYLOAD,
      screenshots: [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL],
    });
    const one = path.join(imagesDir, `${TURN_ID}-1.png`);
    const two = path.join(imagesDir, `${TURN_ID}-2.png`);
    assert.deepStrictEqual((await readdir(imagesDir)).sort(), [`${TURN_ID}-1.png`, `${TURN_ID}-2.png`]);
    assert.ok(content.includes(`## Screenshots\n- ${one}\n- ${two}\n${SCREENSHOTS_HINT}\n\n`));
    assert.strictEqual(meta.image_count, "2");
    assert.strictEqual(meta.image_paths, `${one},${two}`);
  });

  it("skips oversized and unsupported images and says so in the text", async () => {
    const huge = `data:image/png;base64,${"A".repeat(12 * 1024 * 1024)}`; // ~9MB decoded
    const { content, meta } = await build({
      ...REVIEW_PAYLOAD,
      screenshots: [huge, "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=", TINY_PNG_DATA_URL],
    });
    const files = await readdir(imagesDir);
    assert.deepStrictEqual(files, [`${TURN_ID}-3.png`]);
    assert.match(content, /\(skipped\) screenshot 1: image exceeds 8MB limit/);
    assert.match(content, /\(skipped\) screenshot 2: unsupported image type/);
    assert.strictEqual(meta.image_count, "1");
    assert.strictEqual(meta.image_paths, path.join(imagesDir, `${TURN_ID}-3.png`));
    assert.ok(!content.includes("AAAAAAAAAA"));
  });

  it("reports has_images=false when every image was skipped but still lists the skip reasons", async () => {
    const { content, meta } = await build({
      ...REVIEW_PAYLOAD,
      screenshots: ["not-an-image !!"],
    });
    assert.strictEqual(meta.has_images, "false");
    assert.strictEqual(meta.image_count, "0");
    assert.ok(!("image_paths" in meta), "image_paths is only present when something was written");
    assert.ok(content.includes("## Screenshots\n"));
    assert.ok(content.includes("- (skipped) screenshot 1: not a base64 image\n"));
    assert.ok(!content.includes(SCREENSHOTS_HINT), "no Read-tool hint when nothing was written");
  });

  it("never writes outside the images directory, even with a hostile turn id", async () => {
    const { meta } = await build({ ...REVIEW_PAYLOAD, screenshots: [TINY_PNG_DATA_URL] }, { turnId: "../../evil" });
    const files = await readdir(imagesDir);
    assert.deepStrictEqual(files, ["______evil-1.png"]);
    assert.strictEqual(meta.image_paths, path.join(imagesDir, "______evil-1.png"));
    assert.ok(path.dirname(meta.image_paths!) === path.resolve(imagesDir));
  });

  it("injects the enabled design docs into the content", async () => {
    const { content } = await build(REVIEW_PAYLOAD, {
      designDocPaths: ["/proj/DESIGN.md", "/proj/design/button/DESIGN.md"],
    });
    assert.ok(content.includes("## Design Spec\n- /proj/DESIGN.md\n- /proj/design/button/DESIGN.md\n"));
    assert.ok(content.includes("the project standard wins"));
  });

  it("truncates page_url to 500 chars", async () => {
    const { meta } = await build({ ...REVIEW_PAYLOAD, pageUrl: `http://x/${"a".repeat(900)}` });
    assert.strictEqual(meta.page_url.length, 500);
  });

  it("handles a payload without items or page url", async () => {
    const { content, meta } = await build({ userIntent: "随便看看" });
    assert.strictEqual(meta.page_url, "");
    assert.ok(content.includes("No elements were marked"));
    assert.ok(content.includes("随便看看"));
  });

  it("cleanMeta keeps only identifier keys and stringifies values", () => {
    assert.deepStrictEqual(
      cleanMeta({ ok_key1: "v", "bad-key": "v", "bad key": "v", n: 3 }),
      { ok_key1: "v", n: "3" },
    );
  });

  it("newTurnId matches the bridge turn id format", () => {
    const id = newTurnId();
    assert.match(id, /^[a-f0-9]{12}$/);
    assert.notStrictEqual(newTurnId(), newTurnId());
  });

  describe("reference elements", () => {
    const REF = {
      id: "ref-1",
      url: "https://example.com/pricing",
      title: "Pricing",
      selector: ".plan-card",
      note: "照这个卡片的圆角和阴影",
      styles: { borderRadius: "12px", boxShadow: "0 2px 8px rgba(0,0,0,.2)" },
      html: '<div class="plan-card">Pro</div>',
    };

    it("renders a look-don't-change section separate from the marked elements", async () => {
      const { content, referencesAccepted } = await build({ ...REVIEW_PAYLOAD, references: [REF] });
      assert.strictEqual(referencesAccepted, 1);
      assert.ok(content.includes("## Reference Elements (1 total)"));
      assert.ok(content.includes("LOOK, DO NOT CHANGE"));
      assert.ok(content.includes("https://example.com/pricing"));
      assert.ok(content.includes("照这个卡片的圆角和阴影"));
      assert.ok(content.includes("borderRadius: 12px"));
      // The reference is never counted or listed as a marked element.
      assert.ok(content.includes("## Marked Elements (1 total)"));
      assert.ok(!content.includes("### 1 `.plan-card`"));
    });

    it("writes reference screenshots under their own name, never over the page screenshots", async () => {
      const { content, meta, referencesAccepted } = await build({
        ...REVIEW_PAYLOAD,
        screenshots: [TINY_PNG_DATA_URL],
        references: [{ ...REF, screenshot: TINY_PNG_DATA_URL }],
      });
      assert.strictEqual(referencesAccepted, 1);
      const files = (await readdir(imagesDir)).sort();
      assert.deepStrictEqual(files, [`${TURN_ID}-1.png`, `${TURN_ID}-ref-1.png`]);
      assert.ok(content.includes(path.join(imagesDir, `${TURN_ID}-ref-1.png`)));
      // Page screenshot accounting is untouched by the reference image.
      assert.strictEqual(meta.image_count, "1");
      assert.strictEqual(meta.reference_count, "1");
    });

    it("keeps a reference whose screenshot cannot be saved, without an image line", async () => {
      const { content, referencesAccepted } = await build({
        ...REVIEW_PAYLOAD,
        references: [{ ...REF, screenshot: "not-an-image !!" }],
      });
      assert.strictEqual(referencesAccepted, 1);
      assert.ok(content.includes("## Reference Elements (1 total)"));
      assert.ok(!content.includes("- **Screenshot**:"));
    });

    it("counts only usable references, so a malformed one is not acknowledged as accepted", async () => {
      const { referencesAccepted, meta } = await build({
        ...REVIEW_PAYLOAD,
        references: [REF, null, "nope", {}, 42],
      });
      assert.strictEqual(referencesAccepted, 1);
      assert.strictEqual(meta.reference_count, "1");
    });

    it("adds no reference section when there are none", async () => {
      const plain = await build(REVIEW_PAYLOAD);
      assert.strictEqual(plain.referencesAccepted, 0);
      assert.ok(!plain.content.includes("## Reference Elements"));
      const empty = await build({ ...REVIEW_PAYLOAD, references: [] });
      assert.ok(!empty.content.includes("## Reference Elements"));
    });

    it("supports a review that carries references only", async () => {
      const { content, referencesAccepted } = await build({ pageUrl: "http://localhost:3000/", references: [REF] });
      assert.strictEqual(referencesAccepted, 1);
      assert.ok(content.includes("No elements were marked"));
      assert.ok(content.includes("## Reference Elements (1 total)"));
    });
  });
});
