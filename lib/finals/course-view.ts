export const COURSE_VIEW_KEY = "p2-finals-course-view";

export type CourseView = "books" | "list";

export function parseCourseView(value: string | null | undefined): CourseView | null {
  if (value === "books" || value === "list") return value;
  return null;
}

export function readCourseViewCookie(cookieHeader: string | null | undefined): CourseView | null {
  if (!cookieHeader) return null;
  const escapedName = COURSE_VIEW_KEY.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${escapedName}=([^;]+)`));
  return parseCourseView(match?.[1]?.trim());
}

export function formatCourseViewCookie(view: CourseView, secure: boolean): string {
  return `${COURSE_VIEW_KEY}=${view}; Path=/; Max-Age=31536000; SameSite=Lax${secure ? "; Secure" : ""}`;
}
