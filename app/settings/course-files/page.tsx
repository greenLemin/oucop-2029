import { notFound } from "next/navigation";
import { getAccount } from "@/app/account";
import { OwnerSettingsShell } from "@/components/finals/OwnerSettingsShell";
import { chatAllowed } from "@/lib/chat/access";
import { COPY } from "@/lib/copy";
import { courses, findCourse } from "@/lib/finals/catalog";
import { isOwner } from "@/lib/finals/db";

export const dynamic = "force-dynamic";
export const metadata = { title: COPY.ownerSettings.tabs.courseSetup };

export default async function SetupPage({
  searchParams,
}: {
  searchParams: Promise<{ course?: string }>;
}) {
  const user = await getAccount();
  if (!user || !isOwner(user)) notFound();
  const requested = (await searchParams).course;
  const course = findCourse(requested ?? courses[0]?.id);
  if (!course) notFound();
  return (
    <OwnerSettingsShell
      activeTab="course-setup"
      courseId={course.id}
      showChat={chatAllowed(user)}
    />
  );
}
