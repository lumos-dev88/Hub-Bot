import React, { Component, useEffect, useMemo, useState } from "react";
import {
  HUB_AUTH_EVENT,
  authenticateDashboard,
  fetchHealth,
  setDashboardBearerToken,
  type HubHealthInfo,
} from "@/lib/auth-api";
import { BotModal } from "@/features/bots/BotModal";
import { BotsWorkbench } from "@/features/bots/BotsWorkbench";
import { ChannelBindModal } from "@/features/bots/ChannelBindModal";
import type { BotChannelType, BotConfig } from "@/features/bots/catalog";
import {
  deriveBotsFromViews,
  resolveSelectedBotId,
  resolveSelectedWorkspaceId,
  useBotsStore,
} from "@/features/bots/useBotsStore";

class ErrorBoundary extends Component<React.PropsWithChildren, { error: Error | null }> {
  state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="h-full bg-[var(--bg-1)] p-10 font-mono text-xs text-red-400">
        <div className="mb-3 text-base text-[var(--text-0)]">Hub-Bot 渲染错误</div>
        <pre className="whitespace-pre-wrap">{String(this.state.error)}</pre>
        <pre className="mt-2 whitespace-pre-wrap text-[var(--text-3)]">{this.state.error.stack}</pre>
      </div>
    );
  }
}

function HubAuthCard(props: {
  username: string;
  password: string;
  error: string;
  busy: boolean;
  onUsernameChange: (v: string) => void;
  onPasswordChange: (v: string) => void;
  onSubmit: (e: React.FormEvent<HTMLFormElement>) => void;
}) {
  return (
    <div className="flex h-full items-center justify-center p-7">
      <form
        onSubmit={props.onSubmit}
        className="w-full max-w-[460px] rounded-[22px] border border-border bg-gradient-to-b from-[#181822eb] to-[#0f0f16fa] p-6 shadow-2xl"
      >
        <div className="font-mono text-xs uppercase tracking-[0.12em] text-[var(--text-4)]">Hub-Bot</div>
        <div className="mt-2.5 text-[22px] font-semibold tracking-tight text-[var(--text-0)]">
          登录 Hub-Bot 控制台
        </div>
        <div className="mt-2 text-sm leading-relaxed text-[var(--text-2)]">
          请输入管理员账号与密码以管理 Bots、专属渠道与实时对话流。
        </div>
        <div className="mt-4 flex flex-col gap-3">
          <input
            type="text"
            autoFocus
            autoComplete="username"
            value={props.username}
            onChange={(e) => props.onUsernameChange(e.target.value)}
            placeholder="用户名（默认 admin）"
            className="w-full rounded-xl border border-border bg-white/[.04] px-3.5 py-3 text-sm text-[var(--text-0)] outline-none focus:border-indigo-500/50"
          />
          <input
            type="password"
            autoComplete="current-password"
            value={props.password}
            onChange={(e) => props.onPasswordChange(e.target.value)}
            placeholder="密码"
            className="w-full rounded-xl border border-border bg-white/[.04] px-3.5 py-3 text-sm text-[var(--text-0)] outline-none focus:border-indigo-500/50"
          />
          <button
            type="submit"
            disabled={props.busy}
            className="mt-1 self-start rounded-lg bg-indigo-500 px-4 py-2 text-xs font-semibold text-white shadow-md transition hover:bg-indigo-400 disabled:cursor-default disabled:bg-white/[.06] disabled:text-[var(--text-3)] disabled:shadow-none"
          >
            {props.busy ? "登录中…" : "进入 Hub-Bot 控制台"}
          </button>
        </div>
        <div className={`mt-4 border-t border-white/[.04] pt-3.5 font-mono text-xs leading-relaxed ${props.error ? "text-red-300" : "text-[var(--text-3)]"}`}>
          {props.error || "登录成功后由服务端写入 30 天 HttpOnly Cookie；后续请求与 WebSocket 自动复用。"}
        </div>
      </form>
    </div>
  );
}

