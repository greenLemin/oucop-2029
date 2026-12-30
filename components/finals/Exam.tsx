"use client";
import { useStudy } from "./useStudy";

import { lazy, memo, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeft,
  ArrowRight,
  Bookmark,
  Calculator,
  Check,
  ChevronDown,
  CircleAlert,
  CircleCheck,
  CircleX,
  Clock3,
  Eraser,
  EyeOff,
  FileText,
  FlaskConical,
  Highlighter,
  MessageCircle,
  Minus,
  NotebookPen,
  Scissors,
  X,
} from "lucide-react";
import {
  FilterStatusRegion,
  StatusAnnouncer,
  useFilterStatusAnnouncement,
} from "@/components/ui/status-announcer";
import { accountSignInPath } from "@/lib/account-links";
import { courseLink, sourceLink } from "@/lib/finals/links";
import {
  examScratchpadStorageKey,
  examStruckStorageKey,
  normalizeStorageScope,
} from "@/lib/client-storage";
import { resolveZeroMissedExamCta } from "@/lib/finals/practice-tool";
import {
  deriveExamAttemptState,
  ensureReviewViewHref,
  examDocumentTitle,
  examFocusAfterAttemptState,
  shouldRewriteReviewView,
} from "@/lib/finals/course-navigation";
import { accuracyTone, summarizeAttemptObjectives } from "@/lib/finals/objectives-mastery";
import { scorePercent } from "@/lib/finals/decimal-compare";
import { answerComplete, sameAnswer, writtenValues } from "@/lib/finals/answers";
import { choices } from "@/lib/finals/types";
import { examDocumentId, isMockVersion } from "@/lib/finals/premade";
import { FEEDBACK_FIELD_LABEL, feedbackModeLabel } from "@/lib/finals/feedback-mode";
import type { Answer, Attempt, Choice, QuestionReview, SaveAttemptResponse } from "@/lib/finals/types";
import { attemptLink, getData, isTimeoutError, messageFrom, postData } from "./client";
import { ConfirmDialog, ModalDialog } from "./ConfirmDialog";
import { useExamFocus } from "./CourseShell";
import {
  clearExamDraftQueue,
  ExamSaveQueue,
  ensureExamQueueDrained,
  MAX_KEEPALIVE_BYTES,
  normalizeExamOwnerScope,
  readExamDraftQueue,
  reconcileExamDraftQueue,
  shouldAutoRetryTransientSave,
  shouldBlockExamNavigation,
  utf8ByteLength,
  writeExamDraftQueue,
  type ExamQueueSnapshot,
} from "./exam-save-queue";
import { useCitationDrawer } from "./citation-drawer-context";
import {
  formatActiveFilterClearedMessage,
  formatQuestionSubsetSuffix,
  resolveActiveFilterTargetIndex,
  resolveExamNavigation,
  type ActiveExamFilter,
} from "@/lib/finals/exam-navigation";
import {
  formatExamShortcutHint,
  getDefaultShortcutPreference,
  isExamShortcutBlockedTarget,
  readShortcutPreference,
  resolveExamShortcut,
  subscribeShortcutPreference,
  writeShortcutPreference,
} from "@/lib/finals/exam-shortcuts";
import {
  computeFocusClearanceDelta,
  resolveFocusClearanceElement,
} from "@/lib/finals/exam-focus-clearance";
import { GuestQuestionReport, QuestionReport } from "./QuestionReport";
import { Notice, SourceLinks } from "./Shared";
import { MistakeNoteButton, MistakeNoteDrawer, type StudyState } from "./MistakeNoteControls";
import {
  getDefaultTimerHiddenPreference,
  getTimerMilestoneAnnouncements,
  getTimerPresentation,
  readTimerHiddenPreference,
  subscribeTimerHiddenPreference,
  writeTimerHiddenPreference,
} from "./TimeRemaining";
import { findMistakeNote, hasMistakeNoteContent, mistakeNoteId } from "@/lib/finals/mistake-notes";
import {
  buildClippedFlashcardItem,
  buildClippedMistakeNoteItem,
} from "@/lib/finals/rationale-clip";
import {
  addHighlightRange,
  countQuestionHighlights,
  hasOverlappingHighlight,
  readHighlightStorage,
  removeHighlightRange,
  splitTextByHighlights,
  writeHighlightStorage,
  type AttemptHighlightStore,
  type HighlightRange,
  type StemHighlightMap,
} from "@/lib/finals/stem-highlights";
import {
  resolvePopoverFocusExit,
  shouldDismissDeferredFocusExit,
} from "@/hooks/use-anchored-popover";
import { LabValuesDrawer } from "./LabValuesDrawer";
import styles from "./Exam.module.css";

const LazyExamCalculator = lazy(() => import("./ExamCalculator"));

const resultFilters = ["all", "missed", "flagged", "correct", "incorrect", "unanswered"] as const;
type ResultFilter = typeof resultFilters[number];

type ActiveFilter = ActiveExamFilter;

const emptyQueueSnapshot: ExamQueueSnapshot = {
  optimisticAnswers: {},
  optimisticFlags: {},
  saving: false,
  hasPending: false,
  paused: false,
  pauseReason: null,
  checkingQid: null,
  saveStatus: "",
  error: "",
};

const EMPTY_QUESTIONS: Attempt["questions"] = [];

function hasResponse(answer: Answer | undefined) {
  return typeof answer === "string" ? Boolean(answer.trim()) : Boolean(answer && Object.values(answer).some(v => v.trim()));
}

export type QuestionCompletionStatus = "unanswered" | "partial" | "answered";

export function classifyQuestionStatus(
  question: Attempt["questions"][number],
  answer: Answer | undefined,
): QuestionCompletionStatus {
  if (!hasResponse(answer)) return "unanswered";
  return answerComplete(question, answer) ? "answered" : "partial";
}

type ServerClock = { time: number; received: number };

export function computeRemainingSeconds(
  deadline: number,
  serverClock: ServerClock,
  nowMs: number,
): number {
  const serverNow = serverClock.time + Math.max(0, nowMs - serverClock.received);
  return Math.max(0, Math.ceil((deadline - serverNow) / 1000));
}

export const ExamClock = memo(function ExamClock({
  deadline,
  serverClock,
  onExpire,
}: {
  deadline: number;
  serverClock: ServerClock;
  onExpire: () => void;
}) {
  const baseSeconds = Math.max(0, Math.ceil((deadline - serverClock.time) / 1000));
  const [tickState, setTickState] = useState<{
    deadline: number;
    serverTime: number;
    received: number;
    seconds: number;
  }>({
    deadline,
    serverTime: serverClock.time,
    received: serverClock.received,
    seconds: baseSeconds,
  });

  const seconds =
    tickState.deadline === deadline &&
    tickState.serverTime === serverClock.time &&
    tickState.received === serverClock.received
      ? tickState.seconds
      : baseSeconds;

  const onExpireRef = useRef(onExpire);
  useEffect(() => {
    onExpireRef.current = onExpire;
  }, [onExpire]);

  useEffect(() => {
    if (baseSeconds === 0) {
      onExpireRef.current();
      return;
    }

    let expiredNotified = false;
    let lastSeconds = baseSeconds;
    let timer = 0;
    const check = () => {
      const next = computeRemainingSeconds(deadline, serverClock, performance.now());
      if (next !== lastSeconds) {
        lastSeconds = next;
        setTickState({
          deadline,
          serverTime: serverClock.time,
          received: serverClock.received,
          seconds: next,
        });
      }
      if (next === 0 && !expiredNotified) {
        expiredNotified = true;
        window.clearInterval(timer);
        onExpireRef.current();
      }
    };

    timer = window.setInterval(check, 250);
    return () => window.clearInterval(timer);
  }, [deadline, serverClock, baseSeconds]);

  const timerHidden = useSyncExternalStore(
    subscribeTimerHiddenPreference,
    readTimerHiddenPreference,
    getDefaultTimerHiddenPreference,
  );
  const timerPresentation = getTimerPresentation(seconds, timerHidden);
  const timerMilestones = getTimerMilestoneAnnouncements(seconds);
  const TimerIcon = timerHidden ? (timerPresentation.isUrgent ? CircleAlert : EyeOff) : Clock3;
  return (
    <>
      <button
        type="button"
        className={
          "timer timer-toggle" +
          (timerPresentation.isUrgent ? " urgent" : "") +
          (timerHidden ? " is-hidden" : "")
        }
        aria-pressed={timerHidden}
        aria-label={timerPresentation.ariaLabel}
        onClick={() => writeTimerHiddenPreference(!timerHidden)}
      >
        <TimerIcon size={14} aria-hidden="true" />
        <span className="timer-label-full">{timerPresentation.visibleLabel}</span>
        {timerHidden && timerPresentation.compactLabel && (
          <span className="timer-label-compact" aria-hidden="true">{timerPresentation.compactLabel}</span>
        )}
      </button>
      <StatusAnnouncer srOnly politeness="polite" message={timerMilestones.warningMessage} />
      <StatusAnnouncer srOnly politeness="assertive" message={timerMilestones.expiredMessage} />
    </>
  );
});

export function resultGroups(attempt: Attempt, flagSet?: ReadonlySet<string>) {
  const flags = flagSet ?? new Set(attempt.flags);
  const all = attempt.questions;
  const missed: Attempt["questions"] = [];
  const flagged: Attempt["questions"] = [];
  const correct: Attempt["questions"] = [];
  const incorrect: Attempt["questions"] = [];
  const unanswered: Attempt["questions"] = [];
  for (const q of all) {
    const fb = attempt.feedback[q.id];
    const responded = hasResponse(attempt.answers[q.id]);
    if (fb?.correct === false) {
      missed.push(q);
      if (responded) incorrect.push(q);
    } else if (fb?.correct) {
      correct.push(q);
    }
    if (flags.has(q.id)) flagged.push(q);
    if (!responded) unanswered.push(q);
  }
  return { all, missed, flagged, correct, incorrect, unanswered };
}

