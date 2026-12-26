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
const questionChunkSize = 50;
const rebuildScanPageSize = 50;
const questionLoadBatchSize = 8;
const rebuildRowChunkSize = 50;
const rebuildBatchStatementLimit = 400;
const rebuildRetryLimit = 4;
const nullDueAt = -1;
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
  const { id, submittedAt, isDueDrill, questions, state, allowReflag = false } = submission;
  const allowReflagFlag = Number(allowReflag);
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
            OR (finals_review_state.flagged=0 AND finals_review_state.explicit_flag=1 AND (?=0 OR excluded.flagged=0)) THEN finals_review_state.due_from_flag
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

type ReviewStateSnapshot = {
  question_id: string;
  explicit_flag: number;
  flagged: number;
  missed: number;
  due_at: number | null;
  due_from_flag: number;
  streak: number;
  last_submission_at: number;
  last_submission_id: string;
};

type ReviewReplayEvent = {
  attemptId: string;
  submittedAt: number;
  isDueDrill: boolean;
  flagged: boolean;
  missed: boolean;
};

type RebuiltReviewRow = {
  question_id: string;
  attempt_id: string;
  flagged: number;
  explicit_flag: number;
  missed: number;
  due_at: number | null;
  due_from_flag: number;
  streak: number;
  last_submission_at: number;
  last_submission_id: string;
  expected: ReviewStateSnapshot;
};

async function loadReviewStateSnapshots(
  database: ReturnType<typeof db>,
  scope: Scope,
  affectedQuestionIds: string[],
): Promise<ReviewStateSnapshot[]> {
  const { results } = await database.prepare(`
    SELECT question_id, explicit_flag, flagged, missed, due_at, due_from_flag, streak,
      last_submission_at, last_submission_id
    FROM finals_review_state
    WHERE user_id=? AND course=? AND question_id IN (
      SELECT value FROM jsonb_array_elements_text(?::jsonb)
    )
    ORDER BY question_id
  `).bind(scope.user, scope.course, JSON.stringify(affectedQuestionIds)).all<ReviewStateSnapshot>();
  return results.map((row) => ({
    question_id: String(row.question_id),
    explicit_flag: Number(row.explicit_flag),
    flagged: Number(row.flagged),
    missed: Number(row.missed),
    due_at: row.due_at === null ? null : Number(row.due_at),
    due_from_flag: Number(row.due_from_flag),
    streak: Number(row.streak),
    last_submission_at: Number(row.last_submission_at),
    last_submission_id: String(row.last_submission_id),
  }));
}

async function scanMatchingAttempts(
  database: ReturnType<typeof db>,
  scope: Scope,
  affectedQuestionIds: Set<string>,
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
  matching.sort((a, b) => Number(a.row.submitted_at) - Number(b.row.submitted_at)
    || (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0));
  return matching;
}

async function loadReplayEventsByQuestion(
  matching: Array<{ row: PendingAttempt; state: AttemptState }>,
  affectedQuestionIds: Set<string>,
  loadQuestions: (attempt: PendingAttempt) => Promise<Question[]>,
) {
  const eventsByQuestion = new Map<string, ReviewReplayEvent[]>();
  for (let offset = 0; offset < matching.length; offset += questionLoadBatchSize) {
    const group = matching.slice(offset, offset + questionLoadBatchSize);
    const loaded = await Promise.all(group.map(async ({ row, state }) => ({
      row,
      state,
      questions: (await loadQuestions(row)).filter((question) => affectedQuestionIds.has(question.id)),
    })));
    for (const { row, state, questions } of loaded) {
      if (!questions.length) continue;
      const submittedAt = Number(row.submitted_at);
      const isDueDrill = isDueDrillAttempt(row, state);
      const flagged = new Set(state.flags);
      for (const question of questions) {
        const event: ReviewReplayEvent = {
          attemptId: row.id,
          submittedAt,
          isDueDrill,
          flagged: flagged.has(question.id),
          missed: !gradeAnswer(question, state.answers[question.id]),
        };
        const events = eventsByQuestion.get(question.id);
        if (events) events.push(event);
        else eventsByQuestion.set(question.id, [event]);
      }
    }
  }
  return eventsByQuestion;
}

