"use client";
import {useStudy} from "./useStudy";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  Check,
  Minus,
  Bookmark,
  CheckCircle2,
  ChevronDown,
  Clock3,
  ExternalLink,
  FileText,
  MessageCircle,
  X,
  XCircle,
} from "lucide-react";
import { courseLink, sourceLink } from "@/lib/finals/links";
import { answerComplete, sameAnswer, writtenValues } from "@/lib/finals/answers";
import { choices } from "@/lib/finals/types";
import { examDocumentId, isMockVersion } from "@/lib/finals/premade";
import type { Answer, Attempt, Choice, Objective, QuestionReview } from "@/lib/finals/types";
import { ChatDesk } from "../chat/ChatDesk";
import { attemptLink, getData, messageFrom, postData } from "./client";
import { GuestQuestionReport, QuestionReport } from "./QuestionReport";
import { Notice, SourceLinks } from "./Shared";
import styles from "./Exam.module.css";

const resultFilters = ["all", "missed", "flagged", "correct", "incorrect", "unanswered"] as const;
type ResultFilter = typeof resultFilters[number];

function hasResponse(answer: Answer | undefined) {
  return typeof answer === "string" ? Boolean(answer.trim()) : Boolean(answer && Object.values(answer).some(v => v.trim()));
}

function resultGroups(attempt: Attempt) {
  const all = attempt.questions;
  const missed = all.filter(q => attempt.feedback[q.id]?.correct === false);
  return {
    all, missed,
    flagged: all.filter(q => attempt.flags.includes(q.id)),
    correct: all.filter(q => attempt.feedback[q.id]?.correct),
    incorrect: missed.filter(q => hasResponse(attempt.answers[q.id])),
    unanswered: all.filter(q => !hasResponse(attempt.answers[q.id])),
  };
}

type Draft = { qid: string; values: Record<string, string> };
type Changes = { finalSync?: boolean; qid?: string; answer?: Answer; cursor?: number; flagged?: boolean; check?: boolean };
export type GuestExamTransport = {
  retryMissed?: () => Promise<void>;
  load: (signal?: AbortSignal) => Promise<Attempt>;
  mutate: (body: Record<string, unknown>) => Promise<Attempt>;
  reportQuestion: (body: { qid: string; category: string }) => Promise<{ id: string; status: string; detail: string | null }>;
};

