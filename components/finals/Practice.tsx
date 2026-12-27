"use client";
import StudyDesk, { NextFocusRibbon } from "./StudyDesk";
import { useStudy } from "./useStudy";

import { useEffect, useMemo, useRef, useState } from "react";
import { GUEST_MERGE_COMPLETE_EVENT, shouldRefreshForGuestMerge } from "@/lib/finals/guest-merge";
import { courseLink } from "@/lib/finals/links";
import { resolvePracticeTool, type CoursePracticeCapabilities, type PracticeTool } from "@/lib/finals/practice-capabilities";
import type { Attempt, VersionActivity, AttemptSummary, DocumentSummary, Objective, PracticeFormat, ReviewItem } from "@/lib/finals/types";
import { attemptLink, getData, messageFrom, postData } from "./client";
import { Notice, PracticeChoices } from "./Shared";
import { CustomExams } from "./CustomExams";
import { ReviewNavigation, useReviewNavigation } from "./ReviewNavigation";
import { ReviewHistory } from "./ReviewHistory";
import { ObjectivesMatrix } from "./ObjectivesMatrix";
import { ExamSettings, PremadePicker } from "./PremadePicker";
import { QuickDrillsPanel } from "./QuickDrillsPanel";
import { ReviewQueuePanel, type ReviewQueueRow } from "./ReviewQueuePanel";

const currentTime = () => Date.now();

function useStart(course: string) {
  const request = useRef<{ key: string; id: string } | undefined>(undefined);
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function start(options: Record<string, unknown>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      const key = JSON.stringify(options);
      if (request.current?.key !== key) request.current = { key, id: crypto.randomUUID() };
      const attempt = await postData<Attempt>(course, { action: "start", id: request.current.id, ...options });
      location.assign(attemptLink(course, attempt.id));
    } catch (cause) {
      setError(messageFrom(cause));
      setBusy(false);
      lock.current = false;
    }
  }
  return { start, busy, error };
}

