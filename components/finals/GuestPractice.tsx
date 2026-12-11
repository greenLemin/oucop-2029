"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertCircle, ArrowRight, Bookmark, CheckCircle2, ChevronDown, ClipboardList, MessageCircle, RotateCcw, Target } from "lucide-react";
import type { Attempt, Objective, Question } from "@/lib/finals/types";
import type { CustomSettings } from "@/lib/finals/custom-types";
import type { GuestAttemptSummary, GuestReviewItem, GuestTutorAttemptContext } from "@/lib/finals/guest-store";
import { calculationDrill, eligibleTemplates } from "@/lib/finals/calculation-templates";
import { selectGuestDrillQuestions } from "@/lib/finals/guest-practice";
import { Exam, type GuestExamTransport } from "./Exam";
import { courseApi, courseLink } from "@/lib/finals/links";
import {
  listGuestAttempts, startGuestAttempt, startGuestDrill, startGuestAIExam, getGuestAttempt, updateGuestAttempt, listGuestReview,
  listGuestTutorAttemptContexts, guestQuestionReportSource,
} from "@/lib/finals/guest-store";
import { readData } from "./client";
import { GuestAIExams } from "./GuestAIExams";
import { Notice, PracticeChoices, type PracticeTool } from "./Shared";

type Section = PracticeTool | "review";
type ReviewFilter = "all" | "missed" | "flagged";

const timerPresets = [
  { value: "", label: "Untimed" },
  { value: "45", label: "45m" },
  { value: "60", label: "60m" },
  { value: "75", label: "75m" },
  { value: "90", label: "90m" },
  { value: "120", label: "120m" },
];