export function Exam({ customOnly, course, courseTitle, objectives, id, initialQuestion, formulaPages, pointsPerQuestion, guestTransport }: {
  customOnly?: boolean; course: string; courseTitle?: string; objectives?: Objective[]; id: string; initialQuestion?: string; formulaPages: Record<string, number>; pointsPerQuestion?: number; guestTransport?: GuestExamTransport;
}) {
  const [attempt, setAttempt] = useState<Attempt>();
  const [index, setIndex] = useState(0);
  const [now, setNow] = useState(0);
  const [pending, setPending] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [saveStatus, setSaveStatus] = useState("");
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [resultFilter, setResultFilter] = useState<ResultFilter>("all");
  const [objectiveFilter, setObjectiveFilter] = useState<string | null>(null);
  const [tutorDrawer, setTutorDrawer] = useState<{ questionId: string; mode?: string } | null>(null);
  const tutorTriggerRef = useRef<HTMLElement | null>(null);
  const tutorCloseRef = useRef<HTMLButtonElement>(null);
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
  const focusQuestion = useCallback(() => requestAnimationFrame(() => {
    heading.current?.focus({ preventScroll: true });
    if (!heading.current) return;
    const offset = [".site-header", ".exam-status-bar"].reduce((height, selector) =>
      height + (document.querySelector(selector)?.getBoundingClientRect().height ?? 0), 24);
    window.scrollBy({ top: heading.current.getBoundingClientRect().top - offset, behavior: "instant" });
  }), []);
  const summaryHeading = useRef<HTMLHeadingElement>(null);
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

  const closeTutorDrawer = useCallback(() => {
    setTutorDrawer(null);
    requestAnimationFrame(() => tutorTriggerRef.current?.focus({ preventScroll: true }));
  }, []);

  const openTutorDrawer = useCallback((questionId: string, mode: string | undefined, trigger: HTMLElement | null) => {
    tutorTriggerRef.current = trigger;
    setTutorDrawer({ questionId, mode });
    requestAnimationFrame(() => tutorCloseRef.current?.focus({ preventScroll: true }));
  }, []);

  useEffect(() => {
    if (!tutorDrawer) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector("dialog[open]")) return;
      event.preventDefault();
      closeTutorDrawer();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [tutorDrawer, closeTutorDrawer]);

  useEffect(() => {
    const controller = new AbortController();
    void (guestTransport ? guestTransport.load(controller.signal) : getData<Attempt>(course, { view: "attempt", id }, controller.signal)).then((data) => {
      const initial = data.questions.findIndex((question) => question.id === initialQuestion);
      syncClock(data);
      setAttempt(data);
      setSaveStatus("");
      setObjectiveFilter(null);
      setTutorDrawer(null);
      const requested = new URLSearchParams(location.search).get("result");
      const filter = resultFilters.find(value => value === requested) ?? "all";
      const matches = resultGroups(data)[filter];
      const first = data.questions.indexOf(matches[0]);
      const selected = data.questions[initial];
      setResultFilter(data.submittedAt && first >= 0 && (!selected || matches.includes(selected)) ? filter : "all");
      setIndex(initial >= 0 ? initial : data.submittedAt ? Math.max(0, first) : data.cursor);
      if (data.submittedAt && initial >= 0) focusQuestion();
    }).catch((cause) => { if (!controller.signal.aborted) setError(messageFrom(cause)); });
    return () => controller.abort();
  }, [course, id, initialQuestion, reload, guestTransport, focusQuestion]);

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
  }, [attempt?.id]);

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
        focusQuestion();
      }
      setSaveStatus("Saved");
      return !mismatch;
    } catch (cause) {
      setSaveStatus("Not saved");
      setError(messageFrom(cause));
      return false;
    } finally {
      lock.current = false;
      setPending(false);
    }
  }, [attempt, id, mutate, focusQuestion]);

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
      requestAnimationFrame(() => summaryHeading.current?.focus());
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
          requestAnimationFrame(() => summaryHeading.current?.focus());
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
      if (resultFilter === "flagged" && !flagged) {
        const next = attempt?.questions.findIndex((q) =>
          q.id !== questionId && attempt.flags.includes(q.id) &&
          (!objectiveFilter || Boolean(attempt.feedback[q.id]?.objectiveIds.includes(objectiveFilter))),
        ) ?? -1;
        if (next >= 0) jump(next);
        else selectFilter("all");
      }
    } catch (cause) {
      setFlagError(messageFrom(cause));
    } finally {
      setFlagBusy(false);
    }
  }

  async function retryMisses() {
    if (guestTransport && !guestTransport.retryMissed) return;
    if (retrying) return;
    setRetrying(true);
    setRetryError("");
    try {
      if (guestTransport?.retryMissed) { await guestTransport.retryMissed(); return; }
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
  const isMock = Boolean(attempt.version && isMockVersion(attempt.version));
  const scoreMultiplier = isMock || (attempt.version && attempt.questions[0]?.id.startsWith("health-v"))
    ? pointsPerQuestion ?? 1 : 1;
  const review = attempt.feedback[current.id];
  const saved = attempt.answers[current.id];
  const written = draft?.qid === current.id ? draft.values : typeof saved === "object" ? saved : {};
  const draftChanges: Changes = draft?.qid === current.id ? { qid: current.id, answer: writtenValues(written) } : {};
  const answered = attempt.answered + (draftChanges.answer === undefined ? 0 :
    Number(answerComplete(current, draftChanges.answer)) - Number(answerComplete(current, saved)));
  const isExam = attempt.kind ? attempt.kind !== "drill" : Boolean(attempt.version || attempt.customExamId);
  const formulaPage = attempt.version ? formulaPages[attempt.version] : undefined;
  const groups = resultGroups(attempt);
  const { missed, flagged } = groups;
  const matchesObjective = (qid: string, target: string | null = objectiveFilter) =>
    !target || Boolean(attempt.feedback[qid]?.objectiveIds.includes(target));
  const filteredGroups = objectiveFilter
    ? {
        all: groups.all.filter((q) => matchesObjective(q.id)),
        missed: groups.missed.filter((q) => matchesObjective(q.id)),
        flagged: groups.flagged.filter((q) => matchesObjective(q.id)),
        correct: groups.correct.filter((q) => matchesObjective(q.id)),
        incorrect: groups.incorrect.filter((q) => matchesObjective(q.id)),
        unanswered: groups.unanswered.filter((q) => matchesObjective(q.id)),
      }
    : groups;
  const activeObjective = submitted && objectiveFilter
    ? attempt.objectives.find((o) => o.id === objectiveFilter)
    : undefined;
  const effectiveAnswer = (qid: string) => draft?.qid === qid ? writtenValues(draft.values) : attempt.answers[qid];
  const unanswered = submitted ? groups.unanswered : attempt.questions.filter(q => !hasResponse(effectiveAnswer(q.id)));
  const partiallyAnswered = attempt.questions.filter(q => hasResponse(effectiveAnswer(q.id)) && !answerComplete(q, effectiveAnswer(q.id)));
  const shown = submitted ? filteredGroups[resultFilter] : attempt.questions;
  const selectFilter = (filter: ResultFilter) => {
    setResultFilter(filter);
    const list = filteredGroups[filter];
    if (list.length) {
      const at = filter === "all" && !objectiveFilter ? index : attempt.questions.findIndex(q => q.id === list[0].id);
      jump(at, filter);
    }
  };
  const selectObjective = (nextObjective: string | null) => {
    setObjectiveFilter(nextObjective);
    const inCurrent = groups[resultFilter].filter((q) => matchesObjective(q.id, nextObjective));
    if (inCurrent.length) {
      const nextAt = nextObjective ? attempt.questions.findIndex((q) => q.id === inCurrent[0].id) : index;
      jump(nextAt >= 0 ? nextAt : 0, resultFilter);
      return;
    }
    const inAll = groups.all.filter((q) => matchesObjective(q.id, nextObjective));
    setResultFilter("all");
    if (inAll.length) {
      const nextAt = attempt.questions.findIndex((q) => q.id === inAll[0].id);
      jump(nextAt >= 0 ? nextAt : 0, "all");
    }
  };
  const jump = (at: number, filter = resultFilter) => {
    if (navigator.current && window.matchMedia("(max-width: 54rem)").matches) navigator.current.open = false;
    if (!submitted) void save({ ...draftChanges, cursor: at });
    else {
      const url = new URL(location.href);
      url.searchParams.set("result", filter);
      url.searchParams.set("question", attempt.questions[at].id);
      history.replaceState(history.state, "", url);
      setIndex(at);
      focusQuestion();
    }
  };
  const nextIndex = (questions: Attempt["questions"]) =>
    attempt.questions.indexOf(questions.find(q => attempt.questions.indexOf(q) > index) ?? questions[0]);
  const checkBeforeSubmit = (questions: Attempt["questions"]) => {
    if (dialog.current?.open) dialog.current.close();
    jump(nextIndex(questions));
  };
  const activeIndex = shown.findIndex((q) => q.id === current.id);
  const jumpTo = (offset: number) => {
    const question = shown[activeIndex + offset];
    if (question) jump(attempt.questions.findIndex(({ id: key }) => key === question.id));
  };
  const guest = Boolean(guestTransport);
  const tutorView = customOnly ? "ask" : "tutor";
  const tutor = courseLink(course) + "?view=" + tutorView + "&attempt=" + encodeURIComponent(attempt.id);
  const params = new URLSearchParams(typeof window === "undefined" ? "" : window.location.search);
  const section = params.get("section") === "history" ? "history" : "queue";
  const returnFilter = ["all", "missed", "flagged"].includes(params.get("filter") || "") ? params.get("filter") : "all";
  const reviewReturn = courseLink(course) + "?view=review&section=" + section + "&filter=" + returnFilter;
  const isFlagged = attempt.flags.includes(current.id);

  const failedSave = saveStatus === "Not saved" || Boolean(dirty && error);
  const saveLabel = failedSave ? "Not saved" : expired ? (gradingDeferred ? "Time ended" : "Finishing…")
    : dirty || pending ? "Saving…" : "Saved";
  const answeredPct = Math.min(100, Math.round((answered / Math.max(1, attempt.total)) * 100));
  const checkedResults = attempt.mode === "study" ? Object.values(attempt.feedback) : [];
  const checkedCount = checkedResults.length;
  const checkedCorrect = checkedResults.filter((item) => item.correct).length;
  const checkedPct = checkedCount ? Math.round((checkedCorrect / checkedCount) * 100) : 0;
  const courseObjectives = objectives?.length ? objectives : attempt.objectives;
  const drawerQuestionIndex = tutorDrawer ? attempt.questions.findIndex((q) => q.id === tutorDrawer.questionId) : -1;
  const drawerQuestion = drawerQuestionIndex >= 0 ? attempt.questions[drawerQuestionIndex] : undefined;
  const drawerReview = drawerQuestion ? attempt.feedback[drawerQuestion.id] : undefined;
  const standaloneTutorHref = tutorDrawer
    ? tutor + "&question=" + encodeURIComponent(tutorDrawer.questionId) +
      (tutorDrawer.mode ? "&mode=" + encodeURIComponent(tutorDrawer.mode) : "")
    : tutor;

  const navigatorPanel = <details className="panel navigator" ref={navigator}>
    <summary>
      <span>{submitted ? `Questions · ${shown.length} shown` : `Jump to question${flagged.length ? " · " + flagged.length + " flagged" : ""}`}</span>
      <ChevronDown size={16} className="accordion-chevron" aria-hidden="true" />
    </summary>
    {!submitted && <div className={styles.jumpLinks}>
      {unanswered.length > 0 && <button type="button" disabled={pending || expired}
        onClick={() => checkBeforeSubmit(unanswered)}>Unanswered ({unanswered.length})</button>}
      {partiallyAnswered.length > 0 && <button type="button" disabled={pending || expired}
        onClick={() => checkBeforeSubmit(partiallyAnswered)}>Partial ({partiallyAnswered.length})</button>}
      {flagged.length > 0 && <button type="button" disabled={pending || expired}
        onClick={() => checkBeforeSubmit(flagged)}>Flagged ({flagged.length})</button>}
    </div>}
    <div className="question-numbers-scroll">
      <div className="question-numbers">{shown.map((question) => {
        const at = attempt.questions.findIndex(({ id: key }) => key === question.id);
        const result = attempt.feedback[question.id];
        const answer = effectiveAnswer(question.id);
        const state = submitted
          ? result?.correct ? "correct" : hasResponse(answer) ? "missed" : "unanswered"
          : attempt.mode === "study" && result
            ? result.correct ? "correct" : "missed"
            : answerComplete(question, answer) ? "answered" : hasResponse(answer) ? "partly answered" : "unanswered";
        const flagged = attempt.flags.includes(question.id);
        return <button key={question.id} type="button" data-state={state} data-flagged={flagged} aria-current={at === index ? "step" : undefined}
          aria-label={"Question " + (at + 1) + ", " + state + (flagged ? ", flagged" : "")} disabled={pending || expired} onClick={() => jump(at)}>
          {at + 1}
          {state === "correct" || state === "answered" ? <Check size={11} aria-hidden /> :
            state === "missed" ? <X size={11} aria-hidden /> : state === "partly answered" ? <Minus size={11} aria-hidden /> : null}
        </button>;
      })}</div>
    </div>
    {!submitted && <button className="button secondary full" type="button" disabled={pending || expired || gradingDeferred} onClick={() => dialog.current?.showModal()}>Submit {isExam ? "exam" : "drill"}</button>}
  </details>;

  return <div className={`workspace ${styles.exam}`} style={{ marginTop: 0 }}>
    {!submitted ? (
      <div className="exam-status-bar" aria-label="Exam status">
        <div className="exam-status-row">
          <div className="exam-status-left">
            <strong style={{ fontSize: ".95rem" }}>{attempt.title}</strong>
            <span>{answered}/{attempt.total} answered</span>
            <span className="meta-pill">{attempt.mode === "study" ? "Study mode" : "Exam mode"}</span>
            {attempt.mode === "study" && checkedCount > 0 && (
              <span className="meta-pill accuracy-pill" role="status" aria-live="polite">
                {checkedCorrect}/{checkedCount} correct ({checkedPct}%)
              </span>
            )}
          </div>
          <div className="exam-status-right">
            <span className="save-pill" role="status">
              {failedSave ? <AlertCircle size={15} aria-hidden /> :
                <span className={"save-dot" + (pending || dirty ? " is-saving" : "")} aria-hidden="true" />}
              {saveLabel}
            </span>
            {seconds !== undefined && (
              <span className={seconds < 300 ? "timer urgent" : "timer"} role="timer" aria-label="Time remaining">
                <Clock3 size={14} aria-hidden="true" />
                {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
              </span>
            )}
            {formulaPage && attempt.version && (
              <a className="citation-pill" target="_blank" rel="noreferrer"
                href={sourceLink(course, { documentId: examDocumentId(attempt.version), page: formulaPage, label: "" })}>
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
        <div className="progress-track exam-top-progress" role="progressbar" aria-label="Questions answered" aria-valuemin={0} aria-valuemax={attempt.total} aria-valuenow={answered}>
          <div className="progress-fill" style={{ width: `${answeredPct}%` }} />
        </div>
      </div>
    ) : (
      <div className="panel-split">
        <div>
          <a className="back-link" href={reviewReturn}><ArrowLeft size={14} aria-hidden="true" />{section === "history" ? "Back to history" : "Back to review"}</a>
          <h2 tabIndex={-1} ref={summaryHeading} className={styles.title}>Practice results</h2>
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
        <strong>{Math.round((attempt.score ?? 0) * 100 / Math.max(1, attempt.total))}%</strong>
        <div>
          <b>{(attempt.score ?? 0) * scoreMultiplier} of {attempt.total * scoreMultiplier} points</b>
          <p>{attempt.score ?? 0} correct · {groups.incorrect.length} incorrect · {unanswered.length} unanswered</p>
        </div>
      </div>
      <div className="score-actions">
        {missed.length ? <>
          <button type="button" className="button primary" onClick={() => selectFilter("missed")}>Review {missed.length} missed</button>
          {(!guest || guestTransport?.retryMissed) && <button type="button" className="button secondary" disabled={retrying}
            onClick={() => void retryMisses()}>{retrying ? "Opening drill…" : "Retry missed"}</button>}
        </> : <a className="button primary" href={courseLink(course) + "?tool=drills"}>Start a new drill</a>}
        {attempt.version && <a className="citation-pill" target="_blank" rel="noreferrer" href={sourceLink(course, { documentId: examDocumentId(attempt.version, true), page: null, label: "" })}>
          <FileText size={13} aria-hidden="true" />
          Answer key PDF
        </a>}
      </div>
    </section>}

    {submitted && <div className={styles.filters} role="group" aria-label="Filter reviewed questions">
      {resultFilters.map(filter => {
        const count = filteredGroups[filter].length;
        return <button type="button" key={filter} disabled={!count} aria-pressed={resultFilter === filter}
          onClick={() => selectFilter(filter)}>{filter[0].toUpperCase() + filter.slice(1)} <span>{count}</span></button>;
      })}
      {activeObjective && (
        <button
          type="button"
          className={styles.objectiveChip}
          onClick={() => selectObjective(null)}
          aria-label={`Clear objective filter: ${activeObjective.title}`}
        >
          <span>Objective: {activeObjective.title}</span>
          <X size={14} aria-hidden="true" />
        </button>
      )}
    </div>}
    <div className="exam-grid">
      {navigatorPanel}
      <section className="panel question-panel" aria-labelledby="question-heading">
        <div className="question-meta-row">
          <h3 id="question-heading" tabIndex={-1} ref={heading}>Question {index + 1} <span>of {attempt.total}{submitted && (resultFilter !== "all" || activeObjective) ? ` · ${resultFilter !== "all" ? resultFilter + " " : ""}${activeIndex + 1} of ${shown.length}` : ""}</span></h3>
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
                    {selected ? "Your answer · Correct" : "Correct answer"}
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
        {review && <Feedback guest={guest} course={course} review={review} question={current.id}
          attempt={attempt.id}
          onOpenTutor={(mode, trigger) => openTutorDrawer(current.id, mode, trigger)}
          guestReport={guestTransport?.reportQuestion} />}

        <div className="question-controls">
          <button className="button secondary" type="button" disabled={activeIndex <= 0 || pending || expired} onClick={() => jumpTo(-1)}>
            Previous
          </button>
          <div className="question-controls-right">
            {activeIndex < shown.length - 1 && (
              <button className="button primary" type="button" disabled={pending || expired} onClick={() => jumpTo(1)}>
                Next question
              </button>
            )}
            {submitted && activeIndex === shown.length - 1 &&
              <a className="button primary" href={reviewReturn}>{section === "history" ? "Back to history" : "Finish review"}</a>}
            {!submitted && activeIndex === shown.length - 1 && (
              <button className="button primary" type="button" disabled={pending || expired || gradingDeferred} onClick={() => dialog.current?.showModal()}>
                Submit {isExam ? "exam" : "drill"}
              </button>
            )}
          </div>
        </div>
      </section>
    </div>

    {submitted && !!attempt.objectives.length && (
      <details className={"panel " + styles.performance} open>
        <summary>Performance by objective</summary>
        <div className="button-row">
          <a className="text-link" href={courseLink(course) + "?view=review&section=objectives"}>Practice by objective</a>
          <a className="text-link" href={tutor + "&focus=plan"} rel="noreferrer">Study plan</a>
        </div>
        <div className="topic-group-list">
          {[...new Set(attempt.objectives.map((objective) => objective.topic || "General"))].map((topic) => {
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
                  const isActive = objectiveFilter === objective.id;
                  return <li key={objective.id} className={styles.objectiveItem}>
                    <button
                      type="button"
                      className={"content-row " + styles.objectiveButton}
                      aria-pressed={isActive}
                      onClick={() => selectObjective(isActive ? null : objective.id)}
                    >
                      <div>
                        <strong>{objective.title}</strong>
                        <div className="progress-track" style={{ maxWidth: "18rem", marginTop: ".4rem" }} aria-hidden="true">
                          <div className="progress-fill good" style={{ width: `${objPct}%` }} />
                        </div>
                      </div>
                      <span className={"status-tag " + (objPct >= 80 ? "correct" : objPct >= 60 ? "missed" : "danger")}>
                        {objective.correct}/{objective.total} · {objPct}%
                      </span>
                    </button>
                  </li>;
                })}
              </ul>
            </div>;
          })}
        </div>
      </details>
    )}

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
          <strong>{answered} of {attempt.total} answered.</strong>{" "}
          {unanswered.length || partiallyAnswered.length ? "Check unfinished answers before grading." : "Submit to grade your answers."}
        </p>
        <div className={styles.checklist}>
          {unanswered.length > 0 && <button type="button" disabled={pending || expired} onClick={() => checkBeforeSubmit(unanswered)}>
            {unanswered.length} unanswered <span>Go to question {nextIndex(unanswered) + 1}</span>
          </button>}
          {partiallyAnswered.length > 0 && <button type="button" disabled={pending || expired} onClick={() => checkBeforeSubmit(partiallyAnswered)}>
            {partiallyAnswered.length} partially answered <span>Check answers</span>
          </button>}
          {flagged.length > 0 && <button type="button" disabled={pending || expired} onClick={() => checkBeforeSubmit(flagged)}>
            {flagged.length} flagged <span>Review flags</span>
          </button>}
        </div>
        <div className="app-dialog-actions">
          <form method="dialog"><button className="button secondary" autoFocus>Keep working</button></form>
          <button className="button primary" type="button" disabled={pending || expired || gradingDeferred} onClick={() => void submit()}>
            Submit {isExam ? "exam" : "drill"}
          </button>
        </div>
      </div>
    </dialog>

    {tutorDrawer && drawerQuestion && drawerReview && (
      <>
        <div className={styles.tutorDrawerBackdrop} onClick={closeTutorDrawer} aria-hidden="true" />
        <aside
          className={styles.tutorDrawer}
          role="dialog"
          aria-label={`Tutor · Question ${drawerQuestionIndex + 1}`}
        >
          <div className={styles.tutorDrawerHeader}>
            <div className={styles.tutorDrawerTitle}>
              <span className={styles.tutorDrawerDot} aria-hidden="true" />
              <h2>Tutor · Question {drawerQuestionIndex + 1}</h2>
            </div>
            <div className={styles.tutorDrawerControls}>
              <a
                className={styles.tutorDrawerLink}
                href={standaloneTutorHref}
                target="_blank"
                rel="noreferrer"
              >
                <span>Open in new tab</span>
                <ExternalLink size={13} aria-hidden="true" />
              </a>
              <button
                ref={tutorCloseRef}
                type="button"
                className="icon-button ghost"
                aria-label="Close Tutor"
                onClick={closeTutorDrawer}
              >
                <X size={16} aria-hidden="true" />
              </button>
            </div>
          </div>
          <div className={styles.tutorDrawerContext}>
            <span className="meta-pill">
              {attempt.title} · Question {drawerQuestionIndex + 1} · {drawerReview.correct ? "Correct" : drawerReview.response ? "Incorrect" : "Unanswered"}
            </span>
          </div>
          <div className={styles.tutorDrawerBody}>
            <ChatDesk
              key={`${tutorDrawer.questionId}:${tutorDrawer.mode ?? "ask"}`}
              embedded
              owner={false}
              tutor={{
                id: course,
                title: courseTitle ?? attempt.title,
                signedIn: !guest,
                attempt: attempt.id,
                attemptData: attempt,
                question: tutorDrawer.questionId,
                mode: tutorDrawer.mode,
                objectives: courseObjectives,
              }}
            />
          </div>
        </aside>
      </>
    )}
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

function Feedback({ guest, course, review, question, attempt, onOpenTutor, guestReport }: {
  guest?: boolean; course: string; review: QuestionReview; question: string; attempt: string;
  onOpenTutor: (mode: string | undefined, trigger: HTMLElement | null) => void;
  guestReport?: GuestExamTransport["reportQuestion"];
}) {
  const rationale = review.rationale.replace(/\s*\|\s*/g, "; ").replace(/([A-Za-z])(?:19|20)\d{2}(?=[-\s])/g, "$1");
  const {items,save,status}=useStudy(course);
  const confidenceId="confidence:"+question;
  const tone = review.correct ? "good" : review.response ? "wrong" : "caution";
  const Icon = review.correct ? CheckCircle2 : review.response ? XCircle : AlertCircle;
  const selectedChoice: Choice | undefined =
    typeof review.response === "string" && choices.includes(review.response as Choice)
      ? (review.response as Choice)
      : undefined;
  const distractorRationale = selectedChoice ? review.distractorRationales?.[selectedChoice] : undefined;
  const showMissedCallout = !review.correct && Boolean(distractorRationale || (selectedChoice && review.answer));

  return <div className={"feedback " + tone}>
    <div className="feedback-title">
      <Icon size={17} aria-hidden="true" />
      <span>{review.correct ? "Correct" : review.response ? "Incorrect" : "Unanswered"}{review.answer ? " · Correct answer: " + review.answer : ""}</span>
    </div>
    {review.fieldResults && <ul className="content-list">
      {review.fieldResults.map((field) => <li className="content-row" key={field.id}>
        <div><strong>{field.label}</strong><p>Your answer: {field.response || "Blank"} · Correct answer: {field.expected}{field.unit ? " " + field.unit : ""}</p></div>
        <span className={"status-tag " + (field.correct ? "correct" : field.response ? "danger" : "missed")}>
          {field.correct ? "Correct" : field.response ? "Review" : "Unanswered"}
        </span>
      </li>)}
    </ul>}
    {review.answerText && <p className="feedback-answer-text">{review.answerText}</p>}
    {(showMissedCallout || rationale) && (
      <div className="feedback-sections">
        {showMissedCallout && (
          <div className="feedback-section feedback-callout">
            <h4>Why your answer missed</h4>
            <p>
              {distractorRationale ??
                `You selected ${selectedChoice} instead of ${review.answer}. Review the explanation below or select Compare choices to contrast each option.`}
            </p>
          </div>
        )}
        {rationale && (
          <div className="feedback-section">
            <h4>Explanation</h4>
            <p style={{ whiteSpace: "pre-line" }}>{rationale}</p>
          </div>
        )}
      </div>
    )}
    <SourceLinks course={course} sources={review.sources} maxVisible={3} />
    <div className="review-actions">
      <div className="review-actions-head">
        <span className="review-actions-title">Practice this concept</span>
        <div className="review-actions-links">
          <button
            type="button"
            className="review-action-link"
            onClick={(event) => onOpenTutor(review.fieldResults ? "calculation" : "teach", event.currentTarget)}
          >
            Walk through it
          </button>
          <span className="review-action-sep" aria-hidden="true">·</span>
          <button
            type="button"
            className="review-action-link"
            onClick={(event) => onOpenTutor("quiz", event.currentTarget)}
          >
            Similar questions
          </button>
          <span className="review-action-sep" aria-hidden="true">·</span>
          <button
            type="button"
            className="review-action-link"
            onClick={(event) => onOpenTutor("cards", event.currentTarget)}
          >
            Make flashcards
          </button>
        </div>
      </div>
      <div className="review-actions-confidence" role="group" aria-label="Confidence">
        <span>Confidence:</span>
        {["Unsure", "Getting there", "Confident"].map((label, index) => (
          <button
            key={label}
            type="button"
            className="filter-chip"
            disabled={status === "Loading…"}
            aria-pressed={items.some((i) => i.id === confidenceId && i.confidence === index + 1)}
            onClick={() => save({ kind: "note", id: confidenceId, confidence: index + 1, title: label, body: "", objectiveIds: review.objectiveIds, updatedAt: Date.now() })}
          >
            {label}
          </button>
        ))}
      </div>
    </div>
    <div className="feedback-footer">
      <div className="feedback-footer-actions">
        <button
          type="button"
          className="button secondary small feedback-tutor-btn"
          onClick={(event) => onOpenTutor(undefined, event.currentTarget)}
        >
          <MessageCircle size={14} aria-hidden="true" />
          Explain with Tutor
        </button>
        <button
          type="button"
          className="button secondary small"
          onClick={(event) => onOpenTutor("compare", event.currentTarget)}
        >
          Compare choices
        </button>
      </div>
      {guest && guestReport
        ? <GuestQuestionReport key={question} questionId={question} send={(qid, category) => guestReport({ qid, category })} />
        : <QuestionReport key={question} course={course} attemptId={attempt} questionId={question} />}
    </div>
  </div>;
}
