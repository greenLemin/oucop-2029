export type Coverage = {
  id: string;
  title: string;
  topic: string;
  answered: number;
  correct: number;
};
export type StudySignal = {
  id: string;
  missed: boolean;
  flagged: boolean;
  objectiveIds: string[];
  dueAt?: number;
};
export function studyPriorities(
  coverage: Coverage[],
  misses: StudySignal[] = [],
  confidence: Record<string, number> = {},
) {
  return coverage
    .map((objective) => {
      const related = misses.filter((m) =>
        m.objectiveIds.includes(objective.id),
      );
      const missed = related.filter((m) => m.missed).length;
      const flagged = related.filter((m) => m.flagged).length;
      const lowConfidence = related.filter(
        (m) => confidence[m.id] === 1,
      ).length;
      const due = related.filter(
        (m) => m.dueAt && m.dueAt <= Date.now(),
      ).length;
      const score =
        missed * 4 +
        flagged * 2 +
        lowConfidence * 3 +
        due * 2 +
        (objective.answered ? 1 - objective.correct / objective.answered : 0.5);
      const reasons = [
        missed && `${missed} missed`,
        flagged && `${flagged} flagged`,
        lowConfidence && `${lowConfidence} low confidence`,
        due && `${due} due`,
      ].filter(Boolean);
      return {
        ...objective,
        score,
        reason: reasons.length
          ? reasons.join(" · ")
          : objective.answered
            ? `${objective.correct} of ${objective.answered} correct`
            : "Not practiced yet",
      };
    })
    .sort((a, b) => b.score - a.score);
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
  const practiceTool = hasDrills ? "drills" : "ai";
  const tutorView = options?.customOnly ? "ask" : "tutor";
  const objective = encodeURIComponent(objectiveId || "");
  const review =
    attemptId && questionId
      ? `?attempt=${encodeURIComponent(attemptId)}&question=${encodeURIComponent(questionId)}`
      : `?tool=${practiceTool}&objective=${objective}`;
  const tasks = [
    { label: `Review a question in ${topic}`, href: review },
    {
      label: "Practice focused questions",
      href: `?tool=${practiceTool}&objective=${objective}`,
    },
    {
      label: "Learn the concepts you missed",
      href: `?view=${tutorView}&objective=${objective}&mode=teach`,
    },
    { label: "Build a focused quiz", href: `?tool=ai&objective=${objective}` },
  ];
  const count = minutes <= 10 ? 2 : minutes <= 20 ? 3 : 4;
  return tasks.slice(0, count).map((task, index) => ({
    ...task,
    minutes: Math.floor(minutes / count) + (index < minutes % count ? 1 : 0),
  }));
}
export function nextReview(streak: number) {
  const days = [1, 3, 7, 14, 30][Math.min(Math.max(streak, 0), 4)];
  return Date.now() + days * 86400000;
}
