import { courseLink } from "./links";
import { safeStudyLink, type StudyItem } from "./study-items";

export const ERROR_CATEGORIES = [
  "Knowledge gap",
  "Misread question",
  "Calculation",
  "Confused concepts",
  "Other",
] as const;

export type ErrorCategory = (typeof ERROR_CATEGORIES)[number];

export const MISTAKE_FILTER_ALL = "All" as const;
export const MISTAKE_FILTER_UNCATEGORIZED = "Uncategorized" as const;

export type MistakeCategoryFilter =
  | typeof MISTAKE_FILTER_ALL
  | ErrorCategory
  | typeof MISTAKE_FILTER_UNCATEGORIZED;

const MISTAKE_ID_PREFIX = "mistake:";
const ERROR_CATEGORY_SET = new Set<string>(ERROR_CATEGORIES);
const MAX_STUDY_LINK_LENGTH = 1900;
const MAX_STUDY_SOURCES = 25;
const MAX_SOURCE_LABEL_LENGTH = 800;
const MAX_OBJECTIVE_IDS = 100;
const MAX_OBJECTIVE_ID_LENGTH = 120;

export function isActiveMistakeNote(item: StudyItem | undefined | null): item is StudyItem {
  if (!item || item.deleted) return false;
  if (item.kind !== "note") return false;
  if (!item.id.startsWith(MISTAKE_ID_PREFIX)) return false;
  return Boolean(item.body?.trim() || item.category?.trim());
}

export function getActiveMistakeNotes(items: StudyItem[]): StudyItem[] {
  return items
    .filter(isActiveMistakeNote)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export function resolveMistakeCategoryBucket(
  category?: string,
): ErrorCategory | typeof MISTAKE_FILTER_UNCATEGORIZED {
  const trimmed = category?.trim();
  if (!trimmed) return MISTAKE_FILTER_UNCATEGORIZED;
  if (ERROR_CATEGORY_SET.has(trimmed)) return trimmed as ErrorCategory;
  return "Other";
}

export type MistakeCategoryCounts = {
  all: number;
  byCategory: Record<ErrorCategory, number>;
  uncategorized: number;
};

export function countMistakeCategories(notes: StudyItem[]): MistakeCategoryCounts {
  const byCategory: Record<ErrorCategory, number> = {
    "Knowledge gap": 0,
    "Misread question": 0,
    Calculation: 0,
    "Confused concepts": 0,
    Other: 0,
  };
  let uncategorized = 0;

  for (const note of notes) {
    const bucket = resolveMistakeCategoryBucket(note.category);
    if (bucket === MISTAKE_FILTER_UNCATEGORIZED) {
      uncategorized += 1;
    } else {
      byCategory[bucket] += 1;
    }
  }

  return {
    all: notes.length,
    byCategory,
    uncategorized,
  };
}

export function filterMistakeNotes(
  notes: StudyItem[],
  filter: MistakeCategoryFilter,
): StudyItem[] {
  if (filter === MISTAKE_FILTER_ALL) return notes;
  return notes.filter((note) => resolveMistakeCategoryBucket(note.category) === filter);
}

export function parseMistakeNoteId(
  id: string,
): { attemptId: string; questionId: string } | null {
  if (!id.startsWith(MISTAKE_ID_PREFIX)) return null;
  const rest = id.slice(MISTAKE_ID_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0 || sep === rest.length - 1) return null;
  const attemptId = rest.slice(0, sep);
  const questionId = rest.slice(sep + 1);
  if (!attemptId || !questionId) return null;
  return { attemptId, questionId };
}

export function sanitizeStudyHref(href: string | undefined): string | undefined {
  if (!href) return undefined;
  const trimmed = href.trim();
  if (!trimmed || trimmed.length > MAX_STUDY_LINK_LENGTH) return undefined;
  return safeStudyLink(trimmed) ? trimmed : undefined;
}

export function buildMistakeNoteHref(
  course: string,
  attemptId: string,
  questionId: string,
): string | undefined {
  if (!course || !attemptId || !questionId) return undefined;
  const candidate =
    courseLink(course) +
    "?view=review&attempt=" +
    encodeURIComponent(attemptId) +
    "&question=" +
    encodeURIComponent(questionId);
  return sanitizeStudyHref(candidate);
}

export function resolveMistakeNoteHref(
  course: string,
  item: Pick<StudyItem, "id" | "href">,
): string | undefined {
  const stored = sanitizeStudyHref(item.href);
  if (stored) return stored;
  const parsed = parseMistakeNoteId(item.id);
  if (!parsed) return undefined;
  return buildMistakeNoteHref(course, parsed.attemptId, parsed.questionId);
}

export function sanitizeStudySources(
  sources: { label: string; href: string }[] | undefined,
): { label: string; href: string }[] | undefined {
  if (!sources?.length) return undefined;
  const seen = new Set<string>();
  const cleaned: { label: string; href: string }[] = [];

  for (const source of sources) {
    const safeHref = sanitizeStudyHref(source.href);
    if (!safeHref || seen.has(safeHref)) continue;
    seen.add(safeHref);
    const label = (source.label || "Source").trim().slice(0, MAX_SOURCE_LABEL_LENGTH) || "Source";
    cleaned.push({ label, href: safeHref });
    if (cleaned.length >= MAX_STUDY_SOURCES) break;
  }

  return cleaned.length ? cleaned : undefined;
}

export function sanitizeObjectiveIds(
  objectiveIds: string[] | undefined,
): string[] | undefined {
  if (!objectiveIds?.length) return undefined;
  const cleaned = [...new Set(objectiveIds.map((id) => id.trim()).filter(Boolean))]
    .map((id) => id.slice(0, MAX_OBJECTIVE_ID_LENGTH))
    .slice(0, MAX_OBJECTIVE_IDS);
  return cleaned.length ? cleaned : undefined;
}
