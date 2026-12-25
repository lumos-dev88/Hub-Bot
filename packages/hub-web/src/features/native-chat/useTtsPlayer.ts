/**
 * Hub-Bot Web — Global Single-Instance Chat TTS Player (`contract/tts-voice-v1`)
 *
 * Guarantees:
 *   - Strictly one active audio playback across the entire workspace
 *   - Switching messages cancels any in-flight synthesis request and stops previous audio
 *   - Bounded client-side Blob URL LRU cache (max 12 entries) with deterministic `revokeObjectURL`
 *   - Pure controller class exported for deterministic unit testing without DOM hacks
 */

import { useCallback, useSyncExternalStore } from "react";
import { HubApiClientError } from "@/lib/auth-api";
import { apiSpeakTts, type TtsAudioResult, type TtsSpeakInput } from "./ttsApi";

export type TtsPlaybackStatus = "idle" | "loading" | "playing" | "error";

export interface TtsPlayerSnapshot {
  activeMessageId: string | null;
  status: TtsPlaybackStatus;
  currentTime: number;
  duration: number;
  errorMessage: string | null;
  errorCode: string | null;
}

export interface MinimalAudioElement {
  src: string;
  currentTime: number;
  readonly duration: number;
  play(): Promise<void>;
  pause(): void;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface TtsPlayerControllerOptions {
  maxCacheEntries?: number;
  speakFn?: (input: TtsSpeakInput) => Promise<TtsAudioResult>;
  createAudio?: () => MinimalAudioElement;
  createObjectUrl?: (blob: Blob) => string;
  revokeObjectUrl?: (url: string) => void;
}

const DEFAULT_MAX_CACHE_ENTRIES = 12;

export function formatAudioTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0:00";
  const whole = Math.floor(seconds);
  const mins = Math.floor(whole / 60);
  const secs = whole % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function buildCacheKey(messageId: string, text: string): string {
  const normalized = text.trim();
  return `${messageId}::${normalized.length}::${normalized.slice(0, 80)}::${normalized.slice(-40)}`;
}

const IDLE_SNAPSHOT: TtsPlayerSnapshot = {
  activeMessageId: null,
  status: "idle",
  currentTime: 0,
  duration: 0,
  errorMessage: null,
  errorCode: null,
};

export class TtsPlayerController {
  private snapshot: TtsPlayerSnapshot = { ...IDLE_SNAPSHOT };
  private readonly listeners = new Set<() => void>();
  private readonly cache = new Map<string, string>();
  private readonly maxCacheEntries: number;
  private readonly speakFn: (input: TtsSpeakInput) => Promise<TtsAudioResult>;
  private readonly createAudio: () => MinimalAudioElement;
  private readonly createObjectUrl: (blob: Blob) => string;
  private readonly revokeObjectUrl: (url: string) => void;

  private audio: MinimalAudioElement | null = null;
  private abortController: AbortController | null = null;
  private runSeq = 0;

  constructor(opts: TtsPlayerControllerOptions = {}) {
    this.maxCacheEntries = Math.max(1, opts.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES);
    this.speakFn = opts.speakFn ?? apiSpeakTts;
    this.createAudio =
      opts.createAudio ??
      (() => {
        if (typeof Audio === "undefined") {
          throw new Error("当前浏览器环境不支持音频播放");
        }
        return new Audio();
      });
    this.createObjectUrl = opts.createObjectUrl ?? ((blob) => URL.createObjectURL(blob));
    this.revokeObjectUrl = opts.revokeObjectUrl ?? ((url) => URL.revokeObjectURL(url));
  }

  getSnapshot = (): TtsPlayerSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private setSnapshot(next: TtsPlayerSnapshot): void {
    this.snapshot = next;
    for (const listener of this.listeners) {
      listener();
    }
  }

  private detachAudio(): void {
    if (!this.audio) return;
    try {
      this.audio.pause();
      this.audio.currentTime = 0;
    } catch {
      // best-effort stop
    }
    this.audio = null;
  }

