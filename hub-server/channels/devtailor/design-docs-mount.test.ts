/**
 * `/design-docs` routes over real HTTP — `mountDesignDocs` on a DevTailorServer.
 *
 * Harness mirrors `project-channel.test.ts`: random port, temp data dir (no
 * `~/.forge-hub`, the test-setup preload redirects it anyway), real
 * `SessionStore` on a temp SQLite file, requests through `rawRequest` so the
 * Host/Origin the guard looks at can be set freely.
 *
 * Route behaviour under test: upload / list / enable-disable / delete, the
 * 256KB + 10-per-project limits, illegal names and path-traversal ids, project
 * isolation (body > query > header > default), and "only reachable after the
 * guard".
 *
 * Run: bun test hub-server/channels/devtailor/design-docs-mount.test.ts
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SessionStore } from "../../devtailor-store/session-store.js";
import { DevTailorServer } from "./server.js";
import { rawRequest, TEST_EXTENSION_ORIGIN } from "./test-helpers.js";
import { mountDesignDocs } from "./design-docs-mount.js";
import type { DesignDocs } from "./design-docs.js";
import { MAX_DESIGN_DOC_BYTES, MAX_DESIGN_DOCS, designProjectSegment } from "./design-docs.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DEFAULT_PROJECT = "proj-default";

let dataDir: string;
let store: SessionStore;
let server: DevTailorServer;
let docs: DesignDocs;
let port = 0;
let logs: string[];

const headers = (extra: Record<string, string> = {}) => ({
  Host: `127.0.0.1:${port}`,
  Origin: TEST_EXTENSION_ORIGIN,
  ...extra,
});
const call = (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) =>
  rawRequest(port, { method, path, headers: headers(extra), body });
const post = (path: string, body: unknown, extra: Record<string, string> = {}) => call("POST", path, body, extra);
const list = async (query = ""): Promise<any> => (await call("GET", `/design-docs${query}`)).json();

/** `<realpath(dataDir)>/design/<segment>` — the folder one project writes into. */
const projectDir = (projectId = DEFAULT_PROJECT) =>
  join(realpathSync(dataDir), "design", designProjectSegment(projectId));

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "devtailor-design-mount-"));
  store = new SessionStore(join(dataDir, "sessions.db"), { wal: false });
  logs = [];
  server = new DevTailorServer({ port: 0, store, log: (m) => logs.push(m), defaultProjectId: () => DEFAULT_PROJECT });
  docs = mountDesignDocs(server, { dataDir, store, log: (m) => logs.push(m) });
  port = await server.start();
});

