import { notFound } from "next/navigation";
import { getAccount } from "@/app/account";
import { OwnerSettingsShell } from "@/components/finals/OwnerSettingsShell";
import { chatAllowed } from "@/lib/chat/access";
import { COPY } from "@/lib/copy";
import { isOwner } from "@/lib/finals/db";

export const dynamic = "force-dynamic";
export const metadata = { title: COPY.ownerSettings.tabs.questionMaintenance };

export default async function QuestionReportsPage() {
  const user = await getAccount();
  if (!user || !isOwner(user)) notFound();
  return (
    <OwnerSettingsShell
      activeTab="question-reports"
      showChat={chatAllowed(user)}
    />
  );
}
