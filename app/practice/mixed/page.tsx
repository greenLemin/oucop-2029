import type { Metadata } from "next";
import { getAccountStatus } from "@/app/account";
import { chatAllowed } from "@/lib/chat/access";
import { activeCourses, courseExamMeta, findCourse, isInactiveCourseStub } from "@/lib/finals/catalog";
import { config, isOwner } from "@/lib/finals/db";
import { courseLink } from "@/lib/finals/links";
import { MIXED_COURSE_ID, MIXED_COURSE_TITLE } from "@/lib/finals/mixed";
import { MixedPracticeWorkspace, type MixedCourseOption } from "@/components/finals/MixedPracticeWorkspace";

export const dynamic = "force-dynamic";

type PageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export async function generateMetadata({ searchParams }: PageProps): Promise<Metadata> {
  const search = await searchParams;
  const attempt = typeof search.attempt === "string" ? search.attempt : undefined;
  const view = typeof search.view === "string" ? search.view : undefined;
  if (attempt && view === "review") return { title: `${MIXED_COURSE_TITLE} · Review` };
  if (attempt) return { title: `${MIXED_COURSE_TITLE} · Exam focus` };
  return { title: `${MIXED_COURSE_TITLE} · OUCOP 2029` };
}

export default async function MixedPracticePage({ searchParams }: PageProps) {
  const search = await searchParams;
  const get = (name: string) => (typeof search[name] === "string" ? search[name] : undefined);
  const attempt = get("attempt");
  const question = get("question");
  const view = get("view");

  const { user } = await getAccountStatus();
  const canChat = chatAllowed(user);
  const owner = Boolean(user && config.FINALS_MAINTENANCE === "true" && isOwner(user));

  const returnParams = new URLSearchParams();
  for (const name of ["view", "attempt", "question"]) {
    const value = get(name);
    if (value) returnParams.set(name, value);
  }
  const returnTo = courseLink(MIXED_COURSE_ID) + (returnParams.size ? "?" + returnParams : "");

  const courses: MixedCourseOption[] = [];
  const objectives = [];

  for (const summary of activeCourses) {
    const catalog = findCourse(summary.id);
    if (!catalog || isInactiveCourseStub(catalog.data)) continue;
    const examMeta = courseExamMeta(catalog.data);
    const examTotal = Object.values(examMeta).reduce((sum, entry) => sum + entry.total, 0);
    const drillTotal = catalog.data.drills?.length ?? 0;
    const bankCount = examTotal + drillTotal;
    courses.push({
      id: summary.id,
      title: summary.title,
      code: summary.code,
      customOnly: Boolean(summary.customOnly),
      bankCount,
    });
    for (const objective of catalog.data.objectives) {
      objectives.push(objective);
    }
  }

  const headerCourses = courses.map(({ id, title, code }) => ({ id, title, code }));

  return (
    <MixedPracticeWorkspace
      userId={user?.userId}
      signedIn={Boolean(user)}
      showChat={canChat}
      owner={owner}
      returnTo={returnTo}
      courses={courses}
      headerCourses={headerCourses}
      objectives={objectives}
      initialAttempt={attempt}
      initialQuestion={question}
      initialView={view}
    />
  );
}
