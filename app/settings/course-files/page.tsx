import { notFound } from "next/navigation";
import { requireAccount } from "@/app/account";
import { chatAllowed } from "@/lib/chat/access";
import { CourseSetup } from "@/components/finals/CourseSetup";
import { Label, OwnerToolsNav, SiteHeader } from "@/components/finals/Shell";
import { activeCourses, courses, findCourse } from "@/lib/finals/catalog";
import { config, isOwner } from "@/lib/finals/db";

const courseList = activeCourses.map(({ id, title, code }) => ({
  id,
  title,
  code,
}));

export const dynamic = "force-dynamic";
export const metadata = { title: "Course setup" };

export default async function SetupPage({
  searchParams,
}: {
  searchParams: Promise<{ course?: string }>;
}) {
  if (config.FINALS_MAINTENANCE !== "true") notFound();
  const requested = (await searchParams).course;
  const path = "/settings/course-files";
  const returnTo = requested
    ? path + "?course=" + encodeURIComponent(requested)
    : path;
  const user = await requireAccount(returnTo);
  if (!isOwner(user)) notFound();
  const course = findCourse(requested ?? courses[0]?.id);
  if (!course) notFound();
  return (
    <>
      <SiteHeader
        owner
        showChat={chatAllowed(user)}
        returnTo={returnTo}
        courses={courseList}
      />
      <main className="frame admin-layout" id="main-content">
        <header className="admin-heading">
          <Label>Owner tools</Label>
          <h1>Course setup</h1>
          <p>Import course files and verify the search and AI connections.</p>
        </header>
        <OwnerToolsNav current="course-files" />
        <nav className="course-nav" aria-label="Choose a course to set up">
          {courses.map((entry) => (
            <a
              key={entry.id}
              href={path + "?course=" + encodeURIComponent(entry.id)}
              aria-current={entry.id === course.id ? "page" : undefined}
            >
              {entry.title}
            </a>
          ))}
        </nav>
        <CourseSetup
          key={course.id}
          course={course.id}
          customOnly={course.customOnly}
          documents={course.data.documents.map(({ id, file, bytes }) => ({
            id,
            file,
            bytes,
          }))}
        />
      </main>
    </>
  );
}
