"use client";

import { Fragment, type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { BookOpen, ClipboardList, Ellipsis, Files, Layers, List, MessageCircle, Monitor, RotateCcwClock, Sparkles, Zap } from "lucide-react";
import { courseLink } from "@/lib/finals/links";
import { isMixedCourse, MIXED_COURSE_ID, MIXED_COURSE_TITLE } from "@/lib/finals/mixed";
import {
  COURSE_VIEW_KEY,
  formatCourseViewCookie,
  parseCourseView,
  type CourseView,
} from "@/lib/finals/course-view";
import {
  buildTodayStudySummary,
  formatExamCountdownBadge,
  localIsoDate,
  todayStudyChipsLabel,
} from "@/lib/finals/today-study";
import type { AttemptSummary, CourseReadiness, CourseStudySummary } from "@/lib/finals/types";
import { useAnchoredPopover } from "@/hooks/use-anchored-popover";
import { TimeRemaining } from "./TimeRemaining";
import { readGuestStudySummary } from "./useStudy";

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

const shortcuts = [
  ["Premade exams", "?tool=premade", ClipboardList],
  ["AI exams", "?tool=ai", Sparkles],
  ["Quick drills", "?tool=drills", Zap],
  ["Review", "?view=review", RotateCcwClock],
  ["Tutor", "?view=tutor", MessageCircle],
  ["Materials", "?view=materials", Files],
] as const;

function writeCourseViewCookie(view: CourseView) {
  try {
    const secure = typeof window !== "undefined" && window.location.protocol === "https:";
    document.cookie = formatCourseViewCookie(view, secure);
  } catch {}
}

function ReadinessLine({
  courseId,
  courseTitle,
  entry,
  dueCards = 0,
  examDays,
  readinessKnown = true,
  studyKnown = true,
  inline = false,
}: {
  courseId: string;
  courseTitle: string;
  entry?: CourseReadiness;
  dueCards?: number;
  examDays?: number | null;
  readinessKnown?: boolean;
  studyKnown?: boolean;
  inline?: boolean;
}) {
  const examBadge = formatExamCountdownBadge(examDays);
  const dueReviews = Math.max(0, entry?.due ?? 0);
  const safeDueCards = Math.max(0, dueCards);
  const hasDue = dueReviews > 0;
  const hasDueCards = safeDueCards > 0;
  const hasScore = Boolean(entry && entry.latestPercent !== null);
  if (!examBadge && !hasDue && !hasDueCards && !hasScore) {
    if (inline || !readinessKnown || !studyKnown) return null;
    return (
      <div className="book-readiness">
        <span className="book-readiness-empty">No reviews due</span>
      </div>
    );
  }
  const baseHref = courseLink(courseId);
  const parts: ReactNode[] = [];
  if (examBadge) {
    parts.push(<span key="exam" className="book-readiness-exam">{examBadge}</span>);
  }
  if (hasDue) {
    parts.push(
      <a
        key="due"
        className="book-readiness-link book-readiness-due"
        href={baseHref + "?view=review&filter=due"}
        aria-label={`${dueReviews} due — ${courseTitle} review`}
      >
        {dueReviews} due
      </a>,
    );
  }
  if (hasDueCards) {
    const cardLabel = `${safeDueCards} ${safeDueCards === 1 ? "card" : "cards"}`;
    parts.push(
      <a
        key="cards"
        className="book-readiness-link book-readiness-due"
        href={baseHref + "?view=review&section=desk"}
        aria-label={`${cardLabel} due — ${courseTitle} study desk`}
      >
        {cardLabel}
      </a>,
    );
  }
  if (hasScore && entry && entry.latestPercent !== null) {
    parts.push(
      <a
        key="score"
        className="book-readiness-link book-readiness-score"
        href={baseHref + "?view=review&section=history"}
        aria-label={`${entry.latestPercent}% latest — ${courseTitle} review history`}
      >
        {entry.latestPercent}% latest
      </a>,
    );
  }
  return (
    <div className={inline ? "book-readiness book-readiness-inline" : "book-readiness"}>
      {parts.map((part, index) => (
        <Fragment key={index}>
          {index > 0 && <span className="book-readiness-sep" aria-hidden="true">·</span>}
          {part}
        </Fragment>
      ))}
    </div>
  );
}

function StudyTools({ book, list }: { book: Book; list: boolean }) {
  const { id, triggerRef, popoverRef, open, close } = useAnchoredPopover({
    itemSelector: "a.app-popover-item",
  });
  const label = "Study tools for " + book.title;
  const visible = list ? "Study tools" : `${book.exams} exams · ${book.documents} PDFs`;
  const accessible = list ? label : `${visible}, study tools for ${book.title}`;
  return <>
    <button type="button" className="book-tools" ref={triggerRef} popoverTarget={id}
      aria-controls={id} title={label} aria-expanded={open}>
      <span aria-hidden="true">{visible}</span>
      <span className="sr-only">{accessible}</span>
      <Ellipsis size={20} aria-hidden />
    </button>
    <div ref={popoverRef} id={id} popover="auto" className="app-popover app-popover-menu book-menu"
      data-align="end" aria-label={label} role="group">
      <div className="app-popover-heading">{book.title}</div>
      {shortcuts.map(([title, query, Icon]) => (
        <a className="app-popover-item" key={query} href={courseLink(book.id) + (query === "?view=tutor" && book.customOnly ? "?view=ask" : query)} onClick={close}>
          <Icon size={17} aria-hidden />{title}
        </a>
      ))}
    </div>
  </>;
}

export function Bookshelf({
  courses,
  signedIn,
  resume,
  recent,
  readiness = {},
  study = {},
  readinessKnown = true,
  initialToday = "",
  initialView = null,
}: {
  courses: Book[];
  signedIn: boolean;
  resume: Resume | null;
  recent: { course: string; id: string; title: string } | null;
  readiness?: Record<string, CourseReadiness>;
  study?: Record<string, CourseStudySummary>;
  readinessKnown?: boolean;
  initialToday?: string;
  initialView?: CourseView | null;
}) {
  const [result, setResult] = useState(recent);
  const [list, setList] = useState(initialView === "list");
  const [failedCovers, setFailedCovers] = useState<Set<string>>(() => new Set());
  const [local, setLocal] = useState<Resume | null>(null);
  const [guestReadiness, setGuestReadiness] = useState<Record<string, CourseReadiness>>({});
  const [guestReadinessLoaded, setGuestReadinessLoaded] = useState(false);
  const [guestStudy, setGuestStudy] = useState<Record<string, CourseStudySummary>>({});
  const [guestStudyLoaded, setGuestStudyLoaded] = useState(signedIn);
  const [todayIso, setTodayIso] = useState(initialToday);

  const markCoverFailed = useCallback((id: string) => {
    setFailedCovers((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setTodayIso(localIsoDate(Date.now()));
      if (initialView !== null) return;
      try {
        const stored = parseCourseView(localStorage.getItem(COURSE_VIEW_KEY));
        if (stored) {
          setList(stored === "list");
          writeCourseViewCookie(stored);
        }
      } catch {}
    }, 0);
    return () => window.clearTimeout(timer);
  }, [initialView]);

  useEffect(() => {
    if (signedIn) return;
    let active = true;
    const ids = courses.map(({ id }) => id);
    const refresh = async () => {
      readGuestStudySummary(ids).then((records) => {
        if (active) {
          setGuestStudy(records);
          setGuestStudyLoaded(true);
        }
      }).catch(() => {
        if (active) {
          setGuestStudy({});
          setGuestStudyLoaded(true);
        }
      });
      let store: typeof import("@/lib/finals/guest-store");
      try {
        store = await import("@/lib/finals/guest-store");
      } catch {
        if (active) {
          setResult(null);
          setLocal(null);
          setGuestReadiness({});
        }
        return;
      }
      if (!active) return;
      const attemptIds = [...ids, MIXED_COURSE_ID];
      store.latestGuestResult(attemptIds).then((record) => {
        if (active) setResult(record);
      }).catch(() => { if (active) setResult(null); });
      store.latestGuestPractice(attemptIds).then((record) => {
        if (active) setLocal(record);
      }).catch(() => { if (active) setLocal(null); });
      store.guestCourseReadiness(ids).then((records) => {
        if (active) {
          setGuestReadiness(records);
          setGuestReadinessLoaded(true);
        }
      }).catch(() => { if (active) setGuestReadinessLoaded(false); });
    };
    const handleRefresh = () => { void refresh(); };
    handleRefresh();
    window.addEventListener("pageshow", handleRefresh);
    window.addEventListener("focus", handleRefresh);
    return () => {
      active = false;
      window.removeEventListener("pageshow", handleRefresh);
      window.removeEventListener("focus", handleRefresh);
    };
  }, [courses, signedIn]);

  function switchView() {
    const nextView: CourseView = list ? "books" : "list";
    setList(nextView === "list");
    try { localStorage.setItem(COURSE_VIEW_KEY, nextView); } catch {}
    writeCourseViewCookie(nextView);
  }

  const last = signedIn ? recent : result;
  const lastIsMixed = Boolean(last && isMixedCourse(last.course));
  const lastCourse = lastIsMixed
    ? { id: MIXED_COURSE_ID, title: MIXED_COURSE_TITLE }
    : courses.find(({ id }) => id === last?.course);
  const current = signedIn ? resume : local;
  const currentIsMixed = Boolean(current && isMixedCourse(current.course));
  const course = currentIsMixed
    ? { id: MIXED_COURSE_ID, title: MIXED_COURSE_TITLE }
    : courses.find(({ id }) => id === current?.course);
  const attempt = current?.attempt;
  const activeReadiness = signedIn ? readiness : guestReadiness;
  const activeReadinessKnown = signedIn ? readinessKnown : guestReadinessLoaded;
  const activeStudy = signedIn ? study : guestStudy;
  const activeStudyKnown = signedIn ? readinessKnown : guestStudyLoaded;
  const todayStudy = useMemo(
    () => buildTodayStudySummary(courses, activeReadiness, activeStudy, todayIso),
    [courses, activeReadiness, activeStudy, todayIso],
  );
  const hasActiveAttempt = Boolean(current && course && attempt);
  const showTodayStudy = signedIn || guestStudyLoaded;
  const ViewIcon = list ? BookOpen : List;
  const action = list ? "Show book covers" : "Show course list and counts";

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
        <a
          className="button primary resume-action"
          href={
            currentIsMixed
              ? courseLink(MIXED_COURSE_ID) + "?attempt=" + encodeURIComponent(attempt.id)
              : courseLink(course.id) + "?view=practice&attempt=" + encodeURIComponent(attempt.id)
          }
        >
          Resume
        </a>
      </section>
    )}
    {last && lastCourse && <a className="last-result"
      href={
        lastIsMixed
          ? courseLink(MIXED_COURSE_ID) + "?view=review&attempt=" + encodeURIComponent(last.id)
          : courseLink(last.course) + "?view=review&section=history&result=all&attempt=" + encodeURIComponent(last.id)
      }>
      <RotateCcwClock size={17} aria-hidden /><span>Latest results</span>
      <strong>{lastCourse.title} · {last.title}</strong>
    </a>}
    {showTodayStudy && (
      <section className="today-study" aria-labelledby="today-study-title">
        <div className="today-study-copy">
          <p className="today-study-label">Today&apos;s study</p>
          <div className="today-study-headline-row">
            <h2 id="today-study-title" className="today-study-title">{todayStudy.headline}</h2>
            <p className="today-study-meta">{todayStudy.subtitle}</p>
          </div>
        </div>
        {todayStudy.shortcuts.length > 0 && (
          <div className="today-study-chips" aria-label={todayStudyChipsLabel(todayStudy.shortcuts)}>
            {todayStudy.shortcuts.map((shortcut) => (
              <a key={`${shortcut.kind}:${shortcut.id}`} className="today-study-chip" href={shortcut.href}>
                {shortcut.label}
              </a>
            ))}
          </div>
        )}
        {(todayStudy.primaryHref && todayStudy.primaryLabel) ||
        (todayStudy.reviewAllCardsHref && todayStudy.reviewAllCardsLabel) ? (
          <div className="today-study-actions">
            {todayStudy.reviewAllCardsHref && todayStudy.reviewAllCardsLabel && (
              <a
                className="button secondary today-study-action"
                href={todayStudy.reviewAllCardsHref}
              >
                {todayStudy.reviewAllCardsLabel}
              </a>
            )}
            {todayStudy.primaryHref && todayStudy.primaryLabel && (
              <a
                className={hasActiveAttempt ? "button secondary today-study-action" : "button primary today-study-action"}
                href={todayStudy.primaryHref}
              >
                {todayStudy.primaryLabel}
              </a>
            )}
          </div>
        ) : null}
      </section>
    )}
    <div className="shelf-heading">
      <h2 id="courses-title">Courses</h2>
      <div className="shelf-heading-actions">
        <a className="text-link notebook-link" href="/practice/mixed"><Layers size={17} aria-hidden /> Mixed practice</a>
        <a className="text-link notebook-link" href="/notebooks"><BookOpen size={17} aria-hidden /> Gemini Notebooks</a>
        <button type="button" className="theme-trigger shelf-toggle" title={action} aria-label={action} onClick={switchView}>
          <ViewIcon size={18} aria-hidden="true" /><span>{list ? "Covers" : "List"}</span>
        </button>
      </div>
    </div>
    <nav aria-labelledby="courses-title" className={list ? "book-list" : "book-shelf"}>
      {courses.map((book) => {
        const stats = [book.code, book.objectives + " objectives", book.exams + " exams", book.documents + " PDFs"].filter(Boolean).join(" · ");
        const coverFailed = failedCovers.has(book.id);
        const entry = activeReadiness[book.id];
        const examDays = todayStudy.examDaysByCourse[book.id] ?? null;
        return (
          <div key={book.id} className="shelf-entry">
            <a href={courseLink(book.id)} className="book-link" title={book.title + " · " + stats}>
              {/* The typography is printed into each jacket. Keep the accessible title in real text. */}
              {coverFailed ? (
                <span className="book-cover-fallback" data-course={book.id} aria-hidden="true">
                  <span className="book-cover-fallback-title">{book.title}</span>
                  {book.code && <span className="book-cover-fallback-code">{book.code}</span>}
                </span>
              ) : (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  ref={(el) => {
                    if (el && el.complete && el.naturalWidth === 0) markCoverFailed(book.id);
                  }}
                  onError={() => markCoverFailed(book.id)}
                  src={"/finals/books/" + book.id + ".webp"}
                  width="255"
                  height="396"
                  alt=""
                />
              )}
              <span className={list ? "book-description" : "sr-only"}>
                <strong>{book.title}</strong>{" "}
                <span className="book-description-stats">{stats}</span>
              </span>
            </a>
            <ReadinessLine
              courseId={book.id}
              courseTitle={book.title}
              entry={entry}
              dueCards={activeStudy[book.id]?.dueCards ?? 0}
              examDays={examDays}
              readinessKnown={activeReadinessKnown}
              studyKnown={activeStudyKnown}
              inline={list}
            />
            <StudyTools book={book} list={list} />
          </div>
        );
      })}
    </nav>
    {!signedIn && <p className="library-storage"><Monitor size={17} aria-hidden />
      <span>Guest exam progress stays in this browser. Sign in to study across devices.</span>
    </p>}
  </>;
}
