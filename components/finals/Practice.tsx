"use client";
import StudyDesk, {
  MistakeNoteButton,
  MistakeNoteDrawer,
  NextFocusRibbon,
} from "./StudyDesk";
import { useStudy } from "./useStudy";

import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Bookmark,
  Clock,
  MessageCircle,
  RotateCcw,
} from "lucide-react";
import { courseLink } from "@/lib/finals/links";
import type {
  Attempt,
  VersionActivity,
  AttemptSummary,
  DocumentSummary,
  Objective,
  PracticeFormat,
  ReviewItem,
} from "@/lib/finals/types";
import { attemptLink, getData, messageFrom, postData } from "./client";
import { Empty, Notice, PracticeChoices, type PracticeTool } from "./Shared";
import { CustomExams } from "./CustomExams";
import { ReviewNavigation, useReviewNavigation } from "./ReviewNavigation";
import { ReviewHistory } from "./ReviewHistory";
import { ObjectivesMatrix } from "./ObjectivesMatrix";
import { ExamSettings, PremadePicker } from "./PremadePicker";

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
      if (request.current?.key !== key)
        request.current = { key, id: crypto.randomUUID() };
      const attempt = await postData<Attempt>(course, {
        action: "start",
        id: request.current.id,
        ...options,
      });
      location.assign(attemptLink(course, attempt.id));
    } catch (cause) {
      setError(messageFrom(cause));
      setBusy(false);
      lock.current = false;
    }
  }
  return { start, busy, error };
}

