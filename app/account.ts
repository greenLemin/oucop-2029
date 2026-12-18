import { cache } from "react";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { accountSignInPath } from "@/lib/account-links";
import { database } from "@/db";

export const getAccount = cache(async () => {
  const token = (await headers())
    .get("cookie")
    ?.match(/(?:^|;\s*)oucop_access=([^;]+)/)?.[1];
  if (!token) return null;
  try {
    const result = await database().auth.getUser(token);
    if (result?.error) {
      console.error("getAccount auth lookup failed:", result.error.message);
      return null;
    }
    const user = result?.data?.user;
    if (!user?.email || !user.email_confirmed_at) return null;
    return {
      userId: user.id,
      email: user.email,
      displayName: user.email,
      fullName: null,
      admin: user.app_metadata?.oucop_admin === true,
    };
  } catch (error) {
    console.error("getAccount auth lookup failed:", error);
    return null;
  }
});

export async function requireAccount(returnTo: string) {
  const user = await getAccount();
  if (!user) redirect(accountSignInPath(returnTo));
  return user;
}
