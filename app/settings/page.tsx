import { notFound } from "next/navigation";
import { getAccount } from "@/app/account";
import {
  OwnerSettingsShell,
  type OwnerSettingsTab,
} from "@/components/finals/OwnerSettingsShell";
import { chatAllowed } from "@/lib/chat/access";
import { COPY } from "@/lib/copy";
import { courses, findCourse } from "@/lib/finals/catalog";
import { isOwner } from "@/lib/finals/db";

export const dynamic = "force-dynamic";
export const metadata = { title: COPY.ownerSettings.title };

export default async function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string; course?: string }>;
}) {
  const user = await getAccount();
  if (!user || !isOwner(user)) notFound();
  const params = await searchParams;
  const activeTab: OwnerSettingsTab =
    params.tab === "question-reports" ? "question-reports" : "course-setup";
  if (activeTab === "course-setup" && params.course) {
    if (!findCourse(params.course)) notFound();
  }
  return (
    <OwnerSettingsShell
      activeTab={activeTab}
      courseId={params.course ?? courses[0]?.id}
      showChat={chatAllowed(user)}
    />
  );
}
