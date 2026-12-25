/**
 * Hub-Bot Web — Global Single-Instance Streaming Chat TTS Player (`contract/tts-voice-v1`)
 *
 * Upgrades long-reply playback from blocking full-buffer wait to true low-latency
 * streaming sentence-queue playback:
 *   - First segment is kept short (<= 70 chars) so playback begins in ~1.5-2.5s
 *   - Subsequent segments (<= 160 chars) are prefetched in the background while current
 *     segment plays, transitioning seamlessly on `ended`
 *   - Strictly one active playback globally; switching/stopping aborts all in-flight fetches
 *   - Per-segment LRU Blob URL cache (max 36 entries) with deterministic `revokeObjectURL`
 *   - Granular selector hooks (`useIsTtsMessageActive`, `useTtsMessageState`) keep sibling rows
 *     from re-rendering on 250ms `timeupdate` ticks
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
  segmentIndex: number;
  segmentCount: number;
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
  firstSegmentMaxLen?: number;
  nextSegmentMaxLen?: number;
  speakFn?: (input: TtsSpeakInput) => Promise<TtsAudioResult>;
  createAudio?: () => MinimalAudioElement;
  createObjectUrl?: (blob: Blob) => string;
  revokeObjectUrl?: (url: string) => void;
}

const DEFAULT_MAX_CACHE_ENTRIES = 36;
const DEFAULT_FIRST_SEGMENT_MAX_LEN = 70;
const DEFAULT_NEXT_SEGMENT_MAX_LEN = 160;
const MAX_STREAMING_TOTAL_CHARS = 6000;

export function formatAudioTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0:00";
  const whole = Math.floor(seconds);
  const mins = Math.floor(whole / 60);
  const secs = whole % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function cleanTextForClientSpeech(rawText: string): string {
  let text = String(rawText ?? "").replace(/\r\n/g, "\n");
  text = text.replace(/```[\s\S]*?```/g, "\n此处包含代码片段，请查看屏幕。\n");
  text = text.replace(/```[\s\S]*$/g, "\n此处包含代码片段，请查看屏幕。\n");
  text = text.replace(/`([^`\n]+)`/g, "$1");
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  text = text.replace(
    /\[([^\]]+)\]\((?:https?:\/\/|file:\/\/|conversation:\/\/|\/|#)[^)]*\)/gi,
    "$1",
  );
  text = text.replace(/(?:https?|file):\/\/[^\s<>()[\]"'）】》，。！？；、]+/gi, "链接");

  const lines = text.split("\n").map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return "";
    if (/^([-*_])\1{2,}$/.test(trimmed)) return "";
    if (/^\|?[\s:-]+\|[\s|:-]*$/.test(trimmed)) return "";
    let cleaned = line;
    cleaned = cleaned.replace(/^\s*#{1,6}\s+/, "");
    cleaned = cleaned.replace(/^\s*(?:>\s?)+/, "");
    cleaned = cleaned.replace(/^\s*[-*+•]\s+(?:\[[ xX]\]\s+)?/, "");
    cleaned = cleaned.replace(/^\s*\d+[.)]\s+/, "");
    if (cleaned.includes("|")) {
      cleaned = cleaned
        .replace(/^\s*\|/, "")
        .replace(/\|\s*$/, "")
        .replace(/\s*\|\s*/g, "，");
    }
    return cleaned;
  });

  text = lines.join("\n");
  text = text.replace(/\*\*([^*]+)\*\*/g, "$1");
  text = text.replace(/__([^_]+)__/g, "$1");
  text = text.replace(/~~([^~]+)~~/g, "$1");
  text = text
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n")
    .trim();

  if (text.length > MAX_STREAMING_TOTAL_CHARS) {
    text = text.slice(0, MAX_STREAMING_TOTAL_CHARS);
  }
  return text;
}

