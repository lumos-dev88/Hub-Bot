/**
 * Ported from devtailor-bridge `test/agent-status-route.test.ts` (node:test -> bun:test):
 * every route case kept, none dropped.
 *
 * The Bridge test drove a real `WSServer`; the Hub splits the same behaviour in two
 * (guard + service) and the `server.ts` wiring is deliberately not part of this
 * change, so the route cases run against the exact structure the wiring will use:
 * `guardRequest()` first, then the `/agent-status` branch calling
 * `service.handleRequest()` *before* any CORS plumbing (as the Bridge does).
 *
 * Random free port + temp dirs only; nothing here reads or writes ~/.forge-hub.
 */
import { describe, it, beforeAll, afterAll, afterEach } from "bun:test";
import assert from "node:assert";
import http from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AGENT_HOOK_TOKEN_FILE, AGENT_STATUS_MAX_BODY_BYTES, AGENT_STATUS_PATH, createAgentStatusService } from "./agent-status-service.js";
import type { AgentStatusEventMessage, AgentStatusService } from "./agent-status-service.js";
import { guardRequest } from "./guard.js";
import { rawRequest, TEST_EXTENSION_ORIGIN } from "./test-helpers.js";

const TOKEN_PATTERN = /^[a-f0-9]{32}$/;

async function readToken(dataDir: string): Promise<string> {
  return (await readFile(join(dataDir, AGENT_HOOK_TOKEN_FILE), "utf8")).trim();
}

function mode(path: string): Promise<number> {
  return stat(path).then((s) => s.mode & 0o777);
}

/**
 * guard -> `/agent-status` branch -> service, i.e. the wiring `server.ts` will add.
 * Other paths answer like the real server: refused by the guard, or 200 with the
 * echo'd extension Origin (here: a stub `/sessions`).
 */
interface Harness {
  port: number;
  host: string;
  close: () => Promise<void>;
}

function startHarness(service: AgentStatusService): Promise<Harness> {
  return new Promise((resolve, reject) => {
    let port = 0;
    const server: Server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      const guard = guardRequest(req, url.pathname, port);
      if (!guard.allowed) {
        res.writeHead(guard.status, { "Content-Type": "application/json", Vary: "Origin" });
        res.end(JSON.stringify({ error: "Forbidden", reason: guard.reason }));
        req.resume();
        return;
      }
      // Hook report first: its response must carry no CORS header at all.
      if (url.pathname === AGENT_STATUS_PATH) {
        void service.handleRequest(req, res);
        return;
      }
      res.setHeader("Vary", "Origin");
      if (guard.origin) res.setHeader("Access-Control-Allow-Origin", guard.origin);
      if (req.method === "GET" && url.pathname === "/sessions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, sessions: [] }));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("no port"));
        return;
      }
      port = address.port;
      resolve({
        port,
        host: `127.0.0.1:${port}`,
        close: () => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections?.(); }),
      });
    });
  });
}

