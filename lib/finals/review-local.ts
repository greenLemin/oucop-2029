import type { StudyItem } from "./study-items";
import type { ReviewItem } from "./types";

export const CONFIDENCE_PREFIX = "confidence:";
const ATTEMPT_QUERY_RE = /[?&]attempt=([^&#]+)/;

function confidenceAttemptId(href?: string): string {
  if (!href) return "";
  const match = ATTEMPT_QUERY_RE.exec(href);
  if (!match) return "";
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return "";
  }
}

export type ReviewQueueFilter = "all" | "missed" | "flagged" | "due" | "unsure";

/**
 * Overlay locally saved confidence ratings onto the server review queue.
 * Unsure ratings that are still pending study sync only materialize a
 * standalone local row when the referenced attempt is confirmed as submitted.
 */
export function mergeReviewItemsWithLocalConfidence(
  serverItems: readonly ReviewItem[],
  studyItems: ReadonlyMap<string, StudyItem>,
  studyReady: boolean,
  reviewClock: number,
  submittedAttemptIds?: ReadonlySet<string>,
): ReviewItem[] {
  if (!studyReady) return [...serverItems];
  const existing = new Set(serverItems.map((row) => row.id));
  const merged = serverItems.flatMap((row) => {
    const conf = studyItems.get(CONFIDENCE_PREFIX + row.id);
    if (!conf) return [row];
    const nextUnsure = !conf.deleted && conf.confidence === 1;
    const isDue = row.dueAt !== undefined && row.dueAt <= reviewClock;
    if (!row.missed && !row.flagged && !nextUnsure && !isDue) return [];
    if (nextUnsure === Boolean(row.unsure)) return [row];
    return [
      {
        ...row,
        unsure: nextUnsure,
        ...(nextUnsure ? { unsurePendingSync: true } : { unsurePendingSync: undefined }),
      },
    ];
  });
  if (!submittedAttemptIds?.size) return merged;
  const local: ReviewItem[] = [];
  for (const item of studyItems.values()) {
    if (
      item.deleted ||
      !item.id.startsWith(CONFIDENCE_PREFIX) ||
      item.confidence !== 1
    ) {
      continue;
    }
    const qid = item.id.slice(CONFIDENCE_PREFIX.length);
    if (!qid || existing.has(qid)) continue;
    const attemptId = confidenceAttemptId(item.href);
    const stem = item.title.trim();
    if (!attemptId || !stem || !submittedAttemptIds.has(attemptId)) continue;
    const source = item.sources?.[0];
    local.push({
      id: qid,
      stem,
      missed: false,
      flagged: false,
      unsure: true,
      unsurePendingSync: true,
      objectiveIds: item.objectiveIds ?? [],
      attemptId,
      ...(source?.label ? { sourceLabel: source.label } : {}),
      ...(source?.href ? { sourceHref: source.href } : {}),
    });
  }
  return [...merged, ...local];
}

/**
 * Returns true when a review queue item is already launchable on the server
 * for the given filter without needing a pending local confidence sync first.
 */
export function isReviewItemLaunchableForFilter(
  item: Pick<ReviewItem, "missed" | "flagged" | "unsure" | "unsurePendingSync" | "dueAt">,
  filter: ReviewQueueFilter,
  reviewClock: number,
): boolean {
  if (filter === "missed") return item.missed;
  if (filter === "flagged") return item.flagged;
  if (filter === "due") return item.dueAt !== undefined && item.dueAt <= reviewClock;
  if (filter === "unsure") return Boolean(item.unsure) && !item.unsurePendingSync;
  return (
    item.missed ||
    item.flagged ||
    (item.dueAt !== undefined && item.dueAt <= reviewClock) ||
    (Boolean(item.unsure) && !item.unsurePendingSync)
  );
}

/**
 * Returns true when locally saved confidence edits differ from server review
 * state in a way that affects launching a review drill for the active filter.
 */
export function hasPendingLocalConfidenceForFilter(
  serverItems: readonly ReviewItem[],
  studyItems: ReadonlyMap<string, StudyItem>,
  studyReady: boolean,
  reviewClock: number,
  filter: ReviewQueueFilter,
  submittedAttemptIds?: ReadonlySet<string>,
): boolean {
  if (!studyReady || (filter !== "all" && filter !== "unsure")) return false;
  const existing = new Set<string>();
  for (const row of serverItems) {
    existing.add(row.id);
    const conf = studyItems.get(CONFIDENCE_PREFIX + row.id);
    if (!conf) continue;
    const nextUnsure = !conf.deleted && conf.confidence === 1;
    if (nextUnsure === Boolean(row.unsure)) continue;
    if (filter === "unsure") return true;
    const isDue = row.dueAt !== undefined && row.dueAt <= reviewClock;
    if (!row.missed && !row.flagged && !isDue && !nextUnsure) return true;
  }
  if (!submittedAttemptIds?.size) return false;
  for (const item of studyItems.values()) {
    if (
      item.deleted ||
      !item.id.startsWith(CONFIDENCE_PREFIX) ||
      item.confidence !== 1
    ) {
      continue;
    }
    const qid = item.id.slice(CONFIDENCE_PREFIX.length);
    if (!qid || existing.has(qid)) continue;
    const attemptId = confidenceAttemptId(item.href);
    const stem = item.title.trim();
    if (!attemptId || !stem || !submittedAttemptIds.has(attemptId)) continue;
    return true;
  }
  return false;
}
