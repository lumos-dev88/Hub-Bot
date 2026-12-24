/**
 * inbound-images — ported from the "screenshots" cases of the DevTailor bridge
 * `src/claude-channel-session.test.ts` (file layout, size/format whitelist,
 * name sanitizing) plus the `saveInboundImages` loop. Uses a temp directory.
 */
import { afterEach, beforeEach, describe, it } from "bun:test";
import assert from "node:assert";
import { readdir, readFile, stat } from "node:fs/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  MAX_IMAGE_BYTES,
  parseImageInput,
  projectImagesDir,
  safeFileBase,
  saveInboundImage,
  saveInboundImages,
} from "./inbound-images.js";

/** 1x1 transparent PNG. */
const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

describe("inbound-images", () => {
  let dir = "";
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "devtailor-inbound-"));
  });
  afterEach(() => {
    // Best effort: never fail a test because of cleanup.
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  const sub = () => path.join(dir, ".devtailor", "images");

  it("writes <dir>/<turnId>-<n>.<ext> with a real PNG body", async () => {
    const images = [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL];
    const { paths, notes } = await saveInboundImages(images, { dir: sub(), turnId: "abcdef123456" });
    assert.deepStrictEqual(notes, []);
    assert.deepStrictEqual(paths, [
      path.join(sub(), "abcdef123456-1.png"),
      path.join(sub(), "abcdef123456-2.png"),
    ]);
    const files = await readdir(sub());
    assert.deepStrictEqual(files.sort(), ["abcdef123456-1.png", "abcdef123456-2.png"]);
    const file = paths[0];
    assert.ok((await stat(file)).size > 0);
    assert.strictEqual((await readFile(file)).subarray(1, 4).toString(), "PNG");
  });

  it("skips oversized and unsupported images and says so", async () => {
    const huge = `data:image/png;base64,${"A".repeat(12 * 1024 * 1024)}`; // ~9MB decoded
    const { paths, notes } = await saveInboundImages(
      [huge, "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=", TINY_PNG_DATA_URL],
      { dir: sub(), turnId: "abcdef123456" },
    );
    assert.deepStrictEqual(await readdir(sub()), ["abcdef123456-3.png"]);
    assert.deepStrictEqual(notes, [
      "screenshot 1: image exceeds 8MB limit",
      "screenshot 2: unsupported image type image/svg+xml",
    ]);
    assert.deepStrictEqual(paths, [path.join(sub(), "abcdef123456-3.png")]);
  });

  it("never lets a file name escape the images directory", async () => {
    assert.strictEqual(safeFileBase("../../etc/passwd"), "______etc_passwd");
    const saved = await saveInboundImage(sub(), "../../evil", TINY_PNG_DATA_URL);
    assert.ok(saved.ok);
    if (saved.ok) assert.strictEqual(saved.path, path.join(sub(), "______evil.png"));
  });

  it("sanitizes the turn id so it cannot traverse either", async () => {
    const { paths } = await saveInboundImages([TINY_PNG_DATA_URL], { dir: sub(), turnId: "../x/y" });
    // `[^A-Za-z0-9_-]` is replaced one-for-one, so dots and slashes become underscores.
    assert.deepStrictEqual(paths, [path.join(sub(), "___x_y-1.png")]);
    assert.deepStrictEqual(await readdir(sub()), ["___x_y-1.png"]);
  });

  it("rejects non-image inputs with a reason instead of throwing", async () => {
    const { paths, notes } = await saveInboundImages(
      ["not-an-image !!", null, undefined, 42, ""],
      { dir: sub(), turnId: "abcdef123456" },
    );
    assert.deepStrictEqual(paths, []);
    assert.deepStrictEqual(notes, [
      "screenshot 1: not a base64 image",
      "screenshot 2: not a base64 image",
      "screenshot 3: not a base64 image",
      "screenshot 4: not a base64 image",
      "screenshot 5: not a base64 image",
    ]);
    assert.ok(!fs.existsSync(sub()), "nothing is written when every image is rejected");
  });

  it("handles an empty image list", async () => {
    const { paths, notes } = await saveInboundImages([], { dir: sub(), turnId: "abcdef123456" });
    assert.deepStrictEqual(paths, []);
    assert.deepStrictEqual(notes, []);
  });

  it("maps the whitelisted mime types to their extensions", async () => {
    const body = TINY_PNG_DATA_URL.split(",")[1];
    const { paths, notes } = await saveInboundImages(
      [
        `data:image/jpeg;base64,${body}`,
        `data:image/jpg;base64,${body}`,
        `data:image/webp;base64,${body}`,
        `data:image/gif;base64,${body}`,
        body, // bare base64 is assumed PNG
      ],
      { dir: sub(), turnId: "t" },
    );
    assert.deepStrictEqual(notes, []);
    assert.deepStrictEqual(
      paths.map((p) => path.basename(p)),
      ["t-1.jpg", "t-2.jpg", "t-3.webp", "t-4.gif", "t-5.png"],
    );
  });

  it("rejects an empty body and a body above the 8MB cap", async () => {
    const empty = await saveInboundImage(sub(), "e", "data:image/png;base64,");
    assert.deepStrictEqual(empty, { ok: false, reason: "empty image" });
    // Valid base64 padding so the decoder, not the regex, is what rejects/pre-boards it.
    const justOver = Buffer.alloc(MAX_IMAGE_BYTES + 1, 1).toString("base64");
    const tooBig = await saveInboundImage(sub(), "b", `data:image/png;base64,${justOver}`);
    assert.ok(!tooBig.ok);
    if (!tooBig.ok) assert.match(tooBig.reason, /exceeds 8MB limit/);
    assert.strictEqual(MAX_IMAGE_BYTES, 8 * 1024 * 1024);
  });

  it("accepts an image just under the 8MB boundary", async () => {
    // The bridge's cheap base64 size estimate rounds up by up to 2 bytes, so an
    // image a few bytes below the cap is the largest one that gets through.
    const underCap = Buffer.alloc(MAX_IMAGE_BYTES - 3, 7).toString("base64");
    const saved = await saveInboundImage(sub(), "cap", `data:image/png;base64,${underCap}`);
    assert.ok(saved.ok);
    if (saved.ok) {
      assert.strictEqual(saved.bytes, MAX_IMAGE_BYTES - 3);
      assert.strictEqual((await stat(saved.path)).size, MAX_IMAGE_BYTES - 3);
    }
    // Documented bridge quirk: exactly 8MB of payload is already "over" for the pre-check.
    const atCap = Buffer.alloc(MAX_IMAGE_BYTES, 7).toString("base64");
    const rejected = await saveInboundImage(sub(), "cap2", `data:image/png;base64,${atCap}`);
    assert.deepStrictEqual(rejected, { ok: false, reason: "image exceeds 8MB limit" });
  });

  it("parses data URLs and bare base64, rejecting anything else", () => {
    assert.deepStrictEqual(parseImageInput("data:image/PNG;base64,AAA"), { mimeType: "image/png", base64: "AAA" });
    assert.deepStrictEqual(parseImageInput("AAAA"), { mimeType: "image/png", base64: "AAAA" });
    assert.strictEqual(parseImageInput("data:image/png,AAA"), null);
    assert.strictEqual(parseImageInput(""), null);
    assert.strictEqual(parseImageInput(null), null);
  });

  it("keeps the bridge images directory layout", () => {
    assert.strictEqual(projectImagesDir("/proj"), path.join(path.resolve("/proj"), ".devtailor", "images"));
  });
});
