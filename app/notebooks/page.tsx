import { chatAllowed } from "@/lib/chat/access";
import { activeCourses } from "@/lib/finals/catalog";
import { config, isOwner } from "@/lib/finals/db";
import { getAccount } from "@/app/account";
import { SiteHeader } from "@/components/finals/Shell";
import { StudyNotebook, type NotebookCourseOption } from "@/components/finals/StudyNotebook";

export const dynamic = "force-dynamic";

const notebooks: Record<string, string> = {
  "pharmacy-practice-iii": "4cf56715-53fa-4caa-a1ee-b2185f226c30",
  "principles-of-drug-action-ii": "c4349bc4-41db-4b34-bee4-e45d3de57cc8",
  "pharmaceutical-biotechnology": "32b20798-a490-41e0-bdd1-99c6e6f9f3b2",
  "pharmaceutical-care-i-health-module": "f5fde64f-67b8-4734-9ec2-cfe8e6f5c9ac",
  pharmacokinetics: "45806d9a-eec5-41db-ba1f-41dc841858c2",
};

const courseOptions: NotebookCourseOption[] = activeCourses.map(({ id, title, code }) => ({
  id,
  title,
  code,
  externalNotebookUrl: notebooks[id]
    ? "https://notebook.google.com/notebook/" + notebooks[id]
    : undefined,
}));

export const metadata = { title: "Study Notebook" };

export default async function Notebooks() {
  const user = await getAccount();
  const canChat = chatAllowed(user);

  return (
    <>
      <SiteHeader
        library
        signedIn={Boolean(user)}
        showChat={canChat}
        returnTo="/notebooks"
        owner={Boolean(user && config.FINALS_MAINTENANCE === "true" && isOwner(user))}
      />
      <StudyNotebook courses={courseOptions} />
    </>
  );
}
