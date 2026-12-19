import type { Metadata } from "next";
import { AiOverview } from "@/components/finals/AiOverview";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { getAccount } from "../../account";
import { Label, SiteHeader } from "@/components/finals/Shell";
import { QuestionReportAdmin } from "@/components/finals/QuestionReportAdmin";
import { config, isOwner } from "@/lib/finals/db";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Question maintenance" };

export default async function QuestionReportsPage() {
  const user = await getAccount();
  if (!user || !isOwner(user)) notFound();
  return (
    <>
      <SiteHeader owner={config.FINALS_MAINTENANCE === "true"} />
      <main className="frame admin-layout" id="main-content">
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- Vinext deployment uses document navigation. */}
        <a className="back-link" href="/">
          <ArrowLeft size={14} aria-hidden="true" />
          All courses
        </a>
        <header className="admin-heading">
          <Label>Owner tools</Label>
          <h1>Question maintenance</h1>
          <p>
            Review reported questions and verify course-grounded corrections.
          </p>
        </header>
        <QuestionReportAdmin />
        <AiOverview />
      </main>
    </>
  );
}
