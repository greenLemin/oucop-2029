"use client";

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Info } from "lucide-react";
import type { DrillPool, DrillQuestionProgress } from "@/lib/finals/drill-pool";
import type { Attempt, Objective, Question, QuestionReview } from "@/lib/finals/types";
import type { ExamAttemptState } from "@/lib/finals/course-navigation";
import type { GuestBanks } from "@/lib/finals/guest-store";
import { courseApi, courseLink } from "@/lib/finals/links";
import {
  MIXED_COURSE_ID,
  MIXED_COURSE_TITLE,
  countPoolEntries,
  deduplicateCoursePoolQuestions,
  emptyPoolCounts,
  mixedAttemptTitle,
  selectBalancedMixedQuestions,
  sumPoolCounts,
  type MixedDrillPoolResponse,
  type MixedPoolCounts,
} from "@/lib/finals/mixed";
import { markLocalGuestDataPresent } from "@/lib/finals/guest-merge";
import { SiteHeader, type HeaderCourseOption } from "./Shell";
import { ExamFocusContext, type ExamFocusContextValue } from "./CourseShell";
import type { GuestExamTransport } from "./Exam";
import { Notice } from "./Shared";
import { getData, messageFrom, postData, readData } from "./client";
import styles from "./MixedPractice.module.css";

const LazyExam = lazy(() => import("./Exam").then((mod) => ({ default: mod.Exam })));

export type MixedCourseOption = {
  id: string;
  title: string;
  code?: string;
  customOnly: boolean;
  bankCount: number;
};

type GuestDrillBankResponse = {
  revision: string;
  questions: Question[];
};

const POOL_OPTIONS: readonly { id: DrillPool; label: string }[] = [
  { id: "all", label: "All" },
  { id: "unused", label: "Unused" },
  { id: "incorrect", label: "Incorrect" },
  { id: "flagged", label: "Flagged" },
];

const COUNT_PRESETS = [5, 10, 20, 40] as const;
const TIMER_PRESETS = [15, 30, 45, 60] as const;

const MIXED_GUEST_BANKS: GuestBanks = {
  revisions: {},
  load: async () => {
    throw new Error("Mixed attempts use frozen snapshots.");
  },
};

function defaultSelectedCourses(courses: MixedCourseOption[]): string[] {
  const withBank = courses.filter((course) => course.bankCount > 0);
  if (withBank.length >= 2) return [withBank[0].id, withBank[1].id];
  return withBank.map((course) => course.id);
}

function poolLabel(pool: DrillPool): string {
  return POOL_OPTIONS.find((option) => option.id === pool)?.label ?? "All";
}

function withAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (cause) => { signal.removeEventListener("abort", onAbort); reject(cause); },
    );
  });
}

