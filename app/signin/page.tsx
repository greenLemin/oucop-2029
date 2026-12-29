import type { Metadata } from "next";
import { headers } from "next/headers";
import { SignInForm } from "@/components/auth/SignInForm";
import { safeRelativeReturnPath } from "@/lib/account-links";
import {
  guestReturnLabel,
  guestReturnPath,
  parseSignInError,
  parseSignInMode,
  parseSignInStatus,
  readSignInEmailCookie,
} from "@/lib/signin";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Sign in",
  description:
    "Sign in, create an account, or reset your password for P2 Finals Launcher.",
};

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default async function SignInPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const params = await searchParams;
  const requestHeaders = await headers();

  const returnTo = safeRelativeReturnPath(firstParam(params.return_to) || "/");
  const guestHref = guestReturnPath(returnTo);
  const tokenHash = (firstParam(params.token_hash) ?? "").trim();
  const isRecoveryLink =
    firstParam(params.type) === "recovery" && tokenHash.length > 0;

  const initialMode = isRecoveryLink
    ? "recovery"
    : parseSignInMode(firstParam(params.mode));
  const initialError = parseSignInError(firstParam(params.error));
  const initialStatus = parseSignInStatus(firstParam(params.status));
  const initialEmail = readSignInEmailCookie(requestHeaders.get("cookie"));

  return (
    <SignInForm
      initialMode={initialMode}
      initialEmail={initialEmail}
      initialError={initialError}
      initialStatus={initialStatus}
      initialTokenHash={isRecoveryLink ? tokenHash : ""}
      returnTo={returnTo}
      guestHref={guestHref}
      guestLabel={guestReturnLabel(guestHref)}
    />
  );
}
