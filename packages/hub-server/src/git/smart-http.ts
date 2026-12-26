/**
 * Hub-Bot — Lightweight Git Smart HTTP Handler (`/git/:workspaceId/:repo.git/*`)
 *
 * Security & protocol guarantees:
 *   - ZERO external npm dependencies (`Bun.spawn` -> `git upload-pack/receive-pack --stateless-rpc` + `node:zlib`)
 *   - Independent auth supporting Bearer, Basic (git CLI / go-git), and Dashboard Session Cookie:
 *       * Admin (`readAuthToken()` / cookie / dev no-token) -> full `upload-pack` & `receive-pack`
 *       * Edge Node (`hn_*` verified via `EdgeNodeRegistry.authenticateNodeToken`) ->
 *         `upload-pack` allowed; `receive-pack` STRICTLY enforced via pkt-line parsing to `refs/heads/bot/*` ONLY!
 *       * Unauthenticated -> `401` + `WWW-Authenticate: Basic realm="Hub-Bot Git"`
 *   - `423 HUB_LOCKED`: allows read-only `upload-pack`, blocks mutating `receive-pack`
 *   - Supports `Content-Encoding: gzip` with a strict 50 MB decompressed & raw body hard cap
 */

import crypto from "node:crypto";
import fs from "node:fs";
import zlib from "node:zlib";
import { readAuthToken } from "../core/config.js";
import { apiError } from "../core/http.js";
import { createLogger } from "../core/logger.js";
import type { EdgeNodeRegistry } from "../nodes/registry.js";
import { hasDashboardSession } from "../routes/dashboard.js";
import type { InternalGitStore } from "./store.js";
import type { GitReceivePackRefUpdate } from "./types.js";

const gitHttpLogger = createLogger({ module: "git" });

export const MAX_GIT_HTTP_BODY_BYTES = 50 * 1024 * 1024; // 50 MB hard cap
const GIT_SMART_HTTP_TIMEOUT_MS = 60_000;

const GIT_ROUTE_RE =
  /^\/git\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})\.git\/(info\/refs|git-upload-pack|git-receive-pack)$/;

