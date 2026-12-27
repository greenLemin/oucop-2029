export const LEASE_POLL_BACKOFF_MS = [2_000, 4_000, 8_000, 12_000, 15_000] as const;
export const MAX_LEASE_POLL_VISIBLE_MS = 180_000;
export const DEFAULT_LEASE_POLL_JITTER_RATIO = 0.15;

export type LeasePollWaitResult = "poll" | "capped" | "aborted" | "hidden";

export type LeasePollDelayOptions = {
  maxVisibleMs?: number;
  random?: () => number;
  jitterRatio?: number;
};

export function nextLeasePollDelayMs(
  attempt: number,
  visibleElapsedMs: number,
  options: LeasePollDelayOptions = {},
): number | null {
  const maxVisibleMs = options.maxVisibleMs ?? MAX_LEASE_POLL_VISIBLE_MS;
  if (attempt < 0 || visibleElapsedMs >= maxVisibleMs) {
    return null;
  }
  const base = LEASE_POLL_BACKOFF_MS[Math.min(attempt, LEASE_POLL_BACKOFF_MS.length - 1)];
  const jitterRatio = Math.max(0, options.jitterRatio ?? DEFAULT_LEASE_POLL_JITTER_RATIO);
  const sample = options.random ? options.random() : Math.random();
  const clampedSample = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 0;
  const delay = base + Math.round(base * jitterRatio * clampedSample);
  if (visibleElapsedMs + delay > maxVisibleMs) {
    return null;
  }
  return delay;
}

export type LeasePollerOptions = {
  signal: AbortSignal;
  maxVisibleMs?: number;
  jitterRatio?: number;
  yieldOnHidden?: boolean;
  now?: () => number;
  random?: () => number;
  getVisibilityState?: () => DocumentVisibilityState;
  addVisibilityListener?: (listener: () => void) => void;
  removeVisibilityListener?: (listener: () => void) => void;
  setTimer?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
};

export type LeasePoller = {
  waitForNextPoll: () => Promise<LeasePollWaitResult>;
  reset: () => void;
  dispose: () => void;
};

export function createLeasePoller(options: LeasePollerOptions): LeasePoller {
  const {
    signal,
    maxVisibleMs = MAX_LEASE_POLL_VISIBLE_MS,
    jitterRatio = DEFAULT_LEASE_POLL_JITTER_RATIO,
    yieldOnHidden = false,
    now = () => Date.now(),
    random = () => Math.random(),
    getVisibilityState = () => (typeof document === "undefined" ? "visible" : document.visibilityState),
    addVisibilityListener = (listener) => {
      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", listener);
      }
    },
    removeVisibilityListener = (listener) => {
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", listener);
      }
    },
    setTimer = (callback, ms) => setTimeout(callback, ms),
    clearTimer = (handle) => clearTimeout(handle),
  } = options;

  let attempt = 0;
  let visibleElapsedMs = 0;
  let visibleSince: number | null = null;
  let disposed = false;
  let activeCleanup: (() => void) | null = null;
  let activeAbort: (() => void) | null = null;

  const onLifetimeVisibilityChange = () => {
    if (disposed || activeCleanup || signal.aborted) return;
    if (getVisibilityState() === "hidden") {
      if (visibleSince !== null) {
        visibleElapsedMs += Math.max(0, now() - visibleSince);
        visibleSince = null;
      }
    } else if (visibleSince === null) {
      visibleSince = now();
    }
  };
  addVisibilityListener(onLifetimeVisibilityChange);

  function flushVisibleElapsed() {
    if (visibleSince !== null) {
      visibleElapsedMs += Math.max(0, now() - visibleSince);
      visibleSince = now();
    }
  }

  function currentVisibleElapsedMs() {
    return visibleElapsedMs + (visibleSince === null ? 0 : Math.max(0, now() - visibleSince));
  }

  function reset() {
    attempt = 0;
    visibleElapsedMs = 0;
    visibleSince = null;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    const abortActive = activeAbort;
    activeAbort = null;
    abortActive?.();
    activeCleanup?.();
    activeCleanup = null;
    removeVisibilityListener(onLifetimeVisibilityChange);
  }

  function waitForNextPoll(): Promise<LeasePollWaitResult> {
    if (disposed || signal.aborted) {
      return Promise.resolve("aborted");
    }

    const isHidden = () => getVisibilityState() === "hidden";

    if (yieldOnHidden && isHidden()) {
      if (visibleSince !== null) {
        visibleElapsedMs += Math.max(0, now() - visibleSince);
        visibleSince = null;
      }
      return Promise.resolve("hidden");
    }

    if (isHidden()) {
      if (visibleSince !== null) {
        visibleElapsedMs += Math.max(0, now() - visibleSince);
        visibleSince = null;
      }
    } else if (visibleSince === null) {
      visibleSince = now();
    } else {
      flushVisibleElapsed();
    }

    const delay = nextLeasePollDelayMs(attempt, currentVisibleElapsedMs(), {
      maxVisibleMs,
      random,
      jitterRatio,
    });
    if (delay === null) {
      return Promise.resolve("capped");
    }
    attempt += 1;

    return new Promise<LeasePollWaitResult>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let pausedWhileHidden = isHidden();

      const clearPendingTimer = () => {
        if (timer !== null) {
          clearTimer(timer);
          timer = null;
        }
      };

      const cleanup = () => {
        clearPendingTimer();
        removeVisibilityListener(onVisibilityChange);
        signal.removeEventListener("abort", onAbort);
        if (activeCleanup === cleanup) {
          activeCleanup = null;
        }
        if (activeAbort === abortWait) {
          activeAbort = null;
        }
      };

      const finish = (result: LeasePollWaitResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const onAbort = () => {
        finish("aborted");
      };
      const abortWait = () => {
        finish("aborted");
      };

      const onVisibilityChange = () => {
        if (settled || disposed || signal.aborted) return;
        if (isHidden()) {
          if (visibleSince !== null) {
            visibleElapsedMs += Math.max(0, now() - visibleSince);
            visibleSince = null;
          }
          clearPendingTimer();
          pausedWhileHidden = true;
          if (yieldOnHidden) {
            finish("hidden");
          }
        } else {
          if (visibleSince === null) {
            visibleSince = now();
          }
          if (pausedWhileHidden) {
            pausedWhileHidden = false;
            finish("poll");
          }
        }
      };

      activeCleanup = cleanup;
      activeAbort = abortWait;
      signal.addEventListener("abort", onAbort, { once: true });
      addVisibilityListener(onVisibilityChange);

      if (!pausedWhileHidden) {
        timer = setTimer(() => {
          timer = null;
          if (settled || disposed || signal.aborted) return;
          if (isHidden()) {
            pausedWhileHidden = true;
            if (visibleSince !== null) {
              visibleElapsedMs += Math.max(0, now() - visibleSince);
              visibleSince = null;
            }
            if (yieldOnHidden) {
              finish("hidden");
            }
            return;
          }
          flushVisibleElapsed();
          finish("poll");
        }, Math.min(delay, 2_147_000_000));
      }
    });
  }

  return { waitForNextPoll, reset, dispose };
}
