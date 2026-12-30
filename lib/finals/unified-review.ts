import type { StudyItem } from "./study-items";
import { daysBetweenIsoDates } from "./today-study";

export type UnifiedReviewOrder = "interleaved" | "by-course";

export type UnifiedFlashcard = {
  course: string;
  item: StudyItem;
};

export function unifiedCardKey(course: string, id: string): string {
  return `${course}\0${id}`;
}

export function filterDueUnifiedCards(
  cards: readonly UnifiedFlashcard[],
  now: number,
): UnifiedFlashcard[] {
  return cards.filter(
    ({ item }) =>
      item.kind === "card" &&
      !item.deleted &&
      !item.suspended &&
      (!item.dueAt || item.dueAt <= now),
  );
}

export type SortUnifiedDueCardsOptions = {
  courseOrder: readonly string[];
  examDatesByCourse?: Readonly<Record<string, string | null | undefined>>;
  todayIso?: string;
  pinnedKey?: string | null;
};

function compareByDueTime(a: UnifiedFlashcard, b: UnifiedFlashcard): number {
  const dueDiff = (a.item.dueAt ?? 0) - (b.item.dueAt ?? 0);
  if (dueDiff !== 0) return dueDiff;
  const courseDiff = a.course.localeCompare(b.course);
  if (courseDiff !== 0) return courseDiff;
  return a.item.id.localeCompare(b.item.id);
}

export function sortUnifiedDueCards(
  dueCards: readonly UnifiedFlashcard[],
  order: UnifiedReviewOrder,
  options: SortUnifiedDueCardsOptions,
): UnifiedFlashcard[] {
  const { courseOrder, examDatesByCourse, todayIso, pinnedKey } = options;
  const sorted = [...dueCards];

  if (order === "interleaved") {
    sorted.sort(compareByDueTime);
  } else {
    const catalogIndex = new Map<string, number>();
    courseOrder.forEach((courseId, index) => catalogIndex.set(courseId, index));

    const upcomingDays = new Map<string, number>();
    if (examDatesByCourse && todayIso) {
      for (const [courseId, examDate] of Object.entries(examDatesByCourse)) {
        const days = daysBetweenIsoDates(examDate ?? null, todayIso);
        if (days !== null && days >= 0) {
          upcomingDays.set(courseId, days);
        }
      }
    }

    sorted.sort((a, b) => {
      if (a.course !== b.course) {
        const aDays = upcomingDays.get(a.course);
        const bDays = upcomingDays.get(b.course);
        if (aDays !== undefined && bDays !== undefined && aDays !== bDays) {
          return aDays - bDays;
        }
        if (aDays !== undefined && bDays === undefined) return -1;
        if (aDays === undefined && bDays !== undefined) return 1;

        const aIdx = catalogIndex.get(a.course) ?? Number.MAX_SAFE_INTEGER;
        const bIdx = catalogIndex.get(b.course) ?? Number.MAX_SAFE_INTEGER;
        if (aIdx !== bIdx) return aIdx - bIdx;
        return a.course.localeCompare(b.course);
      }
      return compareByDueTime(a, b);
    });
  }

  if (!pinnedKey) return sorted;
  const pinnedIdx = sorted.findIndex(
    (entry) => unifiedCardKey(entry.course, entry.item.id) === pinnedKey,
  );
  if (pinnedIdx <= 0) return sorted;
  return [
    sorted[pinnedIdx]!,
    ...sorted.slice(0, pinnedIdx),
    ...sorted.slice(pinnedIdx + 1),
  ];
}
