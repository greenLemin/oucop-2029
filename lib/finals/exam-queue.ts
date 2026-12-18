import { answerComplete, sameAnswer } from "./answers";
import type { Answer, Attempt } from "./types";

export type QueuedSave = {
  qid?: string;
  answer?: Answer;
  flagged?: boolean;
  cursor?: number;
  finalSync?: boolean;
};

/**
 * Enqueues a save operation, coalescing same-question edits and redundant
 * cursor-only moves while preserving order across distinct questions and never
 * merging `finalSync` writes with non-finalSync fields.
 */
export function enqueueSave(queue: QueuedSave[], change: QueuedSave): QueuedSave[] {
  const next = queue.map((item) => ({ ...item }));

  if (change.finalSync) {
    const last = next.at(-1);
    if (last?.finalSync && last.qid === change.qid) {
      next[next.length - 1] = { ...last, answer: change.answer };
      return next;
    }
    next.push({ ...change });
    return next;
  }

  const latestCursor = change.cursor;
  if (latestCursor !== undefined) {
    for (let i = next.length - 1; i >= 0; i--) {
      if (!next[i].finalSync && next[i].cursor !== undefined) {
        delete next[i].cursor;
        if (!next[i].qid) next.splice(i, 1);
      }
    }
  }

  if (change.qid) {
    const existing = next.find((item) => !item.finalSync && item.qid === change.qid);
    if (existing) {
      if (change.answer !== undefined) existing.answer = change.answer;
      if (change.flagged !== undefined) existing.flagged = change.flagged;
    } else {
      const entry: QueuedSave = { qid: change.qid };
      if (change.answer !== undefined) entry.answer = change.answer;
      if (change.flagged !== undefined) entry.flagged = change.flagged;
      next.push(entry);
    }
  }

  if (latestCursor !== undefined) {
    for (let i = next.length - 1; i >= 0; i--) {
      if (!next[i].finalSync) {
        next[i].cursor = latestCursor;
        return next;
      }
    }
    next.push({ cursor: latestCursor });
  }

  return next;
}

/**
 * Applies in-flight and queued optimistic changes on top of the latest
 * server-confirmed attempt so the UI reflects user actions immediately
 * without flickering when earlier responses resolve.
 */
export function applyOptimisticAttempt(attempt: Attempt, pendingSaves: QueuedSave[]): Attempt {
  if (!pendingSaves.length) return attempt;

  const answers: Attempt["answers"] = { ...attempt.answers };
  const flagSet = new Set(attempt.flags);
  let cursor = attempt.cursor;

  for (const change of pendingSaves) {
    if (change.qid) {
      if (change.answer !== undefined) {
        if (typeof change.answer === "object" && !Object.keys(change.answer).length) {
          delete answers[change.qid];
        } else {
          answers[change.qid] = change.answer;
        }
      }
      if (change.flagged === true) flagSet.add(change.qid);
      if (change.flagged === false) flagSet.delete(change.qid);
    }
    if (typeof change.cursor === "number") {
      cursor = change.cursor;
    }
  }

  const answered = attempt.questions.reduce(
    (count, question) => count + Number(answerComplete(question, answers[question.id])),
    0,
  );

  return {
    ...attempt,
    answers,
    flags: [...flagSet],
    cursor,
    answered,
  };
}

/**
 * Returns true if the server response failed to apply the sent change
 * (for example, due to a cross-device revision conflict or expired deadline).
 */
export function saveMismatch(next: Attempt, change: QueuedSave): boolean {
  const qid = typeof change.qid === "string" ? change.qid : "";
  return Boolean(
    (change.answer !== undefined && !sameAnswer(next.answers[qid], change.answer)) ||
    (change.flagged !== undefined && next.flags.includes(qid) !== change.flagged) ||
    (change.cursor !== undefined && next.cursor !== change.cursor),
  );
}
