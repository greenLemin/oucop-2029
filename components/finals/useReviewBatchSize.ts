"use client";

import { useCallback, useSyncExternalStore } from "react";
import {
  DEFAULT_REVIEW_BATCH_SIZE,
  loadReviewBatchSize,
  saveReviewBatchSize,
  subscribeReviewBatchSize,
  type ReviewBatchSize,
} from "@/lib/finals/review-batch";

const getServerSnapshot = (): ReviewBatchSize => DEFAULT_REVIEW_BATCH_SIZE;

export function useReviewBatchSize() {
  const batchSize = useSyncExternalStore(
    subscribeReviewBatchSize,
    loadReviewBatchSize,
    getServerSnapshot,
  );
  const setBatchSize = useCallback((size: ReviewBatchSize) => {
    saveReviewBatchSize(size);
  }, []);
  return [batchSize, setBatchSize] as const;
}