function readStruckStorage(attemptId: string, userId?: string | null): Record<string, Choice[]> {
  try {
    const raw = window.sessionStorage.getItem(examStruckStorageKey(attemptId, userId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const valid: Record<string, Choice[]> = {};
    for (const [qid, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(list)) {
        const filtered = list.filter((item): item is Choice => typeof item === "string" && choices.includes(item as Choice));
        if (filtered.length) valid[qid] = [...new Set(filtered)];
      }
    }
    return valid;
  } catch {
    return {};
  }
}

function writeStruckStorage(attemptId: string, state: Record<string, Choice[]>, userId?: string | null) {
  try {
    const key = examStruckStorageKey(attemptId, userId);
    if (Object.keys(state).length === 0) {
      window.sessionStorage.removeItem(key);
    } else {
      window.sessionStorage.setItem(key, JSON.stringify(state));
    }
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

export const SCRATCHPAD_STORAGE_PREFIX = "exam-scratchpad:";
export const SCRATCHPAD_DEBOUNCE_MS = 300;

export function readScratchpadStorage(attemptId: string, userId?: string | null): Record<string, string> {
  try {
    const raw = window.sessionStorage.getItem(examScratchpadStorageKey(attemptId, userId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const valid: Record<string, string> = {};
    for (const [qid, note] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof note === "string" && note.trim().length > 0) {
        valid[qid] = note;
      }
    }
    return valid;
  } catch {
    return {};
  }
}

export function writeScratchpadStorage(attemptId: string, state: Record<string, string>, userId?: string | null) {
  try {
    const key = examScratchpadStorageKey(attemptId, userId);
    const nonEmpty: Record<string, string> = {};
    for (const [qid, note] of Object.entries(state)) {
      if (typeof note === "string" && note.trim().length > 0) {
        nonEmpty[qid] = note;
      }
    }
    if (Object.keys(nonEmpty).length === 0) {
      window.sessionStorage.removeItem(key);
    } else {
      window.sessionStorage.setItem(key, JSON.stringify(nonEmpty));
    }
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

type Draft = { qid: string; values: Record<string, string> };
export type GuestExamTransport = {
  retryMissed?: () => Promise<void>;
  verify?: () => Promise<Attempt>;
  load: (signal?: AbortSignal) => Promise<Attempt>;
  mutate: (body: Record<string, unknown>, signal?: AbortSignal) => Promise<Attempt>;
  reportQuestion: (body: { qid: string; category: string; note?: string }) => Promise<{ id: string; status: string; detail: string | null }>;
};

export function Exam({ userId, customOnly, course, id, initialQuestion, formulaPages, pointsPerQuestion, hasCatalogDrills = false, hasDrills = hasCatalogDrills, hasPremade = false, drillableObjectiveIds = [], guestTransport }: {
  userId?: string; customOnly?: boolean; course: string; id: string; initialQuestion?: string; formulaPages: Record<string, number>; pointsPerQuestion?: number; hasCatalogDrills?: boolean; hasDrills?: boolean; hasPremade?: boolean; drillableObjectiveIds?: readonly string[]; guestTransport?: GuestExamTransport;
}) {
  const storageScope = normalizeStorageScope(userId);
  const draftOwnerScope = guestTransport ? "guest" : normalizeExamOwnerScope(userId ?? "authenticated");
  const drillableObjectiveIdSet = useMemo(() => new Set(drillableObjectiveIds), [drillableObjectiveIds]);
  const zeroMissedCta = resolveZeroMissedExamCta(course, { hasDrills, hasPremade });
  const { openCitation, activeCitation } = useCitationDrawer();
  const examFocus = useExamFocus();
  const study = useStudy(course);
  const [attempt, setAttempt] = useState<Attempt>();
  const [index, setIndex] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [reload, setReload] = useState(0);
  const [resultFilter, setResultFilter] = useState<ResultFilter>("all");
  const [activeFilter, setActiveFilter] = useState<ActiveFilter>("all");
  const [filterDrainNotice, setFilterDrainNotice] = useState<{ attemptId: string; message: string } | null>(null);
  const [queueState, setQueueState] = useState<ExamQueueSnapshot>(emptyQueueSnapshot);
  const [struckOptions, setStruckOptions] = useState<Record<string, Choice[]>>({});
  const [struckLoadedId, setStruckLoadedId] = useState<string | null>(null);
  const [stemHighlights, setStemHighlights] = useState<AttemptHighlightStore>({});
  const [highlightsLoadedId, setHighlightsLoadedId] = useState<string | null>(null);
  const [labDrawerOpen, setLabDrawerOpen] = useState(false);
  const closeLabDrawer = useCallback(() => setLabDrawerOpen(false), []);
  const labTriggerRef = useRef<HTMLButtonElement | null>(null);
  const labDrawerId = useId();
  const [scratchpadNotes, setScratchpadNotes] = useState<Record<string, string>>({});
  const scratchpadNotesRef = useRef<Record<string, string>>({});
  const [scratchpadOpen, setScratchpadOpen] = useState(false);
  const scratchpadIdPrefix = useId();
  const shortcutsEnabled = useSyncExternalStore(
    subscribeShortcutPreference,
    readShortcutPreference,
    getDefaultShortcutPreference,
  );
  const [navigatorOpen, setNavigatorOpen] = useState(true);
  const [timedExitDestination, setTimedExitDestination] = useState<string | null>(null);
  const leaving = useRef(false);
  const retryId = useRef<string | undefined>(undefined);
  const [retrying, setRetrying] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [retryError, setRetryError] = useState("");
  const [performanceToggle, setPerformanceToggle] = useState<{ attemptId: string; open: boolean } | null>(null);
  const [practicingObjectiveId, setPracticingObjectiveId] = useState<string | null>(null);
  const [objectiveDrillError, setObjectiveDrillError] = useState("");
  const objectiveDrillRequestRef = useRef<{ objectiveId: string; id: string } | undefined>(undefined);
  const [flagBusy, setFlagBusy] = useState(false);
  const flagBusyRef = useRef(false);
  const [flagError, setFlagError] = useState("");
  const [serverClock, setServerClock] = useState<ServerClock>({ time: 0, received: 0 });
  const [expiredFor, setExpiredFor] = useState<{
    attemptId: string;
    serverTime: number;
    received: number;
  } | null>(null);
  const finalSyncDraft = useRef<Draft | undefined>(undefined);
  const syncClock = useCallback((data: Attempt) => {
    const received = performance.now();
    setServerClock({ time: data.serverTime, received });
    setExpiredFor(null);
  }, []);
  const heading = useRef<HTMLHeadingElement>(null);
  const statusBar = useRef<HTMLElement>(null);
  const questionControls = useRef<HTMLDivElement>(null);
  const focusQuestion = useCallback(() => requestAnimationFrame(() => {
    heading.current?.focus({ preventScroll: true });
    if (!heading.current) return;
    const offset = [".site-header", ".exam-status-bar"].reduce((height, selector) =>
      height + (document.querySelector(selector)?.getBoundingClientRect().height ?? 0), 24);
    window.scrollBy({ top: heading.current.getBoundingClientRect().top - offset, behavior: "instant" });
  }), []);
  const summaryHeading = useRef<HTMLHeadingElement>(null);
  const [submitDialogOpen, setSubmitDialogOpen] = useState(false);
  const [calculatorOpen, setCalculatorOpen] = useState(false);
  const [calculatorMounted, setCalculatorMounted] = useState(false);
  const calculatorOpenerRef = useRef<HTMLButtonElement | null>(null);
  const toggleCalculator = useCallback((trigger?: HTMLButtonElement | null) => {
    setCalculatorOpen((prev) => {
      if (!prev) {
        if (trigger) calculatorOpenerRef.current = trigger;
        setCalculatorMounted(true);
        return true;
      }
      return false;
    });
  }, []);
  const closeCalculator = useCallback(() => {
    setCalculatorOpen(false);
    requestAnimationFrame(() => {
      const opener = calculatorOpenerRef.current;
      if (opener && opener.isConnected) opener.focus();
    });
  }, []);
  const navigator = useRef<HTMLDetailsElement>(null);
  const [draft, setDraft] = useState<Draft>();
  const [draftLoadedId, setDraftLoadedId] = useState<string | null>(null);
  const triedDraft = useRef<Draft | undefined>(undefined);
  const queueRef = useRef<ExamSaveQueue | null>(null);
  const deadline = attempt?.deadline;
  const submittedAt = attempt?.submittedAt;
  const examFocusActive = Boolean(attempt && submittedAt === null);
  const attemptId = attempt?.id;
  const activeQuestionId = attempt?.questions[index]?.id;
  const metaSlot = examFocus.metaSlot ?? (typeof document !== "undefined" ? document.getElementById("exam-focus-meta-slot") : null);
  const statusSlot = examFocus.statusSlot ?? (typeof document !== "undefined" ? document.getElementById("exam-focus-status-slot") : null);
  const progressSlot = examFocus.progressSlot ?? (typeof document !== "undefined" ? document.getElementById("exam-focus-progress-slot") : null);
  const hasUnifiedHeader = Boolean(metaSlot && statusSlot && progressSlot);
  const gradingDeferred = Boolean(attempt?.gradingDeferred);
  const initiallyExpired = Boolean(
    deadline && !submittedAt && serverClock.time > 0 && deadline <= serverClock.time,
  );
  const expired = Boolean(
    deadline &&
      !submittedAt &&
      (initiallyExpired ||
        (expiredFor !== null &&
          expiredFor.attemptId === attemptId &&
          expiredFor.serverTime === serverClock.time &&
          expiredFor.received === serverClock.received)),
  );
  const handleClockExpire = useCallback(() => {
    if (!attemptId) return;
    setExpiredFor((prev) =>
      prev &&
      prev.attemptId === attemptId &&
      prev.serverTime === serverClock.time &&
      prev.received === serverClock.received
        ? prev
        : {
            attemptId,
            serverTime: serverClock.time,
            received: serverClock.received,
          },
    );
  }, [attemptId, serverClock.time, serverClock.received]);

  const mutateSave = useCallback((body: Record<string, unknown>, signal?: AbortSignal): Promise<SaveAttemptResponse> => guestTransport
    ? guestTransport.mutate(body, signal) : postData<SaveAttemptResponse>(course, body, signal), [course, guestTransport]);
  const mutateSubmit = useCallback((body: Record<string, unknown>, signal?: AbortSignal): Promise<Attempt> => guestTransport
    ? guestTransport.mutate(body, signal) : postData<Attempt>(course, body, signal), [course, guestTransport]);

  useEffect(() => {
    const queue = new ExamSaveQueue({
      attemptId: id,
      mutate: mutateSave,
      onAttempt: (next) => {
        syncClock(next);
        setAttempt(next);
        setDraft((current) => {
          if (!current) return undefined;
          if (next.submittedAt !== null) return undefined;
          return sameAnswer(next.answers[current.qid], writtenValues(current.values)) ? undefined : current;
        });
      },
      onStateChange: (snapshot) => {
        setQueueState(snapshot);
      },
      formatError: messageFrom,
    });
    queueRef.current = queue;
    return () => {
      queue.dispose();
      if (queueRef.current === queue) queueRef.current = null;
    };
  }, [id, mutateSave, syncClock]);

  useEffect(() => {
    const controller = new AbortController();
    void (guestTransport ? guestTransport.load(controller.signal) : getData<Attempt>(course, { view: "attempt", id }, controller.signal)).then((data) => {
      const initial = data.questions.findIndex((question) => question.id === initialQuestion);
      syncClock(data);
      setAttempt(data);
      queueRef.current?.syncAttempt(data, { reset: true });
      setStruckOptions(readStruckStorage(id, storageScope));
      setStruckLoadedId(id);
      setStemHighlights(readHighlightStorage(id, undefined, storageScope));
      setHighlightsLoadedId(id);
      const loadedScratchpad = readScratchpadStorage(id, storageScope);
      scratchpadNotesRef.current = loadedScratchpad;
      setScratchpadNotes(loadedScratchpad);
      setLoadError("");
      const storedDrafts = readExamDraftQueue(window.sessionStorage, draftOwnerScope, id);
      const reconciled = reconcileExamDraftQueue(storedDrafts, data, draftOwnerScope);
      if (reconciled.shouldClear) {
        clearExamDraftQueue(window.sessionStorage, draftOwnerScope, id);
      }
      if (reconciled.draft) {
        triedDraft.current = reconciled.draft;
        setDraft(reconciled.draft);
      } else {
        setDraft(undefined);
      }
      for (const item of reconciled.enqueueItems) {
        queueRef.current?.enqueue(item);
      }
      setDraftLoadedId(id);
      const requested = new URLSearchParams(location.search).get("result");
      const filter = resultFilters.find(value => value === requested) ?? "all";
      const matches = resultGroups(data)[filter];
      const first = data.questions.indexOf(matches[0]);
      const selected = data.questions[initial];
      setResultFilter(data.submittedAt && first >= 0 && (!selected || matches.includes(selected)) ? filter : "all");
      setIndex(initial >= 0 ? initial : data.submittedAt ? Math.max(0, first) : data.cursor);
      if (data.submittedAt && initial >= 0) focusQuestion();
    }).catch((cause) => { if (!controller.signal.aborted) setLoadError(messageFrom(cause)); });
    return () => controller.abort();
  }, [course, draftOwnerScope, id, initialQuestion, reload, guestTransport, focusQuestion, syncClock, storageScope]);

  useEffect(() => {
    const nextState = deriveExamAttemptState(attempt, loadError);
    examFocus.setAttemptState(nextState);
    if (nextState === "idle") return;
    examFocus.setExamFocus(examFocusAfterAttemptState(nextState));
    if (examFocus.courseTitle) {
      const nextTitle = examDocumentTitle(examFocus.courseTitle, nextState);
      if (nextTitle) document.title = nextTitle;
    }
    if (nextState === "submitted" && shouldRewriteReviewView(window.location.href)) {
      window.history.replaceState(window.history.state, "", ensureReviewViewHref(window.location.href));
    }
  }, [attempt, loadError, examFocus]);

  useEffect(() => {
    const root = document.documentElement;
    if (!examFocusActive || !attemptId || !activeQuestionId) {
      root.style.removeProperty("--sticky-header-offset");
      root.style.removeProperty("--sticky-footer-offset");
      return;
    }

    const resolveStickyElements = () => {
      const header = document.querySelector<HTMLElement>(".site-header");
      const status = hasUnifiedHeader
        ? null
        : (statusBar.current ?? document.querySelector<HTMLElement>(".exam-status-bar"));
      const controls = questionControls.current ?? document.querySelector<HTMLElement>(".question-controls");
      return { header, status, controls };
    };

    const syncStickyOffset = () => {
      const { header, status, controls } = resolveStickyElements();
      const headerHeight = header?.getBoundingClientRect().height ?? 0;
      const statusHeight = status?.getBoundingClientRect().height ?? 0;
      const totalHeight = Math.ceil(headerHeight + statusHeight);
      if (totalHeight > 0) {
        root.style.setProperty("--sticky-header-offset", `calc(${totalHeight}px + 1rem)`);
      } else {
        root.style.removeProperty("--sticky-header-offset");
      }

      const isStickyFooter = controls ? window.getComputedStyle(controls).position === "sticky" : false;
      const footerHeight = isStickyFooter && controls ? Math.ceil(controls.getBoundingClientRect().height) : 0;
      if (footerHeight > 0) {
        root.style.setProperty("--sticky-footer-offset", `calc(${footerHeight}px + 1rem)`);
      } else {
        root.style.removeProperty("--sticky-footer-offset");
      }
    };

    const handleFocusIn = (event: FocusEvent) => {
      if (document.querySelector("dialog[open]")) return;
      if (!(event.target instanceof Element)) return;
      try {
        if (!event.target.matches(":focus-visible")) return;
      } catch {
        // Ignore engines without :focus-visible selector support.
      }
      const focusEl = resolveFocusClearanceElement(event.target);
      if (!focusEl) return;

      const targetRect = focusEl.getBoundingClientRect();
      const { header, status, controls } = resolveStickyElements();
      const viewportHeight = window.innerHeight;
      let topObstructionBottom = 0;

      for (const band of [header, status]) {
        if (!band) continue;
        const position = window.getComputedStyle(band).position;
        if (position !== "sticky" && position !== "fixed") continue;
        const rect = band.getBoundingClientRect();
        if (rect.height > 0 && rect.bottom > 0) {
          topObstructionBottom = Math.max(topObstructionBottom, rect.bottom);
        }
      }

      let bottomObstructionTop = viewportHeight;
      if (controls) {
        const position = window.getComputedStyle(controls).position;
        if (position === "sticky" || position === "fixed") {
          const rect = controls.getBoundingClientRect();
          if (rect.height > 0 && rect.top < viewportHeight && rect.bottom > 0) {
            bottomObstructionTop = Math.min(bottomObstructionTop, rect.top);
          }
        }
      }

      const calculator = document.querySelector<HTMLElement>('[data-exam-calculator="true"]');
      if (calculator && calculator.tagName !== "DIALOG") {
        const calcPosition = window.getComputedStyle(calculator).position;
        if (calcPosition === "fixed") {
          const calcRect = calculator.getBoundingClientRect();
          const horizontallyOverlaps =
            calcRect.width > 0 &&
            calcRect.height > 0 &&
            calcRect.left < targetRect.right &&
            calcRect.right > targetRect.left;
          if (horizontallyOverlaps) {
            const calcMidY = (calcRect.top + calcRect.bottom) / 2;
            if (calcMidY < viewportHeight / 2) {
              if (calcRect.bottom > 0) {
                topObstructionBottom = Math.max(topObstructionBottom, calcRect.bottom);
              }
            } else if (calcRect.top < viewportHeight && calcRect.bottom > 0) {
              bottomObstructionTop = Math.min(bottomObstructionTop, calcRect.top);
            }
          }
        }
      }

      const delta = computeFocusClearanceDelta({
        targetRect,
        viewportHeight,
        topObstructionBottom,
        bottomObstructionTop,
      });
      if (delta !== 0) {
        window.scrollBy({ top: delta, behavior: "instant" });
      }
    };

    syncStickyOffset();

    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(syncStickyOffset) : undefined;
    const { header, status, controls } = resolveStickyElements();
    if (observer) {
      if (header) observer.observe(header);
      if (status) observer.observe(status);
      if (controls) observer.observe(controls);
    }
    window.addEventListener("resize", syncStickyOffset);
    document.addEventListener("focusin", handleFocusIn);

    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", syncStickyOffset);
      document.removeEventListener("focusin", handleFocusIn);
      root.style.removeProperty("--sticky-header-offset");
      root.style.removeProperty("--sticky-footer-offset");
    };
  }, [examFocusActive, attemptId, activeQuestionId, hasUnifiedHeader]);

  useEffect(() => {
    if (struckLoadedId !== id) return;
    writeStruckStorage(id, struckOptions, storageScope);
  }, [id, struckLoadedId, struckOptions, storageScope]);

  useEffect(() => {
    if (highlightsLoadedId !== id) return;
    writeHighlightStorage(id, stemHighlights, undefined, storageScope);
  }, [id, highlightsLoadedId, stemHighlights, storageScope]);

  useEffect(() => {
    const compact = window.matchMedia("(max-width: 54rem)");
    const syncNavigator = () => {
      const open = !compact.matches;
      if (navigator.current) navigator.current.open = open;
      setNavigatorOpen(open);
    };
    syncNavigator();
    compact.addEventListener("change", syncNavigator);
    return () => compact.removeEventListener("change", syncNavigator);
  }, [attempt?.id]);

  const flushDraftToQueue = useCallback((options?: { finalSync?: boolean; clearDraft?: boolean }) => {
    if (!draft || !attempt || attempt.submittedAt !== null) return;
    const values = writtenValues(draft.values);
    const serverAnswer = attempt.answers[draft.qid];
    const optimisticAnswer = queueState.optimisticAnswers[draft.qid];
    const alreadyQueued = optimisticAnswer !== undefined && sameAnswer(optimisticAnswer, values);
    const alreadySaved = optimisticAnswer === undefined && sameAnswer(serverAnswer, values);
    if (!alreadyQueued && (!alreadySaved || options?.finalSync)) {
      triedDraft.current = draft;
      queueRef.current?.enqueue({
        qid: draft.qid,
        answer: values,
        ...(options?.finalSync ? { finalSync: true } : {}),
      });
    }
    if (options?.clearDraft) {
      setDraft(undefined);
    }
  }, [draft, attempt, queueState.optimisticAnswers]);

  useEffect(() => {
    if (!draft || submittedAt || expired || triedDraft.current === draft) return;
    const estimatedNow = serverClock.time + Math.max(0, performance.now() - serverClock.received);
    const nearDeadline = Boolean(deadline && deadline - estimatedNow < 1500);
    const timer = window.setTimeout(() => {
      triedDraft.current = draft;
      queueRef.current?.enqueue({
        qid: draft.qid,
        answer: writtenValues(draft.values),
        ...(nearDeadline ? { finalSync: true } : {}),
      });
    }, nearDeadline ? 0 : 650);
    return () => window.clearTimeout(timer);
  }, [draft, submittedAt, expired, deadline, serverClock]);

  const submit = useCallback(async () => {
    if (submitting || !attempt || attempt.submittedAt || gradingDeferred) return;
    setLoadError("");
    setSubmitting(true);
    setSubmitDialogOpen(false);
    try {
      if (draft) {
        triedDraft.current = draft;
        queueRef.current?.enqueue({
          qid: draft.qid,
          answer: writtenValues(draft.values),
          ...(deadline ? { finalSync: true } : {}),
        });
      }
      const drained = queueRef.current ? await queueRef.current.drain() : true;
      if (!drained) {
        const reason = queueRef.current?.getSnapshot().error;
        setLoadError(
          reason
            ? `Could not submit because pending answers were not saved: ${reason}`
            : "Could not submit because pending answers could not be saved. Retry saving your answers and submit again.",
        );
        return;
      }
      const latest = queueRef.current?.getAttempt() ?? attempt;
      const next = latest.submittedAt ? latest : await mutateSubmit({ action: "submit", id, revision: latest.revision });
      syncClock(next);
      setAttempt(next);
      queueRef.current?.syncAttempt(next, { reset: true });
      if (!next.submittedAt) throw new Error("The attempt changed while submitting. Submit again to grade the latest saved answers.");
      setIndex(0);
      setActiveFilter("all");
      setDraft(undefined);
      requestAnimationFrame(() => summaryHeading.current?.focus());
    } catch (cause) {
      if (isTimeoutError(cause)) {
        setLoadError("Submitting timed out. Your saved answers are safe — try submitting again or reload to check if it was already graded.");
      } else {
        setLoadError(messageFrom(cause));
      }
    } finally {
      setSubmitting(false);
    }
  }, [attempt, id, draft, deadline, mutateSubmit, gradingDeferred, submitting, syncClock, setSubmitDialogOpen]);

  useEffect(() => {
    if (!expired || submitting || gradingDeferred && (!draft || finalSyncDraft.current === draft)) return;
    const controller = new AbortController();
    let inFlight = false;
    const finish = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        if (draft && finalSyncDraft.current !== draft) {
          finalSyncDraft.current = draft;
          queueRef.current?.enqueue({ finalSync: true, qid: draft.qid, answer: writtenValues(draft.values) });
          await queueRef.current?.drain();
          return;
        }
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
        const latest = await (guestTransport ? guestTransport.load(signal) : getData<Attempt>(course, { view: "attempt", id }, signal));
        if (controller.signal.aborted) return;
        if (latest.submittedAt) {
          setAttempt(latest);
          queueRef.current?.syncAttempt(latest, { reset: true });
          if (draft && !sameAnswer(latest.answers[draft.qid], writtenValues(draft.values)))
            setLoadError("Your last answer did not sync before time ended. The result uses your saved answers.");
          setDraft(undefined);
          setSubmitDialogOpen(false);
          requestAnimationFrame(() => summaryHeading.current?.focus());
        }
      } catch (cause) {
        if (!controller.signal.aborted) setLoadError(messageFrom(cause));
      } finally { inFlight = false; }
    };
    const timer = gradingDeferred ? undefined : window.setInterval(() => void finish(), 500);
    void finish();
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [expired, submitting, draft, course, id, guestTransport, gradingDeferred]);

  const dirty = Boolean(draft && attempt && !attempt.submittedAt &&
    !sameAnswer(attempt.answers[draft.qid], writtenValues(draft.values)));

  const persistPendingDrafts = useCallback((options?: { includeDraft?: boolean }) => {
    if (!attempt || attempt.id !== id) return;
    if (attempt.submittedAt !== null) {
      clearExamDraftQueue(window.sessionStorage, draftOwnerScope, id);
      return;
    }
    const queue = queueRef.current;
    const pending = queue ? queue.exportPendingState() : { pendingQuestions: {} };
    const activeDraft =
      (options?.includeDraft ?? true) && draft && !sameAnswer(attempt.answers[draft.qid], writtenValues(draft.values))
        ? draft
        : undefined;
    if (Object.keys(pending.pendingQuestions).length === 0 && pending.pendingCursor === undefined && !activeDraft) {
      clearExamDraftQueue(window.sessionStorage, draftOwnerScope, id);
      return;
    }
    writeExamDraftQueue(window.sessionStorage, draftOwnerScope, {
      attemptId: id,
      baseRevision: (queue?.getAttempt() ?? attempt).revision,
      pendingQuestions: pending.pendingQuestions,
      ...(pending.pendingCursor !== undefined ? { pendingCursor: pending.pendingCursor } : {}),
      ...(activeDraft ? { draft: activeDraft } : {}),
    });
  }, [attempt, draft, draftOwnerScope, id]);

  useEffect(() => {
    if (draftLoadedId !== id) return;
    persistPendingDrafts();
  }, [draftLoadedId, id, persistPendingDrafts, queueState]);

  const retryPendingSaves = useCallback(async () => {
    if (!attempt || attempt.submittedAt || expired || submitting || gradingDeferred) return;
    setLoadError("");
    if (draft && dirty) {
      triedDraft.current = draft;
      queueRef.current?.enqueue({
        qid: draft.qid,
        answer: writtenValues(draft.values),
        ...(deadline ? { finalSync: true } : {}),
      });
    }
    await queueRef.current?.retry();
  }, [attempt, expired, submitting, gradingDeferred, draft, dirty, deadline]);

  const keepLatestSaved = useCallback(() => {
    setLoadError("");
    setDraft(undefined);
    triedDraft.current = undefined;
    queueRef.current?.discardPending();
  }, []);

  const canAutoRetryOnline = Boolean(attempt && submittedAt === null && !expired);
  const onlineRetryUsed = useRef(false);
  useEffect(() => {
    if (!canAutoRetryOnline) {
      onlineRetryUsed.current = false;
      return;
    }
    const tryOnlineRetry = () => {
      const queue = queueRef.current;
      if (!queue) return;
      const online = typeof window === "undefined" ? true : window.navigator.onLine;
      if (!shouldAutoRetryTransientSave(queue.getSnapshot(), online)) return;
      if (onlineRetryUsed.current) return;
      onlineRetryUsed.current = true;
      setLoadError("");
      void queue.retry();
    };
    const handleOnline = () => {
      onlineRetryUsed.current = false;
      tryOnlineRetry();
    };
    window.addEventListener("online", handleOnline);
    return () => window.removeEventListener("online", handleOnline);
  }, [canAutoRetryOnline]);

  useEffect(() => {
    if (!canAutoRetryOnline) return;
    if (!queueState.hasPending || queueState.saveStatus === "Saved") {
      onlineRetryUsed.current = false;
      return;
    }
    if (onlineRetryUsed.current) return;
    const online = typeof window === "undefined" ? true : window.navigator.onLine;
    if (!shouldAutoRetryTransientSave(queueState, online)) return;
    const queue = queueRef.current;
    if (!queue) return;
    onlineRetryUsed.current = true;
    queueMicrotask(() => {
      if (queueRef.current !== queue) return;
      setLoadError("");
      void queue.retry();
    });
  }, [canAutoRetryOnline, queueState]);

  async function retryCorrections() {
    if (submitting) return;
    if ((dirty || queueState.hasPending) && !expired) {
      flushDraftToQueue({ finalSync: Boolean(deadline) });
      const ok = queueRef.current ? await queueRef.current.drain() : true;
      if (!ok) return;
    }
    leaving.current = true;
    location.reload();
  }

  async function retryVerification() {
    if (verifying) return;
    if (!guestTransport?.verify) {
      await retryCorrections();
      return;
    }
    setVerifying(true);
    setLoadError("");
    try {
      const verified = await guestTransport.verify();
      syncClock(verified);
      setAttempt(verified);
      queueRef.current?.syncAttempt(verified, { reset: true });
    } catch (cause) {
      setLoadError(messageFrom(cause));
    } finally {
      setVerifying(false);
    }
  }

  const isActiveTimedExam = Boolean(attempt && attempt.deadline !== null && !attempt.submittedAt && !expired);
  const authExpired = !guestTransport && queueState.pauseReason === "auth-expired";
  const hasUnsavedWork = dirty || queueState.hasPending;
  const shouldGuardExit = Boolean(
    attempt &&
      !attempt.submittedAt &&
      shouldBlockExamNavigation({ isActiveTimedExam, hasUnsavedWork, authExpired }),
  );

  const flushOnPageHide = useCallback(() => {
    if (!attempt || attempt.submittedAt !== null || expired) return;
    const queue = queueRef.current;
    const dirtyDraft =
      draft && !sameAnswer(attempt.answers[draft.qid], writtenValues(draft.values))
        ? draft
        : undefined;
    persistPendingDrafts({ includeDraft: true });
    if (!queue || (!dirtyDraft && !queue.getSnapshot().hasPending)) return;
    if (guestTransport) {
      if (dirtyDraft) flushDraftToQueue({ finalSync: Boolean(deadline) });
      return;
    }
    if (authExpired || queue.getSnapshot().pauseReason === "auth-expired") return;
    const payload = queue.peekKeepalivePayload(
      dirtyDraft
        ? {
            qid: dirtyDraft.qid,
            answer: writtenValues(dirtyDraft.values),
            ...(deadline ? { finalSync: true } : {}),
          }
        : undefined,
    );
    if (!payload) return;
    if (utf8ByteLength(JSON.stringify(payload)) > MAX_KEEPALIVE_BYTES) return;
    void postData<Attempt>(course, payload, undefined, { keepalive: true })
      .then((next) => {
        if (queueRef.current !== queue) return;
        syncClock(next);
        setAttempt(next);
        queue.syncAttempt(next);
        setDraft((currentDraft) => {
          if (!currentDraft) return undefined;
          if (next.submittedAt !== null) return undefined;
          return sameAnswer(next.answers[currentDraft.qid], writtenValues(currentDraft.values))
            ? undefined
            : currentDraft;
        });
      })
      .catch(() => {
        // Pending changes remain persisted in sessionStorage for reload recovery.
      });
  }, [attempt, expired, draft, persistPendingDrafts, guestTransport, flushDraftToQueue, deadline, authExpired, course, syncClock]);

  useEffect(() => {
    if (!attempt || attempt.submittedAt !== null) return;
    function handlePageHide() {
      flushOnPageHide();
    }
    function handleVisibilityChange() {
      if (document.visibilityState === "hidden") {
        flushOnPageHide();
      }
    }
    window.addEventListener("pagehide", handlePageHide);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      window.removeEventListener("pagehide", handlePageHide);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [attempt, flushOnPageHide]);

  useEffect(() => {
    if (!shouldGuardExit || !attempt) return;
    function guard(event: BeforeUnloadEvent) {
      if (!leaving.current) event.preventDefault();
    }
    function intercept(event: MouseEvent) {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      if (authExpired) return;
      const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
      if (!(anchor instanceof HTMLAnchorElement) || anchor.download || (anchor.target && anchor.target !== "_self")) return;
      const url = new URL(anchor.href);
      if (url.origin !== location.origin || (url.pathname === location.pathname && url.search === location.search)) return;
      event.preventDefault();
      if (isActiveTimedExam) {
        setTimedExitDestination(url.href);
        return;
      }
      if (!expired) {
        flushDraftToQueue({ finalSync: Boolean(deadline) });
        void (queueRef.current ? queueRef.current.drain() : Promise.resolve(true)).then((ok) => {
          if (ok) {
            leaving.current = true;
            location.assign(url.href);
          }
        });
      }
    }
    window.addEventListener("beforeunload", guard);
    document.addEventListener("click", intercept, true);
    return () => {
      window.removeEventListener("beforeunload", guard);
      document.removeEventListener("click", intercept, true);
    };
  }, [shouldGuardExit, attempt, authExpired, isActiveTimedExam, expired, deadline, flushDraftToQueue]);

  const confirmTimedExit = useCallback(async () => {
    if (!timedExitDestination) return;
    const targetUrl = timedExitDestination;
    if (!expired) {
      flushDraftToQueue({ finalSync: Boolean(deadline) });
    }
    await ensureExamQueueDrained(queueRef.current);
    leaving.current = true;
    location.assign(targetUrl);
  }, [timedExitDestination, expired, deadline, flushDraftToQueue]);

  const toggleStrike = useCallback((qid: string, letter: Choice) => {
    setStruckOptions((prev) => {
      const existing = prev[qid] ?? [];
      const nextList = existing.includes(letter)
        ? existing.filter((item) => item !== letter)
        : [...existing, letter];
      const nextState = { ...prev };
      if (nextList.length) nextState[qid] = nextList;
      else delete nextState[qid];
      return nextState;
    });
  }, []);

  const addStemHighlights = useCallback(
    (qid: string, updates: { segmentKey: string; range: HighlightRange; maxLength: number }[]) => {
      if (updates.length === 0) return;
      setStemHighlights((prev) => {
        const currentMap: StemHighlightMap = { ...(prev[qid] ?? {}) };
        for (const { segmentKey, range, maxLength } of updates) {
          const nextRanges = addHighlightRange(currentMap[segmentKey] ?? [], range, maxLength);
          if (nextRanges.length > 0) currentMap[segmentKey] = nextRanges;
          else delete currentMap[segmentKey];
        }
        const nextState = { ...prev };
        if (Object.keys(currentMap).length > 0) nextState[qid] = currentMap;
        else delete nextState[qid];
        return nextState;
      });
    },
    [],
  );

  const removeStemHighlights = useCallback(
    (qid: string, updates: { segmentKey: string; range: HighlightRange }[]) => {
      if (updates.length === 0) return;
      setStemHighlights((prev) => {
        const existingMap = prev[qid];
        if (!existingMap) return prev;
        const currentMap: StemHighlightMap = { ...existingMap };
        for (const { segmentKey, range } of updates) {
          const existingRanges = currentMap[segmentKey];
          if (!existingRanges) continue;
          const nextRanges = removeHighlightRange(existingRanges, range);
          if (nextRanges.length > 0) currentMap[segmentKey] = nextRanges;
          else delete currentMap[segmentKey];
        }
        const nextState = { ...prev };
        if (Object.keys(currentMap).length > 0) nextState[qid] = currentMap;
        else delete nextState[qid];
        return nextState;
      });
    },
    [],
  );

  const clearQuestionHighlights = useCallback((qid: string) => {
    setStemHighlights((prev) => {
      if (!prev[qid]) return prev;
      const nextState = { ...prev };
      delete nextState[qid];
      return nextState;
    });
  }, []);

  const toggleShortcuts = useCallback(() => {
    writeShortcutPreference(!shortcutsEnabled);
  }, [shortcutsEnabled]);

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

  const startObjectiveDrill = useCallback(async (objectiveId: string) => {
    if (guestTransport || practicingObjectiveId) return;
    setPracticingObjectiveId(objectiveId);
    setObjectiveDrillError("");
    try {
      if (objectiveDrillRequestRef.current?.objectiveId !== objectiveId) {
        objectiveDrillRequestRef.current = { objectiveId, id: crypto.randomUUID() };
      }
      const next = await postData<Attempt>(course, {
        action: "start",
        id: objectiveDrillRequestRef.current.id,
        mode: "study",
        focus: objectiveId,
      });
      location.assign(attemptLink(course, next.id));
    } catch (cause) {
      setObjectiveDrillError(messageFrom(cause));
      setPracticingObjectiveId(null);
    }
  }, [course, guestTransport, practicingObjectiveId]);

  const attemptQuestions = attempt?.questions;
  const questionIndexById = useMemo(() => {
    const map = new Map<string, number>();
    if (!attemptQuestions) return map;
    for (let i = 0; i < attemptQuestions.length; i += 1) {
      map.set(attemptQuestions[i].id, i);
    }
    return map;
  }, [attemptQuestions]);

  const attemptFlags = attempt?.flags;
  const flagSet = useMemo(() => new Set(attemptFlags ?? []), [attemptFlags]);

  // Derived helpers for keyboard handler even before render return
  const committedAnswer = useCallback((qid: string): Answer | undefined => {
    if (!attempt) return undefined;
    if (Object.hasOwn(queueState.optimisticAnswers, qid)) return queueState.optimisticAnswers[qid];
    return attempt.answers[qid];
  }, [attempt, queueState.optimisticAnswers]);

  const effectiveAnswer = useCallback((qid: string): Answer | undefined => {
    if (!attempt) return undefined;
    if (draft?.qid === qid) return writtenValues(draft.values);
    return committedAnswer(qid);
  }, [attempt, draft, committedAnswer]);

  const effectiveFlagged = useCallback((qid: string): boolean => {
    if (!attempt) return false;
    if (Object.hasOwn(queueState.optimisticFlags, qid)) return queueState.optimisticFlags[qid];
    return flagSet.has(qid);
  }, [attempt, flagSet, queueState.optimisticFlags]);

  const jump = useCallback((at: number, filter = resultFilter) => {
    if (!attempt || at < 0 || at >= attempt.questions.length) return;
    if (navigator.current && window.matchMedia("(max-width: 54rem)").matches) navigator.current.open = false;
    if (attempt.submittedAt === null) {
      flushDraftToQueue({ clearDraft: true });
      setIndex(at);
      focusQuestion();
      queueRef.current?.enqueue({ cursor: at });
    } else {
      const url = new URL(location.href);
      url.searchParams.set("result", filter);
      url.searchParams.set("question", attempt.questions[at].id);
      history.replaceState(history.state, "", url);
      setIndex(at);
      focusQuestion();
    }
  }, [attempt, resultFilter, flushDraftToQueue, focusQuestion]);

  const jumpRef = useRef(jump);
  useEffect(() => {
    jumpRef.current = jump;
  }, [jump]);

  const handleNavigatorJump = useCallback((at: number) => {
    jumpRef.current(at);
  }, []);

  const openSubmitDialog = useCallback(() => {
    setSubmitDialogOpen(true);
  }, [setSubmitDialogOpen]);

  const getScratchpadNotes = useCallback(() => scratchpadNotesRef.current, []);

  const commitScratchpadNote = useCallback((questionId: string, value: string) => {
    const nextNotes = { ...scratchpadNotesRef.current };
    if (value.trim().length > 0) {
      nextNotes[questionId] = value;
    } else {
      delete nextNotes[questionId];
    }
    scratchpadNotesRef.current = nextNotes;
    setScratchpadNotes((prev) => {
      if (value.length === 0) {
        if (!(questionId in prev)) return prev;
        const next = { ...prev };
        delete next[questionId];
        return next;
      }
      if (prev[questionId] === value) return prev;
      return { ...prev, [questionId]: value };
    });
  }, []);

  const submitted = attempt ? attempt.submittedAt !== null : false;
  const current = attempt ? attempt.questions[index] : undefined;
  const review = attempt && current ? attempt.feedback[current.id] : undefined;
  const groups = useMemo(
    () => (attempt && submitted ? resultGroups(attempt, flagSet) : undefined),
    [attempt, submitted, flagSet],
  );
  const selectFilter = (filter: ResultFilter) => {
    setResultFilter(filter);
    if (!attempt || !groups) return;
    const list = groups[filter];
    if (list.length) {
      const at = filter === "all" ? index : (questionIndexById.get(list[0].id) ?? -1);
      jump(at, filter);
    }
  };
  async function updateReviewFlag(questionId: string, flagged: boolean) {
    if (flagBusyRef.current) return;
    flagBusyRef.current = true;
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
        const next = attempt?.questions.findIndex(q => q.id !== questionId && flagSet.has(q.id)) ?? -1;
        if (next >= 0) jump(next);
        else selectFilter("all");
      }
    } catch (cause) {
      setFlagError(messageFrom(cause));
    } finally {
      flagBusyRef.current = false;
      setFlagBusy(false);
    }
  }
  const baseActiveMetrics = useMemo(() => {
    if (!attempt || submitted) {
      return {
        unanswered: EMPTY_QUESTIONS,
        partiallyAnswered: EMPTY_QUESTIONS,
        flagged: EMPTY_QUESTIONS,
        answeredCount: 0,
        statusById: new Map<string, QuestionCompletionStatus>(),
      };
    }
    const nextUnanswered: Attempt["questions"] = [];
    const nextPartiallyAnswered: Attempt["questions"] = [];
    const nextFlagged: Attempt["questions"] = [];
    const statusById = new Map<string, QuestionCompletionStatus>();
    let nextAnsweredCount = 0;
    for (const q of attempt.questions) {
      const status = classifyQuestionStatus(q, committedAnswer(q.id));
      statusById.set(q.id, status);
      if (status === "unanswered") {
        nextUnanswered.push(q);
      } else if (status === "answered") {
        nextAnsweredCount += 1;
      } else {
        nextPartiallyAnswered.push(q);
      }
      if (effectiveFlagged(q.id)) {
        nextFlagged.push(q);
      }
    }
    return {
      unanswered: nextUnanswered,
      partiallyAnswered: nextPartiallyAnswered,
      flagged: nextFlagged,
      answeredCount: nextAnsweredCount,
      statusById,
    };
  }, [attempt, submitted, committedAnswer, effectiveFlagged]);

  const draftQid = draft?.qid;
  const draftQuestion =
    draftQid !== undefined && attempt && !submitted
      ? attempt.questions[questionIndexById.get(draftQid) ?? -1]
      : undefined;
  const draftStatus: QuestionCompletionStatus | undefined =
    draft && draftQuestion
      ? classifyQuestionStatus(draftQuestion, writtenValues(draft.values))
      : undefined;

  const activeMetrics = useMemo(() => {
    if (!attempt || submitted || !draftQuestion || !draftStatus) {
      return baseActiveMetrics;
    }
    const baseStatus = baseActiveMetrics.statusById.get(draftQuestion.id);
    if (!baseStatus || baseStatus === draftStatus) {
      return baseActiveMetrics;
    }
    const answeredCount =
      baseActiveMetrics.answeredCount +
      (draftStatus === "answered" ? 1 : 0) -
      (baseStatus === "answered" ? 1 : 0);

    const updateBucket = (
      list: Attempt["questions"],
      targetStatus: QuestionCompletionStatus,
    ): Attempt["questions"] => {
      if (baseStatus === targetStatus) {
        return list.filter((q) => q.id !== draftQuestion.id);
      }
      if (draftStatus === targetStatus) {
        const draftIdx = questionIndexById.get(draftQuestion.id) ?? -1;
        const next = [...list];
        let insertAt = next.length;
        for (let i = 0; i < next.length; i += 1) {
          if ((questionIndexById.get(next[i].id) ?? -1) > draftIdx) {
            insertAt = i;
            break;
          }
        }
        next.splice(insertAt, 0, draftQuestion);
        return next;
      }
      return list;
    };

    return {
      unanswered: updateBucket(baseActiveMetrics.unanswered, "unanswered"),
      partiallyAnswered: updateBucket(baseActiveMetrics.partiallyAnswered, "partial"),
      flagged: baseActiveMetrics.flagged,
      answeredCount,
      statusById: baseActiveMetrics.statusById,
    };
  }, [attempt, submitted, baseActiveMetrics, draftQuestion, draftStatus, questionIndexById]);

  const unanswered = attempt
    ? (submitted ? groups!.unanswered : activeMetrics.unanswered)
    : EMPTY_QUESTIONS;
  const partiallyAnswered = attempt && !submitted ? activeMetrics.partiallyAnswered : EMPTY_QUESTIONS;
  const flagged = attempt
    ? (submitted ? groups!.flagged : activeMetrics.flagged)
    : EMPTY_QUESTIONS;
  const activeGroups = attempt ? {
    all: attempt.questions,
    unanswered,
    partial: partiallyAnswered,
    flagged,
  } : undefined;
  const rawShown = attempt
    ? (submitted ? groups![resultFilter] : activeGroups![activeFilter])
    : EMPTY_QUESTIONS;
  const rawShownIndices: number[] = [];
  for (const q of rawShown) {
    const at = questionIndexById.get(q.id);
    if (at !== undefined) rawShownIndices.push(at);
  }
  const nav = resolveExamNavigation({
    submitted,
    totalQuestions: attempt?.questions.length ?? 0,
    currentIndex: index,
    activeFilter,
    shownIndices: rawShownIndices,
  });
  const effectiveActiveFilter = nav.effectiveActiveFilter;
  const shown = attempt
    ? (submitted ? groups![resultFilter] : activeGroups![effectiveActiveFilter])
    : EMPTY_QUESTIONS;
  const activeIndex = nav.activeIndex;
  const canGoPrev = nav.canGoPrev;
  const canGoNext = nav.canGoNext;
  const footerCta = nav.footerCta;
  const navFilterStatus = useFilterStatusAnnouncement({
    count: shown.length,
    singular: "question",
    plural: "questions",
    emptyMessage: effectiveActiveFilter === "all" ? "No questions." : `No ${effectiveActiveFilter} questions.`,
    filterKey: effectiveActiveFilter,
    loading: !attempt,
    enabled: Boolean(attempt) && !submitted,
  });
  const activeFilterDrainNotice = filterDrainNotice?.attemptId === id ? filterDrainNotice.message : "";

  useEffect(() => {
    if (!attempt || submitted || !nav.didFallbackToAll || activeFilter === "all") return;
    const drainedFilter = activeFilter;
    const total = attempt.questions.length;
    const timer = window.setTimeout(() => {
      setActiveFilter("all");
      setFilterDrainNotice({
        attemptId: id,
        message: formatActiveFilterClearedMessage(drainedFilter, total),
      });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [attempt, submitted, nav.didFallbackToAll, activeFilter, id]);

  const selectActiveFilter = (filter: ActiveFilter) => {
    if (!attempt || submitted || !activeGroups) return;
    const list = activeGroups[filter];
    if (filter !== "all" && list.length === 0) return;
    setFilterDrainNotice(null);
    setActiveFilter(filter);
    const matchingIndices: number[] = [];
    for (const q of list) {
      const at = questionIndexById.get(q.id);
      if (at !== undefined) matchingIndices.push(at);
    }
    const target = resolveActiveFilterTargetIndex({
      filter,
      matchingIndices,
      currentIndex: index,
    });
    if (target !== null) {
      jump(target);
    }
  };

  const selectActiveFilterRef = useRef(selectActiveFilter);
  useEffect(() => {
    selectActiveFilterRef.current = selectActiveFilter;
  });

  const handleSelectActiveFilter = useCallback((filter: ActiveFilter) => {
    selectActiveFilterRef.current(filter);
  }, []);

  const jumpTo = (offset: number) => {
    if (!attempt) return;
    const target = offset < 0 ? nav.prevIndex : nav.nextIndex;
    if (target !== null) jump(target);
  };

  const selectChoice = (qid: string, letter: Choice) => {
    if (!attempt || attempt.submittedAt !== null || expired || submitting || Boolean(attempt.feedback[qid])) return;
    if (queueState.checkingQid === qid) return;
    setLoadError("");
    queueRef.current?.enqueue({ qid, answer: letter });
  };

  const toggleFlagCurrent = () => {
    if (!attempt || !current || attempt.submittedAt !== null || expired || submitting) return;
    setLoadError("");
    flushDraftToQueue();
    queueRef.current?.enqueue({ qid: current.id, flagged: !effectiveFlagged(current.id) });
  };

  const currentAnswerForCheck = current ? effectiveAnswer(current.id) : undefined;
  const currentAnswerComplete = Boolean(current && answerComplete(current, currentAnswerForCheck));
  const canCheckCurrent = Boolean(
    attempt &&
    current &&
    attempt.mode === "study" &&
    !review &&
    !submitted &&
    !expired &&
    !gradingDeferred &&
    !submitting &&
    queueState.checkingQid !== current.id &&
    currentAnswerComplete,
  );
  const canSelectCurrent = Boolean(
    attempt &&
    current &&
    !review &&
    !submitted &&
    !expired &&
    !submitting &&
    queueState.checkingQid !== current.id,
  );

  const checkCurrentAnswer = () => {
    if (!current || !canCheckCurrent) return;
    flushDraftToQueue();
    queueRef.current?.enqueue({ qid: current.id, check: true });
  };

  const keyHandlerRef = useRef<(event: KeyboardEvent) => void>(() => {});
  useEffect(() => {
    keyHandlerRef.current = (event: KeyboardEvent) => {
      if (!attempt || !current || expired || submitting) return;
      if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
      if (document.querySelector("dialog[open]")) return;
      if (isExamShortcutBlockedTarget(event.target)) return;

      const action = resolveExamShortcut({
        key: event.key,
        repeat: event.repeat,
        submitted,
        mode: attempt.mode === "study" ? "study" : "exam",
        hasReview: Boolean(review),
        hasFields: Boolean(current.fields?.length),
        optionCount: current.options.length,
        answerComplete: currentAnswerComplete,
        canCheck: canCheckCurrent,
        canSelect: canSelectCurrent,
        flagBusy: flagBusyRef.current,
        shortcutsEnabled,
        canGoPrev,
        canGoNext,
      });
      if (!action) return;

      event.preventDefault();
      switch (action.type) {
        case "prev":
          jumpTo(-1);
          break;
        case "next":
          jumpTo(1);
          break;
        case "flag-active":
          toggleFlagCurrent();
          break;
        case "flag-review":
          void updateReviewFlag(current.id, !effectiveFlagged(current.id));
          break;
        case "check":
          checkCurrentAnswer();
          break;
        case "select":
          selectChoice(current.id, action.choice);
          break;
      }
    };
  });

  // Global keyboard shortcuts (A-E select, Enter check in study mode, ArrowLeft/ArrowRight navigate, F flag)
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      keyHandlerRef.current(event);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  if (!attempt || !current) return <div className="workspace">
    {loadError ? <><Notice error>{loadError}</Notice><button className="button secondary small" type="button" onClick={() => { setLoadError(""); setReload((n) => n + 1); }}>Retry</button></> : <Notice>Opening your practice session…</Notice>}
    <a className="text-link" href={courseLink(course)}>Back to practice</a>
  </div>;

  const isMock = Boolean(attempt.version && isMockVersion(attempt.version));
  const scoreMultiplier = isMock || (attempt.version && attempt.questions[0]?.id.startsWith("health-v"))
    ? pointsPerQuestion ?? 1 : 1;
  const currentAnswer = effectiveAnswer(current.id);
  const written = draft?.qid === current.id ? draft.values : typeof currentAnswer === "object" ? currentAnswer : {};
  const answered = submitted ? attempt.answered : activeMetrics.answeredCount;
  const isExam = attempt.kind ? attempt.kind !== "drill" : Boolean(attempt.version || attempt.customExamId);
  const formulaPage = attempt.version ? formulaPages[attempt.version] : undefined;
  const missed = groups?.missed ?? [];
  const nextIndex = (questions: Attempt["questions"]) => {
    const target = questions.find((q) => (questionIndexById.get(q.id) ?? -1) > index) ?? questions[0];
    return target ? (questionIndexById.get(target.id) ?? -1) : -1;
  };
  const checkBeforeSubmit = (questions: Attempt["questions"], filterToApply?: ActiveFilter) => {
    setSubmitDialogOpen(false);
    setFilterDrainNotice(null);
    if (filterToApply) setActiveFilter(filterToApply);
    jump(nextIndex(questions));
  };
  const guest = Boolean(guestTransport);
  const tutorView = customOnly ? "ask" : "tutor";
  const coursePath = courseLink(course);
  const tutor = coursePath + "?view=" + tutorView + "&attempt=" + encodeURIComponent(attempt.id);
  const objectiveSummary = submitted && attempt.objectives.length > 0
    ? summarizeAttemptObjectives(attempt.objectives)
    : null;
  const performanceOpen = objectiveSummary
    ? (performanceToggle?.attemptId === attempt.id
      ? performanceToggle.open
      : objectiveSummary.hasWeakObjectives)
    : false;
  const params = new URLSearchParams(typeof window === "undefined" ? "" : window.location.search);
  const section = params.get("section") === "history" ? "history" : "queue";
  const returnFilter = ["all", "missed", "flagged", "due", "unsure"].includes(params.get("filter") || "") ? params.get("filter") : "all";
  const reviewReturn = courseLink(course) + "?view=review&section=" + section + "&filter=" + returnFilter;
  const isFlagged = effectiveFlagged(current.id);

  const error = loadError || queueState.error;
  const failedSave = queueState.saveStatus === "Not saved" || Boolean((dirty || queueState.hasPending) && error);
  const isSaving = queueState.saving || (!failedSave && (dirty || queueState.hasPending));
  const saveLabel = failedSave ? "Not saved" : expired ? (gradingDeferred ? "Time ended" : "Finishing…")
    : isSaving ? "Saving…" : "Saved";
  const answeredPct = Math.min(100, Math.round((answered / Math.max(1, attempt.total)) * 100));
  const canRetrySave = Boolean((queueState.hasPending || dirty) && !expired && !submitted && !authExpired);
  const retrySaveDisabled = queueState.saving || submitting || gradingDeferred;
  const signInReturnTo = attemptLink(course, id) + (current?.id ? "&question=" + encodeURIComponent(current.id) : "");
  const signInHref = accountSignInPath(signInReturnTo);
  const currentStruck = struckOptions[current.id] ?? [];
  const currentHighlights = stemHighlights[current.id] ?? EMPTY_STEM_HIGHLIGHTS;
  const currentHighlightCount = countQuestionHighlights(currentHighlights);

  const labValuesTrigger = (
    <button
      ref={labTriggerRef}
      type="button"
      className={`${styles.labValuesButton}${labDrawerOpen ? ` ${styles.labValuesButtonActive}` : ""}`}
      aria-expanded={labDrawerOpen}
      aria-controls={labDrawerOpen ? labDrawerId : undefined}
      onClick={() => setLabDrawerOpen((open) => !open)}
    >
      <FlaskConical size={14} aria-hidden="true" />
      <span>Lab values</span>
    </button>
  );

  const currentScratchpad = scratchpadNotes[current.id] ?? "";
  const hasCurrentScratchpad = currentScratchpad.trim().length > 0;
  const scratchpadPanelId = `${scratchpadIdPrefix}-scratchpad-panel`;
  const scratchpadInputId = `${scratchpadIdPrefix}-scratchpad-input`;

  const renderToolbarControls = (
    calculatorTrigger: "header" | "status-bar",
    formulaClassName: "citation-pill focus-formula-link" | "citation-pill",
  ) => (
    <>
      <button
        type="button"
        className={styles.calcHeaderBtn}
        aria-pressed={calculatorOpen}
        data-exam-calculator-trigger={calculatorTrigger}
        onClick={(event) => toggleCalculator(event.currentTarget)}
      >
        <Calculator size={15} aria-hidden="true" />
        <span className={styles.calcHeaderLabel}>Calculator</span>
      </button>
      <div className={"save-pill" + (failedSave ? " is-error" : "")} role="group" aria-label="Save status">
        <span className="save-pill-status" role="status">
          {failedSave ? <CircleAlert size={15} aria-hidden="true" /> :
            saveLabel === "Saved" ? <CircleCheck size={15} aria-hidden="true" /> :
            <span className="save-dot is-saving" aria-hidden="true" />}
          <span>{saveLabel}</span>
        </span>
        {failedSave && canRetrySave && (
          <button
            type="button"
            className="save-pill-retry"
            disabled={retrySaveDisabled}
            onClick={() => void retryPendingSaves()}
          >
            Retry
          </button>
        )}
      </div>
      {deadline && (
        <ExamClock deadline={deadline} serverClock={serverClock} onExpire={handleClockExpire} />
      )}
      {labValuesTrigger}
      {formulaPage && attempt.version && (
        <button
          type="button"
          className={formulaClassName}
          onClick={(event) =>
            openCitation(
              {
                course,
                documentId: examDocumentId(attempt.version!),
                page: formulaPage,
                label: "Formula sheet",
              },
              event.currentTarget,
            )
          }
        >
          <FileText size={13} aria-hidden="true" />
          <span>Formula sheet · p. {formulaPage}</span>
        </button>
      )}
      <button
        className="button secondary small exam-mobile-submit"
        type="button"
        data-navigator-collapsed={navigatorOpen ? undefined : "true"}
        disabled={expired || gradingDeferred || submitting}
        onClick={() => setSubmitDialogOpen(true)}
      >
        Submit {isExam ? "exam" : "drill"}
      </button>
    </>
  );

  const renderProgressBar = (
    trackClassName: "progress-track focus-header-progress" | "progress-track exam-top-progress",
  ) => (
    <div
      className={trackClassName}
      role="progressbar"
      aria-label="Questions answered"
      aria-valuemin={0}
      aria-valuemax={attempt.total}
      aria-valuenow={answered}
    >
      <div className="progress-fill" style={{ width: `${answeredPct}%` }} />
    </div>
  );

  return <div
    className={`workspace ${styles.exam}`}
    style={{ marginTop: 0 }}
    data-shortcuts={shortcutsEnabled ? "on" : "off"}
    data-lab-drawer-open={labDrawerOpen ? "true" : undefined}
  >
    {!submitted && hasUnifiedHeader && createPortal(
      <>
        <span className="focus-sep" aria-hidden="true">/</span>
        <h1 className="focus-exam-title">{attempt.title}</h1>
        <span className="focus-answered-pill">{answered}/{attempt.total} answered</span>
        <span className="meta-pill focus-mode-pill">
          <span className="sr-only">{FEEDBACK_FIELD_LABEL}: </span>
          {feedbackModeLabel(attempt.mode)}
        </span>
      </>,
      metaSlot!,
    )}
    {!submitted && hasUnifiedHeader && createPortal(
      renderToolbarControls("header", "citation-pill focus-formula-link"),
      statusSlot!,
    )}
    {!submitted && hasUnifiedHeader && createPortal(
      renderProgressBar("progress-track focus-header-progress"),
      progressSlot!,
    )}

    {!submitted && !hasUnifiedHeader ? (
      <section className="exam-status-bar" ref={statusBar} aria-label="Exam status">
        <div className="exam-status-row">
          <div className="exam-status-left">
            <h1 className={styles.attemptTitle}>{attempt.title}</h1>
            <span>{answered}/{attempt.total} answered</span>
            <span className="meta-pill">{feedbackModeLabel(attempt.mode)}</span>
          </div>
          <div className="exam-status-right">
            {renderToolbarControls("status-bar", "citation-pill")}
          </div>
        </div>
        {renderProgressBar("progress-track exam-top-progress")}
      </section>
    ) : submitted ? (
      <div className="panel-split">
        <div>
          <a className="back-link" href={reviewReturn}><ArrowLeft size={14} aria-hidden="true" />{section === "history" ? "Back to history" : "Back to review"}</a>
          <h1 tabIndex={-1} ref={summaryHeading} className={styles.title}>Practice results</h1>
          <p>{attempt.title}</p>
        </div>
        <div className={styles.submittedHeaderActions}>
          {labValuesTrigger}
        </div>
      </div>
    ) : null}

    {gradingDeferred && (submitted ? (
      <Notice>
        <span className="notice-layout">
          <span>
            Showing your saved results while answer-key verification is unavailable.
          </span>
          <span className="notice-actions">
            <button
              className="inline-action"
              type="button"
              disabled={verifying}
              onClick={() => void retryVerification()}
            >
              {verifying ? "Retrying…" : "Retry"}
            </button>
          </span>
        </span>
      </Notice>
    ) : (
      <Notice error>
        {expired
          ? "Grading will resume when exam corrections are available."
          : "Keep working. Grading is paused while exam corrections are unavailable."}{" "}
        {guestTransport?.verify ? (
          <button className="inline-action" type="button" disabled={verifying || submitting} onClick={() => void retryVerification()}>
            {verifying ? "Retrying…" : "Retry"}
          </button>
        ) : (
          <button className="inline-action" type="button" disabled={submitting} onClick={() => void retryCorrections()}>
            Try again
          </button>
        )}
      </Notice>
    ))}
    {error && <Notice error>{error}{" "}
      {authExpired ? (
        <a className="inline-action" href={signInHref}>Sign in to continue</a>
      ) : canRetrySave ? (
        queueState.pauseReason === "conflict" ? (
          <>
            <button className="inline-action" type="button" disabled={retrySaveDisabled} onClick={() => void retryPendingSaves()}>Apply my changes</button>
            {" "}
            <button className="inline-action" type="button" disabled={queueState.saving || submitting} onClick={keepLatestSaved}>Keep latest</button>
          </>
        ) : (
          <button className="inline-action" type="button" disabled={retrySaveDisabled} onClick={() => void retryPendingSaves()}>Retry save</button>
        )
      ) : (
        <button className="inline-action" type="button" onClick={() => { setLoadError(""); queueRef.current?.clearError(); setReload((n) => n + 1); }}>Reload attempt</button>
      )}
    </Notice>}
    {retryError && <Notice error>{retryError}</Notice>}
    {flagError && <Notice error>{flagError}</Notice>}

    {submitted && <section className="panel score-panel" aria-label="Score summary">
      <div className="score">
        <strong>{scorePercent(attempt.score ?? 0, attempt.total)}%</strong>
        <div>
          <b>{(attempt.score ?? 0) * scoreMultiplier} of {attempt.total * scoreMultiplier} points</b>
          <p>{attempt.score ?? 0} correct · {groups!.incorrect.length} incorrect · {unanswered.length} unanswered</p>
        </div>
      </div>
      <div className="score-actions">
        {missed.length ? <>
          <button type="button" className="button primary" onClick={() => selectFilter("missed")}>Review {missed.length} missed</button>
          {(!guest || guestTransport?.retryMissed) && <button type="button" className="button secondary" disabled={retrying}
            onClick={() => void retryMisses()}>{retrying ? "Opening drill…" : "Retry missed"}</button>}
        </> : <a className="button primary" href={zeroMissedCta.href}>{zeroMissedCta.label}</a>}
        {attempt.version && (
          <button
            type="button"
            className="citation-pill"
            onClick={(event) =>
              openCitation(
                {
                  course,
                  documentId: examDocumentId(attempt.version!, true),
                  page: 1,
                  label: "Answer key PDF",
                },
                event.currentTarget,
              )
            }
          >
            <FileText size={13} aria-hidden="true" />
            <span>Answer key PDF</span>
          </button>
        )}
      </div>
    </section>}

    {submitted && <div className={styles.filters} role="group" aria-label="Filter reviewed questions">
      {resultFilters.map(filter => {
        const count = groups![filter].length;
        return <button type="button" key={filter} disabled={!count} aria-pressed={resultFilter === filter}
          onClick={() => selectFilter(filter)}>{filter[0].toUpperCase() + filter.slice(1)} <span>{count}</span></button>;
      })}
    </div>}
    <div className="exam-grid">
      <ExamNavigator
        navigatorRef={navigator}
        submitted={submitted}
        isExam={isExam}
        total={attempt.total}
        answered={answered}
        allCount={attempt.questions.length}
        unansweredCount={unanswered.length}
        partialCount={partiallyAnswered.length}
        flaggedCount={flagged.length}
        activeFilter={effectiveActiveFilter}
        activeFilterDrainNotice={activeFilterDrainNotice}
        navFilterStatus={navFilterStatus}
        shown={shown}
        questionIndexById={questionIndexById}
        feedback={attempt.feedback}
        committedAnswer={committedAnswer}
        draftQuestionId={draftQid}
        draftStatus={draftStatus}
        effectiveFlagged={effectiveFlagged}
        currentIndex={index}
        disabled={expired || submitting}
        submitDisabled={expired || gradingDeferred || submitting}
        onToggleOpen={setNavigatorOpen}
        onSelectFilter={handleSelectActiveFilter}
        onJump={handleNavigatorJump}
        onOpenSubmitDialog={openSubmitDialog}
      />
      <section className="panel question-panel" aria-labelledby="question-heading">
        <div className="question-meta-row">
          <h2 id="question-heading" tabIndex={-1} ref={heading}>Question {index + 1} <span>of {attempt.total}{formatQuestionSubsetSuffix({ submitted, resultFilter, activeFilter: effectiveActiveFilter, activeIndex, shownCount: shown.length })}</span></h2>
          <div className={styles.questionMetaActions}>
            {currentHighlightCount > 0 && (
              <button
                type="button"
                className="button secondary small"
                onClick={() => clearQuestionHighlights(current.id)}
              >
                <Eraser size={14} aria-hidden="true" />
                <span>Clear highlights</span>
              </button>
            )}
            {(!submitted || hasCurrentScratchpad) && (
              <button
                type="button"
                className={`button secondary small ${styles.scratchpadToggle} ${hasCurrentScratchpad ? styles.scratchpadHasContent : ""}`}
                aria-expanded={scratchpadOpen}
                aria-controls={scratchpadOpen ? scratchpadPanelId : undefined}
                disabled={!submitted && (expired || submitting)}
                onClick={() => setScratchpadOpen((open) => !open)}
              >
                <NotebookPen size={14} aria-hidden="true" />
                <span>Scratchpad</span>
                {hasCurrentScratchpad && <span className={styles.scratchpadDot} aria-hidden="true" />}
              </button>
            )}
            {!submitted ? (
              <button className="button secondary small" aria-pressed={isFlagged} type="button" disabled={expired || submitting}
                onClick={toggleFlagCurrent}>
                <Bookmark size={14} aria-hidden="true" fill={isFlagged ? "currentColor" : "none"} />
                <span>{isFlagged ? "Flagged" : "Flag"}</span>
                {shortcutsEnabled && <kbd className={styles.keycap} aria-hidden="true">F</kbd>}
              </button>
            ) : (
              <button className="button secondary small" aria-pressed={isFlagged} type="button" disabled={flagBusy}
                onClick={() => void updateReviewFlag(current.id, !isFlagged)}>
                <Bookmark size={14} aria-hidden="true" fill={isFlagged ? "currentColor" : "none"} />
                <span>{isFlagged ? "Flagged" : "Flag"}</span>
                {shortcutsEnabled && <kbd className={styles.keycap} aria-hidden="true">F</kbd>}
              </button>
            )}
          </div>
        </div>

        {scratchpadOpen && (!submitted || hasCurrentScratchpad) && (
          <ScratchpadPanel
            attemptId={id}
            storageScope={storageScope}
            questionId={current.id}
            questionNumber={index + 1}
            panelId={scratchpadPanelId}
            inputId={scratchpadInputId}
            initialValue={currentScratchpad}
            getAllNotes={getScratchpadNotes}
            submitted={submitted}
            disabled={expired || submitting}
            onCommit={commitScratchpadNote}
          />
        )}

        {current.provenance === "general-knowledge" && <p className="notice" style={{ marginBottom: ".9rem" }}>General subject knowledge · Not verified against course slides.</p>}
        <QuestionStem
          key={current.id}
          questionId={current.id}
          text={current.stem}
          highlights={currentHighlights}
          onAddHighlights={addStemHighlights}
          onRemoveHighlights={removeStemHighlights}
        />
        {current.figures?.map(({ id: figureId, alt, documentId }) => <figure className="exam-figure" key={figureId}>
          {/* eslint-disable-next-line @next/next/no-img-element -- Figures are served from authenticated course assets. */}
          <img src={sourceLink(course, { documentId, page: null, label: "" }) + "?figure=" + encodeURIComponent(figureId)} alt={alt} />
        </figure>)}

        {current.fields?.length ? <fieldset className="form-stack written-answers">
          <legend className="sr-only">Enter your answers</legend>
          <div className={styles.writtenHeader}>
            <span className={styles.writtenTitle} aria-hidden="true">Enter your answers</span>
            {!submitted && (
              <button
                type="button"
                className={styles.calcInlineBtn}
                aria-pressed={calculatorOpen}
                data-exam-calculator-trigger="written"
                onClick={(event) => toggleCalculator(event.currentTarget)}
              >
                <Calculator size={14} aria-hidden="true" />
                <span>Calculator</span>
              </button>
            )}
          </div>
          {current.fields.map((field) => <label className="field" key={field.id}>
            <span>{field.label}{field.unit ? " · " + field.unit : ""}{field.decimals !== undefined ? " · " + field.decimals + (field.decimals === 1 ? " decimal place" : " decimal places") : ""}</span>
            <input type="text" inputMode={field.decimals === undefined ? "text" : "decimal"} autoComplete="off" maxLength={140}
              disabled={submitted || expired || submitting || Boolean(review)} value={written[field.id] ?? ""}
              onChange={(event) => setDraft({ qid: current.id, values: { ...written, [field.id]: event.target.value } })} />
          </label>)}
        </fieldset> : <fieldset className="answers"><legend className="sr-only">Choose one answer</legend>
          {current.options.map((option, i) => {
            const letter = choices[i];
            const selected = currentAnswer === letter;
            const isCorrectChoice = review?.answer === letter;
            const isWrongSelected = Boolean(review && selected && review.answer !== letter);
            const canStrike = !submitted && !review && !expired;
            const isStruck = canStrike && currentStruck.includes(letter);
            const stateClass = isCorrectChoice ? " correct" : isWrongSelected ? " wrong" : selected && !review ? " selected" : "";
            return (
              <div
                key={letter}
                className={"answer answer-tile" + stateClass + (isStruck ? " struck" : "")}
                data-struck={isStruck ? "true" : undefined}
                onContextMenu={canStrike ? (event) => {
                  event.preventDefault();
                  toggleStrike(current.id, letter);
                } : undefined}
              >
                <label className="answer-select">
                  <input type="radio" name={"answer-" + current.id} value={letter} checked={selected}
                    disabled={submitted || expired || submitting || Boolean(review)}
                    onChange={() => selectChoice(current.id, letter)} />
                  <span className="answer-badge" aria-hidden="true">
                    {letter}
                  </span>
                  <span className="answer-body">
                    <span className={"answer-text" + (isStruck ? " is-struck" : "")}>{option}</span>
                    {isCorrectChoice && (
                      <span className="answer-note" style={{ marginTop: 0, flex: "none" }}>
                        <CircleCheck size={14} aria-hidden="true" />
                        {selected ? "Your answer · Correct" : "Correct answer"}
                      </span>
                    )}
                    {isWrongSelected && (
                      <span className="answer-note" style={{ marginTop: 0, flex: "none" }}>
                        <CircleX size={14} aria-hidden="true" />
                        Your answer
                      </span>
                    )}
                  </span>
                </label>
                {canStrike && (
                  <button
                    type="button"
                    className="answer-strike-btn"
                    aria-pressed={isStruck}
                    aria-label={isStruck ? `Restore option ${letter}` : `Strike through option ${letter}`}
                    title={isStruck ? `Restore option ${letter}` : `Strike through option ${letter} (or right-click)`}
                    onClick={() => toggleStrike(current.id, letter)}
                  >
                    <EyeOff size={16} aria-hidden="true" />
                  </button>
                )}
              </div>
            );
          })}
        </fieldset>}

        {attempt.mode === "study" && !review && !submitted && (
          <button className="button secondary check-button" type="button"
            disabled={!answerComplete(current, currentAnswer) || queueState.checkingQid === current.id || expired || gradingDeferred || submitting}
            onClick={checkCurrentAnswer}>
            <span>{queueState.checkingQid === current.id ? "Checking…" : "Check answer"}</span>
            {shortcutsEnabled && <kbd className={styles.keycap} aria-hidden="true">Enter</kbd>}
          </button>
        )}
        <div className="sr-only" role="status">{review ? (review.correct ? "Correct answer." : "Incorrect answer.") : ""}</div>
        {review && <Feedback key={current.id} guest={guest} course={course} review={review} question={current.id} stem={current.stem}
          attempt={attempt.id} tutor={tutor + "&question=" + encodeURIComponent(current.id)}
          study={study} guestReport={guestTransport?.reportQuestion} scratchpadText={currentScratchpad} />}

        <div className="question-controls" ref={questionControls}>
          <button className="button secondary" type="button" disabled={!canGoPrev || expired || submitting} onClick={() => jumpTo(-1)}>
            <ArrowLeft size={15} aria-hidden="true" />
            Previous
          </button>
          <div className={styles.shortcutControls}>
            <span className={styles.shortcutHint} aria-hidden="true">
              {formatExamShortcutHint({
                shortcutsEnabled,
                submitted,
                mode: attempt.mode === "study" ? "study" : "exam",
                hasReview: Boolean(review),
                hasFields: Boolean(current.fields?.length),
              })}
            </span>
            <button
              type="button"
              className={styles.shortcutToggle}
              aria-pressed={shortcutsEnabled}
              title={shortcutsEnabled ? "Turn off single-key shortcuts" : "Turn on single-key shortcuts"}
              onClick={toggleShortcuts}
            >
              <span>Shortcuts</span>
            </button>
          </div>
          <div className="question-controls-right">
            {footerCta === "next" && (
              <button className="button primary" type="button" disabled={expired || submitting} onClick={() => jumpTo(1)}>
                Next question
                <ArrowRight size={15} aria-hidden="true" />
              </button>
            )}
            {footerCta === "show-all" && (
              <button
                className="button secondary"
                type="button"
                disabled={expired || submitting}
                onClick={() => selectActiveFilter("all")}
              >
                Show all questions
              </button>
            )}
            {footerCta === "finish-review" && (
              <a className="button primary" href={reviewReturn}>{section === "history" ? "Back to history" : "Finish review"}</a>
            )}
            {footerCta === "submit" && (
              <button className="button primary" type="button" disabled={expired || gradingDeferred || submitting} onClick={() => setSubmitDialogOpen(true)}>
                Submit {isExam ? "exam" : "drill"}
              </button>
            )}
          </div>
        </div>
      </section>
    </div>

    {objectiveSummary && (
      <details
        key={attempt.id}
        className={"panel " + styles.performance}
        open={performanceOpen}
        onToggle={(event) => {
          setPerformanceToggle({ attemptId: attempt.id, open: event.currentTarget.open });
        }}
      >
        <summary className={styles.performanceSummary}>
          <span className={styles.performanceSummaryMain}>
            <span>Performance by objective</span>
            <span className={`status-tag ${objectiveSummary.hasWeakObjectives ? "missed" : "correct"} ${styles.performanceSummaryBadge}`}>
              {objectiveSummary.summaryLabel}
            </span>
          </span>
          <ChevronDown size={16} className={`accordion-chevron ${styles.performanceChevron}`} aria-hidden="true" />
        </summary>
        <div className={styles.performanceHeader}>
          <a className={`text-link ${styles.performanceSecondaryLink}`} href={coursePath + "?view=review&section=objectives"}>
            Practice by objective
          </a>
          <a className={`text-link ${styles.performanceSecondaryLink}`} href={tutor + "&focus=plan"} rel="noreferrer">Ask Tutor for study plan</a>
        </div>
        {objectiveDrillError && <Notice error>{objectiveDrillError}</Notice>}
        <div className="topic-group-list">
          {objectiveSummary.groups.map((topicGroup) => {
            const topicStatusClass = topicGroup.tone === "good" ? "correct" : topicGroup.tone === "caution" ? "missed" : "danger";
            return <div className={`topic-group ${styles.performanceTopicGroup}`} key={topicGroup.topic}>
              <div className="topic-group-head">
                <strong>{topicGroup.topic}</strong>
                <span className={`status-tag ${topicStatusClass} ${styles.scoreBadge}`}>
                  {topicGroup.correct}/{topicGroup.total} · {topicGroup.pct}%
                </span>
              </div>
              <ul className={styles.objectiveList}>
                {topicGroup.objectives.map((objective) => {
                  const objPct = objective.pct;
                  const objTone = accuracyTone(objPct);
                  const objStatusClass = objTone === "good" ? "correct" : objTone === "caution" ? "missed" : "danger";
                  const encodedId = encodeURIComponent(objective.id);
                  const drillHref = `${coursePath}?tool=drills&objective=${encodedId}`;
                  const aiHref = `${coursePath}?tool=ai&objective=${encodedId}`;
                  const tutorHref = `${tutor}&objective=${encodedId}`;
                  const isStartingThis = practicingObjectiveId === objective.id;
                  return <li className={styles.objectiveRow} key={objective.id}>
                    <div className={styles.objectiveMain}>
                      <p className={styles.objectiveTitle}>{objective.title}</p>
                      <div className={styles.objectiveProgressRow}>
                        <div className={`progress-track ${styles.objectiveProgressTrack}`} aria-hidden="true">
                          <div className={`progress-fill ${objTone}`} style={{ width: `${objPct}%` }} />
                        </div>
                        <span className={`status-tag ${objStatusClass} ${styles.scoreBadge}`}>
                          {objective.correct}/{objective.total} · {objPct}%
                        </span>
                      </div>
                    </div>
                    <div className={styles.objectiveActions}>
                      {hasCatalogDrills && drillableObjectiveIdSet.has(objective.id) && (guest ? (
                        <a className={styles.practiceAction} href={drillHref}>
                          Practice
                        </a>
                      ) : (
                        <button
                          type="button"
                          className={styles.practiceAction}
                          disabled={Boolean(practicingObjectiveId)}
                          onClick={() => void startObjectiveDrill(objective.id)}
                        >
                          {isStartingThis ? "Opening drill…" : "Practice"}
                        </button>
                      ))}
                      <a className={styles.secondaryAction} href={aiHref}>
                        Build AI exam
                      </a>
                      <a className={styles.secondaryAction} href={tutorHref}>
                        Ask Tutor
                      </a>
                    </div>
                  </li>;
                })}
              </ul>
            </div>;
          })}
        </div>
      </details>
    )}

    <ModalDialog
      open={submitDialogOpen}
      title={`Submit ${isExam ? "this exam" : "this drill"}?`}
      locked={submitting}
      onClose={() => { if (!submitting) setSubmitDialogOpen(false); }}
    >
      <p className="app-dialog-copy">
        <strong>{answered} of {attempt.total} answered.</strong>{" "}
        {unanswered.length || partiallyAnswered.length ? "Check unfinished answers before grading." : "Submit to grade your answers."}
      </p>
      <div className={styles.checklist}>
        {unanswered.length > 0 && <button type="button" disabled={expired || submitting} onClick={() => checkBeforeSubmit(unanswered, "unanswered")}>
          {unanswered.length} unanswered <span>Go to question {nextIndex(unanswered) + 1}</span>
        </button>}
        {partiallyAnswered.length > 0 && <button type="button" disabled={expired || submitting} onClick={() => checkBeforeSubmit(partiallyAnswered, "partial")}>
          {partiallyAnswered.length} partially answered <span>Check answers</span>
        </button>}
        {flagged.length > 0 && <button type="button" disabled={expired || submitting} onClick={() => checkBeforeSubmit(flagged, "flagged")}>
          {flagged.length} flagged <span>Review flags</span>
        </button>}
      </div>
      <div className="app-dialog-actions">
        <button
          type="button"
          className="button secondary"
          autoFocus
          data-autofocus=""
          disabled={submitting}
          onClick={() => setSubmitDialogOpen(false)}
        >
          Keep working
        </button>
        <button className="button primary" type="button" disabled={expired || gradingDeferred || submitting} onClick={() => void submit()}>
          {submitting ? "Submitting…" : `Submit ${isExam ? "exam" : "drill"}`}
        </button>
      </div>
    </ModalDialog>

    <ConfirmDialog
      open={Boolean(timedExitDestination)}
      title="Leave timed exam?"
      message={
        hasUnsavedWork
          ? "Your server timer keeps running while you are away. Pending answers will be saved before leaving."
          : "Your server timer keeps running while you are away. You can resume this attempt before time ends."
      }
      confirmLabel="Leave exam"
      cancelLabel="Stay in exam"
      tone="danger"
      onClose={() => setTimedExitDestination(null)}
      onConfirm={confirmTimedExit}
    />
    {calculatorMounted && (
      <Suspense fallback={null}>
        <LazyExamCalculator
          open={calculatorOpen && !submitted}
          onClose={closeCalculator}
          dockRightOffset={
            labDrawerOpen && activeCitation
              ? "max(calc(min(26rem, 38vw) + 0.75rem + 12px), calc(var(--citation-drawer-width, 48%) + var(--target-wcag, 1.5rem) + 12px))"
              : activeCitation
                ? "calc(var(--citation-drawer-width, 48%) + var(--target-wcag, 1.5rem) + 12px)"
                : labDrawerOpen
                  ? "calc(min(26rem, 38vw) + 0.75rem + 12px)"
                  : undefined
          }
        />
      </Suspense>
    )}
    <LabValuesDrawer
      open={labDrawerOpen}
      drawerId={labDrawerId}
      onClose={closeLabDrawer}
      triggerRef={labTriggerRef}
    />
  </div>;
}

export type ScratchpadPanelProps = {
  attemptId: string;
  storageScope?: string;
  questionId: string;
  questionNumber: number;
  panelId: string;
  inputId: string;
  initialValue: string;
  getAllNotes?: () => Record<string, string>;
  submitted: boolean;
  disabled: boolean;
  onCommit: (questionId: string, value: string) => void;
};

export const ScratchpadPanel = memo(function ScratchpadPanel({
  attemptId,
  storageScope,
  questionId,
  questionNumber,
  panelId,
  inputId,
  initialValue,
  getAllNotes,
  submitted,
  disabled,
  onCommit,
}: ScratchpadPanelProps) {
  const [localState, setLocalState] = useState<{
    attemptId: string;
    scope: string | undefined;
    qid: string;
    text: string;
  }>(() => ({
    attemptId,
    scope: storageScope,
    qid: questionId,
    text: initialValue,
  }));

  const localValue =
    localState.attemptId === attemptId &&
    localState.scope === storageScope &&
    localState.qid === questionId
      ? localState.text
      : initialValue;

  const fallbackNotesRef = useRef<Record<string, string>>({});
  const getAllNotesRef = useRef(getAllNotes);
  const pendingRef = useRef<{
    attemptId: string;
    scope: string | undefined;
    qid: string;
    value: string;
  } | null>(null);
  const timerRef = useRef<number | null>(null);
  const onCommitRef = useRef(onCommit);

  useEffect(() => {
    onCommitRef.current = onCommit;
  }, [onCommit]);

  useEffect(() => {
    getAllNotesRef.current = getAllNotes;
  }, [getAllNotes]);

  const persistNote = useCallback(
    (targetAttemptId: string, targetQid: string, value: string, targetScope?: string) => {
      const baseNotes = getAllNotesRef.current
        ? getAllNotesRef.current()
        : fallbackNotesRef.current;
      const nextNotes = { ...baseNotes };
      if (value.trim().length > 0) {
        nextNotes[targetQid] = value;
      } else {
        delete nextNotes[targetQid];
      }
      fallbackNotesRef.current = nextNotes;
      writeScratchpadStorage(targetAttemptId, nextNotes, targetScope);
      onCommitRef.current(targetQid, value);
    },
    [],
  );

  const flushPending = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const pending = pendingRef.current;
    if (!pending) return;
    pendingRef.current = null;
    persistNote(pending.attemptId, pending.qid, pending.value, pending.scope);
  }, [persistNote]);

  useEffect(() => {
    const handlePageHide = () => flushPending();
    window.addEventListener("pagehide", handlePageHide);
    return () => {
      window.removeEventListener("pagehide", handlePageHide);
    };
  }, [flushPending]);

  useEffect(() => {
    return () => {
      flushPending();
    };
  }, [attemptId, storageScope, questionId, flushPending]);

  const handleChange = useCallback(
    (event: React.ChangeEvent<HTMLTextAreaElement>) => {
      const nextValue = event.target.value;
      setLocalState({ attemptId, scope: storageScope, qid: questionId, text: nextValue });
      pendingRef.current = { attemptId, scope: storageScope, qid: questionId, value: nextValue };
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        flushPending();
      }, SCRATCHPAD_DEBOUNCE_MS);
    },
    [attemptId, storageScope, questionId, flushPending],
  );

  const handleBlur = useCallback(() => {
    flushPending();
  }, [flushPending]);

  const handleClear = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    pendingRef.current = null;
    setLocalState({ attemptId, scope: storageScope, qid: questionId, text: "" });
    persistNote(attemptId, questionId, "", storageScope);
  }, [attemptId, storageScope, questionId, persistNote]);

  const hasCurrentScratchpad = localValue.trim().length > 0;

  return (
    <div id={panelId} className={styles.scratchpadPanel}>
      <div className={styles.scratchpadHeader}>
        {submitted ? (
          <span className={styles.scratchpadLabel}>
            Scratchpad · Question {questionNumber}
          </span>
        ) : (
          <label htmlFor={inputId} className={styles.scratchpadLabel}>
            Scratchpad · Question {questionNumber}
          </label>
        )}
        <div className={styles.scratchpadMeta}>
          <span className={styles.scratchpadHint}>
            {submitted ? "Read-only · Saved for this session" : "Saved for this session"}
          </span>
          {!submitted && hasCurrentScratchpad && (
            <button
              type="button"
              className={styles.scratchpadClear}
              disabled={disabled}
              onClick={handleClear}
            >
              Clear
            </button>
          )}
        </div>
      </div>
      {submitted ? (
        <div className={styles.scratchpadReadOnly}>
          {localValue.trim()}
        </div>
      ) : (
        <textarea
          id={inputId}
          className={styles.scratchpadTextarea}
          rows={3}
          value={localValue}
          disabled={disabled}
          placeholder="Jot down formulas, lab values, or elimination notes…"
          onChange={handleChange}
          onBlur={handleBlur}
        />
      )}
    </div>
  );
});

export type ExamNavigatorProps = {
  navigatorRef?: RefObject<HTMLDetailsElement | null>;
  submitted: boolean;
  isExam: boolean;
  total: number;
  answered: number;
  allCount: number;
  unansweredCount: number;
  partialCount: number;
  flaggedCount: number;
  activeFilter: ActiveFilter;
  activeFilterDrainNotice?: string;
  navFilterStatus: string;
  shown: Attempt["questions"];
  questionIndexById: ReadonlyMap<string, number>;
  feedback: Attempt["feedback"];
  committedAnswer: (qid: string) => Answer | undefined;
  draftQuestionId: string | undefined;
  draftStatus: QuestionCompletionStatus | undefined;
  effectiveFlagged: (qid: string) => boolean;
  currentIndex: number;
  disabled: boolean;
  submitDisabled: boolean;
  onToggleOpen: (open: boolean) => void;
  onSelectFilter: (filter: ActiveFilter) => void;
  onJump: (at: number) => void;
  onOpenSubmitDialog: () => void;
};

export const ExamNavigator = memo(function ExamNavigator({
  navigatorRef,
  submitted,
  isExam,
  total,
  answered,
  allCount,
  unansweredCount,
  partialCount,
  flaggedCount,
  activeFilter,
  activeFilterDrainNotice,
  navFilterStatus,
  shown,
  questionIndexById,
  feedback,
  committedAnswer,
  draftQuestionId,
  draftStatus,
  effectiveFlagged,
  currentIndex,
  disabled,
  submitDisabled,
  onToggleOpen,
  onSelectFilter,
  onJump,
  onOpenSubmitDialog,
}: ExamNavigatorProps) {
  const effectiveActiveFilter = activeFilter;
  const selectActiveFilter = onSelectFilter;
  const activeFilterOptions: { key: ActiveFilter; label: string; count: number }[] = [
    { key: "all", label: "All", count: allCount },
    { key: "unanswered", label: "Unanswered", count: unansweredCount },
    { key: "partial", label: "Partial", count: partialCount },
    { key: "flagged", label: "Flagged", count: flaggedCount },
  ];

  return (
    <details
      className="panel navigator"
      ref={navigatorRef}
      onToggle={(event) => onToggleOpen(event.currentTarget.open)}
    >
      <summary>
        <span>{submitted ? `Questions · ${shown.length} shown` : "Questions"}</span>
        <span className={styles.navSummaryRight}>
          {!submitted && <span className={styles.navCounter}>{answered} / {total}</span>}
          <ChevronDown size={16} className="accordion-chevron" aria-hidden="true" />
        </span>
      </summary>
      {!submitted && (
        <>
          <div className={styles.navFilters} role="group" aria-label="Filter questions">
            {activeFilterOptions.map(({ key, label, count }) => (
              <button
                key={key}
                type="button"
                disabled={key !== "all" && count === 0 && effectiveActiveFilter !== key}
                aria-pressed={effectiveActiveFilter === key}
                onClick={() => selectActiveFilter(key)}
              >
                <span>{label}</span>
                <span className={styles.navFilterCount}>{count}</span>
              </button>
            ))}
          </div>
          <FilterStatusRegion message={activeFilterDrainNotice || navFilterStatus} />
        </>
      )}
      <div className="question-numbers-scroll">
        {shown.length > 0 ? (
          <div className="question-numbers">{shown.map((question) => {
            const at = questionIndexById.get(question.id) ?? -1;
            const result = feedback[question.id];
            const state = submitted
              ? result?.correct
                ? "correct"
                : hasResponse(committedAnswer(question.id))
                  ? "missed"
                  : "unanswered"
              : question.id === draftQuestionId && draftStatus !== undefined
                ? draftStatus === "answered"
                  ? "answered"
                  : draftStatus === "partial"
                    ? "partly answered"
                    : "unanswered"
                : (() => {
                    const answer = committedAnswer(question.id);
                    return answerComplete(question, answer)
                      ? "answered"
                      : hasResponse(answer)
                        ? "partly answered"
                        : "unanswered";
                  })();
            const isQuestionFlagged = effectiveFlagged(question.id);
            return <button key={question.id} type="button" data-state={state} data-flagged={isQuestionFlagged} aria-current={at === currentIndex ? "step" : undefined}
              aria-label={"Question " + (at + 1) + ", " + state + (isQuestionFlagged ? ", flagged" : "")} disabled={disabled} onClick={() => onJump(at)}>
              {isQuestionFlagged && <Bookmark size={11} className="question-flag-icon" aria-hidden="true" />}
              {at + 1}
              {state === "correct" || state === "answered" ? <Check size={11} className="question-state-icon" aria-hidden="true" /> :
                state === "missed" ? <X size={11} className="question-state-icon" aria-hidden="true" /> : state === "partly answered" ? <Minus size={11} className="question-state-icon" aria-hidden="true" /> : null}
            </button>;
          })}</div>
        ) : (
          <div className={styles.navEmpty}>
            <p>No {effectiveActiveFilter} questions.</p>
            <button type="button" className="inline-action" onClick={() => selectActiveFilter("all")}>Show all</button>
          </div>
        )}
      </div>
      <div className={styles.legend} aria-hidden="true">
        {submitted ? (
          <>
            <span className={styles.legendItem}><Check size={11} className={styles.legendGood} /> Correct</span>
            <span className={styles.legendItem}><X size={11} className={styles.legendDanger} /> Missed</span>
            <span className={styles.legendItem}><Bookmark size={11} className={styles.legendFlag} /> Flagged</span>
          </>
        ) : (
          <>
            <span className={styles.legendItem}><Check size={11} /> Answered</span>
            <span className={styles.legendItem}><Minus size={11} /> Partial</span>
            <span className={styles.legendItem}><Bookmark size={11} className={styles.legendFlag} /> Flagged</span>
          </>
        )}
      </div>
      {!submitted && <button className="button secondary full" type="button" disabled={submitDisabled} onClick={onOpenSubmitDialog}>Submit {isExam ? "exam" : "drill"}</button>}
    </details>
  );
});

const EMPTY_STEM_HIGHLIGHTS: StemHighlightMap = {};

type StemSelectionSegment = {
  segmentKey: string;
  range: HighlightRange;
  maxLength: number;
};

type StemSelectionPopover = {
  questionId: string;
  left: number;
  top: number;
  placement: "above" | "below";
  segments: StemSelectionSegment[];
  hasOverlap: boolean;
  openedByKeyboard?: boolean;
};

function computeSegmentSelectionRange(
  segmentEl: HTMLElement,
  selectionRange: Range,
): HighlightRange | null {
  if (!selectionRange.intersectsNode(segmentEl)) return null;
  const fullLength = segmentEl.textContent?.length ?? 0;
  if (fullLength === 0) return null;

  const segmentRange = document.createRange();
  segmentRange.selectNodeContents(segmentEl);

  const clamped = selectionRange.cloneRange();
  if (clamped.compareBoundaryPoints(Range.START_TO_START, segmentRange) < 0) {
    clamped.setStart(segmentRange.startContainer, segmentRange.startOffset);
  }
  if (clamped.compareBoundaryPoints(Range.END_TO_END, segmentRange) > 0) {
    clamped.setEnd(segmentRange.endContainer, segmentRange.endOffset);
  }

  const beforeStart = document.createRange();
  beforeStart.selectNodeContents(segmentEl);
  beforeStart.setEnd(clamped.startContainer, clamped.startOffset);
  const start = beforeStart.toString().length;
  const selectedLength = clamped.toString().length;
  const end = Math.min(fullLength, start + selectedLength);

  if (end <= start) return null;
  return { start, end };
}

export const QuestionStem = memo(function QuestionStem({
  questionId,
  text,
  highlights = EMPTY_STEM_HIGHLIGHTS,
  onAddHighlights,
  onRemoveHighlights,
}: {
  questionId: string;
  text: string;
  highlights?: StemHighlightMap;
  onAddHighlights: (qid: string, updates: StemSelectionSegment[]) => void;
  onRemoveHighlights: (qid: string, updates: { segmentKey: string; range: HighlightRange }[]) => void;
}) {
  const stemRef = useRef<HTMLDivElement | null>(null);
  const highlightPopoverRef = useRef<HTMLDivElement | null>(null);
  const highlightTriggerRef = useRef<HTMLElement | null>(null);
  const highlightActionBtnRef = useRef<HTMLButtonElement | null>(null);
  const highlightRemoveBtnRef = useRef<HTMLButtonElement | null>(null);
  const [popover, setPopover] = useState<StemSelectionPopover | null>(null);
  const activePopover = popover?.questionId === questionId ? popover : null;

  useEffect(() => {
    if (!activePopover?.openedByKeyboard) return;
    const targetBtn = activePopover.hasOverlap
      ? (highlightRemoveBtnRef.current ?? highlightActionBtnRef.current)
      : highlightActionBtnRef.current;
    targetBtn?.focus();
  }, [activePopover]);

  useEffect(() => {
    if (!activePopover) return;
    const panel = highlightPopoverRef.current;
    const trigger = highlightTriggerRef.current;
    let deferredFocusCheckFrame: number | null = null;
    const cancelDeferredFocusCheck = () => {
      if (deferredFocusCheckFrame !== null) {
        cancelAnimationFrame(deferredFocusCheckFrame);
        deferredFocusCheckFrame = null;
      }
    };
    const dismissWithoutFocusReturn = () => {
      highlightTriggerRef.current = null;
      setPopover(null);
    };
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (target && stemRef.current?.contains(target)) return;
      cancelDeferredFocusCheck();
      dismissWithoutFocusReturn();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        cancelDeferredFocusCheck();
        const returnTarget = highlightTriggerRef.current;
        highlightTriggerRef.current = null;
        setPopover(null);
        if (returnTarget?.isConnected) {
          returnTarget.focus();
        }
      }
    };
    const handleFocusOut = (event: FocusEvent) => {
      const nextTarget = event.relatedTarget instanceof Node ? event.relatedTarget : null;
      const decision = resolvePopoverFocusExit(nextTarget, panel, trigger);
      if (decision === "dismiss") {
        cancelDeferredFocusCheck();
        dismissWithoutFocusReturn();
        return;
      }
      if (decision === "keep") {
        cancelDeferredFocusCheck();
        return;
      }
      cancelDeferredFocusCheck();
      deferredFocusCheckFrame = requestAnimationFrame(() => {
        deferredFocusCheckFrame = null;
        if (
          shouldDismissDeferredFocusExit(
            document.activeElement,
            panel,
            trigger,
            document.body,
            document.documentElement,
          )
        ) {
          dismissWithoutFocusReturn();
        }
      });
    };
    document.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    panel?.addEventListener("focusout", handleFocusOut);
    trigger?.addEventListener("focusout", handleFocusOut);
    return () => {
      cancelDeferredFocusCheck();
      document.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
      panel?.removeEventListener("focusout", handleFocusOut);
      trigger?.removeEventListener("focusout", handleFocusOut);
    };
  }, [activePopover]);

  const updateSelectionPopover = useCallback((event?: { target: EventTarget | null }) => {
    if (event?.target instanceof Element && event.target.closest("[data-highlight-popover]")) return;
    const container = stemRef.current;
    if (!container || typeof window === "undefined") return;
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      highlightTriggerRef.current = null;
      setPopover(null);
      return;
    }
    const selectionRange = selection.getRangeAt(0);
    if (!selectionRange.toString().trim()) {
      highlightTriggerRef.current = null;
      setPopover(null);
      return;
    }

    const segmentNodes = container.querySelectorAll<HTMLElement>("[data-stem-segment]");
    const segments: StemSelectionSegment[] = [];
    for (const segmentEl of segmentNodes) {
      const segmentKey = segmentEl.dataset.stemSegment;
      if (!segmentKey) continue;
      const range = computeSegmentSelectionRange(segmentEl, selectionRange);
      if (range) {
        segments.push({
          segmentKey,
          range,
          maxLength: segmentEl.textContent?.length ?? range.end,
        });
      }
    }

    if (segments.length === 0) {
      highlightTriggerRef.current = null;
      setPopover(null);
      return;
    }

    const rect = selectionRange.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      highlightTriggerRef.current = null;
      setPopover(null);
      return;
    }

    const rawLeft = rect.left + rect.width / 2 - containerRect.left;
    const left = Math.max(88, Math.min(containerRect.width - 88, rawLeft));
    const offsetTop = rect.top - containerRect.top;
    const placement: "above" | "below" = offsetTop < 44 ? "below" : "above";
    const top = placement === "below" ? rect.bottom - containerRect.top : offsetTop;
    const hasOverlap = segments.some((segment) =>
      hasOverlappingHighlight(highlights[segment.segmentKey] ?? [], segment.range),
    );

    highlightTriggerRef.current = null;
    setPopover({
      questionId,
      left,
      top,
      placement,
      segments,
      hasOverlap,
      openedByKeyboard: false,
    });
  }, [highlights, questionId]);

  const openMarkPopover = useCallback(
    (
      target: HTMLElement,
      segmentKey: string,
      range: HighlightRange,
      maxLength: number,
      openedByKeyboard: boolean,
    ) => {
      if (!openedByKeyboard) {
        const selection = typeof window !== "undefined" ? window.getSelection() : null;
        if (selection && !selection.isCollapsed) return;
      }
      const container = stemRef.current;
      if (!container) return;
      const rect = target.getBoundingClientRect();
      const containerRect = container.getBoundingClientRect();
      const rawLeft = rect.left + rect.width / 2 - containerRect.left;
      const left = Math.max(88, Math.min(containerRect.width - 88, rawLeft));
      const offsetTop = rect.top - containerRect.top;
      const placement: "above" | "below" = offsetTop < 44 ? "below" : "above";
      const top = placement === "below" ? rect.bottom - containerRect.top : offsetTop;
      highlightTriggerRef.current = target;
      setPopover({
        questionId,
        left,
        top,
        placement,
        segments: [{ segmentKey, range, maxLength }],
        hasOverlap: true,
        openedByKeyboard,
      });
    },
    [questionId],
  );

  const handleMarkClick = useCallback(
    (
      event: React.MouseEvent<HTMLElement>,
      segmentKey: string,
      range: HighlightRange,
      maxLength: number,
    ) => {
      openMarkPopover(event.currentTarget, segmentKey, range, maxLength, false);
    },
    [openMarkPopover],
  );

  const handleMarkKeyDown = useCallback(
    (
      event: React.KeyboardEvent<HTMLElement>,
      segmentKey: string,
      range: HighlightRange,
      maxLength: number,
    ) => {
      if (event.key !== "Enter" && event.key !== " " && event.key !== "Spacebar") return;
      event.preventDefault();
      openMarkPopover(event.currentTarget, segmentKey, range, maxLength, true);
    },
    [openMarkPopover],
  );

  const renderHighlighted = (segmentKey: string, segmentText: string) => {
    const parts = splitTextByHighlights(segmentText, highlights[segmentKey]);
    return parts.map((part, idx) =>
      part.highlighted ? (
        <mark
          key={`${segmentKey}-${idx}`}
          className={styles.stemHighlight}
          tabIndex={0}
          role="button"
          aria-label={`Highlighted text: ${part.text}`}
          onClick={(event) =>
            handleMarkClick(
              event,
              segmentKey,
              { start: part.start, end: part.end },
              segmentText.length,
            )
          }
          onKeyDown={(event) =>
            handleMarkKeyDown(
              event,
              segmentKey,
              { start: part.start, end: part.end },
              segmentText.length,
            )
          }
          onKeyUp={(event) => {
            if (event.key === "Enter" || event.key === " " || event.key === "Spacebar") {
              event.stopPropagation();
            }
          }}
        >
          {part.text}
        </mark>
      ) : (
        <span key={`${segmentKey}-${idx}`}>{part.text}</span>
      ),
    );
  };

  const blocks = useMemo(() => {
    const parsed: { rows: string[]; table: boolean }[] = [];
    for (const line of text.split("\n")) {
      const table = / {2,}\| {2,}/.test(line);
      const previous = parsed.at(-1);
      if (previous?.table === table) previous.rows.push(line);
      else parsed.push({ rows: [line], table });
    }
    return parsed;
  }, [text]);

  return (
    <div
      ref={stemRef}
      tabIndex={-1}
      className={`question-stem ${styles.stemRoot}`}
      onMouseUp={updateSelectionPopover}
      onTouchEnd={updateSelectionPopover}
      onKeyUp={updateSelectionPopover}
    >
      {activePopover && (
        <div
          ref={highlightPopoverRef}
          className={styles.highlightPopover}
          role="group"
          aria-label="Text highlight actions"
          data-highlight-popover="true"
          data-placement={activePopover.placement}
          style={{ left: `${activePopover.left}px`, top: `${activePopover.top}px` }}
          onMouseDown={(event) => event.preventDefault()}
          onTouchStart={(event) => event.stopPropagation()}
          onTouchEnd={(event) => event.stopPropagation()}
        >
          <button
            ref={highlightActionBtnRef}
            type="button"
            className={styles.highlightAction}
            onClick={() => {
              const shouldRestoreFocus = Boolean(
                activePopover.openedByKeyboard ||
                highlightPopoverRef.current?.contains(document.activeElement),
              );
              const returnTarget = highlightTriggerRef.current;
              onAddHighlights(questionId, activePopover.segments);
              window.getSelection()?.removeAllRanges();
              highlightTriggerRef.current = null;
              setPopover(null);
              if (shouldRestoreFocus) {
                if (returnTarget?.isConnected) {
                  returnTarget.focus();
                } else {
                  stemRef.current?.focus();
                }
              }
            }}
          >
            <Highlighter size={14} aria-hidden="true" />
            <span>Highlight</span>
          </button>
          <span className={styles.highlightDivider} aria-hidden="true" />
          <button
            ref={highlightRemoveBtnRef}
            type="button"
            className={styles.highlightRemove}
            disabled={!activePopover.hasOverlap}
            onClick={() => {
              const shouldRestoreFocus = Boolean(
                activePopover.openedByKeyboard ||
                highlightPopoverRef.current?.contains(document.activeElement),
              );
              onRemoveHighlights(questionId, activePopover.segments);
              window.getSelection()?.removeAllRanges();
              highlightTriggerRef.current = null;
              setPopover(null);
              if (shouldRestoreFocus) {
                stemRef.current?.focus();
              }
            }}
          >
            <X size={14} aria-hidden="true" />
            <span>Remove</span>
          </button>
        </div>
      )}

      {blocks.map(({ rows, table }, blockIndex) => {
        if (!table) {
          const segmentKey = `p:${blockIndex}`;
          const paragraphText = rows.join("\n");
          return (
            <p key={blockIndex} data-stem-segment={segmentKey}>
              {renderHighlighted(segmentKey, paragraphText)}
            </p>
          );
        }
        const [head, ...body] = rows.map((row) => row.split(/ {2,}\| {2,}/).map((cell) => cell.trim()));
        if (!body.length || body.some((row) => row.length !== head.length)) {
          const segmentKey = `pre:${blockIndex}`;
          const preText = rows.join("\n");
          return (
            <pre className="question-table" key={blockIndex} tabIndex={0} data-stem-segment={segmentKey}>
              {renderHighlighted(segmentKey, preText)}
            </pre>
          );
        }
        const units = body[0].every((cell) => !cell || /^\(.+\)$/.test(cell)) ? body.shift() : undefined;
        return (
          <div className="question-table" role="region" tabIndex={0} aria-label="Question data table" key={blockIndex}>
            <table>
              <caption className="sr-only">Question data</caption>
              <thead>
                <tr>
                  {head.map((label, col) => {
                    const headKey = `t:${blockIndex}:h:${col}`;
                    const unitText = units?.[col];
                    const unitKey = `t:${blockIndex}:u:${col}`;
                    return (
                      <th scope="col" key={col}>
                        <span data-stem-segment={headKey}>{renderHighlighted(headKey, label)}</span>
                        {unitText && (
                          <small data-stem-segment={unitKey}>{renderHighlighted(unitKey, unitText)}</small>
                        )}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {body.map(([first, ...cells], row) => {
                  const rowHeadKey = `t:${blockIndex}:r:${row}:0`;
                  return (
                    <tr key={row}>
                      <th scope="row" data-stem-segment={rowHeadKey}>
                        {renderHighlighted(rowHeadKey, first)}
                      </th>
                      {cells.map((cell, col) => {
                        if (/^_+$/.test(cell)) {
                          return (
                            <td key={col}>
                              <span aria-hidden="true">{cell}</span>
                              <span className="sr-only">blank</span>
                            </td>
                          );
                        }
                        const cellKey = `t:${blockIndex}:r:${row}:${col + 1}`;
                        return (
                          <td key={col} data-stem-segment={cellKey}>
                            {renderHighlighted(cellKey, cell)}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        );
      })}
    </div>
  );
});

const CONFIDENCE_LEVELS = [
  { value: 1, label: "Unsure" },
  { value: 2, label: "Getting there" },
  { value: 3, label: "Confident" },
] as const;

export const Feedback = memo(function Feedback({ guest, course, review, question, stem, attempt, tutor, study, guestReport, scratchpadText }: {
  guest?: boolean; course: string; review: QuestionReview; question: string; stem: string; attempt: string; tutor: string;
  study: StudyState; guestReport?: GuestExamTransport["reportQuestion"]; scratchpadText?: string;
}) {
  const rationale = review.rationale.replace(/\s*\|\s*/g, "; ").replace(/([A-Za-z])(?:19|20)\d{2}(?=[-\s])/g, "$1");
  const { items, save, remove, ready } = study;
  const { retry, retryableError } = study;
  const [openNotes, setOpenNotes] = useState<Record<string, boolean>>({});
  const [confidenceNotice, setConfidenceNotice] = useState<{
    question: string;
    cleared: boolean;
    announcement: string;
  } | null>(null);
  const confidenceLabelId = useId();
  const [clipPopover, setClipPopover] = useState<{
    question: string;
    text: string;
    top: number;
    left: number;
  } | null>(null);
  const [clipFallbackQuestion, setClipFallbackQuestion] = useState<string | null>(null);
  const [clipStatus, setClipStatus] = useState<{ question: string; message: string; error?: boolean } | null>(null);
  const clipMenuId = useId();
  const rationaleWrapRef = useRef<HTMLDivElement | null>(null);
  const rationaleTextRef = useRef<HTMLParagraphElement | null>(null);
  const clipPopoverRef = useRef<HTMLDivElement | null>(null);
  const clipFallbackWrapRef = useRef<HTMLDivElement | null>(null);
  const clipFallbackTriggerRef = useRef<HTMLButtonElement | null>(null);
  const clipFallbackMenuRef = useRef<HTMLDivElement | null>(null);
  const confidenceId = "confidence:" + question;
  const activeConfidence = items.find((i) => i.id === confidenceId && !i.deleted)?.confidence;
  const noticeForQuestion = confidenceNotice?.question === question ? confidenceNotice : null;
  const confidenceHint = activeConfidence === 1
    ? "In Review queue · Click again to clear"
    : activeConfidence === 2 || activeConfidence === 3
      ? "Saved · Click again to clear"
      : noticeForQuestion?.cleared
        ? "Confidence cleared"
        : "";
  const noteId = mistakeNoteId(question);
  const resolvedNote = findMistakeNote(items, question);
  const noteItem = resolvedNote.item;
  const hasNote = hasMistakeNoteContent(noteItem);
  const noteOpen = Boolean(openNotes[noteId]);
  const activeClipPopover = clipPopover?.question === question ? clipPopover : null;
  const fallbackOpen = clipFallbackQuestion === question;
  const activeClipStatusEntry = clipStatus?.question === question ? clipStatus : null;
  const clipStorageError = !ready && retryableError;
  const activeClipStatus = activeClipStatusEntry?.message
    || (clipStorageError ? "Study storage unavailable. Retry to clip explanations." : "");
  const showClipRetry = Boolean(activeClipStatusEntry?.error || clipStorageError);
  const clipDisabledTitle = !ready
    ? (retryableError ? "Study storage unavailable. Retry to clip." : "Loading study storage…")
    : undefined;
  const noteSources = review.sources.map((source) => ({
    label: source.label,
    href: sourceLink(course, source),
  }));
  const firstNoteSource = noteSources[0];
  const noteHref = attemptLink(course, attempt, { review: true }) + "&question=" + encodeURIComponent(question);
  const tone = review.correct ? "good" : review.response ? "wrong" : "caution";
  const Icon = review.correct ? CircleCheck : review.response ? CircleX : CircleAlert;

  function handleConfidenceSelect(level: (typeof CONFIDENCE_LEVELS)[number], updatedAt: number) {
    if (!ready) return;
    const { value, label } = level;
    if (activeConfidence === value) {
      if (!remove(confidenceId)) {
        setConfidenceNotice({
          question,
          cleared: false,
          announcement: "Could not clear confidence rating. Try again.",
        });
        return;
      }
      setConfidenceNotice({
        question,
        cleared: true,
        announcement: value === 1
          ? "Confidence rating cleared. Removed from Review queue."
          : "Confidence rating cleared.",
      });
      return;
    }
    if (!save({ kind: "note", id: confidenceId, confidence: value, title: stem.slice(0, 4000), body: label, href: noteHref, sources: noteSources.slice(0, 3), objectiveIds: review.objectiveIds, updatedAt })) {
      setConfidenceNotice({
        question,
        cleared: false,
        announcement: "Could not save confidence rating. Try again.",
      });
      return;
    }
    setConfidenceNotice({
      question,
      cleared: false,
      announcement: value === 1
        ? "Confidence set to Unsure. Added to Review queue."
        : `Confidence set to ${label}.`,
    });
  }

  const clearTextSelection = () => {
    try {
      window.getSelection()?.removeAllRanges();
    } catch {
      // Ignore selection clearing errors in restricted environments.
    }
  };

  const syncRationaleSelection = useCallback(() => {
    const wrap = rationaleWrapRef.current;
    const textEl = rationaleTextRef.current;
    if (!wrap || !textEl || !rationale) {
      setClipPopover(null);
      return;
    }
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      setClipPopover(null);
      return;
    }
    const range = selection.getRangeAt(0);
    if (!textEl.contains(range.startContainer) || !textEl.contains(range.endContainer)) {
      setClipPopover(null);
      return;
    }
    const selectedText = selection.toString().trim();
    if (!selectedText) {
      setClipPopover(null);
      return;
    }
    const rangeRect = range.getBoundingClientRect();
    const wrapRect = wrap.getBoundingClientRect();
    if (!rangeRect.width && !rangeRect.height) {
      setClipPopover(null);
      return;
    }
    const centerX = rangeRect.left + rangeRect.width / 2 - wrapRect.left;
    const clampedLeft = Math.min(Math.max(centerX, 112), Math.max(112, wrapRect.width - 112));
    const aboveTop = rangeRect.top - wrapRect.top - 58;
    const top = aboveTop >= -4 ? aboveTop : rangeRect.bottom - wrapRect.top + 8;
    setClipPopover({ question, text: selectedText, top, left: clampedLeft });
  }, [question, rationale]);

  useEffect(() => {
    if (!activeClipPopover && !fallbackOpen) return;
    const panel = fallbackOpen ? clipFallbackMenuRef.current : null;
    const trigger = fallbackOpen ? clipFallbackTriggerRef.current : null;
    let deferredFocusCheckFrame: number | null = null;
    const cancelDeferredFocusCheck = () => {
      if (deferredFocusCheckFrame !== null) {
        cancelAnimationFrame(deferredFocusCheckFrame);
        deferredFocusCheckFrame = null;
      }
    };
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (
        activeClipPopover &&
        clipPopoverRef.current &&
        !clipPopoverRef.current.contains(target) &&
        !rationaleTextRef.current?.contains(target)
      ) {
        setClipPopover(null);
      }
      if (
        fallbackOpen &&
        clipFallbackWrapRef.current &&
        !clipFallbackWrapRef.current.contains(target)
      ) {
        cancelDeferredFocusCheck();
        setClipFallbackQuestion(null);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (activeClipPopover) {
        event.preventDefault();
        event.stopPropagation();
        setClipPopover(null);
        clearTextSelection();
      } else if (fallbackOpen) {
        event.preventDefault();
        event.stopPropagation();
        cancelDeferredFocusCheck();
        setClipFallbackQuestion(null);
        clipFallbackTriggerRef.current?.focus();
      }
    };
    const handleFallbackFocusOut = (event: FocusEvent) => {
      if (!fallbackOpen) return;
      const nextTarget = event.relatedTarget instanceof Node ? event.relatedTarget : null;
      const decision = resolvePopoverFocusExit(nextTarget, panel, trigger);
      if (decision === "dismiss") {
        cancelDeferredFocusCheck();
        setClipFallbackQuestion(null);
        return;
      }
      if (decision === "keep") {
        cancelDeferredFocusCheck();
        return;
      }
      cancelDeferredFocusCheck();
      deferredFocusCheckFrame = requestAnimationFrame(() => {
        deferredFocusCheckFrame = null;
        if (
          shouldDismissDeferredFocusExit(
            document.activeElement,
            panel,
            trigger,
            document.body,
            document.documentElement,
          )
        ) {
          setClipFallbackQuestion(null);
        }
      });
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown, true);
    panel?.addEventListener("focusout", handleFallbackFocusOut);
    trigger?.addEventListener("focusout", handleFallbackFocusOut);
    return () => {
      cancelDeferredFocusCheck();
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown, true);
      panel?.removeEventListener("focusout", handleFallbackFocusOut);
      trigger?.removeEventListener("focusout", handleFallbackFocusOut);
    };
  }, [activeClipPopover, fallbackOpen]);

  const handleClipToNote = (excerpt: string) => {
    const nextItem = buildClippedMistakeNoteItem({
      questionId: question,
      stem,
      excerpt,
      existing: noteItem,
      href: noteHref,
      sources: noteSources,
      objectiveIds: review.objectiveIds,
    });
    if (!nextItem) return;
    if (!ready || !save(nextItem)) {
      setClipStatus({
        question,
        message: "Could not save explanation to mistake note. Your selection was kept.",
        error: true,
      });
      return;
    }
    for (const legacyId of resolvedNote.legacyIds) {
      if (legacyId !== nextItem.id) remove(legacyId);
    }
    setOpenNotes((prev) => ({ ...prev, [noteId]: true }));
    setClipPopover(null);
    setClipFallbackQuestion(null);
    clearTextSelection();
    setClipStatus({ question, message: "Clipped explanation to mistake note.", error: false });
  };

  const handleClipToCard = (excerpt: string) => {
    const cardItem = buildClippedFlashcardItem({
      questionId: question,
      stem,
      excerpt,
      href: noteHref,
      sources: noteSources,
      objectiveIds: review.objectiveIds,
    });
    if (!cardItem) return;
    if (!ready || !save(cardItem)) {
      setClipStatus({
        question,
        message: "Could not save flashcard to Study desk. Your selection was kept.",
        error: true,
      });
      return;
    }
    setClipPopover(null);
    setClipFallbackQuestion(null);
    clearTextSelection();
    setClipStatus({ question, message: "Saved flashcard to Study desk.", error: false });
  };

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
    {rationale && (
      <div className={styles.rationaleWrap} ref={rationaleWrapRef}>
        <p className={styles.rationaleHeading}><strong>Explanation</strong></p>
        {activeClipPopover && (
          <div
            ref={clipPopoverRef}
            role="toolbar"
            aria-label="Clip selected explanation"
            className={styles.clipPopover}
            style={{ top: `${activeClipPopover.top}px`, left: `${activeClipPopover.left}px` }}
            onMouseDown={(event) => event.preventDefault()}
          >
            <button
              type="button"
              className={styles.clipPrimaryBtn}
              disabled={!ready}
              title={clipDisabledTitle}
              onClick={() => handleClipToNote(activeClipPopover.text)}
            >
              Clip to Note
            </button>
            <button
              type="button"
              className={styles.clipSecondaryBtn}
              disabled={!ready}
              title={clipDisabledTitle}
              onClick={() => handleClipToCard(activeClipPopover.text)}
            >
              Clip to Card
            </button>
          </div>
        )}
        <p
          ref={rationaleTextRef}
          className={styles.rationaleBody}
          onMouseUp={syncRationaleSelection}
          onKeyUp={syncRationaleSelection}
          onTouchEnd={syncRationaleSelection}
        >
          {rationale}
        </p>
      </div>
    )}
    <SourceLinks course={course} sources={review.sources} maxVisible={3} />
    <div className={styles.confidenceBar}>
      <div className={styles.confidenceHeader}>
        <span id={confidenceLabelId} className={styles.confidenceLabel}>Confidence</span>
        {confidenceHint && <span className={styles.confidenceStatus}>{confidenceHint}</span>}
      </div>
      <div className={styles.confidenceChips} role="group" aria-labelledby={confidenceLabelId}>
        {CONFIDENCE_LEVELS.map((level) => {
          const isSelected = activeConfidence === level.value;
          return (
            <button
              key={level.label}
              type="button"
              className={styles.confidenceChip}
              disabled={!ready}
              aria-pressed={isSelected}
              onClick={() => handleConfidenceSelect(level, Date.now())}
            >
              {isSelected && <Check size={15} aria-hidden="true" />}
              <span>{level.label}</span>
            </button>
          );
        })}
      </div>
      <StatusAnnouncer message={noticeForQuestion?.announcement} srOnly />
    </div>
    <details className="review-actions"><summary>Practice this concept</summary>
      <div className="button-row">
        <a className="button secondary small" href={tutor + "&mode=compare"}>Compare choices</a>
        <a className="button secondary small" href={tutor + "&mode=" + (review.fieldResults ? "calculation" : "teach")}>Walk through it</a>
        <a className="button secondary small" href={tutor + "&mode=quiz"}>Similar questions</a>
        <a className="button secondary small" href={tutor + "&mode=cards"}>Make flashcards</a>
      </div>
    </details>
    <div className="feedback-footer">
      <div className={styles.feedbackActions}>
        <a className="button secondary small" href={tutor} rel="noreferrer">
          <MessageCircle size={14} aria-hidden="true" />
          Explain with Tutor
        </a>
        <MistakeNoteButton
          open={noteOpen}
          hasNote={hasNote}
          stem={stem}
          onClick={() => setOpenNotes((prev) => ({ ...prev, [noteId]: !prev[noteId] }))}
        />
        {rationale && (
          <div className={styles.clipFallbackWrap} ref={clipFallbackWrapRef}>
            <button
              ref={clipFallbackTriggerRef}
              type="button"
              className={styles.clipFallbackTrigger}
              aria-expanded={fallbackOpen}
              aria-controls={fallbackOpen ? clipMenuId : undefined}
              disabled={!ready}
              title={clipDisabledTitle}
              onClick={() => setClipFallbackQuestion(fallbackOpen ? null : question)}
            >
              <Scissors size={14} aria-hidden="true" />
              Clip explanation
            </button>
            {fallbackOpen && (
              <div
                ref={clipFallbackMenuRef}
                id={clipMenuId}
                role="toolbar"
                aria-label="Clip full explanation"
                className={styles.clipFallbackMenu}
              >
                <button
                  type="button"
                  className={styles.clipPrimaryBtn}
                  disabled={!ready}
                  onClick={() => handleClipToNote(rationale)}
                >
                  Clip to Note
                </button>
                <button
                  type="button"
                  className={styles.clipSecondaryBtn}
                  disabled={!ready}
                  onClick={() => handleClipToCard(rationale)}
                >
                  Clip to Card
                </button>
              </div>
            )}
          </div>
        )}
      </div>
      {guest && guestReport
        ? <GuestQuestionReport key={question} questionId={question} send={(qid, category, note) => guestReport({ qid, category, ...(note ? { note } : {}) })} />
        : <QuestionReport key={question} course={course} attemptId={attempt} questionId={question} />}
    </div>
    <div className={showClipRetry ? styles.clipStatusRow : undefined}>
      <StatusAnnouncer
        message={activeClipStatus}
        className={showClipRetry ? styles.clipStatusError : styles.clipStatus}
      />
      {showClipRetry && (
        <button
          type="button"
          className={styles.clipRetryBtn}
          onClick={() => {
            setClipStatus(null);
            retry();
          }}
        >
          Retry
        </button>
      )}
    </div>
    {noteOpen && (
      <div className={styles.feedbackNote}>
        <MistakeNoteDrawer
          key={noteId}
          attemptId={attempt}
          questionId={question}
          stem={stem}
          study={study}
          href={noteHref}
          sources={noteSources}
          objectiveIds={review.objectiveIds}
          sourceHref={firstNoteSource?.href}
          sourceLabel={firstNoteSource?.label}
          scratchpadText={scratchpadText}
        />
      </div>
    )}
  </div>;
});
