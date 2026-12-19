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
import { useAnchoredPopover } from "@/hooks/use-anchored-popover";

type FocusContext = { label: string; href: string };
export type HeaderCourseOption = { id: string; title: string; code?: string };

function CourseSwitcher({
  currentCourse,
  courses,
}: {
  currentCourse: HeaderCourseOption;
  courses: HeaderCourseOption[];
}) {
  const { id, triggerRef, popoverRef, open, close } = useAnchoredPopover({
    placement: "bottom",
    align: "start",
    itemSelector: "a.app-popover-item",
  });

  return (
    <>
      <span className="header-sep" aria-hidden="true">
        /
      </span>
      <button
        ref={triggerRef}
        type="button"
        className="course-switcher-trigger"
        popoverTarget={id}
        aria-expanded={open}
        title={currentCourse.title}
      >
        <span className="course-switcher-label">{currentCourse.title}</span>
        <span className="sr-only">, switch course</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>

      <nav
        ref={popoverRef}
        id={id}
        popover="auto"
        className="app-popover app-popover-courses"
        data-placement="bottom"
        data-align="start"
        aria-label="Switch course"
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
              {active && (
                <Check
                  size={15}
                  className="app-popover-check"
                  aria-hidden="true"
                />
              )}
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
      </nav>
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
    <header
      className={
        library
          ? "site-header library-header"
          : focus
            ? "site-header focus-header"
            : "site-header"
      }
    >
      <div className={"frame masthead" + (focus ? " focus-masthead" : "")}>
        {focus ? (
          <>
            <div className="focus-masthead-left">
              <a href={focus.href} className="focus-back-link">
                <ChevronLeft size={18} aria-hidden="true" />
                <span className="focus-title">{focus.label}</span>
              </a>
              <div id="exam-focus-meta-slot" className="focus-meta-slot" />
            </div>
            <div className="focus-context">
              <div id="exam-focus-status-slot" className="focus-status-slot" />
              <AppearanceControl />
              <a className="header-quiet-link" href={focus.href}>
                Exit focus
              </a>
            </div>
          </>
        ) : (
          <>
            <div
              className={
                "masthead-left" +
                (currentCourse && courses && courses.length > 0
                  ? " has-course"
                  : "")
              }
            >
              {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- Use document navigation on the deployed Vinext router. */}
              <a
                href="/"
                className="wordmark"
                aria-label="P2 Finals Launcher home"
              >
                <span className="mark">
                  <GraduationCap size={18} aria-hidden="true" />
                </span>
                <span className="wordmark-full">P2 Finals</span>
                <span className="wordmark-short">P2 Finals</span>
              </a>
              {currentCourse && courses && courses.length > 0 && (
                <CourseSwitcher
                  currentCourse={currentCourse}
                  courses={courses}
                />
              )}
            </div>

            <div className="masthead-actions">
              {showChat && (
                <a
                  className="header-chat-pill"
                  aria-label="Study Chat"
                  title="Open Study Chat"
                  href={"/chat"}
                  rel="noreferrer"
                >
                  <MessageCircle size={19} aria-hidden="true" />
                  <span>Study Chat</span>
                </a>
              )}
              {owner && (
                <a
                  className="header-quiet-link hide-mobile"
                  href="/settings/course-files"
                >
                  Course setup
                </a>
              )}
              <AppearanceControl />
              <span
                className={
                  "persistence-badge hide-mobile" + (signedIn ? " account" : "")
                }
                title={
                  signedIn
                    ? "Signed in to your account"
                    : "Saved locally in this browser"
                }
              >
                {signedIn ? "Signed in" : "On this device"}
              </span>
              {signedIn ? (
                <a
                  className="header-quiet-link"
                  href={accountSignOutPath("/")}
                  target="_top"
                >
                  Sign out
                </a>
              ) : (
                <a
                  className="button secondary small"
                  href={accountSignInPath(returnTo)}
                  target="_top"
                >
                  Sign in
                </a>
              )}
            </div>
          </>
        )}
      </div>
      {focus && (
        <div id="exam-focus-progress-slot" className="focus-progress-slot" />
      )}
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
  const cover =
    course && course !== "public-health-policy"
      ? "/finals/books/" + course + ".webp"
      : null;
  return (
    <span
      className={
        large
          ? "course-glyph large"
          : small
            ? "course-glyph small"
            : "course-glyph"
      }
      data-course={course}
      aria-hidden="true"
    >
      {cover ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={cover} width="32" height="50" alt="" />
      ) : (
        <BookOpen size={20} />
      )}
    </span>
  );
}

export function Label({ children }: { children: ReactNode }) {
  return <span className="eyeline">{children}</span>;
}
