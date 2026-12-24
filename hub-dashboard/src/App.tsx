import React, { useEffect, useState, useMemo, Component } from "react";
import type { DashboardSystemInfo } from "./ops_mode";

class ErrorBoundary extends Component<React.PropsWithChildren, { error: Error | null }> {
  state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  render() {
    if (this.state.error) {
      return (
        <div style={{ padding: 40, color: '#f87171', fontFamily: 'var(--mono)', fontSize: 13, background: 'var(--bg-1)', height: '100%' }}>
          <div style={{ fontSize: 16, marginBottom: 12, color: 'var(--text-0)' }}>Dashboard 渲染错误</div>
          <pre style={{ whiteSpace: 'pre-wrap', color: '#f87171' }}>{String(this.state.error)}</pre>
          <pre style={{ whiteSpace: 'pre-wrap', color: 'var(--text-3)', marginTop: 8 }}>{this.state.error?.stack}</pre>
        </div>
      );
    }
    return this.props.children;
  }
}
import { useHubStore } from "./store";
import { usePolling } from "./hooks/usePolling";
import { useSSE } from "./hooks/useSSE";
import { useKeyboard } from "./hooks/useKeyboard";
import { usePresence } from "./hooks/usePresence";
import { HUB_AUTH_EVENT, authenticateDashboard, setDashboardBearerToken } from "./api";
import { requestNotificationPermission } from "./utils/notify";
import { adaptInstance, adaptChannel } from "./adapter";
import { isNativeApp, bridge, onSessionsUpdated, initNativeBridgeHandlers } from "./native-bridge";
import { adaptNativeSession } from "./native-adapter";
import { BotsWorkbench, type BotStreamViewState, type BotWsConnectionState } from "./features/bots/BotsWorkbench";
import { BotModal } from "./bot_modal";
import { ChannelBindModal } from "./channel_bind_modal";
import {
  apiActivateBotProject,
  apiAddBotProject,
  apiCreateBot,
  apiDeleteBot,
  apiDeleteBotProject,
  connectBotWs,
  apiFetchBotMessages,
  apiInterruptBot,
  apiStartBot,
  apiStopBot,
  apiStreamBotMessage,
  apiUnbindChannel,
  apiUpdateBot,
  fetchServerBots,
  type BotChannelType,
  type BotWsHandle,
  type ServerBotChannel,
  type ServerBotMessage,
  type ServerBotView,
} from "./bot_api";
import type { BotConfig, BotDraft, BotMessage } from "./bot_store";
import { OpsMode } from "./ops_mode";
import { IconHome, IconGauge } from "./icons";

// ── Mode Switch (from Design handoff app.jsx) ────────────────────────────

function ModeSwitch({ mode, onChange }: { mode: "bots" | "ops"; onChange: (next: "bots" | "ops") => void }) {
  const ref = React.useRef<HTMLDivElement | null>(null);
  const [slider, setSlider] = React.useState({ left: 2, width: 0 });

  React.useEffect(() => {
    if (!ref.current) return;
    const active = ref.current.querySelector('.mode-btn.active');
    if (active) {
      const parent = ref.current.getBoundingClientRect();
      const r = active.getBoundingClientRect();
      setSlider({ left: r.left - parent.left, width: r.width });
    }
  }, [mode]);

  return (
    <div className="mode-switch" ref={ref}>
      <div className="mode-slider" style={{ left: slider.left, width: slider.width }}/>
      <button className={`mode-btn ${mode === 'bots' ? 'active' : ''}`} onClick={() => onChange('bots')}>
        <IconHome size={13}/> Bots
      </button>
      <button className={`mode-btn ${mode === 'ops' ? 'active' : ''}`} onClick={() => onChange('ops')}>
        <IconGauge size={13}/> 运维
      </button>
    </div>
  );
}

