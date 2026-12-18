"use client";

import type { ReviewFilter } from "./ReviewNavigation";

const REVIEW_FILTERS = [
  ["all", "All"],
  ["missed", "Missed"],
  ["flagged", "Flagged"],
] as const;

export function ReviewQueueFilterChips({
  items,
  filter,
  ariaLabel = "Filter review questions",
  onSelect,
}: {
  items: ReadonlyArray<{ missed: boolean; flagged: boolean }>;
  filter: ReviewFilter;
  ariaLabel?: string;
  onSelect: (nextFilter: ReviewFilter) => void;
}) {
  return (
    <div className="filter-chips" role="group" aria-label={ariaLabel}>
      {REVIEW_FILTERS.map(([value, label]) => {
        const count =
          value === "all"
            ? items.length
            : items.filter((item) => (value === "missed" ? item.missed : item.flagged)).length;
        return (
          <button
            type="button"
            className="filter-chip"
            key={value}
            aria-pressed={filter === value}
            onClick={() => onSelect(value)}
          >
            {label} · {count}
          </button>
        );
      })}
    </div>
  );
}

export function ReviewQueueLoadMore({
  totalCount,
  visibleCount,
  pageSize = 10,
  onShowMore,
}: {
  totalCount: number;
  visibleCount: number;
  pageSize?: number;
  onShowMore: (nextVisibleCount: number) => void;
}) {
  if (totalCount <= visibleCount) return null;
  const increment = Math.min(pageSize, totalCount - visibleCount);

  return (
    <button
      className="button secondary small"
      style={{ marginTop: ".75rem" }}
      type="button"
      onClick={() => {
        const nextIndex = visibleCount;
        onShowMore(Math.min(totalCount, visibleCount + pageSize));
        requestAnimationFrame(() =>
          document.querySelector<HTMLElement>(`[data-review-index="${nextIndex}"]`)?.focus(),
        );
      }}
    >
      Show {increment} more questions
    </button>
  );
}
