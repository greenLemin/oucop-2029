import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { chatAllowed } from "@/lib/chat/access";
import { getAccount } from "@/app/account";
import { CourseGlyph, SiteHeader } from "@/components/finals/Shell";
import { CourseWorkspace } from "@/components/finals/CourseWorkspace";
import { GuestPractice } from "@/components/finals/GuestPractice";
import { GuestMerge } from "@/components/finals/GuestMerge";
import { ChatDesk } from "@/components/chat/ChatDesk";
import { Materials } from "@/components/finals/Materials";
import { activeCourses, findCourse } from "@/lib/finals/catalog";
import { examDocumentId, isMockVersion } from "@/lib/finals/premade";
import { finalObjectives } from "@/lib/finals/final-scope";
import { latestCoursePractice } from "@/lib/finals/attempts";
import { eligibleTemplates } from "@/lib/finals/calculation-templates";
import { config, isOwner } from "@/lib/finals/db";
import { guestDrillPool, guestRevisions, healthExamsUnavailable } from "@/lib/finals/guest-bank";
import { courseLink, sourceLink } from "@/lib/finals/links";
import { hasPracticeDrills, resolvePracticeTool } from "@/lib/finals/practice-tools";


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
  const user = await getAccount();
  if (view === "ask" || view === "tutor") {
    const picked = [...new Set([search.document].flat())].flatMap(id=>{
      const doc=catalog.data.documents.find(d=>d.id===id);
      return doc?[{id:doc.id,title:doc.title,pages:doc.pages}]:[];
    }).slice(0,6);
    const page=Number(get("page"));
    return <ChatDesk key={course} owner={false} tutor={{
      id: course, title: catalog.title, signedIn: Boolean(user),
      mode: picked.length>1?"compare":get("mode"), documents:picked,
      page:Number.isInteger(page)&&page>0&&page<=picked[0]?.pages?page:undefined,
      thread:get("thread"),objective:get("objective"),
      attempt: get("attempt"), question: get("question"), focus: get("focus"),
      objectives: catalog.data.objectives.map(({ id, title, topic, coveragePriority }) => ({
        id,
        title,
        topic,
        ...(coveragePriority ? { coveragePriority } : {}),
      })),
    }} />;
  }
  const tabs = catalog.customOnly
    ? (["practice", "review", "ask", "materials"] as const)
    : (["practice", "review", "tutor", "materials"] as const);
  if (catalog.customOnly && view && !tabs.some((tab) => tab === view)) redirect(path);
  const defaultTab = "practice";
  const current = tabs.find((tab) => tab === view) ?? (get("attempt") ? "practice" : defaultTab);
  const attemptId = get("attempt");
  const tabLink = (tab: typeof current) => path + (tab === defaultTab ? "" : "?view=" + tab);
  const returnParams = new URLSearchParams();
  for (const name of ["view", "attempt", "question", "focus", "tool", "section", "filter", "result"]) {
    const value = get(name);
    if (value) returnParams.set(name, value);
  }
  const returnTo = path + (returnParams.size ? "?" + returnParams : "");

  const canChat = chatAllowed(user);

  const activity =
    user && current === "practice" && !get("attempt")
      ? await latestCoursePractice({ user: user.userId, course, data: catalog.data }).catch(() => undefined)
      : null;
  const objectives = finalObjectives(catalog.data);
  const topics = [...new Set(objectives.map(({ topic }) => topic))];
  const calculationTopics =
    course === "pharmacokinetics"
      ? topics.filter(
          (topic) =>
            eligibleTemplates(
              course,
              objectives.filter((item) => item.topic === topic),
            ).length > 0,
        )
      : [];
  const examVersions = Object.keys(catalog.data.exams);
  const offlineHealthExams = current === "practice" && !attemptId && await healthExamsUnavailable(course, catalog.data);
  const versions = offlineHealthExams ? [] : examVersions;
  const hasMocks = versions.some(isMockVersion);
  const format = {
    ...(course === "pharmaceutical-care-i-health-module"
      ? { pointsPerQuestion: 2 }
      : course === "pharmacy-practice-iii" && hasMocks ? { pointsPerQuestion: 2.5 } : {}),
    versions: Object.fromEntries(versions.map((version) => {
      const questions = catalog.data.exams[version];
      return [version, { total: questions.length, written: questions.filter((question) => question.fields?.length).length }];
    })),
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
  const hasPremade = versions.length > 0;
  const hasDrills = hasPracticeDrills(hasPremade, calculationTopics);
  const tool = get("tool");
  if (current === "practice" && !attemptId && tool === "drills" && !hasDrills) {
    const nextParams = new URLSearchParams();
    for (const [key, value] of Object.entries(search)) {
      if (key === "tool") continue;
      if (typeof value === "string") nextParams.set(key, value);
      else if (Array.isArray(value)) for (const item of value) nextParams.append(key, item);
    }
    nextParams.set("tool", resolvePracticeTool(tool, hasPremade, calculationTopics));
    redirect(path + "?" + nextParams.toString());
  }
  const practiceTool = resolvePracticeTool(tool, hasPremade, calculationTopics);
  const guestPractice = !user && (current === "practice" || current === "review");
  const revisions = guestPractice ? await guestRevisions(course, catalog.data, versions).catch(() => null) : null;
  const drillableIds = guestPractice && !attemptId && revisions
    ? [...new Set(guestDrillPool(catalog.data, versions).flatMap(q => q.objectiveIds))] : [];
  // Preserve verified evidencePages and coveragePriority so guest Objectives
  // can link directly to cited PDF pages and filter prioritized objectives.
  const guestObjectives = catalog.data.objectives.map(({ id, title, topic, coveragePriority, evidencePages }) => ({
    id,
    title,
    topic,
    ...(coveragePriority ? { coveragePriority } : {}),
    ...(evidencePages?.length ? { evidencePages } : {}),
  }));
  const activeIds = new Set(objectives.map(o => o.id));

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
        focus={attemptId ? { label: catalog.title, href: get("section") === "history" || get("section") === "queue"
          ? path + "?view=review&section=" + get("section") + (["missed", "flagged"].includes(get("filter") ?? "") ? "&filter=" + get("filter") : "")
          : path + "?view=practice" } : undefined}
      />
      <main
        className={
          "frame course-page" +
          (attemptId ? " focus-page" : "")
        }
        id="main-content"
      >
        {!attemptId && (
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
              calculationTopics={calculationTopics}
              attempt={attemptId}
              question={get("question")}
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
            ) : (
              <GuestPractice documents={documents}
                course={course}
                customOnly={catalog.customOnly}
                examDetails={format.versions}
                revisions={revisions}
                drillableIds={drillableIds}
                calculationDocuments={catalog.data.documents.map(({ id, title }) => ({ id, title }))}
                calculationTopics={calculationTopics}
                objectives={guestObjectives.filter(o => activeIds.has(o.id))}
                historicalObjectives={catalog.data.finalScope ? guestObjectives : undefined}
                hasPremade={hasPremade}
                practicePdf={offlineHealthExams ? undefined : practicePdf}
                formulaPages={format.formulaPages}
                suggestedMinutes={format.suggestedMinutes}
                pointsPerQuestion={format.pointsPerQuestion}
                initialAttempt={attemptId}
                initialQuestion={get("question")}
                initialSection={current === "review" ? "review" : practiceTool}
              />
            )}
          </>
        )}
      </main>
    </>
  );
}
