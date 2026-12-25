"use client";

import { useParams, useSearchParams } from "next/navigation";
import { CourseGlyph, SiteHeader } from "@/components/finals/Shell";
import {
  resolveCourseErrorTab,
  RouteErrorCard,
  RouteErrorFrame,
  useSessionSignedIn,
} from "@/components/finals/RouteError";
import { activeCourses, findCourseSummary } from "@/lib/finals/course-meta";
import { courseLink } from "@/lib/finals/links";

const courseList = activeCourses.map(({ id, title, code }) => ({
  id,
  title,
  code,
}));

export default function CourseError() {
  const params = useParams<{ course?: string | string[] }>();
  const searchParams = useSearchParams();
  const signedIn = useSessionSignedIn();
  const slug = typeof params?.course === "string" ? params.course : undefined;
  const course = findCourseSummary(slug);
  const path = course ? courseLink(course.id) : undefined;
  const tabs = course?.customOnly
    ? (["practice", "review", "ask", "materials"] as const)
    : (["practice", "review", "tutor", "materials"] as const);
  const activeTab = resolveCourseErrorTab(
    searchParams?.get("view"),
    course?.customOnly,
  );
  const returnTo = path
    ? path + (activeTab === "practice" ? "" : "?view=" + activeTab)
    : "/";
  const secondaryAction = path
    ? activeTab === "materials"
      ? { label: "Open Practice", href: path }
      : { label: "Open Materials", href: path + "?view=materials" }
    : undefined;

  return (
    <>
      <SiteHeader
        signedIn={signedIn}
        returnTo={returnTo}
        currentCourse={
          course
            ? { id: course.id, title: course.title, code: course.code }
            : undefined
        }
        courses={course ? courseList : undefined}
      />
      <RouteErrorFrame className="course-page">
        {course && path && (
          <>
            <div className="course-header-band" data-course={course.id}>
              <div className="course-heading">
                <CourseGlyph course={course.id} />
                <div className="course-heading-copy">
                  <h1>{course.title}</h1>
                  {course.code && (
                    <span className="course-code">{course.code}</span>
                  )}
                </div>
              </div>
            </div>
            <nav aria-label="Course navigation" className="course-nav">
              {tabs.map((tab) => (
                <a
                  key={tab}
                  href={path + (tab === "practice" ? "" : "?view=" + tab)}
                  aria-current={tab === activeTab ? "page" : undefined}
                >
                  {tab === "ask" ? "Tutor" : tab}
                </a>
              ))}
            </nav>
          </>
        )}
        <RouteErrorCard
          headingLevel={course ? 2 : 1}
          title="Could not load this study view"
          description={
            course
              ? `A temporary connection issue interrupted ${course.title}. Your saved study progress is safe.`
              : "A temporary connection issue interrupted this course view. Your saved study progress is safe."
          }
          secondaryAction={secondaryAction}
        />
      </RouteErrorFrame>
    </>
  );
}
