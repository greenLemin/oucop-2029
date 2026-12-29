import {
  drillProgressRank,
  matchesDrillPool,
  type DrillPool,
  type DrillQuestionProgress,
} from "./drill-pool";
import type { Question } from "./types";

export const MIXED_COURSE_ID = "mixed";
export const MIXED_COURSE_TITLE = "Mixed practice";
export const MIXED_MIN_COURSES = 2;
export const MIXED_MIN_COUNT = 1;
export const MIXED_MAX_COUNT = 40;

export function isMixedCourse(course: string | undefined | null): boolean {
  return course === MIXED_COURSE_ID;
}

export type MixedPoolCounts = Record<DrillPool, number>;

export type MixedCoursePoolSummary = {
  course: string;
  counts: MixedPoolCounts;
  customOnly?: boolean;
};

export type MixedDrillPoolResponse = {
  courses: MixedCoursePoolSummary[];
  totals: MixedPoolCounts;
};

export function emptyPoolCounts(): MixedPoolCounts {
  return { all: 0, unused: 0, incorrect: 0, flagged: 0 };
}

export function countPoolEntries(
  entries: ReadonlyArray<{ state: DrillQuestionProgress | undefined }>,
): MixedPoolCounts {
  let unused = 0;
  let incorrect = 0;
  let flagged = 0;
  for (const { state } of entries) {
    if (!state?.answered) unused += 1;
    if (state?.missed) incorrect += 1;
    if (state?.flagged) flagged += 1;
  }
  return {
    all: entries.length,
    unused,
    incorrect,
    flagged,
  };
}

export function sumPoolCounts(list: ReadonlyArray<MixedPoolCounts>): MixedPoolCounts {
  const totals = emptyPoolCounts();
  for (const counts of list) {
    totals.all += counts.all;
    totals.unused += counts.unused;
    totals.incorrect += counts.incorrect;
    totals.flagged += counts.flagged;
  }
  return totals;
}

export function deduplicateCoursePoolQuestions(
  questions: readonly Question[],
  progress?: ReadonlyMap<string, DrillQuestionProgress>,
): Array<{ question: Question; state: DrillQuestionProgress | undefined }> {
  const byStem = new Map<
    string,
    { question: Question; state: DrillQuestionProgress | undefined }
  >();
  for (const question of questions) {
    if (question.archived) continue;
    const key = question.stem.toLowerCase().replace(/\s+/g, " ").trim();
    const state = progress?.get(question.id);
    const existing = byStem.get(key);
    if (!existing) {
      byStem.set(key, { question, state });
      continue;
    }
    const mergedState: DrillQuestionProgress | undefined =
      existing.state || state
        ? {
            answered: Boolean(existing.state?.answered || state?.answered),
            missed: Boolean(existing.state?.missed || state?.missed),
            flagged: Boolean(existing.state?.flagged || state?.flagged),
          }
        : undefined;
    const preferCurrent = Boolean(state?.missed) && !existing.state?.missed;
    byStem.set(key, {
      question: preferCurrent ? question : existing.question,
      state: mergedState,
    });
  }
  return [...byStem.values()];
}

export type CourseQuestionBucket = {
  course: string;
  entries: Array<{ question: Question; state: DrillQuestionProgress | undefined }>;
};

/**
 * Selects a balanced, interleaved mix of questions across the provided course buckets,
 * ranked by drill progress (unused -> missed -> answered) within each course,
 * annotating every question with `sourceCourse` and avoiding ID collisions across courses.
 */
export function selectBalancedMixedQuestions(
  buckets: readonly CourseQuestionBucket[],
  options: {
    pool: DrillPool;
    count: number;
    random?: () => number;
  },
): Question[] {
  const rand = options.random ?? Math.random;
  const targetCount = Math.max(MIXED_MIN_COUNT, Math.min(MIXED_MAX_COUNT, Math.trunc(options.count)));

  // Prepare per-course ranked queues matching the selected pool.
  const queues = buckets
    .map((bucket) => {
      const ranked = bucket.entries
        .filter(({ state }) => matchesDrillPool(options.pool, state))
        .map(({ question, state }) => ({
          question,
          rank: drillProgressRank(state),
          tie: rand(),
        }))
        .sort((a, b) => a.rank - b.rank || a.tie - b.tie)
        .map(({ question }) => question);
      return { course: bucket.course, items: ranked, cursor: 0 };
    })
    .filter((queue) => queue.items.length > 0);

  if (!queues.length) return [];

  // Round-robin across non-empty course queues for a balanced interleaved mix.
  const picked: Array<{ course: string; question: Question }> = [];
  const usedStems = new Set<string>();
  while (picked.length < targetCount) {
    let progressed = false;
    for (const queue of queues) {
      if (picked.length >= targetCount) break;
      while (queue.cursor < queue.items.length) {
        const candidate = queue.items[queue.cursor++]!;
        const stemKey = candidate.stem.toLowerCase().replace(/\s+/g, " ").trim();
        if (usedStems.has(stemKey)) continue;
        usedStems.add(stemKey);
        picked.push({ course: queue.course, question: candidate });
        progressed = true;
        break;
      }
    }
    if (!progressed) break;
  }

  // Annotate with sourceCourse and prevent cross-course question.id collisions.
  const seenIds = new Set<string>();
  return picked.map(({ course, question }, index) => {
    const rawId = question.sourceQuestionId ?? question.id;
    let id = rawId;
    if (seenIds.has(id)) {
      id = `${course}::${rawId}`;
    }
    seenIds.add(id);
    return {
      ...question,
      id,
      number: index + 1,
      sourceCourse: course,
      ...(id !== rawId ? { sourceQuestionId: rawId } : {}),
    };
  });
}

const MIXED_POOL_LABELS: Record<DrillPool, string> = {
  all: "All questions",
  unused: "Unused",
  incorrect: "Incorrect",
  flagged: "Flagged",
};

export function mixedAttemptTitle(
  pool: DrillPool,
  courseCount: number,
  mode: "exam" | "study",
): string {
  const scope = `${courseCount} ${courseCount === 1 ? "course" : "courses"}`;
  if (mode === "exam") {
    return pool === "all" ? `Timed exam · ${scope}` : `Timed ${MIXED_POOL_LABELS[pool].toLowerCase()} · ${scope}`;
  }
  return pool === "all" ? `Study session · ${scope}` : `${MIXED_POOL_LABELS[pool]} study · ${scope}`;
}

export function reviewQuestionIdFor(question: Pick<Question, "id" | "sourceQuestionId">): string {
  return question.sourceQuestionId ?? question.id;
}