export function Practice({ customOnly, documents, course, versions, objectives, versionActivity, open, expired, activityUnavailable, capabilities, format }: {
  customOnly?: boolean; documents: DocumentSummary[]; course: string; versions: string[]; objectives: Objective[];
  versionActivity: VersionActivity[];
  open: AttemptSummary | null; expired: AttemptSummary | null; activityUnavailable: boolean; capabilities: CoursePracticeCapabilities; format: PracticeFormat;
}) {
  const { hasPremade: hasPreset, hasCatalogDrills, hasDrills, calculationTopics, initialTool } = capabilities;
  const [tool, setTool] = useState<PracticeTool>(() => resolvePracticeTool(initialTool, capabilities));
  const [version, setVersion] = useState(versions[0]);
  const [mode, setMode] = useState<"exam" | "study">("exam");
  const [minutes, setMinutes] = useState("");
  const [focus, setFocus] = useState("mixed");
  useEffect(() => { const timer = window.setTimeout(() => { const id = new URLSearchParams(window.location.search).get("objective"); if (id && objectives.some(o => o.id === id)) setFocus(id); }, 0); return () => window.clearTimeout(timer); }, [objectives]);
  const [calculationFocus, setCalculationFocus] = useState("mixed");
  const { start, busy, error } = useStart(course);

  useEffect(() => {
    const restore = () => {
      const requested = new URLSearchParams(location.search).get("tool");
      setTool(resolvePracticeTool(requested, { hasPremade: hasPreset, hasDrills }));
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [hasDrills, hasPreset]);

  function selectTool(next: PracticeTool) {
    const resolved = resolvePracticeTool(next, { hasPremade: hasPreset, hasDrills });
    const url = new URL(location.href);
    url.searchParams.set("tool", resolved);
    window.history.pushState(window.history.state, "", url);
    setTool(resolved);
  }

  return <div className="workspace">
    <PracticeChoices selected={tool} onSelect={selectTool} hasPremade={hasPreset} hasDrills={hasDrills} />
    {activityUnavailable && <Notice error>Couldn’t check for unfinished or timed practice.{" "}
      <a className="text-link" href={courseLink(course) + "?view=practice"}>Try again</a></Notice>}
    {expired && <div className="resume">
      <div><strong>Time ended</strong><p>{expired.title}</p></div>
      <a className="button secondary" href={attemptLink(course, expired.id, { review: true })}>View results</a>
    </div>}
    {open && <div className="resume">
      <div><strong>{open.title} in progress</strong><p>{open.answered} of {open.total} answered</p></div>
      <a className="button secondary" href={attemptLink(course, open.id)}>Resume {open.version || open.customExamId ? "exam" : "practice"}</a>
    </div>}
    {error && <Notice error>{error}</Notice>}
    {tool === "premade" && hasPreset &&
      <section className="panel practice-panel practice-primary" aria-labelledby="exam-launch-title">
        <h2 id="exam-launch-title">Choose an exam</h2>
        <form className="form-stack" onSubmit={(event) => {
          event.preventDefault();
          void start({ version, mode, ...(minutes ? { minutes: Number(minutes) } : {}) });
        }}>
          <PremadePicker activity={versionActivity} course={course} versions={versions} details={format.versions} minutes={format.suggestedMinutes} points={format.pointsPerQuestion}
            value={version} onSelect={setVersion} documents={documents} name="version" />

          <ExamSettings course={course} version={version} previous={versionActivity.find(item => item.version === version)}
            mode={mode} minutes={minutes} suggestedMinutes={format.suggestedMinutes}
            setMode={setMode} setMinutes={setMinutes} busy={busy} />
        </form>
      </section>}

    {tool === "drills" && hasDrills && (
      <QuickDrillsPanel
        hasCatalogDrills={hasCatalogDrills}
        objectives={objectives}
        calculationTopics={calculationTopics}
        focus={focus}
        onFocusChange={setFocus}
        calculationFocus={calculationFocus}
        onCalculationFocusChange={setCalculationFocus}
        busy={busy}
        onStartQuickDrill={() => void start({ mode: "study", focus })}
        onStartCalculationDrill={() => void start({ mode: "study", calculationFocus })}
      />
    )}

    <div className="ai-workspace" hidden={tool !== "ai"}>
      <CustomExams course={course} objectives={objectives} documents={documents} customOnly={customOnly}
        onPremade={hasPreset ? () => selectTool("premade") : undefined} />
    </div>
  </div>;
}

type ReviewData = {
  items: ReviewItem[];
  hasSubmissions: boolean;
  dueCount: number;
  importingHistory: boolean;
  coverage: (Objective & { answered: number; correct: number; drillAvailable: boolean })[];
};
type AttemptsData = { attempts: AttemptSummary[]; more: boolean };

export function Review({ customOnly, hasPreset, hasDrills, course, objectives }: {
  customOnly?: boolean; hasPreset: boolean; hasDrills?: boolean; course: string; objectives: Objective[];
}) {
  const canDrill = hasDrills ?? hasPreset;
  const [review, setReview] = useState<ReviewData>();
  const [history, setHistory] = useState<AttemptsData>();
  const { section, filter, navigate } = useReviewNavigation();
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
  const study = useStudy(course);
  const start = useStart(course);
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

  useEffect(() => {
    if (!review?.importingHistory || reviewLoading || reviewError) return;
    const timer = window.setTimeout(() => setReviewRetry((count) => count + 1), 600);
    return () => window.clearTimeout(timer);
  }, [review, reviewError, reviewLoading]);

  function refreshReview() {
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
            if (nextFlagged || row.missed || isDue) return [{ ...row, flagged: nextFlagged, dueAt: nextDueAt }];
            return [];
          }),
          dueCount: Math.max(0, current.dueCount + (isDue ? 1 : 0) - (wasDue ? 1 : 0)),
        };
      });
      refreshReview();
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

  const coverage = useMemo(() => {
    const objectiveIds = new Set(objectives.map((objective) => objective.id));
    return (review?.coverage ?? []).filter((item) => objectiveIds.has(item.id));
  }, [objectives, review?.coverage]);
  const dueCardsCount = study.items.filter((item) => item.kind === "card" && !item.suspended && (!item.dueAt || item.dueAt <= reviewClock)).length;

  return <div className="workspace">
    {start.error && <Notice error>{start.error}</Notice>}
    <ReviewNavigation section={section} navigate={navigate} queue={review?.items.length ?? 0} desk={dueCardsCount} historyCount={history ? history.attempts.length + (history.more ? "+" : "") : "…"} objectives={coverage.length} />
    {section === "queue" && (
      <ReviewQueuePanel
        course={course}
        customOnly={customOnly}
        hasDrills={canDrill}
        headingId="review-title"
        description="Missed, flagged, and due questions from submitted practice."
        items={review?.items ?? []}
        dueCount={review?.dueCount ?? 0}
        hasSubmissions={Boolean(review?.hasSubmissions)}
        objectives={objectives}
        filter={filter}
        onFilterChange={(next) => navigate("queue", next)}
        reviewClock={reviewClock}
        busy={start.busy}
        flagDisabled={reviewLoading || Boolean(flaggingId)}
        onStartQueuedReview={() => void start.start({ mode: "study", focus: "review", reviewFilter: filter })}
        onStartSpacedReview={() => void start.start({ mode: "study", focus: "due" })}
        onToggleFlag={(item) => void toggleFlag(item)}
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
    {section === "desk" && review && <>
      <NextFocusRibbon coverage={coverage} misses={review.items} study={study} clock={reviewClock} hasDrills={canDrill} customOnly={customOnly} />
      <StudyDesk course={course} coverage={coverage} misses={review.items} study={study} hasDrills={canDrill} customOnly={customOnly} />
    </>}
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
          onOpenStudyDesk={() => navigate("desk")}
          headingId="objectives-title"
          onPractice={(id) => void start.start({ mode: "study", focus: id })}
        />
      )}

      {section === "history" && (historyError ? <section className="panel"><Notice error>{historyError}</Notice><button className="button secondary small" type="button" onClick={() => { setHistoryError(""); setPagingError(null); setHistoryRetry((n) => n + 1); }}>Retry history</button></section> : !history ? <Notice>Loading attempt history…</Notice> : <ReviewHistory attempts={history.attempts} more={history.more} paging={paging} pagingError={activePagingError} loadMore={() => void moreHistory()} action={(entry) => <a className="button secondary small" href={attemptLink(course, entry.id, { review: Boolean(entry.submittedAt) }) + (entry.submittedAt ? "&section=history&result=all&filter=" + filter : "")}>{entry.submittedAt ? "Results" : "Resume"}</a>} />)}
    </div>
  </div>;
}
