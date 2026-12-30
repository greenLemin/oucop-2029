import { parseCoursePdfHref, sourceLink } from "./links";
import { MISTAKE_NOTE_PREFIX, sanitizeStudyHref, sanitizeStudySources } from "./mistake-notes";
import {
  formatClippedExcerpt,
  MAX_STUDY_BODY_LENGTH,
  MAX_STUDY_ID_LENGTH,
  MAX_STUDY_TITLE_LENGTH,
} from "./rationale-clip";
import type { StudyItem } from "./study-items";

export const PDF_BOOKMARK_PREFIX = "bookmark:";
export const PDF_CLIP_NOTE_PREFIX = "clip-note:";
export const PDF_CLIP_CARD_PREFIX = "clip-card:";

export type PdfBookmarkEntry = {
  id: string;
  course: string;
  documentId: string;
  page: number;
  title: string;
  href: string;
  updatedAt: number;
};

function normalizePageNumber(page: number): number {
  if (!Number.isFinite(page)) return 1;
  return Math.max(1, Math.floor(page));
}

export function pdfBookmarkId(documentId: string, page: number): string {
  const safePage = normalizePageNumber(page);
  const suffix = `:p:${safePage}`;
  const maxDocLen = Math.max(1, MAX_STUDY_ID_LENGTH - PDF_BOOKMARK_PREFIX.length - suffix.length);
  return `${PDF_BOOKMARK_PREFIX}${documentId.slice(0, maxDocLen)}${suffix}`;
}

export function buildPdfBookmarkItem(input: {
  course: string;
  documentId: string;
  page: number;
  title: string;
  now?: number;
}): StudyItem {
  const safePage = normalizePageNumber(input.page);
  const cleanTitle = (input.title.trim() || input.documentId || "Course document").slice(
    0,
    MAX_STUDY_TITLE_LENGTH,
  );
  const rawHref = sourceLink(input.course, {
    documentId: input.documentId,
    page: safePage,
    label: cleanTitle,
  });
  const href = sanitizeStudyHref(rawHref);
  const sourceLabel = `${cleanTitle} · p. ${safePage}`;
  const sources = sanitizeStudySources(href ? [{ label: sourceLabel, href }] : undefined);

  return {
    id: pdfBookmarkId(input.documentId, safePage),
    kind: "bookmark",
    title: cleanTitle,
    body: "",
    href,
    sources,
    updatedAt: input.now ?? Date.now(),
    deleted: false,
  };
}

export function parsePdfBookmark(
  item: StudyItem | undefined | null,
  expectedCourse?: string,
): PdfBookmarkEntry | null {
  if (!item || item.deleted || item.kind !== "bookmark") return null;
  const candidateHref = item.href || item.sources?.[0]?.href || "";
  const safeHref = sanitizeStudyHref(candidateHref);
  if (!safeHref) return null;
  const parsed = parseCoursePdfHref(safeHref);
  if (!parsed || !parsed.documentId) return null;
  if (expectedCourse && parsed.course !== expectedCourse) return null;
  const page = parsed.page && parsed.page > 0 ? parsed.page : 1;
  return {
    id: item.id,
    course: parsed.course,
    documentId: parsed.documentId,
    page,
    title: item.title.trim() || parsed.documentId,
    href: safeHref,
    updatedAt: item.updatedAt,
  };
}

export function listPdfBookmarks(
  items: readonly StudyItem[],
  expectedCourse?: string,
): PdfBookmarkEntry[] {
  const entries: PdfBookmarkEntry[] = [];
  for (const item of items) {
    const parsed = parsePdfBookmark(item, expectedCourse);
    if (parsed) entries.push(parsed);
  }
  entries.sort(
    (a, b) =>
      b.updatedAt - a.updatedAt ||
      a.title.localeCompare(b.title) ||
      a.page - b.page,
  );
  return entries;
}

export function countBookmarksByDocument(
  bookmarks: readonly PdfBookmarkEntry[],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const bookmark of bookmarks) {
    counts.set(bookmark.documentId, (counts.get(bookmark.documentId) ?? 0) + 1);
  }
  return counts;
}

export function buildPdfClipItem(input: {
  kind: "note" | "card";
  course: string;
  documentId: string;
  page: number;
  title: string;
  text: string;
  now?: number;
}): StudyItem | null {
  const normalizedBody = formatClippedExcerpt(input.text);
  if (!normalizedBody) return null;

  const safePage = normalizePageNumber(input.page);
  const now = input.now ?? Date.now();
  const cleanTitle = input.title.trim() || input.documentId || "Course document";
  const itemTitle = `${cleanTitle} · p. ${safePage}`.slice(0, MAX_STUDY_TITLE_LENGTH);
  const boundedBody = normalizedBody.slice(0, MAX_STUDY_BODY_LENGTH);
  const rawHref = sourceLink(input.course, {
    documentId: input.documentId,
    page: safePage,
    label: cleanTitle,
  });
  const href = sanitizeStudyHref(rawHref);
  const sources = sanitizeStudySources(href ? [{ label: itemTitle, href }] : undefined);

  const prefix = input.kind === "card" ? PDF_CLIP_CARD_PREFIX : PDF_CLIP_NOTE_PREFIX;
  const suffix = `:p${safePage}:${now}`;
  const maxDocLen = Math.max(1, MAX_STUDY_ID_LENGTH - prefix.length - suffix.length);
  const id = `${prefix}${input.documentId.slice(0, maxDocLen)}${suffix}`;

  if (input.kind === "card") {
    return {
      id,
      kind: "card",
      title: itemTitle,
      body: boundedBody,
      href,
      sources,
      dueAt: now,
      streak: 0,
      suspended: false,
      updatedAt: now,
    };
  }

  return {
    id,
    kind: "note",
    title: itemTitle,
    body: boundedBody,
    href,
    sources,
    updatedAt: now,
    deleted: false,
  };
}

export function isClippedPdfNote(item: StudyItem | undefined | null): item is StudyItem {
  if (!item || item.deleted) return false;
  if (item.kind !== "note") return false;
  if (item.id.startsWith(MISTAKE_NOTE_PREFIX)) return false;
  return Boolean(item.body?.trim() || item.title?.trim());
}
