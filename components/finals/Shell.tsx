"use client";

import type { ReactNode } from "react";
import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronLeft,
  GraduationCap,
  LayoutGrid,
  MessageCircle,
} from "lucide-react";
import { accountSignInPath, accountSignOutPath } from "@/lib/account-links";
import { courseLink } from "@/lib/finals/links";
import { AppearanceControl } from "./Appearance";
import { useAnchoredMenu } from "./popover";

type FocusContext = { label: string; href: string };
export type HeaderCourseOption = { id: string; title: string; code?: string };

function CourseSwitcher({
  currentCourse,
  courses,
}: {
  currentCourse: HeaderCourseOption;
  courses: HeaderCourseOption[];
}) {
  const { id, triggerRef, popoverRef, open, close } = useAnchoredMenu("bottom", "start");

  function onMenuKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") {
      return;
    }
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLAnchorElement>("a.app-popover-item"));
    if (!items.length) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement as HTMLAnchorElement);
    const nextIndex =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? items.length - 1
          : event.key === "ArrowDown"
            ? (index + 1 + items.length) % items.length
            : (index - 1 + items.length) % items.length;
    items[nextIndex]?.focus();
  }

  return (
    <>
      <span className="header-sep" aria-hidden="true">/</span>
      <button
        ref={triggerRef}
        type="button"
        className="course-switcher-trigger"
        popoverTarget={id}
        aria-expanded={open}
        aria-label={`Switch course, current: ${currentCourse.title}`}
      >
        <span className="course-switcher-label">Courses</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>

      <div
        ref={popoverRef}
        id={id}
        popover="auto"
        className="app-popover app-popover-courses"
        data-placement="bottom"
        data-align="start"
        aria-label="Switch course"
        onKeyDown={onMenuKeyDown}
      >
        <div className="app-popover-heading">Courses</div>
        {courses.map((course) => {
          const active = course.id === currentCourse.id;
          return (
            <a
              key={course.id}
              href={courseLink(course.id)}
              className={"app-popover-item" + (active ? " is-active" : "")}
              aria-current={active ? "page" : undefined}
              onClick={close}
            >
              <CourseGlyph course={course.id} small />
              <span className="app-popover-item-main">
                <strong>{course.title}</strong>
                {course.code && <small>{course.code}</small>}
              </span>
              {active && <Check size={15} className="app-popover-check" aria-hidden="true" />}
            </a>
          );
        })}
        <hr className="app-popover-sep" />
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- Use document navigation on the deployed Vinext router. */}
        <a href="/" className="app-popover-item" onClick={close}>
          <LayoutGrid size={16} aria-hidden="true" />
          <span className="app-popover-item-main">
            <strong>All courses</strong>
          </span>
        </a>
      </div>
    </>
  );
}

export function SiteHeader({
  owner = false,
  library = false,
  signedIn = true,
  showChat = false,
  returnTo = "/",
  focus,
  currentCourse,
  courses,
}: {
  owner?: boolean;
  library?: boolean;
  signedIn?: boolean;
  showChat?: boolean;
  returnTo?: string;
  focus?: FocusContext;
  currentCourse?: HeaderCourseOption;
  courses?: HeaderCourseOption[];
}) {
  return (
    <header className={library ? "site-header library-header" : "site-header"}>
      <div className={"frame masthead" + (focus ? " focus-masthead" : "")}>
        {focus ? (
          <>
            <a href={focus.href} className="focus-back-link">
              <ChevronLeft size={18} aria-hidden="true" />
              <span className="mark" aria-hidden="true">
                <GraduationCap size={17} />
              </span>
              <span className="focus-title">{focus.label}</span>
            </a>
            <div className="focus-context">
              <AppearanceControl />
              <a className="header-quiet-link" href={focus.href}>
                Exit focus
              </a>
            </div>
          </>
        ) : (
          <>
            <div className={"masthead-left" + (currentCourse && courses && courses.length > 0 ? " has-course" : "")}>
              {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- Use document navigation on the deployed Vinext router. */}
              <a href="/" className="wordmark" aria-label="OUCOP 2029 home">
                <img className="brand-emblem" src="/oucop-pharmacy-emblem.png" alt="" width={64} height={48} />
                <span className="brand-copy"><span className="wordmark-full">OUCOP 2029</span><span className="wordmark-short">OUCOP 2029</span><span className="brand-subtitle">College of Pharmacy · Class of 2029</span></span>
              </a>
              {currentCourse && courses && courses.length > 0 && (
                <CourseSwitcher currentCourse={currentCourse} courses={courses} />
              )}
            </div>

            <div className="masthead-actions">
              {showChat && (
                <a
                  className="header-chat-pill"
                  aria-label="Study Chat" title="Open Study Chat"
                  href={"/chat"} rel="noreferrer"
                >
                  <MessageCircle size={19} aria-hidden="true" />
                  <span>Study Chat</span>
                </a>
              )}
              {owner && (
                <a className="header-quiet-link hide-mobile" href="/settings/course-files">
                  Course setup
                </a>
              )}
              <AppearanceControl />
              <span
                className={"persistence-badge hide-mobile" + (signedIn ? " account" : "")}
                title={signedIn ? "Signed in to your account" : "Saved locally in this browser"}
              >
                {signedIn ? "Signed in" : "On this device"}
              </span>
              {signedIn ? (
                <a className="header-quiet-link" href={accountSignOutPath("/")} target="_top">
                  Sign out
                </a>
              ) : (
                <a className="button secondary small" href={accountSignInPath(returnTo)} target="_top">
                  Sign in
                </a>
              )}
            </div>
          </>
        )}
      </div>
    </header>
  );
}

export function CourseGlyph({
  course,
  large = false,
  small = false,
}: {
  course?: string;
  large?: boolean;
  small?: boolean;
}) {
  const cover = course && course !== "public-health-policy" ? "/finals/books/" + course + ".webp" : null;
  return (
    <span
      className={large ? "course-glyph large" : small ? "course-glyph small" : "course-glyph"}
      data-course={course}
      aria-hidden="true"
    >
      {cover ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={cover} width="32" height="50" alt="" />
      ) : <BookOpen size={20} />}
    </span>
  );
}

export function Label({ children }: { children: ReactNode }) {
  return <span className="eyeline">{children}</span>;
}
