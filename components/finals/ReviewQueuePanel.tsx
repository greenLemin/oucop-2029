"use client";

import { useState, type ReactNode } from "react";
import { Bookmark, CircleAlert, CircleHelp, Clock, MessageCircle } from "lucide-react";
import {
  FilterStatusRegion,
  useFilterStatusAnnouncement,
} from "@/components/ui/status-announcer";
import { courseLink } from "@/lib/finals/links";
import { findMistakeNote, hasMistakeNoteContent, mistakeNoteId } from "@/lib/finals/mistake-notes";
import { REVIEW_BATCH_SIZES } from "@/lib/finals/review-batch";
import { isReviewItemLaunchableForFilter } from "@/lib/finals/review-local";
import type { Objective } from "@/lib/finals/types";
import type { ReviewFilter } from "./ReviewNavigation";
import { Empty, Notice } from "./Shared";
import { MistakeNoteButton, MistakeNoteDrawer } from "./MistakeNoteControls";
import { useReviewBatchSize } from "./useReviewBatchSize";
import type { useStudy } from "./useStudy";

export type ReviewQueueRow = {
  id: string;
  attemptId: string;
  stem: string;
  missed: boolean;
  flagged: boolean;
  unsure?: boolean;
  unsurePendingSync?: boolean;
  dueAt?: number;
  objectiveIds: string[];
  sourceHref?: string;
  sourceLabel?: string;
};

export type ReviewQueuePanelProps = {
  course: string;
  customOnly?: boolean;
  hasDrills: boolean;
  headingId?: string;
  description: string;
  items: ReviewQueueRow[];
  dueCount: number;
  hasSubmissions: boolean;
  objectives: Objective[];
  filter: ReviewFilter;
  onFilterChange: (filter: ReviewFilter) => void;
  reviewClock: number;
  busy: boolean;
  flagDisabled: boolean;
  onStartQueuedReview: () => void;
  onStartSpacedReview: (batchSize: number) => void;
  onToggleFlag: (row: ReviewQueueRow) => void;
  reviewAnswerHref: (row: ReviewQueueRow) => string;
  study: ReturnType<typeof useStudy>;
  loading?: boolean;
  error?: string;
  onRetry?: () => void;
  banner?: ReactNode;
  unsureSyncBlocked?: boolean;
  syncError?: string;
  onRetrySync?: () => void;
};

