"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  BookOpen, List, History, Ellipsis, ClipboardList, MessageCircle,
  Sparkles, Zap, Files, Monitor, CalendarClock, ArrowRight, X,
} from "lucide-react";
import { accountSignInPath } from "@/lib/account-links";
import { courseLink } from "@/lib/finals/links";
import { guestDueReviewSummary, latestGuestPractice, latestGuestResult } from "@/lib/finals/guest-store";
import {
  diagnosticDrillHref,
  formatExamCountdown,
  reviewQueueHref,
  summarizeTodayStudy,
  type TodayStudySummary,
} from "@/lib/finals/today-study";
import type { AttemptSummary } from "@/lib/finals/types";
import { useAnchoredMenu } from "@/hooks/use-anchored-menu";
import { TimeRemaining } from "./TimeRemaining";
import { SrOnly } from "@/components/ui/sr-only";
import { guestStudyItemsSummary } from "./useStudy";

type Book = {
  id: string;
  title: string;
  code?: string;
  customOnly?: boolean;
  exams: number;
  documents: number;
  objectives: number;
};
type Resume = { course: string; attempt: AttemptSummary; serverTime: number };
const viewKey = "p2-finals-course-view";
const firstRunDismissKey = "p2-finals-first-run-dismissed";

const shortcuts = [
  ["Premade exams", "?tool=premade", ClipboardList],
  ["AI exams", "?tool=ai", Sparkles],
  ["Quick drills", "?tool=drills", Zap],
  ["Review", "?view=review", History],
  ["Tutor", "?view=tutor", MessageCircle],
  ["Materials", "?view=materials", Files],
] as const;

function BookCover({
  book,
  failed,
  list,
  onError,
}: {
  book: Book;
  failed: boolean;
  list: boolean;
  onError: (id: string) => void;
}) {
  const imgRef = useRef<HTMLImageElement>(null);

  useEffect(() => {
    if (!failed && imgRef.current?.complete && imgRef.current.naturalWidth === 0) {
      onError(book.id);
    }
  }, [book.id, failed, onError]);

  return (
    <span className="book-cover-frame">
      {failed ? (
        <span className="book-cover-fallback" aria-hidden="true">
          <span className="book-spine-code course-code">{book.code ?? "Course"}</span>
          {!list && <span className="book-spine-title">{book.title}</span>}
        </span>
      ) : (
        /* The typography is printed into each jacket. Keep the accessible title in real text. */
        /* eslint-disable-next-line @next/next/no-img-element */
        <img
          ref={imgRef}
          onError={() => onError(book.id)}
          src={"/finals/books/" + book.id + ".webp"}
          width="255"
          height="396"
          alt=""
        />
      )}
    </span>
  );
}

function StudyTools({ book, list }: { book: Book; list: boolean }) {
  const { id, triggerRef, popoverRef, open, close, onKeyDown } = useAnchoredMenu();
  const label = "Study tools for " + book.title;
  return <>
    <button type="button" className="book-tools" ref={triggerRef} popoverTarget={id}
      title={label} aria-expanded={open}>
      <span>{list ? "Study tools" : `${book.exams} exams · ${book.documents} PDFs`}</span>
      <SrOnly>{list ? ` for ${book.title}` : `, Study tools for ${book.title}`}</SrOnly>
      <Ellipsis size={20} aria-hidden />
    </button>
    <div ref={popoverRef} id={id} popover="auto" className="app-popover app-popover-menu book-menu"
      data-align="end" aria-label={label} role="group" onKeyDown={onKeyDown}>
      <div className="app-popover-heading">{book.title}</div>
      {shortcuts.map(([title, query, Icon]) => (
        <a className="app-popover-item" key={query} href={courseLink(book.id) + (query === "?view=tutor" && book.customOnly ? "?view=ask" : query)} onClick={close}>
          <Icon size={17} aria-hidden />{title}
        </a>
      ))}
    </div>
  </>;
}

