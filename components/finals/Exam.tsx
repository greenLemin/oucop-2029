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
  FileText,
  MessageCircle,
  X,
  XCircle,
} from "lucide-react";
import { courseLink, sourceLink } from "@/lib/finals/links";
import { answerComplete, sameAnswer, writtenValues } from "@/lib/finals/answers";
import { applyOptimisticAttempt, enqueueSave, saveMismatch, type QueuedSave } from "@/lib/finals/exam-queue";
import { choices } from "@/lib/finals/types";
import { examDocumentId, isMockVersion } from "@/lib/finals/premade";
import type { Answer, Attempt, QuestionReview } from "@/lib/finals/types";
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
export type GuestExamTransport = {
  retryMissed?: () => Promise<void>;
  load: (signal?: AbortSignal) => Promise<Attempt>;
  mutate: (body: Record<string, unknown>) => Promise<Attempt>;
  reportQuestion: (body: { qid: string; category: string }) => Promise<{ id: string; status: string; detail: string | null }>;
};

function formatCountdown(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function Exam({ customOnly, course, id, initialQuestion, formulaPages, pointsPerQuestion, guestTransport }: {
  customOnly?: boolean; course: string; id: string; initialQuestion?: string; formulaPages: Record<string, number>; pointsPerQuestion?: number; guestTransport?: GuestExamTransport;
}) {
  const [serverAttempt, setServerAttempt] = useState<Attempt>();
  const serverAttemptRef = useRef<Attempt | undefined>(undefined);
  const [optimisticSaves, setOptimisticSaves] = useState<QueuedSave[]>([]);
  const inFlightRef = useRef<QueuedSave | null>(null);
  const queueRef = useRef<QueuedSave[]>([]);
  const drainPromiseRef = useRef<Promise<boolean> | null>(null);
  const syncPausedRef = useRef(false);
  const [index, setIndex] = useState(0);
  const [now, setNow] = useState(0);
  const [checking, setChecking] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [leavingConfirm, setLeavingConfirm] = useState(false);
  const [saveStatus, setSaveStatus] = useState<"" | "Saving…" | "Saved" | "Not saved">("");
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [resultFilter, setResultFilter] = useState<ResultFilter>("all");
  const [destination, setDestination] = useState<string>();
  const [leaveDestination, setLeaveDestination] = useState<string>();
  const [timerHidden, setTimerHidden] = useState(false);
  const leaving = useRef(false);
  const retryId = useRef<string | undefined>(undefined);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState("");
  const [flagBusy, setFlagBusy] = useState(false);
  const [flagError, setFlagError] = useState("");
  const [serverClock, setServerClock] = useState({ time: 0, received: 0 });
  const finalSyncDraft = useRef<Draft | undefined>(undefined);
  const syncClock = useCallback((data: Attempt) => {
    const received = performance.now();
    setServerClock({ time: data.serverTime, received });
    setNow(received);
  }, []);
  const updateServerAttempt = useCallback((next: Attempt | undefined) => {
    serverAttemptRef.current = next;
    setServerAttempt(next);
  }, []);
  const syncOptimistic = useCallback(() => {
    setOptimisticSaves([...(inFlightRef.current ? [inFlightRef.current] : []), ...queueRef.current]);
  }, []);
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
  const leaveDialog = useRef<HTMLDialogElement>(null);
  const navigator = useRef<HTMLDetailsElement>(null);
  const [draft, setDraft] = useState<Draft>();
  const triedDraft = useRef<Draft | undefined>(undefined);
  const attempt = serverAttempt ? applyOptimisticAttempt(serverAttempt, optimisticSaves) : undefined;
  const deadline = attempt?.deadline;
  const submittedAt = attempt?.submittedAt;
  const gradingDeferred = Boolean(attempt?.gradingDeferred);
  const serverNow = serverClock.time + Math.max(0, now - serverClock.received);
  const seconds = deadline ? Math.max(0, Math.ceil((deadline - serverNow) / 1000)) : undefined;
  const expired = seconds === 0 && !submittedAt;
  const hasPendingSaves = optimisticSaves.length > 0;

  useEffect(() => {
    const controller = new AbortController();
    void (guestTransport ? guestTransport.load(controller.signal) : getData<Attempt>(course, { view: "attempt", id }, controller.signal)).then((data) => {
      const initial = data.questions.findIndex((question) => question.id === initialQuestion);
      queueRef.current = [];
      inFlightRef.current = null;
      syncPausedRef.current = false;
      setOptimisticSaves([]);
      setDraft(undefined);
      syncClock(data);
      updateServerAttempt(data);
      setSaveStatus("");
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
  }, [course, id, initialQuestion, reload, guestTransport, focusQuestion, syncClock, updateServerAttempt]);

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

  const drainQueue = useCallback(async (forceRetry = false): Promise<boolean> => {
    if (drainPromiseRef.current) {
      const ok = await drainPromiseRef.current;
      if (!forceRetry || !queueRef.current.length) return ok;
    }
    if (syncPausedRef.current && !forceRetry) return false;
    syncPausedRef.current = false;

    const run = (async (): Promise<boolean> => {
      while (queueRef.current.length > 0) {
        const base = serverAttemptRef.current;
        if (!base || base.submittedAt) {
          queueRef.current = [];
          inFlightRef.current = null;
          syncOptimistic();
          return true;
        }
        const item = queueRef.current.shift()!;
        inFlightRef.current = item;
        syncOptimistic();
        setError("");
        setSaveStatus("Saving…");

        try {
          const next = await mutate(
            { action: "save", id, revision: base.revision, ...item },
            item.finalSync ? AbortSignal.timeout(10_000) : undefined,
          );
          syncClock(next);
          const mismatch = saveMismatch(next, item);
          if (next.submittedAt) {
            inFlightRef.current = null;
            queueRef.current = [];
            updateServerAttempt(next);
            syncOptimistic();
            setDraft(undefined);
            dialog.current?.close();
            leaveDialog.current?.close();
            if (mismatch && item.answer !== undefined) {
              setSaveStatus("Not saved");
              setError("Your last answer did not sync before time ended. The result uses your saved answers.");
              return false;
            }
            setSaveStatus("");
            return true;
          }
          if (mismatch) {
            inFlightRef.current = null;
            queueRef.current = [];
            updateServerAttempt(next);
            syncOptimistic();
            setSaveStatus("Not saved");
            setError(next.deadline && next.deadline <= next.serverTime
              ? "Time ended before this change could be saved."
              : "This attempt changed on another device. Your latest saved progress is shown. Try your action again.");
            return false;
          }
          inFlightRef.current = null;
          updateServerAttempt(next);
          syncOptimistic();
          if (item.qid && item.answer !== undefined) {
            const qid = item.qid;
            setDraft((current) => current?.qid === qid && sameAnswer(next.answers[qid], writtenValues(current.values)) ? undefined : current);
          }
        } catch (cause) {
          queueRef.current = [item, ...queueRef.current];
          inFlightRef.current = null;
          syncPausedRef.current = true;
          syncOptimistic();
          setSaveStatus("Not saved");
          setError(messageFrom(cause));
          return false;
        }
      }
      setSaveStatus("Saved");
      return true;
    })();

    drainPromiseRef.current = run;
    try {
      return await run;
    } finally {
      if (drainPromiseRef.current === run) drainPromiseRef.current = null;
    }
  }, [id, mutate, syncClock, syncOptimistic, updateServerAttempt]);

  const enqueue = useCallback((change: QueuedSave, startDrain = true) => {
    const base = serverAttemptRef.current;
    if (!base || base.submittedAt) return;
    queueRef.current = enqueueSave(queueRef.current, change);
    syncOptimistic();
    if (startDrain) void drainQueue(true);
  }, [drainQueue, syncOptimistic]);

  useEffect(() => {
    if (!draft || submittedAt || expired || submitting || triedDraft.current === draft) return;
    const estimatedNow = serverClock.time + Math.max(0, performance.now() - serverClock.received);
    const nearDeadline = Boolean(deadline && deadline - estimatedNow < 1500);
    const timer = window.setTimeout(() => {
      triedDraft.current = draft;
      enqueue({ qid: draft.qid, answer: writtenValues(draft.values), ...(nearDeadline ? { finalSync: true } : {}) });
    }, nearDeadline ? 0 : 650);
    return () => window.clearTimeout(timer);
  }, [draft, submittedAt, expired, submitting, deadline, serverClock, enqueue]);

  const checkAnswer = useCallback(async (qid: string, writtenDraft?: Draft) => {
    if (checking || submitting || !serverAttemptRef.current || serverAttemptRef.current.submittedAt || gradingDeferred) return;
    setChecking(true);
    setError("");
    try {
      if (writtenDraft && writtenDraft.qid === qid) {
        enqueue({ qid, answer: writtenValues(writtenDraft.values) }, false);
      }
      const flushed = await drainQueue(true);
      const latest = serverAttemptRef.current;
      if (!flushed || !latest || latest.submittedAt) return;
      setSaveStatus("Saving…");
      const next = await mutate({ action: "save", id, revision: latest.revision, qid, check: true });
      syncClock(next);
      updateServerAttempt(next);
      if (!next.feedback[qid] && !next.submittedAt) {
        setSaveStatus("Not saved");
        setError(next.deadline && next.deadline <= next.serverTime
          ? "Time ended before this change could be saved."
          : "This attempt changed on another device. Your latest saved progress is shown. Try your action again.");
        return;
      }
      setDraft((current) => current?.qid === qid ? undefined : current);
      setSaveStatus(next.submittedAt ? "" : "Saved");
    } catch (cause) {
      setSaveStatus("Not saved");
      setError(messageFrom(cause));
    } finally {
      setChecking(false);
    }
  }, [checking, submitting, gradingDeferred, enqueue, drainQueue, mutate, id, syncClock, updateServerAttempt]);

  const submit = useCallback(async () => {
    if (submitting || checking || !serverAttemptRef.current || serverAttemptRef.current.submittedAt || gradingDeferred) return;
    setError("");
    setSubmitting(true);
    dialog.current?.close();
    leaveDialog.current?.close();
    try {
      if (draft) {
        const answer = writtenValues(draft.values);
        enqueue({ qid: draft.qid, answer, finalSync: true }, false);
      }
      const flushed = await drainQueue(true);
      const latest = serverAttemptRef.current;
      if (!latest) return;
      if (!flushed && !latest.submittedAt) return;
      const next = latest.submittedAt ? latest : await mutate({ action: "submit", id, revision: latest.revision });
      syncClock(next);
      updateServerAttempt(next);
      if (!next.submittedAt) throw new Error("The attempt changed while submitting. Submit again to grade the latest saved answers.");
      setSaveStatus("");
      setIndex(0);
      setDraft(undefined);
      requestAnimationFrame(() => summaryHeading.current?.focus());
    } catch (cause) { setError(messageFrom(cause)); }
    finally { setSubmitting(false); }
  }, [submitting, checking, draft, enqueue, drainQueue, mutate, id, gradingDeferred, syncClock, updateServerAttempt]);

  useEffect(() => {
    if (!expired || submitting || gradingDeferred && (!draft || finalSyncDraft.current === draft)) return;
    leaveDialog.current?.close();
    const controller = new AbortController();
    let inFlight = false;
    const finish = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        if (draft && finalSyncDraft.current !== draft) {
          finalSyncDraft.current = draft;
          enqueue({ finalSync: true, qid: draft.qid, answer: writtenValues(draft.values) }, false);
          await drainQueue(true);
          return;
        }
        if (queueRef.current.length > 0 || inFlightRef.current) {
          await drainQueue(true);
        }
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
        const latest = await (guestTransport ? guestTransport.load(signal) : getData<Attempt>(course, { view: "attempt", id }, signal));
        if (controller.signal.aborted) return;
        if (latest.submittedAt) {
          queueRef.current = [];
          inFlightRef.current = null;
          setOptimisticSaves([]);
          updateServerAttempt(latest);
          if (draft && !sameAnswer(latest.answers[draft.qid], writtenValues(draft.values)))
            setError("Your last answer did not sync before time ended. The result uses your saved answers.");
          setDraft(undefined);
          dialog.current?.close();
          leaveDialog.current?.close();
          requestAnimationFrame(() => summaryHeading.current?.focus());
        }
      } catch (cause) {
        if (!controller.signal.aborted) setError(messageFrom(cause));
      } finally { inFlight = false; }
    };
    const timer = gradingDeferred ? undefined : window.setInterval(() => void finish(), 500);
    void finish();
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [expired, submitting, draft, enqueue, drainQueue, course, id, guestTransport, gradingDeferred, updateServerAttempt]);

  const dirty = Boolean(draft && attempt && !attempt.submittedAt &&
    !sameAnswer(attempt.answers[draft.qid], writtenValues(draft.values)));
  const activeTimedExam = Boolean(attempt && !attempt.submittedAt && attempt.deadline && !expired);

  const retryFailedSave = useCallback(async () => {
    if (dirty && draft && !expired) {
      enqueue({ qid: draft.qid, answer: writtenValues(draft.values), ...(deadline ? { finalSync: true } : {}) }, false);
    }
    await drainQueue(true);
  }, [dirty, draft, expired, deadline, enqueue, drainQueue]);

  async function retryCorrections() {
    if (submitting || checking) return;
    if (dirty && draft && !expired) {
      enqueue({ qid: draft.qid, answer: writtenValues(draft.values), ...(deadline ? { finalSync: true } : {}) }, false);
    }
    if (queueRef.current.length > 0 || inFlightRef.current) {
      if (!await drainQueue(true)) return;
    }
    leaving.current = true;
    location.reload();
  }

  useEffect(() => {
    if (!attempt || attempt.submittedAt) return;
    if (!activeTimedExam && !dirty && !hasPendingSaves) return;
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
      if (activeTimedExam) {
        setLeaveDestination(url.href);
        if (!leaveDialog.current?.open) leaveDialog.current?.showModal();
      } else {
        setDestination(url.href);
      }
    }
    window.addEventListener("beforeunload", guard);
    document.addEventListener("click", intercept, true);
    return () => {
      window.removeEventListener("beforeunload", guard);
      document.removeEventListener("click", intercept, true);
    };
  }, [activeTimedExam, dirty, hasPendingSaves, attempt]);

  useEffect(() => {
    if (!destination) return;
    if (!dirty && !hasPendingSaves) {
      leaving.current = true;
      location.assign(destination);
      return;
    }
    if (expired) {
      return;
    }
    if (dirty && draft) {
      enqueue({ qid: draft.qid, answer: writtenValues(draft.values), ...(deadline ? { finalSync: true } : {}) }, false);
    }
    // This effect resumes navigation only after pending changes have been flushed.
    void drainQueue(true).then((saved) => {
      if (saved) {
        leaving.current = true;
        location.assign(destination);
      } else {
        setDestination(undefined);
      }
    });
  }, [destination, dirty, hasPendingSaves, draft, expired, deadline, enqueue, drainQueue]);

  async function confirmLeaveExam() {
    if (!leaveDestination || leavingConfirm) return;
    setLeavingConfirm(true);
    try {
      if (dirty && draft && !expired) {
        enqueue({ qid: draft.qid, answer: writtenValues(draft.values), ...(deadline ? { finalSync: true } : {}) }, false);
      }
      if (queueRef.current.length > 0 || inFlightRef.current) {
        await drainQueue(true);
      }
    } finally {
      setLeavingConfirm(false);
    }
    leaving.current = true;
    leaveDialog.current?.close();
    location.assign(leaveDestination);
  }

  async function updateReviewFlag(questionId: string, flagged: boolean) {
    if (flagBusy) return;
    setFlagBusy(true);
    setFlagError("");
    try {
      if (guestTransport) updateServerAttempt(await guestTransport.mutate({ action: "save", qid: questionId, flagged }));
      else {
        const next = await postData<{ flagged: boolean }>(course, { action: "review-flag", attemptId: id, qid: questionId, flagged });
        const current = serverAttemptRef.current;
        if (current) {
          updateServerAttempt({
            ...current,
            flags: next.flagged
              ? [...new Set([...current.flags, questionId])] : current.flags.filter((value) => value !== questionId),
          });
        }
      }
      if (resultFilter === "flagged" && !flagged) {
        const next = attempt?.questions.findIndex(q => q.id !== questionId && attempt.flags.includes(q.id)) ?? -1;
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
  const draftAnswer = draft?.qid === current.id ? writtenValues(written) : undefined;
  const answered = attempt.answered + (draftAnswer === undefined ? 0 :
    Number(answerComplete(current, draftAnswer)) - Number(answerComplete(current, saved)));
  const isExam = attempt.kind ? attempt.kind !== "drill" : Boolean(attempt.version || attempt.customExamId);
  const formulaPage = attempt.version ? formulaPages[attempt.version] : undefined;
  const groups = resultGroups(attempt);
  const { missed, flagged } = groups;
  const effectiveAnswer = (qid: string) => draft?.qid === qid ? writtenValues(draft.values) : attempt.answers[qid];
  const unanswered = submitted ? groups.unanswered : attempt.questions.filter(q => !hasResponse(effectiveAnswer(q.id)));
  const partiallyAnswered = attempt.questions.filter(q => hasResponse(effectiveAnswer(q.id)) && !answerComplete(q, effectiveAnswer(q.id)));
  const shown = submitted ? groups[resultFilter] : attempt.questions;
  const selectFilter = (filter: ResultFilter) => {
    setResultFilter(filter);
    const list = groups[filter];
    if (list.length) {
      const at = filter === "all" ? index : attempt.questions.findIndex(q => q.id === list[0].id);
      jump(at, filter);
    }
  };
  const jump = (at: number, filter = resultFilter) => {
    if (navigator.current && window.matchMedia("(max-width: 54rem)").matches) navigator.current.open = false;
    if (!submitted) {
      if (draft && draft.qid === current.id) {
        const nextAnswer = writtenValues(draft.values);
        if (!sameAnswer(attempt.answers[draft.qid], nextAnswer)) {
          enqueue({ qid: draft.qid, answer: nextAnswer }, false);
        }
        setDraft(undefined);
      }
      setIndex(at);
      focusQuestion();
      enqueue({ cursor: at });
    } else {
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

  const failedSave = saveStatus === "Not saved" || Boolean((dirty || hasPendingSaves) && error);
  const savingActive = !failedSave && (dirty || hasPendingSaves || checking || submitting);
  const saveLabel = failedSave ? "Not saved" : expired ? (gradingDeferred ? "Time ended" : "Finishing…")
    : savingActive ? "Saving…" : "Saved";
  const answeredPct = Math.min(100, Math.round((answered / Math.max(1, attempt.total)) * 100));

  const navigatorPanel = <details className="panel navigator" ref={navigator}>
    <summary>
      <span>{submitted ? `Questions · ${shown.length} shown` : `Jump to question${flagged.length ? " · " + flagged.length + " flagged" : ""}`}</span>
      <ChevronDown size={16} className="accordion-chevron" aria-hidden="true" />
    </summary>
    {!submitted && <div className={styles.jumpLinks}>
      {unanswered.length > 0 && <button type="button" disabled={expired || submitting}
        onClick={() => checkBeforeSubmit(unanswered)}>Unanswered ({unanswered.length})</button>}
      {partiallyAnswered.length > 0 && <button type="button" disabled={expired || submitting}
        onClick={() => checkBeforeSubmit(partiallyAnswered)}>Partial ({partiallyAnswered.length})</button>}
      {flagged.length > 0 && <button type="button" disabled={expired || submitting}
        onClick={() => checkBeforeSubmit(flagged)}>Flagged ({flagged.length})</button>}
    </div>}
    <div className="question-numbers-scroll">
      <div className="question-numbers">{shown.map((question) => {
        const at = attempt.questions.findIndex(({ id: key }) => key === question.id);
        const result = attempt.feedback[question.id];
        const answer = effectiveAnswer(question.id);
        const state = submitted ? result?.correct ? "correct" : hasResponse(answer) ? "missed" : "unanswered"
          : answerComplete(question, answer) ? "answered" : hasResponse(answer) ? "partly answered" : "unanswered";
        const flagged = attempt.flags.includes(question.id);
        return <button key={question.id} type="button" data-state={state} data-flagged={flagged} aria-current={at === index ? "step" : undefined}
          aria-label={"Question " + (at + 1) + ", " + state + (flagged ? ", flagged" : "")} disabled={expired || submitting} onClick={() => jump(at)}>
          {at + 1}
          {state === "correct" || state === "answered" ? <Check size={11} aria-hidden /> :
            state === "missed" ? <X size={11} aria-hidden /> : state === "partly answered" ? <Minus size={11} aria-hidden /> : null}
        </button>;
      })}</div>
    </div>
    {!submitted && <button className="button secondary full" type="button" disabled={submitting || checking || expired || gradingDeferred} onClick={() => dialog.current?.showModal()}>Submit {isExam ? "exam" : "drill"}</button>}
  </details>;

  return <div className={`workspace ${styles.exam}`} style={{ marginTop: 0 }}>
    {!submitted ? (
      <div className="exam-status-bar" aria-label="Exam status">
        <div className="exam-status-row">
          <div className="exam-status-left">
            <strong style={{ fontSize: ".95rem" }}>{attempt.title}</strong>
            <span>{answered}/{attempt.total} answered</span>
            <span className="meta-pill">{attempt.mode === "study" ? "Study mode" : "Exam mode"}</span>
          </div>
          <div className="exam-status-right">
            <span className={"save-pill" + (failedSave ? " is-failed" : "")} role="status">
              {failedSave ? <AlertCircle size={15} aria-hidden /> :
                <span className={"save-dot" + (savingActive ? " is-saving" : "")} aria-hidden="true" />}
              {saveLabel}
              {failedSave && !expired && (
                <button className="save-retry-btn" type="button" onClick={() => void retryFailedSave()}>
                  Retry save
                </button>
              )}
            </span>
            {seconds !== undefined && (
              timerHidden ? (
                <button
                  type="button"
                  className={seconds < 300 ? "timer urgent timer-show-btn" : "timer timer-show-btn"}
                  onClick={() => setTimerHidden(false)}
                >
                  <Clock3 size={14} aria-hidden="true" />
                  Show timer
                </button>
              ) : (
                <span className={seconds < 300 ? "timer urgent" : "timer"}>
                  <Clock3 size={14} aria-hidden="true" />
                  <span role="timer" aria-label="Time remaining">{formatCountdown(seconds)}</span>
                  <span className="timer-divider" aria-hidden="true">|</span>
                  <button type="button" className="timer-toggle" onClick={() => setTimerHidden(true)}>
                    Hide timer
                  </button>
                </span>
              )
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
              disabled={submitting || checking || expired || gradingDeferred}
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
      <button className="inline-action" type="button" disabled={submitting || checking} onClick={() => void retryCorrections()}>Try again</button></Notice>}
    {error && <Notice error>{error} {(hasPendingSaves || dirty) && !expired
      ? <button className="inline-action" type="button" onClick={() => void retryFailedSave()}>Retry save</button>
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
        const count = groups[filter].length;
        return <button type="button" key={filter} disabled={!count} aria-pressed={resultFilter === filter}
          onClick={() => selectFilter(filter)}>{filter[0].toUpperCase() + filter.slice(1)} <span>{count}</span></button>;
      })}
    </div>}
    <div className="exam-grid">
      {navigatorPanel}
      <section className="panel question-panel" aria-labelledby="question-heading">
        <div className="question-meta-row">
          <h3 id="question-heading" tabIndex={-1} ref={heading}>Question {index + 1} <span>of {attempt.total}{submitted && resultFilter !== "all" ? ` · ${resultFilter} ${activeIndex + 1} of ${shown.length}` : ""}</span></h3>
          {!submitted ? (
            <button className="button secondary small" aria-pressed={isFlagged} type="button" disabled={expired || submitting}
              onClick={() => enqueue({ qid: current.id, ...(draftAnswer !== undefined ? { answer: draftAnswer } : {}), flagged: !isFlagged })}>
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
                disabled={submitted || expired || submitting || Boolean(review)} onChange={() => enqueue({ qid: current.id, answer: letter })} />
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
            disabled={!answerComplete(current, draftAnswer ?? saved) || checking || submitting || expired || gradingDeferred}
            onClick={() => void checkAnswer(current.id, draft?.qid === current.id ? draft : undefined)}>
            {checking ? "Checking…" : "Check answer"}
          </button>
        )}
        <div className="sr-only" role="status">{review ? (review.correct ? "Correct answer." : "Incorrect answer.") : ""}</div>
        {review && <Feedback guest={guest} course={course} review={review} question={current.id}
          attempt={attempt.id} tutor={tutor + "&question=" + encodeURIComponent(current.id)}
          guestReport={guestTransport?.reportQuestion} />}

        <div className="question-controls">
          <button className="button secondary" type="button" disabled={activeIndex <= 0 || expired || submitting} onClick={() => jumpTo(-1)}>
            Previous
          </button>
          <div className="question-controls-right">
            {activeIndex < shown.length - 1 && (
              <button className="button primary" type="button" disabled={expired || submitting} onClick={() => jumpTo(1)}>
                Next question
              </button>
            )}
            {submitted && activeIndex === shown.length - 1 &&
              <a className="button primary" href={reviewReturn}>{section === "history" ? "Back to history" : "Finish review"}</a>}
            {!submitted && activeIndex === shown.length - 1 && (
              <button className="button primary" type="button" disabled={submitting || checking || expired || gradingDeferred} onClick={() => dialog.current?.showModal()}>
                Submit {isExam ? "exam" : "drill"}
              </button>
            )}
          </div>
        </div>
      </section>
    </div>

    {submitted && !!attempt.objectives.length && (() => {
      const topics = [...new Set(attempt.objectives.map((objective) => objective.topic || "General"))];
      return <details className={"panel " + styles.performance}>
        <summary>Performance by objective</summary>
        <div className="button-row">
          <a className="text-link" href={courseLink(course) + "?view=review&section=objectives"}>Practice by objective</a>
          <a className="text-link" href={tutor + "&focus=plan"} rel="noreferrer">Study plan</a>
        </div>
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
      </details>;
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
          <strong>{answered} of {attempt.total} answered.</strong>{" "}
          {unanswered.length || partiallyAnswered.length ? "Check unfinished answers before grading." : "Submit to grade your answers."}
        </p>
        <div className={styles.checklist}>
          {unanswered.length > 0 && <button type="button" disabled={expired || submitting} onClick={() => checkBeforeSubmit(unanswered)}>
            {unanswered.length} unanswered <span>Go to question {nextIndex(unanswered) + 1}</span>
          </button>}
          {partiallyAnswered.length > 0 && <button type="button" disabled={expired || submitting} onClick={() => checkBeforeSubmit(partiallyAnswered)}>
            {partiallyAnswered.length} partially answered <span>Check answers</span>
          </button>}
          {flagged.length > 0 && <button type="button" disabled={expired || submitting} onClick={() => checkBeforeSubmit(flagged)}>
            {flagged.length} flagged <span>Review flags</span>
          </button>}
        </div>
        <div className="app-dialog-actions">
          <form method="dialog"><button className="button secondary" autoFocus>Keep working</button></form>
          <button className="button primary" type="button" disabled={submitting || checking || expired || gradingDeferred} onClick={() => void submit()}>
            Submit {isExam ? "exam" : "drill"}
          </button>
        </div>
      </div>
    </dialog>

    <dialog ref={leaveDialog} className="app-dialog" aria-labelledby="leave-exam-title" closedby="any"
      onClose={() => setLeaveDestination(undefined)}
      onClick={(event) => { if (event.target === event.currentTarget) event.currentTarget.close(); }}>
      <div className="app-dialog-head">
        <h2 id="leave-exam-title">Leave timed exam?</h2>
        <button
          type="button"
          className="icon-button ghost"
          aria-label="Close dialog"
          onClick={() => leaveDialog.current?.close()}
        >
          <X size={18} aria-hidden="true" />
        </button>
      </div>
      <div className="app-dialog-body">
        <p className="app-dialog-copy">
          Your timer{seconds !== undefined ? ` (${formatCountdown(seconds)} remaining)` : ""} will keep running if you leave. You have answered {answered} of {attempt.total} questions and {dirty || hasPendingSaves ? "your latest changes will save before leaving" : "your progress is saved"}.
        </p>
        <div className="app-dialog-actions">
          <form method="dialog"><button className="button secondary" autoFocus>Stay in exam</button></form>
          <button className="button primary" type="button" disabled={leavingConfirm} onClick={() => void confirmLeaveExam()}>
            {leavingConfirm ? "Leaving…" : "Leave exam"}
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

function Feedback({ guest, course, review, question, attempt, tutor, guestReport }: {
  guest?: boolean; course: string; review: QuestionReview; question: string; attempt: string; tutor: string;
  guestReport?: GuestExamTransport["reportQuestion"];
}) {
  const rationale = review.rationale.replace(/\s*\|\s*/g, "; ").replace(/([A-Za-z])(?:19|20)\d{2}(?=[-\s])/g, "$1");
  const {items,save,status}=useStudy(course);
  const confidenceId="confidence:"+question;
  const tone = review.correct ? "good" : review.response ? "wrong" : "caution";
  const Icon = review.correct ? CheckCircle2 : review.response ? XCircle : AlertCircle;

  return <div className={"feedback " + tone}>
    <div className="feedback-title">
      <Icon size={17} aria-hidden="true" />
      <span>{review.correct ? "Correct" : review.response ? "Incorrect" : "Unanswered"}{review.answer ? " · Answer " + review.answer : ""}</span>
    </div>
    {review.fieldResults && <ul className="content-list">
      {review.fieldResults.map((field) => <li className="content-row" key={field.id}>
        <div><strong>{field.label}</strong><p>Your answer: {field.response || "Blank"} · Correct answer: {field.expected}{field.unit ? " " + field.unit : ""}</p></div>
        <span className={"status-tag " + (field.correct ? "correct" : field.response ? "danger" : "missed")}>
          {field.correct ? "Correct" : field.response ? "Review" : "Unanswered"}
        </span>
      </li>)}
    </ul>}
    {review.answerText && <p>{review.answerText}</p>}
    {rationale && <p style={{whiteSpace:"pre-line"}}><strong>Explanation</strong><br />{rationale}</p>}
    <SourceLinks course={course} sources={review.sources} maxVisible={3} />
    <details className="review-actions"><summary>Practice this concept</summary>
      <div className="button-row">
        <a className="button secondary small" href={tutor+"&mode=compare"}>Compare choices</a>
        <a className="button secondary small" href={tutor+"&mode="+(review.fieldResults?"calculation":"teach")}>Walk through it</a>
        <a className="button secondary small" href={tutor+"&mode=quiz"}>Similar questions</a>
        <a className="button secondary small" href={tutor+"&mode=cards"}>Make flashcards</a>
      </div>
      <div className="button-row" role="group" aria-label="Confidence"><span>Confidence</span>
        {["Unsure","Getting there","Confident"].map((label,index)=><button key={label} className="filter-chip" disabled={status==="Loading…"} aria-pressed={items.some(i=>i.id===confidenceId&&i.confidence===index+1)} onClick={()=>save({kind:"note",id:confidenceId,confidence:index+1,title:label,body:"",objectiveIds:review.objectiveIds,updatedAt:Date.now()})}>{label}</button>)}
      </div>
    </details>
    <div className="feedback-footer">
      {(
        <a className="button secondary small" href={tutor} rel="noreferrer">
          <MessageCircle size={14} aria-hidden="true" />
          Explain with Tutor
        </a>
      )}
      {guest && guestReport
        ? <GuestQuestionReport key={question} questionId={question} send={(qid, category) => guestReport({ qid, category })} />
        : <QuestionReport key={question} course={course} attemptId={attempt} questionId={question} />}
    </div>
  </div>;
}
