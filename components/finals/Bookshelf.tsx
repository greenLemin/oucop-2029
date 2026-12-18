"use client";

import { useEffect, useState } from "react";
import { BookOpen, List, History, Ellipsis, ClipboardList, MessageCircle, Sparkles, Zap, Files, Monitor } from "lucide-react";
import { courseLink } from "@/lib/finals/links";
import { latestGuestPractice, latestGuestResult } from "@/lib/finals/guest-store";
import type { AttemptSummary } from "@/lib/finals/types";
import { useAnchoredPopover } from "@/hooks/use-anchored-popover";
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

function StudyTools({ book, list }: { book: Book; list: boolean }) {
  const { id, triggerRef, popoverRef, open, close } = useAnchoredPopover({
    itemSelector: "a.app-popover-item",
  });
  const label = "Study tools for " + book.title;
  const visible = list ? "Study tools" : `${book.exams} exams · ${book.documents} PDFs`;
  const accessible = list ? label : `${visible}, study tools for ${book.title}`;
  return <>
    <button type="button" className="book-tools" ref={triggerRef} popoverTarget={id}
      title={label} aria-expanded={open}>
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

export function Bookshelf({ courses, signedIn, resume, recent }: {
  courses: Book[];
  signedIn: boolean;
  resume: Resume | null;
  recent: { course: string; id: string; title: string } | null;
}) {
  const [result, setResult] = useState(recent);
  const [list, setList] = useState(false);
  const [coverError, setCoverError] = useState(false);
  const [local, setLocal] = useState<Resume | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => { try { setList(localStorage.getItem(viewKey) === "list"); } catch {} }, 0);
    return () => window.clearTimeout(timer);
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
    setList(!list);
    try { localStorage.setItem(viewKey, list ? "books" : "list"); } catch {}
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
      {!coverError && <button type="button" className="theme-trigger shelf-toggle" title={action} aria-label={action} onClick={switchView}>
        <ViewIcon size={18} aria-hidden="true" /><span>{list ? "Covers" : "List"}</span>
      </button>}
    </div>
    <nav aria-labelledby="courses-title" className={list || coverError ? "book-list" : "book-shelf"}>
      {courses.map((book) => {
        const stats = [book.code, book.objectives + " objectives", book.exams + " exams", book.documents + " PDFs"].filter(Boolean).join(" · ");
        return (
          <div key={book.id} className="shelf-entry">
            <a href={courseLink(book.id)} className="book-link" title={book.title + " · " + stats}>
              {/* The typography is printed into each jacket. Keep the accessible title in real text. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              {!coverError && <img onError={() => setCoverError(true)} src={"/finals/books/" + book.id + ".webp"} width="255" height="396" alt="" />}
              <span className={list || coverError ? "book-description" : "sr-only"}>
                <strong>{book.title}</strong>{" "}
                <span>{stats}</span>
              </span>
            </a>
            <StudyTools book={book} list={list || coverError} />
          </div>
        );
      })}
    </nav>
    {!signedIn && <p className="library-storage"><Monitor size={17} aria-hidden />
      <span>Guest exam progress stays in this browser. Sign in to study across devices.</span>
    </p>}
  </>;
}