export default function App() {
  const [health, setHealth] = useState<HubHealthInfo | null>(null);
  const [authRequired, setAuthRequired] = useState(false);
  const [authError, setAuthError] = useState("");
  const [authUsername, setAuthUsername] = useState("admin");
  const [authPassword, setAuthPassword] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [editingBot, setEditingBot] = useState<BotConfig | null>(null);
  const [modalStep, setModalStep] = useState<1 | 2>(1);
  const [bindTarget, setBindTarget] = useState<{ bot: BotConfig; channelType: BotChannelType } | null>(null);

  const workspaces = useBotsStore((s) => s.workspaces);
  const selectedWorkspaceId = useBotsStore((s) => s.selectedWorkspaceId);
  const serverViews = useBotsStore((s) => s.serverViews);
  const selectedBotId = useBotsStore((s) => s.selectedBotId);
  const startPolling = useBotsStore((s) => s.startPolling);
  const connectSelectedBot = useBotsStore((s) => s.connectSelectedBot);
  const saveBot = useBotsStore((s) => s.saveBot);
  const upsertServerView = useBotsStore((s) => s.upsertServerView);
  const refreshBots = useBotsStore((s) => s.refreshBots);

  const effectiveWorkspaceId = useMemo(
    () => resolveSelectedWorkspaceId(selectedWorkspaceId, workspaces, serverViews),
    [selectedWorkspaceId, workspaces, serverViews],
  );
  const activeWorkspace = useMemo(
    () => workspaces.find((w) => w.workspace.id === effectiveWorkspaceId)?.workspace ?? null,
    [workspaces, effectiveWorkspaceId],
  );
  const effectiveBotId = useMemo(
    () => resolveSelectedBotId(selectedBotId, serverViews, effectiveWorkspaceId),
    [selectedBotId, serverViews, effectiveWorkspaceId],
  );

  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ required?: boolean; message?: string }>).detail ?? {};
      setAuthRequired(Boolean(detail.required));
      setAuthError(detail.required ? (detail.message ?? "") : "");
      if (!detail.required) setAuthBusy(false);
    };
    window.addEventListener(HUB_AUTH_EVENT, handler);
    return () => window.removeEventListener(HUB_AUTH_EVENT, handler);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const poll = () => void fetchHealth().then((info) => { if (!cancelled && info) setHealth(info); });
    poll();
    const timer = setInterval(poll, 10_000);
    return () => { cancelled = true; clearInterval(timer); };
  }, []);

  useEffect(() => (authRequired ? undefined : startPolling(8_000)), [authRequired, startPolling]);
  useEffect(
    () => (authRequired || !effectiveBotId ? undefined : connectSelectedBot(effectiveBotId)),
    [authRequired, effectiveBotId, connectSelectedBot],
  );

  function openBotModal(bot: BotConfig | null = null, step: 1 | 2 = 1) {
    setEditingBot(bot);
    setModalStep(step);
    setModalOpen(true);
  }

  async function handleAuthSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const username = authUsername.trim();
    const password = authPassword;
    if (!username || !password) return setAuthError("请输入用户名和密码");
    setAuthBusy(true);
    const result = await authenticateDashboard({ username, password });
    if (!result.success) {
      setAuthBusy(false);
      return setAuthError(result.error ?? "用户名或密码不正确");
    }
    setDashboardBearerToken("");
    setAuthPassword("");
    setAuthBusy(false);
    setAuthError("");
    setAuthRequired(false);
  }

  if (authRequired) {
    return (
      <HubAuthCard
        username={authUsername}
        password={authPassword}
        error={authError}
        busy={authBusy}
        onUsernameChange={setAuthUsername}
        onPasswordChange={setAuthPassword}
        onSubmit={handleAuthSubmit}
      />
    );
  }

  if (!health) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 bg-[var(--bg-1)]">
        <div className="flex size-16 items-center justify-center rounded-[20px] bg-gradient-to-br from-indigo-400 to-indigo-700 text-[28px] font-bold text-white shadow-lg">H</div>
        <div className="text-center">
          <div className="text-lg font-semibold text-[var(--text-0)]">Hub-Bot</div>
          <div className="mt-1 text-xs text-[var(--text-3)]">
            正在连接 {typeof window !== "undefined" && window.location.host ? window.location.host : "localhost:9900"}…
          </div>
        </div>
      </div>
    );
  }

  const workspaceViews = serverViews.filter(
    (v) => (v.bot.workspaceId || "ws-default") === effectiveWorkspaceId,
  );
  const runningBotCount = workspaceViews.filter((v) => v.runtime.status === "running").length;
  const activeChannelSummary = bindTarget
    ? serverViews.find((v) => v.bot.id === bindTarget.bot.id)?.channels.find((c) => c.type === bindTarget.channelType)
    : undefined;

  return (
    <>
      <header className="mode-bar" data-screen-label="Hub-Bot">
        <div className="flex items-center gap-2 font-mono text-xs text-[var(--text-2)]">
          <span className="size-1.5 rounded-full bg-[var(--green)] shadow-[0_0_8px_var(--green-glow)]" />
          <span className="font-medium text-[var(--text-1)]">Hub-Bot</span>
          <span className="text-[var(--text-4)]">·</span>
          <span>v{health.version}</span>
          {activeWorkspace && (
            <>
              <span className="text-[var(--text-4)]">·</span>
              <span className="rounded bg-white/[.06] px-1.5 py-0.5 text-[11px] text-sky-300">
                {activeWorkspace.name}
              </span>
            </>
          )}
          <span className="text-[var(--text-4)]">·</span>
          <span>{runningBotCount} / {workspaceViews.length} 个 Bot 运行中</span>
        </div>
        <div className="flex items-center gap-2.5 font-mono text-[11px] text-[var(--text-3)]">
          {health.locked && <span>🔒 已锁定</span>}
          <button
            type="button"
            onClick={() => openBotModal(null, 1)}
            className="rounded-[7px] bg-[var(--indigo)] px-2.5 py-1 font-sans text-xs font-semibold text-white transition hover:brightness-110"
          >
            + 创建 Bot
          </button>
        </div>
      </header>

      <div className="mode-content">
        <ErrorBoundary>
          <BotsWorkbench
            hubVersion={health.version}
            onOpenCreate={() => openBotModal(null, 1)}
            onOpenEdit={(bot, step = 1) => openBotModal(bot, step)}
            onOpenBindChannel={(bot, channelType) => setBindTarget({ bot, channelType })}
          />
        </ErrorBoundary>
      </div>

      <BotModal
        open={modalOpen}
        initialBot={editingBot}
        allBots={deriveBotsFromViews(workspaceViews, {})}
        defaultWorkingDir={activeWorkspace?.rootDir}
        initialStep={modalStep}
        onClose={() => setModalOpen(false)}
        onSave={(draft) => void saveBot(draft, editingBot?.id)}
      />

      <ChannelBindModal
        open={Boolean(bindTarget)}
        botId={bindTarget?.bot.id ?? ""}
        botName={bindTarget?.bot.name ?? ""}
        channelType={bindTarget?.channelType ?? "wechat"}
        channelSummary={activeChannelSummary}
        onClose={() => setBindTarget(null)}
        onUpdated={(view) => (view ? upsertServerView(view) : void refreshBots())}
      />
    </>
  );
}
