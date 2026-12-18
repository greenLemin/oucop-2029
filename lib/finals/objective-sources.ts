import { sourceLink } from "./links";
import type { DocumentSummary, Objective } from "./types";

export type ObjectiveCoverageItem = Objective & {
  answered: number;
  correct: number;
  drillAvailable: boolean;
};

export type ObjectiveStatusFilter = "all" | "needs-review" | "unpracticed" | "high-priority";
export type ObjectiveSortMode = "lecture" | "accuracy" | "practiced";

export type ObjectiveSourceChip = {
  key: string;
  href: string;
  label: string;
  ariaLabel: string;
  showIcon: boolean;
};

export type ObjectiveTopicGroup = {
  topic: string;
  items: ObjectiveCoverageItem[];
  practiced: number;
  total: number;
  pct: number;
};

export function needsReviewObjective(item: Pick<ObjectiveCoverageItem, "answered" | "correct">): boolean {
  if (item.answered <= 0) return false;
  return item.correct < item.answered || item.correct / item.answered < 0.8;
}

export function matchesObjectiveQuery(
  item: Pick<Objective, "id" | "title" | "topic">,
  query: string,
): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return true;
  return `${item.id} ${item.title} ${item.topic}`.toLowerCase().includes(normalized);
}

export function filterObjectives(
  objectives: ObjectiveCoverageItem[],
  query: string,
  status: ObjectiveStatusFilter,
): ObjectiveCoverageItem[] {
  return objectives.filter((item) => {
    if (!matchesObjectiveQuery(item, query)) return false;
    if (status === "needs-review") return needsReviewObjective(item);
    if (status === "unpracticed") return item.answered === 0;
    if (status === "high-priority") return Boolean(item.coveragePriority);
    return true;
  });
}

function compareItems(
  a: ObjectiveCoverageItem,
  b: ObjectiveCoverageItem,
  sort: ObjectiveSortMode,
  orderMap: Map<string, number>,
): number {
  const aIdx = orderMap.get(a.id) ?? 0;
  const bIdx = orderMap.get(b.id) ?? 0;
  if (sort === "lecture") return aIdx - bIdx;
  if (sort === "accuracy") {
    const aPracticed = a.answered > 0;
    const bPracticed = b.answered > 0;
    if (aPracticed !== bPracticed) return aPracticed ? -1 : 1;
    if (aPracticed && bPracticed) {
      const aAcc = a.correct / a.answered;
      const bAcc = b.correct / b.answered;
      if (aAcc !== bAcc) return aAcc - bAcc;
      const aMisses = a.answered - a.correct;
      const bMisses = b.answered - b.correct;
      if (aMisses !== bMisses) return bMisses - aMisses;
    }
    return aIdx - bIdx;
  }
  // sort === "practiced" (least practiced first)
  if (a.answered !== b.answered) return a.answered - b.answered;
  return aIdx - bIdx;
}

