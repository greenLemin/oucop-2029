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

export type MaterialTutorMode = "ask" | "guide" | "quiz" | "cards" | "teach";

export interface MaterialGroupDisclosureOptions {
  searchQuery?: string;
  groupFilter: string;
  pairExams: boolean;
  isFirstGroup: boolean;
}

export function shouldOpenMaterialGroup({
  searchQuery,
  groupFilter,
  pairExams,
  isFirstGroup,
}: MaterialGroupDisclosureOptions): boolean {
  return (
    Boolean(searchQuery?.trim()) ||
    groupFilter !== "all" ||
    pairExams ||
    isFirstGroup
  );
}

export interface BuildMaterialTutorHrefOptions {
  course: string;
  documentId: string;
  mode?: MaterialTutorMode;
  page?: string | number | null;
  maxPages?: number;
  compareDocumentId?: string | null;
}

function parseValidMaterialPage(
  page: string | number | null | undefined,
  maxPages?: number,
): number | undefined {
  let parsed: number;
  if (typeof page === "number") {
    parsed = page;
  } else if (typeof page === "string") {
    const trimmed = page.trim();
    if (!/^\d+$/.test(trimmed)) return undefined;
    parsed = Number(trimmed);
  } else {
    return undefined;
  }
  if (!Number.isInteger(parsed) || parsed < 1) return undefined;
  if (maxPages !== undefined && (!Number.isFinite(maxPages) || parsed > maxPages)) {
    return undefined;
  }
  return parsed;
}

export function buildMaterialTutorHref({
  course,
  documentId,
  mode,
  page,
  maxPages,
  compareDocumentId,
}: BuildMaterialTutorHrefOptions): string {
  const params = new URLSearchParams();
  params.set("view", "tutor");
  params.append("document", documentId);
  const compareId = compareDocumentId?.trim();
  const isComparing = Boolean(compareId && compareId !== documentId);
  if (isComparing && compareId) {
    params.append("document", compareId);
  } else if (mode) {
    params.set("mode", mode);
  }
  const validPage = parseValidMaterialPage(page, maxPages);
  if (validPage !== undefined) {
    params.set("page", String(validPage));
  }
  return `/courses/${encodeURIComponent(course)}?${params.toString()}`;
}
