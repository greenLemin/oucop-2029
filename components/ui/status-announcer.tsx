"use client";

import { useEffect, useRef, useState } from "react";

export type StatusAnnouncerProps = {
  message?: string | null;
  politeness?: "polite" | "assertive";
  srOnly?: boolean;
  as?: "span" | "div" | "p" | "small";
  className?: string;
  id?: string;
};

export function StatusAnnouncer({
  message,
  politeness = "polite",
  srOnly = false,
  as = "span",
  className,
  id,
}: StatusAnnouncerProps) {
  const hasMessage = Boolean(message?.trim());
  const Tag = as;
  const role = politeness === "assertive" ? "alert" : "status";

  return (
    <Tag
      id={id}
      role={role}
      aria-live={politeness}
      aria-atomic="true"
      className={srOnly || !hasMessage ? "sr-only" : className}
    >
      {hasMessage ? message : null}
    </Tag>
  );
}

export type FilterStatusMessageOptions = {
  count: number;
  totalCount?: number;
  singular: string;
  plural?: string;
  emptyMessage?: string;
};

export function formatFilterStatusMessage({
  count,
  totalCount,
  singular,
  plural = `${singular}s`,
  emptyMessage,
}: FilterStatusMessageOptions): string {
  if (count <= 0) {
    return emptyMessage ?? `No matching ${plural}.`;
  }
  if (typeof totalCount === "number" && Number.isFinite(totalCount) && totalCount > 0) {
    return `Showing ${count} of ${totalCount} ${totalCount === 1 ? singular : plural}.`;
  }
  return `Showing ${count} ${count === 1 ? singular : plural}.`;
}

export type UseFilterStatusAnnouncementOptions = FilterStatusMessageOptions & {
  /**
   * Discrete filter state (chips, dropdowns, toggles). Changes announce immediately.
   */
  filterKey?: string | number | boolean;
  /**
   * Free-text search query. Changes are debounced by `debounceMs` (default 280ms).
   */
  searchQuery?: string;
  /**
   * Suppresses announcements while loading and prevents spurious announcements
   * when initial loading finishes without user filter interaction.
   */
  loading?: boolean;
  /**
   * Disables announcements when the filtered region is inactive or hidden.
   */
  enabled?: boolean;
  /**
   * Debounce interval in milliseconds for text search announcements (default 280ms).
   */
  debounceMs?: number;
  /**
   * Announces immediately when `searchQuery` is cleared from non-empty to empty (default true).
   * Set to false when clearing search triggers an asynchronous refetch.
   */
  immediateOnClear?: boolean;
};

type FilterAnnouncementSnapshot = {
  filterKey: string | number | boolean | undefined;
  searchQuery: string;
  count: number;
  loading: boolean;
  enabled: boolean;
};

export function useFilterStatusAnnouncement({
  count,
  totalCount,
  singular,
  plural,
  emptyMessage,
  filterKey,
  searchQuery,
  loading = false,
  enabled = true,
  debounceMs = 280,
  immediateOnClear = true,
}: UseFilterStatusAnnouncementOptions): string {
  const [message, setMessage] = useState("");
  const normalizedQuery = (searchQuery ?? "").trim();
  const prevRef = useRef<FilterAnnouncementSnapshot | null>(null);
  const pendingDelayRef = useRef<number | null>(null);
  const awaitingAsyncSearchRef = useRef(false);

  const nextMessage = formatFilterStatusMessage({
    count,
    totalCount,
    singular,
    plural,
    emptyMessage,
  });

  useEffect(() => {
    const prev = prevRef.current;
    prevRef.current = {
      filterKey,
      searchQuery: normalizedQuery,
      count,
      loading,
      enabled,
    };

    if (prev === null) {
      return;
    }

    const filterChanged = prev.filterKey !== filterKey;
    const searchChanged = prev.searchQuery !== normalizedQuery;
    const countChanged = prev.count !== count;

    if (!enabled) {
      pendingDelayRef.current = null;
      awaitingAsyncSearchRef.current = false;
      const clearTimer = setTimeout(() => {
        setMessage("");
      }, 0);
      return () => clearTimeout(clearTimer);
    }

    if (loading) {
      if (filterChanged) {
        pendingDelayRef.current = 0;
        awaitingAsyncSearchRef.current = false;
      } else if (searchChanged) {
        const searchCleared = prev.searchQuery !== "" && normalizedQuery === "";
        pendingDelayRef.current = searchCleared && immediateOnClear ? 0 : debounceMs;
        awaitingAsyncSearchRef.current = true;
      }
      return;
    }

    let delay: number | null = null;
    if (filterChanged) {
      delay = 0;
      awaitingAsyncSearchRef.current = false;
    } else if (searchChanged) {
      const searchCleared = prev.searchQuery !== "" && normalizedQuery === "";
      delay = searchCleared && immediateOnClear ? 0 : debounceMs;
      awaitingAsyncSearchRef.current = true;
    } else if (pendingDelayRef.current !== null) {
      delay = pendingDelayRef.current;
    } else if (countChanged && awaitingAsyncSearchRef.current) {
      delay = debounceMs;
    }

    if (delay === null) {
      return;
    }

    pendingDelayRef.current = delay;

    const timer = setTimeout(() => {
      pendingDelayRef.current = null;
      awaitingAsyncSearchRef.current = false;
      setMessage(nextMessage);
    }, delay);

    return () => clearTimeout(timer);
  }, [
    count,
    debounceMs,
    enabled,
    filterKey,
    immediateOnClear,
    loading,
    nextMessage,
    normalizedQuery,
  ]);

  return message;
}

export type FilterStatusRegionProps = Omit<StatusAnnouncerProps, "srOnly">;

export function FilterStatusRegion({
  as = "span",
  ...props
}: FilterStatusRegionProps) {
  return <StatusAnnouncer {...props} as={as} srOnly />;
}

