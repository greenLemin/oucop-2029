"use client";

import { useEffect, useRef, useState } from "react";
import styles from "./ReviewNavigation.module.css";
import { useTabIndicator } from "./useTabIndicator";

export type ReviewSection = "queue" | "history" | "objectives";
export type ReviewFilter = "all" | "missed" | "flagged";
export function useReviewNavigation() {
  const [section, setSection] = useState<ReviewSection>("queue");
  const [filter, setFilter] = useState<ReviewFilter>("all");
  useEffect(() => {
    const restore = () => {
      const params = new URLSearchParams(location.search);
      const s = params.get("section"), f = params.get("filter");
      setSection(s === "history" || s === "objectives" ? s : "queue");
      setFilter(f === "missed" || f === "flagged" ? f : "all");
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
export function ReviewNavigation({ section, navigate, queue, historyCount, objectives }: {
  section: ReviewSection; navigate: (section: ReviewSection) => void; queue: number; historyCount: number | string; objectives: number;
}) {
  const navRef = useRef<HTMLElement>(null);
  const indicator = useTabIndicator(navRef, `${section}:${queue}:${historyCount}:${objectives}`);

  return (
    <nav
      ref={navRef}
      className={styles.nav}
      aria-label="Review sections"
      data-indicator-ready={indicator.ready ? "true" : undefined}
      data-indicator-animate={indicator.animate ? "true" : undefined}
    >
      {([["queue", "Queue", queue], ["history", "History", historyCount], ["objectives", "Objectives", objectives]] as const).map(([value, label, count]) => (
        <button key={value} type="button" className={styles.item} aria-current={section === value ? "page" : undefined} onClick={() => navigate(value)}>
          {label}<span>{count}</span>
        </button>
      ))}
      <span className={styles.thumb} aria-hidden="true" style={indicator.style} />
    </nav>
  );
}
