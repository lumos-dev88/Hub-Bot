import { useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  NodeApiError,
  emitNodeAuthState,
  fetchNodeInfo,
  setNodeBearerToken,
} from "@/lib/node-api";

export interface AuthUnlockViewProps {
  initialError?: string | null;
  onUnlocked: () => void;
}

/**
 * Identity moment (`.editorial` warm-paper register): shown ONLY when the local
 * `hub-node` daemon was launched with `--api-token` and rejects unauthenticated requests.
 */
export function AuthUnlockView({
  initialError,
  onUnlocked,
}: AuthUnlockViewProps) {
  const [token, setToken] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(initialError ?? null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = token.trim();
    if (!trimmed) {
      setErrorMsg("请输入本机 hub-node 的访问令牌。");
      return;
    }

    setSubmitting(true);
    setErrorMsg(null);
    setNodeBearerToken(trimmed);

    try {
      await fetchNodeInfo();
      emitNodeAuthState(false);
      onUnlocked();
    } catch (err) {
      setNodeBearerToken("");
      if (err instanceof NodeApiError) {
        setErrorMsg(err.message || "访问令牌无效，请重试。");
      } else {
        setErrorMsg("验证失败，请确认本机 hub-node 服务正在运行。");
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="editorial flex h-full w-full items-center justify-center px-6">
      <div className="w-full max-w-[440px]">
        <h1 className="editorial-display text-[34px] text-[#1F1E1D]">
          连接本机 Hub-Node
        </h1>
        <p className="mt-2.5 text-[15px] leading-[1.55] text-[#5C5850]">
          当前设备节点启用了访问令牌保护，请输入启动参数 <code className="font-mono text-[13.5px]">--api-token</code> 对应的密钥。
        </p>

        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="mt-6 rounded-[24px] border border-[rgba(31,30,29,0.14)] bg-[#FAF9F5] p-7"
        >
          {errorMsg && (
            <div
              role="alert"
              className="mb-4 rounded-[12px] bg-[#FFF0F1] px-3.5 py-2.5 text-[13px] text-[#C4111F]"
            >
              {errorMsg}
            </div>
          )}

          <label
            htmlFor="node-unlock-token"
            className="block text-[13.5px] font-semibold text-[#1F1E1D]"
          >
            本地访问令牌
          </label>
          <input
            id="node-unlock-token"
            type="password"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            autoFocus
            placeholder="输入 Bearer Token"
            className="mt-2 h-11 w-full rounded-[10px] border border-[rgba(31,30,29,0.18)] bg-white px-3.5 font-mono text-[14px] text-[#1F1E1D] placeholder:font-sans placeholder:text-[#6F6A62] focus:border-[#007AFF] focus:shadow-[0_0_0_1px_#007AFF] focus:outline-none"
          />

          <Button
            type="submit"
            variant="ink"
            size="lg"
            disabled={submitting}
            className="mt-5 w-full"
          >
            {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
            <span>验证并进入控制台</span>
          </Button>
        </form>
      </div>
    </div>
  );
}
