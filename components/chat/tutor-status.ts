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
