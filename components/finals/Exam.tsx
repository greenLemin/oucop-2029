"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Bookmark,
  CheckCircle2,
  ChevronDown,
  Clock3,
  FileText,
  MessageCircle,
  X,
  XCircle,
} from "lucide-react";
import { courseLink, sourceLink } from "@/lib/finals/links";
import { answerComplete, sameAnswer, writtenValues } from "@/lib/finals/answers";
import { choices } from "@/lib/finals/types";
import type { Answer, Attempt, QuestionReview } from "@/lib/finals/types";
import { attemptLink, getData, messageFrom, postData } from "./client";
import { GuestQuestionReport, QuestionReport } from "./QuestionReport";
import { Notice, SourceLinks } from "./Shared";

type Draft = { qid: string; values: Record<string, string> };
type Changes = { finalSync?: boolean; qid?: string; answer?: Answer; cursor?: number; flagged?: boolean; check?: boolean };
export type GuestExamTransport = {
  load: (signal?: AbortSignal) => Promise<Attempt>;
  mutate: (body: Record<string, unknown>) => Promise<Attempt>;
  reportQuestion: (body: { qid: string; category: string }) => Promise<{ id: string; status: string; detail: string | null }>;
};

export function Exam({ customOnly, course, id, initialQuestion, formulaPages, pointsPerQuestion, guestTransport }: {
  customOnly?: boolean; course: string; id: string; initialQuestion?: string; formulaPages: Record<string, number>; pointsPerQuestion?: number; guestTransport?: GuestExamTransport;
}) {
  const [attempt, setAttempt] = useState<Attempt>();
  const [index, setIndex] = useState(0);
  const [now, setNow] = useState(0);
  const [pending, setPending] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [saveStatus, setSaveStatus] = useState("");
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [onlyMissed, setOnlyMissed] = useState(false);
  const lock = useRef(false);
  const [destination, setDestination] = useState<string>();
  const leaving = useRef(false);
  const retryId = useRef<string | undefined>(undefined);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState("");
  const [flagBusy, setFlagBusy] = useState(false);
  const [flagError, setFlagError] = useState("");
  const [serverClock, setServerClock] = useState({ time: 0, received: 0 });
  const finalSyncDraft = useRef<Draft | undefined>(undefined);
  const syncClock = (data: Attempt) => { const received = performance.now(); setServerClock({ time: data.serverTime, received }); setNow(received); };
  const heading = useRef<HTMLHeadingElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const navigator = useRef<HTMLDetailsElement>(null);
  const [draft, setDraft] = useState<Draft>();
  const triedDraft = useRef<Draft | undefined>(undefined);
  const deadline = attempt?.deadline;
  const submittedAt = attempt?.submittedAt;
  const gradingDeferred = Boolean(attempt?.gradingDeferred);
  const serverNow = serverClock.time + Math.max(0, now - serverClock.received);
  const seconds = deadline ? Math.max(0, Math.ceil((deadline - serverNow) / 1000)) : undefined;
  const expired = seconds === 0 && !submittedAt;

  useEffect(() => {
    const controller = new AbortController();
    void (guestTransport ? guestTransport.load(controller.signal) : getData<Attempt>(course, { view: "attempt", id }, controller.signal)).then((data) => {
      const initial = data.questions.findIndex((question) => question.id === initialQuestion);
      syncClock(data);
      setAttempt(data);
      setIndex(initial >= 0 ? initial : data.submittedAt ? 0 : data.cursor);
    }).catch((cause) => { if (!controller.signal.aborted) setError(messageFrom(cause)); });
    return () => controller.abort();
  }, [course, id, initialQuestion, reload, guestTransport]);

  const mutate = useCallback((body: Record<string, unknown>, signal?: AbortSignal) => guestTransport
    ? guestTransport.mutate(body) : postData<Attempt>(course, body, signal), [course, guestTransport]);

  useEffect(() => {
    if (!attempt?.deadline || attempt.submittedAt) return;
    const timer = window.setInterval(() => setNow(performance.now()), 250);
    return () => window.clearInterval(timer);
  }, [attempt?.deadline, attempt?.submittedAt]);

  useEffect(() => {
    const compact = window.matchMedia("(max-width: 54rem)");
    const syncNavigator = () => {
      if (navigator.current) navigator.current.open = !compact.matches;
    };
    syncNavigator();
    compact.addEventListener("change", syncNavigator);
    return () => compact.removeEventListener("change", syncNavigator);
  }, [attempt]);

  const save = useCallback(async (changes: Changes) => {
    if (lock.current || !attempt || attempt.submittedAt) return false;
    lock.current = true;
    setPending(true);
    setError("");
    setSaveStatus("Saving…");
    try {
      const next = await mutate({ action: "save", id, revision: attempt.revision, ...changes },
        changes.finalSync ? AbortSignal.timeout(10_000) : undefined);
      syncClock(next);
      setAttempt(next);
      const qid = typeof changes.qid === "string" ? changes.qid : "";
      const mismatch = changes.answer !== undefined && !sameAnswer(next.answers[qid], changes.answer) ||
        changes.flagged !== undefined && next.flags.includes(qid) !== changes.flagged ||
        changes.check && !next.feedback[qid] ||
        changes.cursor !== undefined && next.cursor !== changes.cursor;
      if (next.submittedAt && mismatch && changes.answer !== undefined) {
        setDraft(undefined);
        throw new Error("Your last answer did not sync before time ended. The result uses your saved answers.");
      }
      if (mismatch && !next.submittedAt) throw new Error(next.deadline && next.deadline <= next.serverTime
        ? "Time ended before this change could be saved."
        : "This attempt changed on another device. Your latest saved progress is shown. Try your action again.");
      if (changes.answer !== undefined) {
        setDraft((current) => current?.qid === qid && sameAnswer(next.answers[qid], writtenValues(current.values)) ? undefined : current);
      }
      if (typeof changes.cursor === "number") {
        setIndex(next.cursor);
        requestAnimationFrame(() => heading.current?.focus());
      }
      setSaveStatus("Saved");
      return !mismatch;
    } catch (cause) {
      setSaveStatus("");
      setError(messageFrom(cause));
      return false;
    } finally {
      lock.current = false;
      setPending(false);
    }
  }, [attempt, id, mutate]);

  useEffect(() => {
    if (!draft || pending || submittedAt || expired || triedDraft.current === draft) return;
    const estimatedNow = serverClock.time + Math.max(0, performance.now() - serverClock.received);
    const nearDeadline = Boolean(deadline && deadline - estimatedNow < 1500);
    const timer = window.setTimeout(() => {
      if (lock.current) return;
      triedDraft.current = draft;
      void save({ qid: draft.qid, answer: writtenValues(draft.values), ...(nearDeadline ? { finalSync: true } : {}) });
    }, nearDeadline ? 0 : 650);
    return () => window.clearTimeout(timer);
  }, [draft, pending, submittedAt, expired, deadline, serverClock, save]);

  const submit = useCallback(async () => {
    if (lock.current || !attempt || attempt.submittedAt || gradingDeferred) return;
    lock.current = true;
    setPending(true);
    setError("");
    setSubmitting(true);
    dialog.current?.close();
    try {
      let latest = attempt;
      if (draft) {
        const answer = writtenValues(draft.values);
        latest = await mutate({ action: "save", id, revision: attempt.revision, qid: draft.qid, answer, finalSync: true });
        setAttempt(latest);
        if (!sameAnswer(latest.answers[draft.qid], answer)) {
          if (!latest.submittedAt) throw new Error("Your written answers could not be saved. Try submitting again.");
          setError("Your last answer did not sync before time ended. The result uses your saved answers.");
        }
      }
      const next = latest.submittedAt ? latest : await mutate({ action: "submit", id, revision: latest.revision });
      syncClock(next);
      setAttempt(next);
      if (!next.submittedAt) throw new Error("The attempt changed while submitting. Submit again to grade the latest saved answers.");
      setSaveStatus("");
      setIndex(0);
      setDraft(undefined);
      requestAnimationFrame(() => heading.current?.focus());
    } catch (cause) { setError(messageFrom(cause)); }
    finally { lock.current = false; setPending(false); setSubmitting(false); }
  }, [attempt, id, draft, mutate, gradingDeferred]);

  useEffect(() => {
    if (!expired || pending || gradingDeferred && (!draft || finalSyncDraft.current === draft)) return;
    const controller = new AbortController();
    let inFlight = false;
    const finish = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        if (draft && finalSyncDraft.current !== draft) {
          finalSyncDraft.current = draft;
          await save({ finalSync: true, qid: draft.qid, answer: writtenValues(draft.values) });
          return;
        }
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
        const latest = await (guestTransport ? guestTransport.load(signal) : getData<Attempt>(course, { view: "attempt", id }, signal));
        if (controller.signal.aborted) return;
        if (latest.submittedAt) {
          setAttempt(latest);
          if (draft && !sameAnswer(latest.answers[draft.qid], writtenValues(draft.values)))
            setError("Your last answer did not sync before time ended. The result uses your saved answers.");
          setDraft(undefined);
          dialog.current?.close();
          requestAnimationFrame(() => heading.current?.focus());
        }
      } catch (cause) {
        if (!controller.signal.aborted) setError(messageFrom(cause));
      } finally { inFlight = false; }
    };
    const timer = gradingDeferred ? undefined : window.setInterval(() => void finish(), 500);
    void finish();
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [expired, pending, draft, save, course, id, guestTransport, gradingDeferred]);

  const dirty = Boolean(draft && attempt && !attempt.submittedAt &&
    !sameAnswer(attempt.answers[draft.qid], writtenValues(draft.values)));

  async function retryCorrections() {
    if (pending || lock.current) return;
    if (dirty && draft && !expired && !await save({ qid: draft.qid, answer: writtenValues(draft.values), finalSync: Boolean(deadline) })) return;
    leaving.current = true;
    location.reload();
  }

  useEffect(() => {
    if (!dirty || !attempt) return;
    function guard(event: BeforeUnloadEvent) {
      if (!leaving.current) event.preventDefault();
    }
    function intercept(event: MouseEvent) {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
      if (!(anchor instanceof HTMLAnchorElement) || anchor.download || (anchor.target && anchor.target !== "_self")) return;
      const url = new URL(anchor.href);
      if (url.origin !== location.origin || (url.pathname === location.pathname && url.search === location.search)) return;
      event.preventDefault();
      setDestination(url.href);
    }
    window.addEventListener("beforeunload", guard);
    document.addEventListener("click", intercept, true);
    return () => {
      window.removeEventListener("beforeunload", guard);
      document.removeEventListener("click", intercept, true);
    };
  }, [dirty, attempt]);

  useEffect(() => {
    if (!destination || pending || lock.current) return;
    if (!dirty || !draft) {
      leaving.current = true;
      location.assign(destination);
      return;
    }
    if (expired) {
      return;
    }
    // This effect resumes navigation only after the pending draft has been saved.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void save({ qid: draft.qid, answer: writtenValues(draft.values), finalSync: Boolean(deadline) }).then((saved) => {
      if (!saved) setDestination(undefined);
    });
  }, [destination, pending, dirty, draft, expired, deadline, save]);

  async function updateReviewFlag(questionId: string, flagged: boolean) {
    if (flagBusy) return;
    setFlagBusy(true);
    setFlagError("");
    try {
      if (guestTransport) setAttempt(await guestTransport.mutate({ action: "save", qid: questionId, flagged }));
      else {
        const next = await postData<{ flagged: boolean }>(course, { action: "review-flag", attemptId: id, qid: questionId, flagged });
        setAttempt((current) => current && ({
          ...current,
          flags: next.flagged
            ? [...new Set([...current.flags, questionId])] : current.flags.filter((value) => value !== questionId),
        }));
      }
    } catch (cause) {
      setFlagError(messageFrom(cause));
    } finally {
      setFlagBusy(false);
    }
  }

  async function retryMisses() {
    if (guestTransport) return;
    if (retrying) return;
    setRetrying(true);
    setRetryError("");
    try {
      const next = await postData<Attempt>(course, {
        action: "start", id: retryId.current ??= crypto.randomUUID(), mode: "study", sourceAttemptId: id,
      });
      location.assign(attemptLink(course, next.id));
    } catch (cause) {
      setRetryError(messageFrom(cause));
      setRetrying(false);
    }
  }

  if (!attempt) return <div className="workspace">
    {error ? <><Notice error>{error}</Notice><button className="button secondary small" type="button" onClick={() => { setError(""); setReload((n) => n + 1); }}>Retry</button></> : <Notice>Opening your practice session…</Notice>}
    <a className="text-link" href={courseLink(course)}>Back to practice</a>
  </div>;

  const submitted = attempt.submittedAt !== null;
  const current = attempt.questions[index];
  const scoreMultiplier = attempt.version && attempt.questions[0]?.id.startsWith("health-v") ? (pointsPerQuestion ?? 1) : 1;
  const review = attempt.feedback[current.id];
  const saved = attempt.answers[current.id];
  const written = draft?.qid === current.id ? draft.values : typeof saved === "object" ? saved : {};
  const draftChanges: Changes = draft?.qid === current.id ? { qid: current.id, answer: writtenValues(written) } : {};
  const answered = attempt.answered + (draftChanges.answer === undefined ? 0 :
    Number(answerComplete(current, draftChanges.answer)) - Number(answerComplete(current, saved)));
  const isExam = attempt.kind ? attempt.kind !== "drill" : Boolean(attempt.version || attempt.customExamId);
  const formulaPage = attempt.version ? formulaPages[attempt.version] : undefined;
  const missed = attempt.questions.filter((item) => attempt.feedback[item.id] && !attempt.feedback[item.id].correct);
  const shown = onlyMissed && submitted ? missed : attempt.questions;
  const jump = (at: number) => {
    if (!submitted) void save({ ...draftChanges, cursor: at });
    else {
      setIndex(at);
      requestAnimationFrame(() => heading.current?.focus());
    }
  };
  const activeIndex = shown.findIndex((q) => q.id === current.id);
  const jumpTo = (offset: number) => {
    const question = shown[activeIndex + offset];
    if (question) jump(attempt.questions.findIndex(({ id: key }) => key === question.id));
  };
  const guest = Boolean(guestTransport);
  const tutorView = guest || customOnly ? "ask" : "tutor";
  const tutor = courseLink(course) + "?view=" + tutorView + "&attempt=" + encodeURIComponent(attempt.id);
  const isFlagged = attempt.flags.includes(current.id);
  const progressPct = Math.min(100, Math.round(((index + 1) / Math.max(1, attempt.total)) * 100));
  const answeredPct = Math.min(100, Math.round((answered / Math.max(1, attempt.total)) * 100));

  const navigatorPanel = <details className="panel navigator" ref={navigator}>
    <summary>
      <span>Questions · {answered}/{attempt.total}</span>
      <ChevronDown size={16} className="accordion-chevron" aria-hidden="true" />
    </summary>
    {!submitted && (
      <>
        <p>{answered} of {attempt.total} answered</p>
        <div className="progress-track" style={{ marginTop: ".45rem" }} role="progressbar" aria-label="Questions answered" aria-valuenow={answered} aria-valuemin={0} aria-valuemax={attempt.total}>
          <div className="progress-fill" style={{ width: `${answeredPct}%` }} />
        </div>
      </>
    )}
    {submitted && missed.length > 0 && <label className="check-label"><input type="checkbox" checked={onlyMissed} onChange={(event) => {
      const on = event.target.checked;
      setOnlyMissed(on);
      if (on && !missed.some((q) => q.id === current.id)) jump(attempt.questions.findIndex((q) => q.id === missed[0].id));
    }} /> Missed only ({missed.length})</label>}
    <div className="question-numbers-scroll">
      <div className="question-numbers">{shown.map((question) => {
        const at = attempt.questions.findIndex(({ id: key }) => key === question.id);
        const result = attempt.feedback[question.id];
        const state = submitted ? result.correct ? "correct" : "missed" : answerComplete(question, attempt.answers[question.id]) ? "answered" : attempt.answers[question.id] ? "partly answered" : "unanswered";
        const flagged = attempt.flags.includes(question.id);
        return <button key={question.id} type="button" data-state={state} data-flagged={flagged} aria-current={at === index ? "step" : undefined}
          aria-label={"Question " + (at + 1) + ", " + state + (flagged ? ", flagged" : "")} disabled={pending || expired} onClick={() => jump(at)}>{at + 1}</button>;
      })}</div>
    </div>
    {!submitted && <button className="button secondary full" type="button" disabled={pending || expired || gradingDeferred} onClick={() => dialog.current?.showModal()}>Submit {isExam ? "exam" : "drill"}</button>}
  </details>;

  return <div className="workspace" style={{ marginTop: 0 }}>
    {!submitted ? (
      <div className="exam-status-bar" aria-label="Exam status">
        <div className="exam-status-row">
          <div className="exam-status-left">
            <strong style={{ fontSize: ".95rem" }}>{attempt.title}</strong>
            <span className="meta-pill">{attempt.mode === "study" ? "Study mode" : "Exam mode"}</span>
          </div>
          <div className="exam-status-right">
            <span className="save-pill" role="status">
              <span className={"save-dot" + (pending ? " is-saving" : "")} aria-hidden="true" />
              {expired ? (gradingDeferred ? "Time ended · Saved" : "Finishing…") : saveStatus || "Saved"}
            </span>
            {seconds !== undefined && (
              <span className={seconds < 300 ? "timer urgent" : "timer"} role="timer" aria-label="Time remaining">
                <Clock3 size={14} aria-hidden="true" />
                {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
              </span>
            )}
            {formulaPage && attempt.version && (
              <a className="citation-pill" target="_blank" rel="noreferrer"
                href={sourceLink(course, { documentId: "practice-" + attempt.version.toLowerCase(), page: formulaPage, label: "" })}>
                <FileText size={13} aria-hidden="true" />
                Formula sheet
              </a>
            )}
            <button
              className="button secondary small exam-mobile-submit"
              type="button"
              disabled={pending || expired || gradingDeferred}
              onClick={() => dialog.current?.showModal()}
            >
              Submit {isExam ? "exam" : "drill"}
            </button>
          </div>
        </div>
        <div className="progress-track exam-top-progress" aria-hidden="true">
          <div className="progress-fill" style={{ width: `${progressPct}%` }} />
        </div>
      </div>
    ) : (
      <div className="panel-split">
        <div>
          <a className="back-link" href={courseLink(course) + "?view=practice"}><ArrowLeft size={14} aria-hidden="true" />All practice</a>
          <h2 style={{ marginTop: ".35rem" }}>Practice results</h2>
          <p>{attempt.title}</p>
        </div>
      </div>
    )}

    {gradingDeferred && <Notice error>{expired ? "Grading will resume when exam corrections are available." : "Keep working. Grading is paused while exam corrections are unavailable."}{" "}
      <button className="inline-action" type="button" disabled={pending} onClick={() => void retryCorrections()}>Try again</button></Notice>}
    {error && <Notice error>{error} {dirty && draft && !expired
      ? <button className="inline-action" type="button" disabled={pending} onClick={() =>
        void save({ qid: draft.qid, answer: writtenValues(draft.values), finalSync: Boolean(deadline) })}>Retry save</button>
      : <button className="inline-action" type="button" onClick={() => { setError(""); setReload((n) => n + 1); }}>Reload attempt</button>}</Notice>}
    {retryError && <Notice error>{retryError}</Notice>}
    {flagError && <Notice error>{flagError}</Notice>}

    {submitted && <section className="panel score-panel" aria-label="Score summary">
      <div className="score">
        <strong>{(attempt.score ?? 0) * scoreMultiplier}<span>/{attempt.total * scoreMultiplier}</span></strong>
        <p>{Math.round((attempt.score ?? 0) * 100 / attempt.total)}% correct</p>
      </div>
      <div className="score-actions">
        {!guest && missed.length > 0 && <button type="button" className="button primary" disabled={retrying} onClick={() => void retryMisses()}>
          {retrying ? "Opening drill…" : `Retry ${missed.length} missed`}
        </button>}
        {guest && <a className={missed.length ? "button primary" : "button secondary"} href={courseLink(course) + "?view=review"}>
          {missed.length ? "Review missed" : "Review queue"}
        </a>}
        {!guest && <a className={missed.length ? "button secondary" : "button primary"} href={courseLink(course) + "?view=review"}>Review queue</a>}
        <a className="button secondary" href={tutor + "&focus=plan"}>Study plan</a>
        {attempt.version && (!customOnly || scoreMultiplier > 1) && <a className="citation-pill" target="_blank" rel="noreferrer" href={sourceLink(course, { documentId: "practice-" + attempt.version.toLowerCase() + "-key", page: null, label: "" })}>
          <FileText size={13} aria-hidden="true" />
          Answer key PDF
        </a>}
      </div>
    </section>}

    <div className="exam-grid">
      {navigatorPanel}
      <section className="panel question-panel" aria-labelledby="question-heading">
        <div className="question-meta-row">
          <h3 id="question-heading" tabIndex={-1} ref={heading}>Question {index + 1} <span>of {attempt.total}</span></h3>
          {!submitted ? (
            <button className="button secondary small" aria-pressed={isFlagged} type="button" disabled={pending || expired}
              onClick={() => void save({ qid: current.id, ...draftChanges, flagged: !isFlagged })}>
              <Bookmark size={14} aria-hidden="true" />
              {isFlagged ? "Flagged" : "Flag"}
            </button>
          ) : (
            <button className="button secondary small" aria-pressed={isFlagged} type="button" disabled={flagBusy}
              onClick={() => void updateReviewFlag(current.id, !isFlagged)}>
              <Bookmark size={14} aria-hidden="true" />
              {isFlagged ? "Flagged" : "Flag"}
            </button>
          )}
        </div>

        {current.provenance === "general-knowledge" && <p className="notice" style={{ marginBottom: ".9rem" }}>General subject knowledge · Not verified against course slides.</p>}
        <QuestionStem text={current.stem} />
        {current.figures?.map(({ id: figureId, alt, documentId }) => <figure className="exam-figure" key={figureId}>
          {/* eslint-disable-next-line @next/next/no-img-element -- Figures are served from authenticated course assets. */}
          <img src={sourceLink(course, { documentId, page: null, label: "" }) + "?figure=" + encodeURIComponent(figureId)} alt={alt} />
        </figure>)}

        {current.fields?.length ? <fieldset className="form-stack written-answers">
          <legend>Enter your answers</legend>
          {current.fields.map((field) => <label className="field" key={field.id}>
            <span>{field.label}{field.unit ? " · " + field.unit : ""}{field.decimals !== undefined ? " · " + field.decimals + (field.decimals === 1 ? " decimal place" : " decimal places") : ""}</span>
            <input type="text" inputMode={field.decimals === undefined ? "text" : "decimal"} autoComplete="off" maxLength={140}
              disabled={submitted || expired || submitting || Boolean(review)} value={written[field.id] ?? ""}
              onChange={(event) => setDraft({ qid: current.id, values: { ...written, [field.id]: event.target.value } })} />
          </label>)}
        </fieldset> : <fieldset className="answers"><legend className="sr-only">Choose one answer</legend>
          {current.options.map((option, i) => {
            const letter = choices[i];
            const selected = attempt.answers[current.id] === letter;
            const isCorrectChoice = review?.answer === letter;
            const isWrongSelected = Boolean(review && selected && review.answer !== letter);
            const stateClass = isCorrectChoice ? " correct" : isWrongSelected ? " wrong" : selected && !review ? " selected" : "";
            return <label key={letter} className={"answer" + stateClass}>
              <input type="radio" name={"answer-" + current.id} value={letter} checked={selected}
                disabled={submitted || expired || pending || Boolean(review)} onChange={() => void save({ qid: current.id, answer: letter })} />
              <span className="answer-badge" aria-hidden="true">
                {letter}
              </span>
              <span
                className="answer-body"
                style={{
                  display: "flex",
                  alignItems: "baseline",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  gap: ".35rem .75rem",
                }}
              >
                <span style={{ flex: "1 1 14rem", minWidth: 0 }}>{option}</span>
                {isCorrectChoice && (
                  <span className="answer-note" style={{ marginTop: 0, flex: "none" }}>
                    <CheckCircle2 size={14} aria-hidden="true" />
                    Correct answer
                  </span>
                )}
                {isWrongSelected && (
                  <span className="answer-note" style={{ marginTop: 0, flex: "none" }}>
                    <XCircle size={14} aria-hidden="true" />
                    Your answer
                  </span>
                )}
              </span>
            </label>;
          })}
        </fieldset>}

        {attempt.mode === "study" && !review && !submitted && (
          <button className="button secondary check-button" type="button"
            disabled={!answerComplete(current, draftChanges.answer ?? saved) || pending || expired || gradingDeferred}
            onClick={() => void save({ qid: current.id, ...draftChanges, check: true })}>
            Check answer
          </button>
        )}
        <div className="sr-only" role="status">{review ? (review.correct ? "Correct answer." : "Incorrect answer.") : ""}</div>
        {review && <Feedback guest={guest} customOnly={customOnly} course={course} review={review} question={current.id}
          attempt={attempt.id} tutor={tutor + "&question=" + encodeURIComponent(current.id)}
          guestReport={guestTransport?.reportQuestion} />}

        <div className="question-controls">
          <button className="button secondary" type="button" disabled={activeIndex <= 0 || pending || expired} onClick={() => jumpTo(-1)}>
            <ArrowLeft size={15} aria-hidden="true" />
            Previous
          </button>
          <div className="question-controls-right">
            {activeIndex < shown.length - 1 && (
              <button className="button primary" type="button" disabled={pending || expired} onClick={() => jumpTo(1)}>
                Next question
                <ArrowRight size={15} aria-hidden="true" />
              </button>
            )}
            {!submitted && activeIndex === shown.length - 1 && (
              <button className="button primary" type="button" disabled={pending || expired || gradingDeferred} onClick={() => dialog.current?.showModal()}>
                Submit {isExam ? "exam" : "drill"}
              </button>
            )}
          </div>
        </div>
      </section>
    </div>

    {submitted && !!attempt.objectives.length && (() => {
      const topics = [...new Set(attempt.objectives.map((objective) => objective.topic || "General"))];
      return <section className="panel" aria-labelledby="performance-by-objective-title">
        <h2 id="performance-by-objective-title">Performance by objective</h2>
        <div className="topic-group-list">
          {topics.map((topic) => {
            const group = attempt.objectives.filter((objective) => (objective.topic || "General") === topic);
            const topicCorrect = group.reduce((sum, item) => sum + item.correct, 0);
            const topicTotal = group.reduce((sum, item) => sum + item.total, 0);
            const topicPct = topicTotal ? Math.round((topicCorrect / topicTotal) * 100) : 0;
            return <div className="topic-group" key={topic}>
              <div className="topic-group-head">
                <strong>{topic}</strong>
                <span className={"status-tag " + (topicPct >= 80 ? "correct" : topicPct >= 60 ? "missed" : "danger")}>
                  {topicCorrect}/{topicTotal} · {topicPct}%
                </span>
              </div>
              <ul className="content-list">
                {group.map((objective) => {
                  const objPct = objective.total ? Math.round((objective.correct / objective.total) * 100) : 0;
                  return <li className="content-row" key={objective.id}>
                    <div>
                      <strong>{objective.title}</strong>
                      <div className="progress-track" style={{ maxWidth: "18rem", marginTop: ".4rem" }} aria-hidden="true">
                        <div className="progress-fill good" style={{ width: `${objPct}%` }} />
                      </div>
                    </div>
                    <span className={"status-tag " + (objPct >= 80 ? "correct" : objPct >= 60 ? "missed" : "danger")}>
                      {objective.correct}/{objective.total} · {objPct}%
                    </span>
                  </li>;
                })}
              </ul>
            </div>;
          })}
        </div>
      </section>;
    })()}

    <dialog ref={dialog} className="app-dialog" aria-labelledby="finish-title" closedby="any"
      onClick={(event) => { if (event.target === event.currentTarget) event.currentTarget.close(); }}>
      <div className="app-dialog-head">
        <h2 id="finish-title">Submit {isExam ? "this exam" : "this drill"}?</h2>
        <button
          type="button"
          className="icon-button ghost"
          aria-label="Close dialog"
          onClick={() => dialog.current?.close()}
        >
          <X size={18} aria-hidden="true" />
        </button>
      </div>
      <div className="app-dialog-body">
        <p className="app-dialog-copy">
          {attempt.total - answered > 0
            ? `${attempt.total - answered} unanswered. You can keep working or grade your saved answers now.`
            : "All questions are answered and ready to grade."}
        </p>
        <div className="app-dialog-actions">
          <form method="dialog"><button className="button secondary" autoFocus>Keep working</button></form>
          <button className="button primary" type="button" disabled={pending || expired || gradingDeferred} onClick={() => void submit()}>
            Submit {isExam ? "exam" : "drill"}
          </button>
        </div>
      </div>
    </dialog>
  </div>;
}