  stop(): void {
    this.runSeq += 1;
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.detachAudio();
    if (
      this.snapshot.activeMessageId !== null ||
      this.snapshot.status !== "idle" ||
      this.snapshot.errorMessage !== null
    ) {
      this.setSnapshot({ ...IDLE_SNAPSHOT });
    }
  }

  clearCache(): void {
    this.stop();
    for (const url of this.cache.values()) {
      this.revokeObjectUrl(url);
    }
    this.cache.clear();
  }

  get cacheSize(): number {
    return this.cache.size;
  }

  private getCachedUrl(key: string): string | null {
    const existing = this.cache.get(key);
    if (!existing) return null;
    // Touch LRU order
    this.cache.delete(key);
    this.cache.set(key, existing);
    return existing;
  }

  private putCachedUrl(key: string, url: string): void {
    const prev = this.cache.get(key);
    if (prev && prev !== url) {
      this.revokeObjectUrl(prev);
      this.cache.delete(key);
    }
    this.cache.set(key, url);
    while (this.cache.size > this.maxCacheEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldestUrl = this.cache.get(oldestKey);
      this.cache.delete(oldestKey);
      if (oldestUrl) {
        this.revokeObjectUrl(oldestUrl);
      }
    }
  }

  async toggleSpeak(messageId: string, text: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) return;

    // Clicking the currently loading or playing message stops it immediately
    if (
      this.snapshot.activeMessageId === messageId &&
      (this.snapshot.status === "loading" || this.snapshot.status === "playing")
    ) {
      this.stop();
      return;
    }

    // Cancel previous synthesis & stop previous playback before starting new one
    this.stop();
    const mySeq = ++this.runSeq;
    const cacheKey = buildCacheKey(messageId, trimmed);
    const cachedUrl = this.getCachedUrl(cacheKey);

    let audioUrl = cachedUrl;
    if (!audioUrl) {
      const controller = new AbortController();
      this.abortController = controller;
      this.setSnapshot({
        activeMessageId: messageId,
        status: "loading",
        currentTime: 0,
        duration: 0,
        errorMessage: null,
        errorCode: null,
      });

      try {
        const result = await this.speakFn({ text: trimmed, signal: controller.signal });
        if (mySeq !== this.runSeq || controller.signal.aborted) {
          return;
        }
        this.abortController = null;
        audioUrl = this.createObjectUrl(result.blob);
        this.putCachedUrl(cacheKey, audioUrl);
      } catch (err) {
        if (mySeq !== this.runSeq || controller.signal.aborted) {
          return;
        }
        this.abortController = null;
        const errorCode = err instanceof HubApiClientError ? err.code : null;
        const errorMessage =
          err instanceof Error && err.message ? err.message : "语音合成失败，请稍后重试";
        this.setSnapshot({
          activeMessageId: messageId,
          status: "error",
          currentTime: 0,
          duration: 0,
          errorMessage,
          errorCode,
        });
        return;
      }
    }

    if (mySeq !== this.runSeq) return;

    let audio: MinimalAudioElement;
    try {
      audio = this.createAudio();
    } catch (err) {
      this.setSnapshot({
        activeMessageId: messageId,
        status: "error",
        currentTime: 0,
        duration: 0,
        errorMessage: err instanceof Error ? err.message : "无法初始化音频播放器",
        errorCode: null,
      });
      return;
    }

    this.audio = audio;
    audio.src = audioUrl;

    const cleanupListeners = () => {
      audio.removeEventListener("loadedmetadata", onMetadata);
      audio.removeEventListener("timeupdate", onTimeUpdate);
      audio.removeEventListener("ended", onEnded);
      audio.removeEventListener("error", onError);
    };

    const onMetadata = () => {
      if (mySeq !== this.runSeq || this.audio !== audio) return;
      const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
      this.setSnapshot({ ...this.snapshot, duration: dur });
    };

    const onTimeUpdate = () => {
      if (mySeq !== this.runSeq || this.audio !== audio) return;
      const cur = Number.isFinite(audio.currentTime) && audio.currentTime >= 0 ? audio.currentTime : 0;
      const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : this.snapshot.duration;
      this.setSnapshot({ ...this.snapshot, currentTime: cur, duration: dur });
    };

