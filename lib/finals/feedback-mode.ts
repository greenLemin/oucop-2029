export type FeedbackMode = "exam" | "study";

export const FEEDBACK_FIELD_LABEL = "Feedback";

export const FEEDBACK_MODE_LABELS: Record<FeedbackMode, string> = {
  exam: "After submission",
  study: "After each question",
};

export const FEEDBACK_MODE_OPTIONS: readonly { value: FeedbackMode; label: string }[] = [
  { value: "exam", label: FEEDBACK_MODE_LABELS.exam },
  { value: "study", label: FEEDBACK_MODE_LABELS.study },
];

export function feedbackModeLabel(mode: FeedbackMode): string {
  return FEEDBACK_MODE_LABELS[mode];
}
