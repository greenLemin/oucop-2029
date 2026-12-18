import { getAccount } from "@/app/account";
import { config, FinalsError, requireSameOrigin } from "@/lib/finals/db";

export function chatAllowed(user?: {admin?:boolean} | null) {
  return (
    config.FINALS_PRIVATE_CHAT === "true" &&
    user?.admin === true
  );
}

export async function requireChat(request: Request) {
  const user = await getAccount();
  if (!user || !chatAllowed(user))
    throw new FinalsError("Chat is unavailable.", 404);
  requireSameOrigin(request);
  return user;
}