const HEX_OID_RE = /^[a-f0-9]{40}([a-f0-9]{24})?$/i;
const ALLOWED_EDGE_BOT_REF_RE = /^refs\/heads\/bot\/[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/;

type GitActor =
  | { role: "admin" }
  | { role: "edge_node"; pairingId: string };

export interface GitSmartHttpDeps {
  gitRepos: InternalGitStore;
  edgeNodes: EdgeNodeRegistry;
  isHubLocked: () => boolean;
}

export function encodePktLine(text: string): Uint8Array {
  const payload = Buffer.from(text, "utf-8");
  const lenHex = (payload.byteLength + 4).toString(16).padStart(4, "0");
  return Buffer.concat([Buffer.from(lenHex, "ascii"), payload]);
}

/**
 * Parses leading pkt-line ref-update commands from a `git-receive-pack` Smart HTTP body
 * up to the terminating flush packet (`0000`).
 */
export function parseReceivePackRefUpdates(body: Uint8Array): GitReceivePackRefUpdate[] {
  const updates: GitReceivePackRefUpdate[] = [];
  if (body.byteLength === 0) return updates;

  let offset = 0;
  let sawFlush = false;

  while (offset + 4 <= body.byteLength) {
    const lenHex = Buffer.from(body.subarray(offset, offset + 4)).toString("ascii");
    if (!/^[0-9a-fA-F]{4}$/.test(lenHex)) {
      throw new Error("非法的 Git pkt-line 头部长度字段");
    }
    const pktLen = Number.parseInt(lenHex, 16);
    if (pktLen === 0) {
      // Flush packet terminates the ref-update command section before the PACK payload
      sawFlush = true;
      break;
    }
    if (pktLen < 4 || offset + pktLen > body.byteLength) {
      throw new Error(`非法的 Git pkt-line 长度: ${pktLen}`);
    }

    const lineBytes = body.subarray(offset + 4, offset + pktLen);
    offset += pktLen;

    // Capabilities follow the first NUL byte on the first command line
    const nulIdx = lineBytes.indexOf(0);
    const cmdBytes = nulIdx === -1 ? lineBytes : lineBytes.subarray(0, nulIdx);
    const cmdLine = Buffer.from(cmdBytes).toString("utf-8").replace(/\r?\n$/, "");
    if (!cmdLine.trim()) continue;

    const parts = cmdLine.split(" ");
    if (parts.length !== 3) {
      throw new Error(`非法的 Git ref 更新指令格式: ${cmdLine.slice(0, 80)}`);
    }
    const [oldOid, newOid, refName] = parts as [string, string, string];
    if (!HEX_OID_RE.test(oldOid) || !HEX_OID_RE.test(newOid) || !refName) {
      throw new Error(`非法的 Git OID 或引用名称: ${refName}`);
    }
    updates.push({ oldOid, newOid, refName });
  }

  if (!sawFlush) {
    throw new Error("Git receive-pack 缺少结束 flush 包 (0000)");
  }

  return updates;
}

export function isAllowedEdgePushRef(refName: string): boolean {
  if (!ALLOWED_EDGE_BOT_REF_RE.test(refName)) return false;
  if (refName.includes("..") || refName.includes("//") || refName.endsWith("/") || refName.endsWith(".lock")) {
    return false;
  }
  return true;
}

function extractAuthTokenCandidate(req: Request): string | null {
  const authHeader = req.headers.get("Authorization")?.trim() ?? "";
  if (!authHeader) return null;

  if (/^Bearer\s+/i.test(authHeader)) {
    return authHeader.replace(/^Bearer\s+/i, "").trim();
  }
  if (/^Basic\s+/i.test(authHeader)) {
    const encoded = authHeader.replace(/^Basic\s+/i, "").trim();
    try {
      const decoded = Buffer.from(encoded, "base64").toString("utf-8");
      const colonIdx = decoded.indexOf(":");
      if (colonIdx === -1) return decoded.trim();
      const user = decoded.slice(0, colonIdx).trim();
      const pass = decoded.slice(colonIdx + 1).trim();
      return pass || user;
    } catch {
      return "";
    }
  }
  return "";
}

function safeEqualToken(a: string, b: string): boolean {
  const digestA = crypto.createHash("sha256").update(a, "utf-8").digest();
  const digestB = crypto.createHash("sha256").update(b, "utf-8").digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

function authenticateGitRequest(req: Request, deps: GitSmartHttpDeps): GitActor | null {
  const apiToken = readAuthToken();
  const candidate = extractAuthTokenCandidate(req);

  if (candidate !== null) {
    if (apiToken && safeEqualToken(candidate, apiToken)) {
      return { role: "admin" };
    }
    const edgePairing = deps.edgeNodes.authenticateNodeToken(candidate);
    if (edgePairing) {
      return { role: "edge_node", pairingId: edgePairing.pairingId };
    }
    return null;
  }

  if (hasDashboardSession(req, apiToken)) {
    return { role: "admin" };
  }
  if (!apiToken) {
    return { role: "admin" };
  }
  return null;
}

function unauthorizedGitResponse(requestId: string): Response {
  return new Response("Authentication required", {
    status: 401,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "WWW-Authenticate": 'Basic realm="Hub-Bot Git"',
      "X-Request-Id": requestId,
    },
  });
}

async function readBoundedGitBody(req: Request): Promise<
  | { ok: true; bytes: Uint8Array }
  | { ok: false; status: 400 | 413; message: string }
> {
  const contentLengthRaw = req.headers.get("Content-Length");
  if (contentLengthRaw) {
    const parsedLen = Number.parseInt(contentLengthRaw, 10);
    if (Number.isFinite(parsedLen) && parsedLen > MAX_GIT_HTTP_BODY_BYTES) {
      return { ok: false, status: 413, message: "Git 请求体超过 50 MB 硬上限" };
    }
  }

  if (!req.body) {
    return { ok: true, bytes: new Uint8Array(0) };
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > MAX_GIT_HTTP_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 413, message: "Git 请求体超过 50 MB 硬上限" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const raw = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)), total);
  const contentEncoding = (req.headers.get("Content-Encoding") ?? "").toLowerCase();
  if (contentEncoding.includes("gzip")) {
    try {
      const unzipped = zlib.gunzipSync(raw, { maxOutputLength: MAX_GIT_HTTP_BODY_BYTES });
      return { ok: true, bytes: new Uint8Array(unzipped.buffer, unzipped.byteOffset, unzipped.byteLength) };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ERR_BUFFER_TOO_LARGE") {
        return { ok: false, status: 413, message: "Git gzip 解压后请求体超过 50 MB 硬上限" };
      }
      return { ok: false, status: 400, message: "无法解压 Git gzip 请求体" };
    }
  }

  return { ok: true, bytes: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength) };
}

