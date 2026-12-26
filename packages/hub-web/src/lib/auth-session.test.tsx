import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  fetchDashboardAuthSession,
  isAuthRequired,
  resetAuthEventState,
  setDashboardBearerToken,
} from "./auth-api";
import App from "@/App";

const originalFetch = globalThis.fetch;

class MiniNode {
  nodeType: number;
  nodeName: string;
  tagName: string;
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  ownerDocument: MiniDocument;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  private _textContent = "";
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  value = "";
  checked = false;
  disabled = false;
  type = "";

  constructor(nodeType: number, nodeName: string, ownerDocument: MiniDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.tagName = nodeName;
    this.ownerDocument = ownerDocument;
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }

  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  get textContent(): string {
    if (this.nodeType === 3) return this._textContent;
    if (this.nodeType === 8) return "";
    return this.childNodes.map((c) => c.textContent).join("");
  }

  set textContent(v: string) {
    if (this.nodeType === 3 || this.nodeType === 8) {
      this._textContent = String(v ?? "");
      return;
    }
    this.childNodes = [];
    if (v) {
      this.appendChild(this.ownerDocument.createTextNode(String(v)));
    }
  }

  get nodeValue(): string {
    return this._textContent;
  }

  set nodeValue(v: string) {
    this._textContent = String(v ?? "");
  }

  appendChild<T extends MiniNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends MiniNode>(child: T, refNode: MiniNode | null): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    if (!refNode) return this.appendChild(child);
    const idx = this.childNodes.indexOf(refNode);
    if (idx < 0) return this.appendChild(child);
    child.parentNode = this;
    this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild<T extends MiniNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }

  setAttribute(name: string, val: string): void {
    this.attributes.set(name, String(val));
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  addEventListener(): void {}
  removeEventListener(): void {}
  dispatchEvent(): boolean {
    return true;
  }
  focus(): void {}
}

class MiniDocument extends MiniNode {
  defaultView: unknown;
  documentElement: MiniNode;
  body: MiniNode;
  head: MiniNode;

  constructor(win: unknown) {
    super(9, "#document", null as unknown as MiniDocument);
    this.ownerDocument = this;
    this.defaultView = win;
    this.documentElement = this.createElement("html");
    this.head = this.createElement("head");
    this.body = this.createElement("body");
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string): MiniNode {
    return new MiniNode(1, tag.toUpperCase(), this);
  }

  createTextNode(text: string): MiniNode {
    const node = new MiniNode(3, "#text", this);
    node.textContent = text;
    return node;
  }

  createComment(text: string): MiniNode {
    const node = new MiniNode(8, "#comment", this);
    node.nodeValue = text;
    return node;
  }
}

class FakeIFrame {}

const savedGlobals = {
  window: globalThis.window,
  document: globalThis.document,
  HTMLElement: globalThis.HTMLElement,
  Element: globalThis.Element,
  Node: globalThis.Node,
  IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
};

