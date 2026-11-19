/** Ported from devtailor-bridge test/security.test.ts. Random port, no Hub state touched. */
import { describe, it, beforeAll, afterAll } from "bun:test";
import assert from "node:assert";
import { DevTailorServer } from "./server.js";
import { rawRequest, TEST_EXTENSION_ORIGIN } from "./test-helpers.js";

describe("devtailor security: request guard", () => {
  let PORT = 0;
  let hostOk = "";
  let server: DevTailorServer;
  const logs: string[] = [];
  const get = (path: string, headers: Record<string, string | undefined>) => rawRequest(PORT, { path, headers });

  beforeAll(async () => {
    delete process.env.DEVTAILOR_EXTENSION_ID;
    server = new DevTailorServer({ port: 0, log: (m) => logs.push(m) });
    PORT = await server.start();
    hostOk = `127.0.0.1:${PORT}`;
  });
  afterAll(async () => {
    delete process.env.DEVTAILOR_EXTENSION_ID;
    await server.stop();
  });

  it("rejects a foreign Host header with 403 (DNS rebinding)", async () => {
    const res = await get("/events?clientId=x", { Host: `evil.example:${PORT}`, Origin: TEST_EXTENSION_ORIGIN });
    assert.strictEqual(res.status, 403);
    assert.strictEqual((await get("/health", { Host: `rebind.example:${PORT}` })).status, 403);
    assert.strictEqual((await get("/health", { Host: "127.0.0.1:1" })).status, 403);
  });

  it("accepts localhost:<port> and 127.0.0.1:<port> hosts", async () => {
    for (const host of [`localhost:${PORT}`, hostOk]) {
      const res = await get("/health", { Host: host, Origin: TEST_EXTENSION_ORIGIN });
      assert.strictEqual(res.status, 200, host);
    }
  });

  it("rejects requests without an Origin (403), including SSE", async () => {
    assert.strictEqual((await get("/activate", { Host: hostOk })).status, 403);
    const post = await rawRequest(PORT, { method: "POST", path: "/review", headers: { Host: hostOk }, body: "{}" });
    assert.strictEqual(post.status, 403);
    assert.strictEqual((await get("/events?clientId=x", { Host: hostOk })).status, 403);
  });

  it("rejects web page origins (403) and sends no CORS headers", async () => {
    for (const origin of ["http://evil.example", "http://localhost:3000", "https://127.0.0.1", "null"]) {
      const res = await get("/events?clientId=x", { Host: hostOk, Origin: origin });
      assert.strictEqual(res.status, 403, origin);
      assert.strictEqual(res.headers["access-control-allow-origin"], undefined, origin);
    }
  });

  it("rejects dangerous routes from web pages, including text/plain simple requests", async () => {
    const res = await rawRequest(PORT, {
      method: "POST",
      path: "/review",
      headers: { Host: hostOk, Origin: "http://evil.example", "Content-Type": "text/plain" },
      body: '{"type":"review","payload":{}}',
    });
    assert.strictEqual(res.status, 403);
  });

  it("no-cors GET from a page (no Origin, no client header) is refused", async () => {
    // A page-initiated no-cors GET carries no Origin and cannot carry custom headers.
    assert.strictEqual((await get("/events?clientId=x", { Host: hostOk })).status, 403);
    assert.strictEqual((await get("/browser-action-result", { Host: hostOk })).status, 403);
  });

  it("accepts chrome-extension origins and echoes the Origin instead of *", async () => {
    const res = await get("/health", { Host: hostOk, Origin: "chrome-extension://abc" });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers["access-control-allow-origin"], "chrome-extension://abc");
    assert.match(String(res.headers["vary"]), /Origin/);
  });

  it("handles OPTIONS preflight through the guard", async () => {
    const ok = await rawRequest(PORT, {
      method: "OPTIONS", path: "/review",
      headers: { Host: hostOk, Origin: "chrome-extension://abc", "Access-Control-Request-Method": "POST" },
    });
    assert.strictEqual(ok.status, 204);
    assert.strictEqual(ok.headers["access-control-allow-origin"], "chrome-extension://abc");

    const evil = await rawRequest(PORT, {
      method: "OPTIONS", path: "/review",
      headers: { Host: hostOk, Origin: "http://evil.example", "Access-Control-Request-Method": "POST" },
    });
    assert.strictEqual(evil.status, 403);
    assert.strictEqual(evil.headers["access-control-allow-origin"], undefined);

    assert.strictEqual((await rawRequest(PORT, { method: "OPTIONS", path: "/review", headers: { Host: hostOk } })).status, 403);
  });

  it("pins a single extension when DEVTAILOR_EXTENSION_ID is set", async () => {
    process.env.DEVTAILOR_EXTENSION_ID = "pinnedid";
    try {
      assert.strictEqual((await get("/activate", { Host: hostOk, Origin: "chrome-extension://pinnedid" })).status, 404); // passes guard, no GET route
      assert.strictEqual((await get("/events?clientId=z", { Host: hostOk, Origin: "chrome-extension://otherid" })).status, 403);
      const health = await get("/health", { Host: hostOk, Origin: "chrome-extension://otherid" });
      assert.strictEqual(health.status, 200);
      assert.strictEqual(health.headers["access-control-allow-origin"], undefined);
      assert.strictEqual(health.json().hubInstanceId, undefined);
    } finally {
      delete process.env.DEVTAILOR_EXTENSION_ID;
    }
  });

  it("serves a minimal /health without Origin and without sensitive fields", async () => {
    const res = await get("/health", { Host: hostOk });
    assert.strictEqual(res.status, 200);
    const body = res.json();
    assert.deepStrictEqual(Object.keys(body).sort(), ["ok", "protocolVersion"]);
    assert.strictEqual(body.ok, true);
    assert.strictEqual(res.headers["access-control-allow-origin"], undefined);
  });

  it("gives verified extensions routing info in /health but still no pid", async () => {
    const body = (await get("/health", { Host: hostOk, Origin: TEST_EXTENSION_ORIGIN })).json();
    assert.ok(body.hubInstanceId);
    assert.ok(!("pid" in body));
  });

  describe("extension client header (service-worker GETs carry no Origin)", () => {
    const H = "X-DevTailor-Client";

    it("accepts an Origin-less request that carries the extension client header", async () => {
      const health = await get("/health", { Host: hostOk, [H]: "abcdefghijklmnop" });
      assert.ok(health.json().hubInstanceId, "verified client gets routing info");
      assert.strictEqual(health.headers["access-control-allow-origin"], undefined);
      const post = await rawRequest(PORT, { method: "POST", path: "/activate", headers: { Host: hostOk, [H]: "abcdefghijklmnop" }, body: { clientId: "nobody" } });
      assert.strictEqual(post.status, 409); // passed guard, SSE client unknown
    });

    it("still refuses Origin-less requests with a missing or malformed header", async () => {
      for (const value of [undefined, "", "evil id", "../x", "a;b"]) {
        const res = await get("/events?clientId=x", { Host: hostOk, [H]: value });
        assert.strictEqual(res.status, 403, String(value));
      }
    });

    it("does not let a page Origin ride on the header", async () => {
      const res = await get("/events?clientId=x", { Host: hostOk, Origin: "http://evil.example", [H]: "abcdefghijklmnop" });
      assert.strictEqual(res.status, 403);
      const preflight = await rawRequest(PORT, {
        method: "OPTIONS", path: "/events",
        headers: { Host: hostOk, Origin: "http://evil.example", "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "x-devtailor-client" },
      });
      assert.strictEqual(preflight.status, 403);
      assert.strictEqual(preflight.headers["access-control-allow-origin"], undefined);
    });

    it("respects DEVTAILOR_EXTENSION_ID for the header form too", async () => {
      process.env.DEVTAILOR_EXTENSION_ID = "pinnedid";
      try {
        assert.strictEqual((await get("/events?clientId=x", { Host: hostOk, [H]: "otherid" })).status, 403);
        assert.ok((await get("/health", { Host: hostOk, [H]: "pinnedid" })).json().hubInstanceId);
      } finally {
        delete process.env.DEVTAILOR_EXTENSION_ID;
      }
    });
  });

  describe("/agent-status: the only Origin-less exception (hook report)", () => {
    const post = (headers: Record<string, string | undefined>, body: unknown = { event: "Stop" }) =>
      rawRequest(PORT, { method: "POST", path: "/agent-status", headers: { Host: hostOk, ...headers }, body });

    it("lets an Origin-less POST through to the route (guard does not require the client header)", async () => {
      // The token is checked by the route itself; `server.ts` wiring is not part of
      // this change, so the guard's verdict shows up as 404 (router, no route yet).
      const res = await post({});
      assert.strictEqual(res.status, 404);
      assert.notStrictEqual(res.status, 403);
    });

    it("does not let a stray client header change anything on that path", async () => {
      const res = await post({ "X-DevTailor-Client": "abcdefghijklmnop" });
      assert.strictEqual(res.status, 404); // same as without the header: still the route's job
    });

    it("answers non-POST Origin-less requests without a 403 (the route owns the 405)", async () => {
      for (const method of ["GET", "PUT", "DELETE"]) {
        const res = await rawRequest(PORT, { method, path: "/agent-status", headers: { Host: hostOk } });
        assert.strictEqual(res.status, 404, method); // passed the guard; no route wired yet
      }
      // OPTIONS on an extension-origin path falls through to the normal CORS preflight answer.
      const options = await rawRequest(PORT, { method: "OPTIONS", path: "/agent-status", headers: { Host: hostOk } });
      assert.strictEqual(options.status, 204);
      assert.strictEqual(options.headers["access-control-allow-origin"], undefined);
    });

    it("does not let the null Origin in through the OPTIONS preflight", async () => {
      const res = await rawRequest(PORT, {
        method: "OPTIONS", path: "/agent-status",
        headers: { Host: hostOk, Origin: "null", "Access-Control-Request-Method": "POST" },
      });
      assert.strictEqual(res.status, 403);
      assert.strictEqual(res.headers["access-control-allow-origin"], undefined);
    });

    it("refuses a web page Origin on /agent-status (CSRF), including null", async () => {
      for (const origin of ["http://evil.example", "http://localhost:3000", "https://127.0.0.1", "null"]) {
        const res = await post({ Origin: origin, Authorization: "Bearer 00000000000000000000000000000000" });
        assert.strictEqual(res.status, 403, origin);
        assert.strictEqual(res.headers["access-control-allow-origin"], undefined, origin);
      }
    });

    it("does not let the null Origin ride on the client header either", async () => {
      const res = await post({ Origin: "null", "X-DevTailor-Client": "abcdefghijklmnop" });
      assert.strictEqual(res.status, 403);
    });

    it("never answers an Origin-less report with CORS access", async () => {
      const res = await post({});
      assert.strictEqual(res.status, 404); // guard passed; route not wired yet
      assert.strictEqual(res.headers["access-control-allow-origin"], undefined);
    });

    it("every other route still refuses an Origin-less request (403)", async () => {
      for (const path of ["/events?clientId=x", "/sessions", "/sessions/active", "/browser-action-result", "/agent-status2"]) {
        const res = await get(path, { Host: hostOk });
        assert.strictEqual(res.status, 403, path);
      }
      assert.strictEqual((await rawRequest(PORT, { method: "POST", path: "/review", headers: { Host: hostOk }, body: "{}" })).status, 403);
      assert.strictEqual((await rawRequest(PORT, { method: "POST", path: "/agent-status2", headers: { Host: hostOk }, body: {} })).status, 403);
      assert.strictEqual((await rawRequest(PORT, { method: "POST", path: "/agent-status/x", headers: { Host: hostOk }, body: {} })).status, 403);
      // /health keeps its own documented Origin-less behaviour (liveness only).
      assert.strictEqual((await get("/health", { Host: hostOk })).status, 200);
    });

    it("keeps the Host check on /agent-status (DNS rebinding is not exempted)", async () => {
      const res = await rawRequest(PORT, {
        method: "POST",
        path: "/agent-status",
        headers: { Host: `evil.example:${PORT}` },
        body: { event: "Stop" },
      });
      assert.strictEqual(res.status, 403);
      assert.strictEqual(res.json().reason, "bad_host");
      const rebind = await rawRequest(PORT, {
        method: "POST",
        path: "/agent-status",
        headers: { Host: "127.0.0.1:1" },
        body: { event: "Stop" },
      });
      assert.strictEqual(rebind.status, 403);
    });

    it("accepts localhost:<port> and 127.0.0.1:<port> for the Origin-less report", async () => {
      const res = await rawRequest(PORT, {
        method: "POST", path: "/agent-status", headers: { Host: `localhost:${PORT}` }, body: { event: "Stop" },
      });
      assert.strictEqual(res.status, 404); // passed the guard, no route wired yet
    });
  });

  it("logs one line per denial without body/query", async () => {
    logs.length = 0;
    await rawRequest(PORT, { method: "POST", path: "/review?secret=1", headers: { Host: hostOk, Origin: "http://evil.example" }, body: '{"token":"s3cr3t"}' });
    const guardLines = logs.filter((l) => l.startsWith("[Guard]"));
    assert.strictEqual(guardLines.length, 1);
    assert.match(guardLines[0], /denied POST \/review reason=origin_not_extension origin=http:\/\/evil\.example/);
    assert.ok(!guardLines[0].includes("s3cr3t") && !guardLines[0].includes("secret"));
  });

  it("only listens on the loopback interface", () => {
    const address = (server as any).server.address();
    assert.strictEqual(address.address, "127.0.0.1");
  });
});
