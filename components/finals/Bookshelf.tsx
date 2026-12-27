"use client";

import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { BookOpen, ClipboardList, Ellipsis, Files, List, MessageCircle, Monitor, RotateCcwClock, Sparkles, Zap } from "lucide-react";
import { courseLink } from "@/lib/finals/links";
import { buildTodayStudySummary, formatExamCountdownBadge, localIsoDate } from "@/lib/finals/today-study";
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
const viewKey = "p2-finals-course-view";

const shortcuts = [
  ["Premade exams", "?tool=premade", ClipboardList],
  ["AI exams", "?tool=ai", Sparkles],
  ["Quick drills", "?tool=drills", Zap],
  ["Review", "?view=review", RotateCcwClock],
  ["Tutor", "?view=tutor", MessageCircle],
  ["Materials", "?view=materials", Files],
] as const;

function ReadinessLine({ entry, examDays, inline = false }: {
  entry?: CourseReadiness;
  examDays?: number | null;
  inline?: boolean;
}) {
  const examBadge = formatExamCountdownBadge(examDays);
  const due = entry?.due ?? 0;
  const latestPercent = entry?.latestPercent ?? null;
  if (!examBadge && due === 0 && latestPercent === null) return null;
  const parts: ReactNode[] = [];
  if (examBadge) {
    parts.push(<span key="exam" className="book-readiness-exam">{examBadge}</span>);
  }
  if (due > 0) {
    parts.push(<span key="due" className="book-readiness-due">{due} due</span>);
  }
  if (latestPercent !== null) {
    parts.push(<span key="score" className="book-readiness-score">{latestPercent}% latest</span>);
  }
  const content = parts.map((part, index) => (
    <span key={index}>
      {index > 0 && <span className="book-readiness-sep" aria-hidden="true"> · </span>}
      {part}
    </span>
  ));
  return inline
    ? <span className="book-readiness book-readiness-inline">{content}</span>
    : <p className="book-readiness">{content}</p>;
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

export function Bookshelf({ courses, signedIn, resume, recent, readiness = {}, study = {}, initialToday = "" }: {
  courses: Book[];
  signedIn: boolean;
  resume: Resume | null;
  recent: { course: string; id: string; title: string } | null;
  readiness?: Record<string, CourseReadiness>;
  study?: Record<string, CourseStudySummary>;
  initialToday?: string;
}) {
  const [result, setResult] = useState(recent);
  const [list, setList] = useState(false);
  const [failedCovers, setFailedCovers] = useState<Set<string>>(() => new Set());
  const [local, setLocal] = useState<Resume | null>(null);
  const [guestReadiness, setGuestReadiness] = useState<Record<string, CourseReadiness>>({});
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
      try { setList(localStorage.getItem(viewKey) === "list"); } catch {}
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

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
      store.latestGuestResult(ids).then((record) => {
        if (active) setResult(record);
      }).catch(() => { if (active) setResult(null); });
      store.latestGuestPractice(ids).then((record) => {
        if (active) setLocal(record);
      }).catch(() => { if (active) setLocal(null); });
      store.guestCourseReadiness(ids).then((records) => {
        if (active) setGuestReadiness(records);
      }).catch(() => { if (active) setGuestReadiness({}); });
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
    setList(!list);
    try { localStorage.setItem(viewKey, list ? "books" : "list"); } catch {}
  }

  const last = signedIn ? recent : result;
  const lastCourse = courses.find(({ id }) => id === last?.course);
  const current = signedIn ? resume : local;
  const course = courses.find(({ id }) => id === current?.course);
  const attempt = current?.attempt;
  const activeReadiness = signedIn ? readiness : guestReadiness;
  const activeStudy = signedIn ? study : guestStudy;
  const todayStudy = useMemo(
    () => buildTodayStudySummary(courses, activeReadiness, activeStudy, todayIso),
    [courses, activeReadiness, activeStudy, todayIso],
  );
  const showTodayStudy = signedIn || guestStudyLoaded;
  const ViewIcon = list ? BookOpen : List;
  const action = list ? "Show book covers" : "Show course list and counts";

  return <>
    <h1 className="sr-only">Study library</h1>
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
      href={courseLink(last.course) + "?view=review&section=history&result=all&attempt=" + encodeURIComponent(last.id)}>
      <RotateCcwClock size={17} aria-hidden /><span>Latest results</span>
      <strong>{lastCourse.title} · {last.title}</strong>
    </a>}
    {showTodayStudy && (
      <section className="today-study" aria-labelledby="today-study-title">
        <div className="today-study-copy">
          <p className="today-study-label">Today&apos;s Study</p>
          <div className="today-study-headline-row">
            <h2 id="today-study-title" className="today-study-title">{todayStudy.headline}</h2>
            <p className="today-study-meta">{todayStudy.subtitle}</p>
          </div>
        </div>
        {todayStudy.shortcuts.length > 0 && (
          <div className="today-study-chips" aria-label="Other upcoming exams">
            {todayStudy.shortcuts.map((shortcut) => (
              <a key={shortcut.id} className="today-study-chip" href={shortcut.href}>
                {shortcut.label}
              </a>
            ))}
          </div>
        )}
        {todayStudy.primaryHref && todayStudy.primaryLabel && (
          <a className="button primary today-study-action" href={todayStudy.primaryHref}>
            {todayStudy.primaryLabel}
          </a>
        )}
      </section>
    )}
    <div className="shelf-heading">
      <h2 id="courses-title">Courses</h2>
      <a className="text-link notebook-link" href="/notebooks"><BookOpen size={17} aria-hidden /> Gemini Notebooks</a>
      <button type="button" className="theme-trigger shelf-toggle" title={action} aria-label={action} onClick={switchView}>
        <ViewIcon size={18} aria-hidden="true" /><span>{list ? "Covers" : "List"}</span>
      </button>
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
                {list && <ReadinessLine entry={entry} examDays={examDays} inline />}
              </span>
            </a>
            {!list && <ReadinessLine entry={entry} examDays={examDays} />}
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
