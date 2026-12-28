import { answerComplete, gradeAnswer } from "./answers";
import type { Answer, Objective, Question } from "./types";

export type ObjectiveCoverageQuestion = Pick<Question, "id" | "objectiveIds">;

export type ObjectiveCoverageAttempt<
  Q extends ObjectiveCoverageQuestion = Question,
> = {
  id: string;
  submittedAt: number | null;
  questions: readonly Q[];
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
export type ObjectiveCoverageOptions<
  T extends ObjectiveCoverageAttempt<ObjectiveCoverageQuestion> = ObjectiveCoverageAttempt,
> = {
  completeFor?: (
    attempt: T,
    index: number,
    question: T["questions"][number],
    answer: Answer | undefined,
  ) => boolean;
  correctFor?: (
    attempt: T,
    index: number,
    question: T["questions"][number],
    answer: Answer | undefined,
  ) => boolean;
};

export function computeObjectiveCoverage<
  T extends ObjectiveCoverageAttempt<ObjectiveCoverageQuestion> = ObjectiveCoverageAttempt,
>(
  objectives: readonly Objective[],
  attempts: readonly T[],
  options?: ObjectiveCoverageOptions<T>,
): ObjectiveCoverageSummary[] {
  const submitted = attempts
    .filter((attempt): attempt is T & { submittedAt: number } => attempt.submittedAt !== null)
    .sort(compareNewestSubmitted);

  const seenQuestions = new Set<string>();
  const counts = new Map<string, { answered: number; correct: number }>();

  for (const attempt of submitted) {
    for (let index = 0; index < attempt.questions.length; index += 1) {
      const question = attempt.questions[index]!;
      if (seenQuestions.has(question.id)) continue;
      const answer = attempt.answers[question.id];
      const isComplete = options?.completeFor
        ? options.completeFor(attempt, index, question, answer)
        : answerComplete(question as Question, answer);
      if (!isComplete) continue;
      seenQuestions.add(question.id);
      const isCorrect = (
        options?.correctFor
          ? options.correctFor(attempt, index, question, answer)
          : gradeAnswer(question as Question, answer)
      ) ? 1 : 0;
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
