import http from "node:http";

export const TEST_EXTENSION_ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";

export interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json: () => any;
}

/** Low-level request through node:http so Host/Origin can be set freely. */
export function rawRequest(
  port: number,
  opts: { method?: string; path: string; headers?: Record<string, string | undefined>; body?: unknown },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(opts.headers || {})) if (v !== undefined) headers[k] = v;
    const payload = opts.body === undefined ? undefined : typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
    if (payload !== undefined) {
      headers["Content-Length"] = String(Buffer.byteLength(payload));
      headers["Content-Type"] ??= "application/json";
    }
    const req = http.request({ host: "127.0.0.1", port, method: opts.method || "GET", path: opts.path, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { text += c; });
      res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, text, json: () => JSON.parse(text) }));
    });
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

export interface SseStream {
  next: () => Promise<Record<string, any>>;
  onMessage: (l: (m: Record<string, any>) => void) => void;
  close: () => void;
}

export function openSse(port: number, clientId: string, headers: Record<string, string> = { Origin: TEST_EXTENSION_ORIGIN }): Promise<SseStream> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path: `/events?clientId=${encodeURIComponent(clientId)}`, headers }, (res) => {
      if (res.statusCode !== 200) { reject(new Error(`SSE status ${res.statusCode}`)); return; }
      const queue: Record<string, any>[] = [];
      const listeners: Array<(m: Record<string, any>) => void> = [];
      const waiters: Array<(m: Record<string, any>) => void> = [];
      let buffer = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buffer += chunk;
        const parts = buffer.split("\n\n");
        buffer = parts.pop() || "";
        for (const part of parts) {
          const line = part.split("\n").find((l) => l.startsWith("data: "));
          if (!line) continue;
          const msg = JSON.parse(line.slice(6));
          for (const l of listeners) l(msg);
          const w = waiters.shift();
          if (w) w(msg); else queue.push(msg);
        }
      });
      resolve({
        next: () => new Promise((r) => { const m = queue.shift(); if (m) r(m); else waiters.push(r); }),
        onMessage: (l) => listeners.push(l),
        close: () => req.destroy(),
      });
    });
    req.on("error", reject);
  });
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Next SSE event whose type is in `types` (skips queue_status / display_message noise). */
export async function nextOfType(sse: SseStream, ...types: string[]): Promise<Record<string, any>> {
  for (;;) {
    const m = await sse.next();
    if (types.includes(m.type)) return m;
  }
}
