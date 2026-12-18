import { finalObjectives } from "./final-scope";
import { featuredVersions } from "./premade";
import type { GuestReviewItem } from "./guest-store";
import type { CourseData, Objective, Question } from "./types";

export function guestDrillPool(data: CourseData, versions: string[]) {
  const pool = [
    ...featuredVersions(versions).flatMap((version) => data.exams[version]),
    ...(data.drills ?? []).filter((question) => !question.archived),
  ];
  if (data.finalScope) {
    const active = new Set(finalObjectives(data).map(({ id }) => id));
    return pool.filter((question) => question.objectiveIds.every((id) => active.has(id)));
  }
  return pool;
}

export function selectGuestDrillPool(
  questions: Question[],
  objectives: Objective[],
  focus: string,
  missedIds: Iterable<string> = [],
  reviewedIds: Iterable<string> = [],
) {
  const relevant = new Set(objectives.filter(({ id, topic }) => focus === "mixed" || focus === id || focus === topic).map(({ id }) => id));
  const missed = new Set(missedIds);
  const reviewed = new Set(reviewedIds);
  const unique = new Map<string, Question>();
  for (const question of questions) {
    if (!question.objectiveIds.some((id) => relevant.has(id))) continue;
    const key = question.stem.toLowerCase().replace(/\s+/g, " ").trim();
    const prior = unique.get(key);
    if (!prior || (missed.has(question.id) && !missed.has(prior.id))) unique.set(key, question);
  }
  return [...unique.values()]
    .map((question) => ({ question, rank: missed.has(question.id) ? 0 : reviewed.has(question.id) ? 2 : 1, tie: Math.random() }))
    .sort((a, b) => a.rank - b.rank || a.tie - b.tie)
    .slice(0, 10)
    .map(({ question }) => question);
}

export function selectGuestDrillQuestions(exams: Record<string, Question[]>, drills: Question[], objectives: Objective[], focus: string, reviewItems: GuestReviewItem[]) {
  const reviewMap = new Map(reviewItems.map(({ question, missed }) => [question.id, missed]));
  const missedIds: string[] = [];
  const reviewedIds: string[] = [];
  for (const [id, missed] of reviewMap) (missed ? missedIds : reviewedIds).push(id);
  return selectGuestDrillPool([...Object.values(exams).flat(), ...drills], objectives, focus, missedIds, reviewedIds);
}

export type GuestBank = { version: string; revision: string; questions: Question[] };

export async function guestBankDigest(questions: Question[]) {
  const bytes = new TextEncoder().encode(JSON.stringify(questions));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
}
