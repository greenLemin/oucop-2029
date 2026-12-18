import { finalObjectives } from "./final-scope";
import { featuredVersions } from "./premade";
import type { CourseData, DrillStatus, DrillStatusCounts, Objective, Question } from "./types";
import type { GuestReviewItem } from "./guest-store";

export type GuestDrillOptions = {
  status?: DrillStatus;
  count?: number;
  answeredIds?: ReadonlySet<string>;
  flaggedIds?: ReadonlySet<string>;
};

export function guestDrillPool(data: CourseData, versions: string[]) {
  const pool = [
    ...featuredVersions(versions).flatMap((version) => data.exams[version]),
    ...(data.drills ?? []),
  ].filter((question) => !question.archived);
  if (!data.finalScope) return pool;
  const active = new Set(finalObjectives(data).map(({ id }) => id));
  return pool.filter((question) => question.objectiveIds.every((id) => active.has(id)));
}

function deduplicatedGuestDrillPool(
  exams: Record<string, Question[]>,
  drills: Question[],
  objectives: Objective[],
  focus: string,
  reviewItems: GuestReviewItem[],
  options?: Pick<GuestDrillOptions, "answeredIds" | "flaggedIds">,
) {
  const relevant = new Set(objectives.filter(({ id, topic }) => focus === "mixed" || focus === id || focus === topic).map(({ id }) => id));
  const reviewMap = new Map(reviewItems.map(({ question, missed, flagged }) => [question.id, { missed, flagged }]));
  const unique = new Map<string, { question: Question; priority: number; unused: boolean; missed: boolean; flagged: boolean }>();
  for (const question of [...Object.values(exams).flat(), ...drills]) {
    if (!question.objectiveIds.some((id) => relevant.has(id))) continue;
    const key = question.stem.toLowerCase().replace(/\s+/g, " ").trim();
    const reviewEntry = reviewMap.get(question.id);
    const missed = reviewEntry?.missed === true;
    const flagged = Boolean(reviewEntry?.flagged || options?.flaggedIds?.has(question.id));
    const answered = Boolean(options?.answeredIds?.has(question.id) || reviewEntry !== undefined);
    const unused = !answered;
    const priority = missed ? 2 : answered ? 1 : 0;
    const prior = unique.get(key);
    if (!prior) {
      unique.set(key, { question, priority, unused, missed, flagged });
    } else if (priority > prior.priority || (priority === prior.priority && flagged && !prior.flagged)) {
      unique.set(key, { question, priority, unused, missed, flagged: flagged || prior.flagged });
    } else if (flagged && !prior.flagged) {
      unique.set(key, { ...prior, flagged: true });
    }
  }
  return [...unique.values()];
}

export function countGuestDrillQuestions(
  exams: Record<string, Question[]>,
  drills: Question[],
  objectives: Objective[],
  focus: string,
  reviewItems: GuestReviewItem[],
  options?: Pick<GuestDrillOptions, "answeredIds" | "flaggedIds">,
): DrillStatusCounts {
  const pool = deduplicatedGuestDrillPool(exams, drills, objectives, focus, reviewItems, options);
  let unused = 0;
  let incorrect = 0;
  let flagged = 0;
  for (const item of pool) {
    if (item.unused) unused++;
    if (item.missed) incorrect++;
    if (item.flagged) flagged++;
  }
  return { all: pool.length, unused, incorrect, flagged };
}

export function selectGuestDrillQuestions(
  exams: Record<string, Question[]>,
  drills: Question[],
  objectives: Objective[],
  focus: string,
  reviewItems: GuestReviewItem[],
  options?: GuestDrillOptions,
) {
  const status = options?.status ?? "all";
  const count = Math.max(1, Math.min(40, options?.count ?? 10));
  const pool = deduplicatedGuestDrillPool(exams, drills, objectives, focus, reviewItems, options).filter((item) => {
    if (status === "unused") return item.unused;
    if (status === "incorrect") return item.missed;
    if (status === "flagged") return item.flagged;
    return true;
  });
  return pool
    .map((item) => ({ question: item.question, rank: item.missed ? 0 : item.unused ? 1 : 2, tie: Math.random() }))
    .sort((a, b) => a.rank - b.rank || a.tie - b.tie)
    .slice(0, count)
    .map(({ question }) => question);
}

export type GuestBank = { version: string; revision: string; questions: Question[] };

export async function guestBankDigest(questions: Question[]) {
  const bytes = new TextEncoder().encode(JSON.stringify(questions));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
}