export function Practice({
  customOnly,
  documents,
  course,
  versions,
  objectives,
  versionActivity,
  open,
  expired,
  activityUnavailable,
  calculationTopics,
  format,
  initialTool,
}: {
  customOnly?: boolean;
  documents: DocumentSummary[];
  course: string;
  versions: string[];
  objectives: Objective[];
  versionActivity: VersionActivity[];
  open: AttemptSummary | null;
  expired: AttemptSummary | null;
  activityUnavailable: boolean;
  calculationTopics: string[];
  format: PracticeFormat;
  initialTool?: PracticeTool;
}) {
  const hasPreset = versions.length > 0;
  const hasDrills = hasPreset || calculationTopics.length > 0;
  const [tool, setTool] = useState<PracticeTool>(
    initialTool ?? (hasPreset ? "premade" : "ai"),
  );
  const [version, setVersion] = useState(versions[0]);
  const [mode, setMode] = useState<"exam" | "study">("exam");
  const [minutes, setMinutes] = useState(() =>
    format.suggestedMinutes ? String(format.suggestedMinutes) : "",
  );
  const [focus, setFocus] = useState("mixed");
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const id = new URLSearchParams(window.location.search).get("objective");
      if (id && objectives.some((o) => o.id === id)) setFocus(id);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [objectives]);
  const [calculationFocus, setCalculationFocus] = useState("mixed");
  const { start, busy, error } = useStart(course);

  useEffect(() => {
    const restore = () => {
      const tool = new URLSearchParams(location.search).get("tool");
      setTool(
        tool === "drills" && hasDrills
          ? "drills"
          : tool === "ai" || !hasPreset
            ? "ai"
            : "premade",
      );
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [hasDrills, hasPreset]);

  function selectTool(next: PracticeTool) {
    const url = new URL(location.href);
    url.searchParams.set("tool", next);
    window.history.pushState(window.history.state, "", url);
    setTool(next);
  }

  return (
    <div className="workspace">
      <PracticeChoices
        selected={tool}
        onSelect={selectTool}
        hasPremade={hasPreset}
        hasDrills={hasDrills}
      />
      {activityUnavailable && (
        <Notice error>
          Couldn’t check for unfinished or timed practice.{" "}
          <a className="text-link" href={courseLink(course) + "?view=practice"}>
            Try again
          </a>
        </Notice>
      )}
      {expired && (
        <div className="resume">
          <div>
            <strong>Time ended</strong>
            <p>{expired.title}</p>
          </div>
          <a
            className="button secondary"
            href={attemptLink(course, expired.id)}
          >
            View results
          </a>
        </div>
      )}
      {open && (
        <div className="resume">
          <div>
            <strong>{open.title} in progress</strong>
            <p>
              {open.answered} of {open.total} answered
            </p>
          </div>
          <a className="button secondary" href={attemptLink(course, open.id)}>
            Resume {open.version || open.customExamId ? "exam" : "practice"}
          </a>
        </div>
      )}
      {error && <Notice error>{error}</Notice>}
      {tool === "premade" && hasPreset && (
        <section
          className="panel practice-panel practice-primary"
          aria-labelledby="exam-launch-title"
        >
          <h2 id="exam-launch-title">Choose an exam</h2>
          <form
            className="form-stack"
            onSubmit={(event) => {
              event.preventDefault();
              void start({
                version,
                mode,
                ...(minutes ? { minutes: Number(minutes) } : {}),
              });
            }}
          >
            <PremadePicker
              activity={versionActivity}
              course={course}
              versions={versions}
              details={format.versions}
              minutes={format.suggestedMinutes}
              points={format.pointsPerQuestion}
              value={version}
              onSelect={setVersion}
              documents={documents}
              name="version"
            />

            <ExamSettings
              course={course}
              version={version}
              previous={versionActivity.find(
                (item) => item.version === version,
              )}
              mode={mode}
              minutes={minutes}
              suggestedMinutes={format.suggestedMinutes}
              setMode={setMode}
              setMinutes={setMinutes}
              busy={busy}
            />
          </form>
        </section>
      )}

      {tool === "drills" && hasPreset && (
        <section
          className="panel practice-panel"
          aria-labelledby="drill-launch-title"
        >
          <div className="panel-heading">
            <RotateCcw aria-hidden="true" size={20} />
            <h2 id="drill-launch-title">Quick drills</h2>
          </div>
          <p>Practice up to 10 questions with immediate feedback.</p>
          <form
            className="form-stack"
            onSubmit={(event) => {
              event.preventDefault();
              void start({ mode: "study", focus });
            }}
          >
            <label className="field">
              What to practice
              <select
                value={focus}
                onChange={(event) => setFocus(event.target.value)}
              >
                <option value="mixed">Mixed practice</option>
                {[...new Set(objectives.map(({ topic }) => topic))].map(
                  (topic) => (
                    <optgroup key={topic} label={topic}>
                      <option value={topic}>All {topic}</option>
                      {objectives
                        .filter((item) => item.topic === topic)
                        .map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.id} · {item.title}
                          </option>
                        ))}
                    </optgroup>
                  ),
                )}
              </select>
            </label>
            <button type="submit" className="button primary" disabled={busy}>
              Start drill
            </button>
          </form>
        </section>
      )}

      {tool === "drills" && calculationTopics.length > 0 && (
        <section className="panel" aria-labelledby="calculation-drill">
          <div className="panel-heading">
            <h2 id="calculation-drill">Practice calculations</h2>
          </div>
          <p>
            Three written problems with fresh values and immediate feedback.
          </p>
          <form
            className="form-stack"
            onSubmit={(event) => {
              event.preventDefault();
              void start({ mode: "study", calculationFocus });
            }}
          >
            <label className="field narrow">
              Calculation topic
              <select
                value={calculationFocus}
                onChange={(event) => setCalculationFocus(event.target.value)}
              >
                <option value="mixed">Mixed calculations</option>
                {calculationTopics.map((topic) => (
                  <option key={topic} value={topic}>
                    {topic}
                  </option>
                ))}
              </select>
            </label>
            <button type="submit" className="button secondary" disabled={busy}>
              Start calculation drill
            </button>
          </form>
        </section>
      )}

      <div className="ai-workspace" hidden={tool !== "ai"}>
        <CustomExams
          course={course}
          objectives={objectives}
          documents={documents}
          customOnly={customOnly}
          onPremade={hasPreset ? () => selectTool("premade") : undefined}
        />
      </div>
    </div>
  );
}