function QuestionStem({ text }: { text: string }) {
  const blocks: { rows: string[]; table: boolean }[] = [];
  for (const line of text.split("\n")) {
    const table = / {2,}\| {2,}/.test(line);
    const previous = blocks.at(-1);
    if (previous?.table === table) previous.rows.push(line);
    else blocks.push({ rows: [line], table });
  }
  return <div className="question-stem">{blocks.map(({ rows, table }, index) => {
    if (!table) return <p key={index}>{rows.join("\n")}</p>;
    const [head, ...body] = rows.map((row) => row.split(/ {2,}\| {2,}/).map((cell) => cell.trim()));
    if (!body.length || body.some((row) => row.length !== head.length))
      return <pre className="question-table" key={index} tabIndex={0}>{rows.join("\n")}</pre>;
    const units = body[0].every((cell) => !cell || /^\(.+\)$/.test(cell)) ? body.shift() : undefined;
    return <div className="question-table" role="region" tabIndex={0} aria-label="Question data table" key={index}>
      <table><caption className="sr-only">Question data</caption>
        <thead><tr>{head.map((label, col) => <th scope="col" key={col}>{label}{units?.[col] && <small>{units[col]}</small>}</th>)}</tr></thead>
        <tbody>{body.map(([first, ...cells], row) => <tr key={row}><th scope="row">{first}</th>
          {cells.map((cell, col) => <td key={col}>{/^_+$/.test(cell) ? <span aria-label="blank">{cell}</span> : cell}</td>)}</tr>)}</tbody>
      </table>
    </div>;
  })}</div>;
}

