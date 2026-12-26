/**
 * Hub-Bot — Edge Node Pairing Store (`<HUB_DIR>/state/nodes.json`)
 *
 * Security invariants:
 *   - 0700 dir / 0600 file atomic persistence with corruption quarantine
 *   - Pure read methods NEVER create directories or files
 *   - Plaintext `nodeToken` (`hn_<48hex>`) is NEVER persisted; only SHA-256 `tokenHash`
 *   - Token verification strictly uses `crypto.timingSafeEqual`
 */

import crypto from "node:crypto";
import path from "node:path";
import { readJsonSafeWithQuarantine, writeJsonAtomicSafe } from "../core/atomic-store.js";
import { createLogger } from "../core/logger.js";
import type { DetectedFramework, EdgeNodePairingRecord, GitEngineInfo, NodeBotView } from "./types.js";

const nodesStoreLogger = createLogger({ module: "nodes" });

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const NODE_TOKEN_PREFIX = "hn_";
const MAX_LABEL_LEN = 80;

interface NodesStoreFile {
  version: 1;
  nodes: EdgeNodePairingRecord[];
}

export function hashEdgeNodeToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken, "utf-8").digest("hex");
}

function isValidPairingRecord(raw: unknown): raw is EdgeNodePairingRecord {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Partial<EdgeNodePairingRecord>;
  return (
    typeof r.pairingId === "string" &&
    r.pairingId.trim().length > 0 &&
    typeof r.label === "string" &&
    typeof r.tokenHash === "string" &&
    SHA256_HEX_RE.test(r.tokenHash) &&
    typeof r.tokenPreview === "string" &&
    typeof r.createdAt === "string"
  );
}

function isValidStoreFile(raw: unknown): raw is NodesStoreFile {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Partial<NodesStoreFile>;
  return Array.isArray(obj.nodes);
}

export interface EdgeNodeStoreOptions {
  hubDir: string;
  now?: () => Date;
}

export class EdgeNodeStore {
  readonly hubDir: string;
  readonly filePath: string;
  private readonly nowFn: () => Date;

  constructor(opts: EdgeNodeStoreOptions) {
    this.hubDir = opts.hubDir;
    this.filePath = path.join(this.hubDir, "state", "nodes.json");
    this.nowFn = opts.now ?? (() => new Date());
  }

  private readAllRaw(): EdgeNodePairingRecord[] {
    const parsed = readJsonSafeWithQuarantine<NodesStoreFile | null>(this.filePath, null, {
      validate: isValidStoreFile,
      logger: nodesStoreLogger,
    });
    if (!parsed || !Array.isArray(parsed.nodes)) return [];
    return parsed.nodes.filter(isValidPairingRecord);
  }

  private writeAllRaw(nodes: EdgeNodePairingRecord[]): void {
    const payload: NodesStoreFile = {
      version: 1,
      nodes,
    };
    writeJsonAtomicSafe(this.filePath, payload, {
      dirMode: 0o700,
      fileMode: 0o600,
      logger: nodesStoreLogger,
    });
  }

  /**
   * Pure read: lists all paired edge node records without creating files/dirs.
   */
  listPairings(): EdgeNodePairingRecord[] {
    return this.readAllRaw().map((r) => ({ ...r }));
  }

  getByPairingId(pairingId: string): EdgeNodePairingRecord | null {
    const clean = pairingId.trim();
    if (!clean) return null;
    const found = this.readAllRaw().find((r) => r.pairingId === clean);
    return found ? { ...found } : null;
  }

  /**
   * Resolves a pairing record by either `pairingId` (priority) or self-reported `nodeId`.
   */
  resolveByKey(nodeKey: string): EdgeNodePairingRecord | null {
    const clean = nodeKey.trim();
    if (!clean) return null;
    const all = this.readAllRaw();
    const byPairing = all.find((r) => r.pairingId === clean);
    if (byPairing) return { ...byPairing };
    const byNodeId = all.find((r) => r.nodeId === clean);
    return byNodeId ? { ...byNodeId } : null;
  }