describe("agent status route: POST /agent-status", () => {
  let dir = "";
  let dataDir = "";
  let service: AgentStatusService;
  let harness: Harness;
  let token = "";
  const events: AgentStatusEventMessage[] = [];
  const logs: string[] = [];

  const report = (
    body: unknown,
    headers: Record<string, string | undefined> = {},
    method = "POST",
  ) => rawRequest(harness.port, {
    method,
    path: AGENT_STATUS_PATH,
    headers: { Host: harness.host, ...headers },
    body: method === "GET" ? undefined : body,
  });

  const freshService = async () => {
    service = createAgentStatusService({ dataDir, log: (m) => logs.push(m), broadcast: (e) => events.push(e) });
    token = await readToken(dataDir);
    harness = await startHarness(service);
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "forge-hub-agent-status-"));
    dataDir = join(dir, "devtailor");
    await freshService();
  });

  afterEach(() => {
    // The token must never reach a log line.
    for (const line of logs) assert.ok(!line.includes(token), `token leaked into log: ${line}`);
  });

  afterAll(async () => {
    await harness.close();
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  });

  it("writes a 32-char hex token to <dataDir>/agent-hook-token with mode 0600", async () => {
    const path = join(dataDir, AGENT_HOOK_TOKEN_FILE);
    assert.match(token, TOKEN_PATTERN);
    assert.strictEqual(await mode(path), 0o600);
    assert.strictEqual(service.tokenPath, path);
  });

  it("rejects a missing token with 401 and no CORS headers", async () => {
    const res = await report({ event: "PreToolUse", toolName: "Read" });
    assert.strictEqual(res.status, 401);
    assert.strictEqual(res.headers["access-control-allow-origin"], undefined);
    assert.deepStrictEqual(res.json().ok, false);
  });

  it("rejects a wrong token with 401 (including a same-prefix / wrong-length one)", async () => {
    for (const value of [
      "Bearer 00000000000000000000000000000000",
      `Bearer ${token.slice(0, 31)}`,
      `Bearer ${token}0`,
      token, // no scheme
      "Basic abc",
      "",
    ]) {
      const res = await report({ event: "PreToolUse" }, { Authorization: value });
      assert.strictEqual(res.status, 401, value);
      assert.strictEqual(res.headers["access-control-allow-origin"], undefined, value);
    }
  });

  it("rejects a web page Origin even with the right token (CSRF)", async () => {
    for (const origin of ["http://evil.example", "http://localhost:3000", "null"]) {
      const res = await report(
        { event: "PreToolUse", toolName: "Read" },
        { Authorization: `Bearer ${token}`, Origin: origin },
      );
      assert.strictEqual(res.status, 403, origin);
      assert.strictEqual(res.headers["access-control-allow-origin"], undefined, origin);
    }
  });

  it("rejects a bad Host header (DNS rebinding still applies)", async () => {
    const res = await report(
      { event: "PreToolUse" },
      { Authorization: `Bearer ${token}`, Host: `evil.example:${harness.port}` },
    );
    assert.strictEqual(res.status, 403);
    assert.strictEqual(res.json().reason, "bad_host");
  });

  it("accepts a browserless request with the right token and returns {ok:true}", async () => {
    const res = await report(
      { event: "UserPromptSubmit" },
      { Authorization: `Bearer ${token}` },
    );
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(res.json(), { ok: true });
    assert.strictEqual(res.headers["access-control-allow-origin"], undefined);
    assert.strictEqual(service.snapshot().state, "thinking");
  });

  it("rejects malformed bodies with 400 and unknown events with 400", async () => {
    const auth = { Authorization: `Bearer ${token}` };
    for (const body of [{}, { event: 42 }, { event: "" }, '{"event":', "not json at all"]) {
      const res = await report(body, auth);
      assert.strictEqual(res.status, 400, String(body));
      assert.strictEqual(res.json().ok, false, String(body));
    }
    const unknown = await report({ event: "ToolUse" }, auth);
    assert.strictEqual(unknown.status, 400);
    assert.strictEqual(unknown.json().ok, false);
  });

  it("rejects a body larger than 8KB with 413", async () => {
    const res = await report(
      { event: "PreToolUse", label: "x".repeat(AGENT_STATUS_MAX_BODY_BYTES) },
      { Authorization: `Bearer ${token}` },
    );
    assert.strictEqual(res.status, 413);
    assert.strictEqual(res.json().ok, false);
  });

  it("returns 405 for non-POST requests to /agent-status", async () => {
    const get = await report({} as any, { Authorization: `Bearer ${token}`, Origin: TEST_EXTENSION_ORIGIN }, "GET");
    assert.strictEqual(get.status, 405);
    assert.strictEqual(get.headers.allow, "POST");
    assert.strictEqual(get.headers["access-control-allow-origin"], undefined);
    const originlessGet = await report({} as any, { Authorization: `Bearer ${token}` }, "GET");
    assert.strictEqual(originlessGet.status, 405);
    const put = await report({ event: "Stop" }, { Authorization: `Bearer ${token}` }, "PUT");
    assert.strictEqual(put.status, 405);
  });

  it("still requires an extension Origin for every other route", async () => {
    const sessions = await rawRequest(harness.port, { path: "/sessions", headers: { Host: harness.host } });
    assert.strictEqual(sessions.status, 403);
    const withPageOrigin = await rawRequest(harness.port, {
      path: "/sessions",
      headers: { Host: harness.host, Origin: "http://evil.example" },
    });
    assert.strictEqual(withPageOrigin.status, 403);
    const ok = await rawRequest(harness.port, {
      path: "/sessions",
      headers: { Host: harness.host, Origin: TEST_EXTENSION_ORIGIN },
    });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.headers["access-control-allow-origin"], TEST_EXTENSION_ORIGIN);
  });

  it("broadcasts agent_status to every client on each event", async () => {
    events.length = 0;
    await report({ event: "PreToolUse", toolName: "Read", label: "读取 src/app.ts", toolUseId: "toolu_1" }, {
      Authorization: `Bearer ${token}`,
    });

    const toolEvent = events.filter((m) => m.type === "agent_status").pop();
    assert.ok(toolEvent, "agent_status was broadcast");
    assert.strictEqual(toolEvent!.state, "tool");
    assert.strictEqual(toolEvent!.label, "读取 src/app.ts");
    assert.strictEqual(toolEvent!.toolName, "Read");
    assert.strictEqual(toolEvent!.activeTools, 1);
    assert.strictEqual(typeof toolEvent!.since, "number");
    assert.deepStrictEqual(Object.keys(toolEvent!).sort(), ["activeTools", "label", "since", "state", "toolName", "type"]);

    await report({ event: "Stop" }, { Authorization: `Bearer ${token}` });
    const idleEvent = events.filter((m) => m.type === "agent_status").pop()!;
    assert.strictEqual(idleEvent.state, "idle");
    assert.strictEqual(idleEvent.activeTools, 0);
  });

  it("gives a newly connected client the current snapshot", async () => {
    await report({ event: "Notification", label: "等待你的确认" }, { Authorization: `Bearer ${token}` });
    // What the SSE wiring pushes to a fresh client: the current snapshot.
    const snapshot = service.event();
    assert.strictEqual(snapshot.type, "agent_status");
    assert.strictEqual(snapshot.state, "waiting");
    assert.strictEqual(snapshot.label, "等待你的确认");
    assert.strictEqual(snapshot.activeTools, 0);
    assert.deepStrictEqual(service.snapshot().state, snapshot.state);
    await report({ event: "Stop" }, { Authorization: `Bearer ${token}` });
  });

  it("exposes the snapshot for the extension-authenticated /health", async () => {
    await report({ event: "PreToolUse", toolName: "Bash", label: "跑测试", toolUseId: "toolu_h" }, {
      Authorization: `Bearer ${token}`,
    });
    // server.ts will put `snapshot()` into the trusted /health body as `agentStatus`.
    const agentStatus = service.snapshot();
    assert.strictEqual(agentStatus.state, "tool");
    assert.strictEqual(agentStatus.toolName, "Bash");
    assert.strictEqual(agentStatus.label, "跑测试");
    assert.strictEqual(agentStatus.activeTools, 1);
    assert.strictEqual(typeof agentStatus.since, "number");
    assert.strictEqual(typeof agentStatus.updatedAt, "number");
    await report({ event: "Stop" }, { Authorization: `Bearer ${token}` });
  });

  it("regenerates the token on restart and deletes the file on stop", async () => {
    const path = join(dataDir, AGENT_HOOK_TOKEN_FILE);
    const before = token;
    const previous = service;
    await harness.close();
    previous.dispose();
    await assert.rejects(readToken(dataDir), "token file is removed when the channel stops");
    await assert.rejects(readFile(path, "utf8"));

    await freshService();
    assert.match(token, TOKEN_PATTERN);
    assert.notStrictEqual(token, before, "a restart never reuses a token");
    assert.strictEqual(await mode(path), 0o600);
    assert.strictEqual((await report({ event: "Stop" }, { Authorization: `Bearer ${token}` })).status, 200);
    // A stale token from the previous run is refused.
    assert.strictEqual((await report({ event: "Stop" }, { Authorization: `Bearer ${before}` })).status, 401);
  });

  it("keeps the token memory-only when no data directory is configured (no file written)", async () => {
    const memoryOnly = createAgentStatusService({});
    assert.strictEqual(memoryOnly.tokenPath, null);
    assert.strictEqual(memoryOnly.snapshot().state, "idle");
    memoryOnly.dispose(); // must not throw
  });
});

