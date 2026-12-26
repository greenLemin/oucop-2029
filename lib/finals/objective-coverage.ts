import { answerComplete, gradeAnswer } from "./answers";
import type { Answer, Objective, Question } from "./types";

export type ObjectiveCoverageAttempt = {
  id: string;
  submittedAt: number | null;
  questions: readonly Question[];
  answers: Readonly<Record<string, Answer>>;
};

export type ObjectiveCoverageSummary = Objective & {
  answered: number;
  correct: number;
};

function compareNewestSubmitted(
  a: { id: string; submittedAt: number },
  b: { id: string; submittedAt: number },
) {
  return b.submittedAt - a.submittedAt || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0);
}

/**
 * Pure, browser- and server-safe objective coverage calculator.
 * Orders submitted attempts newest-first by (submittedAt DESC, id DESC),
 * keeps only the latest complete answer per unique question ID, and
 * deduplicates repeated objective IDs on a single question.
 */
export function computeObjectiveCoverage(
  objectives: readonly Objective[],
  attempts: readonly ObjectiveCoverageAttempt[],
): ObjectiveCoverageSummary[] {
  const submitted = attempts
    .filter((attempt): attempt is ObjectiveCoverageAttempt & { submittedAt: number } => attempt.submittedAt !== null)
    .sort(compareNewestSubmitted);

  const seenQuestions = new Set<string>();
  const counts = new Map<string, { answered: number; correct: number }>();

  for (const attempt of submitted) {
    for (const question of attempt.questions) {
      if (seenQuestions.has(question.id)) continue;
      const answer = attempt.answers[question.id];
      if (!answerComplete(question, answer)) continue;
      seenQuestions.add(question.id);
      const isCorrect = gradeAnswer(question, answer) ? 1 : 0;
      const objectiveIds = question.objectiveIds.length > 1 ? new Set(question.objectiveIds) : question.objectiveIds;
      for (const objectiveId of objectiveIds) {
        const entry = counts.get(objectiveId);
        if (entry) {
          entry.answered += 1;
          entry.correct += isCorrect;
        } else {
          counts.set(objectiveId, { answered: 1, correct: isCorrect });
        }
      }
    }
  }

  return objectives.map((objective) => {
    const stats = counts.get(objective.id);
    return {
      ...objective,
      answered: stats?.answered ?? 0,
      correct: stats?.correct ?? 0,
    };
  });
}
