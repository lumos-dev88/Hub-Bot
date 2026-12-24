import http from "node:http";
import { WebSocket as WsClient } from "ws";
import { DevTailorServer } from "./server.js";

export const TEST_EXTENSION_ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";

export interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json: () => any;
}

let sandboxBlocksLoopback = false;

function isSandboxSocketBlocked(err: unknown): boolean {
  const code = (err as { code?: string })?.code ?? "";
  if (code === "FailedToOpenSocket" || code === "EPERM" || code === "EACCES") return true;
  const msg = (err as { message?: string })?.message ?? "";
  return msg.includes("Failed to connect") || msg.includes("FailedToOpenSocket");
}

/**
 * Low-level request through `node:http` so Host/Origin can be set freely.
 * Falls back to in-process `server.injectHttp` only when running inside an OS sandbox
 * that denies outbound loopback TCP `connect()`.
 */
export function rawRequest(
  port: number,
  opts: { method?: string; path: string; headers?: Record<string, string | undefined>; body?: unknown },
): Promise<RawResponse> {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.headers || {})) if (v !== undefined) headers[k] = v;
  const payload =
    opts.body === undefined
      ? undefined
      : typeof opts.body === "string"
        ? opts.body
        : JSON.stringify(opts.body);
  if (payload !== undefined) {
    headers["Content-Length"] = String(Buffer.byteLength(payload));
    headers["Content-Type"] ??= "application/json";
  }

  const runInProcess = (running: DevTailorServer): Promise<RawResponse> => {
    const hasHost = Object.keys(headers).some((k) => k.toLowerCase() === "host");
    const injectHeaders: Record<string, string | undefined> = hasHost
      ? headers
      : { Host: `127.0.0.1:${port}`, ...headers };
    return running
      .injectHttp({ method: opts.method || "GET", path: opts.path, headers: injectHeaders, body: payload })
      .then((r) => ({ ...r, json: () => JSON.parse(r.text) }));
  };

  if (sandboxBlocksLoopback) {
    const running = DevTailorServer.getRunningByPort(port);
    if (running) return runInProcess(running);
  }

  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method: opts.method || "GET", path: opts.path, headers },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => {
          text += c;
        });
        res.on("end", () =>
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            text,
            json: () => JSON.parse(text),
          }),
        );
      },
    );
    req.on("error", (err) => {
      const running = DevTailorServer.getRunningByPort(port);
      if (running && isSandboxSocketBlocked(err)) {
        sandboxBlocksLoopback = true;
        runInProcess(running).then(resolve, reject);
        return;
      }
      reject(err);
    });
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

export interface RawWsConnection {
  send: (text: string) => void;
  close: () => void;
  closed: Promise<{ code: number; reason: string }>;
  nextOf: (type: string) => Promise<Record<string, any>>;
}

export function openRawWs(
  port: number,
  path: string,
  headers: Record<string, string> = { Origin: TEST_EXTENSION_ORIGIN },
): Promise<RawWsConnection> {
  const queue: Record<string, any>[] = [];
  const waiters: Array<{ type: string; resolve: (m: Record<string, any>) => void }> = [];
  const deliver = (text: string) => {
    const msg = JSON.parse(text) as Record<string, any>;
    if (msg.type === "ping") return;
    const idx = waiters.findIndex((w) => w.type === msg.type);
    if (idx >= 0) waiters.splice(idx, 1)[0]!.resolve(msg);
    else queue.push(msg);
  };
  const nextOf = (type: string): Promise<Record<string, any>> => {
    const idx = queue.findIndex((m) => m.type === type);
    if (idx >= 0) return Promise.resolve(queue.splice(idx, 1)[0]!);
    return new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`timeout waiting for ${type}`)), 2000);
      waiters.push({
        type,
        resolve: (m) => {
          clearTimeout(timer);
          res(m);
        },
      });
    });
  };

  const connectInProcess = (running: DevTailorServer): Promise<RawWsConnection> => {
    const injected = running.injectWs({ path, headers });
    if ("rejectedStatus" in injected) {
      return Promise.reject(new Error(`WS upgrade rejected: ${injected.rejectedStatus}`));
    }
    const closed = new Promise<{ code: number; reason: string }>((res) =>
      injected.onClose((c, r) => res({ code: c, reason: r })),
    );
    injected.onMessage(deliver);
    return Promise.resolve({ send: injected.send, close: () => injected.close(), closed, nextOf });
  };

  if (sandboxBlocksLoopback) {
    const running = DevTailorServer.getRunningByPort(port);
    if (running) return connectInProcess(running);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let ws: WsClient;
    try {
      ws = new WsClient(`ws://127.0.0.1:${port}${path}`, { headers });
    } catch (err) {
      const running = DevTailorServer.getRunningByPort(port);
      if (running && isSandboxSocketBlocked(err)) {
        sandboxBlocksLoopback = true;
        connectInProcess(running).then(resolve, reject);
        return;
      }
      reject(err);
      return;
    }

    const closed = new Promise<{ code: number; reason: string }>((res) => {
      ws.once("close", (code: number, reason: Buffer) => res({ code, reason: reason.toString("utf8") }));
    });
    ws.on("message", (raw: unknown) => deliver(String(raw)));
    ws.once("open", () => {
      if (settled) return;
      settled = true;
      resolve({
        send: (text) => ws.send(text),
        close: () => {
          try {
            ws.close();
          } catch {
            /* ignore */
          }
        },
        closed,
        nextOf,
      });
    });
    ws.on("error", (err) => {
      if (settled) return;
      settled = true;
      const running = DevTailorServer.getRunningByPort(port);
      if (running && isSandboxSocketBlocked(err)) {
        sandboxBlocksLoopback = true;
        connectInProcess(running).then(resolve, reject);
        return;
      }
      reject(err);
    });
  });
}

