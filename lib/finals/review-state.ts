import { gradeAnswer } from "./answers";
import { db } from "./db";
import { dueDrillTitle } from "./review-constants";
import type { AttemptState, Question } from "./types";

export { dueDrillTitle } from "./review-constants";

type Scope = { user: string; course: string };
type Submission = {
  id: string;
  submittedAt: number;
  isDueDrill: boolean;
  state: AttemptState;
  questions: Question[];
  allowReflag?: boolean;
};

export type ReviewStateRow = {
  question_id: string;
  attempt_id: string;
  missed: 0 | 1;
  flagged: 0 | 1;
  due_at: number | null;
  streak: number;
};

export type PendingAttempt = {
  id: string;
  title: string;
  version: string | null;
  custom_exam_id: string | null;
  state: string;
  submitted_at: number;
};

const day = 86_400_000;
const historyPageSize = 16;
const historyBatchSize = 4;
const advanceCondition = `(
          finals_review_state.missed=1
          OR (finals_review_state.due_from_flag=0 AND finals_review_state.due_at IS NOT NULL AND finals_review_state.due_at<=excluded.last_submission_at)
          OR (excluded.streak=1 AND (finals_review_state.due_at IS NULL OR finals_review_state.due_at<=excluded.last_submission_at))
        )`;

export function reviewSubmissionStatements(scope: Scope, submission: Submission) {
  const database = db();
  const { id, submittedAt, isDueDrill, questions, state, allowReflag = false } = submission;
  const allowReflagFlag = Number(allowReflag);
  const flagged = new Set(state.flags);
  const statements: import("@/db").Statement[] = [];

  // Keep each statement below D1's limit of 100 bound parameters.
  const questionsPerStatement = 24;
  for (let offset = 0; offset < questions.length; offset += questionsPerStatement) {
    const group = questions.slice(offset, offset + questionsPerStatement);
    const legacyFlags = group.filter((question) => flagged.has(question.id)).map(({ id }) => id);
    const values = group.flatMap((question) => [
      question.id,
      Number(flagged.has(question.id)),
      Number(!gradeAnswer(question, state.answers[question.id])),
    ]);
    statements.push(database.prepare(`
      WITH incoming(question_id, flagged, missed) AS (VALUES ${group.map(() => "(?, ?, ?)").join(",")}),
      source AS (
        SELECT id, user_id, course, submitted_at FROM finals_attempts
        WHERE id=? AND user_id=? AND course=? AND submitted_at=? AND review_synced<>1
      )
      INSERT INTO finals_review_state (
        user_id, course, question_id, attempt_id, flagged, missed, due_at, due_from_flag, streak, last_submission_at, last_submission_id
      )
      SELECT user_id, course, question_id, id, flagged, missed,
        CASE WHEN missed=1 THEN submitted_at+? WHEN ?=1 THEN submitted_at+? WHEN flagged=1 THEN submitted_at END,
        CASE WHEN missed=0 AND ?=0 THEN flagged ELSE 0 END,
        CASE WHEN missed=0 AND ?=1 THEN 1 ELSE 0 END,
        submitted_at, id
      FROM incoming CROSS JOIN source WHERE true
      ON CONFLICT(user_id, course, question_id) DO UPDATE SET
        attempt_id=excluded.attempt_id,
        flagged=CASE
          WHEN ?=1 AND excluded.flagged=1 THEN 1
          WHEN finals_review_state.explicit_flag=1 THEN finals_review_state.flagged
          ELSE GREATEST(finals_review_state.flagged, excluded.flagged)
        END,
        explicit_flag=CASE
          WHEN ?=1 AND excluded.flagged=1 THEN 0
          ELSE finals_review_state.explicit_flag
        END,
        missed=excluded.missed,
        due_at=CASE
          WHEN excluded.missed=1 THEN excluded.due_at
          WHEN ${advanceCondition} THEN excluded.last_submission_at + CASE WHEN finals_review_state.streak=0 THEN ? ELSE ? END
          WHEN finals_review_state.flagged=0 AND finals_review_state.explicit_flag=1 AND (?=0 OR excluded.flagged=0) THEN finals_review_state.due_at
          ELSE COALESCE(finals_review_state.due_at, excluded.due_at)
        END,
        due_from_flag=CASE
          WHEN excluded.missed=1 OR ${advanceCondition} THEN 0
          WHEN finals_review_state.due_at IS NOT NULL
            OR (finals_review_state.explicit_flag=1 AND (?=0 OR excluded.flagged=0)) THEN finals_review_state.due_from_flag
          ELSE excluded.due_from_flag
        END,
        streak=CASE
          WHEN excluded.missed=1 THEN 0
          WHEN ${advanceCondition} THEN LEAST(finals_review_state.streak+1, 2)
          ELSE finals_review_state.streak
        END,
        last_submission_at=excluded.last_submission_at,
        last_submission_id=excluded.last_submission_id
      WHERE (finals_review_state.last_submission_at, finals_review_state.last_submission_id)
        < (excluded.last_submission_at, excluded.last_submission_id)
    `).bind(...values, id, scope.user, scope.course, submittedAt, isDueDrill ? day : 0, Number(isDueDrill), 3 * day,
      Number(isDueDrill), Number(isDueDrill), allowReflagFlag, allowReflagFlag, 3 * day, 7 * day, allowReflagFlag, allowReflagFlag));

    // A newer answer owns the grading state. Backfill flags from legacy (0) and pending (2) unsynced attempts independently.
    if (legacyFlags.length) statements.push(database.prepare(`
      UPDATE finals_review_state SET flagged=1,
        due_from_flag=CASE WHEN due_at IS NULL THEN 1 ELSE due_from_flag END,
        due_at=COALESCE(due_at, ?)
      WHERE user_id=? AND course=? AND explicit_flag=0
        AND question_id IN (${legacyFlags.map(() => "?").join(",")})
        AND EXISTS (
          SELECT 1 FROM finals_attempts
          WHERE id=? AND user_id=? AND course=? AND submitted_at=? AND review_synced IN (0, 2)
        )
    `).bind(submittedAt, scope.user, scope.course, ...legacyFlags, id, scope.user, scope.course, submittedAt));
  }

  statements.push(database.prepare(`
    UPDATE finals_attempts SET review_synced=1
    WHERE id=? AND user_id=? AND course=? AND submitted_at=? AND review_synced<>1
  `).bind(id, scope.user, scope.course, submittedAt));
  return statements;
}

