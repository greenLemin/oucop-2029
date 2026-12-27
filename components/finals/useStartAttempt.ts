"use client";

import { useRef, useState } from "react";
import type { Attempt } from "@/lib/finals/types";
import { attemptLink, messageFrom, postData } from "./client";

export function useStartAttempt(course: string) {
  const request = useRef<{ key: string; id: string } | undefined>(undefined);
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function start(options: Record<string, unknown>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      const key = JSON.stringify(options);
      if (request.current?.key !== key) request.current = { key, id: crypto.randomUUID() };
      const attempt = await postData<Attempt>(course, { action: "start", id: request.current.id, ...options });
      location.assign(attemptLink(course, attempt.id));
    } catch (cause) {
      setError(messageFrom(cause));
      setBusy(false);
      lock.current = false;
    }
  }

  return { start, busy, error };
}