    const onEnded = () => {
      cleanupListeners();
      if (mySeq !== this.runSeq || this.audio !== audio) return;
      this.audio = null;
      this.setSnapshot({ ...IDLE_SNAPSHOT });
    };

    const onError = () => {
      cleanupListeners();
      if (mySeq !== this.runSeq || this.audio !== audio) return;
      this.audio = null;
      this.setSnapshot({
        activeMessageId: messageId,
        status: "error",
        currentTime: 0,
        duration: 0,
        errorMessage: "音频播放失败，请重试",
        errorCode: null,
      });
    };

    audio.addEventListener("loadedmetadata", onMetadata);
    audio.addEventListener("timeupdate", onTimeUpdate);
    audio.addEventListener("ended", onEnded);
    audio.addEventListener("error", onError);

    this.setSnapshot({
      activeMessageId: messageId,
      status: "playing",
      currentTime: 0,
      duration: Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0,
      errorMessage: null,
      errorCode: null,
    });

    try {
      await audio.play();
    } catch (err) {
      cleanupListeners();
      if (mySeq !== this.runSeq) return;
      this.audio = null;
      this.setSnapshot({
        activeMessageId: messageId,
        status: "error",
        currentTime: 0,
        duration: 0,
        errorMessage: err instanceof Error && err.message ? err.message : "浏览器阻止了音频播放",
        errorCode: null,
      });
    }
  }
}

export const globalTtsPlayer = new TtsPlayerController();

export interface MessageTtsState {
  isActive: boolean;
  status: TtsPlaybackStatus;
  currentTime: number;
  duration: number;
  errorMessage: string | null;
  errorCode: string | null;
}

const INACTIVE_MESSAGE_TTS_STATE: MessageTtsState = Object.freeze({
  isActive: false,
  status: "idle",
  currentTime: 0,
  duration: 0,
  errorMessage: null,
  errorCode: null,
});

export function useIsTtsMessageActive(messageId: string): boolean {
  const getSnapshot = useCallback(
    () => globalTtsPlayer.getSnapshot().activeMessageId === messageId,
    [messageId],
  );
  return useSyncExternalStore(globalTtsPlayer.subscribe, getSnapshot, getSnapshot);
}

export function useTtsMessageState(messageId: string): MessageTtsState & {
  toggleSpeak: (id: string, text: string) => void;
  stop: () => void;
} {
  // Non-active rows return a stable frozen singleton so `timeupdate` never re-renders sibling rows
  const getSnapshot = useCallback((): TtsPlayerSnapshot | null => {
    const snap = globalTtsPlayer.getSnapshot();
    return snap.activeMessageId === messageId ? snap : null;
  }, [messageId]);

  const activeSnap = useSyncExternalStore(
    globalTtsPlayer.subscribe,
    getSnapshot,
    getSnapshot,
  );

  const toggleSpeak = useCallback((id: string, text: string) => {
    void globalTtsPlayer.toggleSpeak(id, text);
  }, []);

  const stop = useCallback(() => {
    globalTtsPlayer.stop();
  }, []);

  if (!activeSnap) {
    return {
      ...INACTIVE_MESSAGE_TTS_STATE,
      toggleSpeak,
      stop,
    };
  }

  return {
    isActive: true,
    status: activeSnap.status,
    currentTime: activeSnap.currentTime,
    duration: activeSnap.duration,
    errorMessage: activeSnap.errorMessage,
    errorCode: activeSnap.errorCode,
    toggleSpeak,
    stop,
  };
}

export function useTtsPlayer() {
  const snapshot = useSyncExternalStore(
    globalTtsPlayer.subscribe,
    globalTtsPlayer.getSnapshot,
    globalTtsPlayer.getSnapshot,
  );

  const toggleSpeak = useCallback((messageId: string, text: string) => {
    void globalTtsPlayer.toggleSpeak(messageId, text);
  }, []);

  const stop = useCallback(() => {
    globalTtsPlayer.stop();
  }, []);

  return {
    ...snapshot,
    toggleSpeak,
    stop,
  };
}