function splitLongUnit(text: string, maxLen: number): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxLen) return [trimmed];

  const clauses = trimmed.match(/[^，,、：:]+[，,、：:]*/g) ?? [trimmed];
  const out: string[] = [];
  let buf = "";

  for (const raw of clauses) {
    const c = raw.trim();
    if (!c) continue;
    if (c.length > maxLen) {
      if (buf.trim()) {
        out.push(buf.trim());
        buf = "";
      }
      for (let i = 0; i < c.length; i += maxLen) {
        const piece = c.slice(i, i + maxLen).trim();
        if (piece) out.push(piece);
      }
      continue;
    }
    if (buf && buf.length + c.length > maxLen) {
      out.push(buf.trim());
      buf = c;
    } else {
      buf = buf ? `${buf}${c}` : c;
    }
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

/**
 * Splits cleaned text into low-latency streaming segments:
 *   - First segment is kept compact (`firstMaxLen`, default 70) for fast first-audio start
 *   - Subsequent segments pack naturally up to `nextMaxLen` (default 160) for smooth continuity
 */
export function splitTextForStreamingSpeech(
  rawText: string,
  firstMaxLen = DEFAULT_FIRST_SEGMENT_MAX_LEN,
  nextMaxLen = DEFAULT_NEXT_SEGMENT_MAX_LEN,
): string[] {
  const cleaned = cleanTextForClientSpeech(rawText);
  if (!cleaned) return [];
  if (cleaned.length <= firstMaxLen) return [cleaned];

  const sentences: string[] = [];
  for (const para of cleaned.split(/\n+/)) {
    const p = para.trim();
    if (!p) continue;
    const parts = p.match(/[^。！？；.!?;…\n]+[。！？；.!?;…]*["'”’）)]*/g) ?? [p];
    for (const part of parts) {
      const s = part.trim();
      if (s) sentences.push(s);
    }
  }

  const segments: string[] = [];
  let current = "";
  const currentLimit = () => (segments.length === 0 ? firstMaxLen : nextMaxLen);

  const flush = () => {
    if (current.trim()) {
      segments.push(current.trim());
      current = "";
    }
  };

  for (const sentence of sentences) {
    const limit = currentLimit();
    if (sentence.length > limit) {
      flush();
      const subUnits = splitLongUnit(sentence, currentLimit());
      for (const u of subUnits) {
        segments.push(u);
      }
      continue;
    }
    if (current && current.length + sentence.length > limit) {
      flush();
      current = sentence;
    } else {
      current = current ? `${current}${sentence}` : sentence;
    }
  }
  flush();

  return segments;
}

function buildSegmentCacheKey(segmentText: string): string {
  const normalized = segmentText.trim();
  return `${normalized.length}::${normalized.slice(0, 60)}::${normalized.slice(-40)}`;
}

const IDLE_SNAPSHOT: TtsPlayerSnapshot = {
  activeMessageId: null,
  status: "idle",
  currentTime: 0,
  duration: 0,
  segmentIndex: 0,
  segmentCount: 0,
  errorMessage: null,
  errorCode: null,
};

export class TtsPlayerController {
  private snapshot: TtsPlayerSnapshot = { ...IDLE_SNAPSHOT };
  private readonly listeners = new Set<() => void>();
  private readonly cache = new Map<string, string>();
  private readonly maxCacheEntries: number;
  private readonly firstSegmentMaxLen: number;
  private readonly nextSegmentMaxLen: number;
  private readonly speakFn: (input: TtsSpeakInput) => Promise<TtsAudioResult>;
  private readonly createAudio: () => MinimalAudioElement;
  private readonly createObjectUrl: (blob: Blob) => string;
  private readonly revokeObjectUrl: (url: string) => void;

  private audio: MinimalAudioElement | null = null;
  private activeAbortControllers = new Set<AbortController>();
  private runSeq = 0;

  constructor(opts: TtsPlayerControllerOptions = {}) {
    this.maxCacheEntries = Math.max(1, opts.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES);
    this.firstSegmentMaxLen = Math.max(20, opts.firstSegmentMaxLen ?? DEFAULT_FIRST_SEGMENT_MAX_LEN);
    this.nextSegmentMaxLen = Math.max(40, opts.nextSegmentMaxLen ?? DEFAULT_NEXT_SEGMENT_MAX_LEN);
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

  private abortAllFetches(): void {
    for (const controller of this.activeAbortControllers) {
      controller.abort();
    }
    this.activeAbortControllers.clear();
  }

  stop(): void {
    this.runSeq += 1;
    this.abortAllFetches();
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

  private fetchSegmentUrl(segmentText: string, mySeq: number): Promise<string | null> {
    const cacheKey = buildSegmentCacheKey(segmentText);
    const cached = this.getCachedUrl(cacheKey);
    if (cached) {
      return Promise.resolve(cached);
    }

    const controller = new AbortController();
    this.activeAbortControllers.add(controller);

    return this.speakFn({ text: segmentText, signal: controller.signal })
      .then((result) => {
        this.activeAbortControllers.delete(controller);
        if (mySeq !== this.runSeq || controller.signal.aborted) {
          return null;
        }
        const url = this.createObjectUrl(result.blob);
        this.putCachedUrl(cacheKey, url);
        return url;
      })
      .catch((err) => {
        this.activeAbortControllers.delete(controller);
        if (mySeq !== this.runSeq || controller.signal.aborted) {
          return null;
        }
        throw err;
      });
  }

  async toggleSpeak(messageId: string, text: string): Promise<void> {
    const segments = splitTextForStreamingSpeech(
      text,
      this.firstSegmentMaxLen,
      this.nextSegmentMaxLen,
    );
    if (segments.length === 0) return;

    // Clicking the currently loading or playing message stops it immediately
    if (
      this.snapshot.activeMessageId === messageId &&
      (this.snapshot.status === "loading" || this.snapshot.status === "playing")
    ) {
      this.stop();
      return;
    }

    this.stop();
    const mySeq = ++this.runSeq;
    const prefetched = new Map<number, Promise<string | null>>();

    const ensureSegmentPromise = (idx: number): Promise<string | null> => {
      let existing = prefetched.get(idx);
      if (!existing) {
        existing = this.fetchSegmentUrl(segments[idx]!, mySeq);
        // Prevent unhandled rejections if a background prefetch fails before it becomes active
        existing.catch(() => {});
        prefetched.set(idx, existing);
      }
      return existing;
    };

    const failRun = (err: unknown) => {
      if (mySeq !== this.runSeq) return;
      this.abortAllFetches();
      this.detachAudio();
      const errorCode = err instanceof HubApiClientError ? err.code : null;
      const errorMessage =
        err instanceof Error && err.message ? err.message : "语音合成失败，请稍后重试";
      this.setSnapshot({
        activeMessageId: messageId,
        status: "error",
        currentTime: 0,
        duration: 0,
        segmentIndex: 0,
        segmentCount: segments.length,
        errorMessage,
        errorCode,
      });
    };

    const playSegmentAt = async (idx: number): Promise<void> => {
      if (mySeq !== this.runSeq) return;
      if (idx >= segments.length) {
        this.audio = null;
        this.setSnapshot({ ...IDLE_SNAPSHOT });
        return;
      }

      const segmentText = segments[idx]!;
      const cacheHit = this.getCachedUrl(buildSegmentCacheKey(segmentText));
      if (!cacheHit) {
        this.setSnapshot({
          activeMessageId: messageId,
          status: "loading",
          currentTime: 0,
          duration: 0,
          segmentIndex: idx,
          segmentCount: segments.length,
          errorMessage: null,
          errorCode: null,
        });
      }

      let audioUrl: string | null;
      try {
        audioUrl = await ensureSegmentPromise(idx);
      } catch (err) {
        failRun(err);
        return;
      }

      if (!audioUrl || mySeq !== this.runSeq) return;

      // Kick off prefetch for the next segment while the current segment plays
      if (idx + 1 < segments.length) {
        ensureSegmentPromise(idx + 1);
      }

      let audio: MinimalAudioElement;
      try {
        audio = this.createAudio();
      } catch (err) {
        failRun(err);
        return;
      }

      this.detachAudio();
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
        const dur =
          Number.isFinite(audio.duration) && audio.duration > 0
            ? audio.duration
            : this.snapshot.duration;
        this.setSnapshot({ ...this.snapshot, currentTime: cur, duration: dur });
      };

      const onEnded = () => {
        cleanupListeners();
        if (mySeq !== this.runSeq || this.audio !== audio) return;
        this.audio = null;
        if (idx + 1 < segments.length) {
          void playSegmentAt(idx + 1);
        } else {
          this.setSnapshot({ ...IDLE_SNAPSHOT });
        }
      };

      const onError = () => {
        cleanupListeners();
        if (mySeq !== this.runSeq || this.audio !== audio) return;
        failRun(new Error("音频播放失败，请重试"));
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
        segmentIndex: idx,
        segmentCount: segments.length,
        errorMessage: null,
        errorCode: null,
      });

      try {
        await audio.play();
      } catch (err) {
        cleanupListeners();
        failRun(
          err instanceof Error && err.message ? err : new Error("浏览器阻止了音频播放"),
        );
      }
    };

    await playSegmentAt(0);
  }
}

export const globalTtsPlayer = new TtsPlayerController();

export interface MessageTtsState {
  isActive: boolean;
  status: TtsPlaybackStatus;
  currentTime: number;
  duration: number;
  segmentIndex: number;
  segmentCount: number;
  errorMessage: string | null;
  errorCode: string | null;
}

const INACTIVE_MESSAGE_TTS_STATE: MessageTtsState = Object.freeze({
  isActive: false,
  status: "idle",
  currentTime: 0,
  duration: 0,
  segmentIndex: 0,
  segmentCount: 0,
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
    segmentIndex: activeSnap.segmentIndex,
    segmentCount: activeSnap.segmentCount,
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
