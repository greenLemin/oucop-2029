"use client";

import { lazy, Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { GUEST_MERGE_COMPLETE_EVENT, shouldRefreshForGuestMerge } from "@/lib/finals/guest-merge";
import { countStudyDeskBadge } from "@/lib/finals/study-items";
import {
  hasPendingLocalConfidenceForFilter,
  mergeReviewItemsWithLocalConfidence,
} from "@/lib/finals/review-local";
import type { AttemptSummary, AttemptTrend, DocumentSummary, Objective, ReviewItem } from "@/lib/finals/types";
import { attemptLink, getData, messageFrom, postData } from "./client";
import { Notice } from "./Shared";
import { ReviewNavigation, useReviewNavigation, type ReviewFilter } from "./ReviewNavigation";
import { ReviewHistory } from "./ReviewHistory";
import { ObjectivesMatrix } from "./ObjectivesMatrix";
import { ReviewQueuePanel, type ReviewQueueRow } from "./ReviewQueuePanel";
import { syncStudyCourse, useStudy } from "./useStudy";
import { useStartAttempt } from "./useStartAttempt";

const LazyStudyDeskPanel = lazy(() =>
  import("./StudyDesk").then((mod) => ({ default: mod.StudyDeskPanel })),
);

const currentTime = () => Date.now();
function subscribeOnline(onStoreChange: () => void) {
  window.addEventListener("online", onStoreChange);
  window.addEventListener("offline", onStoreChange);
  return () => {
    window.removeEventListener("online", onStoreChange);
    window.removeEventListener("offline", onStoreChange);
  };
}
const getOnlineSnapshot = () => (typeof navigator === "undefined" ? true : navigator.onLine);
const getOnlineServerSnapshot = () => true;

type ReviewData = {
  items: ReviewItem[];
  submittedAttemptIds?: string[];
  hasSubmissions: boolean;
  dueCount: number;
  importingHistory: boolean;
  coverage: (Objective & { answered: number; correct: number; drillAvailable: boolean })[];
};
type AttemptsData = { attempts: AttemptSummary[]; more: boolean; trend?: AttemptTrend };

export function Review({ customOnly, hasPreset, hasDrills, course, objectives, documents }: {
  customOnly?: boolean; hasPreset: boolean; hasDrills?: boolean; course: string; objectives: Objective[]; documents?: DocumentSummary[];
}) {
  const canDrill = hasDrills ?? hasPreset;
  const [review, setReview] = useState<ReviewData>();
  const [history, setHistory] = useState<AttemptsData>();
  const { section, filter, deskIntent, navigate } = useReviewNavigation();
  const [reviewError, setReviewError] = useState("");
  const [historyError, setHistoryError] = useState("");
  const [reviewRetry, setReviewRetry] = useState(0);
  const [reviewLoading, setReviewLoading] = useState(true);
  const [flaggingId, setFlaggingId] = useState<string>();
  const [flagError, setFlagError] = useState("");
  const flagLock = useRef(false);
  const [historyRetry, setHistoryRetry] = useState(0);
  const [paging, setPaging] = useState(false);
  const [pagingError, setPagingError] = useState<{ course: string; message: string } | null>(null);
  const pagingControllerRef = useRef<AbortController | null>(null);
  const [reviewClock, setReviewClock] = useState(0);
  const [syncingReview, setSyncingReview] = useState(false);
  const [syncError, setSyncError] = useState<{ filter: ReviewFilter; message: string } | null>(null);
  const isOnline = useSyncExternalStore(subscribeOnline, getOnlineSnapshot, getOnlineServerSnapshot);
  const study = useStudy(course);
  const start = useStartAttempt(course);

  useEffect(() => {
    const refresh = () => setReviewClock(Date.now());
    const initial = window.setTimeout(refresh, 0);
    const timer = window.setInterval(refresh, 60000);
    return () => { window.clearTimeout(initial); window.clearInterval(timer); };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void getData<AttemptsData>(course, { view: "attempts" }, controller.signal).then((data) => {
      if (!controller.signal.aborted) {
        setHistory(data);
        setHistoryError("");
        setPagingError(null);
      }
    }).catch((cause) => {
      if (!controller.signal.aborted) {
        setPagingError(null);
        setHistoryError(messageFrom(cause));
      }
    });
    return () => {
      controller.abort();
      pagingControllerRef.current?.abort();
      pagingControllerRef.current = null;
    };
  }, [course, historyRetry]);

  useEffect(() => {
    const controller = new AbortController();
    void getData<ReviewData>(course, { view: "review" }, controller.signal).then((data) => {
      if (!controller.signal.aborted) setReview(data);
    }).catch((cause) => {
      if (!controller.signal.aborted) setReviewError(messageFrom(cause));
    }).finally(() => {
      if (!controller.signal.aborted) setReviewLoading(false);
    });
    return () => controller.abort();
  }, [course, reviewRetry]);

  useEffect(() => {
    const onGuestMerge = (event: Event) => {
      if (!shouldRefreshForGuestMerge(event, course, ["attempts"])) return;
      setHistoryError("");
      setPagingError(null);
      setReviewError("");
      setReviewLoading(true);
      setHistoryRetry((count) => count + 1);
      setReviewRetry((count) => count + 1);
    };
    window.addEventListener(GUEST_MERGE_COMPLETE_EVENT, onGuestMerge);
    return () => window.removeEventListener(GUEST_MERGE_COMPLETE_EVENT, onGuestMerge);
  }, [course]);

  const importPollCount = useRef(0);
  useEffect(() => {
    if (!review?.importingHistory || reviewLoading || reviewError) {
      if (!review?.importingHistory) importPollCount.current = 0;
      return;
    }
    if (importPollCount.current >= 30) return;
    const timer = window.setTimeout(() => {
      importPollCount.current += 1;
      setReviewRetry((count) => count + 1);
    }, 600);
    return () => window.clearTimeout(timer);
  }, [review, reviewError, reviewLoading]);

  const lastSyncRevision = useRef(study.syncRevision);
  useEffect(() => {
    if (study.syncRevision > lastSyncRevision.current) {
      lastSyncRevision.current = study.syncRevision;
      setReviewRetry((count) => count + 1);
    }
  }, [study.syncRevision]);

  function refreshReview() {
    importPollCount.current = 0;
    setReviewError("");
    setReviewLoading(true);
    setReviewRetry((count) => count + 1);
  }

  async function toggleFlag(item: ReviewQueueRow) {
    if (flagLock.current || reviewLoading) return;
    flagLock.current = true;
    setFlagError("");
    setFlaggingId(item.id);
    try {
      const flagged = !item.flagged;
      const result = await postData<{ flagged: boolean; dueAt?: number | null }>(course, {
        action: "review-flag", attemptId: item.attemptId, qid: item.id, flagged,
      });
      const now = currentTime();
      setReview((current) => {
        if (!current) return current;
        const existing = current.items.find((row) => row.id === item.id);
        const wasDue = existing?.dueAt !== undefined && existing.dueAt <= now;
        const nextFlagged = result.flagged;
        const nextDueAt = result.dueAt ?? undefined;
        const isDue = nextDueAt !== undefined && nextDueAt <= now;
        return {
          ...current,
          items: current.items.flatMap((row) => {
            if (row.id !== item.id) return [row];
            if (nextFlagged || row.missed || row.unsure || isDue) return [{ ...row, flagged: nextFlagged, dueAt: nextDueAt }];
            return [];
          }),
          dueCount: Math.max(0, current.dueCount + (isDue ? 1 : 0) - (wasDue ? 1 : 0)),
        };
      });
    } catch (cause) {
      setFlagError(messageFrom(cause));
    } finally {
      flagLock.current = false;
      setFlaggingId(undefined);
    }
  }

  async function moreHistory() {
    if (paging) return;
    const controller = new AbortController();
    pagingControllerRef.current?.abort();
    pagingControllerRef.current = controller;
    setPaging(true);
    setPagingError(null);
    try {
      const next = await getData<AttemptsData>(
        course,
        { view: "attempts", offset: String(history?.attempts.length ?? 0) },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setHistory((current) => {
        const existing = current?.attempts ?? [];
        const seen = new Set(existing.map((entry) => entry.id));
        return {
          ...next,
          trend: next.trend ?? current?.trend,
          attempts: [...existing, ...next.attempts.filter((entry) => !seen.has(entry.id))],
        };
      });
    } catch (cause) {
      if (!controller.signal.aborted) setPagingError({ course, message: messageFrom(cause) });
    } finally {
      if (pagingControllerRef.current === controller) pagingControllerRef.current = null;
      if (!pagingControllerRef.current) setPaging(false);
    }
  }
  const activePagingError = pagingError?.course === course ? pagingError.message : "";

  const submittedAttemptIds = useMemo(() => {
    const ids = new Set<string>(review?.submittedAttemptIds ?? []);
    for (const item of review?.items ?? []) {
      if (item.attemptId) ids.add(item.attemptId);
    }
    for (const entry of history?.attempts ?? []) {
      if (entry.submittedAt) ids.add(entry.id);
    }
    return ids;
  }, [history?.attempts, review?.items, review?.submittedAttemptIds]);

  const reviewItems = useMemo(
    () =>
      mergeReviewItemsWithLocalConfidence(
        review?.items ?? [],
        study.itemsById,
        study.ready,
        reviewClock,
        submittedAttemptIds,
      ),
    [review?.items, reviewClock, study.itemsById, study.ready, submittedAttemptIds],
  );
  const studySyncFailed = study.retryableError;
  const activeSyncError =
    syncError && syncError.filter === filter && study.status !== "Synced"
      ? syncError.message
      : "";
  const unsureSyncBlocked = !isOnline || studySyncFailed || Boolean(activeSyncError);

  async function handleStartQueuedReview(batchSize: number) {
    if (start.busy || syncingReview) return;
    setSyncError(null);
    const needsSync = hasPendingLocalConfidenceForFilter(
      review?.items ?? [],
      study.itemsById,
      study.ready,
      reviewClock,
      filter,
      submittedAttemptIds,
    );
    if (needsSync) {
      if (!isOnline) {
        setSyncError({
          filter,
          message: "You’re offline. Reconnect and sync your Unsure ratings before starting this review drill.",
        });
        return;
      }
      setSyncingReview(true);
      try {
        const result = await syncStudyCourse(course);
        if (!result.account || result.status !== "Synced") {
          setSyncError({
            filter,
            message:
              result.transientErrors[0] ??
              result.errors[0] ??
              "Could not sync your Unsure ratings yet. Retry sync before starting this review drill.",
          });
          return;
        }
      } catch (cause) {
        setSyncError({
          filter,
          message: messageFrom(cause),
        });
        return;
      } finally {
        setSyncingReview(false);
      }
    }
    await start.start({ mode: "study", focus: "review", reviewFilter: filter, batchSize });
  }

  async function handleRetrySync() {
    if (start.busy || syncingReview) return;
    setSyncError(null);
    setSyncingReview(true);
    try {
      const result = await syncStudyCourse(course);
      if (result.account && result.status === "Synced") {
        study.retry();
        refreshReview();
      } else {
        setSyncError({
          filter,
          message:
            result.transientErrors[0] ??
            result.errors[0] ??
            "Could not sync your Unsure ratings yet. Check your connection and try again.",
        });
      }
    } catch (cause) {
      setSyncError({
        filter,
        message: messageFrom(cause),
      });
    } finally {
      setSyncingReview(false);
    }
  }
  const coverage = useMemo(() => {
    const objectiveIds = new Set(objectives.map((objective) => objective.id));
    return (review?.coverage ?? []).filter((item) => objectiveIds.has(item.id));
  }, [objectives, review?.coverage]);
  const studyDeskCount = countStudyDeskBadge(study.items, reviewClock);

  return <div className="workspace">
    {start.error && <Notice error>{start.error}</Notice>}
    <ReviewNavigation section={section} navigate={navigate} queue={reviewItems.length} desk={studyDeskCount} historyCount={history ? history.attempts.length + (history.more ? "+" : "") : "…"} objectives={coverage.length} />
    {section === "queue" && (
      <ReviewQueuePanel
        course={course}
        customOnly={customOnly}
        hasDrills={canDrill}
        headingId="review-title"
        description="Missed, flagged, unsure, and due questions from submitted practice."
        items={reviewItems}
        dueCount={review?.dueCount ?? 0}
        hasSubmissions={Boolean(review?.hasSubmissions)}
        objectives={objectives}
        filter={filter}
        onFilterChange={(next) => {
          setSyncError(null);
          navigate("queue", next);
        }}
        reviewClock={reviewClock}
        busy={start.busy || syncingReview}
        flagDisabled={reviewLoading || Boolean(flaggingId)}
        onStartQueuedReview={(batchSize) => void handleStartQueuedReview(batchSize)}
        onStartSpacedReview={(batchSize) => void start.start({ mode: "study", focus: "due", batchSize })}
        onToggleFlag={(item) => void toggleFlag(item)}
        unsureSyncBlocked={unsureSyncBlocked}
        syncError={activeSyncError}
        onRetrySync={() => void handleRetrySync()}
        reviewAnswerHref={(item) =>
          attemptLink(course, item.attemptId, { review: true }) + "&section=queue&filter=" + filter + "&question=" + encodeURIComponent(item.id)
        }
        study={study}
        loading={!review && !reviewError}
        error={reviewError}
        onRetry={refreshReview}
        banner={
          <>
            {flagError && <Notice error>{flagError}</Notice>}
            {review?.importingHistory && (
              <div className="panel-split" style={{ marginTop: ".65rem" }}>
                <p className="muted">Earlier practice is still being added to this queue.</p>
                <button
                  className="button secondary small"
                  type="button"
                  onClick={refreshReview}
                  disabled={reviewLoading || Boolean(flaggingId)}
                >
                  {reviewLoading ? "Importing…" : "Refresh queue"}
                </button>
              </div>
            )}
          </>
        }
      />
    )}
    {section === "desk" && !review && (reviewError ? <section className="panel"><Notice error>{reviewError}</Notice><button type="button" className="button secondary small" onClick={refreshReview}>Retry study desk</button></section> : <Notice>Loading study desk…</Notice>)}
    {section === "desk" && review && (
      <Suspense fallback={<Notice>Loading study desk…</Notice>}>
        <LazyStudyDeskPanel
          course={course}
          coverage={coverage}
          misses={reviewItems}
          study={study}
          documents={documents}
          clock={reviewClock}
          hasDrills={canDrill}
          customOnly={customOnly}
          initialSection={deskIntent}
          dueQuestionCount={review.dueCount}
          spacedReviewBusy={start.busy}
          onStartSpacedReview={(batchSize) => void start.start({ mode: "study", focus: "due", batchSize })}
        />
      </Suspense>
    )}
    <div>
      {section === "objectives" && !review && (reviewError ? <section className="panel"><Notice error>{reviewError}</Notice><button type="button" className="button secondary small" onClick={refreshReview}>Retry objectives</button></section> : <Notice>Loading objectives…</Notice>)}
      {section === "objectives" && review && (
        <ObjectivesMatrix
          course={course}
          items={coverage}
          canPracticeDrill={canDrill}
          busy={start.busy}
          customOnly={customOnly}
          showStudyPlan
          onOpenStudyDesk={() => navigate("desk", filter, { desk: "plan" })}
          headingId="objectives-title"
          onPractice={(id) => void start.start({ mode: "study", focus: id })}
        />
      )}

      {section === "history" && (historyError ? <section className="panel"><Notice error>{historyError}</Notice><button className="button secondary small" type="button" onClick={() => { setHistoryError(""); setPagingError(null); setHistoryRetry((n) => n + 1); }}>Retry history</button></section> : !history ? <Notice>Loading attempt history…</Notice> : <ReviewHistory attempts={history.attempts} trend={history.trend} more={history.more} paging={paging} pagingError={activePagingError} loadMore={() => void moreHistory()} action={(entry) => <a className="button secondary small" href={attemptLink(course, entry.id, { review: Boolean(entry.submittedAt) }) + (entry.submittedAt ? "&section=history&result=all&filter=" + filter : "")}>{entry.submittedAt ? "Results" : "Resume"}</a>} />)}
    </div>
  </div>;
}
