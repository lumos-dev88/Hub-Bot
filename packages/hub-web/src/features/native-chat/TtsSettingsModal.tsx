/**
 * Hub-Bot Web — Apple Light-First TTS Settings Modal (`contract/tts-voice-v1`)
 *
 * Manages `/api/settings/tts` (redacted key persistence, voice presets, speech rate)
 * and live preview playback via `POST /api/tts/test`.
 */

import { useEffect, useRef, useState } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { Check, Loader2, Play, Square, Volume2, X } from "lucide-react";
import {
  apiFetchTtsSettings,
  apiSaveTtsSettings,
  apiTestTts,
  type TtsProviderType,
  type TtsVoicePreset,
} from "./ttsApi";
import { globalTtsPlayer } from "./useTtsPlayer";

const FALLBACK_VOICE_PRESETS: TtsVoicePreset[] = [
  {
    id: "longanlingxin",
    name: "龙安灵心",
    description: "知心温暖女声 · 适合日常回复与技术讲解",
    gender: "female",
    recommended: true,
  },
  {
    id: "longanlufeng",
    name: "龙安鲁风",
    description: "明亮开朗男声 · 清晰干练",
    gender: "male",
  },
  {
    id: "longanhuan_v3.6",
    name: "龙安欢",
    description: "欢脱元气女声 · 轻快活泼",
    gender: "female",
  },
  {
    id: "longanlingxi",
    name: "龙安灵希",
    description: "甜美轻柔女声",
    gender: "female",
  },
];

export interface TtsSettingsModalProps {
  open: boolean;
  onClose: () => void;
}

export function TtsSettingsModal({ open, onClose }: TtsSettingsModalProps) {
  if (!open) return null;
  return <TtsSettingsModalInner onClose={onClose} />;
}

