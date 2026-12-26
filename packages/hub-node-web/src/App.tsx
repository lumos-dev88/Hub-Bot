import { useEffect, useMemo, useState } from "react";
import { AlertCircle, RefreshCw } from "lucide-react";
import { AuthUnlockView } from "@/components/AuthUnlockView";
import { BotFormModal } from "@/components/BotFormModal";
import { BotsConsoleView } from "@/components/BotsConsoleView";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { LogsView } from "@/components/LogsView";
import { SettingsView } from "@/components/SettingsView";
import { Sidebar } from "@/components/Sidebar";
import { Button } from "@/components/ui/button";
import { TooltipProvider } from "@/components/ui/tooltip";
import { NODE_AUTH_EVENT, getNodeAuthEventTarget } from "@/lib/node-api";
import type { MainViewId, NodeBotView } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useNodeStore } from "@/store/useNodeStore";

export default function App() {
  return (
    <ErrorBoundary
      onResetHome={() => {
        const store = useNodeStore.getState();
        store.closeBotChat();
        store.setActiveView("bots");
      }}
    >
      <NodeAppShell />
    </ErrorBoundary>
  );
}

function NodeAppShell() {
  const activeView = useNodeStore((s) => s.activeView);
  const selectedBotId = useNodeStore((s) => s.selectedBotId);
  const nodeInfo = useNodeStore((s) => s.nodeInfo);
  const bots = useNodeStore((s) => s.bots);
  const logs = useNodeStore((s) => s.logs);
  const messagesByBot = useNodeStore((s) => s.messagesByBot);
  const messagesLoadingByBot = useNodeStore((s) => s.messagesLoadingByBot);
  const streamByBot = useNodeStore((s) => s.streamByBot);
  const busyBotIds = useNodeStore((s) => s.busyBotIds);
  const loadError = useNodeStore((s) => s.loadError);
  const wsState = useNodeStore((s) => s.wsState);
  const botWsStateByBot = useNodeStore((s) => s.botWsStateByBot);
  const authRequired = useNodeStore((s) => s.authRequired);
  const authError = useNodeStore((s) => s.authError);
  const toast = useNodeStore((s) => s.toast);

  const setActiveView = useNodeStore((s) => s.setActiveView);
  const setAuthState = useNodeStore((s) => s.setAuthState);
  const loadInitialData = useNodeStore((s) => s.loadInitialData);
  const refreshLogs = useNodeStore((s) => s.refreshLogs);
  const clearLocalLogs = useNodeStore((s) => s.clearLocalLogs);
  const connectNodeStream = useNodeStore((s) => s.connectNodeStream);
  const openBotChat = useNodeStore((s) => s.openBotChat);
  const closeBotChat = useNodeStore((s) => s.closeBotChat);
  const createBotAction = useNodeStore((s) => s.createBotAction);
  const updateBotAction = useNodeStore((s) => s.updateBotAction);
  const deleteBotAction = useNodeStore((s) => s.deleteBotAction);
  const startBotAction = useNodeStore((s) => s.startBotAction);
  const stopBotAction = useNodeStore((s) => s.stopBotAction);
  const restartBotAction = useNodeStore((s) => s.restartBotAction);
  const sendPromptAction = useNodeStore((s) => s.sendPromptAction);
  const interruptBotAction = useNodeStore((s) => s.interruptBotAction);
  const saveNodeConfigAction = useNodeStore((s) => s.saveNodeConfigAction);
  const reconnectUplinkAction = useNodeStore((s) => s.reconnectUplinkAction);

  const [botModalOpen, setBotModalOpen] = useState(false);
  const [editingBot, setEditingBot] = useState<NodeBotView | null>(null);

  // Subscribe to local API auth state events
  useEffect(() => {
    const target = getNodeAuthEventTarget();
    if (!target) return;
    const onAuth = (ev: Event) => {
      const detail = (ev as CustomEvent<{ required?: boolean; message?: string }>)
        .detail;
      setAuthState(Boolean(detail?.required), detail?.message ?? null);
    };
    target.addEventListener(NODE_AUTH_EVENT, onAuth);
    return () => {
      target.removeEventListener(NODE_AUTH_EVENT, onAuth);
    };
  }, [setAuthState]);

  // Initial load + single multiplexed /ws node subscription
  useEffect(() => {
    void loadInitialData();
    const dispose = connectNodeStream();
    return () => {
      dispose();
    };
  }, [loadInitialData, connectNodeStream]);

  const errorLogCount = useMemo(
    () => logs.reduce((acc, item) => (item.level === "error" ? acc + 1 : acc), 0),
    [logs],
  );

  const handleSelectView = (view: MainViewId) => {
    if (view === "bots") {
      closeBotChat();
    }
    setActiveView(view);
  };

  const handleOpenCreateModal = () => {
    setEditingBot(null);
    setBotModalOpen(true);
  };

  const handleOpenEditModal = (botView: NodeBotView) => {
    setEditingBot(botView);
    setBotModalOpen(true);
  };

  if (authRequired) {
    return (
      <AuthUnlockView
        initialError={authError}
        onUnlocked={() => {
          setAuthState(false, null);
          void loadInitialData();
        }}
      />
    );
  }

  return (
    <TooltipProvider delayDuration={250}>
      <div className="flex h-full w-full overflow-hidden bg-white text-[#1D1D1F]">
        <Sidebar
          nodeInfo={nodeInfo}
          bots={bots}
          activeView={activeView}
          selectedBotId={selectedBotId}
          wsState={wsState}
          errorLogCount={errorLogCount}
          streamByBot={streamByBot}
          onSelectView={handleSelectView}
          onSelectBot={openBotChat}
          onCreateBot={handleOpenCreateModal}
        />

        <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden bg-white">
          {loadError && !nodeInfo && (
            <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[#F5C2C7] bg-[#FFF0F1] px-6 py-2.5 text-[13px] text-[#D70015]">
              <div className="flex min-w-0 items-center gap-2">
                <AlertCircle className="h-4 w-4 shrink-0" />
                <span className="truncate">{loadError}</span>
              </div>
              <Button
                variant="outline"
                size="xs"
                onClick={() => void loadInitialData()}
              >
                <RefreshCw className="h-3 w-3" />
                <span>重试连接</span>
              </Button>
            </div>
          )}

          <div className="min-h-0 flex-1 overflow-hidden">
            {activeView === "logs" ? (
              <LogsView
                logs={logs}
                bots={bots}
                onRefresh={refreshLogs}
                onClearLocal={clearLocalLogs}
              />
            ) : activeView === "settings" ? (
              <SettingsView
                nodeInfo={nodeInfo}
                onSaveConfig={saveNodeConfigAction}
                onReconnectUplink={reconnectUplinkAction}
                onRefresh={() => void loadInitialData()}
                onClearLocalAuth={() => setAuthState(true, "已清除本地访问令牌")}
              />
            ) : (
              <BotsConsoleView
                nodeInfo={nodeInfo}
                bots={bots}
                selectedBotId={selectedBotId}
                messagesByBot={messagesByBot}
                messagesLoadingByBot={messagesLoadingByBot}
                streamByBot={streamByBot}
                botWsStateByBot={botWsStateByBot}
                busyBotIds={busyBotIds}
                wsState={wsState}
                onRefresh={() => void loadInitialData()}
                onCreateBot={handleOpenCreateModal}
                onEditBot={handleOpenEditModal}
                onDeleteBot={deleteBotAction}
                onStartBot={(id) => void startBotAction(id)}
                onStopBot={(id) => void stopBotAction(id)}
                onRestartBot={(id) => void restartBotAction(id)}
                onOpenChat={openBotChat}
                onCloseChat={closeBotChat}
                onSendPrompt={sendPromptAction}
                onInterruptBot={interruptBotAction}
              />
            )}
          </div>

          {/* Floating Frosted-Glass Apple Toast Capsule */}
          {toast && (
            <div
              role="status"
              aria-live="polite"
              className={cn(
                "pointer-events-none fixed bottom-6 right-6 z-[100] rounded-full px-4 py-2 text-[13px] font-medium text-[#F5F5F7] shadow-[0_10px_30px_rgba(0,0,0,0.22)] backdrop-blur-xl transition-all",
                toast.tone === "err"
                  ? "bg-[#D70015]/92"
                  : toast.tone === "ok"
                    ? "bg-[#1D1D1F]/90"
                    : "bg-[#1D1D1F]/86",
              )}
            >
              {toast.message}
            </div>
          )}
        </main>

        <BotFormModal
          open={botModalOpen}
          onOpenChange={setBotModalOpen}
          editingBot={editingBot}
          detectedFrameworks={nodeInfo?.detectedFrameworks ?? []}
          onCreate={createBotAction}
          onUpdate={updateBotAction}
        />
      </div>
    </TooltipProvider>
  );
}
