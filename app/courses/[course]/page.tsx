import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { chatAllowed } from "@/lib/chat/access";
import { getAccountStatus } from "@/app/account";
import { CourseGlyph, SiteHeader } from "@/components/finals/Shell";
import { AuthOutageNotice } from "@/components/finals/RouteStatus";
import { CourseWorkspace } from "@/components/finals/CourseWorkspace";
import { GuestPractice } from "@/components/finals/GuestPractice";
import { GuestMerge } from "@/components/finals/GuestMerge";
import { ChatDesk } from "@/components/chat/ChatDesk";
import { Materials } from "@/components/finals/Materials";
import { activeCourses, courseExamMeta, courseExamVersions, findCourse, hydrateCourseData, isInactiveCourseStub } from "@/lib/finals/catalog";
import { examDocumentId, isMockVersion } from "@/lib/finals/premade";
import { finalObjectives } from "@/lib/finals/final-scope";
import { latestCoursePractice } from "@/lib/finals/attempts";
import { resolvePracticeCapabilities } from "@/lib/finals/practice-capabilities";
import { config, isOwner } from "@/lib/finals/db";
import { guestAttemptSkipsBank, guestDrillPool, guestRevisions, healthExamsUnavailable } from "@/lib/finals/guest-bank";
import { courseLink, sourceLink } from "@/lib/finals/links";
import { loadQuestionCorrections } from "@/lib/finals/question-grading";


