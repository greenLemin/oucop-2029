import type { Source } from "./types";

export function courseLink(course: string) {
  return "/courses/" + encodeURIComponent(course);
}

export function courseApi(course: string) {
  return "/api/finals/" + encodeURIComponent(course);
}

export function sourceLink(course: string, source: Source, download = false) {
  return (
    courseApi(course) +
    "/file/" +
    encodeURIComponent(source.documentId) +
    (download
      ? "?download=1"
      : source.page && source.page > 0
        ? "#page=" + source.page
        : "")
  );
}

export type ParsedCoursePdfHref = {
  course: string;
  documentId: string;
  page: number | null;
};

export function parseCoursePdfHref(
  href: string | null | undefined,
): ParsedCoursePdfHref | null {
  if (!href) return null;
  const match =
    /^(?:https?:\/\/[^/]+)?\/api\/finals\/([^/?#]+)\/file\/([^/?#]+)(?:\?[^#]*)?(?:#(.*))?$/i.exec(
      href.trim(),
    );
  if (!match) return null;
  try {
    const course = decodeURIComponent(match[1]);
    const documentId = decodeURIComponent(match[2]);
    if (!course || !documentId) return null;
    const hash = match[3] ?? "";
    const pageMatch = /(?:^|&)page=(\d+)/i.exec(hash);
    const parsedPage = pageMatch ? Number.parseInt(pageMatch[1], 10) : null;
    const page =
      parsedPage && Number.isInteger(parsedPage) && parsedPage > 0
        ? parsedPage
        : null;
    return { course, documentId, page };
  } catch {
    return null;
  }
}
