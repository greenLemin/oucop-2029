import { getAccount } from "@/app/account";
import { ChatDesk } from "@/components/chat/ChatDesk";

export const dynamic = "force-dynamic";
export default async function ChatPage() {
  return <ChatDesk owner={Boolean((await getAccount())?.admin)} />;
}