// Mirrors reviewSubmissionStatements' ON CONFLICT state machine after reset, in chronological order.
function replayReviewState(snapshot: ReviewStateSnapshot, events: ReviewReplayEvent[]): RebuiltReviewRow {
  const explicitFlag = Number(snapshot.explicit_flag);
  let attemptId = "";
  let flagged = explicitFlag === 1 ? Number(snapshot.flagged) : 0;
  let missed = 0;
  let dueAt: number | null = null;
  let dueFromFlag = 0;
  let streak = 0;
  let lastSubmissionAt = 0;
  let lastSubmissionId = "";
  for (const event of events) {
    const { attemptId: eventAttemptId, submittedAt } = event;
    if (!isOlderSubmission(lastSubmissionAt, lastSubmissionId, submittedAt, eventAttemptId)) continue;
    const oldFlagged: number = flagged;
    const oldMissed: number = missed;
    const oldDueAt: number | null = dueAt;
    const oldDueFromFlag: number = dueFromFlag;
    const oldStreak: number = streak;
    const incomingFlag = event.flagged ? 1 : 0;
    const incomingMissed = event.missed ? 1 : 0;
    const incomingDueAt = incomingMissed === 1
      ? submittedAt + day
      : event.isDueDrill ? submittedAt + 3 * day : incomingFlag === 1 ? submittedAt : null;
    const incomingDueFromFlag = incomingMissed === 0 && !event.isDueDrill ? incomingFlag : 0;
    const incomingStreak = incomingMissed === 0 && event.isDueDrill ? 1 : 0;
    const advance = oldMissed === 1
      || (oldDueFromFlag === 0 && oldDueAt !== null && oldDueAt <= submittedAt)
      || (incomingStreak === 1 && (oldDueAt === null || oldDueAt <= submittedAt));
    attemptId = eventAttemptId;
    flagged = explicitFlag === 1 ? oldFlagged : Math.max(oldFlagged, incomingFlag);
    missed = incomingMissed;
    let nextDueAt: number | null;
    if (incomingMissed === 1) nextDueAt = incomingDueAt;
    else if (advance) nextDueAt = submittedAt + (oldStreak === 0 ? 3 * day : 7 * day);
    else if (oldFlagged === 0 && explicitFlag === 1) nextDueAt = oldDueAt;
    else nextDueAt = oldDueAt ?? incomingDueAt;
    let nextDueFromFlag: number;
    if (incomingMissed === 1 || advance) nextDueFromFlag = 0;
    else if (oldDueAt !== null || (oldFlagged === 0 && explicitFlag === 1)) nextDueFromFlag = oldDueFromFlag;
    else nextDueFromFlag = incomingDueFromFlag;
    dueAt = nextDueAt;
    dueFromFlag = nextDueFromFlag;
    streak = incomingMissed === 1 ? 0 : advance ? Math.min(oldStreak + 1, 2) : oldStreak;
    lastSubmissionAt = submittedAt;
    lastSubmissionId = eventAttemptId;
  }
  if (explicitFlag === 1 && flagged === 1 && dueAt === null && lastSubmissionAt > 0) {
    dueAt = lastSubmissionAt;
    dueFromFlag = 1;
  }
  return {
    question_id: snapshot.question_id,
    attempt_id: attemptId,
    flagged,
    explicit_flag: explicitFlag,
    missed,
    due_at: dueAt,
    due_from_flag: dueFromFlag,
    streak,
    last_submission_at: lastSubmissionAt,
    last_submission_id: lastSubmissionId,
    expected: snapshot,
  };
}

function reviewRebuildStatements(
  database: ReturnType<typeof db>,
  scope: Scope,
  rows: RebuiltReviewRow[],
) {
  const statements: import("@/db").Statement[] = [];
  // Keep the whole rebuild in one study_batch transaction while staying under its 500-statement cap.
  const chunkSize = Math.max(rebuildRowChunkSize, Math.ceil(rows.length / rebuildBatchStatementLimit));
  for (let offset = 0; offset < rows.length; offset += chunkSize) {
    const chunk = rows.slice(offset, offset + chunkSize);
    const values = chunk.flatMap((row) => [
      row.question_id,
      row.attempt_id,
      row.flagged,
      row.explicit_flag,
      row.missed,
      row.due_at ?? nullDueAt,
      row.due_from_flag,
      row.streak,
      row.last_submission_at,
      row.last_submission_id,
      row.expected.explicit_flag,
      row.expected.flagged,
      row.expected.missed,
      row.expected.due_at ?? nullDueAt,
      row.expected.due_from_flag,
      row.expected.streak,
      row.expected.last_submission_at,
      row.expected.last_submission_id,
    ]);
    statements.push(database.prepare(`
      WITH incoming(
        question_id, attempt_id, flagged, explicit_flag, missed, due_at, due_from_flag, streak,
        last_submission_at, last_submission_id,
        expected_explicit_flag, expected_flagged, expected_missed, expected_due_at,
        expected_due_from_flag, expected_streak, expected_last_submission_at, expected_last_submission_id
      ) AS (VALUES ${chunk.map(() => "(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").join(",")})
      INSERT INTO finals_review_state (
        user_id, course, question_id, attempt_id, flagged, explicit_flag, missed,
        due_at, due_from_flag, streak, last_submission_at, last_submission_id
      )
      SELECT ?, ?, question_id, attempt_id, flagged, explicit_flag, missed,
        CASE WHEN due_at = ${nullDueAt} THEN NULL ELSE due_at END,
        due_from_flag, streak, last_submission_at, last_submission_id
      FROM incoming
      WHERE EXISTS (
        SELECT 1 FROM finals_review_state existing
        WHERE existing.user_id=? AND existing.course=? AND existing.question_id=incoming.question_id
          AND (
            (
              existing.last_submission_at=incoming.expected_last_submission_at
              AND existing.last_submission_id=incoming.expected_last_submission_id
              AND existing.explicit_flag=incoming.expected_explicit_flag
              AND existing.flagged=incoming.expected_flagged
              AND existing.missed=incoming.expected_missed
              AND COALESCE(existing.due_at, ${nullDueAt})=incoming.expected_due_at
              AND existing.due_from_flag=incoming.expected_due_from_flag
              AND existing.streak=incoming.expected_streak
            )
            OR (
              (existing.last_submission_at<>incoming.expected_last_submission_at
                OR existing.last_submission_id<>incoming.expected_last_submission_id)
              AND existing.last_submission_at = incoming.last_submission_at
              AND existing.last_submission_id = incoming.last_submission_id
              AND existing.explicit_flag=incoming.expected_explicit_flag
              AND existing.flagged=incoming.expected_flagged
            )
          )
      )
      ON CONFLICT(user_id, course, question_id) DO UPDATE SET
        attempt_id=excluded.attempt_id,
        flagged=excluded.flagged,
        missed=excluded.missed,
        due_at=excluded.due_at,
        due_from_flag=excluded.due_from_flag,
        streak=excluded.streak,
        last_submission_at=excluded.last_submission_at,
        last_submission_id=excluded.last_submission_id
      RETURNING question_id
    `).bind(...values, scope.user, scope.course, scope.user, scope.course));
  }
  return statements;
}

