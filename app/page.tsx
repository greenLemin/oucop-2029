import { chatAllowed } from "@/lib/chat/access";
import { getAccountStatus } from "./account";
import { SiteHeader } from "@/components/finals/Shell";
import { Bookshelf } from "@/components/finals/Bookshelf";
import { AuthOutageNotice } from "@/components/finals/RouteStatus";
import { activeCourses, courseExamVersions, findCourse } from "@/lib/finals/catalog";
import { calculationDrillCapabilities } from "@/lib/finals/calculation-templates";
import { finalObjectives } from "@/lib/finals/final-scope";
import { latestLauncherPractice, latestLauncherResult, launcherReadiness } from "@/lib/finals/attempts";
import { config, isOwner } from "@/lib/finals/db";
import { healthExamsUnavailable } from "@/lib/finals/guest-bank";
import { getPracticeCapabilities } from "@/lib/finals/practice-tools";
import { GuestMerge } from "@/components/finals/GuestMerge";

export const dynamic = "force-dynamic";

const staticCourses = activeCourses.map(({ id, title, code, customOnly }) => {
  const data = findCourse(id)!.data;
  const objectives = finalObjectives(data);
  return {
    id,
    title,
    code,
    customOnly,
    data,
    examVersions: courseExamVersions(data),
    calculationTopics: calculationDrillCapabilities(id, objectives).topics,
    documents: data.documents.length,
    objectives: objectives.length,
  };
});

export default async function Launcher() {
  const { user, authUnavailable } = await getAccountStatus();
  const canChat = chatAllowed(user);
  const owner = Boolean(user && isOwner(user));
  const healthCourse = staticCourses.find(({ id }) => id === "pharmaceutical-care-i-health-module");
  const [resume, recent, readiness, offlineHealthExams] = await Promise.all([
    user ? latestLauncherPractice(user.userId).catch(() => null) : Promise.resolve(null),
    user ? latestLauncherResult(user.userId).catch(() => null) : Promise.resolve(null),
    user ? launcherReadiness(user.userId).catch(() => ({})) : Promise.resolve({}),
    healthCourse ? healthExamsUnavailable(healthCourse.id, healthCourse.data).catch(() => true) : Promise.resolve(false),
  ]);
  const courses = staticCourses.map(({ id, title, code, customOnly, examVersions, calculationTopics, documents, objectives }) => {
    const versions = id === "pharmaceutical-care-i-health-module" && offlineHealthExams ? [] : examVersions;
    const { hasPremade, hasDrills } = getPracticeCapabilities({ versions, calculationTopics });
    return {
      id,
      title,
      code,
      customOnly,
      exams: versions.length,
      documents,
      objectives,
      hasPremade,
      hasDrills,
    };
  });

  return (
    <>
      <SiteHeader
        library
        signedIn={Boolean(user)}
        showChat={canChat}
        owner={Boolean(owner && config.FINALS_MAINTENANCE === "true")}
      />
      <main className="frame launcher" id="main-content">
        {authUnavailable && <AuthOutageNotice />}
        {user && <GuestMerge />}
        <Bookshelf courses={courses} signedIn={Boolean(user)} resume={resume} recent={recent} readiness={readiness} />
        {owner && (
          <div className="owner-tools">
            <a className="text-link" href={"/settings/question-reports"} rel="noreferrer">Question maintenance</a>
          </div>
        )}
      </main>
    </>
  );
}
