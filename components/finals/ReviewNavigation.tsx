"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import styles from "./ReviewNavigation.module.css";

export type ReviewSection = "queue" | "desk" | "history" | "objectives";
export type ReviewFilter = "all" | "missed" | "flagged" | "due" | "unsure";
export type StudyDeskIntent = "plan";
export function useReviewNavigation() {
  const [section, setSection] = useState<ReviewSection>("queue");
  const [filter, setFilter] = useState<ReviewFilter>("all");
  const [deskIntent, setDeskIntent] = useState<StudyDeskIntent | undefined>(undefined);
  useEffect(() => {
    const restore = () => {
      const params = new URLSearchParams(location.search);
      const rawSection = params.get("section"), f = params.get("filter"), d = params.get("desk");
      const s = rawSection === "plan" ? "desk" : rawSection;
      setSection(s === "desk" || s === "history" || s === "objectives" ? s : "queue");
      setFilter(f === "missed" || f === "flagged" || f === "due" || f === "unsure" ? f : "all");
      setDeskIntent(rawSection === "plan" || (s === "desk" && d === "plan") ? "plan" : undefined);
    };
    restore(); window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);
  function navigate(s: ReviewSection, f: ReviewFilter = filter, options?: { desk?: StudyDeskIntent }) {
    const url = new URL(location.href);
    const nextDeskIntent = s === "desk" && options?.desk === "plan" ? "plan" : undefined;
    url.searchParams.set("view", "review"); url.searchParams.set("section", s); url.searchParams.set("filter", f);
    if (nextDeskIntent) url.searchParams.set("desk", nextDeskIntent);
    else url.searchParams.delete("desk");
    history.pushState({}, "", url); setSection(s); setFilter(f); setDeskIntent(nextDeskIntent);
  }
  return { section, filter, deskIntent, navigate };
}
export function ReviewNavigation({ section, navigate, queue, desk, historyCount, objectives, loading = false }: {
  section: ReviewSection; navigate: (section: ReviewSection) => void; queue: number | string; desk: number | string; historyCount: number | string; objectives: number | string; loading?: boolean;
}) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const navRef = useRef<HTMLElement | null>(null);

  const syncScrollFades = useCallback(() => {
    const wrap = wrapRef.current;
    const nav = navRef.current;
    if (!wrap || !nav) return;
    const overflow = nav.scrollWidth - nav.clientWidth;
    wrap.dataset.fadeLeft = overflow > 2 && nav.scrollLeft > 2 ? "true" : "false";
    wrap.dataset.fadeRight = overflow > 2 && nav.scrollLeft + nav.clientWidth < nav.scrollWidth - 2 ? "true" : "false";
  }, []);

  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const active = nav.querySelector<HTMLElement>('[aria-current="page"]');
    if (active && nav.scrollWidth > nav.clientWidth) {
      const targetLeft = active.offsetLeft;
      const targetRight = targetLeft + active.offsetWidth;
      if (targetRight > nav.scrollLeft + nav.clientWidth) {
        nav.scrollLeft = targetRight - nav.clientWidth + 4;
      } else if (targetLeft < nav.scrollLeft) {
        nav.scrollLeft = Math.max(0, targetLeft - 4);
      }
    }
    syncScrollFades();
  }, [section, syncScrollFades]);

  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    syncScrollFades();
    const onScroll = () => syncScrollFades();
    nav.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", syncScrollFades);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncScrollFades) : null;
    observer?.observe(nav);
    return () => {
      nav.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", syncScrollFades);
      observer?.disconnect();
    };
  }, [syncScrollFades]);

  return (
    <div ref={wrapRef} className={styles.navWrap}>
      <nav ref={navRef} className={styles.nav} aria-label="Review sections">
        {([
          ["queue", "Queue", loading ? "—" : queue],
          ["desk", "Study desk", loading ? "—" : desk],
          ["history", "History", loading ? "—" : historyCount],
          ["objectives", "Objectives", objectives],
        ] as const).map(([value, label, count]) => (
          <button
            key={value}
            type="button"
            className={styles.item}
            aria-current={section === value ? "page" : undefined}
            onClick={() => navigate(value)}
          >
            {label}
            <span aria-busy={loading && value !== "objectives" ? true : undefined}>{count}</span>
          </button>
        ))}
      </nav>
    </div>
  );
}
