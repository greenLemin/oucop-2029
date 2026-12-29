import { getApiAccount } from "@/app/account";
import { expectsSignedInChat } from "@/lib/chat/auth";
import { assertSameOrigin, config, FinalsError } from "@/lib/finals/db";

export function chatAllowed(user?: {admin?:boolean} | null) {
  return (
    config.FINALS_PRIVATE_CHAT === "true" &&
    user?.admin === true
  );
}

export async function requireChat(request: Request) {
  const user = await getApiAccount();
  if (!user) {
    if (config.FINALS_PRIVATE_CHAT === "true" && expectsSignedInChat(request)) {
      assertSameOrigin(request);
      throw new FinalsError("Your session expired. Sign in to continue.", 401);
    }
    throw new FinalsError("Chat is unavailable.", 404);
  }
  if (!chatAllowed(user))
    throw new FinalsError("Chat is unavailable.", 404);
  assertSameOrigin(request);
  return user;
}
