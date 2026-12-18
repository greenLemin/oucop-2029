import { ArrowUpRight } from "lucide-react";
import { getAccount } from "@/app/account";
import { chatAllowed } from "@/lib/chat/access";
import { activeCourses } from "@/lib/finals/catalog";
import { config, isOwner } from "@/lib/finals/db";
import { CourseGlyph, SiteHeader } from "@/components/finals/Shell";

export const dynamic = "force-dynamic";

const notebooks: Record<string, string> = {
  "pharmacy-practice-iii": "4cf56715-53fa-4caa-a1ee-b2185f226c30",
  "principles-of-drug-action-ii": "c4349bc4-41db-4b34-bee4-e45d3de57cc8",
  "pharmaceutical-biotechnology": "32b20798-a490-41e0-bdd1-99c6e6f9f3b2",
  "pharmaceutical-care-i-health-module": "f5fde64f-67b8-4734-9ec2-cfe8e6f5c9ac",
  pharmacokinetics: "45806d9a-eec5-41db-ba1f-41dc841858c2",
};

export const metadata = { title: "Gemini Notebooks" };

export default async function Notebooks() {
  const user = await getAccount();
  const canChat = chatAllowed(user);
  const courseList = activeCourses.map(({ id, title, code }) => ({ id, title, code }));
  const availableCourses = activeCourses.flatMap(({ id, title }) => {
    const notebookId = Object.hasOwn(notebooks, id) ? notebooks[id] : undefined;
    return notebookId ? [{ id, title, notebookId }] : [];
  });

  return (
    <>
      <SiteHeader
        signedIn={Boolean(user)}
        showChat={canChat}
        returnTo="/notebooks"
        owner={Boolean(user && config.FINALS_MAINTENANCE === "true" && isOwner(user))}
        courses={courseList}
      />
      <main id="main-content" className="frame notebook-directory">
        <h1>Gemini Notebooks</h1>
        <p className="muted">Choose a course to open its notebook in a new tab.</p>
        <nav aria-label="Course notebooks" className="book-list">
          {availableCourses.map(({ id, title, notebookId }) => (
            <a
              key={id}
              className="book-link"
              href={"https://notebook.google.com/notebook/" + encodeURIComponent(notebookId)}
              target="_blank"
              rel="noopener noreferrer"
            >
              <CourseGlyph course={id} />
              <strong>{title}</strong>
              <ArrowUpRight size={18} style={{ marginLeft: "auto", flexShrink: 0 }} aria-hidden="true" />
            </a>
          ))}
        </nav>
      </main>
    </>
  );
}
