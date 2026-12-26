import React, { Component, Suspense, lazy, useEffect, useMemo, useState } from "react";
import {
  HUB_AUTH_EVENT,
  authenticateDashboard,
  fetchHealth,
  setDashboardBearerToken,
  type HubHealthInfo,
} from "@/lib/auth-api";
import { BotsWorkbench } from "@/features/bots/BotsWorkbench";
import type { BotChannelType, BotConfig } from "@/features/bots/catalog";
import { useMcpStore } from "@/features/mcp/useMcpStore";
import { useNodesStore } from "@/features/nodes/useNodesStore";

const BotModal = lazy(() =>
  import("@/features/bots/BotModal").then((m) => ({ default: m.BotModal })),
);
const ChannelBindModal = lazy(() =>
  import("@/features/bots/ChannelBindModal").then((m) => ({ default: m.ChannelBindModal })),
);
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
      <div className="h-full bg-[#F5F5F7] p-10 font-mono text-xs text-[#D70015]">
        <div className="mb-3 font-sans text-base font-semibold text-[#1D1D1F]">
          Hub-Bot 渲染错误
        </div>
        <pre className="whitespace-pre-wrap">{String(this.state.error)}</pre>
        <pre className="mt-2 whitespace-pre-wrap text-[#6E6E73]">{this.state.error.stack}</pre>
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
    <div className="editorial flex h-full items-center justify-center p-6">
      <form
        onSubmit={props.onSubmit}
        className="w-full max-w-[440px] rounded-[24px] border border-[var(--ed-line)] bg-[var(--ed-field)] p-7"
      >
        <div className="font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-[var(--ed-ink-3)]">
          Hub-Bot Desktop
        </div>
        <h1 className="editorial-display mt-3 text-[28px] text-[var(--ed-ink)]">
          登录 Hub-Bot 控制台
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-[var(--ed-ink-2)]">
          输入管理员账号与密码，进入当前隔离项目的 Agent 团队与工作台。
        </p>

        <div className="mt-6 flex flex-col gap-3">
          <input
            type="text"
            autoFocus
            autoComplete="username"
            value={props.username}
            onChange={(e) => props.onUsernameChange(e.target.value)}
            placeholder="用户名（默认 admin）"
            className="h-11 w-full rounded-[10px] border border-[var(--ed-line)] bg-[var(--ed-field)] px-3.5 text-sm text-[var(--ed-ink)] placeholder:text-[var(--ed-ink-3)] outline-none transition-colors focus:border-[var(--ed-focus)] focus:shadow-[0_0_0_1px_var(--ed-focus)]"
          />
          <input
            type="password"
            autoComplete="current-password"
            value={props.password}
            onChange={(e) => props.onPasswordChange(e.target.value)}
            placeholder="密码"
            className="h-11 w-full rounded-[10px] border border-[var(--ed-line)] bg-[var(--ed-field)] px-3.5 text-sm text-[var(--ed-ink)] placeholder:text-[var(--ed-ink-3)] outline-none transition-colors focus:border-[var(--ed-focus)] focus:shadow-[0_0_0_1px_var(--ed-focus)]"
          />
          <button
            type="submit"
            disabled={props.busy}
            className="mt-1 inline-flex h-11 items-center justify-center rounded-[10px] bg-[var(--ed-primary)] px-5 text-sm font-medium text-[var(--ed-primary-ink)] transition-transform hover:opacity-90 active:scale-[0.985] disabled:cursor-default disabled:opacity-40"
          >
            {props.busy ? "登录中…" : "进入 Hub-Bot 控制台"}
          </button>
        </div>

        <div
          className={`mt-5 border-t border-[var(--ed-line)] pt-3.5 text-xs leading-relaxed ${
            props.error ? "text-[var(--ed-err)]" : "text-[var(--ed-ink-3)]"
          }`}
        >
          {props.error || "登录成功后写入 30 天 HttpOnly Cookie，后续 API、SSE 与 WebSocket 自动复用。"}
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
  const edgeNodes = useNodesStore((s) => s.nodes);
  const mcpServers = useMcpStore((s) => s.servers);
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
    const poll = () =>
      void fetchHealth().then((info) => {
        if (!cancelled && info) setHealth(info);
      });
    poll();
    const timer = setInterval(poll, 10_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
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
      <div className="flex h-full flex-col items-center justify-center gap-4 bg-[#F5F5F7]">
        <div className="grid size-14 place-items-center rounded-[18px] bg-[#1D1D1F] text-[24px] font-semibold text-white shadow-[var(--sh-card)]">
          H
        </div>
        <div className="text-center">
          <div className="text-base font-semibold text-[#1D1D1F]">Hub-Bot</div>
          <div className="mt-1 text-xs text-[#6E6E73]">
            正在连接{" "}
            {typeof window !== "undefined" && window.location.host
              ? window.location.host
              : "localhost:9900"}
            …
          </div>
        </div>
      </div>
    );
  }

  const workspaceViews = serverViews.filter(
    (v) => (v.bot.workspaceId || "ws-default") === effectiveWorkspaceId,
  );
  const activeChannelSummary = bindTarget
    ? serverViews
        .find((v) => v.bot.id === bindTarget.bot.id)
        ?.channels.find((c) => c.type === bindTarget.channelType)
    : undefined;

  return (
    <div className="h-full w-full overflow-hidden bg-[#FFFFFF]" data-screen-label="Hub-Bot">
      <ErrorBoundary>
        <BotsWorkbench
          hubVersion={health.version}
          hubLocked={health.locked}
          onOpenCreate={() => openBotModal(null, 1)}
          onOpenEdit={(bot, step = 1) => openBotModal(bot, step)}
          onOpenBindChannel={(bot, channelType) => setBindTarget({ bot, channelType })}
        />
      </ErrorBoundary>

      {modalOpen && (
        <Suspense fallback={null}>
          <BotModal
            open={modalOpen}
            initialBot={editingBot}
            allBots={deriveBotsFromViews(workspaceViews, {})}
            edgeNodes={edgeNodes}
            mcpServers={mcpServers}
            workspaceId={effectiveWorkspaceId}
            defaultWorkingDir={activeWorkspace?.rootDir}
            initialStep={modalStep}
            onClose={() => setModalOpen(false)}
            onSave={(draft) => void saveBot(draft, editingBot?.id)}
          />
        </Suspense>
      )}

      {Boolean(bindTarget) && (
        <Suspense fallback={null}>
          <ChannelBindModal
            open={Boolean(bindTarget)}
            botId={bindTarget?.bot.id ?? ""}
            botName={bindTarget?.bot.name ?? ""}
            channelType={bindTarget?.channelType ?? "wechat"}
            channelSummary={activeChannelSummary}
            onClose={() => setBindTarget(null)}
            onUpdated={(view) => (view ? upsertServerView(view) : void refreshBots())}
          />
        </Suspense>
      )}
    </div>
  );
}
