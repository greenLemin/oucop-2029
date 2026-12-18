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
export function nextReview(streak: number) {
  const days = [1, 3, 7, 14, 30][Math.min(Math.max(streak, 0), 4)];
  return Date.now() + days * 86400000;
}
