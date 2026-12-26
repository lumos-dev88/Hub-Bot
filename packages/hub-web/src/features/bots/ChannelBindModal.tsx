import React, { useEffect, useState } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { X } from "lucide-react";
import {
  apiBindDingTalk,
  apiBindFeishu,
  apiGenerateDevTailorPairCode,
  apiPollWechatQr,
  apiRevokeDevTailorToken,
  apiStartWechatQr,
  apiUpdateChannelAllowlist,
  type DevTailorPairCodeResponse,
  type ServerBotChannel,
  type ServerBotView,
  type WechatQrStartResponse,
} from "./api";
import {
  formatAllowlistInput,
  parseAllowlistInput,
  type BotChannelType,
} from "./catalog";

interface ChannelBindModalProps {
  open: boolean;
  botId: string;
  botName: string;
  channelType: BotChannelType;
  channelSummary?: ServerBotChannel;
  onClose: () => void;
  onUpdated: (view?: ServerBotView) => void;
}

export function ChannelBindModal(props: ChannelBindModalProps) {
  if (!props.open) return null;
  return <ChannelBindModalContent key={`${props.botId}-${props.channelType}`} {...props} />;
}

function ChannelBindModalContent({
  botId,
  botName,
  channelType,
  channelSummary,
  onClose,
  onUpdated,
}: ChannelBindModalProps) {
  const pairedDevices = channelSummary?.pairedDevices ?? [];
  const isConfigured = Boolean(channelSummary?.configured);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [copied, setCopied] = useState(false);

  // Shared optional sender allowlist text (newline or comma separated)
  const [allowlistText, setAllowlistText] = useState(() =>
    formatAllowlistInput(channelSummary?.allowlist),
  );

  // WeChat QR state
  const [qr, setQr] = useState<WechatQrStartResponse | null>(null);
  const [qrStatus, setQrStatus] = useState<
    "idle" | "pending" | "scanned" | "confirmed" | "expired"
  >("idle");

  // DingTalk Stream credentials state
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [robotCode, setRobotCode] = useState("");

  // Feishu / Lark WebSocket credentials state
  const [appId, setAppId] = useState("");
  const [appSecret, setAppSecret] = useState("");
  const [domain, setDomain] = useState<"feishu" | "lark">("feishu");

  // DevTailor pair-code state
  const [pairCode, setPairCode] = useState<DevTailorPairCodeResponse | null>(null);
  const [pairBaseDeviceIds, setPairBaseDeviceIds] = useState<Set<string>>(() => new Set());
  const [pairSuccessNote, setPairSuccessNote] = useState("");

  // Auto-poll WeChat QR status while pending/scanned
  useEffect(() => {
    if (channelType !== "wechat" || !qr) return;
    if (qrStatus !== "pending" && qrStatus !== "scanned") return;

    const timer = setInterval(() => {
      void apiPollWechatQr(botId, qr.qrSessionId)
        .then(async (res) => {
          if (res.status === "confirmed") {
            setQrStatus("confirmed");
            const parsed = parseAllowlistInput(allowlistText);
            if (parsed.length > 0) {
              try {
                const withAllowlist = await apiUpdateChannelAllowlist(botId, "wechat", parsed);
                onUpdated(withAllowlist);
                return;
              } catch {
                // Fall through with confirmed bot view
              }
            }
            onUpdated(res.bot ?? undefined);
          } else if (res.status === "expired") {
            setQrStatus("expired");
          } else if (res.status === "scanned") {
            setQrStatus("scanned");
          } else if (res.status === "error" && res.error) {
            setError(res.error);
          }
        })
        .catch((err) => setError(err instanceof Error ? err.message : String(err)));
    }, 2_000);
    return () => clearInterval(timer);
  }, [channelType, qr, qrStatus, botId, allowlistText, onUpdated]);

  const newlyPaired =
    channelType === "devtailor" &&
    Boolean(pairCode) &&
    pairedDevices.some((d) => !pairBaseDeviceIds.has(d.tokenId));

  const activePairCode = newlyPaired ? null : pairCode;
  const activePairSuccessNote = newlyPaired
    ? "新设备已配对成功，一次性对接码已即时注销作废。"
    : pairSuccessNote;

  // Auto-poll while a DevTailor pair code is active; clear immediately once consumed or expired
  useEffect(() => {
    if (channelType !== "devtailor" || !activePairCode) return;
    const timer = setInterval(() => {
      if (Date.now() >= activePairCode.expiresAt) {
        setPairCode(null);
        setError("对接码已过期并自动作废，请重新生成");
        return;
      }
      onUpdated();
    }, 2_000);
    return () => clearInterval(timer);
  }, [channelType, activePairCode, onUpdated]);

  async function handleStartWechatQr() {
    setError("");
    setNotice("");
    setBusy(true);
    try {
      const session = await apiStartWechatQr(botId);
      setQr(session);
      setQrStatus("pending");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveAllowlistOnly() {
    setError("");
    setNotice("");
    setBusy(true);
    try {
      const allowlist = parseAllowlistInput(allowlistText);
      const updated = await apiUpdateChannelAllowlist(botId, channelType, allowlist);
      onUpdated(updated);
      setNotice(
        allowlist.length > 0
          ? `已更新白名单（共 ${allowlist.length} 个发送者）`
          : "已清空发送者白名单限制",
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveDingTalk(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setNotice("");
    if (!clientId.trim() || !clientSecret.trim()) {
      setError("请完整填写钉钉 Client ID 与 Client Secret");
      return;
    }
    setBusy(true);
    try {
      const allowlist = parseAllowlistInput(allowlistText);
      const updated = await apiBindDingTalk(botId, {
        clientId: clientId.trim(),
        clientSecret: clientSecret.trim(),
        ...(robotCode.trim() ? { robotCode: robotCode.trim() } : {}),
        ...(allowlist.length > 0 || (channelSummary?.allowlist?.length ?? 0) > 0
          ? { allowlist }
          : {}),
      });
      onUpdated(updated);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveFeishu(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setNotice("");
    if (!appId.trim() || !appSecret.trim()) {
      setError("请完整填写飞书 App ID 与 App Secret");
      return;
    }
    setBusy(true);
    try {
      const allowlist = parseAllowlistInput(allowlistText);
      const updated = await apiBindFeishu(botId, {
        appId: appId.trim(),
        appSecret: appSecret.trim(),
        domain,
        ...(allowlist.length > 0 || (channelSummary?.allowlist?.length ?? 0) > 0
          ? { allowlist }
          : {}),
      });
      onUpdated(updated);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleGeneratePairCode() {
    setError("");
    setPairSuccessNote("");
    setBusy(true);
    try {
      const res = await apiGenerateDevTailorPairCode(botId);
      setPairBaseDeviceIds(new Set(pairedDevices.map((d) => d.tokenId)));
      setPairCode(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleRevokeDevice(tokenId: string) {
    setError("");
    setBusy(true);
    try {
      const updated = await apiRevokeDevTailorToken(botId, tokenId);
      onUpdated(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function copyText(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setError("复制失败，请手动选中复制");
    }
  }

  function renderAllowlistField(placeholder: string, showStandaloneSave: boolean) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <label style={{ ...labelStyle, marginBottom: 0 }}>发送者白名单（可选，换行或逗号分隔）</label>
          {showStandaloneSave && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleSaveAllowlistOnly()}
              className="hoverable"
              style={{
                padding: "3px 9px",
                borderRadius: 6,
                fontSize: 11,
                color: "var(--indigo-soft)",
                border: "1px solid var(--indigo-border)",
                background: "var(--indigo-bg)",
              }}
            >
              仅保存白名单
            </button>
          )}
        </div>
        <textarea
          rows={3}
          value={allowlistText}
          onChange={(e) => setAllowlistText(e.target.value)}
          placeholder={placeholder}
          style={{ ...inputStyle, resize: "vertical", minHeight: 68, lineHeight: 1.5 }}
        />
        <div style={{ fontSize: 11, color: "var(--text-3)" }}>
          留空表示不限制发送者；配置后仅允许白名单内的发送者 ID 触发此 Bot。
        </div>
      </div>
    );
  }

  const titleMap: Record<BotChannelType, string> = {
    wechat: "绑定专属微信账号（独立扫码）",
    dingtalk: "绑定专属钉钉机器人（Stream 模式）",
    feishu: "绑定专属飞书 / Lark 应用（WebSocket 长连接）",
    devtailor: "DevTailor 局域网对接码",
  };

  return (
    <DialogPrimitive.Root
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/30 backdrop-blur-sm data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content
          style={{
            width: "min(540px, 94vw)",
            maxHeight: "88vh",
            display: "flex",
            flexDirection: "column",
            borderRadius: 22,
            background: "var(--bg)",
            boxShadow: "var(--sh-modal)",
            overflow: "hidden",
          }}
          className="fixed left-1/2 top-1/2 z-50 -translate-x-1/2 -translate-y-1/2 outline-none"
        >
          <div
            style={{
              padding: "16px 20px",
              borderBottom: "1px solid var(--border-soft)",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <div>
              <DialogPrimitive.Title
                style={{ fontSize: 15, fontWeight: 600, color: "var(--text-0)" }}
              >
                {titleMap[channelType]}
              </DialogPrimitive.Title>
              <DialogPrimitive.Description
                style={{ fontSize: 11.5, color: "var(--text-3)", marginTop: 2 }}
              >
                归属 Bot：{botName}（独立凭证，不与其他 Bot 共享）
              </DialogPrimitive.Description>
            </div>
            <DialogPrimitive.Close
              aria-label="关闭"
              className="p-1 text-[#86868B] transition-colors hover:text-[#1D1D1F]"
            >
              <X className="size-4" />
            </DialogPrimitive.Close>
          </div>

        <div
          style={{
            padding: "18px 20px",
            overflowY: "auto",
            display: "flex",
            flexDirection: "column",
            gap: 14,
          }}
        >
          {error && (
            <div
              style={{
                padding: "8px 11px",
                borderRadius: 9,
                background: "rgba(248,113,113,0.12)",
                border: "1px solid rgba(248,113,113,0.3)",
                color: "var(--red)",
                fontSize: 12,
              }}
            >
              {error}
            </div>
          )}

          {(notice || activePairSuccessNote) && (
            <div
              style={{
                padding: "8px 11px",
                borderRadius: 9,
                background: "rgba(74,222,128,0.12)",
                border: "1px solid rgba(74,222,128,0.3)",
                color: "var(--green)",
                fontSize: 12,
              }}
            >
              ✓ {activePairSuccessNote || notice}
            </div>
          )}

          {/* WeChat QR + Optional Allowlist */}
          {channelType === "wechat" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <div style={{ fontSize: 12.5, color: "var(--text-2)", lineHeight: 1.6 }}>
                生成该 Bot 专属的微信登录二维码，用微信扫码确认后，该账号消息将独立路由给「{botName}」。
              </div>
              {!qr ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleStartWechatQr()}
                  style={{
                    padding: "9px 14px",
                    borderRadius: 9,
                    background: "var(--indigo)",
                    color: "white",
                    fontSize: 13,
                    fontWeight: 600,
                  }}
                >
                  {busy
                    ? "正在获取二维码…"
                    : isConfigured
                      ? "重新生成微信扫码链接"
                      : "生成微信扫码链接"}
                </button>
              ) : (
                <div
                  style={{
                    padding: 14,
                    borderRadius: 12,
                    background: "var(--bg-1)",
                    border: "1px solid var(--border)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 10,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      fontSize: 12,
                    }}
                  >
                    <span style={{ color: "var(--text-2)" }}>扫码状态</span>
                    <span
                      style={{
                        fontFamily: "var(--mono)",
                        color:
                          qrStatus === "confirmed"
                            ? "var(--green)"
                            : qrStatus === "expired"
                              ? "var(--red)"
                              : "var(--amber)",
                      }}
                    >
                      {qrStatus === "pending" && "等待扫码…"}
                      {qrStatus === "scanned" && "已扫码，请在手机确认"}
                      {qrStatus === "confirmed" && "✓ 绑定成功"}
                      {qrStatus === "expired" && "二维码已过期"}
                    </span>
                  </div>
                  <div
                    style={{
                      fontSize: 11.5,
                      fontFamily: "var(--mono)",
                      color: "var(--text-1)",
                      wordBreak: "break-all",
                      padding: "8px 10px",
                      borderRadius: 8,
                      background: "var(--bg-2)",
                    }}
                  >
                    {qr.qrUrl}
                  </div>
                  <div style={{ display: "flex", gap: 8 }}>
                    <a
                      href={qr.qrUrl}
                      target="_blank"
                      rel="noreferrer"
                      style={{
                        flex: 1,
                        textAlign: "center",
                        padding: "8px 12px",
                        borderRadius: 8,
                        background: "var(--indigo)",
                        color: "white",
                        fontSize: 12.5,
                        fontWeight: 500,
                        textDecoration: "none",
                      }}
                    >
                      在新标签页打开二维码
                    </a>
                    <button
                      type="button"
                      onClick={() => void handleStartWechatQr()}
                      className="hoverable"
                      style={{
                        padding: "8px 12px",
                        borderRadius: 8,
                        border: "1px solid var(--border)",
                        color: "var(--text-2)",
                        fontSize: 12,
                      }}
                    >
                      刷新
                    </button>
                  </div>
                </div>
              )}

              {renderAllowlistField(
                "输入允许交互的微信用户 ID（每行一个或用逗号分隔）",
                isConfigured || qrStatus === "confirmed",
              )}
            </div>
          )}

          {/* DingTalk Stream Mode */}
          {channelType === "dingtalk" && (
            <form
              onSubmit={(e) => void handleSaveDingTalk(e)}
              style={{ display: "flex", flexDirection: "column", gap: 12 }}
            >
              <div style={{ fontSize: 12, color: "var(--text-3)", lineHeight: 1.55 }}>
                使用钉钉开放平台企业内部应用 Stream 模式连接，无需公网回调地址。
              </div>
              <div>
                <label style={labelStyle}>Client ID (AppKey) *</label>
                <input
                  value={clientId}
                  onChange={(e) => setClientId(e.target.value)}
                  placeholder="dingxxxxxxxxxxxx"
                  style={inputStyle}
                />
              </div>
              <div>
                <label style={labelStyle}>Client Secret (AppSecret) *</label>
                <input
                  type="password"
                  value={clientSecret}
                  onChange={(e) => setClientSecret(e.target.value)}
                  placeholder="输入该 Bot 专属 Client Secret"
                  style={inputStyle}
                />
              </div>
              <div>
                <label style={labelStyle}>Robot Code（可选）</label>
                <input
                  value={robotCode}
                  onChange={(e) => setRobotCode(e.target.value)}
                  placeholder="dingxxxxxxxxxxxx（用于主动单聊/群消息机器人标识）"
                  style={inputStyle}
                />
              </div>
              {renderAllowlistField(
                "输入允许触发的钉钉 staffId / senderStaffId（换行或逗号分隔）",
                isConfigured,
              )}
              <button
                type="submit"
                disabled={busy}
                style={{
                  padding: "9px 14px",
                  borderRadius: 9,
                  background: "var(--indigo)",
                  color: "white",
                  fontSize: 13,
                  fontWeight: 600,
                }}
              >
                {busy ? "正在连接并保存…" : "保存钉钉 Stream 凭证"}
              </button>
            </form>
          )}

          {/* Feishu / Lark WebSocket Mode */}
          {channelType === "feishu" && (
            <form
              onSubmit={(e) => void handleSaveFeishu(e)}
              style={{ display: "flex", flexDirection: "column", gap: 12 }}
            >
              <div style={{ fontSize: 12, color: "var(--text-3)", lineHeight: 1.55 }}>
                使用飞书 / Lark 开放平台长连接模式（WebSocket）收发消息，无需配置公网 Webhook。
              </div>
              <div>
                <label style={labelStyle}>站点选择</label>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                  {(
                    [
                      { id: "feishu", label: "飞书 (feishu.cn)" },
                      { id: "lark", label: "Lark 国际版 (larksuite.com)" },
                    ] as const
                  ).map((opt) => {
                    const active = domain === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setDomain(opt.id)}
                        style={{
                          padding: "8px 10px",
                          borderRadius: 9,
                          fontSize: 12,
                          fontWeight: active ? 600 : 500,
                          color: active ? "var(--text-0)" : "var(--text-3)",
                          background: active ? "var(--indigo-bg)" : "var(--bg-1)",
                          border: active
                            ? "1px solid var(--indigo-border)"
                            : "1px solid var(--border)",
                        }}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>
              <div>
                <label style={labelStyle}>App ID *</label>
                <input
                  value={appId}
                  onChange={(e) => setAppId(e.target.value)}
                  placeholder="cli_a1xxxxxxxx"
                  style={inputStyle}
                />
              </div>
              <div>
                <label style={labelStyle}>App Secret *</label>
                <input
                  type="password"
                  value={appSecret}
                  onChange={(e) => setAppSecret(e.target.value)}
                  placeholder="输入该 Bot 专属 App Secret"
                  style={inputStyle}
                />
              </div>
              {renderAllowlistField(
                "输入允许触发的飞书 open_id / user_id（换行或逗号分隔）",
                isConfigured,
              )}
              <button
                type="submit"
                disabled={busy}
                style={{
                  padding: "9px 14px",
                  borderRadius: 9,
                  background: "var(--indigo)",
                  color: "white",
                  fontSize: 13,
                  fontWeight: 600,
                }}
              >
                {busy ? "正在连接并保存…" : "保存飞书长连接凭证"}
              </button>
            </form>
          )}

          {/* DevTailor LAN Pair Code */}
          {channelType === "devtailor" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div style={{ fontSize: 12.5, color: "var(--text-2)", lineHeight: 1.6 }}>
                支持为同一个 Bot 配对多台局域网设备 / 多个 Chrome 扩展。每次生成一次性对接码（5 分钟有效），粘贴到扩展即可换取独立凭证；下方可查看或单独吊销任意设备。
              </div>

              {!activePairCode ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleGeneratePairCode()}
                  style={{
                    padding: "9px 14px",
                    borderRadius: 9,
                    background: "var(--indigo)",
                    color: "white",
                    fontSize: 13,
                    fontWeight: 600,
                  }}
                >
                  {busy
                    ? "正在生成…"
                    : pairedDevices.length > 0
                      ? "+ 生成新对接码（再配对一台）"
                      : "生成局域网对接码"}
                </button>
              ) : (
                <div
                  style={{
                    padding: 14,
                    borderRadius: 12,
                    background: "var(--bg-1)",
                    border: "1px solid var(--indigo-border)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 10,
                  }}
                >
                  <div style={{ fontSize: 11, color: "var(--text-3)", fontFamily: "var(--mono)" }}>
                    一次性对接码 · {activePairCode.host}:{activePairCode.port}
                  </div>
                  <div
                    style={{
                      fontSize: 15,
                      fontFamily: "var(--mono)",
                      fontWeight: 600,
                      color: "var(--text-0)",
                      wordBreak: "break-all",
                    }}
                  >
                    {activePairCode.connectCode}
                  </div>
                  <div style={{ display: "flex", gap: 8 }}>
                    <button
                      type="button"
                      onClick={() => void copyText(activePairCode.connectCode)}
                      style={{
                        flex: 1,
                        padding: "8px 12px",
                        borderRadius: 8,
                        background: "var(--indigo)",
                        color: "white",
                        fontSize: 12.5,
                        fontWeight: 600,
                      }}
                    >
                      {copied ? "✓ 已复制" : "复制对接码"}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleGeneratePairCode()}
                      className="hoverable"
                      style={{
                        padding: "8px 12px",
                        borderRadius: 8,
                        border: "1px solid var(--border)",
                        color: "var(--text-2)",
                        fontSize: 12,
                      }}
                    >
                      重新生成
                    </button>
                  </div>
                </div>
              )}

              {pairedDevices.length > 0 && (
                <div style={{ marginTop: 4, display: "flex", flexDirection: "column", gap: 6 }}>
                  <div style={{ fontSize: 11.5, color: "var(--text-3)" }}>
                    已配对的浏览器设备 ({pairedDevices.length})
                  </div>
                  {pairedDevices.map((dev) => (
                    <div
                      key={dev.tokenId}
                      style={{
                        padding: "8px 11px",
                        borderRadius: 9,
                        background: "var(--bg-2)",
                        border: "1px solid var(--border-soft)",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        fontSize: 12,
                      }}
                    >
                      <div>
                        <div style={{ color: "var(--text-1)", fontWeight: 500 }}>{dev.label}</div>
                        <div
                          style={{
                            fontSize: 10.5,
                            color: "var(--text-4)",
                            fontFamily: "var(--mono)",
                          }}
                        >
                          {dev.tokenId}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleRevokeDevice(dev.tokenId)}
                        style={{
                          padding: "4px 8px",
                          borderRadius: 6,
                          fontSize: 11,
                          color: "var(--red)",
                          border: "1px solid rgba(248,113,113,0.25)",
                        }}
                      >
                        吊销
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

const labelStyle: React.CSSProperties = {
  display: "block",
  fontSize: 11.5,
  color: "var(--text-2)",
  marginBottom: 6,
};

const inputStyle: React.CSSProperties = {
  width: "100%",
  padding: "9px 11px",
  borderRadius: 9,
  background: "var(--bg-1)",
  border: "1px solid var(--border)",
  color: "var(--text-0)",
  fontSize: 13,
  fontFamily: "var(--mono)",
  outline: "none",
};
