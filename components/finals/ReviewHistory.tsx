"use client";
import { useMemo, useState } from "react";
import {
  FilterStatusRegion,
  useFilterStatusAnnouncement,
} from "@/components/ui/status-announcer";
import { computeAttemptTrend } from "@/lib/finals/attempt-trend";
import { scorePercent } from "@/lib/finals/decimal-compare";
import type { AttemptSummary, AttemptTrend } from "@/lib/finals/types";
import { dateLabel } from "./client";
import { Notice } from "./Shared";
import { ReviewTrendStrip, type ModeFilter } from "./ReviewTrendStrip";
import styles from "./ReviewNavigation.module.css";

type Entry = AttemptSummary & { needsRefresh?: boolean };
export function ReviewHistory({ attempts, trend, action, more, paging, pagingError, loadMore, local = false, loading = false }: {
  attempts: Entry[]; trend?: AttemptTrend; action: (entry: Entry) => React.ReactNode; more?: boolean; paging?: boolean; pagingError?: string; loadMore?: () => void; local?: boolean; loading?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("all");
  const [kind, setKind] = useState("all");
  const [modeFilter, setModeFilter] = useState<ModeFilter>("all");
  const effectiveTrend = useMemo(
    () => trend ?? computeAttemptTrend(attempts),
    [trend, attempts],
  );
  const shown = attempts.filter((entry) => entry.title.toLowerCase().includes(query.trim().toLowerCase()) &&
    (status === "all" || (status === "completed" ? Boolean(entry.submittedAt) : !entry.submittedAt)) &&
    (kind === "all" || (entry.kind ?? (entry.customExamId ? "ai" : entry.version ? "premade" : "drill")) === kind) &&
    (modeFilter === "all" || entry.mode === modeFilter));
  const filterStatus = useFilterStatusAnnouncement({
    count: shown.length,
    singular: "session",
    plural: "sessions",
    emptyMessage: attempts.length ? "No matching sessions." : "No sessions yet.",
    filterKey: `${status}|${kind}|${modeFilter}`,
    searchQuery: query,
    loading,
  });
  return <section className="panel" aria-labelledby="review-history-title">
    <div className="panel-split"><div><h2 id="review-history-title">Attempt history</h2><p>{local ? "Saved in this browser." : "Your saved practice sessions."}</p></div><span className="count">{loading ? "—" : `${attempts.length}${more ? "+" : ""}`} sessions</span></div>
    {!loading && (
      <ReviewTrendStrip
        trend={effectiveTrend}
        modeFilter={modeFilter}
        onModeFilterChange={setModeFilter}
      />
    )}
    <div className={styles.controls}>
      <label className="field">Search<input type="search" placeholder="Session title" value={query} disabled={loading} onChange={(event) => setQuery(event.target.value)} /></label>
      <label className="field">Status<select value={status} disabled={loading} onChange={(event) => setStatus(event.target.value)}><option value="all">All statuses</option><option value="completed">Completed</option><option value="active">In progress</option></select></label>
      <label className="field">Type<select value={kind} disabled={loading} onChange={(event) => setKind(event.target.value)}><option value="all">All types</option><option value="premade">Premade</option><option value="drill">Drill</option><option value="ai">AI exam</option></select></label>
    </div>
    <FilterStatusRegion message={filterStatus} />
    {loading ? <div className="notice" role="status">Loading saved review history…</div> : shown.length ? <ul className="content-list">{shown.map((entry) => {
      const type = entry.kind ?? (entry.customExamId ? "ai" : entry.version ? "premade" : "drill");
      const pct = entry.submittedAt && entry.total > 0 ? scorePercent(entry.score ?? 0, entry.total) : null;
      return <li className="content-row" key={entry.id}><div><strong>{entry.title}</strong><p>{dateLabel(entry.updatedAt)} · {type === "ai" ? "AI exam" : type === "premade" ? "Premade" : "Drill"} · {entry.mode === "exam" ? "Exam" : "Study"} · {entry.needsRefresh ? "Answer key verification pending" : entry.submittedAt ? `${entry.score ?? 0}/${entry.total} correct` : `${entry.answered}/${entry.total} answered`}</p></div><div className="button-row">{pct !== null && !entry.needsRefresh && <span className="meta-pill">{pct}%</span>}{action(entry)}</div></li>;
    })}</ul> : <div className="empty"><h3>{attempts.length ? "No matching sessions" : "No sessions yet"}</h3><p>{attempts.length ? "Try another search or filter." : "Start practice and your sessions will appear here."}</p></div>}
    {more && <div className={styles.more}>{pagingError && <Notice error>{pagingError}</Notice>}<p className="muted">Search and filters cover loaded sessions. Load older sessions to include them.</p><button className="button secondary small" type="button" disabled={paging} onClick={loadMore}>{paging ? "Loading…" : "Load older sessions"}</button></div>}
  </section>;
}
