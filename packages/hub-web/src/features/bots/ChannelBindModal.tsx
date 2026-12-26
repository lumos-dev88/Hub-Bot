import React, { useEffect, useState } from "react";
import { Check } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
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

const TITLE_MAP: Record<BotChannelType, string> = {
  wechat: "绑定专属微信账号（独立扫码）",
  dingtalk: "绑定专属钉钉机器人（Stream 模式）",
  feishu: "绑定专属飞书 / Lark 应用（WebSocket 长连接）",
  devtailor: "DevTailor 局域网对接码",
};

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

  async function runBusyAction(
    fn: () => Promise<void>,
    options?: { clearNotice?: boolean; clearPairSuccess?: boolean },
  ) {
    setError("");
    if (options?.clearNotice !== false) setNotice("");
    if (options?.clearPairSuccess) setPairSuccessNote("");
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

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

  function handleStartWechatQr() {
    void runBusyAction(async () => {
      const session = await apiStartWechatQr(botId);
      setQr(session);
      setQrStatus("pending");
    });
  }

  function handleSaveAllowlistOnly() {
    void runBusyAction(async () => {
      const allowlist = parseAllowlistInput(allowlistText);
      const updated = await apiUpdateChannelAllowlist(botId, channelType, allowlist);
      onUpdated(updated);
      setNotice(
        allowlist.length > 0
          ? `已更新白名单（共 ${allowlist.length} 个发送者）`
          : "已清空发送者白名单限制",
      );
    });
  }

  function handleSaveDingTalk(e: React.FormEvent) {
    e.preventDefault();
    if (!clientId.trim() || !clientSecret.trim()) {
      setError("请完整填写钉钉 Client ID 与 Client Secret");
      setNotice("");
      return;
    }
    void runBusyAction(async () => {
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
    });
  }

  function handleSaveFeishu(e: React.FormEvent) {
    e.preventDefault();
    if (!appId.trim() || !appSecret.trim()) {
      setError("请完整填写飞书 App ID 与 App Secret");
      setNotice("");
      return;
    }
    void runBusyAction(async () => {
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
    });
  }

  function handleGeneratePairCode() {
    void runBusyAction(
      async () => {
        const res = await apiGenerateDevTailorPairCode(botId);
        setPairBaseDeviceIds(new Set(pairedDevices.map((d) => d.tokenId)));
        setPairCode(res);
      },
      { clearNotice: false, clearPairSuccess: true },
    );
  }

  function handleRevokeDevice(tokenId: string) {
    void runBusyAction(
      async () => {
        const updated = await apiRevokeDevTailorToken(botId, tokenId);
        onUpdated(updated);
      },
      { clearNotice: false },
    );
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
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <label className="text-[11.5px] font-medium text-[#424245]">
            发送者白名单（可选，换行或逗号分隔）
          </label>
          {showStandaloneSave && (
            <Button
              type="button"
              variant="secondary"
              size="xs"
              disabled={busy}
              onClick={handleSaveAllowlistOnly}
              className="h-6 rounded-full bg-[#EEF5FE] px-2.5 text-[11px] text-[#0066CC] hover:bg-[#DCEBFC]"
            >
              仅保存白名单
            </Button>
          )}
        </div>
        <Textarea
          rows={3}
          value={allowlistText}
          onChange={(e) => setAllowlistText(e.target.value)}
          placeholder={placeholder}
          className="min-h-[68px] font-mono text-xs"
        />
        <div className="text-[11px] text-[#86868B]">
          留空表示不限制发送者；配置后仅允许白名单内的发送者 ID 触发此 Bot。
        </div>
      </div>
    );
  }

  const qrStatusBadge =
    qrStatus === "confirmed"
      ? { label: "绑定成功", variant: "info" as const }
      : qrStatus === "expired"
        ? { label: "二维码已过期", variant: "destructive" as const }
        : qrStatus === "scanned"
          ? { label: "已扫码，请在手机确认", variant: "warning" as const }
          : { label: "等待扫码…", variant: "warning" as const };

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogContent className="max-h-[88vh] w-[min(540px,94vw)]">
        <DialogHeader className="pr-12">
          <DialogTitle>{TITLE_MAP[channelType]}</DialogTitle>
          <DialogDescription>
            归属 Bot：{botName}（独立凭证，不与其他 Bot 共享）
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="gap-3.5 py-5">
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          {(notice || activePairSuccessNote) && (
            <Alert variant="info" className="flex items-center gap-1.5">
              <Check className="size-3.5 shrink-0" />
              <AlertDescription>{activePairSuccessNote || notice}</AlertDescription>
            </Alert>
          )}

          {/* WeChat QR + Optional Allowlist */}
          {channelType === "wechat" && (
            <div className="flex flex-col gap-3.5">
              <p className="text-[12.5px] leading-relaxed text-[#424245]">
                生成该 Bot 专属的微信登录二维码，用微信扫码确认后，该账号消息将独立路由给「
                {botName}」。
              </p>
              {!qr ? (
                <Button
                  type="button"
                  disabled={busy}
                  onClick={handleStartWechatQr}
                  className="w-full rounded-full"
                >
                  {busy
                    ? "正在获取二维码…"
                    : isConfigured
                      ? "重新生成微信扫码链接"
                      : "生成微信扫码链接"}
                </Button>
              ) : (
                <div className="flex flex-col gap-2.5 rounded-[12px] border border-[#E8E8ED] bg-[#F5F5F7] p-3.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-[#6E6E73]">扫码状态</span>
                    <Badge variant={qrStatusBadge.variant} className="font-mono text-[11px]">
                      {qrStatusBadge.label}
                    </Badge>
                  </div>
                  <div className="break-all rounded-lg bg-white px-2.5 py-2 font-mono text-[11.5px] text-[#1D1D1F]">
                    {qr.qrUrl}
                  </div>
                  <div className="flex items-center gap-2">
                    <Button asChild size="sm" className="flex-1 rounded-full">
                      <a href={qr.qrUrl} target="_blank" rel="noreferrer">
                        在新标签页打开二维码
                      </a>
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={handleStartWechatQr}
                      className="rounded-full"
                    >
                      刷新
                    </Button>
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
            <form onSubmit={handleSaveDingTalk} className="flex flex-col gap-3">
              <p className="text-xs leading-relaxed text-[#6E6E73]">
                使用钉钉开放平台企业内部应用 Stream 模式连接，无需公网回调地址。
              </p>
              <div className="flex flex-col gap-1.5">
                <label className="text-[11.5px] font-medium text-[#424245]">
                  Client ID (AppKey) *
                </label>
                <Input
                  value={clientId}
                  onChange={(e) => setClientId(e.target.value)}
                  placeholder="dingxxxxxxxxxxxx"
                  className="font-mono"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label className="text-[11.5px] font-medium text-[#424245]">
                  Client Secret (AppSecret) *
                </label>
                <Input
                  type="password"
                  value={clientSecret}
                  onChange={(e) => setClientSecret(e.target.value)}
                  placeholder="输入该 Bot 专属 Client Secret"
                  className="font-mono"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label className="text-[11.5px] font-medium text-[#424245]">
                  Robot Code（可选）
                </label>
                <Input
                  value={robotCode}
                  onChange={(e) => setRobotCode(e.target.value)}
                  placeholder="dingxxxxxxxxxxxx（用于主动单聊/群消息机器人标识）"
                  className="font-mono"
                />
              </div>
              {renderAllowlistField(
                "输入允许触发的钉钉 staffId / senderStaffId（换行或逗号分隔）",
                isConfigured,
              )}
              <Button type="submit" disabled={busy} className="w-full rounded-full">
                {busy ? "正在连接并保存…" : "保存钉钉 Stream 凭证"}
              </Button>
            </form>
          )}

          {/* Feishu / Lark WebSocket Mode */}
          {channelType === "feishu" && (
            <form onSubmit={handleSaveFeishu} className="flex flex-col gap-3">
              <p className="text-xs leading-relaxed text-[#6E6E73]">
                使用飞书 / Lark 开放平台长连接模式（WebSocket）收发消息，无需配置公网 Webhook。
              </p>
              <div className="flex flex-col gap-1.5">
                <label className="text-[11.5px] font-medium text-[#424245]">站点选择</label>
                <Tabs
                  value={domain}
                  onValueChange={(v) => setDomain(v === "lark" ? "lark" : "feishu")}
                  className="gap-0"
                >
                  <TabsList className="grid w-full grid-cols-2">
                    <TabsTrigger value="feishu" className="py-1.5">
                      飞书 (feishu.cn)
                    </TabsTrigger>
                    <TabsTrigger value="lark" className="py-1.5">
                      Lark 国际版 (larksuite.com)
                    </TabsTrigger>
                  </TabsList>
                </Tabs>
              </div>
              <div className="flex flex-col gap-1.5">
                <label className="text-[11.5px] font-medium text-[#424245]">App ID *</label>
                <Input
                  value={appId}
                  onChange={(e) => setAppId(e.target.value)}
                  placeholder="cli_a1xxxxxxxx"
                  className="font-mono"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label className="text-[11.5px] font-medium text-[#424245]">App Secret *</label>
                <Input
                  type="password"
                  value={appSecret}
                  onChange={(e) => setAppSecret(e.target.value)}
                  placeholder="输入该 Bot 专属 App Secret"
                  className="font-mono"
                />
              </div>
              {renderAllowlistField(
                "输入允许触发的飞书 open_id / user_id（换行或逗号分隔）",
                isConfigured,
              )}
              <Button type="submit" disabled={busy} className="w-full rounded-full">
                {busy ? "正在连接并保存…" : "保存飞书长连接凭证"}
              </Button>
            </form>
          )}

          {/* DevTailor LAN Pair Code */}
          {channelType === "devtailor" && (
            <div className="flex flex-col gap-3">
              <p className="text-[12.5px] leading-relaxed text-[#424245]">
                支持为同一个 Bot 配对多台局域网设备 / 多个 Chrome
                扩展。每次生成一次性对接码（5 分钟有效），粘贴到扩展即可换取独立凭证；下方可查看或单独吊销任意设备。
              </p>

              {!activePairCode ? (
                <Button
                  type="button"
                  disabled={busy}
                  onClick={handleGeneratePairCode}
                  className="w-full rounded-full"
                >
                  {busy
                    ? "正在生成…"
                    : pairedDevices.length > 0
                      ? "+ 生成新对接码（再配对一台）"
                      : "生成局域网对接码"}
                </Button>
              ) : (
                <div className="flex flex-col gap-2.5 rounded-[12px] border border-[#0071E3]/30 bg-[#EEF5FE]/60 p-3.5">
                  <div className="num font-mono text-[11px] text-[#6E6E73]">
                    一次性对接码 · {activePairCode.host}:{activePairCode.port}
                  </div>
                  <div className="select-all break-all font-mono text-[15px] font-semibold text-[#1D1D1F]">
                    {activePairCode.connectCode}
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => void copyText(activePairCode.connectCode)}
                      className="flex-1 rounded-full"
                    >
                      {copied ? "✓ 已复制" : "复制对接码"}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={handleGeneratePairCode}
                      className="rounded-full bg-white"
                    >
                      重新生成
                    </Button>
                  </div>
                </div>
              )}

              {pairedDevices.length > 0 && (
                <div className="mt-1 flex flex-col gap-1.5">
                  <div className="num text-[11.5px] font-medium text-[#6E6E73]">
                    已配对的浏览器设备 ({pairedDevices.length})
                  </div>
                  {pairedDevices.map((dev) => (
                    <div
                      key={dev.tokenId}
                      className="flex items-center justify-between gap-2 rounded-[10px] border border-[#E8E8ED] bg-[#F5F5F7] px-3 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-medium text-[#1D1D1F]">{dev.label}</div>
                        <div className="truncate font-mono text-[10.5px] text-[#86868B]">
                          {dev.tokenId}
                        </div>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={busy}
                        onClick={() => handleRevokeDevice(dev.tokenId)}
                        className="shrink-0 rounded-full text-[#D70015] hover:bg-[#FFF0F1] hover:text-[#D70015]"
                      >
                        吊销
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
