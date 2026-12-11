import type { Source } from "./types";

export function courseLink(course: string) {
  return "/courses/" + encodeURIComponent(course);
}

export function courseApi(course: string) {
  return "/api/finals/" + encodeURIComponent(course);
}

export function sourceLink(course: string, source: Source, download = false) {
  return courseApi(course) + "/file/" + encodeURIComponent(source.documentId) +
    (download ? "?download=1" : source.page && source.page > 0 ? "#page=" + source.page : "");
}
