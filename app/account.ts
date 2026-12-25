import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { accountSignInPath } from "@/lib/account-links";
import { database } from "@/db";

export type Account = {
  userId: string;
  email: string;
  displayName: string;
  fullName: null;
  admin: boolean;
};

export type AccountStatus = {
  user: Account | null;
  authUnavailable: boolean;
};

export function isAuthOutageError(error: unknown): boolean {
  if (!error || typeof error !== "object") return true;
  const candidate = error as { status?: unknown; name?: unknown };
  if (candidate.name === "AuthRetryableFetchError") return true;
  if (typeof candidate.status !== "number") return true;
  return (
    candidate.status === 0 ||
    candidate.status === 408 ||
    candidate.status === 429 ||
    candidate.status >= 500
  );
}

export async function getAccountStatus(): Promise<AccountStatus> {
  const requestHeaders = await headers();
  const refreshOutage = requestHeaders.get("x-oucop-auth-outage") === "1";
  const token = requestHeaders
    .get("cookie")
    ?.match(/(?:^|;\s*)oucop_access=([^;]+)/)?.[1];
  if (!token) {
    return { user: null, authUnavailable: refreshOutage };
  }
  try {
    const { data, error } = await database().auth.getUser(token);
    if (error) {
      const outage = isAuthOutageError(error);
      console.error("account_auth_error", {
        code: error.code ?? error.status ?? "unknown",
        outage,
      });
      return { user: null, authUnavailable: outage || refreshOutage };
    }
    const user = data?.user;
    if (!user?.email || !user.email_confirmed_at) {
      return { user: null, authUnavailable: false };
    }
    return {
      user: {
        userId: user.id,
        email: user.email,
        displayName: user.email,
        fullName: null,
        admin: user.app_metadata?.oucop_admin === true,
      },
      authUnavailable: false,
    };
  } catch (error) {
    console.error("account_auth_exception", {
      name: error instanceof Error ? error.name : "Unknown",
    });
    return { user: null, authUnavailable: true };
  }
}

export async function getAccount(): Promise<Account | null> {
  const { user } = await getAccountStatus();
  return user;
}

export async function requireAccount(returnTo: string): Promise<Account> {
  const user = await getAccount();
  if (!user) redirect(accountSignInPath(returnTo));
  return user;
}
