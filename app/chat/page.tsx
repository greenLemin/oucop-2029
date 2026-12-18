import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getAccount } from "@/app/account";
import { chatAllowed } from "@/lib/chat/access";
import { isOwner } from "@/lib/finals/db";
import { ChatDesk } from "@/components/chat/ChatDesk";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Study Chat" };
export default async function ChatPage() {
  const user = await getAccount();
  if (!chatAllowed(user)) notFound();
  return <ChatDesk owner={Boolean(user && isOwner(user))} />;
}