function installMiniDom() {
  const listeners = new Map<string, Set<EventListener>>();
  const win = {
    document: null as unknown as MiniDocument,
    location: { protocol: "http:", host: "127.0.0.1:9900" },
    addEventListener: (type: string, fn: EventListener) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: EventListener) => {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent: (ev: Event) => {
      for (const fn of listeners.get(ev.type) ?? []) fn(ev);
      return true;
    },
    navigator: { userAgent: "bun-test" },
    HTMLElement: MiniNode,
    HTMLIFrameElement: FakeIFrame,
    Element: MiniNode,
    Node: MiniNode,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  const doc = new MiniDocument(win);
  win.document = doc;
  (globalThis as unknown as Record<string, unknown>).window = win;
  (globalThis as unknown as Record<string, unknown>).document = doc;
  (globalThis as unknown as Record<string, unknown>).HTMLElement = MiniNode;
  (globalThis as unknown as Record<string, unknown>).Element = MiniNode;
  (globalThis as unknown as Record<string, unknown>).Node = MiniNode;
  (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  return { container };
}

function restoreMiniDom() {
  (globalThis as unknown as Record<string, unknown>).window = savedGlobals.window;
  (globalThis as unknown as Record<string, unknown>).document = savedGlobals.document;
  (globalThis as unknown as Record<string, unknown>).HTMLElement = savedGlobals.HTMLElement;
  (globalThis as unknown as Record<string, unknown>).Element = savedGlobals.Element;
  (globalThis as unknown as Record<string, unknown>).Node = savedGlobals.Node;
  (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT =
    savedGlobals.IS_REACT_ACT_ENVIRONMENT;
}

let activeRoot: Root | null = null;

afterEach(() => {
  if (activeRoot) {
    act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  globalThis.fetch = originalFetch;
  setDashboardBearerToken("");
  resetAuthEventState();
  restoreMiniDom();
});

describe("HUB-47 BUG-6 — Dashboard auth session probe & zero-401 startup gate", () => {
  test("1) fetchDashboardAuthSession parses authenticated, unauthenticated, 404 fallback & network error fallback", async () => {
    const seen: Array<{ url: string; authHeader: string | null }> = [];
    let mode: "authed" | "unauthed" | "404" | "network" = "authed";

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const headers = new Headers(init?.headers);
      seen.push({ url, authHeader: headers.get("Authorization") });

      if (mode === "network") {
        throw new Error("ECONNREFUSED");
      }
      if (mode === "404") {
        return new Response(
          JSON.stringify({ ok: false, error: { code: "NOT_FOUND", message: "Not Found" }, requestId: "r1" }),
          { status: 404 },
        );
      }
      if (mode === "unauthed") {
        return Response.json({
          ok: true,
          data: { authenticated: false, authRequired: true },
          requestId: "r2",
        });
      }
      return Response.json({
        ok: true,
        data: { authenticated: true, authRequired: true },
        requestId: "r3",
      });
    }) as typeof fetch;

    setDashboardBearerToken("tok-test");
    const authed = await fetchDashboardAuthSession();
    expect(authed).toEqual({ authenticated: true, authRequired: true });
    expect(seen[0]).toEqual({ url: "/api/auth/session", authHeader: "Bearer tok-test" });

    setDashboardBearerToken("");
    mode = "unauthed";
    const unauthed = await fetchDashboardAuthSession();
    expect(unauthed).toEqual({ authenticated: false, authRequired: true });
    expect(isAuthRequired()).toBe(false);

    mode = "404";
    const legacy = await fetchDashboardAuthSession();
    expect(legacy).toEqual({ authenticated: true, authRequired: false });

    mode = "network";
    const offline = await fetchDashboardAuthSession();
    expect(offline).toEqual({ authenticated: true, authRequired: false });
  });

  test("2) Unauthenticated App mount emits ONLY GET /api/auth/session and renders HubAuthCard with zero 401 requests", async () => {
    const fetchedUrls: string[] = [];
    let resolveSession: ((res: Response) => void) | null = null;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      fetchedUrls.push(url);
      if (url === "/api/auth/session") {
        return await new Promise<Response>((resolve) => {
          resolveSession = resolve;
        });
      }
      throw new Error(`Unexpected unauthenticated API call: ${url}`);
    }) as typeof fetch;

    const { container } = installMiniDom();
    activeRoot = createRoot(container as unknown as Element);

    // Before session probe resolves: connecting splash shown, ONLY /api/auth/session requested
    await act(async () => {
      activeRoot!.render(createElement(App));
    });
    expect(fetchedUrls).toEqual(["/api/auth/session"]);
    expect(container.textContent).toContain("正在连接");
    expect(container.textContent).not.toContain("登录 Hub-Bot 控制台");

    // Resolve session probe as unauthenticated -> HubAuthCard renders, STILL zero other /api/* calls
    await act(async () => {
      resolveSession!(
        Response.json({
          ok: true,
          data: { authenticated: false, authRequired: true },
          requestId: "req-auth-probe",
        }),
      );
      await Promise.resolve();
    });

    expect(container.textContent).toContain("登录 Hub-Bot 控制台");
    expect(fetchedUrls).toEqual(["/api/auth/session"]);
  });

  test("3) Authenticated App mount unblocks health check & session polling right after /api/auth/session resolves", async () => {
    const fetchedUrls: string[] = [];

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      fetchedUrls.push(url);

      if (url === "/api/auth/session") {
        return Response.json({
          ok: true,
          data: { authenticated: true, authRequired: true },
          requestId: "req-auth-ok",
        });
      }
      if (url === "/api/health") {
        // Keep health pending so BotsWorkbench doesn't mount full app in unit test,
        // while proving fetchHealth + startPolling were cleanly unblocked.
        return await new Promise<Response>(() => {});
      }
      if (url === "/api/workspaces") {
        return Response.json({ ok: true, data: { workspaces: [] }, requestId: "req-ws" });
      }
      if (url === "/api/bots") {
        return Response.json({ ok: true, data: { bots: [] }, requestId: "req-bots" });
      }
      return Response.json({ ok: true, data: {}, requestId: "req-other" });
    }) as typeof fetch;

    const { container } = installMiniDom();
    activeRoot = createRoot(container as unknown as Element);

    await act(async () => {
      activeRoot!.render(createElement(App));
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(fetchedUrls[0]).toBe("/api/auth/session");
    expect(fetchedUrls).toContain("/api/health");
    expect(fetchedUrls.some((u) => u === "/api/bots" || u === "/api/workspaces")).toBe(true);
    expect(container.textContent).not.toContain("登录 Hub-Bot 控制台");
  });
});
