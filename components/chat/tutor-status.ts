export type StudySyncStatusState = {
  visible: boolean;
  retryable: boolean;
  tone: "idle" | "active" | "caution" | "error";
};

const IDLE_STATUSES = new Set([
  "",
  "Loading…",
  "Synced",
  "Saved on this device",
]);

const ACTIVE_STATUSES = new Set([
  "Saving…",
  "Still loading. Your changes will save when ready.",
]);

const CAUTION_STATUSES = new Set([
  "Saved locally · retry when online",
  "Sync delayed",
]);

// desk.retry() refreshes study sync; it cannot re-run a failed local IndexedDB
// write or reopen unavailable device storage, so these errors must not offer it.
const LOCAL_DEVICE_STORAGE_STATUSES = new Set([
  "Could not save. Check device storage.",
  "Study storage unavailable. Reload to retry.",
]);

export function classifyStudySyncStatus(status: string): StudySyncStatusState {
  const normalized = status.trim();
  if (IDLE_STATUSES.has(normalized)) {
    return { visible: false, retryable: false, tone: "idle" };
  }
  if (ACTIVE_STATUSES.has(normalized)) {
    return { visible: true, retryable: false, tone: "active" };
  }
  if (CAUTION_STATUSES.has(normalized)) {
    return { visible: true, retryable: true, tone: "caution" };
  }
  if (LOCAL_DEVICE_STORAGE_STATUSES.has(normalized)) {
    return { visible: true, retryable: false, tone: "error" };
  }
  return { visible: true, retryable: true, tone: "error" };
}

export type FollowUpAction = "insert" | "confirm";

export function resolveFollowUpAction(
  currentText: string,
  prompt: string,
): FollowUpAction {
  const trimmedCurrent = currentText.trim();
  const trimmedPrompt = prompt.trim();
  if (!trimmedCurrent || trimmedCurrent === trimmedPrompt) {
    return "insert";
  }
  return "confirm";
}
