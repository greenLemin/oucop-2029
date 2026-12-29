"use client";

import type { ReactNode, Ref } from "react";
import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronLeft,
  Flag,
  FolderCog,
  GraduationCap,
  LayoutGrid,
  MessageCircle,
} from "lucide-react";
import { accountSignInPath, accountSignOutPath } from "@/lib/account-links";
import { clearAccountContinuityStorage } from "@/lib/client-storage";
import { courseLink } from "@/lib/finals/links";
import { AppearanceControl } from "./Appearance";
import { useAnchoredPopover } from "@/hooks/use-anchored-popover";
import { clearAllActiveRuns } from "@/components/chat/run-recovery";

type FocusContext = { label: string; href: string };
type FocusSlotRefs = {
  meta?: Ref<HTMLDivElement>;
  status?: Ref<HTMLDivElement>;
  progress?: Ref<HTMLDivElement>;
};
export type HeaderCourseOption = { id: string; title: string; code?: string };

function CourseSwitcher({
  currentCourse,
  courses,
}: {
  currentCourse?: HeaderCourseOption;
  courses: HeaderCourseOption[];
}) {
  const { id, triggerRef, popoverRef, open, close } = useAnchoredPopover({
    placement: "bottom",
    align: "start",
    itemSelector: "a.app-popover-item",
  });
  const label = currentCourse ? currentCourse.title : "Courses";

  return (
    <>
      <span className="header-sep" aria-hidden="true">/</span>
      <button
        ref={triggerRef}
        type="button"
        className="course-switcher-trigger"
        popoverTarget={id}
        aria-controls={id}
        aria-expanded={open}
        title={label}
      >
        <span className="course-switcher-label">{label}</span>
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
          const active = Boolean(currentCourse && course.id === currentCourse.id);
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
      </nav>
    </>
  );
}

function OwnerToolsMenu({
  showCourseSetup,
  showQuestionReports,
}: {
  showCourseSetup: boolean;
  showQuestionReports: boolean;
}) {
  const { id, triggerRef, popoverRef, open, close } = useAnchoredPopover({
    placement: "bottom",
    align: "end",
    itemSelector: "a.app-popover-item",
  });

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="header-quiet-link owner-tools-trigger"
        popoverTarget={id}
        aria-controls={id}
        aria-expanded={open}
      >
        <span>Owner tools</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>

      <nav
        ref={popoverRef}
        id={id}
        popover="auto"
        className="app-popover app-popover-menu"
        data-placement="bottom"
        data-align="end"
        aria-label="Owner tools menu"
      >
        <div className="app-popover-heading">Owner tools</div>
        {showCourseSetup && (
          <a href="/settings/course-files" className="app-popover-item" onClick={close}>
            <FolderCog size={16} aria-hidden="true" />
            <span className="app-popover-item-main">
              <strong>Course setup</strong>
              <small>Import files &amp; check AI</small>
            </span>
          </a>
        )}
        {showQuestionReports && (
          <a href="/settings/question-reports" className="app-popover-item" onClick={close}>
            <Flag size={16} aria-hidden="true" />
            <span className="app-popover-item-main">
              <strong>Question maintenance</strong>
              <small>Review reported items</small>
            </span>
          </a>
        )}
      </nav>
    </>
  );
}

export function OwnerToolsNav({
  current,
}: {
  current: "course-files" | "question-reports";
}) {
  return (
    <nav className="course-nav owner-settings-nav" aria-label="Owner settings sections">
      <a
        href="/settings/course-files"
        aria-current={current === "course-files" ? "page" : undefined}
      >
        Course setup
      </a>
      <a
        href="/settings/question-reports"
        aria-current={current === "question-reports" ? "page" : undefined}
      >
        Question maintenance
      </a>
    </nav>
  );
}

export function SiteHeader({
  owner = false,
  library = false,
  signedIn = true,
  showChat = false,
  returnTo = "/",
  focus,
  focusSlotRefs,
  currentCourse,
  courses,
}: {
  owner?: boolean;
  library?: boolean;
  signedIn?: boolean | null;
  showChat?: boolean;
  returnTo?: string;
  focus?: FocusContext;
  focusSlotRefs?: FocusSlotRefs;
  currentCourse?: HeaderCourseOption;
  courses?: HeaderCourseOption[];
}) {
  const hasCourses = Boolean(courses && courses.length > 0);
  const showOwnerTools = owner || showChat;

  return (
    <header className={library ? "site-header library-header" : focus ? "site-header focus-header" : "site-header"}>
      <div className={"frame masthead" + (focus ? " focus-masthead" : "")}>
        {focus ? (
          <>
            <div className="focus-masthead-left">
              <a href={focus.href} className="focus-back-link">
                <ChevronLeft size={18} aria-hidden="true" />
                <span className="focus-title">{focus.label}</span>
              </a>
              <div ref={focusSlotRefs?.meta} id="exam-focus-meta-slot" className="focus-meta-slot" />
            </div>
            <div className="focus-context">
              <div ref={focusSlotRefs?.status} id="exam-focus-status-slot" className="focus-status-slot" />
              <AppearanceControl />
              <a className="header-quiet-link" href={focus.href}>
                Exit focus
              </a>
            </div>
          </>
        ) : (
          <>
            <div className={"masthead-left" + (hasCourses ? " has-course" : "")}>
              {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- Use document navigation on the deployed Vinext router. */}
              <a href="/" className="wordmark" aria-label="P2 Finals Launcher home">
                <span className="mark"><GraduationCap size={18} aria-hidden="true" /></span>
                <span className="wordmark-full">P2 Finals</span>
                <span className="wordmark-short">P2 Finals</span>
              </a>
              {hasCourses && courses && (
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
              {showOwnerTools && (
                <OwnerToolsMenu showCourseSetup={owner} showQuestionReports={showChat} />
              )}
              <AppearanceControl />
              {signedIn !== null && (
                <>
                  <span
                    className={"persistence-badge hide-mobile" + (signedIn ? " account" : "")}
                    title={signedIn ? "Signed in to your account" : "Saved locally in this browser"}
                  >
                    {signedIn ? "Signed in" : "On this device"}
                  </span>
                  {signedIn ? (
                    <form
                      className="header-signout-form"
                      method="post"
                      action={accountSignOutPath("/")}
                      target="_top"
                      onSubmit={() => {
                        clearAccountContinuityStorage();
                        try {
                          clearAllActiveRuns(window.sessionStorage);
                        } catch {
                          /* ignore storage errors */
                        }
                      }}
                    >
                      <button type="submit" className="header-quiet-link">
                        Sign out
                      </button>
                    </form>
                  ) : (
                    <a className="button secondary small" href={accountSignInPath(returnTo)} target="_top">
                      Sign in
                    </a>
                  )}
                </>
              )}
            </div>
          </>
        )}
      </div>
      {focus && <div ref={focusSlotRefs?.progress} id="exam-focus-progress-slot" className="focus-progress-slot" />}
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
