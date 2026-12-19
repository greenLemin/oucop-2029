import type { CourseData, Question } from "./types";

export function finalObjectives(data: CourseData) {
  const excluded = new Set(data.finalScope?.excludedObjectiveIds);
  return excluded.size
    ? data.objectives.filter(({ id }) => !excluded.has(id))
    : data.objectives;
}

export function finalTeachingPage(
  data: CourseData,
  documentId: string,
  page: number | null,
) {
  if (!data.finalScope) return true;
  const allowed = data.finalScope.teaching[documentId];
  return (
    allowed === true ||
    (Array.isArray(allowed) && page !== null && allowed.includes(page))
  );
}

export function finalQuestionTargets(
  data: CourseData,
  questions: Question[],
  total: number,
  math: boolean,
) {
  const topics = data.finalScope?.topics ?? [];
  const weights = topics.map(
    (topic) => (math ? topic.math : topic.concept) ?? topic.count,
  );
  const sum = weights.reduce((count, weight) => count + weight, 0);
  if (!sum) return [];
  const shares = weights.map((weight) => (total * weight) / sum);
  const rounded = shares.map(Math.floor);
  const remaining = total - rounded.reduce((count, share) => count + share, 0);
  const priority = shares
    .map((share, index) => ({ index, remainder: share - rounded[index] }))
    .sort((a, b) => b.remainder - a.remainder);
  for (const { index } of priority.slice(0, remaining)) rounded[index]++;
  const topicByObjective = new Map(
    topics.flatMap(({ objectiveIds }, index) =>
      objectiveIds.map((id) => [id, index] as const),
    ),
  );
  for (const question of questions) {
    if (Boolean(question.fields?.length) !== math) continue;
    const topic = topicByObjective.get(question.objectiveIds[0]);
    if (topic !== undefined) rounded[topic]--;
  }
  return topics
    .map(({ objectiveIds }, index) => ({
      objectiveIds,
      remaining: rounded[index],
    }))
    .filter((topic) => topic.remaining > 0)
    .sort((a, b) => b.remaining - a.remaining);
}
