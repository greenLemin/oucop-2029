import { ArrowLeft } from "lucide-react";
import { AiOverview } from "@/components/finals/AiOverview";
import { CourseSetup } from "@/components/finals/CourseSetup";
import { QuestionReportAdmin } from "@/components/finals/QuestionReportAdmin";
import { Notice } from "@/components/finals/Shared";
import { Label, SiteHeader } from "@/components/finals/Shell";
import { COPY } from "@/lib/copy";
import { courses, findCourse } from "@/lib/finals/catalog";
import { config } from "@/lib/finals/db";

export type OwnerSettingsTab = "course-setup" | "question-reports";

export function OwnerSettingsShell({
  activeTab,
  courseId,
  showChat = false,
}: {
  activeTab: OwnerSettingsTab;
  courseId?: string;
  showChat?: boolean;
}) {
  const maintenanceEnabled = config.FINALS_MAINTENANCE === "true";
  const course =
    activeTab === "course-setup"
      ? findCourse(courseId ?? courses[0]?.id ?? "")
      : undefined;

  return (
    <>
      <SiteHeader owner signedIn showChat={showChat} />
      <main className="frame admin-layout" id="main-content">
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- Vinext deployment uses document navigation. */}
        <a className="back-link" href="/">
          <ArrowLeft size={14} aria-hidden="true" />
          All courses
        </a>
        <header className="admin-heading">
          <Label>{COPY.ownerSettings.eyebrow}</Label>
          <h1>{COPY.ownerSettings.title}</h1>
          <p>{COPY.ownerSettings.description}</p>
        </header>

        <nav
          className="owner-settings-tabs"
          aria-label={COPY.ownerSettings.title}
        >
          <a
            href="/settings/course-files"
            aria-current={activeTab === "course-setup" ? "page" : undefined}
          >
            {COPY.ownerSettings.tabs.courseSetup}
          </a>
          <a
            href="/settings/question-reports"
            aria-current={
              activeTab === "question-reports" ? "page" : undefined
            }
          >
            {COPY.ownerSettings.tabs.questionMaintenance}
          </a>
        </nav>

        {activeTab === "course-setup" ? (
          maintenanceEnabled && course ? (
            <>
              <nav
                className="course-nav"
                aria-label="Choose a course to set up"
              >
                {courses.map((entry) => (
                  <a
                    key={entry.id}
                    href={
                      "/settings/course-files?course=" +
                      encodeURIComponent(entry.id)
                    }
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
                documents={course.data.documents.map(
                  ({ id, file, bytes }) => ({ id, file, bytes }),
                )}
              />
            </>
          ) : (
            <div className="workspace">
              <Notice>{COPY.ownerSettings.maintenanceDisabled}</Notice>
            </div>
          )
        ) : (
          <>
            <QuestionReportAdmin />
            <AiOverview />
          </>
        )}
      </main>
    </>
  );
}
