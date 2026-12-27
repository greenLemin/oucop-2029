"use client";

import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import {
  resolveActiveCourseTab,
  type CourseTab,
  type ExamAttemptState,
} from "@/lib/finals/course-navigation";
import { courseLink } from "@/lib/finals/links";
import { CourseGlyph, SiteHeader, type HeaderCourseOption } from "./Shell";

export type { CourseTab };

type FocusContext = { label: string; href: string };

type ExamFocusContextValue = {
  inExamFocus: boolean;
  setExamFocus: (active: boolean) => void;
  attemptState: ExamAttemptState;
  setAttemptState: (state: ExamAttemptState) => void;
  courseTitle?: string;
  metaSlot: HTMLDivElement | null;
  statusSlot: HTMLDivElement | null;
  progressSlot: HTMLDivElement | null;
};

const defaultExamFocusContext: ExamFocusContextValue = {
  inExamFocus: false,
  setExamFocus: () => {},
  attemptState: "idle",
  setAttemptState: () => {},
  courseTitle: undefined,
  metaSlot: null,
  statusSlot: null,
  progressSlot: null,
};

const ExamFocusContext = createContext<ExamFocusContextValue>(defaultExamFocusContext);

export function useExamFocus() {
  return useContext(ExamFocusContext);
}

type CourseShellProps = {
  initialFocus: boolean;
  signedIn: boolean;
  showChat: boolean;
  returnTo: string;
  owner: boolean;
  course: string;
  courseTitle: string;
  courseCode?: string;
  courses: HeaderCourseOption[];
  tabs: readonly CourseTab[];
  initialTab: CourseTab;
  focusContext: FocusContext;
  children: ReactNode;
};

export function CourseShell({
  initialFocus,
  signedIn,
  showChat,
  returnTo,
  owner,
  course,
  courseTitle,
  courseCode,
  courses,
  tabs,
  initialTab,
  focusContext,
  children,
}: CourseShellProps) {
  const [inExamFocus, setExamFocus] = useState(initialFocus);
  const [attemptState, setAttemptState] = useState<ExamAttemptState>("idle");
  const [metaSlot, setMetaSlot] = useState<HTMLDivElement | null>(null);
  const [statusSlot, setStatusSlot] = useState<HTMLDivElement | null>(null);
  const [progressSlot, setProgressSlot] = useState<HTMLDivElement | null>(null);

  const focusSlotRefs = useMemo(
    () => ({
      meta: setMetaSlot,
      status: setStatusSlot,
      progress: setProgressSlot,
    }),
    [],
  );

  const contextValue = useMemo<ExamFocusContextValue>(
    () => ({
      inExamFocus,
      setExamFocus,
      attemptState,
      setAttemptState,
      courseTitle,
      metaSlot,
      statusSlot,
      progressSlot,
    }),
    [inExamFocus, attemptState, courseTitle, metaSlot, statusSlot, progressSlot],
  );

  const path = courseLink(course);
  const activeTab: CourseTab = resolveActiveCourseTab(initialTab, attemptState);
  const tabLink = (tab: CourseTab) => path + (tab === "practice" ? "" : "?view=" + tab);
  const hasCourseSwitcher = courses.length > 0;

  return (
    <ExamFocusContext.Provider value={contextValue}>
      <SiteHeader
        signedIn={signedIn}
        showChat={showChat}
        returnTo={returnTo}
        owner={owner}
        currentCourse={{ id: course, title: courseTitle, code: courseCode }}
        courses={courses}
        focus={inExamFocus ? focusContext : undefined}
        focusSlotRefs={inExamFocus ? focusSlotRefs : undefined}
      />
      <main
        className={"frame course-page" + (inExamFocus ? " focus-page" : "")}
        id="main-content"
      >
        {!inExamFocus && (
          <>
            {hasCourseSwitcher && (
              <h1 className="sr-only">
                {courseTitle}
                {courseCode ? ` (${courseCode})` : ""}
              </h1>
            )}
            <div className="course-header-band" data-course={course}>
              {!hasCourseSwitcher && (
                <div className="course-heading">
                  <CourseGlyph course={course} />
                  <div className="course-heading-copy">
                    <h1>{courseTitle}</h1>
                    {courseCode && <span className="course-code">{courseCode}</span>}
                  </div>
                </div>
              )}
              <nav aria-label="Course navigation" className="course-nav">
                {tabs.map((tab) => (
                  <a key={tab} href={tabLink(tab)} aria-current={activeTab === tab ? "page" : undefined}>
                    {tab === "ask" ? "Tutor" : tab}
                  </a>
                ))}
              </nav>
            </div>
          </>
        )}
        {children}
      </main>
    </ExamFocusContext.Provider>
  );
}
