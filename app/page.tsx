import { headers } from "next/headers";
import { chatAllowed } from "@/lib/chat/access";
import { getAccountStatus } from "./account";
import { SiteHeader } from "@/components/finals/Shell";
import { Bookshelf } from "@/components/finals/Bookshelf";
import { AuthOutageNotice } from "@/components/finals/RouteStatus";
import { activeCourses, courseExamVersions, findCourse } from "@/lib/finals/catalog";
import { readCourseViewCookie } from "@/lib/finals/course-view";
import { finalObjectives } from "@/lib/finals/final-scope";
import { launcherSummary } from "@/lib/finals/attempts";
import { config, isOwner } from "@/lib/finals/db";
import { GuestMerge } from "@/components/finals/GuestMerge";

export const dynamic = "force-dynamic";

const courses = activeCourses.map(({ id, title, code, customOnly }) => {
  const data = findCourse(id)!.data;
  return {
    id, title, code, customOnly,
    exams: courseExamVersions(data).length,
    documents: data.documents.length,
    objectives: finalObjectives(data).length,
  };
});

export default async function Launcher() {
  const [{ user, authUnavailable }, requestHeaders] = await Promise.all([
    getAccountStatus(),
    headers(),
  ]);
  const initialView = readCourseViewCookie(requestHeaders.get("cookie"));
  const canChat = chatAllowed(user);
  const owner = Boolean(user && isOwner(user));
  const initialToday = new Date().toISOString().slice(0, 10);
  const { resume, recent, readiness, study, readinessKnown } = user
    ? await launcherSummary(user.userId).catch(() => ({ resume: null, recent: null, readiness: {}, study: {}, readinessKnown: false }))
    : { resume: null, recent: null, readiness: {}, study: {}, readinessKnown: false };

  return (
    <>
      <SiteHeader
        library
        signedIn={Boolean(user)}
        showChat={canChat}
        owner={Boolean(owner && config.FINALS_MAINTENANCE === "true")}
      />
      <main className="frame launcher" id="main-content">
        <h1 className="sr-only">Study library</h1>
        {authUnavailable && <AuthOutageNotice />}
        {user && <GuestMerge userId={user.userId} />}
        <Bookshelf
          courses={courses}
          signedIn={Boolean(user)}
          resume={resume}
          recent={recent}
          readiness={readiness}
          study={study}
          readinessKnown={readinessKnown}
          initialToday={initialToday}
          initialView={initialView}
        />
        {owner && (
          <div className="owner-tools">
            <a className="text-link" href={"/settings/question-reports"} rel="noreferrer">Question maintenance</a>
          </div>
        )}
      </main>
    </>
  );
}
