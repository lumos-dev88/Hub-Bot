/**
 * Task F wiring: what a `/review` actually hands to Claude, and the design-spec routes that
 * feed it.
 *
 * Harness mirrors `phase2.test.ts` / `project-channel.test.ts`: a real `DevTailorPlugin` +
 * `DevTailorServer` on a random port, a temp data dir (no `~/.forge-hub`; the `test-setup.ts`
 * preload redirects it anyway) and a fake Hub that just records the pushed InboundMessages.
 *
 * Covered here (end to end, through HTTP + the plugin):
 *  - the full `buildPrompt` text (`## Marked Elements (n total)`, selector, outerHTML);
 *  - screenshots really land in `<dataDir>/images` and are listed under `## Screenshots`
 *    (the same keys reach the notification meta);
 *  - enabled design specs are injected as absolute paths in `## Design Spec`, disabled ones are
 *    not, and another project's spec never leaks in;
 *  - a review with only a sentence (no items) still works;
 *  - GET/POST `/design-docs` are reachable on the real server and behind the guard.
 *
 * Run: bun test hub-server/channels/devtailor/review-wiring.test.ts
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { createDevTailorPlugin } from "./plugin.js";
import type { DevTailorPlugin } from "./plugin.js";
import { openSse, rawRequest, TEST_EXTENSION_ORIGIN } from "./test-helpers.js";
import { loadChannelState, saveChannelState } from "../../state.js";
import { designProjectSegment } from "./design-docs.js";
import type { HubAPI, InboundMessage } from "../../types.js";

/** 1x1 transparent PNG. */
const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function mockHub() {
  const pushed: InboundMessage[] = [];
  const hub = {
    pushMessage: (m: InboundMessage) => pushed.push(m),
    getState: (k: string) => loadChannelState("devtailor", k),
    setState: (k: string, v: unknown) => saveChannelState("devtailor", k, v),
    log: () => {},
    logError: () => {},
    reportReady: () => {},
    reportFailed: () => {},
  } as unknown as HubAPI;
  return { hub, pushed };
}

let dataDir = "";
let plugin: DevTailorPlugin;
let port = 0;
let pushed: InboundMessage[];
const streams: Array<{ close: () => void }> = [];
let seq = 0;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "devtailor-review-wiring-"));
  const h = mockHub();
  pushed = h.pushed;
  plugin = createDevTailorPlugin({ port: 0, dataDir, hasOnlineInstance: () => true });
  await plugin.start(h.hub);
  port = plugin.server!.listeningPort;
});

afterEach(async () => {
  for (const s of streams.splice(0)) s.close();
  await plugin.stop();
  await rm(dataDir, { recursive: true, force: true });
});

const call = (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) =>
  rawRequest(port, {
    method,
    path,
    headers: { Host: `127.0.0.1:${port}`, Origin: TEST_EXTENSION_ORIGIN, ...extra },
    body,
  });

/**
 * Opens a fresh SSE client (a turn of an already-busy client would queue instead of notifying)
 * and posts one review. Returns the pushed review message and the accepted turn id.
 */
async function review(
  payload: Record<string, unknown>,
  projectId?: string,
): Promise<{ message: InboundMessage; turnId: string }> {
  const clientId = `tab_${++seq}`;
  const sse = await openSse(port, clientId);
  streams.push(sse);
  await sse.next(); // connected
  const before = pushed.length;
  const res = await call("POST", "/review", {
    type: "review",
    clientId,
    ...(projectId ? { projectId } : {}),
    payload,
  });
  expect(res.status).toBe(202);
  expect(pushed.length).toBe(before + 1);
  return { message: pushed[pushed.length - 1], turnId: res.json().turnId };
}

const imagesDir = () => join(dataDir, "images");
/** `<realpath(dataDir)>/design/<segment>`: design-docs resolves its root through realpath. */
const designDir = (projectId: string) =>
  join(realpathSync(dataDir), "design", designProjectSegment(projectId));

