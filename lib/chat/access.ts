import { getAccount } from "@/app/account";
import { config, FinalsError } from "@/lib/finals/db";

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
  if (request.method !== "GET" && request.method !== "HEAD") {
    const origin = request.headers.get("origin");
    if (
      (origin && origin !== new URL(request.url).origin) ||
      request.headers.get("sec-fetch-site") === "cross-site"
    ) {
      throw new FinalsError("Open this action from P2 Finals Launcher.", 403);
    }
  }
  return user;
}
