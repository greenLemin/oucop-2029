"use client";
import { useStudy } from "./useStudy";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Check,
  Minus,
  Bookmark,
  CheckCircle2,
  ChevronDown,
  Clock3,
  EyeOff,
  FileText,
  MessageCircle,
  X,
  XCircle,
} from "lucide-react";
import { courseLink, sourceLink } from "@/lib/finals/links";
import {
  answerComplete,
  sameAnswer,
  writtenValues,
} from "@/lib/finals/answers";
import { choices } from "@/lib/finals/types";
import { examDocumentId, isMockVersion } from "@/lib/finals/premade";
import type {
  Answer,
  Attempt,
  Choice,
  QuestionReview,
} from "@/lib/finals/types";
import { attemptLink, getData, messageFrom, postData } from "./client";
import { ConfirmDialog } from "./ConfirmDialog";
import {
  ExamSaveQueue,
  ensureExamQueueDrained,
  type ExamQueueSnapshot,
} from "./exam-save-queue";
import { useCitationDrawer } from "./citation-drawer-context";
import {
  EXAM_SHORTCUTS_CHANGE_EVENT,
  EXAM_SHORTCUTS_STORAGE_KEY,
  isExamShortcutBlockedTarget,
  parseShortcutPreference,
} from "@/lib/finals/exam-shortcuts";
import { GuestQuestionReport, QuestionReport } from "./QuestionReport";
import { Notice, SourceLinks } from "./Shared";
import styles from "./Exam.module.css";

const resultFilters = [
  "all",
  "missed",
  "flagged",
  "correct",
  "incorrect",
  "unanswered",
] as const;
type ResultFilter = (typeof resultFilters)[number];

type ActiveFilter = "all" | "unanswered" | "partial" | "flagged";

const emptyQueueSnapshot: ExamQueueSnapshot = {
  optimisticAnswers: {},
  optimisticFlags: {},
  saving: false,
  hasPending: false,
  paused: false,
  checkingQid: null,
  saveStatus: "",
  error: "",
};

function hasResponse(answer: Answer | undefined) {
  return typeof answer === "string"
    ? Boolean(answer.trim())
    : Boolean(answer && Object.values(answer).some((v) => v.trim()));
}

function resultGroups(attempt: Attempt) {
  const all = attempt.questions;
  const missed = all.filter((q) => attempt.feedback[q.id]?.correct === false);
  return {
    all,
    missed,
    flagged: all.filter((q) => attempt.flags.includes(q.id)),
    correct: all.filter((q) => attempt.feedback[q.id]?.correct),
    incorrect: missed.filter((q) => hasResponse(attempt.answers[q.id])),
    unanswered: all.filter((q) => !hasResponse(attempt.answers[q.id])),
  };
}

let shortcutPreferenceFallback: boolean | null = null;

function readShortcutPreference(): boolean {
  if (shortcutPreferenceFallback !== null) return shortcutPreferenceFallback;
  try {
    return parseShortcutPreference(
      window.localStorage.getItem(EXAM_SHORTCUTS_STORAGE_KEY),
    );
  } catch {
    return true;
  }
}

function writeShortcutPreference(enabled: boolean) {
  try {
    if (enabled) window.localStorage.removeItem(EXAM_SHORTCUTS_STORAGE_KEY);
    else window.localStorage.setItem(EXAM_SHORTCUTS_STORAGE_KEY, "off");
    shortcutPreferenceFallback = null;
  } catch {
    shortcutPreferenceFallback = enabled;
  }
  window.dispatchEvent(new Event(EXAM_SHORTCUTS_CHANGE_EVENT));
}

function subscribeShortcutPreference(onChange: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === EXAM_SHORTCUTS_STORAGE_KEY)
      onChange();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(EXAM_SHORTCUTS_CHANGE_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(EXAM_SHORTCUTS_CHANGE_EVENT, onChange);
  };
}

function getDefaultShortcutPreference(): boolean {
  return true;
}

function readStruckStorage(attemptId: string): Record<string, Choice[]> {
  try {
    const raw = window.sessionStorage.getItem("exam-struck:" + attemptId);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const valid: Record<string, Choice[]> = {};
    for (const [qid, list] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (Array.isArray(list)) {
        const filtered = list.filter(
          (item): item is Choice =>
            typeof item === "string" && choices.includes(item as Choice),
        );
        if (filtered.length) valid[qid] = [...new Set(filtered)];
      }
    }
    return valid;
  } catch {
    return {};
  }
}

