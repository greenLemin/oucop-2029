import { isTransientRequestError, type RetryableRequestError } from "./client";

export const POLL_BACKOFF_MS = [3000, 5000, 8000, 12000, 15000] as const;
export const MAX_POLL_ATTEMPTS = 8;
export const MAX_POLL_DURATION_MS = 60_000;
export const POLL_TIMEOUT_NOTICE =
  "Automatic refresh paused while AI review is still running. Click Refresh reports to check for updates.";

const PENDING_STATUSES = new Set(["pending", "reviewing"]);
const NON_RETRYABLE_STATUSES = new Set([401, 403, 404]);

export function isPendingReportStatus(status: string | undefined): boolean {
  return typeof status === "string" && PENDING_STATUSES.has(status);
}

export function nextPollDelayMs(attempt: number, elapsedMs: number): number | null {
  if (attempt < 0 || attempt >= MAX_POLL_ATTEMPTS || elapsedMs >= MAX_POLL_DURATION_MS) {
    return null;
  }
  const delay = POLL_BACKOFF_MS[Math.min(attempt, POLL_BACKOFF_MS.length - 1)];
  if (elapsedMs + delay > MAX_POLL_DURATION_MS) {
    return null;
  }
  return delay;
}

export function isAbortError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "name" in error &&
      (error as { name?: string }).name === "AbortError",
  );
}

export function shouldStopPollingOnError(error: unknown): boolean {
  if (isAbortError(error)) return true;
  const status =
    error && typeof error === "object" && "status" in error
      ? (error as RetryableRequestError).status
      : undefined;
  if (typeof status === "number" && NON_RETRYABLE_STATUSES.has(status)) {
    return true;
  }
  return !isTransientRequestError(error);
}

export type QuestionReportPollOutcome = "continue" | "stop" | "exit";

export type QuestionReportPollControllerRef = {
  current: AbortController | null;
};

export type StartQuestionReportPollingOptions = {
  poll: (signal: AbortSignal) => Promise<QuestionReportPollOutcome>;
  onTimeout?: () => void;
  onFatalError?: (error: unknown) => void;
  controllerRef?: QuestionReportPollControllerRef;
  now?: () => number;
  getVisibilityState?: () => DocumentVisibilityState;
  addVisibilityListener?: (listener: () => void) => void;
  removeVisibilityListener?: (listener: () => void) => void;
  setTimer?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
};

export function startQuestionReportPolling(
  options: StartQuestionReportPollingOptions,
): () => void {
  const {
    poll,
    onTimeout,
    onFatalError,
    controllerRef,
    now = () => Date.now(),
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

  let cancelled = false;
  let stopped = false;
  let attempts = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let visibleElapsedMs = 0;
  let visibleSince: number | null = getVisibilityState() === "hidden" ? null : now();
  let effectController: AbortController | null = null;

  function currentElapsedMs() {
    return visibleElapsedMs + (visibleSince === null ? 0 : Math.max(0, now() - visibleSince));
  }

  function clearPendingTimer() {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  }

  function hasInFlightController() {
    return Boolean(effectController || controllerRef?.current);
  }

  function scheduleNext() {
    if (cancelled || stopped || timer !== null || getVisibilityState() === "hidden") {
      return;
    }
    const delay = nextPollDelayMs(attempts, currentElapsedMs());
    if (delay === null) {
      stopped = true;
      onTimeout?.();
      return;
    }
    timer = setTimer(() => {
      timer = null;
      void runPoll();
    }, delay);
  }

  async function runPoll() {
    if (cancelled || stopped || getVisibilityState() === "hidden") return;
    if (hasInFlightController()) return;

    const controller = new AbortController();
    effectController = controller;
    if (controllerRef) {
      controllerRef.current = controller;
    }
    attempts += 1;

    try {
      const outcome = await poll(controller.signal);
      if (cancelled) return;
      if (outcome === "stop") {
        stopped = true;
        return;
      }
      if (outcome === "exit") {
        return;
      }
    } catch (cause) {
      if (cancelled || isAbortError(cause)) return;
      if (shouldStopPollingOnError(cause)) {
        stopped = true;
        onFatalError?.(cause);
        return;
      }
    } finally {
      if (controllerRef && controllerRef.current === controller) {
        controllerRef.current = null;
      }
      if (effectController === controller) {
        effectController = null;
      }
    }

    scheduleNext();
  }

  function onVisibilityChange() {
    if (cancelled || stopped) return;
    if (getVisibilityState() === "hidden") {
      if (visibleSince !== null) {
        visibleElapsedMs += Math.max(0, now() - visibleSince);
        visibleSince = null;
      }
      clearPendingTimer();
    } else {
      if (visibleSince === null) {
        visibleSince = now();
      }
      if (!hasInFlightController()) {
        scheduleNext();
      }
    }
  }

  addVisibilityListener(onVisibilityChange);
  scheduleNext();

  return () => {
    cancelled = true;
    clearPendingTimer();
    removeVisibilityListener(onVisibilityChange);
    if (effectController) {
      effectController.abort();
      if (controllerRef && controllerRef.current === effectController) {
        controllerRef.current = null;
      }
      effectController = null;
    }
  };
}
