"use client";
import { useState } from "react";
import type { AttemptSummary } from "@/lib/finals/types";
import { dateLabel } from "./client";
import styles from "./ReviewNavigation.module.css";

type Entry = AttemptSummary & { needsRefresh?: boolean };
export function ReviewHistory({
  attempts,
  action,
  more,
  paging,
  loadMore,
  local = false,
}: {
  attempts: Entry[];
  action: (entry: Entry) => React.ReactNode;
  more?: boolean;
  paging?: boolean;
  loadMore?: () => void;
  local?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("all");
  const [kind, setKind] = useState("all");
  const shown = attempts.filter(
    (entry) =>
      entry.title.toLowerCase().includes(query.trim().toLowerCase()) &&
      (status === "all" ||
        (status === "completed"
          ? Boolean(entry.submittedAt)
          : !entry.submittedAt)) &&
      (kind === "all" ||
        (entry.kind ??
          (entry.customExamId ? "ai" : entry.version ? "premade" : "drill")) ===
          kind),
  );
  return (
    <section className="panel" aria-labelledby="review-history-title">
      <div className="panel-split">
        <div>
          <h2 id="review-history-title">Attempt history</h2>
          <p>
            {local ? "Saved in this browser." : "Your saved practice sessions."}
          </p>
        </div>
        <span className="count">
          {attempts.length}
          {more ? "+" : ""} sessions
        </span>
      </div>
      <div className={styles.controls}>
        <label className="field">
          Search
          <input
            type="search"
            placeholder="Session title"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <label className="field">
          Status
          <select
            value={status}
            onChange={(event) => setStatus(event.target.value)}
          >
            <option value="all">All statuses</option>
            <option value="completed">Completed</option>
            <option value="active">In progress</option>
          </select>
        </label>
        <label className="field">
          Type
          <select
            value={kind}
            onChange={(event) => setKind(event.target.value)}
          >
            <option value="all">All types</option>
            <option value="premade">Premade</option>
            <option value="drill">Drill</option>
            <option value="ai">AI exam</option>
          </select>
        </label>
      </div>
      {shown.length ? (
        <ul className="content-list">
          {shown.map((entry) => {
            const type =
              entry.kind ??
              (entry.customExamId ? "ai" : entry.version ? "premade" : "drill");
            const pct =
              entry.submittedAt && entry.total
                ? Math.round(((entry.score ?? 0) / entry.total) * 100)
                : null;
            return (
              <li className="content-row" key={entry.id}>
                <div>
                  <strong>{entry.title}</strong>
                  <p>
                    {dateLabel(entry.updatedAt)} ·{" "}
                    {type === "ai"
                      ? "AI exam"
                      : type === "premade"
                        ? "Premade"
                        : "Drill"}{" "}
                    · {entry.mode === "exam" ? "Exam" : "Study"} ·{" "}
                    {entry.needsRefresh
                      ? "Answer key verification pending"
                      : entry.submittedAt
                        ? `${entry.score ?? 0}/${entry.total} correct`
                        : `${entry.answered}/${entry.total} answered`}
                  </p>
                </div>
                <div className="button-row">
                  {pct !== null && !entry.needsRefresh && (
                    <span className="meta-pill">{pct}%</span>
                  )}
                  {action(entry)}
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="empty">
          <h3>
            {attempts.length ? "No matching sessions" : "No sessions yet"}
          </h3>
          <p>
            {attempts.length
              ? "Try another search or filter."
              : "Start practice and your sessions will appear here."}
          </p>
        </div>
      )}
      {more && (
        <div className={styles.more}>
          <p className="muted">
            Search and filters cover loaded sessions. Load older sessions to
            include them.
          </p>
          <button
            className="button secondary small"
            type="button"
            disabled={paging}
            onClick={loadMore}
          >
            {paging ? "Loading…" : "Load older sessions"}
          </button>
        </div>
      )}
    </section>
  );
}
