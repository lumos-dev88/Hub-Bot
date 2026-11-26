import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createDevTailorPlugin, type DevTailorPlugin } from "./plugin.js";
import { openSse, rawRequest, TEST_EXTENSION_ORIGIN } from "./test-helpers.js";
import { getInstances } from "../../instance-manager.js";
import type { ConnectedInstance, HubAPI, InboundMessage } from "../../types.js";

let plugin: DevTailorPlugin;
let port = 0;
let dataDir = "";
let pushed: InboundMessage[] = [];
const streams: Array<{ close(): void }> = [];

function addInstance(id: string, name: string, active: number): void {
  getInstances().set(id, {
    id, projectName: name, lastActiveAt: active, connectedAt: new Date(active).toISOString(), isChannel: true,
    ws: {} as ConnectedInstance["ws"], send: () => 1, close() {},
  } as ConnectedInstance);
}

beforeEach(async () => {
  getInstances().clear();
  pushed = [];
  dataDir = mkdtempSync(join(tmpdir(), "devtailor-instance-routing-"));
  plugin = createDevTailorPlugin({ port: 0, dataDir });
  await plugin.start({
    pushMessage: (m: InboundMessage) => pushed.push(m), getState: () => undefined, setState: () => {},
    log: () => {}, logError: () => {}, reportReady: () => {}, reportFailed: () => {},
  } as unknown as HubAPI);
  port = plugin.server!.listeningPort;
});

afterEach(async () => {
  for (const stream of streams.splice(0)) stream.close();
  await plugin.stop();
  getInstances().clear();
  rmSync(dataDir, { recursive: true, force: true });
});

const request = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => rawRequest(port, {
  method, path, body, headers: { Host: `127.0.0.1:${port}`, Origin: TEST_EXTENSION_ORIGIN, ...headers },
});

async function connect(clientId: string) {
  const stream = await openSse(port, clientId, { Origin: TEST_EXTENSION_ORIGIN });
  await stream.next();
  streams.push(stream);
  return stream;
}

async function review(clientId: string, body: Record<string, unknown> = {}, path = "/review", headers: Record<string, string> = {}) {
  return request("POST", path, { type: "review", clientId, payload: { pageUrl: "http://x", userIntent: "review" }, ...body }, headers);
}

describe("global instance routing", () => {
  it("trusted health lists subscribed instances newest-first with distinct human names", async () => {
    addInstance("forge-one-111111", "same", 10);
    addInstance("forge-two-222222", "same", 20);
    addInstance("forge-three", "other", 15);
    const health = (await request("GET", "/health")).json();
    expect(health.instances.map((x: any) => x.instanceId)).toEqual(["forge-two-222222", "forge-three", "forge-one-111111"]);
    expect(health.defaultInstanceId).toBe("forge-two-222222");
    expect(health.instances[0].name).toContain("222222");
    expect(health.instances[2].name).toContain("111111");
    expect(health.projectId).toBeUndefined();
    expect(health.projects).toBeUndefined();
    const bare = await rawRequest(port, { path: "/health", headers: { Host: `127.0.0.1:${port}` } });
    expect(Object.keys(bare.json()).sort()).toEqual(["ok", "protocolVersion"]);
  });

  it("uses body > query > header, defaults to newest, and ignores invalid values", async () => {
    addInstance("forge-a", "a", 10);
    addInstance("forge-b", "b", 20);
    await connect("tab");
    expect((await review("tab", { instanceId: "forge-a" }, "/review?instanceId=forge-b", { "X-DevTailor-Instance": "forge-b" })).status).toBe(202);
    expect(pushed.at(-1)?.targetInstanceId).toBe("forge-a");
    expect((await review("tab", {}, "/review?instanceId=forge-b", { "X-DevTailor-Instance": "forge-a" })).status).toBe(202);
    expect(pushed.at(-1)?.targetInstanceId).toBe("forge-b");
    expect((await review("tab", {}, "/review", { "X-DevTailor-Instance": "forge-a" })).status).toBe(202);
    expect(pushed.at(-1)?.targetInstanceId).toBe("forge-a");
    getInstances().get("forge-b")!.lastActiveAt = Date.now() + 1000;
    expect((await review("tab", { instanceId: "bad id!" })).status).toBe(202);
    expect(pushed.at(-1)?.targetInstanceId).toBe("forge-b");
  });

  it("returns instance_offline without falling back, while no instances remains no_claude_instance", async () => {
    addInstance("forge-a", "a", 10);
    const stream = await connect("tab");
    const seen: any[] = [];
    stream.onMessage(m => seen.push(m));
    const offline = await review("tab", { instanceId: "forge-missing" });
    expect(offline.status).toBe(503);
    expect(offline.json().code).toBe("instance_offline");
    expect(pushed).toHaveLength(0);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(seen.some(x => x.type === "error" && x.code === "instance_offline")).toBe(true);
    getInstances().clear();
    const none = await review("tab");
    expect(none.status).toBe(503);
    expect(none.json().code).toBe("no_claude_instance");
  });

  it("cancel stays pinned to the instance that received that client's latest review", async () => {
    addInstance("forge-a", "a", 20);
    addInstance("forge-b", "b", 10);
    await connect("tab");
    expect((await review("tab", { instanceId: "forge-b" })).status).toBe(202);
    getInstances().get("forge-a")!.lastActiveAt = Date.now() + 5000;
    const canceled = await request("POST", "/cancel", { clientId: "tab" });
    expect(canceled.status).toBe(200);
    expect(pushed.at(-1)?.raw.kind).toBe("cancel");
    expect(pushed.at(-1)?.targetInstanceId).toBe("forge-b");
  });

  it("CORS allows X-DevTailor-Instance", async () => {
    const response = await request("OPTIONS", "/review");
    expect(String(response.headers["access-control-allow-headers"])).toMatch(/X-DevTailor-Instance/i);
  });
});
