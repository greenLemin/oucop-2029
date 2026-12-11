import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { chatAllowed } from "@/lib/chat/access";
import { getChatGPTUser } from "@/app/chatgpt-auth";
import { CourseGlyph, SiteHeader } from "@/components/finals/Shell";
import { CourseWorkspace } from "@/components/finals/CourseWorkspace";
import { GuestPractice } from "@/components/finals/GuestPractice";
import { GuestMerge } from "@/components/finals/GuestMerge";
import { GuestTutor } from "@/components/finals/GuestTutor";
import { Materials } from "@/components/finals/Materials";
import { activeCourses, findCourse } from "@/lib/finals/catalog";
import { latestCoursePractice } from "@/lib/finals/attempts";
import { eligibleTemplates } from "@/lib/finals/calculation-templates";
import { config, isOwner, ownerAskEnabled } from "@/lib/finals/db";
import { fileAvailable } from "@/lib/finals/files";
import { courseLink, sourceLink } from "@/lib/finals/links";
import { applyQuestionCorrections, loadQuestionCorrections } from "@/lib/finals/question-grading";

export const dynamic = "force-dynamic";
type PageProps = {
  params: Promise<{ course: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  return { title: findCourse((await params).course)?.title ?? "Course" };
}

export default async function CoursePage({ params, searchParams }: PageProps) {
  const { course } = await params;
  const catalog = findCourse(course);
  if (!catalog) notFound();
  const path = courseLink(course);
  const search = await searchParams;
  const get = (name: string) => (typeof search[name] === "string" ? search[name] : undefined);
  const view = get("view");
  const tabs = catalog.customOnly
    ? (["practice", "review", "ask", "materials"] as const)
    : (["practice", "review", "tutor", "materials"] as const);
  if (catalog.customOnly && view && !tabs.some((tab) => tab === view)) redirect(path);
  const defaultTab = "practice";
  const current = tabs.find((tab) => tab === view) ?? (get("attempt") ? "practice" : defaultTab);
  const attemptId = get("attempt");
  const tabLink = (tab: typeof current) => path + (tab === defaultTab ? "" : "?view=" + tab);
  const returnParams = new URLSearchParams();
  for (const name of ["view", "attempt", "question", "focus", "tool"]) {
    const value = get(name);
    if (value) returnParams.set(name, value);
  }
  const returnTo = path + (returnParams.size ? "?" + returnParams : "");
  const user = await getChatGPTUser();
  const ownerAsk = ownerAskEnabled(user?.userId);
  const canChat = chatAllowed(user?.userId);
  const isChatTab = current === "ask" || current === "tutor";
  const activity =
    user && current === "practice" && !get("attempt")
      ? await latestCoursePractice({ user: user.userId, course, data: catalog.data }).catch(() => undefined)
      : null;
  const topics = [...new Set(catalog.data.objectives.map(({ topic }) => topic))];
  const calculationTopics =
    course === "pharmacokinetics"
      ? topics.filter(
          (topic) =>
            eligibleTemplates(
              course,
              catalog.data.objectives.filter((item) => item.topic === topic),
            ).length > 0,
        )
      : [];
  const examVersions = Object.keys(catalog.data.exams);
  const offlineHealthExams = Boolean(
    course === "pharmaceutical-care-i-health-module" &&
      examVersions.length === 5 &&
      current === "practice" &&
      !get("attempt") &&
      !(await Promise.all(
        catalog.data.documents
          .filter((doc) => doc.kind === "exam" || doc.kind === "exam-key")
          .map((doc) => fileAvailable(course, doc)),
      )
        .then((availability) => availability.length === 10 && availability.every(Boolean))
        .catch(() => false)),
  );
  const versions = offlineHealthExams ? [] : examVersions;
  const first = catalog.data.exams[versions[0]] ?? [];
  const format = {
    ...(course === "pharmaceutical-care-i-health-module" && versions.length === 5
      ? { pointsPerQuestion: 2 }
      : {}),
    total: first.length,
    written: first.filter((question) => question.fields?.length).length,
    suggestedMinutes: catalog.suggestedMinutes,
    formulaPages: Object.fromEntries(
      versions.flatMap((version) => {
        const page = catalog.data.documents.find(
          ({ id }) => id === "practice-" + version.toLowerCase(),
        )?.formulaPage;
        return page ? [[version, page]] : [];
      }),
    ),
  };
  const documents = catalog.data.documents.map(({ id, title, pages, group, kind }) => ({
    id,
    title,
    pages,
    group,
    kind,
  }));
  const practiceDocument = documents.find(({ kind }) => kind === "exam");
  const practicePdf =
    practiceDocument &&
    sourceLink(course, {
      documentId: practiceDocument.id,
      label: practiceDocument.title,
      page: null,
    });
  const tool = get("tool");
  const practiceTool =
    tool === "ai" || tool === "drills" || tool === "premade" ? tool : undefined;
  let guestExamError = false;
  let guestExams: typeof catalog.data.exams = {};
  let guestDrills: NonNullable<typeof catalog.data.drills> = [];
  if (!user && (current === "practice" || current === "review")) {
    try {
      const scope = { course, user: "" };
      const corrections = await loadQuestionCorrections(scope);
      const drills = await applyQuestionCorrections(scope, catalog.data.drills ?? [], corrections);
      guestDrills = drills.questions
        .filter((question) => !question.archived)
        .map((question) => ({
          ...question,
          figures: question.figures?.map((figure) => ({ ...figure, image: "" })),
        }));
      guestExams = Object.fromEntries(
        await Promise.all(
          Object.entries(catalog.data.exams)
            .filter(([version]) => versions.includes(version))
            .map(async ([version, questions]) => {
              const corrected = await applyQuestionCorrections(scope, questions, corrections);
              return [
                version,
                corrected.questions.map((question) => ({
                  ...question,
                  figures: question.figures?.map((figure) => ({ ...figure, image: "" })),
                })),
              ];
            }),
        ),
      );
    } catch {
      guestExamError = true;
    }
  }

  const courseList = activeCourses.map(({ id, title, code }) => ({ id, title, code }));

  return (
    <>
      <SiteHeader
        signedIn={Boolean(user)}
        showChat={canChat}
        returnTo={returnTo}
        owner={Boolean(user && config.FINALS_MAINTENANCE === "true" && isOwner(user))}
        currentCourse={{ id: course, title: catalog.title, code: catalog.code }}
        courses={courseList}
        focus={attemptId ? { label: catalog.title, href: path + "?view=practice" } : undefined}
      />
      <main
        className={
          "frame course-page" +
          (attemptId ? " focus-page" : "") +
          (isChatTab ? " ask-course-page" : "")
        }
        id="main-content"
      >
        {!attemptId && (
          <>
            <div className="course-header-band" data-course={course}>
              <div className="course-heading">
                <CourseGlyph course={course} />
                <div className="course-heading-copy">
                  <h1>{catalog.title}</h1>
                  {catalog.code && <span className="course-code">{catalog.code}</span>}
                  {catalog.term && <span className="meta-pill">{catalog.term}</span>}
                </div>
              </div>
            </div>
            <nav aria-label="Course navigation" className="course-nav">
              {tabs.map((tab) => (
                <a key={tab} href={tabLink(tab)} aria-current={current === tab ? "page" : undefined}>
                  {tab}
                </a>
              ))}
            </nav>
          </>
        )}

        {user ? (
          <>
            {!attemptId && <GuestMerge />}
            {offlineHealthExams && (
              <p className="notice" role="status" style={{ marginTop: "1rem" }}>
                Health Module practice finals will appear here when their source PDFs finish importing.
              </p>
            )}
            <CourseWorkspace
              ownerAsk={ownerAsk}
              customOnly={catalog.customOnly}
              course={course}
              title={catalog.title}
              view={current}
              documents={documents}
              objectives={catalog.data.objectives}
              versions={versions}
              format={format}
              open={activity?.open ?? null}
              expired={activity?.expired ?? null}
              activityUnavailable={activity === undefined}
              calculationTopics={calculationTopics}
              attempt={attemptId}
              question={get("question")}
              focus={get("focus")}
              practiceTool={practiceTool}
            />
          </>
        ) : (
          <>
            {offlineHealthExams && (
              <p className="notice" role="status" style={{ marginTop: "1rem" }}>
                Health Module practice finals will appear here when their source PDFs finish importing.
              </p>
            )}
            {current === "materials" ? (
              <Materials course={course} documents={documents} />
            ) : current === "ask" || current === "tutor" ? (
              <GuestTutor
                course={course}
                title={catalog.title}
                objectives={catalog.data.objectives}
                initialAttempt={get("attempt")}
                initialQuestion={get("question")}
                focus={get("focus")}
              />
            ) : (
              <GuestPractice
                course={course}
                customOnly={catalog.customOnly}
                exams={guestExams}
                drills={guestDrills}
                calculationDocuments={catalog.data.documents.map(({ id, title }) => ({ id, title }))}
                objectives={catalog.data.objectives}
                correctionsUnavailable={guestExamError}
                hasPremade={examVersions.length > 0}
                practicePdf={offlineHealthExams ? undefined : practicePdf}
                formulaPages={format.formulaPages}
                pointsPerQuestion={format.pointsPerQuestion}
                initialAttempt={attemptId}
                initialQuestion={get("question")}
                initialSection={
                  current === "review"
                    ? "review"
                    : practiceTool ?? (catalog.customOnly || !versions.length ? "ai" : "premade")
                }
              />
            )}
          </>
        )}
      </main>
    </>
  );
}
