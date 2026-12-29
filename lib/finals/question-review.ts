import { fieldCorrect, gradeAnswer } from "./answers";
import type { Answer, AttemptState, Objective, Question, QuestionReview, QuestionView } from "./types";

export function publicQuestion({ id, number, stem, options, fields, figures, provenance, sourceCourse }: Question): QuestionView {
  return {
    id, number, stem, options,
    ...(provenance ? { provenance } : {}),
    ...(sourceCourse ? { sourceCourse } : {}),
    ...(figures?.length ? { figures: figures.map(({ id, alt, documentId, page }) => ({ id, alt, documentId, page })) } : {}),
    ...(fields?.length ? { fields: fields.map(({ id: field, label, unit, decimals }) => ({ id: field, label, unit, decimals })) } : {}),
  };
}

export function reviewAnswer(
  question: Question,
  answer: Answer | undefined,
  precomputedCorrect?: boolean,
): QuestionReview {
  const response = answer ?? null;
  const fieldResults = question.fields?.map(({ id, label, unit, decimals, expected, ...rest }) => {
    const value = response && typeof response === "object" ? response[id] ?? "" : "";
    return {
      id,
      label,
      unit,
      decimals,
      expected,
      response: value,
      correct: fieldCorrect({ id, label, unit, decimals, expected, ...rest }, value),
    };
  });
  return {
    id: question.id,
    ...(question.answer ? { answer: question.answer } : {}),
    ...(question.answerText ? { answerText: question.answerText } : {}),
    ...(fieldResults ? { fieldResults } : {}),
    response,
    correct: fieldResults ? fieldResults.every(({ correct }) => correct) : (precomputedCorrect ?? gradeAnswer(question, answer)),
    rationale: question.rationale,
    objectiveIds: question.objectiveIds,
    sources: question.sources,
    ...(question.provenance ? { provenance: question.provenance } : {}),
    ...(question.sourceCourse ? { sourceCourse: question.sourceCourse } : {}),
  };
}

export function reviewQuestion(question: Question, state: AttemptState): QuestionReview {
  return reviewAnswer(question, state.answers[question.id]);
}

export function objectiveScores(objectives: Objective[], reviews: QuestionReview[]) {
  const counts = new Map<string, { total: number; correct: number }>();
  for (const item of reviews) {
    const objectiveIds = item.objectiveIds.length > 1 ? new Set(item.objectiveIds) : item.objectiveIds;
    const isCorrect = item.correct ? 1 : 0;
    for (const objectiveId of objectiveIds) {
      const entry = counts.get(objectiveId);
      if (entry) {
        entry.total += 1;
        entry.correct += isCorrect;
      } else {
        counts.set(objectiveId, { total: 1, correct: isCorrect });
      }
    }
  }
  return objectives.flatMap((objective) => {
    const entry = counts.get(objective.id);
    return entry ? [{
      ...objective,
      total: entry.total,
      correct: entry.correct,
    }] : [];
  });
}
