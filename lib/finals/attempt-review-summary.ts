import { answerComplete, gradeAnswer } from "./answers";
import type { Corrections } from "./question-grading";
import type { Answer, AttemptState, Question } from "./types";

export type AttemptReviewSummaryQuestion = {
  id: string;
  objectiveIds: string[];
  answered: boolean;
  complete: boolean;
  correct: boolean;
  flagged: boolean;
};

export type AttemptReviewSummary = {
  v: 1;
  questions: AttemptReviewSummaryQuestion[];
};

export function buildAttemptReviewSummary(
  questions: readonly Question[],
  state: Pick<AttemptState, "answers" | "flags">,
  options?: {
    gradeFor?: (question: Question, answer: Answer | undefined) => boolean;
  },
): AttemptReviewSummary {
  const flaggedSet = new Set(state.flags);
  const grade = options?.gradeFor ?? gradeAnswer;
  return {
    v: 1,
    questions: questions.map((question) => {
      const answer = state.answers[question.id];
      return {
        id: question.id,
        objectiveIds: [...question.objectiveIds],
        answered: answer !== undefined,
        complete: answerComplete(question, answer),
        correct: grade(question, answer),
        flagged: flaggedSet.has(question.id),
      };
    }),
  };
}

export function serializeAttemptReviewSummary(summary: AttemptReviewSummary): string {
  return JSON.stringify(summary);
}

export function parseAttemptReviewSummary(raw: string | null | undefined): AttemptReviewSummary | null {
  if (typeof raw !== "string" || !raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const candidate = parsed as Partial<AttemptReviewSummary>;
  if (candidate.v !== 1 || !Array.isArray(candidate.questions)) return null;
  for (const item of candidate.questions) {
    if (
      !item ||
      typeof item !== "object" ||
      typeof item.id !== "string" ||
      !Array.isArray(item.objectiveIds) ||
      typeof item.answered !== "boolean" ||
      typeof item.complete !== "boolean" ||
      typeof item.correct !== "boolean" ||
      typeof item.flagged !== "boolean"
    ) {
      return null;
    }
  }
  return candidate as AttemptReviewSummary;
}

export function isAttemptReviewSummaryStale(
  summary: AttemptReviewSummary | null,
  correctionSeq: number | string | null | undefined,
  corrections: Corrections,
): boolean {
  if (!summary) return true;
  if (corrections.size === 0) return false;
  const attemptSeq =
    correctionSeq === null || correctionSeq === undefined ? 0 : Number(correctionSeq);
  if (!Number.isFinite(attemptSeq)) return true;
  for (const question of summary.questions) {
    const correction = corrections.get(question.id);
    if (correction && correction.seq > attemptSeq) {
      return true;
    }
  }
  return false;
}