export function ReviewQueuePanel({
  course,
  customOnly,
  hasDrills,
  headingId = "review-title",
  description,
  items,
  dueCount,
  hasSubmissions,
  objectives,
  filter,
  onFilterChange,
  reviewClock,
  busy,
  flagDisabled,
  onStartQueuedReview,
  onStartSpacedReview,
  onToggleFlag,
  reviewAnswerHref,
  study,
  loading = false,
  error,
  onRetry,
  banner,
  unsureSyncBlocked = false,
  syncError,
  onRetrySync,
}: ReviewQueuePanelProps) {
  const [visibleCount, setVisibleCount] = useState(10);
  const [openNotes, setOpenNotes] = useState<Record<string, boolean>>({});
  const [batchSize, setBatchSize] = useReviewBatchSize();

  const filteredItems = items.filter(
    (item) =>
      filter === "all" ||
      (filter === "missed" && item.missed) ||
      (filter === "flagged" && item.flagged) ||
      (filter === "due" && item.dueAt !== undefined && item.dueAt <= reviewClock) ||
      (filter === "unsure" && Boolean(item.unsure)),
  );
  const hasPendingUnsureInFilter =
    (filter === "all" || filter === "unsure") &&
    filteredItems.some((item) => !isReviewItemLaunchableForFilter(item, filter, reviewClock));
  const launchableFilteredItems = unsureSyncBlocked
    ? filteredItems.filter((item) => isReviewItemLaunchableForFilter(item, filter, reviewClock))
    : filteredItems;
  const showSyncPendingNotice =
    Boolean(syncError) || (unsureSyncBlocked && hasPendingUnsureInFilter);
  const visibleItems = filteredItems.slice(0, visibleCount);
  const filterStatus = useFilterStatusAnnouncement({
    count: filteredItems.length,
    singular: "question",
    plural: "questions",
    emptyMessage: "No questions match this filter.",
    filterKey: filter,
    loading,
    enabled: !error,
  });
  const tutorView = customOnly ? "ask" : "tutor";
  const coursePath = courseLink(course);

  return (
    <section className="panel" aria-labelledby={headingId}>
      <FilterStatusRegion message={filterStatus} />
      <div className="panel-split">
        <div>
          <h2 id={headingId}>Review queue</h2>
          <p>{description}</p>
        </div>
        {!loading && !error && (dueCount > 0 || items.length > 0) && (
          <div className="button-row">
            {dueCount > 0 ? (
              <>
                {launchableFilteredItems.length > 0 && (
                  <button
                    className="button secondary"
                    type="button"
                    disabled={busy}
                    onClick={onStartQueuedReview}
                  >
                    {busy ? "Starting…" : `Practice queue (${Math.min(15, launchableFilteredItems.length)})`}
                  </button>
                )}
                <div className="review-batch-picker">
                  <span className="review-batch-label">Batch size</span>
                  <div
                    className="segmented-control review-batch-control"
                    role="group"
                    aria-label="Spaced review batch size"
                  >
                    {REVIEW_BATCH_SIZES.map((size) => (
                      <button
                        key={size}
                        type="button"
                        aria-pressed={batchSize === size}
                        disabled={busy}
                        onClick={() => setBatchSize(size)}
                      >
                        {size}
                      </button>
                    ))}
                  </div>
                </div>
                <button
                  className="button primary"
                  type="button"
                  disabled={busy}
                  onClick={() => onStartSpacedReview(batchSize)}
                >
                  {busy
                    ? "Starting…"
                    : `Spaced review (${dueCount > batchSize ? `${batchSize} of ${dueCount}` : dueCount})`}
                </button>
              </>
            ) : (
              <button
                className="button primary"
                type="button"
                disabled={busy || launchableFilteredItems.length === 0}
                onClick={onStartQueuedReview}
              >
                {busy ? "Starting…" : `Start review drill (${Math.min(15, launchableFilteredItems.length)})`}
              </button>
            )}
          </div>
        )}
      </div>

      {error ? (
        <>
          <Notice error>{error}</Notice>
          {onRetry && (
            <button
              className="button secondary small"
              style={{ marginTop: ".65rem" }}
              type="button"
              onClick={onRetry}
            >
              Retry review queue
            </button>
          )}
        </>
      ) : loading ? (
        <>
          <div style={{ marginTop: ".75rem" }}>
            <Notice>Loading saved review history…</Notice>
          </div>
          <div className="filter-chips" role="group" aria-label="Filter review questions">
            {(
              [
                ["all", "All"],
                ["missed", "Missed"],
                ["flagged", "Flagged"],
                ["due", "Due"],
                ["unsure", "Unsure"],
              ] as const
            ).map(([value, label]) => (
              <button
                type="button"
                className="filter-chip"
                key={value}
                aria-pressed={filter === value}
                disabled
              >
                {label} · —
              </button>
            ))}
          </div>
        </>
      ) : (
        <>
          {banner}
          {showSyncPendingNotice && (
            <div style={{ marginTop: ".65rem" }}>
              <Notice>
                <span className="notice-layout">
                  <span>
                    {syncError ||
                      (launchableFilteredItems.length === 0
                        ? "Unsure ratings saved on this device need to sync before starting this review drill."
                        : "Some local Unsure ratings have not synced yet and will join review drills once online.")}
                  </span>
                  {onRetrySync && (
                    <span className="notice-actions">
                      <button
                        className="inline-action"
                        type="button"
                        disabled={busy}
                        onClick={onRetrySync}
                      >
                        Retry sync
                      </button>
                    </span>
                  )}
                </span>
              </Notice>
            </div>
          )}
          {items.length === 0 && dueCount === 0 ? (
            <Empty title="No missed, flagged, unsure, or due questions">
              {!hasSubmissions ? (
                <>
                  <p>Submit a practice session to add questions to your queue.</p>
                  <a href={`${coursePath}?view=practice`} className="text-link">
                    Go to practice
                  </a>
                </>
              ) : (
                <p>
                  You’re caught up.{" "}
                  <a
                    className="text-link"
                    href={hasDrills ? `${coursePath}?tool=drills` : `${coursePath}?tool=ai`}
                  >
                    {hasDrills ? "Start a quick drill" : "Build an AI quiz"}
                  </a>
                </p>
              )}
            </Empty>
          ) : (
            <>
              <div className="filter-chips" role="group" aria-label="Filter review questions">
                {(
                  [
                    ["all", "All"],
                    ["missed", "Missed"],
                    ["flagged", "Flagged"],
                    ["due", "Due"],
                    ["unsure", "Unsure"],
                  ] as const
                ).map(([value, label]) => {
                  const count =
                    value === "all"
                      ? items.length
                      : value === "missed"
                        ? items.filter((item) => item.missed).length
                        : value === "flagged"
                          ? items.filter((item) => item.flagged).length
                          : value === "due"
                            ? items.filter((item) => item.dueAt !== undefined && item.dueAt <= reviewClock)
                                .length
                            : items.filter((item) => Boolean(item.unsure)).length;
                  return (
                    <button
                      type="button"
                      className="filter-chip"
                      key={value}
                      aria-pressed={filter === value}
                      onClick={() => {
                        onFilterChange(value);
                        setVisibleCount(10);
                      }}
                    >
                      {label} · {count}
                    </button>
                  );
                })}
              </div>
              {!filteredItems.length && (
                <Empty title="No questions match this filter">
                  <button
                    type="button"
                    className="button secondary"
                    onClick={() => onFilterChange("all")}
                  >
                    Show all questions
                  </button>
                </Empty>
              )}
              {visibleItems.length > 0 && (
                <ul className="content-list">
                  {visibleItems.map((item, index) => {
                    const noteId = mistakeNoteId(item.id);
                    const noteItem = findMistakeNote(study.items, item.id).item;
                    const hasNote = hasMistakeNoteContent(noteItem);
                    const canNote = item.missed || item.flagged || Boolean(item.unsure) || hasNote;
                    const noteOpen = canNote && Boolean(openNotes[noteId]);
                    const topicLabel = item.objectiveIds
                      .map((id) => objectives.find((objective) => objective.id === id)?.topic ?? id)
                      .filter((topic, idx, list) => list.indexOf(topic) === idx)
                      .join(" · ");

                    return (
                      <li className="review-row" key={item.id} data-review-index={index} tabIndex={-1}>
                        <div className="review-row-main">
                          <div className="review-meta">
                            {item.missed && (
                              <span className="status-tag missed">
                                <CircleAlert size={12} aria-hidden="true" />
                                Missed
                              </span>
                            )}
                            {item.flagged && (
                              <span className="status-tag flagged">
                                <Bookmark size={12} aria-hidden="true" />
                                Flagged
                              </span>
                            )}
                            {item.unsure && (
                              <span className="status-tag unsure">
                                <CircleHelp size={12} aria-hidden="true" />
                                Unsure
                              </span>
                            )}
                            {item.dueAt !== undefined && item.dueAt <= reviewClock && (
                              <span className="status-tag due">
                                <Clock size={12} aria-hidden="true" />
                                Due
                              </span>
                            )}
                            {topicLabel && <span>{topicLabel}</span>}
                          </div>
                          <strong className="review-stem">{item.stem}</strong>
                        </div>
                        <div className="review-row-actions">
                          <a className="button secondary small" href={reviewAnswerHref(item)}>
                            Review answer
                            <span className="sr-only"> for {item.stem.slice(0, 100)}</span>
                          </a>
                          {canNote && (
                            <MistakeNoteButton
                              open={noteOpen}
                              hasNote={hasNote}
                              stem={item.stem}
                              onClick={() =>
                                setOpenNotes((prev) => ({ ...prev, [noteId]: !prev[noteId] }))
                              }
                            />
                          )}
                          <button
                            className="icon-button"
                            type="button"
                            aria-pressed={item.flagged}
                            title={item.flagged ? "Remove review flag" : "Flag for review"}
                            aria-label={
                              (item.flagged ? "Remove flag from " : "Flag for review: ") +
                              item.stem.slice(0, 100)
                            }
                            disabled={flagDisabled}
                            onClick={() => onToggleFlag(item)}
                          >
                            <Bookmark
                              size={16}
                              aria-hidden="true"
                              fill={item.flagged ? "currentColor" : "none"}
                            />
                          </button>
                          {item.missed && (
                            <a
                              className="icon-button"
                              title="Explain this miss"
                              aria-label={"Explain this miss: " + item.stem.slice(0, 100)}
                              href={`${coursePath}?view=${tutorView}&attempt=${encodeURIComponent(item.attemptId)}&question=${encodeURIComponent(item.id)}`}
                            >
                              <MessageCircle size={16} aria-hidden="true" />
                            </a>
                          )}
                        </div>
                        {canNote && noteOpen && (
                          <MistakeNoteDrawer
                            attemptId={item.attemptId}
                            questionId={item.id}
                            stem={item.stem}
                            study={study}
                            href={reviewAnswerHref(item)}
                            objectiveIds={item.objectiveIds}
                            sourceHref={item.sourceHref}
                            sourceLabel={item.sourceLabel}
                          />
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              {filteredItems.length > visibleCount && (
                <button
                  className="button secondary small"
                  style={{ marginTop: ".75rem" }}
                  type="button"
                  onClick={() => {
                    const next = visibleCount;
                    setVisibleCount((count) => Math.min(filteredItems.length, count + 10));
                    requestAnimationFrame(() =>
                      document
                        .querySelector<HTMLElement>('[data-review-index="' + next + '"]')
                        ?.focus(),
                    );
                  }}
                >
                  Show {Math.min(10, filteredItems.length - visibleCount)} more questions
                </button>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