function Feedback({ guest, customOnly, course, review, question, attempt, tutor, guestReport }: {
  guest?: boolean; customOnly?: boolean; course: string; review: QuestionReview; question: string; attempt: string; tutor: string;
  guestReport?: GuestExamTransport["reportQuestion"];
}) {
  const rationale = review.rationale.replace(/\s*\|\s*/g, "; ").replace(/([A-Za-z])(?:19|20)\d{2}(?=[-\s])/g, "$1");
  const tone = review.correct ? "good" : review.response ? "wrong" : "caution";
  const Icon = review.correct ? CheckCircle2 : review.response ? XCircle : AlertCircle;

  return <div className={"feedback " + tone}>
    <div className="feedback-title">
      <Icon size={17} aria-hidden="true" />
      <span>{review.correct ? "Correct" : review.response ? "Incorrect" : "Unanswered"}{review.answer ? " · Answer " + review.answer : ""}</span>
    </div>
    {review.fieldResults && <ul className="content-list">
      {review.fieldResults.map((field) => <li className="content-row" key={field.id}>
        <div><strong>{field.label}</strong><p>Your answer: {field.response || "Blank"} · Key: {field.expected}{field.unit ? " " + field.unit : ""}</p></div>
        <span className={"status-tag " + (field.correct ? "correct" : field.response ? "danger" : "missed")}>
          {field.correct ? "Correct" : field.response ? "Review" : "Unanswered"}
        </span>
      </li>)}
    </ul>}
    {review.answerText && <p>{review.answerText}</p>}
    <p>{rationale}</p>
    <SourceLinks course={course} sources={review.sources} maxVisible={3} />
    <div className="feedback-footer">
      {!review.correct ? (
        <a className="button secondary small" href={tutor}>
          <MessageCircle size={14} aria-hidden="true" />
          {customOnly ? "Explain this question" : "Explain with Tutor"}
        </a>
      ) : <span />}
      {guest && guestReport
        ? <GuestQuestionReport key={question} questionId={question} send={(qid, category) => guestReport({ qid, category })} />
        : <QuestionReport key={question} course={course} attemptId={attempt} questionId={question} />}
    </div>
  </div>;
}