export function Bookshelf({ courses, signedIn, resume, recent, studySummary = null, initialList = false }: {
  courses: Book[];
  signedIn: boolean;
  resume: Resume | null;
  recent: { course: string; id: string; title: string } | null;
  studySummary?: TodayStudySummary | null;
  initialList?: boolean;
}) {
  const [result, setResult] = useState(recent);
  const [list, setList] = useState(initialList);
  const [failedCovers, setFailedCovers] = useState<Set<string>>(() => new Set());
  const [local, setLocal] = useState<Resume | null>(null);
  const [localStudy, setLocalStudy] = useState<TodayStudySummary | null>(null);
  const [dismissedFirstRun, setDismissedFirstRun] = useState(false);
  const [quickCourseId, setQuickCourseId] = useState(courses[0]?.id ?? "");

  const handleCoverError = useCallback((id: string) => {
    setFailedCovers((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        const stored = localStorage.getItem(viewKey);
        if (stored === "list" || stored === "books") setList(stored === "list");
        setDismissedFirstRun(localStorage.getItem(firstRunDismissKey) === "1");
      } catch {}
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (signedIn) return;
    let active = true;
    const courseIds = courses.map(({ id }) => id);
    const refresh = () => {
      const now = Date.now();
      latestGuestResult(courseIds).then((record) => {
        if (active) setResult(record);
      }).catch(() => { if (active) setResult(null); });
      latestGuestPractice(courseIds).then((record) => {
        if (active) setLocal(record);
      }).catch(() => { if (active) setLocal(null); });
      Promise.all([
        guestDueReviewSummary(courseIds, now).catch(() => ({ byCourse: {} as Record<string, number>, hasAttempts: false })),
        guestStudyItemsSummary(courseIds, now).catch(() => ({} as Record<string, { dueCards: number; examDate?: string }>)),
      ]).then(([dueReview, studyItems]) => {
        if (!active) return;
        setLocalStudy({
          courses: courseIds.map((courseId) => ({
            course: courseId,
            dueQuestions: dueReview.byCourse[courseId] ?? 0,
            dueCards: studyItems[courseId]?.dueCards ?? 0,
            ...(studyItems[courseId]?.examDate ? { examDate: studyItems[courseId].examDate } : {}),
          })),
          hasAttempts: dueReview.hasAttempts,
          generatedAt: now,
        });
      }).catch(() => {
        if (active) setLocalStudy(null);
      });
    };
    refresh();
    window.addEventListener("pageshow", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.removeEventListener("pageshow", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [courses, signedIn]);

  function switchView() {
    const next = !list;
    setList(next);
    const value = next ? "list" : "books";
    document.cookie = `${viewKey}=${value}; Path=/; Max-Age=31536000; SameSite=Lax`;
    try { localStorage.setItem(viewKey, value); } catch {}
  }

  function dismissFirstRun() {
    setDismissedFirstRun(true);
    try { localStorage.setItem(firstRunDismissKey, "1"); } catch {}
  }

  const last = signedIn ? recent : result;
  const lastCourse = courses.find(({ id }) => id === last?.course);
  const current = signedIn ? resume : local;
  const course = courses.find(({ id }) => id === current?.course);
  const attempt = current?.attempt;
  const ViewIcon = list ? BookOpen : List;
  const action = list ? "Show book covers" : "Show course list and counts";

  const rawSummary = signedIn ? studySummary : localStudy;
  const effectiveSummary: TodayStudySummary = {
    courses: rawSummary?.courses ?? [],
    hasAttempts: Boolean(rawSummary?.hasAttempts || current || last),
    generatedAt: rawSummary?.generatedAt ?? 0,
  };
  const today = summarizeTodayStudy(effectiveSummary, courses, effectiveSummary.generatedAt);
  const pickedCourse = courses.find(({ id }) => id === quickCourseId) ?? courses[0];
  const hasContinueBanner = Boolean(current && course && attempt);

  const dueBreakdown =
    today.totalDueQuestions > 0 && today.totalDueCards > 0
      ? `${today.totalDueQuestions} question${today.totalDueQuestions === 1 ? "" : "s"} · ${today.totalDueCards} card${today.totalDueCards === 1 ? "" : "s"}`
      : today.totalDueQuestions > 0
        ? `${today.dueCourseCount} course${today.dueCourseCount === 1 ? "" : "s"}`
        : today.totalDueCards > 0
          ? `${today.totalDueCards} review card${today.totalDueCards === 1 ? "" : "s"}`
          : "All caught up";

  return <>
    {current && course && attempt && (
      <section className="continue-study" aria-labelledby="resume-title">
        <div>
          <p className="resume-label">Continue studying</p>
          <h2 id="resume-title">{course.title} · {attempt.title}</h2>
          <div className="progress-track" aria-hidden="true">
            <div className="progress-fill" style={{ width: Math.min(100, 100 * attempt.answered / Math.max(1, attempt.total)) + "%" }} />
          </div>
          <p className="resume-count">
            {attempt.answered} of {attempt.total} answered
            {attempt.deadline && <> · <TimeRemaining deadline={attempt.deadline} serverTime={current.serverTime} /></>}
          </p>
        </div>
        <a className="button primary resume-action" href={courseLink(course.id) + "?view=practice&attempt=" + encodeURIComponent(attempt.id)}>
          Resume
        </a>
      </section>
    )}
    {last && lastCourse && <a className="last-result"
      href={courseLink(last.course) + "?view=practice&section=history&attempt=" + encodeURIComponent(last.id)}>
      <History size={17} aria-hidden /><span>Latest results</span>
      <strong>{lastCourse.title} · {last.title}</strong>
    </a>}
    {!today.isFirstRun && today.urgentCourse && (
      <section className="today-study" aria-labelledby="today-study-title">
        <div className="today-study-main">
          <p className="today-study-eyebrow" id="today-study-title">
            <CalendarClock size={16} aria-hidden />
            <span>Today&apos;s study</span>
          </p>
          <div className="today-study-metrics">
            <span className="today-study-stat">
              <strong className="count">{today.totalDue}</strong>{" "}
              <span>due review{today.totalDue === 1 ? "" : "s"}</span>
              <span className="today-study-detail">({dueBreakdown})</span>
            </span>
            <span className="today-study-sep" aria-hidden="true">·</span>
            {today.nearestExam ? (
              <span className="today-study-stat">
                <strong className="count">{formatExamCountdown(today.nearestExam.days)}</strong>{" "}
                <span>{today.nearestExam.title}</span>
              </span>
            ) : today.passedExam ? (
              <span className="today-study-stat">
                <strong>Exam date passed</strong>{" "}
                <span>{today.passedExam.title}</span>
              </span>
            ) : (
              <span className="today-study-muted">No exam date set</span>
            )}
            {today.totalDue > 0 && today.nearestExam?.course !== today.urgentCourse.course && (
              <>
                <span className="today-study-sep" aria-hidden="true">·</span>
                <span className="today-study-muted">Next: {today.urgentCourse.title}</span>
              </>
            )}
          </div>
        </div>
        <div className="today-study-actions">
          <a
            className={"button today-study-cta " + (hasContinueBanner ? "secondary" : "primary")}
            href={today.urgentCourse.href}
            aria-label={`Open review queue for ${today.urgentCourse.title}`}
          >
            <span>{today.totalDue > 0 ? "Review queue" : "Open study desk"}</span>
            <ArrowRight size={16} aria-hidden />
          </a>
        </div>
      </section>
    )}
    {today.isFirstRun && !dismissedFirstRun && pickedCourse && (
      <section className="today-study today-study-quickstart" aria-labelledby="quickstart-title">
        <div className="today-study-main">
          <div className="today-study-quickstart-head">
            <p className="today-study-eyebrow" id="quickstart-title">
              <Zap size={16} aria-hidden />
              <span>Start studying</span>
            </p>
            <button
              type="button"
              className="today-study-dismiss"
              aria-label="Dismiss quick start"
              title="Dismiss quick start"
              onClick={dismissFirstRun}
            >
              <X size={17} aria-hidden />
            </button>
          </div>
          <p className="today-study-copy">
            Choose a course to run a short diagnostic drill or set an exam date.
          </p>
        </div>
        <div className="today-study-controls">
          <label className="sr-only" htmlFor="quickstart-course">Select a course</label>
          <select
            id="quickstart-course"
            className="today-study-select"
            value={pickedCourse.id}
            onChange={(event) => setQuickCourseId(event.target.value)}
          >
            {courses.map((book) => (
              <option key={book.id} value={book.id}>{book.title}</option>
            ))}
          </select>
          <a
            className={"button today-study-cta " + (hasContinueBanner ? "secondary" : "primary")}
            href={diagnosticDrillHref(pickedCourse)}
          >
            <span>Start diagnostic drill</span>
            <ArrowRight size={16} aria-hidden />
          </a>
          <a
            className="text-link today-study-secondary"
            href={reviewQueueHref(pickedCourse.id)}
          >
            Set exam date
          </a>
        </div>
      </section>
    )}
    <div className="shelf-heading">
      <h1 id="courses-title">Courses</h1>
      <a className="text-link notebook-link" href="/notebooks"><BookOpen size={17} aria-hidden /> Study Notebook</a>
      <button type="button" className="theme-trigger shelf-toggle" title={action} aria-label={action} onClick={switchView}>
        <ViewIcon size={18} aria-hidden="true" /><span>{list ? "Covers" : "List"}</span>
      </button>
    </div>
    <nav aria-labelledby="courses-title" className={list ? "book-list" : "book-shelf"}>
      {courses.map((book) => {
        const counts = `${book.exams} exams · ${book.documents} PDFs · ${book.objectives} objectives`;
        const summary = [book.code, counts].filter(Boolean).join(" · ");
        const failed = failedCovers.has(book.id);
        const description = (
          <span className="book-description">
            {book.code && <span className="course-code">{book.code}</span>}
            <strong className="book-title">{book.title}</strong>
            <span className="book-counts">{counts}</span>
          </span>
        );
        return (
          <div key={book.id} className="shelf-entry" data-course={book.id}>
            {list ? (
              <>
                <a href={courseLink(book.id)} className="book-link" title={book.title + " · " + summary}>
                  <BookCover book={book} failed={failed} list onError={handleCoverError} />
                  {description}
                </a>
                <StudyTools book={book} list />
              </>
            ) : (
              <>
                <a href={courseLink(book.id)} className="book-link" title={book.title + " · " + summary}>
                  <BookCover book={book} failed={failed} list={false} onError={handleCoverError} />
                  <span className="sr-only">{book.title} · {summary}</span>
                </a>
                <div className="book-footer">
                  {description}
                  <StudyTools book={book} list={false} />
                </div>
              </>
            )}
          </div>
        );
      })}
    </nav>
    {!signedIn && (
      <div className="library-storage">
        <Monitor size={17} aria-hidden />
        <span>Guest exam progress stays in this browser. Sign in to study across devices.</span>
        <a className="button secondary small library-storage-signin" href={accountSignInPath("/")} target="_top">
          Sign in
        </a>
      </div>
    )}
  </>;
}