function HubAuthCard({
  token,
  error,
  busy,
  onTokenChange,
  onSubmit,
}: {
  token: string;
  error: string;
  busy: boolean;
  onTokenChange: (value: string) => void;
  onSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
}) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', padding: '28px' }}>
      <form
        onSubmit={onSubmit}
        style={{
          width: 'min(560px, 100%)',
          padding: '24px 26px',
          borderRadius: 22,
          background: 'linear-gradient(180deg, rgba(24,24,34,0.92) 0%, rgba(15,15,22,0.98) 100%)',
          border: '1px solid var(--border)',
          boxShadow: '0 24px 80px rgba(0,0,0,0.28)',
        }}
      >
        <div style={{ fontSize: 12, color: 'var(--text-4)', fontFamily: 'var(--mono)', textTransform: 'uppercase', letterSpacing: '0.12em' }}>
          Forge Hub
        </div>
        <div style={{ marginTop: 10, fontSize: 22, fontWeight: 600, color: 'var(--text-0)', letterSpacing: '-0.02em' }}>
          输入 Hub API token
        </div>
        <div style={{ marginTop: 10, fontSize: 14, color: 'var(--text-2)', lineHeight: 1.7 }}>
          当前 Hub 已开启 token 保护。静态页面可以打开，但要继续读取实例、审批和 Homeland 流，需要先完成一次本机浏览器认证。
        </div>
        <div style={{ marginTop: 18, display: 'flex', flexDirection: 'column', gap: 12 }}>
          <input
            type="password"
            autoFocus
            value={token}
            onChange={(e) => onTokenChange(e.target.value)}
            placeholder="粘贴 ~/.forge-hub/api-token 里的值"
            style={{
              width: '100%',
              padding: '12px 14px',
              borderRadius: 12,
              border: '1px solid var(--border)',
              background: 'rgba(255,255,255,0.04)',
              color: 'var(--text-0)',
              fontSize: 14,
              fontFamily: 'var(--mono)',
              outline: 'none',
            }}
          />
          <button
            type="submit"
            disabled={busy}
            style={{
              alignSelf: 'flex-start',
              padding: '9px 16px',
              borderRadius: 10,
              border: '1px solid rgba(99,102,241,0.3)',
              background: busy
                ? 'rgba(255,255,255,0.06)'
                : 'linear-gradient(180deg, #7c7fff 0%, #4f52e8 100%)',
              color: busy ? 'var(--text-3)' : 'white',
              fontSize: 13,
              fontWeight: 600,
              boxShadow: busy ? 'none' : '0 6px 18px rgba(99,102,241,0.32)',
              cursor: busy ? 'default' : 'pointer',
            }}
          >
            {busy ? '认证中…' : '继续进入 Dashboard'}
          </button>
        </div>
        <div style={{
          marginTop: 16,
          paddingTop: 14,
          borderTop: '1px solid var(--border-subtle)',
          fontSize: 12,
          color: error ? '#fca5a5' : 'var(--text-3)',
          fontFamily: 'var(--mono)',
          lineHeight: 1.7,
        }}>
          {error || 'token 只会发给当前 Hub，并由服务端写成 HttpOnly cookie；后续 API 与 SSE 会自动复用。'}
        </div>
      </form>
    </div>
  );
}

// ── App ──────────────────────────────────────────────────────────────────