afterEach(async () => {
  await server.stop();
  store.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe("design docs routes", () => {
  it("adds, lists, toggles and deletes docs; files live under design/<project>/<uuid>.md", async () => {
    expect((await list()).docs).toEqual([]);
    expect((await list()).enabledPaths).toEqual([]);

    const a = await post("/design-docs", { name: "../../evil.md", content: "# A\n主色 #123456" });
    expect(a.status).toBe(200);
    expect(a.json().ok).toBe(true);
    const idA = a.json().doc.id;
    expect(idA).toMatch(UUID_RE);
    expect(a.json().doc.enabled).toBe(true);
    expect(a.json().doc.size).toBe(Buffer.byteLength("# A\n主色 #123456"));
    expect(a.json().doc.name).toBe("../../evil.md"); // display label only
    expect(a.json().docs.map((d: any) => d.id)).toEqual([idA]);

    const dir = projectDir();
    expect(readdirSync(dir)).toEqual([`${idA}.md`]);
    expect(readFileSync(join(dir, `${idA}.md`), "utf8")).toBe("# A\n主色 #123456");
    // the traversal-looking name created nothing outside the design dir
    expect(readdirSync(join(realpathSync(dataDir), "design"))).toEqual([designProjectSegment(DEFAULT_PROJECT)]);
    expect(existsSync(join(realpathSync(dataDir), "evil.md"))).toBe(false);

    const b = await post("/design-docs", { name: "B.md", content: "# B" });
    const idB = b.json().doc.id;
    let body = await list();
    expect(body.docs.map((d: any) => d.id)).toEqual([idA, idB]);
    expect(body.enabledPaths).toEqual([join(dir, `${idA}.md`), join(dir, `${idB}.md`)]);

    // Re-enabling A moves it behind B (enable order, later wins).
    expect((await post("/design-docs/toggle", { id: idA, enabled: false })).json().doc.enabled).toBe(false);
    await new Promise((r) => setTimeout(r, 5));
    const t = await post("/design-docs/toggle", { id: idA, enabled: true });
    expect(t.status).toBe(200);
    expect(t.json().doc.enabled).toBe(true);
    body = await list();
    expect(body.enabledPaths).toEqual([join(dir, `${idB}.md`), join(dir, `${idA}.md`)]);

    const del = await post("/design-docs/delete", { id: idA });
    expect(del.status).toBe(200);
    expect(del.json()).toMatchObject({ ok: true, deleted: idA });
    expect(del.json().docs.map((d: any) => d.id)).toEqual([idB]);
    expect(existsSync(join(dir, `${idA}.md`))).toBe(false);
    expect((await list()).docs.length).toBe(1);
    expect((await post("/design-docs/delete", { id: idA })).json().code).toBe("design_doc_not_found");
  });

  it("hands the enabled files to the agent as absolute paths, and only the enabled ones", async () => {
    const a = (await post("/design-docs", { name: "A.md", content: "# A" })).json().doc;
    const b = (await post("/design-docs", { name: "B.md", content: "# B" })).json().doc;
    expect(docs.getEnabledDesignDocPaths(DEFAULT_PROJECT)).toEqual([
      join(projectDir(), `${a.id}.md`),
      join(projectDir(), `${b.id}.md`),
    ]);
    await post("/design-docs/toggle", { id: a.id, enabled: false });
    expect(docs.getEnabledDesignDocPaths(DEFAULT_PROJECT)).toEqual([join(projectDir(), `${b.id}.md`)]);
    // and the same paths the GET route reports
    expect((await list()).enabledPaths).toEqual([join(projectDir(), `${b.id}.md`)]);
  });

  it("rejects traversal ids and invalid content", async () => {
    for (const id of ["../../etc/passwd", "..", "abc", "", 5, null, `${"x".repeat(36)}`]) {
      const r = await post("/design-docs/delete", { id });
      expect(r.status).toBe(400);
      expect(r.json().code).toBe("invalid_design_doc_id");
      const t = await post("/design-docs/toggle", { id, enabled: true });
      expect(t.status).toBe(400);
      expect(t.json().code).toBe("invalid_design_doc_id");
    }
    expect((await post("/design-docs/delete", {})).status).toBe(400); // missing id
    expect((await post("/design-docs", { name: "x", content: "" })).status).toBe(400);
    expect((await post("/design-docs", { name: "", content: "x" })).status).toBe(400);
    expect((await post("/design-docs", { name: "x", content: "a\0b" })).status).toBe(400);
    expect((await post("/design-docs", { name: "x", content: "bad\uFFFD" })).status).toBe(400);
    // .md / .markdown / .txt all work; any other label is stored as a label only
    // (never as a path), exactly like the Bridge.
    expect((await post("/design-docs", { name: "a.markdown", content: "x" })).status).toBe(200);
    expect((await post("/design-docs", { name: "a.txt", content: "x" })).status).toBe(200);
    const oddName = await post("/design-docs", { name: "../../x.png", content: "x" });
    expect(oddName.status).toBe(200);
    expect(oddName.json().doc.name).toBe("../../x.png");
    expect(readdirSync(projectDir())).toContain(`${oddName.json().doc.id}.md`);
    expect(readdirSync(projectDir()).every((f: string) => UUID_RE.test(f.replace(/\.md$/, "")))).toBe(true);

    const big = await post("/design-docs", { name: "x", content: "a".repeat(MAX_DESIGN_DOC_BYTES + 1) });
    expect(big.status).toBe(413);
    expect(big.json().code).toBe("design_doc_too_large");
    expect((await post("/design-docs/toggle", { id: "x".repeat(36), enabled: "yes" })).status).toBe(400);
  });

  it("answers invalid_body for unparsable bodies and design_doc_error for unexpected failures", async () => {
    const bad = await rawRequest(port, {
      method: "POST",
      path: "/design-docs",
      headers: headers({ "Content-Type": "application/json" }),
      body: "{not json",
    });
    expect(bad.status).toBe(400);
    // the underlying reason is passed through, like the Bridge's BridgeError wrap
    expect(bad.json()).toMatchObject({ ok: false, code: "invalid_body", error: "Invalid JSON" });

    // A settings store that throws is not a DesignDocsError → 500 with the Bridge's code.
    const broken = new DevTailorServer({ port: 0, defaultProjectId: () => "p" });
    mountDesignDocs(broken, {
      dataDir,
      store: {
        getSetting: () => null,
        setSetting: () => {
          throw new Error("db is on fire");
        },
      } as unknown as SessionStore,
      log: (m) => logs.push(m),
    });
    const brokenPort = await broken.start();
    try {
      const r = await rawRequest(brokenPort, {
        method: "POST",
        path: "/design-docs",
        headers: { Host: `127.0.0.1:${brokenPort}`, Origin: TEST_EXTENSION_ORIGIN },
        body: { name: "A.md", content: "# A" },
      });
      expect(r.status).toBe(500);
      expect(r.json()).toMatchObject({
        ok: false,
        code: "design_doc_error",
        error: "Design docs operation failed",
      });
      expect(logs.some((l) => l.includes("[DesignDocs] route error: db is on fire"))).toBe(true);
    } finally {
      await broken.stop();
    }
  });

  it("caps the number of docs per project", async () => {
    for (let i = 0; i < MAX_DESIGN_DOCS; i++) {
      expect((await post("/design-docs", { name: `d${i}.md`, content: `# ${i}` })).status).toBe(200);
    }
    const over = await post("/design-docs", { name: "extra.md", content: "# x" });
    expect(over.status).toBe(409);
    expect(over.json().code).toBe("design_doc_limit");
    // the limit is per project: another project still accepts an upload
    expect((await post("/design-docs?projectId=other", { name: "extra.md", content: "# x" })).status).toBe(200);
  });

  it("isolates projects (body > query > header > default) and never crosses them", async () => {
    const a = (await post("/design-docs", { name: "A.md", content: "# A", projectId: "proj-a" })).json().doc;
    const viaPayload = (await post("/design-docs", { name: "P.md", content: "# P", payload: { projectId: "proj-a" } })).json().doc;
    const viaQuery = (await post("/design-docs?projectId=proj-b", { name: "Q.md", content: "# Q" })).json().doc;
    const viaHeader = (await post("/design-docs", { name: "H.md", content: "# H" }, { "X-DevTailor-Project": "proj-b" })).json()
      .doc;
    const viaDefault = (await post("/design-docs", { name: "D.md", content: "# D" })).json().doc;

    expect((await list("?projectId=proj-a")).docs.map((d: any) => d.id)).toEqual([a.id, viaPayload.id]);
    expect((await list("?projectId=proj-b")).docs.map((d: any) => d.id)).toEqual([viaQuery.id, viaHeader.id]);
    expect((await list()).docs.map((d: any) => d.id)).toEqual([viaDefault.id]);
    const viaHeaderGet = await call("GET", "/design-docs", undefined, { "X-DevTailor-Project": "proj-b" });
    expect(viaHeaderGet.json().docs.map((d: any) => d.id)).toEqual([viaQuery.id, viaHeader.id]);
    // body beats query for writes
    const both = await post("/design-docs?projectId=proj-b", { name: "X.md", content: "# X", projectId: "proj-a" });
    expect((await list("?projectId=proj-a")).docs.some((d: any) => d.id === both.json().doc.id)).toBe(true);

    // Files are in separate folders, and paths never leak across projects.
    expect(existsSync(join(projectDir("proj-a"), `${a.id}.md`))).toBe(true);
    expect(existsSync(join(projectDir("proj-b"), `${a.id}.md`))).toBe(false);
    const pathsA = docs.getEnabledDesignDocPaths("proj-a");
    expect(pathsA.every((p) => p.startsWith(projectDir("proj-a")))).toBe(true);
    expect(docs.getEnabledDesignDocPaths("proj-b").includes(pathsA[0])).toBe(false);

    // Another project cannot toggle, delete or even see the doc.
    expect((await post("/design-docs/toggle", { id: a.id, enabled: false, projectId: "proj-b" })).status).toBe(404);
    expect((await post("/design-docs/delete", { id: a.id, projectId: "proj-b" })).json().code).toBe(
      "design_doc_not_found",
    );
    expect(existsSync(join(projectDir("proj-a"), `${a.id}.md`))).toBe(true);
    expect((await post("/design-docs/delete", { id: a.id, projectId: "proj-a" })).status).toBe(200);
    expect(existsSync(join(projectDir("proj-a"), `${a.id}.md`))).toBe(false);
  });

  it("keeps a hostile project id inside the design root", async () => {
    const evil = "../../../../tmp/evil";
    const doc = (await post("/design-docs", { name: "E.md", content: "# E", projectId: evil })).json().doc;
    expect(doc.id).toMatch(UUID_RE);
    const file = join(projectDir(evil), `${doc.id}.md`);
    expect(file.startsWith(join(realpathSync(dataDir), "design"))).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("# E");
    // every folder created is a single safe segment directly under design/
    for (const entry of readdirSync(join(realpathSync(dataDir), "design"))) {
      expect(entry).not.toContain("/");
      expect(entry).not.toBe("..");
    }
    expect(existsSync(join(realpathSync(dataDir), "design", "..", "evil"))).toBe(false);
  });

  it("is only reachable after the guard", async () => {
    for (const [method, path, body] of [
      ["GET", "/design-docs", undefined],
      ["POST", "/design-docs", { name: "A.md", content: "# A" }],
      ["POST", "/design-docs/toggle", { id: "x", enabled: true }],
      ["POST", "/design-docs/delete", { id: "x" }],
    ] as const) {
      const denied = await rawRequest(port, {
        method,
        path,
        headers: { Host: `127.0.0.1:${port}`, Origin: "https://evil.example" },
        body,
      });
      expect(denied.status).toBe(403);
      // no Origin and no extension client header is refused too
      const bare = await rawRequest(port, { method, path, headers: { Host: `127.0.0.1:${port}` }, body });
      expect(bare.status).toBe(403);
    }
    // nothing was written by the refused upload
    expect(existsSync(join(realpathSync(dataDir), "design"))).toBe(false);
    expect((await list()).docs).toEqual([]);
    expect(logs.some((l) => l.includes("[Guard]") && l.includes("denied"))).toBe(true);
  });

  it("leaves unowned methods and paths to the server's 404 (Bridge: handler returns false)", async () => {
    // The Bridge only claims GET /design-docs and the three POSTs; everything
    // else under the prefix falls through to the 404 fallback.
    for (const [method, path] of [
      ["PUT", "/design-docs"],
      ["DELETE", "/design-docs"],
      ["GET", "/design-docs/toggle"],
      ["GET", "/design-docs/delete"],
      ["POST", "/design-docs/unknown"],
    ] as const) {
      const r = await call(method, path, method === "POST" ? { name: "A.md", content: "# A" } : undefined);
      expect(r.status).toBe(404);
      expect(r.json()).toEqual({ error: "Not found" });
    }
    expect((await list()).docs).toEqual([]);
  });

  it("ignores ids that are not uuids in the stored metadata", async () => {
    await post("/design-docs", { name: "A.md", content: "# A" });
    const key = "design_docs";
    const stored = store.getSetting<Record<string, any[]>>(key)!;
    const segment = designProjectSegment(DEFAULT_PROJECT);
    store.setSetting(key, {
      ...stored,
      [segment]: [...stored[segment], { id: "../../etc/passwd", name: "bad", enabled: true, size: 1, updatedAt: 1 }],
      "not-a-list": "nope",
    });
    const body = await list();
    expect(body.docs).toHaveLength(1);
    expect(body.docs[0].id).toMatch(UUID_RE);
    expect(body.docs[0].name).toBe("A.md");
  });
});
