import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { requireAccount } from "@/app/account";
import { CourseSetup } from "@/components/finals/CourseSetup";
import { Label, SiteHeader } from "@/components/finals/Shell";
import { courses, findCourse } from "@/lib/finals/catalog";
import { config, isOwner } from "@/lib/finals/db";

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
  const user = await requireAccount(
    requested ? path + "?course=" + encodeURIComponent(requested) : path,
  );
  if (!isOwner(user)) notFound();
  const course = findCourse(requested ?? courses[0]?.id);
  if (!course) notFound();
  return (
    <>
      <SiteHeader owner />
      <main className="frame admin-layout" id="main-content">
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- Vinext deployment uses document navigation. */}
        <a className="back-link" href="/">
          <ArrowLeft size={14} aria-hidden="true" />
          All courses
        </a>
        <header className="admin-heading">
          <Label>Owner tools</Label>
          <h1>Course setup</h1>
          <p>Import course files and verify the search and AI connections.</p>
        </header>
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