describe("/review content wiring", () => {
  it("hands Claude the full prompt: marked elements with selector and outerHTML", async () => {
    const { message, turnId } = await review({
      pageUrl: "http://localhost:3000/dashboard",
      userIntent: "把这两个按钮改成红色",
      items: [
        {
          index: 1,
          selector: "button.primary",
          xpath: "//button[1]",
          outerHTML: '<button class="primary">Save</button>',
          computedStyle: { backgroundColor: "#3b82f6" },
          annotation: "这里是主按钮",
          text: "Save",
          boundingBox: { x: 10, y: 20, w: 100, h: 40 },
          framework: { framework: "react", componentName: "SaveButton", filePath: "src/SaveButton.tsx" },
        },
        {
          index: 2,
          selector: "#cancel",
          xpath: "//button[2]",
          outerHTML: '<button id="cancel">Cancel</button>',
          computedStyle: {},
          annotation: "",
          text: "Cancel",
          boundingBox: null,
          framework: null,
        },
      ],
    });

    const content = message.content;
    expect(content).toContain("## Marked Elements (2 total)");
    expect(content).toContain("button.primary");
    expect(content).toContain("#cancel");
    expect(content).toContain('<button class="primary">Save</button>');
    expect(content).toContain('<button id="cancel">Cancel</button>');
    expect(content).toContain("把这两个按钮改成红色");
    expect(content).toContain("src/SaveButton.tsx");
    // no screenshots and no design specs -> neither section exists
    expect(content).not.toContain("## Screenshots");
    expect(content).not.toContain("## Design Spec");

    // notification meta keeps review-content's own keys, and the base ones agree
    expect(message.content).toBe(content);
    expect(message.raw.kind).toBe("review");
    expect(message.raw.turn_id).toBe(turnId);
    expect(message.raw.client_id).toBe(`tab_${seq}`);
    expect(message.raw.page_url).toBe("http://localhost:3000/dashboard");
    expect(message.raw.has_images).toBe("false");
    expect(message.raw.image_count).toBe("0");
    expect("image_paths" in message.raw).toBe(false);
  });

  it("writes a screenshot into <dataDir>/images and lists it under ## Screenshots", async () => {
    const { message, turnId } = await review({
      pageUrl: "http://localhost:3000/x",
      userIntent: "看看现在的样子",
      items: [],
      screenshots: [TINY_PNG_DATA_URL],
    });

    const files = await readdir(imagesDir());
    expect(files).toEqual([`${turnId}-1.png`]);
    const file = join(imagesDir(), `${turnId}-1.png`);
    expect((await stat(file)).size).toBeGreaterThan(0);
    expect((await readFile(file)).subarray(1, 4).toString()).toBe("PNG");

    expect(message.content).toContain("## Screenshots");
    expect(message.content).toContain(file);
    expect(message.content).toContain("Read tool");
    expect(message.raw.has_images).toBe("true");
    expect(message.raw.image_count).toBe("1");
    expect(message.raw.image_paths).toBe(file);
  });

  it("injects an enabled design spec as an absolute path, and drops it once disabled", async () => {
    const projectId = "proj-spec";
    const created = await call("POST", "/design-docs", {
      projectId,
      name: "DESIGN.md",
      content: "# Design\n主色 #123456",
    });
    expect(created.status).toBe(200);
    const docId = created.json().doc.id;
    const file = join(designDir(projectId), `${docId}.md`);

    const enabled = await review({ pageUrl: "http://x/", userIntent: "按设计规范改", items: [] }, projectId);
    expect(enabled.message.content).toContain("## Design Spec");
    expect(enabled.message.content).toContain(file);
    expect(enabled.message.content).toContain("the project standard wins");

    const off = await call("POST", "/design-docs/toggle", { projectId, id: docId, enabled: false });
    expect(off.status).toBe(200);
    expect(off.json().doc.enabled).toBe(false);

    const disabled = await review({ pageUrl: "http://x/", userIntent: "按设计规范改", items: [] }, projectId);
    expect(disabled.message.content).not.toContain("## Design Spec");
    expect(disabled.message.content).not.toContain(file);
  });

  it("never leaks another project's design spec into the prompt", async () => {
    const mine = await call("POST", "/design-docs", { projectId: "proj-mine", name: "M.md", content: "# Mine" });
    const other = await call("POST", "/design-docs", { projectId: "proj-other", name: "O.md", content: "# Other" });
    const myFile = join(designDir("proj-mine"), `${mine.json().doc.id}.md`);
    const otherFile = join(designDir("proj-other"), `${other.json().doc.id}.md`);

    const { message } = await review({ pageUrl: "http://x/", userIntent: "hi", items: [] }, "proj-mine");
    expect(message.content).toContain(myFile);
    expect(message.content).not.toContain(otherFile);
    expect(message.content).not.toContain(designDir("proj-other"));
  });

  it("works with only a sentence: no items -> the 'no elements' hint instead of a section", async () => {
    const { message } = await review({ pageUrl: "http://x/", userIntent: "这个页面整体太挤了" });
    expect(message.content).toContain("## User Intent");
    expect(message.content).toContain("这个页面整体太挤了");
    expect(message.content).toContain("No elements were marked");
    expect(message.content).not.toContain("## Marked Elements (");
    expect(message.content).not.toContain("## Screenshots");
  });
});

describe("/design-docs routes on the real server", () => {
  it("GET lists, POST adds — reachable only through the guard", async () => {
    const empty = await call("GET", "/design-docs?projectId=proj-route");
    expect(empty.status).toBe(200);
    expect(empty.json().docs).toEqual([]);

    const added = await call("POST", "/design-docs", { projectId: "proj-route", name: "A.md", content: "# A" });
    expect(added.status).toBe(200);
    expect(added.json().doc.enabled).toBe(true);

    const listed = await call("GET", "/design-docs?projectId=proj-route");
    expect(listed.json().docs.map((d: any) => d.id)).toEqual([added.json().doc.id]);
    expect(listed.json().enabledPaths).toEqual([join(designDir("proj-route"), `${added.json().doc.id}.md`)]);
    // the very same instance the prompt builder reads
    expect(plugin.designDocs!.getEnabledDesignDocPaths("proj-route")).toEqual(listed.json().enabledPaths);

    // a page Origin is refused by the guard (nothing about design docs is public)
    const denied = await rawRequest(port, {
      path: "/design-docs",
      headers: { Host: `127.0.0.1:${port}`, Origin: "https://evil.example" },
    });
    expect(denied.status).toBe(403);
    // …and without an extension Origin / client header too
    const bare = await rawRequest(port, { path: "/design-docs", headers: { Host: `127.0.0.1:${port}` } });
    expect(bare.status).toBe(403);
  });

  it("accepts the extension Origin as well as the client header", async () => {
    const viaOrigin = await call("GET", "/design-docs?projectId=proj-h", undefined, {
      "X-DevTailor-Project": "proj-h",
    });
    expect(viaOrigin.status).toBe(200);
    const viaClient = await rawRequest(port, {
      path: "/design-docs?projectId=proj-h",
      headers: { Host: `127.0.0.1:${port}`, "X-DevTailor-Client": "abcdefghijklmnopabcdefghijklmnop" },
    });
    expect(viaClient.status).toBe(200);
    expect(viaClient.json().docs).toEqual([]);
  });

  it("is gone after plugin stop (no server, no mount)", async () => {
    await plugin.stop();
    expect(plugin.server).toBeNull();
    expect(plugin.designDocs).toBeNull();
  });
});
