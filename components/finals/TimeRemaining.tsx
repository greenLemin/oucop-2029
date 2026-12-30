"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { CircleAlert, Clock3, EyeOff } from "lucide-react";
import { StatusAnnouncer } from "@/components/ui/status-announcer";

export const EXAM_TIMER_HIDDEN_STORAGE_KEY = "p2-finals-exam-timer-hidden";
export const EXAM_TIMER_HIDDEN_CHANGE_EVENT = "p2-finals-exam-timer-hidden-change";
export const EXAM_TIMER_URGENT_SECONDS = 300;

let timerHiddenFallback: boolean | null = null;

export function parseTimerHiddenPreference(value: string | null | undefined): boolean {
  return value === "hidden";
}

export function readTimerHiddenPreference(): boolean {
  if (timerHiddenFallback !== null) return timerHiddenFallback;
  try {
    return parseTimerHiddenPreference(window.localStorage.getItem(EXAM_TIMER_HIDDEN_STORAGE_KEY));
  } catch {
    return false;
  }
}

export function writeTimerHiddenPreference(hidden: boolean) {
  try {
    if (hidden) window.localStorage.setItem(EXAM_TIMER_HIDDEN_STORAGE_KEY, "hidden");
    else window.localStorage.removeItem(EXAM_TIMER_HIDDEN_STORAGE_KEY);
    timerHiddenFallback = null;
  } catch {
    timerHiddenFallback = hidden;
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(EXAM_TIMER_HIDDEN_CHANGE_EVENT));
  }
}

export function resetTimerHiddenFallbackForTesting() {
  timerHiddenFallback = null;
}

export function subscribeTimerHiddenPreference(onChange: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === EXAM_TIMER_HIDDEN_STORAGE_KEY) onChange();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(EXAM_TIMER_HIDDEN_CHANGE_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(EXAM_TIMER_HIDDEN_CHANGE_EVENT, onChange);
  };
}

export function getDefaultTimerHiddenPreference(): boolean {
  return false;
}

export type TimerMilestoneAnnouncements = {
  warningMessage: string;
  expiredMessage: string;
};

export function getTimerMilestoneAnnouncements(seconds: number): TimerMilestoneAnnouncements {
  const safeSeconds = Math.max(0, Math.floor(seconds));
  if (safeSeconds === 0) {
    return {
      warningMessage: "",
      expiredMessage: "Time ended.",
    };
  }
  if (safeSeconds < EXAM_TIMER_URGENT_SECONDS) {
    return {
      warningMessage: "Under 5 minutes remaining.",
      expiredMessage: "",
    };
  }
  return {
    warningMessage: "",
    expiredMessage: "",
  };
}

export function getTimerPresentation(seconds: number, timerHidden: boolean) {
  const safeSeconds = Math.max(0, Math.floor(seconds));
  const formattedTime = `${Math.floor(safeSeconds / 60)}:${String(safeSeconds % 60).padStart(2, "0")}`;
  const isUrgent = safeSeconds < EXAM_TIMER_URGENT_SECONDS;

  if (timerHidden) {
    const visibleLabel = isUrgent
      ? safeSeconds === 0
        ? "Timer hidden · 0:00"
        : "Timer hidden · <5 min"
      : "Timer hidden";
    const compactLabel = isUrgent ? (safeSeconds === 0 ? "0:00" : "<5m") : "";
    const ariaLabel = isUrgent
      ? `${visibleLabel} — ${safeSeconds === 0 ? "time ended" : "under 5 minutes remaining"}. Show timer (hiding does not pause the server clock)`
      : "Timer hidden. Show timer (hiding does not pause the server clock)";
    return { formattedTime, isUrgent, visibleLabel, compactLabel, ariaLabel };
  }

  return {
    formattedTime,
    isUrgent,
    visibleLabel: formattedTime,
    compactLabel: null,
    ariaLabel: `${formattedTime} remaining${isUrgent ? ", under 5 minutes left" : ""}. Hide timer (hiding does not pause the server clock)`,
  };
}

export function TimeRemaining({
  deadline,
  serverTime,
  hideable = false,
}: {
  deadline: number;
  serverTime: number;
  hideable?: boolean;
}) {
  const [time, setTime] = useState(serverTime);
  const timerHidden = useSyncExternalStore(
    subscribeTimerHiddenPreference,
    readTimerHiddenPreference,
    getDefaultTimerHiddenPreference,
  );

  useEffect(() => {
    const start = performance.now();
    const timer = window.setInterval(() => {
      const current = serverTime + performance.now() - start;
      setTime(current);
      if (current >= deadline) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [deadline, serverTime]);

  const seconds = Math.max(0, Math.ceil((deadline - time) / 1000));
  const milestones = getTimerMilestoneAnnouncements(seconds);

  if (!hideable) {
    return (
      <>
        <span>
          {seconds === 0
            ? "Time ended"
            : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")} remaining`}
        </span>
        <StatusAnnouncer srOnly politeness="polite" message={milestones.warningMessage} />
        <StatusAnnouncer srOnly politeness="assertive" message={milestones.expiredMessage} />
      </>
    );
  }

  const presentation = getTimerPresentation(seconds, timerHidden);
  const TimerIcon = timerHidden ? (presentation.isUrgent ? CircleAlert : EyeOff) : Clock3;

  return (
    <>
      {seconds === 0 ? (
        <span className="timer urgent">Time ended</span>
      ) : (
        <button
          type="button"
          className={
            "timer timer-toggle" +
            (presentation.isUrgent ? " urgent" : "") +
            (timerHidden ? " is-hidden" : "")
          }
          aria-pressed={timerHidden}
          aria-label={presentation.ariaLabel}
          onClick={() => writeTimerHiddenPreference(!timerHidden)}
        >
          <TimerIcon size={14} aria-hidden="true" />
          <span className="timer-label-full">{presentation.visibleLabel}</span>
          {timerHidden && presentation.compactLabel && (
            <span className="timer-label-compact" aria-hidden="true">{presentation.compactLabel}</span>
          )}
        </button>
      )}
      <StatusAnnouncer srOnly politeness="polite" message={milestones.warningMessage} />
      <StatusAnnouncer srOnly politeness="assertive" message={milestones.expiredMessage} />
    </>
  );
}
