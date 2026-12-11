import { notFound } from "next/navigation";
import { getChatGPTUser } from "@/app/chatgpt-auth";
import { chatAllowed } from "@/lib/chat/access";
import { isOwner } from "@/lib/finals/db";
import { ChatDesk } from "@/components/chat/ChatDesk";

export const dynamic = "force-dynamic";
export default async function ChatPage() {
  const user = await getChatGPTUser();
  if (!chatAllowed(user?.userId)) notFound();
  return <ChatDesk owner={Boolean(user && isOwner(user))} />;
}