  /**
   * Constant-time SHA-256 token verification (`crypto.timingSafeEqual`).
   * Pure read: never creates files or writes to disk.
   */
  authenticateToken(rawToken: string): EdgeNodePairingRecord | null {
    const trimmed = typeof rawToken === "string" ? rawToken.trim() : "";
    if (!trimmed || !trimmed.startsWith(NODE_TOKEN_PREFIX) || trimmed.length < NODE_TOKEN_PREFIX.length + 16) {
      return null;
    }
    const candidateBuf = Buffer.from(hashEdgeNodeToken(trimmed), "hex");
    const all = this.readAllRaw();
    let matched: EdgeNodePairingRecord | null = null;
    for (const rec of all) {
      if (!SHA256_HEX_RE.test(rec.tokenHash)) continue;
      const storedBuf = Buffer.from(rec.tokenHash, "hex");
      if (storedBuf.length === candidateBuf.length && crypto.timingSafeEqual(candidateBuf, storedBuf)) {
        matched = { ...rec };
      }
    }
    return matched;
  }

  createPairing(rawLabel?: string): { record: EdgeNodePairingRecord; nodeToken: string } {
    const now = this.nowFn();
    const nowIso = now.toISOString();
    const all = this.readAllRaw();

    const cleanLabel = (rawLabel ?? "").trim().slice(0, MAX_LABEL_LEN) || `边缘设备 #${all.length + 1}`;
    const pairingId = `pair-${now.getTime().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
    const nodeToken = `${NODE_TOKEN_PREFIX}${crypto.randomBytes(24).toString("hex")}`;
    const tokenHash = hashEdgeNodeToken(nodeToken);
    const tokenPreview = `${NODE_TOKEN_PREFIX}***`;

    const record: EdgeNodePairingRecord = {
      pairingId,
      label: cleanLabel,
      tokenHash,
      tokenPreview,
      createdAt: nowIso,
    };

    this.writeAllRaw([...all, record]);
    nodesStoreLogger.info("已签发边缘节点配对令牌", {
      pairingId,
      label: cleanLabel,
    });
    return { record: { ...record }, nodeToken };
  }

  updateMetadata(
    pairingId: string,
    patch: {
      nodeId?: string;
      name?: string;
      hostname?: string;
      os?: string;
      arch?: string;
      version?: string;
      botsSnapshot?: NodeBotView[];
      detectedFrameworks?: DetectedFramework[];
      gitEngine?: GitEngineInfo;
      lastSeenAt?: string;
    },
  ): EdgeNodePairingRecord | null {
    const clean = pairingId.trim();
    if (!clean) return null;
    const all = this.readAllRaw();
    const idx = all.findIndex((r) => r.pairingId === clean);
    if (idx === -1) return null;

    const current = all[idx]!;
    const updated: EdgeNodePairingRecord = {
      ...current,
      ...(patch.nodeId !== undefined && patch.nodeId.trim() ? { nodeId: patch.nodeId.trim() } : {}),
      ...(patch.name !== undefined && patch.name.trim() ? { name: patch.name.trim() } : {}),
      ...(patch.hostname !== undefined && patch.hostname.trim() ? { hostname: patch.hostname.trim() } : {}),
      ...(patch.os !== undefined && patch.os.trim() ? { os: patch.os.trim() } : {}),
      ...(patch.arch !== undefined && patch.arch.trim() ? { arch: patch.arch.trim() } : {}),
      ...(patch.version !== undefined && patch.version.trim() ? { version: patch.version.trim() } : {}),
      ...(patch.botsSnapshot !== undefined ? { botsSnapshot: patch.botsSnapshot } : {}),
      ...(patch.detectedFrameworks !== undefined ? { detectedFrameworks: patch.detectedFrameworks } : {}),
      ...(patch.gitEngine !== undefined ? { gitEngine: patch.gitEngine } : {}),
      ...(patch.lastSeenAt !== undefined ? { lastSeenAt: patch.lastSeenAt } : {}),
    };

    const next = [...all];
    next[idx] = updated;
    this.writeAllRaw(next);
    return { ...updated };
  }

  deletePairing(nodeKey: string): EdgeNodePairingRecord | null {
    const target = this.resolveByKey(nodeKey);
    if (!target) return null;
    const all = this.readAllRaw();
    const next = all.filter((r) => r.pairingId !== target.pairingId);
    if (next.length === all.length) return null;
    this.writeAllRaw(next);
    nodesStoreLogger.info("已吊销边缘节点配对记录", {
      pairingId: target.pairingId,
      ...(target.nodeId ? { nodeId: target.nodeId } : {}),
    });
    return target;
  }
}
