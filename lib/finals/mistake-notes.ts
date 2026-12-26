import type { StudyItem } from "./study-items";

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
