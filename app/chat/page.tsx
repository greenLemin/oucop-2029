import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getAccount } from "@/app/account";
import { chatAllowed } from "@/lib/chat/access";
import { sanitizeThreadId } from "@/lib/chat/thread-return";
import { isOwner } from "@/lib/finals/db";
import { ChatDesk } from "@/components/chat/ChatDesk";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Study Chat" };

type PageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export default async function ChatPage({ searchParams }: PageProps) {
  const user = await getAccount();
  if (!chatAllowed(user)) notFound();
  const search = await searchParams;
  const initialThread = sanitizeThreadId(search.thread);
  return (
    <ChatDesk
      owner={Boolean(user && isOwner(user))}
      accountId={user?.userId}
      initialThread={initialThread}
    />
  );
}
