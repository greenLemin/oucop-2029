import { sameAnswer, writtenValues } from "./answers";
import type { Answer, Attempt, Choice } from "./types";

export type WrittenDraft = { qid: string; values: Record<string, string> };
export type PendingChoice = { qid: string; answer: Choice };
export type PendingAnswer = { qid: string; answer: Answer };

export function resolvePendingAnswer(
  attempt: Pick<Attempt, "answers" | "submittedAt"> | undefined,
  draft?: WrittenDraft,
  pendingChoice?: PendingChoice,
): PendingAnswer | undefined {
  if (!attempt || attempt.submittedAt) return undefined;
  if (draft) {
    const answer = writtenValues(draft.values);
    if (!sameAnswer(attempt.answers[draft.qid], answer)) {
      return { qid: draft.qid, answer };
    }
  }
  if (pendingChoice && !sameAnswer(attempt.answers[pendingChoice.qid], pendingChoice.answer)) {
    return { qid: pendingChoice.qid, answer: pendingChoice.answer };
  }
  return undefined;
}

export function reconcilePendingChoice(
  current: PendingChoice | undefined,
  next: Pick<Attempt, "answers" | "submittedAt">,
  qid: string,
  mismatch: boolean,
): PendingChoice | undefined {
  if (!current) return undefined;
  if (next.submittedAt || mismatch) return undefined;
  if (current.qid === qid && sameAnswer(next.answers[qid], current.answer)) {
    return undefined;
  }
  return current;
}

export function effectiveQuestionAnswer(
  answers: Record<string, Answer>,
  qid: string,
  draft?: WrittenDraft,
  pendingChoice?: PendingChoice,
): Answer | undefined {
  if (draft?.qid === qid) return writtenValues(draft.values);
  if (pendingChoice?.qid === qid) return pendingChoice.answer;
  return answers[qid];
}
