export const REVIEW_BATCH_SIZES = [5, 10, 15, 25] as const;
export type ReviewBatchSize = (typeof REVIEW_BATCH_SIZES)[number];
export const DEFAULT_REVIEW_BATCH_SIZE: ReviewBatchSize = 5;

const STORAGE_KEY = "oucop-finals-review-batch-size";
const BATCH_SIZE_CHANGE_EVENT = "oucop:review-batch-size-change";

export function isReviewBatchSize(value: unknown): value is ReviewBatchSize {
  return (
    typeof value === "number" &&
    (REVIEW_BATCH_SIZES as readonly number[]).includes(value)
  );
}

export function clampReviewBatchSize(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return DEFAULT_REVIEW_BATCH_SIZE;
  }
  return Math.min(25, Math.max(1, value));
}

export function loadReviewBatchSize(): ReviewBatchSize {
  if (typeof window === "undefined") return DEFAULT_REVIEW_BATCH_SIZE;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_REVIEW_BATCH_SIZE;
    const parsed = Number.parseInt(raw, 10);
    return isReviewBatchSize(parsed) ? parsed : DEFAULT_REVIEW_BATCH_SIZE;
  } catch {
    return DEFAULT_REVIEW_BATCH_SIZE;
  }
}

export function saveReviewBatchSize(size: ReviewBatchSize): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, String(size));
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
  window.dispatchEvent(new Event(BATCH_SIZE_CHANGE_EVENT));
}

export function subscribeReviewBatchSize(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY || event.key === null) onStoreChange();
  };
  window.addEventListener(BATCH_SIZE_CHANGE_EVENT, onStoreChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(BATCH_SIZE_CHANGE_EVENT, onStoreChange);
    window.removeEventListener("storage", onStorage);
  };
}
