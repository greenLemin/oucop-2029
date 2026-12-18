"use client";
import {useStudy} from "./useStudy";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  BookOpen,
  Check,
  Eraser,
  Minus,
  Bookmark,
  CheckCircle2,
  ChevronDown,
  Clock3,
  FileText,
  Keyboard,
  Layers,
  MessageCircle,
  Pause,
  Play,
  Strikethrough,
  X,
  XCircle,
} from "lucide-react";
import { courseLink, sourceLink } from "@/lib/finals/links";
import { safeStudyLink } from "@/lib/finals/study-items";
import { answerComplete, sameAnswer, writtenValues } from "@/lib/finals/answers";
import { applyOptimisticAttempt, enqueueSave, saveMismatch, type QueuedSave } from "@/lib/finals/exam-queue";
import { effectiveQuestionAnswer, reconcilePendingChoice, resolvePendingAnswer, type PendingChoice } from "@/lib/finals/exam-recovery";
import { choices } from "@/lib/finals/types";
import { examDocumentId, isMockVersion } from "@/lib/finals/premade";
import type { Answer, Attempt, Choice, QuestionReview } from "@/lib/finals/types";
import { attemptLink, getData, messageFrom, postData } from "./client";
import { ExamCalculator } from "./ExamCalculator";
import { ExamReferenceDrawer } from "./ExamReferenceDrawer";
import {
  loadQuestionMarks,
  saveQuestionMarks,
  splitBlockSegments,
  toggleHighlightRange,
  type QuestionMarks,
  type StemHighlight,
} from "./exam-annotations";
import { GuestQuestionReport, QuestionReport } from "./QuestionReport";
import { Notice, SourceLinks, cleanSourceLabel } from "./Shared";
import styles from "./Exam.module.css";

const resultFilters = ["all", "missed", "flagged", "correct", "incorrect", "unanswered"] as const;
type ResultFilter = typeof resultFilters[number];
const activeFilters = ["all", "unanswered", "flagged"] as const;
type ActiveFilter = typeof activeFilters[number];
const reviewFilters = ["all", "unanswered", "partial", "flagged"] as const;
type ReviewFilter = typeof reviewFilters[number];

function hasResponse(answer: Answer | undefined) {
  return typeof answer === "string" ? Boolean(answer.trim()) : Boolean(answer && Object.values(answer).some(v => v.trim()));
}

type ServerClock = { time: number; received: number };

function remainingMs(deadline: number, serverClock: ServerClock, now: number) {
  const serverNow = serverClock.time + Math.max(0, now - serverClock.received);
  return Math.max(0, deadline - serverNow);
}

export function ExamTimer({ deadline, serverClock }: { deadline: number; serverClock: ServerClock }) {
  const [now, setNow] = useState(serverClock.received);

  useEffect(() => {
    let timer: number | undefined;
    const sync = () => {
      const current = performance.now();
      setNow(current);
      return remainingMs(deadline, serverClock, current);
    };
    const stop = () => {
      if (timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
      }
    };
    const start = () => {
      if (timer !== undefined || document.visibilityState === "hidden") return;
      if (remainingMs(deadline, serverClock, performance.now()) <= 0) return;
      timer = window.setInterval(() => {
        if (sync() <= 0) stop();
      }, 1000);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        stop();
      } else if (sync() > 0) {
        start();
      }
    };
    start();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [deadline, serverClock]);

  const effectiveNow = Math.max(now, serverClock.received);
  const seconds = Math.ceil(remainingMs(deadline, serverClock, effectiveNow) / 1000);

  return (
    <span className={seconds < 300 ? "timer urgent" : "timer"} role="timer" aria-label="Time remaining">
      <Clock3 size={14} aria-hidden="true" />
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
    </span>
  );
}

export function resultGroups(attempt: Attempt, flagSet: ReadonlySet<string> = new Set(attempt.flags)) {
  const all = attempt.questions;
  const missed: Attempt["questions"] = [];
  const flagged: Attempt["questions"] = [];
  const correct: Attempt["questions"] = [];
  const incorrect: Attempt["questions"] = [];
  const unanswered: Attempt["questions"] = [];
  for (const question of all) {
    const feedback = attempt.feedback[question.id];
    const responded = hasResponse(attempt.answers[question.id]);
    if (flagSet.has(question.id)) flagged.push(question);
    if (feedback?.correct) {
      correct.push(question);
    } else if (feedback?.correct === false) {
      missed.push(question);
      if (responded) incorrect.push(question);
    }
    if (!responded) unanswered.push(question);
  }
  return { all, missed, flagged, correct, incorrect, unanswered };
}

type Draft = { qid: string; values: Record<string, string> };
type Changes = QueuedSave;

const shiftedDigits = ["!", "@", "#", "$", "%"] as const;

function sameChoices(a: readonly Choice[] | undefined, b: readonly Choice[] | undefined) {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((value, i) => value === right[i]);
}

function isEditableTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    const type = (target as HTMLInputElement).type.toLowerCase();
    return !["radio", "checkbox", "button", "submit", "reset"].includes(type);
  }
  return false;
}

function shiftDigitIndex(event: KeyboardEvent) {
  if (!event.shiftKey) return -1;
  if (event.code >= "Digit1" && event.code <= "Digit5") return Number(event.code.slice(5)) - 1;
  if (event.key >= "1" && event.key <= "5") return Number(event.key) - 1;
  return shiftedDigits.indexOf(event.key as typeof shiftedDigits[number]);
}

function choiceKeyIndex(event: KeyboardEvent) {
  if (event.shiftKey) return -1;
  if (event.key >= "1" && event.key <= "5") return Number(event.key) - 1;
  return choices.indexOf(event.key.toUpperCase() as Choice);
}
export type GuestExamTransport = {
  retryMissed?: () => Promise<void>;
  load: (signal?: AbortSignal) => Promise<Attempt>;
  mutate: (body: Record<string, unknown>) => Promise<Attempt>;
  reportQuestion: (body: { qid: string; category: string; note?: string; comment?: string }) => Promise<{ id: string; status: string; detail: string | null }>;
};

