/**
 * Hub-Bot — Multi-L1 Coordinated Safe Restart Gate & Active-Turn Drain Receipt (`HUB-44`)
 *
 * Extracted from `BotRuntimeManager` via explicit `RestartCoordinatorHost` DI
 * (ZERO imports of `manager.ts` — strictly acyclic, 0 external deps, 0 console.log).
 *
 * Dual-gate state machine (in-memory, auto-cleared on Hub restart, default TTL 15 min):
 *   1. Active-task drain gate: blocks immediate restart when other Bots have active turns,
 *      and automatically dispatches a `system:restart-coordinator` wakeup receipt once drained.
 *   2. Peer L1 approval gate: when other enabled online/parked local L1 leaders exist in the
 *      same workspace, sends wakeup approval requests and waits for unanimous approval (auto-waiving
 *      any peer L1 that later goes offline/disabled to prevent deadlocks).
 *   3. Single online L1 + idle workspace => zero-friction immediate pass-through.
 *   4. Re-invoking with `requestId` performs real-time TOCTOU re-check of both gates.
 */

import crypto from "node:crypto";
import { AppError } from "../core/http.js";
import { createLogger } from "../core/logger.js";
import type { ActiveBusyBotWarning, HubRestartResponse } from "./hub-restart.js";
import type {
  BotRecord,
  MailboxDeliveryMode,
  MailboxMessageKind,
  RestartRequestRecord,
  RestartRequestStatus,
} from "./types.js";

export type { RestartRequestRecord, RestartRequestStatus };

const restartCoordLogger = createLogger({ module: "restart-coordinator" });

const DEFAULT_RESTART_REQUEST_TTL_MS = 15 * 60_000;

export interface RestartCoordinatorHost {
  getBot(botId: string): BotRecord | undefined;
  listOnlinePeerLeaders(workspaceId: string, excludeBotId: string): BotRecord[];
  isPeerLeaderOnline(botId: string): boolean;
  listActiveBusyBots(excludeBotId?: string): ActiveBusyBotWarning[];
  markRestartRequested(botId: string): void;
  sendMailboxMessage(input: {
    fromBotId: string;
    to: string;
    kind?: MailboxMessageKind;
    deliveryMode?: MailboxDeliveryMode;
    subject?: string;
    body: string;
  }): { autoWakeScheduled: boolean };
  now(): Date;
}

export interface EvaluateOrRequestRestartInput {
  requesterBotId: string;
  confirm: boolean;
  reason: string;
  sync?: boolean;
  sourceDir?: string;
  resumePrompt?: string;
  autoResume?: boolean;
  originChannel?: string;
  requestId?: string;
  executeNow: (params: {
    confirm: boolean;
    reason: string;
    sync: boolean;
    sourceDir?: string;
    resumePrompt?: string;
    autoResume?: boolean;
    originChannel?: string;
  }) => HubRestartResponse;
}

export interface RespondRestartRequestInput {
  responderBotId: string;
  requestId: string;
  decision: "approve" | "reject";
  reason?: string;
}

export interface RespondRestartRequestResult {
  ok: true;
  request: RestartRequestRecord;
  message: string;
}

function cloneRequest(req: RestartRequestRecord): RestartRequestRecord {
  return {
    ...req,
    requiredApproverBotIds: [...req.requiredApproverBotIds],
    approvedByBotIds: [...req.approvedByBotIds],
    ...(req.rejectedBy ? { rejectedBy: { ...req.rejectedBy } } : {}),
    waitingBusyBots: req.waitingBusyBots.map((b) => ({ ...b })),
  };
}

export class RestartCoordinator {
  private readonly host: RestartCoordinatorHost;
  private readonly ttlMs: number;
  private readonly requests = new Map<string, RestartRequestRecord>();

  constructor(host: RestartCoordinatorHost, opts?: { ttlMs?: number }) {
    this.host = host;
    this.ttlMs =
      opts?.ttlMs !== undefined && Number.isFinite(opts.ttlMs) && opts.ttlMs > 0
        ? Math.floor(opts.ttlMs)
        : DEFAULT_RESTART_REQUEST_TTL_MS;
  }

