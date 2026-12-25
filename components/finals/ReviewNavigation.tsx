"use client";

import { useEffect, useState } from "react";
import styles from "./ReviewNavigation.module.css";

export type ReviewSection = "queue" | "desk" | "history" | "objectives";
export type ReviewFilter = "all" | "missed" | "flagged";
export function useReviewNavigation() {
  const [section, setSection] = useState<ReviewSection>("queue");
  const [filter, setFilter] = useState<ReviewFilter>("all");
  useEffect(() => {
    const restore = () => {
      const params = new URLSearchParams(location.search);
      const s = params.get("section"),
        f = params.get("filter");
      setSection(
        s === "desk" || s === "history" || s === "objectives" ? s : "queue",
      );
      setFilter(f === "missed" || f === "flagged" ? f : "all");
    };
    restore();
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);
  function navigate(s: ReviewSection, f: ReviewFilter = filter) {
    const url = new URL(location.href);
    url.searchParams.set("view", "review");
    url.searchParams.set("section", s);
    url.searchParams.set("filter", f);
    history.pushState({}, "", url);
    setSection(s);
    setFilter(f);
  }
  return { section, filter, navigate };
}
export function ReviewNavigation({
  section,
  navigate,
  queue,
  desk,
  historyCount,
  objectives,
}: {
  section: ReviewSection;
  navigate: (section: ReviewSection) => void;
  queue: number;
  desk: number;
  historyCount: number | string;
  objectives: number;
}) {
  return (
    <nav className={styles.nav} aria-label="Review sections">
      {(
        [
          ["queue", "Queue", queue],
          ["desk", "Study desk", desk],
          ["history", "History", historyCount],
          ["objectives", "Objectives", objectives],
        ] as const
      ).map(([value, label, count]) => (
        <button
          key={value}
          type="button"
          className={styles.item}
          aria-current={section === value ? "page" : undefined}
          onClick={() => navigate(value)}
        >
          {label}
          <span>{count}</span>
        </button>
      ))}
    </nav>
  );
}
