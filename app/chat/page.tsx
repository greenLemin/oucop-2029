import { notFound } from "next/navigation";
import { getAccount } from "@/app/account";
import { chatAllowed } from "@/lib/chat/access";
import { activeCourses } from "@/lib/finals/catalog";
import { isOwner } from "@/lib/finals/db";
import { GENERAL_STUDY_COURSE } from "@/lib/finals/study-items";
import { ChatDesk } from "@/components/chat/ChatDesk";

export const dynamic = "force-dynamic";
const studyCourses = [
  { id: GENERAL_STUDY_COURSE, title: "General" },
  ...activeCourses.map(({ id, title }) => ({ id, title })),
];

export default async function ChatPage({
  searchParams,
}: {
  searchParams?: Promise<{ thread?: string | string[] }>;
}) {
  const user = await getAccount();
  if (!chatAllowed(user)) notFound();
  const params = searchParams ? await searchParams : undefined;
  const rawThread = params?.thread;
  const initialThread = Array.isArray(rawThread) ? rawThread[0] : rawThread;
  return (
    <ChatDesk
      owner={Boolean(user && isOwner(user))}
      initialThread={initialThread}
      studyCourses={studyCourses}
    />
  );
}
