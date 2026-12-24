import React, { useEffect, useState } from "react";
import {
  apiBindChannelCredentials,
  apiGenerateDevTailorPairCode,
  apiPollWechatQr,
  apiRevokeDevTailorToken,
  apiStartWechatQr,
  type BotChannelType,
  type DevTailorDeviceSummary,
  type DevTailorPairCodeResponse,
  type ServerBotView,
  type WechatQrStartResponse,
} from "./bot_api";

interface ChannelBindModalProps {
  open: boolean;
  botId: string;
  botName: string;
  channelType: BotChannelType;
  pairedDevices?: DevTailorDeviceSummary[];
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
  pairedDevices = [],
  onClose,
  onUpdated,
}: ChannelBindModalProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);

  // WeChat QR state
  const [qr, setQr] = useState<WechatQrStartResponse | null>(null);
  const [qrStatus, setQrStatus] = useState<"idle" | "pending" | "scanned" | "confirmed" | "expired">("idle");

  // DevTailor pair-code state
  const [pairCode, setPairCode] = useState<DevTailorPairCodeResponse | null>(null);
  const [pairBaseDeviceIds, setPairBaseDeviceIds] = useState<Set<string>>(() => new Set());
  const [pairSuccessNote, setPairSuccessNote] = useState("");

  // Feishu / Telegram form state
  const [appId, setAppId] = useState("");
  const [appSecret, setAppSecret] = useState("");
  const [botToken, setBotToken] = useState("");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Auto-poll WeChat QR status while pending/scanned
  useEffect(() => {
    if (channelType !== "wechat" || !qr) return;
    if (qrStatus !== "pending" && qrStatus !== "scanned") return;

    const timer = setInterval(() => {
      void apiPollWechatQr(botId, qr.qrSessionId)
        .then((res) => {
          if (res.status === "confirmed") {
            setQrStatus("confirmed");
            onUpdated(res.bot);
          } else if (res.status === "expired") {
            setQrStatus("expired");
          } else if (res.status === "scanned") {
            setQrStatus("scanned");
          } else if (res.status === "error" && res.error) {
            setError(res.error);
          }
        })
        .catch((err) => setError(String(err)));
    }, 2_000);
    return () => clearInterval(timer);
  }, [channelType, qr, qrStatus, botId, onUpdated]);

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
    setBusy(true);
    try {
      const session = await apiStartWechatQr(botId);
      setQr(session);
      setQrStatus("pending");
    } catch (err) {
      setError(String(err));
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
      setError(String(err));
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
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveCredentials(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    if (channelType === "feishu" && (!appId.trim() || !appSecret.trim())) {
      setError("请完整填写飞书 App ID 与 App Secret");
      return;
    }
    if (channelType === "telegram" && !botToken.trim()) {
      setError("请填写 Telegram Bot Token");
      return;
    }
    setBusy(true);
    try {
      const creds: Record<string, string> =
        channelType === "feishu"
          ? { appId: appId.trim(), appSecret: appSecret.trim() }
          : { botToken: botToken.trim() };
      const updated = await apiBindChannelCredentials(botId, channelType as "feishu" | "telegram", creds);
      onUpdated(updated);
      onClose();
    } catch (err) {
      setError(String(err));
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

  const titleMap: Record<BotChannelType, string> = {
    wechat: "绑定专属微信账号（独立扫码）",
    devtailor: "DevTailor 局域网对接码",
    feishu: "绑定专属飞书应用",
    telegram: "绑定专属 Telegram Bot",
    imessage: "绑定本机 iMessage",
  };

  return (
    <div
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 110,
        background: "rgba(4, 4, 8, 0.72)",
        backdropFilter: "blur(6px)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 20,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "min(520px, 100%)",
          borderRadius: 18,
          background: "linear-gradient(180deg, #14141d 0%, #0d0d14 100%)",
          border: "1px solid var(--border-strong)",
          boxShadow: "0 24px 80px rgba(0,0,0,0.55)",
          overflow: "hidden",
        }}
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
            <div style={{ fontSize: 15, fontWeight: 600, color: "var(--text-0)" }}>{titleMap[channelType]}</div>
            <div style={{ fontSize: 11.5, color: "var(--text-3)", marginTop: 2 }}>
              归属 Bot：{botName}（独立凭证，不与其他 Bot 共享）
            </div>
          </div>
          <button type="button" onClick={onClose} className="hoverable" style={{ width: 28, height: 28, borderRadius: 7, color: "var(--text-3)", fontSize: 16 }}>
            ×
          </button>
        </div>

        <div style={{ padding: "18px 20px", display: "flex", flexDirection: "column", gap: 14 }}>
          {error && (
            <div style={{ padding: "8px 11px", borderRadius: 9, background: "rgba(248,113,113,0.12)", border: "1px solid rgba(248,113,113,0.3)", color: "var(--red)", fontSize: 12 }}>
              {error}
            </div>
          )}

          {activePairSuccessNote && (
            <div style={{ padding: "8px 11px", borderRadius: 9, background: "rgba(74,222,128,0.12)", border: "1px solid rgba(74,222,128,0.3)", color: "var(--green)", fontSize: 12 }}>
              ✓ {activePairSuccessNote}
            </div>
          )}

          {/* WeChat QR */}
          {channelType === "wechat" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div style={{ fontSize: 12.5, color: "var(--text-2)", lineHeight: 1.6 }}>
                点击生成该 Bot 专属的微信登录二维码，用微信扫码确认后，该账号的消息将独立路由给「{botName}」。
              </div>
              {!qr ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleStartWechatQr}
                  style={{ padding: "9px 14px", borderRadius: 9, background: "var(--indigo)", color: "white", fontSize: 13, fontWeight: 600 }}
                >
                  {busy ? "正在获取二维码…" : "生成微信扫码链接"}
                </button>
              ) : (
                <div style={{ padding: 14, borderRadius: 12, background: "var(--bg-1)", border: "1px solid var(--border)", display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 12 }}>
                    <span style={{ color: "var(--text-2)" }}>扫码状态</span>
                    <span style={{ fontFamily: "var(--mono)", color: qrStatus === "confirmed" ? "var(--green)" : qrStatus === "expired" ? "var(--red)" : "var(--amber)" }}>
                      {qrStatus === "pending" && "等待扫码…"}
                      {qrStatus === "scanned" && "已扫码，请在手机确认"}
                      {qrStatus === "confirmed" && "✓ 绑定成功"}
                      {qrStatus === "expired" && "二维码已过期"}
                    </span>
                  </div>
                  <div style={{ fontSize: 11.5, fontFamily: "var(--mono)", color: "var(--text-1)", wordBreak: "break-all", padding: "8px 10px", borderRadius: 8, background: "rgba(255,255,255,0.03)" }}>
                    {qr.qrUrl}
                  </div>
                  <div style={{ display: "flex", gap: 8 }}>
                    <a
                      href={qr.qrUrl}
                      target="_blank"
                      rel="noreferrer"
                      style={{ flex: 1, textAlign: "center", padding: "8px 12px", borderRadius: 8, background: "var(--indigo)", color: "white", fontSize: 12.5, fontWeight: 500, textDecoration: "none" }}
                    >
                      在新标签页打开二维码
                    </a>
                    <button
                      type="button"
                      onClick={handleStartWechatQr}
                      className="hoverable"
                      style={{ padding: "8px 12px", borderRadius: 8, border: "1px solid var(--border)", color: "var(--text-2)", fontSize: 12 }}
                    >
                      刷新
                    </button>
                  </div>
                </div>
              )}
            </div>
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
                  onClick={handleGeneratePairCode}
                  style={{ padding: "9px 14px", borderRadius: 9, background: "var(--indigo)", color: "white", fontSize: 13, fontWeight: 600 }}
                >
                  {busy ? "正在生成…" : pairedDevices.length > 0 ? "+ 生成新对接码（再配对一台）" : "生成局域网对接码"}
                </button>
              ) : (
                <div style={{ padding: 14, borderRadius: 12, background: "var(--bg-1)", border: "1px solid var(--indigo-border)", display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ fontSize: 11, color: "var(--text-3)", fontFamily: "var(--mono)" }}>
                    一次性对接码 · {activePairCode.host}:{activePairCode.port}
                  </div>
                  <div style={{ fontSize: 15, fontFamily: "var(--mono)", fontWeight: 600, color: "var(--text-0)", wordBreak: "break-all" }}>
                    {activePairCode.connectCode}
                  </div>
                  <div style={{ display: "flex", gap: 8 }}>
                    <button
                      type="button"
                      onClick={() => copyText(activePairCode.connectCode)}
                      style={{ flex: 1, padding: "8px 12px", borderRadius: 8, background: "var(--indigo)", color: "white", fontSize: 12.5, fontWeight: 600 }}
                    >
                      {copied ? "✓ 已复制" : "复制对接码"}
                    </button>
                    <button
                      type="button"
                      onClick={handleGeneratePairCode}
                      className="hoverable"
                      style={{ padding: "8px 12px", borderRadius: 8, border: "1px solid var(--border)", color: "var(--text-2)", fontSize: 12 }}
                    >
                      重新生成
                    </button>
                  </div>
                </div>
              )}

              {pairedDevices.length > 0 && (
                <div style={{ marginTop: 4, display: "flex", flexDirection: "column", gap: 6 }}>
                  <div style={{ fontSize: 11.5, color: "var(--text-3)" }}>已配对的浏览器设备 ({pairedDevices.length})</div>
                  {pairedDevices.map((dev) => (
                    <div
                      key={dev.tokenId}
                      style={{
                        padding: "8px 11px",
                        borderRadius: 9,
                        background: "rgba(255,255,255,0.025)",
                        border: "1px solid var(--border-soft)",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        fontSize: 12,
                      }}
                    >
                      <div>
                        <div style={{ color: "var(--text-1)", fontWeight: 500 }}>{dev.label}</div>
                        <div style={{ fontSize: 10.5, color: "var(--text-4)", fontFamily: "var(--mono)" }}>{dev.tokenId}</div>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleRevokeDevice(dev.tokenId)}
                        style={{ padding: "4px 8px", borderRadius: 6, fontSize: 11, color: "var(--red)", border: "1px solid rgba(248,113,113,0.25)" }}
                      >
                        吊销
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Feishu / Telegram */}
          {(channelType === "feishu" || channelType === "telegram") && (
            <form onSubmit={handleSaveCredentials} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {channelType === "feishu" ? (
                <>
                  <div>
                    <label style={labelStyle}>飞书 App ID *</label>
                    <input value={appId} onChange={(e) => setAppId(e.target.value)} placeholder="cli_a1xxxxxxxx" style={inputStyle} />
                  </div>
                  <div>
                    <label style={labelStyle}>飞书 App Secret *</label>
                    <input type="password" value={appSecret} onChange={(e) => setAppSecret(e.target.value)} placeholder="输入该 Bot 专属 App Secret" style={inputStyle} />
                  </div>
                </>
              ) : (
                <div>
                  <label style={labelStyle}>Telegram Bot Token *</label>
                  <input type="password" value={botToken} onChange={(e) => setBotToken(e.target.value)} placeholder="123456:ABC-DEF..." style={inputStyle} />
                </div>
              )}
              <button
                type="submit"
                disabled={busy}
                style={{ padding: "9px 14px", borderRadius: 9, background: "var(--indigo)", color: "white", fontSize: 13, fontWeight: 600 }}
              >
                {busy ? "保存中…" : "保存专属凭证"}
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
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
