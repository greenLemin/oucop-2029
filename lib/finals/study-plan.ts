export type Coverage = { id: string; title: string; topic: string; answered: number; correct: number };
export type StudySignal = { id: string; missed: boolean; flagged: boolean; objectiveIds: string[]; dueAt?: number };
export function studyPriorities(
  coverage: Coverage[],
  misses: StudySignal[] = [],
  confidence: Record<string, number> = {},
  now = Date.now(),
) {
  const counts = new Map<string, { missed: number; flagged: number; lowConfidence: number; due: number }>();
  for (const m of misses) {
    const isMissed = m.missed ? 1 : 0;
    const isFlagged = m.flagged ? 1 : 0;
    const isLowConfidence = confidence[m.id] === 1 ? 1 : 0;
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
  const practiceHref = `?tool=${practiceTool}&objective=${objective}`;
  const hasSpecificMiss = Boolean(attemptId && questionId);
  const review = hasSpecificMiss
    ? `?attempt=${encodeURIComponent(attemptId!)}&question=${encodeURIComponent(questionId!)}`
    : practiceHref;
  const tasks = [
    {
      label: hasSpecificMiss || hasDrills ? `Review a question in ${topic}` : `Build an AI exam on ${topic}`,
      href: review,
    },
    {
      label: hasDrills ? 'Practice focused questions' : 'Build a focused AI exam',
      href: practiceHref,
    },
    { label: 'Learn the concepts you missed', href: `?view=${tutorView}&objective=${objective}&mode=teach` },
    { label: 'Build a focused quiz', href: `?tool=ai&objective=${objective}` },
  ];
  const count = minutes <= 10 ? 2 : minutes <= 20 ? 3 : 4;
  return tasks.slice(0, count).map((task, index) => ({ ...task, minutes: Math.floor(minutes / count) + (index < minutes % count ? 1 : 0) }));
}
export function nextReview(streak: number) {
  const days = [1, 3, 7, 14, 30][Math.min(Math.max(streak, 0), 4)];
  return Date.now() + days * 86400000;
}