export function GuestPractice({
  course, exams, drills = [], calculationDocuments = [], objectives, formulaPages, pointsPerQuestion, customOnly,
  correctionsUnavailable, hasPremade, practicePdf, initialAttempt, initialQuestion, initialSection,
}: {
  course: string; exams: Record<string, Question[]>; drills?: Question[]; calculationDocuments?: { id: string; title: string }[];
  objectives: Objective[]; formulaPages: Record<string, number>; pointsPerQuestion?: number; customOnly?: boolean;
  correctionsUnavailable: boolean; hasPremade: boolean; practicePdf?: string;
  initialAttempt?: string; initialQuestion?: string; initialSection: Section;
}) {
  const versions = useMemo(() => Object.keys(exams), [exams]);
  const currentBanks = correctionsUnavailable ? undefined : exams;
  const [version, setVersion] = useState(versions[0] ?? "");
  const [mode, setMode] = useState<"exam" | "study">("exam");
  const [minutes, setMinutes] = useState("");
  const [focus, setFocus] = useState("mixed");
  const [calculationFocus, setCalculationFocus] = useState("mixed");
  const [filter, setFilter] = useState<ReviewFilter>("all");
  const [visibleReviewCount, setVisibleReviewCount] = useState(10);
  const [onlyUnpracticed, setOnlyUnpracticed] = useState(false);
  const [section, setSection] = useState<Section>(initialSection);
  const [selectedId, setSelectedId] = useState(initialAttempt ?? "");
  const [selectedQuestion, setSelectedQuestion] = useState(initialQuestion ?? "");
  const [history, setHistory] = useState<GuestAttemptSummary[]>([]);
  const [reviewItems, setReviewItems] = useState<GuestReviewItem[]>([]);
  const [contexts, setContexts] = useState<GuestTutorAttemptContext[]>([]);
  const [staleReviewCount, setStaleReviewCount] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const updateLocation = useCallback((nextSection: Section, attemptId?: string, questionId?: string) => {
    const url = new URL(window.location.href);
    url.searchParams.delete("question");
    url.searchParams.delete("focus");
    url.searchParams.delete("tool");
    if (attemptId) {
      url.searchParams.set("view", "practice");
      url.searchParams.set("attempt", attemptId);
      if (questionId) url.searchParams.set("question", questionId);
      else url.searchParams.delete("question");
    } else if (nextSection === "review") {
      url.searchParams.set("view", "review");
      url.searchParams.delete("attempt");
    } else {
      url.searchParams.set("view", "practice");
      url.searchParams.delete("attempt");
      url.searchParams.set("tool", nextSection);
    }
    window.history.pushState({}, "", url);
  }, []);

  const openAttempt = useCallback((id: string, questionId?: string) => {
    setSelectedQuestion(questionId ?? "");
    setSelectedId(id);
    const url = courseLink(course) + "?view=practice&attempt=" + encodeURIComponent(id) +
      (questionId ? "&question=" + encodeURIComponent(questionId) : "");
    location.assign(url);
  }, [course]);

  const chooseSection = useCallback((next: Section) => {
    setSelectedQuestion("");
    setSelectedId("");
    setSection(next);
    updateLocation(next);
  }, [updateLocation]);

  useEffect(() => {
    const restore = () => {
      const params = new URLSearchParams(window.location.search);
      setSelectedId(params.get("attempt") ?? "");
      setSelectedQuestion(params.get("question") ?? "");
      const tool = params.get("tool");
      setSection(params.get("view") === "review" ? "review" :
        tool === "ai" || tool === "drills" || tool === "premade" ? tool : customOnly || !hasPremade ? "ai" : "premade");
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [customOnly, hasPremade]);

  const refresh = useCallback(async () => {
    try {
      const [attempts, review, attemptContexts] = await Promise.all([
        listGuestAttempts(course, currentBanks),
        listGuestReview(course, currentBanks),
        listGuestTutorAttemptContexts(course, objectives, currentBanks),
      ]);
      setHistory(attempts);
      setReviewItems(review.items);
      setStaleReviewCount(review.staleCount);
      setContexts(attemptContexts);
      setError("");
    } catch { setError("Browser storage is unavailable. Guest practice cannot be saved in this browser."); }
  }, [course, currentBanks, objectives]);
  useEffect(() => { const timer = window.setTimeout(() => void refresh(), 0); return () => window.clearTimeout(timer); }, [refresh]);

  const openExam = async () => {
    if (!version || busy || correctionsUnavailable) return;
    setBusy(true); setError("");
    try {
      const item = await startGuestAttempt(course, version, exams[version] ?? [], mode, minutes ? Number(minutes) : undefined);
      openAttempt(item.id);
      await refresh();
    } catch { setError("Browser storage is unavailable or full. The attempt could not be started."); }
    finally { setBusy(false); }
  };

  const launchAIExam = useCallback(async (title: string, questions: Question[], settings: CustomSettings, guestAIId: string) => {
    if (busy) return;
    setBusy(true); setError("");
    try {
      const item = await startGuestAIExam(course, title, questions, settings.mode, settings.minutes, guestAIId);
      openAttempt(item.id);
      await refresh();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "The generated exam could not be started in this browser."); }
    finally { setBusy(false); }
  }, [busy, course, openAttempt, refresh]);

  const makeDrill = async (questions: Question[], title: string, drillType: "catalog" | "calculation" = "catalog") => {
    if (!questions.length || busy) return;
    setBusy(true); setError("");
    try {
      const item = await startGuestDrill(course, title, questions, drillType);
      openAttempt(item.id);
      await refresh();
    } catch { setError("Browser storage is unavailable or full. The drill could not be started."); }
    finally { setBusy(false); }
  };
  const startQuickDrill = () => {
    const selected = selectGuestDrillQuestions(exams, drills, objectives, focus, reviewItems);
    void makeDrill(selected, focus === "mixed" ? "Quick drill · Mixed practice" : "Quick drill · " + (objectives.find(({ id }) => id === focus)?.title ?? focus));
  };
  const startCalculationDrill = () => {
    const questions = calculationDrill(course, { documents: calculationDocuments, objectives }, calculationFocus, []);
    void makeDrill(questions, "Calculation drill · " + (calculationFocus === "mixed" ? "Mixed calculations" : calculationFocus), "calculation");
  };
  const hasCalculationDrills = eligibleTemplates(course, objectives).length > 0;
  const filteredReview = reviewItems.filter(({ missed, flagged }) => filter === "all" || (filter === "missed" ? missed : flagged));
  const visibleReview = filteredReview.slice(0, visibleReviewCount);
  const flaggedCount = reviewItems.filter(({ flagged }) => flagged).length;
  const missedCount = reviewItems.filter(({ missed }) => missed).length;
  const objectiveCoverage = useMemo(() => {
    const totals = new Map<string, { answered: number; correct: number }>();
    for (const ctx of contexts) {
      for (const entry of ctx.objectives) {
        const current = totals.get(entry.id) ?? { answered: 0, correct: 0 };
        current.answered += entry.total;
        current.correct += entry.correct;
        totals.set(entry.id, current);
      }
    }
    const drillableIds = new Set(
      [...(correctionsUnavailable ? [] : Object.values(exams).flat()), ...drills].flatMap((question) => question.objectiveIds),
    );
    return objectives.map((objective) => {
      const stats = totals.get(objective.id) ?? { answered: 0, correct: 0 };
      return { ...objective, ...stats, drillAvailable: drillableIds.has(objective.id) };
    });
  }, [contexts, correctionsUnavailable, drills, exams, objectives]);
  const objectivesShown = objectiveCoverage.filter((item) => !onlyUnpracticed || item.answered === 0);
  const practicedObjectives = objectiveCoverage.filter((item) => item.answered > 0).length;
  const practicedPct = objectiveCoverage.length ? Math.round((practicedObjectives / objectiveCoverage.length) * 100) : 0;
  const objectiveTopics = [...new Set(objectivesShown.map((item) => item.topic))];

  const transport = useMemo<GuestExamTransport | undefined>(() => selectedId ? {
    load: async () => {
      const attempt = await getGuestAttempt(course, selectedId, objectives, currentBanks, correctionsUnavailable);
      if (!attempt) throw new Error("This saved guest attempt is unavailable in this browser.");
      return attempt;
    },
    mutate: async (body: Record<string, unknown>) => {
      const qid = typeof body.qid === "string" ? body.qid : undefined;
      const attempt = await updateGuestAttempt(course, selectedId, {
        qid,
        ...(body.answer !== undefined ? { answer: body.answer as Attempt["answers"][string] } : {}),
        ...(typeof body.flagged === "boolean" ? { flagged: body.flagged } : {}),
        ...(typeof body.cursor === "number" ? { cursor: body.cursor } : {}),
        ...(body.check === true ? { check: true } : {}),
        ...(body.action === "submit" ? { submit: true } : {}),
        ...(body.finalSync === true ? { finalSync: true } : {}),
      }, objectives, correctionsUnavailable);
      if (!attempt) throw new Error("This saved guest attempt is unavailable in this browser.");
      void refresh();
      return attempt;
    },
    reportQuestion: async ({ qid, category }) => {
      const source = await guestQuestionReportSource(course, selectedId, qid);
      if (!source) throw new Error("This saved question is no longer available in this browser.");
      return readData<{ id: string; status: string; detail: string | null }>(await fetch(courseApi(course) + "/guest-ai", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "report-question", category, attemptId: selectedId, source }),
        cache: "no-store",
      }));
    },
  } : undefined, [course, currentBanks, correctionsUnavailable, objectives, refresh, selectedId]);

  if (selectedId && transport) return <Exam key={selectedId} course={course} id={selectedId} initialQuestion={selectedQuestion || undefined}
    formulaPages={formulaPages} pointsPerQuestion={pointsPerQuestion} guestTransport={transport} />;

  return <div className="workspace">
    {section !== "review" && <PracticeChoices selected={section} onSelect={chooseSection} hasPremade={hasPremade} hasDrills />}
    {error && <Notice error>{error}</Notice>}
    {section === "premade" &&
      <section className="panel practice-primary guest-primary" aria-labelledby="guest-practice-title">
        <div className="panel-heading"><ClipboardList size={20} aria-hidden="true" /><h2 id="guest-practice-title">Premade practice exam</h2></div>
        {correctionsUnavailable ? <Notice error>Exam corrections are temporarily unavailable. Your saved work is still here.{" "}
          <button className="inline-action" type="button" onClick={() => location.reload()}>Try again</button>
          {practicePdf && <> · <a href={practicePdf} className="text-link" target="_blank" rel="noreferrer">Open practice PDF</a></>}
        </Notice> : !versions.length ? <Notice>No premade exams are available for this course yet.</Notice> : <div className="form-stack">
          <fieldset>
            <legend>Exam version</legend>
            <div className="version-grid">
              {versions.map((item) => {
                const active = version === item;
                const qCount = exams[item]?.length ?? 0;
                return (
                  <label className="version-card" key={item}>
                    <input type="radio" name="guest-version" checked={active} onChange={() => setVersion(item)} />
                    <span>
                      <span className="version-card-title">{item}</span>
                      <span className="version-card-meta">{qCount} questions</span>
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
            <button className="button primary" type="button" disabled={busy} onClick={() => void openExam()}>
              {busy ? "Starting…" : `Start ${version || "practice exam"}`}
              <ArrowRight size={16} aria-hidden="true" />
            </button>
          </div>
        </div>}
      </section>}

    {section !== "review" && <div className="ai-workspace" hidden={section !== "ai"}>
      <GuestAIExams course={course} objectives={objectives} customOnly={customOnly} onLaunch={launchAIExam}
        onPremade={hasPremade ? () => chooseSection("premade") : undefined} />
    </div>}

    {(section === "premade" || section === "ai") &&
      <AttemptHistory attempts={history} open={openAttempt} />
    }

    {section === "drills" && <>
      <section className="panel" aria-labelledby="guest-drill-title">
        <div className="panel-heading"><RotateCcw size={20} aria-hidden="true" /><h2 id="guest-drill-title">Quick drills</h2></div>
        <p>Practice up to 10 questions with immediate feedback. Recently missed questions appear first.</p>
        <div className="form-stack">
          <label className="field">What to practice<select value={focus} onChange={(event) => setFocus(event.target.value)}>
            <option value="mixed">Mixed practice</option>
            {[...new Set(objectives.map(({ topic }) => topic))].map((topic) => <optgroup key={topic} label={topic}>
              <option value={topic}>All {topic}</option>
              {objectives.filter((item) => item.topic === topic).map((item) => <option key={item.id} value={item.id}>{item.id} · {item.title}</option>)}
            </optgroup>)}
          </select></label>
          <button className="button primary" type="button" disabled={busy} onClick={startQuickDrill}>{busy ? "Starting…" : "Start quick drill"}</button>
        </div>
        {hasCalculationDrills && <div className="calculation-drill" aria-labelledby="guest-calculation-title">
          <h3 id="guest-calculation-title">Practice calculations</h3>
          <p>Three written problems with fresh values and immediate feedback.</p>
          <label className="field narrow">Calculation topic<select value={calculationFocus} onChange={(event) => setCalculationFocus(event.target.value)}>
            <option value="mixed">Mixed calculations</option>
            {[...new Set(objectives.map(({ topic }) => topic))].filter((topic) => eligibleTemplates(course, objectives.filter((item) => item.topic === topic)).length > 0)
              .map((topic) => <option key={topic} value={topic}>{topic}</option>)}
          </select></label>
          <button className="button secondary" type="button" disabled={busy} onClick={startCalculationDrill}>{busy ? "Starting…" : "Start calculation drill"}</button>
        </div>}
      </section>
      <AttemptHistory attempts={history.filter(({ kind }) => kind === "drill")} open={openAttempt} />
    </>}

    {section === "review" && <>
      <section className="review-overview" aria-label="Guest review summary">
        <div className="review-stat-card">
          <div className="review-stat-top">
            <span>Flagged questions</span>
            <span className="review-stat-icon is-due" aria-hidden="true"><Bookmark size={16} /></span>
          </div>
          <strong>{flaggedCount}</strong>
          <span className="count">Saved in this browser</span>
        </div>
        <div className="review-stat-card">
          <div className="review-stat-top">
            <span>Missed questions</span>
            <span className="review-stat-icon is-missed" aria-hidden="true"><AlertCircle size={16} /></span>
          </div>
          <strong>{missedCount}</strong>
          <span className="count">{reviewItems.length} in review queue</span>
        </div>
        <div className="review-stat-card">
          <div className="review-stat-top">
            <span>Objectives practiced</span>
            <span className="review-stat-icon is-good" aria-hidden="true"><Target size={16} /></span>
          </div>
          <strong>{practicedObjectives}<span> / {objectiveCoverage.length}</span></strong>
          <div className="progress-track" aria-hidden="true">
            <div className="progress-fill good" style={{ width: `${practicedPct}%` }} />
          </div>
        </div>
      </section>

      <section className="panel" aria-labelledby="guest-review-title">
        <div className="panel-split">
          <div>
            <h2 id="guest-review-title">Review queue</h2>
            <p>Missed and flagged questions from your completed attempts stay in this browser.</p>
          </div>
          {visibleReview.length > 0 && (
            <button className="button primary" type="button" disabled={busy}
              onClick={() => void makeDrill(visibleReview.slice(0, 10).map(({ question }) => question), "Review drill · " + filter)}>
              {busy ? "Starting…" : `Practice ${Math.min(10, visibleReview.length)} queued`}
            </button>
          )}
        </div>
        {staleReviewCount > 0 && <div style={{ marginTop: ".75rem" }}><Notice>{staleReviewCount} saved attempt{staleReviewCount === 1 ? " uses" : "s use"} an older question set and were left out.</Notice></div>}
        <div className="filter-chips" role="group" aria-label="Filter guest review questions">
          {([["all", "All"], ["missed", "Missed"], ["flagged", "Flagged"]] as const).map(([value, label]) =>
            <button type="button" className="filter-chip" key={value} aria-pressed={filter === value} onClick={() => { setFilter(value as ReviewFilter); setVisibleReviewCount(10); }}>
              {label} · {value === "all" ? reviewItems.length : reviewItems.filter((item) => value === "missed" ? item.missed : item.flagged).length}
            </button>)}
        </div>
        {visibleReview.length ? <>
          <ul className="content-list">{visibleReview.map((item, index) => <li className="review-row" key={item.question.id} data-review-index={index} tabIndex={-1}>
            <div className="review-row-main">
              <div className="review-meta">
                {item.missed
                  ? <span className="status-tag missed"><AlertCircle size={12} aria-hidden="true" />Missed</span>
                  : <span className="status-tag correct"><CheckCircle2 size={12} aria-hidden="true" />Correct</span>}
                {item.flagged && <span className="status-tag flagged"><Bookmark size={12} aria-hidden="true" />Flagged</span>}
                <span>Question {item.question.number}</span>
              </div>
              <strong className="review-stem">{item.question.stem}</strong>
            </div>
            <div className="review-row-actions">
              <button type="button" className="button secondary small" onClick={() => openAttempt(item.attemptId, item.question.id)}>Review answer</button>
              {item.missed && <a className="icon-button" title="Explain this miss"
                aria-label={"Explain this miss: " + item.question.stem.slice(0, 100)}
                href={courseLink(course) + "?view=" + (customOnly ? "ask" : "tutor") + "&attempt=" + encodeURIComponent(item.attemptId) + "&question=" + encodeURIComponent(item.question.id)}>
                <MessageCircle size={16} aria-hidden="true" />
              </a>}
            </div>
          </li>)}</ul>
          {filteredReview.length > visibleReviewCount && <button className="button secondary small" style={{ marginTop: ".75rem" }} type="button" onClick={() => {
            const next = visibleReviewCount;
            setVisibleReviewCount((count) => Math.min(filteredReview.length, count + 10));
            requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-review-index="' + next + '"]')?.focus());
          }}>Show {Math.min(10, filteredReview.length - visibleReviewCount)} more questions</button>}
        </> : <div className="empty"><h3>Nothing waiting for review</h3><p>Complete an exam or flag a question to build your review queue.</p><a className="text-link" href={courseLink(course)}>Start practice</a></div>}
      </section>

      <div className="review-lower-grid">
        {objectiveCoverage.length > 0 && <section className="panel" aria-labelledby="guest-objectives-title">
          <div className="panel-split">
            <div>
              <h2 id="guest-objectives-title">Objectives mastery</h2>
              <p>{practicedObjectives} of {objectiveCoverage.length} objectives practiced</p>
            </div>
          </div>
          <div className="filter-chips" role="group" aria-label="Filter objectives">
            <button type="button" className="filter-chip" aria-pressed={!onlyUnpracticed} onClick={() => setOnlyUnpracticed(false)}>All</button>
            <button type="button" className="filter-chip" aria-pressed={onlyUnpracticed} onClick={() => setOnlyUnpracticed(true)}>Unpracticed</button>
          </div>
          {!objectiveTopics.length && <p className="muted">You’ve practiced every objective.</p>}
          <div>
            {objectiveTopics.map((topic, index) => {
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
                      {item.drillAvailable && <button className="button secondary small" type="button" disabled={busy}
                        onClick={() => void makeDrill(selectGuestDrillQuestions(exams, drills, objectives, item.id, reviewItems), "Quick drill · " + item.title)}>Practice</button>}
                    </li>)}
                  </ul>
                </details>
              );
            })}
          </div>
        </section>}

        <AttemptHistory title="Attempt history" attempts={history} open={openAttempt} inGrid />
      </div>
    </>}
  </div>;
}

