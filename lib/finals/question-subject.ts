import type { Question } from "./types";

export function isSharedQuestion(
  drills: Question[],
  exams: Question[],
  questionId: string,
) {
  return (
    drills.some(({ id }) => id === questionId) ||
    exams.some(({ id }) => id === questionId)
  );
}