export async function recordReviewSubmission(scope: Scope, submission: Submission) {
  await db().batch(reviewSubmissionStatements(scope, submission));
}

export function pendingReviewAttemptsStatement(scope: Scope) {
  return db().prepare(`
    SELECT id, title, version, custom_exam_id, state, submitted_at FROM finals_attempts
    WHERE user_id=? AND course=? AND review_synced=2 AND submitted_at IS NOT NULL
    ORDER BY submitted_at, id LIMIT ?
  `).bind(scope.user, scope.course, historyPageSize + 1);
}

export function legacyReviewAttemptsStatement(scope: Scope, limit = historyPageSize + 1) {
  return db().prepare(`
    SELECT id, title, version, custom_exam_id, state, submitted_at FROM finals_attempts
    WHERE user_id=? AND course=? AND review_synced=0 AND submitted_at IS NOT NULL
    ORDER BY submitted_at DESC, id DESC LIMIT ?
  `).bind(scope.user, scope.course, limit);
}

export async function syncReviewHistory(
  scope: Scope,
  loadQuestions: (attempt: PendingAttempt) => Promise<Question[]>,
  preloaded?: { pending: PendingAttempt[]; legacy: PendingAttempt[] },
) {
  const database = db();
  let rows: PendingAttempt[];
  if (preloaded) {
    const remaining = Math.max(0, historyPageSize + 1 - preloaded.pending.length);
    rows = [...preloaded.pending, ...preloaded.legacy.slice(0, remaining)];
  } else {
    const [pending, legacy] = await database.batch<PendingAttempt>([
      pendingReviewAttemptsStatement(scope),
      legacyReviewAttemptsStatement(scope),
    ]);
    const remaining = Math.max(0, historyPageSize + 1 - pending.results.length);
    rows = [...pending.results, ...legacy.results.slice(0, remaining)];
  }

  for (let offset = 0; offset < Math.min(historyPageSize, rows.length); offset += historyBatchSize) {
    const group = rows.slice(offset, Math.min(offset + historyBatchSize, historyPageSize));
    const submissions = await Promise.all(group.map(async (row): Promise<Submission> => {
      const state = JSON.parse(row.state) as AttemptState;
      return {
        id: row.id,
        submittedAt: row.submitted_at,
        isDueDrill: row.title === dueDrillTitle && !row.version && !row.custom_exam_id,
        state,
        questions: await loadQuestions(row),
      };
    }));
    await database.batch(submissions.flatMap((submission) => reviewSubmissionStatements(scope, submission)));
  }
  return rows.length > historyPageSize;
}

