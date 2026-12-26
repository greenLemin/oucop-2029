import { safeRelativeReturnPath } from "@/lib/account-links";

const THREAD_ID_PATTERN = /^[a-zA-Z0-9_-]{1,100}$/;

export function sanitizeThreadId(value: unknown): string | undefined {
  return typeof value === "string" && THREAD_ID_PATTERN.test(value)
    ? value
    : undefined;
}

export function resolveInitialThreadId({
  tutorThread,
  initialThread,
}: {
  tutorThread?: string | null;
  initialThread?: string | null;
}): string | undefined {
  return sanitizeThreadId(tutorThread) ?? sanitizeThreadId(initialThread);
}

export function chatSignInReturnTo({
  returnTo,
  courseHref,
  currentThreadId,
  initialThreadId,
}: {
  returnTo?: string;
  courseHref?: string;
  currentThreadId?: string | null;
  initialThreadId?: string | null;
}): string {
  const base = safeRelativeReturnPath(
    returnTo ?? (courseHref ? courseHref + "?view=tutor" : "/chat"),
  );
  const threadId =
    sanitizeThreadId(currentThreadId) ?? sanitizeThreadId(initialThreadId);
  if (!threadId) return base;
  try {
    const url = new URL(base, "https://app.local");
    if (url.origin !== "https://app.local") return "/";
    url.searchParams.set("thread", threadId);
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return base;
  }
}