type ReviewData = {
  items: ReviewItem[];
  hasSubmissions: boolean;
  dueCount: number;
  importingHistory: boolean;
  coverage: (Objective & {
    answered: number;
    correct: number;
    drillAvailable: boolean;
  })[];
};
type AttemptsData = { attempts: AttemptSummary[]; more: boolean };

export function Review({
  customOnly,
  hasPreset,
  hasDrills,
  course,
  objectives,
}: {
  customOnly?: boolean;
  hasPreset: boolean;
  hasDrills?: boolean;
  course: string;
  objectives: Objective[];
}) {
  const canDrill = hasDrills ?? hasPreset;
  const [review, setReview] = useState<ReviewData>();
  const [history, setHistory] = useState<AttemptsData>();
  const { section, filter, navigate } = useReviewNavigation();
  const [visibleCount, setVisibleCount] = useState(10);
  const [reviewError, setReviewError] = useState("");
  const [historyError, setHistoryError] = useState("");
  const [reviewRetry, setReviewRetry] = useState(0);
  const [reviewLoading, setReviewLoading] = useState(true);
  const [flaggingId, setFlaggingId] = useState<string>();
  const [flagError, setFlagError] = useState("");
  const flagLock = useRef(false);
  const [historyRetry, setHistoryRetry] = useState(0);
  const [paging, setPaging] = useState(false);
  const [openNotes, setOpenNotes] = useState<Record<string, boolean>>({});
  const [reviewClock, setReviewClock] = useState(0);
  const study = useStudy(course);
  const start = useStart(course);
  useEffect(() => {
    const refresh = () => setReviewClock(Date.now());
    const initial = window.setTimeout(refresh, 0);
    const timer = window.setInterval(refresh, 60000);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void getData<AttemptsData>(course, { view: "attempts" }, controller.signal)
      .then(setHistory)
      .catch((cause) => {
        if (!controller.signal.aborted) setHistoryError(messageFrom(cause));
      });
    return () => controller.abort();
  }, [course, historyRetry]);
  useEffect(() => {
    const controller = new AbortController();
    void getData<ReviewData>(course, { view: "review" }, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setReview(data);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setReviewError(messageFrom(cause));
      })
      .finally(() => {
        if (!controller.signal.aborted) setReviewLoading(false);
      });
    return () => controller.abort();
  }, [course, reviewRetry]);

  useEffect(() => {
    if (!review?.importingHistory || reviewLoading || reviewError) return;
    const timer = window.setTimeout(
      () => setReviewRetry((count) => count + 1),
      600,
    );
    return () => window.clearTimeout(timer);
  }, [review, reviewError, reviewLoading]);

  function refreshReview() {
    setReviewError("");
    setReviewLoading(true);
    setReviewRetry((count) => count + 1);
  }

  async function toggleFlag(item: ReviewItem) {
    if (flagLock.current || reviewLoading) return;
    flagLock.current = true;
    setFlagError("");
    setFlaggingId(item.id);
    try {
      const flagged = !item.flagged;
      const result = await postData<{
        flagged: boolean;
        dueAt?: number | null;
      }>(course, {
        action: "review-flag",
        attemptId: item.attemptId,
        qid: item.id,
        flagged,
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
            if (nextFlagged || row.missed || isDue)
              return [{ ...row, flagged: nextFlagged, dueAt: nextDueAt }];
            return [];
          }),
          dueCount: Math.max(
            0,
            current.dueCount + (isDue ? 1 : 0) - (wasDue ? 1 : 0),
          ),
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
    setPaging(true);
    try {
      const next = await getData<AttemptsData>(course, {
        view: "attempts",
        offset: String(history?.attempts.length ?? 0),
      });
      setHistory((current) => ({
        ...next,
        attempts: [...(current?.attempts ?? []), ...next.attempts],
      }));
    } catch (cause) {
      setHistoryError(messageFrom(cause));
    } finally {
      setPaging(false);
    }
  }

  const items =
    review?.items.filter(
      (item) =>
        filter === "all" ||
        (filter === "missed" && item.missed) ||
        (filter === "flagged" && item.flagged),
    ) ?? [];
  const visibleItems = items.slice(0, visibleCount);
  const coverage = (review?.coverage ?? []).filter((item) =>
    objectives.some((objective) => objective.id === item.id),
  );
  const dueCardsCount = study.items.filter(
    (item) =>
      item.kind === "card" &&
      !item.suspended &&
      (!item.dueAt || item.dueAt <= reviewClock),
  ).length;

  return (
    <div className="workspace">
      {start.error && <Notice error>{start.error}</Notice>}
      <ReviewNavigation
        section={section}
        navigate={navigate}
        queue={review?.items.length ?? 0}
        desk={dueCardsCount}
        historyCount={
          history ? history.attempts.length + (history.more ? "+" : "") : "…"
        }
        objectives={coverage.length}
      />
      {section === "queue" && (
        <section className="panel" aria-labelledby="review-title">
          <div className="panel-split">
            <div>
              <h2 id="review-title">Review queue</h2>
              <p>Missed, flagged, and due questions from submitted practice.</p>
            </div>
            {review && (review.dueCount > 0 || review.items.length > 0) && (
              <div className="button-row">
                {review.dueCount > 0 ? (
                  <>
                    {items.length > 0 && (
                      <button
                        className="button secondary"
                        type="button"
                        disabled={start.busy}
                        onClick={() =>
                          void start.start({
                            mode: "study",
                            focus: "review",
                            reviewFilter: filter,
                          })
                        }
                      >
                        Practice queue ({Math.min(15, items.length)})
                      </button>
                    )}
                    <button
                      className="button primary"
                      type="button"
                      disabled={start.busy}
                      onClick={() =>
                        void start.start({ mode: "study", focus: "due" })
                      }
                    >
                      Spaced review (
                      {review.dueCount > 5
                        ? `5 of ${review.dueCount}`
                        : review.dueCount}
                      )
                    </button>
                  </>
                ) : (
                  <button
                    className="button primary"
                    type="button"
                    disabled={start.busy || items.length === 0}
                    onClick={() =>
                      void start.start({
                        mode: "study",
                        focus: "review",
                        reviewFilter: filter,
                      })
                    }
                  >
                    Start review drill ({Math.min(15, items.length)})
                  </button>
                )}
              </div>
            )}
          </div>

          {reviewError ? (
            <>
              <Notice error>{reviewError}</Notice>
              <button
                className="button secondary small"
                style={{ marginTop: ".65rem" }}
                type="button"
                onClick={refreshReview}
              >
                Retry review queue
              </button>
            </>
          ) : !review ? (
            <Notice>Loading your review queue…</Notice>
          ) : (
            <>
              {flagError && <Notice error>{flagError}</Notice>}
              {review.importingHistory && (
                <div className="panel-split" style={{ marginTop: ".65rem" }}>
                  <p className="muted">
                    Earlier practice is still being added to this queue.
                  </p>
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
              {review.items.length === 0 && review.dueCount === 0 ? (
                <Empty title="No missed, flagged, or due questions">
                  {!review.hasSubmissions ? (
                    <>
                      <p>
                        Submit a practice session to add questions to your
                        queue.
                      </p>
                      <a
                        href={courseLink(course) + "?view=practice"}
                        className="text-link"
                      >
                        Go to practice
                      </a>
                    </>
                  ) : (
                    <p>
                      You’re caught up.{" "}
                      <a
                        className="text-link"
                        href={
                          courseLink(course) +
                          (canDrill ? "?tool=drills" : "?tool=ai")
                        }
                      >
                        {canDrill ? "Start a quick drill" : "Build an AI quiz"}
                      </a>
                    </p>
                  )}
                </Empty>
              ) : (
                <>
                  <div
                    className="filter-chips"
                    role="group"
                    aria-label="Filter review questions"
                  >
                    {(
                      [
                        ["all", "All"],
                        ["missed", "Missed"],
                        ["flagged", "Flagged"],
                      ] as const
                    ).map(([value, label]) => {
                      const count =
                        value === "all"
                          ? review.items.length
                          : review.items.filter((item) =>
                              value === "missed" ? item.missed : item.flagged,
                            ).length;
                      return (
                        <button
                          type="button"
                          className="filter-chip"
                          key={value}
                          aria-pressed={filter === value}
                          onClick={() => {
                            navigate("queue", value);
                            setVisibleCount(10);
                          }}
                        >
                          {label} · {count}
                        </button>
                      );
                    })}
                  </div>
                  {!items.length && (
                    <Empty title="No questions match this filter">
                      <button
                        type="button"
                        className="button secondary"
                        onClick={() => navigate("queue", "all")}
                      >
                        Show all questions
                      </button>
                    </Empty>
                  )}
                  <ul className="content-list">
                    {visibleItems.map((item, index) => {
                      const canNote = item.missed || item.flagged;
                      const noteId = `mistake:${item.attemptId}:${item.id}`;
                      const noteItem = study.items.find(
                        (entry) => entry.id === noteId,
                      );
                      const hasNote = Boolean(
                        noteItem?.body?.trim() || noteItem?.category,
                      );
                      const noteOpen = canNote && Boolean(openNotes[noteId]);
                      return (
                        <li
                          className="review-row"
                          key={item.id}
                          data-review-index={index}
                          tabIndex={-1}
                        >
                          <div className="review-row-main">
                            <div className="review-meta">
                              {item.missed && (
                                <span className="status-tag missed">
                                  <AlertCircle size={12} aria-hidden="true" />
                                  Missed
                                </span>
                              )}
                              {item.flagged && (
                                <span className="status-tag flagged">
                                  <Bookmark size={12} aria-hidden="true" />
                                  Flagged
                                </span>
                              )}
                              {item.dueAt !== undefined &&
                                item.dueAt <= reviewClock && (
                                  <span className="status-tag due">
                                    <Clock size={12} aria-hidden="true" />
                                    Due
                                  </span>
                                )}
                              <span>
                                {item.objectiveIds
                                  .map(
                                    (id) =>
                                      objectives.find(
                                        (objective) => objective.id === id,
                                      )?.topic ?? id,
                                  )
                                  .filter(
                                    (topic, idx, list) =>
                                      list.indexOf(topic) === idx,
                                  )
                                  .join(" · ")}
                              </span>
                            </div>
                            <strong className="review-stem">{item.stem}</strong>
                          </div>
                          <div className="review-row-actions">
                            <a
                              className="button secondary small"
                              href={
                                attemptLink(course, item.attemptId) +
                                "&section=queue&filter=" +
                                filter +
                                "&question=" +
                                encodeURIComponent(item.id)
                              }
                            >
                              Review answer
                              <span className="sr-only">
                                {" "}
                                for {item.stem.slice(0, 100)}
                              </span>
                            </a>
                            {canNote && (
                              <MistakeNoteButton
                                open={noteOpen}
                                hasNote={hasNote}
                                stem={item.stem}
                                onClick={() =>
                                  setOpenNotes((prev) => ({
                                    ...prev,
                                    [noteId]: !prev[noteId],
                                  }))
                                }
                              />
                            )}
                            <button
                              className="icon-button"
                              type="button"
                              aria-pressed={item.flagged}
                              title={
                                item.flagged
                                  ? "Remove review flag"
                                  : "Flag for review"
                              }
                              aria-label={
                                (item.flagged
                                  ? "Remove flag from "
                                  : "Flag for review: ") +
                                item.stem.slice(0, 100)
                              }
                              disabled={reviewLoading || Boolean(flaggingId)}
                              onClick={() => void toggleFlag(item)}
                            >
                              <Bookmark size={16} aria-hidden="true" />
                            </button>
                            {item.missed && (
                              <a
                                className="icon-button"
                                title="Explain this miss"
                                aria-label={
                                  "Explain this miss: " +
                                  item.stem.slice(0, 100)
                                }
                                href={
                                  courseLink(course) +
                                  "?view=" +
                                  (customOnly ? "ask" : "tutor") +
                                  "&attempt=" +
                                  encodeURIComponent(item.attemptId) +
                                  "&question=" +
                                  encodeURIComponent(item.id)
                                }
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
                              sourceHref={item.sourceHref}
                              sourceLabel={item.sourceLabel}
                            />
                          )}
                        </li>
                      );
                    })}
                  </ul>
                  {items.length > visibleCount && (
                    <button
                      className="button secondary small"
                      style={{ marginTop: ".75rem" }}
                      type="button"
                      onClick={() => {
                        const next = visibleCount;
                        setVisibleCount((count) =>
                          Math.min(items.length, count + 10),
                        );
                        requestAnimationFrame(() =>
                          document
                            .querySelector<HTMLElement>(
                              '[data-review-index="' + next + '"]',
                            )
                            ?.focus(),
                        );
                      }}
                    >
                      Show {Math.min(10, items.length - visibleCount)} more
                      questions
                    </button>
                  )}
                </>
              )}
            </>
          )}
        </section>
      )}
      {section === "desk" &&
        !review &&
        (reviewError ? (
          <section className="panel">
            <Notice error>{reviewError}</Notice>
            <button
              type="button"
              className="button secondary small"
              onClick={refreshReview}
            >
              Retry study desk
            </button>
          </section>
        ) : (
          <Notice>Loading study desk…</Notice>
        ))}
      {section === "desk" && review && (
        <>
          <NextFocusRibbon
            coverage={coverage}
            misses={review.items}
            study={study}
            hasDrills={canDrill}
            customOnly={customOnly}
          />
          <StudyDesk
            course={course}
            coverage={coverage}
            misses={review.items}
            study={study}
            hasDrills={canDrill}
            customOnly={customOnly}
          />
        </>
      )}
      <div>
        {section === "objectives" &&
          !review &&
          (reviewError ? (
            <section className="panel">
              <Notice error>{reviewError}</Notice>
              <button
                type="button"
                className="button secondary small"
                onClick={refreshReview}
              >
                Retry objectives
              </button>
            </section>
          ) : (
            <Notice>Loading objectives…</Notice>
          ))}
        {section === "objectives" && review && (
          <ObjectivesMatrix
            course={course}
            items={coverage}
            canPracticeDrill={hasPreset}
            busy={start.busy}
            customOnly={customOnly}
            showStudyPlan
            onOpenStudyDesk={() => navigate("desk")}
            headingId="objectives-title"
            onPractice={(id) => void start.start({ mode: "study", focus: id })}
          />
        )}

        {section === "history" &&
          (historyError ? (
            <section className="panel">
              <Notice error>{historyError}</Notice>
              <button
                className="button secondary small"
                type="button"
                onClick={() => {
                  setHistoryError("");
                  setHistoryRetry((n) => n + 1);
                }}
              >
                Retry history
              </button>
            </section>
          ) : !history ? (
            <Notice>Loading attempt history…</Notice>
          ) : (
            <ReviewHistory
              attempts={history.attempts}
              more={history.more}
              paging={paging}
              loadMore={() => void moreHistory()}
              action={(entry) => (
                <a
                  className="button secondary small"
                  href={
                    attemptLink(course, entry.id) +
                    "&section=history&filter=" +
                    filter
                  }
                >
                  {entry.submittedAt ? "Results" : "Resume"}
                </a>
              )}
            />
          ))}
      </div>
    </div>
  );
}
