/**
 * DevTailorGateway — end-to-end lifecycle, EADDRINUSE graceful skip, lock enforcement,
 * mounted `/element-targets` + `/design-docs`, screenshot persistence, and paired Bot `/review`
 * prompt + design-spec injection.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import net from "node:net";
import { realpathSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DevTailorGateway,
  getActiveDevTailorGateway,
  designProjectSegment,
  saveDataImage,
} from "./index.js";
import type { BotReviewInput } from "./index.js";
import { nextOfType, openSse, rawRequest, TEST_EXTENSION_ORIGIN } from "./test-helpers.js";

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const TOKEN = "dtk_gateway_token";
const BOT = {
  botId: "bot-gw",
  tokenId: "dev-gw01",
  label: "MacBook Pro",
  botName: "GatewayBot",
};

let dataDir = "";
let locked = false;
let gateway: DevTailorGateway | null = null;
let port = 0;
let receivedReviews: BotReviewInput[] = [];
const streams: Array<{ close: () => void }> = [];

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "devtailor-gateway-"));
  locked = false;
  receivedReviews = [];
  gateway = new DevTailorGateway({
    dataDir,
    port: 0,
    host: "127.0.0.1",
    allowLan: false,
    isLocked: () => locked,
    exchangePairCode: (code, deviceLabel) =>
      code === "654321"
        ? { botId: BOT.botId, botToken: TOKEN, tokenId: BOT.tokenId, botName: deviceLabel || BOT.botName }
        : null,
    verifyBotToken: (token) => (token === TOKEN ? BOT : null),
    getBotHistory: (botId) => ({ botId, botName: BOT.botName, messages: [] }),
    onBotReview: async (rev) => {
      receivedReviews.push(rev);
    },
  });
  const started = await gateway.start();
  expect(started.started).toBe(true);
  port = started.port;
});

afterEach(async () => {
  for (const s of streams.splice(0)) s.close();
  if (gateway) {
    await gateway.stop();
    gateway = null;
  }
  await rm(dataDir, { recursive: true, force: true });
});

const call = (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) =>
  rawRequest(port, {
    method,
    path,
    headers: {
      Host: `127.0.0.1:${port}`,
      Origin: TEST_EXTENSION_ORIGIN,
      "X-DevTailor-Token": TOKEN,
      ...extra,
    },
    body,
  });

describe("DevTailorGateway lifecycle & lock guard", () => {
  it("exposes server, designDocs, and active gateway singleton until stop()", async () => {
    expect(gateway!.server).not.toBeNull();
    expect(gateway!.designDocs).not.toBeNull();
    expect(getActiveDevTailorGateway()).toBe(gateway);

    // Mounts /element-targets as well as /design-docs
    const savedTarget = await call("POST", "/element-targets", { name: "primary-btn", selector: "button.primary" });
    expect(savedTarget.status).toBe(200);
    const listedTargets = await call("GET", "/element-targets");
    expect(listedTargets.status).toBe(200);
    expect(listedTargets.json().targets).toHaveLength(1);

    await gateway!.stop();
    expect(gateway!.server).toBeNull();
    expect(gateway!.designDocs).toBeNull();
    expect(getActiveDevTailorGateway()).toBeNull();
  });

  it("returns { started: false, skippedReason } without crashing when port is EADDRINUSE", async () => {
    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", r));
    const takenPort = (blocker.address() as net.AddressInfo).port;
    const otherDir = await mkdtemp(join(tmpdir(), "devtailor-gateway-inuse-"));
    try {
      const gw2 = new DevTailorGateway({
        dataDir: otherDir,
        port: takenPort,
        host: "127.0.0.1",
        exchangePairCode: () => null,
        verifyBotToken: () => null,
        getBotHistory: (botId) => ({ botId, botName: botId, messages: [] }),
        onBotReview: async () => {},
      });
      const res = await gw2.start();
      expect(res.started).toBe(false);
      expect(res.port).toBe(takenPort);
      expect(res.skippedReason).toContain(String(takenPort));
      expect(gw2.server).toBeNull();
      expect(gw2.designDocs).toBeNull();
    } finally {
      blocker.close();
      await rm(otherDir, { recursive: true, force: true });
    }
  });

  it("blocks browserTools() with HUB_LOCKED when isLocked() is true, and runs when unlocked", async () => {
    const tools = gateway!.browserTools();
    expect(tools.list().length).toBe(20);

    locked = true;
    const blocked = await tools.call("list_devices", {});
    expect(blocked.isError).toBe(true);
    const blockedBody = JSON.parse(blocked.content[0].text);
    expect(blockedBody.error.code).toBe("HUB_LOCKED");

    locked = false;
    const ok = await tools.call("list_devices", {});
    expect(ok.isError).toBeUndefined();
    expect(JSON.parse(ok.content[0].text).ok).toBe(true);

    await gateway!.stop();
    const stopped = await tools.call("reload_page", {});
    expect(stopped.isError).toBe(true);
    expect(stopped.content[0].text).toContain("not running");
  });

  it("validates and writes data-URL screenshots via saveDataImage", async () => {
    const imgTestDir = join(dataDir, "images-unit");
    expect(saveDataImage("data:text/plain;base64,AAAA", imgTestDir).ok).toBe(false);
    expect(saveDataImage("data:image/svg+xml;base64,AAAA", imgTestDir).ok).toBe(false);
    const saved = saveDataImage(TINY_PNG_DATA_URL, imgTestDir);
    expect(saved.ok).toBe(true);
    if (saved.ok) {
      expect(saved.path.startsWith(realpathSync(imgTestDir))).toBe(true);
      expect(saved.path.endsWith(".png")).toBe(true);
    }
  });
});

describe("DevTailorGateway paired /review prompt, screenshots & design specs", () => {
  const imagesDir = () => join(dataDir, "images");
  const designDir = () => join(realpathSync(dataDir), "design", designProjectSegment());

  async function postReview(payload: Record<string, unknown>) {
    const clientId = `tab_${streams.length + 1}`;
    const sse = await openSse(port, clientId, { Origin: TEST_EXTENSION_ORIGIN }, TOKEN);
    streams.push(sse);
    await nextOfType(sse, "connected");

    const before = receivedReviews.length;
    const res = await call("POST", "/review", { type: "review", clientId, payload });
    expect(res.status).toBe(202);
    // Allow async review handler dispatch
    for (let i = 0; i < 20 && receivedReviews.length === before; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(receivedReviews.length).toBe(before + 1);
    return { review: receivedReviews[receivedReviews.length - 1]!, turnId: res.json().turnId as string };
  }

  it("builds full prompt with marked elements, writes screenshots, and injects enabled DESIGN.md paths", async () => {
    const createdDoc = await call("POST", "/design-docs", {
      name: "DESIGN.md",
      content: "# Design\n主色 #2563eb",
    });
    expect(createdDoc.status).toBe(200);
    const docId = createdDoc.json().doc.id as string;
    const designFile = join(designDir(), `${docId}.md`);

    const { review, turnId } = await postReview({
      pageUrl: "http://localhost:3000/dashboard",
      userIntent: "按规范调整主按钮",
      screenshots: [TINY_PNG_DATA_URL],
      items: [
        {
          index: 1,
          selector: "button.primary",
          xpath: "//button[1]",
          outerHTML: '<button class="primary">Save</button>',
          computedStyle: { backgroundColor: "#3b82f6" },
          annotation: "主操作按钮",
          text: "Save",
          boundingBox: { x: 10, y: 20, w: 100, h: 40 },
          framework: { framework: "react", componentName: "SaveButton", filePath: "src/SaveButton.tsx" },
        },
      ],
    });

    const shotFiles = await readdir(imagesDir());
    expect(shotFiles).toEqual([`${turnId}-1.png`]);
    const shotPath = join(imagesDir(), `${turnId}-1.png`);
    expect((await stat(shotPath)).size).toBeGreaterThan(0);
    expect((await readFile(shotPath)).subarray(1, 4).toString()).toBe("PNG");

    expect(review.content).toContain("## Source Device");
    expect(review.content).toContain("MacBook Pro (dev-gw01)");
    expect(review.content).toContain("## Marked Elements (1 total)");
    expect(review.content).toContain("button.primary");
    expect(review.content).toContain("src/SaveButton.tsx");
    expect(review.content).toContain("## Screenshots");
    expect(review.content).toContain(shotPath);
    expect(review.content).toContain("## Design Spec");
    expect(review.content).toContain(designFile);

    // Disable the design doc -> omitted on next review
    const toggled = await call("POST", "/design-docs/toggle", { id: docId, enabled: false });
    expect(toggled.status).toBe(200);
    const second = await postReview({ pageUrl: "http://localhost:3000/dashboard", userIntent: "再看一眼" });
    expect(second.review.content).not.toContain("## Design Spec");
    expect(second.review.content).not.toContain(designFile);
  });
});
