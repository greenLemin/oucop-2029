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
};

export type ReviewStateRow = {
  question_id: string;
  attempt_id: string;
  missed: 0 | 1;
  flagged: 0 | 1;
  due_at: number | null;
  streak: number;
};

type PendingAttempt = {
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
const questionChunkSize = 50;
const rebuildScanPageSize = 50;
const atomicRebuildAttemptLimit = 8;
const advanceCondition = `(
          finals_review_state.missed=1
          OR (finals_review_state.due_from_flag=0 AND finals_review_state.due_at IS NOT NULL AND finals_review_state.due_at<=excluded.last_submission_at)
          OR (excluded.streak=1 AND (finals_review_state.due_at IS NULL OR finals_review_state.due_at<=excluded.last_submission_at))
        )`;

type ReviewSubmissionOptions = {
  includeSynced?: boolean;
  markSynced?: boolean;
};

function isDueDrillAttempt(
  row: Pick<PendingAttempt, "title" | "version" | "custom_exam_id">,
  state: AttemptState,
) {
  return (state.dueDrill === true || row.title === dueDrillTitle) && !row.version && !row.custom_exam_id;
}

function isOlderSubmission(aAt: number, aId: string, bAt: number, bId: string) {
  return aAt < bAt || (aAt === bAt && aId < bId);
}

export function reviewSubmissionStatements(
  scope: Scope,
  submission: Submission,
  options?: ReviewSubmissionOptions,
) {
  const database = db();
  const { id, submittedAt, isDueDrill, questions, state } = submission;
  const includeSynced = options?.includeSynced === true;
  const markSynced = options?.markSynced !== false;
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
        WHERE id=? AND user_id=? AND course=? AND submitted_at=?${includeSynced ? "" : " AND review_synced<>1"}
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
          WHEN finals_review_state.explicit_flag=1 THEN finals_review_state.flagged
          ELSE GREATEST(finals_review_state.flagged, excluded.flagged)
        END,
        missed=excluded.missed,
        due_at=CASE
          WHEN excluded.missed=1 THEN excluded.due_at
          WHEN ${advanceCondition} THEN excluded.last_submission_at + CASE WHEN finals_review_state.streak=0 THEN ? ELSE ? END
          WHEN finals_review_state.flagged=0 AND finals_review_state.explicit_flag=1 THEN finals_review_state.due_at
          ELSE COALESCE(finals_review_state.due_at, excluded.due_at)
        END,
        due_from_flag=CASE
          WHEN excluded.missed=1 OR ${advanceCondition} THEN 0
          WHEN finals_review_state.due_at IS NOT NULL OR (finals_review_state.flagged=0 AND finals_review_state.explicit_flag=1) THEN finals_review_state.due_from_flag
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
      Number(isDueDrill), Number(isDueDrill), 3 * day, 7 * day));

    // A newer answer owns the grading state. Backfill flags from legacy (0) and pending (2) unsynced attempts independently.
    if (!includeSynced && legacyFlags.length) statements.push(database.prepare(`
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

  if (markSynced) {
    statements.push(database.prepare(`
      UPDATE finals_attempts SET review_synced=1
      WHERE id=? AND user_id=? AND course=? AND submitted_at=? AND review_synced<>1
    `).bind(id, scope.user, scope.course, submittedAt));
  }
  return statements;
}

export async function recordReviewSubmission(scope: Scope, submission: Submission) {
  await db().batch(reviewSubmissionStatements(scope, submission));
}

async function rebuildAffectedReviewState(
  database: ReturnType<typeof db>,
  scope: Scope,
  affectedQuestionIds: Set<string>,
  loadQuestions: (attemptId: string) => Promise<Question[]>,
) {
  const matching: Array<{ row: PendingAttempt; state: AttemptState }> = [];
  let cursorAt: number | null = null;
  let cursorId = "";
  for (;;) {
    const scanned: { results: PendingAttempt[] } = cursorAt === null
      ? await database.prepare(`
          SELECT id, title, version, custom_exam_id, state, submitted_at FROM finals_attempts
          WHERE user_id=? AND course=? AND submitted_at IS NOT NULL
          ORDER BY submitted_at ASC, id ASC LIMIT ?
        `).bind(scope.user, scope.course, rebuildScanPageSize).all<PendingAttempt>()
      : await database.prepare(`
          SELECT id, title, version, custom_exam_id, state, submitted_at FROM finals_attempts
          WHERE user_id=? AND course=? AND submitted_at IS NOT NULL
            AND (submitted_at > ? OR (submitted_at = ? AND id > ?))
          ORDER BY submitted_at ASC, id ASC LIMIT ?
        `).bind(scope.user, scope.course, cursorAt, cursorAt, cursorId, rebuildScanPageSize).all<PendingAttempt>();
    if (!scanned.results.length) break;
    for (const row of scanned.results) {
      const state = JSON.parse(row.state) as AttemptState;
      if (state.questionIds.some((qid) => affectedQuestionIds.has(qid))) {
        matching.push({ row, state });
      }
    }
    if (scanned.results.length < rebuildScanPageSize) break;
    const last = scanned.results[scanned.results.length - 1];
    cursorAt = Number(last.submitted_at);
    cursorId = last.id;
  }

  const affectedList = [...affectedQuestionIds];
  const resetStatements: import("@/db").Statement[] = [];
  const restoreExplicitFlagStatements: import("@/db").Statement[] = [];
  for (let offset = 0; offset < affectedList.length; offset += questionChunkSize) {
    const chunk = affectedList.slice(offset, offset + questionChunkSize);
    const placeholders = chunk.map(() => "?").join(",");
    resetStatements.push(database.prepare(`
      UPDATE finals_review_state
      SET attempt_id='',
          flagged=CASE WHEN explicit_flag=1 THEN flagged ELSE 0 END,
          missed=0,
          due_at=NULL,
          due_from_flag=0,
          streak=0,
          last_submission_at=0,
          last_submission_id=''
      WHERE user_id=? AND course=? AND question_id IN (${placeholders})
    `).bind(scope.user, scope.course, ...chunk));
    restoreExplicitFlagStatements.push(database.prepare(`
      UPDATE finals_review_state
      SET due_at=last_submission_at, due_from_flag=1
      WHERE user_id=? AND course=? AND explicit_flag=1 AND flagged=1 AND due_at IS NULL
        AND last_submission_at>0 AND question_id IN (${placeholders})
    `).bind(scope.user, scope.course, ...chunk));
  }

  const toReplayStatements = async (group: Array<{ row: PendingAttempt; state: AttemptState }>) => {
    const submissions = await Promise.all(group.map(async ({ row, state }): Promise<Submission> => {
      const questions = (await loadQuestions(row.id)).filter((question) => affectedQuestionIds.has(question.id));
      return {
        id: row.id,
        submittedAt: Number(row.submitted_at),
        isDueDrill: isDueDrillAttempt(row, state),
        state,
        questions,
      };
    }));
    return submissions
      .filter((submission) => submission.questions.length > 0)
      .flatMap((submission) => reviewSubmissionStatements(scope, submission, { includeSynced: true, markSynced: false }));
  };

  if (matching.length <= atomicRebuildAttemptLimit) {
    const replayStatements = await toReplayStatements(matching);
    await database.batch([...resetStatements, ...replayStatements, ...restoreExplicitFlagStatements]);
    return;
  }

  for (let offset = 0; offset < matching.length; offset += historyBatchSize) {
    const group = matching.slice(offset, offset + historyBatchSize);
    const replayStatements = await toReplayStatements(group);
    const batch: import("@/db").Statement[] = [];
    if (offset === 0) batch.push(...resetStatements);
    batch.push(...replayStatements);
    if (offset + historyBatchSize >= matching.length) batch.push(...restoreExplicitFlagStatements);
    if (batch.length) await database.batch(batch);
  }
}

export async function syncReviewHistory(scope: Scope, loadQuestions: (attemptId: string) => Promise<Question[]>) {
  const database = db();
  const pending = await database.prepare(`
    SELECT id, title, version, custom_exam_id, state, submitted_at FROM finals_attempts
    WHERE user_id=? AND course=? AND review_synced IN (0, 2) AND submitted_at IS NOT NULL
    ORDER BY submitted_at ASC, id ASC LIMIT ?
  `).bind(scope.user, scope.course, historyPageSize + 1).all<PendingAttempt>();
  const rows = pending.results;
  const page = rows.slice(0, historyPageSize);
  if (!page.length) return false;

  const parsedPage = page.map((row) => ({ row, state: JSON.parse(row.state) as AttemptState }));
  const earliestByQuestion = new Map<string, { submittedAt: number; id: string }>();
  for (const { row, state } of parsedPage) {
    const submittedAt = Number(row.submitted_at);
    for (const qid of state.questionIds) {
      if (!earliestByQuestion.has(qid)) {
        earliestByQuestion.set(qid, { submittedAt, id: row.id });
      }
    }
  }

  const affectedQuestionIds = new Set<string>();
  const pageQuestionIds = [...earliestByQuestion.keys()];
  for (let offset = 0; offset < pageQuestionIds.length; offset += questionChunkSize) {
    const chunk = pageQuestionIds.slice(offset, offset + questionChunkSize);
    const existing = await database.prepare(`
      SELECT question_id, last_submission_at, last_submission_id FROM finals_review_state
      WHERE user_id=? AND course=? AND question_id IN (${chunk.map(() => "?").join(",")})
    `).bind(scope.user, scope.course, ...chunk).all<{ question_id: string; last_submission_at: number; last_submission_id: string }>();
    for (const row of existing.results) {
      const earliest = earliestByQuestion.get(row.question_id);
      if (!earliest) continue;
      if (isOlderSubmission(earliest.submittedAt, earliest.id, Number(row.last_submission_at), row.last_submission_id)) {
        affectedQuestionIds.add(row.question_id);
      }
    }
  }

  const questionCache = new Map<string, Promise<Question[]>>();
  const loadCachedQuestions = (attemptId: string) => {
    let cached = questionCache.get(attemptId);
    if (!cached) {
      cached = loadQuestions(attemptId);
      questionCache.set(attemptId, cached);
    }
    return cached;
  };

  if (affectedQuestionIds.size > 0) {
    await rebuildAffectedReviewState(database, scope, affectedQuestionIds, loadCachedQuestions);
  }

  for (let offset = 0; offset < parsedPage.length; offset += historyBatchSize) {
    const group = parsedPage.slice(offset, offset + historyBatchSize);
    const submissions = await Promise.all(group.map(async ({ row, state }): Promise<Submission> => ({
      id: row.id,
      submittedAt: Number(row.submitted_at),
      isDueDrill: isDueDrillAttempt(row, state),
      state,
      questions: await loadCachedQuestions(row.id),
    })));
    await database.batch(submissions.flatMap((submission) => reviewSubmissionStatements(scope, submission)));
  }
  return rows.length > historyPageSize;
}

export async function reconcileStaleReviewState(scope: Scope) {
  await db().prepare(`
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
  `).bind(3 * day, 7 * day, scope.user, scope.course).run();
}

export async function listReviewState(scope: Scope, now = Date.now()) {
  const { results } = await db().prepare(`
    SELECT question_id, attempt_id, missed, flagged, due_at, streak FROM finals_review_state
    WHERE user_id=? AND course=? AND (missed=1 OR flagged=1 OR (due_at IS NOT NULL AND due_at<=?))
    ORDER BY last_submission_at DESC, last_submission_id DESC, question_id
  `).bind(scope.user, scope.course, now).all<ReviewStateRow>();
  return results;
}

export async function listDueReview(scope: Scope, now = Date.now(), limit?: number) {
  const statement = db().prepare(`
    SELECT question_id, attempt_id, missed, flagged, due_at, streak FROM finals_review_state
    WHERE user_id=? AND course=? AND due_at IS NOT NULL AND due_at<=?
    ORDER BY due_at, question_id${limit !== undefined ? " LIMIT ?" : ""}
  `);
  const { results } = await (limit !== undefined
    ? statement.bind(scope.user, scope.course, now, limit)
    : statement.bind(scope.user, scope.course, now)).all<ReviewStateRow>();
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
