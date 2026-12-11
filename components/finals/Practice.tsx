"use client";

import { useEffect, useRef, useState } from "react";
import { AlertCircle, ArrowRight, Bookmark, CheckCircle2, ChevronDown, ClipboardList, Clock, MessageCircle, RotateCcw, Target } from "lucide-react";
import { courseLink } from "@/lib/finals/links";
import type { Attempt, AttemptSummary, DocumentSummary, Objective, PracticeFormat, ReviewItem } from "@/lib/finals/types";
import { attemptLink, dateLabel, getData, messageFrom, postData } from "./client";
import { Empty, Notice, PracticeChoices, type PracticeTool } from "./Shared";
import { CustomExams } from "./CustomExams";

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

const timerPresets = [
  { value: "", label: "Untimed" },
  { value: "45", label: "45m" },
  { value: "60", label: "60m" },
  { value: "75", label: "75m" },
  { value: "90", label: "90m" },
  { value: "120", label: "120m" },
];

export function Practice({ customOnly, documents, course, versions, objectives, open, expired, activityUnavailable, calculationTopics, format, initialTool }: {
  customOnly?: boolean; documents: DocumentSummary[]; course: string; versions: string[]; objectives: Objective[];
  open: AttemptSummary | null; expired: AttemptSummary | null; activityUnavailable: boolean; calculationTopics: string[]; format: PracticeFormat;
  initialTool?: PracticeTool;
}) {
  const hasPreset = versions.length > 0;
  const hasDrills = hasPreset || calculationTopics.length > 0;
  const [tool, setTool] = useState<PracticeTool>(initialTool ?? (customOnly || !hasPreset ? "ai" : "premade"));
  const [version, setVersion] = useState(versions[0]);
  const [mode, setMode] = useState<"exam" | "study">("exam");
  const [minutes, setMinutes] = useState("");
  const [focus, setFocus] = useState("mixed");
  const [calculationFocus, setCalculationFocus] = useState("mixed");
  const { start, busy, error } = useStart(course);

  function selectTool(next: PracticeTool) {
    const url = new URL(location.href);
    url.searchParams.set("tool", next);
    window.history.replaceState(window.history.state, "", url);
    setTool(next);
  }

  return <div className="workspace">
    <PracticeChoices selected={tool} onSelect={selectTool} hasPremade={hasPreset} hasDrills={hasDrills} />
    {activityUnavailable && <Notice error>Couldn’t check for unfinished or timed practice.{" "}
      <a className="text-link" href={courseLink(course) + "?view=practice"}>Try again</a></Notice>}
    {expired && <div className="resume">
      <div><strong>Time ended</strong><p>{expired.title}</p></div>
      <a className="button secondary" href={attemptLink(course, expired.id)}>View results</a>
    </div>}
    {open && <div className="resume">
      <div><strong>{open.title} in progress</strong><p>{open.answered} of {open.total} answered</p></div>
      <a className="button primary" href={attemptLink(course, open.id)}>Resume {open.version || open.customExamId ? "exam" : "practice"}</a>
    </div>}
    {error && <Notice error>{error}</Notice>}
    {tool === "premade" && hasPreset &&
      <section className="panel practice-panel practice-primary" aria-labelledby="exam-launch-title">
        <div className="panel-heading"><ClipboardList aria-hidden="true" size={20} /><h2 id="exam-launch-title" tabIndex={-1}>Premade practice exam</h2></div>
        <p>{versions.length} {versions.length === 1 ? "version" : "versions"} · {format.total} questions{format.written ? " (" + (format.total - format.written) + " MC, " + format.written + " written)" : " with grading and rationales"}{format.pointsPerQuestion ? " · " + format.total * format.pointsPerQuestion + " pts" : ""}.</p>
        <form className="form-stack" onSubmit={(event) => {
          event.preventDefault();
          void start({ version, mode, ...(minutes ? { minutes: Number(minutes) } : {}) });
        }}>
          <fieldset>
            <legend>Exam version</legend>
            <div className="version-grid">
              {versions.map((item) => {
                const active = version === item;
                return (
                  <label className="version-card" key={item}>
                    <input type="radio" name="version" value={item} checked={active} onChange={() => setVersion(item)} />
                    <span>
                      <span className="version-card-title">{item}</span>
                      <span className="version-card-meta">{format.total} questions{format.suggestedMinutes ? ` · ${format.suggestedMinutes}m booklet` : ""}</span>
                    </span>
                    {active && <CheckCircle2 size={18} className="version-card-check" aria-hidden="true" />}
                  </label>
                );
              })}
            </div>
          </fieldset>

          <div className="form-pair">
            <div>
              <span className="field" style={{ marginBottom: ".35rem" }}>Feedback</span>
              <div className="segmented-control" role="group" aria-label="Feedback mode">
                <button type="button" aria-pressed={mode === "exam"} onClick={() => setMode("exam")}>After submission</button>
                <button type="button" aria-pressed={mode === "study"} onClick={() => setMode("study")}>After each question</button>
              </div>
            </div>
            <div>
              <span className="field" style={{ marginBottom: ".35rem" }}>Timer</span>
              <div className="preset-pills" role="group" aria-label="Exam timer">
                {timerPresets.map((preset) => (
                  <button key={preset.value || "untimed"} type="button" className="preset-pill"
                    aria-pressed={minutes === preset.value} onClick={() => setMinutes(preset.value)}>
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="custom-actions">
            <button type="submit" className="button primary" disabled={busy}>
              {busy ? "Opening practice…" : `Start ${version}`}
              <ArrowRight size={16} aria-hidden="true" />
            </button>
          </div>
        </form>
      </section>}

    {tool === "drills" && hasPreset &&
      <section className="panel practice-panel" aria-labelledby="drill-launch-title">
        <div className="panel-heading"><RotateCcw aria-hidden="true" size={20} /><h2 id="drill-launch-title">Quick drills</h2></div>
        <p>Practice up to 10 questions with immediate feedback.</p>
        <form className="form-stack" onSubmit={(event) => {
          event.preventDefault();
          void start({ mode: "study", focus });
        }}>
          <label className="field">What to practice
            <select value={focus} onChange={(event) => setFocus(event.target.value)}>
              <option value="mixed">Mixed practice</option>
              {[...new Set(objectives.map(({ topic }) => topic))].map((topic) => <optgroup key={topic} label={topic}>
                <option value={topic}>All {topic}</option>
                {objectives.filter((item) => item.topic === topic).map((item) => <option key={item.id} value={item.id}>{item.id} · {item.title}</option>)}
              </optgroup>)}
            </select>
          </label>
          <button type="submit" className="button primary" disabled={busy}>Start drill</button>
        </form>
      </section>}

    {tool === "drills" && calculationTopics.length > 0 && <section className="panel" aria-labelledby="calculation-drill">
      <div className="panel-heading"><h2 id="calculation-drill">Practice calculations</h2></div>
      <p>Three written problems with fresh values and immediate feedback.</p>
      <form className="form-stack" onSubmit={(event) => {
        event.preventDefault();
        void start({ mode: "study", calculationFocus });
      }}>
        <label className="field narrow">Calculation topic
          <select value={calculationFocus} onChange={(event) => setCalculationFocus(event.target.value)}>
            <option value="mixed">Mixed calculations</option>
            {calculationTopics.map((topic) => <option key={topic} value={topic}>{topic}</option>)}
          </select>
        </label>
        <button type="submit" className="button secondary" disabled={busy}>Start calculation drill</button>
      </form>
    </section>}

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

export function Review({ customOnly, hasPreset, course, objectives }: {
  customOnly?: boolean; hasPreset: boolean; course: string; objectives: Objective[];
}) {
  const [review, setReview] = useState<ReviewData>();
  const [history, setHistory] = useState<AttemptsData>();
  const [filter, setFilter] = useState<"all" | "missed" | "flagged">("all");
  const [visibleCount, setVisibleCount] = useState(10);
  const [onlyUnpracticed, setOnlyUnpracticed] = useState(false);
  const [reviewError, setReviewError] = useState("");
  const [historyError, setHistoryError] = useState("");
  const [reviewRetry, setReviewRetry] = useState(0);
  const [reviewLoading, setReviewLoading] = useState(true);
  const [flaggingId, setFlaggingId] = useState<string>();
  const [flagError, setFlagError] = useState("");
  const flagLock = useRef(false);
  const [historyRetry, setHistoryRetry] = useState(0);
  const [paging, setPaging] = useState(false);
  const start = useStart(course);
  useEffect(() => {
    const controller = new AbortController();
    void getData<AttemptsData>(course, { view: "attempts" }, controller.signal).then(setHistory).catch((cause) => {
      if (!controller.signal.aborted) setHistoryError(messageFrom(cause));
    });
    return () => controller.abort();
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
    if (!review?.importingHistory || reviewLoading || reviewError) return;
    const timer = window.setTimeout(() => setReviewRetry((count) => count + 1), 600);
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
      await postData(course, { action: "review-flag", attemptId: item.attemptId, qid: item.id, flagged });
      setReview((current) => current && {
        ...current,
        items: current.items.flatMap((row) => row.id === item.id
          ? flagged || row.missed ? [{ ...row, flagged }] : []
          : [row]),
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
      const next = await getData<AttemptsData>(course, { view: "attempts", offset: String(history?.attempts.length ?? 0) });
      setHistory((current) => ({ ...next, attempts: [...(current?.attempts ?? []), ...next.attempts] }));
    } catch (cause) { setHistoryError(messageFrom(cause)); }
    finally { setPaging(false); }
  }

  const items = review?.items.filter((item) => filter === "all" || (filter === "missed" && item.missed) || (filter === "flagged" && item.flagged)) ?? [];
  const visibleItems = items.slice(0, visibleCount);
  const coverage = review?.coverage ?? [];
  const objectivesShown = coverage.filter((item) => !onlyUnpracticed || item.answered === 0);
  const practiced = coverage.filter((item) => item.answered > 0).length;
  const practicedPct = coverage.length ? Math.round((practiced / coverage.length) * 100) : 0;
  const topics = [...new Set(objectivesShown.map((item) => item.topic))];
  const missedCount = review?.items.filter((item) => item.missed).length ?? 0;
  const flaggedCount = review?.items.filter((item) => item.flagged).length ?? 0;

  return <div className="workspace">
    {start.error && <Notice error>{start.error}</Notice>}
    {review && <section className="review-overview" aria-label="Review progress">
      <div className="review-stat-card">
        <div className="review-stat-top">
          <span>Due for spaced review</span>
          <span className="review-stat-icon is-due" aria-hidden="true"><Clock size={16} /></span>
        </div>
        <strong>{review.dueCount}</strong>
        <span className="count">{flaggedCount} flagged · {missedCount} missed</span>
      </div>
      <div className="review-stat-card">
        <div className="review-stat-top">
          <span>Missed questions</span>
          <span className="review-stat-icon is-missed" aria-hidden="true"><AlertCircle size={16} /></span>
        </div>
        <strong>{missedCount}</strong>
        <span className="count">{review.items.length} in review queue</span>
      </div>
      <div className="review-stat-card">
        <div className="review-stat-top">
          <span>Objectives practiced</span>
          <span className="review-stat-icon is-good" aria-hidden="true"><Target size={16} /></span>
        </div>
        <strong>{practiced}<span> / {coverage.length}</span></strong>
        <div className="progress-track" aria-hidden="true">
          <div className="progress-fill good" style={{ width: `${practicedPct}%` }} />
        </div>
      </div>
    </section>}

    <section className="panel" aria-labelledby="review-title">
      <div className="panel-split">
        <div>
          <h2 id="review-title">Review queue</h2>
          <p>Missed and flagged questions from submitted practice.</p>
        </div>
        {review && (review.dueCount > 0 || review.items.length > 0) && (
          <div className="button-row">
            {review.dueCount > 0 ? (
              <>
                {review.items.length > 0 && (
                  <button className="button secondary" type="button" disabled={start.busy || items.length === 0}
                    onClick={() => void start.start({ mode: "study", focus: "review", reviewFilter: filter })}>
                    Practice filtered
                  </button>
                )}
                <button className="button primary" type="button" disabled={start.busy}
                  onClick={() => void start.start({ mode: "study", focus: "due" })}>
                  Start due drill ({review.dueCount})
                </button>
              </>
            ) : (
              <button className="button primary" type="button" disabled={start.busy || items.length === 0}
                onClick={() => void start.start({ mode: "study", focus: "review", reviewFilter: filter })}>
                Start review drill
              </button>
            )}
          </div>
        )}
      </div>

      {reviewError ? <><Notice error>{reviewError}</Notice><button className="button secondary small" style={{ marginTop: ".65rem" }} type="button" onClick={refreshReview}>Retry review queue</button></> : !review ? <Notice>Loading your review queue…</Notice> : <>
        {flagError && <Notice error>{flagError}</Notice>}
        {review.importingHistory && <div className="panel-split" style={{ marginTop: ".65rem" }}>
          <p className="muted">Earlier practice is still being added to this queue.</p>
          <button className="button secondary small" type="button" onClick={refreshReview} disabled={reviewLoading || Boolean(flaggingId)}>
            {reviewLoading ? "Importing…" : "Refresh queue"}
          </button>
        </div>}
        {review.items.length === 0 ? <Empty title="No missed or flagged questions">
          {!review.hasSubmissions ? <><p>Submit a practice session to add questions to your queue.</p>
            <a href={courseLink(course) + "?view=practice"} className="text-link">Go to practice</a></>
            : <p>No missed or flagged items right now — start a premade exam or quick drill to keep practicing.</p>}
        </Empty> : <>
          <div className="filter-chips" role="group" aria-label="Filter review questions">
            {([["all", "All"], ["missed", "Missed"], ["flagged", "Flagged"]] as const).map(([value, label]) => {
              const count = value === "all" ? review.items.length : review.items.filter((item) => value === "missed" ? item.missed : item.flagged).length;
              return <button type="button" className="filter-chip" key={value} aria-pressed={filter === value}
                onClick={() => { setFilter(value); setVisibleCount(10); }}>{label} · {count}</button>;
            })}
          </div>
          <ul className="content-list">
            {visibleItems.map((item, index) => <li className="review-row" key={item.id} data-review-index={index} tabIndex={-1}>
              <div className="review-row-main">
                <div className="review-meta">
                  {item.missed && <span className="status-tag missed"><AlertCircle size={12} aria-hidden="true" />Missed</span>}
                  {item.flagged && <span className="status-tag flagged"><Bookmark size={12} aria-hidden="true" />Flagged</span>}
                  <span>{item.objectiveIds.map((id) => objectives.find((objective) => objective.id === id)?.topic ?? id).filter((topic, idx, list) => list.indexOf(topic) === idx).join(" · ")}</span>
                </div>
                <strong className="review-stem">{item.stem}</strong>
              </div>
              <div className="review-row-actions">
                <a className="button secondary small" aria-label={"Review " + item.stem.slice(0, 100)} href={attemptLink(course, item.attemptId) + "&question=" + encodeURIComponent(item.id)}>Review</a>
                <button className="icon-button" type="button" aria-pressed={item.flagged} title={item.flagged ? "Remove review flag" : "Flag for review"}
                  aria-label={(item.flagged ? "Remove flag from " : "Flag for review: ") + item.stem.slice(0, 100)}
                  disabled={reviewLoading || Boolean(flaggingId)} onClick={() => void toggleFlag(item)}>
                  <Bookmark size={16} aria-hidden="true" />
                </button>
                {item.missed && <a className="icon-button" title="Explain this miss"
                  aria-label={"Explain this miss: " + item.stem.slice(0, 100)}
                  href={courseLink(course) + "?view=" + (customOnly ? "ask" : "tutor") + "&attempt=" + encodeURIComponent(item.attemptId) + "&question=" + encodeURIComponent(item.id)}>
                  <MessageCircle size={16} aria-hidden="true" />
                </a>}
              </div>
            </li>)}
            {items.length === 0 && <li className="content-row">No questions match this filter.</li>}
          </ul>
          {items.length > visibleCount && <button className="button secondary small" style={{ marginTop: ".75rem" }} type="button" onClick={() => {
            const next = visibleCount;
            setVisibleCount((count) => Math.min(items.length, count + 10));
            requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-review-index="' + next + '"]')?.focus());
          }}>Show {Math.min(10, items.length - visibleCount)} more questions</button>}
        </>}
      </>}
    </section>

    <div className="review-lower-grid">
      {review && <section className="panel" aria-labelledby="objectives-title">
        <div className="panel-split">
          <div>
            <h2 id="objectives-title">Objectives mastery</h2>
            <p>{practiced} of {coverage.length} objectives practiced</p>
          </div>
          {!customOnly && <a className="button secondary small" href={courseLink(course) + "?view=tutor&focus=plan"}>Study plan</a>}
        </div>
        <div className="filter-chips" role="group" aria-label="Filter objectives">
          <button type="button" className="filter-chip" aria-pressed={!onlyUnpracticed} onClick={() => setOnlyUnpracticed(false)}>All</button>
          <button type="button" className="filter-chip" aria-pressed={onlyUnpracticed} onClick={() => setOnlyUnpracticed(true)}>Unpracticed</button>
        </div>
        {!topics.length && <p className="muted">You’ve practiced every objective.</p>}
        <div>
          {topics.map((topic, index) => {
            const groupItems = objectivesShown.filter((item) => item.topic === topic);
            const groupPracticed = groupItems.filter((item) => item.answered > 0).length;
            const groupPct = groupItems.length ? Math.round((groupPracticed / groupItems.length) * 100) : 0;
            return (
              <details className="topic-accordion" key={topic} open={index === 0}>
                <summary className="accordion-summary">
                  <div className="accordion-summary-main">
                    <div className="accordion-summary-top">
                      <strong>{topic}</strong>
                      <span className="count">{groupPracticed}/{groupItems.length} practiced</span>
                    </div>
                    <div className="progress-track" aria-hidden="true">
                      <div className="progress-fill good" style={{ width: `${groupPct}%` }} />
                    </div>
                  </div>
                  <ChevronDown size={17} className="accordion-chevron" aria-hidden="true" />
                </summary>
                <ul className="content-list" style={{ marginTop: 0, paddingBottom: ".5rem" }}>
                  {groupItems.map((item) => <li className="content-row" key={item.id}>
                    <div>
                      <strong>{item.title}</strong>
                      <p>{item.id} · {item.answered ? `${item.correct}/${item.answered} correct` : "Not practiced yet"}</p>
                    </div>
                    {hasPreset && item.drillAvailable && <button className="button secondary small" type="button" disabled={start.busy} onClick={() => void start.start({ mode: "study", focus: item.id })}>Practice</button>}
                  </li>)}
                </ul>
              </details>
            );
          })}
        </div>
      </section>}

      <section className="ledger-section" style={{ marginTop: 0 }} aria-labelledby="history-title">
        <div className="ledger-heading">
          <div className="ledger-heading-title">
            <h2 id="history-title">Attempt history</h2>
            {history && history.attempts.length > 0 && <span className="meta-pill">{history.attempts.length}</span>}
          </div>
        </div>
        <p className="muted" style={{ fontSize: ".88rem" }}>Recent timed and study sessions.</p>
        {historyError ? <><Notice error>{historyError}</Notice><button className="button secondary small" style={{ marginTop: ".65rem" }} type="button" onClick={() => { setHistoryError(""); setHistoryRetry((n) => n + 1); }}>Retry history</button></> : !history ? <Notice>Loading attempt history…</Notice> : <>
          {history.attempts.length ? <ul className="content-list">{history.attempts.map((entry) => {
            const pct = entry.submittedAt && entry.total ? Math.round(((entry.score ?? 0) / entry.total) * 100) : null;
            const tone = pct === null ? "" : pct >= 80 ? "correct" : pct >= 60 ? "missed" : "danger";
            return <li className="content-row" key={entry.id}>
              <div>
                <strong>{entry.title}</strong>
                <p>{dateLabel(entry.updatedAt)} · {entry.submittedAt ? `${entry.score}/${entry.total}` : `${entry.answered}/${entry.total} answered`}</p>
              </div>
              <div className="button-row" style={{ flex: "none" }}>
                {pct !== null && <span className={"status-tag " + tone}>{pct}%</span>}
                <a className="button secondary small" href={attemptLink(course, entry.id)}>{entry.submittedAt ? "Results" : "Resume"}</a>
              </div>
            </li>;
          })}</ul> : <p className="muted ledger-empty">Your attempts will appear here as you practice.</p>}
          {history.more && <button className="button secondary small" style={{ marginTop: ".75rem" }} type="button" disabled={paging} onClick={() => void moreHistory()}>{paging ? "Loading…" : "Load more"}</button>}
        </>}
      </section>
    </div>
  </div>;
}