function AttemptHistory({ attempts, open, title = "Recent attempts", inGrid = false }: {
  attempts: GuestAttemptSummary[]; open: (id: string) => void; title?: string; inGrid?: boolean;
}) {
  return <section className="ledger-section" style={inGrid ? { marginTop: 0 } : undefined} aria-labelledby="guest-history-title">
    <div className="ledger-heading">
      <div className="ledger-heading-title">
        <h2 id="guest-history-title">{title}</h2>
        {attempts.length > 0 && <span className="meta-pill">{attempts.length}</span>}
      </div>
      <span className="count">Saved in this browser</span>
    </div>
    {attempts.length ? <ul className="content-list">{attempts.map((item) => {
      const pct = item.submittedAt && item.total ? Math.round(((item.score ?? 0) / item.total) * 100) : null;
      const tone = pct === null ? "" : pct >= 80 ? "correct" : pct >= 60 ? "missed" : "danger";
      return <li className="content-row" key={item.id}>
        <div>
          <strong>{item.title}</strong>
          <p>{item.needsRefresh ? "This question set was updated — start a fresh attempt." : item.submittedAt ? `${item.score ?? 0}/${item.total} correct` : `${item.answered}/${item.total} answered`}</p>
        </div>
        <div className="button-row" style={{ flex: "none" }}>
          {pct !== null && !item.needsRefresh && <span className={"status-tag " + tone}>{pct}%</span>}
          <button className="button secondary small" type="button" disabled={item.needsRefresh} onClick={() => open(item.id)}>
            {item.needsRefresh ? "Outdated" : item.submittedAt ? "Results" : "Resume"}
          </button>
        </div>
      </li>;
    })}</ul> : <p className="muted ledger-empty">No attempts saved in this browser yet.</p>}
  </section>;
}
