import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "bun";
import { AppError } from "../core/http.js";
import { startHttpServer } from "../http-server.js";
import { callToolForBot, listToolsForBot } from "../mcp/tool-groups.js";
import type { NodeBotView } from "../nodes/types.js";
import { closeAllBotWebSockets } from "../routes/bots.js";
import { requestHubRestart } from "./hub-restart.js";
import { BotRuntimeManager } from "./manager.js";
import { normalizeEdgeSubPath } from "./scout-edge-backend.js";
import type { ScoutFetchLike } from "./scout-runner.js";
import { BotStore } from "./store.js";
import type { WsBotSocketData } from "./types.js";

const tempDirs: string[] = [];
const activeServers: Array<Server<WsBotSocketData>> = [];
const activeManagers: BotRuntimeManager[] = [];
const activeSockets: WebSocket[] = [];

const savedEnv = {
  HUB_BOT_DIR: process.env.HUB_BOT_DIR,
  FORGE_HUB_DIR: process.env.FORGE_HUB_DIR,
  HUB_API_TOKEN: process.env.HUB_API_TOKEN,
};

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function restoreEnv(): void {
  if (savedEnv.HUB_BOT_DIR === undefined) delete process.env.HUB_BOT_DIR;
  else process.env.HUB_BOT_DIR = savedEnv.HUB_BOT_DIR;

  if (savedEnv.FORGE_HUB_DIR === undefined) delete process.env.FORGE_HUB_DIR;
  else process.env.FORGE_HUB_DIR = savedEnv.FORGE_HUB_DIR;

  if (savedEnv.HUB_API_TOKEN === undefined) delete process.env.HUB_API_TOKEN;
  else process.env.HUB_API_TOKEN = savedEnv.HUB_API_TOKEN;
}

async function waitFor(check: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  if (!check()) {
    throw new Error(`waitFor timed out after ${timeoutMs}ms`);
  }
}