export const dynamic = "force-dynamic";
type PageProps = {
  params: Promise<{ course: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export async function generateMetadata({ params, searchParams }: PageProps): Promise<Metadata> {
  const catalog = findCourse((await params).course);
  if (!catalog) return { title: "Course" };
  const search = await searchParams;
  const get = (name: string) => (typeof search[name] === "string" ? search[name] : undefined);
  const view = get("view");
  const attempt = get("attempt");
  if (view === "ask" || view === "tutor") return { title: `${catalog.title} · Tutor` };
  if (attempt) return { title: `${catalog.title} · Exam focus` };
  if (view === "review") return { title: `${catalog.title} · Review` };
  if (view === "materials") return { title: `${catalog.title} · Materials` };
  return { title: `${catalog.title} · Practice` };
}

export default async function CoursePage({ params, searchParams }: PageProps) {
  const { course } = await params;
  const catalog = findCourse(course);
  if (!catalog) notFound();
  const path = courseLink(course);
  const search = await searchParams;
  const get = (name: string) => (typeof search[name] === "string" ? search[name] : undefined);
  const view = get("view");
  const { user, authUnavailable } = await getAccountStatus();
  const tabs = catalog.customOnly
    ? (["practice", "review", "ask", "materials"] as const)
    : (["practice", "review", "tutor", "materials"] as const);
  const normalizedView =
    view === "ask" || view === "tutor"
      ? catalog.customOnly
        ? "ask"
        : "tutor"
      : view;
  if (catalog.customOnly && normalizedView && !tabs.some((tab) => tab === normalizedView)) redirect(path);
  const defaultTab = "practice";
  const current = tabs.find((tab) => tab === normalizedView) ?? (get("attempt") ? "practice" : defaultTab);
  const isTutor = current === "tutor" || current === "ask";
  const attemptId = get("attempt");
  const inExamFocus = Boolean(attemptId) && !isTutor;
  const tabLink = (tab: typeof current) => path + (tab === defaultTab ? "" : "?view=" + tab);
  const returnParams = new URLSearchParams();
  for (const name of ["view", "attempt", "question", "focus", "tool", "section", "filter", "result"]) {
    const value = get(name);
    if (value) returnParams.set(name, value);
  }
  if (isTutor) {
    for (const name of ["mode", "page", "thread", "objective", "compare"]) {
      const value = get(name);
      if (value) returnParams.set(name, value);
    }
    for (const documentId of [search.document].flat()) {
      if (typeof documentId === "string" && documentId) returnParams.append("document", documentId);
    }
  }
  const returnTo = path + (returnParams.size ? "?" + returnParams : "");

  const canChat = chatAllowed(user);
  const courseList = activeCourses.map(({ id, title, code }) => ({ id, title, code }));

  if (isTutor) {
    const picked = [...new Set([search.document].flat())].flatMap((id) => {
      const doc = catalog.data.documents.find((d) => d.id === id);
      return doc ? [{ id: doc.id, title: doc.title, pages: doc.pages }] : [];
    }).slice(0, 2);
    const page = Number(get("page"));
    return (
      <>
        <SiteHeader
          signedIn={Boolean(user)}
          showChat={canChat}
          returnTo={returnTo}
          owner={Boolean(user && config.FINALS_MAINTENANCE === "true" && isOwner(user))}
          currentCourse={{ id: course, title: catalog.title, code: catalog.code }}
          courses={courseList}
        />
        <main className="course-page ask-course-page" id="main-content">
          <div className="course-tutor-chrome">
            <div className="frame">
              <div className="course-header-band" data-course={course}>
                <div className="course-heading">
                  <CourseGlyph course={course} />
                  <div className="course-heading-copy">
                    <h1>{catalog.title}</h1>
                    {catalog.code && <span className="course-code">{catalog.code}</span>}
                  </div>
                </div>
                <nav aria-label="Course navigation" className="course-nav">
                  {tabs.map((tab) => (
                    <a key={tab} href={tabLink(tab)} aria-current={current === tab ? "page" : undefined}>
                      {tab === "ask" ? "Tutor" : tab}
                    </a>
                  ))}
                </nav>
              </div>
              {authUnavailable && <AuthOutageNotice />}
            </div>
          </div>
          <ChatDesk
            key={course}
            owner={false}
            embedded
            returnTo={returnTo}
            tutor={{
              id: course,
              title: catalog.title,
              signedIn: Boolean(user),
              mode: picked.length > 1 ? "compare" : get("mode"),
              documents: picked,
              page: Number.isInteger(page) && page > 0 && page <= picked[0]?.pages ? page : undefined,
              thread: get("thread"),
              objective: get("objective"),
              attempt: attemptId,
              question: get("question"),
              focus: get("focus"),
              objectives: catalog.data.objectives.map(({ id, title, topic }) => ({ id, title, topic })),
            }}
          />
        </main>
      </>
    );
  }

  const objectives = finalObjectives(catalog.data);
  const examMeta = courseExamMeta(catalog.data);
  const examVersions = courseExamVersions(catalog.data);
  const inactiveCourse = isInactiveCourseStub(catalog.data);
  const guestResultView = guestAttemptSkipsBank({
    attemptId,
    section: get("section"),
    result: get("result"),
  });
  const guestPractice = !user && !inactiveCourse && (current === "practice" || current === "review");
  const needsGuestBank = guestPractice && !guestResultView;
  const [activity, offlineHealthExams, guestData, guestCorrections] = await Promise.all([
    user && current === "practice" && !attemptId
      ? latestCoursePractice({ user: user.userId, course, data: catalog.data }).catch(() => undefined)
      : Promise.resolve(null),
    current === "practice" && !attemptId
      ? healthExamsUnavailable(course, catalog.data).catch(() => true)
      : Promise.resolve(false),
    needsGuestBank
      ? hydrateCourseData(course, catalog.data).catch(() => null)
      : Promise.resolve(null),
    needsGuestBank && examVersions.length > 0
      ? loadQuestionCorrections({ course, user: "" }).then(
          (value) => ({ ok: true as const, value }),
          () => ({ ok: false as const, value: null }),
        )
      : Promise.resolve(null),
  ]);
  const versions = offlineHealthExams ? [] : examVersions;
  const hasMocks = versions.some(isMockVersion);
  const format = {
    ...(course === "pharmaceutical-care-i-health-module"
      ? { pointsPerQuestion: 2 }
      : course === "pharmacy-practice-iii" && hasMocks ? { pointsPerQuestion: 2.5 } : {}),
    versions: Object.fromEntries(versions.map((version) => [version, examMeta[version]])),
    suggestedMinutes: catalog.suggestedMinutes,
    formulaPages: Object.fromEntries(
      examVersions.flatMap((version) => {
        const page = catalog.data.documents.find(
          ({ id }) => id === examDocumentId(version),
        )?.formulaPage;
        return page ? [[version, page]] : [];
      }),
    ),
  };
  const documents = catalog.data.documents.map(({ id, title, pages, group, kind }) => ({
    id,
    title,
    pages,
    teaching: !catalog.data.finalScope || Boolean(catalog.data.finalScope.teaching[id]),
    group,
    kind,
  }));
  const practiceDocument = documents.find(({ id }) => id === examDocumentId(versions[0] ?? "")) ??
    documents.find(({ kind }) => kind === "exam");
  const practicePdf =
    practiceDocument &&
    sourceLink(course, {
      documentId: practiceDocument.id,
      label: practiceDocument.title,
      page: null,
    });
  const guestBankReady = Boolean(guestData && versions.every((version) => Boolean(guestData.exams[version]?.length)));
  const guestBankUnavailable = needsGuestBank && !guestBankReady;
  const revisions = guestData && guestBankReady
    ? !versions.length
      ? {}
      : guestCorrections?.ok
        ? await guestRevisions(course, guestData, versions, guestCorrections.value).catch(() => null)
        : null
    : null;
  const drillableIds = guestData && guestBankReady && !attemptId && revisions
    ? [...new Set(guestDrillPool(guestData, versions).flatMap(q => q.objectiveIds))] : [];
  const hasPremade = versions.length > 0;
  let hasDrillBank = false;
  if (!hasPremade) {
    const drillData = guestPractice
      ? guestData
      : await hydrateCourseData(course, catalog.data).catch(() => null);
    hasDrillBank = Boolean(drillData && guestDrillPool(drillData, versions).length > 0);
  }
  const practiceCapabilities = resolvePracticeCapabilities({
    course,
    objectives,
    hasPremade,
    hasDrills: hasDrillBank,
    requestedTool: get("tool"),
  });
  // Evidence page lists are used server-side. The picker and local grader
  // need only the objective labels, including those on historical attempts.
  const guestObjectives = catalog.data.objectives.map(({ id, title, topic }) => ({ id, title, topic }));
  const activeIds = new Set(objectives.map(o => o.id));

  return (
    <>
      <SiteHeader
        signedIn={Boolean(user)}
        showChat={canChat}
        returnTo={returnTo}
        owner={Boolean(user && config.FINALS_MAINTENANCE === "true" && isOwner(user))}
        currentCourse={{ id: course, title: catalog.title, code: catalog.code }}
        courses={courseList}
        focus={inExamFocus ? { label: catalog.title, href: get("section") === "history" || get("section") === "queue"
          ? path + "?view=review&section=" + get("section") + (["missed", "flagged"].includes(get("filter") ?? "") ? "&filter=" + get("filter") : "")
          : path + "?view=practice" } : undefined}
      />
      <main
        className={
          "frame course-page" +
          (inExamFocus ? " focus-page" : "")
        }
        id="main-content"
      >
        {!inExamFocus && (
          <div className="course-header-band" data-course={course}>
            <div className="course-heading">
              <CourseGlyph course={course} />
              <div className="course-heading-copy">
                <h1>{catalog.title}</h1>
                {catalog.code && <span className="course-code">{catalog.code}</span>}
              </div>
            </div>
            <nav aria-label="Course navigation" className="course-nav">
              {tabs.map((tab) => (
                <a key={tab} href={tabLink(tab)} aria-current={current === tab ? "page" : undefined}>
                  {tab === "ask" ? "Tutor" : tab}
                </a>
              ))}
            </nav>
          </div>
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
              customOnly={catalog.customOnly}
              course={course}
              view={current}
              documents={documents}
              objectives={objectives}
              versions={versions}
              format={format}
              versionActivity={activity?.versions ?? []}
              open={activity?.open ?? null}
              expired={activity?.expired ?? null}
              activityUnavailable={activity === undefined}
              capabilities={practiceCapabilities}
              attempt={attemptId}
              question={get("question")}
            />
          </>
        ) : (
          <>
            {authUnavailable && <AuthOutageNotice />}
            {offlineHealthExams && (
              <p className="notice" role="status" style={{ marginTop: "1rem" }}>
                Health Module practice finals will appear here when their source PDFs finish importing.
              </p>
            )}
            {current === "materials" ? (
              <Materials course={course} documents={documents} />
            ) : (
              <GuestPractice documents={documents}
                course={course}
                customOnly={catalog.customOnly}
                examDetails={format.versions}
                revisions={revisions}
                bankUnavailable={guestBankUnavailable}
                drillableIds={drillableIds}
                calculationDocuments={catalog.data.documents.map(({ id, title }) => ({ id, title }))}
                objectives={guestObjectives.filter(o => activeIds.has(o.id))}
                historicalObjectives={catalog.data.finalScope ? guestObjectives : undefined}
                capabilities={practiceCapabilities}
                practicePdf={offlineHealthExams ? undefined : practicePdf}
                formulaPages={format.formulaPages}
                suggestedMinutes={format.suggestedMinutes}
                pointsPerQuestion={format.pointsPerQuestion}
                initialAttempt={attemptId}
                initialQuestion={get("question")}
                initialSection={current === "review" ? "review" : practiceCapabilities.initialTool}
              />
            )}
          </>
        )}
      </main>
    </>
  );
}
