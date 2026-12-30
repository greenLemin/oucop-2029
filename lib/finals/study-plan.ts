export type Coverage = { id: string; title: string; topic: string; answered: number; correct: number; drillAvailable?: boolean };
export type StudySignal = { id: string; missed: boolean; flagged: boolean; unsure?: boolean; objectiveIds: string[]; dueAt?: number };
export type ConfidenceEntry = number | { confidence: number; objectiveIds?: string[] };

function confidenceLevel(entry?: ConfidenceEntry): number {
  return typeof entry === 'number' ? entry : (entry?.confidence ?? 0);
}

export function studyPriorities(
  coverage: Coverage[],
  misses: StudySignal[] = [],
  confidence: Record<string, ConfidenceEntry> = {},
  now = Date.now(),
) {
  const counts = new Map<string, { missed: number; flagged: number; lowConfidence: number; due: number }>();
  const seenIds = new Set<string>();
  for (const m of misses) {
    seenIds.add(m.id);
    const isMissed = m.missed ? 1 : 0;
    const isFlagged = m.flagged ? 1 : 0;
    const conf = confidence[m.id];
    const isLowConfidence = (conf !== undefined ? confidenceLevel(conf) === 1 : Boolean(m.unsure)) ? 1 : 0;
    const isDue = m.dueAt && m.dueAt <= now ? 1 : 0;
    if (!isMissed && !isFlagged && !isLowConfidence && !isDue) continue;
    const objectiveIds = m.objectiveIds.length > 1 ? new Set(m.objectiveIds) : m.objectiveIds;
    for (const objectiveId of objectiveIds) {
      const entry = counts.get(objectiveId);
      if (entry) {
        entry.missed += isMissed;
        entry.flagged += isFlagged;
        entry.lowConfidence += isLowConfidence;
        entry.due += isDue;
      } else {
        counts.set(objectiveId, { missed: isMissed, flagged: isFlagged, lowConfidence: isLowConfidence, due: isDue });
      }
    }
  }
  for (const [questionId, conf] of Object.entries(confidence)) {
    if (seenIds.has(questionId) || confidenceLevel(conf) !== 1) continue;
    if (typeof conf !== 'object' || !conf?.objectiveIds?.length) continue;
    const objectiveIds = conf.objectiveIds.length > 1 ? new Set(conf.objectiveIds) : conf.objectiveIds;
    for (const objectiveId of objectiveIds) {
      const entry = counts.get(objectiveId);
      if (entry) {
        entry.lowConfidence += 1;
      } else {
        counts.set(objectiveId, { missed: 0, flagged: 0, lowConfidence: 1, due: 0 });
      }
    }
  }
  return coverage.map(objective => {
    const entry = counts.get(objective.id);
    const missed = entry?.missed ?? 0;
    const flagged = entry?.flagged ?? 0;
    const lowConfidence = entry?.lowConfidence ?? 0;
    const due = entry?.due ?? 0;
    const score = missed * 4 + flagged * 2 + lowConfidence * 3 + due * 2 + (objective.answered ? 1 - objective.correct / objective.answered : 0.5);
    const reasons = [missed && `${missed} missed`, flagged && `${flagged} flagged`, lowConfidence && `${lowConfidence} low confidence`, due && `${due} due`].filter(Boolean);
    return { ...objective, score, reason: reasons.length ? reasons.join(' · ') : objective.answered ? `${objective.correct} of ${objective.answered} correct` : 'Not practiced yet' };
  }).sort((a, b) => b.score - a.score);
}
export function planSteps(
  minutes: number,
  topic: string,
  objectiveId?: string,
  attemptId?: string,
  questionId?: string,
  options?: { hasDrills?: boolean; customOnly?: boolean },
) {
  const hasDrills = options?.hasDrills ?? true;
  const practiceTool = hasDrills ? 'drills' : 'ai';
  const tutorView = options?.customOnly ? 'ask' : 'tutor';
  const objective = encodeURIComponent(objectiveId || '');
  const candidates: { label: string; href: string }[] = [];
  if (attemptId && questionId) {
    candidates.push({
      label: `Review a question in ${topic}`,
      href: `?view=review&attempt=${encodeURIComponent(attemptId)}&question=${encodeURIComponent(questionId)}`,
    });
  }
  candidates.push(
    { label: 'Practice focused questions', href: `?tool=${practiceTool}&objective=${objective}` },
    { label: 'Learn the concepts you missed', href: `?view=${tutorView}&objective=${objective}&mode=teach` },
    { label: 'Build a focused quiz', href: `?tool=ai&objective=${objective}` },
    { label: 'Review course materials', href: '?view=materials' },
  );
  const seen = new Set<string>();
  const tasks = candidates.filter((task) => {
    if (seen.has(task.href)) return false;
    seen.add(task.href);
    return true;
  });
  const count = minutes <= 10 ? 2 : minutes <= 20 ? 3 : 4;
  const selected = tasks.slice(0, count);
  const totalSteps = selected.length;
  return selected.map((task, index) => ({
    ...task,
    minutes: Math.floor(minutes / totalSteps) + (index < minutes % totalSteps ? 1 : 0),
  }));
}
const EXAM_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;

export function daysUntilExam(examDate: string | undefined, now: number): number | null {
  if (!examDate || !Number.isFinite(now)) return null;
  const match = EXAM_DATE_RE.exec(examDate);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const examUtcMs = Date.UTC(year, month - 1, day);
  const examCheck = new Date(examUtcMs);
  if (
    examCheck.getUTCFullYear() !== year ||
    examCheck.getUTCMonth() !== month - 1 ||
    examCheck.getUTCDate() !== day
  ) {
    return null;
  }
  const today = new Date(now);
  const todayUtcMs = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  const diff = Math.round((examUtcMs - todayUtcMs) / DAY_MS);
  return diff === 0 ? 0 : diff;
}