  private expireStaleRequests(): void {
    const now = this.host.now();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    for (const req of this.requests.values()) {
      if (req.status !== "pending" && req.status !== "ready") continue;
      if (nowMs > Date.parse(req.expiresAt)) {
        req.status = "expired";
        req.updatedAt = nowIso;
      }
    }
  }

  private getPendingOnlineApproverIds(req: RestartRequestRecord): string[] {
    return req.requiredApproverBotIds.filter(
      (id) => !req.approvedByBotIds.includes(id) && this.host.isPeerLeaderOnline(id),
    );
  }

  private formatBotNames(botIds: string[]): string {
    return botIds
      .map((id) => this.host.getBot(id)?.name ?? id)
      .join("、");
  }

  private formatBusyList(busyBots: ActiveBusyBotWarning[]): string {
    return busyBots
      .map((b) => (b.statusLabel ? `${b.botName}（${b.statusLabel}）` : b.botName))
      .join("、");
  }

  private buildPendingCoordinationMessage(
    req: RestartRequestRecord,
    busyBots: ActiveBusyBotWarning[],
    pendingApproverIds: string[],
  ): string {
    const parts: string[] = [
      `已登记协同安全重启请求（requestId=${req.id}），暂缓立即重启以避免中断在跑任务或越权打断同级部门：`,
    ];
    if (busyBots.length > 0) {
      parts.push(`- 仍在运行的任务 Bot（${busyBots.length}）：${this.formatBusyList(busyBots)}`);
    }
    if (pendingApproverIds.length > 0) {
      parts.push(
        `- 待审批的同级在线 L1（${pendingApproverIds.length}）：${this.formatBotNames(pendingApproverIds)}（已发送唤醒审批邮件）`,
      );
    }
    parts.push(
      `请结束本轮并等待系统排空/审批通过的自动唤醒回执，收到就绪通知后再次调用 restart_hub({ confirm: true, reason: ${JSON.stringify(req.reason)}, requestId: ${JSON.stringify(req.id)} }) 即可正式执行重启。`,
    );
    return parts.join("\n");
  }

