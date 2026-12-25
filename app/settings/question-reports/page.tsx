import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AiOverview } from "@/components/finals/AiOverview";
import { getAccount } from "../../account";
import { chatAllowed } from "@/lib/chat/access";
import { activeCourses } from "@/lib/finals/catalog";
import { Label, OwnerToolsNav, SiteHeader } from "@/components/finals/Shell";
import { QuestionReportAdmin } from "@/components/finals/QuestionReportAdmin";
import { config, isOwner } from "@/lib/finals/db";

const courseList = activeCourses.map(({ id, title, code }) => ({
  id,
  title,
  code,
}));

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Question maintenance" };

export default async function QuestionReportsPage() {
  const user = await getAccount();
  if (!user || !isOwner(user)) notFound();
  return (
    <>
      <SiteHeader
        owner={config.FINALS_MAINTENANCE === "true"}
        showChat={chatAllowed(user)}
        returnTo="/settings/question-reports"
        courses={courseList}
      />
      <main className="frame admin-layout" id="main-content">
        <header className="admin-heading">
          <Label>Owner tools</Label>
          <h1>Question maintenance</h1>
          <p>
            Review reported questions and verify course-grounded corrections.
          </p>
        </header>
        <OwnerToolsNav current="question-reports" />
        <QuestionReportAdmin />
        <AiOverview />
      </main>
    </>
  );
}
