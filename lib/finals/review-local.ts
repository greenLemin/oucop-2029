import type { StudyItem } from "./study-items";
import type { ReviewItem } from "./types";

const CONFIDENCE_PREFIX = "confidence:";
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

/**
 * Overlay locally saved confidence ratings onto the server review queue.
 * Unsure ratings that are still pending study sync can also materialize a
 * local row when the confidence item carries its question/attempt metadata.
 */
export function mergeReviewItemsWithLocalConfidence(
  serverItems: readonly ReviewItem[],
  studyItems: ReadonlyMap<string, StudyItem>,
  studyReady: boolean,
  reviewClock: number,
): ReviewItem[] {
  if (!studyReady) return [...serverItems];
  const existing = new Set(serverItems.map((row) => row.id));
  const merged = serverItems.flatMap((row) => {
    const conf = studyItems.get(CONFIDENCE_PREFIX + row.id);
    if (!conf) return [row];
    const nextUnsure = !conf.deleted && conf.confidence === 1;
    const isDue = row.dueAt !== undefined && row.dueAt <= reviewClock;
    if (!row.missed && !row.flagged && !nextUnsure && !isDue) return [];
    return nextUnsure === Boolean(row.unsure)
      ? [row]
      : [{ ...row, unsure: nextUnsure }];
  });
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
    if (!attemptId || !stem) continue;
    const source = item.sources?.[0];
    local.push({
      id: qid,
      stem,
      missed: false,
      flagged: false,
      unsure: true,
      objectiveIds: item.objectiveIds ?? [],
      attemptId,
      ...(source?.label ? { sourceLabel: source.label } : {}),
      ...(source?.href ? { sourceHref: source.href } : {}),
    });
  }
  return [...merged, ...local];
}
