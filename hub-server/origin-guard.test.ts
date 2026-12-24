import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { DEFAULT_HOST } from "./config.js";
import { shouldRejectUntrustedBrowserOrigin, trustedDashboardCorsHeaders } from "./routes/dashboard.js";

const HUB_SERVER_PATH = path.join(import.meta.dir, "hub.ts");
const LAN_ORIGIN = "http://192.168.66.193:9900";

interface TestHub {
  child: ChildProcess;
  tmpDir: string;
  url: string;
  token?: string;
}

const hubs: TestHub[] = [];

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("failed to allocate port")));
        return;
      }
      const port = addr.port;
      server.close(() => resolve(port));
    });
  });
}

async function startHub(token?: string): Promise<TestHub> {
  const port = await getFreePort();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "forge-hub-lan-"));
  const channelsDir = path.join(tmpDir, "channels");
  fs.mkdirSync(channelsDir, { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, "hub-config.json"),
    JSON.stringify({
      port,
      host: "127.0.0.1",
      primary_instance: "",
      show_instance_tag: false,
      auto_replay_on_ready: false,
    }),
  );

  const child = spawn("bun", [HUB_SERVER_PATH], {
    env: {
      ...process.env,
      FORGE_HUB_DIR: tmpDir,
      FORGE_HUB_CHANNELS_DIR: channelsDir,
      ...(token ? { HUB_API_TOKEN: token } : {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", () => {});
  child.stderr?.on("data", () => {});

  const hub = { child, tmpDir, url: `http://127.0.0.1:${port}`, token };
  hubs.push(hub);

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${hub.url}/health`);
      if (res.ok) return hub;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`test Hub did not start on ${hub.url}`);
}

async function stopHub(hub: TestHub): Promise<void> {
  if (!hub.child.killed) {
    hub.child.kill("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (!hub.child.killed) {
      try { hub.child.kill("SIGKILL"); } catch {}
    }
  }
  fs.rmSync(hub.tmpDir, { recursive: true, force: true });
}

afterEach(async () => {
  while (hubs.length > 0) {
    const hub = hubs.pop()!;
    await stopHub(hub);
  }
});

describe("LAN access & unconstrained browser Origin", () => {
  test("defaults to 0.0.0.0 and does not block LAN browser origins", () => {
    expect(DEFAULT_HOST).toBe("0.0.0.0");
    const req = new Request(`${LAN_ORIGIN}/lock`, {
      method: "POST",
      headers: { Origin: LAN_ORIGIN },
    });
    const url = new URL(req.url);
    expect(shouldRejectUntrustedBrowserOrigin(req, url, "/lock", false)).toBe(false);
    expect(trustedDashboardCorsHeaders(req, url)).toEqual({
      "Access-Control-Allow-Origin": LAN_ORIGIN,
      "Vary": "Origin",
    });
  });

  test("allows LAN browser POST requests without Origin 403 block", async () => {
    const hub = await startHub();
    const res = await fetch(`${hub.url}/lock`, {
      method: "POST",
      headers: { Origin: LAN_ORIGIN },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, locked: true });
  });

  test("echoes LAN Origin for Homeland SSE", async () => {
    const hub = await startHub();
    const res = await fetch(`${hub.url}/homeland/stream`, {
      headers: { Origin: LAN_ORIGIN },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(LAN_ORIGIN);
    expect(res.headers.get("Vary")).toBe("Origin");
    await res.body?.cancel();
  });
});