export type CardRating = 'again' | 'hard' | 'good' | 'easy';

export type Sm2CardState = {
  streak?: number;
  ease?: number;
  intervalDays?: number;
  lapses?: number;
  dueAt?: number;
  lastReviewedAt?: number;
};

export type Sm2ScheduleResult = {
  streak: number;
  ease: number;
  intervalDays: number;
  lapses: number;
  dueAt: number;
  lastReviewedAt: number;
  preview: string;
};

export const DEFAULT_CARD_EASE = 2.5;
export const MIN_CARD_EASE = 1.3;
export const MAX_CARD_EASE = 5.0;
const AGAIN_DELAY_MINUTES = 10;
const AGAIN_DELAY_MS = AGAIN_DELAY_MINUTES * 60_000;

function roundEase(value: number): number {
  const clamped = Math.min(MAX_CARD_EASE, Math.max(MIN_CARD_EASE, Number.isFinite(value) ? value : DEFAULT_CARD_EASE));
  return Math.round(clamped * 100) / 100;
}

function legacyIntervalDays(streak: number): number {
  if (streak <= 0) return 0;
  const legacySteps = [1, 3, 7, 14, 30];
  return legacySteps[Math.min(streak - 1, legacySteps.length - 1)];
}

export function formatIntervalPreview(intervalDays: number, delayMs?: number): string {
  if (delayMs !== undefined && delayMs < 3_600_000) {
    return `${Math.max(1, Math.round(delayMs / 60_000))}m`;
  }
  if (intervalDays < 1) {
    return `${Math.max(1, Math.round(intervalDays * 24))}h`;
  }
  if (intervalDays < 30) {
    return `${Math.round(intervalDays)}d`;
  }
  if (intervalDays < 365) {
    const months = (intervalDays / 30).toFixed(1).replace(/\.0$/, '');
    return `${months}mo`;
  }
  const years = (intervalDays / 365).toFixed(1).replace(/\.0$/, '');
  return `${years}y`;
}

export function scheduleSm2Card(
  card: Sm2CardState,
  rating: CardRating,
  now = Date.now(),
): Sm2ScheduleResult {
  const prevStreak = Math.max(0, Math.floor(Number.isFinite(card.streak) ? (card.streak as number) : 0));
  const prevEase = roundEase(card.ease ?? DEFAULT_CARD_EASE);
  const prevInterval =
    typeof card.intervalDays === 'number' && Number.isFinite(card.intervalDays) && card.intervalDays > 0
      ? card.intervalDays
      : legacyIntervalDays(prevStreak);
  const prevLapses = Math.max(0, Math.floor(Number.isFinite(card.lapses) ? (card.lapses as number) : 0));

  if (rating === 'again') {
    return {
      streak: 0,
      ease: roundEase(prevEase - 0.2),
      intervalDays: 0,
      lapses: prevLapses + 1,
      dueAt: now + AGAIN_DELAY_MS,
      lastReviewedAt: now,
      preview: formatIntervalPreview(0, AGAIN_DELAY_MS),
    };
  }

  let ease = prevEase;
  let intervalDays: number;

  if (rating === 'hard') {
    ease = roundEase(prevEase - 0.15);
    if (prevStreak === 0) {
      intervalDays = 0.5;
    } else if (prevStreak === 1) {
      intervalDays = Math.max(1, Math.round(Math.max(prevInterval, 1) * 1.2));
    } else {
      intervalDays = Math.max(1, Math.round(prevInterval * 1.2));
    }
  } else if (rating === 'good') {
    if (prevStreak === 0) {
      intervalDays = 1;
    } else if (prevStreak === 1) {
      intervalDays = Math.max(4, Math.round(Math.max(prevInterval, 1) * prevEase));
    } else {
      const hardDays = Math.max(1, Math.round(prevInterval * 1.2));
      intervalDays = Math.max(hardDays + 1, Math.round(prevInterval * prevEase));
    }
  } else {
    ease = roundEase(prevEase + 0.15);
    if (prevStreak === 0) {
      intervalDays = 4;
    } else if (prevStreak === 1) {
      const goodDays = Math.max(4, Math.round(Math.max(prevInterval, 1) * prevEase));
      intervalDays = Math.max(goodDays + 3, Math.round(goodDays * 1.3));
    } else {
      const hardDays = Math.max(1, Math.round(prevInterval * 1.2));
      const goodDays = Math.max(hardDays + 1, Math.round(prevInterval * prevEase));
      intervalDays = Math.max(goodDays + 1, Math.round(prevInterval * prevEase * 1.3));
    }
  }

  return {
    streak: prevStreak + 1,
    ease,
    intervalDays,
    lapses: prevLapses,
    dueAt: now + Math.round(intervalDays * DAY_MS),
    lastReviewedAt: now,
    preview: formatIntervalPreview(intervalDays),
  };
}

export function previewCardIntervals(
  card: Sm2CardState,
  now = 0,
): Record<CardRating, Sm2ScheduleResult> {
  return {
    again: scheduleSm2Card(card, 'again', now),
    hard: scheduleSm2Card(card, 'hard', now),
    good: scheduleSm2Card(card, 'good', now),
    easy: scheduleSm2Card(card, 'easy', now),
  };
}
