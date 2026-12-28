import { balancedObjectiveTargets, selectedObjectives } from "./custom-types";
import type { CustomFocus, CustomSettings } from "./custom-types";
import { finalObjectives } from "./final-scope";
import type { CourseData, Objective } from "./types";

export type DifficultyLevel = "foundational" | "applied" | "challenging";

export const difficultyBrief: Record<DifficultyLevel, string> = {
  foundational:
    "Foundational: recall or recognize one important principle, definition, or single-step relationship. Do not add trivia, extra arithmetic, or confusing wording.",
  applied:
    "Applied: use a principle in a short new context, distinguish related concepts, or select the relevant fact from a brief scenario.",
  challenging:
    "Challenging: require two linked inferences, integrate more than one supported fact, or resolve two plausible explanations. Do not create difficulty with ambiguity, hidden assumptions, or obscure details.",
};

const FIVE_OPTION_COURSES = new Set([
  "pharmaceutical-biotechnology",
  "principles-of-drug-action-ii",
  "public-health-policy",
]);

export function mcqOptionWidth(course: string, grounded?: boolean) {
  return grounded && FIVE_OPTION_COURSES.has(course) ? 5 : 4;
}

export function intendedDifficulty(
  settings: Pick<CustomSettings, "difficulty">,
  acceptedMultipleChoice: number,
): DifficultyLevel {
  if (settings.difficulty && settings.difficulty !== "mixed") return settings.difficulty;
  return (["applied", "challenging", "foundational"] as const)[acceptedMultipleChoice % 3];
}

function topicWeight(topic: { concept?: number; count: number }) {
  const weight = topic.concept ?? topic.count;
  return Number.isFinite(weight) && weight > 0 ? weight : 0;
}

export function multipleChoiceObjectiveTargets(
  data: CourseData,
  allowed: Objective[],
  total: number,
  focus: CustomFocus,
  documentIds?: string[],
) {
  const topics = data.finalScope?.topics ?? [];
  if (focus.kind !== "all" || documentIds?.length || !topics.length) {
    return balancedObjectiveTargets(allowed, total);
  }
  const allowedIds = new Set(allowed.map(({ id }) => id));
  const weighted = topics
    .map((topic) => ({
      objectives: topic.objectiveIds
        .map((id) => allowed.find((objective) => objective.id === id))
        .filter((objective): objective is Objective => Boolean(objective && allowedIds.has(objective.id))),
      weight: topicWeight(topic),
    }))
    .filter((topic) => topic.objectives.length && topic.weight > 0);
  const weightSum = weighted.reduce((sum, topic) => sum + topic.weight, 0);
  if (!weighted.length || !weightSum) return balancedObjectiveTargets(allowed, total);

  const shares = weighted.map((topic) => (total * topic.weight) / weightSum);
  const rounded = shares.map(Math.floor);
  let remaining = total - rounded.reduce((sum, share) => sum + share, 0);
  const priority = shares
    .map((share, index) => ({ index, remainder: share - rounded[index] }))
    .sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (const { index } of priority) {
    if (remaining <= 0) break;
    rounded[index] += 1;
    remaining -= 1;
  }

  const targets = new Map<string, number>();
  weighted.forEach((topic, index) => {
    for (const { id, target } of balancedObjectiveTargets(topic.objectives, rounded[index])) {
      targets.set(id, target);
    }
  });
  return allowed.map(({ id }) => ({ id, target: targets.get(id) ?? 0 }));
}

export function coveragePreview(
  data: CourseData,
  settings: Pick<CustomSettings, "focus" | "multipleChoice" | "documentIds">,
) {
  const allowed = selectedObjectives(finalObjectives(data), settings.focus);
  const targets = multipleChoiceObjectiveTargets(
    data,
    allowed,
    settings.multipleChoice,
    settings.focus,
    settings.documentIds,
  );
  const planned = targets.filter(({ target }) => target > 0);
  const lectures = new Set(
    planned.flatMap(({ id }) => allowed.find((objective) => objective.id === id)?.topic ?? []),
  );
  const dense = planned.some(({ target }) => target >= 4);
  return {
    objectiveCount: allowed.length,
    plannedObjectiveCount: planned.length,
    lectureCount: lectures.size,
    questionsPerObjective: allowed.length ? settings.multipleChoice / allowed.length : 0,
    dense,
    targets,
  };
}

export function coverageLimitation(
  data: CourseData,
  settings: Pick<CustomSettings, "focus" | "multipleChoice" | "documentIds">,
) {
  const preview = coveragePreview(data, settings);
  if (!preview.objectiveCount) return "Select at least one lecture or objective.";
  if (settings.multipleChoice > preview.objectiveCount * 5) {
    return `This focus has ${preview.objectiveCount} objective${preview.objectiveCount === 1 ? "" : "s"}. ${settings.multipleChoice} multiple-choice questions will reuse the same objectives. Reduce the count or broaden the selected lectures.`;
  }
  return null;
}
