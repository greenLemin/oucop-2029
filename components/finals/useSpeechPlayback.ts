"use client";

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  DEFAULT_AUTO_READ,
  DEFAULT_SPEECH_RATE,
  chunkSpeechText,
  loadAutoRead,
  loadSpeechRate,
  saveAutoRead,
  saveSpeechRate,
  stripMarkdownForSpeech,
  subscribeAutoRead,
  subscribeSpeechRate,
  type SpeechRate,
} from "@/lib/finals/speech-text";

export type SpeechStatus = "idle" | "speaking" | "paused";

export interface SpeechPlaybackSnapshot {
  status: SpeechStatus;
  activeId: string | null;
}

export interface SpeechUtteranceLike {
  text: string;
  rate: number;
  onend: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export interface SpeechSynthesisLike {
  speak: (utterance: SpeechUtteranceLike) => void;
  cancel: () => void;
  pause: () => void;
  resume: () => void;
  paused?: boolean;
  speaking?: boolean;
}

export interface SpeechRuntime {
  synthesis: SpeechSynthesisLike;
  createUtterance: (text: string) => SpeechUtteranceLike;
}

export function isSpeechSynthesisSupported(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return (
      typeof window.speechSynthesis === "object" &&
      window.speechSynthesis !== null &&
      typeof window.speechSynthesis.speak === "function" &&
      typeof window.speechSynthesis.cancel === "function" &&
      typeof window.SpeechSynthesisUtterance === "function"
    );
  } catch {
    return false;
  }
}

function getBrowserSpeechRuntime(): SpeechRuntime | null {
  if (!isSpeechSynthesisSupported()) return null;
  return {
    synthesis: window.speechSynthesis as unknown as SpeechSynthesisLike,
    createUtterance: (text: string) =>
      new window.SpeechSynthesisUtterance(text) as unknown as SpeechUtteranceLike,
  };
}

export interface SpeechPlaybackController {
  getState: () => SpeechPlaybackSnapshot;
  speak: (id: string, rawText: string) => void;
  toggle: (id: string, rawText: string) => void;
  pause: () => void;
  resume: () => void;
  stop: () => void;
  setRate: (nextRate: SpeechRate) => void;
  dispose: () => void;
}

export function createSpeechPlaybackController(options: {
  getRuntime: () => SpeechRuntime | null;
  initialRate?: SpeechRate;
  onStateChange?: (state: SpeechPlaybackSnapshot) => void;
}): SpeechPlaybackController {
  let state: SpeechPlaybackSnapshot = { status: "idle", activeId: null };
  let rate: SpeechRate = options.initialRate ?? DEFAULT_SPEECH_RATE;
  let sessionId = 0;
  let chunks: string[] = [];
  let chunkIndex = 0;
  let needsRestartOnResume = false;

  const setState = (next: SpeechPlaybackSnapshot) => {
    if (state.status === next.status && state.activeId === next.activeId) return;
    state = next;
    options.onStateChange?.(state);
  };

  const cancelSynthesis = () => {
    const runtime = options.getRuntime();
    if (!runtime) return;
    try {
      runtime.synthesis.cancel();
    } catch {
      // Ignore synthesis cancellation errors in restricted browsers.
    }
  };

  const resetToIdle = () => {
    chunks = [];
    chunkIndex = 0;
    needsRestartOnResume = false;
    setState({ status: "idle", activeId: null });
  };

  const speakChunk = (currentSession: number, index: number, playbackRate: SpeechRate) => {
    const runtime = options.getRuntime();
    const text = chunks[index];
    if (!runtime || !text) {
      resetToIdle();
      return;
    }

    let utterance: SpeechUtteranceLike;
    try {
      utterance = runtime.createUtterance(text);
    } catch {
      cancelSynthesis();
      resetToIdle();
      return;
    }

    utterance.rate = playbackRate;
    utterance.onend = () => {
      if (currentSession !== sessionId) return;
      const nextIndex = index + 1;
      if (nextIndex < chunks.length) {
        chunkIndex = nextIndex;
        speakChunk(currentSession, nextIndex, rate);
      } else {
        resetToIdle();
      }
    };
    utterance.onerror = () => {
      if (currentSession !== sessionId) return;
      sessionId += 1;
      cancelSynthesis();
      resetToIdle();
    };

    try {
      runtime.synthesis.speak(utterance);
    } catch {
      sessionId += 1;
      cancelSynthesis();
      resetToIdle();
    }
  };

  const stop = () => {
    sessionId += 1;
    cancelSynthesis();
    resetToIdle();
  };

  const speak = (id: string, rawText: string) => {
    const runtime = options.getRuntime();
    if (!runtime) return;

    const prepared = stripMarkdownForSpeech(rawText);
    const nextChunks = chunkSpeechText(prepared);

    sessionId += 1;
    cancelSynthesis();

    if (nextChunks.length === 0) {
      resetToIdle();
      return;
    }

    const currentSession = sessionId;
    chunks = nextChunks;
    chunkIndex = 0;
    needsRestartOnResume = false;
    setState({ status: "speaking", activeId: id });
    speakChunk(currentSession, 0, rate);
  };

  const pause = () => {
    if (state.status !== "speaking") return;
    const runtime = options.getRuntime();
    if (!runtime) {
      stop();
      return;
    }
    try {
      runtime.synthesis.pause();
      setState({ status: "paused", activeId: state.activeId });
    } catch {
      stop();
    }
  };

  const resume = () => {
    if (state.status !== "paused" || !state.activeId) return;
    const runtime = options.getRuntime();
    if (!runtime) {
      stop();
      return;
    }

    if (needsRestartOnResume) {
      const currentId = state.activeId;
      needsRestartOnResume = false;
      sessionId += 1;
      cancelSynthesis();
      if (!chunks[chunkIndex]) {
        resetToIdle();
        return;
      }
      const currentSession = sessionId;
      setState({ status: "speaking", activeId: currentId });
      speakChunk(currentSession, chunkIndex, rate);
      return;
    }

    try {
      runtime.synthesis.resume();
      setState({ status: "speaking", activeId: state.activeId });
    } catch {
      stop();
    }
  };

  const toggle = (id: string, rawText: string) => {
    if (state.activeId === id && state.status === "speaking") {
      pause();
      return;
    }
    if (state.activeId === id && state.status === "paused") {
      resume();
      return;
    }
    speak(id, rawText);
  };

  const setRate = (nextRate: SpeechRate) => {
    const changed = rate !== nextRate;
    rate = nextRate;
    if (!changed || !state.activeId || chunks.length === 0) return;

    if (state.status === "speaking") {
      const currentId = state.activeId;
      sessionId += 1;
      cancelSynthesis();
      if (!chunks[chunkIndex]) {
        resetToIdle();
        return;
      }
      const currentSession = sessionId;
      needsRestartOnResume = false;
      setState({ status: "speaking", activeId: currentId });
      speakChunk(currentSession, chunkIndex, rate);
    } else if (state.status === "paused") {
      sessionId += 1;
      cancelSynthesis();
      needsRestartOnResume = true;
    }
  };

  const dispose = () => {
    sessionId += 1;
    cancelSynthesis();
    chunks = [];
    chunkIndex = 0;
    needsRestartOnResume = false;
    state = { status: "idle", activeId: null };
  };

  return {
    getState: () => state,
    speak,
    toggle,
    pause,
    resume,
    stop,
    setRate,
    dispose,
  };
}

