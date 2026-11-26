import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createDevTailorPlugin, type DevTailorPlugin } from "./plugin.js";
import { rawRequest, TEST_EXTENSION_ORIGIN } from "./test-helpers.js";
import type { HubAPI } from "../../types.js";

let plugin: DevTailorPlugin;
let port = 0;
let dir = "";

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "devtailor-global-data-"));
  plugin = createDevTailorPlugin({ port: 0, dataDir: dir, resolveInstance: () => ({ instanceId: "inst-test" }) });
  await plugin.start({ pushMessage: () => {}, getState: () => undefined, setState: () => {}, log: () => {}, reportReady: () => {} } as unknown as HubAPI);
  port = plugin.server!.listeningPort;
});

afterEach(async () => { await plugin.stop(); rmSync(dir, { recursive: true, force: true }); });

const call = (method: string, path: string, body?: unknown, project?: string) => rawRequest(port, {
  method, path, body, headers: { Host: `127.0.0.1:${port}`, Origin: TEST_EXTENSION_ORIGIN, ...(project ? { "X-DevTailor-Project": project } : {}) },
});

describe("legacy project identifiers are ignored", () => {
  it("shares sessions and element targets across body/query/header projectId values", async () => {
    const session = (await call("POST", "/new-session", { clientId: "tab", projectId: "old-a" }, "old-b")).json();
    const list = (await call("GET", "/sessions?projectId=old-c", undefined, "old-d")).json();
    expect(list.sessions.map((x: any) => x.sessionId)).toContain(session.sessionId);

    await call("POST", "/element-targets", { name: "button", selector: "#button", projectId: "old-a" });
    const targets = (await call("GET", "/element-targets?projectId=old-c", undefined, "old-d")).json().targets;
    expect(targets.map((x: any) => x.name)).toEqual(["button"]);
  });
});
