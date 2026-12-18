import { headers } from "next/headers";
import { getAccount } from "@/app/account";
import { guestQuotaId, guestSession, requireGuestSameOrigin } from "@/lib/finals/guest-ai";
import { FinalsError } from "@/lib/finals/db";

export function chatAllowed() { return true; }

export async function chatIdentityFromHeaders() {
  const account = await getAccount();
  if (account) return account;
  const cookie = (await headers()).get("cookie") || "";
  const value = cookie.match(/(?:^|;\s*)oucop_chat_guest=([^;]+)/)?.[1];
  if (!value) return null;
  const session = await guestSession(new Request("https://local.invalid", {headers:{cookie:`p2_finals_guest=${value}`}}));
  if (session.setCookie?.split(";")[0] !== `p2_finals_guest=${value}`) {
    // guestSession renews the signature on every call. Verify the nonce instead.
    if (!value.split(".").includes(session.id)) return null;
  }
  return {userId: guestQuotaId(session)};
}

export async function requireChat(request: Request) {
  requireGuestSameOrigin(request);
  const user = await chatIdentityFromHeaders();
  if (!user) throw new FinalsError("Chat session unavailable.", 401);
  return user;
}