async function rebuildAffectedReviewState(
  database: ReturnType<typeof db>,
  scope: Scope,
  affectedQuestionIds: Set<string>,
  loadQuestions: (attempt: PendingAttempt) => Promise<Question[]>,
) {
  const affectedList = [...affectedQuestionIds];
  if (!affectedList.length) return true;
  // Rebuild all affected rows from one consistent snapshot in a single study_batch transaction.
  // Concurrent live submissions or flag changes invalidate the optimistic guard and trigger a fresh
  // scan/retry instead of being overwritten; failures roll back the entire rebuild.
  for (let attempt = 0; attempt < rebuildRetryLimit; attempt++) {
    const snapshots = await loadReviewStateSnapshots(database, scope, affectedList);
    if (!snapshots.length) return true;
    const matching = await scanMatchingAttempts(database, scope, affectedQuestionIds);
    const eventsByQuestion = await loadReplayEventsByQuestion(matching, affectedQuestionIds, loadQuestions);
    const rows = snapshots.map((snapshot) => replayReviewState(snapshot, eventsByQuestion.get(snapshot.question_id) ?? []));
    const statements = reviewRebuildStatements(database, scope, rows);
    if (!statements.length) return true;
    const results = await database.batch(statements);
    const applied = new Set<string>();
    for (const result of results) {
      for (const row of result.results as Array<{ question_id?: unknown }>) {
        if (typeof row.question_id === "string") applied.add(row.question_id);
      }
    }
    if (applied.size === rows.length) return true;
  }
  return false;
}

export function unsyncedReviewAttemptsStatement(scope: Scope) {
  return db().prepare(`
    SELECT id, title, version, custom_exam_id, state, submitted_at FROM finals_attempts
    WHERE user_id=? AND course=? AND review_synced IN (0, 2) AND submitted_at IS NOT NULL
    ORDER BY submitted_at ASC, id ASC LIMIT ?
  `).bind(scope.user, scope.course, historyPageSize + 1);
}

export async function syncReviewHistory(
  scope: Scope,
  loadQuestions: (attempt: PendingAttempt) => Promise<Question[]>,
  preloaded?: PendingAttempt[],
) {
  const database = db();
  const rows = preloaded ?? (await unsyncedReviewAttemptsStatement(scope).all<PendingAttempt>()).results;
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
      // Rebuild on equality too: an interrupted older replay could leave last_submission_at pointing
      // at the earliest pending attempt while newer synced attempts are missing from review state.
      if (!isOlderSubmission(Number(row.last_submission_at), row.last_submission_id, earliest.submittedAt, earliest.id)) {
        affectedQuestionIds.add(row.question_id);
      }
    }
  }

  const questionCache = new Map<string, Promise<Question[]>>();
  const loadCachedQuestions = (attempt: PendingAttempt) => {
    let cached = questionCache.get(attempt.id);
    if (!cached) {
      cached = loadQuestions(attempt);
      questionCache.set(attempt.id, cached);
    }
    return cached;
  };

  if (affectedQuestionIds.size > 0) {
    const rebuilt = await rebuildAffectedReviewState(database, scope, affectedQuestionIds, loadCachedQuestions);
    if (!rebuilt) return true;
  }

  for (let offset = 0; offset < parsedPage.length; offset += historyBatchSize) {
    const group = parsedPage.slice(offset, offset + historyBatchSize);
    const submissions = await Promise.all(group.map(async ({ row, state }): Promise<Submission> => ({
      id: row.id,
      submittedAt: Number(row.submitted_at),
      isDueDrill: isDueDrillAttempt(row, state),
      state,
      questions: await loadCachedQuestions(row),
    })));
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
