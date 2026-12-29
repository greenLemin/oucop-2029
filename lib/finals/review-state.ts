import { remainingSubrequests } from "@/lib/subrequest-budget";
import { gradeAnswer } from "./answers";
import { db } from "./db";
import { isMixedCourse, reviewQuestionIdFor } from "./mixed";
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

export type ReviewFilter = "all" | "missed" | "flagged" | "due" | "unsure";

export type ReviewStateRow = {
  question_id: string;
  attempt_id: string;
  missed: 0 | 1;
  flagged: 0 | 1;
  unsure?: 0 | 1;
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
const rebuildScanPageSize = 50;
const questionLoadBatchSize = 8;
const rebuildRetryLimit = 4;
export const syncResponseReserve = 6;
const advanceCondition = `(
          finals_review_state.missed=1
          OR (finals_review_state.due_from_flag=0 AND finals_review_state.due_at IS NOT NULL AND finals_review_state.due_at<=excluded.last_submission_at)
          OR (excluded.streak=1 AND (finals_review_state.due_at IS NULL OR finals_review_state.due_at<=excluded.last_submission_at))
        )`;

function isDueDrillAttempt(
  row: Pick<PendingAttempt, "title" | "version" | "custom_exam_id">,
  state: AttemptState,
) {
  return (state.dueDrill === true || row.title === dueDrillTitle) && !row.version && !row.custom_exam_id;
}

function nextQuestionIntervalDays(streak: number): number {
  return streak <= 0 ? 3 : streak === 1 ? 7 : streak === 2 ? 14 : 30;
}

function isOlderSubmission(aAt: number, aId: string, bAt: number, bId: string) {
  return aAt < bAt || (aAt === bAt && aId < bId);
}

export function reviewSubmissionStatements(scope: Scope, submission: Submission) {
  const database = db();
  const { id, submittedAt, isDueDrill, questions, state, allowReflag = false } = submission;
  const allowReflagFlag = Number(allowReflag);
  const flagged = new Set(state.flags);
  const statements: import("@/db").Statement[] = [];
  const mixed = isMixedCourse(scope.course);

  // Group questions by their owning course for mixed attempts; keep single-course attempts in one bucket.
  const courseBuckets: Array<{ targetCourse: string; items: Question[] }> = [];
  if (mixed) {
    const byCourse = new Map<string, Question[]>();
    for (const question of questions) {
      const targetCourse = question.sourceCourse;
      if (!targetCourse || isMixedCourse(targetCourse)) continue;
      let list = byCourse.get(targetCourse);
      if (!list) {
        list = [];
        byCourse.set(targetCourse, list);
      }
      list.push(question);
    }
    for (const [targetCourse, items] of byCourse) {
      courseBuckets.push({ targetCourse, items });
    }
  } else {
    courseBuckets.push({ targetCourse: scope.course, items: questions });
  }

  // Keep each statement below D1's limit of 100 bound parameters.
  const questionsPerStatement = 24;
  for (const { targetCourse, items } of courseBuckets) {
    for (let offset = 0; offset < items.length; offset += questionsPerStatement) {
      const group = items.slice(offset, offset + questionsPerStatement);
      const legacyFlags = group
        .filter((question) => flagged.has(question.id))
        .map((question) => (mixed ? reviewQuestionIdFor(question) : question.id));
      const values = group.flatMap((question) => [
        mixed ? reviewQuestionIdFor(question) : question.id,
        Number(flagged.has(question.id)),
        Number(!gradeAnswer(question, state.answers[question.id])),
      ]);
      const courseSelect = mixed ? "CAST(? AS TEXT) AS course" : "course";
      const courseBind = mixed ? [targetCourse] : [];
      statements.push(database.prepare(`
        WITH incoming(question_id, flagged, missed) AS (VALUES ${group.map(() => "(?, ?, ?)").join(",")}),
        source AS (
          SELECT id, user_id, course, submitted_at FROM finals_attempts
          WHERE id=? AND user_id=? AND course=? AND submitted_at=? AND review_synced<>1
        )
        INSERT INTO finals_review_state (
          user_id, course, question_id, attempt_id, flagged, missed, due_at, due_from_flag, streak, last_submission_at, last_submission_id
        )
        SELECT user_id, ${courseSelect}, question_id, id, flagged, missed,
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
            WHEN ${advanceCondition} THEN excluded.last_submission_at + CASE
              WHEN finals_review_state.streak=0 THEN ?
              WHEN finals_review_state.streak=1 THEN ?
              WHEN finals_review_state.streak=2 THEN ?
              ELSE ?
            END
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
            WHEN ${advanceCondition} THEN LEAST(finals_review_state.streak+1, 4)
            ELSE finals_review_state.streak
          END,
          last_submission_at=excluded.last_submission_at,
          last_submission_id=excluded.last_submission_id
        WHERE (finals_review_state.last_submission_at, finals_review_state.last_submission_id)
          < (excluded.last_submission_at, excluded.last_submission_id)
      `).bind(...values, id, scope.user, scope.course, submittedAt, ...courseBind, isDueDrill ? day : 0, Number(isDueDrill), 3 * day,
        Number(isDueDrill), Number(isDueDrill), allowReflagFlag, allowReflagFlag, 3 * day, 7 * day, 14 * day, 30 * day, allowReflagFlag, allowReflagFlag));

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
      `).bind(submittedAt, scope.user, targetCourse, ...legacyFlags, id, scope.user, scope.course, submittedAt));
    }
  }

  statements.push(database.prepare(`
    UPDATE finals_attempts SET review_synced=1
    WHERE id=? AND user_id=? AND course=? AND submitted_at=? AND review_synced<>1
  `).bind(id, scope.user, scope.course, submittedAt));
  return statements;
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
    ORDER BY submitted_at ASC, id ASC LIMIT ?
  `).bind(scope.user, scope.course, limit);
}

type ReviewStateSnapshot = {
  question_id: string;
  attempt_id: string;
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

type ReviewGuardSignature = {
  attemptCount: number;
  attemptMaxRevision: number;
  correctionCount: number;
  correctionMaxSeq: number;
};

function reviewGuardSignatureStatements(database: ReturnType<typeof db>, scope: Scope) {
  return [
    database.prepare(`
      SELECT COUNT(*) AS attempt_count, COALESCE(MAX(revision), 0) AS max_revision
      FROM finals_attempts
      WHERE user_id=? AND course=? AND submitted_at IS NOT NULL
    `).bind(scope.user, scope.course),
    database.prepare(`
      SELECT COUNT(*) AS correction_count, COALESCE(MAX(seq), 0) AS max_seq
      FROM finals_question_corrections
      WHERE course=? AND subject IN ('', ?)
    `).bind(scope.course, scope.user),
  ] as const;
}

function parseReviewGuardSignature(
  attemptRow: { attempt_count?: unknown; max_revision?: unknown } | undefined,
  correctionRow: { correction_count?: unknown; max_seq?: unknown } | undefined,
): ReviewGuardSignature {
  return {
    attemptCount: Number(attemptRow?.attempt_count ?? 0),
    attemptMaxRevision: Number(attemptRow?.max_revision ?? 0),
    correctionCount: Number(correctionRow?.correction_count ?? 0),
    correctionMaxSeq: Number(correctionRow?.max_seq ?? 0),
  };
}

async function loadReviewRebuildState(
  database: ReturnType<typeof db>,
  scope: Scope,
  affectedQuestionIds: string[],
): Promise<{ signature: ReviewGuardSignature; snapshots: ReviewStateSnapshot[] }> {
  const [attempts, corrections, snapshotResult] = await database.batch([
    ...reviewGuardSignatureStatements(database, scope),
    database.prepare(`
      SELECT question_id, attempt_id, explicit_flag, flagged, missed, due_at, due_from_flag, streak,
        last_submission_at, last_submission_id
      FROM finals_review_state
      WHERE user_id=? AND course=? AND question_id IN (
        SELECT value FROM jsonb_array_elements_text(?::jsonb)
      )
      ORDER BY question_id
    `).bind(scope.user, scope.course, JSON.stringify(affectedQuestionIds)),
  ]);
  const snapshotRows = snapshotResult.results as unknown as ReviewStateSnapshot[];
  return {
    signature: parseReviewGuardSignature(
      attempts.results[0] as { attempt_count?: unknown; max_revision?: unknown } | undefined,
      corrections.results[0] as { correction_count?: unknown; max_seq?: unknown } | undefined,
    ),
    snapshots: snapshotRows.map((row) => ({
      question_id: String(row.question_id),
      attempt_id: String(row.attempt_id),
      explicit_flag: Number(row.explicit_flag),
      flagged: Number(row.flagged),
      missed: Number(row.missed),
      due_at: row.due_at === null ? null : Number(row.due_at),
      due_from_flag: Number(row.due_from_flag),
      streak: Number(row.streak),
      last_submission_at: Number(row.last_submission_at),
      last_submission_id: String(row.last_submission_id),
    })),
  };
}

async function scanMatchingAttempts(
  database: ReturnType<typeof db>,
  scope: Scope,
  affectedQuestionIds: Set<string>,
  reserve: number,
) {
  const matching: Array<{ row: PendingAttempt; state: AttemptState }> = [];
  let cursorAt: number | null = null;
  let cursorId = "";
  for (;;) {
    if (remainingSubrequests(reserve + 1) <= 0) return null;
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
  reserve: number,
) {
  const eventsByQuestion = new Map<string, ReviewReplayEvent[]>();
  for (let offset = 0; offset < matching.length; offset += questionLoadBatchSize) {
    if (remainingSubrequests(reserve + 1) <= 0) return null;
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
      ? submittedAt + (event.isDueDrill ? day : 0)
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
    else if (advance) nextDueAt = submittedAt + nextQuestionIntervalDays(oldStreak) * day;
    else if (oldFlagged === 0 && explicitFlag === 1) nextDueAt = oldDueAt;
    else nextDueAt = oldDueAt ?? incomingDueAt;
    let nextDueFromFlag: number;
    if (incomingMissed === 1 || advance) nextDueFromFlag = 0;
    else if (oldDueAt !== null || (oldFlagged === 0 && explicitFlag === 1)) nextDueFromFlag = oldDueFromFlag;
    else nextDueFromFlag = incomingDueFromFlag;
    dueAt = nextDueAt;
    dueFromFlag = nextDueFromFlag;
    streak = incomingMissed === 1 ? 0 : advance ? Math.min(oldStreak + 1, 4) : oldStreak;
    lastSubmissionAt = submittedAt;
    lastSubmissionId = eventAttemptId;
  }
  // setReviewFlag schedules an explicitly flagged clean row at its flag timestamp. Preserve that
  // stored schedule across a historical rebuild instead of replacing it with last_submission_at.
  if (explicitFlag === 1 && flagged === 1 && dueAt === null && snapshot.due_at !== null) {
    dueAt = snapshot.due_at;
    dueFromFlag = snapshot.due_from_flag;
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

function reviewRebuildStatement(
  database: ReturnType<typeof db>,
  scope: Scope,
  rows: RebuiltReviewRow[],
  signature: ReviewGuardSignature,
) {
  const payload = rows.map((row) => ({
    question_id: row.question_id,
    attempt_id: row.attempt_id,
    flagged: row.flagged,
    explicit_flag: row.explicit_flag,
    missed: row.missed,
    due_at: row.due_at,
    due_from_flag: row.due_from_flag,
    streak: row.streak,
    last_submission_at: row.last_submission_at,
    last_submission_id: row.last_submission_id,
    expected_attempt_id: row.expected.attempt_id,
    expected_explicit_flag: row.expected.explicit_flag,
    expected_flagged: row.expected.flagged,
    expected_missed: row.expected.missed,
    expected_due_at: row.expected.due_at ?? -1,
    expected_due_from_flag: row.expected.due_from_flag,
    expected_streak: row.expected.streak,
    expected_last_submission_at: row.expected.last_submission_at,
    expected_last_submission_id: row.expected.last_submission_id,
  }));
  // One guarded statement keeps the entire rebuild atomic inside study_batch's transaction:
  // any guard miss (row fields, attempts, or corrections) updates zero rows, then retries fresh.
  return database.prepare(`
    WITH incoming AS (
      SELECT
        CAST(items.value->>'question_id' AS TEXT) AS question_id,
        CAST(items.value->>'attempt_id' AS TEXT) AS attempt_id,
        CAST(items.value->>'flagged' AS INTEGER) AS flagged,
        CAST(items.value->>'explicit_flag' AS INTEGER) AS explicit_flag,
        CAST(items.value->>'missed' AS INTEGER) AS missed,
        CAST(items.value->>'due_at' AS BIGINT) AS due_at,
        CAST(items.value->>'due_from_flag' AS INTEGER) AS due_from_flag,
        CAST(items.value->>'streak' AS INTEGER) AS streak,
        CAST(items.value->>'last_submission_at' AS BIGINT) AS last_submission_at,
        CAST(items.value->>'last_submission_id' AS TEXT) AS last_submission_id,
        CAST(items.value->>'expected_attempt_id' AS TEXT) AS expected_attempt_id,
        CAST(items.value->>'expected_explicit_flag' AS INTEGER) AS expected_explicit_flag,
        CAST(items.value->>'expected_flagged' AS INTEGER) AS expected_flagged,
        CAST(items.value->>'expected_missed' AS INTEGER) AS expected_missed,
        CAST(items.value->>'expected_due_at' AS BIGINT) AS expected_due_at,
        CAST(items.value->>'expected_due_from_flag' AS INTEGER) AS expected_due_from_flag,
        CAST(items.value->>'expected_streak' AS INTEGER) AS expected_streak,
        CAST(items.value->>'expected_last_submission_at' AS BIGINT) AS expected_last_submission_at,
        CAST(items.value->>'expected_last_submission_id' AS TEXT) AS expected_last_submission_id
      FROM jsonb_array_elements(?::jsonb) AS items
    ),
    snapshot_guard AS (
      SELECT
        COUNT(*) AS total,
        COALESCE(SUM(CASE
          WHEN existing.question_id IS NOT NULL
            AND existing.attempt_id = incoming.expected_attempt_id
            AND existing.explicit_flag = incoming.expected_explicit_flag
            AND existing.flagged = incoming.expected_flagged
            AND existing.missed = incoming.expected_missed
            AND COALESCE(existing.due_at, -1) = incoming.expected_due_at
            AND existing.due_from_flag = incoming.expected_due_from_flag
            AND existing.streak = incoming.expected_streak
            AND existing.last_submission_at = incoming.expected_last_submission_at
            AND existing.last_submission_id = incoming.expected_last_submission_id
          THEN 1 ELSE 0 END), 0) AS matched
      FROM incoming
      LEFT JOIN finals_review_state existing
        ON existing.user_id=? AND existing.course=? AND existing.question_id=incoming.question_id
    )
    INSERT INTO finals_review_state (
      user_id, course, question_id, attempt_id, flagged, explicit_flag, missed,
      due_at, due_from_flag, streak, last_submission_at, last_submission_id
    )
    SELECT ?, ?, incoming.question_id, incoming.attempt_id, incoming.flagged, incoming.explicit_flag, incoming.missed,
      incoming.due_at, incoming.due_from_flag, incoming.streak, incoming.last_submission_at, incoming.last_submission_id
    FROM incoming
    CROSS JOIN snapshot_guard
    WHERE snapshot_guard.total > 0
      AND snapshot_guard.matched = snapshot_guard.total
      AND (SELECT COUNT(*) FROM finals_attempts
        WHERE user_id=? AND course=? AND submitted_at IS NOT NULL) = ?
      AND (SELECT COALESCE(MAX(revision), 0) FROM finals_attempts
        WHERE user_id=? AND course=? AND submitted_at IS NOT NULL) = ?
      AND (SELECT COUNT(*) FROM finals_question_corrections
        WHERE course=? AND subject IN ('', ?)) = ?
      AND (SELECT COALESCE(MAX(seq), 0) FROM finals_question_corrections
        WHERE course=? AND subject IN ('', ?)) = ?
    ON CONFLICT(user_id, course, question_id) DO UPDATE SET
      attempt_id=excluded.attempt_id,
      flagged=excluded.flagged,
      explicit_flag=excluded.explicit_flag,
      missed=excluded.missed,
      due_at=excluded.due_at,
      due_from_flag=excluded.due_from_flag,
      streak=excluded.streak,
      last_submission_at=excluded.last_submission_at,
      last_submission_id=excluded.last_submission_id
    RETURNING question_id
  `).bind(
    JSON.stringify(payload),
    scope.user, scope.course,
    scope.user, scope.course,
    scope.user, scope.course, signature.attemptCount,
    scope.user, scope.course, signature.attemptMaxRevision,
    scope.course, scope.user, signature.correctionCount,
    scope.course, scope.user, signature.correctionMaxSeq,
  );
}

type RebuildAffectedResult = {
  rebuilt: boolean;
  generation: number;
  wrote: boolean;
  blockedBy?: "budget" | "conflict";
};

async function rebuildAffectedReviewState(
  database: ReturnType<typeof db>,
  scope: Scope,
  affectedQuestionIds: Set<string>,
  loadQuestions: (attempt: PendingAttempt, generation: number) => Promise<Question[]>,
  reserve: number,
): Promise<RebuildAffectedResult> {
  const affectedList = [...affectedQuestionIds];
  if (!affectedList.length) return { rebuilt: true, generation: 0, wrote: false };
  // Rebuild all affected rows from one consistent snapshot in a single guarded statement inside one
  // study_batch transaction. Concurrent flags, corrections, replay-field changes, or submissions
  // invalidate the optimistic guard and retry with fresh data instead of partially overwriting.
  for (let generation = 0; generation < rebuildRetryLimit; generation++) {
    if (remainingSubrequests(reserve + 2) <= 0) return { rebuilt: false, generation, wrote: false, blockedBy: "budget" };
    const { signature, snapshots } = await loadReviewRebuildState(database, scope, affectedList);
    if (!snapshots.length) return { rebuilt: true, generation, wrote: false };
    const matching = await scanMatchingAttempts(database, scope, affectedQuestionIds, reserve);
    if (!matching) return { rebuilt: false, generation, wrote: false, blockedBy: "budget" };
    const questionCache = new Map<string, Promise<Question[]>>();
    const loadCachedQuestions = (attempt: PendingAttempt) => {
      let cached = questionCache.get(attempt.id);
      if (!cached) {
        cached = loadQuestions(attempt, generation);
        questionCache.set(attempt.id, cached);
      }
      return cached;
    };
    const eventsByQuestion = await loadReplayEventsByQuestion(matching, affectedQuestionIds, loadCachedQuestions, reserve);
    if (!eventsByQuestion) return { rebuilt: false, generation, wrote: false, blockedBy: "budget" };
    const rows = snapshots.flatMap((snapshot) => {
      const events = eventsByQuestion.get(snapshot.question_id);
      // Unresolved or archived questions must not reset previously persisted review state.
      return events?.length ? [replayReviewState(snapshot, events)] : [];
    });
    if (!rows.length) return { rebuilt: true, generation, wrote: false };
    if (remainingSubrequests(reserve) < 1) return { rebuilt: false, generation, wrote: false, blockedBy: "budget" };
    const results = await database.batch([reviewRebuildStatement(database, scope, rows, signature)]);
    const applied = new Set<string>();
    for (const result of results) {
      for (const row of result.results as Array<{ question_id?: unknown }>) {
        if (typeof row.question_id === "string") applied.add(row.question_id);
      }
    }
    if (applied.size === rows.length) return { rebuilt: true, generation, wrote: rows.length > 0 };
  }
  return { rebuilt: false, generation: rebuildRetryLimit, wrote: false, blockedBy: "conflict" };
}

export type ReviewHistorySyncResult = {
  more: boolean;
  deferred: boolean;
  deferredReason?: "budget" | "conflict";
  progress: boolean;
};

export async function syncReviewHistory(
  scope: Scope,
  loadQuestions: (attempt: PendingAttempt, generation: number) => Promise<Question[]>,
  preloaded?: { pending: PendingAttempt[]; legacy: PendingAttempt[] },
  reserve = syncResponseReserve,
): Promise<ReviewHistorySyncResult> {
  const database = db();
  let combined: PendingAttempt[];
  if (preloaded) {
    combined = [...preloaded.pending, ...preloaded.legacy];
  } else {
    if (remainingSubrequests(reserve) < 1)
      return { more: true, deferred: true, deferredReason: "budget", progress: false };
    const [pending, legacy] = await database.batch<PendingAttempt>([
      pendingReviewAttemptsStatement(scope),
      legacyReviewAttemptsStatement(scope),
    ]);
    combined = [...pending.results, ...legacy.results];
  }
  combined.sort((a, b) => Number(a.submitted_at) - Number(b.submitted_at)
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const rows = combined.slice(0, historyPageSize + 1);
  const page = rows.slice(0, historyPageSize);
  if (!page.length) return { more: false, deferred: false, progress: false };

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
  if (pageQuestionIds.length) {
    if (remainingSubrequests(reserve) < 1)
      return { more: true, deferred: true, deferredReason: "budget", progress: false };
    const existing = await database.prepare(`
      SELECT question_id, last_submission_at, last_submission_id FROM finals_review_state
      WHERE user_id=? AND course=? AND question_id IN (
        SELECT value FROM jsonb_array_elements_text(?::jsonb)
      )
    `).bind(scope.user, scope.course, JSON.stringify(pageQuestionIds))
      .all<{ question_id: string; last_submission_at: number; last_submission_id: string }>();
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

  let generation = 0;
  let progress = false;
  if (affectedQuestionIds.size > 0) {
    const result = await rebuildAffectedReviewState(database, scope, affectedQuestionIds, loadQuestions, reserve);
    if (!result.rebuilt) {
      return {
        more: true,
        deferred: true,
        deferredReason: result.blockedBy ?? "conflict",
        progress,
      };
    }
    if (result.wrote) progress = true;
    generation = result.generation;
  }

  const pageQuestionCache = new Map<string, Promise<Question[]>>();
  const loadPageQuestions = (row: PendingAttempt) => {
    let cached = pageQuestionCache.get(row.id);
    if (!cached) {
      cached = loadQuestions(row, generation);
      pageQuestionCache.set(row.id, cached);
    }
    return cached;
  };

  for (let offset = 0; offset < parsedPage.length; offset += historyBatchSize) {
    if (remainingSubrequests(reserve) < 1)
      return { more: true, deferred: true, deferredReason: "budget", progress };
    const group = parsedPage.slice(offset, offset + historyBatchSize);
    const submissions = await Promise.all(group.map(async ({ row, state }): Promise<Submission> => ({
      id: row.id,
      submittedAt: Number(row.submitted_at),
      isDueDrill: isDueDrillAttempt(row, state),
      state,
      questions: await loadPageQuestions(row),
    })));
    if (remainingSubrequests(reserve) < 1)
      return { more: true, deferred: true, deferredReason: "budget", progress };
    await database.batch(submissions.flatMap((submission) => reviewSubmissionStatements(scope, submission)));
    progress = true;
  }
  return { more: rows.length > historyPageSize, deferred: false, progress };
}

export function reconcileStaleReviewStateStatement(scope: Scope) {
  return db().prepare(`
    UPDATE finals_review_state SET
      due_at=CASE
        WHEN due_from_flag=1 THEN NULL
        ELSE last_submission_at + CASE
          WHEN streak=0 THEN ?
          WHEN streak=1 THEN ?
          WHEN streak=2 THEN ?
          ELSE ?
        END
      END,
      due_from_flag=0,
      streak=CASE
        WHEN due_from_flag=1 THEN streak
        ELSE LEAST(streak+1, 4)
      END
    WHERE user_id=? AND course=? AND missed=0 AND flagged=0
      AND due_at IS NOT NULL AND due_at<=last_submission_at
  `).bind(3 * day, 7 * day, 14 * day, 30 * day, scope.user, scope.course);
}

export function listReviewStateStatement(
  scope: Scope,
  now = Date.now(),
  filter: ReviewFilter = "all",
  limit?: number,
) {
  let filterClause: string;
  const params: unknown[] = [scope.user, scope.course];
  switch (filter) {
    case "missed":
      filterClause = "r.missed=1";
      break;
    case "flagged":
      filterClause = "r.flagged=1";
      break;
    case "due":
      filterClause = "(r.due_at IS NOT NULL AND r.due_at<=?)";
      params.push(now);
      break;
    case "unsure":
      filterClause = "s.id IS NOT NULL";
      break;
    case "all":
    default:
      filterClause = "(r.missed=1 OR r.flagged=1 OR (r.due_at IS NOT NULL AND r.due_at<=?) OR s.id IS NOT NULL)";
      params.push(now);
      break;
  }
  if (limit !== undefined) params.push(limit);
  return db().prepare(`
    SELECT r.question_id, r.attempt_id, r.missed, r.flagged, r.due_at, r.streak,
      CASE WHEN s.id IS NOT NULL THEN 1 ELSE 0 END AS unsure
    FROM finals_review_state r
    LEFT JOIN finals_study_items s
      ON s.user_id = r.user_id
      AND s.course = r.course
      AND s.id = 'confidence:' || r.question_id
      AND CAST(s.payload::jsonb->>'confidence' AS TEXT) = '1'
      AND COALESCE(LOWER(CAST(s.payload::jsonb->>'deleted' AS TEXT)), 'false') NOT IN ('true', '1', 't')
    WHERE r.user_id=? AND r.course=?
      AND ${filterClause}
    ORDER BY r.last_submission_at DESC, r.last_submission_id DESC, r.question_id${limit !== undefined ? " LIMIT ?" : ""}
  `).bind(...params);
}

export type DrillReviewStateRow = {
  question_id: string;
  missed: 0 | 1;
  flagged: 0 | 1;
  explicit_flag: 0 | 1;
  last_submission_at: number | null;
};

export function listAllReviewStateStatement(scope: Scope) {
  return db().prepare(`
    SELECT question_id, missed, flagged, explicit_flag, last_submission_at
    FROM finals_review_state
    WHERE user_id=? AND course=?
  `).bind(scope.user, scope.course);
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