export function MixedPracticeWorkspace({
  userId,
  signedIn,
  showChat,
  owner,
  returnTo,
  courses,
  headerCourses,
  objectives,
  initialAttempt,
  initialQuestion,
  initialView,
}: {
  userId?: string;
  signedIn: boolean;
  showChat: boolean;
  owner: boolean;
  returnTo: string;
  courses: MixedCourseOption[];
  headerCourses: HeaderCourseOption[];
  objectives: Objective[];
  initialAttempt?: string;
  initialQuestion?: string;
  initialView?: string;
}) {
  const [attemptId, setAttemptId] = useState<string | undefined>(initialAttempt);
  const [questionId, setQuestionId] = useState<string | undefined>(initialQuestion);
  const [inExamFocus, setExamFocus] = useState(Boolean(initialAttempt) && initialView !== "review");
  const [attemptState, setAttemptState] = useState<ExamAttemptState>("idle");
  const [metaSlot, setMetaSlot] = useState<HTMLDivElement | null>(null);
  const [statusSlot, setStatusSlot] = useState<HTMLDivElement | null>(null);
  const [progressSlot, setProgressSlot] = useState<HTMLDivElement | null>(null);

  const [selectedCourses, setSelectedCourses] = useState<string[]>(() => defaultSelectedCourses(courses));
  const [pool, setPool] = useState<DrillPool>("all");
  const [count, setCount] = useState<number>(20);
  const [customCountInput, setCustomCountInput] = useState<string>("20");
  const [mode, setMode] = useState<"study" | "exam">("exam");
  const [minutes, setMinutes] = useState<number | undefined>(30);
  const [retryNonce, setRetryNonce] = useState(0);

  const [poolState, setPoolState] = useState<{
    key: string;
    counts: MixedPoolCounts;
    error?: string;
  }>(() => ({
    key: "",
    counts: emptyPoolCounts(),
  }));
  const [perCourseCounts, setPerCourseCounts] = useState<Record<string, number>>(() =>
    Object.fromEntries(courses.map((c) => [c.id, c.bankCount])),
  );
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | undefined>(undefined);

  // Cache guest drill banks per course so unselected courses are never fetched.
  const guestBankCacheRef = useRef<Map<string, Question[]>>(new Map());
  const guestProgressRef = useRef<Record<string, Map<string, DrillQuestionProgress>>>({});

  const selectableCourseIds = useMemo(
    () => courses.filter((course) => course.bankCount > 0).map((course) => course.id),
    [courses],
  );

  const selectedKey = useMemo(
    () => `${selectedCourses.join(",")}|${retryNonce}`,
    [selectedCourses, retryNonce],
  );

  const focusSlotRefs = useMemo(
    () => ({
      meta: setMetaSlot,
      status: setStatusSlot,
      progress: setProgressSlot,
    }),
    [],
  );

  const focusContextValue = useMemo<ExamFocusContextValue>(
    () => ({
      inExamFocus,
      setExamFocus,
      attemptState,
      setAttemptState,
      courseTitle: MIXED_COURSE_TITLE,
      metaSlot,
      statusSlot,
      progressSlot,
    }),
    [inExamFocus, attemptState, metaSlot, statusSlot, progressSlot],
  );

  const openAttempt = useCallback((id: string) => {
    setAttemptId(id);
    setQuestionId(undefined);
    setExamFocus(true);
    const nextUrl = `${courseLink(MIXED_COURSE_ID)}?attempt=${encodeURIComponent(id)}`;
    window.history.pushState(null, "", nextUrl);
    window.scrollTo({ top: 0, behavior: "auto" });
  }, []);

  useEffect(() => {
    const onPopState = () => {
      const params = new URLSearchParams(window.location.search);
      const nextAttempt = params.get("attempt") ?? undefined;
      const nextQuestion = params.get("question") ?? undefined;
      const nextView = params.get("view") ?? undefined;
      setAttemptId(nextAttempt);
      setQuestionId(nextQuestion);
      setExamFocus(Boolean(nextAttempt) && nextView !== "review");
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const loadGuestCourseBank = useCallback(async (courseId: string, signal?: AbortSignal): Promise<Question[]> => {
    const cached = guestBankCacheRef.current.get(courseId);
    if (cached) return cached;
    const response = await fetch(`${courseApi(courseId)}/guest-bank?pool=drills`, {
      cache: "no-store",
      signal,
    });
    const bank = await readData<GuestDrillBankResponse>(response);
    const questions = bank.questions ?? [];
    guestBankCacheRef.current.set(courseId, questions);
    return questions;
  }, []);

  useEffect(() => {
    if (attemptId || selectedCourses.length === 0) return;
    const controller = new AbortController();
    let cancelled = false;

    const load = async () => {
      try {
        if (signedIn) {
          const summary = await getData<MixedDrillPoolResponse>(
            MIXED_COURSE_ID,
            { view: "drill-pool", courses: selectedCourses.join(",") },
            controller.signal,
          );
          if (cancelled) return;
          setPoolState({ key: selectedKey, counts: summary.totals });
          setPerCourseCounts((prev) => {
            const next = { ...prev };
            for (const item of summary.courses) next[item.course] = item.counts.all;
            return next;
          });
        } else {
          const guestStore = await import("@/lib/finals/guest-store");
          const [banks, progressByCourse] = await Promise.all([
            Promise.all(selectedCourses.map(async (id) => [id, await loadGuestCourseBank(id, controller.signal)] as const)),
            guestStore.guestCourseDrillProgress(selectedCourses),
          ]);
          if (cancelled) return;
          guestProgressRef.current = progressByCourse;
          const perCourse = banks.map(([id, questions]) => {
            const entries = deduplicateCoursePoolQuestions(questions, progressByCourse[id]);
            return { id, counts: countPoolEntries(entries) };
          });
          setPoolState({
            key: selectedKey,
            counts: sumPoolCounts(perCourse.map((entry) => entry.counts)),
          });
          setPerCourseCounts((prev) => {
            const next = { ...prev };
            for (const entry of perCourse) next[entry.id] = entry.counts.all;
            return next;
          });
        }
      } catch (cause) {
        if (cancelled || controller.signal.aborted) return;
        setPoolState({ key: selectedKey, counts: emptyPoolCounts(), error: messageFrom(cause) });
      }
    };

    void load();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [attemptId, selectedCourses, selectedKey, signedIn, loadGuestCourseBank]);

  const loadingPool = selectedCourses.length > 0 && poolState.key !== selectedKey;
  const poolCounts = selectedCourses.length === 0 ? emptyPoolCounts() : poolState.counts;
  const error = startError ?? (poolState.key === selectedKey ? poolState.error : undefined);

  const toggleCourse = (courseId: string) => {
    setStartError(undefined);
    setSelectedCourses((current) =>
      current.includes(courseId)
        ? current.filter((id) => id !== courseId)
        : [...current, courseId],
    );
  };

  const selectAllCourses = () => {
    setStartError(undefined);
    setSelectedCourses(selectableCourseIds);
  };

  const clearAllCourses = () => {
    setStartError(undefined);
    setSelectedCourses([]);
  };

  const applyCount = (nextCount: number) => {
    const clamped = Math.max(1, Math.min(40, Math.round(nextCount)));
    setCount(clamped);
    setCustomCountInput(String(clamped));
  };

  const selectedCourseObjects = useMemo(
    () => courses.filter((course) => selectedCourses.includes(course.id)),
    [courses, selectedCourses],
  );

  const availableInPool = poolCounts[pool];
  const effectiveQuestionCount = availableInPool > 0 ? Math.min(count, availableInPool) : 0;
  const needsMoreCourses = selectedCourses.length < 2;
  const canStart = !needsMoreCourses && !loadingPool && !starting && effectiveQuestionCount > 0;

  const startSession = async () => {
    if (!canStart) return;
    setStarting(true);
    setStartError(undefined);
    try {
      if (signedIn) {
        const result = await postData<{ id: string }>(MIXED_COURSE_ID, {
          action: "start",
          courses: selectedCourses,
          pool,
          count: effectiveQuestionCount,
          mode,
          ...(mode === "exam" && minutes ? { minutes } : {}),
        });
        openAttempt(result.id);
      } else {
        markLocalGuestDataPresent();
        const guestStore = await import("@/lib/finals/guest-store");
        const [banks, progressByCourse] = await Promise.all([
          Promise.all(selectedCourses.map(async (id) => ({
            course: id,
            questions: await loadGuestCourseBank(id),
          }))),
          guestStore.guestCourseDrillProgress(selectedCourses),
        ]);
        const buckets = banks.map(({ course, questions }) => ({
          course,
          entries: deduplicateCoursePoolQuestions(questions, progressByCourse[course]),
        }));
        const selectedQuestions = selectBalancedMixedQuestions(buckets, {
          pool,
          count: effectiveQuestionCount,
        });
        if (!selectedQuestions.length) {
          throw new Error("No questions match the selected courses and pool filter.");
        }
        const title = mixedAttemptTitle(pool, selectedCourses.length, mode);
        const attempt = await guestStore.startGuestMixedPractice(title, selectedQuestions, {
          mode,
          minutes: mode === "exam" ? minutes : undefined,
        });
        openAttempt(attempt.id);
      }
    } catch (cause) {
      setStartError(messageFrom(cause));
    } finally {
      setStarting(false);
    }
  };

  const guestTransport = useMemo<GuestExamTransport | undefined>(() => {
    if (signedIn || !attemptId) return undefined;
    return {
      load: async () => {
        const guestStore = await import("@/lib/finals/guest-store");
        const attempt = await guestStore.getGuestAttempt(MIXED_COURSE_ID, attemptId, objectives, MIXED_GUEST_BANKS);
        if (!attempt) throw new Error("This saved mixed practice session is unavailable in this browser.");
        return attempt;
      },
      mutate: async (body: Record<string, unknown>, signal?: AbortSignal) => {
        const guestStore = await import("@/lib/finals/guest-store");
        const qid = typeof body.qid === "string" ? body.qid : undefined;
        const attempt = await withAbortSignal(
          guestStore.updateGuestAttempt(MIXED_COURSE_ID, attemptId, {
            qid,
            ...(body.answer !== undefined ? { answer: body.answer as Attempt["answers"][string] } : {}),
            ...(typeof body.flagged === "boolean" ? { flagged: body.flagged } : {}),
            ...(typeof body.cursor === "number" ? { cursor: body.cursor } : {}),
            ...(body.check === true ? { check: true } : {}),
            ...(body.action === "submit" ? { submit: true } : {}),
            ...(body.finalSync === true ? { finalSync: true } : {}),
          }, objectives),
          signal,
        );
        if (!attempt) throw new Error("This saved mixed practice session is unavailable in this browser.");
        return attempt;
      },
      retryMissed: async () => {
        const guestStore = await import("@/lib/finals/guest-store");
        const current = await guestStore.getGuestAttempt(MIXED_COURSE_ID, attemptId, objectives, MIXED_GUEST_BANKS);
        if (!current) throw new Error("This saved mixed practice session is unavailable in this browser.");
        const missedReviews: QuestionReview[] = Object.values(current.feedback).filter((item) => !item.correct);
        if (!missedReviews.length) throw new Error("No missed questions to retry.");
        const sourceCourses = [
          ...new Set(
            missedReviews
              .map((item) => item.sourceCourse)
              .filter((courseId): courseId is string => Boolean(courseId)),
          ),
        ];
        const bankEntries = await Promise.all(
          sourceCourses.map(async (courseId) => [courseId, await loadGuestCourseBank(courseId)] as const),
        );
        const bankByCourse = new Map(bankEntries);
        const retryQuestions: Question[] = [];
        for (const rev of missedReviews) {
          const courseId = rev.sourceCourse;
          if (!courseId) continue;
          const rawId = rev.id.startsWith(`${courseId}::`) ? rev.id.slice(courseId.length + 2) : rev.id;
          const found = bankByCourse.get(courseId)?.find((q) => q.id === rawId);
          if (found) {
            retryQuestions.push({
              ...found,
              id: rev.id,
              number: retryQuestions.length + 1,
              sourceCourse: courseId,
              ...(rawId !== rev.id ? { sourceQuestionId: rawId } : {}),
            });
          }
        }
        if (!retryQuestions.length) throw new Error("No missed questions could be reloaded.");
        const next = await guestStore.startGuestMixedPractice(
          `Mixed retry (${retryQuestions.length} missed)`,
          retryQuestions,
          { mode: "study" },
        );
        openAttempt(next.id);
      },
      reportQuestion: async () => {
        throw new Error("Question reports are available inside individual courses.");
      },
    };
  }, [signedIn, attemptId, objectives, loadGuestCourseBank, openAttempt]);

  const startButtonLabel = starting
    ? "Starting session…"
    : mode === "exam"
      ? `Start timed exam (${effectiveQuestionCount || count} ${(effectiveQuestionCount || count) === 1 ? "question" : "questions"})`
      : `Start study session (${effectiveQuestionCount || count} ${(effectiveQuestionCount || count) === 1 ? "question" : "questions"})`;

  const selectedCourseNames = selectedCourseObjects.map((course) => course.title).join(", ");

  return (
    <ExamFocusContext value={focusContextValue}>
      <SiteHeader
        signedIn={signedIn}
        showChat={showChat}
        returnTo={returnTo}
        owner={owner}
        courses={headerCourses}
        focus={attemptId && inExamFocus ? { label: MIXED_COURSE_TITLE, href: courseLink(MIXED_COURSE_ID) } : undefined}
        focusSlotRefs={attemptId && inExamFocus ? focusSlotRefs : undefined}
      />

      {attemptId ? (
        <main className={"frame course-page" + (inExamFocus ? " focus-page" : "")} id="main-content">
          {!inExamFocus && (
            <div className={styles.page}>
              <a className={styles.backLink} href={courseLink(MIXED_COURSE_ID)}>
                <ArrowLeft size={15} aria-hidden="true" />
                Back to mixed practice builder
              </a>
            </div>
          )}
          <Suspense fallback={<div className={styles.page}><p className={styles.subtitle}>Loading mixed practice session…</p></div>}>
            <LazyExam
              key={attemptId}
              userId={userId}
              course={MIXED_COURSE_ID}
              id={attemptId}
              initialQuestion={questionId}
              formulaPages={{}}
              hasCatalogDrills={false}
              hasDrills={false}
              hasPremade={false}
              guestTransport={guestTransport}
            />
          </Suspense>
        </main>
      ) : (
        <main className={`frame ${styles.page}`} id="main-content">
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- Document navigation on Vinext router. */}
          <a className={styles.backLink} href="/">
            <ArrowLeft size={15} aria-hidden="true" />
            All courses
          </a>

          <header className={styles.header}>
            <h1 className={styles.title}>{MIXED_COURSE_TITLE}</h1>
            <p className={styles.subtitle}>
              Combine questions across multiple courses into one practice session.
            </p>
          </header>

          <div className={styles.grid}>
            <section className={styles.card} aria-label="Mixed practice configuration">
              <div className={styles.section}>
                <div className={styles.sectionHeader}>
                  <h2 className={styles.sectionLabel}>Courses</h2>
                  <div className={styles.bulkActions}>
                    <button
                      type="button"
                      className={styles.bulkButton}
                      onClick={selectAllCourses}
                      disabled={selectedCourses.length === selectableCourseIds.length}
                    >
                      Select all
                    </button>
                    <button
                      type="button"
                      className={styles.bulkButton}
                      onClick={clearAllCourses}
                      disabled={selectedCourses.length === 0}
                    >
                      Clear all
                    </button>
                  </div>
                </div>

                <div className={styles.courseList} role="group" aria-label="Active courses">
                  {courses.map((course) => {
                    const checked = selectedCourses.includes(course.id);
                    const liveCount = perCourseCounts[course.id] ?? course.bankCount;
                    const disabled = course.bankCount === 0;
                    const metaLabel = disabled
                      ? course.customOnly
                        ? "Custom exams only"
                        : "0 questions"
                      : `${liveCount} ${liveCount === 1 ? "question" : "questions"}`;

                    return (
                      <label
                        key={course.id}
                        className={[
                          styles.courseRow,
                          checked ? styles.courseRowSelected : "",
                          disabled ? styles.courseRowDisabled : "",
                        ].filter(Boolean).join(" ")}
                      >
                        <span className={styles.courseMain}>
                          <input
                            type="checkbox"
                            className={styles.checkbox}
                            checked={checked}
                            disabled={disabled}
                            onChange={() => toggleCourse(course.id)}
                          />
                          <span className={styles.courseCopy}>
                            <span className={styles.courseTitle}>{course.title}</span>
                            {course.code && <span className={styles.courseCode}>{course.code}</span>}
                          </span>
                        </span>
                        <span className={styles.courseMeta}>{metaLabel}</span>
                      </label>
                    );
                  })}
                </div>

                {needsMoreCourses && (
                  <p className={styles.helperWarning} role="status">
                    Select at least 2 courses to build a mixed session.
                  </p>
                )}
              </div>

              <div className={styles.section}>
                <h2 className={styles.sectionLabel}>Question pool</h2>
                <div className={styles.chipRow} role="radiogroup" aria-label="Question pool">
                  {POOL_OPTIONS.map((option) => {
                    const active = pool === option.id;
                    const optionCount = poolCounts[option.id];
                    return (
                      <button
                        key={option.id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        className={`${styles.chip} ${active ? styles.chipActive : ""}`}
                        onClick={() => setPool(option.id)}
                      >
                        <span>{option.label}</span>
                        <span className={styles.chipCount}>
                          {loadingPool ? "…" : optionCount}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className={styles.section}>
                <h2 className={styles.sectionLabel}>Question count</h2>
                <div className={styles.countRow}>
                  {COUNT_PRESETS.map((preset) => {
                    const active = count === preset;
                    return (
                      <button
                        key={preset}
                        type="button"
                        aria-pressed={active}
                        className={`${styles.chip} ${styles.countChip} ${active ? styles.chipActive : ""}`}
                        onClick={() => applyCount(preset)}
                      >
                        {preset}
                      </button>
                    );
                  })}
                  <label className={styles.customCountWrap}>
                    <span className={styles.customCountLabel}>Custom</span>
                    <input
                      type="number"
                      min={1}
                      max={40}
                      inputMode="numeric"
                      aria-label="Custom question count"
                      className={styles.customCountInput}
                      value={customCountInput}
                      onChange={(event) => {
                        const raw = event.target.value;
                        setCustomCountInput(raw);
                        const parsed = Number.parseInt(raw, 10);
                        if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 40) {
                          setCount(parsed);
                        }
                      }}
                      onBlur={() => {
                        const parsed = Number.parseInt(customCountInput, 10);
                        if (Number.isFinite(parsed)) applyCount(parsed);
                        else setCustomCountInput(String(count));
                      }}
                    />
                  </label>
                </div>
                {!loadingPool && !needsMoreCourses && availableInPool > 0 && count > availableInPool && (
                  <p className={styles.helperText}>
                    Selected pool has {availableInPool} {availableInPool === 1 ? "question" : "questions"} available — your session will include {availableInPool}.
                  </p>
                )}
                {!loadingPool && !error && !needsMoreCourses && availableInPool === 0 && (
                  <p className={styles.helperWarning}>
                    No {poolLabel(pool).toLowerCase()} questions found in the selected courses. Choose another pool or add more courses.
                  </p>
                )}
              </div>

              <div className={styles.section}>
                <h2 className={styles.sectionLabel}>Mode</h2>
                <div className={styles.modeGroup} role="radiogroup" aria-label="Practice mode">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={mode === "study"}
                    className={`${styles.modeButton} ${mode === "study" ? styles.modeButtonActive : ""}`}
                    onClick={() => setMode("study")}
                  >
                    Study · immediate rationale
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={mode === "exam"}
                    className={`${styles.modeButton} ${mode === "exam" ? styles.modeButtonActive : ""}`}
                    onClick={() => {
                      setMode("exam");
                      if (minutes === undefined) setMinutes(30);
                    }}
                  >
                    Timed exam
                  </button>
                </div>

                {mode === "exam" && (
                  <div className={styles.timerRow} role="group" aria-label="Time limit">
                    <span className={styles.timerLabel}>Time limit:</span>
                    {TIMER_PRESETS.map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        aria-pressed={minutes === preset}
                        className={`${styles.timerPill} ${minutes === preset ? styles.timerPillActive : ""}`}
                        onClick={() => setMinutes(preset)}
                      >
                        {preset} min
                      </button>
                    ))}
                    <button
                      type="button"
                      aria-pressed={minutes === undefined}
                      className={`${styles.timerPill} ${minutes === undefined ? styles.timerPillActive : ""}`}
                      onClick={() => setMinutes(undefined)}
                    >
                      Untimed
                    </button>
                  </div>
                )}
              </div>
            </section>

            <aside className={`${styles.card} ${styles.summaryCard}`} aria-labelledby="mixed-summary-title">
              <h2 id="mixed-summary-title" className={styles.summaryTitle}>Session summary</h2>

              <dl className={styles.summaryList}>
                <div className={styles.summaryItem}>
                  <dt className={styles.summaryTerm}>Selected courses</dt>
                  <dd className={styles.summaryValue}>
                    {selectedCourseObjects.length > 0 ? (
                      <>
                        {selectedCourseNames}{" "}
                        <span className={styles.summarySubtle}>(balanced mix)</span>
                      </>
                    ) : (
                      <span className={styles.summarySubtle}>None selected</span>
                    )}
                  </dd>
                </div>

                <div className={styles.summaryItem}>
                  <dt className={styles.summaryTerm}>Pool</dt>
                  <dd className={styles.summaryValue}>
                    {poolLabel(pool)} · {loadingPool ? "Loading…" : `${availableInPool} available`}
                  </dd>
                </div>

                <div className={styles.summaryItem}>
                  <dt className={styles.summaryTerm}>Length</dt>
                  <dd className={styles.summaryValue}>
                    {effectiveQuestionCount || count}{" "}
                    {(effectiveQuestionCount || count) === 1 ? "question" : "questions"} ·{" "}
                    {mode === "study"
                      ? "immediate rationale"
                      : minutes
                        ? `${minutes} min timed`
                        : "untimed exam"}
                  </dd>
                </div>
              </dl>

              <div className={styles.callout}>
                <Info size={16} className={styles.calloutIcon} aria-hidden="true" />
                <span>
                  Citations open each question&apos;s source course PDF. Review progress syncs back to each course.
                </span>
              </div>

              <button
                type="button"
                className={`button primary ${styles.startButton}`}
                disabled={!canStart}
                onClick={() => void startSession()}
              >
                {startButtonLabel}
              </button>

              {error && (
                <div className={styles.errorBox}>
                  <Notice error>
                    <p>{error}</p>
                    <button
                      type="button"
                      className="button secondary"
                      onClick={() => {
                        setStartError(undefined);
                        setRetryNonce((n) => n + 1);
                      }}
                    >
                      Try again
                    </button>
                  </Notice>
                </div>
              )}
            </aside>
          </div>
        </main>
      )}
    </ExamFocusContext>
  );
}
