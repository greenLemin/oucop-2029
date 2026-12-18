import { gradeAnswer } from "./answers";
import { db } from "./db";
import { DAY_MINUTES, DEFAULT_DAILY_REVIEW_CAP, MINUTE_MS, normalizeDailyReviewCap } from "./study-plan";
import type { AttemptState, Question } from "./types";

type Scope = { user: string; course: string };
type Submission = {
  id: string;
  submittedAt: number;
  isDueDrill: boolean;
  state: AttemptState;
  questions: Question[];
  examCutoffAt?: number | null;
};

export type ReviewStateRow = {
  question_id: string;
  attempt_id: string;
  missed: 0 | 1;
  flagged: 0 | 1;
  due_at: number | null;
  streak: number;
  ease_x100?: number;
  interval_minutes?: number;
  lapses?: number;
};

export type ReviewFilter = "all" | "missed" | "flagged";

export type PendingAttempt = {
  id: string;
  title: string;
  version: string | null;
  custom_exam_id: string | null;
  state: string;
  submitted_at: number;
};

const historyPageSize = 16;
const historyBatchSize = 4;
const UNCLAMPED_CUTOFF = Number.MAX_SAFE_INTEGER;
export const dueDrillTitle = "Due review drill";

export function reviewSubmissionStatements(scope: Scope, submission: Submission) {
  const database = db();
  const { id, submittedAt, isDueDrill, questions, state, examCutoffAt } = submission;
  const flagged = new Set(state.flags);
  const statements: import("@/db").Statement[] = [];
  const examCutoff =
    typeof examCutoffAt === "number" && Number.isFinite(examCutoffAt) && examCutoffAt > submittedAt
      ? Math.floor(examCutoffAt)
      : UNCLAMPED_CUTOFF;

  // Keep each statement well below the 100 bound-parameter limit (20*3 + 8 = 68 params max).
  const questionsPerStatement = 20;
  for (let offset = 0; offset < questions.length; offset += questionsPerStatement) {
    const group = questions.slice(offset, offset + questionsPerStatement);
    const legacyFlags = group.filter((question) => flagged.has(question.id)).map(({ id }) => id);
    const values = group.flatMap((question) => [
      question.id,
      Number(flagged.has(question.id)),
      Number(!gradeAnswer(question, state.answers[question.id])),
    ]);
    const prevIntervalSql = `CASE
      WHEN finals_review_state.interval_minutes > 0 THEN finals_review_state.interval_minutes
      WHEN finals_review_state.streak >= 2 THEN ${7 * DAY_MINUTES}
      WHEN finals_review_state.streak = 1 THEN ${3 * DAY_MINUTES}
      ELSE 0
    END`;
    const prevEaseSql = `COALESCE(NULLIF(finals_review_state.ease_x100, 0), 250)`;
    const nextIntervalSql = `CASE
      WHEN finals_review_state.streak = 0 THEN ${DAY_MINUTES}
      WHEN finals_review_state.streak = 1 THEN GREATEST(${2 * DAY_MINUTES}, ((CASE WHEN finals_review_state.interval_minutes > 0 THEN finals_review_state.interval_minutes ELSE ${DAY_MINUTES} END) * ${prevEaseSql} + 50) / 100)
      ELSE GREATEST((${prevIntervalSql}) + ${DAY_MINUTES}, ((${prevIntervalSql}) * ${prevEaseSql} + 50) / 100)
    END`;
    statements.push(database.prepare(`
      WITH incoming(question_id, flagged, missed) AS (VALUES ${group.map(() => "(?, ?, ?)").join(",")}),
      params(is_due, exam_cutoff) AS (VALUES (?, ?)),
      source AS (
        SELECT id, user_id, course, submitted_at FROM finals_attempts
        WHERE id=? AND user_id=? AND course=? AND submitted_at=? AND review_synced<>1
      )
      INSERT INTO finals_review_state (
        user_id, course, question_id, attempt_id, flagged, missed, due_at, due_from_flag, streak, ease_x100, interval_minutes, lapses, last_submission_at, last_submission_id
      )
      SELECT user_id, course, question_id, id, flagged, missed,
        CASE
          WHEN missed=1 THEN CASE WHEN params.is_due=1 THEN LEAST(submitted_at + ${DAY_MINUTES * MINUTE_MS}, params.exam_cutoff) ELSE submitted_at END
          WHEN params.is_due=1 THEN LEAST(submitted_at + ${DAY_MINUTES * MINUTE_MS}, params.exam_cutoff)
          WHEN flagged=1 THEN submitted_at
        END,
        CASE WHEN missed=0 AND params.is_due=0 THEN flagged ELSE 0 END,
        CASE WHEN missed=0 AND params.is_due=1 THEN 1 ELSE 0 END,
        CASE WHEN missed=1 AND params.is_due=1 THEN 230 ELSE 250 END,
        CASE WHEN missed=1 THEN CASE WHEN params.is_due=1 THEN ${DAY_MINUTES} ELSE 0 END WHEN params.is_due=1 THEN ${DAY_MINUTES} ELSE 0 END,
        CASE WHEN missed=1 THEN 1 ELSE 0 END,
        submitted_at, id
      FROM incoming CROSS JOIN params CROSS JOIN source WHERE true
      ON CONFLICT(user_id, course, question_id) DO UPDATE SET
        attempt_id=excluded.attempt_id,
        flagged=CASE
          WHEN finals_review_state.explicit_flag=1 THEN finals_review_state.flagged
          ELSE GREATEST(finals_review_state.flagged, excluded.flagged)
        END,
        missed=excluded.missed,
        due_at=CASE
          WHEN excluded.missed=1 THEN excluded.due_at
          WHEN excluded.streak=1 THEN LEAST(excluded.last_submission_at + (${nextIntervalSql}) * ${MINUTE_MS}, ?)
          WHEN finals_review_state.flagged=0 AND finals_review_state.explicit_flag=1 THEN finals_review_state.due_at
          ELSE COALESCE(finals_review_state.due_at, excluded.due_at)
        END,
        due_from_flag=CASE
          WHEN excluded.missed=1 OR excluded.streak=1 THEN 0
          WHEN finals_review_state.due_at IS NOT NULL OR finals_review_state.explicit_flag=1 THEN finals_review_state.due_from_flag
          ELSE excluded.due_from_flag
        END,
        streak=CASE
          WHEN excluded.missed=1 THEN 0
          WHEN excluded.streak=1 THEN finals_review_state.streak + 1
          ELSE finals_review_state.streak
        END,
        ease_x100=CASE
          WHEN excluded.missed=1 THEN GREATEST(130, ${prevEaseSql} - 20)
          WHEN excluded.streak=1 THEN LEAST(350, GREATEST(130, ${prevEaseSql}))
          ELSE ${prevEaseSql}
        END,
        interval_minutes=CASE
          WHEN excluded.missed=1 THEN excluded.interval_minutes
          WHEN excluded.streak=1 THEN GREATEST(10, (LEAST(excluded.last_submission_at + (${nextIntervalSql}) * ${MINUTE_MS}, ?) - excluded.last_submission_at) / ${MINUTE_MS})
          ELSE finals_review_state.interval_minutes
        END,
        lapses=CASE
          WHEN excluded.missed=1 THEN COALESCE(finals_review_state.lapses, 0) + 1
          ELSE COALESCE(finals_review_state.lapses, 0)
        END,
        last_submission_at=excluded.last_submission_at,
        last_submission_id=excluded.last_submission_id
      WHERE (finals_review_state.last_submission_at, finals_review_state.last_submission_id)
        < (excluded.last_submission_at, excluded.last_submission_id)
    `).bind(...values, Number(isDueDrill), examCutoff, id, scope.user, scope.course, submittedAt, examCutoff, examCutoff));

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

export async function syncReviewHistory(
  scope: Scope,
  loadQuestions: (attempts: PendingAttempt[]) => Promise<Map<string, Question[]>>,
) {
  const database = db();
  const [pending, legacy] = await database.batch<PendingAttempt>([
    database.prepare(`
      SELECT id, title, version, custom_exam_id, state, submitted_at FROM finals_attempts
      WHERE user_id=? AND course=? AND review_synced=2 AND submitted_at IS NOT NULL
      ORDER BY submitted_at, id LIMIT ?
    `).bind(scope.user, scope.course, historyPageSize + 1),
    database.prepare(`
      SELECT id, title, version, custom_exam_id, state, submitted_at FROM finals_attempts
      WHERE user_id=? AND course=? AND review_synced=0 AND submitted_at IS NOT NULL
      ORDER BY submitted_at DESC, id DESC LIMIT ?
    `).bind(scope.user, scope.course, historyPageSize + 1),
  ]);
  const remaining = Math.max(0, historyPageSize + 1 - pending.results.length);
  const rows = [...pending.results, ...legacy.results.slice(0, remaining)];
  const page = rows.slice(0, historyPageSize);
  if (!page.length) return false;
  const questionsByAttempt = await loadQuestions(page);

  for (let offset = 0; offset < page.length; offset += historyBatchSize) {
    const group = page.slice(offset, offset + historyBatchSize);
    const submissions = group.map((row): Submission => {
      const state = JSON.parse(row.state) as AttemptState;
      return {
        id: row.id,
        submittedAt: row.submitted_at,
        isDueDrill: row.title === dueDrillTitle && !row.version && !row.custom_exam_id,
        state,
        questions: questionsByAttempt.get(row.id) ?? [],
      };
    });
    await database.batch(submissions.flatMap((submission) => reviewSubmissionStatements(scope, submission)));
  }
  return rows.length > historyPageSize;
}

const reviewStateColumns = "question_id, attempt_id, missed, flagged, due_at, streak, ease_x100, interval_minutes, lapses";

export function listReviewStateStatement(scope: Scope, options?: { filter?: ReviewFilter; limit?: number }) {
  const filter = options?.filter ?? "all";
  const predicate = filter === "missed" ? "missed=1" : filter === "flagged" ? "flagged=1" : "(missed=1 OR flagged=1)";
  const limit = options?.limit;
  const sql = `
    SELECT ${reviewStateColumns} FROM finals_review_state
    WHERE user_id=? AND course=? AND ${predicate}
    ORDER BY last_submission_at DESC, last_submission_id DESC, question_id${limit !== undefined ? " LIMIT ?" : ""}
  `;
  const params: unknown[] = limit !== undefined ? [scope.user, scope.course, limit] : [scope.user, scope.course];
  return db().prepare(sql).bind(...params);
}

export async function listReviewState(scope: Scope, options?: { filter?: ReviewFilter; limit?: number }) {
  const { results } = await listReviewStateStatement(scope, options).all<ReviewStateRow>();
  return results;
}

export function listDueReviewStatement(scope: Scope, now = Date.now(), limit = DEFAULT_DAILY_REVIEW_CAP) {
  const safeLimit = normalizeDailyReviewCap(limit);
  return db().prepare(`
    SELECT ${reviewStateColumns} FROM finals_review_state
    WHERE user_id=? AND course=? AND due_at<=?
    ORDER BY due_at, question_id LIMIT ?
  `).bind(scope.user, scope.course, now, safeLimit);
}

export async function listDueReview(scope: Scope, now = Date.now(), limit = DEFAULT_DAILY_REVIEW_CAP) {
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
