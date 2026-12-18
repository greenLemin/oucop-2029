"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { BookOpen, List, History, Ellipsis, ClipboardList, MessageCircle, Sparkles, Zap, Files, Monitor } from "lucide-react";
import { courseLink } from "@/lib/finals/links";
import { latestGuestPractice, latestGuestResult } from "@/lib/finals/guest-store";
import type { AttemptSummary } from "@/lib/finals/types";
import { useAnchoredMenu } from "@/hooks/use-anchored-menu";
import { TimeRemaining } from "./TimeRemaining";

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
      aria-label={label} title={label} aria-expanded={open}>
      {list && <span>Study tools</span>}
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

export function Bookshelf({ courses, signedIn, resume, recent, initialList = false }: {
  courses: Book[];
  signedIn: boolean;
  resume: Resume | null;
  recent: { course: string; id: string; title: string } | null;
  initialList?: boolean;
}) {
  const [result, setResult] = useState(recent);
  const [list, setList] = useState(initialList);
  const [failedCovers, setFailedCovers] = useState<Set<string>>(() => new Set());
  const [local, setLocal] = useState<Resume | null>(null);

  const handleCoverError = useCallback((id: string) => {
    setFailedCovers((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }, []);

  useEffect(() => {
    if (signedIn) return;
    let active = true;
    const refresh = () => {
      latestGuestResult(courses.map(({ id }) => id)).then((record) => {
        if (active) setResult(record);
      }).catch(() => { if (active) setResult(null); });
      latestGuestPractice(courses.map(({ id }) => id)).then((record) => {
        if (active) setLocal(record);
      }).catch(() => { if (active) setLocal(null); });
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

  const last = signedIn ? recent : result;
  const lastCourse = courses.find(({ id }) => id === last?.course);
  const current = signedIn ? resume : local;
  const course = courses.find(({ id }) => id === current?.course);
  const attempt = current?.attempt;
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
    <div className="shelf-heading">
      <h1 id="courses-title">Courses</h1>
      <a className="text-link notebook-link" href="/notebooks"><BookOpen size={17} aria-hidden /> Gemini Notebooks</a>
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
    {!signedIn && <p className="library-storage"><Monitor size={17} aria-hidden />
      <span>Guest exam progress stays in this browser. Sign in to study across devices.</span>
    </p>}
  </>;
}