export function groupAndSortObjectives(
  allObjectives: ObjectiveCoverageItem[],
  filteredObjectives: ObjectiveCoverageItem[],
  sort: ObjectiveSortMode,
): ObjectiveTopicGroup[] {
  const orderMap = new Map<string, number>();
  const topicOrder = new Map<string, number>();
  allObjectives.forEach((item, index) => {
    orderMap.set(item.id, index);
    if (!topicOrder.has(item.topic)) topicOrder.set(item.topic, topicOrder.size);
  });

  const grouped = new Map<string, ObjectiveCoverageItem[]>();
  for (const item of filteredObjectives) {
    const list = grouped.get(item.topic);
    if (list) list.push(item);
    else grouped.set(item.topic, [item]);
  }

  const groups: ObjectiveTopicGroup[] = [...grouped.entries()].map(([topic, items]) => {
    const sortedItems = [...items].sort((a, b) => compareItems(a, b, sort, orderMap));
    const practiced = sortedItems.filter((item) => item.answered > 0).length;
    const total = sortedItems.length;
    const pct = total ? Math.round((practiced / total) * 100) : 0;
    return { topic, items: sortedItems, practiced, total, pct };
  });

  if (sort === "lecture") {
    groups.sort((a, b) => (topicOrder.get(a.topic) ?? 0) - (topicOrder.get(b.topic) ?? 0));
  } else if (sort === "accuracy") {
    groups.sort((a, b) => {
      const aAnswered = a.items.reduce((sum, item) => sum + item.answered, 0);
      const bAnswered = b.items.reduce((sum, item) => sum + item.answered, 0);
      const aHasPracticed = aAnswered > 0;
      const bHasPracticed = bAnswered > 0;
      if (aHasPracticed !== bHasPracticed) return aHasPracticed ? -1 : 1;
      if (aHasPracticed && bHasPracticed) {
        const aCorrect = a.items.reduce((sum, item) => sum + item.correct, 0);
        const bCorrect = b.items.reduce((sum, item) => sum + item.correct, 0);
        const aAcc = aCorrect / aAnswered;
        const bAcc = bCorrect / bAnswered;
        if (aAcc !== bAcc) return aAcc - bAcc;
      }
      return (topicOrder.get(a.topic) ?? 0) - (topicOrder.get(b.topic) ?? 0);
    });
  } else if (sort === "practiced") {
    groups.sort((a, b) => {
      const aRatio = a.total ? a.practiced / a.total : 1;
      const bRatio = b.total ? b.practiced / b.total : 1;
      if (aRatio !== bRatio) return aRatio - bRatio;
      const aAnswered = a.items.reduce((sum, item) => sum + item.answered, 0);
      const bAnswered = b.items.reduce((sum, item) => sum + item.answered, 0);
      if (aAnswered !== bAnswered) return aAnswered - bAnswered;
      return (topicOrder.get(a.topic) ?? 0) - (topicOrder.get(b.topic) ?? 0);
    });
  }

  return groups;
}

function shortDocumentLabel(doc?: DocumentSummary): string {
  if (!doc) return "PDF";
  switch (doc.kind) {
    case "slide":
      return "Slides";
    case "handout":
      return "Handout";
    case "assignment":
      return "Worksheet";
    case "assignment-key":
      return "Key";
    case "calculation-reference":
      return "Calc ref";
    case "study-guide":
      return "Study guide";
    case "case":
      return "Case";
    case "reference":
      return "Reference";
    case "supplement":
      return "Supplement";
    default:
      return "PDF";
  }
}

export function resolveObjectiveSources(
  course: string,
  objective: Pick<Objective, "topic" | "evidencePages">,
  documents: DocumentSummary[],
): ObjectiveSourceChip[] {
  const docById = new Map(documents.map((doc) => [doc.id, doc]));
  const evidence = (objective.evidencePages ?? []).filter(
    (entry) => Boolean(entry.documentId) && Number.isFinite(entry.page) && entry.page > 0,
  );

  if (evidence.length > 0) {
    const seen = new Set<string>();
    const chips: ObjectiveSourceChip[] = [];
    let previousDocId: string | undefined;

    for (const entry of evidence) {
      const dedupeKey = `${entry.documentId}:${entry.page}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      const doc = docById.get(entry.documentId);
      const docTitle = doc?.title ?? entry.documentId;
      const sameAsPrevious = previousDocId === entry.documentId;
      const prefix = shortDocumentLabel(doc);
      const label = sameAsPrevious ? `p. ${entry.page}` : `${prefix} p. ${entry.page}`;

      chips.push({
        key: dedupeKey,
        href: sourceLink(course, {
          documentId: entry.documentId,
          page: entry.page,
          label: `${docTitle} p. ${entry.page}`,
        }),
        label,
        ariaLabel: `${docTitle}, page ${entry.page} (opens PDF in new tab)`,
        showIcon: !sameAsPrevious,
      });

      previousDocId = entry.documentId;
    }

    if (chips.length > 0) return chips;
  }

  const fallbackDoc =
    documents.find((doc) => doc.group === objective.topic && doc.kind === "slide") ??
    documents.find((doc) => doc.group === objective.topic);

  if (!fallbackDoc) return [];

  const fallbackLabel =
    fallbackDoc.kind === "slide" ? "Lecture slides" : shortDocumentLabel(fallbackDoc);

  return [
    {
      key: `${fallbackDoc.id}:fallback`,
      href: sourceLink(course, {
        documentId: fallbackDoc.id,
        page: null,
        label: fallbackDoc.title,
      }),
      label: fallbackLabel,
      ariaLabel: `${fallbackDoc.title} (opens PDF in new tab)`,
      showIcon: true,
    },
  ];
}