const subscribeNoop = () => () => {};
const getServerSupported = () => false;
const getServerRate = (): SpeechRate => DEFAULT_SPEECH_RATE;
const getServerAutoRead = () => DEFAULT_AUTO_READ;

export function useSpeechPlayback() {
  const supported = useSyncExternalStore(
    subscribeNoop,
    isSpeechSynthesisSupported,
    getServerSupported,
  );
  const rate = useSyncExternalStore(
    subscribeSpeechRate,
    loadSpeechRate,
    getServerRate,
  );
  const autoRead = useSyncExternalStore(
    subscribeAutoRead,
    loadAutoRead,
    getServerAutoRead,
  );

  const [snapshot, setSnapshot] = useState<SpeechPlaybackSnapshot>({
    status: "idle",
    activeId: null,
  });

  const [controller] = useState<SpeechPlaybackController>(() =>
    createSpeechPlaybackController({
      getRuntime: getBrowserSpeechRuntime,
      initialRate: rate,
      onStateChange: setSnapshot,
    }),
  );

  useEffect(() => {
    controller.setRate(rate);
  }, [controller, rate]);

  useEffect(() => {
    return () => {
      controller.dispose();
    };
  }, [controller]);

  const speak = useCallback(
    (id: string, text: string) => {
      controller.speak(id, text);
    },
    [controller],
  );

  const toggle = useCallback(
    (id: string, text: string) => {
      controller.toggle(id, text);
    },
    [controller],
  );

  const pause = useCallback(() => {
    controller.pause();
  }, [controller]);

  const resume = useCallback(() => {
    controller.resume();
  }, [controller]);

  const stop = useCallback(() => {
    controller.stop();
  }, [controller]);

  const setRate = useCallback(
    (nextRate: SpeechRate) => {
      saveSpeechRate(nextRate);
      controller.setRate(nextRate);
    },
    [controller],
  );

  const setAutoRead = useCallback((enabled: boolean) => {
    saveAutoRead(enabled);
  }, []);

  return useMemo(
    () => ({
      supported,
      status: snapshot.status,
      activeId: snapshot.activeId,
      rate,
      autoRead,
      speak,
      toggle,
      pause,
      resume,
      stop,
      setRate,
      setAutoRead,
    }),
    [
      supported,
      snapshot.status,
      snapshot.activeId,
      rate,
      autoRead,
      speak,
      toggle,
      pause,
      resume,
      stop,
      setRate,
      setAutoRead,
    ],
  );
}
