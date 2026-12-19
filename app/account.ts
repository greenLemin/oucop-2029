import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { accountSignInPath } from "@/lib/account-links";
import { database } from "@/db";

export async function getAccount() {
  const token = (await headers())
    .get("cookie")
    ?.match(/(?:^|;\s*)oucop_access=([^;]+)/)?.[1];
  if (!token) return null;
  try {
    const { data, error } = await database().auth.getUser(token);
    if (error) {
      console.error("account_auth_error", {
        code: error.code ?? error.status ?? "unknown",
      });
      return null;
    }
    const user = data?.user;
    if (!user?.email || !user.email_confirmed_at) return null;
    return {
      userId: user.id,
      email: user.email,
      displayName: user.email,
      fullName: null,
      admin: user.app_metadata?.oucop_admin === true,
    };
  } catch (error) {
    console.error("account_auth_exception", {
      name: error instanceof Error ? error.name : "Unknown",
    });
    return null;
  }
}
export async function requireAccount(returnTo: string) {
  const user = await getAccount();
  if (!user) redirect(accountSignInPath(returnTo));
  return user;
}