afterEach(async () => {
  closeAllBotWebSockets();
  while (activeSockets.length > 0) {
    try {
      activeSockets.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (activeServers.length > 0) {
    try {
      activeServers.pop()!.stop(true);
    } catch {
      // ignore
    }
  }
  while (activeManagers.length > 0) {
    try {
      await activeManagers.pop()!.stopAll();
    } catch {
      // ignore
    }
  }
  restoreEnv();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("HUB-29 — ScoutToolBackend & EdgeNodeScoutBackend Cross-Device Code Scout", () => {
  it("normalizes Windows/POSIX edge subpaths, strips matching workingDir case-insensitively, and rejects traversal/external drives with 403 FORBIDDEN", () => {
    const winRoot = "D:\\代码\\test";
    expect(normalizeEdgeSubPath("", winRoot)).toBe("");
    expect(normalizeEdgeSubPath(".", winRoot)).toBe("");
    expect(normalizeEdgeSubPath("src\\app.ts", winRoot)).toBe("src/app.ts");
    expect(normalizeEdgeSubPath("D:\\代码\\test\\src\\app.ts", winRoot)).toBe("src/app.ts");
    expect(normalizeEdgeSubPath("d:/代码/test/src/app.ts", winRoot)).toBe("src/app.ts");
    expect(normalizeEdgeSubPath("D:\\代码\\test", winRoot)).toBe("");

    // Scoped baseSubDir
    expect(normalizeEdgeSubPath("app.ts", winRoot, "src")).toBe("src/app.ts");
    expect(normalizeEdgeSubPath("d:/代码/test/src/app.ts", winRoot, "src")).toBe("src/app.ts");
    expect(normalizeEdgeSubPath(".", winRoot, "src")).toBe("src");

    // POSIX workingDir
    expect(normalizeEdgeSubPath("/srv/work/repo/pkg/main.go", "/srv/work/repo")).toBe("pkg/main.go");

    // Forbidden escapes & external absolute paths -> 403 FORBIDDEN
    const badCases: Array<[string, string, string?]> = [
      ["../secret.txt", winRoot],
      ["src/../../secret.txt", winRoot],
      ["C:\\Windows\\System32", winRoot],
      ["/etc/passwd", winRoot],
      ["D:\\代码\\other\\file.ts", winRoot],
      ["D:\\代码\\test\\other\\outside-base.ts", winRoot, "src"],
      ["/srv/other/file.go", "/srv/work/repo"],
    ];
    for (const [raw, wd, base] of badCases) {
      let caught: unknown;
      try {
        normalizeEdgeSubPath(raw, wd, base);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AppError);
      expect((caught as AppError).status).toBe(403);
      expect((caught as AppError).code).toBe("FORBIDDEN");
    }
  });

  it("runs edge employee batch scout_run across all 4 read-only RPC tools, enforces NODE_OFFLINE fast-fail with zero lease leak, supports local cross-device scout, respects 423 HUB_LOCKED, and omits /tmp/hub-scout-repos for edge hints", async () => {
    const hubDir = makeTempDir("hub-h29-edge-scout-");
    process.env.HUB_BOT_DIR = hubDir;
    delete process.env.HUB_API_TOKEN;

    let locked = false;
    const observedToolOutputs: Array<{ name: string; content: string }> = [];
    const llmStepByLane = new Map<string, number>();

    // Scripted mock OpenAI-compatible Scout LLM that exercises all 4 read-only tools -> finish
    const mockScoutFetch: ScoutFetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        user?: string;
        messages?: Array<{ role: string; name?: string; content?: unknown }>;
      };
      const lane = body.user ?? "default";
      const msgs = body.messages ?? [];
      for (const m of msgs) {
        if (m.role === "tool" && typeof m.content === "string" && m.name) {
          observedToolOutputs.push({ name: m.name, content: m.content });
        }
      }

      const step = (llmStepByLane.get(lane) ?? 0) + 1;
      llmStepByLane.set(lane, step);

      const userPrompt = String(msgs.find((m) => m.role === "user")?.content ?? "");

      if (userPrompt.includes("FULL_FOUR_TOOLS")) {
        if (step === 1) {
          return Response.json({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_tree",
                      type: "function",
                      function: { name: "list_tree", arguments: JSON.stringify({ max_depth: 3 }) },
                    },
                    {
                      id: "call_find",
                      type: "function",
                      function: { name: "find_files", arguments: JSON.stringify({ pattern: "*.ts" }) },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 120, completion_tokens: 25 },
          });
        }
        if (step === 2) {
          return Response.json({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_grep",
                      type: "function",
                      function: {
                        name: "grep_code",
                        arguments: JSON.stringify({ pattern: "bootEdgeApp", glob: "*.ts" }),
                      },
                    },
                    {
                      id: "call_read",
                      type: "function",
                      function: {
                        name: "read_slice",
                        arguments: JSON.stringify({
                          // Deliberately pass full Windows path with lowercase drive letter to test prefix strip
                          path: "d:/代码/win-app/src/app.ts",
                          start_line: 1,
                          end_line: 10,
                        }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 240, completion_tokens: 30 },
          });
        }
        return Response.json({
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_finish",
                    type: "function",
                    function: {
                      name: "finish",
                      arguments: JSON.stringify({
                        summary: "Verified Windows edge entry at src/app.ts:L1-L3 (bootEdgeApp).",
                      }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 320, completion_tokens: 20 },
        });
      }

      // Simple slice task: read app.ts directly then finish
      if (step === 1) {
        return Response.json({
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_read_sub",
                    type: "function",
                    function: {
                      name: "read_slice",
                      arguments: JSON.stringify({ path: "app.ts", start_line: 1, end_line: 5 }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 15 },
        });
      }
      return Response.json({
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call_finish_sub",
                  type: "function",
                  function: {
                    name: "finish",
                    arguments: JSON.stringify({ summary: "Scoped sub-dir check passed (src/app.ts:L2)." }),
                  },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 150, completion_tokens: 15 },
      });
    };

    const store = new BotStore(hubDir);
    const manager = new BotRuntimeManager({
      store,
      isHubLocked: () => locked,
      scoutFetchImpl: mockScoutFetch,
      streamCoalesceMs: 0,
      crashRecoveryDelayMs: -1,
      log: () => {},
      logError: () => {},
    });
    activeManagers.push(manager);

    // Enable scout with a localOnly mock provider
    manager.scout.saveConfig({
      enabled: true,
      defaultProvider: "mock-scout",
      maxConcurrency: 4,
      providers: [
        {
          name: "mock-scout",
          baseUrl: "http://127.0.0.1:9999/v1",
          defaultModel: "scout-mini",
          models: [{ id: "scout-mini" }],
          localOnly: true,
        },
      ],
    });

    const localLeader = store.createBot({
      name: "本机架构师",
      tier: "leader",
      framework: "antigravity",
      frameworkConfig: { workingDir: hubDir },
    });

    const paired = manager.edgeNodes.pairNode("Win11-Scout");
    const edgeBot = store.createBot({
      name: "Win开发员工",
      tier: "worker",
      reportsTo: localLeader.id,
      framework: "opencode",
      frameworkConfig: { workingDir: "D:\\代码\\win-app" },
      executionHost: {
        kind: "edge",
        nodeId: paired.node.pairingId,
        remoteBotId: "nbot-win-scout",
        nodeLabel: "Win11-Scout",
      },
    });

    // 1. Prompt hints & MCP instructions omit `/tmp/hub-scout-repos` for edge bots, preserve for local bots
    const edgePromptHint = manager.scout.buildPromptHint(edgeBot.workspaceId, { isEdgeBot: true }) ?? "";
    const edgeMcpInstr = manager.scout.buildMcpInstructions(edgeBot.workspaceId, { isEdgeBot: true }) ?? "";
    const localPromptHint = manager.scout.buildPromptHint(localLeader.workspaceId, { isEdgeBot: false }) ?? "";
    expect(edgePromptHint).not.toContain("hub-scout-repos");
    expect(edgeMcpInstr).not.toContain("hub-scout-repos");
    expect(edgeMcpInstr).toContain("边缘设备");
    expect(localPromptHint).toContain("hub-scout-repos");

    const edgeToolsList = listToolsForBot({
      botId: edgeBot.id,
      manager,
      restartHandler: requestHubRestart,
      isHubLocked: () => locked,
    });
    const edgeRunDesc = edgeToolsList.find((t) => t.name === "scout_run")?.description ?? "";
    expect(edgeRunDesc).not.toContain("hub-scout-repos");

    const server = startHttpServer({ port: 0, host: "127.0.0.1" }, manager);
    activeServers.push(server);
    const wsBase = `ws://127.0.0.1:${server.port}`;

    const rpcLog: Array<{ method: string; params: Record<string, unknown> }> = [];
    const connectEdge = async () => {
      const ws = new WebSocket(`${wsBase}/ws/node?token=${encodeURIComponent(paired.nodeToken)}`);
      activeSockets.push(ws);
      let ready = false;

      const remoteView: NodeBotView = {
        bot: {
          id: "nbot-win-scout",
          name: "Win开发员工",
          description: "",
          framework: "opencode",
          workingDir: "D:\\代码\\win-app",
          enabled: true,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        runtime: { status: "running", activeTurns: 0, updatedAt: new Date().toISOString() },
      };

      ws.onmessage = (rawEv) => {
        const frame = JSON.parse(String(rawEv.data)) as Record<string, unknown>;
        if (frame.type === "hub_welcome") {
          ws.send(
            JSON.stringify({
              type: "node_hello",
              nodeId: "node-win-scout",
              name: "Win11-Box",
              os: "windows",
              arch: "amd64",
              bots: [remoteView],
              ts: new Date().toISOString(),
            }),
          );
          ready = true;
          return;
        }
        if (frame.type === "rpc_request") {
          const reqId = String(frame.reqId);
          const method = String(frame.method);
          const params = (frame.params ?? {}) as Record<string, unknown>;
          rpcLog.push({ method, params });

          if (method === "list_files") {
            ws.send(
              JSON.stringify({
                type: "rpc_response",
                reqId,
                ok: true,
                data: {
                  botId: "nbot-win-scout",
                  root: "D:\\代码\\win-app",
                  entries: [
                    { path: "src", name: "src", isDir: true, sizeBytes: 0 },
                    { path: "src/app.ts", name: "app.ts", isDir: false, sizeBytes: 84 },
                    { path: "README.md", name: "README.md", isDir: false, sizeBytes: 32 },
                  ],
                  truncated: false,
                },
              }),
            );
            return;
          }

          if (method === "grep_files") {
            ws.send(
              JSON.stringify({
                type: "rpc_response",
                reqId,
                ok: true,
                data: {
                  botId: "nbot-win-scout",
                  query: params.query,
                  matches: [
                    { path: "src/app.ts", line: 2, text: "export function bootEdgeApp() { return 42; }" },
                    { path: "README.md", line: 1, text: "mentions bootEdgeApp in docs" },
                  ],
                  truncated: false,
                },
              }),
            );
            return;
          }

          if (method === "read_file") {
            ws.send(
              JSON.stringify({
                type: "rpc_response",
                reqId,
                ok: true,
                data: {
                  botId: "nbot-win-scout",
                  path: params.path,
                  content: "// entry\nexport function bootEdgeApp() { return 42; }\nexport const ok = true;",
                  totalLines: 3,
                  startLine: 1,
                  endLine: 3,
                  truncated: false,
                  binary: false,
                },
              }),
            );
          }
        }
      };

      await waitFor(() => ready && manager.edgeNodes.getNodeView("node-win-scout")?.online === true);
      return ws;
    };

    const ws1 = await connectEdge();

    // 2. Edge employee calls scout_run with batch tasks[] (root + scoped sub-dir "src")
    const edgeBatchRes = await callToolForBot(
      {
        botId: edgeBot.id,
        manager,
        restartHandler: requestHubRestart,
        isHubLocked: () => locked,
      },
      "scout_run",
      {
        tasks: [
          { label: "win-full", task: "FULL_FOUR_TOOLS inspect win app" },
          { label: "win-sub", task: "inspect scoped src dir", dir: "src" },
        ],
        waitMs: 10_000,
      },
    );
    expect(edgeBatchRes?.isError).toBeUndefined();
    const batchSnapshot = JSON.parse(edgeBatchRes!.content[0]?.text ?? "{}") as {
      status: string;
      items: Array<{ status: string; summary?: string }>;
    };
    expect(batchSnapshot.status).toBe("completed");
    expect(batchSnapshot.items).toHaveLength(2);
    expect(batchSnapshot.items[0]?.status).toBe("ok");
    expect(batchSnapshot.items[0]?.summary).toContain("src/app.ts:L1-L3");
    expect(batchSnapshot.items[1]?.status).toBe("ok");

    // Verify exact formatted outputs passed back to LLM (tree, glob-filtered find/grep, L<n>: read_slice)
    const treeOut = observedToolOutputs.find((o) => o.name === "list_tree")?.content ?? "";
    const findOut = observedToolOutputs.find((o) => o.name === "find_files")?.content ?? "";
    const grepOut = observedToolOutputs.find((o) => o.name === "grep_code")?.content ?? "";
    const readOut = observedToolOutputs.find((o) => o.name === "read_slice")?.content ?? "";
    expect(treeOut).toContain("src/");
    expect(treeOut).toContain("  app.ts");
    expect(findOut).toBe("src/app.ts");
    expect(grepOut).toBe("src/app.ts:L2: export function bootEdgeApp() { return 42; }");
    expect(readOut).toContain("# src/app.ts (L1-L3 / total 3)");
    expect(readOut).toContain("L2: export function bootEdgeApp() { return 42; }");
    expect(rpcLog.some((r) => r.method === "read_file" && r.params.path === "src/app.ts")).toBe(true);

    // 3. Local L1 leader calls scout_run cross-device with nodeKey + remoteBotId
    const crossRes = await callToolForBot(
      {
        botId: localLeader.id,
        manager,
        restartHandler: requestHubRestart,
        isHubLocked: () => locked,
      },
      "scout_run",
      {
        nodeKey: "node-win-scout",
        remoteBotId: "nbot-win-scout",
        dir: "src",
        task: "cross-device inspect src/app.ts",
        waitMs: 10_000,
      },
    );
    expect(crossRes?.isError).toBeUndefined();
    const crossJson = JSON.parse(crossRes!.content[0]?.text ?? "{}") as {
      status: string;
      items: Array<{ status: string }>;
    };
    expect(crossJson.status).toBe("completed");
    expect(crossJson.items[0]?.status).toBe("ok");

    // 4. 423 HUB_LOCKED still blocks edge scout_run
    locked = true;
    const lockedRes = await callToolForBot(
      {
        botId: edgeBot.id,
        manager,
        restartHandler: requestHubRestart,
        isHubLocked: () => locked,
      },
      "scout_run",
      { task: "should be blocked" },
    );
    expect(lockedRes?.isError).toBe(true);
    expect(lockedRes?.content[0]?.text).toContain("423 HUB_LOCKED");
    locked = false;

    // 5. Edge node offline -> fast-fail NODE_OFFLINE with ZERO leaked leases
    ws1.close();
    await waitFor(() => manager.edgeNodes.getNodeView("node-win-scout")?.online === false);

    const offlineRes = await callToolForBot(
      {
        botId: edgeBot.id,
        manager,
        restartHandler: requestHubRestart,
        isHubLocked: () => locked,
      },
      "scout_run",
      { task: "offline check", keepAlive: true },
    );
    expect(offlineRes?.isError).toBe(true);
    expect(offlineRes?.content[0]?.text).toContain("NODE_OFFLINE");
    expect(manager.scout.leases.listLeases()).toHaveLength(0);
  });
});
