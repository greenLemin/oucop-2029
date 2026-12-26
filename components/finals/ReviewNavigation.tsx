"use client";

import { useEffect, useState } from "react";
import styles from "./ReviewNavigation.module.css";

export type ReviewSection = "queue" | "desk" | "history" | "objectives";
export type ReviewFilter = "all" | "missed" | "flagged" | "unsure";
export function useReviewNavigation() {
  const [section, setSection] = useState<ReviewSection>("queue");
  const [filter, setFilter] = useState<ReviewFilter>("all");
  useEffect(() => {
    const restore = () => {
      const params = new URLSearchParams(location.search);
      const s = params.get("section"), f = params.get("filter");
      setSection(s === "desk" || s === "history" || s === "objectives" ? s : "queue");
      setFilter(f === "missed" || f === "flagged" || f === "unsure" ? f : "all");
    };
    restore(); window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);
  function navigate(s: ReviewSection, f: ReviewFilter = filter) {
    const url = new URL(location.href);
    url.searchParams.set("view", "review"); url.searchParams.set("section", s); url.searchParams.set("filter", f);
    history.pushState({}, "", url); setSection(s); setFilter(f);
  }
  return { section, filter, navigate };
}
export function ReviewNavigation({ section, navigate, queue, desk, historyCount, objectives, loading = false }: {
  section: ReviewSection; navigate: (section: ReviewSection) => void; queue: number | string; desk: number | string; historyCount: number | string; objectives: number | string; loading?: boolean;
}) {
  return <nav className={styles.nav} aria-label="Review sections">{([ ["queue", "Queue", loading ? "—" : queue], ["desk", "Study desk", loading ? "—" : desk], ["history", "History", loading ? "—" : historyCount], ["objectives", "Objectives", objectives] ] as const).map(([value, label, count]) =>
    <button key={value} type="button" className={styles.item} aria-current={section === value ? "page" : undefined} onClick={() => navigate(value)}>{label}<span aria-busy={loading && value !== "objectives" ? true : undefined}>{count}</span></button>)}</nav>;
}
