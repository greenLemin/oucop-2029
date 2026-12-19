import { z } from "zod";
import { findCourse, loadCourseBank, versionTitle } from "./catalog";
import { gradeAnswer, sanitizeAnswer } from "./answers";
import { db, FinalsError } from "./db";
import {
  applyQuestionCorrections,
  loadQuestionCorrections,
} from "./question-grading";
import { reviewSubmissionStatements } from "./review-state";
import { guestAttemptId, isSameGuestAttempt } from "./guest-import-contract";
import type { AttemptState, CourseData, Question } from "./types";

const uuid = z.string().uuid();
const answer = z.union([
  z.enum(["A", "B", "C", "D", "E"]),
  z.record(z.string().min(1).max(40), z.string().max(140)),
]);
const recordSchema = z
  .object({
    id: uuid,
    course: z.string().min(1).max(100),
    version: z.string().regex(/^V[1-9][0-9]?$/),
    mode: z.enum(["exam", "study"]),
    createdAt: z.number().int().positive(),
    updatedAt: z.number().int().positive(),
    deadline: z.number().int().positive().nullable(),
    submittedAt: z.number().int().positive().nullable(),
    answers: z.record(z.string().min(1).max(100), answer),
    flags: z.array(z.string().min(1).max(100)).max(100),
    checked: z.array(z.string().min(1).max(100)).max(100),
    cursor: z.number().int().nonnegative().max(999),
  })
  .strict();
const batchSchema = z
  .object({
    version: z.literal(1),
    records: z.array(recordSchema).min(1).max(20),
  })
  .strict();

type ImportRecord = z.infer<typeof recordSchema>;
type StoredAttempt = {
  id: string;
  course: string;
  version: string | null;
  mode: string;
  created_at: number;
  updated_at: number;
  deadline: number | null;
  submitted_at: number | null;
  revision: number;
  state: string;
  review_synced: number;
};

function parseBody(value: unknown) {
  const parsed = batchSchema.safeParse(value);
  if (!parsed.success) throw new FinalsError("This guest import is invalid.");
  if (
    new Set(parsed.data.records.map(({ id }) => id)).size !==
    parsed.data.records.length
  ) {
    throw new FinalsError("This guest import contains duplicate records.");
  }
  return parsed.data.records;
}

type CourseBank = Awaited<ReturnType<typeof loadCourseBank>>;

function loadBank(
  banks: Map<string, Promise<CourseBank>>,
  course: string,
  data: CourseData,
) {
  let bank = banks.get(course);
  if (!bank) {
    bank = loadCourseBank(course, data);
    banks.set(course, bank);
  }
  return bank;
}

async function validRecord(
  record: ImportRecord,
  banks: Map<string, Promise<CourseBank>>,
) {
  const catalog = findCourse(record.course);
  const bank = catalog
    ? await loadBank(banks, catalog.id, catalog.data)
    : undefined;
  const questions =
    bank && Object.hasOwn(bank.exams, record.version)
      ? bank.exams[record.version]
      : undefined;
  if (!catalog || !questions?.length)
    throw new FinalsError("A guest record refers to an unavailable exam.", 422);
  const allowed = new Set(questions.map(({ id }) => id));
  if (
    Object.keys(record.answers).some((id) => !allowed.has(id)) ||
    [...record.flags, ...record.checked].some((id) => !allowed.has(id))
  ) {
    throw new FinalsError(
      "A guest record contains an unavailable question.",
      422,
    );
  }
  const answers: AttemptState["answers"] = {};
  for (const question of questions) {
    const supplied = record.answers[question.id];
    if (supplied === undefined) continue;
    const clean = sanitizeAnswer(question, supplied);
    if (clean === undefined)
      throw new FinalsError(
        "A guest response does not match its question.",
        422,
      );
    answers[question.id] = clean;
  }
  const flags = [...new Set(record.flags)];
  const checked = [...new Set(record.checked)];
  const state: AttemptState = {
    questionIds: questions.map(({ id }) => id),
    answers,
    flags,
    checked,
    cursor: Math.min(record.cursor, questions.length - 1),
    requiredFields: Object.fromEntries(
      questions.map(({ id, fields }) => [
        id,
        fields?.map(({ id: field }) => field) ?? [],
      ]),
    ),
  };
  return { record, questions, state };
}

