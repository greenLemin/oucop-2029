import { courseLink } from "./links";
import { safeStudyLink, type StudyItem } from "./study-items";

export const MISTAKE_NOTE_PREFIX = "mistake:";

export const MISTAKE_ERROR_CATEGORIES = [
  "Knowledge gap",
  "Misread question",
  "Calculation",
  "Confused concepts",
  "Other",
] as const;

export type ParsedMistakeNoteId = {
  questionId: string;
  attemptId?: string;
  isLegacy: boolean;
  canonicalId: string;
};

export type ResolvedMistakeNote = {
  questionId: string;
  canonicalId: string;
  item: StudyItem | undefined;
  isLegacy: boolean;
  legacyIds: string[];
  allIds: string[];
};

export type MistakeNoteEntry = {
  questionId: string;
  canonicalId: string;
  item: StudyItem;
  isLegacy: boolean;
  legacyIds: string[];
  allIds: string[];
};

export function mistakeNoteId(questionId: string): string {
  return `${MISTAKE_NOTE_PREFIX}${questionId}`;
}

export function hasMistakeNoteContent(item: StudyItem | undefined): boolean {
  if (!item || item.deleted) return false;
  return Boolean(item.body?.trim() || item.category?.trim());
}

export function parseMistakeNoteId(id: string): ParsedMistakeNoteId | null {
  if (!id.startsWith(MISTAKE_NOTE_PREFIX)) return null;
  const rest = id.slice(MISTAKE_NOTE_PREFIX.length);
  if (!rest) return null;
  const sep = rest.indexOf(":");
  if (sep === -1) {
    return {
      questionId: rest,
      isLegacy: false,
      canonicalId: id,
    };
  }
  if (sep === 0 || sep === rest.length - 1) return null;
  const attemptId = rest.slice(0, sep);
  const questionId = rest.slice(sep + 1);
  if (!attemptId || !questionId) return null;
  return {
    questionId,
    attemptId,
    isLegacy: true,
    canonicalId: mistakeNoteId(questionId),
  };
}

export function findMistakeNote(
  items: readonly StudyItem[],
  questionId: string,
): ResolvedMistakeNote {
  const canonicalId = mistakeNoteId(questionId);
  let canonical: StudyItem | undefined;
  const legacyItems: StudyItem[] = [];

  for (const item of items) {
    if (item.kind !== "note" || item.deleted || !item.id.startsWith(MISTAKE_NOTE_PREFIX)) {
      continue;
    }
    if (item.id === canonicalId) {
      canonical = item;
      continue;
    }
    const sep = item.id.indexOf(":", MISTAKE_NOTE_PREFIX.length);
    if (sep > MISTAKE_NOTE_PREFIX.length && item.id.slice(sep + 1) === questionId) {
      legacyItems.push(item);
    }
  }

  legacyItems.sort((a, b) => b.updatedAt - a.updatedAt);
  const legacyIds = legacyItems.map((entry) => entry.id);
  const allIds = canonical ? [canonical.id, ...legacyIds] : [...legacyIds];

  if (canonical && hasMistakeNoteContent(canonical)) {
    return {
      questionId,
      canonicalId,
      item: canonical,
      isLegacy: false,
      legacyIds,
      allIds,
    };
  }

  const newestLegacyWithContent = legacyItems.find(hasMistakeNoteContent);
  if (newestLegacyWithContent) {
    return {
      questionId,
      canonicalId,
      item: newestLegacyWithContent,
      isLegacy: true,
      legacyIds,
      allIds,
    };
  }

  if (canonical) {
    return {
      questionId,
      canonicalId,
      item: canonical,
      isLegacy: false,
      legacyIds,
      allIds,
    };
  }

  if (legacyItems.length > 0) {
    return {
      questionId,
      canonicalId,
      item: legacyItems[0],
      isLegacy: true,
      legacyIds,
      allIds,
    };
  }

  return {
    questionId,
    canonicalId,
    item: undefined,
    isLegacy: false,
    legacyIds: [],
    allIds: [],
  };
}

export function listMistakeNotes(items: readonly StudyItem[]): MistakeNoteEntry[] {
  const groups = new Map<string, { canonical?: StudyItem; legacy: StudyItem[] }>();

  for (const item of items) {
    if (item.kind !== "note" || item.deleted) continue;
    const parsed = parseMistakeNoteId(item.id);
    if (!parsed) continue;
    let group = groups.get(parsed.questionId);
    if (!group) {
      group = { legacy: [] };
      groups.set(parsed.questionId, group);
    }
    if (parsed.isLegacy) {
      group.legacy.push(item);
    } else {
      group.canonical = item;
    }
  }

  const entries: MistakeNoteEntry[] = [];
  for (const [questionId, group] of groups) {
    group.legacy.sort((a, b) => b.updatedAt - a.updatedAt);
    const canonicalId = mistakeNoteId(questionId);
    const legacyIds = group.legacy.map((entry) => entry.id);
    const allIds = group.canonical ? [group.canonical.id, ...legacyIds] : [...legacyIds];

    if (group.canonical && hasMistakeNoteContent(group.canonical)) {
      entries.push({
        questionId,
        canonicalId,
        item: group.canonical,
        isLegacy: false,
        legacyIds,
        allIds,
      });
      continue;
    }

    const newestLegacyWithContent = group.legacy.find(hasMistakeNoteContent);
    if (newestLegacyWithContent) {
      entries.push({
        questionId,
        canonicalId,
        item: newestLegacyWithContent,
        isLegacy: true,
        legacyIds,
        allIds,
      });
    }
  }

  entries.sort(
    (a, b) =>
      b.item.updatedAt - a.item.updatedAt || a.questionId.localeCompare(b.questionId),
  );
  return entries;
}

