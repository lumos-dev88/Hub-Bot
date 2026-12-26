/**
 * Hub-Bot Web — Pair New Edge Node Wizard Modal (HUB-25)
 *
 * Strictly follows `hub-bot-desktop-ui`:
 *   - 22px Apple Dialog, pure linear `×` close button (no circular bg/border)
 *   - Concise one-sentence guidance; displays one-time plaintext `hn_...` token once on creation
 */

import { useState, type FormEvent } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { Check, Copy, KeyRound, Terminal, X } from "lucide-react";
import { buildHubNodeWsUrl, type PairEdgeNodeResult } from "./api";

export interface PairNodeModalProps {
  open: boolean;
  onClose: () => void;
  onPair: (label?: string) => Promise<PairEdgeNodeResult>;
}

export function PairNodeModal({ open, onClose, onPair }: PairNodeModalProps) {
  if (!open) return null;
  return <PairNodeModalBody onClose={onClose} onPair={onPair} />;
}

function PairNodeModalBody({
  onClose,
  onPair,
}: {
  onClose: () => void;
  onPair: (label?: string) => Promise<PairEdgeNodeResult>;
}) {
  const [label, setLabel] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<PairEdgeNodeResult | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const paired = await onPair(label.trim() || undefined);
      setResult(paired);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  function handleCopy(key: string, value: string) {
    if (!value) return;
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(value);
    }
    setCopiedKey(key);
    setTimeout(() => {
      setCopiedKey((prev) => (prev === key ? null : prev));
    }, 1800);
  }

  const wsUrl = result ? buildHubNodeWsUrl(result.wsPath) : "";
  const cliCommand = result
    ? `hub-node --hub-url "${wsUrl}" --node-token "${result.nodeToken}"`
    : "";

  return (
    <DialogPrimitive.Root
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/25 backdrop-blur-sm data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content className="fixed left-1/2 top-1/2 z-50 w-[min(520px,92vw)] -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-[22px] border border-[#E8E8ED] bg-[#FFFFFF] text-[#1D1D1F] tracking-normal shadow-[var(--sh-modal)] outline-none">
          {/* Header */}
          <div className="flex items-start justify-between gap-4 border-b border-[#EBEBF0] px-6 py-5">
            <div>
              <DialogPrimitive.Title className="text-[17px] font-semibold text-[#1D1D1F]">
                {result ? "边缘设备配对令牌已生成" : "配对新边缘设备"}
              </DialogPrimitive.Title>
              <DialogPrimitive.Description className="mt-1 text-xs text-[#6E6E73]">
                {result
                  ? "明文令牌仅展示这一次，请复制到目标设备的 hub-node 配置中完成接入。"
                  : "边缘设备通过纯出站 WebSocket 接入中心 Hub，目标设备无需预装 Git、无需开放入站端口。"}
              </DialogPrimitive.Description>
            </div>
            <button
              type="button"
              aria-label="关闭弹窗"
              onClick={onClose}
              className="p-1 text-[#86868B] transition-colors hover:text-[#1D1D1F]"
            >
              <X className="size-4" />
            </button>
          </div>

          {!result ? (
            <form onSubmit={handleSubmit} className="space-y-4 px-6 py-5">
              <div className="space-y-1.5">
                <label
                  htmlFor="edge-node-label"
                  className="block text-xs font-medium text-[#1D1D1F]"
                >
                  设备备注名称（可选）
                </label>
                <input
                  id="edge-node-label"
                  autoFocus
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder="例如：MacBook-Dev、公司构建机、香港 Docker"
                  maxLength={80}
                  className="h-10 w-full rounded-[12px] border border-transparent bg-[#F5F5F7] px-3.5 text-[13px] text-[#1D1D1F] placeholder:text-[#86868B] outline-none transition-colors focus:border-[#0071E3] focus:bg-white focus:shadow-[0_0_0_1px_#0071E3]"
                />
              </div>

              {error && (
                <div className="rounded-[12px] bg-[#FFF1F0] px-3.5 py-2.5 text-xs text-[#D70015]">
                  {error}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="h-9 rounded-full bg-[#E8E8ED] px-4 text-xs font-medium text-[#1D1D1F] transition-colors hover:bg-[#DCDCE2]"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[#0071E3] px-5 text-xs font-medium text-white transition-colors hover:bg-[#0077ED] disabled:opacity-50"
                >
                  <KeyRound className="size-3.5" />
                  <span>{submitting ? "生成中…" : "生成配对令牌"}</span>
                </button>
              </div>
            </form>
          ) : (
            <div className="space-y-4 px-6 py-5">
              {/* One-time notice */}
              <div className="rounded-[12px] bg-[#FFF4E5] px-3.5 py-2.5 text-xs leading-relaxed text-[#B64400]">
                安全提示：中心 Hub 仅保存令牌哈希值，关闭本窗口后无法再次查看明文令牌；如遗失请吊销后重新配对。
              </div>

              {/* Hub WS URL */}
              <div className="space-y-1">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-[#1D1D1F]">中心连接地址 (Hub URL)</span>
                  <button
                    type="button"
                    onClick={() => handleCopy("url", wsUrl)}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-[#0066CC] hover:underline"
                  >
                    {copiedKey === "url" ? (
                      <>
                        <Check className="size-3" />
                        <span>已复制</span>
                      </>
                    ) : (
                      <>
                        <Copy className="size-3" />
                        <span>复制地址</span>
                      </>
                    )}
                  </button>
                </div>
                <div className="rounded-[12px] bg-[#F5F5F7] px-3.5 py-2.5 font-mono text-xs text-[#1D1D1F] break-all">
                  {wsUrl}
                </div>
              </div>

              {/* One-time Node Token */}
              <div className="space-y-1">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-[#1D1D1F]">
                    节点配对令牌 (nodeToken · 仅此一次)
                  </span>
                  <button
                    type="button"
                    onClick={() => handleCopy("token", result.nodeToken)}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-[#0066CC] hover:underline"
                  >
                    {copiedKey === "token" ? (
                      <>
                        <Check className="size-3" />
                        <span>已复制</span>
                      </>
                    ) : (
                      <>
                        <Copy className="size-3" />
                        <span>复制令牌</span>
                      </>
                    )}
                  </button>
                </div>
                <div className="rounded-[12px] bg-[#F5F5F7] px-3.5 py-2.5 font-mono text-xs text-[#1D1D1F] break-all select-all">
                  {result.nodeToken}
                </div>
              </div>

              {/* CLI Quick Command */}
              <div className="space-y-1">
                <div className="flex items-center justify-between text-xs">
                  <span className="inline-flex items-center gap-1.5 font-medium text-[#1D1D1F]">
                    <Terminal className="size-3.5 text-[#6E6E73]" />
                    <span>边缘设备快速启动命令</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => handleCopy("cmd", cliCommand)}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-[#0066CC] hover:underline"
                  >
                    {copiedKey === "cmd" ? (
                      <>
                        <Check className="size-3" />
                        <span>已复制</span>
                      </>
                    ) : (
                      <>
                        <Copy className="size-3" />
                        <span>复制命令</span>
                      </>
                    )}
                  </button>
                </div>
                <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-[12px] bg-[#F5F5F7] px-3.5 py-2.5 font-mono text-[11.5px] leading-relaxed text-[#424245]">
                  {cliCommand}
                </pre>
              </div>

              <div className="flex items-center justify-between pt-2">
                <span className="num font-mono text-[11px] text-[#86868B]">
                  配对 ID: {result.node.pairingId}
                </span>
                <button
                  type="button"
                  onClick={onClose}
                  className="h-9 rounded-full bg-[#0071E3] px-5 text-xs font-medium text-white transition-colors hover:bg-[#0077ED]"
                >
                  我已保存，完成
                </button>
              </div>
            </div>
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