export async function importGuestRecords(userId: string, value: unknown) {
  const records = parseBody(value);
  const banks = new Map<string, Promise<CourseBank>>();
  const validated = await Promise.all(
    records.map((record) => validRecord(record, banks)),
  );
  const database = db();
  const now = Date.now();

  if (
    records.some(
      ({ createdAt, updatedAt, submittedAt }) =>
        createdAt > now + 5 * 60_000 ||
        updatedAt > now + 5 * 60_000 ||
        (submittedAt !== null && submittedAt > now + 5 * 60_000),
    )
  ) {
    throw new FinalsError("A guest record contains an invalid timestamp.", 422);
  }

  const submittedCourses = [
    ...new Set(
      validated
        .filter(({ record }) => record.submittedAt !== null)
        .map(({ record }) => record.course),
    ),
  ];
  const correctionsByCourse = new Map(
    await Promise.all(
      submittedCourses.map(
        async (course) =>
          [
            course,
            await loadQuestionCorrections({ user: userId, course }),
          ] as const,
      ),
    ),
  );

  const prepared = await Promise.all(
    validated.map(async ({ record, questions, state }) => {
      const targetId = await guestAttemptId(userId, record.id);
      if (record.submittedAt === null) {
        return {
          targetId,
          record,
          questions: questions as Question[],
          state,
          score: null as number | null,
        };
      }
      const corrected = await applyQuestionCorrections(
        { user: userId, course: record.course },
        questions as Question[],
        correctionsByCourse.get(record.course),
      );
      const score = corrected.questions.filter((question) =>
        gradeAnswer(question, state.answers[question.id]),
      ).length;
      const nextState: AttemptState = Object.keys(corrected.revisions).length
        ? { ...state, gradingRevisions: corrected.revisions }
        : state;
      return {
        targetId,
        record,
        questions: corrected.questions,
        state: nextState,
        score,
      };
    }),
  );

  // Legacy imports stored rows under the raw browser UUID. Only migrate rows owned by this user
  // that still match the incoming import; guard every write with the selected row version so a
  // concurrent save, submit, or expiry finalization is never overwritten.
  const legacyIds = prepared
    .filter(({ targetId, record }) => targetId !== record.id)
    .map(({ record }) => record.id);
  const legacyRows: StoredAttempt[] = [];
  for (let offset = 0; offset < legacyIds.length; offset += 50) {
    const ids = legacyIds.slice(offset, offset + 50);
    const result = await database
      .prepare(
        `SELECT id,course,version,mode,created_at,updated_at,deadline,submitted_at,revision,state,review_synced
      FROM finals_attempts WHERE user_id=? AND id IN (${ids.map(() => "?").join(",")})`,
      )
      .bind(userId, ...ids)
      .all<StoredAttempt>();
    legacyRows.push(...result.results);
  }
  const legacyById = new Map(legacyRows.map((row) => [row.id, row]));

  const writes: import("@/db").Statement[] = [];
  const conflictedLegacyIds = new Set<string>();
  for (const { targetId, record, state, score } of prepared) {
    const serializedState = JSON.stringify(state);
    const legacy =
      targetId === record.id ? undefined : legacyById.get(record.id);
    if (legacy) {
      if (isSameGuestAttempt(legacy, record, state, record.id)) {
        const reviewSynced = record.submittedAt === null ? 0 : 2;
        const migratedRevision = legacy.revision + 1;
        const submittedCondition =
          legacy.submitted_at === null
            ? "submitted_at IS NULL"
            : "submitted_at=?";
        const submittedBind =
          legacy.submitted_at === null ? [] : [legacy.submitted_at];
        const scoreCondition = score === null ? "score IS NULL" : "score=?";
        const scoreBind = score === null ? [] : [score];
        const migratedRowGuard = `EXISTS (SELECT 1 FROM finals_attempts
            WHERE id=? AND user_id=? AND course=? AND revision=? AND state=? AND ${submittedCondition} AND ${scoreCondition})`;
        const legacyGoneGuard = `NOT EXISTS (SELECT 1 FROM finals_attempts WHERE id=? AND user_id=? AND course=?)`;
        const migratedRowBind = [
          targetId,
          userId,
          record.course,
          migratedRevision,
          serializedState,
          ...submittedBind,
          ...scoreBind,
        ];
        writes.push(
          database
            .prepare(
              `UPDATE finals_attempts
            SET id=?,score=?,state=?,review_synced=CASE WHEN review_synced=1 THEN 1 ELSE ? END,revision=revision+1
            WHERE id=? AND user_id=? AND course=? AND revision=? AND state=? AND ${submittedCondition}
              AND NOT EXISTS (SELECT 1 FROM finals_attempts WHERE id=?)`,
            )
            .bind(
              targetId,
              score,
              serializedState,
              reviewSynced,
              record.id,
              userId,
              record.course,
              legacy.revision,
              legacy.state,
              ...submittedBind,
              targetId,
            ),
          database
            .prepare(
              `UPDATE finals_review_state SET attempt_id=?
            WHERE user_id=? AND course=? AND attempt_id=? AND ${migratedRowGuard} AND ${legacyGoneGuard}`,
            )
            .bind(
              targetId,
              userId,
              record.course,
              record.id,
              ...migratedRowBind,
              record.id,
              userId,
              record.course,
            ),
          database
            .prepare(
              `UPDATE finals_review_state SET last_submission_id=?
            WHERE user_id=? AND course=? AND last_submission_id=? AND ${migratedRowGuard} AND ${legacyGoneGuard}`,
            )
            .bind(
              targetId,
              userId,
              record.course,
              record.id,
              ...migratedRowBind,
              record.id,
              userId,
              record.course,
            ),
        );
      } else {
        conflictedLegacyIds.add(targetId);
      }
    } else {
      const created = record.createdAt;
      const updated = record.updatedAt;
      const deadline = record.deadline;
      const submittedAt = record.submittedAt;
      const title = versionTitle(record.version);
      writes.push(
        database
          .prepare(
            `INSERT INTO finals_attempts
        (id,user_id,course,version,title,mode,created_at,updated_at,deadline,submitted_at,score,revision,state,review_synced)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
          )
          .bind(
            targetId,
            userId,
            record.course,
            record.version,
            title,
            record.mode,
            created,
            updated,
            deadline,
            submittedAt,
            score,
            0,
            serializedState,
            submittedAt === null ? 0 : 2,
          ),
      );
    }
  }
  await database.batch(writes);

  const owned: StoredAttempt[] = [];
  for (let offset = 0; offset < prepared.length; offset += 50) {
    const ids = prepared
      .slice(offset, offset + 50)
      .map(({ targetId }) => targetId);
    const result = await database
      .prepare(
        `SELECT id,course,version,mode,created_at,updated_at,deadline,submitted_at,revision,state,review_synced
      FROM finals_attempts WHERE user_id=? AND id IN (${ids.map(() => "?").join(",")})`,
      )
      .bind(userId, ...ids)
      .all<StoredAttempt>();
    owned.push(...result.results);
  }
  const preparedByTargetId = new Map(
    prepared.map((entry) => [entry.targetId, entry]),
  );
  const compatible = new Map(
    owned
      .filter((row) => {
        const source = preparedByTargetId.get(row.id);
        return (
          source &&
          isSameGuestAttempt(row, source.record, source.state, source.targetId)
        );
      })
      .map((row) => [row.id, row]),
  );
  for (const targetId of conflictedLegacyIds) compatible.delete(targetId);

  const reviewWrites: import("@/db").Statement[] = [];
  const ordered = [...compatible.values()]
    .filter(
      (row): row is StoredAttempt & { submitted_at: number } =>
        row.submitted_at !== null && row.review_synced !== 1,
    )
    .sort(
      (a, b) => a.submitted_at - b.submitted_at || a.id.localeCompare(b.id),
    );
  for (const row of ordered) {
    const source = preparedByTargetId.get(row.id)!;
    const state = JSON.parse(row.state) as AttemptState;
    reviewWrites.push(
      ...reviewSubmissionStatements(
        { user: userId, course: row.course },
        {
          id: row.id,
          submittedAt: row.submitted_at,
          isDueDrill: false,
          state,
          questions: source.questions,
        },
      ),
    );
  }
  if (reviewWrites.length) await database.batch(reviewWrites);

  return {
    acknowledgedIds: prepared
      .filter(({ targetId }) => compatible.has(targetId))
      .map(({ record }) => record.id),
  };
}

export function validateGuestImportBodySize(bytes: number) {
  if (bytes > 512_000)
    throw new FinalsError("This guest import is too large.", 413);
}
