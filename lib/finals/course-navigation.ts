export type CourseTab = "practice" | "review" | "tutor" | "materials" | "ask";

export type ExamAttemptState = "idle" | "active" | "submitted" | "failed";

export type CourseWorkspaceKind = "materials" | "exam" | "review" | "practice";

export function deriveExamAttemptState(
  attempt: { submittedAt: number | null } | null | undefined,
  loadError?: string,
): ExamAttemptState {
  if (attempt) {
    return attempt.submittedAt === null ? "active" : "submitted";
  }
  if (loadError) {
    return "failed";
  }
  return "idle";
}

export function examFocusAfterAttemptState(state: ExamAttemptState): boolean {
  return state === "active";
}

export function examDocumentTitle(
  courseTitle: string,
  state: ExamAttemptState,
): string | undefined {
  if (state === "active") return `${courseTitle} · Exam focus`;
  if (state === "submitted") return `${courseTitle} · Review`;
  return undefined;
}

export function resolveActiveCourseTab(
  initialTab: CourseTab,
  attemptState: ExamAttemptState,
): CourseTab {
  return attemptState === "submitted" ? "review" : initialTab;
}

export function shouldRewriteReviewView(href: string): boolean {
  return new URL(href).searchParams.get("view") !== "review";
}

export function ensureReviewViewHref(href: string): string {
  const url = new URL(href);
  if (url.searchParams.get("view") === "review") return href;
  url.searchParams.set("view", "review");
  return url.toString();
}

export function resolveCourseWorkspaceKind(
  view: CourseTab,
  attempt?: string,
): CourseWorkspaceKind {
  if (view === "materials") return "materials";
  if (attempt) return "exam";
  if (view === "review") return "review";
  return "practice";
}