export interface SseStream {
  next: () => Promise<Record<string, any>>;
  onMessage: (l: (m: Record<string, any>) => void) => void;
  close: () => void;
}

export function openSse(
  port: number,
  clientId: string,
  headers: Record<string, string> = { Origin: TEST_EXTENSION_ORIGIN },
  token?: string,
): Promise<SseStream> {
  const tokenParam = token ? `&token=${encodeURIComponent(token)}` : "";
  const wsPath = `/ws?clientId=${encodeURIComponent(clientId)}${tokenParam}`;

  const queue: Record<string, any>[] = [];
  const listeners: Array<(m: Record<string, any>) => void> = [];
  const waiters: Array<(m: Record<string, any>) => void> = [];
  const handleText = (rawText: string) => {
    const msg = JSON.parse(rawText);
    if (msg && (msg.type === "ping" || msg.type === "pong")) return;
    for (const l of listeners) l(msg);
    const w = waiters.shift();
    if (w) w(msg);
    else queue.push(msg);
  };
  const buildStream = (closeFn: () => void): SseStream => ({
    next: () =>
      new Promise((r) => {
        const m = queue.shift();
        if (m) r(m);
        else waiters.push(r);
      }),
    onMessage: (l) => listeners.push(l),
    close: closeFn,
  });

  const connectInProcess = (running: DevTailorServer): Promise<SseStream> => {
    const injected = running.injectWs({ path: wsPath, headers });
    if ("rejectedStatus" in injected) {
      return Promise.reject(new Error(`WS upgrade rejected: ${injected.rejectedStatus}`));
    }
    injected.onMessage(handleText);
    return Promise.resolve(buildStream(() => injected.close()));
  };

  if (sandboxBlocksLoopback) {
    const running = DevTailorServer.getRunningByPort(port);
    if (running) return connectInProcess(running);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let ws: WsClient;
    try {
      ws = new WsClient(`ws://127.0.0.1:${port}${wsPath}`, { headers });
    } catch (err) {
      const running = DevTailorServer.getRunningByPort(port);
      if (running && isSandboxSocketBlocked(err)) {
        sandboxBlocksLoopback = true;
        connectInProcess(running).then(resolve, reject);
        return;
      }
      reject(err);
      return;
    }

    ws.on("message", (raw: unknown) => handleText(String(raw)));
    ws.once("open", () => {
      if (settled) return;
      settled = true;
      resolve(
        buildStream(() => {
          try {
            ws.terminate();
          } catch {
            /* ignore */
          }
        }),
      );
    });
    ws.on("error", (err) => {
      if (settled) return;
      settled = true;
      const running = DevTailorServer.getRunningByPort(port);
      if (running && isSandboxSocketBlocked(err)) {
        sandboxBlocksLoopback = true;
        connectInProcess(running).then(resolve, reject);
        return;
      }
      reject(err);
    });
  });
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Next stream event whose type is in `types`. */
export async function nextOfType(sse: SseStream, ...types: string[]): Promise<Record<string, any>> {
  for (;;) {
    const m = await sse.next();
    if (types.includes(m.type)) return m;
  }
}