export default function App() {
  const [mode, setMode] = useState<"bots" | "ops">('bots');
  const [modalOpen, setModalOpen] = useState(false);
  const [editingBot, setEditingBot] = useState<BotConfig | null>(null);
  const [modalStep, setModalStep] = useState<1 | 2 | 3>(1);
  const [bindTarget, setBindTarget] = useState<{ bot: BotConfig; channelType: BotChannelType } | null>(null);
  const [selectedBotId, selectBot] = useState<string | null>(null);
  const [serverViews, setServerViews] = useState<ServerBotView[]>([]);
  const [serverMessages, setServerMessages] = useState<Record<string, BotMessage[]>>({});
  const [refetchingMessagesByBot, setRefetchingMessagesByBot] = useState<Record<string, boolean>>({});
  const [streamStateByBot, setStreamStateByBot] = useState<Record<string, BotStreamViewState>>({});
  const [connectionStateByBot, setConnectionStateByBot] = useState<Record<string, BotWsConnectionState>>({});
  const botWsRef = React.useRef<{ botId: string; handle: BotWsHandle } | null>(null);
  const streamAbortRefs = React.useRef<Record<string, AbortController>>({});
  const [authRequired, setAuthRequired] = useState(false);
  const [authError, setAuthError] = useState("");
  const [authToken, setAuthToken] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  const [nativeAuthReady, setNativeAuthReady] = useState(() => !isNativeApp());

  useEffect(() => {
    if (!nativeAuthReady || authRequired) return;
    let cancelled = false;
    const load = () => {
      void fetchServerBots().then((res) => {
        if (cancelled) return;
        if (res.supported) setServerViews(res.bots);
      });
    };
    load();
    const timer = setInterval(load, 8_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [nativeAuthReady, authRequired]);

  const serverChannelsByBot = useMemo(() => {
    const map: Record<string, ServerBotChannel[]> = {};
    for (const v of serverViews) map[v.bot.id] = v.channels;
    return map;
  }, [serverViews]);

  const effectiveSelectedBotId = useMemo(() => {
    if (selectedBotId && serverViews.some((v) => v.bot.id === selectedBotId)) return selectedBotId;
    return serverViews[0]?.bot.id ?? null;
  }, [selectedBotId, serverViews]);

  function mapServerMessages(list: ServerBotMessage[]): BotMessage[] {
    return list.map((m) => ({
      id: m.id,
      role: m.role,
      text: m.text,
      ...(m.context ? { context: m.context } : {}),
      ...(m.reasoning ? { reasoning: m.reasoning } : {}),
      time: new Date(m.ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }),
      ts: m.ts,
      meta: m.meta || m.channel,
      ...(m.tools && m.tools.length > 0 ? { tools: m.tools } : {}),
    }));
  }

  async function refetchBotMessages(botId: string): Promise<void> {
    setRefetchingMessagesByBot((prev) => ({ ...prev, [botId]: true }));
    try {
      const list = await apiFetchBotMessages(botId, 200);
      setServerMessages((prev) => ({ ...prev, [botId]: mapServerMessages(list) }));
    } finally {
      setRefetchingMessagesByBot((prev) => ({ ...prev, [botId]: false }));
    }
  }

  useEffect(() => {
    if (!effectiveSelectedBotId) return;
    const botId = effectiveSelectedBotId;
    let cancelled = false;
    const upsertMessage = (message: ServerBotMessage) => {
      const mapped = mapServerMessages([message])[0];
      setServerMessages((prev) => {
        const current = prev[botId] ?? [];
        const index = current.findIndex((item) => item.id === mapped.id);
        const next = index < 0 ? [...current, mapped] : current.map((item, i) => i === index ? mapped : item);
        return { ...prev, [botId]: next };
      });
    };
    void apiFetchBotMessages(botId, 200)
      .then((list) => {
        if (!cancelled) setServerMessages((prev) => ({ ...prev, [botId]: mapServerMessages(list) }));
      })
      .catch(() => {
        if (!cancelled) setServerMessages((prev) => (botId in prev ? prev : { ...prev, [botId]: [] }));
      });
    const handle = connectBotWs(botId, {
      onConnectionChange: (state) => setConnectionStateByBot((prev) => ({ ...prev, [botId]: state })),
      onEvent: (event) => {
        if (event.type === "connected") {
          const turn = event.activeTurn;
          setStreamStateByBot((prev) => ({
            ...prev,
            [botId]: turn
              ? {
                  isStreaming: true,
                  text: turn.text,
                  reasoning: turn.reasoning ?? "",
                  tools: turn.tools,
                  statusLabel: turn.statusLabel,
                }
              : { isStreaming: false, text: "", reasoning: "", tools: [] },
          }));
        } else if (event.type === "turn_start") {
          if (event.userMessage) upsertMessage(event.userMessage);
          setStreamStateByBot((prev) => ({
            ...prev,
            [botId]: {
              isStreaming: true,
              text: "",
              reasoning: "",
              tools: [],
              ...(event.statusLabel ? { statusLabel: event.statusLabel } : {}),
            },
          }));
        } else if (event.type === "delta") {
          setStreamStateByBot((prev) => { const current = prev[botId] ?? { isStreaming: true, text: "", reasoning: "", tools: [] }; return { ...prev, [botId]: { ...current, isStreaming: true, text: current.text + event.text } }; });
        } else if (event.type === "reasoning_delta") {
          setStreamStateByBot((prev) => { const current = prev[botId] ?? { isStreaming: true, text: "", reasoning: "", tools: [] }; return { ...prev, [botId]: { ...current, isStreaming: true, reasoning: (current.reasoning ?? "") + event.text } }; });
        } else if (event.type === "tool_start") {
          setStreamStateByBot((prev) => { const current = prev[botId] ?? { isStreaming: true, text: "", tools: [] }; const exists = current.tools.some((tool) => tool.toolId === event.toolId); return { ...prev, [botId]: { ...current, isStreaming: true, tools: exists ? current.tools : [...current.tools, { toolId: event.toolId, name: event.name, status: "running" }] } }; });
        } else if (event.type === "tool_update") {
          setStreamStateByBot((prev) => {
            const current = prev[botId] ?? { isStreaming: true, text: "", tools: [] };
            const exists = current.tools.some((tool) => tool.toolId === event.toolId);
            const nextTools = exists
              ? current.tools.map((tool) => tool.toolId === event.toolId ? { ...tool, name: event.name, summary: event.summary } : tool)
              : [...current.tools, { toolId: event.toolId, name: event.name, status: "running" as const, summary: event.summary }];
            return { ...prev, [botId]: { ...current, isStreaming: true, tools: nextTools } };
          });
        } else if (event.type === "tool_end") {
          setStreamStateByBot((prev) => {
            const current = prev[botId] ?? { isStreaming: true, text: "", tools: [] };
            const exists = current.tools.some((tool) => tool.toolId === event.toolId);
            const nextTools = exists
              ? current.tools.map((tool) => tool.toolId === event.toolId ? { ...tool, name: event.name, status: event.ok ? "done" as const : "error" as const, summary: event.summary ?? tool.summary, durationMs: event.durationMs } : tool)
              : [...current.tools, { toolId: event.toolId, name: event.name, status: event.ok ? "done" as const : "error" as const, summary: event.summary, durationMs: event.durationMs }];
            return { ...prev, [botId]: { ...current, tools: nextTools } };
          });
        } else if (event.type === "turn_end") {
          upsertMessage(event.botMessage);
          setStreamStateByBot((prev) => ({ ...prev, [botId]: { isStreaming: false, text: "", tools: [] } }));
        } else if (event.type === "project_switched") {
          setServerViews((prev) =>
            prev.map((v) =>
              v.bot.id === botId
                ? { ...v, activeProjectId: event.activeProjectId, projects: event.projects }
                : v,
            ),
          );
          void apiFetchBotMessages(botId, 200, event.activeProjectId)
            .then((list) => {
              if (!cancelled) setServerMessages((prev) => ({ ...prev, [botId]: mapServerMessages(list) }));
            })
            .catch(() => {});
        }
      },
    });
    botWsRef.current = { botId, handle };
    return () => {
      cancelled = true;
      handle.close();
      if (botWsRef.current?.handle === handle) botWsRef.current = null;
    };
  }, [effectiveSelectedBotId]);

  const loadingMessagesByBot = useMemo(() => {
    const map: Record<string, boolean> = {};
    for (const v of serverViews) {
      map[v.bot.id] = !(v.bot.id in serverMessages) || Boolean(refetchingMessagesByBot[v.bot.id]);
    }
    return map;
  }, [serverViews, serverMessages, refetchingMessagesByBot]);

  const bots: BotConfig[] = useMemo(() => {
    return serverViews.map((v) => ({
      id: v.bot.id,
      name: v.bot.name,
      description: v.bot.description,
      framework: v.bot.framework,
      frameworkConfig: v.bot.frameworkConfig,
      channels: v.channels.filter((c) => c.configured).map((c) => c.type),
      status: v.bot.enabled ? "running" : "paused",
      avatarSeed: v.bot.avatarSeed,
      avatarShape: v.bot.avatarShape,
      createdAt: v.bot.createdAt,
      updatedAt: v.bot.updatedAt,
      currentModelId: v.runtime.currentModelId,
      availableModels: v.runtime.availableModels,
      projects: v.projects,
      activeProjectId: v.activeProjectId,
      messages: serverMessages[v.bot.id] ?? [],
    }));
  }, [serverViews, serverMessages]);

  const instances = useHubStore((s) => s.instances);
  const channelHealth = useHubStore((s) => s.channelHealth);
  const pendingApprovals = useHubStore((s) => s.pendingApprovals);
  const hubInfo = useHubStore((s) => s.hubInfo);
  const nativeMode = useHubStore((s) => s.isNativeApp);
  const nativeSessions = useHubStore((s) => s.nativeSessions);
  const hubToSessionMap = useHubStore((s) => s.hubToSessionMap);
  const setNativeApp = useHubStore((s) => s.setNativeApp);
  const setNativeSessions = useHubStore((s) => s.setNativeSessions);

  useEffect(() => {
    if (isNativeApp()) {
      setNativeApp(true);
      bridge.getHubApiToken()
        .then((token) => {
          setDashboardBearerToken(token);
          if (token) {
            setAuthRequired(false);
            setAuthError("");
          }
        })
        .catch(() => {})
        .finally(() => setNativeAuthReady(true));
      bridge.getSessions().then(setNativeSessions).catch(() => {});
      onSessionsUpdated((sessions) => setNativeSessions(sessions));
      initNativeBridgeHandlers();
    } else {
      setNativeApp(false);
    }
  }, [setNativeApp, setNativeSessions]);

  usePolling(nativeAuthReady && !authRequired);
  useSSE(nativeAuthReady && !authRequired);
  usePresence(nativeAuthReady && !authRequired);

  useEffect(() => { requestNotificationPermission(); }, []);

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

  // 监听 OpsMode/ChatMode 的审批操作，同步到 store
  const removeApproval = useHubStore((s) => s.removeApproval);
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ id: string }>).detail;
      if (detail?.id) removeApproval(detail.id);
    };
    window.addEventListener('hub-approval-resolved', handler);
    return () => window.removeEventListener('hub-approval-resolved', handler);
  }, [removeApproval]);

  // ── Adapt Hub data → Design data format ────────────────────────────────

  const allLoadedChannelIds = useMemo(() => Object.keys(channelHealth), [channelHealth]);

  const ais = useMemo(() => {
    if (nativeMode && nativeSessions.length > 0) {
      return nativeSessions.map((s, i) => adaptNativeSession(s, i, allLoadedChannelIds));
    }
    return instances.map((inst, i) => adaptInstance(inst, i, allLoadedChannelIds));
  }, [nativeMode, nativeSessions, instances, allLoadedChannelIds]);

  const channels = useMemo(() =>
    Object.entries(channelHealth).map(([id, h]) => adaptChannel(id, h)),
    [channelHealth]
  );

  const approvalQueue = useMemo(() =>
    pendingApprovals.map(a => {
      const aiId = nativeMode ? (hubToSessionMap[a.from_instance] ?? a.from_instance) : a.from_instance;
      return {
        id: a.request_id,
        ai: aiId,
        tool: a.tool_name,
        intent: a.description,
        command: a.tool_name,
        risk: 'unknown' as const,
        requestedAt: `${Math.floor(a.waited_seconds / 60)} 分钟前`,
        time: `${Math.floor(a.waited_seconds / 60)}m`,
      };
    }),
  [pendingApprovals, nativeMode, hubToSessionMap]);

  const systemInfo = useMemo<DashboardSystemInfo>(() => {
    if (!hubInfo) return SYSTEM_DEFAULT;
    const host = typeof window === "undefined" ? "—" : window.location.host;
    return {
      pid: hubInfo.pid ?? null,
      memory: `${hubInfo.memory_mb} MB`,
      memoryPct: null,
      cpu: "未提供",
      cpuPct: null,
      uptime: `${Math.floor(hubInfo.uptime / 86400)}d ${Math.floor((hubInfo.uptime % 86400) / 3600)}h`,
      version: `v${hubInfo.version}`,
      node: host || "—",
    };
  }, [hubInfo]);

  useKeyboard({
    instances,
    onToggleMode: () => setMode((prev) => prev === 'bots' ? 'ops' : 'bots'),
    onSelectInstance: () => {},
  });

  function openCreateModal() {
    setEditingBot(null);
    setModalStep(1);
    setModalOpen(true);
  }

  function openEditModal(bot: BotConfig, step: 1 | 2 | 3 = 1) {
    setEditingBot(bot);
    setModalStep(step);
    setModalOpen(true);
  }

  async function refreshServerBots() {
    const res = await fetchServerBots();
    if (res.supported) setServerViews(res.bots);
  }

  function handleSaveBot(draft: BotDraft) {
    void (async () => {
      if (editingBot) {
        await apiUpdateBot(editingBot.id, draft);
      } else {
        const created = await apiCreateBot(draft);
        selectBot(created.bot.id);
        setMode('bots');
      }
      await refreshServerBots();
    })();
  }

  function handleDeleteBot(id: string) {
    void apiDeleteBot(id).then(refreshServerBots);
  }

  function handleToggleStatus(id: string) {
    const target = serverViews.find((v) => v.bot.id === id);
    if (!target) return;
    const req = target.bot.enabled ? apiStopBot(id) : apiStartBot(id);
    void req.then(refreshServerBots);
  }

  function handleUnbindChannel(botId: string, channelType: BotChannelType) {
    void apiUnbindChannel(botId, channelType).then(refreshServerBots);
  }

  async function handleAddProject(
    botId: string,
    project: { name: string; workingDir: string; activate: boolean },
  ) {
    const updated = await apiAddBotProject(botId, project);
    setServerViews((prev) => prev.map((v) => (v.bot.id === botId ? updated : v)));
    if (project.activate) {
      await refetchBotMessages(botId);
    }
  }

  async function handleDeleteProject(botId: string, projectId: string) {
    const updated = await apiDeleteBotProject(botId, projectId);
    setServerViews((prev) => prev.map((v) => (v.bot.id === botId ? updated : v)));
    await refetchBotMessages(botId);
  }

  async function handleSwitchProject(botId: string, projectId: string) {
    const updated = await apiActivateBotProject(botId, projectId);
    setServerViews((prev) => prev.map((v) => (v.bot.id === botId ? updated : v)));
    const list = await apiFetchBotMessages(botId, 200, projectId);
    setServerMessages((prev) => ({ ...prev, [botId]: mapServerMessages(list) }));
  }

  function handleSendTestMessage(botId: string, text: string) {
    if (botWsRef.current?.botId === botId && botWsRef.current.handle.send(text)) return;
    const now = new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
    setServerMessages((prev) => ({
      ...prev,
      [botId]: [...(prev[botId] ?? []), { id: `u-${Date.now()}`, role: "user", text, time: now, meta: "dashboard" }],
    }));

    const controller = new AbortController();
    streamAbortRefs.current[botId] = controller;
    setStreamStateByBot((prev) => ({
      ...prev,
      [botId]: { isStreaming: true, text: "", tools: [] },
    }));

    void apiStreamBotMessage(
      botId,
      text,
      (ev) => {
        if (ev.type === "delta") {
          setStreamStateByBot((prev) => {
            const cur = prev[botId] ?? { isStreaming: true, text: "", tools: [] };
            return { ...prev, [botId]: { ...cur, isStreaming: true, text: cur.text + ev.text } };
          });
        } else if (ev.type === "tool_start") {
          setStreamStateByBot((prev) => {
            const cur = prev[botId] ?? { isStreaming: true, text: "", tools: [] };
            return {
              ...prev,
              [botId]: { ...cur, tools: [...cur.tools, { toolId: ev.toolId, name: ev.name, status: "running" }] },
            };
          });
        } else if (ev.type === "tool_end") {
          setStreamStateByBot((prev) => {
            const cur = prev[botId] ?? { isStreaming: true, text: "", tools: [] };
            return {
              ...prev,
              [botId]: {
                ...cur,
                tools: cur.tools.map((t) =>
                  t.toolId === ev.toolId ? { ...t, status: ev.ok ? "done" : "error" } : t,
                ),
              },
            };
          });
        }
      },
      controller.signal,
    )
      .catch(() => {
        // Error or abort: message persisted on server side will be loaded right below
      })
      .finally(() => {
        delete streamAbortRefs.current[botId];
        setStreamStateByBot((prev) => ({
          ...prev,
          [botId]: { isStreaming: false, text: "", tools: [] },
        }));
        void apiFetchBotMessages(botId, 200)
          .then((list) => {
            setServerMessages((prev) => ({ ...prev, [botId]: mapServerMessages(list) }));
          })
          .catch(() => {});
      });
  }

  function handleInterruptBot(botId: string) {
    streamAbortRefs.current[botId]?.abort();
    if (botWsRef.current?.botId === botId && botWsRef.current.handle.interrupt()) return;
    void apiInterruptBot(botId).catch(() => {});
  }

  async function handleDashboardAuth(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const token = authToken.trim();
    if (!token) {
      setAuthError("请输入 Hub API token");
      return;
    }
    setAuthBusy(true);
    const result = await authenticateDashboard(token);
    if (!result.success) {
      setAuthBusy(false);
      setAuthError(result.error ?? "认证失败");
      return;
    }
    setDashboardBearerToken(token);
    setAuthToken("");
    setAuthBusy(false);
    setAuthError("");
    setAuthRequired(false);
  }

  if (authRequired) {
    return (
      <HubAuthCard
        token={authToken}
        error={authError}
        busy={authBusy}
        onTokenChange={setAuthToken}
        onSubmit={handleDashboardAuth}
      />
    );
  }

  // ── Loading state ──────────────────────────────────────────────────────

  if (!hubInfo) {
    return (
      <div style={{ height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 16, background: 'var(--bg-1)' }}>
        <div style={{
          width: 64, height: 64, borderRadius: 20,
          background: 'linear-gradient(135deg, #7c7fff 0%, #4338ca 100%)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          boxShadow: '0 0 0 1px rgba(255,255,255,0.08), 0 8px 32px rgba(99,102,241,0.4)',
        }}>
          <span style={{ color: 'white', fontSize: 28, fontWeight: 700 }}>F</span>
        </div>
        <div style={{ textAlign: 'center' }}>
          <div style={{ fontSize: 18, fontWeight: 600, color: 'var(--text-0)' }}>Forge Hub</div>
          <div style={{ fontSize: 13, color: 'var(--text-3)', marginTop: 4 }}>
            正在连接 {typeof window !== 'undefined' && window.location.host ? window.location.host : 'localhost:9900'}…
          </div>
        </div>
      </div>
    );
  }

  const runningBotCount = bots.filter((b) => b.status === 'running').length;

  return (
    <>
      <div className="mode-bar" data-screen-label="Forge Hub">
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--text-2)', fontFamily: 'var(--mono)' }}>
            <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--green)', boxShadow: '0 0 8px var(--green-glow, rgba(74,222,128,0.5))' }}/>
            <span style={{ color: 'var(--text-1)', fontWeight: 500 }}>Forge Hub</span>
            <span style={{ color: 'var(--text-4)' }}>·</span>
            <span>v{hubInfo.version}</span>
            <span style={{ color: 'var(--text-4)' }}>·</span>
            <span>{runningBotCount} / {bots.length} 个 Bot 运行中</span>
          </div>
        </div>
        <ModeSwitch mode={mode} onChange={setMode}/>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, color: 'var(--text-3)', fontFamily: 'var(--mono)' }}>
          <span>{hubInfo.locked ? '🔒 已锁定' : ''}</span>
          <button
            type="button"
            onClick={openCreateModal}
            style={{
              padding: '5px 11px',
              borderRadius: 7,
              fontSize: 12,
              fontWeight: 600,
              fontFamily: 'var(--font)',
              color: 'white',
              background: 'var(--indigo)',
            }}
          >
            + 创建 Bot
          </button>
        </div>
      </div>

      <div className="mode-content">
        <ErrorBoundary>
          <div className={`mode-pane ${mode === 'bots' ? 'enter' : 'exit'}`}>
            <BotsWorkbench
              bots={bots}
              selectedBotId={effectiveSelectedBotId}
              hubVersion={hubInfo.version}
              serverChannelsByBot={serverChannelsByBot}
              loadingMessagesByBot={loadingMessagesByBot}
              streamStateByBot={streamStateByBot}
              connectionStateByBot={connectionStateByBot}
              onSelectBot={selectBot}
              onOpenCreate={openCreateModal}
              onOpenEdit={openEditModal}
              onDeleteBot={handleDeleteBot}
              onToggleStatus={handleToggleStatus}
              onOpenBindChannel={(bot, channelType) => setBindTarget({ bot, channelType })}
              onUnbindChannel={handleUnbindChannel}
              onSendTestMessage={handleSendTestMessage}
              onInterruptBot={handleInterruptBot}
              onRefetchMessages={refetchBotMessages}
              onAddProject={handleAddProject}
              onDeleteProject={handleDeleteProject}
              onSwitchProject={handleSwitchProject}
            />
          </div>
          <div className={`mode-pane ${mode === 'ops' ? 'enter' : 'exit'}`}>
            <OpsMode
              ais={ais}
              channels={channels}
              routerLog={[]}
              approvalQueue={approvalQueue}
              system={systemInfo}
            />
          </div>
        </ErrorBoundary>
      </div>

      <BotModal
        open={modalOpen}
        initialBot={editingBot}
        initialStep={modalStep}
        hubChannels={channels}
        onClose={() => setModalOpen(false)}
        onSave={handleSaveBot}
      />

      <ChannelBindModal
        open={Boolean(bindTarget)}
        botId={bindTarget?.bot.id ?? ""}
        botName={bindTarget?.bot.name ?? ""}
        channelType={bindTarget?.channelType ?? "wechat"}
        pairedDevices={
          bindTarget
            ? serverChannelsByBot[bindTarget.bot.id]?.find((c) => c.type === "devtailor")?.pairedDevices
            : undefined
        }
        onClose={() => setBindTarget(null)}
        onUpdated={(view) => {
          if (view) {
            setServerViews((prev) => prev.map((v) => (v.bot.id === view.bot.id ? view : v)));
          } else {
            void refreshServerBots();
          }
        }}
      />
    </>
  );
}

const SYSTEM_DEFAULT: DashboardSystemInfo = {
  pid: null,
  memory: '—',
  memoryPct: null,
  cpu: '未提供',
  cpuPct: null,
  uptime: '—',
  version: '—',
  node: '—',
};
