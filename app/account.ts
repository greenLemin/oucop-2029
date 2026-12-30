import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { accountSignInPath } from "@/lib/account-links";
import {
  AUTH_OUTAGE_ERROR_MESSAGE,
  AUTH_OUTAGE_HEADER,
  AUTH_OUTAGE_RETRY_AFTER_SECONDS,
  isAuthOutageError,
  readAuthCookie,
} from "@/lib/auth-outage";
import { FinalsError } from "@/lib/finals/errors";
import { database } from "@/db";
import { getErrorName, logError, logWarn } from "@/lib/observability/logger";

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

export { isAuthOutageError };

export async function getAccountStatus(): Promise<AccountStatus> {
  const requestHeaders = await headers();
  const refreshOutage = requestHeaders.get(AUTH_OUTAGE_HEADER) === "1";
  const token = readAuthCookie(requestHeaders.get("cookie"), "oucop_access");
  if (!token) {
    if (refreshOutage) {
      logWarn("account_auth_outage", {
        reason: "refresh_header",
        outage: true,
      });
    }
    return { user: null, authUnavailable: refreshOutage };
  }
  try {
    const { data, error } = await database().auth.getUser(token);
    if (error) {
      const outage = isAuthOutageError(error);
      logError("account_auth_error", {
        code: error.code ?? error.status ?? "unknown",
        outage,
        refreshOutage,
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
    logError("account_auth_exception", {
      name: getErrorName(error),
      outage: true,
      refreshOutage,
    });
    return { user: null, authUnavailable: true };
  }
}

export async function getApiAccount(): Promise<Account | null> {
  const { user, authUnavailable } = await getAccountStatus();
  if (authUnavailable) {
    throw new FinalsError(AUTH_OUTAGE_ERROR_MESSAGE, 503, {
      "Retry-After": AUTH_OUTAGE_RETRY_AFTER_SECONDS,
    });
  }
  return user;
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
