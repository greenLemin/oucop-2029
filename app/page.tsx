import { cookies } from "next/headers";
import { chatAllowed } from "@/lib/chat/access";
import { getAccount } from "./account";
import { SiteHeader } from "@/components/finals/Shell";
import { Bookshelf } from "@/components/finals/Bookshelf";
import { activeCourses } from "@/lib/finals/catalog";
import { findCourseMeta } from "@/lib/finals/catalog-meta";
import { launcherStudySummary, latestLauncherPractice, latestLauncherResult } from "@/lib/finals/attempts";
import { config, isOwner } from "@/lib/finals/db";
import { GuestMerge } from "@/components/finals/GuestMerge";

export const dynamic = "force-dynamic";

const courses = activeCourses.map(({ id, title, code, customOnly }) => {
  const meta = findCourseMeta(id)!;
  return {
    id, title, code, customOnly,
    exams: meta.exams,
    documents: meta.documentCount,
    objectives: meta.objectives,
  };
});

export default async function Launcher() {
  const [user, cookieStore] = await Promise.all([getAccount(), cookies()]);
  const initialList = cookieStore.get("p2-finals-course-view")?.value === "list";
  const canChat = chatAllowed(user);
  const [resume, recent, studySummary] = user ? await Promise.all([
    latestLauncherPractice(user.userId).catch(() => null),
    latestLauncherResult(user.userId).catch(() => null),
    launcherStudySummary(user.userId).catch(() => null),
  ]) : [null, null, null];

  return (
    <>
      <SiteHeader
        library
        signedIn={Boolean(user)}
        showChat={canChat}
        owner={Boolean(user && config.FINALS_MAINTENANCE === "true" && isOwner(user))}
      />
      <main className="frame launcher" id="main-content">
        {user && <GuestMerge />}
        <Bookshelf
          courses={courses}
          signedIn={Boolean(user)}
          resume={resume}
          recent={recent}
          studySummary={studySummary}
          initialList={initialList}
        />
        {canChat && (
          <div className="owner-tools">
            <a className="text-link" href={"/settings/question-reports"} rel="noreferrer">Question maintenance</a>
          </div>
        )}
      </main>
    </>
  );
}
