/**
 * Hub-Bot Web — TTS (Text-to-Speech) Settings & Speech Synthesis API Client
 *
 * Aligns with `contract/tts-voice-v1`:
 *   - GET  /api/settings/tts  (redacted config + presets + ready status)
 *   - PUT  /api/settings/tts  (save 0600 config; empty apiKey preserves existing key)
 *   - POST /api/tts/speak     (returns audio/mpeg binary or ApiEnvelope error)
 *   - POST /api/tts/test      (live audio/mpeg test synthesis without caching)
 */

import {
  apiUrl,
  authHeaders,
  credentialsMode,
  emitAuthState,
  HubApiClientError,
  unwrapApiResponse,
} from "@/lib/auth-api";

export type TtsProviderType = "dashscope" | "openai";

export interface TtsVoicePreset {
  id: string;
  name: string;
  description: string;
  gender: "female" | "male";
  recommended?: boolean;
}

export interface RedactedTtsConfig {
  enabled: boolean;
  providerType: TtsProviderType;
  baseUrl: string;
  hasApiKey: boolean;
  apiKeyPreview: string;
  model: string;
  voice: string;
  speechRate: number;
  sampleRate: number;
  requestTimeoutSeconds: number;
}

export interface TtsSettingsResponse {
  tts: RedactedTtsConfig;
  presets: TtsVoicePreset[];
  ready: boolean;
  fallbackHookConfigured: boolean;
}

export interface TtsSettingsPatch {
  enabled?: boolean;
  providerType?: TtsProviderType;
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  model?: string;
  voice?: string;
  speechRate?: number;
  sampleRate?: number;
  requestTimeoutSeconds?: number;
}

export interface TtsSpeakInput {
  text: string;
  voice?: string;
  speechRate?: number;
  signal?: AbortSignal;
}

export interface TtsTestInput {
  text?: string;
  voice?: string;
  speechRate?: number;
  signal?: AbortSignal;
}

export interface TtsAudioResult {
  blob: Blob;
  cached: boolean;
  voice: string;
}

export const TtsApiError = HubApiClientError;
export type TtsApiError = HubApiClientError;

async function parseBinaryError(res: Response): Promise<HubApiClientError> {
  const headerRequestId =
    res.headers.get("X-Request-Id")?.trim() || res.headers.get("x-request-id")?.trim() || "";
  let rawText = "";
  try {
    rawText = await res.text();
  } catch {
    rawText = "";
  }
  if (rawText.trim()) {
    try {
      const parsed = JSON.parse(rawText) as {
        requestId?: string;
        error?: { code?: string; message?: string; details?: unknown } | string;
      };
      const errObj =
        parsed.error && typeof parsed.error === "object" ? parsed.error : undefined;
      const code =
        typeof errObj?.code === "string" && errObj.code.trim()
          ? errObj.code.trim()
          : res.status === 401
            ? "UNAUTHORIZED"
            : `HTTP_${res.status}`;
      const message =
        typeof errObj?.message === "string" && errObj.message.trim()
          ? errObj.message
          : typeof parsed.error === "string" && parsed.error.trim()
            ? parsed.error
            : `语音合成失败 (HTTP ${res.status})`;
      if (res.status === 401 || code === "UNAUTHORIZED") {
        emitAuthState(true, message);
      }
      return new HubApiClientError({
        status: res.status,
        code,
        message,
        requestId: parsed.requestId?.trim() || headerRequestId,
        ...(errObj?.details !== undefined ? { details: errObj.details } : {}),
      });
    } catch {
      // fall through to non-JSON error
    }
  }
  const code = res.status === 401 ? "UNAUTHORIZED" : `HTTP_${res.status}`;
  const message = rawText.trim().slice(0, 160) || `语音合成失败 (HTTP ${res.status})`;
  if (res.status === 401) {
    emitAuthState(true, message);
  }
  return new HubApiClientError({
    status: res.status,
    code,
    message,
    requestId: headerRequestId,
  });
}

export async function apiFetchTtsSettings(): Promise<TtsSettingsResponse> {
  const res = await fetch(apiUrl("/settings/tts"), {
    method: "GET",
    headers: authHeaders(),
    credentials: credentialsMode(),
  });
  return unwrapApiResponse<TtsSettingsResponse>(res);
}

export async function apiSaveTtsSettings(
  patch: TtsSettingsPatch,
): Promise<TtsSettingsResponse> {
  const res = await fetch(apiUrl("/settings/tts"), {
    method: "PUT",
    headers: authHeaders({ "Content-Type": "application/json" }),
    credentials: credentialsMode(),
    body: JSON.stringify(patch),
  });
  return unwrapApiResponse<TtsSettingsResponse>(res);
}

export async function apiSpeakTts(input: TtsSpeakInput): Promise<TtsAudioResult> {
  const payload: Record<string, unknown> = { text: input.text };
  if (input.voice?.trim()) payload.voice = input.voice.trim();
  if (typeof input.speechRate === "number" && Number.isFinite(input.speechRate)) {
    payload.speechRate = input.speechRate;
  }
  const res = await fetch(apiUrl("/tts/speak"), {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    credentials: credentialsMode(),
    body: JSON.stringify(payload),
    signal: input.signal,
  });
  if (!res.ok) {
    throw await parseBinaryError(res);
  }
  const blob = await res.blob();
  return {
    blob,
    cached: res.headers.get("X-TTS-Cached") === "1",
    voice: res.headers.get("X-TTS-Voice")?.trim() || "",
  };
}

export async function apiTestTts(input: TtsTestInput = {}): Promise<TtsAudioResult> {
  const payload: Record<string, unknown> = {};
  if (input.text?.trim()) payload.text = input.text.trim();
  if (input.voice?.trim()) payload.voice = input.voice.trim();
  if (typeof input.speechRate === "number" && Number.isFinite(input.speechRate)) {
    payload.speechRate = input.speechRate;
  }
  const res = await fetch(apiUrl("/tts/test"), {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    credentials: credentialsMode(),
    body: JSON.stringify(payload),
    signal: input.signal,
  });
  if (!res.ok) {
    throw await parseBinaryError(res);
  }
  const blob = await res.blob();
  return {
    blob,
    cached: res.headers.get("X-TTS-Cached") === "1",
    voice: res.headers.get("X-TTS-Voice")?.trim() || "",
  };
}
