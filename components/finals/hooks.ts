"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Objective } from "@/lib/finals/types";

export function useObjectiveQueryParam(
  objectives: ReadonlyArray<Pick<Objective, "id">>,
  onMatch: (objectiveId: string) => void,
) {
  const onMatchRef = useRef(onMatch);
  useEffect(() => {
    onMatchRef.current = onMatch;
  }, [onMatch]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const id = new URLSearchParams(window.location.search).get("objective");
      if (id && objectives.some((item) => item.id === id)) {
        onMatchRef.current(id);
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [objectives]);
}

export function useRetryCountdown(deadlines: ReadonlyArray<number | undefined>) {
  const [now, setNow] = useState(Date.now);

  let earliest = Number.POSITIVE_INFINITY;
  for (const retryAt of deadlines) {
    if (retryAt !== undefined && retryAt > now && retryAt < earliest) {
      earliest = retryAt;
    }
  }
  const nextDeadline = Number.isFinite(earliest) ? earliest : undefined;

  useEffect(() => {
    if (nextDeadline === undefined) return;
    const delay = Math.max(250, Math.min(nextDeadline - Date.now(), 2_147_000_000));
    const timer = window.setTimeout(() => setNow(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [nextDeadline]);

  const refresh = useCallback(() => setNow(Date.now()), []);

  return { now, refresh };
}
