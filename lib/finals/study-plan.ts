export type Coverage = { id: string; title: string; topic: string; answered: number; correct: number };
export type StudySignal = { id: string; missed: boolean; flagged: boolean; objectiveIds: string[]; dueAt?: number };
export function studyPriorities(coverage: Coverage[], misses: StudySignal[] = [], confidence: Record<string, number> = {}) {
  return coverage.map(objective => {
    const related = misses.filter(m => m.objectiveIds.includes(objective.id));
    const missed = related.filter(m => m.missed).length;
    const flagged = related.filter(m => m.flagged).length;
    const lowConfidence = related.filter(m => confidence[m.id] === 1).length;
    const due = related.filter(m => m.dueAt && m.dueAt <= Date.now()).length;
    const score = missed * 4 + flagged * 2 + lowConfidence * 3 + due * 2 + (objective.answered ? 1 - objective.correct / objective.answered : 0.5);
    const reasons = [missed && `${missed} missed`, flagged && `${flagged} flagged`, lowConfidence && `${lowConfidence} low confidence`, due && `${due} due`].filter(Boolean);
    return { ...objective, score, reason: reasons.length ? reasons.join(' · ') : objective.answered ? `${objective.correct} of ${objective.answered} correct` : 'Not practiced yet' };
  }).sort((a, b) => b.score - a.score);
}
export type PlanStepOptions = {
  hasDrills?: boolean;
  customOnly?: boolean;
  filter?: string;
};
export function planSteps(
  minutes: number,
  topic: string,
  objectiveId?: string,
  attemptId?: string,
  questionId?: string,
  options: PlanStepOptions = {},
) {
  const objective = encodeURIComponent(objectiveId || '');
  const allowDrills = options.hasDrills ?? !options.customOnly;
  const practiceHref = `?tool=${allowDrills ? 'drills' : 'ai'}&objective=${objective}`;
  const tutorView = options.customOnly ? 'ask' : 'tutor';
  const filterParam = options.filter === 'missed' || options.filter === 'flagged' ? options.filter : 'all';
  const review = attemptId && questionId
    ? `?view=practice&attempt=${encodeURIComponent(attemptId)}&question=${encodeURIComponent(questionId)}&section=queue&filter=${filterParam}`
    : practiceHref;
  const tasks = [
    { label: `Review a question in ${topic}`, href: review },
    { label: allowDrills ? 'Practice focused questions' : 'Build focused practice in AI exam builder', href: practiceHref },
    { label: 'Learn the concepts you missed', href: `?view=${tutorView}&objective=${objective}&mode=teach` },
    { label: 'Open AI exam builder', href: `?tool=ai&objective=${objective}` },
  ];
  const count = minutes <= 10 ? 2 : minutes <= 20 ? 3 : 4;
  return tasks.slice(0, count).map((task, index) => ({ ...task, minutes: Math.floor(minutes / count) + (index < minutes % count ? 1 : 0) }));
}
export type RecallRating = "again" | "hard" | "good" | "easy";

export type ReviewCardState = {
  streak?: number;
  ease?: number;
  intervalDays?: number;
  lapses?: number;
  stepIndex?: number;
};

export type QuestionReviewState = {
  streak?: number;
  ease?: number;
  intervalMinutes?: number;
  lapses?: number;
};

export type ScheduleOptions = {
  now?: number;
  examDate?: string;
};

export type ScheduleResult = {
  dueAt: number;
  streak: number;
  ease: number;
  intervalDays: number;
  intervalMinutes: number;
  lapses: number;
  stepIndex: number;
};

export const MINUTE_MS = 60_000;
export const DAY_MINUTES = 1440;
export const DAY_MS = 86_400_000;
export const DEFAULT_EASE = 2.5;
export const MIN_EASE = 1.3;
export const MAX_EASE = 3.5;
export const RELEARN_MINUTES = 10;
export const LEARN_AHEAD_MS = 20 * MINUTE_MS;
export const DAILY_REVIEW_CAP_PRESETS = [10, 20, 40, 100] as const;
export const DEFAULT_DAILY_REVIEW_CAP = 20;
export const MAX_DAILY_REVIEW_CAP = 100;

const LEGACY_CARD_DAYS = [0, 1, 3, 7, 14, 30] as const;

function round2(value: number) {
  return Math.round(value * 100) / 100;
}

