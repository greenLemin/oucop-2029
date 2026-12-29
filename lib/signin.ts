import { safeRelativeReturnPath } from "./account-links";
import { readAuthCookie } from "./auth-outage";
import { findCourseSummary } from "./finals/course-meta";

export const SIGNIN_EMAIL_COOKIE = "oucop_signin_email";
export const SIGNIN_RECOVERY_COOKIE = "oucop_recovery";
const MAX_EMAIL_COOKIE_LENGTH = 320;
const MAX_RECOVERY_COOKIE_LENGTH = 4096;

export type SignInMode = "signin" | "create" | "reset" | "recovery";

export type SignInErrorCode =
  | "invalid_credentials"
  | "rate_limited"
  | "unavailable"
  | "missing_email"
  | "password_too_short"
  | "password_mismatch"
  | "invalid_recovery"
  | "update_failed";

export type SignInStatusCode =
  | "confirm_email"
  | "reset_sent"
  | "password_updated";

export type SignInFeedback = {
  tone: "error" | "success";
  message: string;
};

const ERROR_MESSAGES: Readonly<Record<SignInErrorCode, string>> = {
  invalid_credentials: "Check your email and password, then try again.",
  rate_limited: "Too many attempts. Try again later.",
  unavailable:
    "Sign-in is temporarily unavailable. Try again in a moment or continue as guest.",
  missing_email: "Enter your email address, then try again.",
  password_too_short: "Password must be at least 8 characters.",
  password_mismatch: "Passwords do not match. Re-enter your new password.",
  invalid_recovery:
    "This password reset link is invalid or has expired. Request a new link below.",
  update_failed:
    "Could not update your password. Choose a stronger password or request a new reset link.",
};

const STATUS_MESSAGES: Readonly<Record<SignInStatusCode, string>> = {
  confirm_email: "Check your email to confirm your account, then sign in.",
  reset_sent:
    "If an account matches that email, we sent a password reset link. Check your inbox to continue.",
  password_updated: "Your password has been updated. Sign in with your new password.",
};

export function parseSignInMode(value: string | null | undefined): SignInMode {
  if (
    value === "signin" ||
    value === "create" ||
    value === "reset" ||
    value === "recovery"
  ) {
    return value;
  }
  return "signin";
}

export function parseSignInError(
  value: string | null | undefined,
): SignInErrorCode | null {
  if (!value) return null;
  return Object.hasOwn(ERROR_MESSAGES, value) ? (value as SignInErrorCode) : null;
}

export function parseSignInStatus(
  value: string | null | undefined,
): SignInStatusCode | null {
  if (!value) return null;
  return Object.hasOwn(STATUS_MESSAGES, value)
    ? (value as SignInStatusCode)
    : null;
}

export function getSignInFeedback(
  error: SignInErrorCode | null,
  status: SignInStatusCode | null,
): SignInFeedback | null {
  if (error) {
    return { tone: "error", message: ERROR_MESSAGES[error] };
  }
  if (status) {
    return { tone: "success", message: STATUS_MESSAGES[status] };
  }
  return null;
}

export function buildSignInRedirectPath(options: {
  returnTo?: string | null;
  mode?: SignInMode;
  error?: SignInErrorCode | null;
  status?: SignInStatusCode | null;
}): string {
  const params = new URLSearchParams();
  const safeReturn = safeRelativeReturnPath(options.returnTo || "/");
  if (safeReturn !== "/") {
    params.set("return_to", safeReturn);
  }
  if (options.mode && options.mode !== "signin") {
    params.set("mode", options.mode);
  }
  if (options.error) {
    params.set("error", options.error);
  } else if (options.status) {
    params.set("status", options.status);
  }
  const query = params.toString();
  return query ? `/signin?${query}` : "/signin";
}

export function formatSignInEmailCookie(email: string): string | null {
  const trimmed = email.trim().slice(0, MAX_EMAIL_COOKIE_LENGTH);
  if (!trimmed) return null;
  return `${SIGNIN_EMAIL_COOKIE}=${encodeURIComponent(trimmed)}; Path=/signin; HttpOnly; Secure; SameSite=Lax; Max-Age=120`;
}

export function clearSignInEmailCookie(): string {
  return `${SIGNIN_EMAIL_COOKIE}=; Path=/signin; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

export function readSignInEmailCookie(
  cookieHeader: string | null | undefined,
): string {
  const raw = readAuthCookie(cookieHeader, SIGNIN_EMAIL_COOKIE);
  if (!raw) return "";
  try {
    return decodeURIComponent(raw).trim().slice(0, MAX_EMAIL_COOKIE_LENGTH);
  } catch {
    return "";
  }
}

export function formatRecoveryCookie(token: string): string | null {
  const trimmed = token.trim();
  if (!trimmed || trimmed.length > MAX_RECOVERY_COOKIE_LENGTH) return null;
  const encoded = encodeURIComponent(trimmed);
  if (encoded.length > MAX_RECOVERY_COOKIE_LENGTH) return null;
  return `${SIGNIN_RECOVERY_COOKIE}=${encoded}; Path=/signin; HttpOnly; Secure; SameSite=Lax; Max-Age=600`;
}

export function clearRecoveryCookie(): string {
  return `${SIGNIN_RECOVERY_COOKIE}=; Path=/signin; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

export function readRecoveryCookie(
  cookieHeader: string | null | undefined,
): string {
  const raw = readAuthCookie(cookieHeader, SIGNIN_RECOVERY_COOKIE);
  if (!raw) return "";
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded.length <= MAX_RECOVERY_COOKIE_LENGTH ? decoded : "";
  } catch {
    return "";
  }
}

export function guestReturnPath(returnTo: string): string {
  const safePath = safeRelativeReturnPath(returnTo);
  const { pathname } = new URL(safePath, "https://app.local");
  if (
    pathname === "/" ||
    pathname === "/notebooks" ||
    /^\/courses\/[^/]+/.test(pathname)
  ) {
    return safePath;
  }
  return "/";
}

export function guestReturnLabel(returnTo: string): string {
  const safePath = guestReturnPath(returnTo);
  const courseMatch = /^\/courses\/([^/?#]+)/.exec(safePath);
  if (courseMatch) {
    const course = findCourseSummary(courseMatch[1]);
    if (course) {
      return `Continue as guest · Return to ${course.code ?? course.title}`;
    }
  }
  return "Continue as guest";
}
