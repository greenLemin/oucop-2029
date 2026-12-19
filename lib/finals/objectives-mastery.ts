import type { Objective } from "./types";

export type ObjectiveMasteryItem = Objective & {
  answered: number;
  correct: number;
  drillAvailable: boolean;
};

export type ObjectiveFilter =
  "all" | "needs-review" | "unpracticed" | "mastered";
export type ObjectiveStatus = "mastered" | "needs-review" | "unpracticed";
export type AccuracyTone = "good" | "caution" | "danger" | "neutral";

export type CourseMasterySummary = {
  total: number;
  practiced: number;
  mastered: number;
  needsReview: number;
  unpracticed: number;
  answered: number;
  correct: number;
  overallAccuracy: number | null;
};

export type TopicMasteryGroup = {
  topic: string;
  totalCount: number;
  practicedCount: number;
  coveragePct: number;
  answeredCount: number;
  correctCount: number;
  accuracyPct: number | null;
  accuracyTone: AccuracyTone;
  visibleItems: ObjectiveMasteryItem[];
};

export const MASTERY_THRESHOLD = 80;
export const CAUTION_THRESHOLD = 60;

export function objectiveAccuracy(
  item: Pick<ObjectiveMasteryItem, "answered" | "correct">,
): number | null {
  if (item.answered <= 0) return null;
  return Math.round((item.correct / item.answered) * 100);
}

export function objectiveStatus(
  item: Pick<ObjectiveMasteryItem, "answered" | "correct">,
): ObjectiveStatus {
  const accuracy = objectiveAccuracy(item);
  if (accuracy === null) return "unpracticed";
  return accuracy >= MASTERY_THRESHOLD ? "mastered" : "needs-review";
}

export function accuracyTone(accuracy: number | null): AccuracyTone {
  if (accuracy === null) return "neutral";
  if (accuracy >= MASTERY_THRESHOLD) return "good";
  if (accuracy >= CAUTION_THRESHOLD) return "caution";
  return "danger";
}

export function statusLabel(status: ObjectiveStatus): string {
  if (status === "mastered") return "Mastered";
  if (status === "needs-review") return "Needs review";
  return "Unpracticed";
}

export function summarizeCourseMastery(
  items: readonly ObjectiveMasteryItem[],
): CourseMasterySummary {
  let practiced = 0;
  let mastered = 0;
  let needsReview = 0;
  let unpracticed = 0;
  let answered = 0;
  let correct = 0;

  for (const item of items) {
    answered += item.answered;
    correct += item.correct;
    const status = objectiveStatus(item);
    if (status === "unpracticed") {
      unpracticed += 1;
    } else {
      practiced += 1;
      if (status === "mastered") mastered += 1;
      else needsReview += 1;
    }
  }

  return {
    total: items.length,
    practiced,
    mastered,
    needsReview,
    unpracticed,
    answered,
    correct,
    overallAccuracy:
      answered > 0 ? Math.round((correct / answered) * 100) : null,
  };
}

export function matchesObjectiveFilter(
  item: ObjectiveMasteryItem,
  filter: ObjectiveFilter,
): boolean {
  if (filter === "all") return true;
  return objectiveStatus(item) === filter;
}

export function matchesObjectiveQuery(
  item: ObjectiveMasteryItem,
  rawQuery: string,
): boolean {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return true;
  return (
    item.title.toLowerCase().includes(query) ||
    item.id.toLowerCase().includes(query) ||
    item.topic.toLowerCase().includes(query)
  );
}

export function buildTopicGroups(
  allItems: readonly ObjectiveMasteryItem[],
  filter: ObjectiveFilter,
  query: string,
): TopicMasteryGroup[] {
  const topicOrder: string[] = [];
  const allByTopic = new Map<string, ObjectiveMasteryItem[]>();

  for (const item of allItems) {
    const existing = allByTopic.get(item.topic);
    if (existing) {
      existing.push(item);
    } else {
      topicOrder.push(item.topic);
      allByTopic.set(item.topic, [item]);
    }
  }

  const groups: TopicMasteryGroup[] = [];

  for (const topic of topicOrder) {
    const topicItems = allByTopic.get(topic) ?? [];
    const visibleItems = topicItems.filter(
      (item) =>
        matchesObjectiveFilter(item, filter) &&
        matchesObjectiveQuery(item, query),
    );
    if (!visibleItems.length) continue;

    let practicedCount = 0;
    let answeredCount = 0;
    let correctCount = 0;
    for (const item of topicItems) {
      if (item.answered > 0) practicedCount += 1;
      answeredCount += item.answered;
      correctCount += item.correct;
    }

    const totalCount = topicItems.length;
    const coveragePct =
      totalCount > 0 ? Math.round((practicedCount / totalCount) * 100) : 0;
    const accuracyPct =
      answeredCount > 0
        ? Math.round((correctCount / answeredCount) * 100)
        : null;

    groups.push({
      topic,
      totalCount,
      practicedCount,
      coveragePct,
      answeredCount,
      correctCount,
      accuracyPct,
      accuracyTone: accuracyTone(accuracyPct),
      visibleItems,
    });
  }

  return groups;
}
