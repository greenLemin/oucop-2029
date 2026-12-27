import type { Statement } from "@/db";

export type LegacyAttemptMigrationDatabase = {
  prepare: (sql: string) => Statement;
};

export type LegacyAttemptMigrationParams = {
  userId: string;
  course: string;
  legacyId: string;
  targetId: string;
  legacyRevision: number;
  legacyState: string;
  legacySubmittedAt: number | null;
  recordSubmittedAt: number | null;
  score: number | null;
  serializedState: string;
};

export function buildLegacyAttemptMigrationStatements(
  database: LegacyAttemptMigrationDatabase,
  {
    userId,
    course,
    legacyId,
    targetId,
    legacyRevision,
    legacyState,
    legacySubmittedAt,
    recordSubmittedAt,
    score,
    serializedState,
  }: LegacyAttemptMigrationParams,
): [Statement, Statement, Statement] {
  const reviewSynced = recordSubmittedAt === null ? 0 : 2;
  const migratedRevision = legacyRevision + 1;
  const submittedCondition = legacySubmittedAt === null ? "submitted_at IS NULL" : "submitted_at=?";
  const submittedBind = legacySubmittedAt === null ? [] : [legacySubmittedAt];
  const scoreCondition = score === null ? "score IS NULL" : "score=?";
  const scoreBind = score === null ? [] : [score];
  const migratedRowGuard = `EXISTS (SELECT 1 FROM finals_attempts
            WHERE id=? AND user_id=? AND course=? AND revision=? AND state=? AND ${submittedCondition} AND ${scoreCondition})`;
  const legacyGoneGuard = "NOT EXISTS (SELECT 1 FROM finals_attempts WHERE id=? AND user_id=? AND course=?)";
  const migratedRowBind = [targetId, userId, course, migratedRevision, serializedState, ...submittedBind, ...scoreBind];
  return [
    database.prepare(`UPDATE finals_attempts
            SET id=?,score=?,state=?,review_synced=CASE WHEN review_synced=1 THEN 1 ELSE ? END,revision=revision+1
            WHERE id=? AND user_id=? AND course=? AND revision=? AND state=? AND ${submittedCondition}
              AND NOT EXISTS (SELECT 1 FROM finals_attempts WHERE id=?)`)
      .bind(targetId, score, serializedState, reviewSynced, legacyId, userId, course,
        legacyRevision, legacyState, ...submittedBind, targetId),
    database.prepare(`UPDATE finals_review_state SET attempt_id=?
            WHERE user_id=? AND course=? AND attempt_id=? AND ${migratedRowGuard} AND ${legacyGoneGuard}`)
      .bind(targetId, userId, course, legacyId, ...migratedRowBind, legacyId, userId, course),
    database.prepare(`UPDATE finals_review_state SET last_submission_id=?
            WHERE user_id=? AND course=? AND last_submission_id=? AND ${migratedRowGuard} AND ${legacyGoneGuard}`)
      .bind(targetId, userId, course, legacyId, ...migratedRowBind, legacyId, userId, course),
  ];
}
