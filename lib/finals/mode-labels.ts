export type PracticeMode = "exam" | "study";

export const FEEDBACK_TIMING_LABEL = "Feedback timing";

export const MODE_LABELS: Record<PracticeMode, string> = {
  exam: "Exam mode",
  study: "Study mode",
};

export const MODE_OPTION_LABELS: Record<PracticeMode, string> = {
  exam: "Exam mode (after submission)",
  study: "Study mode (after each question)",
};

export function modeLabel(mode: PracticeMode): string {
  return MODE_LABELS[mode];
}

export function modeOptionLabel(mode: PracticeMode): string {
  return MODE_OPTION_LABELS[mode];
}

const BASE_TIMER_OPTIONS = [45, 60, 75, 90, 120];

export function timerOptionsFor(suggestedMinutes?: number): number[] {
  if (!suggestedMinutes || BASE_TIMER_OPTIONS.includes(suggestedMinutes)) {
    return BASE_TIMER_OPTIONS;
  }
  return [...BASE_TIMER_OPTIONS, suggestedMinutes].sort((a, b) => a - b);
}
