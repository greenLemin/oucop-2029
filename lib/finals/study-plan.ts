export type Coverage = { id: string; title: string; topic: string; answered: number; correct: number };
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
  const review = attemptId && questionId ? `?attempt=${encodeURIComponent(attemptId)}&question=${encodeURIComponent(questionId)}` : `?tool=${practiceTool}&objective=${objective}`;
  const tasks = [
    { label: `Review a question in ${topic}`, href: review },
    { label: 'Practice focused questions', href: `?tool=${practiceTool}&objective=${objective}` },
    { label: 'Learn the concepts you missed', href: `?view=${tutorView}&objective=${objective}&mode=teach` },
    { label: 'Build a focused quiz', href: `?tool=ai&objective=${objective}` },
  ];
  const count = minutes <= 10 ? 2 : minutes <= 20 ? 3 : 4;
  return tasks.slice(0, count).map((task, index) => ({ ...task, minutes: Math.floor(minutes / count) + (index < minutes % count ? 1 : 0) }));
}
const EXAM_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 86400000;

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
  const diff = Math.round((examUtcMs - todayUtcMs) / MS_PER_DAY);
  return diff === 0 ? 0 : diff;
}

export function nextReview(streak: number) {
  const days = [1, 3, 7, 14, 30][Math.min(Math.max(streak, 0), 4)];
  return Date.now() + days * MS_PER_DAY;
}