  private sendApprovalMailToPeer(
    req: RestartRequestRecord,
    peer: BotRecord,
    busyBots: ActiveBusyBotWarning[],
  ): void {
    const busySection =
      busyBots.length > 0
        ? `当前仍在跑任务的 Bot：${this.formatBusyList(busyBots)}`
        : "当前无其他在跑任务 Bot。";
    const body = [
      `同级 L1「${req.requesterBotName}」申请安全重启中心 Hub。`,
      `- 协同请求 ID：${req.id}`,
      `- 重启原因：${req.reason}`,
      `- 同步源码：${req.sync ? "是 (sync=true)" : "否 (sync=false)"}`,
      `- ${busySection}`,
      `请评估你所在部门当前任务状态后调用 respond_restart_request 明确表态：`,
      `- 同意：respond_restart_request({ requestId: ${JSON.stringify(req.id)}, decision: "approve", reason: "本部门已就绪" })`,
      `- 暂缓拒绝：respond_restart_request({ requestId: ${JSON.stringify(req.id)}, decision: "reject", reason: "说明暂不能重启的原因" })`,
    ].join("\n");

    try {
      this.host.sendMailboxMessage({
        fromBotId: req.requesterBotId,
        to: peer.id,
        kind: "ask",
        deliveryMode: "wakeup",
        subject: `[重启审批请求 ${req.id}] ${req.requesterBotName} 申请重启 Hub`,
        body,
      });
    } catch (err) {
      restartCoordLogger.warn("发送同级 L1 重启审批邮件失败", {
        requestId: req.id,
        peerBotId: peer.id,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  evaluateOrRequestRestart(input: EvaluateOrRequestRestartInput): HubRestartResponse {
    if (input.confirm !== true) {
      return {
        accepted: false,
        status: "rejected",
        message: "重启被拒绝：必须显式传入 confirm: true 才能执行重启",
      };
    }
    const trimmedReason = (input.reason ?? "").trim();
    if (!trimmedReason) {
      return {
        accepted: false,
        status: "rejected",
        message: "重启被拒绝：必须提供非空的重启原因 reason",
      };
    }

    const requester = this.host.getBot(input.requesterBotId);
    if (!requester) {
      return {
        accepted: false,
        status: "rejected",
        message: `重启被拒绝：发起方 Bot 不存在 (${input.requesterBotId})`,
      };
    }

    this.expireStaleRequests();
    const now = this.host.now();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();

    // ── Path A: Continuing an existing coordinated restart request with `requestId` ──
    const explicitReqId = input.requestId?.trim();
    if (explicitReqId) {
      const req = this.requests.get(explicitReqId);
      if (!req) {
        return {
          accepted: false,
          status: "rejected",
          requestId: explicitReqId,
          message: `重启被拒绝：未找到协同重启请求 ${explicitReqId}（可能已过期或 Hub 已重启）`,
        };
      }
      if (req.requesterBotId !== requester.id) {
        return {
          accepted: false,
          status: "rejected",
          requestId: req.id,
          message: `重启被拒绝：[403 FORBIDDEN] 仅原发起人「${req.requesterBotName}」可携带 requestId=${req.id} 触发重启`,
        };
      }
      if (req.status === "rejected") {
        const by = req.rejectedBy ? `「${req.rejectedBy.botName}」（原因：${req.rejectedBy.reason}）` : "同级 L1";
        return {
          accepted: false,
          status: "rejected",
          requestId: req.id,
          message: `重启申请 ${req.id} 已被 ${by} 拒绝，无法继续执行；请协调后重新发起申请`,
        };
      }
      if (req.status === "expired" || req.status === "cancelled" || req.status === "executed") {
        return {
          accepted: false,
          status: "rejected",
          requestId: req.id,
          message: `重启申请 ${req.id} 当前状态为 ${req.status}，无法重复或继续执行`,
        };
      }

      // Real-time dual re-check (anti-TOCTOU for newly started turns & auto-waive offline peers)
      const pendingApproverIds = this.getPendingOnlineApproverIds(req);
      const busyBots = this.host.listActiveBusyBots(requester.id);

      if (pendingApproverIds.length > 0 || busyBots.length > 0) {
        req.waitingBusyBots = busyBots;
        if (busyBots.length > 0) {
          // Reset drainNotified so a fresh wakeup receipt fires when the newly started task finishes!
          req.drainNotified = false;
        }
        req.status = "pending";
        req.updatedAt = nowIso;

        return {
          accepted: false,
          status: "pending_coordination",
          requestId: req.id,
          waitingBusyBots: busyBots,
          ...(busyBots.length > 0 ? { activeBotsWarning: busyBots } : {}),
          pendingApproverBotIds: pendingApproverIds,
          message: this.buildPendingCoordinationMessage(req, busyBots, pendingApproverIds),
        };
      }

      const execRes = input.executeNow({
        confirm: true,
        reason: trimmedReason || req.reason,
        sync: input.sync !== undefined ? input.sync : req.sync,
        sourceDir: input.sourceDir !== undefined ? input.sourceDir : req.sourceDir,
        resumePrompt: input.resumePrompt !== undefined ? input.resumePrompt : req.resumePrompt,
        autoResume: input.autoResume !== undefined ? input.autoResume : req.autoResume,
        originChannel: input.originChannel !== undefined ? input.originChannel : req.originChannel,
      });

      if (execRes.accepted) {
        req.status = "executed";
        req.waitingBusyBots = [];
        req.updatedAt = nowIso;
        this.host.markRestartRequested(requester.id);
        restartCoordLogger.info("协同安全重启已通过双门禁并受理执行", {
          requestId: req.id,
          requesterBotId: requester.id,
          jobId: execRes.jobId,
        });
        return {
          ...execRes,
          status: "accepted",
          requestId: req.id,
        };
      }

      return {
        ...execRes,
        status: "rejected",
        requestId: req.id,
      };
    }

    // ── Path B: Fresh restart request (no `requestId`) ──
    const peerLeaders = this.host.listOnlinePeerLeaders(requester.workspaceId, requester.id);
    const busyBots = this.host.listActiveBusyBots(requester.id);

    // Zero-friction direct pass-through when single online L1 AND no active busy bots
    if (peerLeaders.length === 0 && busyBots.length === 0) {
      const execRes = input.executeNow({
        confirm: true,
        reason: trimmedReason,
        sync: input.sync === true,
        sourceDir: input.sourceDir,
        resumePrompt: input.resumePrompt,
        autoResume: input.autoResume,
        originChannel: input.originChannel,
      });
      if (execRes.accepted) {
        // Also close any obsolete pending/ready request belonging to the same requester
        for (const existing of this.requests.values()) {
          if (
            existing.requesterBotId === requester.id &&
            existing.workspaceId === requester.workspaceId &&
            (existing.status === "pending" || existing.status === "ready")
          ) {
            existing.status = "executed";
            existing.updatedAt = nowIso;
          }
        }
        this.host.markRestartRequested(requester.id);
        return {
          ...execRes,
          status: "accepted",
        };
      }
      return {
        ...execRes,
        status: "rejected",
      };
    }

    // Idempotent dedup: reuse existing active pending/ready request for same requester in same workspace
    let existing: RestartRequestRecord | undefined;
    for (const candidate of this.requests.values()) {
      if (
        candidate.requesterBotId === requester.id &&
        candidate.workspaceId === requester.workspaceId &&
        (candidate.status === "pending" || candidate.status === "ready")
      ) {
        existing = candidate;
        break;
      }
    }

    const expiresAt = new Date(nowMs + this.ttlMs).toISOString();

    if (existing) {
      existing.reason = trimmedReason;
      if (input.sync !== undefined) existing.sync = input.sync;
      if (input.sourceDir !== undefined) existing.sourceDir = input.sourceDir;
      if (input.resumePrompt !== undefined) existing.resumePrompt = input.resumePrompt;
      if (input.autoResume !== undefined) existing.autoResume = input.autoResume;
      if (input.originChannel !== undefined) existing.originChannel = input.originChannel;
      existing.waitingBusyBots = busyBots;
      existing.updatedAt = nowIso;
      existing.expiresAt = expiresAt;
      if (busyBots.length > 0) {
        existing.drainNotified = false;
      }

      // Only send approval mail to newly online peer leaders that were not previously notified
      const newlyAddedPeers: BotRecord[] = [];
      for (const peer of peerLeaders) {
        if (!existing.requiredApproverBotIds.includes(peer.id)) {
          existing.requiredApproverBotIds.push(peer.id);
          newlyAddedPeers.push(peer);
        }
      }
      const pendingApproverIds = this.getPendingOnlineApproverIds(existing);
      if (pendingApproverIds.length > 0) {
        existing.approvalsNotified = false;
      }
      for (const peer of newlyAddedPeers) {
        this.sendApprovalMailToPeer(existing, peer, busyBots);
      }

      // If all online peer L1s have already approved AND no busy bots remain,
      // execute seamlessly even when the caller omitted `requestId` (prevents ready-request stall).
      if (pendingApproverIds.length === 0 && busyBots.length === 0) {
        const execRes = input.executeNow({
          confirm: true,
          reason: trimmedReason || existing.reason,
          sync: input.sync !== undefined ? input.sync : existing.sync,
          sourceDir: input.sourceDir !== undefined ? input.sourceDir : existing.sourceDir,
          resumePrompt: input.resumePrompt !== undefined ? input.resumePrompt : existing.resumePrompt,
          autoResume: input.autoResume !== undefined ? input.autoResume : existing.autoResume,
          originChannel: input.originChannel !== undefined ? input.originChannel : existing.originChannel,
        });
        if (execRes.accepted) {
          existing.status = "executed";
          existing.waitingBusyBots = [];
          existing.updatedAt = nowIso;
          this.host.markRestartRequested(requester.id);
          restartCoordLogger.info("复用已就绪协同重启请求并直接受理执行", {
            requestId: existing.id,
            requesterBotId: requester.id,
            jobId: execRes.jobId,
          });
          return {
            ...execRes,
            status: "accepted",
            requestId: existing.id,
          };
        }
        return {
          ...execRes,
          status: "rejected",
          requestId: existing.id,
        };
      }

      existing.status = "pending";
      return {
        accepted: false,
        status: "pending_coordination",
        requestId: existing.id,
        waitingBusyBots: busyBots,
        ...(busyBots.length > 0 ? { activeBotsWarning: busyBots } : {}),
        pendingApproverBotIds: pendingApproverIds,
        message: this.buildPendingCoordinationMessage(existing, busyBots, pendingApproverIds),
      };
    }

    // Create a brand new coordinated restart request
    const reqId = `rreq-${nowMs.toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
    const record: RestartRequestRecord = {
      id: reqId,
      workspaceId: requester.workspaceId,
      requesterBotId: requester.id,
      requesterBotName: requester.name,
      reason: trimmedReason,
      sync: input.sync === true,
      ...(input.sourceDir !== undefined ? { sourceDir: input.sourceDir } : {}),
      ...(input.resumePrompt !== undefined ? { resumePrompt: input.resumePrompt } : {}),
      ...(input.autoResume !== undefined ? { autoResume: input.autoResume } : {}),
      ...(input.originChannel !== undefined ? { originChannel: input.originChannel } : {}),
      requiredApproverBotIds: peerLeaders.map((p) => p.id),
      approvedByBotIds: [],
      waitingBusyBots: busyBots,
      drainNotified: busyBots.length === 0,
      approvalsNotified: peerLeaders.length === 0,
      status: "pending",
      createdAt: nowIso,
      updatedAt: nowIso,
      expiresAt,
    };
    this.requests.set(record.id, record);

    for (const peer of peerLeaders) {
      this.sendApprovalMailToPeer(record, peer, busyBots);
    }

    restartCoordLogger.info("已登记协同安全重启请求并进入等待门禁", {
      requestId: record.id,
      workspaceId: record.workspaceId,
      requesterBotId: record.requesterBotId,
      busyCount: busyBots.length,
      approverCount: peerLeaders.length,
    });

    return {
      accepted: false,
      status: "pending_coordination",
      requestId: record.id,
      waitingBusyBots: busyBots,
      ...(busyBots.length > 0 ? { activeBotsWarning: busyBots } : {}),
      pendingApproverBotIds: peerLeaders.map((p) => p.id),
      message: this.buildPendingCoordinationMessage(record, busyBots, peerLeaders.map((p) => p.id)),
    };
  }

  respondToRestartRequest(input: RespondRestartRequestInput): RespondRestartRequestResult {
    this.expireStaleRequests();

    const responder = this.host.getBot(input.responderBotId);
    if (!responder) {
      throw AppError.notFound("BOT_NOT_FOUND", `响应方 Bot 不存在: ${input.responderBotId}`);
    }
    if (responder.executionHost?.kind === "edge" || responder.tier !== "leader") {
      throw AppError.forbidden("仅本机 L1 领导人（leader）可审批同级重启申请");
    }

    const cleanReqId = input.requestId.trim();
    const req = this.requests.get(cleanReqId);
    if (!req) {
      throw AppError.badRequest(`未找到协同重启请求: ${cleanReqId}`, "VALIDATION_ERROR", {
        field: "requestId",
      });
    }
    if (req.status !== "pending" && req.status !== "ready") {
      throw AppError.conflict(
        "CONFLICT",
        `协同重启请求 ${req.id} 当前状态为 ${req.status}，无法继续审批`,
      );
    }
    if (!req.requiredApproverBotIds.includes(responder.id)) {
      throw AppError.forbidden(`当前 L1「${responder.name}」不在重启请求 ${req.id} 的审批人列表中`);
    }

    const nowIso = this.host.now().toISOString();
    const cleanReason = input.reason?.trim() || "";

    if (input.decision === "reject") {
      req.status = "rejected";
      req.rejectedBy = {
        botId: responder.id,
        botName: responder.name,
        reason: cleanReason || "暂不同意重启",
        at: nowIso,
      };
      req.updatedAt = nowIso;

      try {
        this.host.sendMailboxMessage({
          fromBotId: responder.id,
          to: req.requesterBotId,
          kind: "report",
          deliveryMode: "wakeup",
          subject: `[重启申请已拒绝 ${req.id}] ${responder.name} 暂不同意重启`,
          body: [
            `同级 L1「${responder.name}」已拒绝你的 Hub 重启申请（requestId=${req.id}）。`,
            `- 拒绝原因：${req.rejectedBy.reason}`,
            `请先与对方协调确认本轮任务安排后再重新发起重启申请。`,
          ].join("\n"),
        });
      } catch (err) {
        restartCoordLogger.warn("发送重启拒绝唤醒邮件失败", {
          requestId: req.id,
          err: err instanceof Error ? err.message : String(err),
        });
      }

      restartCoordLogger.info("同级 L1 已拒绝协同重启请求", {
        requestId: req.id,
        responderBotId: responder.id,
      });

      return {
        ok: true,
        request: cloneRequest(req),
        message: `已拒绝重启请求 ${req.id} 并已通知发起人「${req.requesterBotName}」`,
      };
    }

    // decision === "approve"
    if (!req.approvedByBotIds.includes(responder.id)) {
      req.approvedByBotIds.push(responder.id);
    }
    const remainingApproverIds = this.getPendingOnlineApproverIds(req);
    const busyBots = this.host.listActiveBusyBots(req.requesterBotId);
    req.waitingBusyBots = busyBots;
    req.updatedAt = nowIso;

    if (remainingApproverIds.length === 0 && !req.approvalsNotified) {
      req.approvalsNotified = true;
      if (busyBots.length === 0) {
        req.status = "ready";
        req.drainNotified = true;
        try {
          this.host.sendMailboxMessage({
            fromBotId: responder.id,
            to: req.requesterBotId,
            kind: "report",
            deliveryMode: "wakeup",
            subject: `[重启就绪 ${req.id}] 同级 L1 已全部同意且无在跑任务`,
            body: [
              `所有在线同级 L1 已同意你的 Hub 重启申请（requestId=${req.id}），且当前无其他在跑任务 Bot。`,
              `请立即调用 restart_hub({ confirm: true, reason: ${JSON.stringify(req.reason)}, requestId: ${JSON.stringify(req.id)} }) 执行安全重启。`,
            ].join("\n"),
          });
        } catch (err) {
          restartCoordLogger.warn("发送重启就绪唤醒邮件失败", {
            requestId: req.id,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      } else {
        req.status = "pending";
        req.drainNotified = false;
        try {
          this.host.sendMailboxMessage({
            fromBotId: responder.id,
            to: req.requesterBotId,
            kind: "report",
            deliveryMode: "wakeup",
            subject: `[重启审批通过 ${req.id}] 同级 L1 已全部同意，等待在跑任务排空`,
            body: [
              `所有在线同级 L1 已同意你的 Hub 重启申请（requestId=${req.id}），但目前仍有在跑任务 Bot：${this.formatBusyList(busyBots)}。`,
              `请继续等待，全部在跑任务结束后系统将自动发送排空就绪回执。`,
            ].join("\n"),
          });
        } catch (err) {
          restartCoordLogger.warn("发送重启审批通过等待排空邮件失败", {
            requestId: req.id,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    restartCoordLogger.info("同级 L1 已同意协同重启请求", {
      requestId: req.id,
      responderBotId: responder.id,
      remainingApprovers: remainingApproverIds.length,
      busyCount: busyBots.length,
      status: req.status,
    });

    const summaryNote =
      remainingApproverIds.length > 0
        ? `已同意重启请求 ${req.id}（仍等待其他 ${remainingApproverIds.length} 位同级 L1 审批：${this.formatBotNames(remainingApproverIds)}）`
        : busyBots.length === 0
          ? `已同意重启请求 ${req.id}，全部条件就绪并已唤醒发起人「${req.requesterBotName}」执行重启`
          : `已同意重启请求 ${req.id}，审批全部通过，等待在跑任务排空（${this.formatBusyList(busyBots)}）`;

    return {
      ok: true,
      request: cloneRequest(req),
      message: summaryNote,
    };
  }

  onBotTurnSettled(finishedBotId: string): void {
    this.expireStaleRequests();
    const nowIso = this.host.now().toISOString();

    for (const req of this.requests.values()) {
      if (req.status !== "pending") continue;
      if (req.drainNotified) continue;
      if (req.requesterBotId === finishedBotId) continue;

      const busyBots = this.host.listActiveBusyBots(req.requesterBotId);
      if (busyBots.length > 0) {
        req.waitingBusyBots = busyBots;
        req.updatedAt = nowIso;
        continue;
      }

      // All busy bots have drained!
      req.drainNotified = true;
      req.waitingBusyBots = [];
      req.updatedAt = nowIso;

      const remainingApproverIds = this.getPendingOnlineApproverIds(req);
      if (remainingApproverIds.length === 0) {
        req.status = "ready";
        try {
          this.host.sendMailboxMessage({
            fromBotId: "system:restart-coordinator",
            to: req.requesterBotId,
            kind: "notice",
            deliveryMode: "wakeup",
            subject: `[重启就绪 ${req.id}] 全部在跑任务已排空，可执行重启`,
            body: [
              `你发起的 Hub 安全重启请求（requestId=${req.id}）对应的全部在跑任务已排空结束，且无待审批同级 L1。`,
              `请立即调用 restart_hub({ confirm: true, reason: ${JSON.stringify(req.reason)}, requestId: ${JSON.stringify(req.id)} }) 完成安全重启。`,
            ].join("\n"),
          });
        } catch (err) {
          restartCoordLogger.warn("发送排空就绪唤醒回执失败", {
            requestId: req.id,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      } else {
        try {
          this.host.sendMailboxMessage({
            fromBotId: "system:restart-coordinator",
            to: req.requesterBotId,
            kind: "notice",
            deliveryMode: "wakeup",
            subject: `[任务排空回执 ${req.id}] 全部在跑任务已结束，仍待同级 L1 审批`,
            body: [
              `你发起的 Hub 安全重启请求（requestId=${req.id}）对应的在跑任务已全部排空。`,
              `目前仍等待以下同级在线 L1 审批：${this.formatBotNames(remainingApproverIds)}。全部同意后系统将再次通知你执行重启。`,
            ].join("\n"),
          });
        } catch (err) {
          restartCoordLogger.warn("发送任务排空回执失败", {
            requestId: req.id,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }

      restartCoordLogger.info("在跑任务已排空并发送回执", {
        requestId: req.id,
        finishedBotId,
        remainingApprovers: remainingApproverIds.length,
        status: req.status,
      });
    }
  }

  listRequests(workspaceId?: string): RestartRequestRecord[] {
    this.expireStaleRequests();
    const filterWs = workspaceId?.trim();
    const out: RestartRequestRecord[] = [];
    for (const req of this.requests.values()) {
      if (filterWs && req.workspaceId !== filterWs) continue;
      out.push(cloneRequest(req));
    }
    out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return out;
  }

  cancelRequest(requestId: string, reason = "已由 L0 管理员取消"): RestartRequestRecord {
    this.expireStaleRequests();
    const cleanId = requestId.trim();
    const req = this.requests.get(cleanId);
    if (!req) {
      throw AppError.badRequest(`未找到协同重启请求: ${cleanId}`, "VALIDATION_ERROR", {
        field: "requestId",
      });
    }
    if (req.status === "pending" || req.status === "ready") {
      req.status = "cancelled";
      req.updatedAt = this.host.now().toISOString();
      try {
        this.host.sendMailboxMessage({
          fromBotId: "system:restart-coordinator",
          to: req.requesterBotId,
          kind: "notice",
          deliveryMode: "passive",
          subject: `[重启申请已取消 ${req.id}] ${reason}`,
          body: `协同重启请求 ${req.id} 已被管理员取消（原因：${reason}）。`,
        });
      } catch {
        // best-effort passive notification (e.g., ignore if locked or bot removed)
      }
      restartCoordLogger.info("已取消协同重启请求", {
        requestId: req.id,
        reason,
      });
    }
    return cloneRequest(req);
  }

  cancelAllPending(reason = "已由 L0 管理员直接执行重启"): number {
    this.expireStaleRequests();
    const nowIso = this.host.now().toISOString();
    let cancelled = 0;
    for (const req of this.requests.values()) {
      if (req.status !== "pending" && req.status !== "ready") continue;
      req.status = "cancelled";
      req.updatedAt = nowIso;
      cancelled++;
      try {
        this.host.sendMailboxMessage({
          fromBotId: "system:restart-coordinator",
          to: req.requesterBotId,
          kind: "notice",
          deliveryMode: "passive",
          subject: `[重启申请已由 L0 接管 ${req.id}]`,
          body: `协同重启请求 ${req.id} 已取消（原因：${reason}）。`,
        });
      } catch {
        // best-effort
      }
    }
    return cancelled;
  }
}
