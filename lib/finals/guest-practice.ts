import { finalObjectives } from "./final-scope";
import { featuredVersions } from "./premade";
import { matchesDrillPool, type DrillPool, type DrillPoolItem, type DrillQuestionProgress } from "./drill-pool";
import type { CourseData, Objective, Question } from "./types";
import type { GuestAttemptSummary, GuestReviewItem } from "./guest-store";

export function guestDrillPool(data: CourseData, versions: string[]) {
  const pool = [
    ...featuredVersions(versions).flatMap((version) => data.exams[version] ?? []),
    ...(data.drills ?? []),
  ].filter((question) => !question.archived);
  if (!data.finalScope) return pool;
  const active = new Set(finalObjectives(data).map(({ id }) => id));
  return pool.filter((question) => question.objectiveIds.every((id) => active.has(id)));
}

export type GuestDrillOptions = {
  pool?: DrillPool;
  topics?: string[];
  count?: number;
  progress?: ReadonlyMap<string, DrillQuestionProgress>;
};

function buildGuestProgressMap(
  reviewItems: GuestReviewItem[],
  progress?: ReadonlyMap<string, DrillQuestionProgress>,
): Map<string, DrillQuestionProgress> {
  const map = new Map<string, DrillQuestionProgress>();
  if (progress) {
    for (const [id, entry] of progress.entries()) {
      map.set(id, { ...entry });
    }
  }
  for (const item of reviewItems) {
    const existing = map.get(item.question.id);
    map.set(item.question.id, {
      answered: existing ? existing.answered : true,
      missed: existing ? existing.missed || item.missed : item.missed,
      flagged: existing ? existing.flagged || item.flagged : item.flagged,
    });
  }
  return map;
}

function deduplicateGuestQuestions(
  questions: Question[],
  progressMap: ReadonlyMap<string, DrillQuestionProgress>,
) {
  const unique = new Map<string, { question: Question; state: DrillQuestionProgress | undefined }>();
  for (const question of questions) {
    const key = question.stem.toLowerCase().replace(/\s+/g, " ").trim();
    const state = progressMap.get(question.id);
    const prior = unique.get(key);
    if (!prior) {
      unique.set(key, { question, state });
      continue;
    }
    const mergedState: DrillQuestionProgress | undefined =
      prior.state || state
        ? {
            answered: Boolean(prior.state?.answered || state?.answered),
            missed: Boolean(prior.state?.missed || state?.missed),
            flagged: Boolean(prior.state?.flagged || state?.flagged),
          }
        : undefined;
    const preferCurrent = Boolean(state?.missed) && !prior.state?.missed;
    unique.set(key, {
      question: preferCurrent ? question : prior.question,
      state: mergedState,
    });
  }
  return [...unique.values()];
}

export function guestDrillPoolItems(
  questions: Question[],
  reviewItems: GuestReviewItem[],
  progress?: ReadonlyMap<string, DrillQuestionProgress>,
): DrillPoolItem[] {
  const progressMap = buildGuestProgressMap(reviewItems, progress);
  return deduplicateGuestQuestions(questions, progressMap).map(({ question, state }) => ({
    objectiveIds: question.objectiveIds,
    answered: Boolean(state?.answered),
    missed: Boolean(state?.missed),
    flagged: Boolean(state?.flagged),
  }));
}

export function selectGuestDrillQuestions(
  exams: Record<string, Question[]>,
  drills: Question[],
  objectives: Objective[],
  focus: string,
  reviewItems: GuestReviewItem[],
  options?: GuestDrillOptions,
) {
  const pool = options?.pool ?? "all";
  const count = Math.max(1, Math.min(40, options?.count ?? 10));
  const topics = options?.topics?.length ? options.topics : undefined;
  let relevant: Set<string> | null = null;
  if (topics) {
    const topicSet = new Set(topics);
    relevant = new Set(
      objectives
        .filter(({ id, topic }) => topicSet.has(id) || topicSet.has(topic))
        .map(({ id }) => id),
    );
  } else if (focus !== "mixed") {
    relevant = new Set(
      objectives
        .filter(({ id, topic }) => focus === id || focus === topic)
        .map(({ id }) => id),
    );
  }
  const progressMap = buildGuestProgressMap(reviewItems, options?.progress);
  const candidates = deduplicateGuestQuestions([...Object.values(exams).flat(), ...drills], progressMap).filter(
    ({ question, state }) =>
      (!relevant || question.objectiveIds.some((id) => relevant.has(id))) &&
      matchesDrillPool(pool, state),
  );
  return candidates
    .map(({ question, state }) => ({
      question,
      rank: state?.missed === true ? 0 : state?.answered ? 2 : 1,
      tie: Math.random(),
    }))
    .sort((a, b) => a.rank - b.rank || a.tie - b.tie)
    .slice(0, count)
    .map(({ question }) => question);
}

export const guestDrillRevisionKey = "drills";
export type GuestBank = { version: string; revision: string; questions: Question[] };
export type GuestDrillBank = { revision: string; questions: Question[] };

export async function guestBankDigest(questions: Question[]) {
  const bytes = new TextEncoder().encode(JSON.stringify(questions));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
}

export function latestExpiredGuestAttempt(attempts: GuestAttemptSummary[]): GuestAttemptSummary | undefined {
  let latestSubmitted: GuestAttemptSummary | undefined;
  for (const item of attempts) {
    if (item.submittedAt === null) continue;
    if (
      !latestSubmitted ||
      item.submittedAt > latestSubmitted.submittedAt! ||
      (item.submittedAt === latestSubmitted.submittedAt &&
        (item.updatedAt > latestSubmitted.updatedAt ||
          (item.updatedAt === latestSubmitted.updatedAt && item.id > latestSubmitted.id)))
    ) {
      latestSubmitted = item;
    }
  }
  if (
    latestSubmitted &&
    latestSubmitted.deadline !== null &&
    latestSubmitted.submittedAt !== null &&
    latestSubmitted.submittedAt >= latestSubmitted.deadline
  ) {
    return latestSubmitted;
  }
  return undefined;
}

export function latestStaleExpiredGuestAttempt(
  attempts: GuestAttemptSummary[],
  now = Date.now(),
): GuestAttemptSummary | undefined {
  if (now <= 0) return undefined;
  let latest: GuestAttemptSummary | undefined;
  for (const item of attempts) {
    if (!item.needsRefresh || item.submittedAt !== null || item.deadline === null || item.deadline > now) continue;
    if (
      !latest ||
      item.updatedAt > latest.updatedAt ||
      (item.updatedAt === latest.updatedAt && item.createdAt > latest.createdAt)
    ) {
      latest = item;
    }
  }
  return latest;
}