describe("agent status: channel turn boundaries", () => {
  let dir = "";
  let service: AgentStatusService;
  const events: AgentStatusEventMessage[] = [];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "forge-hub-agent-turn-"));
    service = createAgentStatusService({ dataDir: dir, broadcast: (e) => events.push(e) });
  });

  afterAll(async () => {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  });

  // The Bridge test drove this through a ClaudeChannelHub + /review; the Hub's
  // review wiring is not part of this change, so the same semantics are asserted
  // at the seam the wiring will call: notifyAgentTurn('turn_start' | 'turn_end').
  it("turn_start on review dispatch and turn_end when the turn finishes", () => {
    events.length = 0;
    service.notifyAgentTurn("turn_start");
    assert.ok(
      events.some((m) => m.type === "agent_status" && m.state === "thinking"),
      `review dispatch reports thinking: ${JSON.stringify(events)}`,
    );
    assert.strictEqual(service.snapshot().state, "thinking");

    service.notifyAgentTurn("turn_end");
    const last = events.filter((m) => m.type === "agent_status").pop()!;
    assert.strictEqual(last.state, "idle", `turn end reports idle: ${JSON.stringify(events)}`);
    assert.strictEqual(service.snapshot().state, "idle");
    assert.strictEqual(last.activeTools, 0);
  });
});