export function reconcileStaleReviewStateStatement(scope: Scope) {
  return db().prepare(`
    UPDATE finals_review_state SET
      due_at=CASE
        WHEN due_from_flag=1 THEN NULL
        ELSE last_submission_at + CASE WHEN streak=0 THEN ? ELSE ? END
      END,
      due_from_flag=0,
      streak=CASE
        WHEN due_from_flag=1 THEN streak
        ELSE LEAST(streak+1, 2)
      END
    WHERE user_id=? AND course=? AND missed=0 AND flagged=0
      AND due_at IS NOT NULL AND due_at<=last_submission_at
  `).bind(3 * day, 7 * day, scope.user, scope.course);
}

export async function reconcileStaleReviewState(scope: Scope) {
  await reconcileStaleReviewStateStatement(scope).run();
}

export function listReviewStateStatement(scope: Scope, now = Date.now()) {
  return db().prepare(`
    SELECT question_id, attempt_id, missed, flagged, due_at, streak FROM finals_review_state
    WHERE user_id=? AND course=? AND (missed=1 OR flagged=1 OR (due_at IS NOT NULL AND due_at<=?))
    ORDER BY last_submission_at DESC, last_submission_id DESC, question_id
  `).bind(scope.user, scope.course, now);
}

export async function listReviewState(scope: Scope, now = Date.now()) {
  const { results } = await listReviewStateStatement(scope, now).all<ReviewStateRow>();
  return results;
}

export function listDueReviewStatement(scope: Scope, now = Date.now(), limit?: number) {
  const statement = db().prepare(`
    SELECT question_id, attempt_id, missed, flagged, due_at, streak FROM finals_review_state
    WHERE user_id=? AND course=? AND due_at IS NOT NULL AND due_at<=?
    ORDER BY due_at, question_id${limit !== undefined ? " LIMIT ?" : ""}
  `);
  return limit !== undefined
    ? statement.bind(scope.user, scope.course, now, limit)
    : statement.bind(scope.user, scope.course, now);
}

export async function listDueReview(scope: Scope, now = Date.now(), limit?: number) {
  const { results } = await listDueReviewStatement(scope, now, limit).all<ReviewStateRow>();
  return results;
}

export async function setReviewFlag(scope: Scope, { attemptId, questionId, flagged }: {
  attemptId: string;
  questionId: string;
  flagged: boolean;
}) {
  await db().prepare(`
    INSERT INTO finals_review_state (user_id, course, question_id, attempt_id, flagged, explicit_flag, due_at, due_from_flag)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?)
    ON CONFLICT(user_id, course, question_id) DO UPDATE SET
      flagged=excluded.flagged,
      explicit_flag=1,
      due_at=CASE
        WHEN excluded.flagged=1 THEN COALESCE(finals_review_state.due_at, excluded.due_at)
        WHEN finals_review_state.due_from_flag=1 THEN NULL
        ELSE finals_review_state.due_at
      END,
      due_from_flag=CASE
        WHEN excluded.flagged=0 THEN 0
        WHEN finals_review_state.due_at IS NULL THEN 1
        ELSE finals_review_state.due_from_flag
      END
  `).bind(scope.user, scope.course, questionId, attemptId, Number(flagged), flagged ? Date.now() : null, Number(flagged)).run();
}