function formatCountdown(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function Exam({ customOnly, course, id, initialQuestion, formulaPages, pointsPerQuestion, guestTransport }: {
  customOnly?: boolean; course: string; id: string; initialQuestion?: string; formulaPages: Record<string, number>; pointsPerQuestion?: number; guestTransport?: GuestExamTransport;
}) {
  const { items: studyItems, save: saveStudy, status: studyStatus } = useStudy(course);
  const [serverAttempt, setServerAttempt] = useState<Attempt>();
  const serverAttemptRef = useRef<Attempt | undefined>(undefined);
  const [optimisticSaves, setOptimisticSaves] = useState<QueuedSave[]>([]);
  const inFlightRef = useRef<QueuedSave | null>(null);
  const queueRef = useRef<QueuedSave[]>([]);
  const drainPromiseRef = useRef<Promise<boolean> | null>(null);
  const syncPausedRef = useRef(false);
  const [index, setIndex] = useState(0);
  const [deadlineReached, setDeadlineReached] = useState(false);
  const [checking, setChecking] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [leavingConfirm, setLeavingConfirm] = useState(false);
  const [saveStatus, setSaveStatus] = useState<"" | "Saving…" | "Saved" | "Not saved">("");
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [resultFilter, setResultFilter] = useState<ResultFilter>("all");
  const [activeFilter, setActiveFilter] = useState<ActiveFilter>("all");
  const [filterNotice, setFilterNotice] = useState("");
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewFilter, setReviewFilter] = useState<ReviewFilter>("all");
  const activeFilterRef = useRef<ActiveFilter>("all");
  const filterNoticeTimer = useRef<number | undefined>(undefined);
  const [destination, setDestination] = useState<string>();
  const [leaveDestination, setLeaveDestination] = useState<string>();
  const [timerHidden, setTimerHidden] = useState(false);
  const leaving = useRef(false);
  const retryId = useRef<string | undefined>(undefined);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState("");
  const [flagBusy, setFlagBusy] = useState(false);
  const [flagError, setFlagError] = useState("");
  const [serverClock, setServerClock] = useState<ServerClock>({ time: 0, received: 0 });
  const finalSyncDraft = useRef<Draft | undefined>(undefined);
  const syncClock = useCallback((data: Attempt) => {
    const received = performance.now();
    setServerClock({ time: data.serverTime, received });
    setDeadlineReached(Boolean(data.deadline && !data.submittedAt && data.deadline <= data.serverTime));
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
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const leaveDialog = useRef<HTMLDialogElement>(null);
  const shortcutsDialog = useRef<HTMLDialogElement>(null);
  const navigator = useRef<HTMLDetailsElement>(null);
  const navigatorScroll = useRef<HTMLDivElement>(null);
  const referenceTriggerRef = useRef<HTMLButtonElement>(null);
  const [referenceOpen, setReferenceOpen] = useState(false);
  const [activeFieldId, setActiveFieldId] = useState<string>();
  const [marksByQuestion, setMarksByQuestion] = useState<Record<string, QuestionMarks>>({});
  const [draft, setDraft] = useState<Draft>();
  const [pendingChoice, setPendingChoice] = useState<PendingChoice>();
  const [optimisticEliminated, setOptimisticEliminated] = useState<Record<string, Choice[]>>({});
  const queuedEliminated = useRef<{ qid: string; eliminated: Choice[] } | undefined>(undefined);
  const triedDraft = useRef<Draft | undefined>(undefined);
  const attempt = serverAttempt ? applyOptimisticAttempt(serverAttempt, optimisticSaves) : undefined;
  const hasPendingSaves = optimisticSaves.length > 0;
  const pending = hasPendingSaves || checking;
  const deadline = attempt?.deadline;
  const submittedAt = attempt?.submittedAt;
  const paused = Boolean(!submittedAt && typeof attempt?.pausedAt === "number" && typeof attempt?.pausedRemainingMs === "number");
  const isTimed = Boolean(deadline || paused);
  const pauseSeconds = paused ? Math.max(0, Math.ceil((attempt?.pausedRemainingMs ?? 0) / 1000)) : undefined;
  const gradingDeferred = Boolean(attempt?.gradingDeferred);
  const expired = Boolean(!paused && deadline && !submittedAt && (deadlineReached || deadline <= serverClock.time));

  useEffect(() => {
    const controller = new AbortController();
    void (guestTransport ? guestTransport.load(controller.signal) : getData<Attempt>(course, { view: "attempt", id }, controller.signal)).then((data) => {
      const initial = data.questions.findIndex((question) => question.id === initialQuestion);
      queueRef.current = [];
      inFlightRef.current = null;
      syncPausedRef.current = false;
      setOptimisticSaves([]);
      syncClock(data);
      updateServerAttempt(data);
      setDraft(undefined);
      setPendingChoice(undefined);
      setSaveStatus("");
      setActiveFilter("all");
      activeFilterRef.current = "all";
      setFilterNotice("");
      setReviewOpen(false);
      setReviewFilter("all");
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
    if (!deadline || submittedAt || deadline <= serverClock.time) return;
    let timer: number | undefined;
    const scheduleTimeout = (delay: number) => {
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const left = remainingMs(deadline, serverClock, performance.now());
        if (left <= 0) setDeadlineReached(true);
        else scheduleTimeout(left);
      }, Math.min(Math.max(0, delay), 2_147_483_647));
    };
    const initialNow = serverClock.received;
    scheduleTimeout(remainingMs(deadline, serverClock, initialNow));
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") return;
      const left = remainingMs(deadline, serverClock, performance.now());
      if (left <= 0) {
        if (timer !== undefined) {
          window.clearTimeout(timer);
          timer = undefined;
        }
        setDeadlineReached(true);
      } else {
        scheduleTimeout(left);
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [deadline, submittedAt, serverClock]);

  useEffect(() => {
    const compact = window.matchMedia("(max-width: 54rem)");
    const syncNavigator = () => {
      if (navigator.current) navigator.current.open = !compact.matches;
    };
    syncNavigator();
    compact.addEventListener("change", syncNavigator);
    return () => compact.removeEventListener("change", syncNavigator);
  }, [attempt?.id]);

  useEffect(() => {
    const root = document.documentElement;
    const focusPage = document.querySelector<HTMLElement>(".focus-page");
    const updateStickyOffset = () => {
      const headerHeight = document.querySelector(".site-header")?.getBoundingClientRect().height ?? 0;
      const statusHeight = document.querySelector(".exam-status-bar")?.getBoundingClientRect().height ?? 0;
      const offset = `${Math.ceil(headerHeight + statusHeight + 16)}px`;
      root.style.setProperty("--focus-sticky-height", offset);
      focusPage?.style.setProperty("--focus-sticky-height", offset);
    };
    updateStickyOffset();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(updateStickyOffset) : null;
    const header = document.querySelector(".site-header");
    const statusBar = document.querySelector(".exam-status-bar");
    if (header) observer?.observe(header);
    if (statusBar) observer?.observe(statusBar);
    window.addEventListener("resize", updateStickyOffset);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", updateStickyOffset);
      root.style.removeProperty("--focus-sticky-height");
      focusPage?.style.removeProperty("--focus-sticky-height");
    };
  }, [attempt?.id, submittedAt]);

  useEffect(() => {
    activeFilterRef.current = activeFilter;
  }, [activeFilter]);

  useEffect(() => () => window.clearTimeout(filterNoticeTimer.current), []);

  useEffect(() => {
    const tile = navigatorScroll.current?.querySelector<HTMLButtonElement>('[aria-current="step"]');
    if (!tile) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    tile.scrollIntoView({ block: "nearest", inline: "nearest", behavior: reduced ? "instant" : "smooth" });
  }, [index, activeFilter, resultFilter, submittedAt, reviewOpen, attempt?.id]);

  const showFilterNotice = useCallback((message: string) => {
    setFilterNotice(message);
    window.clearTimeout(filterNoticeTimer.current);
    if (message) {
      filterNoticeTimer.current = window.setTimeout(() => setFilterNotice(""), 5000);
    }
  }, []);

  const applyPostSave = useCallback((changes: QueuedSave, next: Attempt) => {
    const qid = typeof changes.qid === "string" ? changes.qid : "";
    if (changes.answer !== undefined) {
      setDraft((current) => current?.qid === qid && sameAnswer(next.answers[qid], writtenValues(current.values)) ? undefined : current);
      setPendingChoice((current) => reconcilePendingChoice(current, next, qid, false));
    }
    if (changes.eliminated !== undefined && queuedEliminated.current?.qid !== qid) {
      setOptimisticEliminated((current) => {
        if (!(qid in current)) return current;
        const updated = { ...current };
        delete updated[qid];
        return updated;
      });
    }
    if (!next.submittedAt && activeFilterRef.current === "unanswered" && next.questions.every((q) => hasResponse(next.answers[q.id]))) {
      setActiveFilter("all");
      activeFilterRef.current = "all";
      showFilterNotice("All questions answered — showing all.");
    } else if (!next.submittedAt && activeFilterRef.current === "flagged" && next.flags.length === 0) {
      setActiveFilter("all");
      activeFilterRef.current = "all";
      showFilterNotice("No flagged questions left — showing all.");
    } else if (changes.flagged === true) {
      showFilterNotice("");
    }
    if (typeof changes.cursor === "number") {
      setIndex(next.cursor);
      focusQuestion();
    }
  }, [focusQuestion, showFilterNotice]);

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
        if (!base.submittedAt && typeof base.pausedAt === "number" && typeof base.pausedRemainingMs === "number") {
          return false;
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
            setPendingChoice(undefined);
            setReviewOpen(false);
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
            setPendingChoice(undefined);
            if (item.eliminated !== undefined && typeof item.qid === "string" && queuedEliminated.current?.qid !== item.qid) {
              const failedQid = item.qid;
              setOptimisticEliminated((current) => {
                if (!(failedQid in current)) return current;
                const updated = { ...current };
                delete updated[failedQid];
                return updated;
              });
            }
            setSaveStatus("Not saved");
            setError(next.deadline && next.deadline <= next.serverTime
              ? "Time ended before this change could be saved."
              : "This attempt changed on another device. Your latest saved progress is shown. Try your action again.");
            return false;
          }
          inFlightRef.current = null;
          updateServerAttempt(next);
          syncOptimistic();
          applyPostSave(item, next);
        } catch (cause) {
          queueRef.current = [item, ...queueRef.current];
          inFlightRef.current = null;
          syncPausedRef.current = true;
          syncOptimistic();
          if (item.eliminated !== undefined && typeof item.qid === "string" && queuedEliminated.current?.qid !== item.qid) {
            const failedQid = item.qid;
            setOptimisticEliminated((current) => {
              if (!(failedQid in current)) return current;
              const updated = { ...current };
              delete updated[failedQid];
              return updated;
            });
          }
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
  }, [id, mutate, syncClock, syncOptimistic, updateServerAttempt, applyPostSave]);

  const enqueue = useCallback((change: QueuedSave, startDrain = true) => {
    const base = serverAttemptRef.current;
    if (!base || base.submittedAt) return;
    if (!base.submittedAt && typeof base.pausedAt === "number" && typeof base.pausedRemainingMs === "number") return;
    queueRef.current = enqueueSave(queueRef.current, change);
    syncOptimistic();
    if (startDrain) void drainQueue(true);
  }, [drainQueue, syncOptimistic]);

  const save = useCallback(async (changes: Changes) => {
    enqueue(changes, false);
    return drainQueue(true);
  }, [enqueue, drainQueue]);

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

  const togglePause = useCallback(async () => {
    const base = serverAttemptRef.current;
    if (!base || base.submittedAt || gradingDeferred || pending) return;
    const currentlyPaused = typeof base.pausedAt === "number" && typeof base.pausedRemainingMs === "number";
    if (!currentlyPaused && !base.deadline) return;
    setError("");
    try {
      if (!currentlyPaused && draft) {
        enqueue({ qid: draft.qid, answer: writtenValues(draft.values), finalSync: true }, false);
        if (!await drainQueue(true)) return;
      }
      const latest = serverAttemptRef.current;
      if (!latest || latest.submittedAt) return;
      setSaveStatus("Saving…");
      const next = await mutate({
        action: currentlyPaused ? "resume" : "pause",
        id,
        revision: latest.revision,
      });
      syncClock(next);
      updateServerAttempt(next);
      setSaveStatus("Saved");
      if (currentlyPaused) focusQuestion();
    } catch (cause) {
      setSaveStatus("Not saved");
      setError(messageFrom(cause));
    }
  }, [draft, focusQuestion, gradingDeferred, id, mutate, syncClock, updateServerAttempt, pending, enqueue, drainQueue]);

  useEffect(() => {
    if (!draft || submittedAt || expired || paused || submitting || triedDraft.current === draft) return;
    const estimatedNow = serverClock.time + Math.max(0, performance.now() - serverClock.received);
    const nearDeadline = Boolean(deadline && deadline - estimatedNow < 1500);
    const timer = window.setTimeout(() => {
      triedDraft.current = draft;
      enqueue({ qid: draft.qid, answer: writtenValues(draft.values), ...(nearDeadline ? { finalSync: true } : {}) });
    }, nearDeadline ? 0 : 650);
    return () => window.clearTimeout(timer);
  }, [draft, submittedAt, expired, paused, submitting, deadline, serverClock, enqueue]);

  const submit = useCallback(async () => {
    if (submitting || checking || !serverAttemptRef.current || serverAttemptRef.current.submittedAt || gradingDeferred) return;
    setError("");
    setSubmitting(true);
    leaveDialog.current?.close();
    try {
      const unsaved = resolvePendingAnswer(
        serverAttemptRef.current ? applyOptimisticAttempt(serverAttemptRef.current, optimisticSaves) : undefined,
        draft,
        pendingChoice,
      );
      if (unsaved) {
        enqueue({ qid: unsaved.qid, answer: unsaved.answer, finalSync: true }, false);
      } else if (draft) {
        enqueue({ qid: draft.qid, answer: writtenValues(draft.values), finalSync: true }, false);
      }
      const flushed = await drainQueue(true);
      const latest = serverAttemptRef.current;
      if (!latest) return;
      if (!flushed && !latest.submittedAt) return;
      if (unsaved && latest.submittedAt && !sameAnswer(latest.answers[unsaved.qid], unsaved.answer)) {
        setError("Your last answer did not sync before time ended. The result uses your saved answers.");
      }
      const next = latest.submittedAt ? latest : await mutate({ action: "submit", id, revision: latest.revision });
      syncClock(next);
      updateServerAttempt(next);
      if (!next.submittedAt) throw new Error("The attempt changed while submitting. Submit again to grade the latest saved answers.");
      setReviewOpen(false);
      setSaveStatus("");
      setIndex(0);
      setDraft(undefined);
      setPendingChoice(undefined);
      requestAnimationFrame(() => summaryHeading.current?.focus());
    } catch (cause) { setError(messageFrom(cause)); }
    finally { setSubmitting(false); }
  }, [submitting, checking, draft, pendingChoice, optimisticSaves, enqueue, drainQueue, mutate, id, gradingDeferred, syncClock, updateServerAttempt]);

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
          else if (pendingChoice && !sameAnswer(latest.answers[pendingChoice.qid], pendingChoice.answer))
            setError("Your last answer did not sync before time ended. The result uses your saved answers.");
          setDraft(undefined);
          setPendingChoice(undefined);
          setReviewOpen(false);
          requestAnimationFrame(() => summaryHeading.current?.focus());
        }
      } catch (cause) {
        if (!controller.signal.aborted) setError(messageFrom(cause));
      } finally { inFlight = false; }
    };
    const timer = gradingDeferred ? undefined : window.setInterval(() => void finish(), 500);
    void finish();
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [expired, submitting, draft, pendingChoice, enqueue, drainQueue, course, id, guestTransport, gradingDeferred, updateServerAttempt]);

  const pendingAnswer = resolvePendingAnswer(attempt, draft, pendingChoice);
  const dirty = Boolean(pendingAnswer);
  const activeTimedExam = Boolean(attempt && !attempt.submittedAt && attempt.deadline && !expired && !paused);

  const retryFailedSave = useCallback(async () => {
    if (pendingAnswer && !expired) {
      enqueue({ qid: pendingAnswer.qid, answer: pendingAnswer.answer, ...(deadline ? { finalSync: true } : {}) }, false);
    } else if (dirty && draft && !expired) {
      enqueue({ qid: draft.qid, answer: writtenValues(draft.values), ...(deadline ? { finalSync: true } : {}) }, false);
    }
    await drainQueue(true);
  }, [pendingAnswer, dirty, draft, expired, deadline, enqueue, drainQueue]);

  useEffect(() => {
    if (!pendingAnswer || submittedAt || expired) return;
    const onOnline = () => {
      if (submitting || checking) return;
      enqueue({ qid: pendingAnswer.qid, answer: pendingAnswer.answer, finalSync: Boolean(deadline) });
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [pendingAnswer, submittedAt, expired, submitting, checking, deadline, enqueue]);

  async function retryCorrections() {
    if (submitting || checking) return;
    await retryFailedSave();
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
    if (expired) return;
    if (pendingAnswer) {
      enqueue({ qid: pendingAnswer.qid, answer: pendingAnswer.answer, finalSync: Boolean(deadline) }, false);
    } else if (draft) {
      enqueue({ qid: draft.qid, answer: writtenValues(draft.values), finalSync: Boolean(deadline) }, false);
    }
    void drainQueue(true).then((saved) => {
      if (saved) {
        leaving.current = true;
        location.assign(destination);
      } else {
        setDestination(undefined);
      }
    });
  }, [destination, dirty, hasPendingSaves, pendingAnswer, draft, expired, deadline, enqueue, drainQueue]);

  async function confirmLeaveExam() {
    if (!leaveDestination || leavingConfirm) return;
    setLeavingConfirm(true);
    try {
      if (pendingAnswer && !expired) {
        enqueue({ qid: pendingAnswer.qid, answer: pendingAnswer.answer, ...(deadline ? { finalSync: true } : {}) }, false);
      } else if (draft && !expired) {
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

  useEffect(() => {
    const queued = queuedEliminated.current;
    if (!queued || submitting || checking || !attempt || attempt.submittedAt || expired || paused) return;
    queuedEliminated.current = undefined;
    if (!sameChoices(attempt.eliminated?.[queued.qid], queued.eliminated)) {
      enqueue({ qid: queued.qid, eliminated: queued.eliminated });
    }
  }, [submitting, checking, attempt, expired, paused, enqueue]);

  const toggleEliminated = useCallback((qid: string, letter: Choice) => {
    if (!attempt || attempt.submittedAt !== null || expired || paused || attempt.feedback[qid]) return;
    const currentList = optimisticEliminated[qid] ?? attempt.eliminated?.[qid] ?? [];
    const nextList = currentList.includes(letter)
      ? currentList.filter((item) => item !== letter)
      : choices.filter((item) => item === letter || currentList.includes(item));
    setOptimisticEliminated((current) => ({ ...current, [qid]: nextList }));
    if (inFlightRef.current || queueRef.current.length > 0) {
      queuedEliminated.current = { qid, eliminated: nextList };
      return;
    }
    enqueue({ qid, eliminated: nextList });
  }, [attempt, expired, paused, optimisticEliminated, enqueue]);

  const selectChoice = useCallback((qid: string, letter: Choice) => {
    if (!attempt || attempt.submittedAt !== null || expired || paused || pending || attempt.feedback[qid]) return;
    const currentList = optimisticEliminated[qid] ?? attempt.eliminated?.[qid] ?? [];
    if (currentList.includes(letter)) {
      const nextList = currentList.filter((item) => item !== letter);
      setOptimisticEliminated((current) => ({ ...current, [qid]: nextList }));
      if (queuedEliminated.current?.qid === qid) queuedEliminated.current = undefined;
      enqueue({ qid, answer: letter, eliminated: nextList });
      return;
    }
    setPendingChoice({ qid, answer: letter });
    enqueue({ qid, answer: letter });
  }, [attempt, expired, paused, optimisticEliminated, pending, enqueue]);

  const attemptQuestions = attempt?.questions;
  const attemptFlags = attempt?.flags;

  const questionIndexById = useMemo(() => {
    const map = new Map<string, number>();
    attemptQuestions?.forEach((question, idx) => {
      map.set(question.id, idx);
    });
    return map;
  }, [attemptQuestions]);

  const flagSet: ReadonlySet<string> = useMemo(() => new Set(attemptFlags), [attemptFlags]);

  const groups = useMemo(
    () => (attempt ? resultGroups(attempt, flagSet) : { all: [], missed: [], flagged: [], correct: [], incorrect: [], unanswered: [] }),
    [attempt, flagSet],
  );

  const draftAnswer = useMemo(() => (draft ? writtenValues(draft.values) : undefined), [draft]);

  const { unanswered, partiallyAnswered } = useMemo(() => {
    if (!attempt) return { unanswered: [] as Attempt["questions"], partiallyAnswered: [] as Attempt["questions"] };
    const isSubmitted = attempt.submittedAt !== null;
    const missing: Attempt["questions"] = [];
    const partial: Attempt["questions"] = [];
    for (const question of attempt.questions) {
      const answer = effectiveQuestionAnswer(attempt.answers, question.id, draft, pendingChoice);
      const responded = hasResponse(answer);
      if (!isSubmitted && !responded) missing.push(question);
      if (responded && !answerComplete(question, answer)) partial.push(question);
    }
    return {
      unanswered: isSubmitted ? groups.unanswered : missing,
      partiallyAnswered: partial,
    };
  }, [attempt, draft, pendingChoice, groups.unanswered]);

  const updateReviewFlag = useCallback(async (questionId: string, flagged: boolean) => {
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
      if (resultFilter === "flagged" && !flagged && attempt) {
        const nextIdx = attempt.questions.findIndex((q) => q.id !== questionId && flagSet.has(q.id));
        if (nextIdx >= 0) {
          const url = new URL(location.href);
          url.searchParams.set("result", resultFilter);
          url.searchParams.set("question", attempt.questions[nextIdx].id);
          history.replaceState(history.state, "", url);
          setIndex(nextIdx);
          focusQuestion();
        } else {
          setResultFilter("all");
        }
      }
    } catch (cause) {
      setFlagError(messageFrom(cause));
    } finally {
      setFlagBusy(false);
    }
  }, [attempt, course, flagBusy, flagSet, focusQuestion, guestTransport, id, resultFilter, updateServerAttempt]);

  useLayoutEffect(() => {
    if (!attempt) return;
    const isSubmitted = attempt.submittedAt !== null;
    const question = attempt.questions[index];
    if (!question) return;
    const review = attempt.feedback[question.id];
    const savedAnswer = attempt.answers[question.id];
    const writtenVals = draft?.qid === question.id ? draft.values : typeof savedAnswer === "object" ? savedAnswer : {};
    const currentDraftChanges: Changes = draft?.qid === question.id ? { qid: question.id, answer: writtenValues(writtenVals) } : {};
    const inProgressShown = activeFilter === "unanswered" ? unanswered
      : activeFilter === "flagged" ? groups.flagged
      : attempt.questions;
    const shownList = isSubmitted
      ? groups[resultFilter]
      : (activeFilter !== "all" && inProgressShown.length === 0 ? attempt.questions : inProgressShown);
    const activeIdx = shownList.findIndex((q) => q.id === question.id);
    const isCurrentFlagged = flagSet.has(question.id);
    const navigateBy = (offset: number) => {
      const target = shownList[activeIdx + offset];
      if (!target) return;
      const at = questionIndexById.get(target.id);
      if (at === undefined) return;
      if (navigator.current && window.matchMedia("(max-width: 54rem)").matches) navigator.current.open = false;
      if (!isSubmitted) enqueue({ ...currentDraftChanges, cursor: at });
      else {
        const url = new URL(location.href);
        url.searchParams.set("result", resultFilter);
        url.searchParams.set("question", attempt.questions[at].id);
        history.replaceState(history.state, "", url);
        setIndex(at);
        focusQuestion();
      }
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      if (shortcutsDialog.current?.open) {
        if (event.key === "?") {
          event.preventDefault();
          shortcutsDialog.current.close();
        }
        return;
      }
      if (isEditableTarget(event.target)) return;

      if (event.key === "?") {
        event.preventDefault();
        shortcutsDialog.current?.showModal();
        return;
      }
      if (reviewOpen) return;
      if (paused) return;

      const lower = event.key.toLowerCase();
      if (!event.shiftKey && (event.key === "ArrowLeft" || lower === "p")) {
        if (activeIdx > 0 && !pending && !expired) {
          event.preventDefault();
          navigateBy(-1);
        }
        return;
      }
      if (!event.shiftKey && (event.key === "ArrowRight" || lower === "n")) {
        if (activeIdx < shownList.length - 1 && !pending && !expired) {
          event.preventDefault();
          navigateBy(1);
        }
        return;
      }
      if (!event.shiftKey && lower === "f") {
        event.preventDefault();
        if (!isSubmitted) {
          if (!pending && !expired) enqueue({ qid: question.id, ...currentDraftChanges, flagged: !isCurrentFlagged });
        } else if (!flagBusy) {
          void updateReviewFlag(question.id, !isCurrentFlagged);
        }
        return;
      }
      if (!event.shiftKey && lower === "c") {
        if (!isSubmitted && attempt.mode === "study" && !review && !pending && !expired && !gradingDeferred &&
            answerComplete(question, currentDraftChanges.answer ?? savedAnswer)) {
          event.preventDefault();
          void checkAnswer(question.id, draft?.qid === question.id ? draft : undefined);
        }
        return;
      }

      if (question.fields?.length || isSubmitted || expired || review) return;

      const strikeIdx = shiftDigitIndex(event);
      if (strikeIdx >= 0 && strikeIdx < question.options.length) {
        event.preventDefault();
        toggleEliminated(question.id, choices[strikeIdx]);
        return;
      }

      const selectIdx = choiceKeyIndex(event);
      if (selectIdx >= 0 && selectIdx < question.options.length) {
        event.preventDefault();
        selectChoice(question.id, choices[selectIdx]);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeFilter, attempt, draft, expired, flagBusy, flagSet, focusQuestion, gradingDeferred, groups, index, paused, pending, questionIndexById, resultFilter, reviewOpen, enqueue, checkAnswer, selectChoice, toggleEliminated, unanswered, updateReviewFlag]);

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
  const draftChanges: Changes = draft?.qid === current.id
    ? { qid: current.id, answer: writtenValues(written) }
    : pendingChoice?.qid === current.id
      ? { qid: current.id, answer: pendingChoice.answer }
      : {};
  const answered = attempt.answered + (draftChanges.answer === undefined ? 0 :
    Number(answerComplete(current, draftChanges.answer)) - Number(answerComplete(current, saved)));
  const isExam = attempt.kind ? attempt.kind !== "drill" : Boolean(attempt.version || attempt.customExamId);
  const formulaPage = attempt.version ? formulaPages[attempt.version] : undefined;
  const formulaUrl = formulaPage && attempt.version
    ? sourceLink(course, { documentId: examDocumentId(attempt.version), page: formulaPage, label: "" })
    : undefined;
  const currentMarks: QuestionMarks = marksByQuestion[current.id] ?? loadQuestionMarks(attempt.id, current.id);
  const hasMarks = currentMarks.highlights.length > 0;
  const updateCurrentMarks = (updater: (prev: QuestionMarks) => QuestionMarks) => {
    setMarksByQuestion((prev) => {
      const base = prev[current.id] ?? loadQuestionMarks(attempt.id, current.id);
      const next = updater(base);
      saveQuestionMarks(attempt.id, current.id, next);
      return { ...prev, [current.id]: next };
    });
  };
  const handleToggleHighlight = (block: number, start: number, end: number) => {
    if (paused) return;
    updateCurrentMarks((prev) => ({
      ...prev,
      highlights: toggleHighlightRange(prev.highlights, block, start, end),
    }));
  };
  const clearCurrentMarks = () => {
    updateCurrentMarks(() => ({ highlights: [], struck: [] }));
  };
  const insertCalcValue = (value: string) => {
    if (paused || submitted || Boolean(review) || !current.fields?.length) return;
    const targetField = current.fields.find((f) => f.id === activeFieldId)?.id ?? current.fields[0].id;
    setDraft({ qid: current.id, values: { ...written, [targetField]: value } });
  };
  const { missed, flagged } = groups;
  const effectiveAnswer = (qid: string) => effectiveQuestionAnswer(attempt.answers, qid, draft, pendingChoice);
  const activeGroups: Record<ActiveFilter, Attempt["questions"]> = {
    all: attempt.questions,
    unanswered,
    flagged,
  };
  const effectiveActiveFilter: ActiveFilter = !submitted && activeFilter !== "all" && activeGroups[activeFilter].length === 0
    ? "all" : activeFilter;
  const shown = submitted ? groups[resultFilter] : activeGroups[effectiveActiveFilter];
  const reviewGroups: Record<ReviewFilter, Attempt["questions"]> = {
    all: attempt.questions,
    unanswered,
    partial: partiallyAnswered,
    flagged,
  };
  const effectiveReviewFilter: ReviewFilter = reviewFilter !== "all" && reviewGroups[reviewFilter].length === 0
    ? "all" : reviewFilter;
  const reviewShown = reviewGroups[effectiveReviewFilter];
  const checkedFeedback = attempt.questions
    .map((q) => attempt.feedback[q.id])
    .filter((item): item is QuestionReview => Boolean(item));
  const checkedCount = checkedFeedback.length;
  const checkedCorrect = checkedFeedback.filter((item) => item.correct).length;
  const checkedPct = checkedCount > 0 ? Math.round((checkedCorrect / checkedCount) * 100) : 0;
  const selectFilter = (filter: ResultFilter) => {
    setResultFilter(filter);
    const list = groups[filter];
    if (list.length) {
      const at = filter === "all" ? index : (questionIndexById.get(list[0].id) ?? -1);
      jump(at, filter);
    }
  };
  const selectActiveFilter = (filter: ActiveFilter) => {
    setActiveFilter(filter);
    activeFilterRef.current = filter;
    showFilterNotice("");
    if (reviewOpen) return;
    const list = activeGroups[filter];
    if (list.length && !list.some((q) => q.id === current.id)) {
      const at = questionIndexById.get(list[0].id);
      if (at !== undefined) jump(at);
    }
  };
  const openReview = () => {
    if (navigator.current && window.matchMedia("(max-width: 54rem)").matches) navigator.current.open = false;
    showFilterNotice("");
    setReviewFilter("all");
    setReviewOpen(true);
    requestAnimationFrame(() => {
      reviewHeading.current?.focus({ preventScroll: true });
      if (!reviewHeading.current) return;
      const offset = [".site-header", ".exam-status-bar"].reduce((height, selector) =>
        height + (document.querySelector(selector)?.getBoundingClientRect().height ?? 0), 24);
      window.scrollBy({ top: reviewHeading.current.getBoundingClientRect().top - offset, behavior: "instant" });
    });
  };
  const closeReview = () => {
    setReviewOpen(false);
    focusQuestion();
  };
  const toggleReview = () => {
    if (reviewOpen) closeReview();
    else openReview();
  };
  const jump = (at: number, filter = resultFilter) => {
    if (navigator.current && window.matchMedia("(max-width: 54rem)").matches) navigator.current.open = false;
    if (reviewOpen) setReviewOpen(false);
    if (!submitted) {
      if (at === index && !draftChanges.answer) {
        focusQuestion();
        return;
      }
      enqueue({ ...draftChanges, cursor: at });
    } else {
      const url = new URL(location.href);
      url.searchParams.set("result", filter);
      url.searchParams.set("question", attempt.questions[at].id);
      history.replaceState(history.state, "", url);
      setIndex(at);
      focusQuestion();
    }
  };
  const jumpFromReview = (at: number) => {
    const target = attempt.questions[at];
    if (activeFilter !== "all" && target && !activeGroups[activeFilter].some((q) => q.id === target.id)) {
      setActiveFilter("all");
      activeFilterRef.current = "all";
      showFilterNotice("");
    }
    jump(at);
  };
  const activeIndex = shown.findIndex((q) => q.id === current.id);
  const prevQuestion = activeIndex >= 0
    ? shown[activeIndex - 1]
    : [...shown].reverse().find((q) => (questionIndexById.get(q.id) ?? -1) < index);
  const nextQuestion = activeIndex >= 0
    ? shown[activeIndex + 1]
    : shown.find((q) => (questionIndexById.get(q.id) ?? -1) > index);
  const jumpToQuestion = (question: Attempt["questions"][number] | undefined) => {
    if (!question) return;
    const at = questionIndexById.get(question.id);
    if (at !== undefined) jump(at);
  };
  const tileState = (question: Attempt["questions"][number]) => {
    const result = attempt.feedback[question.id];
    const answer = effectiveAnswer(question.id);
    if (submitted) return result?.correct ? "correct" : hasResponse(answer) ? "missed" : "unanswered";
    if (attempt.mode === "study" && result) return result.correct ? "correct" : "missed";
    return answerComplete(question, answer) ? "answered" : hasResponse(answer) ? "partly answered" : "unanswered";
  };
  const tileIcon = (state: string) => {
    if (state === "correct" || (attempt.mode !== "study" && state === "answered")) return <Check size={11} aria-hidden />;
    if (state === "missed") return <X size={11} aria-hidden />;
    if (state === "partly answered") return <Minus size={11} aria-hidden />;
    return null;
  };
  const guest = Boolean(guestTransport);
  const tutorView = customOnly ? "ask" : "tutor";
  const tutor = courseLink(course) + "?view=" + tutorView + "&attempt=" + encodeURIComponent(attempt.id);
  const params = new URLSearchParams(typeof window === "undefined" ? "" : window.location.search);
  const section = params.get("section") === "history" ? "history" : "queue";
  const returnFilter = ["all", "missed", "flagged"].includes(params.get("filter") || "") ? params.get("filter") : "all";
  const reviewReturn = courseLink(course) + "?view=review&section=" + section + "&filter=" + returnFilter;
  const isFlagged = flagSet.has(current.id);

  const failedSave = saveStatus === "Not saved" || Boolean((dirty || hasPendingSaves) && error);
  const savingActive = !failedSave && (dirty || hasPendingSaves || checking || submitting);
  const saveLabel = failedSave ? "Not saved" : expired ? (gradingDeferred ? "Time ended" : "Finishing…")
    : savingActive ? "Saving…" : "Saved";
  const timerSeconds = deadline && !paused && !submittedAt
    ? Math.max(0, Math.ceil(remainingMs(deadline, serverClock, serverClock.received) / 1000))
    : undefined;
  const answeredPct = Math.min(100, Math.round((answered / Math.max(1, attempt.total)) * 100));

  const navigatorPanel = <details className="panel navigator" ref={navigator}>
    <summary>
      <span>{submitted ? `Questions · ${shown.length} shown` : `Jump to question${flagged.length ? " · " + flagged.length + " flagged" : ""}`}</span>
      <ChevronDown size={16} className="accordion-chevron" aria-hidden="true" />
    </summary>
    {!submitted && <>
      <div className={styles.navFilters} role="group" aria-label="Filter navigator questions">
        {activeFilters.map((filter) => {
          const count = activeGroups[filter].length;
          const label = filter === "all" ? "All" : filter === "unanswered" ? "Unanswered" : "Flagged";
          return <button key={filter} type="button" className={styles.filterPill}
            aria-pressed={effectiveActiveFilter === filter}
            disabled={pending || expired || paused || (filter !== "all" && count === 0)}
            onClick={() => selectActiveFilter(filter)}>
            {label} <span>{count}</span>
          </button>;
        })}
      </div>
      {filterNotice && <p className={styles.filterNote} role="status">{filterNotice}</p>}
    </>}
    <div className="question-numbers-scroll" ref={navigatorScroll}>
      <div className="question-numbers">{shown.map((question) => {
        const at = questionIndexById.get(question.id) ?? -1;
        const state = tileState(question);
        const isTileFlagged = flagSet.has(question.id);
        return <button key={question.id} type="button" data-state={state} data-flagged={isTileFlagged} aria-current={at === index ? "step" : undefined}
          aria-label={"Question " + (at + 1) + ", " + state + (isTileFlagged ? ", flagged" : "")} disabled={pending || expired || paused} onClick={() => jump(at)}>
          {at + 1}
          {tileIcon(state)}
        </button>;
      })}</div>
    </div>
    {!submitted && <button className="button secondary full" type="button" aria-pressed={reviewOpen} disabled={pending || expired || paused || gradingDeferred} onClick={toggleReview}>Review &amp; submit</button>}
  </details>;

  return <div className={`workspace ${styles.exam}`} style={{ marginTop: 0 }}>
    {!submitted ? (
      <>
        <section className="exam-status-bar" aria-label="Exam status">
          <div className="exam-status-row">
            <div className="exam-status-left">
              <strong className="exam-status-title" style={{ fontSize: ".95rem" }}>{attempt.title}</strong>
              <span className="exam-answered-count">
                {answered}/{attempt.total}<span className="exam-answered-suffix"> answered</span>
              </span>
              <span className="meta-pill exam-status-mode">{attempt.mode === "study" ? "Study mode" : "Exam mode"}</span>
              {attempt.mode === "study" && checkedCount > 0 && (
                <span className={`meta-pill ${styles.accuracyPill}`}>
                  {checkedCorrect}/{checkedCount} checked · {checkedPct}%
                </span>
              )}
            </div>
            <div className="exam-status-right">
              <span className={"save-pill" + (failedSave ? " is-error" : "")} role="status" title={saveLabel}>
                {failedSave ? <AlertCircle size={15} aria-hidden /> :
                  <span className={"save-dot" + (savingActive ? " is-saving" : "")} aria-hidden="true" />}
                <span className="save-label">{saveLabel}</span>
                {failedSave && !expired && (
                  <button className="save-retry-btn" type="button" onClick={() => void retryFailedSave()}>
                    Retry save
                  </button>
                )}
              </span>
              <button
                className={`button secondary small ${styles.shortcutsButton}`}
                type="button"
                onClick={() => shortcutsDialog.current?.showModal()}
                aria-label="Keyboard shortcuts"
              >
                <Keyboard size={14} aria-hidden="true" />
                <span>? Shortcuts</span>
              </button>
              {paused && pauseSeconds !== undefined && (
                <span
                  className={`timer ${styles.timerPaused}`}
                  role="timer"
                  aria-label="Timer paused"
                >
                  <Clock3 size={14} aria-hidden="true" />
                  Paused · {Math.floor(pauseSeconds / 60)}:{String(pauseSeconds % 60).padStart(2, "0")}
                </span>
              )}
              {!paused && deadline && (
                timerHidden ? (
                  <button
                    type="button"
                    className={timerSeconds !== undefined && timerSeconds < 300 ? "timer urgent timer-show-btn" : "timer timer-show-btn"}
                    onClick={() => setTimerHidden(false)}
                  >
                    <Clock3 size={14} aria-hidden="true" />
                    Show timer
                  </button>
                ) : (
                  <span className={timerSeconds !== undefined && timerSeconds < 300 ? "timer urgent" : "timer"}>
                    <ExamTimer deadline={deadline} serverClock={serverClock} />
                    <span className="timer-divider" aria-hidden="true">|</span>
                    <button type="button" className="timer-toggle" onClick={() => setTimerHidden(true)}>
                      Hide timer
                    </button>
                  </span>
                )
              )}
              <div className={styles.toolbarGroup} role="toolbar" aria-label="Exam tools">
                <ExamCalculator
                  disabled={paused}
                  canInsert={Boolean(!paused && !review && current.fields?.length)}
                  onInsert={insertCalcValue}
                />
                <button
                  ref={referenceTriggerRef}
                  type="button"
                  className={referenceOpen ? styles.toolbarBtnActive : styles.toolbarBtn}
                  aria-expanded={referenceOpen}
                  aria-haspopup="dialog"
                  disabled={paused}
                  onClick={() => setReferenceOpen(true)}
                >
                  {formulaUrl ? <FileText size={15} aria-hidden="true" /> : <BookOpen size={15} aria-hidden="true" />}
                  <span>{formulaUrl ? "Formula sheet" : "Reference"}</span>
                </button>
                {isTimed && !expired && (
                  <button
                    type="button"
                    className={paused ? styles.toolbarBtnActive : styles.toolbarBtn}
                    aria-pressed={paused}
                    disabled={pending || gradingDeferred}
                    onClick={() => void togglePause()}
                  >
                    {paused ? <Play size={15} aria-hidden="true" /> : <Pause size={15} aria-hidden="true" />}
                    <span>{paused ? "Resume" : "Pause"}</span>
                  </button>
                )}
              </div>
              {formulaUrl && (
                <a className="citation-pill exam-status-formula" target="_blank" rel="noreferrer" href={formulaUrl}>
                  <FileText size={13} aria-hidden="true" />
                  Formula sheet
                </a>
              )}
              <button
                className="button secondary small exam-mobile-submit"
                type="button"
                aria-pressed={reviewOpen}
                disabled={pending || expired || paused || gradingDeferred}
                onClick={toggleReview}
              >
                Review &amp; submit
              </button>
            </div>
          </div>
          <div className="progress-track exam-top-progress" role="progressbar" aria-label="Questions answered" aria-valuemin={0} aria-valuemax={attempt.total} aria-valuenow={answered}>
            <div className="progress-fill" style={{ width: `${answeredPct}%` }} />
          </div>
        </section>
        <div className="exam-mobile-header">
          <strong className="exam-mobile-title">{attempt.title}</strong>
          <div className="exam-mobile-meta">
            <span className="meta-pill">{attempt.mode === "study" ? "Study mode" : "Exam mode"}</span>
            {formulaUrl && (
              <a className="citation-pill" target="_blank" rel="noreferrer" href={formulaUrl}>
                <FileText size={13} aria-hidden="true" />
                Formula sheet
              </a>
            )}
          </div>
        </div>
      </>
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
      {!submitted && reviewOpen ? (
        <section className={`panel question-panel ${styles.reviewPanel}`} aria-labelledby="review-heading">
          <div className={styles.reviewHead}>
            <h2 id="review-heading" tabIndex={-1} ref={reviewHeading}>Review before submitting</h2>
            <p className={styles.reviewSummary}>
              {answered} of {attempt.total} answered · {unanswered.length} unanswered
              {partiallyAnswered.length > 0 ? ` · ${partiallyAnswered.length} partial` : ""}
              {" · "}{flagged.length} flagged
            </p>
          </div>

          <div className={styles.reviewFilters} role="group" aria-label="Filter review questions">
            {reviewFilters.map((filter) => {
              const count = reviewGroups[filter].length;
              const label = filter === "all" ? "All" : filter === "unanswered" ? "Unanswered" : filter === "partial" ? "Partial" : "Flagged";
              return <button key={filter} type="button" className={styles.filterPill}
                aria-pressed={effectiveReviewFilter === filter}
                disabled={filter !== "all" && count === 0}
                onClick={() => setReviewFilter(filter)}>
                {label} <span>{count}</span>
              </button>;
            })}
          </div>

          <div className={`question-numbers ${styles.reviewGrid}`}>
            {reviewShown.map((question) => {
              const at = questionIndexById.get(question.id) ?? -1;
              const state = tileState(question);
              const isTileFlagged = flagSet.has(question.id);
              return <button key={question.id} type="button" data-state={state} data-flagged={isTileFlagged}
                aria-current={at === index ? "step" : undefined}
                aria-label={"Question " + (at + 1) + ", " + state + (isTileFlagged ? ", flagged" : "")}
                disabled={pending || expired || submitting}
                onClick={() => jumpFromReview(at)}>
                {at + 1}
                {tileIcon(state)}
              </button>;
            })}
          </div>

          <div className={styles.reviewLegend} role="group" aria-label="Question status legend">
            {attempt.mode === "study" && <>
              <span className={styles.legendItem}>
                <span className={`${styles.legendSwatch} ${styles.legendCorrect}`} aria-hidden="true"><Check size={10} /></span>
                Correct
              </span>
              <span className={styles.legendItem}>
                <span className={`${styles.legendSwatch} ${styles.legendMissed}`} aria-hidden="true"><X size={10} /></span>
                Missed
              </span>
            </>}
            <span className={styles.legendItem}>
              <span className={`${styles.legendSwatch} ${styles.legendAnswered}`} aria-hidden="true" />
              Answered
            </span>
            {partiallyAnswered.length > 0 && (
              <span className={styles.legendItem}>
                <span className={`${styles.legendSwatch} ${styles.legendPartial}`} aria-hidden="true"><Minus size={10} /></span>
                Partial
              </span>
            )}
            <span className={styles.legendItem}>
              <span className={`${styles.legendSwatch} ${styles.legendUnanswered}`} aria-hidden="true" />
              Unanswered
            </span>
            <span className={styles.legendItem}>
              <span className={styles.legendFlagDot} aria-hidden="true" />
              Flagged
            </span>
          </div>

          <div className={styles.reviewActions}>
            <button className="button secondary" type="button" disabled={submitting} onClick={closeReview}>
              Return to {isExam ? "exam" : "drill"}
            </button>
            <button
              className="button primary"
              type="button"
              disabled={pending || expired || gradingDeferred || submitting}
              onClick={() => void submit()}
            >
              {submitting ? "Submitting…" : `Confirm and submit ${isExam ? "exam" : "drill"}`}
            </button>
          </div>
        </section>
      ) : (
      <section className="panel question-panel" aria-labelledby="question-heading">
        {paused ? (
          <div className={styles.pauseOverlay} role="region" aria-labelledby="pause-heading">
            <div className={styles.pauseIcon} aria-hidden="true">
              <Pause size={22} />
            </div>
            <h3 id="pause-heading" ref={heading} tabIndex={-1} className={styles.pauseTitle}>
              {isExam ? "Exam paused" : "Drill paused"}
            </h3>
            {pauseSeconds !== undefined && (
              <p className={styles.pauseTimer}>
                {Math.floor(pauseSeconds / 60)}:{String(pauseSeconds % 60).padStart(2, "0")} remaining
              </p>
            )}
            <p className={styles.pauseCopy}>
              Your countdown is suspended and saved progress is protected. Resume when you are ready to continue.
            </p>
            <button
              type="button"
              className="button primary"
              disabled={pending || gradingDeferred}
              onClick={() => void togglePause()}
            >
              <Play size={16} aria-hidden="true" />
              Resume {isExam ? "exam" : "drill"}
            </button>
          </div>
        ) : (<>
        <div className="question-meta-row">
          <h3 id="question-heading" tabIndex={-1} ref={heading}>Question {index + 1} <span>of {attempt.total}{submitted && resultFilter !== "all" ? ` · ${resultFilter} ${activeIndex + 1} of ${shown.length}` : !submitted && effectiveActiveFilter !== "all" ? ` · ${effectiveActiveFilter} ${activeIndex >= 0 ? `${activeIndex + 1} of ${shown.length}` : `${shown.length} left`}` : ""}</span></h3>
          <div className={styles.questionMetaActions}>
            {!submitted && hasMarks && (
              <button
                className="button secondary small"
                type="button"
                disabled={pending || expired}
                onClick={clearCurrentMarks}
              >
                <Eraser size={14} aria-hidden="true" />
                Clear marks
              </button>
            )}
            {!submitted ? (
              <button className="button secondary small" aria-pressed={isFlagged} type="button" disabled={pending || expired}
                onClick={() => enqueue({ qid: current.id, ...draftChanges, flagged: !isFlagged })}>
                <Bookmark size={14} aria-hidden="true" />
                {isFlagged ? "Flagged" : "Flag"}
                <kbd className={styles.kbd} aria-hidden="true">F</kbd>
              </button>
            ) : (
              <button className="button secondary small" aria-pressed={isFlagged} type="button" disabled={flagBusy}
                onClick={() => void updateReviewFlag(current.id, !isFlagged)}>
                <Bookmark size={14} aria-hidden="true" />
                {isFlagged ? "Flagged" : "Flag"}
                <kbd className={styles.kbd} aria-hidden="true">F</kbd>
              </button>
            )}
          </div>
        </div>

        {current.provenance === "general-knowledge" && <p className="notice" style={{ marginBottom: ".9rem" }}>General subject knowledge · Not verified against course slides.</p>}
        <QuestionStem
          text={current.stem}
          highlights={currentMarks.highlights}
          onToggleHighlight={!submitted ? handleToggleHighlight : undefined}
        />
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
              onFocus={() => setActiveFieldId(field.id)}
              onChange={(event) => setDraft({ qid: current.id, values: { ...written, [field.id]: event.target.value } })} />
          </label>)}
        </fieldset> : <fieldset className="answers"><legend className="sr-only">Choose one answer</legend>
          {current.options.map((option, i) => {
            const letter = choices[i];
            const displayedChoice = effectiveQuestionAnswer(attempt.answers, current.id, draft, pendingChoice);
            const selected = sameAnswer(displayedChoice, letter);
            const eliminatedList = optimisticEliminated[current.id] ?? attempt.eliminated?.[current.id] ?? [];
            const isEliminated = eliminatedList.includes(letter);
            const isCorrectChoice = review?.answer === letter;
            const isWrongSelected = Boolean(review && selected && review.answer !== letter);
            const stateClass = isCorrectChoice ? " correct" : isWrongSelected ? " wrong" : selected && !review ? " selected" : "";
            const canEliminate = !submitted && !expired && !paused && !review;
            return <div
              key={letter}
              className={"answer" + stateClass + (isEliminated && !review ? ` ${styles.eliminated}` : "")}
              onContextMenu={canEliminate ? (event) => {
                event.preventDefault();
                toggleEliminated(current.id, letter);
              } : undefined}
            >
              <label className={styles.answerSelect}>
                <input type="radio" name={"answer-" + current.id} value={letter} checked={selected}
                  disabled={submitted || expired || pending || Boolean(review)} onChange={() => selectChoice(current.id, letter)} />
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
                  <span className={isEliminated && !review ? styles.eliminatedText : undefined} style={{ flex: "1 1 14rem", minWidth: 0 }}>{option}</span>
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
              </label>
              {!submitted && !review && (
                <button
                  type="button"
                  className={styles.strikeButton}
                  aria-pressed={isEliminated}
                  aria-label={isEliminated ? `Remove strikethrough from option ${letter}` : `Strikethrough option ${letter}`}
                  title={isEliminated ? `Remove strikethrough (Shift+${i + 1})` : `Strike out option ${letter} (Shift+${i + 1})`}
                  disabled={expired || paused}
                  onClick={() => toggleEliminated(current.id, letter)}
                >
                  <Strikethrough size={15} aria-hidden="true" />
                </button>
              )}
            </div>;
          })}
        </fieldset>}

        {attempt.mode === "study" && !review && !submitted && (
          <button className="button secondary check-button" type="button"
            disabled={!answerComplete(current, draftChanges.answer ?? saved) || pending || expired || gradingDeferred}
            onClick={() => void checkAnswer(current.id, draft?.qid === current.id ? draft : undefined)}>
            Check answer
          </button>
        )}
        <div className={styles.confidenceRow} role="group" aria-label="Confidence">
          <span className={styles.confidenceLabel}>Confidence</span>
          {(["Unsure", "Getting there", "Confident"] as const).map((label, levelIndex) => {
            const confidenceId = "confidence:" + current.id;
            const level = levelIndex + 1;
            return (
              <button
                key={label}
                type="button"
                className="filter-chip"
                disabled={studyStatus === "Loading…"}
                aria-pressed={studyItems.some((item) => item.id === confidenceId && item.confidence === level)}
                onClick={() => saveStudy({
                  kind: "note",
                  id: confidenceId,
                  confidence: level,
                  title: label,
                  body: "",
                  ...(review?.objectiveIds ? { objectiveIds: review.objectiveIds } : {}),
                  updatedAt: Date.now(),
                })}
              >
                {label}
              </button>
            );
          })}
        </div>
        <div className="sr-only" role="status">{review ? (review.correct ? "Correct answer." : "Incorrect answer.") : ""}</div>
        {review && <Feedback guest={guest} course={course} review={review} question={current.id} stem={current.stem}
          attempt={attempt.id} tutor={tutor + "&question=" + encodeURIComponent(current.id)}
          guestReport={guestTransport?.reportQuestion} />}

        <div className="question-controls">
          <button className="button secondary" type="button" disabled={!prevQuestion || pending || expired || paused} onClick={() => jumpToQuestion(prevQuestion)}>
            <kbd className={styles.kbd} aria-hidden="true">←</kbd>
            Previous
          </button>
          <div className="question-controls-right">
            {nextQuestion && (
              <button className="button primary" type="button" disabled={pending || expired || paused} onClick={() => jumpToQuestion(nextQuestion)}>
                Next question
                <kbd className={`${styles.kbd} ${styles.kbdPrimary}`} aria-hidden="true">→</kbd>
              </button>
            )}
            {submitted && !nextQuestion &&
              <a className="button primary" href={reviewReturn}>{section === "history" ? "Back to history" : "Finish review"}</a>}
            {!submitted && !nextQuestion && (
              <button className="button primary" type="button" disabled={pending || expired || paused || gradingDeferred} onClick={openReview}>
                Review &amp; submit
              </button>
            )}
          </div>
        </div>
        </>)}
      </section>
      )}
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

    {!submitted && (
      <ExamReferenceDrawer
        open={referenceOpen}
        onClose={() => setReferenceOpen(false)}
        formulaUrl={formulaUrl}
        formulaPage={formulaPage}
        returnFocusRef={referenceTriggerRef}
      />
    )}

    <dialog ref={shortcutsDialog} className="app-dialog" aria-labelledby="shortcuts-title" closedby="any"
      onClick={(event) => { if (event.target === event.currentTarget) event.currentTarget.close(); }}>
      <div className="app-dialog-head">
        <h2 id="shortcuts-title">Keyboard shortcuts</h2>
        <button
          type="button"
          className="icon-button ghost"
          aria-label="Close shortcuts dialog"
          onClick={() => shortcutsDialog.current?.close()}
        >
          <X size={18} aria-hidden="true" />
        </button>
      </div>
      <div className="app-dialog-body">
        <p className="app-dialog-copy">Shortcuts pause automatically while typing in calculation fields.</p>
        <dl className={styles.shortcutList}>
          <div className={styles.shortcutRow}>
            <dt>Select choice A–E</dt>
            <dd><kbd className={styles.dialogKbd}>1</kbd>–<kbd className={styles.dialogKbd}>5</kbd> or <kbd className={styles.dialogKbd}>A</kbd>–<kbd className={styles.dialogKbd}>E</kbd></dd>
          </div>
          <div className={styles.shortcutRow}>
            <dt>Cross out choice</dt>
            <dd><kbd className={styles.dialogKbd}>Shift</kbd>+<kbd className={styles.dialogKbd}>1</kbd>–<kbd className={styles.dialogKbd}>5</kbd> or right-click</dd>
          </div>
          <div className={styles.shortcutRow}>
            <dt>Previous question</dt>
            <dd><kbd className={styles.dialogKbd}>←</kbd> or <kbd className={styles.dialogKbd}>P</kbd></dd>
          </div>
          <div className={styles.shortcutRow}>
            <dt>Next question</dt>
            <dd><kbd className={styles.dialogKbd}>→</kbd> or <kbd className={styles.dialogKbd}>N</kbd></dd>
          </div>
          <div className={styles.shortcutRow}>
            <dt>Flag / unflag question</dt>
            <dd><kbd className={styles.dialogKbd}>F</kbd></dd>
          </div>
          <div className={styles.shortcutRow}>
            <dt>Check answer (study mode)</dt>
            <dd><kbd className={styles.dialogKbd}>C</kbd></dd>
          </div>
          <div className={styles.shortcutRow}>
            <dt>Shortcuts dialog</dt>
            <dd><kbd className={styles.dialogKbd}>?</kbd> or <kbd className={styles.dialogKbd}>Esc</kbd></dd>
          </div>
        </dl>
        <div className="app-dialog-actions">
          <form method="dialog"><button className="button secondary" autoFocus>Close</button></form>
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
          Your timer{timerSeconds !== undefined ? ` (${formatCountdown(timerSeconds)} remaining)` : ""} will keep running if you leave. You have answered {answered} of {attempt.total} questions and {dirty || hasPendingSaves ? "your latest changes will save before leaving" : "your progress is saved"}.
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

function QuestionStem({
  text,
  highlights = [],
  onToggleHighlight,
}: {
  text: string;
  highlights?: StemHighlight[];
  onToggleHighlight?: (block: number, start: number, end: number) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const blocks: { rows: string[]; table: boolean }[] = [];
  for (const line of text.split("\n")) {
    const table = / {2,}\| {2,}/.test(line);
    const previous = blocks.at(-1);
    if (previous?.table === table) previous.rows.push(line);
    else blocks.push({ rows: [line], table });
  }

  const handleMouseUp = () => {
    if (!onToggleHighlight || !containerRef.current) return;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
    const selRange = selection.getRangeAt(0);
    if (!containerRef.current.contains(selRange.commonAncestorContainer)) return;

    const blockEls = containerRef.current.querySelectorAll<HTMLElement>("[data-stem-block]");
    let applied = false;
    for (const blockEl of blockEls) {
      if (!selRange.intersectsNode(blockEl)) continue;
      const blockIdx = Number(blockEl.dataset.stemBlock);
      const totalLen = blockEl.textContent?.length ?? 0;
      if (totalLen === 0) continue;

      const blockRange = document.createRange();
      blockRange.selectNodeContents(blockEl);

      const startCmp = selRange.compareBoundaryPoints(Range.START_TO_START, blockRange);
      const endCmp = selRange.compareBoundaryPoints(Range.END_TO_END, blockRange);

      let start = 0;
      if (startCmp > 0) {
        const pre = document.createRange();
        pre.setStart(blockEl, 0);
        pre.setEnd(selRange.startContainer, selRange.startOffset);
        start = pre.toString().length;
      }

      let end = totalLen;
      if (endCmp < 0) {
        const preEnd = document.createRange();
        preEnd.setStart(blockEl, 0);
        preEnd.setEnd(selRange.endContainer, selRange.endOffset);
        end = preEnd.toString().length;
      }

      if (end > start) {
        onToggleHighlight(blockIdx, start, end);
        applied = true;
      }
    }
    if (applied) {
      selection.removeAllRanges();
    }
  };

  return <div ref={containerRef} className="question-stem" onMouseUp={handleMouseUp}>{blocks.map(({ rows, table }, index) => {
    if (!table) {
      const paragraphText = rows.join("\n");
      const segments = splitBlockSegments(paragraphText, highlights, index);
      return <p key={index} data-stem-block={index}>{segments.map((seg) =>
        seg.highlighted ? (
          <mark
            key={`${index}-${seg.start}-${seg.end}`}
            className={styles.stemMark}
            title={onToggleHighlight ? "Click to remove highlight" : undefined}
            onClick={() => {
              if (!onToggleHighlight) return;
              const sel = window.getSelection();
              if (sel && !sel.isCollapsed) return;
              onToggleHighlight(index, seg.start, seg.end);
            }}
          >
            {seg.text}
          </mark>
        ) : (
          <span key={`${index}-${seg.start}-${seg.end}`}>{seg.text}</span>
        ),
      )}</p>;
    }
    const [head, ...body] = rows.map((row) => row.split(/ {2,}\| {2,}/).map((cell) => cell.trim()));
    if (!body.length || body.some((row) => row.length !== head.length))
      return <pre className="question-table" key={index} tabIndex={0}>{rows.join("\n")}</pre>;
    const units = body[0].every((cell) => !cell || /^\(.+\)$/.test(cell)) ? body.shift() : undefined;
    return <div className="question-table" role="region" tabIndex={0} aria-label="Question data table" key={index}>
      <table><caption className="sr-only">Question data</caption>
        <thead><tr>{head.map((label, col) => <th scope="col" key={col}>{label}{units?.[col] && <small>{units[col]}</small>}</th>)}</tr></thead>
        <tbody>{body.map(([first, ...cells], row) => <tr key={row}><th scope="row">{first}</th>
          {cells.map((cell, col) => <td key={col}>{/^_+$/.test(cell) ? <><span aria-hidden="true">{cell}</span><span className="sr-only">blank</span></> : cell}</td>)}</tr>)}</tbody>
      </table>
    </div>;
  })}</div>;
}

function Feedback({ guest, course, review, question, stem, attempt, tutor, guestReport }: {
  guest?: boolean; course: string; review: QuestionReview; question: string; stem: string; attempt: string; tutor: string;
  guestReport?: GuestExamTransport["reportQuestion"];
}) {
  const rationale = review.rationale.replace(/\s*\|\s*/g, "; ").replace(/([A-Za-z])(?:19|20)\d{2}(?=[-\s])/g, "$1");
  const {items,save,status}=useStudy(course);
  const confidenceId="confidence:"+question;
  const isStudyError =
    status === "Study storage unavailable. Reload to retry." ||
    status === "Could not save. Check device storage." ||
    status === "Still loading. Try again shortly." ||
    status === "Saved locally · retry when online";
  const noteId="clip:note:"+question;
  const cardId="clip:card:"+question;
  const noteSaved=items.some(i=>i.id===noteId&&!i.deleted);
  const cardSaved=items.some(i=>i.id===cardId&&!i.deleted);
  const clippedSources=review.sources
    .map((source)=>({
      label:cleanSourceLabel(source.label)||(source.page&&source.page>0?`p. ${source.page}`:"Source"),
      href:sourceLink(course,source),
    }))
    .filter((source)=>safeStudyLink(source.href))
    .slice(0,25);
  const questionHref=courseLink(course)+"?attempt="+encodeURIComponent(attempt)+"&question="+encodeURIComponent(question);
  const safeHref=safeStudyLink(questionHref)?questionHref:undefined;
  const clippedTitle=stem.replace(/\s+/g," ").trim().slice(0,4000)||"Exam rationale";
  const answerSummary=review.answerText?review.answerText:review.answer?"Answer "+review.answer:"";
  const clippedBody=[answerSummary,rationale].filter(Boolean).join("\n\n").slice(0,65000);
  const clipToNotebook=()=>{
    if(noteSaved)return;
    save({
      id:noteId,kind:"note",title:clippedTitle,body:clippedBody,href:safeHref,
      objectiveIds:review.objectiveIds,sources:clippedSources.length?clippedSources:undefined,
      updatedAt:Date.now(),
    });
  };
  const saveAsFlashcard=()=>{
    if(cardSaved)return;
    save({
      id:cardId,kind:"card",title:clippedTitle,body:clippedBody,href:safeHref,
      objectiveIds:review.objectiveIds,sources:clippedSources.length?clippedSources:undefined,
      dueAt:Date.now(),updatedAt:Date.now(),
    });
  };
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
        {!isStudyError && status && <span className="muted" role="status" aria-live="polite" style={{ fontSize: ".85rem" }}>{status}</span>}
      </div>
      {isStudyError && <div style={{ marginTop: ".5rem" }}><Notice error>{status}</Notice></div>}
    </details>
    <div className="feedback-footer">
      <button
        type="button"
        className="button secondary small"
        disabled={status==="Loading…"||noteSaved}
        aria-pressed={noteSaved}
        onClick={clipToNotebook}
      >
        {noteSaved ? <Check size={14} aria-hidden="true" /> : <BookOpen size={14} aria-hidden="true" />}
        {noteSaved ? "Saved to Notebook" : "Clip to Notebook"}
      </button>
      <button
        type="button"
        className="button secondary small"
        disabled={status==="Loading…"||cardSaved}
        aria-pressed={cardSaved}
        onClick={saveAsFlashcard}
      >
        {cardSaved ? <Check size={14} aria-hidden="true" /> : <Layers size={14} aria-hidden="true" />}
        {cardSaved ? "Saved as Flashcard" : "Save as Flashcard"}
      </button>
      {(noteSaved || cardSaved) && (
        <a className="text-link" href="/notebooks">Open Study Notebook</a>
      )}
      {(
        <a className="button secondary small" href={tutor} rel="noreferrer">
          <MessageCircle size={14} aria-hidden="true" />
          Explain with Tutor
        </a>
      )}
      {guest && guestReport
        ? <GuestQuestionReport key={question} questionId={question} send={(qid, category, comment) => guestReport({
          qid, category, comment, ...(comment ? { note: comment.slice(0, 500) } : {}),
        })} />
        : <QuestionReport key={question} course={course} attemptId={attempt} questionId={question} />}
    </div>
  </div>;
}