function TtsSettingsModalInner({ onClose }: { onClose: () => void }) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [enabled, setEnabled] = useState(true);
  const [providerType, setProviderType] = useState<TtsProviderType>("dashscope");
  const [baseUrl, setBaseUrl] = useState(
    "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
  );
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [hasApiKey, setHasApiKey] = useState(false);
  const [apiKeyPreview, setApiKeyPreview] = useState("");
  const [model, setModel] = useState("qwen-audio-3.0-tts-plus");
  const [voice, setVoice] = useState("longanlingxin");
  const [speechRate, setSpeechRate] = useState(1);
  const [presets, setPresets] = useState<TtsVoicePreset[]>(FALLBACK_VOICE_PRESETS);

  const [testState, setTestState] = useState<"idle" | "loading" | "playing">("idle");
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const previewUrlRef = useRef<string | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);

  function cleanupPreviewResources() {
    if (previewAbortRef.current) {
      previewAbortRef.current.abort();
      previewAbortRef.current = null;
    }
    if (previewAudioRef.current) {
      try {
        previewAudioRef.current.pause();
        previewAudioRef.current.currentTime = 0;
      } catch {
        // ignore
      }
      previewAudioRef.current = null;
    }
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
  }

  function stopPreview() {
    cleanupPreviewResources();
    setTestState("idle");
  }

  // Load current redacted TTS settings on mount; clean up external audio handles on unmount
  useEffect(() => {
    let cancelled = false;
    apiFetchTtsSettings()
      .then((res) => {
        if (cancelled) return;
        setEnabled(res.tts.enabled);
        setProviderType(res.tts.providerType);
        setBaseUrl(res.tts.baseUrl);
        setHasApiKey(res.tts.hasApiKey);
        setApiKeyPreview(res.tts.apiKeyPreview);
        setModel(res.tts.model);
        setVoice(res.tts.voice);
        setSpeechRate(res.tts.speechRate);
        if (res.presets.length > 0) {
          setPresets(res.presets);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error && err.message ? err.message : "加载语音配置失败");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
      cleanupPreviewResources();
    };
  }, []);

  async function saveCurrentConfig(): Promise<boolean> {
    setSaving(true);
    setError(null);
    setSavedNotice(null);
    try {
      const res = await apiSaveTtsSettings({
        enabled,
        providerType,
        baseUrl: baseUrl.trim(),
        ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
        model: model.trim(),
        voice: voice.trim(),
        speechRate,
      });
      setEnabled(res.tts.enabled);
      setProviderType(res.tts.providerType);
      setBaseUrl(res.tts.baseUrl);
      setHasApiKey(res.tts.hasApiKey);
      setApiKeyPreview(res.tts.apiKeyPreview);
      setModel(res.tts.model);
      setVoice(res.tts.voice);
      setSpeechRate(res.tts.speechRate);
      setApiKeyInput("");
      // Clear client audio cache so subsequent message reads use the updated voice/rate
      globalTtsPlayer.clearCache();
      setSavedNotice("语音配置已保存");
      return true;
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "保存语音配置失败");
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    await saveCurrentConfig();
  }

  async function handleTestPreview() {
    if (testState === "loading" || testState === "playing") {
      stopPreview();
      return;
    }
    setError(null);
    setSavedNotice(null);
    globalTtsPlayer.stop();

    // Persist pending changes first if user typed a new key or modified fields
    if (apiKeyInput.trim()) {
      const ok = await saveCurrentConfig();
      if (!ok) return;
    }

    const controller = new AbortController();
    previewAbortRef.current = controller;
    setTestState("loading");

    try {
      const res = await apiTestTts({
        voice: voice.trim() || undefined,
        speechRate,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      previewAbortRef.current = null;

      const url = URL.createObjectURL(res.blob);
      previewUrlRef.current = url;
      const audio = new Audio(url);
      previewAudioRef.current = audio;
      audio.addEventListener("ended", () => stopPreview());
      audio.addEventListener("error", () => {
        stopPreview();
        setError("试听音频播放失败");
      });
      setTestState("playing");
      await audio.play();
    } catch (err) {
      if (controller.signal.aborted) return;
      stopPreview();
      setError(err instanceof Error && err.message ? err.message : "试听合成失败");
    }
  }

  const isPresetSelected = presets.some((p) => p.id === voice.trim());

  return (
    <DialogPrimitive.Root
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !saving) onClose();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/25 backdrop-blur-sm data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content
          onEscapeKeyDown={(e) => {
            if (saving) e.preventDefault();
          }}
          onInteractOutside={(e) => {
            if (saving) e.preventDefault();
          }}
          className="fixed left-1/2 top-1/2 z-50 w-[min(520px,94vw)] -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-[22px] border border-[#E8E8ED] bg-[#FFFFFF] tracking-normal shadow-[var(--sh-modal)] outline-none"
        >
          {/* Header (48px on 8px grid) */}
          <div className="flex h-12 items-center justify-between border-b border-[#E8E8ED] px-6">
            <div className="flex items-center gap-2">
              <Volume2 className="size-4 text-[#0071E3]" />
              <DialogPrimitive.Title className="text-[15px] font-semibold text-[#1D1D1F]">
                语音朗读与模型设置
              </DialogPrimitive.Title>
              <DialogPrimitive.Description className="sr-only">
                配置内置语音合成服务、音色、语速与在线试听。
              </DialogPrimitive.Description>
            </div>
            <DialogPrimitive.Close
              disabled={saving}
              aria-label="关闭语音设置"
              className="p-1 text-[#86868B] transition-colors hover:text-[#1D1D1F] disabled:opacity-40"
            >
              <X className="size-4 stroke-[1.75]" />
            </DialogPrimitive.Close>
          </div>

        {/* Body */}
        <form onSubmit={(e) => void handleSave(e)} className="max-h-[78vh] overflow-y-auto px-6 py-4">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-10 text-[13px] text-[#6E6E73]">
              <Loader2 className="size-4 animate-spin text-[#0071E3]" />
              <span>正在加载语音配置…</span>
            </div>
          ) : (
            <div className="space-y-4">
              {/* Enable toggle */}
              <div className="flex items-center justify-between rounded-[12px] bg-[#F5F5F7] px-4 py-3">
                <div>
                  <div className="text-[13px] font-medium text-[#1D1D1F]">启用内置语音合成</div>
                  <div className="text-[11.5px] text-[#6E6E73]">
                    用于 Chat 消息朗读与微信、钉钉、飞书语音发送
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={enabled}
                  onClick={() => setEnabled((v) => !v)}
                  className={`relative inline-flex h-6 w-10 shrink-0 items-center rounded-full transition-colors ${
                    enabled ? "bg-[#0071E3]" : "bg-[#D2D2D7]"
                  }`}
                >
                  <span
                    className={`inline-block size-5 rounded-full bg-white shadow-sm transition-transform ${
                      enabled ? "translate-x-[18px]" : "translate-x-[2px]"
                    }`}
                  />
                </button>
              </div>

              {/* Provider protocol */}
              <div>
                <label className="mb-1.5 block text-[12px] font-medium text-[#424245]">
                  接口协议
                </label>
                <div className="grid grid-cols-2 gap-2">
                  {(
                    [
                      {
                        id: "dashscope" as const,
                        label: "阿里云百炼 DashScope",
                        hint: "自动适配 SpeechSynthesizer",
                      },
                      {
                        id: "openai" as const,
                        label: "OpenAI 兼容",
                        hint: "标准 /audio/speech",
                      },
                    ] as const
                  ).map((opt) => {
                    const active = providerType === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setProviderType(opt.id)}
                        className={`rounded-[12px] border px-3 py-2 text-left transition-colors ${
                          active
                            ? "border-[#0071E3] bg-[#EEF5FE]"
                            : "border-[#E8E8ED] bg-[#FFFFFF] hover:bg-[#F5F5F7]"
                        }`}
                      >
                        <div
                          className={`text-[12.5px] font-medium ${
                            active ? "text-[#0066CC]" : "text-[#1D1D1F]"
                          }`}
                        >
                          {opt.label}
                        </div>
                        <div className="mt-0.5 text-[11px] text-[#6E6E73]">{opt.hint}</div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Base URL & Model */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[12px] font-medium text-[#424245]">
                    接口地址 (Base URL)
                  </label>
                  <input
                    type="url"
                    required
                    value={baseUrl}
                    onChange={(e) => setBaseUrl(e.target.value)}
                    placeholder="https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1"
                    className="h-9 w-full rounded-[10px] bg-[#F5F5F7] px-3 text-[12.5px] text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:ring-2 focus:ring-[#0071E3]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[12px] font-medium text-[#424245]">
                    语音模型 ID
                  </label>
                  <input
                    type="text"
                    required
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                    placeholder="qwen-audio-3.0-tts-plus"
                    className="h-9 w-full rounded-[10px] bg-[#F5F5F7] px-3 font-mono text-[12.5px] text-[#1D1D1F] placeholder:text-[#86868B] outline-none focus:ring-2 focus:ring-[#0071E3]"
                  />
                </div>
              </div>

              {/* API Key (redacted display, optional overwrite) */}
              <div>
                <div className="mb-1 flex items-center justify-between gap-2">
                  <label className="text-[12px] font-medium text-[#424245]">API Key</label>
                  {hasApiKey && (
                    <span className="font-mono text-[11px] text-[#6E6E73]">
                      已配置 {apiKeyPreview || "***"}（留空保持不变）
                    </span>
                  )}
                </div>
                <input
                  type="password"
                  autoComplete="off"
                  value={apiKeyInput}
                  onChange={(e) => setApiKeyInput(e.target.value)}
                  placeholder={
                    hasApiKey
                      ? "如需更换请输入新的 API Key，留空保留现有密钥"
                      : "输入语音服务 API Key（仅本机 0600 存储）"
                  }
                  className="h-9 w-full rounded-[10px] bg-[#F5F5F7] px-3 font-mono text-[12.5px] text-[#1D1D1F] placeholder:font-sans placeholder:text-[#86868B] outline-none focus:ring-2 focus:ring-[#0071E3]"
                />
              </div>

              {/* Voice Presets + Custom Voice */}
              <div>
                <label className="mb-1.5 block text-[12px] font-medium text-[#424245]">
                  朗读音色
                </label>
                <div className="grid grid-cols-2 gap-2">
                  {presets.map((preset) => {
                    const selected = voice.trim() === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => setVoice(preset.id)}
                        className={`rounded-[12px] border px-3 py-2 text-left transition-colors ${
                          selected
                            ? "border-[#0071E3] bg-[#EEF5FE]"
                            : "border-[#E8E8ED] bg-[#FFFFFF] hover:bg-[#F5F5F7]"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <span
                            className={`text-[12.5px] font-medium ${
                              selected ? "text-[#0066CC]" : "text-[#1D1D1F]"
                            }`}
                          >
                            {preset.name}
                          </span>
                          {preset.recommended && (
                            <span className="rounded-full bg-white/80 px-1.5 py-0.5 text-[10px] font-medium text-[#0066CC]">
                              推荐
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 line-clamp-1 text-[11px] text-[#6E6E73]">
                          {preset.description}
                        </div>
                      </button>
                    );
                  })}
                </div>
                <div className="mt-2 flex items-center gap-2">
                  <span className="shrink-0 text-[11.5px] text-[#6E6E73]">自定义音色 ID：</span>
                  <input
                    type="text"
                    value={voice}
                    onChange={(e) => setVoice(e.target.value)}
                    placeholder="如 longanlingxin 或其他兼容音色 ID"
                    className={`h-8 flex-1 rounded-[9px] bg-[#F5F5F7] px-2.5 font-mono text-[12px] text-[#1D1D1F] outline-none focus:ring-2 focus:ring-[#0071E3] ${
                      !isPresetSelected ? "ring-1 ring-[#0071E3]/40" : ""
                    }`}
                  />
                </div>
              </div>

              {/* Speech Rate Slider */}
              <div>
                <div className="mb-1 flex items-center justify-between text-[12px]">
                  <label className="font-medium text-[#424245]">朗读语速</label>
                  <span className="tabular-nums font-mono text-[#1D1D1F]">
                    {speechRate.toFixed(1)}x
                  </span>
                </div>
                <input
                  type="range"
                  min={0.7}
                  max={1.5}
                  step={0.1}
                  value={speechRate}
                  onChange={(e) => setSpeechRate(Number(e.target.value))}
                  className="h-1.5 w-full cursor-pointer accent-[#0071E3]"
                />
                <div className="mt-0.5 flex justify-between text-[10.5px] tabular-nums text-[#86868B]">
                  <span>0.7x 舒缓</span>
                  <span>1.0x 标准</span>
                  <span>1.5x 紧凑</span>
                </div>
              </div>

              {error && (
                <div className="rounded-[10px] bg-[#FFF0F1] px-3 py-2 text-[12px] leading-snug text-[#D70015]">
                  {error}
                </div>
              )}
              {savedNotice && (
                <div className="flex items-center gap-1.5 rounded-[10px] bg-[#EEF5FE] px-3 py-2 text-[12px] text-[#0066CC]">
                  <Check className="size-3.5 shrink-0" />
                  <span>{savedNotice}</span>
                </div>
              )}
            </div>
          )}

          {/* Footer actions */}
          <div className="mt-6 flex items-center justify-between gap-2 border-t border-[#E8E8ED] pt-4">
            <button
              type="button"
              disabled={loading || saving || (!hasApiKey && !apiKeyInput.trim())}
              onClick={() => void handleTestPreview()}
              className="inline-flex h-8 items-center gap-2 rounded-full bg-[#F5F5F7] px-4 text-[12px] font-medium text-[#1D1D1F] transition-colors hover:bg-[#E8E8ED] disabled:opacity-45"
            >
              {testState === "loading" ? (
                <>
                  <Loader2 className="size-3.5 animate-spin text-[#0071E3]" />
                  <span>合成试听中…</span>
                </>
              ) : testState === "playing" ? (
                <>
                  <Square className="size-3 fill-current text-[#0071E3]" />
                  <span>停止试听</span>
                </>
              ) : (
                <>
                  <Play className="size-3 fill-current text-[#0071E3]" />
                  <span>试听一下</span>
                </>
              )}
            </button>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={onClose}
                className="inline-flex h-8 items-center rounded-full px-3.5 text-[12px] font-medium text-[#6E6E73] transition-colors hover:bg-[#F5F5F7] hover:text-[#1D1D1F] disabled:opacity-45"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={loading || saving}
                className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[#0071E3] px-4 text-[12px] font-medium text-white transition-colors hover:bg-[#0077ED] disabled:opacity-50"
              >
                {saving && <Loader2 className="size-3.5 animate-spin" />}
                <span>{saving ? "保存中…" : "保存配置"}</span>
              </button>
            </div>
          </div>
        </form>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
