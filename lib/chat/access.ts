import { getChatGPTUser } from "@/app/chatgpt-auth";
import { config, FinalsError } from "@/lib/finals/db";

export function chatAllowed(userId?: string) {
  return (
    config.FINALS_PRIVATE_CHAT === "true" &&
    Boolean(userId && userId === config.GUIDED_LEARNING_OWNER_ID)
  );
}

export async function requireChat(request: Request) {
  const user = await getChatGPTUser();
  if (!user || !chatAllowed(user.userId))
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