function writeStruckStorage(
  attemptId: string,
  state: Record<string, Choice[]>,
) {
  try {
    if (Object.keys(state).length === 0) {
      window.sessionStorage.removeItem("exam-struck:" + attemptId);
    } else {
      window.sessionStorage.setItem(
        "exam-struck:" + attemptId,
        JSON.stringify(state),
      );
    }
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

type Draft = { qid: string; values: Record<string, string> };
export type GuestExamTransport = {
  retryMissed?: () => Promise<void>;
  load: (signal?: AbortSignal) => Promise<Attempt>;
  mutate: (body: Record<string, unknown>) => Promise<Attempt>;
  reportQuestion: (body: {
    qid: string;
    category: string;
  }) => Promise<{ id: string; status: string; detail: string | null }>;
};

export function Exam({
  customOnly,
  course,
  id,
  initialQuestion,
  formulaPages,
  pointsPerQuestion,
  guestTransport,
}: {
  customOnly?: boolean;
  course: string;
  id: string;
  initialQuestion?: string;
  formulaPages: Record<string, number>;
  pointsPerQuestion?: number;
  guestTransport?: GuestExamTransport;
}) {
  const { openCitation } = useCitationDrawer();
  const [attempt, setAttempt] = useState<Attempt>();
  const [index, setIndex] = useState(0);
  const [now, setNow] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [reload, setReload] = useState(0);
  const [resultFilter, setResultFilter] = useState<ResultFilter>("all");
  const [activeFilter, setActiveFilter] = useState<ActiveFilter>("all");
  const [queueState, setQueueState] =
    useState<ExamQueueSnapshot>(emptyQueueSnapshot);
  const [struckOptions, setStruckOptions] = useState<Record<string, Choice[]>>(
    {},
  );
  const [struckLoadedId, setStruckLoadedId] = useState<string | null>(null);
  const shortcutsEnabled = useSyncExternalStore(
    subscribeShortcutPreference,
    readShortcutPreference,
    getDefaultShortcutPreference,
  );
  const [navigatorOpen, setNavigatorOpen] = useState(true);
  const [timedExitDestination, setTimedExitDestination] = useState<
    string | null
  >(null);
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
  const heading = useRef<HTMLHeadingElement>(null);
  const statusBar = useRef<HTMLElement>(null);
  const questionControls = useRef<HTMLDivElement>(null);
  const focusQuestion = useCallback(
    () =>
      requestAnimationFrame(() => {
        heading.current?.focus({ preventScroll: true });
        if (!heading.current) return;
        const offset = [".site-header", ".exam-status-bar"].reduce(
          (height, selector) =>
            height +
            (document.querySelector(selector)?.getBoundingClientRect().height ??
              0),
          24,
        );
        window.scrollBy({
          top: heading.current.getBoundingClientRect().top - offset,
          behavior: "instant",
        });
      }),
    [],
  );
  const summaryHeading = useRef<HTMLHeadingElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const navigator = useRef<HTMLDetailsElement>(null);
  const [draft, setDraft] = useState<Draft>();
  const triedDraft = useRef<Draft | undefined>(undefined);
  const queueRef = useRef<ExamSaveQueue | null>(null);
  const deadline = attempt?.deadline;
  const submittedAt = attempt?.submittedAt;
  const examFocusActive = Boolean(attempt && submittedAt === null);
  const gradingDeferred = Boolean(attempt?.gradingDeferred);
  const serverNow = serverClock.time + Math.max(0, now - serverClock.received);
  const seconds = deadline
    ? Math.max(0, Math.ceil((deadline - serverNow) / 1000))
    : undefined;
  const expired = seconds === 0 && !submittedAt;

  const mutate = useCallback(
    (body: Record<string, unknown>, signal?: AbortSignal) =>
      guestTransport
        ? guestTransport.mutate(body)
        : postData<Attempt>(course, body, signal),
    [course, guestTransport],
  );

  useEffect(() => {
    const queue = new ExamSaveQueue({
      attemptId: id,
      mutate,
      onAttempt: (next) => {
        syncClock(next);
        setAttempt(next);
        setDraft((current) => {
          if (!current) return undefined;
          if (next.submittedAt !== null) return undefined;
          return sameAnswer(
            next.answers[current.qid],
            writtenValues(current.values),
          )
            ? undefined
            : current;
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
  }, [id, mutate, syncClock]);

  useEffect(() => {
    const controller = new AbortController();
    void (
      guestTransport
        ? guestTransport.load(controller.signal)
        : getData<Attempt>(course, { view: "attempt", id }, controller.signal)
    )
      .then((data) => {
        const initial = data.questions.findIndex(
          (question) => question.id === initialQuestion,
        );
        syncClock(data);
        setAttempt(data);
        queueRef.current?.syncAttempt(data, { reset: true });
        setStruckOptions(readStruckStorage(id));
        setStruckLoadedId(id);
        setLoadError("");
        setDraft(undefined);
        const requested = new URLSearchParams(location.search).get("result");
        const filter =
          resultFilters.find((value) => value === requested) ?? "all";
        const matches = resultGroups(data)[filter];
        const first = data.questions.indexOf(matches[0]);
        const selected = data.questions[initial];
        setResultFilter(
          data.submittedAt &&
            first >= 0 &&
            (!selected || matches.includes(selected))
            ? filter
            : "all",
        );
        setIndex(
          initial >= 0
            ? initial
            : data.submittedAt
              ? Math.max(0, first)
              : data.cursor,
        );
        if (data.submittedAt && initial >= 0) focusQuestion();
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setLoadError(messageFrom(cause));
      });
    return () => controller.abort();
  }, [
    course,
    id,
    initialQuestion,
    reload,
    guestTransport,
    focusQuestion,
    syncClock,
  ]);

  useEffect(() => {
    if (!attempt?.deadline || attempt.submittedAt) return;
    const timer = window.setInterval(() => setNow(performance.now()), 250);
    return () => window.clearInterval(timer);
  }, [attempt?.deadline, attempt?.submittedAt]);

  useEffect(() => {
    const root = document.documentElement;
    if (!examFocusActive) {
      root.style.removeProperty("--sticky-header-offset");
      root.style.removeProperty("--sticky-footer-offset");
      return;
    }

    const syncStickyOffset = () => {
      const headerHeight =
        document.querySelector(".site-header")?.getBoundingClientRect()
          .height ?? 0;
      const statusHeight =
        statusBar.current?.getBoundingClientRect().height ??
        document.querySelector(".exam-status-bar")?.getBoundingClientRect()
          .height ??
        0;
      const totalHeight = Math.ceil(headerHeight + statusHeight);
      if (totalHeight > 0) {
        root.style.setProperty(
          "--sticky-header-offset",
          `calc(${totalHeight}px + 1rem)`,
        );
      } else {
        root.style.removeProperty("--sticky-header-offset");
      }

      const controls =
        questionControls.current ??
        document.querySelector<HTMLElement>(".question-controls");
      const isStickyFooter = controls
        ? window.getComputedStyle(controls).position === "sticky"
        : false;
      const footerHeight =
        isStickyFooter && controls
          ? Math.ceil(controls.getBoundingClientRect().height)
          : 0;
      if (footerHeight > 0) {
        root.style.setProperty(
          "--sticky-footer-offset",
          `calc(${footerHeight}px + 1rem)`,
        );
      } else {
        root.style.removeProperty("--sticky-footer-offset");
      }
    };

    syncStickyOffset();

    const observer =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(syncStickyOffset)
        : undefined;
    const header = document.querySelector(".site-header");
    const controls =
      questionControls.current ??
      document.querySelector<HTMLElement>(".question-controls");
    if (observer) {
      if (header) observer.observe(header);
      if (statusBar.current) observer.observe(statusBar.current);
      if (controls) observer.observe(controls);
    }
    window.addEventListener("resize", syncStickyOffset);

    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", syncStickyOffset);
      root.style.removeProperty("--sticky-header-offset");
      root.style.removeProperty("--sticky-footer-offset");
    };
  }, [examFocusActive]);

  useEffect(() => {
    if (struckLoadedId !== id) return;
    writeStruckStorage(id, struckOptions);
  }, [id, struckLoadedId, struckOptions]);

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

  const flushDraftToQueue = useCallback(
    (options?: { finalSync?: boolean; clearDraft?: boolean }) => {
      if (!draft || !attempt || attempt.submittedAt !== null) return;
      const values = writtenValues(draft.values);
      const serverAnswer = attempt.answers[draft.qid];
      const optimisticAnswer = queueState.optimisticAnswers[draft.qid];
      const alreadyQueued =
        optimisticAnswer !== undefined && sameAnswer(optimisticAnswer, values);
      const alreadySaved =
        optimisticAnswer === undefined && sameAnswer(serverAnswer, values);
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
    },
    [draft, attempt, queueState.optimisticAnswers],
  );

  useEffect(() => {
    if (!draft || submittedAt || expired || triedDraft.current === draft)
      return;
    const estimatedNow =
      serverClock.time + Math.max(0, performance.now() - serverClock.received);
    const nearDeadline = Boolean(deadline && deadline - estimatedNow < 1500);
    const timer = window.setTimeout(
      () => {
        triedDraft.current = draft;
        queueRef.current?.enqueue({
          qid: draft.qid,
          answer: writtenValues(draft.values),
          ...(nearDeadline ? { finalSync: true } : {}),
        });
      },
      nearDeadline ? 0 : 650,
    );
    return () => window.clearTimeout(timer);
  }, [draft, submittedAt, expired, deadline, serverClock]);

  const submit = useCallback(async () => {
    if (submitting || !attempt || attempt.submittedAt || gradingDeferred)
      return;
    setLoadError("");
    setSubmitting(true);
    dialog.current?.close();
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
        return;
      }
      const latest = queueRef.current?.getAttempt() ?? attempt;
      const next = latest.submittedAt
        ? latest
        : await mutate({ action: "submit", id, revision: latest.revision });
      syncClock(next);
      setAttempt(next);
      queueRef.current?.syncAttempt(next, { reset: true });
      if (!next.submittedAt)
        throw new Error(
          "The attempt changed while submitting. Submit again to grade the latest saved answers.",
        );
      setIndex(0);
      setActiveFilter("all");
      setDraft(undefined);
      requestAnimationFrame(() => summaryHeading.current?.focus());
    } catch (cause) {
      setLoadError(messageFrom(cause));
    } finally {
      setSubmitting(false);
    }
  }, [
    attempt,
    id,
    draft,
    deadline,
    mutate,
    gradingDeferred,
    submitting,
    syncClock,
  ]);

  useEffect(() => {
    if (
      !expired ||
      submitting ||
      (gradingDeferred && (!draft || finalSyncDraft.current === draft))
    )
      return;
    const controller = new AbortController();
    let inFlight = false;
    const finish = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        if (draft && finalSyncDraft.current !== draft) {
          finalSyncDraft.current = draft;
          queueRef.current?.enqueue({
            finalSync: true,
            qid: draft.qid,
            answer: writtenValues(draft.values),
          });
          await queueRef.current?.drain();
          return;
        }
        const signal = AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(10_000),
        ]);
        const latest = await (guestTransport
          ? guestTransport.load(signal)
          : getData<Attempt>(course, { view: "attempt", id }, signal));
        if (controller.signal.aborted) return;
        if (latest.submittedAt) {
          setAttempt(latest);
          queueRef.current?.syncAttempt(latest, { reset: true });
          if (
            draft &&
            !sameAnswer(latest.answers[draft.qid], writtenValues(draft.values))
          )
            setLoadError(
              "Your last answer did not sync before time ended. The result uses your saved answers.",
            );
          setDraft(undefined);
          dialog.current?.close();
          requestAnimationFrame(() => summaryHeading.current?.focus());
        }
      } catch (cause) {
        if (!controller.signal.aborted) setLoadError(messageFrom(cause));
      } finally {
        inFlight = false;
      }
    };
    const timer = gradingDeferred
      ? undefined
      : window.setInterval(() => void finish(), 500);
    void finish();
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [expired, submitting, draft, course, id, guestTransport, gradingDeferred]);

  const dirty = Boolean(
    draft &&
    attempt &&
    !attempt.submittedAt &&
    !sameAnswer(attempt.answers[draft.qid], writtenValues(draft.values)),
  );

  const retryPendingSaves = useCallback(async () => {
    if (!attempt || attempt.submittedAt || expired) return;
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
  }, [attempt, expired, draft, dirty, deadline]);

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

  const isActiveTimedExam = Boolean(
    attempt && attempt.deadline !== null && !attempt.submittedAt && !expired,
  );
  const hasUnsavedWork = dirty || queueState.hasPending;
  const shouldGuardExit = Boolean(
    attempt && !attempt.submittedAt && (isActiveTimedExam || hasUnsavedWork),
  );

  useEffect(() => {
    if (!shouldGuardExit || !attempt) return;
    function guard(event: BeforeUnloadEvent) {
      if (!leaving.current) event.preventDefault();
    }
    function intercept(event: MouseEvent) {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      const anchor =
        event.target instanceof Element
          ? event.target.closest("a[href]")
          : null;
      if (
        !(anchor instanceof HTMLAnchorElement) ||
        anchor.download ||
        (anchor.target && anchor.target !== "_self")
      )
        return;
      const url = new URL(anchor.href);
      if (
        url.origin !== location.origin ||
        (url.pathname === location.pathname && url.search === location.search)
      )
        return;
      event.preventDefault();
      if (isActiveTimedExam) {
        setTimedExitDestination(url.href);
        return;
      }
      if (!expired) {
        flushDraftToQueue({ finalSync: Boolean(deadline) });
        void (
          queueRef.current ? queueRef.current.drain() : Promise.resolve(true)
        ).then((ok) => {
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
  }, [
    shouldGuardExit,
    attempt,
    isActiveTimedExam,
    expired,
    deadline,
    flushDraftToQueue,
  ]);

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

  const toggleShortcuts = useCallback(() => {
    writeShortcutPreference(!shortcutsEnabled);
  }, [shortcutsEnabled]);

  async function updateReviewFlag(questionId: string, flagged: boolean) {
    if (flagBusy) return;
    setFlagBusy(true);
    setFlagError("");
    try {
      if (guestTransport)
        setAttempt(
          await guestTransport.mutate({
            action: "save",
            qid: questionId,
            flagged,
          }),
        );
      else {
        const next = await postData<{ flagged: boolean }>(course, {
          action: "review-flag",
          attemptId: id,
          qid: questionId,
          flagged,
        });
        setAttempt(
          (current) =>
            current && {
              ...current,
              flags: next.flagged
                ? [...new Set([...current.flags, questionId])]
                : current.flags.filter((value) => value !== questionId),
            },
        );
      }
      if (resultFilter === "flagged" && !flagged) {
        const next =
          attempt?.questions.findIndex(
            (q) => q.id !== questionId && attempt.flags.includes(q.id),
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
      if (guestTransport?.retryMissed) {
        await guestTransport.retryMissed();
        return;
      }
      const next = await postData<Attempt>(course, {
        action: "start",
        id: (retryId.current ??= crypto.randomUUID()),
        mode: "study",
        sourceAttemptId: id,
      });
      location.assign(attemptLink(course, next.id));
    } catch (cause) {
      setRetryError(messageFrom(cause));
      setRetrying(false);
    }
  }

  // Derived helpers for keyboard handler even before render return
  const effectiveAnswer = useCallback(
    (qid: string): Answer | undefined => {
      if (!attempt) return undefined;
      if (draft?.qid === qid) return writtenValues(draft.values);
      if (Object.hasOwn(queueState.optimisticAnswers, qid))
        return queueState.optimisticAnswers[qid];
      return attempt.answers[qid];
    },
    [attempt, draft, queueState.optimisticAnswers],
  );

  const effectiveFlagged = useCallback(
    (qid: string): boolean => {
      if (!attempt) return false;
      if (Object.hasOwn(queueState.optimisticFlags, qid))
        return queueState.optimisticFlags[qid];
      return attempt.flags.includes(qid);
    },
    [attempt, queueState.optimisticFlags],
  );

  const jump = useCallback(
    (at: number, filter = resultFilter) => {
      if (!attempt || at < 0 || at >= attempt.questions.length) return;
      if (navigator.current && window.matchMedia("(max-width: 54rem)").matches)
        navigator.current.open = false;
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
    },
    [attempt, resultFilter, flushDraftToQueue, focusQuestion],
  );

  const submitted = attempt ? attempt.submittedAt !== null : false;
  const current = attempt ? attempt.questions[index] : undefined;
  const review = attempt && current ? attempt.feedback[current.id] : undefined;
  const groups = attempt ? resultGroups(attempt) : undefined;
  const unanswered = attempt
    ? submitted
      ? groups!.unanswered
      : attempt.questions.filter((q) => !hasResponse(effectiveAnswer(q.id)))
    : [];
  const partiallyAnswered = attempt
    ? attempt.questions.filter(
        (q) =>
          hasResponse(effectiveAnswer(q.id)) &&
          !answerComplete(q, effectiveAnswer(q.id)),
      )
    : [];
  const flagged = attempt
    ? submitted
      ? groups!.flagged
      : attempt.questions.filter((q) => effectiveFlagged(q.id))
    : [];
  const activeGroups = attempt
    ? {
        all: attempt.questions,
        unanswered,
        partial: partiallyAnswered,
        flagged,
      }
    : undefined;
  const shown = attempt
    ? submitted
      ? groups![resultFilter]
      : activeGroups![activeFilter]
    : [];
  const activeIndex = current
    ? shown.findIndex((q) => q.id === current.id)
    : -1;

  const jumpTo = (offset: number) => {
    if (!attempt || !shown.length) return;
    if (activeIndex >= 0) {
      const question = shown[activeIndex + offset];
      if (question)
        jump(attempt.questions.findIndex(({ id: key }) => key === question.id));
      return;
    }
    // Current question was filtered out (e.g. answered while viewing Unanswered): move relative to current index
    if (offset > 0) {
      const nextQ =
        shown.find(
          (q) =>
            attempt.questions.findIndex(({ id: key }) => key === q.id) > index,
        ) ?? shown[0];
      if (nextQ)
        jump(attempt.questions.findIndex(({ id: key }) => key === nextQ.id));
    } else {
      const prevCandidates = shown.filter(
        (q) =>
          attempt.questions.findIndex(({ id: key }) => key === q.id) < index,
      );
      const prevQ = prevCandidates.at(-1) ?? shown.at(-1);
      if (prevQ)
        jump(attempt.questions.findIndex(({ id: key }) => key === prevQ.id));
    }
  };

  const selectChoice = (qid: string, letter: Choice) => {
    if (
      !attempt ||
      attempt.submittedAt !== null ||
      expired ||
      submitting ||
      Boolean(attempt.feedback[qid])
    )
      return;
    setLoadError("");
    queueRef.current?.enqueue({ qid, answer: letter });
  };

  const toggleFlagCurrent = () => {
    if (
      !attempt ||
      !current ||
      attempt.submittedAt !== null ||
      expired ||
      submitting
    )
      return;
    setLoadError("");
    flushDraftToQueue();
    queueRef.current?.enqueue({
      qid: current.id,
      flagged: !effectiveFlagged(current.id),
    });
  };

  const keyHandlerRef = useRef<(event: KeyboardEvent) => void>(() => {});
  useEffect(() => {
    keyHandlerRef.current = (event: KeyboardEvent) => {
      if (!attempt || !current || submitted || expired || submitting) return;
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      )
        return;
      if (document.querySelector("dialog[open]")) return;
      if (isExamShortcutBlockedTarget(event.target)) return;

      if (event.key === "ArrowLeft") {
        if (activeIndex > 0 || (activeIndex === -1 && shown.length > 0)) {
          event.preventDefault();
          jumpTo(-1);
        }
        return;
      }
      if (event.key === "ArrowRight") {
        if (
          (activeIndex >= 0 && activeIndex < shown.length - 1) ||
          (activeIndex === -1 && shown.length > 0)
        ) {
          event.preventDefault();
          jumpTo(1);
        }
        return;
      }

      if (!shortcutsEnabled || event.repeat) return;
      const key = event.key.toUpperCase();
      if (key === "F") {
        event.preventDefault();
        toggleFlagCurrent();
        return;
      }

      if (!current.fields?.length && !review) {
        const choiceIdx = choices.indexOf(key as Choice);
        if (choiceIdx >= 0 && choiceIdx < current.options.length) {
          event.preventDefault();
          selectChoice(current.id, choices[choiceIdx]);
        }
      }
    };
  });

  // Global keyboard shortcuts (A-E select, ArrowLeft/ArrowRight navigate, F flag)
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      keyHandlerRef.current(event);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  if (!attempt || !current)
    return (
      <div className="workspace">
        {loadError ? (
          <>
            <Notice error>{loadError}</Notice>
            <button
              className="button secondary small"
              type="button"
              onClick={() => {
                setLoadError("");
                setReload((n) => n + 1);
              }}
            >
              Retry
            </button>
          </>
        ) : (
          <Notice>Opening your practice session…</Notice>
        )}
        <a className="text-link" href={courseLink(course)}>
          Back to practice
        </a>
      </div>
    );

  const isMock = Boolean(attempt.version && isMockVersion(attempt.version));
  const scoreMultiplier =
    isMock ||
    (attempt.version && attempt.questions[0]?.id.startsWith("health-v"))
      ? (pointsPerQuestion ?? 1)
      : 1;
  const currentAnswer = effectiveAnswer(current.id);
  const written =
    draft?.qid === current.id
      ? draft.values
      : typeof currentAnswer === "object"
        ? currentAnswer
        : {};
  const answered = submitted
    ? attempt.answered
    : attempt.questions.filter((q) => answerComplete(q, effectiveAnswer(q.id)))
        .length;
  const isExam = attempt.kind
    ? attempt.kind !== "drill"
    : Boolean(attempt.version || attempt.customExamId);
  const formulaPage = attempt.version
    ? formulaPages[attempt.version]
    : undefined;
  const { missed } = groups!;
  const selectFilter = (filter: ResultFilter) => {
    setResultFilter(filter);
    const list = groups![filter];
    if (list.length) {
      const at =
        filter === "all"
          ? index
          : attempt.questions.findIndex((q) => q.id === list[0].id);
      jump(at, filter);
    }
  };
  const nextIndex = (questions: Attempt["questions"]) =>
    attempt.questions.indexOf(
      questions.find((q) => attempt.questions.indexOf(q) > index) ??
        questions[0],
    );
  const checkBeforeSubmit = (
    questions: Attempt["questions"],
    filterToApply?: ActiveFilter,
  ) => {
    if (dialog.current?.open) dialog.current.close();
    if (filterToApply) setActiveFilter(filterToApply);
    jump(nextIndex(questions));
  };
  const guest = Boolean(guestTransport);
  const tutorView = customOnly ? "ask" : "tutor";
  const tutor =
    courseLink(course) +
    "?view=" +
    tutorView +
    "&attempt=" +
    encodeURIComponent(attempt.id);
  const params = new URLSearchParams(
    typeof window === "undefined" ? "" : window.location.search,
  );
  const section = params.get("section") === "history" ? "history" : "queue";
  const returnFilter = ["all", "missed", "flagged"].includes(
    params.get("filter") || "",
  )
    ? params.get("filter")
    : "all";
  const reviewReturn =
    courseLink(course) +
    "?view=review&section=" +
    section +
    "&filter=" +
    returnFilter;
  const isFlagged = effectiveFlagged(current.id);

  const error = loadError || queueState.error;
  const failedSave =
    queueState.saveStatus === "Not saved" ||
    Boolean((dirty || queueState.hasPending) && error);
  const isSaving =
    queueState.saving || (!failedSave && (dirty || queueState.hasPending));
  const saveLabel = failedSave
    ? "Not saved"
    : expired
      ? gradingDeferred
        ? "Time ended"
        : "Finishing…"
      : isSaving
        ? "Saving…"
        : "Saved";
  const answeredPct = Math.min(
    100,
    Math.round((answered / Math.max(1, attempt.total)) * 100),
  );
  const canRetrySave = Boolean(
    (queueState.hasPending || dirty) && !expired && !submitted,
  );
  const currentStruck = struckOptions[current.id] ?? [];

  const metaSlot =
    typeof document !== "undefined"
      ? document.getElementById("exam-focus-meta-slot")
      : null;
  const statusSlot =
    typeof document !== "undefined"
      ? document.getElementById("exam-focus-status-slot")
      : null;
  const progressSlot =
    typeof document !== "undefined"
      ? document.getElementById("exam-focus-progress-slot")
      : null;
  const hasUnifiedHeader = Boolean(metaSlot && statusSlot && progressSlot);

  const canGoPrev = activeIndex > 0 || (activeIndex === -1 && shown.length > 0);
  const canGoNext =
    (activeIndex >= 0 && activeIndex < shown.length - 1) ||
    (activeIndex === -1 && shown.length > 0);
  const isLastInShown = shown.length > 0 && activeIndex === shown.length - 1;

  const activeFilterOptions: {
    key: ActiveFilter;
    label: string;
    count: number;
  }[] = [
    { key: "all", label: "All", count: attempt.questions.length },
    { key: "unanswered", label: "Unanswered", count: unanswered.length },
    { key: "partial", label: "Partial", count: partiallyAnswered.length },
    { key: "flagged", label: "Flagged", count: flagged.length },
  ];

  const navigatorPanel = (
    <details
      className="panel navigator"
      ref={navigator}
      onToggle={(event) => setNavigatorOpen(event.currentTarget.open)}
    >
      <summary>
        <span>
          {submitted ? `Questions · ${shown.length} shown` : "Questions"}
        </span>
        <span className={styles.navSummaryRight}>
          {!submitted && (
            <span className={styles.navCounter}>
              {answered} / {attempt.total}
            </span>
          )}
          <ChevronDown
            size={16}
            className="accordion-chevron"
            aria-hidden="true"
          />
        </span>
      </summary>
      {!submitted && (
        <div
          className={styles.navFilters}
          role="group"
          aria-label="Filter questions"
        >
          {activeFilterOptions.map(({ key, label, count }) => (
            <button
              key={key}
              type="button"
              aria-pressed={activeFilter === key}
              onClick={() => setActiveFilter(key)}
            >
              <span>{label}</span>
              <span className={styles.navFilterCount}>{count}</span>
            </button>
          ))}
        </div>
      )}
      <div className="question-numbers-scroll">
        {shown.length > 0 ? (
          <div className="question-numbers">
            {shown.map((question) => {
              const at = attempt.questions.findIndex(
                ({ id: key }) => key === question.id,
              );
              const result = attempt.feedback[question.id];
              const answer = effectiveAnswer(question.id);
              const state = submitted
                ? result?.correct
                  ? "correct"
                  : hasResponse(answer)
                    ? "missed"
                    : "unanswered"
                : answerComplete(question, answer)
                  ? "answered"
                  : hasResponse(answer)
                    ? "partly answered"
                    : "unanswered";
              const isQuestionFlagged = effectiveFlagged(question.id);
              return (
                <button
                  key={question.id}
                  type="button"
                  data-state={state}
                  data-flagged={isQuestionFlagged}
                  aria-current={at === index ? "step" : undefined}
                  aria-label={
                    "Question " +
                    (at + 1) +
                    ", " +
                    state +
                    (isQuestionFlagged ? ", flagged" : "")
                  }
                  disabled={expired || submitting}
                  onClick={() => jump(at)}
                >
                  {isQuestionFlagged && (
                    <Bookmark
                      size={11}
                      className="question-flag-icon"
                      aria-hidden="true"
                    />
                  )}
                  {at + 1}
                  {state === "correct" || state === "answered" ? (
                    <Check
                      size={11}
                      className="question-state-icon"
                      aria-hidden="true"
                    />
                  ) : state === "missed" ? (
                    <X
                      size={11}
                      className="question-state-icon"
                      aria-hidden="true"
                    />
                  ) : state === "partly answered" ? (
                    <Minus
                      size={11}
                      className="question-state-icon"
                      aria-hidden="true"
                    />
                  ) : null}
                </button>
              );
            })}
          </div>
        ) : (
          <div className={styles.navEmpty}>
            <p>No {activeFilter} questions.</p>
            <button
              type="button"
              className="inline-action"
              onClick={() => setActiveFilter("all")}
            >
              Show all
            </button>
          </div>
        )}
      </div>
      <div className={styles.legend} aria-hidden="true">
        {submitted ? (
          <>
            <span className={styles.legendItem}>
              <Check size={11} className={styles.legendGood} /> Correct
            </span>
            <span className={styles.legendItem}>
              <X size={11} className={styles.legendDanger} /> Missed
            </span>
            <span className={styles.legendItem}>
              <Bookmark size={11} className={styles.legendFlag} /> Flagged
            </span>
          </>
        ) : (
          <>
            <span className={styles.legendItem}>
              <Check size={11} /> Answered
            </span>
            <span className={styles.legendItem}>
              <Minus size={11} /> Partial
            </span>
            <span className={styles.legendItem}>
              <Bookmark size={11} className={styles.legendFlag} /> Flagged
            </span>
          </>
        )}
      </div>
      {!submitted && (
        <button
          className="button secondary full"
          type="button"
          disabled={expired || gradingDeferred || submitting}
          onClick={() => dialog.current?.showModal()}
        >
          Submit {isExam ? "exam" : "drill"}
        </button>
      )}
    </details>
  );

  return (
    <div
      className={`workspace ${styles.exam}`}
      style={{ marginTop: 0 }}
      data-shortcuts={shortcutsEnabled ? "on" : "off"}
    >
      {!submitted &&
        hasUnifiedHeader &&
        createPortal(
          <>
            <span className="focus-sep" aria-hidden="true">
              /
            </span>
            <h1 className="focus-exam-title">{attempt.title}</h1>
            <span className="focus-answered-pill">
              {answered}/{attempt.total} answered
            </span>
          </>,
          metaSlot!,
        )}
      {!submitted &&
        hasUnifiedHeader &&
        createPortal(
          <>
            <span
              className={"save-pill" + (failedSave ? " is-error" : "")}
              role="status"
            >
              {failedSave ? (
                <AlertCircle size={15} aria-hidden="true" />
              ) : saveLabel === "Saved" ? (
                <CheckCircle2 size={15} aria-hidden="true" />
              ) : (
                <span className="save-dot is-saving" aria-hidden="true" />
              )}
              <span>{saveLabel}</span>
            </span>
            {seconds !== undefined && (
              <span
                className={seconds < 300 ? "timer urgent" : "timer"}
                role="timer"
                aria-label="Time remaining"
              >
                <Clock3 size={14} aria-hidden="true" />
                {Math.floor(seconds / 60)}:
                {String(seconds % 60).padStart(2, "0")}
              </span>
            )}
            {formulaPage && attempt.version && (
              <button
                type="button"
                className="citation-pill focus-formula-link"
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
              onClick={() => dialog.current?.showModal()}
            >
              Submit {isExam ? "exam" : "drill"}
            </button>
          </>,
          statusSlot!,
        )}
      {!submitted &&
        hasUnifiedHeader &&
        createPortal(
          <div
            className="progress-track focus-header-progress"
            role="progressbar"
            aria-label="Questions answered"
            aria-valuemin={0}
            aria-valuemax={attempt.total}
            aria-valuenow={answered}
          >
            <div
              className="progress-fill"
              style={{ width: `${answeredPct}%` }}
            />
          </div>,
          progressSlot!,
        )}

      {!submitted && !hasUnifiedHeader ? (
        <section
          className="exam-status-bar"
          ref={statusBar}
          aria-label="Exam status"
        >
          <div className="exam-status-row">
            <div className="exam-status-left">
              <h1 className={styles.attemptTitle}>{attempt.title}</h1>
              <span>
                {answered}/{attempt.total} answered
              </span>
              <span className="meta-pill">
                {attempt.mode === "study" ? "Study mode" : "Exam mode"}
              </span>
            </div>
            <div className="exam-status-right">
              <span
                className={"save-pill" + (failedSave ? " is-error" : "")}
                role="status"
              >
                {failedSave ? (
                  <AlertCircle size={15} aria-hidden />
                ) : (
                  <span
                    className={"save-dot" + (isSaving ? " is-saving" : "")}
                    aria-hidden="true"
                  />
                )}
                {saveLabel}
              </span>
              {seconds !== undefined && (
                <span
                  className={seconds < 300 ? "timer urgent" : "timer"}
                  role="timer"
                  aria-label="Time remaining"
                >
                  <Clock3 size={14} aria-hidden="true" />
                  {Math.floor(seconds / 60)}:
                  {String(seconds % 60).padStart(2, "0")}
                </span>
              )}
              {formulaPage && attempt.version && (
                <button
                  type="button"
                  className="citation-pill"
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
                onClick={() => dialog.current?.showModal()}
              >
                Submit {isExam ? "exam" : "drill"}
              </button>
            </div>
          </div>
          <div
            className="progress-track exam-top-progress"
            role="progressbar"
            aria-label="Questions answered"
            aria-valuemin={0}
            aria-valuemax={attempt.total}
            aria-valuenow={answered}
          >
            <div
              className="progress-fill"
              style={{ width: `${answeredPct}%` }}
            />
          </div>
        </section>
      ) : submitted ? (
        <div className="panel-split">
          <div>
            <a className="back-link" href={reviewReturn}>
              <ArrowLeft size={14} aria-hidden="true" />
              {section === "history" ? "Back to history" : "Back to review"}
            </a>
            <h1 tabIndex={-1} ref={summaryHeading} className={styles.title}>
              Practice results
            </h1>
            <p>{attempt.title}</p>
          </div>
        </div>
      ) : null}

      {gradingDeferred && (
        <Notice error>
          {expired
            ? "Grading will resume when exam corrections are available."
            : "Keep working. Grading is paused while exam corrections are unavailable."}{" "}
          <button
            className="inline-action"
            type="button"
            disabled={submitting}
            onClick={() => void retryCorrections()}
          >
            Try again
          </button>
        </Notice>
      )}
      {error && (
        <Notice error>
          {error}{" "}
          {canRetrySave ? (
            <button
              className="inline-action"
              type="button"
              disabled={queueState.saving}
              onClick={() => void retryPendingSaves()}
            >
              Retry save
            </button>
          ) : (
            <button
              className="inline-action"
              type="button"
              onClick={() => {
                setLoadError("");
                queueRef.current?.clearError();
                setReload((n) => n + 1);
              }}
            >
              Reload attempt
            </button>
          )}
        </Notice>
      )}
      {retryError && <Notice error>{retryError}</Notice>}
      {flagError && <Notice error>{flagError}</Notice>}

      {submitted && (
        <section className="panel score-panel" aria-label="Score summary">
          <div className="score">
            <strong>
              {Math.round(
                ((attempt.score ?? 0) * 100) / Math.max(1, attempt.total),
              )}
              %
            </strong>
            <div>
              <b>
                {(attempt.score ?? 0) * scoreMultiplier} of{" "}
                {attempt.total * scoreMultiplier} points
              </b>
              <p>
                {attempt.score ?? 0} correct · {groups!.incorrect.length}{" "}
                incorrect · {unanswered.length} unanswered
              </p>
            </div>
          </div>
          <div className="score-actions">
            {missed.length ? (
              <>
                <button
                  type="button"
                  className="button primary"
                  onClick={() => selectFilter("missed")}
                >
                  Review {missed.length} missed
                </button>
                {(!guest || guestTransport?.retryMissed) && (
                  <button
                    type="button"
                    className="button secondary"
                    disabled={retrying}
                    onClick={() => void retryMisses()}
                  >
                    {retrying ? "Opening drill…" : "Retry missed"}
                  </button>
                )}
              </>
            ) : (
              <a
                className="button primary"
                href={courseLink(course) + "?tool=drills"}
              >
                Start a new drill
              </a>
            )}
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
        </section>
      )}

      {submitted && (
        <div
          className={styles.filters}
          role="group"
          aria-label="Filter reviewed questions"
        >
          {resultFilters.map((filter) => {
            const count = groups![filter].length;
            return (
              <button
                type="button"
                key={filter}
                disabled={!count}
                aria-pressed={resultFilter === filter}
                onClick={() => selectFilter(filter)}
              >
                {filter[0].toUpperCase() + filter.slice(1)} <span>{count}</span>
              </button>
            );
          })}
        </div>
      )}
      <div className="exam-grid">
        {navigatorPanel}
        <section
          className="panel question-panel"
          aria-labelledby="question-heading"
        >
          <div className="question-meta-row">
            <h2 id="question-heading" tabIndex={-1} ref={heading}>
              Question {index + 1}{" "}
              <span>
                of {attempt.total}
                {submitted && resultFilter !== "all"
                  ? ` · ${resultFilter} ${activeIndex + 1} of ${shown.length}`
                  : ""}
              </span>
            </h2>
            {!submitted ? (
              <button
                className="button secondary small"
                aria-pressed={isFlagged}
                type="button"
                disabled={expired || submitting}
                onClick={toggleFlagCurrent}
              >
                <Bookmark
                  size={14}
                  aria-hidden="true"
                  fill={isFlagged ? "currentColor" : "none"}
                />
                <span>{isFlagged ? "Flagged" : "Flag"}</span>
                {shortcutsEnabled && (
                  <kbd className={styles.keycap} aria-hidden="true">
                    F
                  </kbd>
                )}
              </button>
            ) : (
              <button
                className="button secondary small"
                aria-pressed={isFlagged}
                type="button"
                disabled={flagBusy}
                onClick={() => void updateReviewFlag(current.id, !isFlagged)}
              >
                <Bookmark
                  size={14}
                  aria-hidden="true"
                  fill={isFlagged ? "currentColor" : "none"}
                />
                <span>{isFlagged ? "Flagged" : "Flag"}</span>
              </button>
            )}
          </div>

          {current.provenance === "general-knowledge" && (
            <p className="notice" style={{ marginBottom: ".9rem" }}>
              General subject knowledge · Not verified against course slides.
            </p>
          )}
          <QuestionStem text={current.stem} />
          {current.figures?.map(({ id: figureId, alt, documentId }) => (
            <figure className="exam-figure" key={figureId}>
              {/* eslint-disable-next-line @next/next/no-img-element -- Figures are served from authenticated course assets. */}
              <img
                src={
                  sourceLink(course, { documentId, page: null, label: "" }) +
                  "?figure=" +
                  encodeURIComponent(figureId)
                }
                alt={alt}
              />
            </figure>
          ))}

          {current.fields?.length ? (
            <fieldset className="form-stack written-answers">
              <legend>Enter your answers</legend>
              {current.fields.map((field) => (
                <label className="field" key={field.id}>
                  <span>
                    {field.label}
                    {field.unit ? " · " + field.unit : ""}
                    {field.decimals !== undefined
                      ? " · " +
                        field.decimals +
                        (field.decimals === 1
                          ? " decimal place"
                          : " decimal places")
                      : ""}
                  </span>
                  <input
                    type="text"
                    inputMode={
                      field.decimals === undefined ? "text" : "decimal"
                    }
                    autoComplete="off"
                    maxLength={140}
                    disabled={
                      submitted || expired || submitting || Boolean(review)
                    }
                    value={written[field.id] ?? ""}
                    onChange={(event) =>
                      setDraft({
                        qid: current.id,
                        values: { ...written, [field.id]: event.target.value },
                      })
                    }
                  />
                </label>
              ))}
            </fieldset>
          ) : (
            <fieldset className="answers">
              <legend className="sr-only">Choose one answer</legend>
              {current.options.map((option, i) => {
                const letter = choices[i];
                const selected = currentAnswer === letter;
                const isCorrectChoice = review?.answer === letter;
                const isWrongSelected = Boolean(
                  review && selected && review.answer !== letter,
                );
                const canStrike = !submitted && !review && !expired;
                const isStruck = canStrike && currentStruck.includes(letter);
                const stateClass = isCorrectChoice
                  ? " correct"
                  : isWrongSelected
                    ? " wrong"
                    : selected && !review
                      ? " selected"
                      : "";
                return (
                  <div
                    key={letter}
                    className={
                      "answer answer-tile" +
                      stateClass +
                      (isStruck ? " struck" : "")
                    }
                    data-struck={isStruck ? "true" : undefined}
                    onContextMenu={
                      canStrike
                        ? (event) => {
                            event.preventDefault();
                            toggleStrike(current.id, letter);
                          }
                        : undefined
                    }
                  >
                    <label className="answer-select">
                      <input
                        type="radio"
                        name={"answer-" + current.id}
                        value={letter}
                        checked={selected}
                        disabled={
                          submitted || expired || submitting || Boolean(review)
                        }
                        onChange={() => selectChoice(current.id, letter)}
                      />
                      <span className="answer-badge" aria-hidden="true">
                        {letter}
                      </span>
                      <span className="answer-body">
                        <span
                          className={
                            "answer-text" + (isStruck ? " is-struck" : "")
                          }
                        >
                          {option}
                        </span>
                        {isCorrectChoice && (
                          <span
                            className="answer-note"
                            style={{ marginTop: 0, flex: "none" }}
                          >
                            <CheckCircle2 size={14} aria-hidden="true" />
                            {selected
                              ? "Your answer · Correct"
                              : "Correct answer"}
                          </span>
                        )}
                        {isWrongSelected && (
                          <span
                            className="answer-note"
                            style={{ marginTop: 0, flex: "none" }}
                          >
                            <XCircle size={14} aria-hidden="true" />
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
                        aria-label={
                          isStruck
                            ? `Restore option ${letter}`
                            : `Strike through option ${letter}`
                        }
                        title={
                          isStruck
                            ? `Restore option ${letter}`
                            : `Strike through option ${letter} (or right-click)`
                        }
                        onClick={() => toggleStrike(current.id, letter)}
                      >
                        <EyeOff size={16} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                );
              })}
            </fieldset>
          )}

          {attempt.mode === "study" && !review && !submitted && (
            <button
              className="button secondary check-button"
              type="button"
              disabled={
                !answerComplete(current, currentAnswer) ||
                queueState.checkingQid === current.id ||
                expired ||
                gradingDeferred ||
                submitting
              }
              onClick={() => {
                flushDraftToQueue();
                queueRef.current?.enqueue({ qid: current.id, check: true });
              }}
            >
              {queueState.checkingQid === current.id
                ? "Checking…"
                : "Check answer"}
            </button>
          )}
          <div className="sr-only" role="status">
            {review
              ? review.correct
                ? "Correct answer."
                : "Incorrect answer."
              : ""}
          </div>
          {review && (
            <Feedback
              guest={guest}
              course={course}
              review={review}
              question={current.id}
              attempt={attempt.id}
              tutor={tutor + "&question=" + encodeURIComponent(current.id)}
              guestReport={guestTransport?.reportQuestion}
            />
          )}

          <div className="question-controls" ref={questionControls}>
            <button
              className="button secondary"
              type="button"
              disabled={!canGoPrev || expired || submitting}
              onClick={() => jumpTo(-1)}
            >
              <ArrowLeft size={15} aria-hidden="true" />
              Previous
            </button>
            {!submitted && (
              <div className={styles.shortcutControls}>
                <span className={styles.shortcutHint} aria-hidden="true">
                  {shortcutsEnabled
                    ? current.fields?.length
                      ? "Keys: arrows navigate, F flag"
                      : "Keys: A–E select, arrows navigate, F flag"
                    : "Single-key shortcuts off"}
                </span>
                <button
                  type="button"
                  className={styles.shortcutToggle}
                  aria-pressed={shortcutsEnabled}
                  title={
                    shortcutsEnabled
                      ? "Turn off single-key shortcuts"
                      : "Turn on single-key shortcuts"
                  }
                  onClick={toggleShortcuts}
                >
                  <span>Shortcuts</span>
                  <span aria-hidden="true">
                    {shortcutsEnabled ? "On" : "Off"}
                  </span>
                </button>
              </div>
            )}
            <div className="question-controls-right">
              {canGoNext && (
                <button
                  className="button primary"
                  type="button"
                  disabled={expired || submitting}
                  onClick={() => jumpTo(1)}
                >
                  Next question
                  <ArrowRight size={15} aria-hidden="true" />
                </button>
              )}
              {submitted && isLastInShown && (
                <a className="button primary" href={reviewReturn}>
                  {section === "history" ? "Back to history" : "Finish review"}
                </a>
              )}
              {!submitted && (isLastInShown || !canGoNext) && (
                <button
                  className="button primary"
                  type="button"
                  disabled={expired || gradingDeferred || submitting}
                  onClick={() => dialog.current?.showModal()}
                >
                  Submit {isExam ? "exam" : "drill"}
                </button>
              )}
            </div>
          </div>
        </section>
      </div>

      {submitted &&
        !!attempt.objectives.length &&
        (() => {
          const topics = [
            ...new Set(
              attempt.objectives.map(
                (objective) => objective.topic || "General",
              ),
            ),
          ];
          return (
            <details className={"panel " + styles.performance}>
              <summary>Performance by objective</summary>
              <div className="button-row">
                <a
                  className="text-link"
                  href={courseLink(course) + "?view=review&section=objectives"}
                >
                  Practice by objective
                </a>
                <a
                  className="text-link"
                  href={tutor + "&focus=plan"}
                  rel="noreferrer"
                >
                  Study plan
                </a>
              </div>
              <div className="topic-group-list">
                {topics.map((topic) => {
                  const group = attempt.objectives.filter(
                    (objective) => (objective.topic || "General") === topic,
                  );
                  const topicCorrect = group.reduce(
                    (sum, item) => sum + item.correct,
                    0,
                  );
                  const topicTotal = group.reduce(
                    (sum, item) => sum + item.total,
                    0,
                  );
                  const topicPct = topicTotal
                    ? Math.round((topicCorrect / topicTotal) * 100)
                    : 0;
                  return (
                    <div className="topic-group" key={topic}>
                      <div className="topic-group-head">
                        <strong>{topic}</strong>
                        <span
                          className={
                            "status-tag " +
                            (topicPct >= 80
                              ? "correct"
                              : topicPct >= 60
                                ? "missed"
                                : "danger")
                          }
                        >
                          {topicCorrect}/{topicTotal} · {topicPct}%
                        </span>
                      </div>
                      <ul className="content-list">
                        {group.map((objective) => {
                          const objPct = objective.total
                            ? Math.round(
                                (objective.correct / objective.total) * 100,
                              )
                            : 0;
                          return (
                            <li className="content-row" key={objective.id}>
                              <div>
                                <strong>{objective.title}</strong>
                                <div
                                  className="progress-track"
                                  style={{
                                    maxWidth: "18rem",
                                    marginTop: ".4rem",
                                  }}
                                  aria-hidden="true"
                                >
                                  <div
                                    className="progress-fill good"
                                    style={{ width: `${objPct}%` }}
                                  />
                                </div>
                              </div>
                              <span
                                className={
                                  "status-tag " +
                                  (objPct >= 80
                                    ? "correct"
                                    : objPct >= 60
                                      ? "missed"
                                      : "danger")
                                }
                              >
                                {objective.correct}/{objective.total} · {objPct}
                                %
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  );
                })}
              </div>
            </details>
          );
        })()}

      <dialog
        ref={dialog}
        className="app-dialog"
        aria-labelledby="finish-title"
        closedby="any"
        onClick={(event) => {
          if (event.target === event.currentTarget) event.currentTarget.close();
        }}
      >
        <div className="app-dialog-head">
          <h2 id="finish-title">
            Submit {isExam ? "this exam" : "this drill"}?
          </h2>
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
            <strong>
              {answered} of {attempt.total} answered.
            </strong>{" "}
            {unanswered.length || partiallyAnswered.length
              ? "Check unfinished answers before grading."
              : "Submit to grade your answers."}
          </p>
          <div className={styles.checklist}>
            {unanswered.length > 0 && (
              <button
                type="button"
                disabled={expired || submitting}
                onClick={() => checkBeforeSubmit(unanswered, "unanswered")}
              >
                {unanswered.length} unanswered{" "}
                <span>Go to question {nextIndex(unanswered) + 1}</span>
              </button>
            )}
            {partiallyAnswered.length > 0 && (
              <button
                type="button"
                disabled={expired || submitting}
                onClick={() => checkBeforeSubmit(partiallyAnswered, "partial")}
              >
                {partiallyAnswered.length} partially answered{" "}
                <span>Check answers</span>
              </button>
            )}
            {flagged.length > 0 && (
              <button
                type="button"
                disabled={expired || submitting}
                onClick={() => checkBeforeSubmit(flagged, "flagged")}
              >
                {flagged.length} flagged <span>Review flags</span>
              </button>
            )}
          </div>
          <div className="app-dialog-actions">
            <form method="dialog">
              <button className="button secondary" autoFocus>
                Keep working
              </button>
            </form>
            <button
              className="button primary"
              type="button"
              disabled={expired || gradingDeferred || submitting}
              onClick={() => void submit()}
            >
              {submitting
                ? "Submitting…"
                : `Submit ${isExam ? "exam" : "drill"}`}
            </button>
          </div>
        </div>
      </dialog>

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
    </div>
  );
}

function QuestionStem({ text }: { text: string }) {
  const blocks: { rows: string[]; table: boolean }[] = [];
  for (const line of text.split("\n")) {
    const table = / {2,}\| {2,}/.test(line);
    const previous = blocks.at(-1);
    if (previous?.table === table) previous.rows.push(line);
    else blocks.push({ rows: [line], table });
  }
  return (
    <div className="question-stem">
      {blocks.map(({ rows, table }, index) => {
        if (!table) return <p key={index}>{rows.join("\n")}</p>;
        const [head, ...body] = rows.map((row) =>
          row.split(/ {2,}\| {2,}/).map((cell) => cell.trim()),
        );
        if (!body.length || body.some((row) => row.length !== head.length))
          return (
            <pre className="question-table" key={index} tabIndex={0}>
              {rows.join("\n")}
            </pre>
          );
        const units = body[0].every((cell) => !cell || /^\(.+\)$/.test(cell))
          ? body.shift()
          : undefined;
        return (
          <div
            className="question-table"
            role="region"
            tabIndex={0}
            aria-label="Question data table"
            key={index}
          >
            <table>
              <caption className="sr-only">Question data</caption>
              <thead>
                <tr>
                  {head.map((label, col) => (
                    <th scope="col" key={col}>
                      {label}
                      {units?.[col] && <small>{units[col]}</small>}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {body.map(([first, ...cells], row) => (
                  <tr key={row}>
                    <th scope="row">{first}</th>
                    {cells.map((cell, col) => (
                      <td key={col}>
                        {/^_+$/.test(cell) ? (
                          <>
                            <span aria-hidden="true">{cell}</span>
                            <span className="sr-only">blank</span>
                          </>
                        ) : (
                          cell
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      })}
    </div>
  );
}

function Feedback({
  guest,
  course,
  review,
  question,
  attempt,
  tutor,
  guestReport,
}: {
  guest?: boolean;
  course: string;
  review: QuestionReview;
  question: string;
  attempt: string;
  tutor: string;
  guestReport?: GuestExamTransport["reportQuestion"];
}) {
  const rationale = review.rationale
    .replace(/\s*\|\s*/g, "; ")
    .replace(/([A-Za-z])(?:19|20)\d{2}(?=[-\s])/g, "$1");
  const { items, save, status } = useStudy(course);
  const confidenceId = "confidence:" + question;
  const tone = review.correct ? "good" : review.response ? "wrong" : "caution";
  const Icon = review.correct
    ? CheckCircle2
    : review.response
      ? XCircle
      : AlertCircle;

  return (
    <div className={"feedback " + tone}>
      <div className="feedback-title">
        <Icon size={17} aria-hidden="true" />
        <span>
          {review.correct
            ? "Correct"
            : review.response
              ? "Incorrect"
              : "Unanswered"}
          {review.answer ? " · Answer " + review.answer : ""}
        </span>
      </div>
      {review.fieldResults && (
        <ul className="content-list">
          {review.fieldResults.map((field) => (
            <li className="content-row" key={field.id}>
              <div>
                <strong>{field.label}</strong>
                <p>
                  Your answer: {field.response || "Blank"} · Correct answer:{" "}
                  {field.expected}
                  {field.unit ? " " + field.unit : ""}
                </p>
              </div>
              <span
                className={
                  "status-tag " +
                  (field.correct
                    ? "correct"
                    : field.response
                      ? "danger"
                      : "missed")
                }
              >
                {field.correct
                  ? "Correct"
                  : field.response
                    ? "Review"
                    : "Unanswered"}
              </span>
            </li>
          ))}
        </ul>
      )}
      {review.answerText && <p>{review.answerText}</p>}
      {rationale && (
        <p style={{ whiteSpace: "pre-line" }}>
          <strong>Explanation</strong>
          <br />
          {rationale}
        </p>
      )}
      <SourceLinks course={course} sources={review.sources} maxVisible={3} />
      <details className="review-actions">
        <summary>Practice this concept</summary>
        <div className="button-row">
          <a className="button secondary small" href={tutor + "&mode=compare"}>
            Compare choices
          </a>
          <a
            className="button secondary small"
            href={
              tutor + "&mode=" + (review.fieldResults ? "calculation" : "teach")
            }
          >
            Walk through it
          </a>
          <a className="button secondary small" href={tutor + "&mode=quiz"}>
            Similar questions
          </a>
          <a className="button secondary small" href={tutor + "&mode=cards"}>
            Make flashcards
          </a>
        </div>
        <div className="button-row" role="group" aria-label="Confidence">
          <span>Confidence</span>
          {["Unsure", "Getting there", "Confident"].map((label, index) => (
            <button
              key={label}
              className="filter-chip"
              disabled={status === "Loading…"}
              aria-pressed={items.some(
                (i) => i.id === confidenceId && i.confidence === index + 1,
              )}
              onClick={() =>
                save({
                  kind: "note",
                  id: confidenceId,
                  confidence: index + 1,
                  title: label,
                  body: "",
                  objectiveIds: review.objectiveIds,
                  updatedAt: Date.now(),
                })
              }
            >
              {label}
            </button>
          ))}
        </div>
      </details>
      <div className="feedback-footer">
        {
          <a className="button secondary small" href={tutor} rel="noreferrer">
            <MessageCircle size={14} aria-hidden="true" />
            Explain with Tutor
          </a>
        }
        {guest && guestReport ? (
          <GuestQuestionReport
            key={question}
            questionId={question}
            send={(qid, category) => guestReport({ qid, category })}
          />
        ) : (
          <QuestionReport
            key={question}
            course={course}
            attemptId={attempt}
            questionId={question}
          />
        )}
      </div>
    </div>
  );
}
