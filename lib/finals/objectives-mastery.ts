import type { Objective } from "./types";

export type ObjectiveCoverageItem = Objective & {
  answered: number;
  correct: number;
  drillAvailable: boolean;
};

export type ObjectiveStatus = "mastered" | "caution" | "danger" | "unpracticed";

export type ObjectiveFilter = "all" | "needs-review" | "unpracticed" | "high-priority";

export function objectiveAccuracy(item: Pick<ObjectiveCoverageItem, "answered" | "correct">): number | null {
  if (item.answered <= 0) return null;
  return Math.round((item.correct / item.answered) * 100);
}

export function objectiveStatus(item: Pick<ObjectiveCoverageItem, "answered" | "correct">): ObjectiveStatus {
  const pct = objectiveAccuracy(item);
  if (pct === null) return "unpracticed";
  if (pct >= 80) return "mastered";
  if (pct >= 60) return "caution";
  return "danger";
}

export function objectiveNeedsReview(item: Pick<ObjectiveCoverageItem, "answered" | "correct">): boolean {
  const status = objectiveStatus(item);
  return status === "caution" || status === "danger";
}

export function filterObjectives(items: ObjectiveCoverageItem[], filter: ObjectiveFilter): ObjectiveCoverageItem[] {
  if (filter === "needs-review") return items.filter(objectiveNeedsReview);
  if (filter === "unpracticed") return items.filter((item) => item.answered === 0);
  if (filter === "high-priority") return items.filter((item) => Boolean(item.coveragePriority));
  return items;
}

export type ObjectivesSummary = {
  total: number;
  practiced: number;
  unpracticed: number;
  mastered: number;
  needsReview: number;
  highPriority: number;
  accuracy: number | null;
};

export function summarizeObjectives(items: ObjectiveCoverageItem[]): ObjectivesSummary {
  let practiced = 0;
  let mastered = 0;
  let needsReview = 0;
  let highPriority = 0;
  let totalAnswered = 0;
  let totalCorrect = 0;

  for (const item of items) {
    if (item.coveragePriority) highPriority += 1;
    const status = objectiveStatus(item);
    if (status !== "unpracticed") {
      practiced += 1;
      totalAnswered += item.answered;
      totalCorrect += item.correct;
      if (status === "mastered") mastered += 1;
      else needsReview += 1;
    }
  }

  return {
    total: items.length,
    practiced,
    unpracticed: items.length - practiced,
    mastered,
    needsReview,
    highPriority,
    accuracy: totalAnswered > 0 ? Math.round((totalCorrect / totalAnswered) * 100) : null,
  };
}

export type LectureSummary = {
  total: number;
  practiced: number;
  mastered: number;
  caution: number;
  danger: number;
  unpracticed: number;
  accuracy: number | null;
  segments: {
    masteredPct: number;
    cautionPct: number;
    dangerPct: number;
  };
};

export function summarizeLecture(items: ObjectiveCoverageItem[]): LectureSummary {
  let mastered = 0;
  let caution = 0;
  let danger = 0;
  let unpracticed = 0;
  let totalAnswered = 0;
  let totalCorrect = 0;

  for (const item of items) {
    const status = objectiveStatus(item);
    if (status === "unpracticed") {
      unpracticed += 1;
    } else {
      totalAnswered += item.answered;
      totalCorrect += item.correct;
      if (status === "mastered") mastered += 1;
      else if (status === "caution") caution += 1;
      else danger += 1;
    }
  }

  const total = items.length;
  const practiced = total - unpracticed;
  const toPct = (count: number) => (total > 0 ? Math.round((count / total) * 1000) / 10 : 0);

  return {
    total,
    practiced,
    mastered,
    caution,
    danger,
    unpracticed,
    accuracy: totalAnswered > 0 ? Math.round((totalCorrect / totalAnswered) * 100) : null,
    segments: {
      masteredPct: toPct(mastered),
      cautionPct: toPct(caution),
      dangerPct: toPct(danger),
    },
  };
}