function clampEase(ease?: number) {
  if (typeof ease !== "number" || !Number.isFinite(ease) || ease <= 0) return DEFAULT_EASE;
  return round2(Math.min(MAX_EASE, Math.max(MIN_EASE, ease)));
}

export function normalizeDailyReviewCap(cap?: number): number {
  if (typeof cap !== "number" || !Number.isFinite(cap)) return DEFAULT_DAILY_REVIEW_CAP;
  const rounded = Math.round(cap);
  if (rounded < 1) return DEFAULT_DAILY_REVIEW_CAP;
  return Math.min(MAX_DAILY_REVIEW_CAP, rounded);
}

/**
 * Returns a UTC timestamp on the evening before `examDate` (YYYY-MM-DD) when the exam is upcoming.
 * Returns null if `examDate` is absent, invalid, or already passed.
 */
export function examDateCutoff(examDate?: string, now = Date.now()): number | null {
  if (!examDate) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(examDate.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const eveningBefore = Date.UTC(year, month - 1, day - 1, 20, 0, 0, 0);
  if (eveningBefore > now) return eveningBefore;
  const endOfDayBefore = Date.UTC(year, month - 1, day, 0, 0, 0, 0) - 1000;
  if (endOfDayBefore > now) return endOfDayBefore;
  return null;
}

export function clampDueToExamDate(dueAt: number, examDate?: string, now = Date.now()): number {
  const cutoff = examDateCutoff(examDate, now);
  if (cutoff === null) return dueAt;
  return Math.min(dueAt, cutoff);
}

export function formatInterval(intervalMinutes: number): string {
  const mins = Math.max(1, Math.round(intervalMinutes));
  if (mins < 60) return `${mins}m`;
  if (mins < DAY_MINUTES) return `${Math.round(mins / 60)}h`;
  const days = mins / DAY_MINUTES;
  if (days < 30) return `${Math.max(1, Math.round(days))}d`;
  const months = Math.round((days / 30) * 10) / 10;
  return `${months}mo`;
}

export function scheduleCardReview(
  card: ReviewCardState,
  rating: RecallRating,
  options: ScheduleOptions = {},
): ScheduleResult {
  const now = options.now ?? Date.now();
  const prevStreak = Math.max(0, Math.floor(card.streak ?? 0));
  const prevEase = clampEase(card.ease);
  const prevLapses = Math.max(0, Math.floor(card.lapses ?? 0));
  const prevIntervalDays =
    typeof card.intervalDays === "number" && Number.isFinite(card.intervalDays) && card.intervalDays >= 0
      ? card.intervalDays
      : LEGACY_CARD_DAYS[Math.min(prevStreak, LEGACY_CARD_DAYS.length - 1)];
  const isLearning = prevStreak === 0 || prevIntervalDays < 1;

  let nextEase = prevEase;
  let nextStreak = prevStreak;
  let nextLapses = prevLapses;
  let nextStepIndex = 0;
  let intervalMinutes: number;

  if (rating === "again") {
    intervalMinutes = RELEARN_MINUTES;
    nextStreak = 0;
    nextLapses = prevLapses + 1;
    nextEase = clampEase(prevEase - 0.2);
    nextStepIndex = 1;
  } else if (rating === "hard") {
    nextEase = clampEase(prevEase - 0.15);
    if (isLearning) {
      intervalMinutes = 12 * 60;
      nextStreak = Math.max(1, prevStreak);
    } else {
      const days = Math.max(1, Math.round(prevIntervalDays * 1.2));
      intervalMinutes = days * DAY_MINUTES;
      nextStreak = prevStreak + 1;
    }
  } else if (rating === "good") {
    if (isLearning) {
      intervalMinutes = DAY_MINUTES;
      nextStreak = 1;
    } else if (prevStreak === 1) {
      const days = Math.max(2, Math.round(prevIntervalDays * prevEase));
      intervalMinutes = days * DAY_MINUTES;
      nextStreak = 2;
    } else {
      const days = Math.max(Math.round(prevIntervalDays) + 1, Math.round(prevIntervalDays * prevEase));
      intervalMinutes = days * DAY_MINUTES;
      nextStreak = prevStreak + 1;
    }
  } else {
    nextEase = clampEase(prevEase + 0.15);
    if (isLearning) {
      intervalMinutes = 4 * DAY_MINUTES;
      nextStreak = 1;
    } else {
      const days = Math.max(Math.round(prevIntervalDays) + 2, Math.round(prevIntervalDays * nextEase * 1.3));
      intervalMinutes = days * DAY_MINUTES;
      nextStreak = prevStreak + 1;
    }
  }

  const rawDueAt = now + intervalMinutes * MINUTE_MS;
  const dueAt = clampDueToExamDate(rawDueAt, options.examDate, now);
  const clampedMinutes = dueAt < rawDueAt ? Math.max(RELEARN_MINUTES, Math.round((dueAt - now) / MINUTE_MS)) : intervalMinutes;
  const intervalDays = rating === "again" ? 0 : Number((clampedMinutes / DAY_MINUTES).toFixed(4));

  return {
    dueAt,
    streak: nextStreak,
    ease: nextEase,
    intervalDays,
    intervalMinutes: clampedMinutes,
    lapses: nextLapses,
    stepIndex: nextStepIndex,
  };
}

export function previewCardIntervals(
  card: ReviewCardState,
  options: ScheduleOptions = {},
): Record<RecallRating, string> {
  return {
    again: formatInterval(scheduleCardReview(card, "again", options).intervalMinutes),
    hard: formatInterval(scheduleCardReview(card, "hard", options).intervalMinutes),
    good: formatInterval(scheduleCardReview(card, "good", options).intervalMinutes),
    easy: formatInterval(scheduleCardReview(card, "easy", options).intervalMinutes),
  };
}

export function scheduleQuestionReview(
  state: QuestionReviewState,
  correct: boolean,
  options: ScheduleOptions & { isDueDrill?: boolean } = {},
): { dueAt: number; streak: number; ease: number; intervalMinutes: number; lapses: number } {
  const now = options.now ?? Date.now();
  const isDueDrill = Boolean(options.isDueDrill);
  const prevStreak = Math.max(0, Math.floor(state.streak ?? 0));
  const prevEase = clampEase(state.ease);
  const prevLapses = Math.max(0, Math.floor(state.lapses ?? 0));
  const prevIntervalMinutes =
    typeof state.intervalMinutes === "number" && Number.isFinite(state.intervalMinutes) && state.intervalMinutes > 0
      ? Math.round(state.intervalMinutes)
      : prevStreak >= 2
        ? 7 * DAY_MINUTES
        : prevStreak === 1
          ? 3 * DAY_MINUTES
          : 0;

  if (!correct) {
    const nextEase = isDueDrill || prevStreak > 0 ? clampEase(prevEase - 0.2) : prevEase;
    const intervalMinutes = isDueDrill ? DAY_MINUTES : 0;
    const rawDueAt = now + intervalMinutes * MINUTE_MS;
    const dueAt = intervalMinutes > 0 ? clampDueToExamDate(rawDueAt, options.examDate, now) : rawDueAt;
    const clampedMinutes = dueAt < rawDueAt ? Math.max(RELEARN_MINUTES, Math.round((dueAt - now) / MINUTE_MS)) : intervalMinutes;
    return {
      dueAt,
      streak: 0,
      ease: nextEase,
      intervalMinutes: clampedMinutes,
      lapses: prevLapses + 1,
    };
  }

  let intervalMinutes: number;
  if (prevStreak === 0) {
    intervalMinutes = DAY_MINUTES;
  } else if (prevStreak === 1) {
    const base = prevIntervalMinutes > 0 ? prevIntervalMinutes : DAY_MINUTES;
    intervalMinutes = Math.max(2 * DAY_MINUTES, Math.round((base * Math.round(prevEase * 100)) / 100));
  } else {
    intervalMinutes = Math.max(
      prevIntervalMinutes + DAY_MINUTES,
      Math.round((prevIntervalMinutes * Math.round(prevEase * 100)) / 100),
    );
  }
  const rawDueAt = now + intervalMinutes * MINUTE_MS;
  const dueAt = clampDueToExamDate(rawDueAt, options.examDate, now);
  const clampedMinutes = dueAt < rawDueAt ? Math.max(RELEARN_MINUTES, Math.round((dueAt - now) / MINUTE_MS)) : intervalMinutes;

  return {
    dueAt,
    streak: prevStreak + 1,
    ease: prevEase,
    intervalMinutes: clampedMinutes,
    lapses: prevLapses,
  };
}

export function nextReview(streak: number) {
  const safeStreak = Math.max(0, Math.floor(streak));
  return scheduleCardReview({ streak: safeStreak > 0 ? safeStreak - 1 : 0 }, safeStreak > 0 ? "good" : "again").dueAt;
}