export const ERROR_CATEGORIES = MISTAKE_ERROR_CATEGORIES;
export const MISTAKE_FILTER_ALL = "All" as const;
export const MISTAKE_FILTER_UNCATEGORIZED = "Uncategorized" as const;
export type MistakeCategoryFilter =
  | typeof MISTAKE_FILTER_ALL
  | (typeof MISTAKE_ERROR_CATEGORIES)[number]
  | typeof MISTAKE_FILTER_UNCATEGORIZED;

const ERROR_CATEGORY_SET = new Set<string>(MISTAKE_ERROR_CATEGORIES);
const MAX_STUDY_LINK_LENGTH = 1900;
const MAX_STUDY_SOURCES = 25;
const MAX_SOURCE_LABEL_LENGTH = 800;
const MAX_OBJECTIVE_IDS = 100;
const MAX_OBJECTIVE_ID_LENGTH = 120;

export function isActiveMistakeNote(item: StudyItem | undefined | null): item is StudyItem {
  if (!item || item.deleted) return false;
  if (item.kind !== "note") return false;
  if (!item.id.startsWith(MISTAKE_NOTE_PREFIX)) return false;
  return Boolean(item.body?.trim() || item.category?.trim());
}

export function getActiveMistakeNotes(items: StudyItem[]): StudyItem[] {
  return items.filter(isActiveMistakeNote).sort((a, b) => b.updatedAt - a.updatedAt);
}

export function resolveMistakeCategoryBucket(
  category?: string,
): (typeof MISTAKE_ERROR_CATEGORIES)[number] | typeof MISTAKE_FILTER_UNCATEGORIZED {
  const trimmed = category?.trim();
  if (!trimmed) return MISTAKE_FILTER_UNCATEGORIZED;
  if (ERROR_CATEGORY_SET.has(trimmed)) return trimmed as (typeof MISTAKE_ERROR_CATEGORIES)[number];
  return "Other";
}

export type MistakeCategoryCounts = {
  all: number;
  byCategory: Record<(typeof MISTAKE_ERROR_CATEGORIES)[number], number>;
  uncategorized: number;
};

export function countMistakeCategories(notes: readonly StudyItem[]): MistakeCategoryCounts {
  const byCategory: Record<(typeof MISTAKE_ERROR_CATEGORIES)[number], number> = {
    "Knowledge gap": 0,
    "Misread question": 0,
    Calculation: 0,
    "Confused concepts": 0,
    Other: 0,
  };
  let uncategorized = 0;
  for (const note of notes) {
    const bucket = resolveMistakeCategoryBucket(note.category);
    if (bucket === MISTAKE_FILTER_UNCATEGORIZED) uncategorized += 1;
    else byCategory[bucket] += 1;
  }
  return { all: notes.length, byCategory, uncategorized };
}

export function filterMistakeNotes<T extends StudyItem>(
  notes: readonly T[],
  filter: MistakeCategoryFilter,
): T[] {
  if (filter === MISTAKE_FILTER_ALL) return [...notes];
  return notes.filter((note) => resolveMistakeCategoryBucket(note.category) === filter);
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
  return sanitizeStudyHref(
    courseLink(course) +
      "?view=review&attempt=" +
      encodeURIComponent(attemptId) +
      "&question=" +
      encodeURIComponent(questionId),
  );
}

export function resolveMistakeNoteHref(
  course: string,
  item: Pick<StudyItem, "id" | "href">,
): string | undefined {
  const stored = sanitizeStudyHref(item.href);
  if (stored) return stored;
  const parsed = parseMistakeNoteId(item.id);
  if (!parsed?.attemptId) return undefined;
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

export function sanitizeObjectiveIds(objectiveIds: string[] | undefined): string[] | undefined {
  if (!objectiveIds?.length) return undefined;
  const cleaned = [...new Set(objectiveIds.map((id) => id.trim()).filter(Boolean))]
    .map((id) => id.slice(0, MAX_OBJECTIVE_ID_LENGTH))
    .slice(0, MAX_OBJECTIVE_IDS);
  return cleaned.length ? cleaned : undefined;
}