async function runStatelessGitRpc(
  subcommand: "upload-pack" | "receive-pack",
  args: string[],
  stdinBytes?: Uint8Array,
): Promise<{ code: number; stdout: Uint8Array; stderr: string }> {
  const proc = Bun.spawn(["git", subcommand, ...args], {
    stdin: stdinBytes !== undefined ? "pipe" : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
    },
  });

  const timer = setTimeout(() => {
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore
    }
  }, GIT_SMART_HTTP_TIMEOUT_MS);
  timer.unref?.();

  try {
    if (stdinBytes !== undefined && proc.stdin) {
      if (stdinBytes.byteLength > 0) {
        proc.stdin.write(stdinBytes);
      }
      proc.stdin.end();
    }

    const [stdoutBuf, stderr, code] = await Promise.all([
      new Response(proc.stdout).arrayBuffer(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    return {
      code,
      stdout: new Uint8Array(stdoutBuf),
      stderr,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function handleGitSmartHttp(
  req: Request,
  url: URL,
  deps: GitSmartHttpDeps,
  requestId: string,
): Promise<Response | null> {
  if (!url.pathname.startsWith("/git/")) {
    return null;
  }

  const match = GIT_ROUTE_RE.exec(url.pathname);
  if (!match) {
    return apiError(requestId, 404, "ROUTE_NOT_FOUND", `未找到内部 Git 端点: ${url.pathname}`);
  }

  const workspaceId = match[1]!;
  const repoName = match[2]!;
  const action = match[3] as "info/refs" | "git-upload-pack" | "git-receive-pack";

  // 1. Independent Git Auth (Bearer / Basic / Cookie / Edge hn_* token)
  const actor = authenticateGitRequest(req, deps);
  if (!actor) {
    return unauthorizedGitResponse(requestId);
  }

  // 2. Determine service & check 423 HUB_LOCKED (allow upload-pack, block receive-pack)
  let service: "git-upload-pack" | "git-receive-pack";
  if (action === "info/refs") {
    if (req.method !== "GET") {
      return apiError(requestId, 405, "VALIDATION_ERROR", "info/refs 仅支持 GET 请求");
    }
    const requested = url.searchParams.get("service")?.trim();
    if (requested !== "git-upload-pack" && requested !== "git-receive-pack") {
      return apiError(
        requestId,
        403,
        "FORBIDDEN",
        "仅支持 Smart HTTP 服务 git-upload-pack 与 git-receive-pack",
      );
    }
    service = requested;
  } else {
    if (req.method !== "POST") {
      return apiError(requestId, 405, "VALIDATION_ERROR", `${action} 仅支持 POST 请求`);
    }
    service = action;
  }

  if (service === "git-receive-pack" && deps.isHubLocked()) {
    return apiError(
      requestId,
      423,
      "HUB_LOCKED",
      "Hub 当前处于紧急锁定状态，已暂停 Git 推送（仍允许只读拉取）",
    );
  }

  // 3. Locate bare repo (pure check, never auto-create)
  let repoPath: string;
  try {
    repoPath = deps.gitRepos.repoDir(workspaceId, repoName);
  } catch {
    return apiError(requestId, 400, "VALIDATION_ERROR", "非法的仓库标识符");
  }
  if (!fs.existsSync(repoPath)) {
    return apiError(requestId, 404, "REPO_NOT_FOUND", `内部 Git 仓库不存在: ${workspaceId}/${repoName}`);
  }

  const subcommand = service === "git-upload-pack" ? "upload-pack" : "receive-pack";

  // 4. GET .../info/refs?service=...
  if (action === "info/refs") {
    const res = await runStatelessGitRpc(subcommand, ["--stateless-rpc", "--advertise-refs", repoPath]);
    if (res.code !== 0) {
      gitHttpLogger.error("Git advertise-refs 执行失败", {
        requestId,
        workspaceId,
        repoName,
        service,
        stderr: res.stderr.slice(0, 300),
      });
      return apiError(requestId, 500, "INTERNAL_ERROR", "内部 Git 引用通告失败");
    }

    const header = encodePktLine(`# service=${service}\n`);
    const flush = Buffer.from("0000", "ascii");
    const body = Buffer.concat([header, flush, res.stdout]);
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": `application/x-${service}-advertisement`,
        "Cache-Control": "no-cache",
        "X-Request-Id": requestId,
      },
    });
  }

  // 5. POST .../git-upload-pack or .../git-receive-pack
  const readRes = await readBoundedGitBody(req);
  if (!readRes.ok) {
    return apiError(
      requestId,
      readRes.status,
      "VALIDATION_ERROR",
      readRes.message,
    );
  }

  // 6. Edge node receive-pack pkt-line branch guard: STRICTLY `refs/heads/bot/*` ONLY!
  if (service === "git-receive-pack" && actor.role === "edge_node") {
    let refUpdates: GitReceivePackRefUpdate[];
    try {
      refUpdates = parseReceivePackRefUpdates(readRes.bytes);
    } catch (err) {
      return apiError(
        requestId,
        400,
        "VALIDATION_ERROR",
        err instanceof Error ? err.message : "无法解析 Git receive-pack 指令",
      );
    }

    for (const upd of refUpdates) {
      if (!isAllowedEdgePushRef(upd.refName)) {
        gitHttpLogger.warn("已拦截边缘节点向受保护或非 bot/* 分支的 Git 推送", {
          requestId,
          pairingId: actor.pairingId,
          workspaceId,
          repoName,
          refName: upd.refName,
        });
        return apiError(
          requestId,
          403,
          "FORBIDDEN",
          `边缘节点仅允许推送 refs/heads/bot/* 分支，已拒绝更新受保护引用: ${upd.refName}`,
        );
      }
    }
  }

  const rpcRes = await runStatelessGitRpc(subcommand, ["--stateless-rpc", repoPath], readRes.bytes);
  if (rpcRes.code !== 0) {
    gitHttpLogger.error("Git Smart HTTP RPC 执行失败", {
      requestId,
      workspaceId,
      repoName,
      service,
      stderr: rpcRes.stderr.slice(0, 300),
    });
    return apiError(requestId, 500, "INTERNAL_ERROR", `内部 Git ${service} 执行失败`);
  }

  return new Response(Buffer.from(rpcRes.stdout), {
    status: 200,
    headers: {
      "Content-Type": `application/x-${service}-result`,
      "Cache-Control": "no-cache",
      "X-Request-Id": requestId,
    },
  });
}
